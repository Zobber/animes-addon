//Added by this fork (hardening).
//Wrapper around the `unpacker` package (P.A.C.K.E.R decoder) used for scripts we download from video hosts.
//
//The package never runs the code it decodes (no eval / Function / vm: it is a regex plus a symbol-table lookup), so
//a malicious script can't execute anything here. What it can do is hang the process: the package's regexes
//backtrack badly when `}('` shows up many times (measured: 20 KB took 1.9 s and 60 KB took 18 s, blocking the whole
//server). A real packed script has that sequence once, so the wrapper refuses anything that doesn't look like one.
//Same interface as the package (detect/unpack): callers only change the require.
//
//Batch F: `unpack` no longer calls the package. Its argument regexes can still backtrack on one marker, and its
//decoding has no bound on the output: 32 768 references to a 60 KB symbol fit in 123 KB of input and expand to ~2 GB,
//synchronously. The decoder below gives the same result for real scripts (tools/prueba-unpack.mjs compares them) with a
//linear argument scan and a budget checked inside the decoding loop: words decoded, output size and wall-clock time.
//Exhausting it throws UnpackBudgetError, which the extractors already catch (they move on to the next script)

//Fork: P.A.C.K.E.R. detection is a single prefix check (identical to unpacker@1.0.1's detect); removing the
//runtime require lets `unpacker` live in devDependencies (reference comparator in tools/prueba-unpack.mjs only).
const MAX_SOURCE = 200 * 1024 //real packed players are 2-40 KB
const MAX_ARGS_MARKERS = 2 //"}('" appears once in a real one (twice at most if a script embeds another)
export interface UnpackBudget { maxIterations?: number, maxOutput?: number, timeMs?: number, now?: () => number }
const BUDGET = { maxIterations: 150_000, maxOutput: 2 * 1024 * 1024, timeMs: 250, now: Date.now } //a real one: ~10 000 words, <1 ms
const CHECK_EVERY = 64 //words between two clock reads in the loop

export class UnpackBudgetError extends Error { readonly code = "UNPACK_BUDGET" }

//callers pass scraped text, so the parameter is `unknown` and narrowed here
export const detect = (source: unknown): boolean => typeof source === "string" && source.length <= MAX_SOURCE && source.replace(" ", "").startsWith("eval(function(p,a,c,k,e,")

//The four arguments, as the package's second regex /}\('(.*)', *(\d+|\[\]), *(\d+), *'(.*)'\.split\('\|'\)/ finds them
//(both greedy, one line), without backtracking: the symbol table ends at the line's last "'.split('|')" and the payload at
//the last "', radix, count, '" before it
const ARGS = /', *(\d+|\[\]), *(\d+), *'/y
const SPLIT = "'.split('|')"
function filterArgs(source: string): { payload: string, radix: string, count: string, symtab: string } {
  for (let marker = source.indexOf("}('"); marker !== -1; marker = source.indexOf("}('", marker + 1)) {
    const start = marker + 3
    let end = source.slice(start).search(/[\n\r\u2028\u2029]/)
    end = (end === -1) ? source.length : start + end
    const symtabEnd = source.lastIndexOf(SPLIT, end - SPLIT.length)
    if (symtabEnd < start) continue
    for (let q = source.lastIndexOf("'", symtabEnd); q >= start; q = source.lastIndexOf("'", q - 1)) {
      ARGS.lastIndex = q
      const m = ARGS.exec(source)
      if (m && ARGS.lastIndex <= symtabEnd) return { payload: source.slice(start, q), radix: m[1] as string, count: m[2] as string, symtab: source.slice(ARGS.lastIndex, symtabEnd) }
      if (q === 0) break
    }
  }
  throw Error("Could not make sense of p.a.c.k.e.r data (unexpected code structure)")
}

//word -> symbol index, as the package's Unbaser (radix 1 and unknown alphabets are refused there too)
const ALPHABET_62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
//95 printable ASCII chars (space..~); unpacker@1.0.1 accidentally wrapped it in extra single quotes, shifting every digit by +1
const ALPHABET_95 = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~"
function unbaser(base: number): (word: string) => number {
  if (2 <= base && base <= 36) return (word) => parseInt(word, base)
  const alphabet = (36 < base && base < 62) ? ALPHABET_62.substring(0, base) : (base === 62) ? ALPHABET_62 : (base === 95) ? ALPHABET_95 : undefined
  if (alphabet === undefined) throw Error("Unknown p.a.c.k.e.r. encoding.")
  const dictionary = new Map<string, number>()
  ;[...alphabet].forEach((cipher, index) => dictionary.set(cipher, index))
  return (word) => [...word].reverse().reduce((ret, cipher, index) => ret + Math.pow(base, index) * (dictionary.get(cipher) ?? NaN), 0)
}

export function unpack(source: unknown, budget: UnpackBudget = {}): string {
  if (typeof source !== "string" || source.length > MAX_SOURCE) throw Error("Packed script too large")
  if (source.split("}('").length - 1 > MAX_ARGS_MARKERS) throw Error("Packed script has an unexpected structure")
  const { maxIterations, maxOutput, timeMs, now } = { ...BUDGET, ...budget }
  const deadline = now() + timeMs
  const args = filterArgs(source)
  const symtab = args.symtab.split("|"), radix = parseInt(args.radix)
  if (parseInt(args.count) != symtab.length) throw Error("Malformed p.a.c.k.e.r. symtab.")
  const unbase = unbaser(radix)
  const parts: string[] = []
  let size = 0, last = 0, iterations = 0
  const words = /\b\w+\b/g
  for (let m = words.exec(args.payload); m; m = words.exec(args.payload)) {
    if (++iterations > maxIterations) throw new UnpackBudgetError(`Packed script over the budget (${maxIterations} words)`)
    if (iterations % CHECK_EVERY === 0 && now() > deadline) throw new UnpackBudgetError(`Packed script over the budget (${timeMs} ms)`)
    const word = m[0]
    const piece = args.payload.slice(last, m.index) + (symtab[unbase(word)] || word)
    size += piece.length
    if (size > maxOutput) throw new UnpackBudgetError(`Packed script over the budget (${maxOutput} characters of output)`)
    parts.push(piece)
    last = m.index + word.length
  }
  if (now() > deadline) throw new UnpackBudgetError(`Packed script over the budget (${timeMs} ms)`)
  parts.push(args.payload.slice(last))
  return parts.join("")
}
