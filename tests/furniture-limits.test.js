// tex64-internal #138, limits of the provisional heads and feet that v0.1.33
// left: each case below names its rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { texReady } from './helpers/paper-compare.js';

const lorem = (tag, n) => Array.from({ length: n }, (_, i) =>
  `${tag}${i + 1} The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes.`).join(' ');
const source = (foot) => String.raw`\documentclass{article}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\renewcommand{\sectionmark}[1]{\markboth{#1}{#1}}
\fancyhead[L]{\leftmark}
\fancyfoot[C]{${foot} \thepage}
\begin{document}
\section{Alpha lesson}
${lorem('a', 40)}

\section{Beta lesson}
${lorem('b', 40)}
\end{document}
`;

async function settled(engine) {
  await drain(engine, 120_000);
  const until = Date.now() + 90_000;
  while (engine.hfPending && Date.now() < until) await sleep(100);
  await drain(engine, 120_000);
}

// The baseline files a root writes for the furniture watch (daemon.lua
// write_furniture_base, `tdom-hf-base-<version>`) were never removed: one more
// (about 200 KB on a booklet) for every preamble edit. A version no job can
// ask for any more (a newer watch of the same root is in place, or its root
// was rebooted) is removed when the next one is adopted
// (header-scheduler.js retireFurnitureBases).
const bases = (engine) => readdirSync(engine.workDir).filter((name) => /^tdom-hf-base-\d+$/.test(name)).sort();

test('furniture baselines no job can read any more are removed', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-hf-bases-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  let text = source('Sheet');
  await engine.open(text);
  // (a keystroke ends the opening: the furniture work starts after it)
  const at = text.indexOf('a40 The quick') + 3;
  await engine.edit(at, at, 'x');
  text = text.slice(0, at) + 'x' + text.slice(at);
  await settled(engine);
  assert.ok(engine.hfWatchVersion, 'a furniture watch is in place');
  const seen = new Set(bases(engine));
  for (const foot of ['Page', 'Folio', 'Leaf']) {
    // a preamble edit: the root is rebuilt and writes the baseline again
    const from = text.indexOf('\\fancyfoot[C]{') + '\\fancyfoot[C]{'.length;
    const to = text.indexOf(' \\thepage}', from);
    await engine.edit(from, to, foot);
    text = text.slice(0, from) + foot + text.slice(to);
    await settled(engine);
    for (const name of bases(engine)) seen.add(name);
  }
  const left = bases(engine);
  assert.ok(seen.size > 2, `baselines were written along the way: ${[...seen].join(' ')}`);
  assert.ok(left.length <= 2, `at most the current baseline and the one before it remain: ${left.join(' ')}`);
  assert.ok(left.includes(`tdom-hf-base-${engine.hfWatchVersion}`), 'the current one is kept');
});

const sheets = (engine) => engine.getDisplayLists().map((dl) =>
  dl.commands.filter((c) => c.op === 'chunk' && /^__hf/.test(c.chunk ?? '')).map((c) => c.chunk));

async function canonicalSettled(engine) {
  const until = Date.now() + 90_000;
  while (Date.now() < until) {
    const info = engine.canonical.info();
    if (info?.rev === engine.srcRev && !info.compiling) break;
    await sleep(200);
  }
  await sleep(1500);
  await settled(engine);
}

// A head or foot drawn with no remembered position (a TikZ picture with no
// `remember picture`) placed itself in the render's first pass, which only
// places and reads nothing; the render landed from that pass and, with no
// reads, nothing of it could land (furniture-render.js: the landing pass is
// always a traced one).
test('a graphic head and foot with no remembered position land from their render', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-hf-graphic-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  let text = String.raw`\documentclass{article}
\usepackage{tikz}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\renewcommand{\headrulewidth}{0pt}
\fancyhead[R]{\tikz\fill[blue] (0,0) rectangle (3,0.25);}
\fancyfoot[C]{\tikz\draw[red] (0,0) circle (0.15);}
\begin{document}
${lorem('a', 40)} TYPEHERE

${lorem('b', 60)}
\end{document}
`;
  await engine.open(text);
  let at = text.indexOf('TYPEHERE') + 'TYPEHERE'.length;
  await engine.edit(at, at, ' x');
  at += 2;
  await canonicalSettled(engine);
  const before = engine.pages.length;
  // no exact page from here on: a sheet added by the typing has no band of one
  engine.canonical.schedule = () => {};
  await engine.edit(at, at, ' ' + lorem('n', 45));
  await settled(engine);
  const until = Date.now() + 30_000;
  while (Date.now() < until && !sheets(engine)[before]?.length) await sleep(250);
  assert.ok(engine.pages.length > before, 'the typing added a sheet');
  assert.deepEqual(sheets(engine)[before], [`__hfr-${before + 1}-h`, `__hfr-${before + 1}-f`],
    `the new sheet's head and foot come from the render: ${JSON.stringify(engine.hfRenderStats)}`);
});

// scrlayer-scrpage ends with \pagestyle{scrheadings}: the style is in effect
// though the source never names it. The engine took the style from the
// source alone (plain), drew a plain folio and never the head. The driver
// reads the style TeX left in effect at \begin{document} (tex-templates.js
// TDOMpreamblestyle, KOMA's \currentpagestyle).
test('a page style a package sets is the one the sheets take', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-hf-koma-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  const text = String.raw`\documentclass{scrartcl}
\usepackage{scrlayer-scrpage}
\ihead{INNERHEAD}
\ohead{\pagemark}
\begin{document}
\section{Alpha}
${lorem('a', 40)} EDITHERE

${lorem('b', 50)}
\end{document}
`;
  await engine.open(text);
  assert.equal(engine.initialStyle, 'scrheadings');
  const at = text.indexOf('EDITHERE');
  await engine.edit(at, at, 'Z');
  await canonicalSettled(engine);
  const drawn = sheets(engine);
  assert.ok(drawn.length >= 2);
  drawn.forEach((bands, i) => assert.ok(bands.includes(`__hf-${i + 1}-h`), `sheet ${i + 1}: its head from the exact page (${bands})`));
});
