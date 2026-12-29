//Added by this fork: the alternate ids of a series. A provider's own id ("monoschinos:tensei-goblin-...") says nothing about the other
//sites, and its meta carries no IMDB id, so a client that opens the show from that row asks only that site: one source, maybe a slow
//one. Here the same series is looked up on the other providers by its title (lib/titleMatch.ts: equal or near-equal normalized
//title, the episode count as the tie-break, never a vague match) and, when the provider's meta carries a database id, its IMDB id.
//
//The resolution is cached: per (source id, target provider), found for ALIAS_TTL_MS and not-found for MISS_TTL_MS, at most
//ALIAS_MAX series, and one search per pair however many episodes or requests ask (concurrent ones share the same promise). A search
//that failed for a reason that says nothing about the show (network, cancelled request) is not remembered.
import { PROVIDER_LIST, ClassifyFailure, type ProviderDef, type ProviderKey, type Item } from "./providers"
import { MatchCandidates, PickByEpisodes, TitleFromSlug, type Candidate } from "./titleMatch"

export const ALIAS_TTL_MS = 6 * 60 * 60 * 1000
export const MISS_TTL_MS = 30 * 60 * 1000
const INFO_FALLBACK_TTL_MS = 5 * 60 * 1000 //the title came from the slug because the own meta failed: ask again soon
export const ALIAS_MAX = 300
const MAX_TIED = 3 //at most this many metas are opened to count episodes

export interface AliasMatch { slug: string, title: string }
interface SourceInfo { title: string, type?: string, episodes?: number, imdb?: string, fromSlug: boolean }
interface Slot { at: number, ttl: number, promise: Promise<AliasMatch[]> }
interface SourceEntry { at: number, ttl: number, info: Promise<SourceInfo>, targets: Map<string, Slot> }

const cache = new Map<string, SourceEntry>()
export const ForgetAliases = (): void => cache.clear()
export const AliasCacheSize = (): number => cache.size

export interface ResolveOptions {
  providers?: readonly ProviderDef[] //test hook: the registry to resolve against
  meta?: any //the source's own meta, when the caller already has it (/meta): saves asking the site again
  offline?: boolean //don't ask the source's own site at all (it is switched off): the title is the one its slug says
  now?: () => number
}

const EpisodeCount = (meta: any): number => (meta?.videos ?? []).filter((v: { available?: boolean }) => v.available !== false).length

//The database ids the source's meta carries (none of today's sites do) -> IMDB, through the translator the addon already has
async function ImdbOf(p: ProviderDef, meta: any): Promise<string | undefined> {
  const ids = p.externalIds?.(meta)
  if (!ids) return undefined
  const relations = require("../routes/relations.js")
  for (const [type, id] of [["anilist", ids.anilist], ["mal", ids.mal], ["kitsu", ids.kitsu]] as const) {
    if (!id) continue
    const imdb = await relations.GetIMDBIDFromANIMEID(type, id).catch(() => undefined)
    if (typeof imdb === "string" && /^tt\d{1,10}$/.test(imdb)) return imdb
  }
  return undefined
}

async function LoadInfo(p: ProviderDef, slug: string, given?: any): Promise<SourceInfo> {
  try {
    const meta = given ?? await p.meta(slug)
    if (!meta?.name) throw Error("Invalid response!")
    return { title: meta.name, type: meta.type, episodes: EpisodeCount(meta) || undefined, imdb: await ImdbOf(p, meta), fromSlug: false }
  } catch { //the site's page is gone or slow: the slug still says the title, with no episode count to break ties
    return { title: TitleFromSlug(slug), fromSlug: true }
  }
}

//What `target` calls the same series. [] when it doesn't have it; throws when the question couldn't be asked (network, cancelled)
async function MatchOn(target: ProviderDef, info: SourceInfo): Promise<AliasMatch[]> {
  let items: Item[]
  try { items = await target.search(target.searchBase ? target.searchBase(info.title) : info.title, target.searchIgnoresType ? undefined : info.type) } catch (err) {
    if (ClassifyFailure(err).kind === "network") throw err
    return [] //"No search results!", an error page: the show is not (findable) there
  }
  const candidates: (Candidate & { item: Item })[] = items.filter((i) => !target.skipCandidate?.(i)).map((item) => ({ title: item.title, type: item.type, slug: item.slug, item }))
  const tied = MatchCandidates({ title: info.title, type: info.type }, candidates)
  if (tied.length === 0) return []
  if (target.versions || tied.length === 1) return tied.map((c) => ({ slug: c.slug, title: c.title })) //every version of a dubbed site, or the only match
  //equal titles on one site (a sub and a dub entry, two spellings): the episode count tells which is the series
  const counted = await Promise.all(tied.slice(0, MAX_TIED).map(async (c) => ({ ...c, episodes: EpisodeCount(await target.meta(c.slug).catch(() => undefined)) || undefined })))
  const pick = PickByEpisodes(info.episodes, counted) ?? counted[0]!
  return [{ slug: pick.slug, title: pick.title }]
}

const Fresh = (slot: { at: number, ttl: number }, now: number) => now - slot.at < slot.ttl

function SourceEntryFor(provider: ProviderDef, slug: string, options: ResolveOptions): SourceEntry {
  const now = (options.now ?? Date.now)()
  const id = `${provider.key}:${slug}`
  const hit = cache.get(id)
  if (hit && Fresh(hit, now)) { cache.delete(id); cache.set(id, hit); return hit } //LRU refresh
  const entry: SourceEntry = { at: now, ttl: ALIAS_TTL_MS, targets: new Map(), info: options.offline ? Promise.resolve<SourceInfo>({ title: TitleFromSlug(slug), fromSlug: true }) : LoadInfo(provider, slug, options.meta) }
  entry.info.then((info) => { if (info.fromSlug) entry.ttl = INFO_FALLBACK_TTL_MS })
  cache.delete(id)
  cache.set(id, entry)
  while (cache.size > ALIAS_MAX) cache.delete(cache.keys().next().value as string) //drop the oldest
  return entry
}

/**
 * What `targetKey` calls the series `sourceKey:slug`: its entries (one, or every version for a provider with `versions`), [] when it
 * doesn't have it. Cached and shared. Rejects only when the search itself couldn't be made, and then nothing is remembered.
 */
export function AliasFor(sourceKey: string, slug: string, targetKey: string, options: ResolveOptions = {}): Promise<AliasMatch[]> {
  const providers = options.providers ?? PROVIDER_LIST
  const source = providers.find((p) => p.key === sourceKey), target = providers.find((p) => p.key === targetKey)
  if (!source || !target || source === target) return Promise.resolve([])
  const entry = SourceEntryFor(source, slug, options)
  const now = (options.now ?? Date.now)()
  const slot = entry.targets.get(targetKey)
  if (slot && Fresh(slot, now)) return slot.promise
  const fresh: Slot = { at: now, ttl: MISS_TTL_MS, promise: entry.info.then((info) => MatchOn(target, info)) }
  fresh.promise.then((matches) => { if (matches.length) fresh.ttl = ALIAS_TTL_MS }, () => { if (entry.targets.get(targetKey) === fresh) entry.targets.delete(targetKey) })
  entry.targets.set(targetKey, fresh)
  return fresh.promise
}

//The IMDB id of the series, when the source's meta carries a database id that translates to one
export const ImdbFor = async (sourceKey: string, slug: string, options: ResolveOptions = {}): Promise<string | undefined> => {
  const source = (options.providers ?? PROVIDER_LIST).find((p) => p.key === sourceKey)
  return source ? (await SourceEntryFor(source, slug, options).info).imdb : undefined
}

export interface Aliases { imdb?: string, matches: Partial<Record<ProviderKey, AliasMatch[]>> }

/**
 * Everything known about the series on the given providers, waiting at most `waitMs` for the searches still running (they go on and
 * fill the cache). Providers that found nothing, failed or were still running are simply absent from `matches`.
 */
export async function ResolveAliases(sourceKey: string, slug: string, targets: readonly string[], waitMs: number, options: ResolveOptions = {}): Promise<Aliases & { complete: boolean }> {
  const matches: Aliases["matches"] = {}
  let pending = 0
  const asked = targets.filter((k) => k !== sourceKey).map((k) => {
    pending++
    return AliasFor(sourceKey, slug, k, options).then((found) => { if (found.length) matches[k as ProviderKey] = found }, () => {}).finally(() => { pending-- })
  })
  let timer: ReturnType<typeof setTimeout> | undefined, imdb: string | undefined
  const imdbAsked = ImdbFor(sourceKey, slug, options).then((id) => { imdb = id }, () => {})
  await Promise.race([Promise.all([...asked, imdbAsked]), new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs) })])
  clearTimeout(timer)
  return { imdb, matches: { ...matches }, complete: pending === 0 }
}
