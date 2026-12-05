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
//  - it reads no file the gates have not read. Every command that can read
//    a file is found by its name alone, outside the literals (\input and its
//    kin, \include, \subfile, \InputIfFileExists, \openin, expl3's \file_…,
//    \ior_… and \lua_…, \directlua and the other Lua commands, a package
//    or TikZ library load). Only these forms are followed, and only when
//    every file they name is read too: \input{name} (in a block also
//    \input{\subfix{name}} and \input name), with nothing between the
//    command and its name but spaces and at most one line end, and a load of
//    a package or class by its plain name (the project's own are read). Any
//    other use of one of them leaves the gates the source as TeX reads it
//    (`\input print-options` that runs \KKvScanOff: Astra round 9;
//    `\input% comment` before the name, `\file_if_exist_input:n`: Astra
//    round 10). A command in a \KKverb literal is text only when the project
//    sets no delimiters of its own. What was read is kept while every file
//    read for it, at any depth, is as it was (its path, time and size);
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
// Every command that can read a file, by its name alone: what follows it is
// not looked at here (Astra round 10: `\input% comment` before the name and
// `\file_if_exist_input:n` were not seen as inputs). TeX's and LaTeX's
// inputs, the packages' that read TeX lines (and TikZ's libraries, a file of
// the project's own among them), expl3's file, ior and Lua modules, Lua
// itself (its code can read any file), and a luacode environment.
const READS_FILE_SOURCE = String.raw`\\(?:(?:input|@input|@@input|@iinput|include|InputIfFileExists|subfile|subfileinclude|import|` +
  String.raw`subimport|inputfrom|includefrom|subinputfrom|subincludefrom|lstinputlisting|verbatiminput|VerbatimInput|inputminted|` +
  String.raw`includestandalone|loadglsentries|use(?:tikz|pgf|pgfplots)library|openin|read|readline|bibliography|` +
  String.raw`directlua|luadirect|luaexec|latelua|lateluafunction|luafunction)(?![A-Za-z@])|` +
  String.raw`(?:tex_(?:input|openin|read|readline):D|(?:__(?:kernel_)?)?(?:file|ior|lua)_[A-Za-z_]*:[A-Za-z]*)(?![A-Za-z@_:])|` +
  String.raw`begin\s*\{luacode\*?\})`;
const READS_FILE_RE = new RegExp(READS_FILE_SOURCE);
const READS_FILE_ALL = new RegExp(READS_FILE_SOURCE, 'g');
// In a block, also a command whose name is made at run time: it could be
// any of them (`\csname input\endcsname`). (A package makes names so all
// the time: not looked for there.)
const BLOCK_READS_SOURCE = String.raw`${READS_FILE_SOURCE}|\\(?:csname|cs:w|use:c|@nameuse)(?![A-Za-z@])`;
const BLOCK_READS_RE = new RegExp(BLOCK_READS_SOURCE);
const BLOCK_READS_ALL = new RegExp(BLOCK_READS_SOURCE, 'g');
// Between an \input and its name: spaces and at most one line end (no
// comment, no paragraph, nothing that expands)
const GAP = String.raw`[ \t]*(?:\r?\n[ \t]*)?`;
// The one form a file of the preamble may read by (preambleReadsKnown): \input{name}
const BRACED_INPUT_RE = new RegExp(String.raw`^\\input${GAP}\{([^{}\\%\n]+)\}`);
// The inputs of a block the gates read in turn (inputsCertain): \input{x},
// \input{\subfix{x}} (subfiles: x from the file the block is in), \input x
// (its name ends at a space or the end of the text: TeX expands what
// follows it otherwise, and the name could go on)
const BLOCK_INPUT_RE = new RegExp(String.raw`^\\input(?:${GAP}\{[ \t]*(?:\\subfix[ \t]*\{([^{}\\%\n]+)\}|([^{}\\%\n]+))[ \t]*\}|` +
  String.raw`(?=[ \t\r\n])${GAP}([^\s{}\\%]+)(?=\s|$))`);
const MAX_INPUT_DEPTH = 4;
// A package or class load, and a TikZ library's: the names it reads
// (visitProjectPackages reads the project's own packages); any other form
// of one is not followed
const LOAD_NAME_RE = /\\(?:usepackage|RequirePackage|RequirePackageWithOptions|documentclass|LoadClass|LoadClassWithOptions)(?![A-Za-z@])/g;
const LIBRARY_RE = /\\use(?:tikz|pgf|pgfplots)library(?![A-Za-z@])/g;
const LOAD_FORM_RE = /^\\[A-Za-z]+\s*(?:\[[^\]]*\]\s*)?\{([^{}\\#]*)\}/;
const LOAD_NAME_FORM_RE = /^[A-Za-z0-9@_.\/:+-]+$/;
// What before a load in its file could keep it from being made, or read
// another file first (READS_FILE_RE): a conditional, \endinput, an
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

/** The \KKverb literals of `pair` in text[from, to), read from `from` (a
 * line where none is open): [start, end) of each, in order; null when one is
 * open at `to`. */
function literalsBetween(text, [ini, trm], from, to) {
  const opener = VERB + ini;
  const spans = [];
  for (let at = text.indexOf(opener, from); at >= 0 && at < to;) {
    const close = text.indexOf(trm, at + opener.length);
    if (close < 0 || close + trm.length > to) return null;
    spans.push([at, close + trm.length]);
    at = text.indexOf(opener, close + trm.length);
  }
  return spans;
}

const inSpan = (spans, at) => spans.some(([start, end]) => start <= at && at < end);
const lineEnd = (text, at) => {
  const end = text.indexOf('\n', at);
  return end < 0 ? text.length : end;
};

const SET = '\\KKvSetDelims';
const SET_AT_RE = /^\\KKvSetDelims\s*\{([^\s\\{}#%^~]+)\}\s*\{([^\s\\{}#%^~]+)\}/;
// What between a switch of the delimiters and the switch back could make
// one of them without the other: a conditional, \endinput, a name made at
// run time, a catcode, text read again, a literal of TeX's own
const SWITCH_STOP_RE =
  /\\(?:if[A-Za-z@:_]*|unless|else|or|fi|endinput|csname|cs:w|use:c|@nameuse|catcode|scantokens|tex_scantokens:D|verb)(?![A-Za-z@])|\\begin\s*\{[A-Za-z]*(?:verbatim|Verbatim|listing|minted|comment|filecontents)/;

/** Whether text[from, to), the `skip` spans left out and its comments too,
 * stays in the group and the environment it starts in and ends there. */
function balanced(text, from, to, skip) {
  let braces = 0;
  let envs = 0;
  for (let i = from; i < to; i++) {
    const span = skip.find(([start, end]) => start <= i && i < end);
    if (span) {
      i = span[1] - 1;
      continue;
    }
    const c = text[i];
    if (c === '\\') {
      const env = /^\\(begin|end)\s*\{/.exec(text.slice(i, i + 24));
      if (env && (envs += env[1] === 'begin' ? 1 : -1) < 0) return false;
      i++;
    } else if (c === '%') i = lineEnd(text, i);
    else if (c === '{') braces++;
    else if (c === '}' && --braces < 0) return false;
  }
  return braces === 0 && envs === 0;
}

/** Where a block's text (its \KKcodeS literals blanked), entered with the
 * project's own pair `base` in force, has \KKverb literals of that pair that
 * are text whatever runs: the spans, and whether `base` is in force after it
 * (`known`). The scanner reads a line whole before TeX runs it, so a
 * \KKvSetDelims holds from the next line on, and only once TeX has run it:
 * one made inside an argument runs later, one under a conditional maybe not,
 * and one in a group ends with it. A switch to another pair is followed
 * only when the next switch, alone on its line in the same block, sets
 * `base` again, with nothing between them that could make one without the
 * other (SWITCH_STOP_RE, a group or an environment they do not both sit in)
 * and as a command whichever of the two pairs reads the lines between. Its
 * lines are read with either pair: a literal of both is text. Otherwise the
 * pair in force is not known from there on (`known` false). */
function baseLiterals(masked, base) {
  const spans = [];
  for (let from = 0; ;) {
    const all = literalsBetween(masked, base, from, masked.length);
    if (!all) return { spans, known: false };
    let set = masked.indexOf(SET, from);
    while (set >= 0 && inSpan(all, set)) set = masked.indexOf(SET, set + 1);
    if (set < 0) return { spans: spans.concat(all), known: true };
    const line = lineEnd(masked, set);
    const args = SET_AT_RE.exec(masked.slice(set, set + 256));
    const next = masked.indexOf(SET, set + 1);
    // (its line read with `base` to its end, no literal running past it, and no other switch on it)
    if (!args || all.some(([start, end]) => start < line && end > line) || (next >= 0 && next <= line)) {
      return { spans: spans.concat(all.filter(([, end]) => end <= set)), known: false };
    }
    const lineSpans = all.filter(([start, end]) => start >= set && end <= line);
    spans.push(...all.filter(([, end]) => end <= line));
    if (args[1] === base[0] && args[2] === base[1]) {
      from = line + 1;
      continue;
    }
    const pair = [args[1], args[2]];
    const reset = next;
    const resetLine = reset < 0 ? -1 : lineEnd(masked, reset);
    const resetArgs = reset < 0 ? null : SET_AT_RE.exec(masked.slice(reset, reset + 256));
    const after = reset < 0 ? -1 : masked.indexOf(SET, reset + 1);
    if (!resetArgs || resetArgs[1] !== base[0] || resetArgs[2] !== base[1] || (after >= 0 && after <= resetLine) ||
        SWITCH_STOP_RE.test(masked.slice(set + args[0].length, reset))) return { spans, known: false };
    const readings = [];
    for (const reading of [pair, base]) {
      const read = literalsBetween(masked, reading, line + 1, resetLine);
      if (!read || inSpan(read, reset) || !balanced(masked, set + args[0].length, reset, [...lineSpans, ...read])) {
        return { spans, known: false };
      }
      readings.push(read);
    }
    for (const [xs, xe] of readings[0]) {
      for (const [bs, be] of readings[1]) if (bs < xe && xs < be) spans.push([Math.max(xs, bs), Math.min(xe, be)]);
    }
    from = resetLine + 1;
  }
}

/** The files a block's text (its literals blanked) reads: [{ name, subfix }]
 * of its \input commands, read in turn by inputsCertain; null when a command
 * that can read a file (BLOCK_READS_RE) is there in any other form. `spans`:
 * the \KKverb literals of the text that are text, whose commands are not run
 * (`\KKverb|\input|` in a book's prose; baseLiterals). */
function inputsOf(text, spans) {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  const inputs = [];
  let next = 0;
  for (const match of text.matchAll(BLOCK_READS_ALL)) {
    const at = match.index;
    while (next < sorted.length && sorted[next][1] <= at) next++;
    if (next < sorted.length && sorted[next][0] <= at) continue;
    const input = BLOCK_INPUT_RE.exec(text.slice(at, at + 1024));
    if (!input) return null;
    inputs.push({ name: (input[1] ?? input[2] ?? input[3]).trim(), subfix: input[1] !== undefined });
  }
  return inputs;
}

/** One text (a block, or with `block` false the root's body, whose
 * paragraphs are blocks of their own) read with the delimiter pairs `pairs`:
 * its literals blanked (`masked`), or null when its reading is not certain
 * (a literal runs past its end, a \KKcodeS may be text of a \KKverb literal,
 * or it changes the scanner's state outside its literals). The files a
 * block inputs: blockReads. */
function readText(text, pairs) {
  if (!MENTIONS_RE.test(text)) return { masked: text };
  const { zones, open } = codeLiterals(text);
  if (open) return null;
  const masked = blank(text, zones);
  // (comments included: a % in a \KKverb literal is text, and stripping
  // from it could hide what follows on its line)
  if (!scannerSettings(masked)) return null;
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
  return { masked };
}

/** The files a block that readText read inputs (inputsOf), the block
 * entered with the project's own pair in force (`known`, baseLiterals) or
 * not: { inputs, known } (whether that pair is in force after it), or null.
 * Kept on the reading (readMemo). */
function blockReads(read, known) {
  const slot = known ? 'known' : 'unknown';
  if (read[slot] !== undefined) return read[slot];
  const { masked } = read;
  const reads = BLOCK_READS_RE.test(masked);
  let result;
  if (!known) {
    const inputs = reads ? inputsOf(masked, []) : [];
    result = inputs && { inputs, known: false };
  } else if (!reads && !masked.includes(SET)) {
    result = { inputs: [], known: true };
  } else {
    const literals = baseLiterals(masked, DEFAULT_PAIR);
    const inputs = reads ? inputsOf(masked, literals.spans) : [];
    result = inputs && { inputs, known: literals.known };
  }
  read[slot] = result;
  return result;
}

const stampOf = (file) => {
  try {
    const { mtimeMs, size } = statSync(file);
    return `${mtimeMs}\u0001${size}`;
  } catch {
    return null;
  }
};

// `${path}\u0001${depth}\u0001${pairsKey}` -> { readPath, stamp, certain,
// deps }: a file a block inputs, read once per version of it and of every
// file below it (deps: each input it and they make, { name, from, readPath,
// stamp } as it was found, readPath null for one not found). Astra round 10:
// keyed on the file alone, a file it inputs that turned the scanner off was
// not read again. (bounded)
const inputMemo = new Map();
const INPUT_MEMO_MAX = 4096;

const findInput = (name, from, { docDir, overlayDir = null }) => {
  const resolved = resolveProjectInput(name, { docDir, sourceDir: from, baseDir: from, overlayDir, extensions: ['.tex'] });
  return resolved && isPathInside(docDir, resolved.actualPath) ? resolved : null;
};

const depCurrent = (dep, context) => {
  const found = findInput(dep.name, dep.from, context);
  return (found?.readPath ?? null) === dep.readPath && (dep.readPath === null || stampOf(dep.readPath) === dep.stamp);
};

/** Whether the files a block (from directory `baseDir`) inputs keep the
 * scanner's reading certain: each a file of the project, found where TeX
 * finds it (an \input name from the directory the document is compiled in, a
 * \subfix one from the block's), read as a block is (readText), and so the
 * files it inputs in turn. `deps` gets every input looked at. */
function inputsCertain(inputs, baseDir, pairs, pairsKey, context, depth = 0, deps = []) {
  if (!inputs?.length) return true;
  if (depth >= MAX_INPUT_DEPTH) return false;
  const { docDir, sourceDir = docDir } = context ?? {};
  if (!docDir) return false;
  for (const { name, subfix } of inputs) {
    const from = subfix ? baseDir ?? sourceDir : sourceDir;
    const resolved = findInput(name, from, context);
    const stamp = resolved ? stampOf(resolved.readPath) : null;
    deps.push({ name, from, readPath: stamp ? resolved.readPath : null, stamp });
    if (!stamp) return false;
    const key = `${resolved.actualPath}\u0001${depth}\u0001${pairsKey}`;
    const kept = inputMemo.get(key);
    if (kept?.readPath === resolved.readPath && kept.stamp === stamp && kept.deps.every((dep) => depCurrent(dep, context))) {
      deps.push(...kept.deps);
      if (!kept.certain) return false;
      continue;
    }
    const below = [];
    let certain = false;
    try {
      const text = readFileSync(resolved.readPath, 'utf8');
      // (delimiters it sets are not among `pairs`: not read)
      // (and the pair in force known only where the project has one)
      const read = !setsIn(text).length && readText(text, pairs);
      const reads = read && blockReads(read, pairs.length === 1);
      certain = !!reads && inputsCertain(reads.inputs, path.dirname(resolved.actualPath), pairs, pairsKey, context, depth + 1, below);
    } catch {
      certain = false;
    }
    if (inputMemo.size >= INPUT_MEMO_MAX) inputMemo.clear();
    inputMemo.set(key, { readPath: resolved.readPath, stamp, certain, deps: below });
    deps.push(...below);
    if (!certain) return false;
  }
  return true;
}

/** Whether the load at `index` of `clean` (a file's text, its comments
 * stripped) is made whenever the file is read: outside braces, with nothing
 * before it that could skip it or read another file first (LOAD_SKIP_RE,
 * READS_FILE_RE, a macro whose parameters are delimited and could take the
 * load as its argument). */
function loadMade(clean, index) {
  if (braceDepthAt(clean, index) !== 0) return false;
  const before = clean.slice(0, index);
  if (LOAD_SKIP_RE.test(before) || READS_FILE_RE.test(before)) return false;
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

const LIBRARY_PREFIXES = ['tikzlibrary', 'pgflibrary', 'pgfplotslibrary'];

/** Whether every file `text` (a file of the preamble) can read is one
 * visitProjectPackages reads with it: every command that can read a file
 * (READS_FILE_RE) an \input{…} of the project's own, with no comment between
 * it and the name, and every package, class or TikZ library load of a plain
 * form, no library a file of the project. */
function preambleReadsKnown(text, context) {
  const { docDir, sourceDir = docDir, overlayDir = null } = context;
  // (each comment left as its %, which no form allows)
  const marked = text.replace(/(^|[^\\])%[^\n]*/g, '$1%');
  for (const match of marked.matchAll(READS_FILE_ALL)) {
    if (match[0].startsWith('\\use')) continue;
    const braced = BRACED_INPUT_RE.exec(marked.slice(match.index, match.index + 1024));
    if (!braced || !docDir) return false;
    const resolved = resolveProjectInput(braced[1].trim(), { docDir, sourceDir, overlayDir, extensions: ['.tex', '.sty'] });
    if (!resolved || !isPathInside(docDir, resolved.actualPath) ||
        !/\.(?:sty|cls|tex|ltx|def|fd|ldf|clo|cfg|lbx|bbx|cbx)$/i.test(resolved.actualPath)) return false;
  }
  const clean = stripComments(text);
  for (const [loads, library] of [[LOAD_NAME_RE, false], [LIBRARY_RE, true]]) {
    for (const match of clean.matchAll(loads)) {
      const form = LOAD_FORM_RE.exec(clean.slice(match.index, match.index + 4096));
      if (!form) return false;
      for (const raw of form[1].split(',')) {
        const name = raw.trim();
        if (!name) continue;
        if (!LOAD_NAME_FORM_RE.test(name)) return false;
        if (library && (!docDir || LIBRARY_PREFIXES.some((prefix) =>
          resolveProjectInput(`${prefix}${name}.code.tex`, { docDir, sourceDir, overlayDir })))) return false;
      }
    }
  }
  return true;
}

/** What the project's preamble and packages say of the scanner: null
 * unless they load KKluaverb whenever the document is compiled
 * (loadsKKluaverb), read no file they do not show (preambleReadsKnown),
 * show nothing that changes its state, and open no literal that runs on;
 * else the delimiter pairs they set. `reads` gets [path, stamp] of each file
 * of the project read for it (kkluaverbReadsCurrent). Read again when the
 * preamble changes, one of those files does, or the project's inputs do
 * (engine.preGate.kkluaverb, update-prepare.js). */
export function kkluaverbPreamble(preamble, context, reads = null) {
  context ??= {};
  const files = [String(preamble ?? '')];
  try {
    visitProjectPackages(preamble, context, (_file, text, bytes, readPath) => {
      files.push(text);
      // (its size as read: a write after the read changes the stamp)
      const stamp = stampOf(readPath);
      reads?.push([readPath, stamp && `${stamp.split('\u0001')[0]}\u0001${bytes.length}`]);
    });
    if (!loadsKKluaverb(files[0], context)) return null;
  } catch {
    return null;
  }
  const pairs = [];
  for (const text of files) {
    if (!preambleReadsKnown(text, context)) return null;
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
  // (the pair in force when the body starts: known when they set none but
  // the default, a \KKvSetDelims in a comment aside)
  return { pairs, base: files.every(setsOnlyDefault) ? DEFAULT_PAIR : null };
}

/** Whether every \KKvSetDelims of `text` (a file of the preamble) sets the
 * default pair or sits in a comment (an unescaped % before it on its line,
 * with no literal there that could hold the %). */
function setsOnlyDefault(text) {
  for (let at = text.indexOf('KKvSetDelims'); at >= 0; at = text.indexOf('KKvSetDelims', at + 1)) {
    const before = text.slice(text.lastIndexOf('\n', at) + 1, at);
    if (/(?:^|[^\\])%/.test(before) && !/KKverb|\\verb|catcode/.test(before)) continue;
    const args = SET_AT_RE.exec(text.slice(at - 1, at + 255));
    if (!args || args[1] !== DEFAULT_PAIR[0] || args[2] !== DEFAULT_PAIR[1]) return false;
  }
  return true;
}

/** Whether the files kkluaverbPreamble read (`reads`) are as they were. */
export function kkluaverbReadsCurrent(reads) {
  return !!reads && reads.every(([file, stamp]) => stamp !== null && stampOf(file) === stamp);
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
  const result = readText(text, pairs);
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
  // (the blocks in the order TeX reads them: whether the project's own pair
  // is in force where each starts, baseLiterals)
  let known = !!preambleFacts.base;
  for (let i = 0; i < blocks.length; i++) {
    const read = readMemoized(blockTexts[i], pairs, pairsKey);
    const reads = read && blockReads(read, known);
    if (!reads || !inputsCertain(reads.inputs, blocks[i]?.baseDir ?? null, pairs, pairsKey, context)) return null;
    known = reads.known;
  }
  const mask = (text) => readMemoized(text, pairs, pairsKey)?.masked ?? text;
  return { key: pairsKey, root: root.masked, mask };
}
