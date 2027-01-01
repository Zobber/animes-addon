//npm run devStart
//Unofficial addon (MIT, see LICENSE). Added by this fork: the answer deadline, the per-episode cache,
//the Vercel adaptation and request hardening.
const express = require("express")
require("dotenv").config()
const app = express()
const Validate = require("./lib/validate.js")
const { RateLimit } = require("./lib/rateLimit.js")
const ProviderRank = require("./lib/providerRank.js") //source order: the user's, then the learned default (fork)

app.disable("x-powered-by") //hardening (fork): don't advertise the framework
//Behind Vercel's proxy (or a configured reverse proxy via TRUST_PROXY) the client IP is in X-Forwarded-For; anywhere else, trust nobody
const trustProxyRaw = process.env.TRUST_PROXY
if (trustProxyRaw !== undefined && trustProxyRaw.trim() !== "") {
  const v = trustProxyRaw.trim().toLowerCase()
  app.set("trust proxy", v === "true" ? true : v === "false" ? false : /^\d+$/.test(v) ? Number(v) : trustProxyRaw.trim())
} else if (process.env.VERCEL) {
  app.set("trust proxy", 1)
}

require("./lib/http.js").Install() //shared cache, per-site limits and a browser User-Agent for every request to the sites

//Hardening (fork). Stremio's web app and the clients that load addons from a browser need CORS; the addon only
//answers GET, has no cookies or sessions and everything it serves is public, so "*" stays the default. Set
//CORS_ORIGINS="https://web.stremio.com,https://app.strem.io,..." to restrict it to those origins.
const CORS_ORIGINS = (process.env.CORS_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean)
function setCORS(req, res, next) {
  if (CORS_ORIGINS.length === 0) res.header(`Access-Control-Allow-Origin`, `*`);
  else {
    res.header(`Vary`, `Origin`)
    if (CORS_ORIGINS.includes(req.headers.origin)) res.header(`Access-Control-Allow-Origin`, req.headers.origin)
  }
  res.header(`Access-Control-Allow-Methods`, `GET,HEAD,OPTIONS`);
  res.header(`Access-Control-Allow-Headers`, `Content-Type`);
  res.header(`Access-Control-Max-Age`, `86400`);
  if (req.method === `OPTIONS`) return res.sendStatus(204)
  next();
}
app.use(setCORS);

//Hardening (fork): headers that don't alter what Stremio gets (JSON) and protect the /configure page.
//The default CSP allows nothing: JSON and the logo need no subresources. /configure replaces it with ConfigureCSP
app.use((req, res, next) => {
  res.header(`X-Content-Type-Options`, `nosniff`)
  res.header(`Referrer-Policy`, `no-referrer`)
  res.header(`X-Frame-Options`, `DENY`)
  res.header(`Content-Security-Policy`, `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`)
  res.header(`Permissions-Policy`, `camera=(), microphone=(), geolocation=(), payment=(), usb=()`)
  if (req.secure) res.header(`Strict-Transport-Security`, `max-age=31536000`) //only over https (behind Vercel's proxy, see trust proxy)
  next()
})
//The page's only script and style blocks carry a per-response nonce; images, /status and nothing else come from here
const crypto = require("crypto")
function ConfigureCSP(res) {
  const nonce = crypto.randomBytes(16).toString("base64")
  res.header(`Content-Security-Policy`, `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`)
  res.header(`Cross-Origin-Opener-Policy`, `same-origin`)
  return nonce
}
//Fork (H6): every route counts except the manifest (with or without token and config segments) and the static files,
//which cost nothing and are what a client fetches first after an install
const STATIC_FILES = new Set(["/logo.svg"])
try { for (const f of require("fs").readdirSync("public")) STATIC_FILES.add(`/${f}`) } catch { /* no public/ in this bundle */ }
const MANIFEST_PATH = /^\/(?:[^/]+\/)?manifest\.json\/?$/i
app.use(RateLimit({ skip: (req) => (MANIFEST_PATH.test(req.path) && req.path.length <= 520) || STATIC_FILES.has(req.path), cost: (req) => Validate.RequestCost(req.path, req.query) })) //fork (audit M1): calendar costs 1/id, /status?fresh=1 costs 5

//Fork: the addon's logo (mirrored in public/logo.svg for README previews), served inline before express.static so it keeps immutable caching
const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff8fc7"/><stop offset="1" stop-color="#7d5cff"/></linearGradient></defs><rect width="256" height="256" rx="56" fill="url(#g)"/><path d="M96 74v108l92-54z" fill="#fff"/><path d="M204 30a24 24 0 1 0 22 34a19 19 0 0 1-22-34z" fill="#fff" fill-opacity=".92"/></svg>`
app.get("/logo.svg", (_req, res) => {
  res.type("image/svg+xml").header("Cache-Control", "public, max-age=604800, immutable").send(LOGO_SVG)
})
app.use(express.static('public', { dotfiles: 'ignore', index: false }))
app.set('view engine', 'ejs');

//Fork: "animeav1:", "henaojara:"... for every provider in the registry (lib/providers.ts), in its order (animeflv: and animejara: are disabled upstream)
const PROVIDER_PREFIXES = require("./lib/providers.js").PROVIDER_KEYS.map((key) => `${key}:`)

function ReadManifest() {
  return Promise.resolve().then(() => {

    let manifest = {
      "id": "com.animes.zobber", //fork identity: literal on purpose, it must not follow package.json
      "version": "2.1.0",
      "name": "Animes",
      "logo": "/logo.svg", //served by this addon (see below)
      "description": "Catalogues, metadata and streams of anime in Spanish from AnimeAV1, Henaojara, TioAnime, Latanime, JKAnime and MonosChinos.",
      "catalogs": [
        {
          id: "animeav1", type: "AnimeAV1", name: "search results",
          extra: [{ name: "search", isRequired: true },
          {
            name: "genre",
            options: ["accion", "artes-marciales", "aventura", "carreras", "ciencia-ficcion", "comedia",
              "demencia", "demonios", "deportes", "drama", "ecchi", "escolares", "espacial", "fantasia",
              "harem", "historico", "infantil", "josei", "juegos", "magia", "mecha", "militar", "misterio",
              "musica", "parodia", "policia", "psicologico", "recuentos-de-la-vida", "romance", "samurai",
              "seinen", "shoujo", "shounen", "sobrenatural", "superpoderes", "suspenso", "terror", "vampiros",
              "yaoi", "yuri"],
            optionsLimit: 1, isRequired: false
          },
          { name: "skip", isRequired: false }
          ]
        },
        {
          id: "henaojara", type: "Henaojara", name: "search results",
          extra: [{ name: "search", isRequired: true },
          {
            name: "genre",
            options: ["accion", "aenime", "anime-latino", "artes-marciales", "aventura", "aventuras", "blu-ray",
              "carreras", "castellano", "ciencia-ficcion", "comedia", "comida", "cyberpunk", "demencia", "dementia",
              "demonios", "deportes", "drama", "ecchi", "escolares", "escuela", "espacial", "fantasia", "gore",
              "harem", "historia-paralela", "historico", "horror", "infantil", "josei", "juegos", "latino", "lucha",
              "magia", "mecha", "militar", "misterio", "monogatari", "musica", "parodia", "parodias", "policia",
              "psicologico", "recuentos-de-la-vida", "recuerdos-de-la-vida", "romance", "samurai", "seinen", "shojo",
              "shonen", "shoujo", "shounen", "shounen-ai", "sobrenatural", "superpoderes", "suspenso", "terror", "vampiros", "yaoi", "yuri"],
            optionsLimit: 1, isRequired: false
          },
          { name: "skip", isRequired: false }
          ]
        },
        {
          id: "latanime", type: "Latanime", name: "search results",
          extra: [{ name: "search", isRequired: true },
          {
            name: "genre",
            options: ["accion", "aventura", "carreras", "ciencia-ficcion", "comedia", "cyberpunk", "deportes", "drama",
              "ecchi", "escolares", "fantasia", "gore", "harem", "horror", "josei", "lucha", "magia", "mecha", "militar",
              "misterio", "musica", "parodias", "psicologico", "recuerdos-de-la-vida", "seinen", "shojo", "shonen",
              "sobrenatural", "vampiros", "yaoi", "yuri", "latino", "espacial", "historico", "samurai", "artes-marciales",
              "demonios", "romance", "dementia", "policia", "castellano", "historia-paralela", "donghua", "suspenso", "isekai"],
            optionsLimit: 1, isRequired: false
          },
          { name: "skip", isRequired: false }
          ]
        },
        {
          id: "tioanime", type: "TioAnime", name: "search results",
          extra: [{ name: "search", isRequired: true },
          {
            name: "genre",
            options: ["accion", "artes-marciales", "aventura", "carreras", "ciencia-ficcion", "comedia",
              "demencia", "demonios", "deportes", "drama", "ecchi", "escolares", "espacial", "fantasia",
              "harem", "historico", "infantil", "josei", "juegos", "magia", "mecha", "militar", "misterio",
              "musica", "parodia", "policia", "psicologico", "recuentos-de-la-vida", "romance", "samurai",
              "seinen", "shoujo", "shounen", "sobrenatural", "superpoderes", "suspenso", "terror", "vampiros",
              "yaoi", "yuri"],
            optionsLimit: 1, isRequired: false
          },
          { name: "skip", isRequired: false }
          ]
        },
        {
          id: "jkanime", type: "JKAnime", name: "search results",
          extra: [{ name: "search", isRequired: true }, { name: "skip", isRequired: false }]
        },
        {
          id: "monoschinos", type: "MonosChinos", name: "search results",
          extra: [{ name: "search", isRequired: true }, { name: "skip", isRequired: false }]
        },
        {
          id: "animeav1|genres", type: "Anime", name: "AnimeAV1",
          extra: [
            {
              name: "genre",
              options: ["accion", "artes-marciales", "aventura", "carreras", "ciencia-ficcion", "comedia",
                "demencia", "demonios", "deportes", "drama", "ecchi", "escolares", "espacial", "fantasia",
                "harem", "historico", "infantil", "josei", "juegos", "magia", "mecha", "militar", "misterio",
                "musica", "parodia", "policia", "psicologico", "recuentos-de-la-vida", "romance", "samurai",
                "seinen", "shoujo", "shounen", "sobrenatural", "superpoderes", "suspenso", "terror", "vampiros",
                "yaoi", "yuri"],
              optionsLimit: 1, isRequired: true
            },
            { name: "skip", isRequired: false }
          ]
        },
        {
          id: "henaojara|genres", type: "Anime", name: "Henaojara",
          extra: [
            {
              name: "genre",
              options: ["accion", "aenime", "anime-latino", "artes-marciales", "aventura", "aventuras", "blu-ray",
                "carreras", "castellano", "ciencia-ficcion", "comedia", "comida", "cyberpunk", "demencia", "dementia",
                "demonios", "deportes", "drama", "ecchi", "escolares", "escuela", "espacial", "fantasia", "gore",
                "harem", "historia-paralela", "historico", "horror", "infantil", "josei", "juegos", "latino", "lucha",
                "magia", "mecha", "militar", "misterio", "monogatari", "musica", "parodia", "parodias", "policia",
                "psicologico", "recuentos-de-la-vida", "recuerdos-de-la-vida", "romance", "samurai", "seinen", "shojo",
                "shonen", "shoujo", "shounen", "shounen-ai", "sobrenatural", "superpoderes", "suspenso", "terror", "vampiros", "yaoi", "yuri"],
              optionsLimit: 1, isRequired: true
            },
            { name: "skip", isRequired: false }
          ]
        },
        {
          id: "latanime|genres", type: "Anime", name: "Latanime",
          extra: [
            {
              name: "genre",
              options: ["accion", "aventura", "carreras", "ciencia-ficcion", "comedia", "cyberpunk", "deportes", "drama",
                "ecchi", "escolares", "fantasia", "gore", "harem", "horror", "josei", "lucha", "magia", "mecha", "militar",
                "misterio", "musica", "parodias", "psicologico", "recuerdos-de-la-vida", "seinen", "shojo", "shonen",
                "sobrenatural", "vampiros", "yaoi", "yuri", "latino", "espacial", "historico", "samurai", "artes-marciales",
                "demonios", "romance", "dementia", "policia", "castellano", "historia-paralela", "donghua", "suspenso", "isekai"],
              optionsLimit: 1, isRequired: true
            },
            { name: "skip", isRequired: false }
          ]
        },
        {
          id: "tioanime|genres", type: "Anime", name: "TioAnime",
          extra: [
            {
              name: "genre",
              options: ["accion", "artes-marciales", "aventura", "carreras", "ciencia-ficcion", "comedia",
                "demencia", "demonios", "deportes", "drama", "ecchi", "escolares", "espacial", "fantasia",
                "harem", "historico", "infantil", "josei", "juegos", "magia", "mecha", "militar", "misterio",
                "musica", "parodia", "policia", "psicologico", "recuentos-de-la-vida", "romance", "samurai",
                "seinen", "shoujo", "shounen", "sobrenatural", "superpoderes", "suspenso", "terror", "vampiros",
                "yaoi", "yuri"],
              optionsLimit: 1, isRequired: true
            },
            { name: "skip", isRequired: false }
          ]
        },
        {
          id: "animeav1|onair", type: "AnimeAV1", name: "On Air"
        },
        {
          id: "henaojara|onair", type: "Henaojara", name: "On Air"
        },
        {
          id: "tioanime|onair", type: "TioAnime", name: "On Air"
        },
        {
          id: "latanime|onair", type: "Latanime", name: "On Air"
        },
        {
          id: "jkanime|onair", type: "JKAnime", name: "On Air"
        },
        {
          id: "monoschinos|onair", type: "MonosChinos", name: "On Air"
        },
        {
          type: "series",
          id: "calendar-videos",
          extra: [
            {
              name: "calendarVideosIds",
              isRequired: true,
              optionsLimit: 15
            }
          ],
          extraSupported: [
            "calendarVideosIds"
          ],
          extraRequired: [
            "calendarVideosIds"
          ],
          name: "Calendar videos"
        }
      ],
      "resources": [
        "stream",
        { name: 'meta', types: ['movie', 'series', 'anime', 'other'], idPrefixes: [ ...PROVIDER_PREFIXES, "anilist:","mal:","anidb:"] },
        "catalog"
      ],
      "types": [
        "movie",
        "series",
        "anime",
        "other"
      ],
      "idPrefixes": [
        "tt",
        ...PROVIDER_PREFIXES,
        "tmdb:",
        "anilist:",
        "kitsu:",
        "mal:",
        "anidb:"
      ],
      "behaviorHints": {
        "configurable": true,
        "newEpisodeNotifications": true
      }
    }
    return manifest;
  })
}

app.get("/manifest.json", (_req, res) => {
  ReadManifest().then((manif) => {
    manif.catalogs = manif.catalogs.filter((cat) => {
      return (!cat.id.includes("onair")) ? true : false
    }).filter((cat) => Validate.SourceActive(undefined, Validate.CatalogSource(cat.id))) //fork: no opt-in source (sources=jkanime) and none the health check switched off (data/provider-health.json), see lib/validate.ts
    manif.catalogs = ProviderRank.OrderCatalogs(manif.catalogs, ProviderRank.RankProviders(undefined, "catalog"))
    res.header('Cache-Control', "max-age=86400, stale-while-revalidate=86400, stale-if-error=259200")
    res.json(manif);
  }).catch((err) => {
    console.error("Error reading manifest:", err)
    if(!res.headersSent) res.status(500).header("Cache-Control", "no-store").send("Internal error") //errors must not be cached by proxies; no error text for the client
  })
})

app.get("/:config/manifest.json", (req, res) => {
  ReadManifest().then((manif) => {
    const config = Validate.ParseConfig(req.params.config)
    const providers = Validate.ParseOnAirCatalogs(config.get("onAirCatalogs")) //fork: exact provider ids, empty = none
    //fork: sources switched off on /configure, or by the health check (data/provider-health.json) unless asked for with providers=; the aggregated catalogs stay (they only query the active ones)
    manif.catalogs = manif.catalogs.filter((cat) => !Validate.SourceDisabled(config, Validate.CatalogSource(cat.id)))
    manif.catalogs = manif.catalogs.filter((cat) => {
      const catSource = Validate.CatalogSource(cat.id)
      if (!Validate.OPT_IN_SOURCES.some((key) => catSource === key && !Validate.SourceEnabled(config, key))) { //opt-in sources only when asked for
        if (!cat.id.includes("onair")) return true
        else return providers.some((prov) => Validate.CatalogSource(cat.id) === prov)
      }
      return false
    })
    manif.catalogs = ProviderRank.OrderCatalogs(manif.catalogs, ProviderRank.RankProviders(config, "catalog"))
    res.header('Cache-Control', "max-age=86400, stale-while-revalidate=86400, stale-if-error=259200")
    res.json(manif);
  }).catch((err) => {
    console.error("Error reading manifest:", err)
    if(!res.headersSent) res.status(500).header("Cache-Control", "no-store").send("Internal error") //errors must not be cached by proxies; no error text for the client
  })
})

//Fork: liveness probe for uptime monitors. No scraping and no external calls, so it says the function runs, not that the sites answer
app.get("/healthz", (_req, res) => {
  res.header("Cache-Control", "no-store")
  res.json({ ok: true })
})

app.get('/', (req, res) => {
  res.redirect('/configure')
})

//Fork: the page shows the manifest URL of whoever asks (never a hard-coded host) and the last known provider status
const Status = require("./routes/status")
const { PROVIDERS } = require("./lib/providerStatus.js")
const { HealthDisabled } = require("./lib/providerHealth.js")
//Host and (behind a proxy) X-Forwarded-Proto come from the client: only a plain host[:port] and http/https get into the
//page; anything else leaves the origin empty and the page's script fills it from location.origin
const HOST = /^(?:[a-z0-9.-]{1,253}|\[[0-9a-f:.]{2,45}\])(?::\d{1,5})?$/i
const Origin = (req) => HOST.test(req.get("host") || "") ? `${req.protocol === "https" ? "https" : "http"}://${req.get("host")}` : ""
app.get("/configure", (req, res) => {
  ReadManifest().then((manif) => {
    res.header("Cache-Control", "no-store")
    res.render('config', {
      nonce: ConfigureCSP(res),
      config: undefined,
      manifest: manif,
      origin: Origin(req),
      status: Status.PeekStatus(),
      providers: PROVIDERS,
      order: ProviderRank.RankProviders(), //rows in the order the default gives today
      orderChosen: false,
      unavailable: Validate.OPT_IN_SOURCES, //hosts that can't work from here: shown inert on the page
      healthDisabled: [...HealthDisabled()] //fork: providers disabled by data/provider-health.json
    })
  }).catch((err) => {
    console.error("Error reading manifest:", err)
    if(!res.headersSent) res.status(500).header("Cache-Control", "no-store").send("Internal error") //errors must not be cached by proxies; no error text for the client
  })
})
app.get("/:config/configure", (req, res) => {
  ReadManifest().then((manif) => {
    res.header("Cache-Control", "no-store")
    const config = Validate.ParseConfig(req.params.config)
    res.render('config', {
      nonce: ConfigureCSP(res),
      config,
      manifest: manif,
      origin: Origin(req),
      status: Status.PeekStatus(),
      providers: PROVIDERS,
      order: ProviderRank.RankProviders(config),
      orderChosen: Validate.ParseOrder(config.get("order")).length > 0, //only a user-made order goes back into the URL
      unavailable: Validate.OPT_IN_SOURCES, //hosts that can't work from here: shown inert on the page
      healthDisabled: [...HealthDisabled()] //fork: providers disabled by data/provider-health.json
    })
  }).catch((err) => {
    console.error("Error reading manifest:", err)
    if(!res.headersSent) res.status(500).header("Cache-Control", "no-store").send("Internal error") //errors must not be cached by proxies; no error text for the client
  })
})

app.use(Status.default)

const streams = require("./routes/streams");
app.use(streams);

const meta = require("./routes/meta");
app.use(meta);

const catalog = require("./routes/catalog");
app.use(catalog);

//Hardening (fork): no route matched. JSON instead of Express' "Cannot GET <path>" page
app.use((_req, res) => {
  res.status(404).header("Cache-Control", "no-store").json({ message: "Not found" })
})

//Hardening (fork): anything that still throws answers a generic body (Express' default page prints the stack trace).
//Client errors (e.g. a malformed %-escape in the path: 400) are one log line; only server errors log the stack
app.use((err, req, res, _next) => {
  const status = err?.status >= 400 && err.status < 500 ? err.status : 500
  if (status < 500) console.error(`Rejected ${req.method} (${status}): ${String(err?.message).slice(0, 200)}`)
  else console.error("Unhandled error:", err)
  if (!res.headersSent) res.status(status).header("Cache-Control", "no-store").json({ message: status < 500 ? "Invalid request" : "Internal error" })
})

module.exports = app
