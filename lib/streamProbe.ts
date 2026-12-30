//Added by this fork: measures the streams /stream is about to answer with, so the answer can put the ones that play first
//(OrderByHealth in lib/streamPolicy.ts) and the user sees what was measured (AnnotateStreams). One probe per stream, all in parallel,
//inside a hard time budget and a hard byte budget. A probe measures THROUGHPUT, not the answer: a host that accepts the request fast
//and then trickles the body (MP4Upload: 10 s to the first byte, ~45 KB/s) must not pass as healthy.
// - direct links (mp4): GET with `Range: bytes=0-399999`, the body read for as long as the sample window lasts
// - HLS (.m3u8): the master, then the first variant, then the first segment of it, which is the part that is measured
// - the requests go through CreateFetch, so the private-host block, the redirect checks and the hoster's own headers
//   (behaviorHints.proxyHeaders.request: Referer, User-Agent) apply exactly as for any other request of the addon
//A probe can lie (geoblock, a passing 403): its verdict only orders the streams, nothing is dropped. See tools/prueba-orden.mjs.
import type { Stream } from "./streamTypes"
import { AssertPublicUrl, CreateFetch, CreateHostGuard, PinnedFetch, type HostGuard } from "./http"

type FetchFn = typeof globalThis.fetch

export type Health = "ok" | "lento" | "muerto"
//kbps: KB/s measured on the body (absent when nothing was measured). cut: the probe was stopped by the budget, so it says nothing
//about the host (it still counts as "muerto" for the order, but AnnotateStreams writes nothing for it)
export interface Probe { health: Health, ms: number, hls: boolean, reason?: string, kbps?: number, cut?: boolean }

export const SLOW_MS = 1500 //a first byte later than this = "lento"
export const SLOW_KBPS = 150 //below this throughput = "lento" (a 480p stream needs ~90-120 KB/s, plus headroom)
//Off by default since 2026-11-23: the owner's own measurement was that every second spent here is a second the list takes to appear, and a
//speed measured from a datacentre says little about a Roku at home (a host that throttles this network looked dead while playing fine there).
//Set STREAM_PROBE_MS=2000 to bring it back; the ordering code is intact.
const DEFAULT_BUDGET_MS = 0 //all the probes together
const PROBE_BYTES = 400_000 //the most one probe may download (playlists included): what it reserves from TOTAL_BYTES
const TOTAL_BYTES = 3_000_000 //the most all the probes of one answer may download: 7 probes of PROBE_BYTES; the rest are not probed
const PLAYLIST_BYTES = 32 * 1024 //a playlist is read up to here (the first variant / segment are at the top)
const SAMPLE_MS = 1500 //a body is read for this long after its first byte at most: enough to see a rate, short enough not to hold the answer
const MIN_SAMPLE_BYTES = 32 * 1024 //this much after the first chunk is a measurement by itself
const MIN_OBSERVE_MS = 500 //...and so is this long a look at a body, however little came
const MIN_RATE_WINDOW_MS = 100 //a rate over less time than this is a lower bound, so the time is floored (no 16 MB/s from 400 KB in 25 ms)
const MIN_VIDEO_BYTES = 1024 //a body that ends before this is not video (Uqload's empty 105-byte segments)
const WINDOW_SHARE = 0.95 //the bodies are read until this share of the budget, so a probe ends by itself before the budget cuts it
const VERDICT_TTL_MS = 60 * 1000 //a retry of the same episode (open + retry) must not pay for the probes again
const VERDICT_MAX = 500

//STREAM_PROBE_MS=0 switches probing off; read on every call so a test can change it
export function ProbeBudgetMs(): number {
  const raw = process.env.STREAM_PROBE_MS
  return raw !== undefined && raw.trim() !== "" && Number(raw) >= 0 ? Number(raw) : DEFAULT_BUDGET_MS
}

//Streams with a web link: torrents and external pages (they open in a browser) have nothing to measure
export const CanProbe = (stream: Stream): stream is Stream & { url: string } => typeof stream.url === "string" && /^https?:\/\//i.test(stream.url)

//Private request headers the probes use to talk to SniffingFetch (it strips them: no host ever sees them) and the response headers
//it answers with. They travel through CreateFetch, which keeps the headers of a request across redirect hops.
const ASK = { read: "x-probe-read", keep: "x-probe-keep", until: "x-probe-until" } as const
const GOT = { url: "x-probe-url", bytes: "x-probe-bytes", first: "x-probe-first-ms", read: "x-probe-read-ms", firstLen: "x-probe-first-bytes", end: "x-probe-end" } as const

/**
 * Wraps a fetch so the answer never carries more than `x-probe-keep` bytes of body, whatever the host sends: CreateFetch (which sits
 * on top) reads the body to the end, so a host that ignores `Range` and starts sending a whole video must not be downloaded by it.
 * The body is read HERE, at the bottom, where the clock is honest: up to `x-probe-read` bytes, until the epoch ms `x-probe-until`,
 * or SAMPLE_MS after the first byte. What happened comes back in `x-probe-*` response headers: bytes read, ms to the first byte,
 * ms from the first byte to the end, size of the first chunk, the URL that answered, and why it ended (done | cap | sample | window).
 * No `x-probe-read` header = no body is read (HEAD-like), as for the redirect hops.
 */
export function SniffingFetch(base: FetchFn): FetchFn {
  return (async (input: Parameters<FetchFn>[0], init?: RequestInit) => {
    const asked = new Headers(init?.headers)
    const maxBytes = Number(asked.get(ASK.read)) || 0, keep = Math.min(Number(asked.get(ASK.keep)) || 0, maxBytes), until = Number(asked.get(ASK.until)) || Infinity
    for (const name of Object.values(ASK)) asked.delete(name)
    const sent = performance.now()
    const resp = await base(input, { ...init, headers: asked })
    const headers = new Headers(resp.headers)
    headers.delete("content-length"); headers.delete("content-encoding") //they describe the full body, not the part we keep
    headers.set(GOT.url, String(input instanceof Request ? input.url : input)) //the hop that answered: relative playlist URIs resolve against it
    if (!resp.body || maxBytes <= 0) {
      resp.body?.cancel().catch(() => {})
      return new Response(null, { status: resp.status, headers })
    }
    const reader = resp.body.getReader(), kept: Uint8Array[] = []
    let size = 0, keptSize = 0, firstAt = -1, firstLen = 0, end = "done"
    const stoppedBy = () => firstAt < 0 || until - Date.now() <= 0 ? "window" : "sample"
    try {
      while (size < maxBytes) {
        const wait = Math.min(until - Date.now(), firstAt < 0 ? Infinity : SAMPLE_MS - (performance.now() - firstAt))
        if (wait <= 0) { end = stoppedBy(); break }
        let timer: ReturnType<typeof setTimeout> | undefined
        const next = Number.isFinite(wait)
          ? await Promise.race([reader.read(), new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), wait) })])
          : await reader.read()
        clearTimeout(timer)
        if (next === null) { end = stoppedBy(); break }
        if (next.done) break
        if (firstAt < 0) { firstAt = performance.now(); firstLen = next.value.length }
        size += next.value.length
        if (keptSize < keep) { kept.push(next.value.subarray(0, keep - keptSize)); keptSize += kept.at(-1)!.length }
      }
      if (size >= maxBytes) end = "cap"
    } finally { reader.cancel().catch(() => {}) }
    const stopped = performance.now()
    headers.set(GOT.bytes, String(size)); headers.set(GOT.firstLen, String(firstLen)); headers.set(GOT.end, end)
    headers.set(GOT.first, String(firstAt < 0 ? -1 : Math.round(firstAt - sent))); headers.set(GOT.read, String(firstAt < 0 ? 0 : Math.round(stopped - firstAt)))
    return new Response(Buffer.concat(kept), { status: resp.status, headers })
  }) as FetchFn
}

//The fetch the probes use: own cache, own per-host limits (three MP4Upload links must not wait for each other's slot)
export function CreateProbeFetch(base?: FetchFn, guard: HostGuard = CreateHostGuard()): FetchFn {
  return CreateFetch(SniffingFetch(base ?? PinnedFetch(guard)), { guard, maxPerHost: 8, maxQueuePerHost: 64, maxRetryWait: 0, requestTimeout: 5000 })
}
let defaultFetch: FetchFn | undefined
//for tests: the fetch the route's probes use (undefined goes back to the real one)
export const UseProbeFetch = (fn: FetchFn | undefined): void => { defaultFetch = fn }
const DefaultFetch = (): FetchFn => defaultFetch ??= CreateProbeFetch()

const verdicts = new Map<string, { probe: Probe, time: number }>()
export const ForgetProbes = (): void => verdicts.clear()

//What the stream's own player would send: the hoster's Referer and User-Agent
function HosterHeaders(stream: Stream): Record<string, string> {
  const request = (stream.behaviorHints as { proxyHeaders?: { request?: Record<string, unknown> } } | undefined)?.proxyHeaders?.request
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(request ?? {})) if (typeof v === "string") headers[k] = v
  return headers
}

//The hoster's label as the sources name it ("YourUpload"), for the log line: the host if there is none. Never the URL (it carries tokens)
function HosterLabel(stream: Stream & { url: string }): string {
  const label = (stream.name ?? "").split("\n")[1]?.trim()
  if (label) return label
  try { return new URL(stream.url).hostname } catch { return "?" }
}

//The first URI line after a line that starts with `tag` (a variant after #EXT-X-STREAM-INF, a segment after #EXTINF)
function PlaylistUri(playlist: string, tag: string): string | undefined {
  const lines = playlist.split(/\r?\n/).map((line) => line.trim())
  const at = lines.findIndex((line) => line.startsWith(tag))
  return at === -1 ? undefined : lines.slice(at + 1).find((line) => line !== "" && !line.startsWith("#"))
}

interface Got { status: number, type: string, text: string, url: string, bytes: number, firstMs: number, readMs: number, firstLen: number, end: string }

async function ProbeOne(stream: Stream & { url: string }, fetchFn: FetchFn, signal: AbortSignal, until: number): Promise<Probe> {
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const hlsByUrl = /\.m3u8(?:$|[?#])/i.test(stream.url)
  const headers = HosterHeaders(stream)
  let left = PROBE_BYTES //what this probe may still download, playlists included
  let hls = hlsByUrl
  const dead = (reason: string): Probe => ({ health: "muerto", ms: elapsed(), hls, reason })
  const cut = (): Probe => ({ health: "muerto", ms: elapsed(), hls, reason: "timeout", cut: true })
  const get = async (url: string, bytes: number, keep: number, range: boolean): Promise<Got> => {
    const cap = Math.max(1, Math.min(bytes, left))
    const resp = await fetchFn(url, {
      method: "GET", signal, cache: "no-store",
      headers: { ...headers, ...(range ? { Range: `bytes=0-${cap - 1}` } : {}), [ASK.read]: String(cap), [ASK.keep]: String(keep), [ASK.until]: String(until) },
    })
    const num = (name: string) => Number(resp.headers.get(name)) || 0
    const got: Got = {
      status: resp.status, type: resp.headers.get("content-type") ?? "", text: (await resp.text()).replace(/^﻿/, "").trimStart(),
      url: resp.headers.get(GOT.url) ?? url, bytes: num(GOT.bytes), firstMs: Number(resp.headers.get(GOT.first) ?? -1), readMs: num(GOT.read), firstLen: num(GOT.firstLen), end: resp.headers.get(GOT.end) ?? "done",
    }
    left -= got.bytes
    return got
  }
  //what's wrong with an answer before its body is looked at (null = nothing)
  const refused = (got: Got, what: string): Probe | null =>
    got.status !== 200 && got.status !== 206 ? dead(`${what}http ${got.status}`) : /^text\/html/i.test(got.type) ? dead(`${what}html, not video`) : null
  //the verdict of a body that was read to be measured: throughput after the first chunk, the first byte's delay, and a body that is too short
  const measured = (got: Got, what: string): Probe => {
    const bad = refused(got, what)
    if (bad) return bad
    if (got.firstMs < 0) return cut() //not a byte inside the window: the budget stopped it
    if (got.end === "done" && got.bytes < MIN_VIDEO_BYTES) return dead(`${what}empty body`)
    const after = got.bytes - got.firstLen
    const late = got.firstMs > SLOW_MS
    if (after >= MIN_SAMPLE_BYTES || got.readMs >= MIN_OBSERVE_MS) { //enough to call it a measurement
      const kbps = Math.round(after / 1024 / (Math.max(got.readMs, MIN_RATE_WINDOW_MS) / 1000))
      return { health: kbps < SLOW_KBPS || late ? "lento" : "ok", ms: elapsed(), hls, kbps }
    }
    if (got.end === "window" || got.end === "sample") return cut() //stopped after a few bytes: not enough to say anything
    return { health: late ? "lento" : "ok", ms: elapsed(), hls } //it ended by itself, too small to give a rate
  }
  try {
    const first = await get(stream.url, hlsByUrl ? PLAYLIST_BYTES : PROBE_BYTES, PLAYLIST_BYTES, !hlsByUrl)
    const bad = refused(first, "")
    if (bad) return bad
    const isPlaylist = hlsByUrl || /mpegurl/i.test(first.type) || first.text.startsWith("#EXTM3U")
    if (!isPlaylist) return measured(first, "")
    hls = true
    if (!first.text.startsWith("#EXTM3U")) return dead("not a playlist")
    //HLS: what is measured is the first segment of the first variant. A master that answers and segments that don't come down is the case to catch
    let list = first
    const variant = PlaylistUri(first.text, "#EXT-X-STREAM-INF")
    if (variant) {
      list = await get(AssertPublicUrl(new URL(variant, first.url)).href, PLAYLIST_BYTES, PLAYLIST_BYTES, false)
      const badList = refused(list, "variant ")
      if (badList) return badList
      if (!list.text.startsWith("#EXTM3U")) return dead("variant not a playlist")
    }
    const segment = PlaylistUri(list.text, "#EXTINF")
    if (!segment) return { health: first.firstMs > SLOW_MS ? "lento" : "ok", ms: elapsed(), hls } //nothing to download in it: the master answering is all there is
    return measured(await get(AssertPublicUrl(new URL(segment, list.url)).href, PROBE_BYTES, 0, true), "segment ")
  } catch (err) {
    if (signal.aborted) return cut()
    return dead(((err as { code?: string }).code ?? "error").toLowerCase())
  }
}

export interface ProbeOptions {
  fetch?: FetchFn
  budgetMs?: number //all the probes together; default ProbeBudgetMs()
  minTargets?: number //fewest streams worth probing; default 2 (with one the order can't change). The health probe asks for 1
  signal?: AbortSignal //the request's: the client left
  log?: (line: string) => void
  now?: () => number
}

/**
 * Probes every stream that has a web link, in parallel, and gives each one a verdict. Needs two or more of them (with one the
 * order can't change, so the request would cost latency for nothing). Gives up after `budgetMs`: probes still running then count as
 * "muerto" (timeout, `cut`) and are cancelled, so this never takes longer than the budget. Each probe downloads PROBE_BYTES at most
 * and all of them together TOTAL_BYTES: with more streams than that fits, the first ones (the answer's order) are probed and the rest
 * get no verdict at all (they keep their place after the measured ones). A verdict remembered from a previous answer costs no bytes.
 * Never rejects.
 */
export async function ProbeStreams(streams: readonly Stream[], options: ProbeOptions = {}): Promise<Map<Stream, Probe>> {
  const { fetch: fetchFn = DefaultFetch(), budgetMs = ProbeBudgetMs(), minTargets = 2, signal, log = (line) => console.log(line), now = Date.now } = options
  const targets = streams.filter(CanProbe)
  const out = new Map<Stream, Probe>()
  if (targets.length < minTargets || !(budgetMs > 0) || signal?.aborted) return out
  const controller = new AbortController()
  const stop = () => controller.abort(signal?.reason ?? new Error("probe stopped"))
  signal?.addEventListener("abort", stop, { once: true })
  let closed = false
  const settled = new Map<Stream, Probe>()
  const report = (stream: Stream & { url: string }, probe: Probe, note = "") =>
    log(`⏱ probe ${HosterLabel(stream)} ${probe.health} ${probe.ms}ms${probe.kbps !== undefined ? ` ${probe.kbps}KB/s` : ""}${probe.reason ? ` (${probe.reason})` : ""}${note}`)
  const until = Date.now() + budgetMs * WINDOW_SHARE //the bodies stop being read here, a little before the budget cuts the probes
  let reserved = 0
  const skipped = new Set<Stream>()
  const running = targets.map(async (stream) => {
    const hit = verdicts.get(stream.url)
    if (hit && now() - hit.time < VERDICT_TTL_MS) { settled.set(stream, hit.probe); report(stream, hit.probe, " [cached]"); return }
    if (reserved + PROBE_BYTES > TOTAL_BYTES) { skipped.add(stream); log(`⏱ probe ${HosterLabel(stream)} skipped (byte budget)`); return }
    reserved += PROBE_BYTES //taken before the first await: the streams are served in the answer's order
    const probe = await ProbeOne(stream, fetchFn, controller.signal, until)
    if (closed) return //it came in after the budget: already counted as a timeout
    settled.set(stream, probe)
    report(stream, probe)
    if (!probe.cut) { //a cut-off says nothing about the host
      verdicts.delete(stream.url)
      verdicts.set(stream.url, { probe, time: now() })
      while (verdicts.size > VERDICT_MAX) verdicts.delete(verdicts.keys().next().value as string)
    }
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<void>((done) => { timer = setTimeout(done, budgetMs) })
  const gone = new Promise<void>((done) => controller.signal.addEventListener("abort", () => done(), { once: true }))
  try { await Promise.race([Promise.allSettled(running), budget, gone]) } finally {
    closed = true
    clearTimeout(timer)
    signal?.removeEventListener("abort", stop)
    controller.abort(new Error("probe budget")) //whatever is still running stops now (a hung host included)
  }
  for (const stream of targets) {
    const probe = settled.get(stream)
    if (probe) { out.set(stream, probe); continue }
    if (skipped.has(stream)) continue
    const cut: Probe = { health: "muerto", ms: budgetMs, hls: /\.m3u8(?:$|[?#])/i.test(stream.url), reason: "timeout", cut: true }
    out.set(stream, cut)
    report(stream, cut)
  }
  return out
}
