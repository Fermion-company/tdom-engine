// pgf writes the opacities and the patterns its pictures use at the end of
// the document (\pgfutil@everybye). The run that makes one block's picture
// ends before that, at the primitive \end: until the exact paper arrived,
// opacity was lost on the live page and a pattern drew nothing.
// These fork real lualatex processes; skipped without a TeX installation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';

const ready = spawnSync('lualatex', ['--version']).status === 0
  && spawnSync('kpsewhich', ['tcolorbox.sty']).status === 0;
const opts = ready ? {} : { skip: 'lualatex or tcolorbox not installed' };

const opacities = (svg) => [...svg.matchAll(/fill-opacity="([\d.]+)"/g)].map((m) => Number(m[1])).filter((n) => n < 1);

test('the picture of one block keeps its opacities and its patterns', opts, async () => {
  const docDir = mkdtempSync(path.join(tmpdir(), 'tdom-picture-end-'));
  const engine = new CheckpointEngine({ workDir: path.join(docDir, 'work'), docDir });
  engine.canonical.schedule = () => {};
  const picture = async (mark) => {
    const at = engine.blocks.findIndex((block) => block.text.includes(mark));
    const id = engine.getDOM().blocks[at].gfxChunks[0];
    for (let i = 0; i < 100 && !engine.getChunkSVG(id); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    return engine.getChunkSVG(id) ?? '';
  };
  try {
    await engine.open(String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\usetikzlibrary{patterns}
\begin{document}
First paragraph.

\begin{tikzpicture}\fill[red, opacity=0.3] (0,0) rectangle (2,1);\end{tikzpicture}

\begin{tikzpicture}\path[pattern=north east lines] (0,0) rectangle (2,1);\end{tikzpicture}

\begin{tcolorbox}[breakable]
\tikz\fill[blue, opacity=0.4] (0,0) rectangle (2,1);
\end{tcolorbox}

Last paragraph.
\end{document}
`);
    // made by a child of the chain
    assert.deepEqual(opacities(await picture('red')), [0.3]);
    assert.match((await picture('north east lines')).replace(/^[^]*?<\/defs>/, ''), /<(?:path|use|image|rect)\b/, 'the pattern is drawn');
    // compiled on its own
    const { iso } = await engine.compileIsolatedBlock(engine.blocks.findIndex((block) => block.text.includes('blue')));
    assert.deepEqual(iso.chunks.flatMap((chunk) => opacities(chunk.svg)), [0.4]);
  } finally {
    await engine.close();
    rmSync(docDir, { recursive: true, force: true });
  }
});
