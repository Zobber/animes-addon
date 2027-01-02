//Every request the addon makes goes through here once index.js calls Install(). Without it, opening one episode
//cost ~28 requests to the sites, repeated in full for every user and every retry, which gets us rate limited (429).
// - shared cache: a page asked again (by anyone) within its TTL (see CacheTTL) is not downloaded again
// - concurrent identical requests share one download
// - at most MAX_PER_HOST requests at once per site: bursts wait their turn instead of tripping rate limits
// - one retry on HTTP 429 when the site asks for a short wait (Retry-After); for a long one, that site isn't asked
//   again until the wait is over, since knocking meanwhile only extends the block and makes users wait for nothing
// - a browser User-Agent instead of Node's default one, which flags us as a bot
//Added by this fork (hardening):
// - every request has a timeout (REQUEST_TIMEOUT_MS) and its body is capped (MAX_BODY_BYTES)
// - only http(s) URLs to public hosts: no file://, localhost, private/link-local IPs or cloud metadata addresses, checked
//   on the resolved addresses of a name and again on every redirect hop (followed here, not by fetch)
// - the connection uses the addresses that were checked (PinnedFetch): no second DNS lookup a rebinding name could answer
//   differently
// - at most MAX_QUEUE_PER_HOST requests wait for a site's slot (more fail at once with QueueFullError), and a request whose
//   AbortSignal fires stops waiting or downloading (S-02); RequestScope carries that signal to the extractors without
//   threading it through every call
import { AsyncLocalStorage } from "node:async_hooks"
import dns = require("dns/promises")
import net = require("net")
import undici = require("undici")
const MINUTE = 60 * 1000
//Episode pages (their servers) and video hosts rarely change once published. Everything else (series pages with their
//episode list, searches, listings) expires soon, so a new episode shows up within minutes of being uploaded
const EPISODE_PAGE = /\/ver\/|-episodio-\d+|animeav1\.com\/media\/[^/]+\/\d+|jkanime\.net\/[^/]+\/\d+|mp4upload|yourupload/i
export const CacheTTL = (url: string): number => (EPISODE_PAGE.test(url)) ? 60 * MINUTE : 10 * MINUTE
//a 404 (e.g. an episode that isn't uploaded yet) is kept briefly so it doesn't hide the episode once it is
const NOT_FOUND_TTL = 2 * MINUTE

//Above the slowest request we know of (Henaojara's server list, ~20 s), under Vercel's 60 s function limit
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS) > 0 ? Number(process.env.REQUEST_TIMEOUT_MS) : 25000
const MAX_BODY_BYTES = 10 * 1024 * 1024 //the biggest page we read is a few hundred KB
//Fork: cap how long a third-party 429 Retry-After header can pause a host (prevents self-DoS from hostile headers)
export const MAX_PAUSE_MS = 5 * 60 * 1000
//Fork: 300 entries of up to 10 MB each could reach 3 GB on a 1 GB function; the bodies kept are also capped by size
//(UTF-16 length, ~2 bytes per character in memory)
const MAX_CACHE_CHARS = 32 * 1024 * 1024

//Literal hosts that must never be requested: the text check, done before any DNS lookup. Names are then resolved and
//every address checked (HostGuard below). Trailing dots (FQDN form like "localhost.") are stripped so they cannot bypass it.
const PRIVATE_V4 = /^(?:0\.|10\.|127\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/
const normalizeHost = (hostname: string): string => hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "")
export function AssertPublicUrl(input: string | URL): URL {
  const u = new URL(input)
  if (u.protocol !== "https:" && u.protocol !== "http:") throw Error(`Blocked protocol ${u.protocol}`)
  if (u.username || u.password) throw new BlockedHostError("Blocked credentials in URL")
  const host = normalizeHost(u.hostname)
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")
    || PRIVATE_V4.test(host) || host === "::1" || host === "::" || /^(?:fc|fd|fe[89ab])/.test(host) || host.startsWith("::ffff:")
    || /^\d+$/.test(host) || /^0x/i.test(host) //decimal/hex forms of an IPv4
    || (net.isIP(host) !== 0 && !IsPublicAddress(host)))
    throw new BlockedHostError(`Blocked host ${host || "(empty)"}`)
  return u
}

//Fork (H3/S-06): keeps only http(s) URLs pointing at a literal public host (for posters, thumbnails, links and embeds sent to clients)
export function SafePublicWebUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed)) return undefined
  try { return AssertPublicUrl(trimmed).href } catch { return undefined }
}

//Fork (S-06): validates BitTorrent tracker URLs (http/https/udp/ws/wss) against literal private/local hosts
const TRACKER_PROTOCOLS = new Set(["http:", "https:", "udp:", "ws:", "wss:"])
export function IsPublicTrackerUrl(raw: unknown): boolean {
  if (typeof raw !== "string" || /[\\\s]/.test(raw)) return false
  try {
    const u = new URL(raw)
    if (!TRACKER_PROTOCOLS.has(u.protocol) || u.username || u.password) return false
    AssertPublicUrl(`https://${u.host}`)
    return true
  } catch { return false }
}

//Fork (hardening, H2 residual): a public name that resolves to a private address, or a redirect to one, used to pass the
//text check above. Every name is now resolved before the request and on every redirect hop (see CreateFetch)
export class BlockedHostError extends Error { readonly code = "BLOCKED_HOST" }
export class UnresolvableHostError extends Error { readonly code = "UNRESOLVABLE_HOST" }

//Non-public IPv4 ranges as [first octets, prefix length]
const NON_PUBLIC_V4: [number[], number][] = [
  [[0], 8], [[10], 8], [[100, 64], 10], [[127], 8], [[169, 254], 16], [[172, 16], 12], [[192, 0, 0], 24],
  [[192, 0, 2], 24], [[192, 88, 99], 24], [[192, 168], 16], [[198, 18], 15], [[198, 51, 100], 24], [[203, 0, 113], 24],
  [[224], 4], [[240], 4] //last two: multicast, reserved and broadcast (plus TEST-NET/6to4 relay above)
]
const inPrefix = (bytes: number[], base: number[], bits: number): boolean => {
  for (let i = 0; i < bits; i += 8) {
    const take = Math.min(8, bits - i), mask = (0xff << (8 - take)) & 0xff
    if (((bytes[i / 8] ?? 0) & mask) !== ((base[i / 8] ?? 0) & mask)) return false
  }
  return true
}
const v4Bytes = (ip: string): number[] => ip.split(".").map(Number)
const isPublicV4 = (bytes: number[]): boolean => !NON_PUBLIC_V4.some(([base, bits]) => inPrefix(bytes, base, bits))

//16 bytes of a valid IPv6 text (with "::" and an optional dotted IPv4 tail; a zone id is dropped)
function v6Bytes(ip: string): number[] {
  let text = ip.split("%")[0] as string
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (tail && tail[1]) { const b = v4Bytes(tail[1]); text = text.slice(0, -tail[1].length) + ((b[0]! << 8) | b[1]!).toString(16) + ":" + ((b[2]! << 8) | b[3]!).toString(16) }
  const [head = "", rest] = text.split("::")
  const words = (s: string) => s ? s.split(":").map((w) => parseInt(w, 16)) : []
  const h = words(head), r = (rest === undefined) ? [] : words(rest)
  const all = [...h, ...Array(8 - h.length - r.length).fill(0), ...r]
  return all.flatMap((w) => [w >> 8, w & 0xff])
}

//Pure check of one resolved (or literal) address. IPv6 forms that carry an IPv4 inside are judged by that IPv4
export function IsPublicAddress(ip: string): boolean {
  const family = net.isIP(ip)
  if (family === 4) return isPublicV4(v4Bytes(ip))
  if (family !== 6) return false //not an address at all
  const b = v6Bytes(ip)
  const v6 = (base: number[], bits: number) => inPrefix(b, base, bits)
  if (b.every((x) => x === 0)) return false //::
  if (v6([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96)) return isPublicV4(b.slice(12)) //::ffff:a.b.c.d (mapped)
  if (v6([0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0], 96)) return isPublicV4(b.slice(12)) //::ffff:0:a.b.c.d (IPv4-translated, RFC 2765)
  if (v6([0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0], 96)) return false //::ffff:0:0:a.b.c.d (non-standard IPv4-embedded form)
  if (v6([], 96)) return false //::a.b.c.d (deprecated IPv4-compatible) and ::1
  if (v6([0, 0x64, 0xff, 0x9b], 32)) return v6([0, 0x64, 0xff, 0x9b], 96) && isPublicV4(b.slice(12)) //NAT64 64:ff9b::/96; 64:ff9b:1::/48 is local-use
  if (v6([0x20, 0x02], 16)) return isPublicV4(b.slice(2, 6)) //6to4: the IPv4 is in bytes 2-5
  if (v6([0x20, 0x01, 0, 0], 32)) return false //Teredo: an obfuscated IPv4 inside, never a real host of ours
  if (v6([0x01, 0x00, 0, 0, 0, 0, 0, 0], 64) || v6([0x20, 0x01, 0, 2], 48) || v6([0x20, 0x01, 0x0d, 0xb8], 32) || v6([0x3f, 0xff], 20)) return false //discard (100::/64), benchmarking (2001:2::/48), doc (2001:db8::/32, 3fff::/20)
  if (v6([0xfc], 7) || v6([0xfe, 0x80], 10) || v6([0xfe, 0xc0], 10) || v6([0xff], 8)) return false //ULA, link-local, site-local, multicast
  return true
}

export type Resolver = (hostname: string) => Promise<{ address: string, family?: number }[]>
//What fetch itself uses to connect (getaddrinfo: /etc/hosts included), every A and AAAA record
const systemResolver: Resolver = (hostname) => dns.lookup(hostname, { all: true, verbatim: true })
const NOT_FOUND_CODES = new Set(["ENOTFOUND", "ENODATA", "EAI_NONAME", "EAI_NODATA", "EAI_FAIL", "ESERVFAIL", "EAI_AGAIN"])

export interface HostGuardOptions { resolve?: Resolver, ttl?: number, maxEntries?: number, now?: () => number }
//net.connect's `lookup` option (the shape undici's connect.lookup receives)
export type ConnectLookup = (hostname: string, options: { all?: boolean, family?: number | string },
  callback: (err: Error | null, address: string | { address: string, family: number }[], family?: number) => void) => void
export type HostGuard = ((input: string | URL) => Promise<URL>) & { lookup: ConnectLookup }
//Text check, then (for names) a lookup where ANY non-public record blocks the host. Successful lookups are kept for `ttl`
//(at most `maxEntries` names, oldest dropped first); concurrent lookups of one name share the promise; failures are not kept.
//Fork (H2, DNS rebinding): `lookup` answers the connection from that same cache, so the socket opens to an address the
//check accepted; only a name missing from it (expired between check and connect) is resolved and checked again
export function CreateHostGuard(options: HostGuardOptions = {}): HostGuard {
  const { resolve = systemResolver, ttl = 45 * 1000, maxEntries = 500, now = Date.now } = options
  const cache = new Map<string, { time: number, lookup: Promise<string[]> }>()
  const addresses = (host: string): Promise<string[]> => {
    const hit = cache.get(host)
    if (hit && now() - hit.time < ttl) return hit.lookup
    cache.delete(host)
    const lookup = resolve(host).then((records) => {
      if (!records.length) throw new UnresolvableHostError(`Host ${host} does not resolve`)
      return records.map((r) => r.address)
    }, (err) => {
      throw (NOT_FOUND_CODES.has(err?.code)) ? new UnresolvableHostError(`Host ${host} does not resolve (${err.code})`) : err
    })
    cache.set(host, { time: now(), lookup })
    lookup.catch(() => { if (cache.get(host)?.lookup === lookup) cache.delete(host) })
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value as string)
    return lookup
  }
  //the addresses of a name, once every one of them is known to be public
  const checked = async (host: string): Promise<string[]> => {
    const ips = await addresses(host)
    const bad = ips.find((ip) => !IsPublicAddress(ip))
    if (bad !== undefined) throw new BlockedHostError(`Blocked host ${host}: it resolves to the non-public address ${bad}`)
    return ips
  }
  const guard = async (input: string | URL) => {
    const u = AssertPublicUrl(input)
    const host = normalizeHost(u.hostname)
    if (net.isIP(host)) {
      if (!IsPublicAddress(host)) throw new BlockedHostError(`Blocked host ${host}`)
      return u
    }
    await checked(host)
    return u
  }
  //The first checked address. With `all` (Node's happy eyeballs asks so) the checked list: every one passed the same check
  const lookup: ConnectLookup = (hostname, opts, callback) => {
    const host = normalizeHost(hostname)
    const answer = !net.isIP(host) ? checked(host) //net.connect skips lookup for literal IPs; checked anyway
      : IsPublicAddress(host) ? Promise.resolve([host]) : Promise.reject(new BlockedHostError(`Blocked host ${host}`))
    answer.then((ips) => {
      const want = opts?.family === 4 || opts?.family === "IPv4" ? 4 : opts?.family === 6 || opts?.family === "IPv6" ? 6 : 0
      const filtered = want ? ips.filter((ip) => net.isIP(ip) === want) : ips
      if (filtered.length === 0) return callback(new UnresolvableHostError(`No IPv${want} address for ${host}`), "", 0)
      const records = filtered.map((address) => ({ address, family: net.isIP(address) }))
      if (opts?.all) callback(null, records)
      else callback(null, records[0]!.address, records[0]!.family)
    }, (err) => callback(err, "", 0))
  }
  return Object.assign(guard, { lookup })
}

//Fork (H2): the fetch the wrapper sends through. undici's own fetch (the package, not Node's copy: a dispatcher must come
//from the same undici as the fetch using it) with an Agent whose connections resolve names with `guard.lookup` only
export function PinnedFetch(guard: Pick<HostGuard, "lookup">): FetchFn {
  const dispatcher = new undici.Agent({ connect: { lookup: guard.lookup as never } })
  return ((input: Parameters<FetchFn>[0], init?: RequestInit) =>
    undici.fetch(input as never, { ...init, dispatcher } as never)) as unknown as FetchFn
}

//Fork (S-02): a site that answers slowly used to collect an unbounded queue (one IP could fill it at the rate limit)
export class QueueFullError extends Error { readonly code = "QUEUE_FULL" } //no URL or host in the message: it can reach logs and /status
const MAX_QUEUE_PER_HOST = Number(process.env.MAX_QUEUE_PER_HOST) > 0 ? Number(process.env.MAX_QUEUE_PER_HOST) : 20 //an episode needs ~28 requests over 5 sites

//Fork (S-02): the AbortSignal of the request being served. Run a handler's work inside RunWithSignal and every request that
//work makes through CreateFetch (however deep in the extractors) is cancelled when the signal fires
const scope = new AsyncLocalStorage<AbortSignal>()
export const RunWithSignal = <R>(signal: AbortSignal, fn: () => R): R => scope.run(signal, fn)

//`promise`, or a rejection with the signal's reason as soon as it fires (the promise itself is left to its own cleanup)
function UntilAborted<R>(promise: Promise<R>, signal: AbortSignal | undefined, onAbort: () => void): Promise<R> {
  if (!signal) return promise
  if (signal.aborted) { onAbort(); return Promise.reject(signal.reason) }
  return new Promise<R>((resolve, reject) => {
    const abort = () => { onAbort(); reject(signal.reason) }
    signal.addEventListener("abort", abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

function Sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason) }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve() }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

//ReadLimited decodes the response body to UTF-8 text; drop transport headers that describe the compressed wire bytes
const cleanHeaders = (h: Headers): [string, string][] => [...h].filter(([k]) => k !== "content-encoding" && k !== "content-length" && k !== "transfer-encoding")

const MAX_REDIRECTS = 5
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

//resp.text() with a size limit: a host that answers with gigabytes can't exhaust the function's memory
async function ReadLimited(resp: Response): Promise<string> {
  const declared = Number(resp.headers.get("content-length"))
  if (declared > MAX_BODY_BYTES) { resp.body?.cancel().catch(() => {}); throw Error(`Response too large (${declared} bytes)`) }
  if (!resp.body) return resp.text()
  const chunks = []
  let size = 0
  for await (const chunk of resp.body as unknown as AsyncIterable<Uint8Array>) { //Node streams are async-iterable; the DOM lib type is not
    size += chunk.length
    if (size > MAX_BODY_BYTES) { resp.body?.cancel().catch(() => {}); throw Error("Response too large") }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

export interface FetchOptions {
  ttl?: number | ((url: string) => number)
  maxEntries?: number
  maxCacheChars?: number
  maxPerHost?: number
  maxQueuePerHost?: number //fork (S-02): requests allowed to wait for a host's slot; more fail with QueueFullError
  maxRetryWait?: number
  now?: () => number
  requestTimeout?: number
  guard?: HostGuard //fork: injectable for tests (CreateHostGuard with a fake resolver)
}
type FetchFn = typeof globalThis.fetch
interface CacheEntry { status: number, headers: [string, string][], body: string, time: number }

const DEFAULTS = { ttl: CacheTTL, maxEntries: 300, maxCacheChars: MAX_CACHE_CHARS, maxPerHost: 2, maxQueuePerHost: MAX_QUEUE_PER_HOST, maxRetryWait: 5000, now: Date.now }
const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
  "Accept-Language": "es-ES,es;q=0.9,en;q=0.8"
}

export function CreateFetch(baseFetch: FetchFn, options: FetchOptions = {}): FetchFn {
  const { ttl, maxEntries, maxCacheChars, maxPerHost, maxQueuePerHost, maxRetryWait, now, requestTimeout } = { ...DEFAULTS, requestTimeout: REQUEST_TIMEOUT_MS, ...options }
  const guard = options.guard ?? CreateHostGuard()
  const cache = new Map<string, CacheEntry>(), inFlight = new Map<string, { promise: Promise<CacheEntry>, controller: AbortController, waiters: number }>()
  let cachedChars = 0
  const forget = (key: string) => { const old = cache.get(key); if (old) { cachedChars -= old.body.length; cache.delete(key) } }
  const hosts = new Map<string, { running: number, queue: { wake: () => void }[] }>(), pausedUntil = new Map<string, number>()

  //per-host semaphore (handoff preserves slot.running so a concurrent caller cannot jump ahead of a woken waiter)
  const limited = async <R>(host: string, fn: () => Promise<R>, signal?: AbortSignal): Promise<R> => {
    signal?.throwIfAborted() //fork (S-02): don't even queue for a request nobody waits for
    const slot = hosts.get(host) || { running: 0, queue: [] }
    hosts.set(host, slot)
    const release = () => {
      const waiter = slot.queue.shift()
      if (waiter) waiter.wake()
      else {
        slot.running--
        if (slot.running === 0) hosts.delete(host) //fork: hosts come from scraped HTML, don't keep an idle slot per host forever
      }
    }
    if (slot.running >= maxPerHost) {
      //fork (S-02): fail fast instead of queueing without limit
      if (slot.queue.length >= maxQueuePerHost) throw new QueueFullError("Too many pending requests for this host")
      //a waiter whose signal fires leaves the queue (and the slot map, if it was the last thing there)
      await new Promise<void>((resolve, reject) => {
        const waiter = { wake: () => { signal?.removeEventListener("abort", leave); resolve() } }
        const leave = () => { const i = slot.queue.indexOf(waiter); if (i !== -1) slot.queue.splice(i, 1); if (slot.running === 0 && !slot.queue.length) hosts.delete(host); reject(signal?.reason) }
        slot.queue.push(waiter)
        signal?.addEventListener("abort", leave, { once: true })
      })
    } else {
      slot.running++
    }
    try { return await fn() } finally {
      release()
    }
  }

  const request = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers)
    for (const [k, v] of Object.entries(BROWSER_HEADERS)) if (!headers.has(k)) headers.set(k, v)
    const host = (await guard(url)).host
    if (now() < (pausedUntil.get(host) || 0)) return new Response("", { status: 429, headers: { "x-paused-until": String(pausedUntil.get(host)) } })
    pausedUntil.delete(host) //an expired pause is dropped (fork: bounded by the hosts paused right now)
    //one deadline per request() call, shared across redirect hops and any 429 retry (never multiplied past Vercel's limit)
    const deadline = AbortSignal.timeout(requestTimeout)
    const signal = () => (init?.signal) ? AbortSignal.any([init.signal, deadline]) : deadline
    //Fork: redirects are followed here, one hop at a time, each destination checked by the guard before it is asked. A hop
    //to a non-public host throws BlockedHostError (never retried); more than MAX_REDIRECTS hops is an error too
    const send = async (): Promise<Response> => {
      let target = url, hopInit: RequestInit = { ...init, headers, redirect: "manual" }
      for (let hop = 0; ; hop++) {
        //the hops share the first host's slot (rare, and a second slot of the same host could deadlock)
        const resp = await baseFetch(target, { ...hopInit, signal: signal() })
        const location = resp.headers.get("location")
        if (!REDIRECT_STATUS.has(resp.status) || !location) return resp
        resp.body?.cancel().catch(() => {})
        if (hop >= MAX_REDIRECTS) {
          const safe = (() => { try { const u = new URL(url); return u.origin + u.pathname } catch { return "(invalid URL)" } })()
          throw Error(`Too many redirects from ${safe}`)
        }
        const next = new URL(location, target)
        await guard(next) //throws on a non-public destination
        const h = new Headers(hopInit.headers)
        //as fetch does: credentials don't follow a redirect to another origin (the TMDB token travels in Authorization)
        if (next.origin !== new URL(target).origin) { h.delete("authorization"); h.delete("cookie"); h.delete("proxy-authorization") }
        //as fetch does: 303, and 301/302 after a POST, continue as a GET without a body
        if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && (hopInit.method || "GET").toUpperCase() === "POST")) {
          h.delete("content-type"); h.delete("content-length")
          hopInit = { ...hopInit, method: "GET", body: undefined }
        }
        hopInit = { ...hopInit, headers: h }
        target = next.href
      }
    }
    let resp = await limited(host, send, init?.signal ?? undefined)
    const retryAfter = resp.headers.get("retry-after") //seconds, or an HTTP date
    const wait = (retryAfter === null) ? NaN : (/^\d+$/.test(retryAfter.trim())) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now()
    if (resp.status === 429 && wait >= 0 && wait <= maxRetryWait) {
      resp.body?.cancel().catch(() => {}) //release the undici connection before waiting to retry
      await Sleep(wait, init?.signal)
      resp = await limited(host, send, init?.signal ?? undefined)
    }
    if (resp.status === 429) {
      const ra2 = resp.headers.get("retry-after")
      const w2 = (ra2 === null) ? NaN : (/^\d+$/.test(ra2.trim())) ? Number(ra2) * 1000 : Date.parse(ra2) - now()
      if (w2 > maxRetryWait) {
        const pause = Math.min(w2, MAX_PAUSE_MS) //fork: bound Retry-After so a hostile/broken host cannot permanently blackhole itself
        pausedUntil.delete(host)
        pausedUntil.set(host, now() + pause)
        while (pausedUntil.size > 500) pausedUntil.delete(pausedUntil.keys().next().value as string)
        console.error(`\x1b[31m${host} rate limited us, pausing requests to it for ${Math.round(pause / 1000)}s\x1b[39m`)
      }
    }
    return resp
  }

  const toResponse = (entry: CacheEntry) => new Response([101, 204, 205, 304].includes(entry.status) ? null : entry.body, { status: entry.status, headers: entry.headers })

  return async function fetch(input: Parameters<FetchFn>[0], init?: RequestInit): Promise<Response> {
    const url = String(input instanceof Request ? input.url : input)
    //Fork (S-02): the caller's own signal plus the one of the request being served (RunWithSignal), as one
    const scoped = scope.getStore()
    const callerSignal = (init?.signal && scoped) ? AbortSignal.any([init.signal, scoped]) : (init?.signal ?? scoped)
    if (callerSignal !== init?.signal) init = { ...init, signal: callerSignal }
    const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase()
    //the POSTs we make are read-only queries (AniList's GraphQL, Henaojara's server list): same body, same answer
    //Fork: non-string POST bodies still go through ReadLimited so MAX_BODY_BYTES is never bypassed
    if (method !== "GET" && typeof (init?.body ?? "") !== "string") {
      const resp = await request(url, init)
      return toResponse({ status: resp.status, headers: cleanHeaders(resp.headers), body: await ReadLimited(resp), time: now() })
    }
    const reqHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const hasSecretQuery = /[?&](?:api_key|apikey|access_token|token)=/i.test(url)
    const privateHeader = reqHeaders.has("authorization") || reqHeaders.has("cookie") || reqHeaders.has("range") || hasSecretQuery
    //Fork: cache: "no-store" (and credentialed/range/api_key requests) skips the cache and shared downloads while keeping timeout, body cap and per-host limit
    if (init?.cache === "no-store" || privateHeader) {
      const resp = await request(url, init)
      return toResponse({ status: resp.status, headers: cleanHeaders(resp.headers), body: await ReadLimited(resp), time: now() })
    }
    const referer = reqHeaders.get("referer")
    const baseKey = (method === "GET") ? url : `${method} ${url} ${init?.body ?? ""}`
    const key = referer ? `${baseKey}\0ref:${referer}` : baseKey

    const hit = cache.get(key)
    const lifetime = (entry: CacheEntry) => Math.min((typeof ttl === "function") ? ttl(url) : ttl, (entry.status === 404) ? NOT_FOUND_TTL : Infinity)
    if (hit && now() - hit.time < lifetime(hit)) {
      cache.delete(key); cache.set(key, hit) //fork: LRU refresh so hot entries aren't evicted before cold ones
      return toResponse(hit)
    }
    let shared = inFlight.get(key)
    if (!shared) {
      //Fork (S-02): a download shared by several callers has its own signal, fired only once every caller has given up
      const controller = new AbortController()
      const entryRef: { promise: Promise<CacheEntry>, controller: AbortController, waiters: number } = { promise: undefined as unknown as Promise<CacheEntry>, controller, waiters: 0 }
      entryRef.promise = request(url, { ...init, signal: controller.signal }).then(async (resp) => {
        const entry = { status: resp.status, headers: cleanHeaders(resp.headers), body: await ReadLimited(resp), time: now() }
        if (resp.status === 200 || resp.status === 404) { //rate limits, blocks and server errors are retried next time
          forget(key)
          if (entry.body.length <= maxCacheChars) {
            cache.set(key, entry)
            cachedChars += entry.body.length
          }
          while (cache.size > maxEntries || cachedChars > maxCacheChars) forget(cache.keys().next().value as string) //drop the oldest
        }
        return entry
      }).finally(() => { if (inFlight.get(key) === entryRef) inFlight.delete(key) })
      shared = entryRef
      inFlight.set(key, shared)
    }
    const download = shared
    download.waiters++
    return toResponse(await UntilAborted(download.promise, callerSignal, () => {
      if (--download.waiters === 0) {
        if (inFlight.get(key) === download) inFlight.delete(key) //prevent a new caller from joining an already-aborted entry
        download.controller.abort(callerSignal?.reason)
      }
    }))
  }
}

export function Install(options?: FetchOptions): void {
  const guard = options?.guard ?? CreateHostGuard() //one guard: the check and the connection share its cache
  globalThis.fetch = CreateFetch(PinnedFetch(guard), { ...options, guard })
}
