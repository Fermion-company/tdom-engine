// A box that breaks across pages (breakable tcolorbox, longtable) is split
// by its isolated compile (iso-result.js splitMode). The rules each group of
// cases below pins are written above it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalPaper, exactLines, paperDifferences, dumpLines } from './helpers/paper-compare.js';

const FILLER = String.raw`\newcount\k
\newcommand\filler[2]{\k=0 \loop\advance\k by 1 #1\the\k\ The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes. \ifnum\k<#2 \repeat}`;
const doc = (preamble, body) => `\\documentclass{article}\n${preamble}\n${FILLER}\n\\begin{document}\n${body}\n\\end{document}\n`;
const rows = (n) => Array.from({ length: n }, (_, i) => `CELLR${i + 1}X & value ${i + 1}\\\\`).join('\n');
const tcb = String.raw`\usepackage[most]{tcolorbox}`;
const figure = (name, h = '3cm') => String.raw`\begin{figure}[t]
\centering
\rule{5cm}{${h}}
\caption{${name}}
\end{figure}`;

/** The parts of a box drawn as pictures (chunk commands) that reach below
 * the foot of the text area. */
function overflowing(paper) {
  const out = [];
  for (const p of paper.pages) {
    for (const c of p.other) {
      if (c.op === 'chunk' && c.y + c.h > paper.textBottom + 0.75) out.push(`p${p.page}: ${c.src} ${c.y}+${c.h} > ${paper.textBottom}`);
    }
  }
  return out;
}

// tex64-internal #129: on a page whose top a float takes, the part of the
// box that continues there is split for the room the float leaves
// (pagebuilder.js continuationRooms, tex-templates.js rooms): it never runs
// past the foot of the text, and what follows the box is where LuaLaTeX puts
// it. A longtable breaks its pages with its own output routine, which places
// no deferred float on them.
const statics = [
  ['a breakable box continuing below a float that went to the next page',
    doc(tcb, `PARA-A \\filler{a}{29}\n\n${figure('FIGK1')}\n\n\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{30} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['FIGK1', 'PARA-C', 'ENDMARK']],
  ['a breakable box from the foot of page 1 onto a page with a float on top',
    doc(tcb, `PARA-A \\filler{a}{24}\n\n${figure('FIGK1')}\n\n\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{30} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['FIGK1', 'PARA-C', 'ENDMARK']],
  ['a longtable continuing below a float that went to the next page',
    doc('\\usepackage{longtable}', `PARA-A \\filler{a}{24}\n\n${figure('FIGK1')}\n\n\\begin{longtable}{ll}\n${rows(60)}\n\\end{longtable}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['FIGK1', 'CELLR1X', 'CELLR30X', 'CELLR60X', 'PARA-C', 'ENDMARK']],
  ['a breakable box over three pages, a float on top of the second',
    doc(tcb, `PARA-A \\filler{a}{29}\n\n${figure('FIGK1', '5cm')}\n\n\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{60} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['FIGK1', 'PARA-C', 'ENDMARK']],
  ['a breakable box with no float (unchanged)',
    doc(tcb, `PARA-A \\filler{a}{20}\n\n\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{36} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['PARA-C', 'ENDMARK']],
];

for (const [name, source, markers] of statics) {
  test(`split box as LuaLaTeX splits it: ${name}`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-'));
    try {
      const paper = await provisionalPaper(root, 'open', source);
      const exact = exactLines(path.join(root, 'exact'), source);
      assert.deepEqual(overflowing(paper), [], 'no part runs past the foot of the text');
      // (the cells of a longtable are pictures on the provisional paper: their
      // markers are only looked for where they are text)
      const visible = markers.filter((m) => !/^CELL/.test(m));
      assert.deepEqual(paperDifferences(paper.pages, exact, visible), [], dumpLines(paper.pages));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// tex64-internal #127 (#105's extra page): typing above such a box moves its
// entry; until the split made for the new entry arrives, its first part
// still ends its page (pagebuilder.js splitOff): the page count does not
// change on the way.
const typed = ' and more words typed here so that the paragraph gains one more line now';
const flicks = [
  ['typing above a breakable box', doc(tcb, String.raw`PARA-A \filler{a}{6} TYPEHERE

\begin{tcolorbox}[breakable,title=BOXTITLE]
PARA-B \filler{b}{36} BOXEND
\end{tcolorbox}

\begin{figure}[htbp]
\centering
\rule{5cm}{3cm}
\caption{FIGK2}
\end{figure}

PARA-C \filler{c}{20} ENDMARK`)],
  ['typing above a longtable', doc('\\usepackage{longtable}', `PARA-A \\filler{a}{6} TYPEHERE\n\n\\begin{longtable}{ll}\n${rows(60)}\n\\end{longtable}\n\nPARA-C \\filler{c}{20} ENDMARK`)],
];

for (const [name, source] of flicks) {
  test(`the page count holds while ${name}`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-typing-'));
    const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
    engine.canonical.schedule = () => {};
    try {
      const before = exactLines(path.join(root, 'before'), source).length;
      const after = exactLines(path.join(root, 'after'), source.replace('TYPEHERE', 'TYPEHERE' + typed)).length;
      assert.equal(before, after, 'LuaLaTeX: the same number of pages before and after');
      await engine.open(source);
      await drain(engine, 120_000);
      assert.equal(engine.pages.length, before);
      let at = source.indexOf('TYPEHERE') + 'TYPEHERE'.length;
      const counts = [];
      for (const ch of typed) {
        await engine.edit(at, at, ch);
        at += ch.length;
        counts.push(engine.getDisplayLists().length);
        await sleep(100);
      }
      await drain(engine, 120_000);
      counts.push(engine.getDisplayLists().length);
      assert.deepEqual([...new Set(counts)], [before], `pages after each key: ${counts.join(' ')}`);
    } finally {
      await engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
