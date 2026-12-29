//Added by this fork: the health of each provider, persisted in data/provider-health.json.
//The channel only READS it (here) and leaves out providers marked "disabled" from catalogs and streams, unless the user asks for
//one explicitly with providers=. The state machine (NextHealth) is pure so tests can check every transition.
//Reading is best effort and fails open: a missing, unreadable or malformed file means "everything is fine", never "everything is off".
import fs = require("fs")
import path = require("path")
import { PROVIDER_KEYS, type ProviderKey, type ProbeVerdict } from "./providers"

export type HealthStatus = "ok" | "degraded" | "disabled"
//Fork: measured performance persisted alongside health state so Vercel cold starts inherit real latency/size data
export interface ProviderMetrics {
  catalogMs?: number
  streamMs?: number
  catalogItems?: number
}
export interface ProviderHealth {
  status: HealthStatus
  since: string | null //ISO date the provider entered its current status
  lastCheckedAt: string | null //ISO date of the last review, whatever it found
  consecutiveFailures: number //consecutive reviews with a hard failure of the provider
  consecutiveSlow: number //consecutive reviews that found the provider up but every source slow
  consecutiveSuccesses: number //consecutive green reviews (what brings a "disabled" provider back)
  lastError: string | null //why the last hard failure happened; cleared when the provider is "ok" again
  metrics?: ProviderMetrics
}
export interface HealthFile { version: 1, updatedAt: string | null, providers: Record<string, ProviderHealth> }

export const FAILS_TO_DISABLE = 2 //reviews in a row with a hard failure (HTTP 4xx/5xx of the site, a meta that doesn't parse, zero sources)
export const OKS_TO_ENABLE = 2 //reviews in a row in green
export const SLOWS_TO_DEGRADE = 2 //reviews in a row finding every source slow: one slow afternoon is not a trend
//Audit: "in a row" must mean on different occasions. Two reviews minutes apart saw the same outage twice and switched a healthy provider off;
//a review that comes sooner than this after the last counted one changes nothing. Dates that don't parse (tests) always count.
export const MIN_REVIEW_GAP_MS = 60 * 60 * 1000

export const NewHealth = (): ProviderHealth => ({ status: "ok", since: null, lastCheckedAt: null, consecutiveFailures: 0, consecutiveSlow: 0, consecutiveSuccesses: 0, lastError: null })
export const EmptyHealthFile = (): HealthFile => ({ version: 1, updatedAt: null, providers: Object.fromEntries(PROVIDER_KEYS.map((k) => [k, NewHealth()])) })

const smoothMetric = (prev: number | undefined, fresh: number | undefined): number | undefined => {
  if (typeof fresh !== "number" || !Number.isFinite(fresh) || fresh <= 0) return prev
  return typeof prev === "number" && Number.isFinite(prev) && prev > 0 ? Math.round(0.4 * fresh + 0.6 * prev) : Math.round(fresh)
}
function mergeMetrics(prev: ProviderMetrics | undefined, fresh: ProviderMetrics | undefined): ProviderMetrics | undefined {
  if (!fresh) return prev
  const catalogMs = smoothMetric(prev?.catalogMs, fresh.catalogMs)
  const streamMs = smoothMetric(prev?.streamMs, fresh.streamMs)
  const catalogItems = (typeof fresh.catalogItems === "number" && Number.isFinite(fresh.catalogItems) && fresh.catalogItems > 0)
    ? Math.round(fresh.catalogItems) : prev?.catalogItems
  if (catalogMs === undefined && streamMs === undefined && catalogItems === undefined) return prev
  return { ...(catalogMs !== undefined && { catalogMs }), ...(streamMs !== undefined && { streamMs }), ...(catalogItems !== undefined && { catalogItems }) }
}

/**
 * The state after one review. A hard failure ("failed") counts toward disabling; a green one ("ok") toward re-enabling; "degraded" (sources, all
 * slow) informs but is neither; "inconclusive" (the probe never got to the site, or ran out of time) changes no counter, because it says nothing
 * about the provider. `changed` describes a status change ("ok -> disabled") for the report, or null.
 */
export function NextHealth(prev: ProviderHealth, verdict: ProbeVerdict, reason: string, at: string, metrics?: ProviderMetrics): { next: ProviderHealth, changed: string | null } {
  const gap = Date.parse(at) - Date.parse(prev.lastCheckedAt ?? "")
  if (verdict !== "inconclusive" && gap >= 0 && gap < MIN_REVIEW_GAP_MS) return { next: prev, changed: null } //too soon after the last review: not another occasion
  const mergedMetrics = mergeMetrics(prev.metrics, metrics)
  const next: ProviderHealth = { ...prev, lastCheckedAt: at, ...(mergedMetrics !== undefined && { metrics: mergedMetrics }) }
  if (verdict === "failed") {
    //counters stop at their threshold: 3, 4, 5 identical reviews say nothing more than 2, and a number that grows on every quiet day makes
    //the health file (and the commit that carries it) churn for nothing.
    next.consecutiveFailures = Math.min(prev.consecutiveFailures + 1, FAILS_TO_DISABLE); next.consecutiveSuccesses = 0; next.consecutiveSlow = 0; next.lastError = reason
    if (prev.status !== "disabled" && next.consecutiveFailures >= FAILS_TO_DISABLE) { next.status = "disabled"; next.since = at }
  } else if (verdict === "degraded") {
    next.consecutiveFailures = 0; next.consecutiveSuccesses = 0 //a hard failure streak is broken, but it is not green either
    next.consecutiveSlow = Math.min(prev.consecutiveSlow + 1, SLOWS_TO_DEGRADE)
    //Sticky on purpose: the throughput a datacentre sees flaps from one run to the next (a host throttles it or it doesn't), and flipping
    //the state every day turned the daily report into a commit and a message about nothing.
    if (prev.status === "ok" && next.consecutiveSlow >= SLOWS_TO_DEGRADE) { next.status = "degraded"; next.since = at }
  } else if (verdict === "ok") {
    next.consecutiveFailures = 0; next.consecutiveSlow = 0; next.consecutiveSuccesses = Math.min(prev.consecutiveSuccesses + 1, OKS_TO_ENABLE)
    if ((prev.status === "degraded" || prev.status === "disabled") && next.consecutiveSuccesses >= OKS_TO_ENABLE) { next.status = "ok"; next.since = at }
    if (next.status === "ok") next.lastError = null
  }
  return { next, changed: next.status !== prev.status ? `${prev.status} -> ${next.status}` : null }
}

//---- reading it from the channel -----------------------------------------------------------------------------------------------------------

//dist/lib/providerHealth.js -> <project>/data/provider-health.json (the same place from lib/ when run with ts-node). PROVIDER_HEALTH_FILE overrides it (tests)
const HealthPath = (): string => process.env.PROVIDER_HEALTH_FILE || path.join(__dirname, "..", "..", "data", "provider-health.json")
const RELOAD_MS = 60 * 1000 //a running server notices a new file within a minute
let cached: { at: number, file: string, disabled: Set<ProviderKey>, metrics: Partial<Record<ProviderKey, ProviderMetrics>> } | undefined

export function ParseHealthFile(text: string): HealthFile | undefined {
  try {
    const data = JSON.parse(text)
    if (data?.version !== 1 || typeof data.providers !== "object" || data.providers === null) return undefined
    return data as HealthFile
  } catch { return undefined }
}

const cleanMetric = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined

function LoadHealth(): { disabled: Set<ProviderKey>, metrics: Partial<Record<ProviderKey, ProviderMetrics>> } {
  const file = HealthPath()
  if (cached && cached.file === file && Date.now() - cached.at < RELOAD_MS) return cached
  let disabled = new Set<ProviderKey>()
  const metrics: Partial<Record<ProviderKey, ProviderMetrics>> = {}
  try {
    const parsed = ParseHealthFile(fs.readFileSync(file, "utf8"))
    if (parsed) {
      disabled = new Set(PROVIDER_KEYS.filter((k) => parsed.providers[k]?.status === "disabled"))
      for (const k of PROVIDER_KEYS) {
        const m = parsed.providers[k]?.metrics
        if (m && typeof m === "object") {
          const catalogMs = cleanMetric(m.catalogMs), streamMs = cleanMetric(m.streamMs), catalogItems = cleanMetric(m.catalogItems)
          if (catalogMs !== undefined || streamMs !== undefined || catalogItems !== undefined) {
            metrics[k] = { ...(catalogMs !== undefined && { catalogMs }), ...(streamMs !== undefined && { streamMs }), ...(catalogItems !== undefined && { catalogItems }) }
          }
        }
      }
    }
  } catch { /* no file (a deploy without data/): fail open */ }
  cached = { at: Date.now(), file, disabled, metrics }
  return cached
}

//The providers the health file marks "disabled" (empty when there is no usable file)
export const HealthDisabled = (): ReadonlySet<ProviderKey> => LoadHealth().disabled
//Fork: persisted latency & catalog-size metrics from data/provider-health.json (empty when absent)
export const HealthMetrics = (): Readonly<Partial<Record<ProviderKey, ProviderMetrics>>> => LoadHealth().metrics
//test hook: forget what was read
export const ForgetHealth = (): void => { cached = undefined }
