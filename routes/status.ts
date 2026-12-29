//Added by this fork: GET /status, the data behind the badges of /configure.
//It probes one known listing page per provider, in parallel, through the shared fetch (lib/http.ts), and nothing else.
import express = require("express")
import { RecentStreamFailure, type ProviderKey } from "../lib/providerStatus"
import { PROVIDER_LIST } from "../lib/providers"
import CLIENT_CACHE = require("../lib/clientCache")

const PROBE_TIMEOUT_MS = Number(process.env.STATUS_PROBE_TIMEOUT_MS) > 0 ? Number(process.env.STATUS_PROBE_TIMEOUT_MS) : 8000
const SLOW_MS = 4000 //a 2xx slower than this is "degraded"
const CACHE_MS = 5 * 60 * 1000 //healthy probes are kept this long. In memory, so per instance on Vercel and lost on a cold start
const FAILURE_CACHE_MS = 15 * 1000 //fork: never lock an all-down/all-timeout snapshot for 5 min
const MIN_REFRESH_MS = 5 * 1000 //fork: server-side 5 s floor for manual ?fresh=1 checks (matches /configure cooldown)

//Each site's own listing page (the same ones the catalogs read; never the adult sections), from the registry
const PROBES = Object.fromEntries(PROVIDER_LIST.map((p) => [p.key, p.listingUrl])) as Record<ProviderKey, string>
const OPT_IN_KEYS = new Set(PROVIDER_LIST.filter((p) => !p.defaultActive).map((p) => p.key))
type State = "online" | "degraded" | "down"
export interface ProviderProbe { ok: boolean, ms: number | null, state: State, lastError: string | null }
export interface StatusSnapshot { checkedAt: string, providers: Record<ProviderKey, ProviderProbe> }

async function Probe(url: string): Promise<ProviderProbe> {
  const start = Date.now()
  try {
    //"no-store": a cached page would answer in 0 ms and say nothing about the site (see lib/http.ts)
    const resp = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    const ms = Date.now() - start
    if (resp.ok) return { ok: true, ms, state: ms >= SLOW_MS ? "degraded" : "online", lastError: null }
    if (resp.status === 403 || resp.status === 404 || resp.status === 410 || resp.status >= 500) return { ok: false, ms, state: "down", lastError: `HTTP ${resp.status}` }
    return { ok: false, ms, state: "degraded", lastError: `HTTP ${resp.status}` }
  } catch (err) {
    const timedOut = (err as { name?: string } | null)?.name === "TimeoutError" || (err as { name?: string } | null)?.name === "AbortError"
    return { ok: false, ms: null, state: "down", lastError: timedOut ? "timeout" : "network error" } //never the raw error: it can carry URLs
  }
}

let cached: StatusSnapshot | undefined, cachedAt = 0, running: Promise<StatusSnapshot> | undefined

const allProbedDown = (snap: StatusSnapshot): boolean => {
  const probedKeys = (Object.keys(snap.providers) as ProviderKey[]).filter((k) => !(process.env.VERCEL && OPT_IN_KEYS.has(k)))
  return probedKeys.length > 0 && probedKeys.every((k) => snap.providers[k]?.state === "down")
}

async function RunProbes(): Promise<StatusSnapshot> {
  const keys = Object.keys(PROBES) as ProviderKey[]
  //Fork: skip probing opt-in sources blocked on datacenter IPs (e.g. JKAnime on Vercel) so /status doesn't waste requests
  const results = await Promise.all(keys.map((k) =>
    (process.env.VERCEL && OPT_IN_KEYS.has(k))
      ? Promise.resolve<ProviderProbe>({ ok: false, ms: null, state: "down", lastError: "unavailable on datacenter IPs" })
      : Probe(PROBES[k])
  ))
  const providers = Object.fromEntries(keys.map((k, i) => [k, results[i]])) as StatusSnapshot["providers"]
  return { checkedAt: new Date().toISOString(), providers }
}

//The last real /stream attempt of a provider wins over its probe: a site can answer its listing and still fail on episodes
function Overlay(snap: StatusSnapshot): StatusSnapshot {
  const providers = { ...snap.providers }
  for (const k of Object.keys(providers) as ProviderKey[]) {
    const failure = RecentStreamFailure(k)
    if (failure) providers[k] = { ok: false, ms: providers[k].ms, state: "down", lastError: `stream: ${failure}` }
  }
  return { ...snap, providers }
}

//cached=true when served without probing; fresh=true re-probes if at least MIN_REFRESH_MS elapsed since cachedAt
export async function GetStatus(options: { fresh?: boolean } = {}): Promise<StatusSnapshot & { cached: boolean }> {
  const age = Date.now() - cachedAt
  const ttl = cached && allProbedDown(cached) ? FAILURE_CACHE_MS : CACHE_MS
  const wantsFresh = Boolean(options.fresh) && age >= MIN_REFRESH_MS
  if (cached && !wantsFresh && age < ttl) return { ...Overlay(cached), cached: true }
  if (!running) {
    running = RunProbes().then((snap) => { cached = snap; cachedAt = Date.now(); return snap }).finally(() => { running = undefined })
  }
  const snap = await running
  return { ...Overlay(snap), cached: false }
}

//Whatever is cached, without probing (the page renders with it and the browser asks /status for fresh data).
//Fork: on Vercel, never fire a background probe after /configure responds: Vercel freezes the container right after the
//response, pausing TLS/DNS sockets while AbortSignal.timeout keeps ticking and causing every provider to time out.
export function PeekStatus(): (StatusSnapshot & { cached: boolean }) | undefined {
  if (!cached) {
    if (!process.env.VERCEL) GetStatus().catch(() => {}) //warm it only on long-lived servers
    return undefined
  }
  const ttl = allProbedDown(cached) ? FAILURE_CACHE_MS : CACHE_MS
  if (Date.now() - cachedAt >= ttl) return undefined
  return { ...Overlay(cached), cached: true }
}

const router = express.Router()
router.get("/status", (req, res) => {
  const fresh = req.query.fresh === "1"
  //Fork (audit B2): the plain one is shared by the CDN for a few seconds; ?fresh=1 ("Check sources") and errors are never stored
  res.header("Cache-Control", fresh ? "no-store" : CLIENT_CACHE.statusEdge)
  GetStatus({ fresh }).then((s) => res.json(s)).catch((err) => {
    console.error("Error probing providers:", err)
    res.status(500).header("Cache-Control", "no-store").json({ message: "Internal error" })
  })
})
export default router
