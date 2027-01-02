import * as cheerio from "cheerio"
import * as unpacker from "./safeUnpack" //the `unpacker` package behind size and structure limits (fork hardening)

//What a site's episode-servers response looks like once parsed. It is JSON from a third party, so every field is
//optional and the code below checks what it uses (see isWebUrl).
interface Server { name: string, embed?: string, download?: string, dub?: boolean, dubLang?: string }
interface StreamResponse { data?: { servers?: Server[], number?: number | string | null, title?: string } }
type RequestHeaders = Record<string, string>
export interface FormattedStream {
  url: string
  name: string
  description: string
  behaviorHints: { bingeGroup: string, notWebReady: boolean, proxyHeaders: { request: RequestHeaders | undefined } }
  dubLang?: "lat" | "esp" //fork: internal, used to order by audio= and removed before the answer is sent (StripInternal)
}
export interface ExternalStream {
  externalUrl: string
  name: string
  description: string
  behaviorHints: { bingeGroup: string }
  dubLang?: "lat" | "esp" //fork: see FormattedStream
}

//Fork: the dub language a server declares ("lat" or "esp"); undefined for subbed servers and for the providers that don't label it
export const DubLanguage = (source: Server): "lat" | "esp" | undefined => source.dub ? (source.dubLang === "lat" || source.dubLang === "esp" ? source.dubLang : undefined) : undefined
//Fork: the flag plus the language as text, so it reads on a player that doesn't draw emoji (a Roku); a dub with no known language gets no flag
const DubLabel = (source: Server): string => { const lang = DubLanguage(source); return lang === "lat" ? "🇲🇽 Latino " : lang === "esp" ? "🇪🇸 Castellano " : "" }

export function getServerTitle(serverDomain: string): string {
  const cleanDom = serverDomain.replace(/^www\./, "").replace(/^uqload(?:\..+)?$/i, "Uqload").replace(/^dood(stream)?/, "dood").replace("bysesukior", "Filemoon").replace("movearnpre", "Vidhide")
    .replace("luluvdo", "Lulustream").replace("dhcplay", "Streamwish").replace("listeamed", "Vidguard")
    .replace("rpmvip", "RPMshare").replace("dood", "Doodstream").replace("yourupload", "YourUpload").replace("mp4upload", "MP4Upload").replace("Mp4u", "MP4U")
    .replace("pdrain", "PDrain").replace("hls", "HLS").replace("mixdrop", "Mixdrop").replace("susanexpectcare", "Voe")
    .replace(/\.(?:com|net|org|top|to|ac|sx|ps|la)$/i, "");
  return cleanDom.charAt(0).toUpperCase() + cleanDom.slice(1)
}

//Fork: keeps only http(s) URLs from third-party HTML/JSON
const isWebUrl = (u: unknown): u is string => typeof u === "string" && /^https?:\/\//i.test(u)

export function GetStreamLinks(serviceName: string, serviceSlug: string, streamArray: StreamResponse, onlyInternal = true): Promise<(FormattedStream | ExternalStream)[]> {
  if (streamArray?.data?.servers === undefined) throw Error("Invalid response!")
  const epNumber = streamArray.data.number
  const hasNumber = epNumber !== undefined && epNumber !== null && epNumber !== "" && !Number.isNaN(Number(epNumber)) //episode 0 exists
  let epName = (hasNumber) ? streamArray.data.title + " Ep. " + epNumber : streamArray.data.title
  //hardening (fork): what the sites give us ends up in the user's player or browser, so only web links go through
  //(a source could otherwise hand out javascript:, file: or data: links)
  const externalStreams = streamArray.data.servers.filter((src) => isWebUrl(src.embed)).map((source): ExternalStream => {
    return {
      externalUrl: source.embed as string, //filtered by isWebUrl above
      name: serviceName + "\n" + source.name + "⇗\n(external)" + ((source.dub) ? `\n🗣️🎙️(${DubLabel(source)}DUB)` : ""),
      description: epName + "\n⚙️ (opens " + source.name + " in your browser)\n🔗 " + source.embed + ((source.dub) ? `\n🗣️🎙️(${DubLabel(source)}DUB)` : `\n🇯🇵${(source.dubLang === "lat") ? "🇲🇽" : "🇪🇸"}`),
      behaviorHints: {
        bingeGroup: serviceSlug + "|" + source.name + "|ext",
        //filename: source.embed
      },
      dubLang: DubLanguage(source)
    }
  })
  //Only direct/HLS hosters that work from the user's IP (IP-bound hosters are offered only as external links above)
  const downloadStreams = streamArray.data.servers.filter((src) => (src.embed !== undefined && ["YourUpload", "MP4Upload", "Uqload"].includes(src.name)))
  const promises = downloadStreams.map((s): Promise<FormattedStream | undefined> | undefined => {
    const source = s as Server & { embed: string } //the filter above keeps only servers with an embed
    if (source.name === "YourUpload") {
      return GetYourUploadLink(source.embed).then((realURL) => {
        return FormatStream(realURL, source, epName, serviceName, serviceSlug, { "Referer": "https://yourupload.com" })
      }).catch((err) => {
        console.error("Failed getting YourUpload link:", err)
        return undefined
      })
    } else if (source.name === "MP4Upload") {
      return GetMP4UploadLink(source.embed).then((realURL) => {
        return FormatStream(realURL, source, epName, serviceName, serviceSlug, { "Referer": "https://a1.mp4upload.com" })
      }).catch((err) => {
        console.error("Failed getting MP4Upload link:", err)
        return undefined
      })
    } else if (source.name === "Uqload") {
      return GetUqloadLink(source.embed).then((realURL) => {
        const referer = new URL(source.embed).origin
        return FormatStream(realURL, source, epName, serviceName, serviceSlug, { "Referer": referer + "/" })
      }).catch((err) => {
        console.error("Failed getting Uqload link:", err)
        return undefined
      })
    }
  })

  return Promise.allSettled(promises).then((results) => {
    const internalStreams: FormattedStream[] = []
    for (const prom of results) if (prom.status === "fulfilled" && prom.value && isWebUrl(prom.value.url)) internalStreams.push(prom.value)
    return (onlyInternal) ? internalStreams : [...internalStreams, ...externalStreams]
  })
}

function FormatStream(realURL: string, source: Server, epName: string | undefined, serviceName: string, serviceSlug: string, headers: RequestHeaders | undefined = undefined): FormattedStream {
  if (headers !== undefined && !headers["User-Agent"]) headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36"
  return {
    url: realURL,
    name: serviceName + "\n" + source.name + ((source.dub) ? `\n🗣️🎙️(${DubLabel(source)}DUB)` : ""),
    description: epName + "\n⚙️ " + source.name + "\n🔗 " + realURL + ((source.dub) ? `\n🗣️🎙️(${DubLabel(source)}DUB)` : `\n🇯🇵${(source.dubLang === "lat") ? "🇲🇽" : "🇪🇸"}`),
    behaviorHints: {
      bingeGroup: serviceSlug + "|" + source.name,
      //filename: realURL,
      notWebReady: true,
      proxyHeaders: {
        request: headers
      }
    },
    dubLang: DubLanguage(source)
  }
}

const DEFAULT_HEADERS: RequestHeaders = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "*/*",
};

const HTML_HEADERS: RequestHeaders = {
  "User-Agent": DEFAULT_HEADERS["User-Agent"] as string,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
};

function fetchPromise(url: string | URL, init: RequestInit | undefined = undefined): Promise<string> {
  return fetch(url, init).then((resp) => {
    if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
    if (resp === undefined) throw Error(`Undefined response!`)
    return resp.text().then(LimitParseInput) //fork (S-01): every pattern below sees at most MAX_PARSE_CHARS
  })
}
//Adapted from https://github.com/FxxMorgan/anime1v-api
function normalizeExtractedUrl(value: unknown): string | null {
  if (!value || typeof value !== "string") {
    return null;
  }

  return value
    .replace(/\\u0026/g, "&")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&")
    .replace(/%3A/gi, ":")
    .replace(/%2F/gi, "/")
    .replace(/%3F/gi, "?")
    .replace(/%3D/gi, "=")
    .trim();
}

//Fork (S-01, ReDoS): the hoster pages are third-party HTML. Every pattern below runs on at most MAX_PARSE_CHARS of it and is
//linear (or bounded) in that size: a hostile page used to block the event loop for seconds, which also stops the
//STREAM_DEADLINE_MS timer. The cap is far above any real page: the player config of the hosters we read (YourUpload,
//MP4Upload, Uqload) sits in the first few KB of a page of under ~100 KB, and a packed script is a few KB
export const MAX_PARSE_CHARS = 256 * 1024
export const MAX_HTML_CHARS = 1024 * 1024 //cap untrusted third-party HTML before DOM parsing (cheerio/parse5/domutils DoS defense)
export const LimitParseInput = (text: string): string => text.length > MAX_PARSE_CHARS ? text.slice(0, MAX_PARSE_CHARS) : text
export const LoadHtml = (html: string) => cheerio.load(html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html)
//longest URL or value accepted by linear URL parsers
const MAX_VALUE = 4096

//MP4Upload: the first quoted `*.mp4` after a `src:` that follows a <script. It was /<script(?:.|\n)+?src:(?:.|\n)*?"(.+?\.mp4)"/,
//cubic on `<script src:"` repeated. Here: two indexOf and one pattern whose scans never overlap (each starts at a quote and
//stops at the next one)
export function ExtractMp4UploadUrl(data: string): string | null {
  const text = LimitParseInput(data)
  const script = text.indexOf("<script")
  if (script !== -1) {
    const src = text.indexOf("src:", script + "<script".length + 1) //the old pattern needed one character between them
    if (src !== -1) {
      const match = /"([^"\n]+\.mp4)"/.exec(text.slice(src + "src:".length))
      if (match?.[1]) return match[1]
    }
  }
  //vjs10 player (the one mp4upload.com serves since late 2026): the file lives in an HTML attribute, not in a script,
  //<video src="https://a3.mp4upload.com:183/d/.../video.mp4" poster="...">. Without this fallback every episode of
  //AnimeAV1, Latanime and MonosChinos came back empty and the health check disabled all three providers.
  for (const piece of text.split(/["']/)) {
    if (piece.length <= MAX_VALUE && /^https:\/\//i.test(piece) && /\.mp4$/i.test(piece)) return piece
  }
  return null
}

//Fork (S-01): linear balanced-delimiter scanner on bounded input so hostile HTML cannot trigger regex backtracking
export function ExtractBalanced(text: string, openIndex: number, openChar: string, closeChar: string): string | undefined {
  let depth = 0, quote = "", escaped = false
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === quote) quote = ""
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === openChar) depth++
    else if (ch === closeChar && --depth === 0) return text.slice(openIndex + 1, i)
  }
  return undefined
}

const CLOSE_FOR: Record<string, string> = { "[": "]", "{": "}", "(": ")" }
//Fork (S-01): extracts a balanced JS array/object after `<lhs><sep>` (e.g. `var videos = [...]` or `genres:[...]`) in O(n) time
export function ExtractAssignment(raw: unknown, lhs: string, openers: readonly ("[" | "{")[] = ["["], sep = "="): string | undefined {
  if (typeof raw !== "string") return undefined
  const text = LimitParseInput(raw)
  let from = 0
  for (let tries = 0; tries < 20; tries++) {
    const idx = text.indexOf(lhs, from)
    if (idx === -1) return undefined
    from = idx + lhs.length
    //require a word boundary before lhs when lhs starts with an identifier char so "my_eps =" doesn't match "eps ="
    if (idx > 0 && /[A-Za-z0-9_$]/.test(lhs[0]!) && /[A-Za-z0-9_$]/.test(text[idx - 1]!)) continue
    let p = from
    while (p < text.length && /\s/.test(text[p]!)) p++
    if (text[p] !== sep) continue
    p++
    while (p < text.length && /\s/.test(text[p]!)) p++
    const open = text[p]
    if (!open || !(openers as readonly string[]).includes(open)) continue
    const inner = ExtractBalanced(text, p, open, CLOSE_FOR[open]!)
    if (inner !== undefined) return open + inner + CLOSE_FOR[open]!
  }
  return undefined
}

//Fork (S-01): extracts a double-quoted JS string field `<key>:"..."` in linear time (respecting backslash escapes)
export function ExtractQuotedField(raw: unknown, key: string): string | undefined {
  if (typeof raw !== "string") return undefined
  const text = LimitParseInput(raw)
  let from = 0
  for (let tries = 0; tries < 20; tries++) {
    const idx = text.indexOf(key, from)
    if (idx === -1) return undefined
    from = idx + key.length
    if (idx > 0 && /[A-Za-z0-9_$]/.test(text[idx - 1]!)) continue
    let p = from
    while (p < text.length && /\s/.test(text[p]!)) p++
    if (text[p] !== ":") continue
    p++
    while (p < text.length && /\s/.test(text[p]!)) p++
    if (text[p] !== '"') continue
    const start = p + 1
    let escaped = false
    for (let i = start; i < text.length; i++) {
      const ch = text[i]
      if (escaped) { escaped = false; continue }
      if (ch === "\\") { escaped = true; continue }
      if (ch === '"') return text.slice(start, i)
      if (ch === "\n" || ch === "\r") break
    }
  }
  return undefined
}
//Adapted from https://github.com/FxxMorgan/anime1v-api
function findFirstUrl(payload: unknown, patterns: RegExp[]): string | null {
  if (!payload || typeof payload !== "string") {
    return null;
  }

  for (const pattern of patterns) {
    try {
      const match = LimitParseInput(payload).match(pattern);
      if (match && match[1]) {
        const candidate = normalizeExtractedUrl(match[1]);
        if (candidate) {
          return candidate;
        }
      }
    } catch (_e) {
      // Skip invalid patterns silently
    }
  }
  return null;
}
//Adapted from https://github.com/FxxMorgan/anime1v-api
function isLikelyVideoUrl(url: unknown): url is string {
  if (!url || typeof url !== "string") {
    return false;
  }

  const lower = url.toLowerCase();
  const excludePatterns = [
    "cloudflareinsights",
    "google-analytics",
    "googletagmanager",
    "facebook.net",
    "beacon.min.js",
    ".js?",
    "analytics",
    "pixel",
    "bigbuckbunny",
    "test-videos",
    "sample-video",
    "placeholder",
  ];

  for (const pattern of excludePatterns) {
    if (lower.includes(pattern)) {
      return false;
    }
  }

  // Accept .mp4, .m3u8 (HLS), or direct video URLs
  return /\.(mp4|m3u8)$/i.test(url) || lower.includes("video") || lower.includes("stream") || lower.includes(".mp4") || lower.includes(".m3u8");
}

function GetYourUploadLink(url: string): Promise<string> {
  return fetchPromise(url).then((body) => {
    const data = LimitParseInput(body)
    const metaMatch = /property\s*=\s*"og:video"/i.exec(data)
    if (metaMatch) {
      const vidMatch = /content\s*=\s*"([^"\s]{1,4096})"/i.exec(data.substring(metaMatch.index))
      if (vidMatch?.[1] && isWebUrl(vidMatch[1]) && vidMatch[1] !== "/embed/novideo.mp4") {
        return vidMatch[1]
      } else return Promise.reject("No video link")
    } else return Promise.reject("No video link")
  })
}

function GetMP4UploadLink(url: string): Promise<string> {
  return fetchPromise(url).then((data) => {
    const mp4 = ExtractMp4UploadUrl(data)
    if (mp4) {
      return mp4
    } else { return Promise.reject("No video link") }
  })
}

//Linear <script> body extractor on bounded input: avoids running cheerio/parse5/domutils over untrusted hoster HTML
function ExtractScriptBodies(html: string): string[] {
  const text = LimitParseInput(html), lower = text.toLowerCase(), bodies: string[] = []
  let from = 0
  while (bodies.length < 64) {
    const open = lower.indexOf("<script", from)
    if (open === -1) break
    const gt = text.indexOf(">", open + 7)
    if (gt === -1) break
    const close = lower.indexOf("</script", gt + 1)
    if (close === -1) break
    bodies.push(text.slice(gt + 1, close))
    from = close + 9
  }
  return bodies
}

//Translated from https://github.com/mhdzumair/mediaflow-proxy/blob/main/mediaflow_proxy/extractors/uqload.py
function GetUqloadLink(url: string): Promise<string> {
  return fetchPromise(url, { headers: HTML_HEADERS }).then((data) => {
    let streamURL: string | null = findFirstUrl(data, [
      /sources?\s*:\s*\[\s*["'](https?:\/\/[^"']+)["']/i,
      /sources?\s*:\s*\[\s*\{[^}]{0,512}(?:file|src)\s*:\s*["'](https?:\/\/[^"']+)["']/i,
    ])

    if (!streamURL) {
      for (const body of ExtractScriptBodies(data)) {
        if (!unpacker.detect(body)) continue
        try {
          const unpacked = unpacker.unpack(body)
          streamURL = findFirstUrl(unpacked, [
            /sources?\s*:\s*\[\s*["'](https?:\/\/[^"']+)["']/i,
            /sources?\s*:\s*\[\s*\{[^}]{0,512}(?:file|src)\s*:\s*["'](https?:\/\/[^"']+)["']/i,
          ])
          if (streamURL) break
        } catch { }
      }
    }
    return isLikelyVideoUrl(streamURL) ? streamURL : Promise.reject("No video link")
  })
}
