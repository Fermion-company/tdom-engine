// A block that breaks across pages is split by a compile of its own, below an
// empty space as high as the text above it (iso-result.js). A break TeX chose
// there is weighed against the ones above the block (pagebuilder.js
// #lostBreak), as it is on LuaLaTeX's own page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalLines, exactLines, paperDifferences } from './helpers/paper-compare.js';

const lines = (n, word) => Array.from({ length: n }, (_, i) => `${word}${i + 1}`).join('\\\\\n');
// (\room: the needspace of many a class, a break before a heading that costs
// little on a page nearly full)
const doc = (above) => String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\newcommand\room[1]{\par\vskip 0pt plus #1\penalty-100\vskip 0pt plus -#1\relax}
\raggedbottom
\begin{document}
\noindent ${lines(above, 'FILL')}

\room{54pt}

\section*{HEADING}

The paragraph above the box goes on for more than one line of the page, so that it has a line break inside,
and then for a second one, and a little more of the same, and more, and more again, so that there are four
of them or so, up to the box, which comes at the end of this paragraph here.
\begin{tcolorbox}[breakable,enhanced,title=T]
BOXA\\BOXB\\BOXC\\BOXD
\end{tcolorbox}

AFTER ${lines(30, 'TAIL')}

ENDMARK
\end{document}
`;
const MARKS = ['HEADING', 'AFTER', 'ENDMARK'];
const boxed = (engine) => engine.blocks.find((block) => /begin\{tcolorbox\}/.test(block.text));

test('a split block goes to the next page with its heading where a break above it costs less', { skip: !texReady && 'lualatex not installed' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-lost-break-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  let runs = 0;
  let source = doc(41);
  const agrees = async (what) => {
    await drain(engine, 60_000);
    const exact = exactLines(path.join(root, `exact${runs++}`), source, 1);
    assert.deepEqual(paperDifferences(provisionalLines(engine), exact, MARKS), [], what);
  };
  const type = async (after, text) => {
    const at = source.indexOf(after) + after.length;
    source = source.slice(0, at) + text + source.slice(at);
    await engine.edit(at, at, text);
  };
  try {
    await engine.open(source);
    await agrees('as it opens');
    assert.equal(boxed(engine).galley.items.some((it) => it.k === 'eject'), false, 'set for the page it goes to');
    const landed = boxed(engine).galley.tdomPageOff;
    // (the page it is on is set again alone: the place it was given, on the page before, holds)
    await type('TAIL3', ' typed');
    await agrees('after typing below it');
    assert.equal(boxed(engine).galley.tdomPageOff, landed);
    await type('goes on for', ' much');
    await agrees('after typing into it');
    // three lines fewer above it: the break in its own text is the better one
    const at = source.indexOf('FILL39');
    const end = source.indexOf('\n\n\\room');
    const cut = source.slice(at - 3, end);
    source = source.slice(0, at - 3) + source.slice(end);
    await engine.edit(at - 3, end, '');
    await agrees('with three lines fewer above it');
    assert.equal(boxed(engine).galley.items.some((it) => it.k === 'eject'), true, 'split on the page it was given');
    source = source.slice(0, at - 3) + cut + source.slice(at - 3);
    await engine.edit(at - 3, at - 3, cut);
    await agrees('with the lines back');
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});
