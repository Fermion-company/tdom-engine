import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDisplayList } from '../engine/checkpoint/display-list.js';
import { buildStream } from '../engine/checkpoint/stream.js';
import { prepareIsoCompileJob } from '../engine/checkpoint/iso-context.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fnv1a } from '../engine/hash.js';
import { needsRescue, projectPackageText } from '../engine/checkpoint/rescue-classifier.js';
import { PreambleInputs } from '../engine/checkpoint/preamble-inputs.js';
import { queueMovedOffsets } from '../engine/checkpoint/rescue-offsets.js';
import { classifyStructuralAliases } from '../engine/checkpoint/structural-aliases.js';

const geometry = {
  oddsidemargin: 0,
  topmargin: 0,
  headheight: 0,
  headsep: 0,
  textwidth: 420,
  textheight: 600,
  footskip: 30,
  topskip: { w: 10 },
};

const lineBox = (text, extra = {}) => ({
  k: 'box',
  h: 10,
  d: 2,
  w: 300,
  runs: text ? [{ f: 1, t: text, x: 0, dy: 0, s: 10 }] : [],
  ...extra,
});

test('a stale graphical block reveals current prose, including mixed math lines, but keeps math-only pixels', () => {
  const block = {
    id: 'b1',
    galleyHash: 'new-galley',
    galley: {
      gfx: true,
      w: 300,
      items: [
        lineBox('検左側の区間'),
        lineBox('本文\uE000x', { x: 1, xb: 1 }),
        lineBox('\uE000x', { x: 1, xb: 1 }),
      ],
      floats: [],
    },
    fidelity: {
      blockExact: true,
      canonicalOnly: false,
      noBridge: true,
      exactLines: 2,
      itemFlags: [0, 7, 3],
      floats: new Map(),
      ins: new Map(),
    },
  };
  const chunks = new Map([['b1', { forGalley: 'old-galley', wBp: 300, hBp: 24, v: 1 }]]);
  const boxes = buildStream(block, chunks).filter((entry) => entry.t === 'box');

  assert.equal(boxes[0].u.ln.gfxChunk, null);
  assert.equal(boxes[0].u.ln.runs[0].t, '検左側の区間');
  assert.equal(boxes[1].u.ln.gfxChunk, null);
  assert.equal(boxes[1].u.ln.runs[0].t, '本文\uE000x');
  assert.equal(boxes[2].u.ln.gfxChunk?.stale, 1);
  assert.equal(boxes[2].u.ln.runs[0].t, '\uE000x', 'run geometry remains only as chunk hit metadata');
});

test('a fresh exact chunk still replaces every line of a graphical block', () => {
  const block = {
    id: 'b1',
    galleyHash: 'new-galley',
    galley: { gfx: true, w: 300, items: [lineBox('左側の区間')], floats: [] },
    fidelity: {
      blockExact: true,
      canonicalOnly: false,
      noBridge: true,
      itemFlags: [0],
      floats: new Map(),
      ins: new Map(),
    },
  };
  const chunks = new Map([['b1', { forGalley: 'new-galley', wBp: 300, hBp: 12, v: 2 }]]);
  const box = buildStream(block, chunks).find((entry) => entry.t === 'box');

  assert.equal(box.u.ln.gfxChunk?.stale, undefined);
  assert.equal(box.u.ln.runs[0].t, '左側の区間', 'fresh chunk keeps source geometry for hit testing');
});

test('zero-area TeX rules remain invisible in the SVG display list', () => {
  const page = {
    number: 1,
    draw: [{
      y: 20,
      u: {
        blockId: 'b1',
        li: 0,
        h: 10,
        d: 0,
        ln: {
          boxH: 10,
          runs: [
            { rule: true, x: 0, dy: -10, w: 0, h: 10 },
            { rule: true, x: 1, dy: -10, w: 4, h: 0 },
            { rule: true, x: 2, dy: -1, w: 4, h: 1 },
          ],
        },
      },
    }],
  };
  const display = buildDisplayList(page, {
    geometry,
    chunks: new Map(),
    hf: new Map(),
    hfSig: null,
    fonts: new Map(),
    twinMetrics: {},
  });
  const rules = display.commands.filter((command) => command.op === 'rule');
  assert.deepEqual(rules.map(({ w, h }) => ({ w, h })), [{ w: 4, h: 1 }]);
});

test('breakable custom tcolorbox rescue skips the incompatible fork path', () => {
  const checkpoint0 = { name: 'loaded-preamble-checkpoint' };
  const block = {
    id: 'b1',
    text: '\\begin{pointbox}{注意}本文\\end{pointbox}',
    pageOffset: 140,
  };
  const source = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\newtcolorbox{pointbox}[1]{enhanced,breakable,title={#1}}
\begin{document}
\begin{pointbox}{注意}本文\end{pointbox}
\end{document}`;
  const prepared = prepareIsoCompileJob({
    block,
    idx: 0,
    forceCold: false,
    checkpoints: new Map([[0, checkpoint0]]),
    isoForkBroken: new Set(),
    blocks: [block],
    counters: [],
    text: source,
    workDir: '/tmp/tdom-live-preview-regression',
    labelTable: new Map(),
    geometry,
    needsRescue: () => true,
    breakableRe: () => /\\begin\{pointbox\}/,
  });
  assert.equal(prepared.splitMode, true);
  assert.equal(prepared.ck0, null, 'split-capable boxes must use a fresh real output routine');
});

test('multiline custom tcolorbox definitions are classified as breakable rescues', () => {
  const source = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\newtcolorbox{plainbox}{enhanced,colback=white}
\newtcolorbox{pointbox}[1]{
  enhanced,breakable,
  title={#1}
}
\begin{document}
\begin{pointbox}{注意}本文\end{pointbox}
\end{document}`;
  const result = needsRescue('\\begin{pointbox}{注意}本文\\end{pointbox}', {
    preHash: 'preamble-1',
    breakableFor: null,
    breakableRe: null,
    source: () => source,
  });
  assert.equal(result.needs, true);
  assert.equal(result.breakableRe.test('\\begin{plainbox}'), false);
});

test('breakable boxes declared in a project package are found but not rescued up front (#88)', () => {
  const docDir = mkdtempSync(path.join(tmpdir(), 'tdom-package-boxes-'));
  try {
    writeFileSync(path.join(docDir, 'mystyle.sty'), String.raw`\RequirePackage[most]{tcolorbox}
\RequirePackage{mystyle-boxes}
`);
    writeFileSync(path.join(docDir, 'mystyle-boxes.sty'), String.raw`\DeclareTColorBox{KKfbox1}{ m O{} }
{enhanced, breakable,
 title={#1}}
\NewTColorBox{plainbox}{ m }{enhanced, title={#1}}
\DeclareTColorBox{offbox}{}{breakable=false}
`);
    const source = String.raw`\documentclass{article}
\usepackage{mystyle,amsmath}
\begin{document}
\begin{KKfbox1}{Title}Body\end{KKfbox1}
\end{document}`;
    const preamble = source.split('\\begin{document}')[0];
    const result = needsRescue('\\begin{KKfbox1}{Title}Body\\end{KKfbox1}', {
      preHash: 'preamble-1',
      breakableFor: null,
      breakableRe: null,
      source: () => source,
      packageText: (pre) => projectPackageText(pre, { docDir }),
    });
    assert.equal(result.needs, false, 'fits-where-it-stands instances keep the fast path');
    assert.equal(result.breakableRe, null);
    assert.equal(result.packageBreakableRe.test('\\begin{KKfbox1}'), true);
    assert.equal(result.packageBreakableRe.test('\\begin{plainbox}'), false);
    assert.equal(result.packageBreakableRe.test('\\begin{offbox}'), false);
    assert.match(projectPackageText(preamble, { docDir }), /DeclareTColorBox\{KKfbox1\}/);
  } finally {
    rmSync(docDir, { recursive: true, force: true });
  }
});

test('preamble inputs keep failed recorder dependencies until a successful compile replaces them', () => {
  const docDir = mkdtempSync(path.join(tmpdir(), 'tdom-preamble-inputs-'));
  const style = path.join(docDir, 'local.sty');
  const options = path.join(docDir, 'layout.clo');
  const dynamic = path.join(docDir, 'dynamic.sty');
  const source = String.raw`\usepackage{local}
\begin{document}Body\end{document}`;
  const inputs = new PreambleInputs({ docDir, overlays: new Map() }, () => {});
  try {
    writeFileSync(style, String.raw`\input{layout.clo}`);
    writeFileSync(options, '% options');
    writeFileSync(dynamic, '% invalid');
    inputs.scan(source);
    assert.ok(inputs.holdsOverlay(options, '% options'));
    inputs.acceptFailedInputs([[dynamic, dynamic]]);
    assert.equal(inputs.diskChanged(dynamic), false);
    rmSync(dynamic);
    assert.equal(inputs.diskChanged(dynamic), true);
    inputs.scan(source, true);
    assert.equal(inputs.diskChanged(dynamic), false);
    writeFileSync(dynamic, '% repaired');
    assert.equal(inputs.diskChanged(dynamic), true);
    inputs.scan(source, true);
    assert.ok(inputs.holdsOverlay(dynamic, '% repaired'));
    inputs.acceptManifest(new Map(), undefined, 7);
    assert.equal(inputs.watchers.has(dynamic), false);
    assert.equal(inputs.watchers.has(options), true);
  } finally {
    inputs.close();
    rmSync(docDir, { recursive: true, force: true });
  }
});

test('a package breakable box is rescued only where it does not fit from its entry offset (#88)', () => {
  const text = (n) => `\\begin{KKfbox1}{Box ${n}}Body\\end{KKfbox1}`;
  const galley = (h) => ({ h, d: 0, items: [{ k: 'box', h }] });
  const blocks = [
    { id: 'fits', text: text(1), galley: galley(300) },
    { id: 'straddles', text: text(2), galley: galley(300) },
    { id: 'plain', text: 'Ordinary paragraph.', galley: galley(900) },
  ];
  const engine = {
    mode: 'structured',
    blocks,
    geometry: { textheight: 550 },
    rescueQueue: new Map(),
    _packageBreakableRe: /\\begin\{KKfbox1\}/,
  };
  let pumped = 0;
  const run = () => queueMovedOffsets(engine, {
    paginateNow: () => ({ blockEntry: new Map([['fits', 100], ['straddles', 400], ['plain', 0]]) }),
    rescueCacheKey: (block) => `${block.id}@${block.pageOffset}`,
    pumpRescues: () => { pumped++; },
  });
  run();
  assert.deepEqual([...engine.rescueQueue.keys()], ['straddles']);
  assert.equal(blocks[1].contextRescue, fnv1a(text(2)));
  assert.equal(blocks[1].pageOffset, 400, 'the rescue compiles at the offset the box was given');
  assert.equal(blocks[0].contextRescue, undefined);
  assert.equal(pumped, 1);
  engine.rescueQueue.clear();
  run();
  assert.equal(engine.rescueQueue.size, 0, 'queued once per source text');
});

test('structural alias rescue is limited to sinks that need an isolated real page', () => {
  const options = {
    preHash: 'preamble-1',
    breakableFor: 'preamble-1',
    breakableRe: null,
    source: () => '',
  };
  assert.equal(
    needsRescue('\\ChapterDoor{First}', { ...options, structuralSinks: ['forced-page-break'] }).needs,
    false,
    'the resident output absorb already preserves ordinary forced breaks'
  );
  assert.equal(
    needsRescue('\\RuleBox{Text}', { ...options, structuralSinks: ['tcolorbox'] }).needs,
    true,
    'page-splitting boxes still use the exact isolated lane'
  );
});

test('ordinary isolated rescue still reuses the loaded preamble checkpoint', () => {
  const checkpoint0 = { name: 'loaded-preamble-checkpoint' };
  const block = { id: 'b1', text: 'ordinary paragraph', pageOffset: 20 };
  const source = '\\documentclass{article}\\begin{document}ordinary paragraph\\end{document}';
  const prepared = prepareIsoCompileJob({
    block,
    idx: 0,
    forceCold: false,
    checkpoints: new Map([[0, checkpoint0]]),
    isoForkBroken: new Set(),
    blocks: [block],
    counters: [],
    text: source,
    workDir: '/tmp/tdom-live-preview-regression',
    labelTable: new Map(),
    geometry,
    needsRescue: () => false,
    breakableRe: () => null,
  });
  assert.equal(prepared.splitMode, false);
  assert.equal(prepared.ck0, checkpoint0);
});

test('a held replay waits for a long canonical compile of the same source, not a short one (#92)', async () => {
  const { flushDeferredShipUpdate } = await import('../engine/checkpoint/ship-pacing.js');
  const runs = [];
  const engineWith = (ms, inFlight) => ({
    srcRev: 5,
    shipDeferred: { text: 'x', projectInputChanges: null, srcRev: 5 },
    shipDeferTimer: null,
    canonical: { info: () => ({ inFlight, ms }) },
  });
  const long = engineWith(60_000, true);
  assert.equal(flushDeferredShipUpdate(long, (t) => runs.push(t), { yieldToCanonical: true }), false);
  assert.ok(long.shipDeferred, 'held while the long compile runs');
  clearTimeout(long.shipDeferTimer);
  long.canonical = { info: () => ({ inFlight: false, ms: 60_000 }) };
  assert.equal(flushDeferredShipUpdate(long, (t) => runs.push(t), { yieldToCanonical: true }), true);
  assert.equal(flushDeferredShipUpdate(engineWith(3_000, true), (t) => runs.push(t), { yieldToCanonical: true }), true,
    'a short document replays at once');
  assert.equal(flushDeferredShipUpdate(engineWith(60_000, true), (t) => runs.push(t)), true,
    'a display demand never waits');
  assert.equal(runs.length, 3);
});

// tex64-internal #148: a document with tcolorbox, tabularray and mdframed
// behind wrapper names, under hyperref, came out of its first provisional
// layout with a long table as one box taller than the page, a page-spanning
// frame unsplit, a rescued box empty and every block that opened its page
// with a heading set 35pt low.
const isoJob = (block, source, extra = {}) => prepareIsoCompileJob({
  block,
  idx: 0,
  forceCold: true,
  checkpoints: new Map(),
  isoForkBroken: new Set(),
  blocks: [block],
  counters: [],
  text: source,
  workDir: '/tmp/tdom-live-preview-regression',
  labelTable: new Map(),
  geometry,
  needsRescue: () => true,
  breakableRe: () => null,
  ...extra,
});

test('tabularray long tables are split by an isolated compile with the real output routine (#148)', () => {
  const options = { preHash: 'preamble-1', breakableFor: 'preamble-1', breakableRe: null, source: () => '' };
  for (const env of ['longtblr', 'longtabs']) {
    const text = `\\begin{${env}}[caption={Matrix}]{colspec={ll}}a & b\\\\\n\\end{${env}}`;
    assert.equal(needsRescue(text, options).needs, true, `${env} is rescued`);
    const source = `\\documentclass{article}\\usepackage{tabularray}\\begin{document}${text}\\end{document}`;
    assert.equal(isoJob({ id: 'b1', text, pageOffset: 120 }, source).splitMode, true, `${env} is split`);
  }
  // behind a wrapper the source does not show it: the alias sink says so
  assert.equal(needsRescue('\\begin{gridrun}{T}{tab:x}a & b\\end{gridrun}',
    { ...options, structuralSinks: ['longtblr'] }).needs, true);
  const wrapped = { id: 'b1', text: '\\begin{gridrun}{T}{tab:x}a & b\\end{gridrun}', pageOffset: 120, structuralSinks: ['longtblr'] };
  assert.equal(isoJob(wrapped, `\\documentclass{article}\\begin{document}${wrapped.text}\\end{document}`).splitMode, true);
});

test('an environment made by \\newmdenv is an mdframed box, behind a wrapper too (#148)', () => {
  const preamble = String.raw`\usepackage{mdframed}
\newmdenv[
  linewidth=.6pt,
  frametitlefont=\sffamily\bfseries
]{archiveframe}
\renewmdenv[linewidth=1pt]{noteframe}
\NewDocumentEnvironment{archive}{m +b}
  {\begin{archiveframe}[frametitle={#1 ARCHIVE}]#2\end{archiveframe}}
  {}`;
  for (const body of [String.raw`\begin{archiveframe}x\end{archiveframe}`, String.raw`\begin{archive}{T}x\end{archive}`,
    String.raw`\begin{noteframe}x\end{noteframe}`]) {
    const gate = classifyStructuralAliases(preamble, body);
    assert.equal(gate.safe, true, body);
    assert.deepEqual(gate.segmentEvents.map((event) => event.effects), [[{ kind: 'rescue', sinks: ['mdframed'] }]], body);
  }
});

test('an isolated compile under hyperref defines the labels it is given in hyperref\'s five-group form (#148)', () => {
  const block = { id: 'b1', text: 'See \\cref{sec:a} and \\ref{sec:a}.', pageOffset: 40 };
  const source = `\\documentclass{article}\\usepackage{hyperref}\\usepackage{cleveref}\\begin{document}${block.text}\\end{document}`;
  const { isoTex } = isoJob(block, source, {
    labelTable: new Map([['sec:a', '1'], ['sec:a@cref', '[section][1][]1']]),
    hrefTable: new Map([['sec:a', 'section.1']]),
    geometry: { ...geometry, hyperref: 1 },
  });
  assert.ok(isoTex.includes('\\global\\@namedef{r@sec:a}{{1}{1}{}{section.1}{}}'), 'the plain label carries five groups');
  assert.ok(isoTex.includes('\\global\\@namedef{r@sec:a@cref}{{[section][1][]1}{[1][1][]1}{}{}{}}'),
    'its cleveref companion too');
  const plain = isoJob(block, source.replace('\\usepackage{hyperref}\\usepackage{cleveref}', ''), {
    labelTable: new Map([['sec:a', '1']]),
  }).isoTex;
  assert.ok(plain.includes('\\global\\@namedef{r@sec:a}{{1}{1}}'), 'two groups without hyperref');
});

test('a splitting block that opens its page is compiled without the box that holds an entry strut (#148)', () => {
  const anchor = /\\hbox to0pt\{\}\n(?:\\vskip [^\n]*\n)?\\special\{tdom:isostart\}/;
  const text = '\\section{Wrapped}\n\\begin{tcolorbox}[breakable]x\\end{tcolorbox}';
  const source = `\\documentclass{article}\\usepackage[most]{tcolorbox}\\begin{document}${text}\\end{document}`;
  const top = isoJob({ id: 'b1', text, pageOffset: 0 }, source);
  assert.equal(top.splitMode, true);
  assert.doesNotMatch(top.isoTex, anchor, 'TeX discards the heading\'s before-skip at the top of the page, as in print');
  assert.match(top.isoTex, /"topskip"/, 'the harvest leaves out the page\'s \\topskip when nothing ships');
  const below = isoJob({ id: 'b1', text, pageOffset: 140 }, source);
  assert.match(below.isoTex, anchor, 'below other material the box holds the strut');
  assert.doesNotMatch(below.isoTex, /"topskip"/);
  // an index opens its own page: its \clearpage ships the empty box's page
  const index = isoJob({ id: 'b1', text: '\\printindex', pageOffset: 0, structuralSinks: ['multicols'] },
    '\\documentclass{article}\\usepackage{imakeidx}\\makeindex\\begin{document}\\printindex\\end{document}');
  assert.match(index.isoTex, anchor);
  // a block that is not split keeps the absorb path's box
  const plain = isoJob({ id: 'b1', text: 'ordinary paragraph', pageOffset: 0 },
    '\\documentclass{article}\\begin{document}ordinary paragraph\\end{document}', { needsRescue: () => false });
  assert.equal(plain.splitMode, false);
  assert.match(plain.isoTex, anchor);
});

test('a picture window covers a line a negative kern brings above the first line it shows (#148)', () => {
  // the top of a long table's continued page: \topskip, an empty box, a kern
  // back up and the table's rows, its continued caption first
  const T = 72;
  const unit = (li, y, h, yOff) => ({ y, u: { blockId: 'b1', li, h, d: 0, ln: { boxH: h, runs: [], gfxChunk: { blockId: 'b1', yOff, w: 400 } } } });
  const page = { number: 2, draw: [unit(0, 10.96, 0, 10.96), unit(1, 430.73, 429.74, 0.996)] };
  const display = buildDisplayList(page, {
    geometry: { ...geometry, topmargin: 0 },
    chunks: new Map([['b1', { wBp: 400, hBp: 448.67, v: 1 }]]),
    hf: new Map(),
    hfSig: null,
    fonts: new Map(),
    twinMetrics: {},
  });
  const windows = display.commands.filter((command) => command.op === 'chunk');
  assert.equal(windows.length, 1);
  assert.ok(windows[0].sy <= 0.996, `the window starts at the rows (sy ${windows[0].sy})`);
  assert.ok(windows[0].y <= T + 0.996, `and at the top of the text (y ${windows[0].y})`);
  assert.ok(windows[0].y + windows[0].h >= T + 430.73, 'down to the last row');
});
