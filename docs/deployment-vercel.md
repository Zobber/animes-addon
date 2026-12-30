# Deploying on Vercel

This guide covers deploying `animes-addon` as a single Vercel serverless function.

| File | Role |
|---|---|
| `api/index.js` | Handler: `module.exports = require("../dist/app")` (exports the compiled Express app) |
| `vercel.json` | `maxDuration: 60`, `memory: 1024`, `includeFiles: "{views,data}/**"`, and rewrite `/(.*)` → `/api/index.js` |

## 1. Import the repository
1. In Vercel: **Add New… → Project** and import your fork (for example `Zobber/animes-addon`; if private, grant Vercel's GitHub app access to the repo).
2. Production branch: **`main`**.
3. **Framework Preset: Other.**
4. **Build Command: `npm run build`** (override it, do not leave it empty). **Output Directory:** empty. **Install Command:** the default (`npm install`, which also installs the `devDependencies`: `tsc` is one of them).
   - **Why:** `api/index.js` loads `../dist/app`, and `dist/` is the output of `tsc` and is in `.gitignore`, so it **does not exist in the repository**. If Vercel does not run `npm run build` before packaging the function, `api/index.js` fails on startup with *module not found* on every request.
   - **How to check before deploying:** locally, `npm run build` and then `node -e "console.log(typeof require('./api/index.js'))"` must print `function`.
   - That Vercel includes `dist/` in the function by following the `require` in `api/index.js` is expected, but it is **not verified here**: if you see *module not found* in *Functions*, that is the first thing to look at.
5. Do not change *Root Directory* (it is the repo root).

## 2. Environment variables (optional)
All of them can be left undefined; these are the default values:

| Variable | Default | Purpose |
|---|---|---|
| `STREAM_DEADLINE_MS` | `12000` | Response deadline of `/stream` |
| `REQUEST_TIMEOUT_MS` | `25000` | Total timeout per outgoing request, shared across redirects and 429 retry (keep it below 60 s) |
| `MAX_QUEUE_PER_HOST` | `20` | Max queued outgoing requests per host |
| `CALENDAR_ID_DEADLINE_MS` | `8000` | Per-ID deadline for `calendar-videos` lookups |
| `STREAM_PROBE_MS` | `0` | Optional live stream probe budget (`0` = disabled) |
| `PROVIDER_HEALTH_FILE` | `data/provider-health.json` | Path to the persisted provider health JSON |
| `STATUS_PROBE_TIMEOUT_MS` | `8000` | Timeout of each `/status` listing probe |
| `RATE_LIMIT_PER_MIN` | `120` | Requests per minute, per IP and instance, before answering `429` (the manifest and `/logo.svg` don't count) |
| `RATE_LIMIT_PER_SEC` | `20` | Burst: requests per second, per IP and instance, before answering `429` |
| `CORS_ORIGINS` | undefined (`*`) | Allowed CORS origins, comma-separated |
| `TMDB_API_READ_TOKEN` (or `TMDB_API_KEY`) | undefined | TMDB read token (*API Read Access Token*, JWT) or v3 *API Key* (32 hex chars). Accepts either variable name and format; without it, IMDB ids fall back to Cinemeta and `tmdb:` ids do not work |

`VERCEL` is set by Vercel itself: **do not set it yourself**. Tokens are written only in Vercel's dashboard (*Settings → Environment Variables*), never in the repo.

## 3. Wait for the deployment and check the manifest
Press **Deploy** and wait for the status to be *Ready*. Then:
```
curl -s -o /dev/null -w 'manifest %{http_code} %{time_total}\n' https://<proyecto>.vercel.app/manifest.json
```
Expected: `200`. The first access after a period of inactivity includes the cold start and may exceed 0.3 s (see point 6); later ones will not.

## 4. Check a real `/stream`
```
curl -s -m 60 -o /tmp/d1.json -w 'stream %{http_code} %{time_total}\n' 'https://<proyecto>.vercel.app/stream/series/animeav1:battle-spirits-re-zekkai-no-kuu:1.json'
curl -s -m 60 -o /dev/null -w 'cache %{http_code} %{time_total}\n' 'https://<proyecto>.vercel.app/stream/series/animeav1:battle-spirits-re-zekkai-no-kuu:1.json'
```
Normal times:
- **First `stream`:** 3-5 s with two sources answering; with a cold start, somewhat more. It should never exceed ~12-13 s, because the deadline answers with whatever is available.
- **Second `stream`** (same episode, same instance): well under 1 s, thanks to the per-episode cache. If Vercel serves you another instance, it will behave like a first one.
- More than 15 s on the first one indicates a problem (see point 7).
- A newly aired episode may return an empty `streams`: the sites do not have it yet.

Also look at `/tmp/d1.json`: it must have `"message":"Got streams!"` and a non-empty `streams` array.

## 5. Add it to Stremio / Nuvio
1. Copy the URL `https://<proyecto>.vercel.app/manifest.json`.
2. In **Stremio**: addon search bar (or *Add addon*) → paste the URL → *Install*. In **Nuvio**: add it by URL with the same address (the exact menu path depends on the app version; it is not verified here).
3. To enable external links (they open in the browser) use `https://<proyecto>.vercel.app/configure` and copy the URL it generates (with the option on, the manifest is served under `/externalStreams=true/manifest.json`).
4. If the project has *Deployment Protection* (Vercel authentication) enabled for production, Stremio will not be able to read the manifest: disable it only if you accept that the URL is accessible, or check from a client that can authenticate.

If you deploy a personal instance and want to keep it private, do not publish your manifest URL (remember that Vercel Hobby limits apply per project).

## 6. Free-plan limits that affect us
- **`maxDuration: 60`**: no request lives longer than 60 s. That is why `REQUEST_TIMEOUT_MS` is 25 s and `/stream` answers at 12 s. If you upgrade the plan, do not raise the 12 s deadline.
- **Cold start:** after a period without traffic, the first request loads Node and the dependencies; expect a few extra seconds. Outside Vercel the addon pre-warms the "On Air" lists; here it does not (`VERCEL` disables it) and they are filled on demand.
- **1024 MB of memory** (set by `vercel.json`).
- **Per-instance in-memory cache:** the cache in `lib/http.js`, the per-episode source cache and the rate limit live in each instance and are lost on every cold start; the rate limit is an approximate brake, not a global quota.
- **Read-only disk:** `onair*.json` files cannot be saved next to the code; `lib/diskCache.ts` writes straight to `os.tmpdir()` when `VERCEL` is set (best effort).
- The free plan's execution and bandwidth limits change: check the current ones with Vercel.

## 7. If something fails
1. **Logs:** project → *Deployments* → the deployment → **Functions** (or *Logs*) → `api/index.js`. Look for the `⏱ <source> <time>` lines and startup errors (module not found, etc.).
2. **The handler must be `api/index.js`:** that function must appear in *Functions* and in the repo it must still be `module.exports = require("../dist/app")`. If you see *Cannot find module '../dist/app'* in the logs, the *Build Command* did not run (see point 1.4). If you see Vercel's `404 NOT_FOUND` on `/manifest.json`, the rewrite is not being applied.
3. **`vercel.json` must not have been touched:** compare it with the one on `main` (`git diff main -- vercel.json`). It must have `version: 2`, the `api/index.js` function with `maxDuration: 60`, `memory: 1024` and `includeFiles: "{views,data}/**"`, and the rewrite `/(.*)` → `/api/index.js`.
4. **Framework Preset = Other**, *Build Command* `npm run build` and no Output Directory: a different preset may ignore `api/`.
5. **`429 Too many requests`:** too many requests per minute from the same IP; raise `RATE_LIMIT_PER_MIN` / `RATE_LIMIT_PER_SEC` or wait `Retry-After` seconds.
6. **Slow or empty `stream` / Latanime search:** look at which source is slow in the `⏱` lines. Henaojara is slow and Latanime's `/buscar` text-search route returns Cloudflare `HTTP 403` on Vercel's datacenter IPs (while Latanime's On Air catalog, genres, meta pages and direct episode streams keep working). After a `403` on `/buscar`, the addon silently pauses Latanime text search for 10 minutes per instance so it neither spams error logs nor marks Latanime down; the other sources continue answering searches and IMDB/TMDB lookups. See *Known limitations* in the [README](../README.md#operations).
7. **`/catalog/AnimeAV1/...`:** the catalogue type accepts letters and digits, so it no longer gives `400`. A `400` on a catalogue, meta or stream route indicates an id or type with an invalid format; a `404` on a source's `/catalog` indicates it is turned off with `disabled=`.
8. After changing environment variables you must **redeploy** for them to apply.

## 8. Custom domain (Cloudflare)

If you serve the addon behind a custom domain (CNAME to Vercel, zone on Cloudflare), e.g. `anime.example.com`:

1. In Vercel, add the domain to the project (*Settings* → *Domains*).
2. In Cloudflare, the record should be **proxied (orange cloud)**. In "DNS only" mode (grey cloud) clients connect to Vercel directly over HTTP/2, and some TV/streaming devices fail with `Error in the HTTP2 framing layer` and cannot read `manifest.json`. Through the proxy, Cloudflare negotiates HTTP/1.1 when needed. A grey cloud shows as `server: Vercel` with no `cf-ray` header.
3. Verify that DNS resolves, `/manifest.json` returns `200` with `id: "com.animes.zobber"`, `cf-ray` / `server: cloudflare` headers are present, `Cache-Control` keeps `max-age=86400`, and `/configure` returns `200`.
