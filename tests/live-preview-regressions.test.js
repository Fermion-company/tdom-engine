import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDisplayList } from '../engine/checkpoint/display-list.js';
import { buildStream } from '../engine/checkpoint/stream.js';
import { prepareIsoCompileJob } from '../engine/checkpoint/iso-context.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fnv1a } from '../engine/hash.js';
import {
  bodyRisk, bodyState, counterRisk, needsRescue, opensTabularrayLongTable, preambleDefinitions, projectPackageText,
  readsTargets, tableRisk, tableState,
} from '../engine/checkpoint/rescue-classifier.js';
import { PreambleInputs } from '../engine/checkpoint/preamble-inputs.js';
import { queueMovedOffsets, tableBoxes } from '../engine/checkpoint/rescue-offsets.js';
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

// tex64-internal #147 (Astra 24): the float capture takes a sidewaysfigure or
// sidewaystable only when it is provably an ordinary float; one made [H]
// another way than on its own line (\floatplacement, a wrapper) is set and
// turned where it stands, past the capture, and is rescued as ca21f57 did
test('a sideways float goes to the float capture only when it is provably an ordinary float', () => {
  const fig = (open = '\\begin{sidewaysfigure}', close = '\\end{sidewaysfigure}') =>
    `${open}\n\\centering\n\\caption{Copper}\n${close}`;
  const cases = [
    // [name, preamble, block, rescued, body before the block]
    ['no placement', '\\usepackage{rotating}', fig(), false],
    ['rotfloat, no placement', '\\usepackage{rotfloat}', fig(), false],
    ['[!tbp] sidewaystable', '\\usepackage{rotfloat}', fig('\\begin{sidewaystable}[!tbp]', '\\end{sidewaystable}'), false],
    ['starred', '\\usepackage{rotating}', fig('\\begin{sidewaysfigure*}', '\\end{sidewaysfigure*}'), false],
    ['figuresleft', '\\usepackage[figuresleft]{rotating}', fig(), false],
    ['an [H] in a comment', '\\usepackage{rotfloat}', '\\begin{sidewaysfigure}% [H]\n\\caption{Copper}\n\\end{sidewaysfigure}', false],
    ['[H]', '\\usepackage{rotfloat}', fig('\\begin{sidewaysfigure}[H]'), true],
    ['[!H]', '\\usepackage{rotfloat}', fig('\\begin{sidewaysfigure}[!H]'), true],
    ['[Hp]', '\\usepackage{rotfloat}', fig('\\begin{sidewaysfigure}[Hp]'), true],
    ['[H] on the next line', '\\usepackage{rotfloat}', fig('\\begin{sidewaysfigure}\n  [H]'), true],
    ['\\floatplacement{figure}{H}', '\\usepackage{rotfloat}\n\\floatplacement{figure}{H}', fig(), true],
    ['\\floatplacement{table}{H}', '\\usepackage{rotfloat}\n\\floatplacement{table}{H}', fig(), true],
    ['\\floatplacement in the body', '\\usepackage{rotfloat}', fig(), true, '\\floatplacement{figure}{H}\n\nText.\n\n'],
    ['in a group setting \\floatplacement', '\\usepackage{rotfloat}',
      `{\\floatplacement{table}{H}\n${fig('\\begin{sidewaystable}', '\\end{sidewaystable}')}}`, true],
    ['in another environment', '\\usepackage{rotating}', `\\begin{center}${fig()}\\end{center}`, true],
    ['\\restylefloat', '\\usepackage{rotfloat}\n\\floatstyle{boxed}\\restylefloat{figure}', fig(), true],
    ['\\fps@figure', '\\usepackage{rotating}\n\\makeatletter\\def\\fps@figure{H}\\makeatother', fig(), true],
    ['an option for graphicx', '\\usepackage[draft]{rotating}', fig(), true],
    ['\\newenvironment wrapper', '\\usepackage{rotfloat}\n\\newenvironment{rotfig}{\\begin{sidewaysfigure}[H]}{\\end{sidewaysfigure}}',
      '\\begin{rotfig}\\caption{Copper}\\end{rotfig}', true],
    ['\\NewDocumentEnvironment wrapper', '\\usepackage{rotfloat}\n\\NewDocumentEnvironment{rotfig}{O{H}}{\\begin{sidewaysfigure}[#1]}{\\end{sidewaysfigure}}',
      '\\begin{rotfig}\\caption{Copper}\\end{rotfig}', true],
    ['wrapper of a starred one', '\\usepackage{rotfloat}\n\\newenvironment{rotfig}{\\begin{sidewaysfigure*}}{\\end{sidewaysfigure*}}',
      '\\begin{rotfig}\\caption{Copper}\\end{rotfig}', true],
    ['wrapper macro', '\\usepackage{rotfloat}\n\\newcommand{\\rotfig}[1]{\\begin{sidewaysfigure}[H]#1\\end{sidewaysfigure}}',
      '\\rotfig{\\caption{Copper}}', true],
    ['wrapper macro of the command form', '\\usepackage{rotfloat}\n\\newcommand{\\rotfig}[1]{\\sidewaysfigure#1\\endsidewaysfigure}',
      '\\rotfig{\\caption{Copper}}', true],
    ['direct use where a wrapper is defined', '\\usepackage{rotfloat}\n\\newenvironment{rotfig}{\\begin{sidewaysfigure}[H]}{\\end{sidewaysfigure}}',
      fig(), true],
    ['a figure where a wrapper is defined', '\\usepackage{rotfloat}\n\\newenvironment{rotfig}{\\begin{sidewaysfigure}[H]}{\\end{sidewaysfigure}}',
      '\\begin{figure}[t]\\caption{Copper}\\end{figure}', false],
  ];
  for (const [name, preamble, block, rescued, before = ''] of cases) {
    const body = `\n${before}${block}\n`;
    const source = `\\documentclass{article}\n${preamble}\n\\begin{document}${body}\\end{document}\n`;
    const structuralSinks = [...new Set(classifyStructuralAliases(preamble, body).uses.flatMap((use) => use.sinks ?? []))];
    const result = needsRescue(block, { preHash: `sideways ${name}`, breakableFor: null, breakableRe: null, source: () => source, structuralSinks });
    assert.equal(result.needs, rescued, name);
  }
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

// (Astra 14) tabularray's long tables are not rescued up front: an isolated
// compile has the preamble, not what the body set before the table, and a
// \SetTblrInner[longtblr]{rowsep=6pt} after the first paragraph was lost.
// TeX's own box keeps it; only a table whose box does not fit where it
// stands (one box past the foot of the page) is split in isolation, and
// never as the top of a page, where its kern back up took the caption out
// of the picture.
// (on the \vsize=\maxdimen page tabularray opens a long table with an empty
// \hbox{} and a kern of -\topskip: rescue-offsets.js tableBoxes)
const tableMark = (topskip) => [{ k: 'box', h: 0, d: 0, w: 0 }, { k: 'kern', a: -topskip }, { k: 'pen', v: 10000 }];
test('tabularray long tables are split in isolation only where their own box does not fit, behind a wrapper too (#148, Astra 14)', () => {
  const options = { preHash: 'preamble-1', breakableFor: 'preamble-1', breakableRe: null, source: () => '' };
  const table = (env) => `\\begin{${env}}[caption={Matrix}]{colspec={ll}}a & b\\\\\n\\end{${env}}`;
  for (const env of ['longtblr', 'longtabs']) {
    const text = table(env);
    assert.equal(needsRescue(text, options).needs, false, `${env} is not rescued up front`);
    const source = `\\documentclass{article}\\usepackage{tabularray}\\begin{document}${text}\\end{document}`;
    assert.equal(isoJob({ id: 'b1', text, pageOffset: 120 }, source).splitMode, true, `${env} is split once rescued`);
  }
  // behind a wrapper the source does not show it: the alias sink says so
  const preamble = String.raw`\usepackage{tabularray}
\NewDocumentEnvironment{gridrun}{m m +b}{\begin{longtblr}[caption={#1},label={#2}]{colspec={ll}}#3\end{longtblr}}{}`;
  const use = '\\begin{gridrun}{T}{tab:x}a & b\\end{gridrun}';
  const gate = classifyStructuralAliases(preamble, use);
  assert.ok(gate.segmentEvents.some((event) => event.sinks.includes('longtblr')));
  assert.equal(needsRescue(use, { ...options, structuralSinks: ['longtblr'] }).needs, false);
  const wrapped = { id: 'b1', text: use, pageOffset: 120, structuralSinks: ['longtblr'] };
  assert.equal(isoJob(wrapped, `\\documentclass{article}\\begin{document}${use}\\end{document}`).splitMode, true);

  // (a table's box after the mark tabularray leaves before it: tableMark)
  const own = (h, table = true) => ({ h, d: 0, items: h ? [...(table ? tableMark(10) : []), { k: 'box', h }] : [] });
  const blocks = [
    { id: 'tall', text: table('longtblr'), galley: own(913) },
    { id: 'tallTop', text: table('longtabs'), galley: own(913) },
    { id: 'wrapped', text: use, structuralSinks: ['longtblr'], galley: own(700) },
    { id: 'fits', text: table('longtblr'), galley: own(100) },
    { id: 'waits', text: table('longtblr'), galley: { ...own(0), tdomPendingPaint: true } },
    { id: 'para', text: 'A paragraph set as one tall box.', galley: own(913, false) },
    { id: 'split', text: table('longtblr'), rescued: true, pageOffset: 0,
      galley: { ...own(300), tdomPageOff: 0, tdomSplit: true, tdomPageTop: false } },
  ];
  const engine = { mode: 'structured', blocks, geometry: { textheight: 600, topskip: { w: 10 } }, rescueQueue: new Map(),
    lastPreamble: preamble };
  queueMovedOffsets(engine, {
    paginateNow: () => ({ blockEntry: new Map([['tall', 120], ['tallTop', 0], ['wrapped', 0], ['fits', 120],
      ['waits', 120], ['para', 0], ['split', 0]]) }),
    rescueCacheKey: (block) => `${block.id}@${block.pageOffset}${block.pageTop ? ':top' : ''}`,
    pumpRescues: () => {},
  });
  assert.deepEqual([...engine.rescueQueue.entries()], [
    ['tall', 'tall@120'],
    ['tallTop', 'tallTop@0'],
    ['wrapped', 'wrapped@0'],
  ], 'a table past the foot of its page, never as the top of a page; one that fits or waits keeps TeX\'s box');
  assert.equal(blocks.at(-1).pageTop, false, 'a split table at the top of a page is set below the box');
});

// (Astra 22) A table block's height is the table and the text after it in
// the same block. A table that fits where it stands, its note crossing to the
// next page, kept TeX's box in ca21f57 (with the units the body's
// \SetTblrInner appended); measured as one height with its note, it was split
// in isolation without them, on one page. The table itself is measured where
// the page builder sets it: lines that do not fit move to the next page, as
// in print.
const tableNoteItems = (lines = 4) => [
  { k: 'glue', a: 14.88 }, { k: 'box', h: 0, d: 0 }, { k: 'kern', a: -9.96 },
  { k: 'pen', v: 10000 }, { k: 'box', h: 0, d: 0 }, { k: 'box', h: 0, d: 0 },
  { k: 'box', h: 346.15, d: 0 }, { k: 'glue', a: 17.93 },
  ...Array.from({ length: lines }, (_, i) => [...(i ? [{ k: 'glue', a: 7.85 }] : []), { k: 'box', h: 7.13, d: 2.05 }]).flat(),
];
const itemsHeight = (items) => items.reduce((sum, it) => sum + (it.k === 'box' ? it.h + it.d : it.a ?? 0), 0);

test('a tabularray table that fits where it stands keeps TeX\'s box when only the text after it crosses the page (#148, Astra 22)', () => {
  const table = '\\begin{longtblr}[caption={Survey results}]{colspec={lX}}a & b\\\\\n\\end{longtblr}\nThe inspectors returned.';
  const items = tableNoteItems();
  const two = (tall, first = 120) => [...tableMark(9.96), { k: 'box', h: first, d: 0 }, { k: 'glue', a: 12 },
    ...tableMark(9.96), { k: 'box', h: tall, d: 0 }, { k: 'glue', a: 12 }, { k: 'box', h: 7, d: 2 }];
  const blocks = [
    // the table ends at 413.8 of 481.9; the fourth line of its note does not fit
    { id: 'note', text: table, galley: { h: itemsHeight(items), d: 0, items } },
    // 80 bp lower the table itself runs past the foot
    { id: 'lower', text: table, galley: { h: itemsHeight(items), d: 0, items } },
    // a paragraph in the same block crosses first: the table opens the next
    // page, where it is taller than the page
    { id: 'after', text: `${'Lead text. '.repeat(3)}${table}`, galley: { h: 900, d: 0, items: [
      ...Array.from({ length: 6 }, () => [{ k: 'box', h: 7, d: 2 }, { k: 'glue', a: 3 }]).flat(), ...tableMark(9.96),
      { k: 'box', h: 500, d: 0 }] } },
    // two tables: the shorter, first one crosses the page (a line would
    // move to the next page, where the second one fits)
    { id: 'two', text: `${table}\n${table}`, galley: { h: 400, d: 0, items: two(260) } },
    // the same text with the first table short enough
    { id: 'twoFits', text: `${table}\n${table} `, galley: { h: 400, d: 0, items: two(260, 40) } },
  ];
  const engine = { mode: 'structured', blocks, geometry: { textheight: 481.89, topskip: { w: 9.96 } }, rescueQueue: new Map() };
  queueMovedOffsets(engine, {
    paginateNow: () => ({ blockEntry: new Map([['note', 62.75], ['lower', 142.75], ['after', 430], ['two', 400], ['twoFits', 150]]) }),
    rescueCacheKey: (block) => `${block.id}@${block.pageOffset}`,
    pumpRescues: () => {},
  });
  assert.deepEqual([...engine.rescueQueue.keys()], ['lower', 'after', 'two'],
    'only a table whose own box runs past the foot of its page is split in isolation');
  assert.equal(blocks[0].contextRescue, undefined);
  assert.deepEqual(blocks[1].contextNative.items.filter((it) => it.k === 'box').map((it) => it.h),
    items.filter((it) => it.k === 'box').map((it) => it.h), 'the measure of TeX\'s box is kept');
});

// (Astra 22) A table split in isolation stayed split once it fitted again:
// the decision was kept for the table's text. Opened shortened, the same
// table kept TeX's box (with the units the body appended). The table's own
// room decides: where it fits again, the walk sets TeX's box again.
test('a tabularray table split in isolation goes back to TeX\'s box once it fits again (#148, Astra 22)', () => {
  const text = '\\begin{longtblr}{colspec={ll}}a & b\\\\\n\\end{longtblr}\nThe note.';
  const items = tableNoteItems();
  const native = { h: itemsHeight(items), d: 0, items };
  const iso = { h: 420, d: 0, items: [{ k: 'box', h: 420 }], tdomPageOff: 142.75, tdomSplit: true };
  const block = { id: 'table', text, galley: native };
  const engine = { mode: 'structured', blocks: [block], geometry: { textheight: 481.89, topskip: { w: 9.96 } }, rescueQueue: new Map() };
  let entry = 142.75;
  const run = () => queueMovedOffsets(engine, {
    paginateNow: () => ({ blockEntry: new Map([['table', entry]]) }),
    rescueCacheKey: (b) => `${b.id}@${b.pageOffset}`,
    pumpRescues: () => {},
  });
  run();
  assert.deepEqual([...engine.rescueQueue.entries()], [['table', 'table@142.75']]);
  // its isolated compile lands
  engine.rescueQueue.clear();
  Object.assign(block, { rescued: true, galley: iso });
  run();
  assert.equal(engine.rescueQueue.size, 0, 'split where it does not fit, it stays so');
  // the text above it is shortened: the table now fits from 62.75
  entry = 62.75;
  run();
  assert.deepEqual([...engine.rescueQueue.entries()], [['table', 'table@62.75']], 'the walk sets the table again');
  assert.equal(block.contextRescue, null, 'it is no longer split in isolation');
  assert.equal(block.contextNativeOwed, fnv1a(text), 'TeX\'s own box is owed (engine-v3.js #asyncRescueOne)');
  assert.equal(block.contextNative, null);
  // the walk set TeX's box: it fits and stays
  engine.rescueQueue.clear();
  Object.assign(block, { rescued: false, galley: native, contextNativeOwed: null });
  run();
  assert.equal(engine.rescueQueue.size, 0);
  // lengthened again: split again, and back, as often as the text moves
  for (let round = 0; round < 4; round++) {
    entry = 142.75;
    run();
    assert.deepEqual([...engine.rescueQueue.keys()], ['table'], `round ${round}: split again`);
    engine.rescueQueue.clear();
    Object.assign(block, { rescued: true, galley: iso });
    entry = 62.75;
    run();
    assert.equal(block.contextNativeOwed, fnv1a(text), `round ${round}: and back`);
    engine.rescueQueue.clear();
    Object.assign(block, { rescued: false, galley: native, contextNativeOwed: null });
    run();
  }
  // queued and not yet in when it fits again: the compile is not wanted
  entry = 142.75;
  run();
  assert.equal(engine.rescueQueue.size, 1);
  entry = 62.75;
  run();
  assert.equal(engine.rescueQueue.size, 0);
  assert.equal(block.contextRescue, null);
});

// (Astra 22–23) An isolated compile has the preamble and the counters, not
// what the body did before the table: a \small set its rows at the normal
// size, a \sisetup that rounds printed 123.5 where the body prints 124, and a
// \newcommand{\gaugeunit}{cm} the rows used was lost with all twelve units.
// A table is split in isolation only when that provably does not matter:
// the body before it sets nothing that lasts, and the table names only what
// the preamble or LaTeX and the common packages define. Otherwise TeX's box,
// as in ca21f57, even where it runs past the foot of the page.
test('a tabularray table is split in isolation only after a body that provably sets nothing it could use (#148, Astra 22–23)', () => {
  const preamble = String.raw`\usepackage{tabularray,siunitx}
\newcommand{\unitname}{cm}
\newcommand{\useunits}{\gdef\gaugeunit{cm}}
\newcommand{\smallnote}[1]{\small #1}
\newcommand{\quiet}[1]{{\small #1}}
\NewDocumentCommand{\MetaLine}{m}{\pgfkeys{/sink,desk=core}\noindent #1\par}
\newcommand{\orphan}{\undefinedthing}
\NewDocumentEnvironment{gridrun}{+b}{\begin{longtblr}{colspec={lX}}#1\end{longtblr}}{}
\newenvironment{oddtable}{\begin{longtblr}{colspec={lX}}\oddsetting}{\end{longtblr}}`;
  const defs = preambleDefinitions(preamble);
  const risky = [
    'Text.\n\\SetTblrInner[longtblr]{rowsep=4pt}',
    'Text.\n\\small',
    '\\newcommand{\\gaugeunit}{cm}',
    '\\newcommand\\Note{\\small}',
    '\\renewcommand{\\arraystretch}{1.5}',
    '\\sisetup{round-mode=places,round-precision=0}',
    '\\begingroup\\gdef\\gaugeunit{cm}\\endgroup',
    '{\\global\\let\\x\\relax}',
    '\\NewColumnType{C}{Q[c]}',
    '\\newcolumntype{C}{c}',
    '\\input{defs}',
    '\\setlength{\\tabcolsep}{2pt}',
    '\\parindent0pt',
    '\\tabcolsep=2pt',
    '\\ExplSyntaxOn \\tl_set:Nn \\l_user_tl {x} \\ExplSyntaxOff',
    '\\useunits',
    '\\smallnote{a note}',
    '\\MetaLine{The desk line.}',
    '\\textbf{x} \\foo{\\small leaks through an argument}',
  ];
  for (const text of risky) assert.ok(bodyRisk(text, defs), text);
  const plain = [
    'Text with {\\small a group} and \\begin{center}\\footnotesize x\\end{center}.',
    '\\begin{verbatim}\n\\small\n\\newcommand{\\x}{y}\n\\end{verbatim}\n% \\small',
    '\\begin{center}\n{\\sffamily\\bfseries\\fontsize{24}{28}\\selectfont Wrapped Systems Handbook}\\par\n\\end{center}',
    '{\\def\\gaugeunit{cm}}',
    '\\section{Intro}\\label{s:intro} See \\cref{s:intro}, \\num{1.5} and $\\alpha = 1$, \\(x\\leq y\\).',
    '\\begin{figure}\\centering\\includegraphics[width=\\linewidth]{a}\\caption{A}\\end{figure}',
    '\\quiet{a note} and \\textbf{\\small bold small}',
    '\\newpage\\begin{itemize}\\item one\\end{itemize}',
  ];
  for (const text of plain) assert.equal(bodyRisk(text, defs), null, text);
  const row = (cell) => `\\begin{longtblr}{colspec={lX}}\nSite & ${cell}\\\\\n\\end{longtblr}`;
  assert.equal(tableRisk(row('\\gaugeunit'), defs), '\\gaugeunit', 'a command the body defined');
  assert.equal(tableRisk(row('\\num{123.5} \\SI{3}{\\metre} $\\pm 1$ \\textbf{x}'), defs), null);
  assert.equal(tableRisk(row('123~\\unitname'), defs), null, 'the preamble defines it');
  assert.match(tableRisk(row('\\orphan'), defs), /undefinedthing/, 'what the preamble\'s command uses, too');
  assert.equal(tableRisk('\\begin{gridrun}a & b\\\\\n\\end{gridrun}', defs), null, 'a wrapper the preamble defines');
  assert.match(tableRisk('\\begin{oddtable}a & b\\\\\n\\end{oddtable}', defs), /oddsetting/);
  assert.equal(tableRisk('\\begin{mystery}a & b\\end{mystery}', defs), 'environment mystery');

  const table = '\\begin{longtblr}{colspec={ll}}a & b\\\\\n\\end{longtblr}';
  const blocks = [
    { id: 'lead', text: 'Lead paragraph.\n\\small', galley: { h: 20, d: 0, items: [{ k: 'box', h: 20 }] } },
    { id: 'table', text: table, galley: { h: 900, d: 0, items: [...tableMark(10), { k: 'box', h: 900 }] } },
  ];
  const engine = { mode: 'structured', blocks, geometry: { textheight: 600, topskip: { w: 10 } }, rescueQueue: new Map(),
    lastPreamble: preamble };
  const run = () => queueMovedOffsets(engine, {
    paginateNow: () => ({ blockEntry: new Map([['lead', 0], ['table', 40]]) }),
    rescueCacheKey: (b) => `${b.id}@${b.pageOffset}`,
    pumpRescues: () => {},
  });
  run();
  assert.equal(engine.rescueQueue.size, 0, 'TeX\'s box, as in ca21f57');
  blocks[0].text = '{Lead paragraph.\\small}';
  run();
  assert.deepEqual([...engine.rescueQueue.keys()], ['table'], 'a group\'s declaration ends with it');
  // split already, a definition typed above it: back to TeX's box
  engine.rescueQueue.clear();
  Object.assign(blocks[1], { rescued: true, galley: { h: 560, d: 0, items: [{ k: 'box', h: 560 }], tdomPageOff: 40, tdomSplit: true } });
  blocks[0].text = 'Lead paragraph.\n\\newcommand{\\gaugeunit}{cm}';
  run();
  assert.equal(blocks[1].contextNativeOwed, fnv1a(table));
  // the rows use a command the preamble does not define
  const unit = '\\begin{longtblr}{colspec={ll}}a & 123~\\gaugeunit\\\\\n\\end{longtblr}';
  Object.assign(blocks[1], { text: unit, rescued: false, contextRescue: null, contextNative: null, contextNativeOwed: null,
    galley: { h: 900, d: 0, items: [...tableMark(10), { k: 'box', h: 900 }] } });
  blocks[0].text = 'Lead paragraph.';
  engine.rescueQueue.clear();
  run();
  assert.equal(engine.rescueQueue.size, 0, 'the table names what only the body defines');
  blocks[1].text = unit.replace('\\gaugeunit', '\\unitname');
  run();
  assert.deepEqual([...engine.rescueQueue.keys()], ['table'], 'what the preamble defines, the isolated compile has');
});

// (#148, the owner's decision after Astra 23) The allow-list held the #148
// handbook to TeX's box: before its table, a \MetaLine stored its desk with
// \pgfkeys and an expl3 inventory fetched into \l_tmpa_tl, and the tests' own
// \filler counts with \k. A body that assigns only variables the preamble made
// (or expl3's scratch ones) leaves the table nothing it can lose, unless the
// table, the preamble's commands it uses, or the preamble's own settings and
// hooks read them, or the table uses code that cannot be read.
test('a tabularray table is split after a body that sets only the preamble\'s own variables, where nothing in the table reads them (#148)', () => {
  const preamble = String.raw`\usepackage{tabularray,pgfkeys,siunitx}
\newcount\k
\newlength\gw
\setlength{\gw}{4mm}
\newif\ifdraft
\newcommand\filler[2]{\k=0 \loop\advance\k by 1 #1\the\k\ \ifnum\k<#2 \repeat}
\pgfkeys{/sink/.is family,/sink,desk/.store in=\SinkDesk,level/.store in=\SinkLevel,desk=core,
  note/.code={\gdef\gaugeunit{cm}}}
\NewDocumentCommand{\MetaLine}{O{} m}{\pgfkeys{/sink,desk=core,level=normal,#1}\noindent\SinkDesk\quad #2\par}
\newcommand\gap{\rule{0pt}{\gw}}
\newcommand\deskcell{\textsf{\SinkDesk}}
\DeclareMathOperator{\gwop}{gw}
\ExplSyntaxOn
\prop_new:N \g_sink_prop
\prop_gput:Nnn \g_sink_prop {a} {b}
\cs_new_protected:Npn \sink_inventory: { \prop_get:NnN \g_sink_prop {a} \l_tmpa_tl \tl_use:N \l_tmpa_tl }
\ExplSyntaxOff`;
  const defs = preambleDefinitions(preamble);
  const sets = (text) => {
    const s = bodyState(text, defs);
    return s.risk ?? [...s.targets].sort().join(' ');
  };
  assert.equal(sets('PARA-A \\filler{a}{8} AEND'), 'k');
  assert.equal(sets('\\setlength{\\gw}{9mm}'), 'gw');
  assert.equal(sets('{\\global\\gw=9mm}'), 'gw');
  assert.equal(sets('\\drafttrue'), 'ifdraft');
  assert.equal(sets('\\MetaLine[desk=release,level=R20]{The desk line.}'), 'SinkDesk SinkLevel');
  assert.equal(sets('\\MetaLine{The desk line.}'), 'SinkDesk SinkLevel');
  assert.equal(sets('\\pgfkeys{/sink,desk=release}'), 'SinkDesk');
  assert.equal(sets('\\ExplSyntaxOn\\sink_inventory:\\ExplSyntaxOff'), 'g_sink_prop l_tmpa_tl');
  assert.equal(sets('\\ExplSyntaxOn \\tl_set:Nn \\l_tmpa_tl {x} \\ExplSyntaxOff'), 'l_tmpa_tl');
  for (const text of [
    '\\MetaLine[desk/.code={\\gdef\\gaugeunit{cm}}]{x}',
    '\\MetaLine[/tikz/line width=3pt]{x}',
    '\\MetaLine[note=1]{x}',
    '\\pgfkeys{/other,desk=x}',
    '\\pgfkeys{/sink,desk/.style={}}',
    '\\cnt=5',
    '\\setlength{\\tabcolsep}{2pt}',
    '\\ExplSyntaxOn \\tl_set:Nn \\l_user_tl {x} \\ExplSyntaxOff',
    '\\global\\let\\x\\relax',
  ]) assert.ok(bodyState(text, defs).risk, text);

  const row = (cell, spec = 'lX') => `\\begin{longtblr}{colspec={${spec}}}\nSite & ${cell}\\\\\n\\end{longtblr}`;
  const reads = (body, table, d = defs) => readsTargets(bodyState(body, d).targets, tableState(table, d), d);
  assert.equal(reads('PARA-A \\filler{a}{8} AEND', row('123')), null, 'the table reads no \\k');
  assert.equal(reads('\\MetaLine[desk=release]{x}', row('123')), null);
  assert.equal(reads('\\ExplSyntaxOn\\sink_inventory:\\ExplSyntaxOff', row('123')), null);
  assert.match(reads('\\setlength{\\gw}{9mm}', row('123', 'Q[l,wd=\\gw]X')), /gw: the table names it/);
  assert.match(reads('\\setlength{\\gw}{9mm}', row('\\gap 123')), /gw: the table names it/, 'through the preamble\'s command');
  assert.match(reads('\\setlength{\\gw}{9mm}', row('$\\gwop$ 123')), /the table uses \\gwop/, 'code that is not read');
  assert.equal(reads('\\setlength{\\gw}{9mm}', row('123 % \\gap')), null, 'only in a comment');
  assert.match(tableState(row('\\deskcell'), defs).risk, /SinkDesk/, 'a stored key\'s macro is not the preamble\'s command');
  for (const setting of ['\\SetTblrInner[longtblr]{rowsep=\\gw}', '\\AtBeginEnvironment{longtblr}{\\gap}']) {
    const d = preambleDefinitions(`${preamble}\n${setting}`);
    assert.match(reads('\\setlength{\\gw}{9mm}', row('123'), d), /gw: the preamble's settings name it/, setting);
  }

  const table = row('123');
  const blocks = [
    { id: 'lead', text: 'PARA-A \\filler{a}{8} AEND', galley: { h: 20, d: 0, items: [{ k: 'box', h: 20 }] } },
    { id: 'table', text: table, galley: { h: 900, d: 0, items: [...tableMark(10), { k: 'box', h: 900 }] } },
  ];
  const engine = { mode: 'structured', blocks, geometry: { textheight: 600, topskip: { w: 10 } }, rescueQueue: new Map(),
    lastPreamble: preamble };
  const run = () => {
    engine.rescueQueue.clear();
    queueMovedOffsets(engine, {
      paginateNow: () => ({ blockEntry: new Map([['lead', 0], ['table', 40]]) }),
      rescueCacheKey: (b) => `${b.id}@${b.pageOffset}`,
      pumpRescues: () => {},
    });
    return [...engine.rescueQueue.keys()];
  };
  assert.deepEqual(run(), ['table'], 'the #148 tests\' \\filler');
  blocks[0].text = '\\setlength{\\gw}{9mm}';
  blocks[1].text = row('\\gap 123');
  assert.deepEqual(run(), [], 'TeX\'s box: the rows read \\gw');
});

// (Astra 24) Three more places where the isolated compile read what the body
// had set: a register the rows read through a command's optional default
// (\newcommand{\campaign}[1][\number\surveyyear]{#1}: 2024 in all twelve rows
// for 2026), a note after the table in the same block (the block is what the
// compile sets, all of it), and the caption's number after
// \counterwithin{table}{section} in the body (表1 for 表1.1). A definition's
// code holds its argument specification and defaults; \let and
// \NewCommandCopy copy the meaning of the moment, \providecommand keeps one
// the name has; the whole block is checked; and a table is split only where
// its number prints from the preamble and the counters the compile is given.
test('an isolated compile is checked for what definitions\' defaults, the whole block and the caption\'s number read (#148, Astra 24)', () => {
  const preamble = String.raw`\usepackage{tabularray,amsmath,listings,tcolorbox}
\newlength\gw
\setlength{\gw}{3mm}
\newcount\surveyyear
\surveyyear=2024
\newcounter{visit}
\newcommand{\campaign}[1][\number\surveyyear]{#1}
\newcommand\gapN[1][\gw]{\rule{0pt}{#1}}
\NewDocumentCommand\gapO{O{\gw}}{\rule{0pt}{#1}}
\NewDocumentCommand\gapD{D<>{\gw}}{\rule{0pt}{#1}}
\NewDocumentCommand\gapE{E{^}{{\gw}}}{\rule{0pt}{#1}}
\newcommand\gapA{\rule{0pt}{\gw}}
\let\gapL\gapA
\NewCommandCopy\gapC\gapA
\renewcommand\gapA{\rule{0pt}{3mm}}
\newcommand\gapP{\rule{0pt}{\gw}}
\providecommand\gapP{\rule{0pt}{3mm}}
\providecommand\gapQ{\rule{0pt}{3mm}}
\newenvironment{gapped}[1][\gw]{\rule{0pt}{#1}}{}
\NewDocumentEnvironment{gappedO}{O{\gw}}{\rule{0pt}{#1}}{}
\newcommand\gwnote{\the\gw}
\newcommand\gap{\rule{0pt}{\gw}}
\newtcolorbox[auto counter]{gbox}{title=Box~\thetcbcounter}
\newtcolorbox{plainbox}{colback=white}
\newtheorem{thm}{Theorem}`;
  const defs = preambleDefinitions(preamble);
  const row = (cell) => `\\begin{longtblr}{colspec={lX}}\nSite & ${cell}\\\\\n\\end{longtblr}`;
  const reads = (body, block) => {
    const s = tableState(block, defs);
    return s.risk ?? readsTargets(bodyState(body, defs).targets, s, defs);
  };
  const six = '\\setlength{\\gw}{6mm}';
  assert.match(tableRisk(row('(\\campaign)'), defs), /\\campaign: \\number/, 'the optional default');
  for (const gap of ['\\gapN', '\\gapO', '\\gapD', '\\gapE', '\\gapL', '\\gapC', '\\gapP', '\\begin{gapped}\\end{gapped}',
    '\\begin{gappedO}\\end{gappedO}']) {
    assert.match(reads(six, row(`${gap} 123`)) ?? '', /gw: the table names it/, gap);
  }
  assert.equal(reads(six, row('\\gapA 123')), null, 'the source\'s later meaning reads no \\gw');
  assert.match(tableRisk(row('\\gapQ 123'), defs), /providecommand/, 'a package may hold the meaning');
  // the whole block
  assert.match(reads(six, `${row('123')}\nStrut height \\gwnote.`), /\\gwnote: \\the/, 'a note after the table');
  assert.match(reads(six, `Lead \\gap line.\n${row('123')}`), /gw: the table names it/, 'text before it');
  assert.equal(reads(six, `Lead line.\n${row('123')}\nNote line.`), null);
  // counters: the body before the block
  for (const text of ['\\counterwithin{table}{section}', '\\numberwithin{table}{section}', '\\appendix',
    '\\stepcounter{lstlisting}', '\\refstepcounter{enumi}', '\\hyphenpenalty 10000', '\\graphicspath{{img/}}']) {
    assert.ok(bodyRisk(text, defs), text);
  }
  assert.equal(bodyRisk('\\stepcounter{visit}\\refstepcounter{equation}', defs), null, 'counters the compile is given');
  // counters: the block
  assert.match(tableRisk(`See below.\\label{reg}\n${row('123')}`, defs), /\\label/, 'the body\'s \\@currentlabel');
  assert.equal(tableRisk(`\\section{Data}\\label{sec:d}\n${row('123')}`, defs), null, 'after a heading of the block');
  // (only a heading that is surely numbered sets \@currentlabel there)
  for (const head of ['\\section*{Data}', '\\subsubsection{Data}', '\\paragraph{Data}']) {
    assert.match(tableRisk(`${head}\\label{sec:d}\n${row('123')}`, defs) ?? '', /\\label/, head);
  }
  assert.match(tableRisk(`\\section{Data}\\label{sec:d}\n${row('123')}`,
    preambleDefinitions(`${preamble}\n\\setcounter{secnumdepth}{0}`)) ?? '', /\\label/, 'headings left unnumbered');
  assert.match(tableRisk(`\\section{Data}\\label{sec:d}\n${row('123')}`,
    preambleDefinitions(`${preamble}\n\\renewcommand\\section[1]{\\par\\textbf{#1}\\par}`)) ?? '', /\\label/, 'a heading of the preamble\'s');
  assert.equal(tableRisk(`${row('123')}\n\\begin{equation}E\\label{eq:e}\\end{equation}`, defs), null, 'in a numbered display');
  assert.ok(tableRisk(`${row('123')}\n\\begin{align}E\\label{eq:e}\\nonumber\\\\F\\end{align}`, defs), 'a line left unnumbered');
  assert.match(tableRisk(`${row('123')}\n\\begin{tcolorbox}[title=Box~\\thetcbcounter]x\\end{tcolorbox}`, defs) ?? '', /tcolorbox|thetcbcounter/);
  assert.match(tableRisk(`${row('123')}\n\\begin{gbox}x\\end{gbox}`, defs), /gbox.*numbered/);
  assert.equal(tableRisk(`${row('123')}\n\\begin{plainbox}x\\end{plainbox}\\begin{thm}x\\end{thm}` +
    '\\begin{tcolorbox}[title=T]x\\end{tcolorbox}', defs), null);
  assert.match(tableRisk(`${row('123')}\n\\begin{tcolorbox}[auto counter]x\\end{tcolorbox}`, defs), /numbered/);
  assert.match(tableRisk(`${row('123')}\n\\begin{lstlisting}[caption=x]\ny\n\\end{lstlisting}`, defs), /lstlisting/);
  assert.equal(tableRisk(`${row('123')}\n\\begin{verbatim}\n\\undefinedthing\n\\end{verbatim}`, defs), null);
  assert.match(tableRisk(`${row('123')}\n\\begin{enumerate}[resume]\\item x\\end{enumerate}`, defs), /resumes/);
  assert.equal(tableRisk(`${row('123')}\nVisit \\thevisit.`, defs), null, 'a counter the compile is given');
  // counters: how the preamble prints the table's number
  const numbers = (pre) => counterRisk(preambleDefinitions(pre));
  assert.equal(numbers(''), null, 'the class\'s \\thetable');
  assert.equal(numbers('\\counterwithin{table}{section}'), null);
  assert.equal(numbers('\\newcounter{campaign}\n\\renewcommand\\thetable{\\arabic{campaign}-\\arabic{table}}'), null);
  assert.match(numbers('\\makeatletter\\renewcommand\\thetable{\\thepage.\\@arabic\\c@table}\\makeatother') ?? '', /thepage/);
  assert.match(numbers('\\counterwithin{table}{subparagraph}') ?? '', /subparagraph/);
  assert.match(numbers('\\newcommand\\bysection{\\counterwithin{table}{section}}') ?? '', /counterwithin/);
  assert.match(numbers('\\DefTblrTemplate{caption-tag}{page}{\\tablename\\ \\thetable\\ p.\\thepage}') ?? '', /thepage/);

  // a \begingroup left open before the table: what it declares reaches it
  const table = row('123');
  const blocks = [
    { id: 'lead', text: '\\begingroup\\small Lead paragraph.', galley: { h: 20, d: 0, items: [{ k: 'box', h: 20 }] } },
    { id: 'table', text: table, galley: { h: 900, d: 0, items: [...tableMark(10), { k: 'box', h: 900 }] } },
  ];
  const engine = { mode: 'structured', blocks, geometry: { textheight: 600, topskip: { w: 10 } }, rescueQueue: new Map(),
    lastPreamble: preamble };
  const run = () => {
    engine.rescueQueue.clear();
    queueMovedOffsets(engine, {
      paginateNow: () => ({ blockEntry: new Map([['lead', 0], ['table', 40]]) }),
      rescueCacheKey: (b) => `${b.id}@${b.pageOffset}`,
      pumpRescues: () => {},
    });
    return [...engine.rescueQueue.keys()];
  };
  assert.deepEqual(run(), [], 'the table is inside the group');
  blocks[0].text = '\\begingroup\\small Lead paragraph.\\endgroup';
  assert.deepEqual(run(), ['table'], 'closed before it');
  // the counters the engine gives are the ones the rule takes
  engine.counters = ['table'];
  engine.lastPreamble = `${preamble}\n\\counterwithin{table}{section}`;
  assert.deepEqual(run(), [], 'a section the compile is not given');
});

// (Astra 23) The overflow test took the tallest box of the block for the
// table: a three-row register that fits on page 1, a photograph after it in
// the same block moving to page 2, was split in isolation without the body's
// \sisetup (123.5 where print shows 124). The table's own box is the one
// after the mark tabularray leaves (\hbox{}\kern-\topskip); a block whose
// boxes cannot be told apart keeps TeX's box.
test('a tabularray table is told from the other boxes of its block by tabularray\'s own mark (#148, Astra 23)', () => {
  const table = '\\begin{longtblr}[caption={Survey results}]{colspec={lX}}a & b\\\\\n\\end{longtblr}';
  const tail = [{ k: 'glue', a: 17.93 }, { k: 'box', h: 198.43, d: 1.93, w: 317 }, { k: 'glue', a: 7.85 },
    { k: 'box', h: 7.13, d: 2.05, w: 317 }];
  // (the items TeX gave the register: tabularray's mark, its caption's
  // empty boxes, the table, then the line with the photograph)
  const register = [{ k: 'glue', a: 14.88 }, ...tableMark(9.96), { k: 'glue', a: 0 }, { k: 'box', h: 0, d: 0, w: 317 },
    { k: 'box', h: 0, d: 0, w: 317, runs: [{}] }, { k: 'pen', v: 10000 }, { k: 'glue', a: 0 },
    { k: 'box', h: 118.41, d: 0, w: 317 }, ...tail];
  assert.deepEqual(tableBoxes(register, 9.96, 1), [9]);
  assert.equal(tableBoxes(register, 9.96, 2), null, 'two tables, one mark');
  assert.equal(tableBoxes([{ k: 'box', h: 118 }, ...tail], 9.96, 1), null, 'no mark');
  assert.equal(tableBoxes(register, 0, 1), null);
  const photoFirst = [{ k: 'box', h: 198.43, d: 1.93, w: 317 }, { k: 'glue', a: 17.93 }, ...tableMark(9.96),
    { k: 'box', h: 300, d: 0, w: 317 }];
  const blocks = [
    { id: 'photo', text: `${table}\nLocation plate: \\includegraphics[height=70mm]{plate}\\par`,
      galley: { h: itemsHeight(register), d: 0, items: register } },
    { id: 'unmarked', text: table, galley: { h: 600, d: 0, items: [{ k: 'box', h: 600, d: 0 }] } },
    { id: 'first', text: `Plate: \\includegraphics{plate}\\par\n${table}`, galley: { h: itemsHeight(photoFirst), d: 0, items: photoFirst } },
  ];
  const engine = { mode: 'structured', blocks, geometry: { textheight: 481.89, topskip: { w: 9.96 } }, rescueQueue: new Map() };
  queueMovedOffsets(engine, {
    paginateNow: () => ({ blockEntry: new Map([['photo', 283], ['unmarked', 100], ['first', 20]]) }),
    rescueCacheKey: (b) => `${b.id}@${b.pageOffset}`,
    pumpRescues: () => {},
  });
  assert.deepEqual([...engine.rescueQueue.keys()], ['first'],
    'the register fits and only its photograph moves on; a table that cannot be told apart is not split; ' +
    'a table after a photograph that runs past the foot is');
  assert.deepEqual(blocks[2].contextNative.boxes, [5]);
});

// tabularray leaves its page-top mark only where \pagegoal is \maxdimen. On
// the dormant page an insert takes its room off \pagegoal as on any page, so
// from the first footnote of a document on no long table has the mark: it
// opens with the space before a table instead, and the table that ran past
// the foot of its page stayed one box (a page more than print, until the
// exact paper came: tex64-internal #148, the decorated document's table).
// What tabularray sets before every long table is still there: the empty
// line it leaves vertical mode with, a rule of no height and a \nobreak.
test('a tabularray table set after a footnote is found by the lines tabularray opens it with (#148)', () => {
  const line = { k: 'box', h: 0, d: 0, w: 343.71, runs: [] };
  const rule = (h = 0) => ({ k: 'box', h: 0, d: 0, w: 343.71, runs: [{ rule: true, h, rd: 0, w: 343.71 }] });
  const opening = [{ k: 'glue', a: 17.93 }, { k: 'glue', a: 0 }, { k: 'glue', a: 0 }, line, rule(), { k: 'pen', v: 10000 },
    { k: 'glue', a: 0 }, { k: 'glue', a: 0 }];
  const table = { k: 'box', h: 815.93, d: 0, w: 343.71, runs: [{}, {}] };
  const after = [{ k: 'glue', a: 17.93 }, { k: 'box', h: 7.13, d: 2.05, w: 343.71, runs: [{}] }];
  const items = [...opening, table, ...after];
  assert.deepEqual(tableBoxes(items, 10.96, 1), [opening.length]);
  assert.deepEqual(tableBoxes([...opening, { k: 'ev', n: 0 }, { k: 'ev', n: 1 }, { k: 'tl' }, table, ...after], 10.96, 1),
    [opening.length + 3], 'behind the marks a \\label leaves, as with the page-top mark');
  // one table with the mark and one after the footnote that follows it
  const marked = [...tableMark(10.96), line, rule(), { k: 'pen', v: 10000 }, { k: 'box', h: 120, d: 0, w: 343.71 }];
  assert.deepEqual(tableBoxes([...marked, { k: 'glue', a: 12 }, ...items], 10.96, 2), [marked.length - 1, marked.length + 1 + opening.length]);
  // the marks alone decide where they account for every table: the opening lines inside a marked table are not a second one
  assert.deepEqual(tableBoxes(marked, 10.96, 1), [marked.length - 1]);
  assert.equal(tableBoxes(marked, 10.96, 2), null);
  // a line and a rule that are not tabularray's opening are no table
  assert.equal(tableBoxes([line, rule(0.4), { k: 'pen', v: 10000 }, table], 10.96, 1), null, 'a rule with a height');
  assert.equal(tableBoxes([line, rule(), { k: 'glue', a: 0 }, table], 10.96, 1), null, 'no \\nobreak after the rule');
  assert.equal(tableBoxes([{ ...line, runs: [{}] }, rule(), { k: 'pen', v: 10000 }, table], 10.96, 1), null, 'a line with something on it');
  assert.equal(tableBoxes([...opening, { k: 'ev', n: 0 }], 10.96, 1), null, 'no box behind the opening');
  // set in the chain, the table that runs past the foot of its page is split in isolation
  const text = '\\begin{longtblr}[caption={Replay matrix},label={tab:replay}]{colspec={lX[l]r}}a & b & c\\\\\n\\end{longtblr}';
  const block = { id: 'table', text, galley: { h: itemsHeight(items), d: 0, items } };
  const engine = { mode: 'structured', blocks: [block], geometry: { textheight: 593.57, topskip: { w: 10.96 } }, rescueQueue: new Map() };
  queueMovedOffsets(engine, {
    paginateNow: () => ({ blockEntry: new Map([['table', 175.25]]) }),
    rescueCacheKey: (b) => `${b.id}@${b.pageOffset}`,
    pumpRescues: () => {},
  });
  assert.deepEqual([...engine.rescueQueue.entries()], [['table', 'table@175.25']]);
});

// A \label among the table's options sets the page counter and puts it back
// (cleveref): two page-style marks stand between tabularray's mark and the
// table's box once the table is set in the chain. They take no room, like
// the caption's empty boxes. The search stopped at them, so the table of a
// cell just typed into was never found and stayed one box taller than its
// page until the exact paper came (tex64-internal #148).
test('a tabularray table is found behind the marks a \\label leaves before its box (#148)', () => {
  const head = [{ k: 'glue', a: 14.88 }, ...tableMark(9.96), { k: 'glue', a: 0 }, { k: 'box', h: 0, d: 0, w: 317 },
    { k: 'box', h: 0, d: 0, w: 317, runs: [{}] }, { k: 'pen', v: 10000 }];
  const table = { k: 'box', h: 815.93, d: 0, w: 317 };
  const labelled = [...head, { k: 'ev', n: 0 }, { k: 'ev', n: 1 }, { k: 'tl' }, { k: 'glue', a: 0 }, { k: 'glue', a: 0 }, table];
  assert.deepEqual(tableBoxes(labelled, 9.96, 1), [labelled.length - 1]);
  assert.deepEqual(tableBoxes([...head, { k: 'glue', a: 0 }, table], 9.96, 1), [head.length + 1], 'and with none, as before');
  // a mark is no table: the photograph after it is still not taken for one
  assert.equal(tableBoxes([...head, { k: 'ev', n: 0 }], 9.96, 1), null);
  // set in the chain after a keystroke, the table that runs past the foot is split again
  const text = '\\begin{longtblr}[caption={Replay matrix},label={tab:replay}]{colspec={lX[l]r}}a & b & c\\\\\n\\end{longtblr}';
  const block = { id: 'table', text, galley: { h: itemsHeight(labelled), d: 0, items: labelled } };
  const engine = { mode: 'structured', blocks: [block], geometry: { textheight: 481.89, topskip: { w: 9.96 } }, rescueQueue: new Map() };
  queueMovedOffsets(engine, {
    paginateNow: () => ({ blockEntry: new Map([['table', 175.25]]) }),
    rescueCacheKey: (b) => `${b.id}@${b.pageOffset}`,
    pumpRescues: () => {},
  });
  assert.deepEqual([...engine.rescueQueue.entries()], [['table', 'table@175.25']]);
  assert.equal(block.contextRescue, fnv1a(text));
});

// A long table that kept its split while it was typed into
// (typeset-dispatch.js contextSplit) has no box of TeX's own to be measured
// by. Its isolated compile is the measure: set whole at its place, the walk
// sets TeX's box again, as the same table opened that short has it; and so
// it does once the body sets what an isolated compile has not (#148).
test('a tabularray table that kept its split through an edit goes back to TeX\'s box where it fits whole (#148)', () => {
  const text = '\\begin{longtblr}{colspec={ll}}a & b\\\\\n\\end{longtblr}';
  const sig = fnv1a(text);
  const iso = (more = {}) => ({ h: 300, d: 0, items: [{ k: 'box', h: 300 }], tdomPageOff: 142.75, tdomSplit: true,
    tdomPaintSourceHash: 'now', ...more });
  const table = { id: 'table', text, hash: 'now', rescued: true, contextRescue: sig, pageOffset: 142.75, galley: iso() };
  const blocks = [{ id: 'lead', text: 'Lead paragraph.', galley: { h: 20, d: 0, items: [{ k: 'box', h: 20 }] } }, table];
  const engine = { mode: 'structured', blocks, geometry: { textheight: 481.89, topskip: { w: 9.96 } }, rescueQueue: new Map(),
    lastPreamble: '\\documentclass{article}\n\\usepackage{tabularray}' };
  const run = () => {
    engine.rescueQueue.clear();
    queueMovedOffsets(engine, {
      paginateNow: () => Object.assign([], { blockEntry: new Map([['lead', 0], ['table', 142.75]]) }),
      rescueCacheKey: (b) => `${b.id}@${b.pageOffset}`,
      pumpRescues: () => {},
    });
    return [...engine.rescueQueue.keys()];
  };
  const split = () => Object.assign(table, { contextRescue: sig, contextNativeOwed: null, contextFlips: null });
  table.galley = iso({ tdomStale: true });
  assert.deepEqual(run(), [], 'the split it still shows is of an earlier text');
  table.galley = iso({ tdomPaintSourceHash: 'before' });
  assert.deepEqual(run(), []);
  table.galley = iso({ h: 560, items: [{ k: 'box', h: 330 }, { k: 'eject' }, { k: 'box', h: 230 }] });
  assert.deepEqual(run(), [], 'split across the page, it stays so');
  assert.equal(table.contextRescue, sig);
  table.galley = iso({ h: 360 });
  assert.deepEqual(run(), [], 'its box does not fit below its place');
  table.galley = iso();
  assert.deepEqual(run(), ['table'], 'whole at its place: the walk sets the table again');
  assert.equal(table.contextRescue, null);
  assert.equal(table.contextNativeOwed, sig, 'TeX\'s own box is owed (engine-v3.js #asyncRescueOne)');
  // a definition typed above it: TeX's box, though the table runs past the foot
  split();
  table.galley = iso({ h: 560, items: [{ k: 'box', h: 330 }, { k: 'eject' }, { k: 'box', h: 230 }] });
  blocks[0].text = 'Lead paragraph.\n\\newcommand{\\gaugeunit}{cm}';
  assert.deepEqual(run(), ['table']);
  assert.equal(table.contextNativeOwed, sig);
  // two states that keep moving each other stop after a few changes
  blocks[0].text = 'Lead paragraph.';
  table.galley = iso();
  split();
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(run(), ['table'], `change ${round + 1}`);
    Object.assign(table, { contextRescue: sig, contextNativeOwed: null });
  }
  assert.deepEqual(run(), [], 'and then it keeps its split');
});

// (Astra 22) A manual showing a table's source in a verbatim block opened no
// table; split in isolation, its example moved to the next page and lost the
// \small the body had set. Only what TeX executes opens a table.
test('a table\'s source shown as literal text opens no table (#148, Astra 22)', () => {
  const opener = '\\begin{longtblr}{colspec={ll}}\na & b\\\\\n\\end{longtblr}';
  for (const text of [
    `Example:\n\\begin{verbatim}\n${opener}\n\\end{verbatim}`,
    `\\begin{lstlisting}[basicstyle=\\small]\n${opener}\n\\end{lstlisting}`,
    `\\begin{minted}{latex}\n${opener}\n\\end{minted}`,
    `\\begin{Verbatim}[fontsize=\\small]\n${opener}\n\\end{Verbatim}`,
    `Text.\n% ${opener.replace(/\n/g, '\n% ')}`,
    'The opener \\verb|\\begin{longtblr}| starts a table.',
    'The opener \\lstinline{\\begin{longtblr}} starts a table.',
    'The opener \\texttt{\\detokenize{\\begin{longtblr}}} starts a table.',
  ]) assert.equal(opensTabularrayLongTable(text), false, text);
  const user = `\\begin{code}\n${opener}\n\\end{code}`;
  assert.equal(opensTabularrayLongTable(user, [], new Set(['code'])), false, 'a literal environment the preamble declares');
  assert.equal(opensTabularrayLongTable(user), true, 'not declared literal: an ordinary environment');
  assert.equal(opensTabularrayLongTable(`\\begin{verbatim}\nx\n\\end{verbatim}\n${opener}`), true, 'a table after the listing');
  assert.equal(opensTabularrayLongTable('100\\% sure.\n' + opener), true);
  assert.equal(opensTabularrayLongTable('A gridrun.', ['longtblr']), true, 'behind a wrapper');
  const text = `Example:\n\\begin{verbatim}\n${opener}\n\\end{verbatim}`;
  const blocks = [{ id: 'manual', text, galley: { h: 900, d: 0, items: [{ k: 'box', h: 900 }] } }];
  const engine = { mode: 'structured', blocks, geometry: { textheight: 600 }, rescueQueue: new Map() };
  queueMovedOffsets(engine, {
    paginateNow: () => ({ blockEntry: new Map([['manual', 40]]) }),
    rescueCacheKey: (b) => `${b.id}@${b.pageOffset}`,
    pumpRescues: () => {},
  });
  assert.equal(engine.rescueQueue.size, 0);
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
  // (pageTop: the page put it at its top, rescue-offsets.js)
  const top = isoJob({ id: 'b1', text, pageOffset: 0, pageTop: true }, source);
  assert.equal(top.splitMode, true);
  assert.equal(top.pageTop, true);
  assert.doesNotMatch(top.isoTex, anchor, 'TeX discards the heading\'s before-skip at the top of the page, as in print');
  assert.match(top.isoTex, /"topskip"/, 'the harvest leaves out the page\'s \\topskip when nothing ships');
  const below = isoJob({ id: 'b1', text, pageOffset: 140 }, source);
  assert.match(below.isoTex, anchor, 'below other material the box holds the strut');
  assert.doesNotMatch(below.isoTex, /"topskip"/);
  // (Astra 14) a block no pagination has placed yet (the first walk of an
  // open) is compiled with the box: that galley serves it anywhere below the
  // top while it fits, where one set as the top of a page lacks its glue
  const unplaced = isoJob({ id: 'b1', text }, source);
  assert.equal(unplaced.pageTop, false);
  assert.match(unplaced.isoTex, anchor);
  // an index opens its own page: its \clearpage ships the empty box's page
  const index = isoJob({ id: 'b1', text: '\\printindex', pageOffset: 0, pageTop: true, structuralSinks: ['multicols'] },
    '\\documentclass{article}\\usepackage{imakeidx}\\makeindex\\begin{document}\\printindex\\end{document}');
  assert.match(index.isoTex, anchor);
  // a block that is not split keeps the absorb path's box
  const plain = isoJob({ id: 'b1', text: 'ordinary paragraph', pageOffset: 0, pageTop: true },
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

// (Astra 14) A split block's galley set as the top of a page and one set
// below other material are different galleys: where the block moves from
// the one place to the other, it is compiled again, though it fits on its
// page either way (the offset shortcuts reused a short longtable measured at
// the top on open 34bp down, and the text after it sat 15bp high).
test('a split block is compiled again where it moves between the top of a page and below other material (#148, Astra 14)', () => {
  const text = '\\begin{longtable}{ll}a & b\\\\\n\\end{longtable}';
  const galley = (off, top) => ({ h: 60, d: 0, items: [{ k: 'box', h: 60 }], tdomPageOff: off, tdomSplit: true, tdomPageTop: top });
  const blocks = [
    { id: 'down', text, rescued: true, pageOffset: 0, galley: galley(0, true) },
    { id: 'up', text, rescued: true, pageOffset: 140, galley: galley(140, false) },
    { id: 'first', text, rescued: true, galley: galley(0, false) },
    { id: 'stays', text, rescued: true, pageOffset: 0, pageTop: true, galley: galley(0, true) },
    { id: 'lower', text, rescued: true, pageOffset: 80, galley: galley(80, false) },
    { id: 'plain', text: 'A paragraph set apart.', rescued: true, galley: { ...galley(0, false), tdomSplit: false } },
  ];
  const engine = { mode: 'structured', blocks, geometry: { textheight: 550 }, rescueQueue: new Map() };
  const run = (entries) => queueMovedOffsets(engine, {
    paginateNow: () => ({ blockEntry: new Map(entries) }),
    rescueCacheKey: (block) => `${block.id}@${block.pageOffset}${block.pageTop ? ':top' : ''}`,
    pumpRescues: () => {},
  });
  run([['down', 34], ['up', 0], ['first', 0], ['stays', 0], ['lower', 120], ['plain', 0]]);
  assert.deepEqual([...engine.rescueQueue.entries()], [
    ['down', 'down@34'],
    ['up', 'up@0:top'],
    ['first', 'first@0:top'],
  ], 'set at the top and now lower, set lower and now at the top, set before the page placed it and at the top');
  assert.deepEqual(blocks.map((b) => b.pageTop), [false, true, true, true, false, false]);
});
