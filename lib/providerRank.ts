//Added by this fork: the order of the sources. The user's own "order" config
//wins; the sources it doesn't name follow a learned default that starts from a measured seed table. Two separate rankings:
//the catalogue order (manifest) learns from catalogue latency, tie-broken by the largest catalogue seen, and the stream
//order learns from stream latency. Per instance and in memory: a cold start falls back to the seed.
import { PROVIDERS, type ProviderKey } from "./providerStatus"
import { PROVIDER_LIST } from "./providers"
import { HealthMetrics } from "./providerHealth"
import { ParseOrder } from "./validate"

//Measured 2026-11-20 (kept in the registry, lib/providers.ts): size of each catalogue and the position it earns by size
const SEED = Object.fromEntries(PROVIDER_LIST.map((p) => [p.key, p.seed])) as Record<ProviderKey, { size: number, rank: number }>
const ALPHA = 0.3
//Thresholds: a learned value only counts after MIN_SAMPLES, and a source only overtakes the one above it when it is
//at least 20% better (latency lower by 20%, or catalogue size higher by 20% when the latencies are within 10%)
export type RankKind = "catalog" | "stream"
export const MIN_SAMPLES: Record<RankKind, number> = { catalog: 5, stream: 8 }
export const BETTER_BY = 0.2, LATENCY_TIE = 0.1
const FAILURE_MS = 5 * 60 * 1000

//Everything below lives in memory, per instance: a cold start falls back to the seed table
interface Series { latency: number, samples: number }
const latency: Record<RankKind, Map<ProviderKey, Series>> = { catalog: new Map(), stream: new Map() }
const maxSize = new Map<ProviderKey, number>() //largest catalogue ever served, only a tie-break for the catalogue order
const failedUntil = new Map<ProviderKey, number>()
const seedOrder = PROVIDERS.map((p) => p.k).sort((a, b) => SEED[a].rank - SEED[b].rank)
const learned: Record<RankKind, ProviderKey[]> = { catalog: [...seedOrder], stream: [...seedOrder] } //order kept between samples
const keyOf = (name: string): ProviderKey | undefined => PROVIDERS.find((p) => p.k === name.toLowerCase())?.k

function Observe(kind: RankKind, key: ProviderKey, ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return
  const s = latency[kind].get(key)
  if (s) { s.latency = ALPHA * ms + (1 - ALPHA) * s.latency; s.samples++ } else latency[kind].set(key, { latency: ms, samples: 1 })
  Resort(kind)
}

//True when `a` deserves to sit above `b`: only with enough samples on both, and clearly (not marginally) better
function Beats(kind: RankKind, a: ProviderKey, b: ProviderKey): boolean {
  const la = latency[kind].get(a), lb = latency[kind].get(b)
  if (!la || !lb || la.samples < MIN_SAMPLES[kind] || lb.samples < MIN_SAMPLES[kind]) return false
  if (la.latency < lb.latency * (1 - BETTER_BY)) return true
  if (kind !== "catalog" || Math.abs(la.latency - lb.latency) > LATENCY_TIE * Math.max(la.latency, lb.latency)) return false
  return (maxSize.get(a) ?? 0) >= (maxSize.get(b) ?? 0) * (1 + BETTER_BY) && (maxSize.get(a) ?? 0) > 0
}

//Adjacent swaps only, among the sources with enough samples (the rest keep their slot): a source climbs past its
//neighbour when it Beats it, otherwise the previous relative order stays
function Resort(kind: RankKind): void {
  const order = learned[kind]
  const slots = order.map((k, i) => ({ k, i })).filter((x) => (latency[kind].get(x.k)?.samples ?? 0) >= MIN_SAMPLES[kind])
  const ranked = slots.map((x) => x.k)
  for (let pass = 0, moved = true; moved && pass < ranked.length ** 2; pass++) {
    moved = false
    for (let i = 1; i < ranked.length; i++) {
      if (Beats(kind, ranked[i]!, ranked[i - 1]!)) { [ranked[i - 1], ranked[i]] = [ranked[i]!, ranked[i - 1]!]; moved = true }
    }
  }
  slots.forEach((x, n) => { order[x.i] = ranked[n]! })
}

//A source delivered streams in `ms`: refines its stream latency and clears its failure
export function RecordLatency(name: string, ms: number): void {
  const key = keyOf(name)
  if (!key || !Number.isFinite(ms) || ms < 0) return //Apotoxin and others aren't ranked
  failedUntil.delete(key)
  Observe("stream", key, ms)
}

//A source really failed (not "the show isn't there"): goes to the end for 5 minutes, then back to its learned place
export function RecordFailure(name: string): void {
  const key = keyOf(name.split("|")[0] ?? "")
  if (key) failedUntil.set(key, Date.now() + FAILURE_MS)
}

//A catalogue ("monoschinos", "tioanime|onair") was served with `size` items after `ms`
export function RecordCatalog(catalogId: string, ms: number, size: number): void {
  const key = keyOf(catalogId.split("|")[0] ?? "")
  if (!key) return
  if (size > 0) failedUntil.delete(key) //a healthy non-empty catalogue clears a transient failure mark
  if (size > (maxSize.get(key) ?? 0)) maxSize.set(key, size)
  Observe("catalog", key, ms)
}

//Fork: cold-start order enriched by persisted latency/catalog metrics in data/provider-health.json.
//Providers with live samples (>= MIN_SAMPLES) use their live EMA; others inherit persisted health metrics
//so a fresh Vercel instance already ranks faster providers higher before accumulating samples.
function EffectiveOrder(kind: RankKind): ProviderKey[] {
  const order = [...learned[kind]]
  const persisted = HealthMetrics()
  const metricOf = (k: ProviderKey): { ms: number, size: number } | undefined => {
    const live = latency[kind].get(k)
    if (live && live.samples >= MIN_SAMPLES[kind]) {
      return { ms: live.latency, size: maxSize.get(k) ?? persisted[k]?.catalogItems ?? SEED[k].size }
    }
    const pm = persisted[k]
    const ms = kind === "catalog" ? pm?.catalogMs : pm?.streamMs
    if (ms === undefined) return undefined
    return { ms, size: maxSize.get(k) ?? pm?.catalogItems ?? SEED[k].size }
  }
  const slots = order.map((k, i) => ({ k, i, m: metricOf(k) })).filter((x): x is { k: ProviderKey, i: number, m: { ms: number, size: number } } => x.m !== undefined)
  if (slots.length < 2) return order
  const ranked = slots.map((x) => x.k)
  const unmeasured = order.filter((k) => !ranked.includes(k))
  const beats = (a: ProviderKey, b: ProviderKey): boolean => {
    const ma = metricOf(a)!, mb = metricOf(b)!
    if (ma.ms < mb.ms * (1 - BETTER_BY)) return true
    if (kind !== "catalog" || Math.abs(ma.ms - mb.ms) > LATENCY_TIE * Math.max(ma.ms, mb.ms)) return false
    return ma.size >= mb.size * (1 + BETTER_BY) && ma.size > 0
  }
  for (let pass = 0, moved = true; moved && pass < ranked.length ** 2; pass++) {
    moved = false
    for (let i = 1; i < ranked.length; i++) {
      if (beats(ranked[i]!, ranked[i - 1]!)) { [ranked[i - 1], ranked[i]] = [ranked[i]!, ranked[i - 1]!]; moved = true }
    }
  }
  //Measured healthy providers go ahead of unmeasured/failing ones instead of leaving an unmeasured provider pinned mid-list
  return [...ranked, ...unmeasured]
}

//Every source, highest priority first: the user's order exactly, then the rest in their learned order (stream order by
//default, the catalogue one for the manifest), with the sources that failed in the last 5 minutes at the end
export function RankProviders(config?: URLSearchParams, kind: RankKind = "stream"): ProviderKey[] {
  const explicit = ParseOrder(config?.get("order"))
  const now = Date.now()
  const rest = EffectiveOrder(kind).filter((k) => !explicit.includes(k))
  const down = (k: ProviderKey) => (failedUntil.get(k) ?? 0) > now
  return [...explicit, ...rest.filter((k) => !down(k)), ...rest.filter(down)]
}

//Stable sort of the manifest's catalogues by their source's position. A catalogue id is "{source}" (search), "{source}|genres"
//or "{source}|onair": each kind keeps the place it had, only the sources inside it are reordered. Others stay put
export function OrderCatalogs<T extends { id: string }>(catalogs: T[], order: ProviderKey[]): T[] {
  const kindOf = (id: string) => order.includes((id.split("|")[0] ?? "") as ProviderKey) ? id.split("|")[1] ?? "" : id //not a source's: its own kind
  const kindFirst = (c: T) => catalogs.findIndex((o) => kindOf(o.id) === kindOf(c.id))
  const position = (c: T) => { const i = order.indexOf((c.id.split("|")[0] ?? "") as ProviderKey); return i === -1 ? order.length : i }
  return catalogs.map((c, index) => ({ c, index })).sort((a, b) => kindFirst(a.c) - kindFirst(b.c) || position(a.c) - position(b.c) || a.index - b.index).map((x) => x.c)
}
