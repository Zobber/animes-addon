# Development guide

For people changing the code. The golden rule of the project: **do not break the 12 s deadline of `/stream`** (`STREAM_DEADLINE_MS` in `routes/streams.js`) nor the way sources are ordered. Any change to `routes/streams.js` or to an extractor is tested with the `curl` checks below.

## Build and run

```
npm ci                          # exact versions from package-lock.json
npm run build                   # tsc -p tsconfig.json: compiles lib/, routes/, app.js, index.js into dist/
npm run typecheck               # tsc --noEmit: type errors only, writes nothing (exit code 0 = clean)
VERCEL=1 PORT=5414 node dist/index.js &
```

- Run `dist/index.js`, never the root `index.js`: `lib/` is TypeScript, so `lib/*.js` exists only in `dist/`. Rebuild after every change (`dist/` is git-ignored and goes stale; `npm run devStart` rebuilds nothing, it only restarts `dist/index.js`, so run `npm run build -- --watch` in another terminal if you want live changes).
- `VERCEL=1` skips the startup refresh of the "On Air" lists, which otherwise sends requests to every site. Leave it out when you are working on those lists.
- Kill the test server when you finish (`kill %1`, or the PID you started).
- `TMDB_API_READ_TOKEN` or `TMDB_API_KEY` (in `.env`, never committed) is read from the environment for metadata; both v4 Read Access Tokens (JWT sent via `Authorization: Bearer`) and v3 32-char hex API keys (sent via `?api_key=`) are accepted. Without it the title lookup falls back to Cinemeta.

## Automated checks

Run `npm test` to compile (`npm run build`) and execute all 21 offline test suites in `tools/prueba-*.mjs`, or run individual checks:

| Check | Command | Expected |
|---|---|---|
| Types | `npx tsc --noEmit` | no output, exit `0` |
| `disabled=` logic | `npm run build && node tools/prueba-disabled.mjs` | `10 checks passed` (it loads `dist/lib/validate.js`, so build first) |
| SSRF guard (names, redirects) | `npm run build && node tools/prueba-ssrf.mjs` | `29 checks passed` (offline: fake resolver and fetch) |
| Atomic cache writes | `npm run build && node tools/prueba-diskcache.mjs` | `7 checks passed` (works in throwaway temp folders) |
| P.A.C.K.E.R. budget | `npm run build && node tools/prueba-unpack.mjs` | `10 checks passed` (about 8 s: two checks run the original package in a child process with a timeout) |
| No credentials in tracked files | `node tools/scan-secrets.mjs` | `✓ no credentials (N files scanned)`, exit `0`; it scans `git ls-files` for GitHub tokens, TMDB-style keys, bearer tokens and `user:pass@` URLs |
| Audio priority (`audio=`) | `npm run build && node tools/prueba-audio.mjs` | `15 checks passed` (offline: parser, order and the dub marker in the name) |
| Title matching and alias cache | `npm run build && node tools/prueba-emparejamiento.mjs` | `24 checks passed` (offline: what counts as the same series on another site, and that the resolution is cached and bounded) |
| Provider health | `npm run build && node tools/prueba-salud.mjs` | `27 checks passed` (offline: the 2-failures / 2-greens state machine, how a probe is judged, how the channel reads and applies `data/provider-health.json`) |
| Handler loads | `node -e "console.log('handler:', typeof require('./api/index.js'))"` | `handler: function` (needs `dist/`) |
| Manifest | `curl -s -o /dev/null -w 'manifest %{http_code} %{time_total}\n' http://127.0.0.1:5414/manifest.json` | `200`, under 0.3 s |
| First stream | `curl -s -m 60 -o /tmp/d1.json -w 'stream %{http_code} %{time_total}\n' 'http://127.0.0.1:5414/stream/series/animeav1:battle-spirits-re-zekkai-no-kuu:1.json'` | `200`, about 3-5 s (2.9 s measured on 2026-11-20) |
| Cached stream | the same URL again | `200`, usually under 100 ms (6 ms measured) |

A first `stream` over 15 s means the deadline failed: look at the `⏱` lines of the server log to see which source blocked. A fast answer with an empty `streams` array is a different thing: the sources had nothing for that episode. Inspect `/tmp/d1.json`: it should contain `"message":"Got streams!"`.

### Live smoke test

`node tools/smoke.mjs` checks that a running addon still serves (production by default, `https://animes-addon.vercel.app`): the manifest (`200`, `id com.animes.zobber`), one catalog per provider the manifest publishes (at least one title), a meta with episodes and a stream with at least one source, each with its time in ms. It prints a summary per provider and exits `1` if any check fails (`2` for a bad argument). It needs the network, uses no dependencies and sends nothing anywhere else.

```
node tools/smoke.mjs                                   # production
node tools/smoke.mjs --base http://127.0.0.1:5414      # a local server
node tools/smoke.mjs --base https://host/disabled=latanime   # a settings segment works too
node tools/smoke.mjs --id animeav1:kimetsu-no-yaiba:1  # another episode for the meta and stream checks
```

Notes: requests run one at a time (the sites rate-limit); a `stream` over 15 s fails the check, since it means the 12 s deadline broke; it only reads the plain catalog of each provider (never a genre filter) and skips any catalog that looks adult, so the "+18" sections are never probed. A cold catalog can take 8-13 s on Vercel (a cold start plus the scrape), which is expected; each check allows 60 s.

For every new check you add, put it in `tools/` as a plain Node script that exits non-zero on failure and does not need the network, like `prueba-disabled.mjs`.

## Adding a provider

A provider is a scraper module plus **one entry in the registry** (`lib/providers.ts`, `REGISTRY`). The catalog, meta and stream routes, the aggregation by title, `/status`, the ranking seed, the opt-in list, the id prefixes, the On Air refresh and the health probe all read that entry; none of them names a provider, and no route has an `if (key === "x")` for one. Reference implementations: `routes/monoschinos.ts` (the smallest, TypeScript) and `routes/animeav1.js`.

1. **Write the scraper** in `routes/<site>.ts`. Export what the registry calls: a search (`Search<Site>(term, type)` returning `{title, slug, poster, type, ...}`), `GetItemStreams(slug, onlyInternal, episode)` returning the list of streams (build them with `GetStreamLinks` from `lib/streamParsing.ts` so names, `proxyHeaders` and the `http(s)`-only filter stay uniform), `GetAnimeBySlug(slug)` for the meta (with `videos` that carry `number` and, for upcoming ones, `available: false`), and an airing list: `GetAiringAnime`, `GetAiringAnimeFromWeb`, `UpdateAiringAnimeFile` and `AiringCacheFile` (write only through `lib/diskCache.ts`; the disk is read-only on Vercel). Use the global `fetch` (already wrapped by `lib/http.ts`); never `require("unpacker")` directly (use `lib/safeUnpack.ts`); every URL taken from third-party HTML goes through `AssertPublicUrl`. **Never scrape the adult ("+18") sections.**
2. **Add one entry to `REGISTRY`** in `lib/providers.ts` (copy `monoschinos`, the plainest): `key` (the id used in URLs), `label`, `defaultActive` (`false` makes it opt-in like JKAnime, for a site that blocks datacenter IPs), `pageSize` (results per catalogue page), `listingUrl` (a public listing page, for `/status`), `seed` (catalogue size and the rank it earns), the airing functions and cache file, and the five adapters `catalog`, `search`, `meta`, `streams`. Add a *declared field* for any way the site differs, never a branch in a route: `searchIgnoresType`, `sameSeasonOnly` (every season is its own entry), `versions` (each dub is its own entry), `searchBase`, `skipCandidate`, `pickMatches`, `nativeMeta` (its meta can stand in for an AniList/MAL id's), `inCalendar`, `externalIds`. `npx tsc --noEmit` fails until the entry is complete, and the key then flows by itself into `ProviderKey`, `PROVIDERS`, `ParseOrder`, `ParseDisabled`, `ActiveSources`, `SOURCE_PREFIXES`, `/status`, the ranking seed and the manifest's `idPrefixes`.
3. **Add its catalogs to the manifest** in `app.js` (`id` = the key, `type` = the label, `extra`, plus the `|genres` and `|onair` variants). This is the one piece that stays by hand: the genre lists are site-specific manifest content and the manifest's identity is kept fixed.
4. **Verify** with `npm run build`, `node tools/prueba-disabled.mjs` and the other `tools/prueba-*.mjs`, `node tools/scan-secrets.mjs`, the `curl` checks above using one of the new provider's ids (the new source must not move the first answer past the deadline), `/status` (the provider appears) and `node tools/salud-proveedores.mjs --dry-run --only=<key>`, which runs the same three questions the health check asks: does the catalogue answer, does a meta parse, does a sample episode give a source with bytes.

Conventions: code comments in English, commit messages in English, one branch per change (never work on `main`, which deploys), no new dependencies and no major version bumps unless asked, and mark fork-added code with a comment, as `lib/validate.ts` does.

## Aggregation: the same series on every provider

A provider's own id (`monoschinos:tensei-goblin-dakedo-shitsumon-aru-sub-espanol:6`) names one site, and no site's page carries an IMDB, MAL or AniList id, so a client that opens a show from one row would ask only that site. `lib/aliases.ts` finds the same series on the other active providers by title: `lib/titleMatch.ts` normalizes (no accents, case, `(TV)`, `Sub Español`, `Latino`, a loose year; `Season 2`, `Temporada 2`, `2nd Season`, `S2` and a bare `2` are one) and accepts only an **equal** normalized title or a **near-equal** one (the same words, a slip inside one, no more than two characters apart). A different season or part, a movie/OVA/special marker, a different type or an extra word (`Dragon Ball` / `Dragon Ball Z`, `Tokyo Ghoul` / `Tokyo Ghoul:re`) never matches. Two equal titles on one site are told apart by the episode count when both declare one. The result is cached per (series, provider): 6 h found, 30 min not found, 300 series, one search however many episodes ask, nothing remembered when the search itself failed (network).

`/meta` publishes the result in `behaviorHints.altIds` (`["animeav1:<slug>", "henaojara:<slug>"]`) and, when a provider's meta carries a database id that translates to an IMDB id (`externalIds` in its registry entry; none does today), `imdb_id` and `imdb`. `/stream` asks every active provider for the slug it has and also accepts the stream extra `alt=henaojara:<slug>,animeav1:<slug>`. After the source the id names answers, the others get 3.5 s (`OWN_SOURCE_GRACE_MS`, was 1.5 s because they now start from a search); the 12 s deadline is unchanged.

## Provider health

`node tools/salud-proveedores.mjs [--dry-run] [--only=a,b]` probes every registry entry (`Probe` in `lib/providers.ts`) and updates `data/provider-health.json` and `docs/provider-health.md`. Per provider the file has `{estado: ok | degradado | deshabilitado, desde, ultimaRevision, fallosSeguidos, aciertosSeguidos, ultimoError}`. Rules (`NextHealth` in `lib/providerHealth.ts`, checked by `tools/prueba-salud.mjs`):

- **`deshabilitado`** after 2 reviews in a row (at least 1 h apart) with a hard failure of the provider: HTTP 4xx/5xx from the site, a meta that does not parse, or sources none of which delivered a byte. Back to `ok` after 2 reviews in a row in green.
- **`degradado`** after 2 consecutive reviews where all sources are slow (below 150 KB/s) or the live airing sample returns no playable link (the newest episode often has no hoster upload yet). It informs and never disables; it also breaks a streak of failures, and it is not green.
- A failure of the prober itself (DNS, `ECONNRESET`, a timeout, HTTP 429) is `inconcluso`: it moves no counter.
- The sample is taken live (the first airing shows, their first and last episode), so there is no slug to go stale, and one show without sources is not the provider's fault: up to three are tried.

The channel reads the file (reloaded every minute; a missing or malformed file means everything is on) and leaves a `deshabilitado` provider out of the manifest, `/catalog`, `/meta` and `/stream`, also as the alias of another provider's series. `providers=<key>` in the settings brings one back by name, and the answer then carries a `notice` saying it is disabled. There is no schedule: whoever runs the command schedules it (the task is daily in the plan). The function needs `data/**` in its bundle (`includeFiles` in `vercel.json`); **not verified on Vercel**.

## Publishing to GitHub

A private repository is the source of truth (full history, internal notes, `tools/`). GitHub (`Zobber/animes-addon`) receives allow-listed snapshot commits holding only the files needed to build, run and document the app (`api/`, `app.js`, `index.js`, `lib/`, `routes/`, `views/`, `data/`, `public/`, public `docs/`, `README.md`, `CONTRIBUTING.md`, `LICENSE`, `package*.json`, `tsconfig.json`, `vercel.json`). Internal notes and `tools/` are never published.

- **There is no `github` remote in this clone, on purpose.** A plain `git push github main` would publish the whole repository with its history. Do not add the remote back.
- The only way to publish is `bash tools/publish-github.sh` (run it from a clean `main`). It checks the tree is clean, the branch is `main` and `npx tsc --noEmit` passes; extracts the allow-list from `HEAD` (`git archive`); commits `deploy: <short sha> <subject>` on top of the current GitHub `main` tip (no `--force`); pushes it to GitHub `main`; and verifies through the GitHub API that `CLAUDE.md` and `tools/` are absent and that the published commit matches.
- `bash tools/publish-github.sh --dry-run` prints the files and the total size without touching the network.
- The token is read from outside the repo by `GIT_ASKPASS`; it is never in the script, the remote URL or `.git/config`.
- If Vercel needs a new file at build or run time, add it to the `WHITELIST` in the script (with a comment saying why); everything not listed is left out.

## Known traps

- **The `Referer` of MP4Upload.** The direct MP4 link is on a numbered host (`a4.mp4upload.com:183/...` in the captured example), but the stream is returned with `proxyHeaders.request.Referer = "https://a1.mp4upload.com"`, hard-coded at `lib/streamParsing.ts:72`. The player must send that header when it fetches the file. Changing it, or testing the link with a client that ignores `proxyHeaders`, is the first thing to suspect when "the stream resolves but does not play". I did not test what the host answers without the header. Every hoster has its own `Referer` rule in the same function (YourUpload `https://yourupload.com`, Uqload the embed origin).
- **Cloudflare against JKAnime and Latanime `/buscar` from a datacenter.** JKAnime answers `403` across the whole site to datacenter IPs (Vercel, CI runners), even though it works from a residential connection; that is why it is opt-in (`sources=jkanime`) and absent from the default manifest, `/stream`, `/status` probes on Vercel, and startup On Air refreshes. Latanime's `/emision`, `/animes?genero=`, `/anime/` and `/ver/` work on Vercel, but Cloudflare blocks `/buscar` with `403`; `SearchLatanime` pauses text search for 10 minutes per instance after a `403` and routes suppress error logs and outage flags for `SEARCH_BLOCKED`. Do not try to bypass Cloudflare; if you must run full search for those sites, route through a residential connection.
- **A change in a provider's HTML fails silently.** A scraper whose selectors stopped matching throws inside its own promise; `/stream` just answers without that source and the client shows fewer links, with no error. The only evidence is a `⏱ <source> <ms>ms (failed)` line in the log, and `/status` after a real failure. After touching a scraper, or when users report "fewer streams", read the log; do not trust the HTTP status, which stays `200`.
- **Failures that are not outages.** `No search results`, `No streams` and `Empty response` mean "this show is not on that site" and are not recorded as failures (`lib/providerStatus.ts`), so a site whose markup changed and now returns nothing looks healthy in `/status`. Compare with the site by hand.
- **Slow sources.** Henaojara can take 6-20 s. Never make `/stream` wait for it; late results land in the per-episode cache.
- **Read-only disk on Vercel.** Write files only via `lib/diskCache.ts`; never assume a write worked.
- **Per-instance memory.** The page cache, episode cache, rate limit and learned order disappear on a cold start and differ between instances. A bug that "only happens sometimes" on Vercel is often this.
- **`unpacker`** hangs on hostile input and is kept only as a `devDependency` reference for `tools/prueba-unpack.mjs`; runtime code uses the bounded linear decoder in `lib/safeUnpack.ts`.
- **Ids.** Never validate an id with a hand-written prefix check: use `ClassifyVideoId` (`lib/validate.ts`); that is where earlier bugs came from.
