<div align="center">

<img src="public/logo.svg" alt="Animes logo" width="112" height="112" />

# Animes

**Stremio & Nuvio addon for Spanish-subbed and dubbed anime**

Catalogs, metadata, and playable streams aggregated from multiple Spanish anime sources.

![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)
![Deploy](https://img.shields.io/badge/Deploy-Vercel-000000?logo=vercel&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-blue)

[Install](https://animes-addon.vercel.app/manifest.json) · [Configure](https://animes-addon.vercel.app/configure) · [Contributing](CONTRIBUTING.md) · **English** | [Español](README.es.md)

</div>

---

## Overview

Animes aggregates anime catalogs, metadata, and streams from multiple Spanish-language sources behind a single Stremio/Nuvio addon.

## Quick Install (Public Instance)

- **Configure & Install:** [`https://animes-addon.vercel.app/configure`](https://animes-addon.vercel.app/configure)
- **Direct Manifest URL:** `https://animes-addon.vercel.app/manifest.json`

> Open `/configure` to customize sources, hoster priority, and dub preferences, then install directly in Stremio or Nuvio. For heavy usage or custom limits, see [Self-Hosting](#self-hosting) below.

### Key Features

- **Multi-source aggregation:** Searches across active sources automatically for native IDs and external IDs (`IMDB`, `TMDB`, `Kitsu`, `MAL`, `AniList`, `aniDB`).
- **Fast responses:** Fans out across sources in parallel with a strict response deadline so a slow or failing site never stalls playback.
- **URL-based configuration:** Customize sources, hoster order, dub preference, and catalogs via `/configure` — no accounts, cookies, or database required.

## Sources

| Source | Catalogs | Streams | Default | Notes |
|---|---|---|---|---|
| **AnimeAV1** | Search, Genres, On Air | Direct + optional external | On | — |
| **Henaojara** | Search, Genres, On Air | Direct + optional external | On | — |
| **TioAnime** | Search, Genres, On Air | Direct + optional external | On | — |
| **Latanime** | Search, Genres, On Air | Direct + optional external | On | Text search may be unavailable on datacenter hosts |
| **MonosChinos** | Search, On Air | Direct + optional external | On | — |
| **Apotoxin** | — | Torrents / embeds | On | *Detective Conan* only; disable via `disabled=apotoxin` |
| **JKAnime** | Search, On Air | Direct + optional external | Opt-in | Enable with `sources=jkanime` |

Direct in-app playback supports **MP4Upload**, **YourUpload**, and **Uqload**. Other hosters can be shown as browser links with `externalStreams=true`.

## Configuration

Use [`/configure`](https://animes-addon.vercel.app/configure) to generate a custom install URL:

```text
https://<host>/<settings>/manifest.json
```

| Option | Values | Description |
|---|---|---|
| `disabled` | Comma-separated source IDs | Disables listed sources |
| `order` | Source IDs (max 6) | Sets priority order for catalogs and streams |
| `hosters` | Hoster names (max 6) | Moves matching hosters to the front |
| `audio` | `latino`, `castellano` | Promotes matching dub streams while preserving other links |
| `maxResults` | `1`–`30` | Caps returned stream count |
| `sources` | `jkanime` | Enables opt-in sources |
| `providers` | Source IDs | Re-enables sources temporarily paused by health checks |
| `externalStreams` | `true` | Appends browser-only embed links after playable streams |
| `onAirCatalogs` | Source IDs | Adds On Air catalogs to the manifest |

## Self-Hosting

Requires **Node.js 22+**.

```bash
git clone https://github.com/Zobber/animes-addon.git
cd animes-addon
npm ci
npm run build
PORT=5414 node dist/index.js
```

Open:
- Manifest: `http://127.0.0.1:5414/manifest.json`
- Configuration UI: `http://127.0.0.1:5414/configure`

Optionally set `TMDB_API_READ_TOKEN` (v4 JWT) or `TMDB_API_KEY` (v3 key) in `.env` for TMDB metadata lookups; otherwise external IDs fall back to Cinemeta.

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Credits & License

Inspired by **pigamer37**. Not affiliated with, endorsed by, or approved by any scraped site or TMDB; all trademarks and media belong to their owners.

Released under the [MIT License](LICENSE).
