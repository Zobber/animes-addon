const express = require("express")
const catalog = express.Router()

require('dotenv').config()//process.env.var

const Metadata = require('./metadata_copy.js')
const relationsAPI = require('./relations.js')
const CLIENT_CACHE = require('../lib/clientCache.js')
const Providers = require('../lib/providers.js') //the registry: how to ask each provider for its catalogue, meta and streams (fork)
const ProviderRank = require('../lib/providerRank.js') //learns each source's catalogue latency and size (fork)
const ProviderStatus = require('../lib/providerStatus.js') //distinguishes real outages from "No search results!" (fork)
const Validate = require('../lib/validate.js') //limits on what clients can send (fork hardening)
const { RunWithSignal, SafePublicWebUrl } = require('../lib/http.js') //fork: abort propagation and safe public image/link URLs

/**
 * Tipical express middleware callback.
 * @callback subRequestMiddleware
 * @param req - Request sent to our router, containing all relevant info
 * @param res - Our response
 * @param {function} [next] - The next middleware function in the chain, should end the response at some point
 */
/** 
 * Handles requests to /catalog that contain extra parameters, we should append them to the request for future middleware, see {@link SearchParamsRegex} to see how these are handled
 * @param req - Request sent to our router, containing all relevant info
 * @param res - Our response, we don't end it because this function/middleware doesn't handle the full request!
 * @param {subRequestMiddleware} next - REQUIRED: The next middleware function in the chain, should end the response at some point
 */
function HandleLongCatalogRequest(req, res, next) {
  console.log(`\x1b[96mEntered HandleLongCatalogRequest with\x1b[39m ${Validate.SanitizeLog(req.originalUrl)}`)
  res.locals.extraParams = SearchParamsRegex(req.params[0])
  next()
}
/** 
 * Handles requests to /catalog whether they contain extra parameters (see {@link HandleLongSubRequest} for details on this) or just the type and videoID.
 * @param req - Request sent to our router, containing all relevant info
 * @param res - Our response, note we use next() just in case we need to add middleware, but the response is handled by sending an empty catalog Object.
 * @param {subRequestMiddleware} [next] - The next middleware function in the chain, can be empty because we already responded with this middleware
 */
function HandleCatalogRequest(req, res) { //always ends the response, so no next() (fork)
  console.log(`\x1b[96mEntered HandleCatalogRequest with\x1b[39m ${Validate.SanitizeLog(req.originalUrl)}`)
  console.log('Extra parameters:', Validate.SanitizeLog(res.locals.extraParams))
  const catalogSource = Validate.CatalogSource(req.params.videoId)
  const provider = Providers.GetProvider(catalogSource)
  if ((provider && !Validate.SourceActive(res.locals.config, provider.key)) || Validate.SourceDisabled(res.locals.config, catalogSource)) { //fork: switched off on /configure, health-disabled, or opt-in not enabled
    res.header('Cache-Control', 'no-store')
    return res.status(404).json({ metas: [], message: "Source is disabled" })
  }
  const reqAbort = new AbortController()
  res.on("close", () => { if (!res.writableFinished) reqAbort.abort(new Error("Client closed")) })
  const isOnAir = req.params.videoId.includes("onair")
  RunWithSignal(reqAbort.signal, () => {
  let catalogPromise
  const started = Date.now() //catalogue latency, fed to ProviderRank when the response is served (fork)
  //Fork: every provider is described once in lib/providers.ts; its catalog id ("monoschinos", "monoschinos|onair") names it
  if (provider) {
    const toMeta = (anime) => ({
      id: `${provider.key}:${anime.slug}`,
      type: anime.type,
      name: anime.title,
      poster: SafePublicWebUrl(anime.poster),
      description: anime.overview,
      genres: (anime.genres) ? anime.genres.map((el) => el.slice(0, 1).toUpperCase() + el.slice(1)) : undefined
    })
    if (res.locals.extraParams && !isOnAir) {
      //calculate the page to start from: if skip is defined, we can calculate the page and the number of items we already delivered
      const skip = res.locals.extraParams.skip
      const page = (skip) ? Math.floor(skip / provider.pageSize) + 1 : undefined, gottenItems = (skip) ? skip % provider.pageSize : undefined
      console.log("Skipping to page:", page, "with", gottenItems, "items already delivered")
      catalogPromise = provider.catalog({ search: res.locals.extraParams.search, genres: res.locals.extraParams.genre, page, gottenItems }).then((result) => {
        console.log(`\x1b[36mGot ${provider.label} metadata for:\x1b[39m`, result.length, "search results")
        return result.map(toMeta)
      })
    } else {
      catalogPromise = provider.airing().then((result) => {
        console.log(`\x1b[36mGot ${provider.label} metadata for:\x1b[39m`, result.length, "search results")
        return result.map(toMeta)
      })
    }
  }
  if (!catalogPromise) { //fork: a catalog this addon doesn't have (e.g. animejara's, from an old install) is a 404, not an empty page
    res.header('Cache-Control', 'no-store')
    return res.status(404).json({ metas: [], message: "Unknown catalog" })
  }
  catalogPromise.then((metas) => {
    if (!isOnAir) ProviderRank.RecordCatalog(req.params.videoId, Date.now() - started, metas.length) //skip disk-cache reads (~0 ms)
    if (res.headersSent) return
    res.header('Cache-Control', metas.length ? CLIENT_CACHE.catalogEdge : CLIENT_CACHE.catalog) //fork: only a non-empty list is shared by the CDN
    res.json({ metas, message: "Got Anime metadata!", ...Validate.HealthNotice(res.locals.config) });
  }).catch((err) => {
    if (reqAbort.signal.aborted || res.headersSent) return
    //Fork: a provider whose /buscar is blocked on datacenter IPs (e.g. Latanime HTTP 403 on Vercel) is expected and should not spam error logs;
    //"No search results!" is not an outage and must not demote a healthy provider in ProviderRank
    if (err?.code !== "SEARCH_BLOCKED") {
      console.error('\x1b[31mFailed on search because:\x1b[39m ' + err)
      if (!ProviderStatus.IsNotAnOutage(err)) ProviderRank.RecordFailure(req.params.videoId)
    }
    res.header('Cache-Control', CLIENT_CACHE.failure)
    res.json({ metas: [], message: err?.code === "SEARCH_BLOCKED" ? "Search unavailable on this host" : "Failed getting info" });
  })
  })
}
//Fork (audit M1): each calendar id has its own budget and AbortSignal, combined with the client's close signal so
//timed-out or abandoned calendar lookups cancel their outgoing fetches instead of filling per-host queues. Overridable for tests
const CALENDAR_ID_DEADLINE_MS = Number(process.env.CALENDAR_ID_DEADLINE_MS) > 0 ? Number(process.env.CALENDAR_ID_DEADLINE_MS) : 8000
function WithinDeadline(ms, parentSignal, lookUp) {
  const idAbort = new AbortController()
  const signal = parentSignal ? AbortSignal.any([parentSignal, idAbort.signal]) : idAbort.signal
  let timer
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = Error(`Calendar id took over ${ms}ms`)
      idAbort.abort(err)
      reject(err)
    }, ms)
  })
  return Promise.race([RunWithSignal(signal, () => Promise.resolve().then(lookUp)), late]).finally(() => clearTimeout(timer))
}
//Calendar requests
function HandleCalendarRequest(req, res) {
  //Fork (audit B1): the same id rules as /stream and /meta (lib/validate.ts CalendarIds): calendar providers' and anime databases' ids only
  let metasDetailed = [], uniqueIDs = Validate.CalendarIds(req.params.calendarVideosIds.slice(18)).filter((id) => {
    const src = id.split(":")[0]
    const prov = Providers.GetProvider(src)
    return prov ? Validate.SourceActive(res.locals.config, prov.key) : !Validate.SourceDisabled(res.locals.config, src)
  })

  uniqueIDs = uniqueIDs.slice(0, Validate.MAX_CALENDAR_IDS) //the manifest asks for at most 15; each one is a few requests to the sites
  console.log("Unique IDs:", uniqueIDs)
  //Fork: calendar route has literal "series" (no :type param), and AnimeFLV is disabled upstream; resolve external IDs through an active inCalendar provider
  const calendarProvider = Providers.PROVIDER_LIST.find((p) => p.inCalendar && Validate.SourceActive(res.locals.config, p.key))
  const reqAbort = new AbortController()
  res.on("close", () => { if (!res.writableFinished) reqAbort.abort(new Error("Client closed")) })

  Promise.allSettled(uniqueIDs.map((item) => WithinDeadline(CALENDAR_ID_DEADLINE_MS, reqAbort.signal, () => {
    const idDetails = item.split(':')
    const videoID = idDetails[0]
    if (Providers.GetProvider(videoID)) { //a provider's own id (the filter above lets through the ones with inCalendar)
      const ID = idDetails[1]
      console.log(`\x1b[33mGot ${videoID} ID:\x1b[39m ${ID}`)
      return Providers.GetProvider(videoID).meta(ID) //only series have upcoming eps
    } else {
      if (!calendarProvider) return Promise.reject(Error("No active calendar provider"))
      let animeIMDBIDPromise
      const ID = idDetails[1] //We want the second part of the videoID, which is the kitsu ID
      const season = undefined //calendar IDs (kitsu:, mal:...) carry no season; reading an undeclared one threw a ReferenceError
      console.log(`\x1b[33mGot ${videoID} ID:\x1b[39m ${ID}`)
      animeIMDBIDPromise = relationsAPI.GetIMDBIDFromANIMEID(videoID, ID)
      return animeIMDBIDPromise.then((imdbID) => { //returned, so a failure is just a missing item instead of an unhandled rejection
        if (!imdbID || imdbID === "null") throw Error("No IMDB ID")
        return Metadata.GetMediaMeta(imdbID, "series")
      }).then((metadata) => {
        const searchTerm = ((season !== undefined) && (season) && (parseInt(season) !== 1)) ? `${metadata.title} ${season}` : metadata.title
        return Providers.FindEntries(calendarProvider, searchTerm, { type: "series" }).then((entries) => {
          console.log(`\x1b[36mGot ${calendarProvider.label} entry:\x1b[39m`, entries[0].title)
          return calendarProvider.meta(entries[0].slug)
        })
      })
    }
  }))).then((promises) => {
    console.log("Promises allSettled")
    metasDetailed = promises.filter((prom) => prom.status === "fulfilled" && prom.value && Array.isArray(prom.value.videos)).map((el) => {
      const m = el.value
      //only upcoming videos; sites without real dates get estimated ones ("today" for the latest episode), so use the flag
      const videos = m.videos.filter((video) => video.available === false).map((v) => ({ ...v, thumbnail: SafePublicWebUrl(v.thumbnail) }))
      const links = Array.isArray(m.links) ? m.links.map((l) => {
        if (!l || typeof l.url !== "string" || /^stremio:\/\//i.test(l.url)) return l
        const safe = SafePublicWebUrl(l.url)
        return safe ? { ...l, url: safe } : null
      }).filter(Boolean) : m.links
      return { ...m, poster: SafePublicWebUrl(m.poster), background: SafePublicWebUrl(m.background), website: SafePublicWebUrl(m.website), links, videos }
    })

    if (!res.headersSent) {
      res.header('Cache-Control', CLIENT_CACHE.meta)
      res.json({ metasDetailed })
    }
  }).catch((err) => { //fork: without it a malformed meta (no videos) left the request hanging and the rejection unhandled
    console.error('\x1b[31mFailed on calendar because:\x1b[39m ' + err)
    if (!res.headersSent) res.header('Cache-Control', CLIENT_CACHE.failure).json({ metasDetailed: [] })
  })
}
catalog.param("type", Validate.ParamType)
catalog.param("videoId", Validate.ParamCatalogId)
//Configured requests
//Calendar requests, configured or not (before the generic routes, which would take them as a normal catalog)
//The pattern was (?:\S{0,},?){0,}: nested quantifiers (catastrophic backtracking on a non-matching URL) and no length limit
catalog.get("/catalog/series/calendar-videos/:calendarVideosIds(calendarVideosIds=\\S{0,2000}).json", HandleCalendarRequest)
catalog.get("/:config/catalog/series/calendar-videos/:calendarVideosIds(calendarVideosIds=\\S{0,2000}).json", Validate.ParseConfigMiddleware, HandleCalendarRequest)
catalog.get("/:config/catalog/:type/:videoId/*.json", Validate.ParseConfigMiddleware, HandleLongCatalogRequest, HandleCatalogRequest)
catalog.get("/:config/catalog/:type/:videoId.json", Validate.ParseConfigMiddleware, HandleCatalogRequest)
//Unconfigured requests
catalog.get("/catalog/:type/:videoId/*.json", HandleLongCatalogRequest, HandleCatalogRequest)
catalog.get("/catalog/:type/:videoId.json", HandleCatalogRequest)
/** 
 * Parses the capture group corresponding to URL parameters that stremio might send with its request. Tipical extra info is a dot separated title, the video hash or even file size
 * @param {string} extraParams - The string captured by express in req.params[0] in route {@link stream.get("/:type/:videoId/*.json", HandleLongSubRequest, HandleSubRequest)}
 * @return {Object} Empty if we passed undefined, populated with key/value pairs corresponding to parameters otherwise
 */
function SearchParamsRegex(extraParams) {
  //genre repeats become an array (at most 5), skip an integer between 0 and 10000, search at most 200 characters
  return Validate.ParseCatalogExtra(extraParams)
}

module.exports = catalog;
