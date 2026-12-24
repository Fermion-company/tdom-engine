/**
 * True when a block opens with a vertical-mode environment (its content
 * begins in vertical mode, not by continuing a paragraph). Such blocks must
 * not be forced into horizontal mode with \noindent in the isolated rescue.
 */
function startsVertical(text) {
  return /^\s*(\\begin\s*\{|\\(chapter|section|subsection|subsubsection|vspace|vskip|clearpage|newpage|noindent)\b)/.test(text);
}

// A document command can open a list or box whose first \addvspace
// merges with the preceding skip. TeX decides whether it does. The
// marked glue is dropped from the harvest even when no merge took place.
function startsAddvspace(text) {
  return /^(?:\s|%[^\n]*\n)*\\[A-Za-z@]/.test(text);
}

/**
 * The \r@<key> macro body for a live label definition. Plain labels carry a
 * bare page number; cleveref's @cref labels carry the bracketed page field
 * its parser expects ([1][1][]1 — pages are substituted by the orchestrator,
 * never read from here). Under hyperref the plain body must be the FIVE
 * group form {label}{page}{name}{anchor}{ext} — hyperref's \@setref and
 * \hyperref parse exactly five and typeset garbage otherwise.
 */
function labelDefBody(key, val, hy, href) {
  // cleveref's companion uses the same field count as the plain label:
  // under hyperref \@firstoffive reads it, and a two-group body broke every
  // forward \cref in the resident run (tex64-internal #66).
  if (key.endsWith('@cref')) return hy ? `{{${val}}{[1][1][]1}{}{${href ?? ''}}{}}` : `{{${val}}{[1][1][]1}}`;
  if (hy) return `{{${val}}{1}{}{${href ?? ''}}{}}`;
  return `{{${val}}{1}}`;
}

/** Kernel \@arabic/\@roman/\@Roman/\@alph/\@Alph transcriptions. */
function formatFolio(n, fmt) {
  if (fmt === 'roman' || fmt === 'Roman') {
    const table = [
      [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
      [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
    ];
    let v = n;
    let out = '';
    for (const [val, sym] of table) {
      while (v >= val) {
        out += sym;
        v -= val;
      }
    }
    return fmt === 'Roman' ? out.toUpperCase() : out;
  }
  if (fmt === 'alph') return String.fromCharCode(96 + n);
  if (fmt === 'Alph') return String.fromCharCode(64 + n);
  return String(n);
}

/** Extract a balanced {...} group's contents starting at an opening brace. */
function extractBraced(text, open) {
  if (open < 0 || text[open] !== '{') return '';
  let depth = 1;
  let i = open + 1;
  while (i < text.length && depth > 0) {
    const c = text[i];
    if (c === '{' && text[i - 1] !== '\\') depth++;
    else if (c === '}' && text[i - 1] !== '\\') depth--;
    if (depth === 0) break;
    i++;
  }
  return text.slice(open + 1, i);
}

/** Pull the first TeX error lines out of a lualatex log/stdout capture. */
function texErrorFrom(log) {
  const lines = String(log || '').split('\n');
  const idx = lines.findIndex((l) => l.startsWith('! '));
  if (idx < 0) return '';
  return lines.slice(idx, idx + 2).join(' ').trim();
}

function scanCounterDefs(preamble) {
  const out = [];
  const re = /\\newtheorem\*?\{([^}]+)\}|\\newcounter\{([^}]+)\}/g;
  let m;
  while ((m = re.exec(preamble))) out.push(m[1] ?? m[2]);
  return out;
}

function luaStr(s) {
  return s.replace(/\\/g, '/').replace(/'/g, "\\'");
}

// Ends the run of one block's picture. pgf names the opacities and the
// patterns its pictures use in PDF dictionaries it writes at the end of the
// document (\pgfutil@everybye, from \AtEndDocument). A run that stops at the
// primitive \end never gets there: opacity was lost, a pattern drew nothing.
// (the same lines in daemon.lua and shipd.lua: END_RUN)
const END_RUN_TEX = '\\ifcsname pgfutil@everybye\\endcsname\\the\\csname pgfutil@everybye\\endcsname\\fi\\csname @@end\\endcsname';

export {
  END_RUN_TEX,
  luaStr,
  labelDefBody,
  extractBraced,
  startsVertical,
  startsAddvspace,
  scanCounterDefs,
  formatFolio,
  texErrorFrom,
};
