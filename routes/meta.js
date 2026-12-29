const express = require("express")
const metas = express.Router()

require('dotenv').config()//process.env.var

const Metadata = require('./metadata_copy.js')
const relationsAPI = require('./relations.js')
const CLIENT_CACHE = require('../lib/clientCache.js')
const Aliases = require('../lib/aliases.js') //the same series under the other providers' ids (fork)
const Providers = require('../lib/providers.js') //the registry: how to ask each provider for its catalogue, meta and streams (fork)
const fuzzysort = require('fuzzysort')
const Validate = require('../lib/validate.js') //limits on what clients can send (fork hardening)
const { TitleFromSlug } = require('../lib/titleMatch.js')
const { RunWithSignal, SafePublicWebUrl } = require('../lib/http.js') //fork: abort propagation and safe image/link URLs

//Fork (H3/S-06): strip non-public or non-http(s) URLs from scraped metas (poster, background, thumbnails, links, trailers)
const SafeLinkUrl = (u) => {
  if (typeof u !== "string") return undefined
  if (u.startsWith("stremio://") && !/[\x00-\x1f\x7f]/.test(u)) return u
  return SafePublicWebUrl(u)
}
function SanitizeMeta(meta) {
  if (!meta || typeof meta !== "object") return meta
  const out = { ...meta }
  if ("poster" in out) out.poster = SafePublicWebUrl(out.poster)
  if ("background" in out) out.background = SafePublicWebUrl(out.background)
  if ("website" in out) out.website = SafePublicWebUrl(out.website)
  if (Array.isArray(out.videos)) out.videos = out.videos.map((v) => v && typeof v === "object" ? { ...v, ...("thumbnail" in v && { thumbnail: SafePublicWebUrl(v.thumbnail) }) } : v)
  if (Array.isArray(out.links)) out.links = out.links.map((l) => l && typeof l === "object" ? { ...l, url: SafeLinkUrl(l.url) } : l).filter((l) => l?.url)
  if (Array.isArray(out.trailers)) out.trailers = out.trailers.filter((t) => typeof t?.source === "string" && (/^[A-Za-z0-9_-]{6,20}$/.test(t.source) || SafePublicWebUrl(t.source)))
  return out
}

/**
 * Tipical express middleware callback.
 * @callback subRequestMiddleware
 * @param req - Request sent to our router, containing all relevant info
 * @param res - Our response
 * @param {function} [next] - The next middleware function in the chain, should end the response at some point
 */
/** 
 * Handles requests to /meta for native provider IDs or external database IDs (IMDB, TMDB, Kitsu, MAL, AniList, AniDB).
 * @param req - Request sent to our router, containing all relevant info
 * @param res - Our response. This handler always ends it, so it never calls next()
 */
//Fork: a meta with episodes (or a movie) is shared by the CDN; one without any (not uploaded yet) is only kept by the client
const MetaCache = (meta) => (meta?.name && (meta.videos?.length || meta.type === "movie")) ? CLIENT_CACHE.metaEdge : CLIENT_CACHE.meta
function HandleMetaRequest(req, res) { //always ends the response, so no next() (fork)
  console.log(`\x1b[96mEntered HandleMetaRequest with\x1b[39m ${Validate.SanitizeLog(req.originalUrl)}`)
  const idDetails = req.params.videoId.split(':')
  const videoID = idDetails[0] //We only want the first part of the videoID, which is the IMDB ID, the rest would be the season and episode
  //Fork: same id rules as /stream (lib/validate.ts ClassifyVideoId): malformed ids or prefixes we don't serve are a 400
  const idKind = Validate.ClassifyVideoId(idDetails)
  if (idKind === "unknown") {
    res.header('Cache-Control', 'no-store')
    return res.status(400).json({ meta: {}, message: "Invalid ID" })
  }
  const metaProvider = Providers.GetProvider(videoID)
  if ((metaProvider && !Validate.SourceActive(res.locals.config, metaProvider.key)) || Validate.SourceDisabled(res.locals.config, videoID)) { //fork: switched off on /configure, health-disabled, or opt-in not enabled
    res.header('Cache-Control', 'no-store')
    return res.status(404).json({ meta: {}, message: "Source is disabled" })
  }
  const reqAbort = new AbortController()
  res.on("close", () => { if (!res.writableFinished) reqAbort.abort(new Error("Client closed")) })
  RunWithSignal(reqAbort.signal, () => {
  if (Providers.GetProvider(videoID)) { //a provider's own id (see lib/providers.ts)
    const ID = idDetails[1]
    const source = Providers.GetProvider(videoID)
    console.log(`\x1b[33mGot a ${req.params.type} with ${videoID} ID:\x1b[39m ${ID}`)
    //Fork (audit M1): a slug this provider had nothing for a moment ago is not asked again (see META_MISS_TTL_MS)
    const ownMeta = IsMetaMiss(source.key, ID) ? Promise.reject(Error("No such entry (cached miss)")) : source.meta(ID)
    ownMeta.then(async (animeMeta) => {
      console.log(`\x1b[36mGot ${source.label} metadata for:\x1b[39m`, animeMeta.name)
      animeMeta = SanitizeMeta(await WithAliases(source, ID, animeMeta, res.locals.config))
      if (res.headersSent) return
      res.header('Cache-Control', MetaCache(animeMeta))
      res.json({ meta: animeMeta, message: `Got ${source.label} metadata!`, ...Validate.HealthNotice(res.locals.config) })
    }, (err) => {
      console.error(`\x1b[31mFailed on ${source.label} slug search because:\x1b[39m ` + err)
      //Fork: an empty 200 left the client with a blank page (no poster, no episodes): try the other sources, else a 404
      return MetaFallback(idDetails, req.params.type, res.locals.config, err, reqAbort.signal).then((animeMeta) => {
        if (res.headersSent) return
        if (animeMeta) {
          const safe = SanitizeMeta(animeMeta)
          res.header('Cache-Control', MetaCache(safe))
          res.json({ meta: safe, message: `Got ${source.label} metadata from another source!` })
        } else {
          res.header('Cache-Control', CLIENT_CACHE.failure)
          res.status(404).json({ meta: {}, message: `Failed getting ${source.label} info` })
        }
      })
    }).catch((err) => {
      console.error('\x1b[31mFailed answering meta:\x1b[39m ' + err)
      if (!res.headersSent) res.status(500).header('Cache-Control', 'no-store').json({ meta: {}, message: "Internal error" })
    })
  } else {
    let episode, season, animeIMDBIDPromise
    if (idKind === "imdb") { //If we got an IMDB ID
      const ID = videoID //We want the IMDB ID as is
      season = idDetails[1] //undefined if we don't get a season number in the query, which is fine
      episode = idDetails[2] //undefined if we don't get an episode number in the query, which is fine
      console.log(`\x1b[33mGot a ${req.params.type} with IMDB ID:\x1b[39m ${ID}`)
      animeIMDBIDPromise = Promise.resolve(ID)
    } else if (videoID === "tmdb") {
      const ID = idDetails[1] //We want the second part of the videoID, which is the kitsu ID
      season = idDetails[2] //undefined if we don't get a season number in the query, which is fine
      episode = idDetails[3] //undefined if we don't get an episode number in the query, which is fine
      console.log(`\x1b[33mGot a ${req.params.type} with TMDB ID:\x1b[39m ${ID}`)
      animeIMDBIDPromise = Metadata.GetIMDBIDFromTMDBID(ID, req.params.type)
    } else if (idKind === "external") { //If we got a kitsu, mal, anilist or anidb ID
      const ID = idDetails[1] //We want the second part of the videoID, which is the kitsu ID
      episode = idDetails[2] //undefined if we don't get an episode number in the query, which is fine
      console.log(`\x1b[33mGot a ${req.params.type} with ${videoID} ID:\x1b[39m ${ID}`)
      animeIMDBIDPromise = relationsAPI.GetIMDBIDFromANIMEID(videoID, ID)
    } else { //a valid source id whose meta no route serves (animejara: disabled upstream)
      res.header('Cache-Control', 'no-store')
      return res.status(404).json({ meta: {}, message: "Unknown source" })
    }

    console.log('Extra parameters:', Validate.SanitizeLog(res.locals.extraParams))
    animeIMDBIDPromise.then((imdbID) => {
      if (!imdbID || imdbID === "null") throw Error("No IMDB ID")
      return Metadata.GetMediaMeta(imdbID, req.params.type).catch((err) => { //only catches error from TMDB or Cinemeta API calls, which we want
        console.error('\x1b[31mFailed on metadata:\x1b[39m ' + err)
        if (!res.headersSent) {
          res.header('Cache-Control', CLIENT_CACHE.failure)
          res.json({ meta: {}, message: "Failed getting media info" })
        }
        throw err //We throw the error so we can catch it later
      })
    }).then((metadata) => {
      const searchTerm = ((season) && (parseInt(season) !== 1)) ? `${metadata.title} ${season}` : metadata.title
      //AnimeFLV used to answer these but it no longer serves videos: use the first active source that has the show
      FindNativeMeta(searchTerm, res.locals.config).then((animeMeta) => {
        if (res.headersSent) return
        const safe = SanitizeMeta(animeMeta)
        res.header('Cache-Control', MetaCache(safe))
        res.json({ meta: safe, message: "Got anime metadata!", ...Validate.HealthNotice(res.locals.config) });
      }).catch((err) => {
        console.error('\x1b[31mFailed on anime search because:\x1b[39m ' + err)
        if (!res.headersSent) {
          res.header('Cache-Control', CLIENT_CACHE.failure)
          res.json({ meta: {}, message: "No search results!" });
        }
      })
    }).catch((err) => {
      console.error('\x1b[31mFailed on metadata search because:\x1b[39m ' + err)
      if (!res.headersSent && err.message !== "Got an AnimeFLV ID/slug") {
        res.header('Cache-Control', CLIENT_CACHE.failure)
        res.json({ meta: {}, message: "Failed getting media info" });
      }
    })
  }
  })
}
metas.param("type", Validate.ParamType)
metas.param("videoId", Validate.ParamVideoId)
//Configured requests
metas.get("/:config/meta/:type/:videoId.json", Validate.ParseConfigMiddleware, HandleMetaRequest)
//Unconfigured requests
metas.get("/meta/:type/:videoId.json", HandleMetaRequest)

module.exports = metas;

//Sources whose meta can stand in for an anime ID's (AniList, MAL, AniDB...), in order of preference: the registry's `nativeMeta`
//ones that are active in this config (respecting disabled= and data/provider-health.json). Their videos have streams, unlike AnimeFLV's
async function FindNativeMeta(searchTerm, config) {
  for (const src of Providers.PROVIDER_LIST.filter((p) => p.nativeMeta && Validate.SourceActive(config, p.key))) {
    try {
      const items = await src.search(searchTerm)
      const result = Providers.BestTitleMatch(searchTerm, items) //fork (audit M2): never another season or work of the same name
      if (!result) throw Error("No search results!")
      console.log(`\x1b[36mGot ${src.label} entry:\x1b[39m`, result.title)
      return await src.meta(result.slug)
    } catch (err) {
      console.error(`\x1b[31mNo ${src.label} match because:\x1b[39m ${err}`)
    }
  }
  throw Error("No search results!")
}

//Fork: how long the meta waits for the other providers' ids. The searches go on in the background and fill lib/aliases.ts's cache, so a
//slow one still helps the next request (/stream resolves through the same cache)
const META_ALIAS_WAIT_MS = 1000

/**
 * Fork: publishes the same series' ids on the other active providers in the meta, so a client can ask them all. `behaviorHints.altIds`
 * lists "provider:slug" entries (what /stream accepts as the extra "alt="), and `imdb_id`/`imdb` is added when it could be resolved
 * (no site's page carries a database id today, so in practice it is the altIds). Never fails: without them the meta is as it was.
 * @param {Object} source - the provider's registry entry the id belongs to
 * @param {string} slug - the series' slug on that provider
 * @param {Object} animeMeta - the provider's own meta
 * @param {URLSearchParams} [config] - the install's config: only its active providers are looked up
 */
async function WithAliases(source, slug, animeMeta, config) {
  try {
    const targets = Validate.ActiveSources(config).filter((key) => key !== source.key)
    if (targets.length === 0) return animeMeta
    const { imdb, matches } = await Aliases.ResolveAliases(source.key, slug, targets, META_ALIAS_WAIT_MS, { meta: animeMeta })
    const altIds = Object.entries(matches).flatMap(([key, found]) => found.map((m) => `${key}:${m.slug}`))
    if (!imdb && altIds.length === 0) return animeMeta
    return { ...animeMeta, ...(imdb && { imdb_id: imdb, imdb }), behaviorHints: { ...animeMeta.behaviorHints, ...(altIds.length && { altIds }) } }
  } catch (err) {
    console.error(`\x1b[31mCouldn't resolve alternate ids of ${source.key}:${slug}:\x1b[39m ${err}`)
    return animeMeta
  }
}

//The fallback answers with what it has by then; the requests still running end on lib/http.ts's own timeout and are kept
//in its cache, so a retry of the same meta is fast
const META_FALLBACK_DEADLINE_MS = 8000

//Fork (audit M1): the "provider:slug" pairs that had nothing (neither the slug's page nor a title match), so an id that exists nowhere
//doesn't cost every active provider a search and a page on each request (10 requests for a made-up slug). Per provider, because each
//install has its own active ones. Only a definite "not there" is kept: a timeout, a network error, a 5xx or our own 429 say nothing about
//the show and are asked again next time. In memory, so per instance on Vercel, like lib/aliases.ts's MISS_TTL_MS
const META_MISS_TTL_MS = 10 * 60 * 1000
const MAX_META_MISSES = 5000
const metaMisses = new Map() //"provider:slug" -> when it was recorded, least recent first
function IsMetaMiss(key, slug) {
  const at = metaMisses.get(`${key}:${slug}`)
  if (at === undefined) return false
  if (Date.now() - at < META_MISS_TTL_MS) return true
  metaMisses.delete(`${key}:${slug}`)
  return false
}
function RecordMetaMiss(key, slug) {
  metaMisses.delete(`${key}:${slug}`)
  metaMisses.set(`${key}:${slug}`, Date.now())
  if (metaMisses.size > MAX_META_MISSES) metaMisses.delete(metaMisses.keys().next().value)
}
//the site answered and it isn't there (a 404, an empty or unparsable page, no results): lib/providers.ts ClassifyFailure's "provider" kind
const DefiniteMiss = (err) => { const { kind, reason } = Providers.ClassifyFailure(err); return kind === "provider" && !/^HTTP (?:5\d\d|401|403)$/.test(reason) }
//"magical-explorer-sub-espanol-temporada-2" -> "magical explorer": the sites name their sub/dub/season entries differently
const SlugTitle = (slug) => slug.replace(/(?:-(?:latino|castellano|sub-espanol|temporada-\d+))+$/i, "").replace(/-+/g, " ").trim()

/**
 * Fork: when the page of the source an id names is gone (404, site down...), looks for the same anime on the active sources
 * (disabled= and sources= as in /stream): the same slug on each of them, as /stream does with source ids, and the best fuzzy
 * match of a search by the slug's title. Gives up after {@link META_FALLBACK_DEADLINE_MS}. A provider that definitely had nothing
 * is remembered for {@link META_MISS_TTL_MS} and skipped meanwhile.
 * @param {string[]} idDetails - the requested id, split on ":" ("latanime", "magicalexplorer")
 * @param {string} type - "series" or "movie"
 * @param {URLSearchParams} [config] - the install's config
 * @param {Error} [ownError] - why the own source's page failed: only a definite miss lets the own source be remembered as one
 * @return {Promise<Object|undefined>} the best meta with episodes, under the requested id; undefined when no source has it
 */
async function MetaFallback(idDetails, type, config, ownError, parentSignal) {
  const [source, slug] = idDetails
  const title = SlugTitle(slug)
  if (!title) return undefined
  const found = [] //{ key, meta } as they arrive
  const fbAbort = new AbortController()
  const signal = parentSignal ? AbortSignal.any([parentSignal, fbAbort.signal]) : fbAbort.signal
  const tryKey = async (key) => {
    const src = Providers.GetProvider(key)
    if (!src) return //a provider without metas
    if (IsMetaMiss(key, slug)) return
    let definite = (key !== source) || DefiniteMiss(ownError), got = false
    const slugs = (key === source) ? [] : [slug] //the own source's page is the one that just failed
    const items = await src.search(title, type).catch((err) => { if (!DefiniteMiss(err)) definite = false; return [] })
    //fork (audit M2): searched by the bare title, but the match must be the slug's season ("...-temporada-2" is "... s2")
    const match = Providers.BestTitleMatch(title, items, TitleFromSlug(slug))
    if (match?.slug && !slugs.includes(match.slug)) slugs.push(match.slug)
    await Promise.all(slugs.map((s) => src.meta(s).then((meta) => { got = true; found.push({ key, meta }) }, (err) => { if (!DefiniteMiss(err)) definite = false })))
    if (!got && definite && !signal.aborted) RecordMetaMiss(key, slug)
  }
  const start = Date.now()
  let timer
  await Promise.race([
    RunWithSignal(signal, () => Promise.all(Validate.ActiveSources(config).map(tryKey))),
    new Promise((resolve) => { timer = setTimeout(() => { fbAbort.abort(new Error("Meta fallback deadline")); resolve() }, META_FALLBACK_DEADLINE_MS) }),
  ])
  clearTimeout(timer)
  //the closest title among the metas with episodes; on a tie, the earlier source in the provider order
  const order = Validate.ActiveSources(config)
  const best = found
    .filter(({ meta }) => meta?.name && meta.videos?.length > 0)
    .map((f) => ({ ...f, score: fuzzysort.single(title, f.meta.name)?.score ?? -1 }))
    .filter((f) => f.score >= .5)
    .sort((a, b) => (b.score - a.score) || (order.indexOf(a.key) - order.indexOf(b.key)))[0]
  console.log(`⏱ meta fallback ${Date.now() - start}ms: ${best ? `${Providers.GetProvider(best.key).label} ${best.meta.id}` : "none"}`)
  //the requested id stays, so the client's library entry keeps pointing at it; the videos keep the ids that stream
  return best && { ...best.meta, id: `${source}:${slug}` }
}
