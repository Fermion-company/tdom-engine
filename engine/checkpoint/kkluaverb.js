// KKluaverb's literals, for the safety gates (tex64-internal #150).
//
// KKluaverb (a LuaLaTeX package) reads \KKcodeS ... \KKcodeE as literal
// text: a process_input_buffer callback (KKluaverb.lua scanner_for_verb)
// turns every line it reads into an encoded literal before TeX tokenizes it,
// and only \KKcodeE ends one (\KKverb<ini>...<trm>, with the delimiters
// \KKvSetDelims sets, ends at its terminator). The gates read the source as
// TeX would execute it, so code a book shows in such a literal read as code
// the book runs: one listing with \AddToHookNext{shipout/background} made a
// 435-page expl3 book opaque, every keystroke waiting for the whole book to
// be compiled again.
//
// The gates are given the text with the \KKcodeS ... \KKcodeE literals
// blanked, offsets and line breaks kept, only where the scanner's reading of
// the source is certain from what the project shows:
//  - the project loads KKluaverb whenever it is compiled: its root preamble,
//    or a package of its own the root loads so, loads it outside braces with
//    nothing before it in that file that could skip the load (a conditional,
//    \endinput, an environment, a name made at run time, a catcode, a macro
//    with a delimited parameter) or read another file first (Astra round 9:
//    a load inside \ifshowexamples … \fi, under \IfFileExists, or after a
//    package's \endinput is not made, and the "listing" printed REVIEW COPY);
//  - nothing the project shows turns the scanner off or changes how it reads
//    (its escape, the TeX it prints for a character, its Lua state, the
//    input callback), and every \KKvSetDelims and \KKvOpChange has literal
//    arguments that leave it on;
//  - it reads no file the gates have not read: in the preamble and its
//    packages only \input{…} of the project's own files, and in the body no
//    input the include expander left as it was, nor Lua that loads a file
//    (`\input print-options` that runs \KKvScanOff: Astra round 9);
//  - every literal the scanner would open closes in the same block, and no
//    \KKcodeS that opens one may sit inside a \KKverb literal of any of the
//    delimiters the project sets (the delimiters in force at a line are not
//    tracked: a \KKcodeS inside one is read as text, not as a start);
//  - the project's preamble and packages open no literal that runs on.
// Otherwise nothing is blanked and the gates read the source as before.
// Only \KKcodeS literals are blanked: \KKverb ones are read as source still.

import path from 'node:path';
import { readFileSync, statSync } from '../fs.js';
import { isPathInside, resolveProjectInput } from '../project-inputs.js';
import { visitProjectPackages } from './rescue-classifier.js';
import { stripComments } from './safety.js';

const CODE_START = '\\KKcodeS';
const CODE_END = '\\KKcodeE';
const VERB = '\\KKverb';
// (KKluaverb.lua: KKV.code_escape_char; \KKvSetCodeEscape changes it, and refuses the blanking)
const CODE_ESCAPE = '\\';
const DEFAULT_PAIR = ['|', '|'];
const DELIMS_RE = /\\KKvSetDelims\s*\{([^\s\\{}#%^~]+)\}\s*\{([^\s\\{}#%^~]+)\}/g;
const OPTIONS_RE = /\\KKvOpChange\s*\{([^{}#]*)\}/g;
// (keys of \KKvOpChange that leave the scanner on and reading as it does)
const OPTION_KEYS = new Set(['font', 'color', 'wrap', 'wrapindent']);
// What turns the scanner off, changes its escape or the TeX it prints for a
// character, or reaches its Lua state or the input callback.
const SCANNER_STATE_RE =
  /KKvScanOff|KKvSetCodeEscape|KKvSetMapTeX|KKvSpaceVisible|KKLuaVerb|kkluaverb_|process_input_buffer|kklv@delims|\/kklv(?!linenumber)/;
// (a text that mentions none of it, nor a literal, nor a setting, is read as it is)
const MENTIONS_RE = /KK|kklv|kkluaverb|process_input_buffer/;
// An input that names a file (`\input{x}`, `\input x`, `\openin5=x`, …):
// its lines go through the scanner too. (`\input|` in a \KKverb literal of
// a book's prose names none.)
const FILE_INPUT_SOURCE = String.raw`\\(?:input|@input|@@input|include|InputIfFileExists|subfile|subfileinclude|import|` +
  String.raw`subimport|inputfrom|includefrom|subinputfrom|subincludefrom|lstinputlisting|verbatiminput|VerbatimInput|inputminted|` +
  String.raw`openin|file_input:n|tex_input:D|ior_open:Nn|bibliography)(?![A-Za-z@:_])\s*(?:\[[^\]\n]*\]\s*)?[{"\w./\\]`;
const FILE_INPUT_RE = new RegExp(FILE_INPUT_SOURCE);
const BRACED_INPUT_RE = /^\\input\s*\{([^{}]+)\}/;
// The inputs of a block the gates read in turn (inputFileCertain): \input{x},
// \input{\subfix{x}} (subfiles: x from the file the block is in), \input x
const BLOCK_INPUT_RE = /^\\input(?:\s*\{\s*(?:\\subfix\s*\{([^{}\\]+)\}|([^{}\\]+))\s*\}|\s+([^\s{}\\%]+))/;
const MAX_INPUT_DEPTH = 4;
// Lua code (the braced argument of these, or a luacode environment), and
// what in it loads a file of Lua the gates have not read
const LUA_CODE_RE = /\\(?:directlua|luadirect|luaexec|latelua|lua_now:[enx]|lua_shipout(?:_e)?:n)\s*\{|\\begin\s*\{luacode\*?\}/g;
const LUA_LOADS_RE = /\b(?:require|dofile|loadfile)\s*[("'[]/;
// What before a load in its file could keep it from being made, or read
// another file first (FILE_INPUT_RE): a conditional, \endinput, an
// environment (filecontents, comment), a name made at run time, a catcode.
const LOAD_SKIP_RE = /\\(?:if[A-Za-z@:_]*|unless|else|or|fi|endinput|begin|csname|cs:w|use:c|@nameuse|catcode)(?![A-Za-z@])/;
const PACKAGE_LOADS_RE =
  /\\(?:usepackage|RequirePackage|RequirePackageWithOptions|documentclass|LoadClass|LoadClassWithOptions)\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g;
const MAX_LOAD_DEPTH = 6;

function count(text, needle) {
  let n = 0;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) n++;
  return n;
}

function braceDepthAt(text, end) {
  let depth = 0;
  for (let i = 0; i < end; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
  }
  return depth;
}

/** Whether `clean` (a text, its comments included) shows no change to the
 * scanner's state, and the literal delimiter pairs its \KKvSetDelims set
 * (null when one of them, or a \KKvOpChange, is not literal). */
function scannerSettings(clean) {
  if (SCANNER_STATE_RE.test(clean)) return null;
  const pairs = [];
  let literal = 0;
  for (const match of clean.matchAll(DELIMS_RE)) {
    pairs.push([match[1], match[2]]);
    literal++;
  }
  if (literal !== count(clean, 'KKvSetDelims')) return null;
  let options = 0;
  for (const match of clean.matchAll(OPTIONS_RE)) {
    const keys = match[1].split(',').map((part) => part.split('=')[0].trim()).filter(Boolean);
    if (!keys.every((key) => OPTION_KEYS.has(key))) return null;
    options++;
  }
  if (options !== count(clean, 'KKvOpChange')) return null;
  return pairs;
}

/** Where the \KKcodeS literals of `text` are, read as the scanner reads it
 * from a line that is not in a literal: [start, end) of each, \KKcodeS and
 * \KKcodeE included. `open`: one runs past the end of the text. */
export function codeLiterals(text) {
  const zones = [];
  let at = 0;
  for (;;) {
    const start = text.indexOf(CODE_START, at);
    if (start < 0) return { zones, open: false };
    let from = start + CODE_START.length;
    // (\KKcodeS+ numbers the lines; the + is the literal's, on the same line)
    if (text[from] === '+') from++;
    // The scanner looks for \KKcodeE from where it is on each line: one
    // right after the escape character, the escape inside that stretch, is
    // text (KKluaverb.lua: `s > search and line:sub(s - 1, s - 1) == esc`).
    let search = from;
    let end = -1;
    for (;;) {
      const hit = text.indexOf(CODE_END, search);
      if (hit < 0) break;
      const lineStart = text.lastIndexOf('\n', hit - 1) + 1;
      const stretch = Math.max(search, lineStart);
      if (hit > stretch && text[hit - 1] === CODE_ESCAPE) {
        search = hit + CODE_END.length;
        continue;
      }
      end = hit + CODE_END.length;
      break;
    }
    if (end < 0) return { zones, open: true };
    zones.push([start, end]);
    at = end;
  }
}

/** Whether a \KKverb literal of one of `pairs` may hold position `at`, or
 * runs past the end of the text (`open`): every \KKverb<ini> is taken as a
 * start, inside another literal or not. */
function verbSpans(text, pairs) {
  const spans = [];
  for (const [ini, trm] of pairs) {
    const opener = VERB + ini;
    for (let at = text.indexOf(opener); at >= 0; at = text.indexOf(opener, at + 1)) {
      const close = text.indexOf(trm, at + opener.length);
      if (close < 0) return { spans, open: true };
      spans.push([at, close + trm.length]);
    }
  }
  return { spans, open: false };
}

function blank(text, zones) {
  if (!zones.length) return text;
  let out = '';
  let at = 0;
  for (const [start, end] of zones) {
    out += text.slice(at, start) + text.slice(start, end).replace(/[^\n\r]/g, ' ');
    at = end;
  }
  return out + text.slice(at);
}

/** The end of the braced group that opens just before `from` in `text`, or -1. */
function closingBrace(text, from) {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

/** Whether `text` has Lua code that loads a file of Lua. */
function luaLoadsFile(text) {
  if (!LUA_LOADS_RE.test(text)) return false;
  for (const match of text.matchAll(LUA_CODE_RE)) {
    const from = match.index + match[0].length;
    const end = match[0].startsWith('\\begin') ? text.indexOf('\\end', from) : closingBrace(text, from);
    if (LUA_LOADS_RE.test(text.slice(from, end < 0 ? text.length : end))) return true;
  }
  return false;
}

/** The files a block's text (its literals blanked) reads that the include
 * expander left as they were (it expands an input that is a block of its
 * own): [{ name, subfix }] of its \input commands, read in turn by
 * inputsCertain; null when it reads one otherwise (another command, Lua
 * that loads a file). */
function inputsOf(text) {
  if (luaLoadsFile(text)) return null;
  const inputs = [];
  for (const match of text.matchAll(new RegExp(FILE_INPUT_SOURCE, 'g'))) {
    const input = BLOCK_INPUT_RE.exec(text.slice(match.index, match.index + 1024));
    if (!input) return null;
    inputs.push({ name: (input[1] ?? input[2] ?? input[3]).trim(), subfix: input[1] !== undefined });
  }
  return inputs;
}

/** One text (a block, or with `block` false the root's body, whose inputs
 * are blocks of their own) read with the delimiter pairs `pairs`: its
 * literals blanked (`masked`) and the files it inputs (`inputs`, a block's:
 * inputsOf), or null when its reading is not certain (a literal runs past
 * its end, a \KKcodeS may be text of a \KKverb literal, it changes the
 * scanner's state outside its literals, or a block reads a file otherwise). */
function readText(text, pairs, block = true) {
  if (!MENTIONS_RE.test(text)) {
    if (!block || !FILE_INPUT_RE.test(text) && !LUA_LOADS_RE.test(text)) return { masked: text };
    const inputs = inputsOf(text);
    return inputs && { masked: text, inputs };
  }
  const { zones, open } = codeLiterals(text);
  if (open) return null;
  const masked = blank(text, zones);
  // (comments included: a % in a \KKverb literal is text, and stripping
  // from it could hide what follows on its line)
  if (!scannerSettings(masked)) return null;
  const inputs = block ? inputsOf(masked) : [];
  if (!inputs) return null;
  const verbs = verbSpans(text, pairs);
  if (verbs.open) return null;
  // (the literals in order, the spans by where they start: does any span
  // that starts at or before a literal reach past its start?)
  const spans = verbs.spans.sort((a, b) => a[0] - b[0]);
  let next = 0;
  let reach = -1;
  for (const [start] of zones) {
    while (next < spans.length && spans[next][0] <= start) reach = Math.max(reach, spans[next++][1]);
    if (start < reach) return null;
  }
  return inputs.length ? { masked, inputs } : { masked };
}

// path -> { stamp, pairsKey, certain }: a file a block inputs, read once per
// version of it (bounded)
const inputMemo = new Map();
const INPUT_MEMO_MAX = 4096;

/** Whether the files a block (from directory `baseDir`) inputs keep the
 * scanner's reading certain: each a file of the project, found where TeX
 * finds it (an \input name from the directory the document is compiled in, a
 * \subfix one from the block's), read as a block is (readText), and so the
 * files it inputs in turn. */
function inputsCertain(inputs, baseDir, pairs, pairsKey, context, depth = 0) {
  if (!inputs?.length) return true;
  if (depth >= MAX_INPUT_DEPTH) return false;
  const { docDir, sourceDir = docDir, overlayDir = null } = context ?? {};
  if (!docDir) return false;
  for (const { name, subfix } of inputs) {
    const from = subfix ? baseDir ?? sourceDir : sourceDir;
    const resolved = resolveProjectInput(name, { docDir, sourceDir: from, baseDir: from, overlayDir, extensions: ['.tex'] });
    if (!resolved || !isPathInside(docDir, resolved.actualPath)) return false;
    let stamp;
    try {
      const { mtimeMs, size } = statSync(resolved.readPath);
      stamp = `${resolved.readPath}\u0001${mtimeMs}\u0001${size}`;
    } catch {
      return false;
    }
    const kept = inputMemo.get(resolved.actualPath);
    if (kept?.stamp === stamp && kept.pairsKey === pairsKey) {
      if (!kept.certain) return false;
      continue;
    }
    let certain = false;
    try {
      const text = readFileSync(resolved.readPath, 'utf8');
      // (delimiters it sets are not among `pairs`: not read)
      const read = !setsIn(text).length && readText(text, pairs);
      certain = !!read && inputsCertain(read.inputs, path.dirname(resolved.actualPath), pairs, pairsKey, context, depth + 1);
    } catch {
      certain = false;
    }
    if (inputMemo.size >= INPUT_MEMO_MAX) inputMemo.clear();
    inputMemo.set(resolved.actualPath, { stamp, pairsKey, certain });
    if (!certain) return false;
  }
  return true;
}

/** Whether the load at `index` of `clean` (a file's text, its comments
 * stripped) is made whenever the file is read: outside braces, with nothing
 * before it that could skip it or read another file first (LOAD_SKIP_RE,
 * FILE_INPUT_RE, a macro whose parameters are delimited and could take the
 * load as its argument). */
function loadMade(clean, index) {
  if (braceDepthAt(clean, index) !== 0) return false;
  const before = clean.slice(0, index);
  if (LOAD_SKIP_RE.test(before) || FILE_INPUT_RE.test(before)) return false;
  for (const match of before.matchAll(/\\[egx]?def\s*(?:\\[A-Za-z@:_]+|\\.)([^{]*)\{/g)) {
    if (match[1].replace(/#[1-9]|\s/g, '')) return false;
  }
  return true;
}

/** Whether `text` (the root's preamble, then a package or class of the
 * project it loads so) loads KKluaverb whenever it is read: a load made
 * there (loadMade), of KKluaverb or of a file of the project that does. */
function loadsKKluaverb(text, context, depth = 0, seen = new Set()) {
  if (depth > MAX_LOAD_DEPTH) return false;
  const { docDir, sourceDir = docDir, overlayDir = null } = context;
  const clean = stripComments(text);
  for (const match of clean.matchAll(PACKAGE_LOADS_RE)) {
    if (!loadMade(clean, match.index)) continue;
    const ext = /documentclass|LoadClass/.test(match[0]) ? '.cls' : '.sty';
    for (const raw of match[1].split(',')) {
      const name = raw.trim();
      if (!name || /[\\#{}]/.test(name)) continue;
      if (name === 'KKluaverb' && ext === '.sty') return true;
      if (!docDir) continue;
      const resolved = resolveProjectInput(name.endsWith(ext) ? name : name + ext, { docDir, sourceDir, overlayDir });
      if (!resolved || !isPathInside(docDir, resolved.actualPath) || seen.has(resolved.actualPath)) continue;
      seen.add(resolved.actualPath);
      let sub;
      try {
        sub = readFileSync(resolved.readPath, 'utf8');
      } catch {
        continue;
      }
      if (loadsKKluaverb(sub, context, depth + 1, seen)) return true;
    }
  }
  return false;
}

/** Whether every file `clean` (a file of the preamble, comments stripped)
 * reads is one visitProjectPackages reads with it: an \input{…} of the
 * project's own. */
function inputsRead(clean, context) {
  const { docDir, sourceDir = docDir, overlayDir = null } = context;
  for (const match of clean.matchAll(new RegExp(FILE_INPUT_SOURCE, 'g'))) {
    const braced = BRACED_INPUT_RE.exec(clean.slice(match.index, match.index + 1024));
    if (!braced || !docDir) return false;
    const resolved = resolveProjectInput(braced[1].trim(), { docDir, sourceDir, overlayDir, extensions: ['.tex', '.sty'] });
    if (!resolved || !isPathInside(docDir, resolved.actualPath) ||
        !/\.(?:sty|cls|tex|ltx|def|fd|ldf|clo|cfg|lbx|bbx|cbx)$/i.test(resolved.actualPath)) return false;
  }
  return true;
}

/** What the project's preamble and packages say of the scanner: null
 * unless they load KKluaverb whenever the document is compiled
 * (loadsKKluaverb), read no file they do not show (inputsRead, Lua), show
 * nothing that changes its state, and open no literal that runs on; else
 * the delimiter pairs they set. Read once per preamble and per change of the
 * project's inputs (engine.preGate.kkluaverb, update-prepare.js). */
export function kkluaverbPreamble(preamble, context) {
  context ??= {};
  const files = [String(preamble ?? '')];
  try {
    visitProjectPackages(preamble, context, (_file, text) => files.push(text));
    if (!loadsKKluaverb(files[0], context)) return null;
  } catch {
    return null;
  }
  const pairs = [];
  for (const text of files) {
    const clean = stripComments(text);
    if (!inputsRead(clean, context) || luaLoadsFile(text)) return null;
    // (a package of the project read after KKluaverb is read through the
    // scanner too: none of its literals may run on)
    if (text.includes(CODE_START) || text.includes(CODE_END)) return null;
    const settings = scannerSettings(text);
    if (!settings) return null;
    pairs.push(...settings);
  }
  for (const text of files) {
    if (verbSpans(text, [DEFAULT_PAIR, ...pairs]).open) return null;
  }
  return { pairs };
}

// block text -> { pairsKey, result }: a keystroke reads again only the
// block it changed (a 3,482-block book: 8.7 ms read whole). Bounded by the
// characters it holds as well: each keystroke leaves the edited block's
// text before it. The root's body is not kept here, only its latest
// reading (rootMemo): 64 edits of a 100 KB root kept 12 MiB (Astra round 9).
const readMemo = new Map();
const READ_MEMO_MAX = 20000;
const READ_MEMO_CHARS = 8 * 1024 * 1024;
let readMemoChars = 0;
let rootMemo = null;

function readMemoized(text, pairs, pairsKey) {
  const kept = readMemo.get(text);
  if (kept && kept.pairsKey === pairsKey) return kept.result;
  const result = readText(text, pairs);
  const chars = text.length + (result && result.masked !== text ? result.masked.length : 0);
  if (readMemo.size >= READ_MEMO_MAX || readMemoChars + chars > READ_MEMO_CHARS) {
    readMemo.clear();
    readMemoChars = 0;
  }
  readMemo.set(text, { pairsKey, result });
  readMemoChars += chars;
  return result;
}

function readRoot(text, pairs, pairsKey) {
  if (rootMemo?.text === text && rootMemo.pairsKey === pairsKey) return rootMemo.result;
  const result = readText(text, pairs, false);
  rootMemo = { text, pairsKey, result };
  return result;
}

const setsIn = (text) => (text.includes('KKvSetDelims') ? [...text.matchAll(DELIMS_RE)].map((match) => [match[1], match[2]]) : []);
const setMemo = new Map(); // block text -> the delimiter pairs its \KKvSetDelims set (bounded as readMemo)
let setMemoChars = 0;
function pairsSetIn(text) {
  let pairs = setMemo.get(text);
  if (!pairs) {
    pairs = setsIn(text);
    if (setMemo.size >= READ_MEMO_MAX || setMemoChars + text.length > READ_MEMO_CHARS) {
      setMemo.clear();
      setMemoChars = 0;
    }
    setMemo.set(text, pairs);
    setMemoChars += text.length;
  }
  return pairs;
}

const pairsKeyOf = (pairs) => [...new Set(pairs.map(([ini, trm]) => `${ini}\u0001${trm}`))].sort().join('\u0002');

/**
 * The texts the gates read for the root's body and its blocks: the same
 * texts with their \KKcodeS literals blanked when the scanner's reading of
 * every one of them is certain (see above), else null. `key` names the
 * reading (the delimiter pairs): a block's blanked text depends on it.
 * `context` (the engine: docDir, sourceDir, overlayDir) finds the files the
 * blocks input.
 */
export function kkluaverbLiterals(preambleFacts, rootBody, blocks, context = null) {
  if (!preambleFacts) return null;
  // (a block: its text, or { text, baseDir } where the files it inputs are found from)
  const blockTexts = blocks.map((block) => (typeof block === 'string' ? block : block.text));
  // (the delimiter pairs set anywhere, inside literals too: more pairs can
  // only make a reading less certain)
  const set = new Map([DEFAULT_PAIR, ...preambleFacts.pairs].map((pair) => [pair.join('\u0001'), pair]));
  for (const pair of setsIn(rootBody)) set.set(pair.join('\u0001'), pair);
  for (const text of blockTexts) for (const pair of pairsSetIn(text)) set.set(pair.join('\u0001'), pair);
  const pairs = [...set.values()];
  const pairsKey = pairsKeyOf(pairs);
  const root = readRoot(rootBody, pairs, pairsKey);
  if (!root) return null;
  for (let i = 0; i < blocks.length; i++) {
    const read = readMemoized(blockTexts[i], pairs, pairsKey);
    if (!read || !inputsCertain(read.inputs, blocks[i]?.baseDir ?? null, pairs, pairsKey, context)) return null;
  }
  const mask = (text) => readMemoized(text, pairs, pairsKey)?.masked ?? text;
  return { key: pairsKey, root: root.masked, mask };
}
