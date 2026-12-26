// The numbers a block of a chapter prints when it is set by itself
// (early-block.js): those of the Build's page, where the chapter's text before
// the block and the chapters before that have counted. Every step is TeX's own
// \stepcounter, so that what a heading resets is reset. What cannot be told
// from the text (a macro that counts) gives another number than the page has,
// and the block is not shown there.
import { stripTexComments } from './checkpoint/def-watch.js';

const HEADS = 'part|chapter|(?:sub)*section|(?:sub)?paragraph';
const ONE = 'equation|multline', ROWS = 'align|gather|eqnarray|flalign|alignat', HELD = 'figure|table|wrapfigure|wraptable';

/** The environments of \newtheorem in `preamble`: name to the counter it steps. */
export function theoremsOf(preamble) {
  const found = new Map();
  for (const [, name, shared] of stripTexComments(preamble).matchAll(/\\newtheorem\s*\{([^{}]+)\}\s*(?:\[([^\]]+)\])?/g)) found.set(name, shared ?? name);
  return found;
}

const escaped = (names) => names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

/** Whether `text` prints a number of its chapter's. */
export function numbered(text, theorems) {
  const envs = [ONE, ROWS, HELD, 'longtable', escaped([...theorems.keys()])].filter(Boolean).join('|');
  return new RegExp(String.raw`\\(?:${HEADS}|caption|footnote(?:mark)?)(?![A-Za-z*])|\\begin\s*\{(?:${envs})\}`).test(text);
}

/** The commands that leave the counters as they are where `before`, the
 * chapter's text up to there, ends. `counters`: [[name, value]] at its start. */
export function countsBefore(before, counters, theorems) {
  const out = counters.filter(([name, value]) => /^[A-Za-z0-9@:._*-]+$/.test(name) && Number.isInteger(value))
    .map(([name, value]) => `\\ifcsname c@${name}\\endcsname\\setcounter{${name}}{${value}}\\fi`);
  const step = (name) => out.push(`\\ifcsname c@${name}\\endcsname\\stepcounter{${name}}\\fi`);
  const envs = [ONE, ROWS, HELD, 'longtable', escaped([...theorems.keys()])].filter(Boolean).join('|');
  const text = stripTexComments(before);
  const scan = new RegExp(String.raw`\\(${HEADS})(?![A-Za-z*])|\\(footnote(?:mark)?)(?![A-Za-z]|\s*\[)|\\(appendix|caption)(?![A-Za-z*])|` +
    String.raw`(\\(?:setcounter|addtocounter)\s*\{[A-Za-z]+\}\s*\{-?\d+\})|\\(begin|end)\s*\{(${envs})\}`, 'g');
  let held = null;
  for (const m of text.matchAll(scan)) {
    const [, head, note, word, set, edge, env] = m;
    if (head) step(head);
    else if (note) step('footnote');
    else if (word === 'appendix') out.push('\\appendix');
    else if (word) { if (held) step(held); }
    else if (set) out.push(set);
    else if (edge === 'end') held = null;
    else if (theorems.has(env)) step(theorems.get(env));
    else if (env === 'longtable') step('table');
    else if (/^(?:wrap)?(?:figure|table)$/.test(env)) held = env.replace('wrap', '');
    else if (new RegExp(`^(?:${ONE})$`).test(env)) step('equation');
    else {
      const rows = text.slice(m.index, text.indexOf(`\\end{${env}}`, m.index)).split(/\\\\(?:\s*\[[^\]]*\])?/);
      for (const row of rows) if (row.trim() && !/\\(?:notag|nonumber|tag)(?![A-Za-z])/.test(row)) step('equation');
    }
  }
  return ended(out);
}

// (a letter of the text behind them, which in Japanese is any character, would
// be read as more of the last command's name)
const ended = (out) => (out.length ? `${out.join('')}\\relax ` : '');

// Whether `value` is one group.
function group(value) {
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '\\') i++;
    else if (value[i] === '{') depth++;
    else if (value[i] === '}' && --depth === 0) return i === value.length - 1;
  }
  return false;
}

/** What a Build's .aux says of its labels and its citations: { labels, cites },
 * the name to the group TeX defines it as. */
export function namesOf(aux) {
  const names = { labels: new Map(), cites: new Map() };
  for (const [, kind, name, value] of aux.matchAll(/^\\(newlabel|bibcite)\{([^{}\\#%]+)\}(\{[^#%\r\n]*\})\r?$/gm)) {
    if (group(value)) names[kind === 'newlabel' ? 'labels' : 'cites'].set(name, value);
  }
  return names;
}

/** The commands that define what `text` names (\\ref{…}, \\cite{…}, a macro's
 * own) as the Build had it: the chapter's own are not known before it is laid
 * out, those of other chapters are not in its text. */
export function namedIn(text, { labels, cites }) {
  const out = new Map();
  for (const [, name] of text.matchAll(/[{[,]\s*([^{}[\],\\#%]+?)\s*(?=[\]},])/g)) {
    for (const at of [name, `${name}@cref`]) {
      if (labels.has(at)) out.set(`r@${at}`, `\\expandafter\\gdef\\csname r@${at}\\endcsname${labels.get(at)}`);
    }
    // (by its own command, as hyperref's makes a link of it, which LaTeX ends with the preamble)
    if (cites.has(name)) out.set(`b@${name}`, `\\def\\@newl@bel#1#2#3{\\global\\@namedef{#1@#2}{#3}}\\global\\expandafter\\let\\csname b@${name}\\endcsname\\relax\\bibcite{${name}}${cites.get(name)}`);
  }
  if (!out.size) return '';
  return ended(['\\begingroup\\makeatletter', ...out.values(), '\\endgroup']);
}

/** The counters a label of `text` was the next step of (a table in an
 * environment of the book's own): [[name, value before it]]. */
export function countsOfLabels(text, { labels }) {
  const found = new Map();
  for (const [, braced, bare] of stripTexComments(text).matchAll(/label\s*(?:=\s*)?(?:\{([^{}]+)\}|(?<==\s*)([^{},\]\s]+))/g)) {
    // {number}{page}{title}{anchor}: \newlabel{tab:a}{{4.2}{169}{…}{table.4.2}{}}
    const value = labels.get(braced ?? bare), number = /^\{\{(?:[^{}]*\D)?(\d+)\}/.exec(value ?? '')?.[1];
    const name = /\}\{([A-Za-z]+)\.[^{}]*\}\{[^{}]*\}\}$/.exec(value ?? '')?.[1];
    if (number && name && !found.has(name)) found.set(name, Number(number) - 1);
  }
  return [...found];
}
