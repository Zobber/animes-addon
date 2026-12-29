const HENAOJARA_BASE = "https://ww1.henaojara.net"

const DiskCache = require("../lib/diskCache.js");
const cheerio = require("cheerio");
const streamParser = require("../lib/streamParsing.js");
const { CollectPages } = require("../lib/pagination.js");
require('dotenv').config()//process.env.var

exports.AiringCacheFile = './onairHENAOJARA_titles.json'

const NormalizeType = (type) => (type === "Pelicula" || type === "Película" || type === "Especial" || type === "movie") ? "movie" : "series"
const SafeJsonParse = (raw) => { try { return raw ? JSON.parse(raw) : null } catch { return null } }

exports.GetAiringAnimeFromWeb = async function () {
  //Fork (perf): the airing listing already provides title, type, slug and poster; avoid 130+ per-show requests on cold starts
  return GetOnAir().then((data) => {
    if (!data || data.length < 1) throw Error("Invalid response!")
    return data
  })
}

exports.GetAiringAnime = async function () {
  return DiskCache.ReadAiringCache(exports.AiringCacheFile, () => this.GetAiringAnimeFromWeb())
}

exports.UpdateAiringAnimeFile = function () {
  return DiskCache.UpdateAiringCache(exports.AiringCacheFile, "Henaojara", () => this.GetAiringAnimeFromWeb())
}

exports.SearchHenaojara = async function (query, genreArr = undefined, url = undefined, page = undefined, gottenItems = 0) {
  if (!url && !query && !genreArr) throw Error("No arguments passed to SearchHenaojara()")
  let henaojaraURL = url
  if (!henaojaraURL) {
    const searchURL = new URL(`${HENAOJARA_BASE}/animes`) //URL objects encode each value (e.g. "Love & Lies #1") correctly
    if (query) searchURL.searchParams.set("buscar", query)
    if (genreArr) searchURL.searchParams.set("genero", genreArr.join(","))
    if (page) searchURL.searchParams.set("pag", page)
    henaojaraURL = searchURL.href
  }
    return SearchAnimesBySpecificURL(henaojaraURL).then((data) => {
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
    const videos = data.data.episodes.map((ep) => {
      return {
        id: `henaojara:${slug}:${ep.number}`,
        title: data.data.title + " Ep. " + ep.number,
        season: 1,
        episode: ep.number,
        number: ep.number,
        thumbnail: `${HENAOJARA_BASE}/cdn/img/episodios/${data.data.internalID}-${ep.number}.webp?t=0.1`,//`${HENAOJARA_BASE}/cdn/img/episodios/3988-${ep.number}.webp?t=0.1`,
        available: true
      }
    })
    if (data.data.next_airing_episode !== undefined) {
      videos.push({
        id: `henaojara:${slug}:${epCount + 1}`,
        title: `${data.data.title} Ep. ${epCount + 1}`,
        season: 1,
        episode: epCount + 1,
        number: epCount + 1,
        thumbnail: "https://i.imgur.com/3U6r1nF.jpg",
        released: new Date(data.data.next_airing_episode),
        available: false //next episode is not available yet
      })
    }
    if (videos.length === 1 && epCount === 1) { //If only one ep. probably a movie, remove the "Ep. 1" from the title
      videos[0].title = videos[0].title.replace(" Ep. 1", "")
    }
    const links = [{name:"Henaojara",category:"Open in",url:data.data.url},{name:data.data.title,category:"share",url:data.data.url}]
    if(data.data.related){//Add relation links if they exist
      links.push(
        ...data.data.related.map((r) => {
          return { name: r.title, category: r.relation, url: `stremio:///detail/series/henaojara:${r.slug}` }
        })
      )
    }
    return {
      name: data.data.title, alternative_titles: data.data.alternative_titles, type: (data.data.type === "Pelicula" || data.data.type === "Película" || data.data.type === "Especial") ? "movie" : "series",
      videos, poster: data.data.cover, background: `${HENAOJARA_BASE}/cdn/img/portada/${slug}.webp?t=0.1`, genres: data.data.genres, description: data.data.synopsis.replaceAll(/\\n/g,'\n').replaceAll(/\\"/g,'"'), website: data.data.url, id: `henaojara:${slug}`,
      language: "jpn", links,
      ...(data.data.next_airing_episode !== undefined || (epCount === 1 && videos.length === 1)) && {
        behaviorHints: {
          ...(data.data.next_airing_episode !== undefined && { hasScheduledVideos: true }),
          ...(epCount === 1 && videos.length === 1 && { defaultVideoId: `henaojara:${slug}:1` }),
        }
      }
    }
  })
}
//WIP
exports.GetItemStreams = async function (slug, onlyInternal=true, epNumber = 1) {
  //if we don't get an episode number, use 1, that's how henaojara works
  return GetEpisodeLinks(slug, epNumber).then((data) => {
    if (!data) throw Error('Empty response!')
    return { data }
  }).then((data) => {
    return streamParser.GetStreamLinks("Henaojara", "henaojara", data, onlyInternal)
  })
}

async function GetEpisodeLinks(slug, epNumber = 1) {
  try {
    //dubbed versions are separate entries whose slug ends in -latino or -castellano
    const dubLang = /latino/.test(slug) ? "lat" : /castellano/.test(slug) ? "esp" : undefined
    const episodeData = async () => {
      if (!slug) return null
      const url = epNumber ? `${HENAOJARA_BASE}/ver/${slug}-${epNumber}` : `${HENAOJARA_BASE}/ver/${slug}`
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
      title: $("#l > div > h1").text().replace(/episodio \d+$/i, "").trim(),
      number: Number($("#l > div > h1").text().match(/episodio (\d+)/)?.[1]),
      servers: []
    }

    const serversDIV = $("div.dwn");
    
    const downloadObj = SafeJsonParse(serversDIV.attr("data-dwn"));

    const hex2a = (hex) => { var str = ''; for (var i = 0; i < hex.length; i += 2) str += String.fromCharCode(parseInt(hex.substr(i, 2), 16)); return str;};
    const serverData = async () => {
      const encrypt = $(".opt").attr("data-encrypt")
      if (!encrypt) return null //skip POST when the episode page has no encrypted server token
      return await fetch(`${HENAOJARA_BASE}/hj`, {
        "headers": {
          "accept": "*/*",
          "accept-language": "en,en-US;q=0.9,es-ES;q=0.8,es;q=0.7,fr;q=0.6,no;q=0.5",
          "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
          "priority": "u=1, i",
          "sec-ch-ua": "\"Opera GX\";v=\"125\", \"Not?A_Brand\";v=\"8\", \"Chromium\";v=\"141\"",
          "sec-ch-ua-mobile": "?0",
          "sec-ch-ua-platform": "\"Windows\"",
          "sec-fetch-dest": "empty",
          "sec-fetch-mode": "cors",
          "sec-fetch-site": "same-origin",
          "x-requested-with": "XMLHttpRequest",
          "Referer": `${HENAOJARA_BASE}/ver/${encodeURIComponent(slug)}-${epNumber}`,
        },
        "body": `acc=opt&i=${encodeURIComponent(encrypt)}`,
        "method": "POST"
      }).then((resp) => {
        if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
        if (resp === undefined) throw Error(`Undefined response!`)
        return resp.text()
      }).catch(() => {console.log("Failed to fetch server data"); return null});
    }
    const serverHTML = await serverData();
    const $2 = (serverHTML) ? cheerio.load(serverHTML) : null; //a failed request used to throw and lose the download links too
    
    if ($2) {
      const lis = $2("li");
      lis.each((_, el) => {
        if (!$(el).attr("encrypt")) return
        const s = hex2a($(el).attr("encrypt"));
        if (!URL.canParse(s)) return //skip a broken server instead of losing every stream
        const sURL = new URL(s)
        episodeLinks.servers.push({
          name: streamParser.getServerTitle(sURL.hostname),
          embed: s?.replace("mega.nz/embed#!", "mega.nz/embed/"),
          dub: dubLang !== undefined,
          dubLang
        });
      });
    }
    if (downloadObj) {
      for (const s of downloadObj) {
        if (!URL.canParse(s)) continue
        const sURL = new URL(s)
        episodeLinks.servers.push({
          name: streamParser.getServerTitle(sURL.hostname),
          download: s?.replace("mega.nz/#!", "mega.nz/file/"),
          dub: dubLang !== undefined,
          dubLang
        });
      }
    }

    return episodeLinks;
  } catch (e) {
    console.error("Error on GetEpisodeLinks:", e);
    throw e
  }
}

async function GetAnimeInfo(slug) {
  try {
    const url = `${HENAOJARA_BASE}/anime/${slug}`;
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

    const animeInfo = {
      title: $("#l > div.info > div.info-b > h1").text() || $("#l > div.info > div.info-a > figure > img").attr("alt"),
      alternative_titles: $("#l > div.info > div.info-b > h3").text().split(",").map((s) => s.trim()).filter(Boolean),
      status: $("#l > div.info > div.info-b > span.e").text(),
      //rating: $("div.ic-star-solid > div.text-lead").text(),
      type: $("#l > div.info > div.info-b > ul.dt > li:first-child").text().replace("Tipo: ", ""),
      cover: $("#l > div.info > div.info-a > figure > img").attr("data-src") || `${HENAOJARA_BASE}/cdn/img/anime/${slug}.webp`,
      synopsis: $("#l > div.info > div.info-b > div.tx > p").text(),
      genres: $("#l > div.info > div.info-b > ul.gn > li").map((_, el) => $(el).find("a").text().trim()).get(),
      //next_airing_episode: nextAiringInfo ? JSON.parse(nextAiringInfo)?.[3] : undefined,
      episodes: [],
      internalID: html.match(/data-ai="(\d+)"/)?.[1],
      url
    };
    
    const episodesFind = scripts.map((_, el) => $(el).html()).get().find(script => script?.includes("var eps ="));
    const episodesArray = streamParser.ExtractAssignment(episodesFind, "eps", ["["]); //fork (S-01): linear scan

    const epObj = SafeJsonParse(episodesArray) //shows without episodes yet have no list
    if (Array.isArray(epObj)) {
      for (const ep of epObj) {
        if (animeInfo.episodes instanceof Array) {
          animeInfo.episodes.push({
            number: Number(ep[0]),
            slug: slug + "-" + ep[0],
            url: HENAOJARA_BASE + "/ver/" + slug + "-" + ep[0]
          });
        }
      }
    }

    return animeInfo;
  } catch (error) {
    console.error("Error al obtener la información del anime", slug, error);
    throw error
  }
}
//Adapted from TypeScript from https://github.com/ahmedrangel/animeflv-api/blob/main/server/utils/scrapers/getEpisodeLinks.ts
async function SearchAnimesBySpecificURL(henaojaraURL) {
  try {
    const html = await fetch(henaojaraURL).then((resp) => {
      if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
      if (resp === undefined) throw Error(`Undefined response!`)
      return resp.text()
    })
    const $ = cheerio.load(html);
    const media = [];
    $("#m > section > div > article").each((_, el) => {
      const href = $(el).find("a").attr("href") || $(el).find("h3 > a").attr("href")
      if (!href) return
      media.push({
        title: $(el).find("h3").text() || $(el).find("figure > a > img").attr("alt"),
        cover: $(el).find("figure > a > img").attr("data-src") || $(el).find("figure > a > img").attr("src"),
        slug: href.replace("./anime/", ""),
        type: $(el).find("figure > a > b").text(),
        url: HENAOJARA_BASE + href.replace('.', ''),
      });
    });
    return { media };
  } catch (error) {
    console.error("Error al buscar animes por URL:", error);
    throw error
  }
}

async function GetOnAir() {
  //airing lists span several pages; read cards directly without fetching each series page
  return CollectPages((page) => SearchAnimesBySpecificURL(`${HENAOJARA_BASE}/animes?estado=en-emision&pag=${page}`).then((data) => {
    if (!data || data.media === undefined) throw Error("Invalid response!")
    return data.media.map((anime) => ({
      title: anime.title,
      type: NormalizeType(anime.type),
      slug: anime.slug,
      poster: anime.cover
    }))
  }))
}
