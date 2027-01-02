//Added by this fork: JKAnime source. Replaces the old disabled routes/jkanime.js.
//Plain HTTP only: the directory embeds its listing as `var animes = {...}`, the episode list is one XHR (/ajax/episodes/{id}/1)
//and each episode page embeds its hosters as `var servers = [...]`. No headless browser and no third-party API.
import * as DiskCache from "../lib/diskCache"
import * as streamParser from "../lib/streamParsing"
import { IsSafeSlug } from "../lib/validate"
import { CollectPages } from "../lib/pagination"

const JKANIME_BASE = "https://jkanime.net"
const CDN_IMAGES = "https://cdn.jkdesa.com/assets/images/animes"
const ADULT = /hentai|\+\s?18/i //adult sections are never listed

export const AiringCacheFile = "./onair_titlesJK.json"

interface Entry { title: string, type: "movie" | "series", slug: string, poster: string, overview?: string }
interface JkListing { title?: string, slug?: string, image?: string, synopsis?: string, tipo?: string }
interface JkEpisode { number?: number, image?: string, timestamp?: string }
interface JkServer { remote?: string, server?: string, lang?: number }

async function GetText(url: string, init?: RequestInit): Promise<string> {
  const resp = await fetch(url, init)
  if (!resp.ok || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
  return resp.text()
}

//the JSON object assigned to a `var <name> = ...;` of the page's inline scripts (fork S-01: linear balanced scan)
function InlineJson<T>(html: string, name: string): T | undefined {
  const $ = streamParser.LoadHtml(html)
  const script = $("script").map((_, el) => $(el).html()).get().find((s) => s?.includes(`var ${name} =`))
  const json = streamParser.ExtractAssignment(script, `var ${name}`, ["[", "{"])
  if (!json) return undefined
  try { return JSON.parse(json) as T } catch { return undefined }
}

const SlugOf = (url: string | undefined) => url?.match(/\/([^/?#]+)\/?(?:[?#].*)?$/)?.[1]
const ToEntry = (el: JkListing): Entry | undefined => {
  if (!el.title || !el.slug || !IsSafeSlug(el.slug) || ADULT.test(`${el.title} ${el.slug}`)) return undefined
  return { title: el.title, slug: el.slug, type: /pel[ií]cula/i.test(el.tipo || "") ? "movie" : "series", poster: el.image || `${CDN_IMAGES}/image/${el.slug}.jpg`, overview: el.synopsis }
}

//The airing list: the directory filtered by status, 30 per page
async function GetOnAir(): Promise<Entry[]> {
  return CollectPages(async (page) => {
    const html = await GetText(`${JKANIME_BASE}/directorio?estado=emision&p=${page}`)
    const listing = InlineJson<{ data?: JkListing[] }>(html, "animes")
    return (listing?.data || []).map(ToEntry).filter((e): e is Entry => e !== undefined)
  })
}

export async function GetAiringAnimeFromWeb(): Promise<Entry[]> {
  const data = await GetOnAir()
  if (!data || data.length < 1) throw Error("Invalid response!")
  return data
}

export async function GetAiringAnime(): Promise<Entry[]> {
  return DiskCache.ReadAiringCache(AiringCacheFile, GetAiringAnimeFromWeb)
}

export function UpdateAiringAnimeFile(): Promise<void> {
  return DiskCache.UpdateAiringCache(AiringCacheFile, "JKAnime", GetAiringAnimeFromWeb)
}

export async function SearchJKAnime(query?: string, type?: string, genreArr?: string[], url?: string, page?: number, gottenItems = 0): Promise<(Entry & { genres?: string[] })[]> {
  if (!url && !query) throw Error("No arguments passed to SearchJKAnime()") //genres aren't offered: their list includes the adult section
  if (page && page > 1) return [] //text searches return every match at once; asking again only repeats page 1
  const html = await GetText(url || `${JKANIME_BASE}/buscar/${encodeURIComponent(query as string)}/`) //a path segment: "Fate/Zero" must stay one
  const $ = streamParser.LoadHtml(html)
  const found = $("div.page_directorio div.anime__item").map((_, el): Entry | undefined => {
    const href = $(el).find("a").first().attr("href")
    const slug = SlugOf(href)
    return ToEntry({
      title: $(el).find("h5").first().text().trim(), slug,
      image: $(el).find(".anime__item__pic").first().attr("data-setbg"), tipo: $(el).find("li.anime").first().text()
    })
  }).get().filter((e): e is Entry => e !== undefined)
  if (found.length < 1) throw Error("No search results!")
  return found.filter((anime) => !type || anime.type === type).slice(gottenItems).map((anime) => ({ ...anime, genres: genreArr }))
}

export async function GetAnimeBySlug(slug: string) {
  const page = await fetch(`${JKANIME_BASE}/${slug}/`)
  if (!page.ok || page.status !== 200) throw Error(`HTTP error! Status: ${page.status}`)
  const cookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") //the CSRF token is bound to this session
  const $ = streamParser.LoadHtml(await page.text())
  const title = $("div.anime__details__content div.anime_info > h3").first().text().trim()
  const genres = $("div.anime__details__content div.anime_data li").filter((_, el) => $(el).text().includes("Generos:")).first().find("a").map((_, a) => $(a).text().trim()).get()
  if (!title || genres.some((g) => ADULT.test(g))) throw Error("Invalid response!")
  const type = $("div.anime__details__content li[rel=tipo]").first().text().replace("Tipo:", "").trim()
  const isMovie = /pel[ií]cula|movie/i.test(type)
  const poster = $("div.anime__details__content div.anime_pic > img").attr("src") || `${CDN_IMAGES}/image/${slug}.jpg`

  //the episode list is loaded by an XHR that wants the page's CSRF token; page 1 says how many there are and where numbering starts
  const rawAnimeId = $("#guardar-anime").first().attr("data-anime")
  const animeId = rawAnimeId && /^\d+$/.test(rawAnimeId) ? rawAnimeId : undefined
  const list = (animeId) ? await fetch(`${JKANIME_BASE}/ajax/episodes/${animeId}/1`, {
    method: "POST",
    headers: { "accept": "application/json, text/javascript, */*; q=0.01", "content-type": "application/x-www-form-urlencoded; charset=UTF-8", "x-requested-with": "XMLHttpRequest", "Referer": `${JKANIME_BASE}/${encodeURIComponent(slug)}/`, "cookie": cookie },
    body: `_token=${encodeURIComponent($("meta[name=csrf-token]").attr("content") || "")}`
  }).then((resp) => (resp.ok) ? resp.json() as Promise<{ total?: number, data?: JkEpisode[] }> : {}).catch(() => ({})) : {}
  const total = Math.min(Math.max(0, Number((list as { total?: number }).total) || 0), 5000)
  const rawFirst = Number((list as { data?: JkEpisode[] }).data?.[0]?.number ?? 1) //some shows start at episode 0
  const firstNumber = Number.isFinite(rawFirst) ? rawFirst : 1
  const byNumber = new Map(((list as { data?: JkEpisode[] }).data || []).map((ep) => [Number(ep.number), ep]))
  const videos = (isMovie) ? [] : Array.from({ length: total }, (_, i) => {
    const n = firstNumber + i, ep = byNumber.get(n) //only page 1 has thumbnails and dates
    const parsedTs = ep?.timestamp ? new Date(ep.timestamp.replace(" ", "T") + "Z") : undefined
    const safeThumb = typeof ep?.image === "string" && /^[A-Za-z0-9._-]+$/.test(ep.image) ? `${CDN_IMAGES}/video/image_thumb/${ep.image}` : poster
    return {
      id: `jkanime:${slug}:${n}`, title: `${title} Ep. ${n}`, season: 1, episode: n, number: n,
      thumbnail: safeThumb,
      ...(parsedTs && !Number.isNaN(parsedTs.getTime())) && { released: parsedTs.toISOString() }, //read as UTC: never later than the upload
      available: true
    }
  })
  const url = `${JKANIME_BASE}/${slug}/`
  return {
    name: title, type: (isMovie) ? "movie" : "series",
    videos, poster, background: poster,
    genres,
    description: $("div.anime__details__content div.anime_info > p.scroll").first().text().trim(),
    website: url, id: `jkanime:${slug}`, language: "jpn",
    links: [{ name: "JKAnime", category: "Open in", url }, { name: title, category: "share", url }],
    ...(videos.length === 1) && { behaviorHints: { defaultVideoId: (isMovie) ? `jkanime:${slug}` : `jkanime:${slug}:${firstNumber}` } }
  }
}

export async function GetItemStreams(slug: string, onlyInternal = true, epNumber?: number | string) {
  const data = await GetEpisodeLinks(slug, epNumber)
  if (!data) throw Error("Empty response!")
  return streamParser.GetStreamLinks("JKAnime", "jkanime", { data }, onlyInternal)
}

async function GetEpisodeLinks(slug: string, epNumber?: number | string) {
  //a movie is asked without an episode: its page is /{slug}/pelicula
  const paths = (epNumber === undefined || epNumber === "") ? ["pelicula", "1"] : [String(epNumber)]
  let html: string | null = null
  for (const path of paths) {
    const resp = await fetch(`${JKANIME_BASE}/${slug}/${path}/`)
    if (resp.status === 404) continue
    if (!resp.ok || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
    html = await resp.text()
    if (html) break
  }
  if (!html) return null
  const $ = streamParser.LoadHtml(html)
  const servers = (InlineJson<JkServer[]>(html, "servers") || []).flatMap((s) => {
    try {
      const embed = atob(s.remote || "").trim().replace("mega.nz/embed#!", "mega.nz/embed/")
      if (!/^https?:\/\//i.test(embed)) return []
      const dubLang = (s.lang === 3) ? "lat" : undefined //1 = subtitled, 3 = Latin American dub
      return [{ name: streamParser.getServerTitle(new URL(embed).hostname), embed, dub: s.lang !== undefined && s.lang !== 1, dubLang }]
    } catch { return [] }
  })
  const parsedEp = $("div.page-content div.langopcs h1").text().match(/episodio (\d+)/i)?.[1]
  return {
    title: $("div.video_i > a").first().text().trim(),
    number: parsedEp !== undefined ? Number(parsedEp) : (epNumber === undefined || epNumber === "" ? undefined : Number(epNumber)),
    servers
  }
}
