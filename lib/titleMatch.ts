//Added by this fork: decides whether two sites' entries are the same anime, from their titles. Used by lib/aliases.ts to find the
//"same title" of a provider's series on the other providers. The rule is strict on purpose: a wrong match serves another series'
//episodes, which is worse than offering fewer sources. Equal normalized titles, or near-equal ones (a typo, a stray letter); never
//"looks alike". A different season, part, movie/OVA marker or type is never a match, whatever the similarity.

//What a site adds to a title without it being part of the name: language/version tags, "(TV)", a loose year
const VERSION_WORDS = /\b(?:sub\s+espanol|subtitulado|audio\s+latino|latino|castellano|espanol\s+latino|doblado|dub|online|hd)\b/g
const TV_TAG = /\(\s*tv\s*\)|\btv\b(?=\s*(?:\(|$))/g
const LOOSE_YEAR = /\(\s*(?:19|20)\d{2}\s*\)|\s(?:19|20)\d{2}$/
//Markers that make an entry another work even when the rest of the title is identical
const KIND_MARKERS = new Set(["movie", "pelicula", "film", "ova", "oad", "ona", "special", "especial", "specials", "especiales"])

//"Tensei Goblin dakedo Shitsumon aru? (TV) Sub Español" -> "tensei goblin dakedo shitsumon aru"
export function NormalizeTitle(raw: string): string {
  let t = String(raw ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
  t = t.replace(LOOSE_YEAR, " ").replace(TV_TAG, " ").replace(VERSION_WORDS, " ")
  //seasons and parts in their different spellings become one token each: "2nd season", "temporada 2", "season 2", "s2", a bare trailing 2
  t = t.replace(/\b(\d{1,2})(?:st|nd|rd|th)\s+(?:season|temporada)\b/g, " s$1 ")
    .replace(/\b(?:season|temporada|temp)\.?\s*(\d{1,2})\b/g, " s$1 ")
    .replace(/\b(?:part|parte|cour)\s*(\d{1,2})\b/g, " p$1 ")
    .replace(/\s(\d{1,2})\s*$/, " s$1 ")
  return t.replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ")
}

const Tokens = (normalized: string): string[] => normalized.split(" ").filter(Boolean)
const SeasonPart = (tokens: string[]): string => tokens.filter((t) => /^[sp]\d{1,2}$/.test(t)).sort().join(",") || "s1" //no marker = the first season
const Kinds = (tokens: string[]): string => tokens.filter((t) => KIND_MARKERS.has(t)).sort().join(",")

//Sørensen–Dice over character bigrams of the normalized titles, 0..1
function Dice(a: string, b: string): number {
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return 0
  const grams = (s: string) => { const m = new Map<string, number>(); for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1); return m }
  const ga = grams(a), gb = grams(b)
  let common = 0
  for (const [g, n] of ga) common += Math.min(n, gb.get(g) ?? 0)
  return (2 * common) / (a.length - 1 + b.length - 1)
}

//"Very high" similarity: this close, and no further than two characters apart in length
export const SIMILAR_MIN = 0.94
export const SIMILAR_MAX_LENGTH_GAP = 2

export type MatchLevel = "exact" | "similar" | "none"
export interface TitleInfo { title: string, type?: string }

//How well `candidate` is the same work as `source`. "exact": equal normalized titles; "similar": near-equal; else "none"
export function CompareTitles(source: TitleInfo, candidate: TitleInfo): MatchLevel {
  if (source.type && candidate.type && source.type !== candidate.type) return "none"
  const a = NormalizeTitle(source.title), b = NormalizeTitle(candidate.title)
  if (!a || !b) return "none"
  const ta = Tokens(a), tb = Tokens(b)
  if (SeasonPart(ta) !== SeasonPart(tb) || Kinds(ta) !== Kinds(tb)) return "none"
  if (a === b) return "exact"
  const ca = a.replace(/ /g, ""), cb = b.replace(/ /g, "")
  if (ca === cb) return "exact" //only the spacing differs ("Dr Stone" / "Drstone")
  //"Similar" is a slip inside a word, not another title: the same number of words, the same numbers, and the same length give or take two
  //characters ("Dragon Ball" / "Dragon Ball Z" and "Tokyo Ghoul" / "Tokyo Ghoul:re" have one word more: they are not it)
  const digits = (tokens: string[]) => tokens.filter((x) => /\d/.test(x)).sort().join(",")
  if (ta.length !== tb.length || digits(ta) !== digits(tb)) return "none"
  return Math.abs(ca.length - cb.length) <= SIMILAR_MAX_LENGTH_GAP && Dice(ca, cb) >= SIMILAR_MIN ? "similar" : "none"
}

//A tag that says the entry is a dub: between equal titles the original (sub) is preferred
export const IsDubbed = (title: string): boolean => /\b(?:latino|castellano|doblado|dub)\b/i.test(String(title).normalize("NFD").replace(/[̀-ͯ]/g, ""))

export interface Candidate extends TitleInfo { slug: string, episodes?: number }

/**
 * The candidates that are the source's title: all the "exact" ones if there are any, otherwise the "similar" ones; the original
 * (not dubbed) ahead of its dubs, then the site's own order. Several can come back (a sub and a dub entry, two similar spellings):
 * the caller breaks the tie with {@link PickByEpisodes}.
 */
export function MatchCandidates<T extends Candidate>(source: TitleInfo, candidates: readonly T[]): T[] {
  const levels = candidates.map((c, i) => ({ c, i, level: CompareTitles(source, c) })).filter((x) => x.level !== "none")
  const best = levels.some((x) => x.level === "exact") ? "exact" : "similar"
  return levels.filter((x) => x.level === best)
    .sort((a, b) => Number(IsDubbed(a.c.title)) - Number(IsDubbed(b.c.title)) || a.i - b.i).map((x) => x.c)
}

/**
 * Breaks a tie with the number of episodes, when both sides declare one: the closest count wins (equal first). A side without a
 * count (a site that doesn't list them, an unknown) leaves the order as it came.
 */
export function PickByEpisodes<T extends { episodes?: number }>(sourceEpisodes: number | undefined, tied: readonly T[]): T | undefined {
  if (!sourceEpisodes || sourceEpisodes <= 0) return tied[0]
  const declared = tied.filter((c) => (c.episodes ?? 0) > 0)
  if (declared.length === 0) return tied[0]
  return [...declared].sort((a, b) => Math.abs((a.episodes as number) - sourceEpisodes) - Math.abs((b.episodes as number) - sourceEpisodes))[0]
}

//"magical-explorer-sub-espanol-temporada-2" -> "magical explorer s2": the title a slug says, when the page itself isn't available
export const TitleFromSlug = (slug: string): string => slug.replace(/(?:-(?:latino|castellano|sub-espanol))+(?=-temporada-\d+$|$)/i, "").replace(/-temporada-(\d+)$/i, " s$1").replace(/-+/g, " ").trim()
