// The provisional paper places floats by LaTeX's own rules. Each case opens
// a source and compares the page and height of its marker words with
// LuaLaTeX's PDF of the same source (tests/helpers/paper-compare.js): the
// reproductions of the tex64-internal issues named at each group, and their
// neighbours.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { texReady, provisionalPaper, exactLines, paperDifferences, pictureDifferences, dumpLines } from './helpers/paper-compare.js';

const FILLER = String.raw`\newcount\k
\newcommand\filler[2]{\k=0 \loop\advance\k by 1 #1\the\k\ The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes. \ifnum\k<#2 \repeat}`;

const doc = (cls, preamble, body) =>
  `\\documentclass{${cls}}\n${preamble}\n${FILLER}\n\\begin{document}\n${body}\n\\end{document}\n`;

const twoFloats = String.raw`PARA-A \filler{a}{26}

\begin{figure}[t]
\centering
\rule{5cm}{6cm}
\caption{FIGB1}
\end{figure}
\begin{figure}[tbp]
\centering
\rule{5cm}{9cm}
\caption{FIGB2}
\end{figure}
PARA-B \filler{b}{3}
`;

async function samePaper(root, name, source, markers) {
  const provisional = await provisionalPaper(root, name, source);
  assert.equal(provisional.mode, 'structured', `${name}: the resident path shows it`);
  const exact = exactLines(path.join(root, `${name}-exact`), source);
  // (`#WORD`: a word of a float drawn as its picture)
  const text = markers.filter((m) => !m.startsWith('#'));
  const pictures = markers.filter((m) => m.startsWith('#')).map((m) => m.slice(1));
  assert.deepEqual([...paperDifferences(provisional.pages, exact, text), ...pictureDifferences(provisional.pages, exact, pictures)], [],
    `${name}, provisional paper:\n${dumpLines(provisional.pages)}\n${JSON.stringify(provisional.pages.map((p) => p.other))}`);
}

const cases = [
  // ---- #125: \clearpage after two queued floats, the first on top of the next page
  ['clearpage after two queued floats', doc('article', '', twoFloats + '\n\\clearpage\n\nPARA-C \\filler{c}{12} ENDMARK'),
    ['FIGB1', 'FIGB2', 'PARA-C', 'c12', 'ENDMARK']],
  ['chapter after two queued floats', doc('report', '', twoFloats + '\n\\chapter{Two}\n\nPARA-C \\filler{c}{12} ENDMARK'),
    ['FIGB1', 'FIGB2', 'PARA-C', 'ENDMARK']],
  ['clearpage after two queued floats, ltjsarticle', doc('ltjsarticle', '', twoFloats + '\n\\clearpage\n\nPARA-C \\filler{c}{12} ENDMARK'),
    ['FIGB1', 'FIGB2', 'PARA-C', 'ENDMARK']],
  ['clearpage after three queued floats', doc('article', '', twoFloats.replace('PARA-B', String.raw`\begin{table}[tb]
\centering
\rule{4cm}{2cm}
\caption{TABC3}
\end{table}
PARA-B`) + '\n\\clearpage\n\nPARA-C \\filler{c}{12} ENDMARK'),
  ['FIGB1', 'FIGB2', 'TABC3', 'PARA-C', 'ENDMARK']],
  ['the end of the document after two queued floats', doc('article', '', twoFloats),
    ['FIGB1', 'FIGB2', 'PARA-B', 'b3']],
];

for (const [name, source, markers] of cases) {
  test(`provisional paper as LuaLaTeX's: ${name}`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-floats-'));
    try {
      await samePaper(root, name.replace(/[^A-Za-z0-9]+/g, '-'), source, markers);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
