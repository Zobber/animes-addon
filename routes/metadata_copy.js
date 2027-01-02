/**
 * Builds the URL and fetch options for a TMDB v3 endpoint.
 * Accepts either TMDB_API_READ_TOKEN or TMDB_API_KEY, and supports both v4 Read Access Tokens
 * (JWT sent via Authorization: Bearer) and v3 32-char hex API Keys (sent via ?api_key=).
 * @param {string} rawUrl
 * @return {{ url: string, options: RequestInit }}
 */
function BuildTMDBRequest(rawUrl) {
  // Vercel has been configured with TMDB_API_KEY more than once; accept either name and either
  // credential format (v4 Bearer token or v3 32-hex API key) so TMDB does not fail with 401.
  const credential = (process.env.TMDB_API_READ_TOKEN || process.env.TMDB_API_KEY || "").trim().replace(/^Bearer\s+/i, "")
  if (!credential) return { url: rawUrl, options: {} }
  if (/^[a-f0-9]{32}$/i.test(credential)) {
    const u = new URL(rawUrl)
    u.searchParams.set("api_key", credential)
    return { url: u.href, options: {} }
  }
  return { url: rawUrl, options: { headers: { "Authorization": `Bearer ${credential}` } } }
}
const TMDB_API_BASE = "https://api.themoviedb.org/3"
const CINEMETA_BASE = "https://v3-cinemeta.strem.io"
const IMDB_ID_RE = /^tt\d{1,10}$/
const RedactSecret = (err) => String(err).replace(/([?&](?:api_key|apikey|access_token|token)=)[^&\s]+/gi, "$1[REDACTED]")

class Metadata {
  /**
   * Metadata constructor
   * @param {string} imdbID 
   * @param {number} tmdbID 
   * @param {string} type 
   * @param {string} title 
   * @param {string} summary 
   * @param {(Date|string)} releaseDate 
   * @param {boolean} adult 
   */
  constructor(imdbID, tmdbID, type, title, summary, releaseDate, adult) {
    this.imdbID = imdbID, this.tmdbID = tmdbID, this.title = title, this.summary = summary, this.adult = adult;
    if (type !== undefined) this.type = type;
    if (releaseDate instanceof Date) { this.releaseDate = releaseDate }
    else if (typeof releaseDate === 'string') { this.releaseDate = new Date(releaseDate) }
  }
  shortPrint() {
    return `${this.title}, a ${(this.type === "tv") ? "series" : this.type} released ${this.releaseDate?.toDateString() || "on an unknown date"}`; //only logged, but it used to throw and discard the metadata
  }
  imdbID;
  tmdbID;
  type;
  title;
  summary;
  releaseDate;
  adult;
  /**
 * Requests metadata from TMDB
 * @param {String} imdbID - IMDB item ID like "tt29623480"
 * @param {String} [lang=undefined] - optional language code for query
 * @returns {Promise<Object>} array of metadata objects or movie items
 */
  static GetTMDBMeta(imdbID, lang = undefined) {
    if (typeof imdbID !== "string" || !IMDB_ID_RE.test(imdbID)) return Promise.reject(new Error("Invalid IMDB ID!"))
    const safeImdb = encodeURIComponent(imdbID)
    const rawURL = (lang === undefined) ?
      `${TMDB_API_BASE}/find/${safeImdb}?external_source=imdb_id` :
      `${TMDB_API_BASE}/find/${safeImdb}?external_source=imdb_id&language=${encodeURIComponent(String(lang))}`;
    const { url: reqURL, options } = BuildTMDBRequest(rawURL)
    return new Promise((resolve, reject) => {
      fetch(reqURL, options).then((resp) => {
        if (resp === undefined) return Promise.reject(new Error("Undefined response!"))
        if ((!resp.ok) || resp.status !== 200) return Promise.reject(new Error(`HTTP error! Status: ${resp.status}`))
        return resp.json()
      }).then((data) => {
        if ((data === undefined)) return reject(new Error("Invalid response!"))
        if (data.movie_results?.length > 0) resolve(Metadata.ParseTMDBMeta(data.movie_results, imdbID))
        else if (data.tv_results?.length > 0) resolve(Metadata.ParseTMDBMeta(data.tv_results, imdbID))
        else reject(new Error("No results found!"))
      }).catch(e => {
        reject(e)
      })
    })
  }
  static GetIMDBIDFromTMDBID(tmdbID, mediaType) {
    const tmdbType = (mediaType === "series" || mediaType === "anime" || mediaType === "tv") ? "tv" : (mediaType === "movie") ? "movie" : undefined
    if (!tmdbType) return Promise.reject(new Error("Unsupported media type"))
    const { url: reqURL, options } = BuildTMDBRequest(`${TMDB_API_BASE}/${tmdbType}/${encodeURIComponent(String(tmdbID))}/external_ids`)
    return new Promise((resolve, reject) => {
      fetch(reqURL, options).then((resp) => {
        if (resp === undefined) return Promise.reject(new Error("Undefined response!"))
        if ((!resp.ok) || resp.status !== 200) return Promise.reject(new Error(`HTTP error! Status: ${resp.status}`))
        return resp.json()
      }).then((data) => {
        if ((data === undefined)) return reject(new Error("Invalid response!"))
        if (typeof data.imdb_id !== "string" || !IMDB_ID_RE.test(data.imdb_id)) return reject(new Error("No IMDB ID found!"))
        resolve(data.imdb_id)
      }).catch(e => {
        reject(e)
      })
    })
  }
  /**
   * Parses TMDB metadata to standardize in this app
   * @param {Array} resultsArray - movie_results array from JSON TMDB response
   * @param {String} imdbID - IMDB item ID
   * @returns {Object} Parsed and standardised metadata
   */
  static ParseTMDBMeta(resultsArray, imdbID) {
    const first_item = resultsArray[0]
    const release_date = first_item.release_date || first_item.first_air_date,
      title = first_item.title || first_item.name
    return new Metadata(imdbID, first_item.id, first_item.media_type, title, first_item.overview, release_date, first_item.adult)
  }
  /**
   * Requests metadata from the Cinemeta Stremio Addon
   * @param {String} imdbID - IMDB item ID like "tt29623480"
   * @param {String} [type=movie] - optional item type for query
   * @returns {Promise<Object>} array of metadata objects or movie items
   */
  static GetCinemetaMeta = function (imdbID, type = "movie") {
    if (typeof imdbID !== "string" || !IMDB_ID_RE.test(imdbID)) return Promise.reject(new Error("Invalid IMDB ID!"))
    const cinemetaType = type === "anime" ? "series" : String(type)
    const reqURL = `${CINEMETA_BASE}/meta/${encodeURIComponent(cinemetaType)}/${encodeURIComponent(imdbID)}.json`
    return new Promise((resolve, reject) => {
      fetch(reqURL).then((resp) => {
        if (resp === undefined) return Promise.reject(new Error("Undefined response!"))
        if ((!resp.ok) || resp.status !== 200) return Promise.reject(new Error(`HTTP error! Status: ${resp.status}`))
        return resp.json()
      }).then((data) => {
        if (data?.meta === undefined) return reject(new Error("Invalid response!"))
        resolve(Metadata.ParseCinemetaMeta(data.meta))
      }).catch(e => {
        reject(e)
      })
    })
  }
  /**
   * Parses Cinemeta metadata to standardize in this app
   * @param {Object} meta - Cinemeta meta object
   * @returns {Object} Parsed and standardised metadata
   */
  static ParseCinemetaMeta(meta) {
    return new Metadata(meta.id, meta.moviedb_id, meta.type, meta.name, meta.description, meta.released || meta.releaseInfo)
  }

  static GetSpecialMeta(imdbID, episode, type="series"){
    if (typeof imdbID !== "string" || !IMDB_ID_RE.test(imdbID)) return Promise.reject(new Error("Invalid IMDB ID!"))
    const reqURL = `${CINEMETA_BASE}/meta/${encodeURIComponent(String(type))}/${encodeURIComponent(imdbID)}.json`
    return fetch(reqURL).then((resp) => {
      if ((!resp.ok) || resp.status !== 200) throw new Error(`HTTP error! Status: ${resp.status}`)
      return resp.json()
    }).then((data) => {
      if (data?.meta?.videos === undefined) throw new Error("Invalid response!")
      const epNum = parseInt(episode)
      const special=data.meta.videos.find((el, _i, _this)=>{
        const parsedID=el.id.split(":")
        return ((el.season===0)&&(el.episode===epNum))||((Number(parsedID[1])===0)&&(Number(parsedID[2])===epNum))//redundant search on keys and ID
      })
      if (!special) throw new Error("Special episode not found")
      return new Metadata(special.id, data.meta.moviedb_id, type, special.title || special.name, special.overview, special.released)
    })
  }

  //Fork: shared TMDB-with-Cinemeta-fallback lookup (replaces 3 identical copies in streams.js, meta.js and catalog.js)
  static GetMediaMeta(imdbID, type) {
    console.log(`\x1b[33mGetting TMDB metadata for IMDB ID:\x1b[39m`, imdbID)
    return Metadata.GetTMDBMeta(imdbID).then((TMDBmeta) => {
      console.log('\x1b[36mGot TMDB metadata:\x1b[39m', TMDBmeta.shortPrint())
      return TMDBmeta
    }).catch((reason) => {
      console.error("\x1b[31mDidn't get TMDB metadata because:\x1b[39m " + RedactSecret(reason) + ", \x1b[33mtrying Cinemeta...\x1b[39m")
      return Metadata.GetCinemetaMeta(imdbID, type).then((Cinemeta) => {
        console.log('\x1b[36mGot Cinemeta metadata:\x1b[39m', Cinemeta.shortPrint())
        return Cinemeta
      })
    })
  }
}

module.exports = Metadata;