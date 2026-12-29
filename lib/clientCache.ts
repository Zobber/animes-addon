//What Stremio clients may keep (Cache-Control). Metas list the episodes, so they must refresh soon after one airs;
//an empty answer (e.g. an episode the sites haven't uploaded yet) must not stick for a day.
//Before, everything was kept a day plus another day stale (catalogs 3 days), so a new episode could take up to
//2 days to show up.
const clientCache = {
  meta: "max-age=600, stale-while-revalidate=600, stale-if-error=259200",
  catalog: "max-age=3600, stale-while-revalidate=3600, stale-if-error=259200",
  streams: "max-age=10800, stale-while-revalidate=3600, stale-if-error=259200",
  //Fork: a /stream answer built while some source was still running (the deadline or the early answer) must be asked again soon
  streamsPartial: "max-age=20",
  failure: "max-age=300, stale-if-error=259200",
  //Fork: the same as catalog/meta plus s-maxage, so Vercel's CDN keeps a successful, non-empty answer and the next user (or the
  //next cold instance) does not pay the scrape. The settings travel in the URL path, so every config is its own CDN key.
  //Shorter than the client's max-age on purpose: the CDN is shared by everyone, a stale list there hurts all of them
  catalogEdge: "max-age=3600, s-maxage=300, stale-while-revalidate=3600, stale-if-error=259200", //5 min fresh at the edge
  metaEdge: "max-age=600, s-maxage=900, stale-while-revalidate=600, stale-if-error=259200", //15 min: episode lists change slowly
  //Fork (audit B2): GET /status without ?fresh=1. Its guards (one round of probes at a time, the 5 s floor) live in each instance's
  //memory; 5 s at the edge lets Vercel's CDN absorb concurrent requests across instances. Not kept by the browser (no max-age)
  statusEdge: "public, s-maxage=5",
}
//callers do `require("./lib/clientCache")` and use the object itself, so keep the CommonJS shape
export = clientCache
