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
//  - the project loads KKluaverb (its root preamble or a package of its own,
//    outside any braces);
//  - nothing the project shows turns the scanner off or changes how it reads
//    (its escape, the TeX it prints for a character, its Lua state, the
//    input callback), and every \KKvSetDelims and \KKvOpChange has literal
//    arguments that leave it on;
//  - every literal the scanner would open closes in the same block, and no
//    \KKcodeS that opens one may sit inside a \KKverb literal of any of the
//    delimiters the project sets (the delimiters in force at a line are not
//    tracked: a \KKcodeS inside one is read as text, not as a start);
//  - the project's preamble and packages open no literal that runs on.
// Otherwise nothing is blanked and the gates read the source as before.
// Only \KKcodeS literals are blanked: \KKverb ones are read as source still.

import { visitProjectPackages } from './rescue-classifier.js';
import { stripComments } from './safety.js';

const CODE_START = '\\KKcodeS';
const CODE_END = '\\KKcodeE';
const VERB = '\\KKverb';
// (KKluaverb.lua: KKV.code_escape_char; \KKvSetCodeEscape changes it, and refuses the blanking)
const CODE_ESCAPE = '\\';
const DEFAULT_PAIR = ['|', '|'];
const LOADS_RE = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g;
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

/** One text (a block, or the root's body) read with the delimiter pairs
 * `pairs`: its literals blanked (`masked`), or null when its reading is not
 * certain (a literal runs past its end, a \KKcodeS may be text of a
 * \KKverb literal, or it changes the scanner's state outside its
 * literals). */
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

/** What the project's preamble and packages say of the scanner: null
 * unless they load KKluaverb (outside braces), show nothing that changes
 * its state, and open no literal that runs on; else the delimiter pairs
 * they set. Read once per preamble and per change of the project's inputs
 * (engine.preGate.kkluaverb, update-prepare.js). */
export function kkluaverbPreamble(preamble, context) {
  const files = [String(preamble ?? '')];
  try {
    visitProjectPackages(preamble, context ?? {}, (_file, text) => files.push(text));
  } catch {
    return null;
  }
  let loaded = false;
  const pairs = [];
  for (const text of files) {
    const clean = stripComments(text);
    for (const match of clean.matchAll(LOADS_RE)) {
      if (!match[1].split(',').some((name) => name.trim() === 'KKluaverb')) continue;
      if (braceDepthAt(clean, match.index) === 0) loaded = true;
    }
    // (a package of the project read after KKluaverb is read through the
    // scanner too: none of its literals may run on)
    if (text.includes(CODE_START) || text.includes(CODE_END)) return null;
    const settings = scannerSettings(text);
    if (!settings) return null;
    pairs.push(...settings);
  }
  if (!loaded) return null;
  for (const text of files) {
    if (verbSpans(text, [DEFAULT_PAIR, ...pairs]).open) return null;
  }
  return { pairs };
}

// text -> { pairsKey, result } (bounded): a keystroke reads again only the
// block it changed (a 3,482-block book: 8.7 ms read whole)
const readMemo = new Map();
const READ_MEMO_MAX = 20000;

function readMemoized(text, pairs, pairsKey) {
  const kept = readMemo.get(text);
  if (kept && kept.pairsKey === pairsKey) return kept.result;
  const result = readText(text, pairs);
  if (readMemo.size >= READ_MEMO_MAX) readMemo.clear();
  readMemo.set(text, { pairsKey, result });
  return result;
}

const setMemo = new Map(); // text -> the delimiter pairs its \KKvSetDelims set (bounded)
function pairsSetIn(text) {
  let pairs = setMemo.get(text);
  if (!pairs) {
    pairs = text.includes('KKvSetDelims') ? [...text.matchAll(DELIMS_RE)].map((match) => [match[1], match[2]]) : [];
    if (setMemo.size >= READ_MEMO_MAX) setMemo.clear();
    setMemo.set(text, pairs);
  }
  return pairs;
}

const pairsKeyOf = (pairs) => [...new Set(pairs.map(([ini, trm]) => `${ini}\u0001${trm}`))].sort().join('\u0002');

/**
 * The texts the gates read for the root's body and its blocks: the same
 * texts with their \KKcodeS literals blanked when the scanner's reading of
 * every one of them is certain (see above), else null. `key` names the
 * reading (the delimiter pairs): a block's blanked text depends on it.
 */
export function kkluaverbLiterals(preambleFacts, rootBody, blockTexts) {
  if (!preambleFacts) return null;
  const texts = [rootBody, ...blockTexts];
  // (the delimiter pairs set anywhere, inside literals too: more pairs can
  // only make a reading less certain)
  const set = new Map([DEFAULT_PAIR, ...preambleFacts.pairs].map((pair) => [pair.join('\u0001'), pair]));
  for (const text of texts) for (const pair of pairsSetIn(text)) set.set(pair.join('\u0001'), pair);
  const pairs = [...set.values()];
  const pairsKey = pairsKeyOf(pairs);
  for (const text of texts) {
    if (!readMemoized(text, pairs, pairsKey)) return null;
  }
  const mask = (text) => readMemoized(text, pairs, pairsKey)?.masked ?? text;
  return { key: pairsKey, root: mask(rootBody), mask };
}
