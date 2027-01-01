//Best-effort cache files: the project folder may be read-only (serverless), so fall back to the OS temp dir and
//never throw because a file couldn't be saved
import fsPromises = require("fs/promises")
import crypto = require("crypto")
import os = require("os")
import path = require("path")

//Added by this fork (hardening): file names are cut to a plain, safe
//file name (no folders, no "..", no odd characters) and files are private to the process' user (0600)
const safeName = (file: unknown): string => {
  const name = path.basename(String(file)).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 100)
  return name || "cache.json"
}
const tmpDir = (): string => path.join(os.tmpdir(), `animes-addon-${typeof process.getuid === "function" ? process.getuid() : "cache"}`)
export const TmpPath = (file: string): string => path.join(tmpDir(), safeName(file))
//the project copy always lives in the working folder (every caller passes "./name.json"): a folder in the argument is ignored
const mainPath = (file: string) => "./" + safeName(file)
const WRITE_OPTIONS = { mode: 0o600 }

async function ensurePrivateDir(filePath: string): Promise<void> {
  const dir = path.dirname(filePath)
  if (dir === "." || dir === "./") return
  await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 })
  await fsPromises.chmod(dir, 0o700).catch(() => {})
}

//Fork (hardening): writes are atomic. The content goes to a temp file in the same folder and is renamed over the old copy,
//so a process that dies mid-write leaves the old copy intact (plus a stray *.tmp that nothing reads) instead of a
//truncated JSON. A .json copy that doesn't parse is moved aside to "<name>.corrupt" (one kept per file) rather than
//silently overwritten or read as if it were empty
const isJsonName = (f: string) => f.endsWith(".json")
const isValidJson = (data: Buffer) => { try { JSON.parse(data.toString("utf8")); return true } catch { return false } }
export const CorruptPath = (f: string): string => f + ".corrupt"
export class CorruptCacheError extends Error { readonly code = "CORRUPT_CACHE" }

//Moves the copy at `f` aside if it exists and is not valid JSON; resolves true when it did
async function setAsideIfCorrupt(f: string): Promise<boolean> {
  if (!isJsonName(f)) return false
  const st = await fsPromises.lstat(f).catch(() => null)
  if (!st || st.isSymbolicLink() || !st.isFile()) return false
  const data = await fsPromises.readFile(f).catch(() => null)
  if (data === null || isValidJson(data)) return false
  await fsPromises.rename(f, CorruptPath(f)).catch(() => {})
  console.error(`\x1b[31mCache file ${f} was corrupt, moved aside to ${CorruptPath(f)}\x1b[39m`)
  return true
}

async function writeAtomic(f: string, content: string | NodeJS.ArrayBufferView): Promise<void> {
  await ensurePrivateDir(f)
  const temp = `${f}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  try {
    await fsPromises.writeFile(temp, content, WRITE_OPTIONS)
    await setAsideIfCorrupt(f)
    await fsPromises.rename(temp, f)
  } catch (err) {
    await fsPromises.unlink(temp).catch(() => {})
    throw err
  }
}

//Resolves true when saved somewhere, false when nowhere was writable
export function WriteCacheFile(file: string, content: string | NodeJS.ArrayBufferView): Promise<boolean> {
  if (process.env.VERCEL) return writeAtomic(TmpPath(file), content).then(() => true).catch(() => false) //./ is read-only on Vercel
  return writeAtomic(mainPath(file), content).then(() => true).catch(() =>
    writeAtomic(TmpPath(file), content).then(() => true).catch(() => false))
}

//Reads the newest of the project copy and the temp copy. A corrupt .json copy is set aside and the other copy is tried;
//when no readable copy is left it rejects with CorruptCacheError (callers then rebuild the list, as for a missing file)
export async function ReadCacheFile(file: string): Promise<Buffer> {
  const stat = (f: string) => fsPromises.lstat(f).then((st) => st.isFile() && !st.isSymbolicLink() ? { f, t: st.mtimeMs } : null).catch(() => null)
  const main = mainPath(file)
  const found = (await Promise.all([stat(main), stat(TmpPath(file))])).filter((x): x is { f: string, t: number } => x !== null).sort((a, b) => b.t - a.t)
  if (!found.length) return fsPromises.readFile(main) //no copy at all: let readFile raise the usual ENOENT
  let corrupt = false
  for (const { f } of found) {
    const data = await fsPromises.readFile(f).catch(() => null)
    if (data === null) continue
    if (!isJsonName(f) || isValidJson(data)) return data
    corrupt = (await setAsideIfCorrupt(f)) || corrupt
  }
  if (corrupt) throw new CorruptCacheError(`Cache file ${safeName(file)} was corrupt (moved aside to *.corrupt)`)
  return fsPromises.readFile(main)
}

//Fork: shared read/update helpers for each provider's On Air cache file (replaces 6 identical copies across routes/*.js)
export async function ReadAiringCache<T>(file: string, fetchWeb: () => Promise<T[]>): Promise<T[]> {
  return ReadCacheFile(file).then((data) => JSON.parse(data.toString("utf8")) as T[]).catch((err) => {
    if (!(process.env.VERCEL && (err as NodeJS.ErrnoException)?.code === "ENOENT")) {
      console.error("\x1b[31mFailed reading titles cache:\x1b[39m " + err)
    }
    return fetchWeb()
  })
}

export function UpdateAiringCache<T>(file: string, label: string, fetchWeb: () => Promise<T[]>): Promise<void> {
  return fetchWeb().then((titles) => {
    if (!Array.isArray(titles) || titles.length === 0) {
      console.error(`\x1b[33mSkipping empty On Air ${label} cache update\x1b[39m`)
      return false
    }
    console.log(`\x1b[36mGot ${titles.length} titles\x1b[39m, saving to cache`)
    return WriteCacheFile(file, JSON.stringify(titles))
  }).then((saved) => {
    if (saved) console.log(`\x1b[32mOn Air ${label} titles "cached" successfully!\x1b[39m`)
  }).catch((err) => { console.error('\x1b[31mFailed "caching" titles:\x1b[39m ' + err) })
}
