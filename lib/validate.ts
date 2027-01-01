//Added by this fork (hardening): size/shape limits for everything a
//client can send us. Nothing here changes what valid Stremio requests get.
import type { Request, Response, NextFunction } from "express"
import { PROVIDERS, type ProviderKey } from "./providerStatus"
import { OPT_IN_KEYS, PROVIDER_KEYS, PROVIDER_LIST } from "./providers"
import { HealthDisabled } from "./providerHealth"
import { SafePublicWebUrl } from "./http"

const MAX_CONFIG = 500 //the configure page produces ~60 characters
const MAX_ID = 400 //the longest real slug seen (AnimeAV1) has ~230 characters
const MAX_ID_PARTS = 6
const MAX_EXTRA = 1000
const MAX_TERM = 200
const MAX_GENRES = 5
const MAX_SKIP = 10000
const MAX_HOSTERS_LEN = 120
const MAX_HOSTERS = 6
const MAX_ORDER_LEN = 120
const MAX_ORDER = 6
const MAX_AUDIO_LEN = 60
const MAX_AUDIO = 2 //one entry per known language
const MAX_RESULTS = 30
const HOSTERS = /^[a-z0-9.,\- ]*$/i //case is folded afterwards
//ids are put in URL paths of the sites (animeav1.com/media/{slug}/{n}): no separators, controls, dot-dot or blanks
const SAFE_PART = /^[^\x00-\x20\x7f/\\?#%]{0,300}$/
const CATALOG_ID = /^[a-z0-9|-]{1,40}$/i
//catalog types come from the manifest and may carry digits (AnimeAV1, Henaojara): letter first, then letters/digits only
const TYPE = /^[a-z][a-z0-9]{0,15}$/i
const GENRE = /^[a-z0-9-]{1,40}$/i
export const MAX_CALENDAR_IDS = 15 //the manifest's optionsLimit

//The config is a URL-encoded query string that Express already decoded once. A second decode of a stray "%" throws
//(it used to answer 500 with the error text), and an oversized one is just ignored
export function ParseConfig(raw: unknown): URLSearchParams {
  if (typeof raw !== "string" || raw.length > MAX_CONFIG) return new URLSearchParams()
  try {
    const config = new URLSearchParams(decodeURIComponent(raw))
    const hosters = ParseHosters(config.get("hosters"))
    if (hosters.length) config.set("hosters", hosters.join(",")); else config.delete("hosters")
    const sources = ParseSources(config.get("sources"))
    if (sources.length) config.set("sources", sources.join(",")); else config.delete("sources")
    const order = ParseOrder(config.get("order"))
    if (order.length) config.set("order", order.join(",")); else config.delete("order")
    const audio = ParseAudio(config.get("audio"))
    if (audio.length) config.set("audio", audio.join(",")); else config.delete("audio")
    const disabled = ParseDisabled(config.get("disabled"))
    if (disabled.length) config.set("disabled", disabled.join(",")); else config.delete("disabled")
    const asked = ParseProviders(config.get("providers"))
    if (asked.length) config.set("providers", asked.join(",")); else config.delete("providers")
    const onAir = ParseOnAirCatalogs(config.get("onAirCatalogs"))
    if (onAir.length) config.set("onAirCatalogs", onAir.join(",")); else config.delete("onAirCatalogs")
    const maxResults = ParseMaxResults(config.get("maxResults"))
    if (maxResults !== undefined) config.set("maxResults", String(maxResults)); else config.delete("maxResults")
    return config
  } catch { return new URLSearchParams() }
}

//Fork: sources that are off unless the config asks for them ("sources=jkanime"). JKAnime sits behind Cloudflare, which
//answers 403 to datacenter IPs (Vercel), so by default it is neither in the manifest nor queried by /stream
export const OPT_IN_SOURCES = OPT_IN_KEYS //the registry says which ones (defaultActive: false)
export type OptInSource = typeof OPT_IN_SOURCES[number]

//Opt-in list ("jkanime"): same shape rules as the hosters; only known opt-in names survive, malformed input is dropped (no 400)
export function ParseSources(raw: string | null | undefined): OptInSource[] {
  return ParseHosters(raw).filter((s, i, all): s is OptInSource => (OPT_IN_SOURCES as readonly string[]).includes(s) && all.indexOf(s) === i)
}

export const SourceEnabled = (config: URLSearchParams | undefined, key: OptInSource): boolean => ParseSources(config?.get("sources")).includes(key)

//Fork: source priority list ("monoschinos,henaojara"): only known provider ids, lowercased, deduped, at most MAX_ORDER; an
//oversized value is ignored and unknown or malformed entries are dropped one by one (no 400)
export function ParseOrder(raw: string | null | undefined): ProviderKey[] {
  if (typeof raw !== "string" || raw.length > MAX_ORDER_LEN) return []
  const known: readonly string[] = PROVIDERS.map((p) => p.k)
  return raw.toLowerCase().split(",").map((id) => id.trim())
    .filter((id, i, all): id is ProviderKey => known.includes(id) && all.indexOf(id) === i).slice(0, MAX_ORDER)
}

//Fork: dub language priority list ("audio=latino,castellano"): the first language's streams go first. Only the dub languages the
//sources label (see dubLang in lib/streamParsing.ts) are known; lowercased, deduped, at most MAX_AUDIO; an oversized value is
//ignored and unknown or malformed entries are dropped one by one (no 400)
export const AUDIO_LANGS = ["latino", "castellano"] as const
export type AudioLang = typeof AUDIO_LANGS[number]
export function ParseAudio(raw: string | null | undefined): AudioLang[] {
  if (typeof raw !== "string" || raw.length > MAX_AUDIO_LEN) return []
  return raw.toLowerCase().split(",").map((lang) => lang.trim())
    .filter((lang, i, all): lang is AudioLang => (AUDIO_LANGS as readonly string[]).includes(lang) && all.indexOf(lang) === i).slice(0, MAX_AUDIO)
}

//Fork: sources the user switched off on /configure ("disabled=henaojara,latanime"). Same defensive shape as ParseOrder:
//lowercased, known provider ids only, deduped, bounded; an oversized value is ignored and junk entries are dropped one by one (no 400)
//Fork (S-05): Apotoxin is not one of PROVIDERS (no badge, no catalogs, no /meta): only /stream asks it, for IMDB ids. It still obeys
//disabled=, so "disabled=apotoxin" is a known id here and nowhere else (the /configure panel doesn't offer it)
export const EXTRA_STREAM_SOURCES = ["apotoxin"] as const
export type DisabledKey = ProviderKey | typeof EXTRA_STREAM_SOURCES[number]
export function ParseDisabled(raw: string | null | undefined): DisabledKey[] {
  if (typeof raw !== "string" || raw.length > MAX_ORDER_LEN) return []
  const known: readonly string[] = [...PROVIDERS.map((p) => p.k), ...EXTRA_STREAM_SOURCES]
  return raw.toLowerCase().split(",").map((id) => id.trim())
    .filter((id, i, all): id is DisabledKey => known.includes(id) && all.indexOf(id) === i).slice(0, known.length)
}

//Fork: sources whose "On Air" catalog the user asked for ("onAirCatalogs=animeav1,tioanime"). Exact provider ids only (it used
//to be a prefix match, and an empty value turned every list on): empty or junk means none
export function ParseOnAirCatalogs(raw: string | null | undefined): ProviderKey[] {
  return ParseOrder(raw)
}

//Fork: cap on how many streams /stream returns ("maxResults=10"), applied after the merge and the hoster order. An integer
//from 1 up, clamped to MAX_RESULTS; absent or anything else means no limit (undefined)
export function ParseMaxResults(raw: string | null | undefined): number | undefined {
  if (typeof raw !== "string" || !/^\d{1,6}$/.test(raw)) return undefined
  const n = Number(raw)
  return n >= 1 ? Math.min(n, MAX_RESULTS) : undefined
}

//Fork: providers the user asks for by name ("providers=henaojara"): the one way past data/provider-health.json, which leaves the providers it marks
//"disabled" out of catalogs and streams. Same shape as order=: known provider ids only, lowercased, deduped, bounded, junk dropped (no 400)
export function ParseProviders(raw: string | null | undefined): ProviderKey[] { return ParseOrder(raw) }

//True when the health file has switched this provider off and the user did not ask for it by name
export const HealthExcluded = (config: URLSearchParams | undefined, key: string): boolean =>
  (HealthDisabled() as ReadonlySet<string>).has(key.toLowerCase()) && !(ParseProviders(config?.get("providers")) as string[]).includes(key.toLowerCase())

//What the user asked for by name (providers=) that the health file has switched off: they are served, and the answer says so
export const ForcedDisabled = (config: URLSearchParams | undefined): ProviderKey[] =>
  ParseProviders(config?.get("providers")).filter((k) => (HealthDisabled() as ReadonlySet<string>).has(k))
export const HealthNotice = (config: URLSearchParams | undefined): { notice: string } | undefined => {
  const forced = ForcedDisabled(config)
  return forced.length ? { notice: `Requested with providers= although the health check has them disabled: ${forced.join(", ")}` } : undefined
}

//A source is queried (and its catalogues listed) unless the user disabled it; opt-in sources also need "sources=" to ask for them
export function SourceActive(config: URLSearchParams | undefined, key: ProviderKey): boolean {
  if (ParseDisabled(config?.get("disabled")).includes(key) || HealthExcluded(config, key)) return false
  return !(OPT_IN_SOURCES as readonly string[]).includes(key) || SourceEnabled(config, key as OptInSource)
}

//True when the user switched this source off, or the health check did and the user didn't ask for it (id as it appears at the start of catalog, meta and stream ids)
export const SourceDisabled = (config: URLSearchParams | undefined, key: string): boolean =>
  (ParseDisabled(config?.get("disabled")) as string[]).includes(key.toLowerCase()) || HealthExcluded(config, key)

//Catalog ids are "{source}", "{source}|genres" or "{source}|onair": the source part, lowercased
export const CatalogSource = (catalogId: string): string => catalogId.split("|")[0]?.toLowerCase() ?? ""

//Every source /stream may query with this config, in the fixed provider order
export const ActiveSources = (config: URLSearchParams | undefined): ProviderKey[] => PROVIDERS.map((p) => p.k).filter((k) => SourceActive(config, k))

//Hoster priority list ("youupload,mp4upload"): lowercased, at most MAX_HOSTERS entries; anything malformed is dropped (no 400)
export function ParseHosters(raw: string | null | undefined): string[] {
  if (typeof raw !== "string" || raw.length > MAX_HOSTERS_LEN || !HOSTERS.test(raw)) return []
  return raw.toLowerCase().split(",").map((h) => h.trim()).filter(Boolean).slice(0, MAX_HOSTERS)
}

export function IsSafeVideoId(id: unknown): boolean {
  if (typeof id !== "string" || id.length < 1 || id.length > MAX_ID) return false
  const parts = id.split(":")
  return parts.length <= MAX_ID_PARTS && parts.every((p) => SAFE_PART.test(p) && p !== "." && !p.includes(".."))
}

//The same slug is rebuilt into a request to the sites: a path segment of a site must be one non-empty segment
export const IsSafeSlug = (slug: unknown): boolean => typeof slug === "string" && slug.length > 0 && SAFE_PART.test(slug) && slug !== "." && !slug.includes("..")

//Episodes and seasons are small numbers (Stremio sends them that way)
export const IsEpisode = (n: string | undefined): boolean => n === undefined || /^\d{1,5}$/.test(n)

//Express router.param callbacks: answer 400 (not cached) instead of passing the value on
const reject = (res: Response) => res.status(400).header("Cache-Control", "no-store").json({ message: "Invalid request" })
export const ParamVideoId = (_req: Request, res: Response, next: NextFunction, id: string) => IsSafeVideoId(id) ? next() : reject(res)
export const ParamType = (_req: Request, res: Response, next: NextFunction, type: string) => TYPE.test(type) ? next() : reject(res)
export const ParamCatalogId = (_req: Request, res: Response, next: NextFunction, id: string) => CATALOG_ID.test(id) ? next() : reject(res)

//Source ids ("animeav1:{slug}:{episode}") end up in URLs of the sites: at most 4 segments, non-empty slug, numeric episode
export const SourceIdIsValid = (idDetails: string[]): boolean => idDetails.length <= 4 && IsSafeSlug(idDetails[1]) && IsEpisode(idDetails[2]) && IsEpisode(idDetails[3])

//Ids of the databases we translate through (IMDB, TMDB, kitsu, MAL, AniList, aniDB): "tt" + digits, or digits
export const ExternalIdIsValid = (idDetails: string[]): boolean => {
  const [prefix = "", ...rest] = idDetails
  if (/^tt\d{1,10}$/.test(prefix)) return rest.every((n) => /^\d{1,5}$/.test(n)) //season, episode
  return /^(?:tmdb|kitsu|mal|anidb|anilist)$/.test(prefix) && /^\d{1,12}$/.test(rest[0] ?? "") && rest.slice(1).every((n) => /^\d{1,5}$/.test(n))
}

//Fork: the one place that says what an id is. The routes used to validate with exact prefixes and dispatch with
//startsWith, so "animeav1x:slug:abc" or "tmdbx:../x" skipped the checks and still reached a site
export const SOURCE_PREFIXES: readonly string[] = [...PROVIDER_KEYS, "animejara"] //animejara is disabled upstream: its ids are valid but nothing serves them
export const EXTERNAL_PREFIXES = ["tmdb", "kitsu", "mal", "anidb", "anilist"] as const
export type IdKind = "source" | "imdb" | "external" | "unknown"
//"unknown": a prefix we don't serve. A known prefix with a malformed rest is "unknown" too: callers answer 400 either way
export function ClassifyVideoId(idDetails: string[]): IdKind {
  const prefix = idDetails[0] ?? ""
  if (SOURCE_PREFIXES.includes(prefix)) return SourceIdIsValid(idDetails) ? "source" : "unknown"
  if (prefix.startsWith("tt")) return ExternalIdIsValid(idDetails) ? "imdb" : "unknown"
  if ((EXTERNAL_PREFIXES as readonly string[]).includes(prefix)) return ExternalIdIsValid(idDetails) ? "external" : "unknown"
  return "unknown"
}

//Fork (audit B1): the ids of a calendar request ("kitsu:1,tioanime:x" after "calendarVideosIds=") that it answers, unique, in order and
//not capped: well-formed by the same rule as /stream and /meta (ClassifyVideoId; "kitsu:1&include=x" used to pass and reach api.ani.zip's
//query), and either a calendar provider's own id or an anime database's (kitsu, mal, anilist, anidb). disabled= is the route's job
const CALENDAR_EXTERNAL = ["kitsu", "mal", "anilist", "anidb"]
const CALENDAR_SOURCES = PROVIDER_LIST.filter((p) => p.inCalendar).map((p) => p.key)
export function CalendarIds(list: string): string[] {
  return [...new Set(list.split(",").filter((id) => {
    const parts = id.split(":")
    const kind = ClassifyVideoId(parts)
    return (kind === "source" && CALENDAR_SOURCES.includes(parts[0]!)) || (kind === "external" && CALENDAR_EXTERNAL.includes(parts[0]!))
  }))]
}

//Fork (audit M1): what a request costs in lib/rateLimit.ts's sustained bucket. A calendar request costs one token per id it will look up
//(each one is a few requests to the sites), at most MAX_CALENDAR_IDS; any other request, and a calendar without valid ids, costs 1 as before.
//disabled= is not read here: a calendar whose ids belong to a switched-off source is charged for them all the same (at most 15)
//Case-insensitive and optional trailing slash to match Express's default router (otherwise /CATALOG/... or ...json/ bypasses cost)
const CALENDAR_PATH = /\/catalog\/series\/calendar-videos\/calendarVideosIds=([^/]*)\.json\/?$/i
export function RequestCost(path: string, query?: Record<string, unknown>): number {
  if (/^\/status\/?$/i.test(path) && query?.fresh === "1") return 5 //fresh /status triggers live uncached probes to all providers
  const raw = CALENDAR_PATH.exec(path)?.[1]
  if (raw === undefined) return 1
  let list: string
  try { list = decodeURIComponent(raw) } catch { return 1 } //Express answers it 400 anyway
  return Math.max(1, Math.min(MAX_CALENDAR_IDS, CalendarIds(list).length))
}

//Fork: shared Express middleware for /:config/... routes (replaces 3 identical copies in catalog/meta/streams)
export function ParseConfigMiddleware(req: Request, res: Response, next: NextFunction): void {
  res.locals.config = ParseConfig(req.params.config)
  console.log("Config parameters:", SanitizeLog(res.locals.config.toString()))
  next()
}

//Fork (H3/S-06): shared metadata URL sanitizer used by both /meta and /catalog (calendar)
const SafeLinkUrl = (u: unknown): string | undefined => {
  if (typeof u !== "string") return undefined
  if (/^stremio:\/\//i.test(u) && !/[\x00-\x1f\x7f]/.test(u)) return u
  return SafePublicWebUrl(u)
}
export function SanitizeMeta<T>(meta: T): T {
  if (!meta || typeof meta !== "object") return meta
  const out = { ...(meta as Record<string, unknown>) }
  if ("poster" in out) out.poster = SafePublicWebUrl(out.poster)
  if ("background" in out) out.background = SafePublicWebUrl(out.background)
  if ("website" in out) out.website = SafePublicWebUrl(out.website)
  if (Array.isArray(out.videos)) out.videos = out.videos.map((v) => v && typeof v === "object" ? { ...v, ...("thumbnail" in v && { thumbnail: SafePublicWebUrl((v as { thumbnail?: unknown }).thumbnail) }) } : v)
  if (Array.isArray(out.links)) out.links = out.links.map((l) => l && typeof l === "object" ? { ...l, url: SafeLinkUrl((l as { url?: unknown }).url) } : null).filter((l): l is Record<string, unknown> => Boolean(l?.url))
  if (Array.isArray(out.trailers)) out.trailers = out.trailers.filter((t) => typeof t?.source === "string" && (/^[A-Za-z0-9_-]{6,20}$/.test(t.source) || Boolean(SafePublicWebUrl(t.source))))
  return out as T
}

//Split `key=value` on the first "=" only so values containing "=" (e.g. search="1+1=2") are not truncated
function splitPair(keyVal: string): [string, string | undefined] {
  const eq = keyVal.indexOf("=")
  return eq === -1 ? [keyVal, undefined] : [keyVal.slice(0, eq), keyVal.slice(eq + 1)]
}

//Catalog extras ("search=x&genre=y&skip=40"). Same result as before for normal requests; limits for the rest:
//oversized strings are ignored, repeated genres are capped, a positive integer skip is clamped to MAX_SKIP (anything else is dropped)
export interface CatalogExtra { genre?: string[], skip?: number, search?: string, [param: string]: unknown }
export function ParseCatalogExtra(raw: unknown): CatalogExtra {
  const genres: string[] = []
  const result: CatalogExtra = {}
  if (raw === undefined) return {}
  if (typeof raw !== "string" || raw.length > MAX_EXTRA) return result
  for (const keyVal of raw.split("&").slice(0, 20)) {
    const [param, val] = splitPair(keyVal)
    if (param === "genre") {
      if (val !== undefined && GENRE.test(val) && genres.length < MAX_GENRES) genres.push(val)
    } else if (param === "skip") {
      const n = Number(val)
      if (Number.isInteger(n) && n > 0) result.skip = Math.min(n, MAX_SKIP)
    } else if (param === "search") {
      if (val !== undefined) result.search = val.slice(0, MAX_TERM)
    } else if (param && param.length <= 40 && param !== "__proto__" && param !== "constructor" && param !== "prototype") result[param] = val && val.slice(0, MAX_TERM)
  }
  if (genres.length) result.genre = genres
  return result
}

//Fork: alternate ids of the same series that a client may send as the stream extra "alt=henaojara:slug,animeav1:slug" (the ones /meta
//published in behaviorHints.altIds). Only known provider keys and safe slugs survive, one per provider, at most MAX_ORDER; junk is dropped (no 400)
export function ParseAltIds(raw: unknown): Partial<Record<ProviderKey, string>> {
  const out: Partial<Record<ProviderKey, string>> = {}
  if (typeof raw !== "string" || raw.length > MAX_TERM) return out
  for (const entry of raw.split(",").slice(0, MAX_ORDER)) {
    const [key = "", slug = "", ...rest] = entry.split(":")
    if (rest.length === 0 && (PROVIDER_KEYS as readonly string[]).includes(key) && slug !== "" && IsSafeSlug(slug) && !(key in out)) out[key as ProviderKey] = slug
  }
  return out
}

//Stremio's extra for streams (video hash, size, filename...) is only logged: same shape, bounded
export function ParseStreamExtra(raw: unknown): Record<string, string | undefined> {
  if (raw === undefined) return {}
  if (typeof raw !== "string" || raw.length > MAX_EXTRA) return {}
  const map = new Map<string, string | undefined>()
  for (const keyVal of raw.split("&").slice(0, 20)) {
    const [param, val] = splitPair(keyVal)
    map.set(param.slice(0, 40), val && val.slice(0, MAX_TERM))
  }
  return Object.fromEntries(map)
}

//Fork (hardening): strip C0, DEL and C1 control characters (newlines, carriage returns, 7/8-bit ANSI escapes) before printing client values to logs
export function SanitizeLog(value: unknown, maxLen = 300): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? ""
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, maxLen)
}
