//Reads a paginated listing (e.g. a site's "airing" pages) until a page is empty or only repeats entries already seen.
//Only reading page 1 used to hide most airing shows: AnimeAV1 lists 66 over 4 pages.
export async function CollectPages<T extends { slug: string }>(getPage: (page: number) => Promise<T[]>, maxPages = 10): Promise<T[]> {
  const all: T[] = [], seen = new Set<string>()
  for (let page = 1; page <= maxPages; page++) {
    const items = await getPage(page).catch((err: unknown) => {
      if (page === 1) throw err
      return [] as T[] //keep what we have if a later page fails
    })
    const fresh = items.filter((i) => !seen.has(i.slug))
    if (fresh.length < 1) break
    fresh.forEach((i) => seen.add(i.slug))
    all.push(...fresh)
  }
  return all
}
