import { readFileSync } from 'node:fs';
import path from 'node:path';
import { documentBounds } from '../segmenter.js';
import { isPathInside, resolveProjectInput } from '../project-inputs.js';
import { stripComments } from './safety.js';
import { inlineLiteral } from '../edit-regions.js';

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
// ... except at [H]: float.sty's and rotfloat's \@HHfloat set the box where
// it stands, past the capture, and turn it there; the resident harvest drew
// its glyphs unturned (rotfloat's [H] sidewaysfigure: its caption lay along
// the page, tex64-internal #147). The rescue shows its real pixels.
const INLINE_SIDEWAYS_RE = /\\begin\{sideways(?:figure|table)\*?\}\s*\[[^\]]*H/;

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
  const wrappers =
    /\\(NewDocumentEnvironment|DeclareDocumentEnvironment|RenewDocumentEnvironment|ProvideDocumentEnvironment|newenvironment|renewenvironment)\*?/g;
  const opensBreakable = (code) => {
    for (const open of code.matchAll(/\\(?:begin\s*\{tcolorbox\}|tcolorbox\b)\s*/g)) {
      const options = readBalanced(code, open.index + open[0].length, '[', ']');
      if (options && /\bbreakable\b(?!\s*=\s*false\b)/.test(options.value)) return true;
    }
    return names.some((known) => code.includes(`\\begin{${known}}`) || new RegExp(`\\\\${known.replace(/[@]/g, '\\$&')}(?![A-Za-z@])`).test(code));
  };
  for (let round = 0; round < 3; round++) {
    const before = names.length;
    for (const match of source.matchAll(wrappers)) {
      let at = skipSpace(source, match.index + match[0].length);
      const name = readBalanced(source, at, '{', '}');
      if (!name || !/^[A-Za-z@0-9]+$/.test(name.value) || names.includes(name.value)) continue;
      at = skipSpace(source, name.end);
      if (/DocumentEnvironment$/.test(match[1])) {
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
  const read = (resolved, depth) => {
    if (!resolved || !isPathInside(docDir, resolved.actualPath) || seen.has(resolved.actualPath)) return;
    seen.add(resolved.actualPath);
    let bytes;
    try { bytes = readFileSync(resolved.readPath); } catch { return; }
    const text = bytes.toString('utf8');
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
    }
    for (const match of clean.matchAll(/\\input\s*\{([^}]+)\}/g)) {
      const name = match[1].trim();
      const resolved = resolveProjectInput(name, { docDir, sourceDir, overlayDir, extensions: ['.tex', '.sty'], onMissing });
      if (resolved && /\.(?:sty|cls|tex|ltx|def|fd|ldf|clo|cfg|lbx|bbx|cbx)$/i.test(resolved.actualPath)) read(resolved, depth);
    }
  };
  visit(preamble, 0);
}

const namesRe = (names) => names.length
  ? new RegExp(`\\\\begin\\{(?:${names.map((name) => name.replace(/[@]/g, '\\$&')).join('|')})\\}`)
  : null;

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
    const packageNames = collectBreakableTcolorboxNames(packageText(pre))
      .filter((name) => !names.includes(name));
    packageBreakableRe = namesRe(packageNames);
    tocRealPage = tocTakesRealPage(pre) || tocTakesRealPage(packageText(pre));
    breakableFor = preHash;
  }
  const state = { breakableFor, breakableRe, packageBreakableRe, tocRealPage };
  if (tocRealPage && TOC_RE.test(live)) return { needs: true, ...state };
  if (aliasNeedsRescue || OUTPUT_HIJACK_RE.test(live) || INLINE_SIDEWAYS_RE.test(live) || TITLE_RE.test(live)) {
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
// Astra 22).
function executedText(text, literalEnvs = null) {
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

// Declarations that last to the end of their group: in the body, what is set
// after them looks the way they say, and an isolated compile (the preamble
// and the counters) has none of them. tabularray's own settings, the font and
// its size, spacing, colour, and lengths or macros set again.
const BODY_STATE_RE = new RegExp('^(?:' + [
  '(?:Set|Def|New|Renew)Tblr[A-Za-z]*', 'UseTblrLibrary',
  'tiny', 'scriptsize', 'footnotesize', 'small', 'normalsize', 'large', 'Large', 'LARGE', 'huge', 'Huge',
  'fontsize', 'selectfont', 'linespread', 'setstretch', 'singlespacing', 'onehalfspacing', 'doublespacing',
  '(?:rm|sf|tt|gt|mc)family', '(?:bf|md)series', '(?:it|sl|sc|up)shape', 'normalfont', 'color',
  'setlength', 'addtolength', 'renewcommand', '[egx]?def', 'let', 'global',
].join('|') + ')$');

/** True when `text` sets such a declaration outside every group and
 * environment of its own, so that it holds for the blocks after it. */
export function setsBodyState(text, literalEnvs = null) {
  const src = executedText(text, literalEnvs);
  let depth = 0;
  const tokens = /\\(?:[A-Za-z@]+|[\s\S])|[{}]/g;
  for (let token; (token = tokens.exec(src));) {
    const t = token[0];
    if (t === '{') depth++;
    else if (t === '}') depth = Math.max(0, depth - 1);
    else {
      const name = t.slice(1);
      if (name === 'begin' || name === 'bgroup' || name === 'begingroup') depth++;
      else if (name === 'end' || name === 'egroup' || name === 'endgroup') depth = Math.max(0, depth - 1);
      else if (depth === 0 && BODY_STATE_RE.test(name)) return true;
    }
  }
  return false;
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
