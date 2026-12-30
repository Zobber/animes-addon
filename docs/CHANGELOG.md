# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/). The version is the one in `package.json` and in the manifest (`app.js`).

## [Unreleased]

### Security
- Closed opt-in bypass for `jkanime` in `/catalog`, calendar filtering, and `/meta` by enforcing `Validate.SourceActive`.
- Hardened SSRF checks in `lib/http.ts`: blocked/validated IPv4-translated (`::ffff:0:a.b.c.d`), `::ffff:0:0:a.b.c.d`, benchmarking (`2001:2::/48`), and RFC 9637 (`3fff::/20`) IPv6 ranges; rejected backslashes, whitespace, and userinfo in UDP/tracker URLs; shared a single timeout deadline across redirects and `429` retries; bypassed shared cache for `Authorization`/`Cookie`/`Range` requests and keyed `Referer`.
- Hardened rate limiting (`lib/rateLimit.ts`): canonicalized IPv6 buckets by `/64` prefix and rejected non-finite `RATE_LIMIT_*` env values (`Infinity`).
- Rejected `"."` path segments in `IsSafeSlug`/`IsSafeVideoId`, validated numeric `kitsuID` in `routes/relations.js`, and checked both `url` and `externalUrl` in `DropNonPublicStreams`.
- Rate limit (H6): two token buckets per IP (`120/min`, `20/s`), excluding manifest and `/logo.svg`.
- DNS rebinding (H2): outgoing connections pin DNS results via `undici.fetch` and `CreateHostGuard`.
- Secret scanning added to the GitHub publishing script; noreply commit identity enforced.

### Fixed
- Handled startup `refreshAiring()` rejections in `index.js` to avoid crashing Node 22+.
- Propagated `type: "movie"` in TioAnime filtered searches (`type[]=1`) for cross-provider movie alias matching.
- Fixed `GetYourUploadLink` quote capture and hoisted `isWebUrl` in `lib/streamParsing.ts`; anchored TLD stripping in `getServerTitle`.
- Removed stray surrounding quotes from `ALPHABET_95` in `lib/safeUnpack.ts`.
- Aligned `/status` and `/configure`: HTTP `403`/`404`/`410` probes report `down`, `degraded` renders distinctly in amber, and SSR skips redundant initial `/status` fetch.
- Added request abort propagation to `/catalog`, skipped `ProviderRank` latency updates for `|onair` disk reads, sanitized calendar `links`, omitted empty `genre: []` in `ParseCatalogExtra`, and excluded `401`/`403` from `DefiniteMiss`.
- Added 10-min AniList `403` circuit breaker, mapped `anime` → `series`/`tv` for Cinemeta/TMDB, skipped `romajiPromise` for season `0` specials, fixed `yourupload` → `vidcache.net` alias, avoided `./` writes on Vercel in `lib/diskCache.ts`, and guarded `defaultVideoId` / `epNumber: 0` / relative Latanime posters.
- QA hardening follow-up: calendar rate-limit bypass on uppercase paths/trailing slashes, empty slug/segment guards, prototype key guards in `ParseCatalogExtra`, `disabled=apotoxin` cache key isolation, Henaojara `background` URL, and Latanime `<h1>` / `/buscar` `403` (`SEARCH_BLOCKED`) handling.
- Added TMDB v3 API key (`?api_key=`) alongside v4 Bearer token support (`TMDB_API_READ_TOKEN` / `TMDB_API_KEY`).
- Fixed MP4Upload `vjs10` `<video src>` extraction, `/meta` cross-source fallback on 404, and non-outage health check verdicts.

### Changed
- **Stream probing off by default (`STREAM_PROBE_MS=0`):** avoids datacenter throttling bias while remaining configurable.
- **Audio dub priority (`audio=`):** promotes separate dubbed entries (`latino`, `castellano`) without dropping unlabelled streams.
- **Documentation & assets:** added standalone `public/logo.svg`, redesigned `README.md`, polished `CONTRIBUTING.md`, synced living docs with runtime, and removed superseded review notes (`provider-order.md`, `security-review-b.md`, `review-plan.md`, `feature-proposals.md`) and `docs/assets/code-opinions.jpg`.

### Added
- **Provider registry** (`lib/providers.ts`) driving routes, aggregation, `/status`, ranking, validation, and manifest prefixes.
- **Cross-provider alias matching** (`lib/titleMatch.ts`, `lib/aliases.ts`) publishing `behaviorHints.altIds` on `/meta` and supporting `alt=` on `/stream`.
- **Provider health tracking** (`lib/providerHealth.ts`, `data/provider-health.json`) with `providers=` override support.
- **Optional throughput probe** (`lib/streamProbe.ts`, `OrderByHealth`, `AnnotateStreams`) measuring MP4/HLS speed when `STREAM_PROBE_MS > 0`.

## [2.1.0] - 2026-11-20

### Added
- `tools/prueba-disabled.mjs`: nine checks of the `disabled=` logic (`ParseDisabled`, `ActiveSources`, `CatalogSource`, `SourceDisabled`).
- `/configure` warns when every source is switched off.

### Changed
- **`disabled=` now works.** The panel already wrote `disabled=...` into the install URL but no server code read it. Now the manifest drops the catalogs of disabled sources, `/stream` starts only the active sources (the per-episode cache key follows the active set), `/catalog` and `/meta` of a disabled source answer `404`, and a config with every source disabled gets `{"streams":[],"message":"All sources are disabled"}` at once, without a request to any site.

### Removed
- **`audio=` option.** The streams are single-audio MP4 or HLS files, so there is no audio track to choose. The server ignores the parameter and `/configure` no longer offers it.

## [2.0.0] - 2026-11-20

### Changed
- **Own identity.** The manifest `id` is now the literal `com.animes.zobber` (it no longer follows `package.json`) and the upstream signature (`stremioAddonsConfig`) and its background image are gone from the manifest. Anyone who installed an earlier build under another id has to install this one again; the old and new entries are independent addons.

### Added
- **Logo served by the addon.** `GET /logo.svg` returns an inline SVG, so the manifest's `logo` points at the addon itself (`/logo.svg`, cached for a week as `immutable`) instead of an external host.
