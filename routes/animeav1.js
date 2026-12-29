const ANIMEAV1_BASE = "https://animeav1.com"

const DiskCache = require("../lib/diskCache.js");
const cheerio = require("cheerio");
const streamParser = require("../lib/streamParsing.js");
const { CollectPages } = require("../lib/pagination.js");
require('dotenv').config()//process.env.var

exports.AiringCacheFile = './onairAV1_titles.json'

const NormalizeType = (type) => (type === "Pelicula" || type === "Película" || type === "Especial" || type === "movie") ? "movie" : "series"

exports.GetAiringAnimeFromWeb = async function () {
  //Fork (perf): the airing listing already provides title, type, slug, poster and synopsis; avoid N+1 per-show requests
  return GetOnAir().then((data) => {
    if (!data || data.length < 1) throw Error("Invalid response!")
    return data
  })
}

exports.GetAiringAnime = async function () {
  return DiskCache.ReadAiringCache(exports.AiringCacheFile, () => this.GetAiringAnimeFromWeb())
}

exports.UpdateAiringAnimeFile = function () {
  return DiskCache.UpdateAiringCache(exports.AiringCacheFile, "AV1", () => this.GetAiringAnimeFromWeb())
}

exports.SearchAnimeAV1 = async function (query, type = undefined, genreArr = undefined, url = undefined, page = undefined, gottenItems = 0) {
  if (!url && !query && !genreArr) throw Error("No arguments passed to SearchAnimeAV1()")
  //https://animeav1.com/catalogo?search=one-piece&category=tv-anime&genre=accion&page=2
  let animeAV1URL = url
  if (!animeAV1URL) {
    const searchURL = new URL(`${ANIMEAV1_BASE}/catalogo`) //URL objects encode each value (e.g. "Love & Lies #1") correctly
    if (query) searchURL.searchParams.set("search", query)
    if (type) for (const category of (type === "movie") ? ["pelicula"] : ["tv-anime", "ova", "especial"]) searchURL.searchParams.append("category", category)
    for (const genre of genreArr || []) searchURL.searchParams.append("genre", genre)
    if (page) searchURL.searchParams.set("page", page)
    animeAV1URL = searchURL.href
  }
  return SearchAnimesBySpecificURL(animeAV1URL).then((data) => {
    if (!data) throw Error("Invalid response!")
    return { data }
  }).then((data) => {
    if (data?.data?.media === undefined) throw Error("Invalid response!")
    if (data.data.media.length < 1) throw Error("No search results!")
    return data.data.media.slice(gottenItems).map((anime) => {
      return {
        title: anime.title, type: (anime.type === "Pelicula" || anime.type === "Película" || anime.type === "Especial" || anime.type === "movie") ? "movie" : "series",
        slug: anime.slug, poster: anime.cover, overview: anime.synopsis, genres: genreArr
      }
    })
  })
}

exports.GetAnimeBySlug = async function (slug) {
  return GetAnimeInfo(slug).then((data) => {
    if (!data) throw Error("Invalid response!")
    return { data }
  }).then((data) => {
    if (data?.data === undefined) throw Error("Invalid response!")
    //return first result
    const epCount = data.data.episodes.length
    const imgPattern = /\/(\d+).jpg$/g
    const matches = imgPattern.exec(data.data.cover) || [] //covers without a numeric file name just get no thumbnails
    const videos = data.data.episodes.map((ep) => {
      return {
        id: `animeav1:${slug}:${ep.number}`,
        title: data.data.title + " Ep. " + ep.number,
        season: 1,
        episode: ep.number,
        number: ep.number,
        thumbnail: (matches[1]) ? `https://cdn.animeav1.com/screenshots/${matches[1]}/${ep.number}.jpg` : undefined,//`https://cdn.animeflv.net/screenshots/${matches[1]}/${ep.number}/th_3.jpg`,
        available: true
      }
    })
    if (data.data.next_airing_episode !== undefined) {
      videos.push({
        id: `animeav1:${slug}:${epCount + 1}`,
        title: `${data.data.title} Ep. ${epCount + 1}`,
        season: 1,
        episode: epCount + 1,
        number: epCount + 1,
        thumbnail: "https://imgur.com/3U6r1nF.jpg",
        released: new Date(data.data.next_airing_episode),
        available: false //next episode is not available yet
      })
    }
    if (videos.length === 1 && epCount === 1) { //If only one ep. probably a movie, remove the "Ep. 1" from the title
      videos[0].title = videos[0].title.replace(" Ep. 1", "")
    }
    const links = [{name:"AnimeAV1",category:"Open in",url:data.data.url},{name:data.data.title,category:"share",url:data.data.url}]
    if(data.data.related){//Add relation links if they exist
      links.push(
        ...data.data.related.map((r) => {
          return { name: r.title, category: r.relation, url: `stremio:///detail/series/animeav1:${r.slug}` }
        })
      )
    }
    return {
      name: data.data.title, alternative_titles: data.data.alternative_titles, type: (data.data.type === "Pelicula" || data.data.type === "Película" || data.data.type === "Especial") ? "movie" : "series",
      videos, poster: data.data.cover, background: (matches[1]) ? `https://cdn.animeav1.com/thumbnails/${matches[1]}.jpg` : data.data.cover, genres: data.data.genres, description: data.data.synopsis.replaceAll(/\\n/g,'\n').replaceAll(/\\"/g,'"'), website: data.data.url, id: `animeav1:${slug}`,
      language: "jpn", links,
      runtime: data.data.runtime,
      ...(data.data.startDate) && { released: data.data.startDate, releaseInfo: ReleaseInfo(data.data.startDate, data.data.endDate) },
      ...(data.data.trailers) && { trailers: [ {source: data.data.trailers, type: "Trailer"} ] },
      ...(data.data.next_airing_episode !== undefined || (epCount === 1 && videos.length === 1)) && {
        behaviorHints: {
          ...(data.data.next_airing_episode !== undefined && { hasScheduledVideos: true }),
          ...(epCount === 1 && videos.length === 1 && { defaultVideoId: `animeav1:${slug}:1` }),
        }
      }
    }
  })
}
//WIP
exports.GetItemStreams = async function (slug, onlyInternal=true, epNumber = 1) {
  //if we don't get an episode number, use 1, that's how animeAV1 works
  return GetEpisodeLinks(slug, epNumber).then((data) => {
    if (!data) throw Error('Empty response!')
    return { data }
  }).then((data) => {
    return streamParser.GetStreamLinks("AnimeAV1", "animeAV1", data, onlyInternal)
  })
}

//"2020-2021", "2020" if it started and ended the same year, or "2020-" if it's still airing
function ReleaseInfo(startDate, endDate) {
  const start = startDate.getFullYear(), end = endDate?.getFullYear()
  return (start === end) ? `${start}` : `${start}-${end ?? ""}`
}

async function GetEpisodeLinks(slug, epNumber = 1) {
  try {
    const episodeData = async () => {
      if (!slug) return null
      const url = epNumber ? `${ANIMEAV1_BASE}/media/${slug}/${epNumber}` : `${ANIMEAV1_BASE}/media/${slug}`
      const resp = await fetch(url)
      if (resp === undefined) throw Error(`Undefined response!`)
      if (resp.status === 404) return null
      if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
      return resp.text()
    }

    const html = await episodeData(); //fetch the page once
    if (!html) return null;

    const $ = cheerio.load(html);

    const episodeLinks = {
      title: $("body > div > div.container > main > article > div > div > header > div > div > a").text(),
      number: (["Película", "Especial"].includes($("body > div > div.container > main > article > div > div > header > div.flex > span").first().text().trim())) ? undefined : Number($("main h1").text().replace("Episodio ", "")),
      servers: []
    }

    const scripts = $("script");
    const metadataJSON = scripts.map((_, el) => $(el).html()).get().find(script => script?.includes("kit.start(app, element, {"));
    
    const serversObj = ServerList(metadataJSON, "embeds", "SUB");
    const downloadObj = ServerList(metadataJSON, "downloads", "SUB");
    const serversObjDUB = ServerList(metadataJSON, "embeds", "DUB");
    const downloadObjDUB = ServerList(metadataJSON, "downloads", "DUB");
    let servers = [];
    if (serversObj) {
      servers = serversObj.split("},")?.map(s => {
        return {
          title: s.match(/server:\s?"(.*?)"/)?.[1],
          code: s.match(/url:\s?"(.*?)"/)?.[1]
        }
      });
    }
    if (downloadObj) {
      servers = servers.concat(downloadObj.split("},")?.map(s => {
        return {
          title: s.match(/server:\s?"(.*?)"/)?.[1],
          url: s.match(/url:\s?"(.*?)"/)?.[1]
        }
      }));
    }
    if (serversObjDUB) {
      servers = servers.concat(serversObjDUB.split("},")?.map(s => {
        return {
          title: s.match(/server:\s?"(.*?)"/)?.[1],
          code: s.match(/url:\s?"(.*?)"/)?.[1],
          dub: true,
          dubLang: "lat"
        }
      }));
    }
    if (downloadObjDUB) {
      servers = servers.concat(downloadObjDUB.split("},")?.map(s => {
        return {
          title: s.match(/server:\s?"(.*?)"/)?.[1],
          url: s.match(/url:\s?"(.*?)"/)?.[1],
          dub: true,
          dubLang: "lat"
        }
      }));
    }

    for (const s of servers) {
      episodeLinks.servers.push({
        name: s?.title,
        download: s?.url?.replace("mega.nz/#!", "mega.nz/file/"),
        embed: s?.code?.replace("mega.nz/embed#!", "mega.nz/embed/"),
        dub: s?.dub || false,
        dubLang: s?.dubLang
      });
    }
    return episodeLinks;
  } catch (e) {
    console.error("Error on GetEpisodeLinks:", e);
    throw e
  }
}

async function GetAnimeInfo(slug) {
  try {
    const url = `${ANIMEAV1_BASE}/media/${slug}`;
    const html = await fetch(url).then((resp) => {
      if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
      if (resp === undefined) throw Error(`Undefined response!`)
      return resp.text()
    })
    if (!html) return null;

    const $ = cheerio.load(html);
    //WIP
    const scripts = $("script");
    // const nextAiringFind = scripts.map((_, el) => $(el).html()).get().find(script => script?.includes("var anime_info ="));
    // const nextAiringInfo = nextAiringFind?.match(/anime_info = (\[.*\])/)?.[1];

    const metadataJSON = scripts.map((_, el) => $(el).html()).get().find(script => script?.includes("kit.start(app, element, {"));
    //Fork (S-01): linear extraction on bounded input instead of quadratic regexes on raw 10 MB scripts
    const metadataObj = streamParser.ExtractAssignment(metadataJSON, "data", ["["], ":");
    const categoryObj = streamParser.ExtractAssignment(metadataObj, "category", ["{"], ":");
    const genresObj = streamParser.ExtractAssignment(metadataObj, "genres", ["["], ":");
    const runtimeVal = metadataObj?.match(/\bruntime:\s?(\d+),/)?.[1];
    const trailerVal = streamParser.ExtractQuotedField(metadataObj, "trailer");

    const animeInfo = {
      title: streamParser.ExtractQuotedField(metadataObj, "title") || $("body main > article > div > div > header > div > h1").text(),
      alternative_titles: [],
      status: streamParser.ExtractQuotedField(metadataObj, "status") || $("body main > article > div > div > header > div > span:last-child").text(),
      rating: metadataObj?.match(/\bscore:\s?(\d{0,2}\.\d{0,2}),/)?.[1] || $("div.ic-star-solid > div.text-lead").text(),
      type: streamParser.ExtractQuotedField(categoryObj, "name") || $("body main > article > div > div > header > div > span:first-child").text(),
      cover: $("body main > article > div > div > figure > img").attr("src"),
      synopsis: streamParser.ExtractQuotedField(metadataObj, "synopsis") || $("body main > article > div > div > div.entry > p").text(),
      genres: genresObj ? [...genresObj.matchAll(/name:\s?"([^"\n]+)"/g)].map((el) => el[1].trim()) : $("body main > article > div > div > header > div > a")
        .map((_, el) => $(el).text().trim())
        .get(),
      episodes: [],
      url,
      ...(runtimeVal) && { runtime: `${runtimeVal}m` },
      ...(trailerVal) && { trailers: trailerVal }
    };
    
    if (metadataObj?.includes("episodesCount")){
      const episodesCount = Math.min(Math.max(0, Number(metadataObj?.match(/\bepisodesCount:\s?(\d+),/)?.[1]) || 0), 5000);
      for (let i = 1; i <= episodesCount; i++) {
        if (animeInfo.episodes instanceof Array) {
          animeInfo.episodes.push({
            number: i,
            slug: slug + "-" + i,
            url: ANIMEAV1_BASE + "/media/" + slug + "/" + i
          });
        }
      }
    }
    // Alternative titles
    const akaObj = streamParser.ExtractAssignment(metadataObj, "aka", ["{"], ":");
    if (akaObj){
      try {
        const alt_titls = JSON.parse(akaObj);
        for (const value of Object.values(alt_titls)) {
          animeInfo.alternative_titles.push(value);
        }
      } catch (error) {}
    } else {
      $("body main > article > div > div > header > div > h2").each((_, el) => {
        animeInfo.alternative_titles.push($(el).text());
      });
    }

    // Relacionados
    const relatedEls = $("body > div > div.container > main > section:nth-child(2) > div > div.gradient-cut > div > div");
    const relatedAnimes = [];
    relatedEls.each((_, el) => {
      const link = $(el).find("a");
      const href = link.attr("href");
      const title = $(el).find("h3").text().trim();
      const relation = $(el).find("h3 + span").text().trim();
      if (href && title) {
        const slug = href.match(/\/media\/([^/]+)/)?.[1] || href;
        relatedAnimes.push({
          title,
          relation,
          slug,
          url: `${ANIMEAV1_BASE}${href}`
        });
      }
    });

    // Asigna la propiedad si hay elementos
    if (relatedAnimes.length > 0) {
      animeInfo.related = relatedAnimes;
    }

    // Dates
    const startRaw = streamParser.ExtractQuotedField(metadataObj, "startDate");
    const endRaw = streamParser.ExtractQuotedField(metadataObj, "endDate");
    if (startRaw) {
      const startDate = Date.parse(startRaw);
      if (!isNaN(startDate)) animeInfo.startDate = new Date(startDate);
    }
    if (endRaw) {
      const endDate = Date.parse(endRaw);
      if (!isNaN(endDate)) animeInfo.endDate = new Date(endDate);
    }

    return animeInfo;
  } catch (error) {
    console.error("Error al obtener la información del anime", slug, error);
    throw error
  }
}
//Adapted from TypeScript from https://github.com/ahmedrangel/animeflv-api/blob/main/server/utils/scrapers/getEpisodeLinks.ts
async function SearchAnimesBySpecificURL(animeAV1URL) {
  try {
    const html = await fetch(animeAV1URL).then((resp) => {
      if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
      if (resp === undefined) throw Error(`Undefined response!`)
      return resp.text()
    })
    const $ = cheerio.load(html);
    const media = [];
    $("body > div > div.container > main > section > div > article").each((_, el) => {
      const href = $(el).find("a").attr("href")
      if (!href) return
      media.push({
        title: $(el).find("header > h3").text(),
        cover: $(el).find("div > figure > img").attr("src"),
        synopsis: $(el).find("div > div > div > p").eq(1).text(),
        slug: href.replace("/media/", ""),
        type: $(el).find("div > figure + div > div").text(),
        url: ANIMEAV1_BASE + href
      });
    });
    return { media };
  } catch (error) {
    console.error("Error al buscar animes por URL:", error);
    throw error
  }
}

async function GetOnAir() {
  //airing lists span several pages (AnimeAV1: 66 shows over 4); only the first one used to be read
  return CollectPages((page) => SearchAnimesBySpecificURL(`${ANIMEAV1_BASE}/catalogo?status=emision&page=${page}`).then((data) => {
    if (!data || data.media === undefined) throw Error("Invalid response!")
    return data.media.map((anime) => ({
      title: anime.title,
      type: NormalizeType(anime.type),
      slug: anime.slug,
      poster: anime.cover,
      ...(anime.synopsis) && { overview: anime.synopsis }
    }))
  }))
}

/**
 * One server array from the page's script, e.g. ServerList(script, "embeds", "DUB") from
 * `embeds:{DUB:[...],SUB:[...]},downloads:{SUB:[...]}`. The language is only looked up inside its own block:
 * a lazy `embeds:.*?DUB:` crossed into the downloads block when an episode had no dubbed embeds.
 */
function ServerList(script, block, lang) {
  const blockObj = streamParser.ExtractAssignment(script, block, ["{"], ":")
  if (!blockObj) return undefined
  return streamParser.ExtractAssignment(blockObj, lang, ["["], ":")
}
exports.ServerList = ServerList
