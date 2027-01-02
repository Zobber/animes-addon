//Added by this fork: what the last real /stream attempt of each provider
//said, so GET /status reflects reality and not only its own probe. Per instance and in memory (lost on a cold start).
//The sources with a badge on /configure and a probe in /status: derived from the registry (lib/providers.ts), so the page, the
//probes and the routes can't drift apart
import { PROVIDER_LIST, type ProviderKey } from "./providers"
export type { ProviderKey }
export const PROVIDERS: readonly { k: ProviderKey, n: string }[] = PROVIDER_LIST.map((p) => ({ k: p.key as ProviderKey, n: p.label }))
export interface StreamOutcome { ok: boolean, at: number, error: string | null }

//A failure older than this no longer says anything about the site today
export const OUTCOME_MAX_AGE_MS = 15 * 60 * 1000
const outcomes = new Map<ProviderKey, StreamOutcome>()

//Errors that only mean "this show isn't on that site" (or a datacenter-blocked search route while the site itself works) are not outages
const NOT_AN_OUTAGE = /^(?:No (?:search results|streams|search terms)|Empty response)!?$/i
export const IsNotAnOutage = (failure: unknown): boolean =>
  (failure as { code?: unknown } | null)?.code === "SEARCH_BLOCKED" ||
  NOT_AN_OUTAGE.test(String((failure as { message?: unknown } | null)?.message ?? failure))

//The reason is shown to anyone who opens /configure: a short category, never the raw message (it may carry URLs)
function Describe(reason: unknown): string {
  const msg = String((reason as { message?: unknown } | null)?.message ?? reason)
  if (/timeout|timed out|aborted/i.test(msg) || (reason as { name?: string } | null)?.name === "TimeoutError") return "timeout"
  const http = msg.match(/\b(?:HTTP|Status:?)\s*([45]\d\d)\b/i)?.[1]
  if (http) return `HTTP ${http}`
  return "request failed"
}

export function RecordStreamOutcome(name: string, failure?: unknown): void {
  const key = name.toLowerCase() as ProviderKey
  if (!PROVIDERS.some((p) => p.k === key)) return //Apotoxin and others have no badge
  if (failure === undefined) outcomes.set(key, { ok: true, at: Date.now(), error: null })
  else if (IsNotAnOutage(failure)) return //do not clear a recent real failure just because a title was missing
  else outcomes.set(key, { ok: false, at: Date.now(), error: Describe(failure) })
}

//The error of the provider's last stream attempt if it failed recently, otherwise null
export function RecentStreamFailure(key: ProviderKey): string | null {
  const o = outcomes.get(key)
  return (o && !o.ok && Date.now() - o.at < OUTCOME_MAX_AGE_MS) ? o.error : null
}
