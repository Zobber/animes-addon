const ID_RELATIONS_API_BASE = "https://relations.yuna.moe/api/v2"
const ANI_ZIP_API_BASE = "https://api.ani.zip/mappings"
const ANILIST_API_BASE = "https://graphql.anilist.co"
const KITSU_API_BASE = "https://kitsu.app/api/edge"

//One api.ani.zip call has every ID we need for a show: IMDB (for its metadata) and AniList (for its romaji title).
//Callers that need both share the same promise, so it's only requested once
exports.GetAniZipMappings = async function (IDType, ID) {
  //Fork (audit B1): encoded, so an id can never add parameters to the query ("1&include=x")
  return fetch(`${ANI_ZIP_API_BASE}?${encodeURIComponent(IDType)}_id=${encodeURIComponent(ID)}`).then((resp) => {
    if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
    return resp.json()
  }).then((data) => {
    if (!data?.mappings) throw Error("Invalid response!")
    return data.mappings
  })
}

const IMDB_ID_RE = /^tt\d{1,10}$/

exports.GetIMDBIDFromANIMEID = async function (IDType, ID, mappings = exports.GetAniZipMappings(IDType, ID)) {
  return mappings.then((m) => (typeof m.imdb_id === "string" && IMDB_ID_RE.test(m.imdb_id)) ? m.imdb_id : Promise.reject(Error("No IMDB ID"))).catch(() => GetIMDBFromYunaMoe(IDType, ID))
}

async function GetIMDBFromYunaMoe(IDType, ID){
  const reqURL = `${ID_RELATIONS_API_BASE}/ids?source=${encodeURIComponent((IDType === 'mal') ? 'myanimelist' : IDType)}&id=${encodeURIComponent(ID)}&include=imdb`
  return fetch(reqURL).then((resp) => {
    if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
    if (resp === undefined) throw Error(`Undefined response!`)
    return resp.json()
  }).then((data) => {
    if (data === undefined) throw Error("Invalid response!")
    //return first result (validated to prevent upstream path injection into Cinemeta/TMDB URLs)
    return (typeof data.imdb === "string" && IMDB_ID_RE.test(data.imdb)) ? data.imdb : null
  })
}

//Sites list anime by their romaji title. TMDB's original title is the Japanese one (e.g. 田中くんはいつもけだるげ) and
//Cinemeta's is the English one, so it comes from AniList, or from Kitsu when AniList fails (its API answered 403
//"temporarily disabled due to severe stability issues" in October 2026). ani.zip's mappings have both IDs
exports.GetRomajiTitle = async function (IDType, ID, mappings = exports.GetAniZipMappings(IDType, ID)) {
  const m = await mappings
  return GetAniListRomaji(m.anilist_id).catch((err) => {
    console.error('\x1b[31mNo AniList romaji title, trying Kitsu:\x1b[39m ' + err)
    return GetKitsuRomaji(m.kitsu_id)
  })
}

const ANILIST_BLOCK_MS = 10 * 60 * 1000
let anilistBlockedUntil = 0

async function GetAniListRomaji(anilistID) {
  if (!anilistID) throw Error("No AniList ID!")
  if (Date.now() < anilistBlockedUntil) throw Error("AniList paused (recent 403)")
  return fetch(ANILIST_API_BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({ query: "query($id:Int){Media(id:$id){title{romaji}}}", variables: { id: anilistID } })
  }).then((resp) => {
    if (resp.status === 403) anilistBlockedUntil = Date.now() + ANILIST_BLOCK_MS
    if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
    return resp.json()
  }).then((data) => {
    const romaji = data?.data?.Media?.title?.romaji
    if (!romaji) throw Error("No romaji title!")
    return romaji
  })
}

//Kitsu's en_jp title is the romaji one ("Shingeki no Kyojin"); its canonicalTitle can be the English one
async function GetKitsuRomaji(kitsuID) {
  if (!/^\d+$/.test(String(kitsuID ?? ""))) throw Error("Invalid Kitsu ID!")
  return fetch(`${KITSU_API_BASE}/anime/${encodeURIComponent(String(kitsuID))}`, { headers: { "Accept": "application/vnd.api+json" } }).then((resp) => {
    if ((!resp.ok) || resp.status !== 200) throw Error(`HTTP error! Status: ${resp.status}`)
    return resp.json()
  }).then((data) => {
    const romaji = data?.data?.attributes?.titles?.en_jp
    if (!romaji) throw Error("No Kitsu romaji title!")
    return romaji
  })
}
