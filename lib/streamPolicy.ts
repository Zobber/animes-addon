//Added by this fork: the pure decisions /stream makes about the streams it merged (hoster order, result cap, whether the
//answer is complete), kept apart from routes/streams.js so tools/prueba-streams.mjs can test them without the network.
import type { Stream } from "./streamTypes"
import type { AudioLang } from "./validate"
import { AssertPublicUrl, IsPublicAddress, IsPublicTrackerUrl } from "./http"
import type { Probe } from "./streamProbe"
import net = require("net")

//Internal streams (they play inside Stremio: direct links and torrents) go before the external ones (links that open in a browser)
export const isInternal = (stream: Stream): boolean => stream.url !== undefined || stream.infoHash !== undefined

//The hoster names users type, mapped to the hosts that serve them. These are the labels of the sources we get from the providers, not guesses
const HOSTER_ALIASES: Record<string, string[]> = {
  youupload: ["vidcache.net"],
  yourupload: ["vidcache.net", "youupload.tv"],
}

//Order used when the user gave no hosters= list. Measured on the owner's network on 2026-11-20 and re-checked in production on 2026-11-21:
//- YourUpload (vidcache.net:8161): with the Referer + browser UA that lib/streamParsing.ts sends it answers 302 then 200 and downloads at 5.5 MB/s.
//- MP4Upload (a4.mp4upload.com:183): TTFB 5.7-15.9 s at 20-100 KB/s, the slowest, and the player sits on "Cargando 13 %", but it does play.
//- Uqload (strm4.uqload.vc): master and variants answer 200, but the segments give 403 without a Referer and a 200 with an empty body
//  (105 bytes) with the site's Referer, so they never play. Last, so the first link a user tries is not a dead one.
export const DEFAULT_HOSTERS: readonly string[] = ["yourupload", "mp4upload", "uqload"]

/**
 * Moves the streams whose host, name or description matches the hoster list to the front, in the order of the list.
 * For each hoster the URL host is checked first, then the name, then the description. Stable, never drops a stream;
 * the unmatched ones keep their order after the matched ones.
 */
export function PrioritizeHosters(streams: Stream[], hosters: readonly string[]): Stream[] {
  if (!hosters.length) return streams
  const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "")
  const wanted = hosters.map((hoster) => [hoster, ...(Object.hasOwn(HOSTER_ALIASES, hoster) ? HOSTER_ALIASES[hoster]! : [])].map(squash).filter(Boolean))
  const rank = (stream: Stream) => {
    let host = ""
    try { host = new URL(stream.url ?? stream.externalUrl ?? "").hostname } catch { /*no URL (torrent): name and description only*/ }
    const fields = [host, stream.name ?? "", stream.description ?? ""].map(squash)
    for (let i = 0; i < wanted.length; i++) {
      const field = fields.findIndex((text) => wanted[i]!.some((w) => text.includes(w)))
      if (field !== -1) return i * fields.length + field
    }
    return wanted.length * fields.length
  }
  return streams.map((stream, index) => ({ stream, index, rank: rank(stream) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index).map((x) => x.stream)
}

//The dub language each audio= value asks for, as the sources label it (Stream.dubLang)
const AUDIO_DUB: Record<AudioLang, string> = { latino: "lat", castellano: "esp" }

/**
 * audio=: moves the streams dubbed in the listed languages to the front, in the order of the list. Streams with another or
 * no language (the providers that don't label it) are neutral: they keep their order behind the promoted ones and nothing is
 * dropped. Stable, so the hoster order survives inside each language. An external link never goes ahead of a playable one.
 */
export function PrioritizeAudio(streams: Stream[], audio: readonly AudioLang[]): Stream[] {
  if (!audio.length) return streams
  const wanted = audio.map((lang) => AUDIO_DUB[lang])
  const rank = (stream: Stream) => { const i = wanted.indexOf(stream.dubLang as string); return i === -1 ? wanted.length : i }
  return streams.map((stream, index) => ({ stream, index, group: isInternal(stream) ? 0 : 1, rank: rank(stream) }))
    .sort((a, b) => a.group - b.group || a.rank - b.rank || a.index - b.index).map((x) => x.stream)
}

//The language marker is for ordering only: it never goes out in the answer
export const StripInternal = (streams: Stream[]): Stream[] => streams.map(({ dubLang: _dubLang, ...stream }) => stream)

/**
 * Order of the answer: the user's hosters= list when there is one (it decides alone), else YourUpload, MP4Upload, Uqload (see DEFAULT_HOSTERS);
 * then audio= (if any) promotes the dub languages on top of that.
 * The default only reorders inside the internal streams and inside the external ones, so an external page never
 * jumps ahead of a playable link; everything else keeps the order MergeStreams gave it (the learned provider order).
 * Same input, same output; no stream is added or dropped.
 */
export function OrderStreams(streams: Stream[], userHosters: readonly string[], audio: readonly AudioLang[] = []): Stream[] {
  const byHoster = userHosters.length ? PrioritizeHosters(streams, userHosters)
    : [...PrioritizeHosters(streams.filter(isInternal), DEFAULT_HOSTERS), ...PrioritizeHosters(streams.filter((s) => !isInternal(s)), DEFAULT_HOSTERS)]
  return PrioritizeAudio(byHoster, audio)
}

/**
 * Fork: puts the streams that were measured to work first (see lib/streamProbe.ts). Order: ok (HLS before direct, then the highest
 * measured throughput), lento (highest throughput first, HLS or not: a direct link at 300 KB/s is ok and goes before an HLS at 60 KB/s,
 * which is lento), not measured (torrents, streams the byte budget left out), muerto last. Nothing is dropped: a probe can lie
 * (geoblock, a passing 403) and the user must still see the link. The same walls as before hold: an external page never goes ahead of
 * a playable link, and a dub language the user asked for (audio=) keeps its place, so health only orders streams inside the same
 * group. Stable: ties keep the order they came in.
 */
export function OrderByHealth(streams: Stream[], probes: ReadonlyMap<Stream, Probe>, audio: readonly AudioLang[] = []): Stream[] {
  if (probes.size === 0) return streams
  const wanted = audio.map((lang) => AUDIO_DUB[lang])
  const key = (stream: Stream): number[] => {
    const group = isInternal(stream) ? 0 : 1
    const dub = wanted.length === 0 ? 0 : (i => i === -1 ? wanted.length : i)(wanted.indexOf(stream.dubLang as string))
    const probe = probes.get(stream)
    if (!probe) return [group, dub, 2, 0, 0, 0]
    //A probe cut by the budget measured nothing: it is unknown, not dead. Punishing it demoted sources that work from the
    //user's network but crawl from this server's IP (a hoster that throttles datacenters, seen with MP4Upload). Only an
    //answer that was actually wrong goes last.
    if (probe.cut) return [group, dub, 2, 0, 0, 0]
    if (probe.health === "muerto") return [group, dub, 3, 0, 0, 0]
    //a rate that wasn't measured (a file too small to give one) goes after the measured ones of its class
    return [group, dub, probe.health === "ok" ? 0 : 1, probe.health === "ok" && !probe.hls ? 1 : 0, -(probe.kbps ?? -1), probe.ms]
  }
  return streams.map((stream, index) => ({ stream, index, k: key(stream) }))
    .sort((a, b) => { for (let i = 0; i < a.k.length; i++) if (a.k[i] !== b.k[i]) return a.k[i]! - b.k[i]!; return a.index - b.index })
    .map((x) => x.stream)
}

//"45 KB/s", "1.2 MB/s"
export const FormatRate = (kbps: number): string => kbps >= 1000 ? `${(kbps / 1024).toFixed(1)} MB/s` : `${Math.max(0, Math.round(kbps))} KB/s`

/**
 * Fork: writes what the probe measured on the label the user picks from: `MP4Upload · 45 KB/s` when a throughput was measured,
 * `MP4Upload · sin respuesta` when the host answered with an error, an empty body, a page that isn't video, or refused the connection.
 * Nothing is written when there is nothing true to say: not probed, a probe the budget cut off (`cut`), a file too small to give a rate.
 * The suffix goes on the hoster's line (the second line of "Source\nHoster", the only one when there is no second) so the hoster's name
 * stays first in it. Gives copies: the stream objects are shared with the per-episode cache, and a measure must not outlive its answer.
 */
export function AnnotateStreams(streams: Stream[], probes: ReadonlyMap<Stream, Probe>): Stream[] {
  if (probes.size === 0) return streams
  return streams.map((stream) => {
    const probe = probes.get(stream)
    //Silence when nothing was measured: a label is a fact, and "sin respuesta" on a source that works from the user's
    //house was worse than no label at all.
    const note = !probe || probe.cut ? "" : probe.health === "muerto" ? "sin respuesta" : probe.kbps === undefined ? "" : FormatRate(probe.kbps)
    if (!note || typeof stream.name !== "string") return stream
    const lines = stream.name.split("\n"), at = lines.length > 1 ? 1 : 0
    lines[at] = `${lines[at]} · ${note}`
    return { ...stream, name: lines.join("\n") }
  })
}

//maxResults: keep the first n streams of the final order; undefined means all of them
export const LimitStreams = (streams: Stream[], max: number | undefined): Stream[] => max === undefined ? streams : streams.slice(0, max)

/**
 * Fork: is what the source the ID names brought enough to answer without asking the other sites? Two or more playable streams and at
 * least one of them HLS (.m3u8): the normal case, which keeps /stream at its one-source latency. Fewer, or no HLS (a lone MP4Upload
 * is what MonosChinos often gives, and it stalls at "Cargando 13 %"), and the series is looked up on the other sites by title.
 */
export const IsEnoughStreams = (streams: readonly Stream[]): boolean => {
  const playable = streams.filter(isInternal)
  return playable.length >= 2 && playable.some(IsHls)
}
export const IsHls = (stream: Stream): boolean => /\.m3u8(?:$|[?#])/i.test(stream.url ?? "")

//A /stream answer is complete when every source it asked had finished (with streams, or "not on that site") when it was built.
//Fork (S-04): a source that failed for real (HTTP error, timeout) is not settled, so the answer stays short-lived on the client
export const IsComplete = (entry: { names: string[], settled: Record<string, true | undefined> }): boolean => entry.names.every((name) => entry.settled[name] === true)

/**
 * Fork (S-06): drops the streams whose link points at a literal non-public host (127.x, 10.x, 172.16/12, 192.168.x, 169.254.x, localhost,
 * decimal/hex IPv4 forms, private IPv6) or isn't a URL at all, so a compromised hoster can't make the user's player ask for its own machine
 * or LAN. Only that stream goes; the others of the same source stay. Literal hosts only, no DNS lookup (a name that resolves inward is the
 * player's side of the problem and costs a lookup here). Streams with no link (torrents) are kept. `onDrop` gets the stream's name and host.
 */
export function DropNonPublicStreams(streams: Stream[], onDrop: (name: string, host: string) => void = () => {}): Stream[] {
  const out: Stream[] = []
  for (const stream of streams) {
    const links = [stream.url, stream.externalUrl].filter((v): v is string => v !== undefined)
    if (links.length === 0) {
      //Torrent streams carry tracker URLs in `sources`: filter out trackers pointing at private/local hosts without mutating cached objects
      if (Array.isArray(stream.sources)) {
        let dropped = false
        const sources = stream.sources.filter((src) => {
          if (typeof src !== "string" || !src.startsWith("tracker:")) return true
          const trackerUrl = src.slice("tracker:".length)
          if (IsPublicTrackerUrl(trackerUrl)) return true
          dropped = true
          let host = "(not a URL)"
          try { host = new URL(trackerUrl).hostname } catch { /* ignore */ }
          onDrop((stream.name ?? "").split("\n")[0] ?? "", host)
          return false
        })
        out.push(dropped ? { ...stream, sources } : stream)
      } else {
        out.push(stream)
      }
      continue
    }
    let badLink: string | undefined
    try {
      for (const link of links) {
        badLink = link
        const host = AssertPublicUrl(link).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "")
        if (net.isIP(host) !== 0 && !IsPublicAddress(host)) throw Error("non-public address")
      }
      out.push(stream)
    } catch {
      let host = "(not a URL)"
      try { host = new URL(badLink ?? "").hostname } catch { host = "(not a URL)" }
      onDrop((stream.name ?? "").split("\n")[0] ?? "", host)
    }
  }
  return out
}
