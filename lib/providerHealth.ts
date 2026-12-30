//Added by this fork: the health of each provider, as last written by tools/salud-proveedores.mjs into data/provider-health.json.
//The channel only READS it (here) and leaves out the providers marked "deshabilitado" from catalogs and streams, unless the user asks for
//one explicitly with providers=. The state machine (NextHealth) is pure so tools/prueba-salud.mjs can check every transition.
//Reading is best effort and fails open: a missing, unreadable or malformed file means "everything is fine", never "everything is off".
import fs = require("fs")
import path = require("path")
import { PROVIDER_KEYS, type ProviderKey, type ProbeVerdict } from "./providers"

export type Estado = "ok" | "degradado" | "deshabilitado"
//Fork: measured performance persisted alongside health state so Vercel cold starts inherit real latency/size data
export interface ProviderMetrics {
  catalogMs?: number
  streamMs?: number
  catalogItems?: number
}
export interface ProviderHealth {
  estado: Estado
  desde: string | null //ISO date the provider entered its current estado
  ultimaRevision: string | null //ISO date of the last review, whatever it found
  fallosSeguidos: number //consecutive reviews with a hard failure of the provider
  lentosSeguidos: number //consecutive reviews that found the provider up but every source slow
  aciertosSeguidos: number //consecutive green reviews (what brings a "deshabilitado" back)
  ultimoError: string | null //why the last hard failure happened; cleared when the provider is "ok" again
  metrics?: ProviderMetrics
}
export interface HealthFile { version: 1, actualizado: string | null, proveedores: Record<string, ProviderHealth> }

export const FAILS_TO_DISABLE = 2 //reviews in a row with a hard failure (HTTP 4xx/5xx of the site, a meta that doesn't parse, zero sources)
export const OKS_TO_ENABLE = 2 //reviews in a row in green
export const SLOWS_TO_DEGRADE = 2 //reviews in a row finding every source slow: one slow afternoon is not a trend
//Audit: "in a row" must mean on different occasions. Two reviews minutes apart (tools/salud-proveedores.mjs has no scheduler, the history of
//2026-11-23 has several a few minutes apart) saw the same outage twice and switched a healthy provider off; a review that comes sooner than
//this after the last counted one changes nothing. Dates that don't parse (tests) always count.
export const MIN_REVIEW_GAP_MS = 60 * 60 * 1000

export const NewHealth = (): ProviderHealth => ({ estado: "ok", desde: null, ultimaRevision: null, fallosSeguidos: 0, lentosSeguidos: 0, aciertosSeguidos: 0, ultimoError: null })
export const EmptyHealthFile = (): HealthFile => ({ version: 1, actualizado: null, proveedores: Object.fromEntries(PROVIDER_KEYS.map((k) => [k, NewHealth()])) })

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
 * The state after one review. A hard failure ("fallo") counts toward disabling; a green one ("ok") toward re-enabling; "degradado" (sources, all
 * slow) informs but is neither; "inconcluso" (the probe never got to the site, or ran out of time) changes no counter, because it says nothing
 * about the provider. `changed` describes an estado change ("ok -> deshabilitado") for the report, or null.
 */
export function NextHealth(prev: ProviderHealth, verdict: ProbeVerdict, reason: string, at: string, metrics?: ProviderMetrics): { next: ProviderHealth, changed: string | null } {
  const gap = Date.parse(at) - Date.parse(prev.ultimaRevision ?? "")
  if (verdict !== "inconcluso" && gap >= 0 && gap < MIN_REVIEW_GAP_MS) return { next: prev, changed: null } //too soon after the last review: not another occasion
  const mergedMetrics = mergeMetrics(prev.metrics, metrics)
  const next: ProviderHealth = { ...prev, ultimaRevision: at, ...(mergedMetrics !== undefined && { metrics: mergedMetrics }) }
  if (verdict === "fallo") {
    //counters stop at their threshold: 3, 4, 5 identical reviews say nothing more than 2, and a number that grows on every quiet day makes
    //the health file (and the commit that carries it) churn for nothing.
    next.fallosSeguidos = Math.min(prev.fallosSeguidos + 1, FAILS_TO_DISABLE); next.aciertosSeguidos = 0; next.lentosSeguidos = 0; next.ultimoError = reason
    if (prev.estado !== "deshabilitado" && next.fallosSeguidos >= FAILS_TO_DISABLE) { next.estado = "deshabilitado"; next.desde = at }
  } else if (verdict === "degradado") {
    next.fallosSeguidos = 0; next.aciertosSeguidos = 0 //a hard failure streak is broken, but it is not green either
    next.lentosSeguidos = Math.min(prev.lentosSeguidos + 1, SLOWS_TO_DEGRADE)
    //Sticky on purpose: the throughput a datacentre sees flaps from one run to the next (a host throttles it or it doesn't), and flipping
    //the state every day turned the daily report into a commit and a message about nothing.
    if (prev.estado === "ok" && next.lentosSeguidos >= SLOWS_TO_DEGRADE) { next.estado = "degradado"; next.desde = at }
  } else if (verdict === "ok") {
    next.fallosSeguidos = 0; next.lentosSeguidos = 0; next.aciertosSeguidos = Math.min(prev.aciertosSeguidos + 1, OKS_TO_ENABLE)
    if ((prev.estado === "degradado" || prev.estado === "deshabilitado") && next.aciertosSeguidos >= OKS_TO_ENABLE) { next.estado = "ok"; next.desde = at }
    if (next.estado === "ok") next.ultimoError = null
  }
  return { next, changed: next.estado !== prev.estado ? `${prev.estado} -> ${next.estado}` : null }
}

//---- reading it from the channel -----------------------------------------------------------------------------------------------------------

//dist/lib/providerHealth.js -> <project>/data/provider-health.json (the same place from lib/ when run with ts-node). PROVIDER_HEALTH_FILE overrides it (tests)
const HealthPath = (): string => process.env.PROVIDER_HEALTH_FILE || path.join(__dirname, "..", "..", "data", "provider-health.json")
const RELOAD_MS = 60 * 1000 //a running server notices a new file within a minute
let cached: { at: number, file: string, disabled: Set<ProviderKey>, metrics: Partial<Record<ProviderKey, ProviderMetrics>> } | undefined

export function ParseHealthFile(text: string): HealthFile | undefined {
  try {
    const data = JSON.parse(text)
    if (data?.version !== 1 || typeof data.proveedores !== "object" || data.proveedores === null) return undefined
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
      disabled = new Set(PROVIDER_KEYS.filter((k) => parsed.proveedores[k]?.estado === "deshabilitado"))
      for (const k of PROVIDER_KEYS) {
        const m = parsed.proveedores[k]?.metrics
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

//The providers the health file marks "deshabilitado" (empty when there is no usable file)
export const HealthDisabled = (): ReadonlySet<ProviderKey> => LoadHealth().disabled
//Fork: persisted latency & catalog-size metrics from data/provider-health.json (empty when absent)
export const HealthMetrics = (): Readonly<Partial<Record<ProviderKey, ProviderMetrics>>> => LoadHealth().metrics
//test hook: forget what was read
export const ForgetHealth = (): void => { cached = undefined }
