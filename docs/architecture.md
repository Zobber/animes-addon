# Architecture

How a request travels through the addon, how the code is split, and where the TypeScript migration stands. File names are given so you can verify every detail directly in the codebase.

## Request flow

```mermaid
flowchart LR
  C[Client<br/>Stremio / Nuvio] -->|GET /manifest.json| M[app.js<br/>manifest + /configure]
  C -->|GET /catalog/...| CAT[routes/catalog.js]
  C -->|GET /meta/...| META[routes/meta.js]
  C -->|GET /stream/...| ST[routes/streams.js]
  CAT --> SC
  META --> SC
  ST --> SC[Scrapers<br/>routes/animeav1, henaojara,<br/>tioanime, latanime,<br/>monoschinos, jkanime*, apotoxin]
  ST -. other ids .-> REL[routes/relations.js<br/>routes/metadata_copy.js<br/>ani.zip, AniList, TMDB, Cinemeta]
  REL --> SC
  SC -->|every request| HTTP[lib/http.ts<br/>cache, per-site limit,<br/>timeout, public-URL filter]
  HTTP --> SITE[(Anime sites)]
  SC --> SP[lib/streamParsing.ts<br/>embed page to direct link]
  SP --> HOST[(Hosters<br/>MP4Upload, YourUpload, Uqload)]
  SC -.-> DC[lib/diskCache.ts<br/>onair*.json]
```

`*` JKAnime is opt-in (`sources=jkanime`). The dotted arrow from `streams.js` is used only when the id is not a native source id (`tt...`, `tmdb:`, `kitsu:`, `mal:`, `anilist:`, `anidb:`): those are translated to an IMDB id and a title first, then every active source is searched for that title.

1. **Manifest** (`app.js`): lists the catalogs of the active sources, in the order given by `lib/providerRank.ts`. With a settings segment, `disabled`, `onAirCatalogs`, `sources` and `order` shape it.
2. **Catalog**: one scraper call (search, genre, or the saved "On Air" list). `skip` is converted to a page number (20 items per page on AnimeAV1 and TioAnime, 24 on Henaojara, 30 on Latanime, MonosChinos and JKAnime).
3. **Meta**: the show's episodes (and, for external ids, TMDB/Cinemeta data) in Stremio's format.
4. **Stream**: described below.
5. **Scraper**: a module of `routes/` that downloads and parses one site. Every request it makes goes through `lib/http.ts`.
6. **Hoster**: the video host the site embeds. Only MP4Upload, YourUpload and Uqload are resolved to direct links (`lib/streamParsing.ts`, `downloadStreams`).

## Life of a `/stream` request

```
client GET /stream/series/animeav1:<slug>:1.json
   |
   v
validate id (400 if bad) --> active sources (disabled=/sources=) --> none? answer "All sources are disabled"
   |
   v
cache key = type/id/onlyInternal/active-sources/apotoxinOn/altKey
   |
   +-- hit and younger than 10 min (60 s if incomplete) --> join the cached entry (nothing is scraped again)
   |
   +-- miss --> start one scrape per active source, in parallel
   |            (each logs "⏱ <source> <ms>ms", records latency or failure)
   |
   |   t = 0 ----------------------------------------------------------- t = 12 s
   |   |  source A done (the one the id names, with streams)                 |
   |   |      \__ fast path if enough playable + HLS, else 3.5 s grace __/   |
   |   |                                                                     |
   |   '-- first of ----------------------------------------------------- . ---'
   |        (1) every source answered
   |        (2) own source fast path, or own source + 3.5 s grace    --> answer()
   |        (3) STREAM_DEADLINE_MS (12 s) elapsed
   v
answer(): merge what has arrived
   - sources ordered by order= then learned default
   - direct links first, external links last
   - hosters= moves matching streams to the front; without it, YourUpload goes before MP4Upload and Uqload
   - audio= then promotes the dub languages it lists (stable, nothing dropped, external links stay behind playable ones)
   - maxResults= keeps only the first n
   - streams found, every source had finished: Cache-Control max-age=10800
   - streams found, a source still running (early answer or deadline): Cache-Control max-age=20
   - none found:    Cache-Control max-age=300 (max-age=20 if a source is still running) and "Failed getting streams"

A source that missed the deadline keeps running (up to REQUEST_TIMEOUT_MS = 25 s) and
fills the cached entry, so the next request for the episode answers at once with it.
An entry that ends with no streams is deleted from the cache.
```

Constants live at the top of `routes/streams.js`: `STREAM_DEADLINE_MS` (12000), `OWN_SOURCE_GRACE_MS` (3500), `PROBE_MARGIN_MS` (300), `STREAMS_CACHE_TTL` (10 min), `STREAMS_INCOMPLETE_TTL` (60 s), `STREAMS_CACHE_MAX` (200 episodes, oldest dropped first). Whichever path answers first clears the timers (`stopTimers`), including when the client hangs up.

Not verified: whether a Vercel instance keeps running a late source after the response is sent. A serverless runtime may freeze the process once it answers, in which case the background fill would not complete there. Locally it does.

## `lib/` (TypeScript) against `routes/` (JavaScript)

| Folder | Language | What it holds |
|---|---|---|
| `lib/` | TypeScript, strict | shared infrastructure: `http.ts`, `validate.ts`, `rateLimit.ts`, `safeUnpack.ts`, `diskCache.ts`, `clientCache.ts`, `pagination.ts`, `providers.ts`, `providerHealth.ts`, `providerRank.ts`, `providerStatus.ts`, `aliases.ts`, `titleMatch.ts`, `streamParsing.ts`, `streamPolicy.ts`, `streamProbe.ts`, `streamTypes.ts` |
| `routes/` | mostly JavaScript | the Express routers (`streams.js`, `catalog.js`, `meta.js`) and the older scrapers (`animeav1.js`, `henaojara.js`, `tioanime.js`, `latanime.js`, `apotoxin.js`, `relations.js`, `metadata_copy.js`) |
| `routes/*.ts` | TypeScript | the newer pieces: `jkanime.ts`, `monoschinos.ts`, `status.ts` |
| root | JavaScript | `app.js` (the Express app, exports it) and `index.js` (listens and refreshes "On Air") |

`tsc -p tsconfig.json` compiles everything (`allowJs: true`, `checkJs: false`, `strict: true`) into `dist/`, which is git-ignored. So the JavaScript is not type-checked, only copied; the TypeScript is. `require("./lib/http.js")` in a `.js` file resolves in `dist/`, where the compiled `lib/http.js` exists. That is why `node index.js` from the root fails (`lib/*.js` does not exist there) and the real entry is `node dist/index.js`. Vercel's `api/index.js` loads `../dist/app`.

Migration state: all modules in `lib/` are TypeScript, as are three files in `routes/` (`jkanime.ts`, `monoschinos.ts`, `status.ts`). Still JavaScript: `app.js`, `index.js`, `routes/streams.js`, `catalog.js`, `meta.js`, `relations.js`, `metadata_copy.js` and the five JS scrapers (`animeav1.js`, `henaojara.js`, `tioanime.js`, `latanime.js`, `apotoxin.js`). `npm run typecheck` (`tsc --noEmit`) covers the TypeScript; `npm test` builds and runs the offline test suite (see [`development.md`](development.md)).

## Cross-cutting pieces

- **Ranking** (`lib/providerRank.ts`): two separate orders, one for catalogs and one for streams. Cold starts inherit persisted latency and catalog-size metrics from `data/provider-health.json` (falling back to the static seed table), then refine from live EMA latency (minimum samples, 20% hysteresis). A source that fails goes last for 5 minutes. The user's `order=` always wins. In memory, per instance.
- **Provider status** (`lib/providerStatus.ts`, `routes/status.ts`): the last real stream outcome of each provider, overlaid on `/status` probes.
- **Validation** (`lib/validate.ts`): `ClassifyVideoId` is the only place that decides what an id is; routes answer `400` on `unknown`.
- **HTTP wrapper** (`lib/http.ts`): installed once in `app.js` as `globalThis.fetch`; every scraper therefore gets the cache, per-site limit (2 at once), timeout and public-URL check without importing anything.
- **Disk** (`lib/diskCache.ts`): only the "On Air" lists are written, best effort (the project folder is read-only on Vercel; falls back to the OS temp dir).
