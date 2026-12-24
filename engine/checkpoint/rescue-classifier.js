import { readFileSync } from 'node:fs';
import path from 'node:path';
import { documentBounds } from '../segmenter.js';
import { isPathInside, resolveProjectInput } from '../project-inputs.js';
import { stripComments } from './safety.js';
import { bookOfChapter } from './subfile.js';
import { inlineLiteral } from '../edit-regions.js';
import { collectDefinitions } from './structural-aliases.js';

// Environments that drive TeX's page builder themselves (own \output,
// column balancing against \vsize) or that MUST break across real pages
// (longtable's page-splitting, landscape's rotated geometry). On the
// dormant \vsize=\maxdimen page they yield garbage or a single giant
// galley — route them through the isolated exact-render rescue, where a
// real lualatex with the real \textheight typesets them exactly as print
// (taller-than-page material ships real pages → per-page chunks with
// forced breaks).
// environments the dormant galley cannot represent: output-routine swappers
// (multicols, longtable …) and page-context readers that split against
// \pagegoal-\pagetotal (mdframed, framed, breakable tcolorbox).
// wrapfig is here because it is no float the capture at \@xfloat takes: the
// rescue tier at least shows its real pixels inline (canonical owns
// placement). algorithm is a float.sty float the capture takes like a figure
// (tex-templates.js): its rescue had no float to show. So are rotating's
// sidewaysfigure and sidewaystable (\@float, a box \textheight tall, drawn as
// its picture: daemon.lua tdom_float): their rescue showed no float, and the
// floats after them took the pages it should have held (tex64-internal #147).
// \printindex reads an environment the source does not show: theindex is
// \twocolumn in the standard classes and multicols in most others, pages
// of it. On the dormant page it came out as one unbroken column set.
// tabularray's long tables (longtblr, longtabs) are not here: an isolated
// compile has the preamble, not what the body set before the table. With a
// \SetTblrInner[longtblr]{rowsep=6pt} after the first paragraph the table
// came out without it, and the line LuaLaTeX puts on page 2 stayed on page 1,
// where TeX's own box (the page waiting for the exact paper) was right. Only
// a table whose own box does not fit where it stands is compiled in
// isolation, as package breakable boxes are (rescue-offsets.js): there TeX's
// box was one unbroken box past the foot of the page (tex64-internal #148,
// Astra 14).
const OUTPUT_HIJACK_RE =
  /\\begin\{(multicols\*?|paracol|longtable|landscape|mdframed|framed|shaded|wrapfigure|wraptable)\}|\\begin\{tcolorbox\}\[[^\]]*breakable|\\includepdf\b|\\printindex\b/;

// ---------------------------------------------------------------------------
// ... but only a sideways float that is provably an ordinary float. At [H]
// float.sty's and rotfloat's \@HHfloat set the box where it stands, past the
// capture, and turn it there; the resident harvest drew its glyphs unturned
// (its caption lay along the foot of the page, tex64-internal #147). The H
// need not be on the line: \floatplacement{figure}{H} makes it the default,
// and a wrapper environment or macro passes it (Astra 24). The capture takes
// a sidewaysfigure or sidewaystable (or starred) only when
// - the block writes it as \begin{sideways…} outside every group and
//   environment of the block, with no placement or a literal one of t, b, p,
//   h and !, and
// - nothing in the document can make its placement or the environment other
//   than rotating's: no \floatplacement, \restylefloat, \newfloat,
//   \SetupFloatingEnvironment, \floatsetup, \setfloatlocations …, no fps@ or
//   float internals, no floatrow or endfloat, no options to rotating or
//   rotfloat but those that fix the turn, and the environments named nowhere
//   else (a wrapper, a redefinition: anywhere in the preamble or the
//   project's packages, outside \begin and \end in the body).
// Every other sideways float, and every block that uses a wrapper of one (the
// sink structural-aliases.js finds, or a preamble definition that names one),
// is rescued, as ca21f57 rescued them all; the rescue shows its real pixels.
const SIDEWAYS_OPEN_RE = /\\begin\s*\{sideways(?:figure|table)\*?\}/g;
const SIDEWAYS_BEGIN_END_RE = /\\(?:begin|end)\s*\{sideways(?:figure|table)\*?\}/g;
const SIDEWAYS_NAME_RE = /sideways(?:figure|table)|\\@x?rot(?:dbl)?float(?![A-Za-z@])|rotfloat@/;
const SIDEWAYS_SINKS = new Set(['sidewaysfigure', 'sidewaystable', 'sidewaysfigure*', 'sidewaystable*']);
const FLOAT_SETUP_RE =
  /\\(?:floatplacement|restylefloat|floatstyle|newfloat|DeclareFloatingEnvironment|SetupFloatingEnvironment|floatsetup|setfloatlocations|DeclareNewFloatType|DeclareDelayedFloatFlavor|@float|@xfloat|@dblfloat|@xdblfloat|end@float|end@dblfloat|@HHfloat|@float@HH|float@[A-Za-z@]*)(?![A-Za-z@])|fps@/;
const PACKAGE_LOAD_RE = /\\(?:usepackage|RequirePackage(?:WithOptions)?)\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/g;
// (rotating's own options: the turn and the messages; anything else goes on
// to graphicx)
const ROTATING_OPTIONS = new Set('clockwise counterclockwise anticlockwise figuresleft figuresright quiet log chatter'.split(' '));

/** What the preamble and the project's packages say of sideways floats:
 * whether they leave rotating's environments as they are (`ordinary`), and
 * the environments and commands they define that name one (`wrapRe`, which
 * finds a use of them in a block). */
export function sidewaysPreamble(preamble, packages = '') {
  const text = stripComments(`${preamble}\n${packages}`);
  let ordinary = !FLOAT_SETUP_RE.test(text) &&
    !/\\PassOptionsToPackage\s*\{[^}]*\}\s*\{[^}]*\b(?:rotating|rotfloat)\b/.test(text);
  for (const match of text.matchAll(PACKAGE_LOAD_RE)) {
    const names = match[2].split(',').map((name) => name.trim());
    if (names.some((name) => name === 'floatrow' || name === 'endfloat')) ordinary = false;
    if (match[1] && names.some((name) => name === 'rotating' || name === 'rotfloat') &&
        match[1].split(',').some((option) => option.trim() && !ROTATING_OPTIONS.has(option.trim()))) ordinary = false;
  }
  if (!SIDEWAYS_NAME_RE.test(text)) return { ordinary, wrapRe: null };
  if (SIDEWAYS_NAME_RE.test(text.replace(PACKAGE_LOAD_RE, ' '))) ordinary = false;
  const { defs } = collectDefinitions(text);
  const found = new Set();
  for (let round = 0; round < 4; round++) {
    const uses = usesOf(found);
    const before = found.size;
    for (const [key, record] of defs) {
      if (!found.has(key) && record.bodies.some((body) => SIDEWAYS_NAME_RE.test(body) || uses?.test(body))) found.add(key);
    }
    if (found.size === before) break;
  }
  return { ordinary, wrapRe: usesOf(found) };
}

// a use of the environments (env:name) and commands (\name) found
function usesOf(keys) {
  const escape = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = [...keys].map((key) => key.startsWith('env:')
    ? `\\\\begin\\s*\\{${escape(key.slice(4))}\\}`
    : `${escape(key)}(?![A-Za-z@])`);
  return parts.length ? new RegExp(parts.join('|')) : null;
}

// The body: nothing that sets placements or float styles, and the
// environments named only by their \begin and \end (no \sidewaysfigure, no
// redefinition). One answer per source text.
let sidewaysBodyMemo = { source: null, ordinary: true };
function sidewaysBodyOrdinary(src) {
  if (sidewaysBodyMemo.source === src) return sidewaysBodyMemo.ordinary;
  const bounds = documentBounds(src);
  const body = stripComments(src.slice(bounds.body.start, bounds.body.end));
  const ordinary = !FLOAT_SETUP_RE.test(body) && !SIDEWAYS_NAME_RE.test(body.replace(SIDEWAYS_BEGIN_END_RE, ' '));
  sidewaysBodyMemo = { source: src, ordinary };
  return ordinary;
}

// Whether `text` (the block up to a \begin) closes every group and
// environment it opens: the float then stands in the block itself, not in a
// wrapper's code or argument.
function closesAll(text) {
  let braces = 0;
  let groups = 0;
  const envs = [];
  const control = /\\(?:(begin|end)\s*\{([^{}]*)\}|([A-Za-z@]+)|[\s\S])/y;
  for (let i = 0; i < text.length;) {
    if (text[i] === '\\') {
      control.lastIndex = i;
      const m = control.exec(text);
      if (!m) break;
      if (m[1] === 'begin') envs.push(m[2].trim());
      else if (m[1] === 'end' && envs.pop() !== m[2].trim()) return false;
      else if (m[3] === 'begingroup' || m[3] === 'bgroup') groups++;
      else if (m[3] === 'endgroup' || m[3] === 'egroup') groups--;
      i = control.lastIndex;
      continue;
    }
    if (text[i] === '{') braces++;
    else if (text[i] === '}') braces--;
    i++;
  }
  return braces === 0 && groups === 0 && envs.length === 0;
}

// The placement after a \begin{sideways…} that ends at `at`: none, or a
// literal one without H. (\@ifnextchar skips spaces and one line end; an
// empty line is a \par, and what follows it is no option.)
function ordinaryPlacement(text, at) {
  const space = /[ \t]*(?:\r?\n[ \t]*)?/y;
  space.lastIndex = at;
  space.exec(text);
  const i = space.lastIndex;
  if (text[i] !== '[') return true;
  const close = text.indexOf(']', i);
  return close > i && /^[tbph!\s]*$/.test(text.slice(i + 1, close));
}

function sidewaysNeedsRescue(live, structuralSinks, sideways, source) {
  if (structuralSinks.some((sink) => SIDEWAYS_SINKS.has(sink)) || sideways.wrapRe?.test(live)) return true;
  if (!SIDEWAYS_NAME_RE.test(live)) return false;
  if (SIDEWAYS_NAME_RE.test(live.replace(SIDEWAYS_BEGIN_END_RE, ' '))) return true;
  const opens = [...live.matchAll(SIDEWAYS_OPEN_RE)];
  if (!opens.length) return false;
  if (!sideways.ordinary || !sidewaysBodyOrdinary(source() ?? '')) return true;
  return opens.some((m) => !closesAll(live.slice(0, m.index)) || !ordinaryPlacement(live, m.index + m[0].length));
}

// Ordinary forced breaks are retained by the native output absorb, including
// material before/after the break. Isolating them loses page context and can
// turn clearpage's empty output into another printed page. Title machinery
// still uses the isolated path for class-specific output and page styles.
const TITLE_RE = /\\maketitle\b/;
const RESCUE_STRUCTURAL_SINKS = new Set([
  'includepdf',
  'maketitle',
  'multicols',
  'multicols*',
  'paracol',
  'longtable',
  'landscape',
  'mdframed',
  'framed',
  'shaded',
  'wrapfigure',
  'wraptable',
  'tcolorbox',
]);

function skipSpace(source, at) {
  while (at < source.length && /\s/.test(source[at])) at++;
  return at;
}

function readBalanced(source, at, open, close) {
  if (source[at] !== open) return null;
  let depth = 0;
  for (let i = at; i < source.length; i++) {
    if (source[i] === '\\') {
      i++; // escaped delimiters do not close the TeX argument
      continue;
    }
    if (source[i] === open) depth++;
    else if (source[i] === close && --depth === 0) {
      return { value: source.slice(at + 1, i), end: i + 1 };
    }
  }
  return null;
}

/** Find custom tcolorbox environments whose option argument enables
 * `breakable`. Definitions are commonly formatted across many lines, so
 * a line-bounded regex misses the normal form used by TeX documents.
 * The xparse forms (\DeclareTColorBox & co.) take an argument
 * specification in braces where \newtcolorbox takes [n][default]. */
export function collectBreakableTcolorboxNames(preamble) {
  const source = stripComments(preamble);
  const names = [];
  const declarations =
    /\\(newtcolorbox|renewtcolorbox|newtcbtheorem|renewtcbtheorem|DeclareTColorBox|NewTColorBox|RenewTColorBox|ProvideTColorBox)\b/g;
  for (const match of source.matchAll(declarations)) {
    const theorem = /tcbtheorem$/.test(match[1]);
    const xparse = /TColorBox$/.test(match[1]);
    let at = skipSpace(source, match.index + match[0].length);
    if (source[at] === '[') {
      const initial = readBalanced(source, at, '[', ']');
      if (!initial) continue;
      at = skipSpace(source, initial.end);
    }
    const name = readBalanced(source, at, '{', '}');
    if (!name || !/^[A-Za-z@0-9]+$/.test(name.value)) continue;
    at = skipSpace(source, name.end);
    if (xparse) {
      const spec = readBalanced(source, at, '{', '}');
      if (!spec) continue;
      at = skipSpace(source, spec.end);
    }
    while (source[at] === '[') {
      const optional = readBalanced(source, at, '[', ']');
      if (!optional) break;
      at = skipSpace(source, optional.end);
    }
    if (theorem) {
      const displayName = readBalanced(source, at, '{', '}');
      if (!displayName) continue;
      at = skipSpace(source, displayName.end);
    }
    const options = readBalanced(source, at, '{', '}');
    if (options && /\bbreakable\b(?!\s*=\s*false\b)/.test(options.value)) names.push(name.value);
  }
  // An environment that only wraps a breakable box splits like one. Books
  // define their code and example boxes this way when the box needs
  // arguments a tcolorbox declaration cannot take:
  //   \NewDocumentEnvironment{codebox}{ O{} }{\begin{tcolorbox}[breakable,...]}{\end{tcolorbox}}
  // A wrapper of a wrapper is found on the next round.
  // So does a command that opens and closes one around its argument; it is
  // listed with its backslash:
  //   \NewDocumentCommand{\note}{ +m }{\begin{codebox}#1\end{codebox}}
  const wrappers =
    /\\(NewDocumentEnvironment|DeclareDocumentEnvironment|RenewDocumentEnvironment|ProvideDocumentEnvironment|newenvironment|renewenvironment|NewDocumentCommand|DeclareDocumentCommand|RenewDocumentCommand|ProvideDocumentCommand|newcommand|renewcommand|providecommand)(?![A-Za-z@])\*?/g;
  const opensBreakable = (code) => {
    for (const open of code.matchAll(/\\(?:begin\s*\{tcolorbox\}|tcolorbox\b)\s*/g)) {
      const options = readBalanced(code, open.index + open[0].length, '[', ']');
      if (options && /\bbreakable\b(?!\s*=\s*false\b)/.test(options.value)) return true;
    }
    return names.some((known) => code.includes(`\\begin{${known}}`) ||
      new RegExp(`\\\\${known.replace(/^\\/, '')}(?![A-Za-z@])`).test(code));
  };
  for (let round = 0; round < 3; round++) {
    const before = names.length;
    for (const match of source.matchAll(wrappers)) {
      let at = skipSpace(source, match.index + match[0].length);
      const command = /ommand$/.test(match[1]);
      const bare = command ? /^\\[A-Za-z@]+/.exec(source.slice(at, at + 80))?.[0] : null;
      const name = bare ? { value: bare, end: at + bare.length } : readBalanced(source, at, '{', '}');
      if (command && name) name.value = name.value.trim();
      if (!name || !(command ? /^\\[A-Za-z@]+$/ : /^[A-Za-z@0-9]+$/).test(name.value) || names.includes(name.value)) continue;
      at = skipSpace(source, name.end);
      if (/^(?:New|Declare|Renew|Provide)Document/.test(match[1])) {
        const spec = readBalanced(source, at, '{', '}');
        if (!spec) continue;
        at = skipSpace(source, spec.end);
      } else {
        while (source[at] === '[') {
          const optional = readBalanced(source, at, '[', ']');
          if (!optional) break;
          at = skipSpace(source, optional.end);
        }
      }
      const begin = readBalanced(source, at, '{', '}');
      if (begin && opensBreakable(begin.value)) names.push(name.value);
    }
    if (names.length === before) break;
  }
  return [...new Set(names)];
}

/**
 * The text of the packages and classes the preamble loads from the project
 * itself (a local .sty next to main.tex, and what those load in turn).
 * Documents keep their box definitions there: the 316-page sandbox declares
 * all 36 of its tcolorboxes in stypattern2-boxes.sty (tex64-internal #88).
 * TeX-system packages stay out: reading TEXMF would cost a kpathsea walk
 * per preamble, and their breakable boxes are used through \tcolorbox.
 */
export function projectPackageText(preamble, context = {}) {
  const parts = [];
  visitProjectPackages(preamble, context, (_file, text) => parts.push(text));
  return parts.join('\n');
}

export function visitProjectPackages(preamble, { docDir, sourceDir = docDir, overlayDir = null } = {}, onInput, onMissing) {
  if (!docDir) return;
  const seen = new Set();
  const read = (resolved, depth, book = false) => {
    if (!resolved || !isPathInside(docDir, resolved.actualPath) || seen.has(resolved.actualPath)) return;
    seen.add(resolved.actualPath);
    let bytes;
    try { bytes = readFileSync(resolved.readPath); } catch { return; }
    let text = bytes.toString('utf8');
    if (book) { const { preamble: head } = documentBounds(text); text = text.slice(head.start, head.end); }
    onInput(resolved.actualPath, text, bytes);
    visit(text, depth + 1);
  };
  const visit = (text, depth) => {
    if (depth > 6) return;
    const clean = stripComments(text);
    const loads =
      /\\(?:usepackage|RequirePackage|RequirePackageWithOptions|documentclass|LoadClass|LoadClassWithOptions)\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\}/g;
    for (const match of clean.matchAll(loads)) {
      const ext = /documentclass|LoadClass/.test(match[0]) ? '.cls' : '.sty';
      for (const raw of match[1].split(',')) {
        const name = raw.trim();
        if (!name || /[\\#{}]/.test(name)) continue;
        const resolved = resolveProjectInput(name.endsWith(ext) ? name : name + ext, { docDir, sourceDir, overlayDir, onMissing });
        read(resolved, depth);
      }
      if (depth === 0 && match[1].trim() === 'subfiles') {
        const book = bookOfChapter(clean, { docDir, sourceDir });
        if (book) read(resolveProjectInput(book, { docDir, sourceDir, overlayDir, onMissing }), depth, true);
      }
    }
    for (const match of clean.matchAll(/\\input\s*\{([^}]+)\}/g)) {
      const name = match[1].trim();
      const resolved = resolveProjectInput(name, { docDir, sourceDir, overlayDir, extensions: ['.tex', '.sty'], onMissing });
      if (resolved && /\.(?:sty|cls|tex|ltx|def|fd|ldf|clo|cfg|lbx|bbx|cbx)$/i.test(resolved.actualPath)) read(resolved, depth);
    }
  };
  visit(preamble, 0);
}

const namesRe = (names) => {
  const environments = names.filter((name) => name[0] !== '\\');
  const uses = names.filter((name) => name[0] === '\\').map((name) => `\\${name}(?![A-Za-z@])`);
  if (environments.length) uses.push(`\\\\begin\\{(?:${environments.join('|')})\\}`);
  return uses.length ? new RegExp(uses.join('|')) : null;
};

/**
 * Rescue triggers: the static hijack list plus breakable tcolorbox
 * environments the PREAMBLE defines (\newtcolorbox/\newtcbtheorem with
 * a `breakable` option create page-splitting envs under custom names).
 */
/** True when the document redefines \tableofcontents (or a list of figures or
 * tables) to set it in columns: `\begin{multicols}{2}\@starttoc{toc}…`. The
 * source line shows none of it, and on the dormant page a five-page contents
 * list came out as one page. */
export function tocTakesRealPage(text) {
  const source = stripComments(text);
  const redefinition =
    /\\(?:RenewDocumentCommand|DeclareDocumentCommand|renewcommand\*?|def|gdef)\s*\{?\s*\\(?:tableofcontents|listoffigures|listoftables)\b/g;
  for (const match of source.matchAll(redefinition)) {
    const body = source.slice(match.index, match.index + 2000);
    const stop = body.search(/\n\s*\n\s*\\(?:RenewDocumentCommand|DeclareDocumentCommand|NewDocumentCommand|renewcommand|newcommand|def)\b/);
    if (/\\begin\s*\{(?:multicols\*?|paracol)\}|\\twocolumn\b/.test(stop > 0 ? body.slice(0, stop) : body)) return true;
  }
  return false;
}

const TOC_RE = /\\(?:tableofcontents|listoffigures|listoftables)\b/;

export function needsRescue(text, {
  preHash,
  breakableFor,
  breakableRe,
  packageBreakableRe = null,
  source,
  packageText = () => '',
  structuralSinks = [],
  tocRealPage = false,
  sideways = null,
}) {
  const live = stripComments(text); // `% \begin{longtable}` must not cost a rescue
  const aliasNeedsRescue = structuralSinks.some((sink) => RESCUE_STRUCTURAL_SINKS.has(sink));
  if (breakableFor !== preHash) {
    const src = source() ?? '';
    const b = documentBounds(src);
    const pre = src.slice(b.preamble.start, b.preamble.end);
    const names = collectBreakableTcolorboxNames(pre);
    breakableRe = namesRe(names);
    // Boxes a project package declares: most instances fit where they
    // stand, and the fast path is exact for those. Rescuing all of them
    // would cost one isolated compile each (570 on the 316-page sandbox);
    // queueMovedOffsets rescues only the instances that do not fit from
    // their entry offset, where the real run splits them.
    const packages = packageText(pre);
    const packageNames = collectBreakableTcolorboxNames(packages)
      .filter((name) => !names.includes(name));
    packageBreakableRe = namesRe(packageNames);
    tocRealPage = tocTakesRealPage(pre) || tocTakesRealPage(packages);
    sideways = sidewaysPreamble(pre, packages);
    breakableFor = preHash;
  }
  if (!sideways) {
    // (a caller that keeps no state for it)
    const src = source() ?? '';
    const b = documentBounds(src);
    const pre = src.slice(b.preamble.start, b.preamble.end);
    sideways = sidewaysPreamble(pre, packageText(pre));
  }
  const state = { breakableFor, breakableRe, packageBreakableRe, tocRealPage, sideways };
  if (tocRealPage && TOC_RE.test(live)) return { needs: true, ...state };
  if (aliasNeedsRescue || OUTPUT_HIJACK_RE.test(live) || sidewaysNeedsRescue(live, structuralSinks, sideways, source) ||
      TITLE_RE.test(live)) {
    return { needs: true, ...state };
  }
  return { needs: breakableRe ? breakableRe.test(live) : false, ...state };
}

const TABULARRAY_LONG_RE = /\\begin\s*\{(?:longtblr|longtabs)\}/g;

// Environments whose body TeX reads as characters (segmenter.js keeps the
// same list for the document bounds), and the names the preamble gives such
// environments (engine.literalEnvs: lstnewenvironment, newminted …).
const LITERAL_TABLE_ENVS = new Set([
  'verbatim', 'verbatim*', 'Verbatim', 'Verbatim*', 'BVerbatim', 'BVerbatim*',
  'LVerbatim', 'LVerbatim*', 'SaveVerbatim', 'VerbatimOut', 'lstlisting', 'minted',
  'filecontents', 'filecontents*', 'comment', 'tcblisting',
]);

// `text` with what TeX does not execute left out: comments, the bodies of
// literal environments and inline code (\verb, \lstinline, \mintinline,
// \detokenize{…}, \string). A manual that shows a table's source in a
// verbatim block opened no table, and the block was split in an isolated
// compile that also lost the \small the body had set (tex64-internal #148,
// Astra 22). (`found` collects the literal environments left out.)
function executedText(text, literalEnvs = null, found = null) {
  const src = String(text ?? '');
  let out = '';
  let kept = 0;
  const skip = (from, to) => {
    out += src.slice(kept, from) + ' ';
    kept = to;
  };
  const tokens = /%|\\(?:[A-Za-z@]+|[\s\S])/g;
  const argument = /\s*\{([^{}\\%]*)\}/y;
  for (let token; (token = tokens.exec(src));) {
    if (token[0] === '%') {
      const newline = src.indexOf('\n', tokens.lastIndex);
      const end = newline < 0 ? src.length : newline;
      skip(token.index, end);
      tokens.lastIndex = end;
      continue;
    }
    const name = token[0].slice(1);
    if (name === 'begin') {
      argument.lastIndex = tokens.lastIndex;
      const env = argument.exec(src)?.[1]?.trim();
      if (env && (LITERAL_TABLE_ENVS.has(env) || literalEnvs?.has?.(env))) {
        found?.push(env);
        const close = src.indexOf(`\\end{${env}}`, argument.lastIndex);
        const end = close < 0 ? src.length : close + env.length + 6;
        skip(token.index, end);
        tokens.lastIndex = end;
      }
      continue;
    }
    const literal = inlineLiteral(src, { name, end: tokens.lastIndex }, src.length);
    if (literal) {
      skip(token.index, literal.after);
      tokens.lastIndex = Math.max(tokens.lastIndex, literal.after);
    }
  }
  return out + src.slice(kept);
}

// ---------------------------------------------------------------------------
// What an isolated compile of a tabularray table lacks (tex64-internal #148,
// Astra 22–23). It has the preamble and the counters, not what the body did
// before the table: a \SetTblrInner, a \small, a \sisetup that rounds, a
// \newcommand{\gaugeunit}{cm} the rows use. A table is split there only when
// that provably does not matter: the body before it defines and sets nothing
// that lasts (bodyRisk), and the table names only what the preamble defines
// or what LaTeX and the common packages give (tableRisk). Anything else keeps
// TeX's own box, as ca21f57 did. The lists say what is known to be harmless
// or known to set something; a command that sets something under another
// name is caught by the shape of its name (\…set…, \new…, \Declare…, expl3
// assignments) or, used in the table, by the table's list.
//
// One kind of setting is let through (bodyState's targets, readsTargets): an
// assignment whose every target is a variable the preamble made itself
// (\newcount, \newlength, \newif, \…_new:N, a pgfkeys `.store in` of a family
// it declared) or an expl3 scratch variable (\l_tmpa_tl …), when nothing that
// runs in the table can read it: neither the table, nor the preamble's
// commands it uses, nor the preamble's own settings and hooks (\SetTblrInner,
// \NewColumnType, \AtBeginEnvironment … : defs.exposed) name it, and the table
// uses no command whose code cannot be read. A macro that counts with a
// register of its own (\k=0 \loop\advance\k …) or stores a key of its own
// family (\pgfkeys{/sink,desk=core}) then no longer holds every later table
// to TeX's box (the #148 handbook).
//
// (Astra 24) The compile sets the table's whole block, so the text before and
// after the table is checked as the table is (tableState). A definition's
// code includes its argument specification and defaults (\newcommand's
// [default], xparse's O{…} D<>{…} E{…}{…}); \let and \NewCommandCopy copy the
// meaning of the moment; \providecommand keeps the meaning a name has, and
// one the preamble did not give may be a package's (opaque). The compile is
// given the counters of engine.counters with the previous block's values, not
// what the body changed in how they print (\counterwithin, \appendix): those
// count as settings, and a table is split only where its number prints from
// the preamble and those counters (counterRisk). A \label, a box numbered by a
// package's counter, a literal environment that numbers (lstlisting) or a list
// that resumes in the block read what the body left; they keep TeX's box.

const words = (s) => s.trim().split(/\s+/);

// Commands whose braced arguments TeX sets inside a group of their own.
const GROUPING = new Set(words(`textbf textit textsc texttt textsf textrm textup textsl textmd
  textnormal emph underline mbox makebox fbox framebox parbox raisebox footnote footnotetext
  marginpar caption captionof part chapter section subsection subsubsection paragraph
  subparagraph title author date thanks textcolor colorbox fcolorbox text ensuremath hbox vbox
  vtop scalebox rotatebox resizebox reflectbox textsuperscript textsubscript foreignlanguage
  MakeUppercase MakeLowercase`));

// Declarations that last to the end of the group they stand in: the font, its
// size and colour, the paragraph's alignment and spacing.
const SWITCHES = new Set(words(`tiny scriptsize footnotesize small normalsize large Large LARGE
  huge Huge fontsize selectfont usefont fontfamily fontseries fontshape fontencoding linespread
  rmfamily sffamily ttfamily gtfamily mcfamily bfseries mdseries itshape slshape scshape upshape
  em normalfont bf it rm sf tt sl sc color normalcolor centering raggedright raggedleft
  RaggedRight RaggedLeft Centering boldmath unboldmath frenchspacing nonfrenchspacing sloppy
  fussy obeylines obeyspaces singlespacing onehalfspacing doublespacing kanjifamily
  kanjiseries kanjishape mathversion`));

// Local definitions and assignments: they last where they stand, so only
// outside every group do they reach the table.
const LOCAL_DEFINES = new Set(words(`def edef let futurelet newcommand renewcommand
  providecommand newenvironment renewenvironment chardef mathchardef countdef dimendef skipdef
  muskipdef toksdef pgfkeys pgfqkeys pgfkeysalso catcode uccode lccode sfcode mathcode delcode
  makeatletter makeatother advance multiply divide setlength addtolength settowidth settoheight
  settodepth settototalheight setbox sbox savebox setstretch @namedef`));

// Definitions and settings that may reach past their group: global ones,
// files read in, hooks, and whatever is named like a declaration.
// (and what changes how counters print or reset, or how pages break, under a
// name that does not say so: the caption after \counterwithin{table}{section}
// reads 表1.1, the isolated compile's 表1)
const GLOBAL_DEFINES = new Set(words(`gdef xdef global input include InputIfFileExists import
  subimport inputfrom subinputfrom includefrom subincludefrom subfile subfileinclude usepackage
  RequirePackage hyphenation selectlanguage rowcolors arrayrulecolor doublerulesepcolor geometry
  pagecolor nopagecolor colorlet counterwithin counterwithout numberwithin appendix mainmatter
  frontmatter backmatter pagenumbering raggedbottom flushbottom enlargethispage twocolumn
  onecolumn graphicspath urlstyle allowdisplaybreaks`));
const DECLARES = /set|^(?:new|renew|provide|declare|Declare|New|Renew|Provide|Def|def|Let|use|Use|add|Add|patch|xpatch|apptocmd|pretocmd|robustify|At[A-Z]|RemoveFrom|cs[gex]?def|cslet|letcs|g?(?:app|pre)to|[ex](?:app|pre)to|every|after)/i;
// (expl3: assignments by the shape of the name, global ones by their g)
const EXPL_GLOBAL = /(?:^|_)(?:g(?:set|put|clear|concat|pop|push|incr|decr|zero|add|sub|remove|insert|map_variable)|new|const)(?:_|:|$)/;
const EXPL_LOCAL = /(?:^|_)(?:set|put|get|clear|concat|pop|push|incr|decr|zero|add|sub|remove|insert|map_variable)(?:_|:|$)/;

// Internal parameters set without "=" (\parindent0pt, \tabcolsep 2pt).
const PARAMS = new Set(words(`parindent parskip baselineskip lineskip lineskiplimit tabcolsep
  arrayrulewidth doublerulesep extrarowheight tolerance pretolerance emergencystretch hsize
  vsize linewidth columnwidth textwidth textheight leftskip rightskip parfillskip spaceskip
  xspaceskip fboxsep fboxrule hfuzz vfuzz hbadness vbadness looseness clubpenalty widowpenalty
  interlinepenalty brokenpenalty kanjiskip xkanjiskip abovecaptionskip belowcaptionskip
  intextsep textfloatsep floatsep jot arraycolsep`));

// What a table may name: LaTeX's text and math, tabularray's own commands,
// siunitx, graphicx, xcolor, references. An isolated compile has these as the
// body has them (with the preamble's settings).
const KNOWN = new Set(words(`begin end item textbf textit textsc texttt textsf textrm textup
  textsl textmd textnormal emph underline mbox makebox fbox framebox parbox raisebox hspace
  vspace hfill vfill hss quad qquad enspace enskip thinspace negthinspace newline linebreak
  nolinebreak par noindent indent ldots dots cdots TeX LaTeX LaTeXe today ref pageref eqref
  cite citep citet label footnote footnotemark footnotetext url href hyperref autoref nameref
  cref Cref crefrange includegraphics scalebox rotatebox resizebox reflectbox textcolor color
  colorbox fcolorbox ensuremath text textsuperscript textsubscript textdegree textpm texttimes
  textmu textohm textendash textemdash textbullet textperiodcentered textasciitilde
  textbackslash textbar textless textgreater textregistered texttrademark copyright S P dag
  ddag pounds euro textyen textcelsius checkmark relax strut smallskip medskip bigskip break
  nobreak allowbreak null hphantom vphantom phantom smash rule linewidth textwidth columnwidth
  hsize leavevmode tabularnewline hline cline toprule midrule bottomrule cmidrule addlinespace
  specialrule morecmidrules SetCell SetCells SetRow SetRows SetColumn SetColumns SetHline
  SetHlines SetVline SetVlines SetChild TblrNote TblrOverlap TblrParbox num SI si qty unit ang
  numlist numrange qtylist qtyrange SIlist SIrange tablenum complexnum complexqty kilo mega
  giga tera milli micro nano pico centi deci deca hecto metre meter second gram kilogram
  newton pascal joule watt volt ampere ohm hertz kelvin celsius degreeCelsius percent per
  squared cubed square cubic litre liter minute hour day degree arcminute arcsecond mole
  candela becquerel coulomb farad henry siemens tesla weber lux lumen gray sievert hectare
  tonne bar decibel electronvolt km cm mm um nm kg mg ms us ns Hz kHz MHz GHz kN Pa kPa MPa
  GPa kJ kW MW mV kV mA uA mL ml alpha beta gamma delta epsilon varepsilon zeta eta theta
  vartheta iota kappa lambda mu nu xi pi varpi rho varrho sigma varsigma tau upsilon phi varphi
  chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega pm mp times div
  cdot circ bullet ast star leq geq neq le ge ne approx sim simeq equiv cong propto infty
  partial nabla sum prod int oint frac dfrac tfrac sqrt left right middle big Big bigg Bigg
  bigl bigr Bigl Bigr mathrm mathbf mathit mathsf mathtt mathcal mathbb mathfrak boldsymbol bm
  operatorname log ln exp sin cos tan sec csc cot arcsin arccos arctan sinh cosh tanh min max
  lim sup inf det gcd deg to rightarrow leftarrow Rightarrow Leftarrow leftrightarrow
  Leftrightarrow longrightarrow mapsto uparrow downarrow in notin ni subset subseteq supset
  supseteq cup cap setminus emptyset varnothing forall exists nexists neg lnot land lor wedge
  vee vdots ddots prime ell hbar Re Im angle triangle overline underbrace overbrace hat bar
  vec dot ddot tilde widehat widetilde check breve acute grave limits nolimits displaystyle
  textstyle scriptstyle scriptscriptstyle mid vert lvert rvert Vert lVert rVert langle rangle
  lfloor rfloor lceil rceil perp parallel colon sharp flat natural dagger ddagger oplus otimes
  odot ominus c v u H r k d b t o O i j l L ae AE oe OE aa AA ss part chapter section subsection
  subsubsection paragraph`));
const TABLE_ENVS = new Set(words(`longtblr longtabs tblr talltblr tabular tabular* tabularx array
  minipage itemize enumerate description center flushleft flushright math displaymath equation
  equation* align align* gathered aligned cases matrix pmatrix bmatrix vmatrix Vmatrix
  smallmatrix split tiny scriptsize footnotesize small normalsize large Large`));
// (names that look like declarations and are not)
const HARMLESS = new Set(words(`newpage newline subset subseteq supset supseteq emptyset
  varnothing setminus smallsetminus subsetneq supsetneq nsubseteq nsupseteq sqsubset sqsupset
  sqsubseteq sqsupseteq Subset Supset addvspace addcontentsline addplot addlegendentry usebox
  useasboundingbox`));
const MATH_ENVS = new Set(words(`math displaymath equation equation* align align* gather gather*
  multline multline* flalign flalign* alignat alignat* eqnarray eqnarray*`));

// The variables a preamble makes, and the setters \newif makes with them.
const REGISTERS = /^(?:newcount|newdimen|newskip|newmuskip|newtoks|newbox|newlength|newsavebox)$/;
const EXPL_NEW = /^(?:tl|str|seq|clist|prop|int|dim|skip|muskip|fp|bool|box|coffin|intarray|fparray|toks)_new:[Nc]$/;
const SCRATCH = /^[lg]_tmp[ab]_[a-z]+$/;
// (expl3 modules whose assignments set the variables they are given)
const EXPL_VARIABLES = new Set(words(`tl str seq clist prop int dim skip muskip fp bool box hbox vbox
  coffin intarray fparray toks`));
const LENGTH_SETTERS = new Set(words(`setlength addtolength settowidth settoheight settodepth
  settototalheight`));
// TeX's and LaTeX's own parameters and font state: never a variable of the
// preamble's, even where it is named like one.
const TEX_PARAMS = new Set(words(`pretolerance tolerance hbadness vbadness linepenalty
  hyphenpenalty exhyphenpenalty binoppenalty relpenalty clubpenalty widowpenalty
  displaywidowpenalty brokenpenalty predisplaypenalty postdisplaypenalty interlinepenalty
  floatingpenalty outputpenalty doublehyphendemerits finalhyphendemerits adjdemerits looseness
  mag fam escapechar endlinechar newlinechar language lefthyphenmin righthyphenmin uchyph
  globaldefs holdinginserts maxdepth splitmaxdepth boxmaxdepth delimitershortfall
  nulldelimiterspace scriptspace mathsurround hangindent hangafter hoffset voffset topskip
  splittopskip tabskip abovedisplayskip belowdisplayskip abovedisplayshortskip
  belowdisplayshortskip thinmuskip medmuskip thickmuskip everypar everymath everydisplay
  everyhbox everyvbox everycr everyeof baselinestretch arraystretch f@size f@family f@series
  f@shape f@baselineskip`));
// What may read or write a name the source does not spell out.
const PGF_KEYS = new Set(words(`pgfkeys pgfqkeys pgfkeysalso pgfqkeysalso pgfkeysvalueof
  pgfkeysgetvalue pgfkeyssetvalue pgfkeyslet pgfkeysdef pgfkeysedef tikzset pgfset pgfplotsset
  tcbset`));
const CONSTRUCTS = new Set(words(`@nameuse nameuse csuse use:c cs:w ifcsdef ifcsundef ifcsmacro
  ifcsvoid csletcs cslet letcs`));

// The counters an isolated compile is given (iso-context.js: the previous
// block's exit values of engine.counters, engine-v3.js BASE_COUNTERS and the
// preamble's \newcounter and \newtheorem; this list stands in where no list
// is given). It is given the preamble, so how they print is the preamble's.
const PASSED_COUNTERS = words(`part chapter section subsection subsubsection paragraph equation
  figure table footnote`);
// What a counter's printed form may use: its value, another counter's.
const COUNTER_ARGS = new Set(words('arabic roman Roman alph Alph fnsymbol value'));
const COUNTER_FORMS = new Set(words(`@arabic @roman @Roman @alph @Alph @fnsymbol number the
  romannumeral relax space @empty protect`));
// Literal environments an isolated compile sets as the body does: they keep
// no state across the document (lstlisting and minted number their captions
// and lines, fancyvrb's firstnumber=last continues).
const PLAIN_LITERAL = new Set(['verbatim', 'verbatim*', 'comment']);

const preambleVariable = (name, defs) =>
  (defs.created.has(name) || SCRATCH.test(name)) &&
  !PARAMS.has(name) && !SWITCHES.has(name) && !TEX_PARAMS.has(name);

const blank = (t) => t?.t === 'text' && !/\S/.test(t.s);
const nextAt = (toks, j) => {
  while (blank(toks[j])) j++;
  return j;
};
// a balanced {…} (or […], braces inside it balanced) at j: [inner, after]
function braced(toks, j) {
  j = nextAt(toks, j);
  if (toks[j]?.t !== '{') return [null, j];
  for (let k = j, depth = 0; k < toks.length; k++) {
    if (toks[k].t === '{') depth++;
    else if (toks[k].t === '}' && --depth === 0) return [toks.slice(j + 1, k), k + 1];
  }
  return [null, toks.length];
}
function bracketed(toks, j) {
  j = nextAt(toks, j);
  if (toks[j]?.t !== '[') return [null, j];
  for (let k = j + 1, depth = 0; k < toks.length; k++) {
    if (toks[k].t === '{') depth++;
    else if (toks[k].t === '}') depth--;
    else if (toks[k].t === ']' && depth === 0) return [toks.slice(j + 1, k), k + 1];
  }
  return [null, toks.length];
}
const plain = (inner) =>
  inner && inner.every((t) => t.t === 'text') ? inner.map((t) => t.s).join('').trim() || null : null;
// a name given as \name or {\name}: [name, index of its token, index after]
function nameAt(toks, j) {
  j = nextAt(toks, j);
  if (toks[j]?.t === 'cs') return [toks[j].name, j, j + 1];
  if (toks[j]?.t !== '{') return [null, -1, j];
  const k = nextAt(toks, j + 1);
  const close = nextAt(toks, k + 1);
  if (toks[k]?.t !== 'cs' || toks[close]?.t !== '}') return [null, -1, j];
  return [toks[k].name, k, close + 1];
}

// A key list split at the commas outside braces, and an item's key (the text
// before "=", null where it is not plain text) and value.
function keyItems(inner) {
  const items = [[]];
  let depth = 0;
  for (const t of inner) {
    if (t.t === '{') depth++;
    else if (t.t === '}') depth--;
    if (t.t === 'text' && depth === 0 && t.s.includes(',')) {
      t.s.split(',').forEach((part, k) => {
        if (k) items.push([]);
        if (part) items.at(-1).push({ t: 'text', s: part });
      });
    } else items.at(-1).push(t);
  }
  return items.filter((item) => item.some((t) => !blank(t)));
}
function keyOf(item) {
  let key = '';
  for (let k = 0; k < item.length; k++) {
    const t = item[k];
    if (t.t !== 'text') return { key: null, value: item, eq: false };
    const eq = t.s.indexOf('=');
    if (eq >= 0) return { key: (key + t.s.slice(0, eq)).trim(), value: [{ t: 'text', s: t.s.slice(eq + 1) }, ...item.slice(k + 1)], eq: true };
    key += t.s;
  }
  return { key: key.trim(), value: [], eq: false };
}

// The preamble's \pgfkeys: families it declares (/sink/.is family) and keys
// that only store their value (desk/.store in=\SinkDesk). A key given any other
// handler (.code, .style …) runs code and is never let through.
function declareKeys(items, family, defs) {
  const { pgf } = defs;
  let cur = family === '/' ? '' : family;
  for (const item of items) {
    const { key, value, eq } = keyOf(item);
    if (key === null) {
      for (const t of item) if (t.t === 'cs') defs.exposed.add(t.name);
      continue;
    }
    const fam = /^(\/.*?)\/\.is family$/.exec(key);
    if (fam && !eq) {
      pgf.families.add(fam[1].trim());
      continue;
    }
    if (!eq && key.startsWith('/') && !key.includes('/.')) {
      cur = key;
      continue;
    }
    const handler = /^(.*?)\/\.([A-Za-z][A-Za-z ]*)$/.exec(key);
    if (handler) {
      const path = handler[1].startsWith('/') ? handler[1].trim() : `${cur}/${handler[1].trim()}`;
      const how = handler[2].trim();
      const cs = value.filter((t) => !blank(t));
      if (how === 'store in' && cs.length === 1 && cs[0].t === 'cs' && !pgf.unsafe.has(path)) {
        pgf.stores.set(path, cs[0].name);
        defs.created.set(cs[0].name, 'pgfkeys');
        continue;
      }
      if (how !== 'default' && how !== 'initial') {
        pgf.unsafe.add(path);
        pgf.stores.delete(path);
      }
    }
    for (const t of value) if (t.t === 'cs') defs.exposed.add(t.name);
  }
}

// What the items of a key list in `family` store: the targets of keys that
// only store (no paths, no handlers), and items that are a macro's #n (passed
// on to where it is used); null for anything else.
function keysFor(items, family, defs) {
  const out = { targets: [], at: [], params: [] };
  for (const item of items) {
    const { key } = keyOf(item);
    if (key === null) return null;
    const param = /^#(\d)$/.exec(key);
    if (param) {
      out.params.push({ n: Number(param[1]), family });
      continue;
    }
    const target = /[/.#\\]/.test(key) ? null : defs.pgf.stores.get(`${family}/${key}`);
    if (!target) return null;
    out.targets.push(target);
  }
  return out;
}

function pgfAssign(toks, i, defs) {
  let k = i + 1;
  let family = null;
  if (toks[i].name === 'pgfqkeys') {
    const [path, after] = braced(toks, k);
    family = plain(path);
    if (!family) return null;
    k = after;
  }
  const [inner] = braced(toks, k);
  if (!inner) return null;
  let items = keyItems(inner);
  if (!family) {
    const first = items[0] ? keyOf(items[0]) : null;
    if (!first || first.key === null || first.eq) return null;
    family = first.key;
    items = items.slice(1);
  }
  return defs.pgf.families.has(family) ? keysFor(items, family, defs) : null;
}

// An expl3 assignment to the variables it is given (its N and c arguments).
function explAssign(toks, i) {
  const name = toks[i].name;
  const colon = name.lastIndexOf(':');
  if (colon < 0 || !(EXPL_LOCAL.test(name) || EXPL_GLOBAL.test(name))) return null;
  if (/(?:^|_)(?:new|const)(?:_|:|$)/.test(name) || !EXPL_VARIABLES.has(name.split('_')[0])) return null;
  const out = { targets: [], at: [] };
  let j = i + 1;
  for (const arg of name.slice(colon + 1)) {
    j = nextAt(toks, j);
    if (arg === 'N' || arg === 'V') {
      if (toks[j]?.t !== 'cs') return null;
      if (arg === 'N') {
        out.targets.push(toks[j].name);
        out.at.push(j);
      }
      j++;
    } else if (arg === 'c') {
      const [inner, after] = braced(toks, j);
      const target = plain(inner);
      if (!target) return null;
      out.targets.push(target);
      j = after;
    } else if ('nvoxefTF'.includes(arg)) {
      if (toks[j]?.t === '{') {
        const [inner, after] = braced(toks, j);
        if (!inner) return null;
        j = after;
      } else if (toks[j]?.t === 'cs') j++;
      else return null;
    } else return null;
  }
  return out;
}

/** The variables an assignment at toks[i] sets ({targets, at: their token
 * indexes, params: key lists passed on}), or null where i does not start one
 * this file can follow to its targets. */
function assignAt(toks, i, defs) {
  const tok = toks[i];
  const name = tok.name;
  if (name === 'global') {
    const j = nextAt(toks, i + 1);
    return toks[j]?.t === 'cs' && toks[j].name !== 'global' ? assignAt(toks, j, defs) : null;
  }
  if (name === 'advance' || name === 'multiply' || name === 'divide' || name === 'setbox') {
    const j = nextAt(toks, i + 1);
    return toks[j]?.t === 'cs' ? { targets: [toks[j].name], at: [j] } : null;
  }
  if (LENGTH_SETTERS.has(name) || name === 'sbox' || name === 'savebox') {
    const [target, at] = nameAt(toks, i + 1);
    return target ? { targets: [target], at: [at] } : null;
  }
  if (defs.setters.has(name)) return { targets: [defs.setters.get(name)], at: [] };
  if (name === 'pgfkeys' || name === 'pgfqkeys') return pgfAssign(toks, i, defs);
  if (name.includes(':')) return explAssign(toks, i);
  if (tok.assign) return { targets: [name], at: [i] };
  return null;
}

// xparse's argument specification, as far as arguments can be found at a
// use (m, o, O{…}, s); null for any other.
function xparseSpec(inner) {
  const out = [];
  for (let k = 0; k < inner.length; k++) {
    const t = inner[k];
    if (t.t === 'text') {
      for (const ch of t.s) {
        if (/[\s+!]/.test(ch)) continue;
        if (ch === 'm' || ch === 's') out.push({ k: ch });
        else if (ch === 'o') out.push({ k: 'o', d: [] });
        else if (ch === 'O') out.push({ k: 'o', d: undefined });
        else return null;
      }
    } else if (t.t === '{' && out.at(-1)?.k === 'o' && out.at(-1).d === undefined) {
      const [d, after] = braced(inner, k);
      if (!d) return null;
      out.at(-1).d = d;
      k = after - 1;
    } else return null;
  }
  return out.some((a) => a.d === undefined && a.k === 'o') ? null : out;
}

// The arguments of a use of a command at toks[i] (null where they cannot be
// told apart).
function callArgs(toks, i, spec) {
  if (!spec) return null;
  const args = [];
  let j = i + 1;
  for (const a of spec) {
    j = nextAt(toks, j);
    if (a.k === 's') {
      if (toks[j]?.t === 'text' && toks[j].s.trim() === '*') j++;
      else if (toks[j]?.t === 'text' && toks[j].s.trimStart().startsWith('*')) return null;
      args.push([]);
    } else if (a.k === 'o') {
      if (toks[j]?.t === '[') {
        const [inner, after] = bracketed(toks, j);
        if (!inner) return null;
        args.push(inner);
        j = after;
      } else args.push(a.d);
    } else if (toks[j]?.t === '{') {
      const [inner, after] = braced(toks, j);
      if (!inner) return null;
      args.push(inner);
      j = after;
    } else if (toks[j]?.t === 'cs') {
      args.push([toks[j]]);
      j++;
    } else return null;
  }
  return args;
}

/** The tokens of executed TeX source: control sequences (with whether "="
 * follows), environment opens and closes, braces, brackets, math shifts and
 * runs of other text. In expl3 syntax `_` and `:` are letters. */
function texTokens(src) {
  const out = [];
  const space = (k) => {
    while (k < src.length && /\s/.test(src[k])) k++;
    return k;
  };
  let expl = false;
  for (let i = 0; i < src.length;) {
    const ch = src[i];
    if (ch === '\\') {
      const letter = expl ? /[A-Za-z@_:]/ : /[A-Za-z@]/;
      let j = i + 1;
      if (j < src.length && letter.test(src[j])) while (j < src.length && letter.test(src[j])) j++;
      else j = Math.min(src.length, j + 1);
      const name = src.slice(i + 1, j);
      if (name === 'ExplSyntaxOn') expl = true;
      else if (name === 'ExplSyntaxOff') expl = false;
      if (name === 'begin' || name === 'end') {
        const env = /^\s*\{([^{}\\]*)\}/.exec(src.slice(j, j + 200));
        if (env) {
          out.push({ t: name, name: env[1].trim() });
          i = j + env[0].length;
          continue;
        }
      }
      const k = space(j);
      out.push({ t: 'cs', name, assign: src[k] === '=', next: src[k] ?? '' });
      i = j;
    } else if ('{}[]$'.includes(ch)) {
      out.push({ t: ch });
      i++;
    } else {
      let j = i + 1;
      while (j < src.length && !'\\{}[]$'.includes(src[j])) j++;
      out.push({ t: 'text', s: src.slice(i, j) });
      i = j;
    }
  }
  return out;
}

/** The commands and environments the preamble defines, with their code as
 * tokens (null where the definition is a package's: \newtcolorbox …) and how
 * their arguments are given; the variables it makes (`created`, \newif's
 * setters, pgfkeys families and the keys that only store); and the names its
 * own code outside those definitions uses (`exposed`: settings and hooks that
 * may run in a table), other than variables it assigns there and then. */
export function preambleDefinitions(preamble, literalEnvs = null, counters = null) {
  const toks = texTokens(executedText(preamble, literalEnvs));
  const commands = new Map();
  const environments = new Map();
  const specs = new Map();
  const defs = {
    commands, environments, specs, created: new Map(), setters: new Map(),
    pgf: { families: new Set(), stores: new Map(), unsafe: new Set() },
    exposed: new Set(), exposedOpaque: null, summaries: new Map(), tableChecks: new Map(), reach: null,
    // (\providecommand'd names: a package may hold the meaning; environments
    // a package numbers; \counterwithin parents; tabularray's templates)
    provided: new Set(), providedEnvs: new Set(), numbered: new Map(), within: new Map(), withinOpaque: null,
    templates: [], counters: null,
  };
  const declared = [];
  // (the code of a definition holds its argument specification and its
  // defaults: \newcommand{\campaign}[1][\number\surveyyear]{#1} reads the
  // register as surely as its body would. \providecommand keeps a meaning
  // the name has.)
  const define = (name, code, spec, provide) => {
    if (provide && commands.has(name)) return;
    commands.set(name, code);
    specs.set(name, spec);
    if (provide) defs.provided.add(name);
    else defs.provided.delete(name);
  };
  const defineEnv = (name, code, provide) => {
    if (provide && environments.has(name)) return;
    environments.set(name, code);
    if (provide) defs.providedEnvs.add(name);
    else defs.providedEnvs.delete(name);
  };
  const withCode = (lead, body) => (body ? [...(lead ?? []), ...body] : null);
  const skip = (i) => {
    while (i < toks.length && toks[i].t === 'text' && /^[\s*]*$/.test(toks[i].s)) i++;
    return i;
  };
  // a balanced {…} at i: [inner tokens, index after]
  const group = (i) => {
    i = skip(i);
    if (toks[i]?.t !== '{') return [null, i];
    let depth = 0;
    for (let j = i; j < toks.length; j++) {
      if (toks[j].t === '{') depth++;
      else if (toks[j].t === '}' && --depth === 0) return [toks.slice(i + 1, j), j + 1];
    }
    return [null, toks.length];
  };
  const optional = (i) => {
    i = skip(i);
    if (toks[i]?.t !== '[') return i;
    let depth = 0;
    for (let j = i; j < toks.length; j++) {
      if (toks[j].t === '{') depth++;
      else if (toks[j].t === '}') depth--;
      else if (toks[j].t === ']' && depth === 0) return j + 1;
    }
    return toks.length;
  };
  // the command a definition names: \name, {\name} or (c-type) {name}
  const target = (i, csv = false) => {
    i = skip(i);
    if (toks[i]?.t === 'cs') return [toks[i].name, i + 1];
    const [inner, after] = group(i);
    if (!inner) return [null, i];
    const cs = inner.find((t) => t.t === 'cs');
    if (cs && !csv) return [cs.name, after];
    return [inner.filter((t) => t.t === 'text').map((t) => t.s).join('').trim() || null, after];
  };
  const envName = (i) => {
    const [inner, after] = group(i);
    return [inner ? inner.filter((t) => t.t === 'text').map((t) => t.s).join('').trim() : null, after];
  };
  // the words of the n arguments ({…} or […]) from i on
  const spanText = (i, n) => {
    let out = '';
    for (let k = i, units = 0; units < n && k < toks.length; units++) {
      k = skip(k);
      if (toks[k]?.t !== '{' && toks[k]?.t !== '[') break;
      const [inner, after] = toks[k].t === '{' ? group(k) : bracketed(toks, k);
      out += ` ${(inner ?? []).map((t) => (t.t === 'text' ? t.s : t.t === 'cs' ? t.name : ' ')).join(' ')}`;
      k = after;
    }
    return out;
  };
  const assigned = new Set();
  let depth = 0;
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    if (tok.t === '{') depth++;
    else if (tok.t === '}') depth = Math.max(0, depth - 1);
    if (tok.t !== 'cs') continue;
    const n = tok.name;
    let name;
    let j;
    if (/^(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|newrobustcmd|renewrobustcmd|providerobustcmd)$/.test(n)) {
      [name, j] = target(i + 1);
      let k = skip(j);
      let count = 0;
      let first = null;
      if (toks[k]?.t === '[') {
        const [inner, after] = bracketed(toks, k);
        count = Number.parseInt(plain(inner) ?? '0', 10) || 0;
        k = skip(after);
        if (toks[k]?.t === '[') [first, k] = bracketed(toks, k);
      }
      const [body, after] = group(k);
      if (name) {
        define(name, withCode(first, body),
          Array.from({ length: count }, (_, x) => (x === 0 && first ? { k: 'o', d: first } : { k: 'm' })), /^provide/.test(n));
      }
      i = after - 1;
    } else if (/^(?:New|Renew|Provide|Declare)(?:Expandable)?DocumentCommand$/.test(n)) {
      [name, j] = target(i + 1);
      const [spec, specEnd] = group(j);
      const [body, after] = group(specEnd);
      if (name) define(name, withCode(spec, body), spec ? xparseSpec(spec) : null, n.startsWith('Provide'));
      i = after - 1;
    } else if (/^[gex]?def$/.test(n) || /^(?:@namedef|cs[gex]?def)$/.test(n)) {
      const named = n.startsWith('@') || n.startsWith('cs');
      if (named) {
        [name, j] = target(i + 1, true);
      } else {
        if (toks[i + 1]?.t !== 'cs') continue;
        name = toks[i + 1].name;
        j = i + 2;
      }
      if (name === 'csname') {
        const close = toks.findIndex((t, k) => k > j && t.t === 'cs' && t.name === 'endcsname');
        if (close < 0) continue;
        name = plain(toks.slice(j, close));
        j = close + 1;
      }
      const from = j;
      while (j < toks.length && toks[j].t !== '{') j++;
      const [body, after] = group(j);
      const params = plain(toks.slice(from, j))?.replace(/\s+/g, '') ?? '';
      if (name) {
        define(name, body, /^(?:#\d)*$/.test(params) ? Array.from({ length: params.length / 2 }, () => ({ k: 'm' })) : null, false);
      } else defs.exposedOpaque ??= `\\${n} with a built name`;
      i = after - 1;
    } else if (/^(?:let|NewCommandCopy|RenewCommandCopy|DeclareCommandCopy|LetLtxMacro)$/.test(n)) {
      // (the meaning at this point, not the source's later one)
      if (toks[nextAt(toks, i + 1)]?.t === 'cs' && toks[nextAt(toks, i + 1)].name === 'csname') {
        const k = nextAt(toks, i + 1);
        const close = toks.findIndex((t, x) => x > k && t.t === 'cs' && t.name === 'endcsname');
        name = close > 0 ? plain(toks.slice(k + 1, close)) : null;
        j = close > 0 ? close + 1 : k + 1;
      } else [name, j] = target(i + 1);
      while (toks[j]?.t === 'text' && /^[\s=]*$/.test(toks[j].s)) j++;
      const [source, after] = target(j);
      if (name) {
        define(name, !source ? null : commands.has(source) ? commands.get(source) : [{ t: 'cs', name: source }],
          source ? specs.get(source) ?? null : null, false);
        if (source && defs.provided.has(source)) defs.provided.add(name);
      } else defs.exposedOpaque ??= `\\${n} with a built name`;
      i = after - 1;
    } else if (/^cs_(?:new|g?set)(?:_protected)?(?:_nopar)?:[Nc]/.test(n)) {
      [name, j] = target(i + 1, n.includes(':c'));
      while (j < toks.length && toks[j].t !== '{') j++;
      const [body, after] = group(j);
      if (name) define(name, body, null, false);
      i = after - 1;
    } else if (/^(?:newenvironment|renewenvironment|provideenvironment)$/.test(n)) {
      [name, j] = envName(i + 1);
      let k = optional(j);
      let first = null;
      if (toks[skip(k)]?.t === '[') [first, k] = bracketed(toks, skip(k));
      const [open, mid] = group(k);
      const [close, after] = group(mid);
      if (name) defineEnv(name, [...(first ?? []), ...(open ?? []), ...(close ?? [])], n.startsWith('provide'));
      i = after - 1;
    } else if (/^(?:New|Renew|Provide|Declare)DocumentEnvironment$/.test(n)) {
      [name, j] = envName(i + 1);
      const [spec, specEnd] = group(j);
      const [open, mid] = group(specEnd);
      const [close, after] = group(mid);
      if (name) defineEnv(name, [...(spec ?? []), ...(open ?? []), ...(close ?? [])], n.startsWith('Provide'));
      i = after - 1;
    } else if (n === 'newtheorem') {
      // (numbered with its own counter or the one it shares, both given to
      // an isolated compile; \newtheorem* numbers nothing)
      const k = nextAt(toks, i + 1);
      const star = toks[k]?.t === 'text' && toks[k].s.trimStart().startsWith('*');
      const [made, after] = envName(i + 1);
      if (!made) continue;
      environments.set(made, null);
      let shared = null;
      if (!star && toks[skip(after)]?.t === '[') shared = plain(bracketed(toks, skip(after))[0]);
      if (!star) {
        defs.numbered.set(made, shared ?? made);
        declared.push(made);
      }
    } else if (/^(?:newtcolorbox|renewtcolorbox|(?:Declare|New|Renew|Provide)TColorBox|newtcbtheorem|NewTcbTheorem|newmdenv|renewmdenv|lstnewenvironment|newfloat|DeclareFloatingEnvironment|newlist|newminted)$/.test(n)) {
      [name] = envName(optional(i + 1));
      if (!name) continue;
      environments.set(name, null);
      // (a counter of the package's own, which an isolated compile is not
      // given: a float type, a tcolorbox theorem, a box with auto counter)
      if (/^(?:newtcbtheorem|NewTcbTheorem|newfloat|DeclareFloatingEnvironment)$/.test(n)) defs.numbered.set(name, null);
      else if (/tcolorbox|TColorBox/.test(n) && /counter|number/i.test(spanText(i + 1, 5))) defs.numbered.set(name, null);
    } else if (/^(?:DeclareMathOperator|DeclareSIUnit|DeclarePairedDelimiter)$/.test(n)) {
      [name, j] = target(i + 1);
      if (name) commands.set(name, null);
      i = j - 1;
    } else if (n === 'newcounter') {
      [name] = envName(i + 1);
      if (name) {
        commands.set(`the${name}`, null);
        declared.push(name);
      }
    } else if (REGISTERS.test(n)) {
      const [made, , after] = nameAt(toks, i + 1);
      if (!made) continue;
      defs.created.set(made, 'register');
      if (n === 'newlength' || n === 'newsavebox') commands.set(made, null);
      i = after - 1;
    } else if (n === 'newif') {
      const k = nextAt(toks, i + 1);
      if (toks[k]?.t !== 'cs' || !/^if./.test(toks[k].name)) continue;
      const made = toks[k].name;
      defs.created.set(made, 'if');
      defs.setters.set(`${made.slice(2)}true`, made);
      defs.setters.set(`${made.slice(2)}false`, made);
      i = k;
    } else if (EXPL_NEW.test(n)) {
      if (n.endsWith('N')) {
        const k = nextAt(toks, i + 1);
        if (toks[k]?.t !== 'cs') continue;
        defs.created.set(toks[k].name, 'expl3');
        i = k;
      } else {
        const [inner, after] = braced(toks, i + 1);
        if (plain(inner)) defs.created.set(plain(inner), 'expl3');
        i = after - 1;
      }
    } else if ((n === 'pgfkeys' || n === 'pgfqkeys') && depth === 0) {
      let family = '/';
      let k = i + 1;
      if (n === 'pgfqkeys') {
        const [path, after] = braced(toks, k);
        family = plain(path);
        k = after;
      }
      const [inner, after] = braced(toks, k);
      if (inner && family) declareKeys(keyItems(inner), family, defs);
      else for (const t of inner ?? []) if (t.t === 'cs') defs.exposed.add(t.name);
      i = after - 1;
    } else {
      // (an assignment made here and then is not a setting that runs later)
      if (depth === 0) for (const at of assignAt(toks, i, defs)?.at ?? []) assigned.add(at);
      if (n === 'csname' || n === 'ifcsname') {
        const close = toks.findIndex((t, k) => k > i && t.t === 'cs' && t.name === 'endcsname');
        const made = close > 0 ? plain(toks.slice(i + 1, close)) : null;
        if (made) defs.exposed.add(made);
        else defs.exposedOpaque ??= `\\${n}`;
      }
      if (n === 'counterwithin' || n === 'numberwithin') {
        // (\counterwithin{table}{section}: \thetable prints \thesection too;
        // the starred form only resets)
        let k = nextAt(toks, i + 1);
        const star = toks[k]?.t === 'text' && toks[k].s.trimStart().startsWith('*');
        if (star) k++;
        if (toks[nextAt(toks, k)]?.t === '[') k = bracketed(toks, k)[1];
        const [counter, mid] = braced(toks, k);
        const [parent] = braced(toks, mid);
        if (!plain(counter) || !plain(parent)) defs.withinOpaque ??= `\\${n} with a built name`;
        else if (!star) defs.within.set(plain(counter), [...(defs.within.get(plain(counter)) ?? []), plain(parent)]);
      }
      if (/^(?:Def|Declare|New)TblrTemplate$/.test(n)) {
        const [, a] = braced(toks, i + 1);
        const [, b] = braced(toks, a);
        const [code] = braced(toks, b);
        if (code) defs.templates.push(code);
      }
      if (!assigned.has(i)) defs.exposed.add(n);
    }
  }
  // (a definition that changes how a counter prints is not followed to
  // where it is used: any is taken to change \thetable)
  for (const code of [...commands.values(), ...environments.values()]) {
    const cs = code?.find((t) => t.t === 'cs' && /^(?:counterwithin|counterwithout|numberwithin|@addtoreset|@removefromreset)$/.test(t.name));
    if (cs) defs.withinOpaque ??= `a definition uses \\${cs.name}`;
  }
  defs.counters = new Set(counters ?? [...PASSED_COUNTERS, ...declared]);
  // (a preamble that changes which headings are numbered)
  defs.secnumdepth = /secnumdepth/.test(preamble);
  return defs;
}

/** What code does to the state after it: `sets` names a definition or
 * setting that lasts past any group it stands in (or one in a group the code
 * leaves open), `local` one that lasts to the end of the group the code is
 * used in, `leaks` a switch (\small …) left the same way; `targets` the
 * preamble's variables it names or assigns (inside groups too), `params` the
 * key lists it takes from its arguments (#n) into a pgfkeys family. */
function scanBody(toks, defs, stack = []) {
  let sets = null;
  let local = null;
  let leaks = null;
  const targets = new Set();
  const params = [];
  let groups = 0;
  let net = 0;
  let math = 0;
  let expl = 0;
  const frames = [];
  let owner = null;
  let brackets = 0;
  const depth = () => groups + frames.reduce((n, f) => n + (f.grouping ? 1 : 0), 0);
  const note = (what, at) => {
    if (at === 'sets') sets ??= what;
    else if (depth() === 0) (at === 'leaks' ? (leaks ??= what) : (local ??= what));
  };
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    if (sets) break;
    // (the braces after a command are its arguments: a group only where
    // the command sets them in one, \textbf{…}; brackets are its options)
    if (tok.t === '{') {
      frames.push({ grouping: !owner || GROUPING.has(owner), owner, brackets });
      owner = null;
      brackets = 0;
      continue;
    }
    if (tok.t === '}') {
      const frame = frames.pop();
      owner = frame?.owner ?? null;
      brackets = frame?.brackets ?? 0;
      continue;
    }
    if (tok.t === '[') {
      if (owner) brackets++;
      continue;
    }
    if (tok.t === ']') {
      if (brackets) brackets--;
      continue;
    }
    if (tok.t === '$') {
      math = math ? 0 : 1;
      owner = null;
      continue;
    }
    if (tok.t === 'text') {
      if (/\S/.test(tok.s) && !brackets) owner = null;
      continue;
    }
    if (tok.t === 'begin' || tok.t === 'end') {
      owner = null;
      if (tok.t === 'end') {
        groups = Math.max(0, groups - 1);
        if (MATH_ENVS.has(tok.name)) math = Math.max(0, math - 1);
        continue;
      }
      groups++;
      if (MATH_ENVS.has(tok.name)) math++;
      const env = defs.environments.get(tok.name);
      if (env) {
        const s = summarize(`env:${tok.name}`, env, defs, stack);
        if (s.sets) note(`${tok.name}: ${s.sets}`, 'sets');
        for (const t of s.targets) targets.add(t);
      }
      continue;
    }
    const name = tok.name;
    owner = /^[A-Za-z@]/.test(name) ? name : null;
    if (name === '(' || name === '[') {
      math++;
      continue;
    }
    if (name === ')' || name === ']') {
      math = Math.max(0, math - 1);
      continue;
    }
    if (!owner) continue;
    if (name === 'begingroup' || name === 'bgroup') {
      groups++;
      net++;
      continue;
    }
    if (name === 'endgroup' || name === 'egroup') {
      groups = Math.max(0, groups - 1);
      net--;
      continue;
    }
    if (name === 'stepcounter' || name === 'refstepcounter') {
      // (a counter the isolated compile is given carries its value there)
      const counter = plain(braced(toks, i + 1)[0]);
      if (!counter || !defs.counters?.has(counter)) note(`\\${name}{${counter ?? '…'}}`, 'sets');
      continue;
    }
    if (name === 'ExplSyntaxOn' || name === 'makeatletter') {
      if (depth() === 0) expl++;
      continue;
    }
    if (name === 'ExplSyntaxOff' || name === 'makeatother') {
      if (depth() === 0) expl = Math.max(0, expl - 1);
      continue;
    }
    // (a variable the preamble made is a target wherever it is named; an
    // assignment to such variables only is not a setting)
    if (preambleVariable(name, defs)) targets.add(name);
    const assignment = assignAt(toks, i, defs);
    if (assignment && assignment.targets.every((t) => preambleVariable(t, defs))) {
      for (const t of assignment.targets) targets.add(t);
      params.push(...(assignment.params ?? []));
      continue;
    }
    if (defs.commands.has(name)) {
      const code = defs.commands.get(name);
      if (!code) {
        if (DECLARES.test(name)) note(`\\${name}`, 'sets');
        continue;
      }
      const s = summarize(name, code, defs, stack);
      if (s.sets) note(`\\${name}: ${s.sets}`, 'sets');
      else if (s.local) note(`\\${name}: ${s.local}`, 'local');
      else if (s.leaks) note(`\\${name}: ${s.leaks}`, 'leaks');
      for (const t of s.targets) targets.add(t);
      if (s.params.length) {
        // (the keys it passes to pgfkeys are those of this use)
        const args = callArgs(toks, i, defs.specs.get(name));
        for (const p of s.params) {
          const arg = args && p.n <= args.length ? args[p.n - 1] : null;
          const keys = arg ? keysFor(keyItems(arg), p.family, defs) : null;
          if (!keys) {
            note(`\\${name}: keys of #${p.n}`, 'local');
            continue;
          }
          for (const t of keys.targets) targets.add(t);
          params.push(...keys.params);
        }
      }
      continue;
    }
    if (SWITCHES.has(name)) {
      if (!math) note(`\\${name}`, 'leaks');
      continue;
    }
    if (HARMLESS.has(name)) continue;
    if (/[_:]/.test(name)) {
      if (EXPL_GLOBAL.test(name)) note(`\\${name}`, 'sets');
      else if (EXPL_LOCAL.test(name)) note(`\\${name}`, 'local');
      continue;
    }
    if (GLOBAL_DEFINES.has(name)) note(`\\${name}`, 'sets');
    else if (LOCAL_DEFINES.has(name)) note(`\\${name}`, 'local');
    else if (DECLARES.test(name)) note(`\\${name}`, 'sets');
    else if (!math && tok.assign) note(`\\${name}=`, 'local');
    else if (!math && (PARAMS.has(name) || TEX_PARAMS.has(name)) && /[-+0-9.\\{]/.test(tok.next)) note(`\\${name} (set)`, 'local');
  }
  if (!sets && expl) local ??= 'expl3 or @ letters left on';
  return { sets, local, leaks, targets, params, net };
}

function summarize(key, code, defs, stack) {
  const memo = defs.summaries.get(key);
  if (memo) return memo;
  if (stack.includes(key)) return { sets: `\\${key} uses itself`, local: null, leaks: null, targets: new Set(), params: [], net: 0 };
  const s = scanBody(code, defs, [...stack, key]);
  defs.summaries.set(key, s);
  return s;
}

/** What `text`, in the body before a tabularray table, leaves for the table:
 * `risk` is null when it provably defines and sets nothing the table could
 * depend on, other than the preamble's own variables in `targets` (whether
 * the table reads those is readsTargets'), else what it sets. */
export function bodyState(text, defs, literalEnvs = null) {
  const s = scanBody(texTokens(executedText(text, literalEnvs)), defs);
  return {
    risk: s.sets ?? s.local ?? s.leaks ?? (s.params.length ? `keys of #${s.params[0].n}` : null),
    targets: s.targets,
    // (\begingroup … \bgroup opened and not closed: what is declared inside
    // reaches the blocks after it, the table among them)
    open: s.net,
  };
}

export function bodyRisk(text, defs, literalEnvs = null) {
  return bodyState(text, defs, literalEnvs).risk;
}

/** Of `text`, the source an isolated compile sets (the table's block, all of
 * it: the text before and after the table prints there too): `risk` is null
 * when every command and environment it names is LaTeX's or a common
 * package's, or the preamble's with code that is so in turn (else the first
 * that is not), and nothing in it numbers with what the compile lacks; then
 * `names` holds every name it and the preamble's code it uses mention, and
 * `opaque` what among them may name more than that (a command whose code is
 * not read, \csname with a built name, pgfkeys). */
export function tableState(text, defs, literalEnvs = null) {
  const found = [];
  const src = executedText(text, literalEnvs, found);
  const toks = texTokens(src);
  const literal = found.find((env) => !PLAIN_LITERAL.has(env));
  const risk = (literal ? `environment ${literal} (it numbers or continues what the body began)` : null) ??
    checkTable(toks, defs, []) ??
    (RESUME_RE.test(src) ? 'a list that resumes the numbering of one before it' : null) ??
    labelRisk(toks, defs);
  const out = { risk, names: new Set(), opaque: null };
  if (!risk) reach(toks, defs, new Set(), out);
  return out;
}

export function tableRisk(text, defs, literalEnvs = null) {
  return tableState(text, defs, literalEnvs).risk;
}

const RESUME_RE = /\\begin\s*\{[^}]*\}\s*\[[^\]]*\bresume/;
// (headings number with counters an isolated compile is given; these are
// numbered at every class's default \secnumdepth)
const NUMBERED_HEADINGS = new Set(words('part chapter section subsection'));

// (displays that step the equation counter, which the compile is given)
const NUMBERED_MATH = new Set(words('equation align gather multline flalign alignat eqnarray'));

// A \label takes \@currentlabel, which the body's last \refstepcounter left
// (tabularray steps the table's counter inside its head, and the cells do not
// see it). The isolated compile has it only after a numbered heading of the
// block (unstarred, the class's own, \secnumdepth left alone, its number
// printed from counters the compile is given), or inside a numbered display
// whose every line is numbered (no \nonumber, \notag).
function labelRisk(toks, defs) {
  const labels = new Map();
  let display = 0;
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    if (tok.t === 'cs' && NUMBERED_HEADINGS.has(tok.name) && tok.next !== '*' &&
        !defs.commands.has(tok.name) && !defs.secnumdepth) {
      const why = printedRisk(tok.name, defs, new Set());
      return why ? `\\label after \\${tok.name}: ${why}` : null;
    }
    if ((tok.t === 'begin' || tok.t === 'end') && NUMBERED_MATH.has(tok.name)) {
      if (tok.t === 'end') display = 0;
      else if (!display) {
        const end = toks.findIndex((t, k) => k > i && t.t === 'end' && t.name === tok.name);
        const lines = toks.slice(i + 1, end < 0 ? toks.length : end);
        display = lines.some((t) => t.t === 'cs' && (t.name === 'nonumber' || t.name === 'notag')) ? 0 : 1;
      }
      continue;
    }
    if (display && tok.t === 'cs' && tok.name === 'label') continue;
    if (tok.t !== 'cs' && tok.t !== 'begin') continue;
    const key = tok.t === 'begin' ? `env:${tok.name}` : tok.name;
    if (!labels.has(key)) {
      const out = { names: new Set(), opaque: null };
      reach([tok], defs, new Set(), out);
      labels.set(key, out.names.has('label'));
    }
    if (labels.get(key)) return `\\label: the isolated compile lacks the body's \\@currentlabel`;
  }
  return null;
}

/** What the isolated compile prints of a table's number: null when \thetable
 * is the class's or the preamble's, depending only on counters the compile is
 * given (`defs.counters`), and tabularray's templates read no other; else
 * what is not given. (The class's own \thetable is taken to read the table's
 * and the sectioning counters only.) */
export function counterRisk(defs) {
  if (defs.withinOpaque) return `the caption's number: ${defs.withinOpaque}`;
  const seen = new Set();
  const why = printedRisk('table', defs, seen);
  if (why) return `the caption's number: ${why}`;
  for (const code of defs.templates) {
    const read = countersRead(code, defs, seen, false, []);
    if (read) return `a tabularray template: ${read}`;
  }
  return null;
}

function printedRisk(counter, defs, seen) {
  if (seen.has(counter)) return null;
  seen.add(counter);
  if (!defs.counters.has(counter)) return `the counter ${counter}, which the isolated compile is not given`;
  for (const parent of defs.within.get(counter) ?? []) {
    const why = printedRisk(parent, defs, seen);
    if (why) return `\\the${counter} within ${parent}: ${why}`;
  }
  for (const name of [`the${counter}`, `p@${counter}`]) {
    const code = defs.provided.has(name) ? null : defs.commands.get(name);
    const why = code ? countersRead(code, defs, seen, true, [name]) : null;
    if (why) return `\\${name}: ${why}`;
  }
  return null;
}

// The counters `code` prints: each must be given. `strict`: any other name
// must be LaTeX's, a switch, or the preamble's (what \thetable is made of).
function countersRead(code, defs, seen, strict, stack) {
  for (let k = 0; k < code.length; k++) {
    const t = code[k];
    if (t.t !== 'cs') continue;
    const name = t.name;
    if (COUNTER_ARGS.has(name)) {
      const counter = plain(braced(code, k + 1)[0]);
      if (!counter || !defs.counters.has(counter)) return `\\${name}{${counter ?? '…'}}`;
      continue;
    }
    const value = /^c@(.+)$/.exec(name);
    if (value) {
      if (!defs.counters.has(value[1])) return `\\${name}`;
      continue;
    }
    const the = /^the(.+)$/.exec(name);
    if (the && defs.counters.has(the[1])) {
      const why = printedRisk(the[1], defs, seen);
      if (why) return why;
      continue;
    }
    if (COUNTER_FORMS.has(name) || KNOWN.has(name) || SWITCHES.has(name)) continue;
    const inner = defs.provided.has(name) ? null : defs.commands.get(name);
    if (inner && !stack.includes(name)) {
      const why = countersRead(inner, defs, seen, strict, [...stack, name]);
      if (why) return why;
      continue;
    }
    if (the || (strict && !defs.commands.has(name))) return `\\${name}`;
  }
  return null;
}

function reach(toks, defs, seen, out) {
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    if (tok.t === 'begin' || tok.t === 'end') {
      const key = `env:${tok.name}`;
      if (!defs.environments.has(tok.name) || seen.has(key)) continue;
      seen.add(key);
      const code = defs.environments.get(tok.name);
      if (code && !defs.providedEnvs.has(tok.name)) reach(code, defs, seen, out);
      else out.opaque ??= `environment ${tok.name}`;
      continue;
    }
    if (tok.t !== 'cs') continue;
    const name = tok.name;
    out.names.add(name);
    if (defs.provided.has(name)) out.opaque ??= `\\${name} (\\providecommand)`;
    if (name === 'csname' || name === 'ifcsname') {
      const close = toks.findIndex((t, k) => k > i && t.t === 'cs' && t.name === 'endcsname');
      const made = close > 0 ? plain(toks.slice(i + 1, close)) : null;
      if (made) out.names.add(made);
      else out.opaque ??= `\\${name}`;
    } else if (CONSTRUCTS.has(name) || /:[A-Za-z]*c/.test(name)) {
      const made = plain(braced(toks, i + 1)[0]);
      if (made) out.names.add(made);
      else out.opaque ??= `\\${name}`;
    }
    if (PGF_KEYS.has(name)) out.opaque ??= `\\${name}`;
    if (defs.commands.has(name) && !seen.has(name)) {
      seen.add(name);
      const code = defs.commands.get(name);
      if (code) reach(code, defs, seen, out);
      else if (!defs.created.has(name)) out.opaque ??= `\\${name}`;
    }
  }
}

/** Null when nothing that runs in the table can read any of `targets` (the
 * preamble's variables the body before it named or assigned): `table`
 * (tableState) does not name them and uses no code that is not read, and the
 * preamble's own settings and hooks do not name them; else which one may be
 * read, and where. */
export function readsTargets(targets, table, defs) {
  if (!targets.size) return null;
  if (!defs.reach) {
    defs.reach = { names: new Set(), opaque: defs.exposedOpaque };
    reach([...defs.exposed].map((name) => ({ t: 'cs', name })), defs, new Set(), defs.reach);
  }
  const [first] = targets;
  if (table.opaque) return `\\${first}: the table uses ${table.opaque}`;
  if (defs.reach.opaque) return `\\${first}: the preamble's settings use ${defs.reach.opaque}`;
  for (const t of targets) {
    if (table.names.has(t)) return `\\${t}: the table names it`;
    if (defs.reach.names.has(t)) return `\\${t}: the preamble's settings name it`;
  }
  return null;
}

function checkTable(toks, defs, stack) {
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    if (tok.t === 'begin' || tok.t === 'end') {
      if (TABLE_ENVS.has(tok.name)) continue;
      // (a box that numbers nothing: its options name no counter)
      if (tok.name === 'tcolorbox' && !defs.environments.has(tok.name)) {
        const options = tok.t === 'begin' ? bracketed(toks, i + 1)[0] : null;
        if (/counter|number/i.test(options?.map((t) => t.s ?? t.name ?? '').join(' ') ?? '')) return 'environment tcolorbox (numbered)';
        continue;
      }
      if (!defs.environments.has(tok.name)) return `environment ${tok.name}`;
      if (defs.providedEnvs.has(tok.name)) return `environment ${tok.name} (\\provideenvironment: a package's may stand)`;
      if (defs.numbered.has(tok.name) && !defs.counters.has(defs.numbered.get(tok.name))) {
        return `environment ${tok.name} (numbered with a counter the isolated compile is not given)`;
      }
      const why = checkDefined(`env:${tok.name}`, defs.environments.get(tok.name), defs, stack);
      if (why) return why;
      continue;
    }
    if (tok.t !== 'cs' || !/^[A-Za-z@]/.test(tok.name)) continue;
    const name = tok.name;
    if (defs.provided.has(name)) return `\\${name} (\\providecommand: a package's may stand)`;
    if (defs.commands.has(name)) {
      const why = checkDefined(name, defs.commands.get(name), defs, stack);
      if (why) return why;
    } else if (!KNOWN.has(name) && !SWITCHES.has(name)) return `\\${name}`;
  }
  return null;
}

function checkDefined(key, code, defs, stack) {
  if (!code) return null;
  if (defs.tableChecks.has(key)) return defs.tableChecks.get(key);
  if (stack.includes(key)) return `\\${key} uses itself`;
  const why = checkTable(code, defs, [...stack, key]);
  const out = why ? `${key.startsWith('env:') ? key.slice(4) : `\\${key}`}: ${why}` : null;
  defs.tableChecks.set(key, out);
  return out;
}

/** The part of a block before its first tabularray table (none behind a
 * wrapper, whose opener the source does not show). */
export function tableLead(text, literalEnvs = null) {
  const src = executedText(text, literalEnvs);
  const open = src.search(/\\begin\s*\{(?:longtblr|longtabs)\}/);
  return open > 0 ? src.slice(0, open) : '';
}

/** True when the block opens one of tabularray's long tables, itself or
 * through a local wrapper (structural-aliases.js records the sink; the
 * segmenter takes it only from lines TeX executes). */
export function opensTabularrayLongTable(text, structuralSinks = [], literalEnvs = null) {
  return tabularrayLongTables(text, structuralSinks, literalEnvs) > 0;
}

/** How many of tabularray's long tables the block opens (at least one when
 * a wrapper opens it). */
export function tabularrayLongTables(text, structuralSinks = [], literalEnvs = null) {
  const direct = String(text ?? '').includes('\\begin')
    ? [...executedText(text, literalEnvs).matchAll(TABULARRAY_LONG_RE)].length
    : 0;
  const wrapped = structuralSinks.some((sink) => sink === 'longtblr' || sink === 'longtabs');
  return Math.max(direct, wrapped ? 1 : 0);
}

/** True when `text` opens a breakable box a project package declares. */
export function opensPackageBreakable(text, packageBreakableRe) {
  return !!packageBreakableRe && packageBreakableRe.test(stripComments(text));
}
