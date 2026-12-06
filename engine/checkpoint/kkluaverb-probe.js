// What TeX holds of KKluaverb's scanner when the body starts, measured
// (tex64-internal #150, Astra round 11).
//
// Whether the scanner reads the body's \KKcodeS ... \KKcodeE as literal text
// is not read from the preamble's source: a load under a condition, a profile
// read with \CatchFileDef, a configuration file, a package that turns the
// scanner off are TeX's to decide (round 11: a \CatchFileDef'd profile that
// ran \KKvScanOff was not seen). A LuaLaTeX run of the root's own preamble,
// in the resident root's working directory with its search path and options,
// reports after \begin{document} (its hooks have run) what the scanner then
// is. The reading is certain only when:
//  - KKluaverb is loaded, enabled, with its default escape and no character
//    mapped to TeX, no literal open, and a pair of literal delimiters in force;
//  - its scanner is registered on process_input_buffer once, under its own
//    name, as the function KKluaverb made, and no other callback is there
//    but LuaTeX-ja's (which marks line ends, ALLOWED_CALLBACKS);
//  - no macro or token list that mentions KKluaverb (a name of its, its Lua
//    table, process_input_buffer) could change the scanner when the body
//    runs it: each is read as a block of the preamble was (scannerSettings,
//    kkluaverb.js), apart from KKluaverb's own definitions as its load left
//    them; one of those redefined since (its literal printer, say) leaves
//    nothing certain.
// Anything else, or no report (an error that ends the run, a timeout), and
// the gates read the body as TeX reads it, with no literal blanked. The
// project's files the run read (its recorder) are kept with a digest of their
// content: a change to any of them, even one that keeps its size and time,
// makes the next update ask again (kkluaverbReadsCurrent), as does a change
// the host reports (engine-v3.js edit, refresh).

import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from '../fs.js';
import { execFile } from '../proc.js';
import { isPathInside, withProjectInputs } from '../project-inputs.js';
import { parseFlsFiles } from './fls.js';
import { scannerSettings } from './kkluaverb.js';

const JOB = 'tdom-kkprobe';
const SCANNER = 'kkluaverb_scanner_for_verb';
const ALLOWED_CALLBACKS = new Set(['ltj.process_input_buffer']);
const DEFAULT_PAIR = ['|', '|'];
const PAIR_RE = /^\{([^\s\\{}#%^~]+)\}\{([^\s\\{}#%^~]+)\}$/;
// (KKluaverb's own definitions its commands change: the font and colours
// \KKvOpChange stores, the delimiters (reported as `delims`), the line-break
// style)
const OWN_SETTING_RE = /^kklv(?:linenumber)?@set@|^kklv@(?:delims|linebreak)$/;
const PGFKEYS_WORK_RE = /^pgfkeys/;
const PROBE_TIMEOUT_MS = Number(process.env.TDOM_KKPROBE_TIMEOUT || 120_000);

// The first line, before \documentclass: every process_input_buffer
// registration from there on, before a package can keep its own reference
// to add_to_callback (as the driver logs the paint callbacks,
// buildDriverSource); and what mentions KKluaverb just before and just after
// its load, so that what the load defined is known as its own.
// (TDOM_KK_SCAN: every macro and token register whose text mentions it,
// with KKluaverb's own names whatever their text: name -> text)
const FIRST_LINES = [
  '\\directlua{TDOM_KK_ADDS = {} ' +
    'if luatexbase and luatexbase.add_to_callback then local add = luatexbase.add_to_callback ' +
    'luatexbase.add_to_callback = function(name, func, description, ...) ' +
    "if name == 'process_input_buffer' then table.insert(TDOM_KK_ADDS, { description, func }) end " +
    'return add(name, func, description, ...) end end ' +
    'function TDOM_KK_SCAN() local found = {} ' +
    'for _, name in ipairs(tex.hashtokens()) do ' +
    'local ok, text = pcall(token.get_macro, name) ' +
    "if not (ok and type(text) == 'string') then local t = token.create(name) " +
    "if t and t.cmdname == 'assign_toks' then ok, text = pcall(tex.gettoks, name) end end " +
    "if ok and type(text) == 'string' and (name:find('KK', 1, true) or name:find('kklv', 1, true) or " +
    "text:find('KK', 1, true) or text:find('kklv', 1, true) or text:find('kkluaverb', 1, true) or " +
    "text:find('process_input_buffer', 1, true)) then found[name] = text end end return found end}",
  '\\AddToHook{package/KKluaverb/before}{\\directlua{TDOM_KK_BEFORE = TDOM_KK_SCAN()}}',
  '\\AddToHook{package/KKluaverb/after}{\\directlua{TDOM_KK_AFTER = TDOM_KK_SCAN()}}',
];

// After \begin{document}: the token lists TeX's primitives hold (\everypar
// and its kin, \output), where the hash does not show them.
const EVERY = ['everypar', 'everymath', 'everydisplay', 'everyhbox', 'everyvbox', 'everycr', 'everyeof', 'output']
  .map((name) => `\\detokenize\\expandafter{\\the\\${name}}`).join('');

// One "key<TAB>value[<TAB>value]" line each. (in_process is the scanner's
// own state: an upvalue of its function, KKluaverb.lua)
const REPORT_LUA = String.raw`local lines = {}
local function put(...)
  local parts = {}
  for i = 1, select('#', ...) do parts[i] = (tostring((select(i, ...))):gsub('[\t\r\n]', ' ')) end
  lines[#lines + 1] = table.concat(parts, '\t')
end
local K = rawget(_G, 'KKLuaVerb')
local loaded = type(K) == 'table' and type(K.scanner_for_verb) == 'function'
put('loaded', loaded and 1 or 0)
if loaded then
  put('enabled', K.enabled == true and 1 or 0)
  put('escape', type(K.code_escape_char) == 'string' and K.code_escape_char or '')
  put('texmap', (type(K.tex_map) ~= 'table' or next(K.tex_map) ~= nil) and 1 or 0)
  local get = type(debug) == 'table' and debug.getupvalue
  if get then
    for i = 1, 255 do
      local name, value = get(K.scanner_for_verb, i)
      if name == nil then break end
      if name == 'in_process' then put('open', value == false and 0 or 1) end
    end
  end
  local ok, delims = pcall(tex.gettoks, 'kklv@delims')
  if ok and type(delims) == 'string' then put('delims', delims) end
end
local ok, list = pcall(luatexbase.callback_descriptions, 'process_input_buffer')
if ok and type(list) == 'table' then
  for _, description in ipairs(list) do put('callback', description) end
end
for _, add in ipairs(TDOM_KK_ADDS or {}) do
  put('add', add[1], loaded and add[2] == K.scanner_for_verb and 1 or 0)
end
local before, after = TDOM_KK_BEFORE or {}, TDOM_KK_AFTER
put('own', after and 1 or 0)
local own = {}
for name, text in pairs(after or {}) do
  if before[name] ~= text then own[name] = text end
end
local now = TDOM_KK_SCAN()
for name, text in pairs(own) do
  if now[name] ~= text and (name:find('^KK') or name:find('^kklv') or name:find('/kklv', 1, true)) then put('changed', name) end
end
for name, text in pairs(now) do
  if own[name] ~= text then put('macro', name, text) end
end
put('end', 1)
local f = io.open('${JOB}.txt', 'w')
if f then
  f:write(table.concat(lines, '\n'), '\n')
  f:close()
end
`;

/** The probe's TeX source for `preamble` (the root's, \documentclass on). */
export function kkluaverbProbeSource(preamble) {
  return [
    ...FIRST_LINES,
    String(preamble ?? '').trimEnd(),
    '\\begin{document}',
    `\\edef\\TDOMkkevery{${EVERY}}`,
    `\\directlua{dofile('${JOB}.lua')}`,
    '\\csname @@end\\endcsname',
    '',
  ].join('\n');
}

/** The scanner facts of a probe's report: { pairs, base } (the delimiter
 * pairs the body may meet, and the pair in force as `base` when it is the
 * default one and nothing can switch it), or null when not certain. */
export function kkluaverbFactsOfReport(text) {
  const rows = String(text ?? '').split('\n').filter(Boolean).map((line) => line.split('\t'));
  const all = (key) => rows.filter((row) => row[0] === key);
  const one = (key) => {
    const found = all(key);
    return found.length === 1 ? found[0][1] : null;
  };
  if (one('end') !== '1' || one('loaded') !== '1' || one('enabled') !== '1' || one('escape') !== '\\' ||
      one('texmap') !== '0' || one('open') !== '0' || one('own') !== '1') return null;
  const pair = PAIR_RE.exec(one('delims') ?? '');
  if (!pair) return null;
  const callbacks = all('callback').map((row) => row[1]);
  if (callbacks.filter((name) => name === SCANNER).length !== 1 ||
      !callbacks.every((name) => name === SCANNER || ALLOWED_CALLBACKS.has(name))) return null;
  const adds = all('add').filter((row) => row[1] === SCANNER);
  if (adds.length !== 1 || adds[0][2] !== '1') return null;
  if (all('changed').some((row) => !OWN_SETTING_RE.test(row[1]))) return null;
  const pairs = [[pair[1], pair[2]]];
  for (const row of all('macro')) {
    // (what one of its commands stored: a font, a colour, a pair, a style;
    // and pgfkeys' working macros, the last key it was given)
    if (OWN_SETTING_RE.test(row[1]) || PGFKEYS_WORK_RE.test(row[1])) continue;
    // (a key of its own made since: \KKvOpChange could run it)
    if (row[1].includes('/kklv')) return null;
    const settings = scannerSettings(row.slice(2).join(' '));
    if (!settings) return null;
    pairs.push(...settings);
  }
  const base = pairs.every(([ini, trm]) => ini === DEFAULT_PAIR[0] && trm === DEFAULT_PAIR[1]) ? DEFAULT_PAIR : null;
  return { pairs, base };
}

// (the bytes, not the time and size: Astra round 11 replaced a profile with
// one of the same size and time)
const digestOf = (file) => {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
};

/** Whether the files a probe read (`reads`: [path, digest]) are as they were. */
export function kkluaverbReadsCurrent(reads) {
  return Array.isArray(reads) && reads.every(([file, digest]) => digest !== null && digestOf(file) === digest);
}

const realOrSelf = (dir) => {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
};

async function runProbe(engine, preamble) {
  const { workDir } = engine;
  const none = { facts: null, reads: [] };
  try {
    mkdirSync(workDir, { recursive: true });
    for (const ext of ['txt', 'fls', 'log', 'aux']) rmSync(path.join(workDir, `${JOB}.${ext}`), { force: true });
    writeFileSync(path.join(workDir, `${JOB}.lua`), REPORT_LUA);
    writeFileSync(path.join(workDir, `${JOB}.tex`), kkluaverbProbeSource(preamble));
  } catch {
    return none;
  }
  if (engine.closed) return none;
  await new Promise((resolve) => {
    const child = execFile('lualatex', ['--shell-escape', '-interaction=nonstopmode', '-recorder', `${JOB}.tex`], {
      cwd: workDir,
      env: withProjectInputs(process.env, engine),
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    }, () => {
      engine.isoChildren?.delete(child);
      resolve();
    });
    // (closeEngine kills what is left in isoChildren)
    engine.isoChildren?.add(child);
  });
  let report = '';
  let fls = '';
  try {
    report = readFileSync(path.join(workDir, `${JOB}.txt`), 'utf8');
    fls = readFileSync(path.join(workDir, `${JOB}.fls`), 'utf8');
  } catch {
    return none;
  }
  const files = parseFlsFiles(fls, workDir);
  if (!files) return none;
  const roots = [engine.docDir, engine.sourceDir, engine.overlayDir].filter(Boolean)
    .flatMap((dir) => [dir, realOrSelf(dir)]);
  const work = [workDir, realOrSelf(workDir)];
  const reads = [...files.inputs]
    .filter((file) => !work.some((dir) => isPathInside(dir, file)) && roots.some((dir) => isPathInside(dir, file)))
    .map((file) => [file, digestOf(file)]);
  if (reads.some(([, digest]) => digest === null)) return none;
  return { facts: kkluaverbFactsOfReport(report), reads };
}

/**
 * Forget what the last run measured when the project's inputs changed
 * (`changes`: { changed, removed, unknown }, engine-v3.js edit and refresh),
 * unless every file changed is one the body includes (engine.includes) or
 * the engine's own (its working directory): what the preamble read is
 * checked by its digests on the next update, and a keystroke in a chapter
 * must not cost a run (the expl3 book's preamble takes about 4 s). A file
 * the preamble looked for and did not find leaves no trace in the
 * recorder: any other file changed, or created, asks again.
 */
export function forgetKKluaverbOnInputChange(engine, changes) {
  const gate = engine.preGate;
  if (!gate || (gate.kkluaverb === undefined && !gate.kkluaverbProbe)) return;
  const files = [...(changes?.changed ?? []), ...(changes?.removed ?? [])].map((file) => path.resolve(file));
  const bodyOnly = changes?.unknown !== true && files.every((file) => isPathInside(engine.workDir, file) ||
    [...(engine.includes ?? [])].some(([key, cached]) => path.resolve(key) === file ||
      (typeof cached?.readPath === 'string' && path.resolve(cached.readPath) === file)));
  if (!bodyOnly) Object.assign(gate, { kkluaverb: undefined, kkluaverbProbe: null });
}

/**
 * The scanner facts for `preamble` in `engine` (its workDir, docDir,
 * sourceDir and overlayDir give the run its directory and search path, as
 * for the resident root): { facts, reads }, facts null when the reading is
 * not certain. One run at a time per engine (they share the job's files).
 */
export function probeKKluaverb(engine, preamble) {
  const run = (engine.kkluaverbProbeChain ?? Promise.resolve()).then(() => runProbe(engine, preamble));
  engine.kkluaverbProbeChain = run.catch(() => {});
  return run.catch(() => ({ facts: null, reads: [] }));
}
