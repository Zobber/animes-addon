//Added by this fork: the provider registry. ONE entry per site says everything the rest of the addon needs to know about it: its
//key and label, whether it is on by default, how to ask it for its catalogue, its meta, its search and its streams (the functions
//of its extractor in routes/), and the few ways it differs from the others. Catalogs, metas, /stream, /status, the ranking seed,
//the On Air refresh and the health probe (tools/salud-proveedores.mjs) all read this list; none of them names a provider.
//
//A site that needs a special case declares it as a FIELD here (searchIgnoresType, sameSeasonOnly, versions...), it is never an
//`if (key === "x")` in a route. To add a provider: write its extractor in routes/ and add one entry to REGISTRY (docs/development.md).
//
//The extractors are required lazily (and by literal path, so Vercel's file tracing finds them): importing this file costs nothing.
import fuzzysort = require("fuzzysort")
import type { Stream } from "./streamTypes"
import { ProbeStreams, CanProbe, type Probe as StreamProbe } from "./streamProbe"
import { CompareTitles } from "./titleMatch"

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface Item { title: string, type: string, slug: string, poster?: string, overview?: string, genres?: string[], [field: string]: any }
export interface CatalogQuery { search?: string, genres?: string[], page?: number, gottenItems?: number }
//what /stream knows about the entry it asks for: its slug always, its title and type when it came from a search
export interface EntryRef { slug: string, title?: string, type?: string }

export interface ProviderDef {
  key: string //id as it appears in catalog, meta and stream ids ("monoschinos")
  label: string //name shown to users ("MonosChinos")
  defaultActive: boolean //false = opt-in (sources=key in the config), e.g. a site that blocks datacenter IPs
  pageSize: number //results per catalogue page: how a skip is turned into a page
  listingUrl: string //a public listing page, what GET /status probes (never the adult sections)
  seed: { size: number, rank: number } //measured catalogue size and the position it earns by it (lib/providerRank.ts)
  airingCacheFile: string //the saved "On Air" list
  airing(): Promise<Item[]> //the "On Air" list, from its saved file or the web
  airingFromWeb(): Promise<Item[]> //the same, always from the web (the health probe)
  refreshAiring(): Promise<void> //re-reads it from the web and saves it
  catalog(query: CatalogQuery): Promise<Item[]> //search / genre / paging
  search(term: string, type?: string): Promise<Item[]> //title search, to find a show on the site
  meta(slug: string): Promise<any> //Stremio meta with its videos
  streams(entry: EntryRef, onlyInternal: boolean, episode?: string | number): Promise<Stream[]>
  //---- declared special cases: each one is a way this site differs, read by the generic code ----
  searchIgnoresType?: boolean //its search can't filter by type: the results are filtered after
  sameSeasonOnly?: boolean //lists every season as its own entry named "... Season N": only the requested season's is a match
  versions?: boolean //lists each dub as its own entry: every version of the match is asked and the streams merged
  searchBase?: (term: string) => string //what to search for given the term (its search is literal)
  skipCandidate?: (item: Item) => boolean //an entry that is never a match (a language we don't serve)
  pickMatches?: (items: Item[], term: string) => Item[] //its own way of choosing the entries of a search, when the generic fuzzy match doesn't fit
  inCalendar?: boolean //its metas answer the calendar of upcoming episodes (/catalog/series/calendar-videos): the ones no other addon covers
  nativeMeta?: boolean //its meta can stand in for an anime id's (AniList, MAL...): it has episodes with streams
  externalIds?: (meta: any) => { anilist?: string, mal?: string, kitsu?: string } //the database ids its meta carries, if any (none of today's do)
}

//Extractors, by literal path. `any`: they are plain JS (or TS with their own types) and the registry adapts them below
const av1 = (): any => require("../routes/animeav1.js")
const henaojara = (): any => require("../routes/henaojara.js")
const tioanime = (): any => require("../routes/tioanime.js")
const latanime = (): any => require("../routes/latanime.js")
const jkanime = (): any => require("../routes/jkanime.js")
const monoschinos = (): any => require("../routes/monoschinos.js")

//skip -> page: every site pages by its own size. A `search`/genre catalogue passes the page and how many items of it were already given
const Pager = (q: CatalogQuery) => [q.page, q.gottenItems] as const

export const REGISTRY = [
  {
    key: "animeav1", label: "AnimeAV1", defaultActive: true, pageSize: 20, listingUrl: "https://animeav1.com/catalogo", seed: { size: 65, rank: 5 },
    airingCacheFile: "./onairAV1_titles.json", airing: () => av1().GetAiringAnime(), airingFromWeb: () => av1().GetAiringAnimeFromWeb(), refreshAiring: () => av1().UpdateAiringAnimeFile(),
    catalog: (q) => av1().SearchAnimeAV1(q.search, undefined, q.genres, undefined, ...Pager(q)),
    search: (term, type) => av1().SearchAnimeAV1(term, type), meta: (slug) => av1().GetAnimeBySlug(slug),
    streams: (e, onlyInternal, episode) => av1().GetItemStreams(e.slug, onlyInternal, episode),
    nativeMeta: true,
  },
  {
    key: "henaojara", label: "Henaojara", defaultActive: true, pageSize: 24, listingUrl: "https://ww1.henaojara.net/animes", seed: { size: 135, rank: 2 },
    airingCacheFile: "./onairHENAOJARA_titles.json", airing: () => henaojara().GetAiringAnime(), airingFromWeb: () => henaojara().GetAiringAnimeFromWeb(), refreshAiring: () => henaojara().UpdateAiringAnimeFile(),
    catalog: (q) => henaojara().SearchHenaojara(q.search, q.genres, undefined, ...Pager(q)),
    search: (term) => henaojara().SearchHenaojara(term), meta: (slug) => henaojara().GetAnimeBySlug(slug),
    streams: (e, onlyInternal, episode) => henaojara().GetItemStreams(e.slug, onlyInternal, episode),
    searchIgnoresType: true, sameSeasonOnly: true,
  },
  {
    key: "tioanime", label: "TioAnime", defaultActive: true, pageSize: 20, listingUrl: "https://tioanime.com/directorio", seed: { size: 72, rank: 4 },
    airingCacheFile: "./onair_titlesTIO.json", airing: () => tioanime().GetAiringAnime(), airingFromWeb: () => tioanime().GetAiringAnimeFromWeb(), refreshAiring: () => tioanime().UpdateAiringAnimeFile(),
    catalog: (q) => tioanime().SearchTioAnime(q.search, undefined, q.genres, undefined, ...Pager(q)),
    search: (term, type) => tioanime().SearchTioAnime(term, type), meta: (slug) => tioanime().GetAnimeBySlug(slug),
    streams: (e, onlyInternal, episode) => tioanime().GetItemStreams(e.slug, onlyInternal, episode),
    nativeMeta: true, inCalendar: true,
  },
  {
    key: "latanime", label: "Latanime", defaultActive: true, pageSize: 30, listingUrl: "https://latanime.org/animes", seed: { size: 77, rank: 3 },
    airingCacheFile: "./onair_titlesLAT.json", airing: () => latanime().GetAiringAnime(), airingFromWeb: () => latanime().GetAiringAnimeFromWeb(), refreshAiring: () => latanime().UpdateAiringAnimeFile(),
    catalog: (q) => latanime().SearchLatanime(q.search, undefined, q.genres, undefined, ...Pager(q)),
    search: (term, type) => latanime().SearchLatanime(term, type), meta: (slug) => latanime().GetAnimeBySlug(slug),
    streams: (e, onlyInternal, episode) => latanime().GetItemStreams(e.slug, onlyInternal, episode, e.title),
    //Its search is literal ("X 2" doesn't find "X S2"), so the base title is searched. Catalan dubs would be labelled as Castilian.
    //The sub, Latino and Castellano versions are separate entries with inconsistent season naming ("X S2 Latino", "X 2 Castellano"):
    //the entries of the requested season are matched by base title (fuzzy when none is exact) and every version of the match is merged
    versions: true,
    searchBase: (term) => term.replace(/\s+\d{1,2}$/, ""),
    skipCandidate: (item) => item.dubLang === "cat",
    pickMatches: (items, term) => {
      const { key, base } = latanime().ParseTitle(term)
      const sameSeason = items.filter((i) => String(i.key).split("|")[1] === key.split("|")[1])
      const best = sameSeason.find((i) => i.key === key) || fuzzysort.go(base, sameSeason, { key: "base", limit: 1, threshold: .5 })[0]?.obj
      return best ? sameSeason.filter((i) => i.key === best.key) : []
    },
  },
  {
    key: "jkanime", label: "JKAnime", defaultActive: false, pageSize: 30, listingUrl: "https://jkanime.net/directorio", seed: { size: 0, rank: 6 }, //opt-in, not measured
    airingCacheFile: "./onair_titlesJK.json", airing: () => jkanime().GetAiringAnime(), airingFromWeb: () => jkanime().GetAiringAnimeFromWeb(), refreshAiring: () => jkanime().UpdateAiringAnimeFile(),
    catalog: (q) => jkanime().SearchJKAnime(q.search, undefined, q.genres, undefined, ...Pager(q)),
    search: (term, type) => jkanime().SearchJKAnime(term, type), meta: (slug) => jkanime().GetAnimeBySlug(slug),
    streams: (e, onlyInternal, episode) => jkanime().GetItemStreams(e.slug, onlyInternal, e.type === "movie" ? undefined : episode), //a movie is asked without an episode
  },
  {
    key: "monoschinos", label: "MonosChinos", defaultActive: true, pageSize: 30, listingUrl: "https://monoschinos.st/animes", seed: { size: 182, rank: 1 },
    airingCacheFile: "./onair_titlesMC.json", airing: () => monoschinos().GetAiringAnime(), airingFromWeb: () => monoschinos().GetAiringAnimeFromWeb(), refreshAiring: () => monoschinos().UpdateAiringAnimeFile(),
    catalog: (q) => monoschinos().SearchMonosChinos(q.search, undefined, q.genres, undefined, ...Pager(q)),
    search: (term, type) => monoschinos().SearchMonosChinos(term, type), meta: (slug) => monoschinos().GetAnimeBySlug(slug),
    streams: (e, onlyInternal, episode) => monoschinos().GetItemStreams(e.slug, onlyInternal, episode),
  },
] as const satisfies readonly ProviderDef[]

export type ProviderKey = typeof REGISTRY[number]["key"]
export const PROVIDER_LIST: readonly ProviderDef[] = REGISTRY
export const PROVIDER_KEYS: readonly ProviderKey[] = REGISTRY.map((p) => p.key)
export const IsProviderKey = (key: string): key is ProviderKey => (PROVIDER_KEYS as readonly string[]).includes(key)
export const GetProvider = (key: string): ProviderDef | undefined => PROVIDER_LIST.find((p) => p.key === key)
//the sources that are off unless the config asks for them ("sources=jkanime")
export const OPT_IN_KEYS: readonly ProviderKey[] = REGISTRY.filter((p) => !p.defaultActive).map((p) => p.key)

//---- finding a show on a site ------------------------------------------------------------------------------------------------------------

export interface FindOptions { type?: string, season?: string | number | undefined }

//Regular-season episodes must not match a site's separate "Specials"/OVA entry (#55)
const NotSpecial = (items: Item[], { type, season }: FindOptions) => (type === "series" && parseInt(String(season)) !== 0) ? items.filter((i) => !/\b(specials?|especial(es)?|ova)\b/i.test(i.title)) : items

/**
 * Searches `term` on the provider and returns the entry (or entries, for a provider with versions) that is the requested one. The
 * generic rule is {@link BestTitleMatch} (no first-result fallback: it served another show's streams); the
 * provider's declared fields adjust it. Throws "No search results!" when nothing is a match.
 */
export async function FindEntries(p: ProviderDef, term: string, options: FindOptions): Promise<Item[]> {
  let items = NotSpecial(await p.search(p.searchBase ? p.searchBase(term) : term, p.searchIgnoresType ? undefined : options.type), options)
  if (p.skipCandidate) items = items.filter((i) => !p.skipCandidate!(i))
  if (p.searchIgnoresType) items = items.filter((i) => !i.type || i.type === options.type)
  if (p.sameSeasonOnly) { //"Season/Part N" of another season is not this one
    items = items.filter((i) => { const n = i.title.match(/\b(?:season|temporada|part|parte)\s*(\d+)/i)?.[1]; return !n || parseInt(n) === (parseInt(String(options.season)) || 1) })
  }
  const picked = p.pickMatches ? p.pickMatches(items, term) : [BestTitleMatch(term, items)].filter((i): i is Item => !!i)
  if (picked.length === 0) throw Error("No search results!")
  return picked
}

/**
 * Fork (audit M2): the search result that is `wanted` (by default the searched term). fuzzysort orders the candidates and drops the far
 * ones, as before; then only one that lib/titleMatch.ts's CompareTitles doesn't call "none" (another season, part, movie/OVA or title) is
 * taken, the first of those. Undefined when none is: without the exact entry, "Overlord" used to become "Overlord II" and served its episodes.
 */
export function BestTitleMatch<T extends { title: string }>(term: string, items: readonly T[], wanted: string = term): T | undefined {
  return fuzzysort.go(term, items, { key: "title", threshold: .5 }).map((r) => r.obj).find((i) => CompareTitles({ title: wanted }, { title: i.title }) !== "none")
}

/** Streams of an episode from the entries a search or an alias gave: one entry, or every version merged. "No streams!" when none has any */
export async function StreamsOfEntries(p: ProviderDef, entries: readonly EntryRef[], onlyInternal: boolean, episode?: string | number): Promise<Stream[]> {
  if (entries.length === 1 && !p.versions) return p.streams(entries[0]!, onlyInternal, episode)
  const all = await Promise.allSettled(entries.map((e) => p.streams(e, onlyInternal, episode)))
  const streams = all.flatMap((r) => r.status === "fulfilled" ? r.value : [])
  if (streams.length < 1) throw Error("No streams!")
  return streams
}

//---- the health probe --------------------------------------------------------------------------------------------------------------------

//Why a step failed, as far as blaming the provider goes. "provider": the site answered with an error, a page that doesn't parse, or nothing
//to play. "network": it never got to the site (our DNS, a reset, a timeout): that says nothing about the provider, so it is "inconclusive"
export type FailureKind = "provider" | "network"
const NETWORK_CODES = /^(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|UNRESOLVABLE_HOST|QUEUE_FULL|UND_ERR_.*)$/
export function ClassifyFailure(err: unknown): { kind: FailureKind, reason: string } {
  const e = err as { name?: string, code?: string, message?: string, cause?: { code?: string } } | null
  const msg = String(e?.message ?? err)
  const code = [e?.code, e?.cause?.code].find((c): c is string => typeof c === "string") ?? "" //a DOMException's code is a number: its name says more
  const http = msg.match(/\b(?:HTTP|Status:?)\s*([45]\d\d)\b/i)?.[1]
  if (http) return Number(http) === 429 ? { kind: "network", reason: "HTTP 429 (rate limited: ours, not the site's)" } : { kind: "provider", reason: `HTTP ${http}` }
  if (NETWORK_CODES.test(code) || e?.name === "TimeoutError" || e?.name === "AbortError" || /fetch failed|timed? ?out|timeout|socket hang up|ECONN|ENOTFOUND|EAI_AGAIN|aborted/i.test(msg)) {
    return { kind: "network", reason: (code || e?.name || "network error").toString().slice(0, 60) }
  }
  //"Invalid response!" (a page that doesn't parse), "No streams!", "Empty response!", "No search results!"
  return { kind: "provider", reason: msg.slice(0, 80) }
}

export interface ProbeStep { ok: boolean, ms: number, kind?: FailureKind, reason?: string, count?: number }
export interface SourcesStep extends ProbeStep { count: number, withBytes: number, slow: number, slowOnly: boolean }
//"ok": all three steps worked. "degraded": sources, but every one slow. "failed": a hard failure of the provider (the site's fault).
//"inconclusive": the probe could not reach the site, or the budget cut it: it says nothing either way
export type ProbeVerdict = "ok" | "degraded" | "failed" | "inconclusive"
export interface ProbeResult { key: string, at: string, catalog: ProbeStep, meta?: ProbeStep, sources?: SourcesStep, verdict: ProbeVerdict, reason: string }

export interface ProbeOptions { signal?: AbortSignal, budgetMs?: number, sampleItems?: number }
const SAMPLE_ITEMS = 3 //how many airing shows are tried to find one with an episode

/**
 * Probe(provider): does the catalogue answer? does a meta parse? does a sample episode give at least one source with bytes?
 * The sample is taken live (the first airing show with an episode, its first episode), so there is no slug to go stale. Never throws.
 */
export async function Probe(p: ProviderDef, options: ProbeOptions = {}): Promise<ProbeResult> {
  const at = new Date().toISOString()
  const timed = async <T>(fn: () => Promise<T>): Promise<{ value?: T, step: ProbeStep }> => {
    const start = Date.now()
    try { const value = await fn(); return { value, step: { ok: true, ms: Date.now() - start } } } catch (err) {
      const { kind, reason } = ClassifyFailure(err)
      return { step: { ok: false, ms: Date.now() - start, kind, reason } }
    }
  }
  const stop = (where: "catalog" | "meta" | "sources", catalog: ProbeStep, step: ProbeStep, extra: Partial<ProbeResult> = {}): ProbeResult => ({
    key: p.key, at, catalog, ...extra, verdict: step.kind === "network" ? "inconclusive" : "failed", reason: `${where}: ${step.reason}`,
  })

  const listing = await timed(async () => { const items = await p.airingFromWeb(); if (!items?.length) throw Error("Invalid response!"); return items })
  if (!listing.step.ok) return stop("catalog", listing.step, listing.step)
  listing.step.count = (listing.value as Item[]).length //fork: airing catalog size for persisted metrics/ranking
  const shows = (listing.value as Item[]).filter((i) => i.type !== "movie").slice(0, options.sampleItems ?? SAMPLE_ITEMS)
  if (shows.length === 0) return { key: p.key, at, catalog: listing.step, verdict: "inconclusive", reason: "catalog: only movies in the airing list" }

  //A show whose meta parses and has episodes, and one of its episodes with streams. One show can fail by itself (an episode nobody uploaded
  //yet), so up to SAMPLE_ITEMS are tried, the first episode and then the last of each; only when none of them gives a stream is it the provider's.
  let metaStep: ProbeStep = { ok: false, ms: 0, kind: "provider", reason: "no airing show has an episode" }
  let found: { value?: Stream[], step: ProbeStep } | undefined, lastFailure: ProbeStep | undefined, parsed = false
  tries: for (const item of shows) {
    const got = await timed(() => p.meta(item.slug))
    if (!got.step.ok) { metaStep = got.step; if (got.step.kind === "network") break; continue }
    const numbers: number[] = (got.value?.videos ?? []).filter((v: { available?: boolean }) => v.available !== false).map((v: { number?: number, episode?: number }) => Number(v.number ?? v.episode ?? 1))
    if (numbers.length === 0) { metaStep = { ok: false, ms: got.step.ms, kind: "provider", reason: "meta without episodes" }; continue }
    parsed = true; metaStep = got.step
    for (const episode of [...new Set([numbers[0]!, numbers[numbers.length - 1]!])]) {
      const tried = await timed(async () => {
        const list = await StreamsOfEntries(p, [{ slug: item.slug, title: item.title, type: item.type }], true, episode)
        if (!list?.length) throw Error("No streams!")
        return list
      })
      if (tried.step.ok) { found = tried; break tries }
      lastFailure = tried.step
      if (tried.step.kind === "network") break tries
    }
  }
  if (!parsed) return stop("meta", listing.step, metaStep, { meta: metaStep })
  if (!found) {
    const failed = lastFailure ?? { ok: false, ms: 0, kind: "provider" as const, reason: "No streams!" }
    //The sample is the NEWEST episodes of the airing list, which is where a hoster is most likely missing a file. A provider whose
    //catalogue and meta answer but whose sample hands out no link is "degradado" (it informs, it never disables): three providers
    //were switched off like that in one day while their whole back catalogue played. Only a broken catalogue or a meta that does
    //not parse is hard evidence.
    //A hard answer from the site (4xx/5xx, an unparsable player) is still evidence and stays a failure; only "the pages opened and
    //handed out no link" is the soft case, because the newest episode of an airing show is exactly where a hoster has no file yet.
    if (lastFailure && !/no streams/i.test(lastFailure.reason ?? "")) return stop("sources", listing.step, failed, { meta: metaStep, sources: { ...failed, count: 0, withBytes: 0, slow: 0, slowOnly: false } })
    return { key: p.key, at, catalog: listing.step, meta: metaStep, sources: { ...failed, ok: false, count: 0, withBytes: 0, slow: 0, slowOnly: false }, verdict: "degraded", reason: `sources: no link in the sample (${failed.reason})` }
  }
  const streams = found.value as Stream[]
  const probes = await ProbeStreams(streams, { budgetMs: options.budgetMs ?? 6000, signal: options.signal, minTargets: 1, log: () => {} })
  const verdicts: StreamProbe[] = streams.filter(CanProbe).map((s) => probes.get(s)).filter((v): v is StreamProbe => !!v)
  const ok = verdicts.filter((v) => v.health === "ok").length, slow = verdicts.filter((v) => v.health === "slow").length
  const dead = verdicts.filter((v) => v.health === "dead" && !v.cut).length
  const base: SourcesStep = { ...found.step, count: streams.length, withBytes: ok + slow, slow, slowOnly: ok === 0 && slow > 0 }
  const done = (sources: SourcesStep, verdict: ProbeVerdict, reason: string): ProbeResult => ({ key: p.key, at, catalog: listing.step, meta: metaStep, sources, verdict, reason })
  if (verdicts.length === 0) return done({ ...base, ok: true }, "ok", `${streams.length} streams, none measurable (external links)`)
  if (ok > 0) return done({ ...base, ok: true }, "ok", `${streams.length} streams, ${ok} measured fast`)
  if (slow > 0) return done({ ...base, ok: true }, "degraded", `${streams.length} streams, all slow`)
  if (dead > 0) return done({ ...base, ok: false, kind: "provider", reason: "no stream gave bytes" }, "failed", "sources: no stream gave bytes")
  //Nothing was measured and nothing was refused: no host gave a byte inside the budget. That is the provider working (it handed out URLs);
  //the silence is between this server and the host, which throttles datacentres (MP4Upload does). Calling it "degradado" every single day
  //for a provider that plays fine at home would be noise dressed as a finding.
  return done({ ...base, ok: true }, "ok", `${streams.length} streams, bytes not measured (host throttles this network)`)
}
