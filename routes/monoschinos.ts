//Added by this fork: MonosChinos source.
//Static HTML: listings and series pages are cards and links, the episode numbers come from one JSON request
//(/ajax/ajax_pagination/{id}) and each episode page lists its hosters as base64 `data-player` attributes.
import * as DiskCache from "../lib/diskCache"
import * as streamParser from "../lib/streamParsing"
import { IsSafeSlug } from "../lib/validate"
import { CollectPages } from "../lib/pagination"

const MONOSCHINOS_BASE = "https://monoschinos.st"
const ADULT = /hentai|\+\s?18/i //adult sections are never listed

export const AiringCacheFile = "./onair_titlesMC.json"

interface Entry { title: string, type: "movie" | "series", slug: string, poster?: string }

async function GetText(url: string): Promise<string> {
  const resp = await fetch(url)
  if (!resp.ok || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
  return resp.text()
}

//Series are listed as "<name>-sub-espanol"; their episodes as "/ver/<name>-episodio-<n>"
const EpisodeBase = (slug: string) => slug.replace(/-sub-espanol$/, "")

//Cards of a listing page (/animes, /emision, /buscar): title, type badge and poster
function ParseCards(html: string): Entry[] {
  const $ = streamParser.LoadHtml(html)
  return $("a.card-wrap[href*='/anime/']").map((_, a): Entry | undefined => {
    const el = $(a)
    const slug = el.attr("href")?.match(/\/anime\/([^/?#]+)/)?.[1]
    const title = el.find("h3").first().text().trim()
    if (!slug || !IsSafeSlug(slug) || !title || ADULT.test(`${title} ${slug} ${el.text()}`)) return undefined
    const img = el.find("img").first()
    return { title, slug, type: /pel[ií]cula/i.test(el.find("div.uppercase").first().text()) ? "movie" : "series", poster: img.attr("data-src") || undefined }
  }).get().filter((e): e is Entry => e !== undefined)
}

export async function GetAiringAnimeFromWeb(): Promise<Entry[]> {
  const data = await CollectPages((page) => GetText(`${MONOSCHINOS_BASE}/emision?p=${page}`).then(ParseCards))
  if (!data || data.length < 1) throw Error("Invalid response!")
  return data
}

export async function GetAiringAnime(): Promise<Entry[]> {
  return DiskCache.ReadAiringCache(AiringCacheFile, GetAiringAnimeFromWeb)
}

export function UpdateAiringAnimeFile(): Promise<void> {
  return DiskCache.UpdateAiringCache(AiringCacheFile, "MonosChinos", GetAiringAnimeFromWeb)
}

export async function SearchMonosChinos(query?: string, type?: string, genreArr?: string[], url?: string, page?: number, gottenItems = 0): Promise<(Entry & { genres?: string[] })[]> {
  if (!url && !query) throw Error("No arguments passed to SearchMonosChinos()") //genres aren't offered: their list includes the adult section
  if (page && page > 1) return [] //text searches return every match at once; asking again only repeats page 1
  const searchURL = new URL(url || `${MONOSCHINOS_BASE}/buscar`)
  if (!url) searchURL.searchParams.set("q", query as string)
  const found = ParseCards(await GetText(searchURL.toString()))
  if (found.length < 1) throw Error("No search results!")
  return found.filter((anime) => !type || anime.type === type).slice(gottenItems).map((anime) => ({ ...anime, genres: genreArr }))
}

export async function GetAnimeBySlug(slug: string) {
  const html = await GetText(`${MONOSCHINOS_BASE}/anime/${slug}`)
  const $ = streamParser.LoadHtml(html)
  const title = $("h1").first().text().trim()
  const genres = $("a[href*='/genero/']").map((_, a) => $(a).text().trim()).get().filter((g, i, all) => g && all.indexOf(g) === i)
  if (!title || genres.some((g) => ADULT.test(g))) throw Error("Invalid response!")
  const kind = $("dt").filter((_, dt) => $(dt).text().trim() === "Tipo").first().next("dd").text().trim()
  const isMovie = /pel[ií]cula/i.test(kind)
  const poster = $("meta[property='og:image']").attr("content")
  const description = $("h2").filter((_, h) => /Sobre la serie/i.test($(h).text())).first().next("p").text().trim()

  //the page lists no episodes itself: they are fetched from a JSON endpoint whose id is in the page
  //Fork (security): require same-origin data-ajax URL so compromised HTML cannot redirect the fetch to a third party
  const listURL = $("section.caplist[data-ajax]").first().attr("data-ajax")
  let safeListURL: string | undefined
  if (listURL) {
    try {
      const resolved = new URL(listURL, MONOSCHINOS_BASE)
      if (resolved.origin === MONOSCHINOS_BASE) safeListURL = resolved.href
    } catch { /* ignore malformed data-ajax */ }
  }
  const eps = (safeListURL) ? await fetch(safeListURL).then((resp) => (resp.ok) ? resp.json() as Promise<{ eps?: { num?: number }[] }> : {}).catch(() => ({})) : {}
  const numbers = [...new Set(((eps as { eps?: { num?: number }[] }).eps || []).map((e) => Number(e.num)).filter((n) => Number.isFinite(n) && n >= 0))].sort((a, b) => a - b)
  const videos = (isMovie) ? [] : numbers.map((n) => ({
    id: `monoschinos:${slug}:${n}`, title: `${title} Ep. ${n}`, season: 1, episode: n, number: n,
    thumbnail: poster, available: true
  }))
  const url = `${MONOSCHINOS_BASE}/anime/${slug}`
  return {
    name: title, type: (isMovie) ? "movie" : "series",
    videos, poster, background: poster,
    genres, description,
    website: url, id: `monoschinos:${slug}`, language: "jpn",
    links: [{ name: "MonosChinos", category: "Open in", url }, { name: title, category: "share", url }],
    ...(videos.length === 1) && { behaviorHints: { defaultVideoId: (isMovie) ? `monoschinos:${slug}` : `monoschinos:${slug}:${numbers[0] ?? 1}` } }
  }
}

export async function GetItemStreams(slug: string, onlyInternal = true, epNumber?: number | string) {
  const ep = (epNumber !== undefined && epNumber !== "") ? epNumber : 1 //a movie is asked without an episode: its only one is the first
  const data = await GetEpisodeLinks(slug, ep)
  if (!data) throw Error("Empty response!")
  return streamParser.GetStreamLinks("MonosChinos", "monoschinos", { data }, onlyInternal)
}

async function GetEpisodeLinks(slug: string, epNumber: number | string) {
  const resp = await fetch(`${MONOSCHINOS_BASE}/ver/${EpisodeBase(slug)}-episodio-${epNumber}`)
  if (resp.status === 404) return null
  if (!resp.ok || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
  const html = await resp.text()
  if (!html) return null
  const $ = streamParser.LoadHtml(html)
  const servers = $("button.play-video[data-player]").map((_, el) => {
    try {
      const embed = atob($(el).attr("data-player") || "").trim().replace("mega.nz/embed#!", "mega.nz/embed/")
      if (!/^https?:\/\//i.test(embed)) return null
      return { name: streamParser.getServerTitle(new URL(embed).hostname), embed, dub: false, dubLang: undefined }
    } catch { return null }
  }).get()
  //"Ver <title> - <episode>"
  const title = $("h1").first().text().trim().replace(/^Ver\s+/i, "").replace(/\s+-\s+\d+$/, "")
  return { title, number: Number(epNumber), servers }
}
