const express = require("express")
const stream = express.Router()

const Metadata = require('./metadata_copy.js')
const relationsAPI = require('./relations.js')
const CLIENT_CACHE = require('../lib/clientCache.js')
const Aliases = require('../lib/aliases.js') //the same series under the other providers' ids (fork)
const Providers = require('../lib/providers.js') //the registry: how to ask each provider for its catalogue, meta and streams (fork)
const apotoxinAPI = require('./apotoxin.js')
const ProviderStatus = require('../lib/providerStatus.js') //feeds GET /status with each source's last real attempt (fork)
const ProviderRank = require('../lib/providerRank.js') //source order and the latency it learns from (fork)
const Validate = require('../lib/validate.js') //limits on what clients can send (fork hardening)
const { ProbeStreams, ProbeBudgetMs, CanProbe } = require('../lib/streamProbe.js') //fork: measures the streams before ordering them
const { RunWithSignal } = require('../lib/http.js') //fork (S-02): ties the sources' outgoing requests to an AbortSignal

//Every request answers within this time with whatever streams it has (maybe none); late sources are dropped from it
const STREAM_DEADLINE_MS = Number(process.env.STREAM_DEADLINE_MS) > 0 ? Number(process.env.STREAM_DEADLINE_MS) : 12000
//When the source the ID names answered with streams but not enough (IsEnoughStreams), the other sites get this long, from that moment, to add theirs before we respond.
//Fork: they start together with it (the race, see attach), so only what is left of their title lookup + streams counts here; 3.5 s as it was before the race existed
const OWN_SOURCE_GRACE_MS = 3500
//Fork: the stream probes stop this long before the deadline, so the answer still leaves inside STREAM_DEADLINE_MS
const PROBE_MARGIN_MS = 300
//Sources' streams by episode, so Stremio's repeated requests (open + retry) don't scrape again
const STREAMS_CACHE_TTL = 10 * 60 * 1000
//Fork (S-04): an entry where a source failed for real (not "not on that site") is kept only this long, so the client's quick retry asks that source again
const STREAMS_INCOMPLETE_TTL = 60 * 1000
const STREAMS_CACHE_MAX = 200
const streamsCache = new Map()

/**
 * Tipical express middleware callback.
 * @callback subRequestMiddleware
 * @param req - Request sent to our router, containing all relevant info
 * @param res - Our response
 * @param {function} [next] - The next middleware function in the chain, should end the response at some point
 */
/** 
 * Handles requests to /stream that contain extra parameters, we should append them to the request for future middleware, see {@link SearchParamsRegex} to see how these are handled
 * @param req - Request sent to our router, containing all relevant info
 * @param res - Our response, we don't end it because this function/middleware doesn't handle the full request!
 * @param {subRequestMiddleware} next - REQUIRED: The next middleware function in the chain, should end the response at some point
 */
function HandleLongStreamRequest(req, res, next) {
  console.log(`\x1b[96mEntered HandleLongStreamRequest with\x1b[39m ${Validate.SanitizeLog(req.originalUrl)}`)
  res.locals.extraParams = SearchParamsRegex(req.params[0])
  next()
}
/** 
 * Handles requests to /stream whether they contain extra parameters (see {@link HandleLongSubRequest} for details on this) or just the type and videoID.
 * @param req - Request sent to our router, containing all relevant info
 * @param res - Our response. This handler always ends it, so it never calls next() (fork: a next() after answering only walked the other routers)
 */
function HandleStreamRequest(req, res) {
  console.log(`\x1b[96mEntered HandleStreamRequest with\x1b[39m ${Validate.SanitizeLog(req.originalUrl)}`)
  const onlyInternal = (res.locals.config?.get("externalStreams") != 'true')
  let streams = []
  //Fork: the id is classified (and validated) once, before anything starts; a prefix we don't serve is invalid input
  const idDetails = req.params.videoId.split(':')
  const idKind = Validate.ClassifyVideoId(idDetails)
  if (idKind === "unknown") {
    res.header('Cache-Control', 'no-store')
    return res.status(400).json({ streams, message: "Invalid ID" })
  }
  //Fork: the sources this config allows: not switched off (disabled=) and, for the opt-in ones (sources=jkanime), asked for.
  //JKAnime stays out by default because Cloudflare blocks datacenter IPs
  const active = Validate.ActiveSources(res.locals.config)
  if (active.length === 0) { //nothing to ask: answer right away without a single request to the sites
    console.log("\x1b[33mAll sources are disabled in this config\x1b[39m")
    res.header('Cache-Control', CLIENT_CACHE.failure)
    res.json({ streams, message: "All sources are disabled" })
    return
  }
  const isActive = (key) => active.includes(key)
  //Fork (audit): the alt= a client sends picks the slugs the other sites are asked with, so it is part of the key: without it one request with a
  //forged alt= filled the entry every other client of that episode then read for 10 min. Only source ids use it (the others ignore it)
  const alts = idKind === "source" ? Validate.ParseAltIds(res.locals.extraParams?.alt) : {}
  const altKey = Object.entries(alts).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => `${k}:${v}`).join(",")
  const apotoxinOn = !Validate.SourceDisabled(res.locals.config, "apotoxin")
  const cacheKey = `${req.params.type}/${req.params.videoId}/${onlyInternal}/${active.join(",")}/${apotoxinOn}/${altKey}`
  let current //the sources' entry of this request, once their search starts
  let graceTimer
  //Fork: whichever path answers (or the client hanging up) stops the timers: none outlives its request on a warm instance
  const stopTimers = () => { clearTimeout(deadlineTimer); clearTimeout(graceTimer) }
  //Fork (S-06): a stream whose link points at a private address is left out of the answer (just that one) and logged
  const logNonPublic = (name, host) => console.error(`\x1b[31mDropped a stream from ${name || "a source"}: its link points at a non-public host (${host})\x1b[39m`)
  //Sends what we have, once: the first of "everyone answered", "the own source answered well" (fast), "the grace after a poor own answer" and the deadline wins
  const probeAbort = new AbortController() //fork: stops the stream probes when the client leaves
  let responding = false
  let fromCache = false
  const answer = (canProbe, why) => {
    stopTimers()
    if (res.headersSent || responding) return
    responding = true
    try {
      if (current?.ownName) console.log(RouteLog(current, why) + (fromCache ? " (cached sources)" : "")) //one line per request: the route taken and how long each branch took
      //Fork: the fast path answers with the own source ALONE, even if an alias finished first: a stable answer, and the other branch only warms the cache
      const view = why === "fast" ? { names: [current.ownName], done: { [current.ownName]: current.done[current.ownName] }, settled: { [current.ownName]: true } } : current
      const config = res.locals.config
      const hosters = Validate.ParseHosters(config?.get("hosters")), audio = Validate.ParseAudio(config?.get("audio"))
      const maxResults = Validate.ParseMaxResults(config?.get("maxResults"))
      const ordered = current ? OrderStreams(DropNonPublicStreams(MergeStreams(view, ProviderRank.RankProviders(config)), logNonPublic), hosters, audio) : []
      //fork: decided now, not when the probes finish: a source that completes meanwhile isn't in this answer
      //(audit) no entry yet = the deadline came while the title was still being looked up: nothing was asked, so it is never "complete"
      const complete = !!current && IsComplete(view)
      const send = (list) => {
        try {
          if (res.headersSent) return
          const combined = LimitStreams(list, maxResults)
          if (combined.length > 0) {
            console.log(`\x1b[36mGot ${combined.length} streams\x1b[39m`)
            //fork: an answer that a source still running would have added to is kept only briefly by the client
            res.header('Cache-Control', current && complete ? CLIENT_CACHE.streams : CLIENT_CACHE.streamsPartial)
            res.json({ streams: StripInternal(combined), message: "Got streams!", ...Validate.HealthNotice(config) })
          } else {
            res.header('Cache-Control', complete ? CLIENT_CACHE.failure : CLIENT_CACHE.streamsPartial) //still-running sources may yet have some
            res.json({ streams, message: "Failed getting streams", ...Validate.HealthNotice(config) })
          }
        } catch (err) { fail(err) }
      }
      //Fork: measured health decides the order (working before slow before dead), inside what's left of the deadline. Not when the user
      //named hosters= (that list decides alone) and not once the deadline has fired (the answer must go out now)
      const budget = Math.min(ProbeBudgetMs(), deadlineAt - Date.now() - PROBE_MARGIN_MS)
      if (!canProbe || hosters.length || budget <= 0 || ordered.filter(CanProbe).length < 2) return send(ordered)
      ProbeStreams(ordered, { budgetMs: budget, signal: probeAbort.signal }).then((probes) => AnnotateStreams(OrderByHealth(ordered, probes, audio), probes))
        .catch((err) => { console.error("\x1b[31mStream probes failed:\x1b[39m " + err); return ordered }).then(send)
    } catch (err) { fail(err) }
  }
  const respond = (why) => answer(true, why)
  //called from timers and promise callbacks: a throw here would be an unhandled rejection (fork)
  const fail = (err) => {
    console.error("\x1b[31mFailed answering streams:\x1b[39m " + err)
    if (!res.headersSent) res.status(500).header('Cache-Control', 'no-store').json({ streams, message: "Internal error" })
  }
  const deadlineAt = Date.now() + STREAM_DEADLINE_MS
  const deadlineTimer = setTimeout(() => {
    console.error(`\x1b[31mStream deadline of ${STREAM_DEADLINE_MS}ms reached, answering with what we have\x1b[39m`)
    answer(false, "deadline")
    release()
  }, STREAM_DEADLINE_MS)
  //Fork (S-02): the request gives up on the sources it started when its deadline passes or the client leaves before the answer.
  //Sources are shared by every request for the episode (see attach), so they are cancelled only once all of them gave up
  const controller = new AbortController() //if this request starts the sources, their outgoing requests carry its signal
  let gaveUp = false, released = false
  const release = () => {
    gaveUp = true
    if (!current) return controller.abort(new Error("Request gave up")) //still looking the title up: nothing shared yet
    if (released) return
    released = true
    if (--current.waiters === 0 && !current.settledAll) current.controller?.abort(new Error("Request gave up"))
  }
  res.on("close", () => { stopTimers(); probeAbort.abort(); if (!res.writableFinished) release() }) //emitted once the response is sent, or when the client goes away first
  //Starts the sources (or joins the cached ones of this episode) and answers when they're done
  const attach = (start, cachedEntry) => {
    current = start()
    fromCache = !!cachedEntry
    current.waiters++
    if (gaveUp) release() //the deadline or the client's hang-up came while the title was being looked up
    //The race (fork): the source the ID names and the other sites run at the same time. Whichever settles it first answers:
    //the own source with enough (fast, the other branch keeps going only to warm the cache), else the others get a short while to add theirs
    current.own?.then(() => {
      const own = current.done[current.ownName]
      if (!own?.length || res.headersSent || responding) return //it failed or found nothing: the others' answer (all) is what we have
      if (IsEnoughStreams(own)) return respond("fast")
      graceTimer = setTimeout(() => respond("grace"), Math.max(0, current.ownDoneAt + OWN_SOURCE_GRACE_MS - Date.now()))
    })
    current.all.then(() => respond("all")) //registered after the own handler: on a cached entry that is already settled a good own answer still goes first
  }
  const cached = streamsCache.get(cacheKey)
  if (cached && Date.now() - cached.time < (cached.ttl ?? STREAMS_CACHE_TTL)) {
    streamsCache.delete(cacheKey); streamsCache.set(cacheKey, cached) //fork: LRU refresh
    console.log(`\x1b[36mUsing cached sources for\x1b[39m ${Validate.SanitizeLog(req.params.videoId)}`)
    attach(() => cached, true)
    return
  }
  streamsCache.delete(cacheKey)
  const startSources = (sources, ownName) => () => {
    const entry = StartSources(sources, ownName, controller)
    streamsCache.set(cacheKey, entry)
    //cancelled sources are recorded as failed, which would hide them from the retry: the next request starts over
    controller.signal.addEventListener("abort", () => { if (streamsCache.get(cacheKey) === entry) streamsCache.delete(cacheKey) }, { once: true })
    if (streamsCache.size > STREAMS_CACHE_MAX) streamsCache.delete(streamsCache.keys().next().value) //drop the oldest
    //an episode without streams (or whose sources all failed) isn't kept, the next request tries again
    entry.all.then(() => { if (MergeStreams(entry).length === 0 && streamsCache.get(cacheKey) === entry) streamsCache.delete(cacheKey) })
    entry.all.then(() => { if (!IsComplete(entry)) entry.ttl = STREAMS_INCOMPLETE_TTL }) //(S-04) a source failed for real
    return entry
  }
  RunWithSignal(controller.signal, () => {
  const videoID = idDetails[0] //We only want the first part of the videoID, which is the IMDB ID, the rest would be the season and episode
  if (idKind === "source") { //If we got an AnimeAV1, Henaojara... specific ID
    const ID = idDetails[1] //We want the second part of the videoID
    const episode = idDetails[2] //undefined if we don't get an episode number in the query, which is fine
    const own = Providers.GetProvider(videoID) //animejara: ids are valid but no provider serves them (disabled upstream)
    if (!own) {
      res.header('Cache-Control', CLIENT_CACHE.failure)
      return res.json({ streams, message: "Unknown source" })
    }
    console.log(`\x1b[33mGot a ${req.params.type} with ${videoID} ID:\x1b[39m ${ID}`)
    console.log('Extra parameters:', Validate.SanitizeLog(res.locals.extraParams))
    //Only the active sources are started (a call starts its requests); a disabled source named by the ID is simply left out.
    //Fork: the ID names ONE site, and its meta has no IMDB id, so the other sites are asked for the same series by title (lib/aliases.ts:
    //cached, equal or near-equal title only). All of them start at once: waiting for the own site first made the aggregation slower
    //(6-9 s against 3-5 s), so the own site is raced against the rest instead (see attach). The ids a client sends as the extra "alt="
    //(published in /meta's behaviorHints.altIds) skip the search
    const sources = {}
    for (const p of Providers.PROVIDER_LIST.filter((p) => isActive(p.key))) {
      const entries = p.key === own.key ? Promise.resolve([{ slug: ID }])
        : alts[p.key] ? Promise.resolve([{ slug: alts[p.key] }]) : Aliases.AliasFor(own.key, ID, p.key, { offline: !isActive(own.key) })
      sources[p.label] = entries.then((found) => {
        if (found.length === 0) throw Error("No search results!") //the site doesn't have this series
        return Providers.StreamsOfEntries(p, found, onlyInternal, episode)
      })
    }
    attach(startSources(sources, own.label))
  } else {
    let episode, season, animeIMDBIDPromise, romajiPromise

    if (idKind === "imdb") { //If we got an IMDB ID
      const ID = videoID //We want the IMDB ID as is
      season = idDetails[1] //undefined if we don't get a season number in the query, which is fine
      episode = idDetails[2] //undefined if we don't get an episode number in the query, which is fine
      console.log(`\x1b[33mGot a ${req.params.type} with IMDB ID:\x1b[39m ${ID}`)
      animeIMDBIDPromise = Promise.resolve(ID)
      if (parseInt(season) !== 0) romajiPromise = relationsAPI.GetRomajiTitle("imdb", ID)
    } else if (videoID === "tmdb") {
      const ID = idDetails[1] //We want the second part of the videoID, which is the kitsu ID
      season = idDetails[2] //undefined if we don't get a season number in the query, which is fine
      episode = idDetails[3] //undefined if we don't get an episode number in the query, which is fine
      console.log(`\x1b[33mGot a ${req.params.type} with TMDB ID:\x1b[39m ${ID}`)
      animeIMDBIDPromise = Metadata.GetIMDBIDFromTMDBID(ID, req.params.type)
      if (parseInt(season) !== 0) romajiPromise = relationsAPI.GetRomajiTitle("themoviedb", ID)
    } else { //a kitsu, mal, anilist or anidb ID (ClassifyVideoId let nothing else through)
      const ID = idDetails[1] //We want the second part of the videoID, which is the kitsu ID
      episode = idDetails[2] //undefined if we don't get an episode number in the query, which is fine
      console.log(`\x1b[33mGot a ${req.params.type} with ${videoID} ID:\x1b[39m ${ID}`)
      const mappings = relationsAPI.GetAniZipMappings(videoID, ID) //one ani.zip call for both the IMDB ID and the romaji title
      animeIMDBIDPromise = relationsAPI.GetIMDBIDFromANIMEID(videoID, ID, mappings)
      romajiPromise = relationsAPI.GetRomajiTitle(videoID, ID, mappings)
    }

    console.log('Extra parameters:', Validate.SanitizeLog(res.locals.extraParams))
    romajiPromise = romajiPromise?.catch((err) => console.error('\x1b[31mFailed getting romaji title:\x1b[39m ' + err))
    animeIMDBIDPromise.then((imdbID) => {
      if (!imdbID || imdbID === "null") throw Error("No IMDB ID")
      let metaProm
      if ((season) && (parseInt(season) === 0) && (req.params.type === "series" || req.params.type === "anime")){
        console.log(`\x1b[33mGot a "special", searching Cinemeta with:`, imdbID, "to get the special's title:\x1b[39m")
        metaProm=Metadata.GetSpecialMeta(imdbID,episode)
      } else {
        metaProm=Metadata.GetMediaMeta(imdbID, req.params.type)
      }
      
      return metaProm.catch((err) => { //only catches error from TMDB or Cinemeta API calls, which we want
        console.error('\x1b[31mFailed on metadata:\x1b[39m ' + err)
        if (!res.headersSent) {
          res.header('Cache-Control', CLIENT_CACHE.failure)
          res.json({ streams, message: "Failed getting media info" })
        }
        throw err //We throw the error so we can catch it later
      })
    }).then((metadata) => Promise.resolve(romajiPromise).then((romaji) => {
      //Sites list anime by their romaji title: try it first, then the provider's (usually English) title, since the
      //romaji sometimes doesn't match a site's naming (e.g. AniList's "SPY×FAMILY" vs the sites' "Spy x Family")
      const searchTerms = [...new Set([romaji, metadata.title].filter(Boolean))].map((title) => ((season) && (parseInt(season) !== 1) && (parseInt(season) !== 0)) ? `${title} ${season}` : title)
      console.log('Search terms:', Validate.SanitizeLog(searchTerms))
      //Fork (S-05): Apotoxin obeys disabled= like the rest (it has no PROVIDERS key, so SourceDisabled is the check)
      const apotoxinp = (apotoxinOn && metadata.imdbID) ? apotoxinAPI.SearchApotoxin(metadata.imdbID, req.params.type, season, episode, onlyInternal) : undefined
      //Fork: if neither romaji nor metadata provided a search term (e.g. an unindexed special), don't invoke StartSources with
      //synthetic "No search terms!" failures that would falsely mark every provider down in /status and ProviderRank
      if (searchTerms.length === 0 && !apotoxinp) {
        stopTimers()
        if (!res.headersSent) {
          res.header('Cache-Control', CLIENT_CACHE.failure)
          res.json({ streams, message: "Failed getting streams", ...Validate.HealthNotice(config) })
        }
        return
      }
      //Runs a source's search/match/streams chain with each search term until one succeeds
      const firstMatch = async (searchFn) => {
        let lastError = Error('No search terms!')
        for (const searchTerm of searchTerms) {
          try {
            return await searchFn(searchTerm)
          } catch (err) {
            lastError = err //this term found nothing on this site, try the next one
            if (err?.code === "SEARCH_BLOCKED") break //don't retry more terms while search is blocked on this host
          }
        }
        throw lastError
      }
      //Fork: one search-and-stream chain for every provider (lib/providers.ts FindEntries/StreamsOfEntries); what makes a site differ
      //(Henaojara's seasons, Latanime's dubs...) is declared on its registry entry
      const sources = {}
      if (searchTerms.length > 0) {
        for (const p of Providers.PROVIDER_LIST.filter((p) => isActive(p.key))) {
          sources[p.label] = firstMatch((searchTerm) => Providers.FindEntries(p, searchTerm, { type: req.params.type, season }).then((entries) => {
            console.log(`\x1b[36mGot ${p.label} entries:\x1b[39m`, Validate.SanitizeLog(entries.map((e) => e.title).join(", ")))
            return Providers.StreamsOfEntries(p, entries, onlyInternal, episode)
          }))
        }
      }
      attach(startSources({ ...sources, ...(apotoxinp && { Apotoxin: apotoxinp }) }))
    })).catch((err) => {
      console.error('\x1b[31mFailed on metadata search because:\x1b[39m ' + err)
      if (!res.headersSent) {
        res.header('Cache-Control', CLIENT_CACHE.failure)
        res.json({ streams, message: "Failed getting media info" })
      }
    })
  }
  })
}
stream.param("type", Validate.ParamType)
stream.param("videoId", Validate.ParamVideoId)
//Configured requests
stream.get("/:config/stream/:type/:videoId/*.json", Validate.ParseConfigMiddleware, HandleLongStreamRequest, HandleStreamRequest)
stream.get("/:config/stream/:type/:videoId.json", Validate.ParseConfigMiddleware, HandleStreamRequest)
//Unconfigured requests
stream.get("/stream/:type/:videoId/*.json", HandleLongStreamRequest, HandleStreamRequest)
stream.get("/stream/:type/:videoId.json", HandleStreamRequest)
/** 
 * Parses the capture group corresponding to URL parameters that stremio might send with its request. Tipical extra info is a dot separated title, the video hash or even file size
 * @param {string} extraParams - The string captured by express in req.params[0] in route {@link stream.get("/:type/:videoId/*.json", HandleLongSubRequest, HandleSubRequest)}
 * @return {Object} Empty if we passed undefined, populated with key/value pairs corresponding to parameters otherwise
 */
function SearchParamsRegex(extraParams) {
  return Validate.ParseStreamExtra(extraParams) //same result, bounded (size, number of parameters)
}

const { isInternal, IsHls, OrderStreams, OrderByHealth, AnnotateStreams, LimitStreams, IsComplete, IsEnoughStreams, StripInternal, DropNonPublicStreams } = require('../lib/streamPolicy.js') //fork: hoster order, health order, measured-rate labels, result cap, completeness

/**
 * Logs how long a source took, from when its search started until it delivered (or failed)
 * @param {string} name - the source's name
 * @param {Promise<Array>} promise - the source's streams
 */
function Timed(name, promise) {
  const start = Date.now()
  return promise.then((value) => {
    console.log(`⏱ ${name.toLowerCase()} ${Date.now() - start}ms`)
    return value
  }, (err) => {
    console.log(`⏱ ${name.toLowerCase()} ${Date.now() - start}ms (failed)`)
    throw err
  })
}

/**
 * Starts tracking the sources: their streams are kept in `done` as they arrive, so we can answer with the ones that did
 * @param {Object<string, Promise<Array>>} sources - each source's streams promise, by its name, in priority order
 * @param {string} [ownName] - the source the requested ID belongs to, if any
 * @param {AbortController} [controller] - cancels the sources' outgoing requests (see HandleStreamRequest)
 * @return {{time: number, names: string[], done: Object<string, Array>, all: Promise, own: Promise|undefined, ownName: string|undefined, ownDoneAt: number|undefined}}
 */
function StartSources(sources, ownName, controller) {
  const names = Object.keys(sources)
  const started = Date.now()
  const entry = { time: started, names, done: {}, settled: {}, endedAt: {}, ownName, controller, waiters: 0, settledAll: false }
  const tracked = names.map((name) => Timed(name, Promise.resolve(sources[name])).then((value) => {
    console.log(`\x1b[36mGot ${value.length} ${name} streams\x1b[39m`)
    entry.done[name] = value
    entry.settled[name] = true
    entry.endedAt[name] = Date.now()
    ProviderStatus.RecordStreamOutcome(name)
    if (value.length) ProviderRank.RecordLatency(name, Date.now() - started) //an empty answer says nothing about speed
    if (name === ownName) entry.ownDoneAt = Date.now()
  }, (reason) => {
    entry.endedAt[name] = Date.now()
    //Fork (S-04): "settled" feeds IsComplete, which picks how long the client keeps the answer. A real failure (HTTP error,
    //timeout) must not count as a complete answer or the client would keep an answer without that source's links for hours;
    //"not on that site" and a cancelled source (given up on, entry dropped from the cache) are final
    if (controller?.signal.aborted || ProviderStatus.IsNotAnOutage(reason)) entry.settled[name] = true
    if (controller?.signal.aborted) return console.log(`⏱ ${name.toLowerCase()} cancelled`) //given up on, not an outage of the site
    ProviderStatus.RecordStreamOutcome(name, reason)
    if (!ProviderStatus.IsNotAnOutage(reason)) ProviderRank.RecordFailure(name) //"not on that site" isn't a failure
    if (reason?.code !== "SEARCH_BLOCKED") console.error(`\x1b[31mFailed on ${name} stream search because:\x1b[39m ` + reason)
  }))
  entry.all = Promise.all(tracked)
  entry.all.then(() => { entry.settledAll = true })
  entry.own = tracked[names.indexOf(ownName)]
  return entry
}

/**
 * @param {{names: string[], done: Object<string, Array>}} entry - see {@link StartSources}
 * @param {string[]} [order] - source ids, highest priority first (see lib/providerRank.ts); sources it doesn't list go last
 * @return {Array} the streams of the sources that got them so far
 */
function MergeStreams(entry, order = []) {
  const position = (name) => { const i = order.indexOf(name.toLowerCase()); return i === -1 ? order.length : i }
  return [...entry.names].sort((a, b) => position(a) - position(b)).reduce((combined, name) => {
    const value = entry.done[name]
    if (!value) return combined
    const lastInternal = combined.findLastIndex(isInternal), lastNewInternal = value.findLastIndex(isInternal)
    if (lastNewInternal === -1) return combined.concat(value) //it has only external links, append them at the end
    if (lastInternal === -1) return value.concat(combined) //the previous ones are only external, prepend it at the start
    return [...combined.slice(0, lastInternal + 1), ...value.slice(0, lastNewInternal + 1), //its internal links after the previous ones
      ...combined.slice(lastInternal + 1), ...value.slice(lastNewInternal + 1)] //and its external links at the end
  }, [])
}

/**
 * Fork: the one line a source-id request logs, with how long each branch took (from when the sources started). The own branch is the source
 * the ID names, the alias branch every other site
 * @param {{time: number, names: string[], done: Object<string, Array>, endedAt: Object<string, number>, ownName: string}} entry - see {@link StartSources}
 * @param {"fast"|"all"|"grace"|"deadline"} why - what let the answer go
 * @return {string}
 */
function RouteLog(entry, why) {
  const ms = (name) => `${entry.endedAt[name] - entry.time}ms`
  const own = entry.names.includes(entry.ownName) ? (entry.endedAt[entry.ownName] === undefined ? "running" : entry.done[entry.ownName] ? ms(entry.ownName) : `${ms(entry.ownName)} (failed)`) : "disabled"
  const others = entry.names.filter((name) => name !== entry.ownName)
  const alias = others.length === 0 ? "no alias" : others.every((name) => entry.endedAt[name] !== undefined) ? ms(others.sort((a, b) => entry.endedAt[b] - entry.endedAt[a])[0]) : "running"
  if (why === "fast") return `⏱ fast path (id ${own}, alias ${alias})`
  const streams = entry.done[entry.ownName]
  const reason = why === "deadline" ? "deadline" : !streams ? "no usable own response" : `sparse own: ${streams.filter(isInternal).length} sources${streams.some(IsHls) ? "" : ", no HLS"}`
  return `⏱ aggregating (${reason}${why === "grace" ? ", grace" : ""}) id ${own}, alias ${alias}`
}

module.exports = stream;
