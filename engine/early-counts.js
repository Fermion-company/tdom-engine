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
  return out.join('');
}
