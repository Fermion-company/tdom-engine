// The chapter of a long book that prints the table of contents opens with the
// table of the last Build (paper-texts.js paperContents, boot-root.js): the
// pages after it have their places from the first list on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { paperContents } from '../engine/paper-texts.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalLines, markerHits } from './helpers/paper-compare.js';

const entry = (title, page) => `\\contentsline {section}{\\numberline {1}${title}}{${page}}{}%`;

test("a Build's contents files are read whole, or not at all", () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-contents-'));
  try {
    const pdf = path.join(dir, 'book.pdf');
    assert.deepEqual(paperContents(pdf), {});
    const toc = `${entry('One \\{ brace', 1)}\n\\babel@toc {english}{}\\relax \n${entry('Two', 9)}\n`;
    writeFileSync(path.join(dir, 'book.toc'), toc);
    writeFileSync(path.join(dir, 'book.lof'), `${entry('A figure', 2)}\n\\contentsline {figure}{\\numberline {2}cut o`);
    writeFileSync(path.join(dir, 'book.lot'), `${entry('A table', 2)}\n\\contentsline {table}{cut\n`);
    assert.deepEqual(paperContents(pdf), { toc });
    writeFileSync(path.join(dir, 'book.toc'), toc.replace('Two', 'T\0o'));
    assert.deepEqual(paperContents(pdf), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the chapter that prints the contents opens with the table of the Build, then has its own', { skip: !texReady && 'lualatex not installed' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-contents-'));
  const rest = path.join(root, 'rest.tex');
  writeFileSync(rest, `${Array.from({ length: 90 }, (_, i) => entry(`Later ${i + 1}`, i + 5)).join('\n')}\n`);
  const source = String.raw`\documentclass{article}
\begin{document}
\tableofcontents
\clearpage
\section{MINE}
BODYTEXT of the chapter.

\addtocontents{toc}{\string\input{${rest}}}
\end{document}
`;
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  engine.contentsAtOpen = { toc: `${entry('BUILDS', 1)}\n${Array.from({ length: 90 }, (_, i) => entry(`Later ${i + 1}`, i + 5)).join('\n')}\n` };
  const page = (marker) => markerHits(provisionalLines(engine), marker).map((hit) => hit.page);
  try {
    await engine.open(source);
    const count = engine.pages.length;
    assert.ok(count >= 3, `a table of two pages and the chapter: ${count}`);
    assert.deepEqual(page('BODYTEXT'), [count]);
    await drain(engine, 60_000);
    assert.equal(engine.pages.length, count);
    assert.deepEqual(page('BUILDS'), [], "the chapter's own heading stands in the table now");
    assert.deepEqual(page('MINE'), [1, count]);
    assert.deepEqual(page('BODYTEXT'), [count]);
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});
