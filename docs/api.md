# HTTP API

Every endpoint is a `GET` that returns JSON, except `/configure` (HTML) and `/logo.svg` (SVG). All responses carry CORS (`Access-Control-Allow-Origin: *` unless `CORS_ORIGINS` is set; `OPTIONS` answers `204`) and standard security headers (`X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, `Content-Security-Policy`, `Permissions-Policy`, and `Strict-Transport-Security` over HTTPS).

Responses below were captured on 2026-11-20 from a local server (`VERCEL=1 PORT=5416 node dist/index.js`) and trimmed with `…`. Signed tokens inside third-party video URLs were cut. The `curl` of each section is the one that produced it, with the port changed to `5414` as in the README.

**Settings segment.** Every route also exists as `/<settings>/<route>`, where `<settings>` is the query string described in the README's *Configuration* (`disabled`, `order`, `hosters`, `audio`, `maxResults`, `sources`, `externalStreams`, `onAirCatalogs`, `providers`).

**Common path parameters**

| Parameter | Rule | Rejected with |
|---|---|---|
| `:type` | a letter, then letters or digits, at most 16 characters (`series`, `movie`, `anime`, `AnimeAV1`...) | `400 {"message":"Invalid request"}` |
| `:videoId` (stream, meta) | at most 400 characters and 6 `:`-separated parts; no control characters, spaces, `/ \ ? # %` or `..` | `400 {"message":"Invalid request"}` |
| `:videoId` (catalog) | `[a-z0-9\|-]{1,40}` | `400 {"message":"Invalid request"}` |
| season, episode | digits only, at most 5 | `400` |

## `GET /manifest.json`

Also `GET /<settings>/manifest.json`. Parameters: none. The manifest of the addon: identity, catalogs (filtered by settings and ordered by `lib/providerRank.ts`), resources, id prefixes.

```
curl -s http://127.0.0.1:5414/manifest.json
```
```json
{"id":"com.animes.zobber","version":"2.1.0","name":"Animes","logo":"/logo.svg",
 "description":"Catalogues, metadata and streams of anime in Spanish from AnimeAV1, Henaojara, TioAnime, Latanime, JKAnime and MonosChinos.",
 "catalogs":[{"id":"monoschinos","type":"MonosChinos","name":"search results","extra":[{"name":"search","isRequired":true},{"name":"skip","isRequired":false}]},
             {"id":"henaojara","type":"Henaojara", "…":"…"}],
 "resources":["stream",{"name":"meta","types":["movie","series","anime","other"],"idPrefixes":["animeav1:","…"]},"catalog"],
 "types":["movie","series","anime","other"],"idPrefixes":["tt","animeav1:","…"],
 "behaviorHints":{"configurable":true,"newEpisodeNotifications":true}}
```

Catalog ids in the manifest without settings: the search catalogs (`monoschinos`, `henaojara`, `latanime`, `tioanime`, `animeav1`), then the genre catalogs (`henaojara|genres`, `latanime|genres`, `tioanime|genres`, `animeav1|genres`), then `calendar-videos`. Within each group, `lib/providerRank.ts` orders providers using live EMA metrics, falling back to persisted metrics in `data/provider-health.json` on cold start and then the static seed order (`monoschinos`, `henaojara`, `latanime`, `tioanime`, `animeav1`). No On Air catalog is listed unless `onAirCatalogs` asks for it. With `onAirCatalogs=animeav1,tioanime` the manifest adds `animeav1|onair` and `tioanime|onair`. JKAnime's catalogs appear only with `sources=jkanime`.

Errors: `500 "Internal error"` (`no-store`). Cache: `max-age=86400, stale-while-revalidate=86400, stale-if-error=259200`.

## `GET /catalog/:type/:id.json`

Also `/catalog/:type/:id/<extra>.json` and the same under `/<settings>`.

| Part | Meaning |
|---|---|
| `:id` | `<source>` (search), `<source>\|genres` (genre list) or `<source>\|onair` (airing now). Write `\|` as `%7C` in a shell. Sources: `animeav1`, `henaojara`, `tioanime`, `latanime`, `monoschinos`, `jkanime` |
| `<extra>` | `search=<text>` (at most 200 characters), `genre=<name>` (`[a-z0-9-]{1,40}`, up to 5), `skip=<n>` (positive integer, clamped to 10000; anything else is dropped). Join with `&` |
| `GET /catalog/series/calendar-videos/calendarVideosIds=<ids>.json` | the calendar feed: up to 15 comma-separated ids |

```
curl -s 'http://127.0.0.1:5414/catalog/series/animeav1%7Conair.json'
curl -s 'http://127.0.0.1:5414/catalog/series/animeav1/search=naruto.json'
```
Real response of the first call (200 in 0.07 s, 65 items; the On Air lists are read from a local file, so this one makes no request to a site):
```json
{"metas":[{"id":"animeav1:battle-spirits-re-zekkai-no-kuu","type":"series",
  "name":"Battle Spirits [Re]: Zekkai no Kuu",
  "poster":"https://cdn.animeav1.com/covers/4479.jpg",
  "description":" En el tercer año de la era Keihō, existían las llamadas Batallas Eternas, …"}, "…"],
 "message":"Got Anime metadata!"}
```

Errors:

| Code | Body | When |
|---|---|---|
| `400` | `{"message":"Invalid request"}` | bad `:type` or `:id` |
| `404` | `{"metas":[],"message":"Unknown catalog"}` | no such catalog (for example `/catalog/series/nope.json`) |
| `404` | `{"metas":[],"message":"Source is disabled"}` | the source is in `disabled=` |
| `200` | `{"metas":[],"message":"Search unavailable on this host"}` | text search was blocked upstream (`SEARCH_BLOCKED`, e.g. Latanime `/buscar` `403`); cached 5 minutes |
| `200` | `{"metas":[],"message":"Failed getting info"}` | the site failed; cached only 5 minutes |

Cache: `max-age=3600, stale-while-revalidate=3600, stale-if-error=259200`; failure `max-age=300, stale-if-error=259200`; `400`/`404`: `no-store`.

## `GET /meta/:type/:id.json`

Also under `/<settings>`. `:id` is a native id (`animeav1:<slug>`), or an IMDB, TMDB, kitsu, MAL, AniList or aniDB id (the latter are used for the calendar).

```
curl -s http://127.0.0.1:5414/meta/series/animeav1:battle-spirits-re-zekkai-no-kuu.json
```
Real response (200 in 0.74 s; 7 episodes, trimmed to the first):
```json
{"meta":{"name":"Battle Spirits [Re]: Zekkai no Kuu","type":"series",
  "id":"animeav1:battle-spirits-re-zekkai-no-kuu","language":"jpn",
  "poster":"https://cdn.animeav1.com/covers/4479.jpg",
  "background":"https://cdn.animeav1.com/thumbnails/4479.jpg",
  "genres":["Fantasía"],"released":"2026-10-06T00:00:00.000Z",
  "website":"https://animeav1.com/media/battle-spirits-re-zekkai-no-kuu",
  "videos":[{"id":"animeav1:battle-spirits-re-zekkai-no-kuu:1",
             "title":"Battle Spirits [Re]: Zekkai no Kuu Ep. 1","season":1,"episode":1,"number":1,
             "thumbnail":"https://cdn.animeav1.com/screenshots/4479/1.jpg","available":true}, "…"],
  "alternative_titles":["Battle Spirits [Re] 絶界の空"],"links":[{"name":"AnimeAV1","category":"Open in","url":"…"}],
  "trailers":[{"source":"cXd4pKTx2pI","type":"Trailer"}],"releaseInfo":"2026-"},
 "message":"Got AnimeAV1 metadata!"}
```
Errors: `400 {"meta":{},"message":"Invalid ID"}` (unknown or malformed id), `404 {"meta":{},"message":"Source is disabled"}`, `404 {"meta":{},"message":"Unknown source"}`, `404 {"meta":{},"message":"Failed getting <Source> info"}` when neither the source nor the fallback has the anime.

Alternate ids: for a provider's id, `meta.behaviorHints.altIds` lists the same series on the other active providers (`["animeav1:<slug>", "henaojara:<slug>"]`), found by title (see `docs/development.md`, *Aggregation*); `meta.imdb_id` and `meta.imdb` are added when a provider's meta carries a database id that translates to one (none does today). It waits at most 1 s for them: the searches that are still running fill a cache, so the next request has them.

Fallback: when the page of the source an id names fails (for example a Latanime title whose page is now a 404), the other active sources (`disabled=` and `sources=` apply) are asked for the same slug and for a search by the slug's title (without `-latino`, `-castellano`, `-sub-espanol` or `-temporada-N`). The closest title with episodes wins, within 8 s. The answer keeps the requested `id`, its `videos` keep the ids of the source that has them, and its `message` is `Got <Source> metadata from another source!`.

Cache: `max-age=600, stale-while-revalidate=600, stale-if-error=259200` (`max-age=600, s-maxage=900, stale-while-revalidate=600, stale-if-error=259200` when the meta has episodes or is a movie), the same for a fallback answer; failure `max-age=300, stale-if-error=259200`.

## `GET /stream/:type/:id.json`

Also `/stream/:type/:id/<extra>.json` (Stremio sends a video hash and file name there; they are only logged) and the same under `/<settings>`. `:id` is a native id with an episode (`animeav1:<slug>:1`), or `tt…:<season>:<episode>`, `tmdb:<id>:<season>:<episode>`, or `kitsu:`, `mal:`, `anilist:`, `anidb:` with `:<episode>`.

A provider's id (`monoschinos:<slug>:6`) is asked on **every** active provider: the other sites are asked for the same series by the slug each has for it (resolved by title and cached), not by the slug in the id. The extra `alt=henaojara:<slug>,animeav1:<slug>` (the ids `/meta` published) skips that search. A provider marked `deshabilitado` in `data/provider-health.json` is left out unless the settings name it with `providers=<key>`; the answer then carries `"notice": "Requested with providers= although the health check has them disabled (deshabilitado): <key>"` (also on `/catalog` and `/meta`).

The request answers within 12 s (`STREAM_DEADLINE_MS`); see [`architecture.md`](architecture.md#life-of-a-stream-request).

```
curl -s -m 60 http://127.0.0.1:5414/stream/series/animeav1:battle-spirits-re-zekkai-no-kuu:1.json
```
Real response (200 in 2.9 s; 4 streams from 3 sources, 2 shown, tokens cut). The same request a second later took 0.006 s, from the per-episode cache.
```json
{"streams":[
 {"url":"https://strm4.uqload.vc/hls2/02/05848/xbskui4hpexv_,l,n,.urlset/master.m3u8?t=…",
  "name":"Henaojara\nUqload",
  "description":"Battle Spirits [Re]: Zekkai no Kuu Ep. 1\n⚙️ Uqload\n🔗 https://strm4.uqload.vc/…\n🇯🇵🇪🇸",
  "behaviorHints":{"bingeGroup":"henaojara|Uqload","notWebReady":true,
    "proxyHeaders":{"request":{"Referer":"https://uqload.is/","User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/132.0.0.0 Safari/537.36"}}}},
 {"url":"https://a4.mp4upload.com:183/d/…/video.mp4",
  "name":"AnimeAV1\nMP4Upload",
  "behaviorHints":{"bingeGroup":"animeav1|MP4Upload","notWebReady":true,
    "proxyHeaders":{"request":{"Referer":"https://a1.mp4upload.com","User-Agent":"Mozilla/5.0 …"}}}}],
 "message":"Got streams!"}
```
The four streams of that run were `Henaojara\nUqload`, `Henaojara\nMP4Upload`, `TioAnime\nYourUpload` and `AnimeAV1\nMP4Upload`, in that order. Each web stream has `url` (or `externalUrl`), `name`, `description` and `behaviorHints` (Apotoxin torrent streams carry `infoHash` and `sources` instead of `url`); nothing declares resolution, size or codec. `notWebReady: true` and the per-hoster `proxyHeaders` (`Referer`, `User-Agent`) tell the player to send those headers when it fetches the video.

The `name` is `<Source>\n<Hoster>`, with `\n🗣️🎙️(🇲🇽 Latino DUB)` or `(🇪🇸 Castellano DUB)` appended for dubbed streams (a dub whose language the source does not say gets `(DUB)`). External links (only with `externalStreams=true`) carry `externalUrl` instead of `url` and a `⇗ (external)` suffix in the name.

Errors and special answers:

| Code | Body | When |
|---|---|---|
| `400` | `{"message":"Invalid request"}` | the id breaks the path rules above (e.g. `animeav1:..%2Fx:1`) |
| `400` | `{"streams":[],"message":"Invalid ID"}` | well-formed but not an id this addon serves (`foo:bar:1`) |
| `200` | `{"streams":[],"message":"All sources are disabled"}` | every source is in `disabled=` (`max-age=300`, no request to any site) |
| `200` | `{"streams":[],"message":"Failed getting streams"}` | nothing arrived before the deadline or every source failed |
| `200` | `{"streams":[],"message":"Failed getting media info"}` | an external id could not be translated to a title |
| `500` | `{"streams":[],"message":"Internal error"}` | building the answer threw |

Cache: `max-age=10800, stale-while-revalidate=3600, stale-if-error=259200` when there are streams and every asked source had finished; `max-age=20` when a source was still running (early answer or deadline); `max-age=300, stale-if-error=259200` when there are none (`max-age=20` if a source was still running); `no-store` on `400` and `500`.

## `GET /configure`

Also `GET /<settings>/configure` to preselect options. Returns the HTML page that builds the install URL. Headers: `Cache-Control: no-store`, a per-response nonce CSP (`script-src 'nonce-…'; style-src 'nonce-…'; img-src 'self'; connect-src 'self'`) and `Cross-Origin-Opener-Policy: same-origin`. `GET /` redirects to it.

```
curl -s -D - -o /dev/null http://127.0.0.1:5414/configure
```

## `GET /status`

Per-provider health, two signals merged: a live probe of the site's listing page (8 s timeout, `degraded` at 4 s, cached 5 minutes — or 15 s if all probed sources are down; `?fresh=1` forces a re-probe with a 5 s cooldown) and the last real `/stream` failure (15 minutes). Details in the README's *Operations*.

```
curl -s http://127.0.0.1:5414/status
```
```json
{"checkedAt":"<ISO date>","cached":false,
 "providers":{"animeav1":{"ok":true,"ms":412,"state":"online","lastError":null},
              "henaojara":{"ok":false,"ms":null,"state":"down","lastError":"timeout"}, "…":{}}}
```
`state` is `online`, `degraded` or `down`. `lastError` is a short category (`HTTP 403`, `timeout`, `network error`, `stream: timeout`), never a raw error. Errors: `500 {"message":"Internal error"}`. Cache: `public, s-maxage=5` for plain `/status`, `no-store` for `/status?fresh=1` and `500`.

## `GET /healthz`

Liveness only: no scraping and no outgoing request, so it proves the function runs, not that the sites answer.

```
curl -s http://127.0.0.1:5414/healthz
```
```json
{"ok":true,"uptime":4}
```
Cache: `no-store`.

## `GET /logo.svg`

The addon's logo (a 256×256 SVG: rose-to-violet rounded square, white play triangle), served by the addon so the manifest points at nothing external. Content type `image/svg+xml`; `Cache-Control: public, max-age=604800, immutable`.

```
curl -s http://127.0.0.1:5414/logo.svg
```

## Other errors

| Code | Body | When |
|---|---|---|
| `404` | `{"message":"Not found"}` | no route matched (`no-store`) |
| `429` | `{"message":"Too many requests"}` + `Retry-After` | more than `RATE_LIMIT_PER_MIN` (120) requests in a minute or `RATE_LIMIT_PER_SEC` (20) in a second from one IP, per instance; the manifest and `/logo.svg` are not counted. `Retry-After` is the wait in seconds |
| `400` | `{"message":"Invalid request"}` | a malformed `%` escape in the path |
| `500` | `{"message":"Internal error"}` | an unhandled error; the detail goes to the log only |

## Cache header summary

| Response | `Cache-Control` |
|---|---|
| manifest | `max-age=86400, stale-while-revalidate=86400, stale-if-error=259200` |
| catalog (ok, at least one title) | `max-age=3600, s-maxage=300, stale-while-revalidate=3600, stale-if-error=259200`; an empty list: the same without `s-maxage` |
| meta (ok, with episodes or a movie) | `max-age=600, s-maxage=900, stale-while-revalidate=600, stale-if-error=259200`; a meta with no episodes yet: the same without `s-maxage` |
| stream (with streams, all sources finished) | `max-age=10800, stale-while-revalidate=3600, stale-if-error=259200` |
| stream (a source still running) | `max-age=20` |
| any failure the site caused | `max-age=300, stale-if-error=259200` |
| `/status` (plain) | `public, s-maxage=5` |
| `/configure`, `/status?fresh=1`, `/healthz`, every `4xx` and `5xx` of the addon | `no-store` |
| `/logo.svg` | `public, max-age=604800, immutable` |

The values come from `lib/clientCache.ts` and the routes. `s-maxage` is for the CDN (Vercel) only and is added to successful, non-empty catalog and meta answers plus plain `GET /status` (`s-maxage=5`); failures never carry it, so the CDN does not keep them. The settings are part of the URL path, so each configuration is its own CDN key. `/stream` is never edge-cached (its links expire).
