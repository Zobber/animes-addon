const TIOANIME_BASE = "https://tioanime.com"

const DiskCache = require("../lib/diskCache.js");
const cheerio = require("cheerio");
const streamParser = require("../lib/streamParsing.js");
const { CollectPages } = require("../lib/pagination.js");
require('dotenv').config()//process.env.var

exports.AiringCacheFile = './onair_titlesTIO.json'

const SafeJsonParse = (raw) => { try { return raw ? JSON.parse(raw) : null } catch { return null } }

exports.GetAiringAnimeFromWeb = async function () {
  //Fork (perf): the airing directory already provides title, slug and poster; avoid 70+ per-show requests on cold starts
  return GetOnAir().then((data) => {
    if (!data || data.length < 1) throw Error("Invalid response!")
    return data
  })
}

exports.GetAiringAnime = async function () {
  return DiskCache.ReadAiringCache(exports.AiringCacheFile, () => this.GetAiringAnimeFromWeb())
}

exports.UpdateAiringAnimeFile = function () {
  return DiskCache.UpdateAiringCache(exports.AiringCacheFile, "TioAnime", () => this.GetAiringAnimeFromWeb())
}
//TODO
exports.SearchTioAnime = async function (query, type = undefined, genreArr = undefined, url = undefined, page = undefined, gottenItems = 0) {
  if (!url && !query && !genreArr) throw Error("No arguments passed to SearchTioAnime()")
  let tioanimeURL = url
  if (!tioanimeURL) {
    const searchURL = new URL(`${TIOANIME_BASE}/directorio`) //URL objects encode each value (e.g. "Love & Lies #1") correctly
    if (query) searchURL.searchParams.set("q", query)
    if (type) for (const t of (type === "movie") ? ["1"] : ["0", "2", "3"]) searchURL.searchParams.append("type[]", t)
    for (const genre of genreArr || []) searchURL.searchParams.append("genero[]", genre)
    if (page) searchURL.searchParams.set("p", page)
    //this search requires the year, sorting order and status (only one of them), otherwise it returns empty
    searchURL.searchParams.set("year", `1950,${new Date().getFullYear() + 1}`)
    searchURL.searchParams.set("status", "2")
    searchURL.searchParams.set("sort", "recent")
    tioanimeURL = searchURL.href
  }
  return SearchAnimesBySpecificURL(tioanimeURL, type === "movie" ? "movie" : undefined).then((data) => {
    if (!data) throw Error("Invalid response!")
    return { data }
  })
  /*})*/.then((data) => {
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
//TODO
exports.GetAnimeBySlug = async function (slug) {
  return GetAnimeInfo(slug).then((data) => {
    if (!data) throw Error("Invalid response!")
    return { data }
  })
  /*})*/.then((data) => {
    if (data?.data === undefined) throw Error("Invalid response!")
    //return first result
    const epCount = data.data.episodes.length
    const imgPattern = /\/(\d+).jpg$/g
    const matches = imgPattern.exec(data.data.cover) || [] //covers without a numeric file name just get no thumbnails
    const videos = data.data.episodes.map((ep) => {
      return {
        id: `tioanime:${slug}:${ep.number}`,
        title: data.data.title + " Ep. " + ep.number,
        season: 1,
        episode: ep.number,
        number: ep.number,
        thumbnail: (matches[1]) ? `${TIOANIME_BASE}/uploads/thumbs/${matches[1]}.jpg` : undefined,
        available: true
      }
    })
    //Fork (audit): the upcoming episode follows the HIGHEST listed number, not the count (a list with gaps, [1,2,3,5], made the count's id
    //collide with a real episode), and it is published only with a date that parsed: an unreadable "Proximo episodio" text gave `released: null`
    const nextDate = new Date(data.data.next_airing_episode)
    const hasNext = data.data.next_airing_episode !== undefined && !Number.isNaN(nextDate.getTime())
    if (hasNext) {
      const nextNumber = Math.max(0, ...data.data.episodes.map((ep) => Number(ep.number)).filter(Number.isFinite)) + 1
      videos.push({
        id: `tioanime:${slug}:${nextNumber}`,
        title: `${data.data.title} Ep. ${nextNumber}`,
        season: 1,
        episode: nextNumber,
        number: nextNumber,
        thumbnail: 'https://imgur.com/3U6r1nF.jpg',
        released: nextDate,
        available: false //next episode is not available yet
      })
    }
    if (videos.length === 1 && epCount === 1) { //If only one ep. probably a movie, remove the "Ep. 1" from the title
      videos[0].title = videos[0].title.replace(" Ep. 1", "")
    }
    const links = [{name:"TioAnime",category:"Open in",url:data.data.url},{name:data.data.title,category:"share",url:data.data.url}]
    if(data.data.related){//Add relation links if they exist
      links.push(
        ...data.data.related.map((r) => {
          return { name: r.title, category: r.relation, url: `stremio:///detail/series/tioanime:${r.slug}` }
        })
      )
    }
    return {
      name: data.data.title, alternative_titles: data.data.alternative_titles, type: (/pel[ií]cula/i.test(data.data.type)) ? "movie" : "series", //the page says "TV", "OVA", "Especial" or "Película"
      videos, poster: data.data.cover, background: (matches[1]) ? `${TIOANIME_BASE}/uploads/animes/thumbs/${matches[1]}.jpg` : data.data.cover, genres: data.data.genres, description: data.data.synopsis, website: data.data.url, id: `tioanime:${slug}`,
      language: "jpn", links,
      ...(data.data.year) && { releaseInfo: data.data.year },
      ...(hasNext || (epCount === 1 && videos.length === 1)) && {
        behaviorHints: {
          ...(hasNext && { hasScheduledVideos: true }),
          ...(epCount === 1 && videos.length === 1 && { defaultVideoId: `tioanime:${slug}:1` }),
        }
      }
    }
  })
}
//TODO
exports.GetItemStreams = async function (slug, onlyInternal=true, epNumber = 1) {
  //if we don't get an episode number, use 1, that's how tioanime works
  return GetEpisodeLinks(slug, epNumber).then((data) => {
    if (!data) throw Error('Empty response!')
    return { data }
  }).then((data) => {
    return streamParser.GetStreamLinks("TioAnime", "tioanime", data, onlyInternal)
  })
}
//Adapted from TypeScript from https://github.com/ahmedrangel/animeflv-api/blob/main/server/utils/scrapers/getEpisodeLinks.ts
async function GetEpisodeLinks(slug, epNumber = 1) {
  try {
    const episodeData = async () => {
      if (!slug) return null
      const url = epNumber ? `${TIOANIME_BASE}/ver/${slug}-${epNumber}` : `${TIOANIME_BASE}/ver/${slug}`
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
      title: $("#tioanime > div > div > aside > h1").text().replace(/\d+$/, "").trim(), //remove ep. number if present
      number: Number($("#tioanime > div > div > aside > h1").text().match(/\d+$/)?.[0]),
      servers: []
    }

    const scripts = $("script");
    const serversFind = scripts.map((_, el) => $(el).html()).get().find(script => script?.includes("var videos ="));
    const serversObj = streamParser.ExtractAssignment(serversFind, "var videos", ["["]); //fork (S-01): linear scan
    const servers = SafeJsonParse(serversObj);
    if (Array.isArray(servers)) {
      for (const s of servers) {
        episodeLinks.servers.push({
          name: s?.[0],
          embed: s?.[1]?.replace("mega.nz/embed#!", "mega.nz/embed/"),
          dub: false
        });
      }
    }
    return episodeLinks;
  } catch (e) {
    console.error("Error on GetEpisodeLinks:", e);
    throw e
  }
}
//Adapted from TypeScript from https://github.com/ahmedrangel/animeflv-api/blob/main/server/utils/scrapers/getEpisodeLinks.ts
async function GetAnimeInfo(slug) {
  try {
    const url = `${TIOANIME_BASE}/anime/${slug}`;
    const html = await fetch(url).then((resp) => {
      if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
      if (resp === undefined) throw Error(`Undefined response!`)
      return resp.text()
    })
    if (!html) return null;

    const $ = cheerio.load(html);

    const scripts = $("script");
    const nextAiringInfo = streamParser.LimitParseInput(html).match(/Proximo episodio: <span>([^<]{1,64})<\/span>/)?.[1];
    const coverSrc = $("#tioanime > article > div > div > aside > div > figure > img").attr("src");

    const animeInfo = {
      title: $("#tioanime > article > div > div > aside > h1.title").text(),
      alternative_titles: [],
      status: $("#tioanime > article > div > div > aside > div > a.status").text(),
      rating: $("#score").text(),
      type: $("#tioanime > article > div > div > aside > div.meta > span.anime-type-peli").text(),
      cover: coverSrc ? TIOANIME_BASE + coverSrc : undefined,
      synopsis: $("#tioanime > article > div > div > aside > p.sinopsis").text(),
      genres: $("#tioanime > article > div > div > aside > p.genres > span")
        .map((_, el) => $(el).find("a").text().trim())
        .get(),
      next_airing_episode: nextAiringInfo ? Date.parse(nextAiringInfo) : undefined,
      episodes: [],
      url
    };

    const episodesFind = scripts.map((_, el) => $(el).html()).get().find(script => script?.includes("var episodes ="));
    const episodesArray = streamParser.ExtractAssignment(episodesFind, "episodes", ["["]); //fork (S-01): linear scan
    
    const epObj = SafeJsonParse(episodesArray)
    if (Array.isArray(epObj)) {
      for (const ep of epObj) {
        if (animeInfo.episodes instanceof Array) {
          animeInfo.episodes.push({
            number: ep,
            slug: slug + "-" + ep,
            url: TIOANIME_BASE + "/ver/" + slug + "-" + ep
          });
        }
      }
    }

    // $("body > div.Wrapper > div > div > div.Ficha.fchlt > div.Container > div:nth-child(3) > span").each((i, el) => {
    //   animeInfo.alternative_titles.push($(el).text());
    // });

    // Relacionados
    const relatedEls = $("#tioanime > div > div > aside > div > section > ul > li");
    const relatedAnimes = [];
    relatedEls.each((_, el) => {
      const link = $(el).find("a");
      const href = link.attr("href");
      const title = $(el).find("h3.title").text().trim();
      const relation = "Cronología"; //$(el).find("article > div.thumb > span.anime-type-peli").text().trim();
      if (href && title) {
        const slug = href.match(/\/anime\/([^/]+)/)?.[1] || href;
        relatedAnimes.push({
          title,
          relation,
          slug,
          url: `${TIOANIME_BASE}${href}`
        });
      }
    });

    // Asigna la propiedad si hay elementos
    if (relatedAnimes.length > 0) {
      animeInfo.related = relatedAnimes;
    }

    animeInfo.year = $("#tioanime > article > div > div > aside > div.meta > span.year").text().trim();

    return animeInfo;
  } catch (error) {
    console.error("Error al obtener la información del anime", slug, error);
    throw error
  }
}
//Adapted from TypeScript from https://github.com/ahmedrangel/animeflv-api/blob/main/server/utils/scrapers/getEpisodeLinks.ts
async function SearchAnimesBySpecificURL(tioanimeURL, defaultType) {
  try {
    const html = await fetch(tioanimeURL).then((resp) => {
      if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
      if (resp === undefined) throw Error(`Undefined response!`)
      return resp.text()
    })
    const $ = cheerio.load(html);
    const media = [];
    $("main > ul > li").each((_, el) => {
      const href = $(el).find("a").attr("href")
      if (!href) return
      const imgSrc = $(el).find("img").attr("src")
      media.push({
        title: $(el).find("h3").text(),
        cover: imgSrc ? `${TIOANIME_BASE}${imgSrc}` : undefined,
        slug: href.replace("/anime/", ""),
        url: TIOANIME_BASE + href,
        ...(defaultType ? { type: defaultType } : {})
      });
    });
    return { media };
  } catch (error) {
    console.error("Error al buscar animes por URL:", error);
    throw error
  }
}
//Adapted from TypeScript from https://github.com/ahmedrangel/animeflv-api/blob/main/server/utils/scrapers/getEpisodeLinks.ts
async function GetOnAir() {
  //the home page only shows the shows with the latest episodes (12); the airing directory lists every one (70+)
  return CollectPages((page) => SearchAnimesBySpecificURL(`${TIOANIME_BASE}/directorio?status=1&p=${page}`).then((data) => {
    if (!data || data.media === undefined) throw Error("Invalid response!")
    return data.media.map(({ title, slug, cover }) => ({ title, type: "series", slug, poster: cover }))
  }))
}
