//Added by this fork (hardening, H6): a per-IP limit with two token buckets, a sustained rate (`perMinute`) and a burst
//(`perSecond`). A request takes one token from each; each bucket refills continuously up to its size.
//In memory, so on Vercel it is per function instance (a best-effort brake, not a global quota): it stops one client
//from hammering the sites through us, while Stremio's normal bursts (a home page is ~10 requests at once) pass untouched.
//It does not stop a distributed attack: put a WAF/global rate limit in front for that.
import net = require("net")
import type { Request, Response, NextFunction } from "express"

const MAX_CLIENTS = 5000

//Fork: Cloudflare's published edge ranges (https://www.cloudflare.com/ips-v4 and ips-v6). On Vercel behind
//a Cloudflare-proxied custom domain, req.ip with trust proxy=1 is Cloudflare's edge IP; CF-Connecting-IP is only
//trusted when req.ip comes from these ranges so direct requests to *.vercel.app cannot spoof it.
const CF_RANGES = new net.BlockList()
for (const [addr, prefix] of [
  ["103.21.244.0", 22], ["103.22.200.0", 22], ["103.31.4.0", 22], ["104.16.0.0", 13], ["104.24.0.0", 14],
  ["108.162.192.0", 18], ["131.0.72.0", 22], ["141.101.64.0", 18], ["162.158.0.0", 15], ["172.64.0.0", 13],
  ["173.245.48.0", 20], ["188.114.96.0", 20], ["190.93.240.0", 20], ["197.234.240.0", 22], ["198.41.128.0", 17],
] as const) CF_RANGES.addSubnet(addr, prefix, "ipv4")
for (const [addr, prefix] of [
  ["2400:cb00::", 32], ["2405:8100::", 32], ["2405:b500::", 32], ["2606:4700::", 32],
  ["2803:f800::", 32], ["2a06:98c0::", 29], ["2c0f:f248::", 32],
] as const) CF_RANGES.addSubnet(addr, prefix, "ipv6")

const normalizeIp = (ip: string): string => ip.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1")
//Canonical /64 prefix for IPv6 rate-limit buckets so equivalent spellings or interface-ID rotation share one bucket
function rateLimitKey(ip: string): string {
  if (net.isIP(ip) !== 6) return ip
  const clean = ip.split("%")[0]!.toLowerCase()
  const [head = "", rest] = clean.split("::")
  const h = head ? head.split(":") : []
  const r = rest ? rest.split(":") : []
  const missing = rest === undefined ? 0 : Math.max(0, 8 - h.length - r.length)
  const full = [...h, ...Array(missing).fill("0"), ...r].map((w) => w.padStart(4, "0"))
  return `${full.slice(0, 4).join(":")}::/64`
}

export function IsCloudflareIp(ip: string | undefined): boolean {
  if (!ip) return false
  const clean = normalizeIp(ip.trim())
  const family = net.isIP(clean)
  if (family === 4) return CF_RANGES.check(clean, "ipv4")
  if (family === 6) return CF_RANGES.check(clean, "ipv6")
  return false
}

const trustCloudflareDefault = (): boolean => Boolean(process.env.VERCEL) || /^(?:1|true)$/i.test((process.env.TRUST_CLOUDFLARE || "").trim())

export function ClientIp(req: Pick<Request, "ip"> & { headers?: Request["headers"] }, trustCloudflare = trustCloudflareDefault()): string {
  const peer = normalizeIp(req.ip || "")
  if (trustCloudflare && IsCloudflareIp(peer)) {
    const raw = req.headers?.["cf-connecting-ip"]
    const cf = typeof raw === "string" ? normalizeIp(raw.trim()) : ""
    if (cf && net.isIP(cf) !== 0) return cf
  }
  return peer || "unknown"
}

export interface RateLimitOptions {
  perMinute?: number
  perSecond?: number
  skip?: (req: Request) => boolean //requests that neither count nor get limited
  //Fork (audit M1): tokens a request takes from the sustained bucket (at least 1, at most `perMinute`): a calendar request costs one
  //per id it looks up. The burst bucket always takes 1, so a 15-id calendar next to a home page's burst is not a 429
  cost?: (req: Request) => number
  now?: () => number
  trustCloudflare?: boolean
}

const posEnv = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function RateLimit({ perMinute = posEnv(process.env.RATE_LIMIT_PER_MIN, 120), perSecond = posEnv(process.env.RATE_LIMIT_PER_SEC, 20),
  skip = () => false, cost = () => 1, now = Date.now, trustCloudflare = trustCloudflareDefault() }: RateLimitOptions = {}) {
  const buckets: [size: number, perMs: number][] = [[perMinute, perMinute / 60000], [perSecond, perSecond / 1000]]
  const clients = new Map<string, { tokens: number[], time: number }>() //ip -> tokens left in each bucket, last refill
  return function (req: Request, res: Response, next: NextFunction) {
    if (skip(req)) return next()
    const t = now()
    const ip = rateLimitKey(ClientIp(req, trustCloudflare))
    let c = clients.get(ip)
    if (c) {
      const elapsed = Math.max(0, t - c.time)
      c.tokens = c.tokens.map((left, i) => Math.min(buckets[i]![0], left + elapsed * buckets[i]![1]))
      clients.delete(ip) //re-inserted below: the Map's order is least recently seen first
    } else c = { tokens: buckets.map(([size]) => size), time: t }
    c.time = t
    clients.set(ip, c)
    if (clients.size > MAX_CLIENTS) clients.delete(clients.keys().next().value as string) //drop the least recently seen
    const take = [Math.min(perMinute, Math.max(1, Math.floor(cost(req)) || 1)), 1] //sustained, burst
    if (c.tokens.some((left, i) => left < take[i]!)) {
      //until every bucket holds what this request takes again
      const wait = Math.max(...c.tokens.map((left, i) => (left < take[i]!) ? (take[i]! - left) / buckets[i]![1] : 0))
      res.header("Retry-After", String(Math.max(1, Math.ceil(wait / 1000))))
      res.header("Cache-Control", "no-store")
      return res.status(429).json({ message: "Too many requests" })
    }
    c.tokens = c.tokens.map((left, i) => left - take[i]!)
    next()
  }
}
