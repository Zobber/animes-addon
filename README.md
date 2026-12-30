<div align="center">

<img src="public/logo.svg" alt="Animes logo" width="112" height="112" />

# Animes

**Stremio & Nuvio addon for Spanish-subbed and dubbed anime**

Catalogs, metadata, and playable streams scraped on demand under a strict 12-second deadline.

![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)
![Deploy](https://img.shields.io/badge/Deploy-Vercel-000000?logo=vercel&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-blue)

[Install](https://animes-addon.vercel.app/manifest.json) · [Configure](https://animes-addon.vercel.app/configure) · [API](docs/api.md) · [Architecture](docs/architecture.md) · [Deploy](docs/deployment-vercel.md) · [Changelog](docs/CHANGELOG.md) · [Security](docs/SECURITY.md)

</div>

---

## Overview

Animes aggregates anime listings and streams from multiple Spanish-language sources behind a single Stremio/Nuvio addon. Every `/stream` request fans out in parallel and answers within **12 seconds**, so a slow or failing site never stalls playback.

### Key Features

- **Multi-source aggregation:** Native provider IDs and external IDs (`IMDB`, `TMDB`, `Kitsu`, `MAL`, `AniList`, `aniDB`) search across all active sources automatically.
- **Hard 12 s deadline:** Returns as soon as all sources answer, the requested source finishes with its grace window (`3.5 s`), or `STREAM_DEADLINE_MS` expires.
- **URL-based configuration:** Per-install settings live in the manifest URL via `/configure` — no accounts, cookies, or database.
- **Serverless-ready:** Designed for Vercel (`api/index.js`, `maxDuration: 60`) and standalone Node.js servers.
- **Hardened by default:** DNS-pinned SSRF guard, bounded linear P.A.C.K.E.R. decoder, CSP with per-response nonces, strict input validation, and IPv6 `/64`-aware rate limiting.

## Sources

| Source | ID prefix | Catalogs | Streams | Default | Notes |
|---|---|---|---|---|---|
| **AnimeAV1** | `animeav1:` | Search, Genres, On Air | Direct + optional external | On | — |
| **Henaojara** | `henaojara:` | Search, Genres, On Air | Direct + optional external | On | Often slower (6–20 s) |
| **TioAnime** | `tioanime:` | Search, Genres, On Air | Direct + optional external | On | — |
| **Latanime** | `latanime:` | Search, Genres, On Air | Direct + optional external | On | Text search (`/buscar`) blocked on datacenter IPs (`403`); paused 10 min per instance |
| **MonosChinos** | `monoschinos:` | Search, On Air | Direct + optional external | On | — |
| **Apotoxin** | `apotoxin:` | — | Torrents / embeds | On | *Detective Conan* only; disable via `disabled=apotoxin` |
| **JKAnime** | `jkanime:` | Search, On Air | Direct + optional external | Opt-in | Enable with `sources=jkanime` (blocked with `403` on Vercel IPs) |

Only **MP4Upload**, **YourUpload**, and **Uqload** resolve to direct in-app links. Other hosters appear as browser links only when `externalStreams=true`.

## Quick Start

Requires **Node.js 22+**.

```bash
git clone <repo-url>
cd animes-addon
npm ci
npm run build
PORT=5414 node dist/index.js
```

Open:
- Manifest: `http://127.0.0.1:5414/manifest.json`
- Configuration UI: `http://127.0.0.1:5414/configure`

> **Note:** Always run `dist/index.js` after `npm run build` (`lib/` is compiled from TypeScript). Optional `.env`: set `TMDB_API_READ_TOKEN` (v4 JWT) or `TMDB_API_KEY` (v3 key) for TMDB lookups; otherwise external IDs fall back to Cinemeta.

## Configuration

Settings are encoded in the first path segment of the install URL:

```text
https://<host>/<settings>/manifest.json
```

Use [`/configure`](https://animes-addon.vercel.app/configure) to build it visually. Invalid values are dropped individually without returning `400`.

| Option | Values | Description |
|---|---|---|
| `disabled` | Comma-separated provider IDs | Disables listed sources across manifest, catalogs, meta, and streams |
| `order` | Provider IDs (max 6) | Sets priority order for catalogs and streams |
| `hosters` | Hoster names (max 6) | Moves matching hosters to the front without dropping others |
| `audio` | `latino`, `castellano` | Promotes matching dub streams while preserving unlabelled links |
| `maxResults` | `1`–`30` | Caps returned stream count |
| `sources` | `jkanime` | Enables opt-in sources |
| `externalStreams` | `true` | Appends browser-only embed links after playable streams |
| `onAirCatalogs` | Provider IDs | Adds `<id>\|onair` catalogs to the manifest |
| `providers` | Provider IDs | Overrides health-disabled providers |

## Endpoints

| Endpoint | Response |
|---|---|
| `GET /manifest.json` | Addon manifest |
| `GET /catalog/:type/:id.json` | Catalog items (`search=`, `genre=`, `skip=`, `calendar-videos`) |
| `GET /meta/:type/:id.json` | Series/movie metadata and episode list |
| `GET /stream/:type/:id.json` | Playable streams within 12 s |
| `GET /configure` | Interactive configuration page (ES/EN) |
| `GET /status` | Live listing probe merged with recent `/stream` failures |
| `GET /healthz` | Liveness probe (no external requests) |
| `GET /logo.svg` | Addon logo (SVG, cached immutable) |

All routes also accept the `/<settings>` prefix. Status codes: `400` invalid ID/path, `404` unknown route or disabled source, `429` rate-limited.

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port for `dist/index.js` (ignored on Vercel) |
| `STREAM_DEADLINE_MS` | `12000` | Hard answer deadline for `/stream` |
| `REQUEST_TIMEOUT_MS` | `25000` | Per-request timeout shared across redirects and `429` retry |
| `MAX_QUEUE_PER_HOST` | `20` | Max queued outgoing requests per host |
| `CALENDAR_ID_DEADLINE_MS` | `8000` | Per-ID deadline for `calendar-videos` lookups |
| `STREAM_PROBE_MS` | `0` | Optional live stream throughput probe (`0` = disabled) |
| `STATUS_PROBE_TIMEOUT_MS` | `8000` | Timeout per listing probe in `/status` |
| `PROVIDER_HEALTH_FILE` | `data/provider-health.json` | Path to persisted provider health state |
| `RATE_LIMIT_PER_MIN` / `_PER_SEC` | `120` / `20` | Per-IP rate limit buckets (IPv6 grouped by `/64`) |
| `CORS_ORIGINS` | `*` | Comma-separated allowed origins |
| `TMDB_API_READ_TOKEN` / `TMDB_API_KEY` | unset | TMDB v4 JWT or v3 hex API key |

## Deployment

Deployed as a single Vercel serverless function (`api/index.js` → `dist/app`, configured via `vercel.json`). Build command: `npm run build`. See [`docs/deployment-vercel.md`](docs/deployment-vercel.md) for setup, Cloudflare proxy guidance, and troubleshooting.

## Documentation

| Document | Contents |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | Request flow, `/stream` lifecycle, TypeScript layout |
| [`docs/api.md`](docs/api.md) | Endpoint specs, error payloads, and `Cache-Control` headers |
| [`docs/development.md`](docs/development.md) | Local dev, testing, adding providers, and health checks |
| [`docs/deployment-vercel.md`](docs/deployment-vercel.md) | Vercel deployment, env vars, and custom domains |
| [`docs/CHANGELOG.md`](docs/CHANGELOG.md) | Release history and recent changes |
| [`docs/provider-health.md`](docs/provider-health.md) | Latest provider health check report |
| [`docs/SECURITY.md`](docs/SECURITY.md) | Vulnerability reporting policy |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Contribution guidelines |

## Known Notes

- The manifest `description` currently names JKAnime (opt-in) and omits Apotoxin.
- The manifest `logo` uses a relative path (`/logo.svg`); behavior on every Stremio/Nuvio build is unverified.
- Signed Uqload links may expire sooner than the 3 h client cache + 1 h `stale-while-revalidate` window on `/stream`.

## Credits & License

Inspired by **pigamer37**. Not affiliated with, endorsed by, or approved by any scraped site or TMDB; all trademarks and media belong to their owners.

Released under the [MIT License](LICENSE).
