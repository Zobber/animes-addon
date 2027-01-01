//npm run devStart
const app = require("./app")
const fsPromises = require("fs/promises")

const PORT = process.env.PORT || 3000
const HOST = process.env.HOST || "127.0.0.1"
app.listen(PORT, HOST, () => {
  console.log(`\x1b[32manimes-addon is listening on ${HOST}:${PORT}\x1b[39m`)
  if (process.argv.includes('--launch')) {
    const OSC = '\u001B]';
    const BEL = '\u0007';
    const url = `${OSC}8;;stremio://127.0.0.1:${PORT}/manifest.json${BEL}Open this link to install the running addon on the Stremio app${OSC}8;;${BEL}`
    console.log(url)
  } else if (process.argv.includes('--webLaunch')) {
    const url = `http://127.0.0.1:${PORT}/manifest.json`
    console.log('Open the following for a developement web Stremio session:', `https://staging.strem.io#?addonOpen=${encodeURIComponent(url)}`)
  }
  //On Vercel the function would pay this on every cold start: the lists fill on demand there
  if (process.env.VERCEL) return
  //Fork: only the sources the default manifest publishes. Opt-in ones (JKAnime, "sources=jkanime") are not refreshed: their
  //"On Air" list fills on demand for the users who turned them on (see lib/validate.ts OPT_IN_SOURCES)
  const Validate = require('./lib/validate')
  const Providers = require('./lib/providers') //the registry says each source's saved list and how to refresh it
  let imports = Providers.PROVIDER_LIST.filter((p) => Validate.SourceActive(undefined, p.key))
  const REFRESH = 6 * 3600000 //newly airing shows appear within hours
  //When the code is newer than a saved list (a deploy), that list was built by the old code: refresh it right away
  const codeTime = Promise.all(["routes", "lib"].map((dir) => fsPromises.readdir(dir).then((files) =>
    Promise.all(files.map((f) => fsPromises.stat(`${dir}/${f}`).then((st) => st.mtimeMs)))))).then((times) => Math.max(...times.flat()))
  imports.forEach((api) => {
    //After a plain restart, wait until the saved list is due instead of refreshing every source at once (hundreds
    //of requests on each restart)
    Promise.all([fsPromises.stat(api.airingCacheFile), codeTime]).then(([file, code]) =>
      (file.mtimeMs < code) ? 0 : Math.max(0, REFRESH - (Date.now() - file.mtimeMs))).catch(() => 0).then((wait) => {
      setTimeout(() => {
        const run = () => Promise.resolve().then(() => api.refreshAiring()).catch((err) => console.error(`Failed refreshing airing list for ${api.key}:`, err))
        run().finally(() => setInterval(run, REFRESH))
      }, wait)
    })
  })
});
