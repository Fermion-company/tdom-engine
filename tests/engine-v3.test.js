// Integration tests for the checkpoint engine — the endgame architecture.
// These fork real lualatex processes; skipped without a TeX installation.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, mkdtempSync, writeFileSync, readdirSync, utimesSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { includeHoldsText, includeReadCurrent, inputReadCurrent } from '../engine/checkpoint/include-cache.js';
import { watchInclude } from '../engine/checkpoint/include-expander.js';
import { fnv1a } from '../engine/hash.js';

const DEMO = readFileSync(fileURLToPath(new URL('../samples/demo-lua.tex', import.meta.url)), 'utf8');
const WORK = fileURLToPath(new URL('../.tdom-v3-test', import.meta.url));

const available = await promisify(execFile)('lualatex', ['--version'], { timeout: 15_000 }).then(
  () => true,
  () => false
);
const opts = available ? {} : { skip: 'lualatex not installed' };

let eng;
before(async () => {
  if (!available) return;
  rmSync(WORK, { recursive: true, force: true });
  eng = new CheckpointEngine({ workDir: WORK });
  await eng.open(DEMO);
});
after(async () => {
  if (eng) await eng.close();
});

test('open builds the resident chain with real label values', opts, () => {
  const dom = eng.getDOM();
  assert.ok(dom.pageCount >= 2);
  assert.equal(dom.labels['sec:math'], '2');
  assert.equal(dom.labels['eq:gauss'], '1');
  assert.equal(dom.labels['thm:main'], '2.1');
  assert.ok(dom.checkpoints.length >= dom.blocks.length, 'one checkpoint per block boundary');
  assert.ok(eng.getFontManifest().length >= 3, 'real font files registered');
});

test('a word edit costs single-digit milliseconds of typesetting', opts, async () => {
  const src = eng.getSource();
  const idx = src.indexOf('watch the inspector');
  const t0 = performance.now();
  const r = await eng.edit(idx, idx + 'watch'.length, 'check');
  const wall = performance.now() - t0;
  assert.ok(r.stats.blocksTypeset <= 2, `edited + convergence probe only (got ${r.stats.blocksTypeset})`);
  assert.deepEqual(r.dirtyPages, [1]);
  assert.ok(r.stats.pagesReused >= r.stats.pageCount - 1, 'untouched pages adopted');
  assert.ok(wall < 500, `fork-resume edit should be fast, took ${wall.toFixed(0)}ms`);
  // steady-state check: repeat edits stay in the same class
  let worst = 0;
  for (let i = 0; i < 5; i++) {
    const t1 = performance.now();
    await eng.edit(idx, idx + 5, i % 2 ? 'check' : 'watch');
    worst = Math.max(worst, performance.now() - t1);
  }
  assert.ok(worst < 500, `worst repeat edit ${worst.toFixed(0)}ms`);
});

test('display lists carry real glyph runs with TeX positions', opts, () => {
  const dl = eng.getDisplayLists()[0];
  const glyphs = dl.commands.filter((c) => c.op === 'glyphs');
  assert.ok(glyphs.length > 100, 'page 1 painted from glyph runs');
  assert.ok(glyphs.every((g) => typeof g.x === 'number' && typeof g.y === 'number' && g.fam));
  const rules = dl.commands.filter((c) => c.op === 'rule');
  assert.ok(rules.length >= 1, 'fraction bars / rules present');
});

test('equation insertion renumbers downstream through the live chain', opts, async () => {
  const src = eng.getSource();
  const idx = src.indexOf('\\begin{equation}');
  const r = await eng.edit(idx, idx, '\\begin{equation}q=1\\end{equation}\n\n');
  assert.ok(r.stats.labelsChanged.includes('eq:gauss'));
  assert.equal(eng.getDOM().labels['eq:gauss'], '2', 'gauss renumbered 1 -> 2');
  // revert
  const src2 = eng.getSource();
  const ins = '\\begin{equation}q=1\\end{equation}\n\n';
  const i2 = src2.indexOf(ins);
  await eng.edit(i2, i2 + ins.length, '');
  assert.equal(eng.getDOM().labels['eq:gauss'], '1', 'renumbering reverted');
});

test('TikZ blocks are flagged for the exact-render tier and get chunks', opts, async () => {
  const dom = eng.getDOM();
  const gfx = dom.blocks.filter(
    (b) => b.gfxChunks.length > 0 && eng.blocks[b.index]?.text.includes('tikzpicture')
  );
  assert.ok(gfx.length >= 1, 'tikz block detected via pdf literals');
  // wait for the async exact render to land
  const id = gfx[0].gfxChunks?.[0] ?? gfx[0].id;
  for (let i = 0; i < 100 && !eng.getChunkSVG(id); i++) {
    await new Promise((r) => setTimeout(r, 200));
  }
  const svg = eng.getChunkSVG(id);
  assert.ok(svg && svg.includes('<svg'), 'exact chunk rendered');
});

// The gate asks whether each glyph can be drawn, not whether it is math
// (docs/09): a formula whose glyphs come from the font files TeX used is
// drawn from those (glyph text or outlines) and waits for no picture.
test('math whose glyphs can be drawn passes the fidelity gate as glyphs and outlines, with no exact chunk', opts, async () => {
  const eqBlock = eng.blocks.find((b) => b.text.includes('\\begin{equation}'));
  assert.ok(eqBlock, 'the demo has an equation');
  assert.ok(!eqBlock.fidelity?.exact, `equation block drawn from its glyphs (${JSON.stringify(eqBlock.fidelity)})`);
  assert.ok(!eqBlock.needsRender, 'and owes no RENDER');
  await eng.renderTask.catch(() => {});
  const cmds = eng.getDisplayLists().flatMap((dl) => dl.commands.filter((c) => c.src === eqBlock.id));
  assert.ok(cmds.some((c) => c.op === 'outline' || c.op === 'glyphs'), 'the formula is drawn from its glyphs');
  assert.ok(!cmds.some((c) => c.op === 'chunk' || c.op === 'pending-exact'), 'not from a picture');
  // the outlines it names travel with the list that names them
  const lists = eng.getDisplayLists().filter((dl) => dl.commands.some((c) => c.src === eqBlock.id && c.op === 'outline'));
  for (const dl of lists) {
    for (const c of dl.commands.filter((cmd) => cmd.op === 'outline')) {
      assert.ok(c.g.every(([id]) => typeof dl.outlines?.[id] === 'string'), 'every outline a list names is in it');
    }
  }
});

test('inline math lines stay glyphs like plain paragraphs when their glyphs can be drawn', opts, () => {
  const inline = eng.blocks.find((b) => /\$[^$]+\$/.test(b.text) && !b.gfx);
  if (!inline) return; // demo may not carry inline math outside gfx blocks
  assert.ok(!inline.fidelity?.exact, 'inline math is drawn from its glyphs');
  const plain = eng.blocks.find(
    (b) => b.fidelity && b.fidelity.level === 'safe-glyph' && b.fidelity.lines > 0
  );
  assert.ok(plain, 'plain prose blocks remain safe-glyph');
});

test('preamble edits take the honest full-rebuild path', opts, async () => {
  const src = eng.getSource();
  const anchor = '\\newtheorem{theorem}{Theorem}[section]';
  const idx = src.indexOf(anchor);
  const r = await eng.edit(idx, idx + anchor.length, '\\newtheorem{theorem}{Satz}[section]');
  assert.ok(r.stats.rebooted, 'root process rebooted on preamble change');
  assert.ok(eng.getDOM().labels['sec:math'] === '2', 'state rebuilt correctly');
});

test('a changed \\newcommand body re-runs in front of the blocks that use it, without a reboot (#93)', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-preamble-patch-'));
  const para = (k) => `Paragraph ${k} of ordinary prose that fills a line or two of the preview in this test.`;
  const doc = (body, wrap = '\\fbox{#1}') => [
    '\\documentclass{article}',
    `\\newcommand{\\engine}{${body}}`,
    `\\newcommand{\\boxed}[1]{${wrap}}`,
    '\\newcommand{\\both}{\\engine{} and more}',
    '\\begin{document}',
    ...Array.from({ length: 16 }, (_, k) =>
      (k === 3 ? 'Here the \\engine{} appears. ' : k === 9 ? 'A \\boxed{word} here. ' : k === 13 ? 'Also \\both. ' : '') + para(k) + '\n'),
    '\\end{document}', '',
  ].join('\n');
  const eng = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  const fresh = new CheckpointEngine({ workDir: path.join(root, 'fresh'), docDir: root });
  const fresh2 = new CheckpointEngine({ workDir: path.join(root, 'fresh2'), docDir: root });
  const galleys = (e) => e.blocks.map((b) => b.galleyHash);
  try {
    await eng.open(doc('Fermion TeX Engine'));
    await eng.bgTask;
    const rootPid = eng.root?.pid;
    const src = eng.getSource();
    const at = src.indexOf('Fermion TeX Engine');
    const r = await eng.edit(at, at + 'Fermion TeX Engine'.length, 'A Much Longer Engine Name');
    await eng.bgTask;
    assert.ok(!r.stats.rebooted, 'no reboot');
    assert.equal(eng.root?.pid, rootPid, 'the booted root stays');
    assert.equal(eng.preamblePatches, 1);
    assert.equal(eng.lastPreamblePatch.dirty, 2, 'the block using \\engine and the one using \\both');
    assert.ok(r.stats.blocksTypeset < eng.blocks.length, `blocks typeset: ${r.stats.blocksTypeset}`);
    await fresh.open(doc('A Much Longer Engine Name'));
    assert.deepEqual(galleys(eng), galleys(fresh), 'the same galleys as a document opened with the new preamble');
    // a second declaration, then both back: the prelude follows the booted root
    const at2 = eng.getSource().indexOf('\\fbox{#1}');
    await eng.edit(at2, at2 + '\\fbox{#1}'.length, '\\textbf{#1}');
    await eng.bgTask;
    assert.equal(eng.preamblePatches, 2);
    assert.equal(eng.lastPreamblePatch.dirty, 1);
    const back = eng.getSource().replace('A Much Longer Engine Name', 'Fermion TeX Engine').replace('\\textbf{#1}', '\\fbox{#1}');
    await eng.edit(0, eng.getSource().length, back);
    await eng.bgTask;
    assert.equal(eng.preamblePatches, 3);
    assert.equal(eng.defsPatch, null, 'nothing left to re-run');
    assert.equal(eng.root?.pid, rootPid);
    await fresh2.open(doc('Fermion TeX Engine'));
    assert.deepEqual(galleys(eng), galleys(fresh2));
    // a package change still reboots
    const pkg = eng.getSource().indexOf('\\begin{document}');
    const r4 = await eng.edit(pkg, pkg, '\\usepackage{amssymb}\n');
    assert.ok(r4.stats.rebooted);
  } finally {
    await eng.close();
    await fresh.close();
    await fresh2.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the engine survives malformed input mid-typing', opts, async () => {
  const src = eng.getSource();
  const idx = src.indexOf('Edit any word');
  // Run alone, this test can snapshot the pages before the running-head job
  // of the open lands (hfSig null) and compare after it did.
  for (const deadline = Date.now() + 10_000; (eng.hfPending || eng.hfQueued) && Date.now() < deadline;) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const blocksBefore = eng.blocks.map((block) => block.id);
  const pagesBefore = eng.getDisplayLists();
  const r1 = await eng.edit(idx, idx, '\\emph{');
  assert.ok(r1.rev > 0, 'unclosed group tolerated');
  assert.equal(r1.stats.chainVerdict, 'closure-deferred', 'unfinished syntax never enters TeX');
  assert.equal(r1.stats.blocksTypeset, 0, 'no speculative typeset runs');
  assert.deepEqual(eng.blocks.map((block) => block.id), blocksBefore, 'last-good block tree is retained');
  assert.deepEqual(eng.getDisplayLists(), pagesBefore, 'last-good pages are retained byte-for-byte');
  const r2 = await eng.edit(idx, idx + 6, '');
  assert.ok(r2.rev > r1.rev, 'recovered after fix');
  assert.notEqual(r2.stats.chainVerdict, 'closure-deferred', 'normal path resumes after closure');
});

test('footnotes are captured live and placed at the page bottom', opts, () => {
  const withFeet = eng.pages.filter((p) => p.feet.length > 0);
  assert.ok(withFeet.length >= 1, 'a page carries live footnotes');
  const dl = withFeet[0].dl ?? null;
  // the display list must contain the footnote rule
  const dlNow = eng.getDisplayLists()[withFeet[0].number - 1];
  assert.ok(dlNow.commands.some((c) => c.op === 'rule' && c.src === '_footrule'), 'footnote rule drawn');
});

test('figure floats are placed by the live output routine with real captions', opts, () => {
  const dom = eng.getDOM();
  assert.equal(dom.labels['fig:plot'], '1', 'real figure counter');
  const floated = eng.pages.some((p) => p.topFloats.length + p.botFloats.length > 0);
  assert.ok(floated, 'float placed in a top/bottom area');
});

test('a figure that failed in-chain keeps its float instead of a rescue that drops it', opts, async () => {
  const work = WORK + '-float-poison';
  rmSync(work, { recursive: true, force: true });
  const e = new CheckpointEngine({ workDir: work });
  try {
    await e.open([
      '\\documentclass{article}',
      '\\begin{document}',
      'Text before the figure.',
      '',
      '\\begin{figure}[htbp]',
      '  \\centering',
      '  \\rule{4cm}{2cm}',
      '  \\caption{A plot}\\label{fig:plot}',
      '\\end{figure}',
      '',
      'Figure~\\ref{fig:plot} follows.',
      '\\end{document}',
      '',
    ].join('\n'));
    const figure = () => e.blocks.find((b) => /\\begin\{figure\}/.test(b.text));
    const placed = () => e.getDOM().blocks.find((b) => b.id === figure().id).pages;
    assert.equal(figure().galley.floats.length, 1, 'the figure is a captured float');
    assert.deepEqual(placed(), [1]);
    // Its in-chain job failed before for the text it is about to have (a
    // timeout on a busy machine), so its next typeset is not the plain chain.
    const src = e.getSource();
    const at = src.indexOf('A plot') + 'A plot'.length;
    const block = figure();
    e.poisoned.set(block.id, fnv1a(src.slice(block.start, at) + 's' + src.slice(at, block.end)));
    await e.edit(at, at, 's');
    assert.ok(!figure().rescued, 'not replaced by the isolated rescue');
    assert.equal(figure().galley.floats.length, 1, 'the float is still there');
    assert.deepEqual(placed(), [1], 'and still on its page');
  } finally {
    await e.close();
    rmSync(work, { recursive: true, force: true });
  }
});

// (tex64-internal #126, audit) The same for a float no name list knows: the
// block holds floats because its galley carries one (typeset-dispatch.js).
test('a float.sty float that failed in-chain keeps its float too', opts, async () => {
  const work = WORK + '-newfloat-poison';
  rmSync(work, { recursive: true, force: true });
  const e = new CheckpointEngine({ workDir: work });
  try {
    await e.open([
      '\\documentclass{article}',
      '\\usepackage{float}',
      '\\newfloat{program}{tbp}{lop}',
      '\\floatname{program}{Program}',
      '\\begin{document}',
      'Text before the program.',
      '',
      '\\begin{program}[htbp]',
      '  \\centering',
      '  \\rule{4cm}{2cm}',
      '  \\caption{A listing}',
      '\\end{program}',
      '',
      'Text after it.',
      '\\end{document}',
      '',
    ].join('\n'));
    const program = () => e.blocks.find((b) => /\\begin\{program\}/.test(b.text));
    assert.equal(program().galley.floats.length, 1, 'the program is a captured float');
    const src = e.getSource();
    const at = src.indexOf('A listing') + 'A listing'.length;
    const block = program();
    e.poisoned.set(block.id, fnv1a(src.slice(block.start, at) + 's' + src.slice(at, block.end)));
    await e.edit(at, at, 's');
    assert.ok(!program().rescued, 'not replaced by the isolated rescue');
    assert.equal(program().galley.floats.length, 1, 'the float is still there');
  } finally {
    await e.close();
    rmSync(work, { recursive: true, force: true });
  }
});

test('the table of contents typesets live with page numbers', opts, () => {
  const toc = eng.blocks.find((b) => /\\tableofcontents/.test(b.text));
  assert.ok(toc?.galley, 'toc block typeset');
  const boxes = (toc.galley.items ?? []).filter((i) => i.k === 'box');
  assert.ok(boxes.length >= 5, `toc entries present (got ${boxes.length})`);
});

test('citations resolve from the live bibliography', opts, async () => {
  assert.equal(eng.getDOM().labels['cite:knuth84'], '1');
  assert.equal(eng.getDOM().labels['cite:lamport94'], '2');
  const citeBlock = eng.blocks.find((b) => b.text.includes('cite{knuth84}'));
  assert.ok(!JSON.stringify(citeBlock.galley.items).includes('[?]'), 'no unresolved citations');
  // swap the two bibliography entries: citation numbers must follow
  const src = eng.getSource();
  const a = '\\bibitem{knuth84}';
  const b = '\\bibitem{lamport94}';
  const ia = src.indexOf(a);
  assert.ok(ia > 0);
  const r = await eng.edit(ia, ia + a.length, '\\bibitem{tempx}');
  assert.ok(r.stats.labelsChanged.some((k) => k.startsWith('cite:')), 'cite keys tracked');
  const src2 = eng.getSource();
  const i2 = src2.indexOf('\\bibitem{tempx}');
  await eng.edit(i2, i2 + '\\bibitem{tempx}'.length, a);
});

test('label renames propagate backwards to earlier referencing blocks', opts, async () => {
  const src = eng.getSource();
  const originalLabel = '\\label{fig:plot}';
  const renamedLabel = '\\label{fig:plotX}';
  const li = src.indexOf(originalLabel);
  await eng.edit(li, li + originalLabel.length, renamedLabel);
  const rb = eng.blocks.find((b) => b.text.includes('is a genuine float'));
  assert.ok(JSON.stringify(rb.galley.items).includes('??'), 'earlier ref turned into ??');
  const src2 = eng.getSource();
  const l2 = src2.indexOf(renamedLabel);
  await eng.edit(l2, l2 + renamedLabel.length, originalLabel);
  const rb2 = eng.blocks.find((b) => b.text.includes('is a genuine float'));
  assert.ok(!JSON.stringify(rb2.galley.items).includes('??'), 'restored and resolved');
});


// ------------------------------------------------ Build lease vs caret warm

test('a caret warm walk yields to a Build lease at its next block boundary and resumes later', opts, async () => {
  const work = WORK + '-warm-yield';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    paragraphs.push(`Paragraph ${i} of the warm yield fixture keeps the resident chain walking for a while.`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  try {
    await e.open(doc);
    const offset = doc.indexOf('Paragraph 150 ');
    assert.ok(offset > 0);
    let settled = false;
    const warm = e.warmEditOffset(offset).finally(() => { settled = true; });
    const deadline = Date.now() + 20_000;
    // the walk can also be instantly ready (both boundaries resident): stop
    // polling as soon as the warm settles instead of waiting out the deadline
    while (!e.warming && !settled && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
    if (!e.warming) {
      // the walk finished before it could be observed: nothing to yield
      assert.deepEqual(await e.yieldWarmForBuild(), { yielded: false, warming: false });
      await warm;
      return;
    }
    const yielded = await e.yieldWarmForBuild({ timeoutMs: 15_000 });
    assert.equal(yielded.warming, false, 'the walk stopped so a Build lease can be granted');
    assert.equal(yielded.yielded, true);
    // (the continuation that clears it runs a turn after the walk stopped,
    // once no Build lease is waiting: engine-v3.js yieldWarmForBuild)
    for (let i = 0; i < 100 && e.bgAbort; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(e.bgAbort, false, 'the abort flag is cleared for the deferred chain');
    const first = await warm;
    assert.equal(first.status, 'superseded');
    // the same caret warms again and reaches ready
    const second = await e.warmEditOffset(offset);
    assert.equal(second.status, 'ready');
  } finally {
    await e.close();
  }
});

test('a keystroke far from every checkpoint returns within its cold budget and the resume publishes the typeset', opts, async () => {
  const work = WORK + '-cold-budget';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    paragraphs.push(`Paragraph ${i} of the cold budget fixture keeps the resident chain walking for a while.`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4; // a sparse skeleton: paragraph 150 is far from its nearest boundary
  try {
    await e.open(doc);
    e.coldPrefixBudgetMs = 1; // stop after the first replayed clean block
    e.coldPreviewEnabled = false; // the plain budget stop (the preview has its own test)
    const deferred = new Promise((resolve) => { e.onDeferredUpdate = resolve; });
    const at = e.getSource().indexOf('Paragraph 150 ');
    assert.ok(at > 0);
    const t0 = performance.now();
    const cold = await e.edit(at, at + 'Paragraph'.length, 'Section');
    const wall = performance.now() - t0;
    assert.equal(cold.stats.chainVerdict, 'cold');
    assert.equal(cold.stats.coldPending.length, 1, 'the edited block waits for the resume');
    assert.equal(cold.dirtySourceNodes.length, 1);
    assert.ok(cold.stats.blocksTypeset < 20, `the hot path replayed ${cold.stats.blocksTypeset} blocks past its budget`);
    assert.ok(wall < 5_000, `cold keystroke took ${wall.toFixed(0)}ms`);
    assert.equal(e.coldDirty.size, 1);
    const resumed = await Promise.race([
      deferred,
      new Promise((_, reject) => setTimeout(() => reject(new Error('cold resume never published')), 90_000)),
    ]);
    assert.equal(resumed.srcRev, cold.srcRev, 'the resume is a display revision of the same source revision');
    assert.ok(resumed.rev > cold.rev);
    assert.equal(resumed.edit, 'cold-resume');
    assert.equal(e.coldDirty.size, 0);
    assert.notEqual(resumed.stats.chainVerdict, 'cold');
    assert.ok(resumed.patches.length >= 1, 'the resume carries the page of the edited block');
    assert.deepEqual(resumed.dirtySourceNodes, cold.dirtySourceNodes);
    const block = e.blocks.find((b) => b.id === String(cold.dirtySourceNodes[0]).replace(/^src-/, ''));
    assert.ok(block?.galley && block.text.startsWith('Section 150'), 'the galley now belongs to the edited text');
    // the boundary the walk reached is pinned: the next keystroke there is hot
    const hot = await e.edit(at, at + 'Section'.length, 'Chapter');
    assert.notEqual(hot.stats.chainVerdict, 'cold');
    assert.ok(hot.stats.blocksTypeset <= 3, `follow-up keystroke replayed ${hot.stats.blocksTypeset} blocks`);
    assert.equal(hot.srcRev, cold.srcRev + 1);
  } finally {
    await e.close();
  }
});

test('a cold keystroke shows its block through a preview typeset from the far checkpoint, and the walk that replaces it still carries its effects on', opts, async () => {
  const work = WORK + '-cold-preview';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    if (i === 155) paragraphs.push('\\section{Late}', '');
    const ref = i === 20 ? ' See \\ref{p:hundred}.' : '';
    const label = i === 100 ? '\\label{p:hundred}' : '';
    paragraphs.push(`Paragraph ${i} of the cold preview fixture keeps the resident chain walking for a while.${ref}${label}`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', '\\section{First}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4;
  // a grid boundary right before an edited block (filled while a step
  // settles) leaves no clean block to stop at before it: no preview
  const gridFill = process.env.TDOM_GRID_FILL;
  process.env.TDOM_GRID_FILL = '0';
  const block = (head) => e.blocks.find((b) => b.text.startsWith(head));
  const settle = async () => {
    const until = Date.now() + 90_000;
    while ((e.pendingChain || e.coldDirty.size || e.bgActive || e.updating) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(e.coldDirty.size, 0, 'the cold resume landed');
    assert.equal(e.pendingChain, null);
  };
  const coldEdit = async (at, end, text) => {
    const report = await e.edit(at, end, text);
    assert.equal(report.stats.chainVerdict, 'cold');
    assert.equal(report.stats.coldPreview?.adopted, true, JSON.stringify(report.stats.coldPreview));
    return report;
  };
  try {
    await e.open(doc);
    e.coldPrefixBudgetMs = 1; // stop after the first replayed clean block
    e.coldPreviewFromMs = 0; // preview every cold keystroke
    e.coldPreviewWaitMs = 60_000; // and always wait for it
    const section = e.counters.indexOf('section');
    assert.equal(JSON.parse(block('\\section{Late}').stateVec)[section], 2);

    // 1. a moved counter: every later heading is renumbered
    let at = e.getSource().indexOf('Paragraph 150 ');
    const exitBefore = block('Paragraph 150 ').stateVec;
    const cold = await coldEdit(at, at, '\\section{Early} ');
    const id = String(cold.dirtySourceNodes[0]).replace(/^src-/, '');
    assert.deepEqual(cold.stats.coldPending, [id], 'the previewed block still waits for its own lineage');
    const previewed = e.blocks.find((b) => b.id === id);
    assert.ok(previewed.galley.tdomColdPreview && previewed.text.startsWith('\\section{Early} Paragraph 150'));
    assert.equal(previewed.stateVec, exitBefore, 'the block keeps the exit state its successors were typeset against');
    const previewItems = JSON.stringify(previewed.galley.items);
    const commands = cold.patches.flatMap((patch) => patch.displayList?.commands ?? []);
    assert.ok(commands.some((c) => c.src === id), 'the keystroke\'s page paints the previewed block');
    assert.ok(!commands.some((c) => c.op === 'pending-exact' && c.src === id));
    await settle();
    const native = e.blocks.find((b) => b.id === id);
    assert.ok(!native.galley.tdomColdPreview, 'a walk in the block\'s own lineage replaced the preview');
    assert.equal(JSON.stringify(native.galley.items), previewItems, 'the far checkpoint typeset the same lines');
    assert.equal(JSON.parse(block('\\section{Late}').stateVec)[section], 3);

    // 2. untracked state (a font declaration) must still reach the next paragraph
    const fontOf = (b) => b.galley.items.find((it) => it.k === 'box' && it.runs?.some((r) => r.t))?.runs.find((r) => r.t)?.f;
    const nextFont = fontOf(block('Paragraph 141 '));
    at = e.getSource().indexOf('Paragraph 140 ');
    await coldEdit(at, at, '\\bfseries ');
    await settle();
    assert.notEqual(fontOf(block('Paragraph 141 ')), nextFont, 'the declaration leaks into the next paragraph');

    // 3. a renamed label vanishes for its (earlier) reference
    assert.ok(e.labelTable.has('p:hundred'));
    at = e.getSource().indexOf('\\label{p:hundred}') + '\\label{p:hundre'.length;
    await coldEdit(at, at + 1, '');
    await settle();
    assert.ok(!e.labelTable.has('p:hundred'), 'the old label is gone');
    assert.equal(block('Paragraph 20 ').galley.tdomRefVals?.['p:hundred'], undefined, 'its reference re-resolved');
  } finally {
    await e.close();
    if (gridFill === undefined) delete process.env.TDOM_GRID_FILL;
    else process.env.TDOM_GRID_FILL = gridFill;
  }
});

test('a cold walk waits for its preview instead of replaying a heavy block it would stop after (tex64-internal #104)', opts, async () => {
  const work = WORK + '-cold-preview-heavy';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    paragraphs.push(`Paragraph ${i} of the heavy-step fixture keeps the resident chain walking for a while.`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4;
  const gridFill = process.env.TDOM_GRID_FILL;
  process.env.TDOM_GRID_FILL = '0';
  try {
    await e.open(doc);
    e.coldPrefixBudgetMs = 1500;
    e.coldPreviewFromMs = 0;
    e.coldPreviewWaitMs = 1; // the ordinary wait never catches it
    const at = e.getSource().indexOf('Paragraph 150 ');
    const target = e.blocks.findIndex((b) => b.text.startsWith('Paragraph 150 '));
    const start = Math.max(...[...e.checkpoints.keys()].filter((k) => k <= target));
    assert.ok(target - start > 3, 'the edited block is far from its checkpoint');
    // the first block the walk would replay is heavy (as under load)
    e.blocks[start].typesetCostMs = 5_000;
    // and the preview is slow: its JOB goes out 300 ms late
    for (const peer of new Set(e.checkpoints.values())) {
      const send = peer.send.bind(peer);
      const sendRaw = peer.sendRaw.bind(peer);
      let held = null;
      peer.send = (line) => {
        if (line.startsWith('JOB ') && line.includes('~cold')) {
          held = line;
          return undefined;
        }
        return send(line);
      };
      peer.sendRaw = (body) => {
        if (held == null) return sendRaw(body);
        const line = held;
        held = null;
        setTimeout(() => { send(line); sendRaw(body); }, 300);
        return undefined;
      };
    }
    const cold = await e.edit(at, at + 'Paragraph'.length, 'Heavy');
    assert.equal(cold.stats.chainVerdict, 'cold');
    assert.equal(cold.stats.coldPreview?.adopted, true, JSON.stringify(cold.stats.coldPreview));
    assert.ok(!e.lastWalkTrace.blocks.some(([idx, , flags]) => idx === start && flags !== 'w'),
      `the heavy block was not replayed: ${JSON.stringify(e.lastWalkTrace.blocks)}`);
    assert.ok(e.lastWalkTrace.blocks.some(([idx, , flags]) => idx === start && flags === 'w'), 'the wait is traced');
    const block = e.blocks[target];
    assert.ok(block.galley.tdomColdPreview && block.text.startsWith('Heavy 150 '));
    // the next keystroke of the burst does not wait there again: it steps
    // the block (or starts past it), so the walk moves on
    const again = e.getSource().indexOf('Heavy 150 ') + 'Heavy'.length;
    await e.edit(again, again, 'x');
    assert.ok(!e.lastWalkTrace.blocks.some(([idx, , flags]) => idx === start && flags === 'w'),
      `waited at the heavy block twice: ${JSON.stringify(e.lastWalkTrace.blocks)}`);
    const until = Date.now() + 90_000;
    while (Date.now() < until && (e.pendingChain || e.coldDirty.size || e.bgActive || e.updating)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(!e.blocks[target].galley.tdomColdPreview, 'the resume replaced the preview');
  } finally {
    await e.close();
    if (gridFill === undefined) delete process.env.TDOM_GRID_FILL;
    else process.env.TDOM_GRID_FILL = gridFill;
  }
});

test('a cold preview of a block with exact pixels renders them from the checkpoint it was typeset from', opts, async () => {
  const work = WORK + '-cold-preview-gfx';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    // only the edited paragraph needs exact pixels: no cold neighbor holds its page
    // (a PDF literal: a formula whose glyphs can be drawn needs no picture, docs/09)
    paragraphs.push(`Paragraph ${i} holds ${i === 150 ? '$x^2$\\pdfextension literal{0 g}' : 'text'} marked ${i} in the cold preview fixture.`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 2; // a long resume walk: the render lands while the preview is shown
  try {
    await e.open(doc);
    await e.renderTask;
    e.coldPrefixBudgetMs = 1;
    e.coldPreviewFromMs = 0;
    e.coldPreviewWaitMs = 60_000;
    e.coldPreviewEarlyRender = false; // the pump's own RENDER from the preview's peer
    const at = e.getSource().indexOf('marked 150') + 'marked'.length;
    const cold = await e.edit(at, at, ' X');
    assert.equal(cold.stats.coldPreview?.adopted, true, JSON.stringify(cold.stats.coldPreview));
    const id = String(cold.dirtySourceNodes[0]).replace(/^src-/, '');
    const previewed = e.blocks.find((b) => b.id === id);
    assert.ok(previewed.needsRender, 'the fixture block needs exact pixels');
    await e.renderTask;
    assert.ok((e.renderStats?.coldPreviews ?? 0) >= 1, 'the preview rendered from its own checkpoint');
    assert.ok(!(e.renderTimings ?? []).some((t) => t.block === id && t.earlyMs != null));
    const until = Date.now() + 90_000;
    while ((e.pendingChain || e.coldDirty.size || e.updating || e.bgActive) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await e.renderTask;
    const native = e.blocks.find((b) => b.id === id);
    assert.ok(!native.galley.tdomColdPreview);
    assert.equal(e.chunks.get(id)?.forGalley, native.galleyHash, 'the replacing galley got pixels of its own');
  } finally {
    await e.close();
  }
});

test('the first keystroke after a pause sends the edited block RENDER beside its own JOB', opts, async () => {
  const work = WORK + '-edit-early';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 12; i += 1) {
    // (a PDF literal: a formula whose glyphs can be drawn needs no picture,
    // docs/09; and a footnote: the picture of a block that only draws is
    // CAPTUREd, not RENDERed, render-hold.js mayCaptureNativeBlock)
    paragraphs.push(`Paragraph ${i} holds ${i === 6 ? '$x^2$\\pdfextension literal{0 g}\\footnote{Six.}' : i === 3 || i === 4 ? `$z_${i}$\\pdfextension literal{0 g}\\footnote{Note ${i}.}` : 'text'} marked ${i} in the edit render fixture.`);
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  try {
    await e.open(doc);
    await e.renderTask;
    e.lastEditAt = 0; // a pause before this keystroke
    const at = e.getSource().indexOf('$x^2$') + '$x^2$'.length;
    const r = await e.edit(at, at, ' X');
    // (clean, or its neighbour's verification left for after the answer: plain-preview.js)
    assert.ok(['clean', 'verify'].includes(r.stats.chainVerdict), `a plain hot edit (got ${r.stats.chainVerdict})`);
    const id = String(r.dirtySourceNodes[0]).replace(/^src-/, '');
    const edited = e.blocks.find((b) => b.id === id);
    assert.ok(edited.needsRender, 'the fixture block needs exact pixels');
    assert.ok(edited.galley.tdomEarlyRender, 'its JOB sent the RENDER');
    await e.renderTask;
    const timing = (e.renderTimings ?? []).find((t) => t.block === id && t.earlyMs != null);
    assert.ok(timing && !timing.previewPeer, 'the pump cropped the early PDF');
    // The pump took it without the quiet period that spaces an edit burst's
    // renders (120 ms after the keystroke): it has no lualatex to fork for
    // this block (render-pump.js).
    assert.ok(e.renderStats.sentTaken >= 1, JSON.stringify(e.renderStats));
    const chunk = e.chunks.get(id);
    assert.equal(chunk?.forGalley, edited.galleyHash, 'for the galley the JOB returned');
    assert.ok(chunk.xBp < 0 && chunk.wBp > chunk.logicalWBp, JSON.stringify({ xBp: chunk.xBp, wBp: chunk.wBp }));
    // a burst: its first keystroke's RENDER is killed by the second, whose
    // own RENDER is the pump's (no early RENDER within 400 ms)
    e.lastEditAt = 0;
    let next = e.getSource().indexOf('$x^2$') + '$x^2$'.length;
    const first = await e.edit(next, next, 'Y');
    const firstBlock = e.blocks.find((b) => b.id === String(first.dirtySourceNodes[0]).replace(/^src-/, ''));
    assert.ok(firstBlock.galley.tdomEarlyRender, 'the first keystroke of the burst sent one');
    next = e.getSource().indexOf('$x^2$') + '$x^2$'.length;
    e.lastEditAt = Date.now(); // the previous keystroke just arrived
    const burst = await e.edit(next, next, 'Z');
    const again = e.blocks.find((b) => b.id === String(burst.dirtySourceNodes[0]).replace(/^src-/, ''));
    assert.ok(!again.galley.tdomEarlyRender, 'no early RENDER within 400 ms of the previous keystroke');
    await e.renderTask;
    assert.equal(e.chunks.get(again.id)?.forGalley, again.galleyHash, 'the pump rendered the last keystroke');
    // one early RENDER per update, however many edited blocks need pixels
    e.lastEditAt = 0;
    const from = e.getSource().indexOf('$z_3$');
    const to = e.getSource().indexOf('$z_4$') + '$z_4$'.length;
    await e.edit(from, to, e.getSource().slice(from, to).replace('$z_3$', '$w_3$').replace('$z_4$', '$w_4$'));
    const sent = e.blocks.filter((b) => b.galley?.tdomEarlyRender);
    assert.equal(sent.length, 1, 'one early RENDER for the update, though two edited blocks need pixels');
    await e.renderTask;
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(readdirSync(work).filter((name) => /-early\d+$/.test(name)), [], 'no early render dir is left');
  } finally {
    await e.close();
  }
});

test('the first keystroke after a pause sends its cold preview RENDER beside the preview JOB', opts, async () => {
  const work = WORK + '-cold-preview-early';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    // (a PDF literal: a formula whose glyphs can be drawn needs no picture, docs/09)
    paragraphs.push(`Paragraph ${i} holds ${i === 150 ? '$x^2$\\pdfextension literal{0 g}' : 'text'} marked ${i} in the early render fixture.`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 2;
  try {
    await e.open(doc);
    await e.renderTask;
    e.coldPrefixBudgetMs = 1;
    e.coldPreviewFromMs = 0;
    e.coldPreviewWaitMs = 60_000;
    e.lastEditAt = 0; // a pause before this keystroke
    const at = e.getSource().indexOf('marked 150') + 'marked'.length;
    const cold = await e.edit(at, at, ' X');
    assert.equal(cold.stats.coldPreview?.adopted, true, JSON.stringify(cold.stats.coldPreview));
    const id = String(cold.dirtySourceNodes[0]).replace(/^src-/, '');
    const previewed = e.blocks.find((b) => b.id === id);
    assert.ok(previewed.galley.tdomColdPreview?.early, 'the preview sent its RENDER');
    const previewHash = previewed.galleyHash;
    await e.renderTask;
    assert.ok((e.renderTimings ?? []).some((t) => t.block === id && t.earlyMs != null), 'the pump cropped the early PDF');
    // the preview's own pixels, unless the resume replaced the galley already
    const now = e.blocks.find((b) => b.id === id);
    const early = e.chunks.get(id);
    if (now.galleyHash === previewHash) assert.equal(early?.forGalley, previewHash);
    const until = Date.now() + 90_000;
    while ((e.pendingChain || e.coldDirty.size || e.updating || e.bgActive) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await e.renderTask;
    const native = e.blocks.find((b) => b.id === id);
    assert.ok(!native.galley.tdomColdPreview);
    assert.equal(e.chunks.get(id)?.forGalley, native.galleyHash, 'the replacing galley got pixels of its own');
    if (early?.forGalley === previewHash) {
      // cropped with the padding the RENDER child wrote beside its PDF
      assert.ok(early.xBp < 0 && early.wBp > early.logicalWBp, JSON.stringify({ xBp: early.xBp, wBp: early.wBp }));
    }
    assert.deepEqual(readdirSync(work).filter((name) => /-early\d+$/.test(name)), [], 'no early render dir is left');
  } finally {
    await e.close();
  }
});

test('a caret warm that reaches the block of a budgeted keystroke hands over to the resume', opts, async () => {
  const work = WORK + '-cold-warm';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    paragraphs.push(`Paragraph ${i} of the cold warm fixture keeps the resident chain walking for a while.`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4;
  try {
    await e.open(doc);
    e.coldPrefixBudgetMs = 1;
    e.coldPreviewFromMs = 0; // with a preview on screen (docs/10 §10.4b)
    const deferred = new Promise((resolve) => { e.onDeferredUpdate = resolve; });
    const at = e.getSource().indexOf('Paragraph 150 ');
    const cold = await e.edit(at, at + 'Paragraph'.length, 'Section');
    assert.equal(cold.stats.chainVerdict, 'cold');
    // the host warms the caret right after the keystroke: that walk
    // pre-empts the cold chain pass and typesets the block itself
    const warm = await e.warmEditOffset(at);
    assert.ok(['ready', 'incomplete', 'superseded'].includes(warm.status), warm.status);
    const resumed = await Promise.race([
      deferred,
      new Promise((_, reject) => setTimeout(() => reject(new Error('no resume after the warm')), 90_000)),
    ]);
    assert.equal(resumed.srcRev, cold.srcRev);
    assert.equal(resumed.edit, 'cold-resume');
    assert.deepEqual(resumed.dirtySourceNodes, cold.dirtySourceNodes, 'the keystroke still gets its report');
    assert.ok(resumed.patches.length >= 1);
    assert.equal(e.coldDirty.size, 0);
    assert.equal(e.pendingChain, null);
  } finally {
    await e.close();
  }
});

test('a keystroke during the cold walk stops it at a live boundary instead of rebooting', opts, async () => {
  const work = WORK + '-cold-interrupt';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    paragraphs.push(`Paragraph ${i} of the cold interrupt fixture keeps the resident chain walking for a while.`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4;
  try {
    await e.open(doc);
    e.coldPrefixBudgetMs = 1;
    e.coldPreviewFromMs = 0; // with a preview on screen (docs/10 §10.4b)
    const at = e.getSource().indexOf('Paragraph 150 ');
    const cold = await e.edit(at, at + 'Paragraph'.length, 'Section');
    assert.equal(cold.stats.chainVerdict, 'cold');
    // let the idle gate open and the cold chain pass start its STEP walk
    const deadline = Date.now() + 20_000;
    while (!e.coldWalking && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    const interrupted = e.coldWalking;
    const second = await e.edit(at, at + 'Section'.length, 'Chapter');
    assert.equal(second.stats.rebooted, false, 'the interrupted walk must not poison the next keystroke');
    assert.equal(second.srcRev, cold.srcRev + 1);
    // whichever path finishes (a resume, or the second keystroke reaching the
    // block itself), the document settles with nothing left cold
    const settle = Date.now() + 90_000;
    while ((e.coldDirty.size || e.pendingChain) && Date.now() < settle) await new Promise((r) => setTimeout(r, 50));
    assert.equal(e.coldDirty.size, 0);
    assert.equal(e.pendingChain, null);
    const third = await e.edit(at, at + 'Chapter'.length, 'Part');
    assert.notEqual(third.stats.chainVerdict, 'cold');
    assert.ok(third.stats.blocksTypeset <= 3, `after the walk the block is hot (got ${third.stats.blocksTypeset}${interrupted ? ', interrupted' : ''})`);
  } finally {
    await e.close();
  }
});

test('a cold resume that starts before its block typesets it instead of stopping cold again', opts, async () => {
  const work = WORK + '-cold-resume-progress';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 48; i += 1) {
    // the edited paragraph's page holds more exact-render neighbours ahead
    // of it than the edit-locus pins keep: the resume walk has to start
    // before the boundary the cold chain pass reached
    const math = i >= 37 && i <= 45 && i % 2 === 1;
    // (a PDF literal: a formula whose glyphs can be drawn needs no picture, docs/09)
    paragraphs.push(`Paragraph ${i} ${math ? `holds $x^{${i}}$\\pdfextension literal{0 g}` : 'is plain text'} in the cold resume fixture.`);
    if (i % 12 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  // as in the fuzzer: the neighbours' exact pixels never land (no RENDER, no
  // canonical crop), so the walk keeps extending to them
  const previousEnv = { TDOM_NO_RENDER: process.env.TDOM_NO_RENDER, TDOM_NO_CANONICAL: process.env.TDOM_NO_CANONICAL };
  process.env.TDOM_NO_RENDER = '1';
  process.env.TDOM_NO_CANONICAL = '1';
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4;
  try {
    await e.open(doc);
    e.coldPrefixBudgetMs = 1;
    e.coldPreviewEnabled = false;
    const resumes = [];
    e.onDeferredUpdate = (report) => resumes.push(report);
    const at = e.getSource().indexOf('Paragraph 47 ');
    const cold = await e.edit(at, at + 'Paragraph'.length, 'Section');
    assert.equal(cold.stats.chainVerdict, 'cold');
    for (const n of [43, 45]) {
      const neighbour = e.blocks.find((b) => b.text.startsWith(`Paragraph ${n} `));
      assert.ok(neighbour?.needsRender && e.chunks.get(neighbour.id)?.forGalley !== neighbour.galleyHash,
        `paragraph ${n} still waits for its exact pixels`);
    }
    const until = Date.now() + 60_000;
    while ((e.pendingChain || e.coldDirty.size || e.bgActive || e.updating) && resumes.length <= 3 && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(e.coldDirty.size, 0, `still cold after ${resumes.length} resumes: ${resumes.map((r) => r.stats.chainVerdict).join(',')}`);
    assert.equal(resumes.length, 1, 'one resume typesets the block');
    assert.notEqual(resumes[0].stats.chainVerdict, 'cold');
    assert.deepEqual(resumes[0].dirtySourceNodes, cold.dirtySourceNodes);
    const block = e.blocks.find((b) => b.id === String(cold.dirtySourceNodes[0]).replace(/^src-/, ''));
    assert.ok(block?.galley && block.text.startsWith('Section 47'), 'the galley belongs to the edited text');
  } finally {
    await e.close();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('a cold resume left with nothing to typeset still runs the settle it carried', opts, async () => {
  const work = WORK + '-cold-carry';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    paragraphs.push(`Paragraph ${i} of the cold carry fixture keeps the resident chain walking for a while.`);
    if (i % 40 === 0) paragraphs.push('', `\\begin{equation} x = ${i} \\end{equation}`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  // no canonical: its arrival could re-seed the lineage and hide a lost settle
  const previousCanonical = process.env.TDOM_NO_CANONICAL;
  process.env.TDOM_NO_CANONICAL = '1';
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4;
  const equationsAt = (b) => JSON.parse(b.stateVec)[e.counters.indexOf('equation')];
  try {
    await e.open(doc);
    e.coldPreviewEnabled = false;
    // 1. a new equation moves the counter for the rest of the document: settle
    e.coldPrefixBudgetMs = 0;
    let at = e.getSource().indexOf('Paragraph 20 ');
    const moved = await e.edit(at, at, '\\begin{equation} y \\end{equation}\n\n');
    assert.equal(moved.stats.chainVerdict, 'counters');
    // 2. a cold keystroke far down carries that settle through its resume
    e.coldPrefixBudgetMs = 1;
    at = e.getSource().indexOf('Paragraph 150 ');
    const cold = await e.edit(at, at + 'Paragraph'.length, 'Section');
    assert.equal(cold.stats.chainVerdict, 'cold');
    assert.equal(e.pendingChain?.kind, 'cold');
    assert.equal(e.pendingChain.carry?.kind, 'settle', 'the cold work carries the pending settle');
    // 3. the next keystroke deletes that paragraph: the resume finds nothing
    e.coldPrefixBudgetMs = 0;
    const next = e.getSource().indexOf('Paragraph 151 ');
    const hot = await e.edit(at, next, '');
    assert.notEqual(hot.stats.chainVerdict, 'cold');
    assert.ok(!e.blocks.some((b) => cold.dirtySourceNodes.includes(`src-${b.id}`)), 'the cold block is gone');
    const until = Date.now() + 90_000;
    while ((e.pendingChain || e.coldDirty.size || e.bgActive || e.updating) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(e.pendingChain, null);
    assert.equal(e.coldDirty.size, 0);
    assert.equal(equationsAt(e.blocks[e.blocks.length - 1]), 5, 'the moved counter reached the end of the document');
  } finally {
    await e.close();
    if (previousCanonical === undefined) delete process.env.TDOM_NO_CANONICAL;
    else process.env.TDOM_NO_CANONICAL = previousCanonical;
  }
});

test('a settle whose first stale boundary retired still carries the counter to the end', opts, async () => {
  const work = WORK + '-settle-from';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    paragraphs.push(`Paragraph ${i} of the settle fixture keeps the resident chain walking for a while.`);
    if (i % 40 === 0) paragraphs.push('', `\\begin{equation} x = ${i} \\end{equation}`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const previousCanonical = process.env.TDOM_NO_CANONICAL;
  process.env.TDOM_NO_CANONICAL = '1';
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4;
  const equationsAt = (b) => JSON.parse(b.stateVec)[e.counters.indexOf('equation')];
  try {
    await e.open(doc);
    e.coldPrefixBudgetMs = 0;
    const at = e.getSource().indexOf('Paragraph 20 ');
    const moved = await e.edit(at, at, '\\begin{equation} y \\end{equation}\n\n');
    assert.equal(moved.stats.chainVerdict, 'counters');
    assert.equal(e.pendingChain?.kind, 'settle');
    // Lose the boundary at the settle's first stale block, as later walks'
    // pins and the cap can: the pass must start below it, over blocks the
    // foreground already brought up to date.
    const from = e.pendingChain.from;
    const peer = e.checkpoints.get(from);
    assert.ok(peer, `the foreground left a boundary at ${from}`);
    e.editHold = e.editHold.filter((idx) => idx !== from);
    e.renderHold.delete(from);
    peer.send('DIE\n');
    if (peer.pid) e.dyingPids.add(peer.pid);
    for (const [idx, candidate] of [...e.checkpoints]) if (candidate === peer) e.checkpoints.delete(idx);
    const until = Date.now() + 90_000;
    while ((e.pendingChain || e.bgActive || e.updating) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(e.pendingChain, null);
    assert.equal(equationsAt(e.blocks[e.blocks.length - 1]), 5, 'the moved counter reached the end of the document');
  } finally {
    await e.close();
    if (previousCanonical === undefined) delete process.env.TDOM_NO_CANONICAL;
    else process.env.TDOM_NO_CANONICAL = previousCanonical;
  }
});

test('the settle a cold walk carries follows its blocks when an edit above shifts them', opts, async () => {
  const work = WORK + '-cold-carry-shift';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    paragraphs.push(`Paragraph ${i} of the carry shift fixture keeps the resident chain walking for a while.`);
    if (i % 40 === 0) paragraphs.push('', `\\begin{equation} x = ${i} \\end{equation}`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const previousCanonical = process.env.TDOM_NO_CANONICAL;
  process.env.TDOM_NO_CANONICAL = '1';
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4;
  const equationsAt = (b) => JSON.parse(b.stateVec)[e.counters.indexOf('equation')];
  try {
    await e.open(doc);
    e.coldPreviewEnabled = false;
    // 1. a new equation moves the counter for the rest of the document: settle
    e.coldPrefixBudgetMs = 0;
    let at = e.getSource().indexOf('Paragraph 20 ');
    const moved = await e.edit(at, at, '\\begin{equation} y \\end{equation}\n\n');
    assert.equal(moved.stats.chainVerdict, 'counters');
    // 2. a cold keystroke far down carries that settle
    e.coldPrefixBudgetMs = 1;
    at = e.getSource().indexOf('Paragraph 150 ');
    const cold = await e.edit(at, at + 'Paragraph'.length, 'Section');
    assert.equal(cold.stats.chainVerdict, 'cold');
    assert.equal(e.pendingChain?.carry?.kind, 'settle', 'the cold work carries the pending settle');
    // 3. a new paragraph above shifts every block the settle still owes
    e.coldPrefixBudgetMs = 0;
    at = e.getSource().indexOf('Paragraph 10 ');
    const shifted = await e.edit(at, at, 'An inserted paragraph.\n\n');
    assert.notEqual(shifted.stats.chainVerdict, 'cold');
    const until = Date.now() + 90_000;
    while ((e.pendingChain || e.coldDirty.size || e.bgActive || e.updating) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(e.pendingChain, null);
    assert.equal(e.coldDirty.size, 0);
    assert.equal(equationsAt(e.blocks[e.blocks.length - 1]), 5, 'the moved counter reached the end of the document');
  } finally {
    await e.close();
    if (previousCanonical === undefined) delete process.env.TDOM_NO_CANONICAL;
    else process.env.TDOM_NO_CANONICAL = previousCanonical;
  }
});

test('a keystroke during a caret warm walk takes the lock at the next block boundary', opts, async () => {
  const work = WORK + '-warm-edit-priority';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    paragraphs.push(`Paragraph ${i} of the warm priority fixture keeps the resident chain walking for a while.`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4;
  try {
    await e.open(doc);
    const far = doc.indexOf('Paragraph 150 ');
    const near = doc.indexOf('Paragraph 2 ');
    // two warms in a row, as a host does (viewer page, then caret): the
    // second waits for the first to stop and then restarts the walk
    const first = e.warmEditOffset(far);
    const second = e.warmEditOffset(far);
    const deadline = Date.now() + 20_000;
    while (!e.warming && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
    if (!e.warming) { await first; await second; return; }
    const t0 = performance.now();
    const r = await e.edit(near, near + 'Paragraph'.length, 'Section');
    const wall = performance.now() - t0;
    assert.ok(wall < 4_000, `keystroke waited ${wall.toFixed(0)}ms behind the warm walk`);
    assert.ok(r.stats.blocksTypeset <= 3);
    const results = await Promise.all([first, second]);
    assert.ok(results.some((w) => w.status === 'superseded'), JSON.stringify(results));
    assert.equal(e.editPending, 0);
  } finally {
    await e.close();
  }
});

test('a keep-set boundary without a continuation is materialized by the idle grid pass', opts, async () => {
  const work = WORK + '-grid-fill';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 120; i += 1) {
    paragraphs.push(`Paragraph ${i} of the grid fill fixture keeps the resident chain walking for a while.`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4;
  try {
    await e.open(doc);
    await e.bgTask.catch(() => {});
    const settle = Date.now() + 20_000;
    while (e.gridMissing().length && Date.now() < settle) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(e.gridMissing(), [], 'after boot every keep boundary holds a continuation');
    // Lose an interior keep boundary the way memory pressure or a killed
    // walk would: the keep set still wants it, no process holds it.
    const keep = e.gridInfo().keep.filter((idx) => idx > 0 && idx < e.blocks.length && e.checkpoints.has(idx));
    assert.ok(keep.length >= 1, 'an interior keep boundary exists');
    const lost = keep[keep.length - 1];
    const peer = e.checkpoints.get(lost);
    peer.send('DIE\n');
    if (peer.pid) e.dyingPids.add(peer.pid);
    for (const [idx, candidate] of [...e.checkpoints]) if (candidate === peer) e.checkpoints.delete(idx);
    assert.deepEqual(e.gridMissing(), [lost]);
    const t0 = performance.now();
    const ran = await e.maintainGrid();
    assert.equal(ran, true);
    const deadline = Date.now() + 30_000;
    while (e.gridMissing().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.ok(e.checkpoints.has(lost), `boundary ${lost} was materialized again (${(performance.now() - t0).toFixed(0)}ms)`);
    assert.deepEqual(e.gridMissing(), []);
    assert.ok(e.gridInfo().fill.materialized >= 1);
    assert.ok(e.checkpoints.size <= e.maxCheckpoints + 2, `resident set stays near budget: ${e.checkpoints.size}`);
    // a keystroke at the block right after the restored boundary is hot
    const at = e.getSource().indexOf(e.blocks[lost].text.slice(0, 20));
    assert.ok(at > 0);
    const hot = await e.edit(at, at + 'Paragraph'.length, 'Section');
    assert.notEqual(hot.stats.chainVerdict, 'cold');
    assert.ok(hot.stats.blocksTypeset <= 3, `keystroke after the restored boundary replayed ${hot.stats.blocksTypeset} blocks`);
  } finally {
    await e.close();
  }
});

test('a keystroke at the block a caret warm is walking toward resumes from the boundary it reached', opts, async () => {
  const work = WORK + '-warm-frontier-edit';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    paragraphs.push(`Paragraph ${i} of the warm frontier fixture keeps the resident chain walking for a while.`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
  }
  const doc = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  const e = new CheckpointEngine({ workDir: work });
  e.checkpointCeiling = 4; // the budget in force is derived per document from the ceiling
  try {
    await e.open(doc);
    const far = doc.indexOf('Paragraph 150 ');
    const warm = e.warmEditOffset(far);
    const deadline = Date.now() + 20_000;
    while (!e.warming && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
    if (!e.warming) { await warm; return; }
    await new Promise((r) => setTimeout(r, 300)); // let the STEP walk advance a few blocks
    const t0 = performance.now();
    const r = await e.edit(far, far + 'Paragraph'.length, 'Section');
    const wall = performance.now() - t0;
    assert.ok(r.stats.typesetMs < 8_000, `a job at the warm's frontier stalled: ${r.stats.typesetMs}ms (${JSON.stringify(r.stats.diagnostics)})`);
    assert.ok(!r.stats.diagnostics.some((d) => /timed out|failed/.test(d)), JSON.stringify(r.stats.diagnostics));
    assert.ok(wall < 20_000, `keystroke took ${wall.toFixed(0)}ms`);
    const w = await warm;
    // on a fast machine the walk can finish before the keystroke enters
    assert.ok(['superseded', 'ready'].includes(w.status), w.status);
  } finally {
    await e.close();
  }
});

test('a reopened document adopts its cached isolated rescues during the boot walk', opts, async () => {
  const work = WORK + '-iso-disk-cache';
  rmSync(work, { recursive: true, force: true });
  const doc = [
    '\\documentclass{article}', '\\usepackage{multicol}', '\\begin{document}',
    'Plain paragraph before the columns with ordinary prose on the page.', '',
    '\\begin{multicols}{2}',
    'Left column text explains the idea in the first column with several plain sentences.',
    'It continues with another sentence so the column has a few lines of text.', '',
    '\\columnbreak',
    'Right column text compares the idea with another one in the second column.',
    '\\end{multicols}', '',
    'Plain paragraph after the columns. Closing prose for the page.', '',
    '\\end{document}', '',
  ].join('\n');
  const first = new CheckpointEngine({ workDir: work });
  try {
    await first.open(doc);
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const block = first.blocks.find((b) => /begin\{multicols\}/.test(b.text));
      if (block?.rescued && !first.rescueQueue.size && !first.rescuePumping) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const block = first.blocks.find((b) => /begin\{multicols\}/.test(b.text));
    assert.ok(block?.rescued, 'the multicols block was rescued by the isolated compile');
    assert.ok(first.isoDiskCache?.stats.writes >= 1, JSON.stringify(first.isoDiskCache?.stats));
  } finally {
    await first.close();
  }
  const second = new CheckpointEngine({ workDir: work });
  try {
    const report = await second.open(doc);
    const block = second.blocks.find((b) => /begin\{multicols\}/.test(b.text));
    assert.ok(block?.rescued, 'the boot walk adopted the cached rescue inline');
    assert.equal(second.rescueQueue.size, 0, 'nothing left for the async pump');
    assert.ok(second.isoDiskCache?.stats.hits >= 1, JSON.stringify(second.isoDiskCache?.stats));
    assert.ok(second.chunks.size >= 1, 'the cached chunk svg is registered');
    assert.ok(report.stats.pageCount >= 1);
  } finally {
    await second.close();
  }
});

test('a boot walk with the fork runners up measures first-ever rescues before /open returns', opts, async () => {
  const doc = [
    '\\documentclass{article}', '\\usepackage{multicol}', '\\begin{document}',
    'Plain paragraph before the columns with ordinary prose on the page.', '',
    '\\begin{multicols}{2}',
    'Left column text explains the idea in the first column with several plain sentences.',
    'It continues with another sentence so the column has a few lines of text.', '',
    '\\columnbreak',
    'Right column text compares the idea with another one in the second column.',
    '\\end{multicols}', '',
    'Plain paragraph after the columns. Closing prose for the page.', '',
    '\\end{document}', '',
  ].join('\n');
  // a placeholder (no measured box) holds every assembled page: count the
  // page-wide pending markers in the report /open publishes
  const pagesHeld = (report) => report.patches
    .filter((patch) => patch.type === 'replace-page')
    .filter((patch) => patch.displayList.commands.some((cmd) => cmd.op === 'pending-exact' && cmd.wholePage)).length;
  const boot = async (name, budgetMs) => {
    const work = WORK + name;
    rmSync(work, { recursive: true, force: true });
    process.env.TDOM_ISO_REAL_FORK = '1';
    if (budgetMs != null) process.env.TDOM_BOOT_RESCUE_MS = String(budgetMs);
    try {
      return new CheckpointEngine({ workDir: work });
    } finally {
      delete process.env.TDOM_ISO_REAL_FORK;
      delete process.env.TDOM_BOOT_RESCUE_MS;
    }
  };
  const inline = await boot('-boot-rescue', null);
  try {
    const report = await inline.open(doc);
    const block = inline.blocks.find((b) => /begin\{multicols\}/.test(b.text));
    assert.ok(inline.realRoot?.pid > 0);
    assert.equal(pagesHeld(report), 0, 'no placeholder holds the opened pages');
    assert.ok(block?.galley && !block.galley.tdomPendingPaint, 'the boot walk adopted a measured galley');
    assert.equal(inline.isoModeOf.get(block.id), 'fork-real');
    assert.equal(inline.bootRescueBudgetMs, 0, 'the budget ends with the boot walk');
  } finally {
    await inline.close();
  }
  const deferred = await boot('-boot-rescue-off', 0);
  try {
    const report = await deferred.open(doc);
    assert.ok(pagesHeld(report) > 0, 'without a budget the first rescue is a placeholder for the async pump');
  } finally {
    await deferred.close();
  }
});

test('a deck opens without waiting for the measure of its frames, which are never shown', opts, async () => {
  const work = WORK + '-boot-rescue-deck';
  rmSync(work, { recursive: true, force: true });
  process.env.TDOM_ISO_REAL_FORK = '1';
  let deck;
  try { deck = new CheckpointEngine({ workDir: work }); } finally { delete process.env.TDOM_ISO_REAL_FORK; }
  try {
    const opened = deck.open([
      '\\documentclass{beamer}', '\\begin{document}',
      '\\begin{frame}{First}', 'Words of the first slide.', '\\end{frame}', '',
      '\\begin{frame}{Second}', 'Words of the second slide.', '\\end{frame}',
      '\\end{document}', '',
    ].join('\n'));
    await opened;
    assert.ok(deck.realRoot?.pid > 0);
    assert.equal(deck.previewPolicy, 'shipping-exact');
    assert.deepEqual(deck.rescueLog.filter((r) => /^boot/.test(r.outcome)), [], 'no frame was compiled on the walk');
  } finally {
    await deck.close();
  }
});

// --- real-output rescue root (TDOM_ISO_REAL_FORK) -------------------------
//
// Splitting environments used to be rescued COLD (a standalone lualatex,
// the whole preamble again). The real-output root is a pre-dormant sibling
// of checkpoint 0; its ISO children run LaTeX's real \output with the
// preamble COW-shared. The contract: same block, same offset — cold and
// fork-real agree on state, items, labels, chunk geometry and pixels.

const SPLIT_LOREM = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ';
const SPLIT_DOC = [
  '\\documentclass{article}', '\\usepackage{multicol,longtable,mdframed}', '\\usepackage[most]{tcolorbox}', '\\begin{document}',
  'Plain paragraph before the columns with ordinary prose on the page.', '',
  '\\begin{multicols}{2}', SPLIT_LOREM.repeat(6), '\\columnbreak', SPLIT_LOREM.repeat(3), '\\end{multicols}', '',
  'Plain paragraph between.', '',
  '\\begin{multicols*}{2}', SPLIT_LOREM.repeat(4), '\\end{multicols*}', '',
  'Plain paragraph between two.', '',
  '\\begin{longtable}{ll}', ...Array.from({ length: 12 }, (_, i) => `row ${i} & value ${i} \\\\`), '\\end{longtable}', '',
  'Plain paragraph between three.', '',
  '\\begin{mdframed}', SPLIT_LOREM.repeat(8), '\\end{mdframed}', '',
  'Plain paragraph between four.', '',
  '\\begin{tcolorbox}[breakable]', SPLIT_LOREM.repeat(8), '\\end{tcolorbox}', '',
  'Plain paragraph after.', '',
  '\\end{document}', '',
].join('\n');

const sortedKeys = (o) => Object.fromEntries(Object.keys(o ?? {}).sort().map((k) => [k, o[k]]));
const isoShape = (iso) => ({
  w: iso.w, h: iso.h, d: iso.d, items: iso.items, labels: iso.labels, toclines: iso.toclines,
  state: sortedKeys(iso.state),
  chunks: iso.chunks.map((c) => ({ key: c.key, wBp: c.wBp, hBp: c.hBp, editPage: c.editPage, svg: c.svg })),
});
async function rasterPages(pdfBuf, tag) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-realfork-'));
  try {
    writeFileSync(path.join(dir, 'x.pdf'), pdfBuf);
    await promisify(execFile)('pdftocairo', ['-png', '-r', '72', path.join(dir, 'x.pdf'), path.join(dir, tag)], { timeout: 30_000 });
    return readdirSync(dir).filter((f) => f.startsWith(tag) && f.endsWith('.png')).sort().map((f) => readFileSync(path.join(dir, f)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// Process state letter (R, S, Z, ...) or null once the pid is gone.
const processState = (pid) => {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] ?? null; } catch { /* not Linux */ }
  try { return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()[0] || null; } catch { return null; }
};
// A SIGKILLed process whose parent died with it stays a zombie until
// something reaps it; in a container whose pid 1 is not an init that can
// outlast the check. Dead is dead: only a process still running counts.
const retired = async (pid, ms = 5000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    if (!alive(pid) || processState(pid) === 'Z') return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
};

test('the real-output root is opt-in: without the flag splitting rescues stay cold', opts, () => {
  assert.equal(eng.isoRealFork, false);
  assert.equal(eng.realRoot, null);
});

test('fork-real rescues from the real-output root match the cold compile bit for bit', opts, async () => {
  const work = WORK + '-real-fork';
  rmSync(work, { recursive: true, force: true });
  process.env.TDOM_ISO_REAL_FORK = '1';
  let e;
  try {
    e = new CheckpointEngine({ workDir: work });
  } finally {
    delete process.env.TDOM_ISO_REAL_FORK;
  }
  let realRootPid = 0;
  try {
    await e.open(SPLIT_DOC);
    // the boot walk's async pump rescues these blocks into the same job
    // directories the differential compiles use — let it drain first
    const drained = Date.now() + 120_000;
    while (Date.now() < drained && (e.rescueQueue.size || e.rescuePumping)) await new Promise((r) => setTimeout(r, 50));
    assert.equal(e.rescueQueue.size + (e.rescuePumping ? 1 : 0), 0, 'boot rescues drained');
    assert.ok(e.realRoot?.pid > 0, 'the driver forked the real-output root before the dormant setup');
    realRootPid = e.realRoot.pid;
    assert.ok(alive(realRootPid));
    const targets = e.blocks.map((b, i) => [b, i]).filter(([b]) => /\\begin\{(multicols\*?|longtable|mdframed|tcolorbox)/.test(b.text));
    assert.equal(targets.length, 5, targets.map(([b]) => b.text.slice(0, 30)).join(' | '));
    const textheight = e.geometry?.textheight ?? 550;
    // page offsets: top of page, mid-page, near the bottom (forces a split)
    const offsets = [0, Math.round(textheight * 0.55), Math.round(textheight * 0.95)];
    let splitSeen = 0;
    for (const [block, idx] of targets) {
      for (const off of offsets) {
        block.pageOffset = off;
        const cold = await e.compileIsolatedBlock(idx, { forceCold: true });
        const fork = await e.compileIsolatedBlock(idx, { forceCold: false });
        const env = block.text.match(/\\begin\{([^}]*)\}/)[1];
        assert.equal(cold.runner, 'cold', env);
        assert.equal(fork.runner, 'fork-real', `${env}@${off}: ${JSON.stringify(e.diagnostics.slice(-3))}`);
        assert.deepEqual(isoShape(fork.iso), isoShape(cold.iso), `${env}@${off}: state/items/chunks differ`);
        if (cold.iso.chunks.length > 1) splitSeen++;
        // pixels: the first chunk's PDF holds every shipped page of the run
        const a = await rasterPages(cold.iso.chunks[0].editPdf, 'c');
        const b = await rasterPages(fork.iso.chunks[0].editPdf, 'f');
        assert.equal(b.length, a.length, `${env}@${off}: page count`);
        a.forEach((png, k) => assert.ok(png.equals(b[k]), `${env}@${off}: page ${k + 1} pixels differ`));
      }
    }
    assert.ok(splitSeen >= 1, 'at least one offset made an environment split across pages');
    assert.ok(!e.isoForkBroken.size, [...e.isoForkBroken].join());
  } finally {
    if (e) await e.close();
  }
  assert.ok(await retired(realRootPid),
    `close retires the real-output root with the rest of the tree (state ${processState(realRootPid)})`);
});

// glyph x positions (pdf pt, the chunk's own viewBox space) of a pdftocairo SVG
const svgGlyphXs = (svg) => [...svg.matchAll(/<use[^>]*xlink:href="#glyph[^"]*"[^>]*x="([-\d.]+)"/g)].map((m) => Number(m[1]));
const svgViewBox = (svg) => svg.match(/viewBox="([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+)"/).slice(1).map(Number);

test('rescued pages keep the text block and its overhang when the margin is narrower than an inch, and carry their marks (tex64-internal #102)', opts, async () => {
  const work = WORK + '-narrow-margin';
  rmSync(work, { recursive: true, force: true });
  const doc = [
    '\\documentclass{article}', '\\usepackage[margin=0.5in]{geometry}', '\\usepackage{multicol}', '\\usepackage[most]{tcolorbox}',
    '\\pagestyle{headings}', '\\begin{document}',
    'Plain paragraph before the columns.', '',
    '\\begin{multicols}{2}[\\section{Columns heading}]', '\\llap{\\textbf{MARGIN}\\quad}' + SPLIT_LOREM.repeat(14), '\\end{multicols}', '',
    'Plain paragraph between.', '',
    '\\begin{tcolorbox}[breakable]', '\\llap{\\textbf{BOXNOTE}\\quad}Box text. ' + SPLIT_LOREM, '\\end{tcolorbox}', '',
    '\\end{document}', '',
  ].join('\n');
  process.env.TDOM_ISO_REAL_FORK = '1';
  let e;
  try {
    e = new CheckpointEngine({ workDir: work });
  } finally {
    delete process.env.TDOM_ISO_REAL_FORK;
  }
  try {
    await e.open(doc);
    const drained = Date.now() + 120_000;
    while (Date.now() < drained && (e.rescueQueue.size || e.rescuePumping)) await new Promise((r) => setTimeout(r, 50));
    const margin = 72 + (e.geometry.oddsidemargin ?? 0);
    assert.ok(margin < 40, `a half-inch margin (${margin}bp)`);
    const textwidth = e.geometry.textwidth;
    const check = (label, iso, { edgeLines = true } = {}) => {
      assert.ok(iso.chunks.length >= 1, `${label}: chunks`);
      for (const c of iso.chunks) {
        assert.ok(Math.abs(c.logicalWBp - textwidth) < 1 || c.logicalWBp <= textwidth + 0.5, `${label} ${c.key}: logical width ${c.logicalWBp}`);
        assert.ok(Math.abs(c.xBp + margin) < 0.5, `${label} ${c.key}: drawn from the paper edge (xBp ${c.xBp})`);
        assert.ok(c.wBp >= c.logicalWBp + margin - 0.5, `${label} ${c.key}: wBp ${c.wBp}`);
        const [vx] = svgViewBox(c.svg);
        const xs = svgGlyphXs(c.svg).map((x) => x - vx);
        assert.ok(xs.length > 20, `${label} ${c.key}: glyphs`);
        // lines start at the text block's left edge, not cut short of it
        if (edgeLines) assert.ok(xs.filter((x) => Math.abs(x - margin) < 1).length >= 5, `${label} ${c.key}: lines at the left edge`);
      }
      // the \llap material left of the measure survives in the first chunk
      const first = iso.chunks[0];
      const [vx] = svgViewBox(first.svg);
      assert.ok(svgGlyphXs(first.svg).some((x) => x - vx < margin - 5 && x - vx >= 0), `${label}: overhang kept`);
    };
    const cols = e.blocks.findIndex((b) => b.text.includes('\\begin{multicols}'));
    const box = e.blocks.findIndex((b) => b.text.includes('\\begin{tcolorbox}'));
    const textheight = e.geometry.textheight;
    for (const off of [0, Math.round(textheight * 0.7)]) {
      e.blocks[cols].pageOffset = off;
      const fork = await e.compileIsolatedBlock(cols, { forceCold: false });
      assert.equal(fork.runner, 'fork-real');
      check(`multicols@${off}`, fork.iso);
      // \section inside the block sets the running head of its pages
      const marks = (fork.iso.events ?? []).filter((ev) => ev.k === 'mark' || ev.k === 'markr');
      assert.ok(marks.some((ev) => /Columns heading/.test(`${ev.a} ${ev.b}`)), JSON.stringify(fork.iso.events));
      assert.ok(fork.iso.items.some((it) => it.k === 'ev'), 'the mark is anchored in the item stream');
      const cold = await e.compileIsolatedBlock(cols, { forceCold: true });
      assert.deepEqual(cold.iso.events, fork.iso.events, 'the cold compile records the same marks');
      check(`multicols-cold@${off}`, cold.iso);
      e.blocks[box].pageOffset = off;
      // a box's text sits inside its frame: only the overhang is checked
      check(`tcolorbox@${off}`, (await e.compileIsolatedBlock(box, { forceCold: false })).iso, { edgeLines: false });
    }
    // the provisional pages carry the mark the rescued block set (pageSpecs
    // builds the running head from page.evs)
    e.blocks[cols].pageOffset = 0;
    const iso = (await e.compileIsolatedBlock(cols, { forceCold: false })).iso;
    const markIndex = iso.events.findIndex((ev) => ev.k === 'mark' || ev.k === 'markr');
    const { pageSpecs } = await import('../engine/checkpoint/page-metadata.js');
    const fake = { id: 'cols', galley: { events: iso.events } };
    const specs = pageSpecs([{ number: 1, evs: [{ bid: 'cols', i: markIndex }] }], [fake], 'headings');
    assert.match(JSON.stringify(specs[0]), /Columns heading|COLUMNS HEADING/i, JSON.stringify(specs[0]));
  } finally {
    await e.close();
  }
});

test('a cold keystroke inside a rescued block shows the block through an isolated preview, and the resume reuses it (tex64-internal #103)', opts, async () => {
  const work = WORK + '-cold-rescue-preview';
  rmSync(work, { recursive: true, force: true });
  const paragraphs = [];
  for (let i = 1; i <= 160; i += 1) {
    paragraphs.push(`Paragraph ${i} of the cold rescue fixture keeps the resident chain walking for a while.`);
    if (i % 4 === 0) paragraphs.push('\\newpage');
    paragraphs.push('');
    if (i === 150) paragraphs.push('\\begin{multicols}{2}', 'Columns start here. ' + SPLIT_LOREM.repeat(2), '\\end{multicols}', '');
  }
  const doc = ['\\documentclass{article}', '\\usepackage{multicol}', '\\begin{document}', ...paragraphs, '\\end{document}', ''].join('\n');
  process.env.TDOM_ISO_REAL_FORK = '1';
  let e;
  try {
    e = new CheckpointEngine({ workDir: work });
  } finally {
    delete process.env.TDOM_ISO_REAL_FORK;
  }
  e.checkpointCeiling = 4; // the columns are far from every boundary
  const gridFill = process.env.TDOM_GRID_FILL;
  process.env.TDOM_GRID_FILL = '0';
  try {
    await e.open(doc);
    const drained = Date.now() + 120_000;
    while (Date.now() < drained && (e.rescueQueue.size || e.rescuePumping)) await new Promise((r) => setTimeout(r, 50));
    e.coldPrefixBudgetMs = 1;
    e.coldPreviewFromMs = 0;
    const cols = () => e.blocks.find((b) => b.text.includes('\\begin{multicols}'));
    const shown = [];
    e.onAsyncPatches = ({ patches }) => {
      const block = cols();
      const painted = patches.some((p) => (p.displayList?.commands ?? []).some((c) => c.op === 'chunk' && c.src === block.id && !c.st));
      shown.push({ preview: !!block.galley?.tdomColdPreview?.iso, painted, text: block.text });
    };
    const at = e.getSource().indexOf('Columns start here.');
    const cold = await e.edit(at, at + 'Columns'.length, 'Wide columns');
    assert.equal(cold.stats.chainVerdict, 'cold');
    const until = Date.now() + 120_000;
    while (Date.now() < until && (e.pendingChain || e.coldDirty.size || e.bgActive || e.updating || e.rescueQueue.size || e.rescuePumping)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(e.coldDirty.size, 0, 'the cold resume landed');
    const preview = shown.find((s) => s.preview && s.painted);
    assert.ok(preview, `the preview painted the columns before the resume: ${JSON.stringify(shown)}`);
    assert.ok(preview.text.startsWith('\\begin{multicols}{2}\nWide columns'), 'the preview is of the edited text');
    const native = cols();
    assert.ok(!native.galley.tdomColdPreview, 'the resume replaced the preview');
    assert.ok(native.rescued, 'the columns stay a rescued block');
  } finally {
    await e.close();
    if (gridFill === undefined) delete process.env.TDOM_GRID_FILL;
    else process.env.TDOM_GRID_FILL = gridFill;
  }
});

test('typing into a rescued block on a warm chain shows isolated previews while it goes on (tex64-internal #103)', opts, async () => {
  const work = WORK + '-warm-rescue-preview';
  rmSync(work, { recursive: true, force: true });
  const doc = ['\\documentclass{article}', '\\usepackage{multicol}', '\\begin{document}',
    'Opening paragraph.', '', '\\begin{multicols}{2}', 'Columns start here TYPED. ' + SPLIT_LOREM.repeat(3), '\\end{multicols}', '',
    'Closing paragraph.', '', '\\end{document}', ''].join('\n');
  process.env.TDOM_ISO_REAL_FORK = '1';
  let e;
  try {
    e = new CheckpointEngine({ workDir: work });
  } finally {
    delete process.env.TDOM_ISO_REAL_FORK;
  }
  try {
    await e.open(doc);
    const drained = Date.now() + 120_000;
    while (Date.now() < drained && (e.rescueQueue.size || e.rescuePumping)) await new Promise((r) => setTimeout(r, 50));
    const cols = () => e.blocks.find((b) => b.text.includes('\\begin{multicols}'));
    assert.ok(cols().rescued, 'the columns are a rescued block');
    let previews = 0;
    const seen = new Set();
    e.onAsyncPatches = () => {
      const g = cols().galley;
      if (g?.tdomColdPreview?.iso && !seen.has(g)) {
        seen.add(g);
        previews++;
      }
    };
    // keystrokes 150 ms apart for about four seconds: no pause for the pump
    for (let k = 0; k < 26; k++) {
      const at = e.getSource().indexOf('TYPED') + 'TYPED'.length + k;
      await e.edit(at, at, String.fromCharCode(97 + k));
      await new Promise((r) => setTimeout(r, 150));
    }
    e.onAsyncPatches = null;
    assert.ok(previews >= 3, `isolated previews of text typed during the burst kept reaching the page (${previews})`);
    // the exact rescue of the final text replaces the previews
    const until = Date.now() + 120_000;
    while (Date.now() < until && (cols().galley?.tdomColdPreview || cols().sourceChanged || e.rescueQueue.size || e.rescuePumping)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(!cols().galley?.tdomColdPreview, 'the exact rescue replaced the preview');
    assert.ok(!cols().sourceChanged, 'the galley is the final text\'s');
  } finally {
    await e.close();
  }
});

test('microtype expansion and protrusion keep resident glyphs where the PDF paints them (tex64-internal #66)', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-microtype-'));
  const eng = new CheckpointEngine({ workDir: path.join(root, 'work') });
  const prose = 'Resumable typesetting means that a checkpoint taken before an edited block ' +
    'reproduces the complete output once only the following blocks are processed again, ' +
    'which is exactly the property the live preview relies on for every keystroke it shows ' +
    'while the full compilation of the document is still running in the background.';
  try {
    await eng.open([
      '\\documentclass{article}',
      '\\usepackage{microtype}',
      '\\hyphenpenalty=10000 \\emergencystretch=3em',
      '\\begin{document}',
      `\\noindent\`\`Quoted opening'' of a paragraph that protrudes into the margin. ${prose}`,
      '',
      '\\microtypesetup{protrusion=false}',
      prose,
      '\\end{document}',
      '',
    ].join('\n'));
    const lines = (text, not = null) => {
      const block = eng.blocks.find((item) => item.text.includes(text) && !(not && item.text.includes(not)));
      return (block?.galley?.items ?? []).filter((item) => item.k === 'box' && item.runs?.length);
    };
    const quoted = lines('Quoted opening');
    assert.ok(quoted.length >= 3);
    assert.ok(Math.min(...quoted[0].runs.map((run) => run.x)) < -0.1,
      'the opening quote hangs into the left margin as the PDF paints it');
    // without protrusion every justified line fills its box exactly, but
    // only if each glyph and font kern advances by its expanded width
    const plain = lines('Resumable typesetting', 'Quoted opening');
    assert.ok(plain.length >= 3);
    for (const item of plain.slice(0, -1)) {
      const right = Math.max(...item.runs.map((run) => run.x + run.w));
      assert.ok(Math.abs(right - item.w) < 0.05, `line content ends at the box edge (${right} vs ${item.w})`);
    }
  } finally {
    await eng.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a forward \\cref under hyperref typesets in the resident chain (tex64-internal #66)', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-forward-cref-'));
  const eng = new CheckpointEngine({ workDir: path.join(root, 'work') });
  try {
    await eng.open([
      '\\documentclass{article}',
      '\\usepackage{hyperref}',
      '\\usepackage{cleveref}',
      '\\begin{document}',
      'First paragraph refers ahead to \\cref{tab:cost} and \\ref{tab:cost}.',
      '',
      'Second paragraph of ordinary prose.',
      '',
      '\\begin{table}[b]',
      '\\centering',
      '\\begin{tabular}{ll} a & b \\\\ \\end{tabular}',
      '\\caption{Cost}\\label{tab:cost}',
      '\\end{table}',
      '',
      'Closing paragraph.',
      '\\end{document}',
      '',
    ].join('\n'));
    await eng.canonical.settle();
    // the cleveref companion used to get two groups where hyperref reads
    // five: LuaLaTeX rejected the block and it fell to an isolated rescue
    const block = eng.blocks.find((item) => item.text.includes('refers ahead'));
    assert.equal(block.rescued, false, 'the referring paragraph is typeset in-chain');
    assert.notEqual(block.galley?.tdomDeferred, true);
    assert.ok(block.galley.items.length > 0);
    assert.equal(eng.labelTable.get('tab:cost'), '1');
  } finally {
    await eng.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a breakable box rescued mid-page keeps the pagination of the real output', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-midpage-split-'));
  const lorem = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ';
  const source = [
    '\\documentclass{article}', '\\usepackage[most]{tcolorbox}',
    '\\newtcolorbox{splitbox}[1]{enhanced, breakable, title={#1}}', '\\begin{document}',
    lorem.repeat(13), '',
    '\\begin{splitbox}{Straddles}', lorem.repeat(14), '\\end{splitbox}', '',
    'Closing paragraph after the box.', '',
    '\\end{document}', '',
  ].join('\n');
  writeFileSync(path.join(root, 'main.tex'), source);
  const eng = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  try {
    await eng.open(source);
    const deadline = Date.now() + 120_000;
    while ((eng.rescueQueue.size || eng.rescuePumping) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await eng.bgTask;
    const split = eng.blocks.find((b) => b.text.includes('\\begin{splitbox}'));
    assert.ok(split.rescued);
    assert.ok(split.galley.items.some((it) => it.k === 'eject'), 'the box splits at its offset');
    const { stdout } = await promisify(execFile)('lualatex', ['-interaction=nonstopmode', '-halt-on-error', 'main.tex'], { cwd: root, timeout: 120_000 });
    const printed = Number(stdout.match(/Output written on main\.pdf \((\d+) page/)?.[1]);
    // Compiled 2pt above print (the line above's depth) or cropped with the
    // iso page's \topskip on top, the first part overfilled page 1 and the
    // builder pushed it whole to page 2: one page more than print.
    assert.equal(eng.pages.length, printed, 'the first part stays on the page it was split for');
  } finally {
    await eng.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a breakable box declared in a project .sty is split where it straddles a page (#88)', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-package-breakable-'));
  writeFileSync(path.join(root, 'mystyle.sty'), [
    '\\RequirePackage[most]{tcolorbox}',
    '\\DeclareTColorBox{splitbox}{ m }{enhanced, breakable, title={#1}}',
    '\\DeclareTColorBox{shortbox}{ m }{enhanced, breakable, title={#1}}',
    '',
  ].join('\n'));
  const lorem = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ';
  const source = [
    '\\documentclass{article}', '\\usepackage{mystyle}', '\\begin{document}',
    '\\begin{shortbox}{Fits}', 'A short box at the top of the page.', '\\end{shortbox}', '',
    lorem.repeat(10), '',
    '\\begin{splitbox}{Straddles}', lorem.repeat(14), '\\end{splitbox}', '',
    'Closing paragraph after the box.', '',
    '\\end{document}', '',
  ].join('\n');
  writeFileSync(path.join(root, 'main.tex'), source);
  const eng = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  try {
    await eng.open(source);
    const deadline = Date.now() + 120_000;
    while ((eng.rescueQueue.size || eng.rescuePumping) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await eng.bgTask;
    const split = eng.blocks.find((b) => b.text.includes('\\begin{splitbox}'));
    const short = eng.blocks.find((b) => b.text.includes('\\begin{shortbox}'));
    assert.ok(split.contextRescue, 'the straddling box was sent to the real routine');
    assert.equal(short.contextRescue, undefined, 'a box that fits keeps the fast path');
    assert.ok(split.galley.items.some((it) => it.k === 'eject'), 'the rescued galley carries the split');
    const { stdout } = await promisify(execFile)('lualatex', ['-interaction=nonstopmode', '-halt-on-error', 'main.tex'], { cwd: root, timeout: 120_000 });
    const printed = Number(stdout.match(/Output written on main\.pdf \((\d+) page/)?.[1]);
    assert.ok(printed >= 2);
    assert.equal(eng.pages.length, printed, 'resident pagination matches the real output');
  } finally {
    await eng.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a keystroke waiting for the chain lock leaves the daemon a marker to defer background collects (#84)', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-keystroke-marker-'));
  const work = path.join(root, 'work');
  const marker = path.join(work, 'keystroke-waiting');
  const eng = new CheckpointEngine({ workDir: work, docDir: root });
  try {
    await eng.open(['\\documentclass{article}', '\\begin{document}', 'First paragraph.', '', 'Second paragraph.', '', '\\end{document}', ''].join('\n'));
    assert.equal(existsSync(marker), false);
    const at = eng.getSource().indexOf('Second paragraph');
    const first = eng.edit(at, at, 'A');
    const second = eng.edit(at, at, 'B');
    // the second keystroke waits while the first holds the lock
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(existsSync(marker), true, 'marker while a keystroke waits');
    await Promise.all([first, second]);
    assert.equal(existsSync(marker), false, 'removed once no keystroke waits');
    assert.equal(eng.keystrokePending, 0);
    assert.equal(typeof eng.lastLock?.gcWaitedMs, 'number');
  } finally {
    await eng.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('source lines pass process_input_buffer in the resident as in a file read (KKluaverb)', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-input-buffer-'));
  // stands in for KKluaverb, which turns \KKverb|...| into literal text
  // while TeX reads the line
  writeFileSync(path.join(root, 'rewrite.sty'), [
    '\\RequirePackage{luatexbase}',
    '\\directlua{luatexbase.add_to_callback("process_input_buffer",',
    '  function(line) return (line:gsub("@@RAW@@", "Converted")) end, "tdom-test-rewrite")}',
    // and one that a command registers in the body, for the lines after it
    // (LuaTeX-ja's listings marks the Japanese of an lstlisting this way)
    '\\newcommand\\startlate{\\directlua{luatexbase.add_to_callback("process_input_buffer",',
    '  function(line) return (line:gsub("@@LATE@@", "Late")) end, "tdom-test-late")}}',
    '\\newcommand\\stoplate{\\directlua{luatexbase.remove_from_callback("process_input_buffer", "tdom-test-late")}}',
    '',
  ].join('\n'));
  const source = [
    '\\documentclass{article}', '\\usepackage{rewrite}', '\\begin{document}',
    'First paragraph with @@RAW@@ inside.', '',
    'Second paragraph.', '',
    'Third \\startlate', 'with @@LATE@@ after it.\\stoplate', '',
    '\\end{document}', '',
  ].join('\n');
  const eng = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  const text = (needle) => {
    const block = eng.blocks.find((b) => b.text.includes(needle));
    return (block?.galley?.items ?? []).filter((it) => it.runs).map((it) => it.runs.map((r) => r.t ?? '').join('')).join(' ');
  };
  try {
    await eng.open(source);
    assert.match(text('First paragraph'), /Converted/);
    assert.doesNotMatch(text('First paragraph'), /@@RAW@@|RAW/);
    const at = eng.getSource().indexOf('Second paragraph');
    await eng.edit(at, at, 'Now @@RAW@@ here. ');
    assert.match(text('Second paragraph'), /NowConvertedhere\./, 'the keystroke path rewrites too'); // runs carry no inter-word glue
    assert.match(text('Third'), /Late/, 'a callback the body registers reads the lines after it');
    const third = eng.getSource().indexOf('Third');
    await eng.edit(third, third, 'A ');
    assert.match(text('Third'), /Late/, 'on a keystroke too');
  } finally {
    await eng.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an edit in two distant places keeps the checkpoints between them and skips the clean blocks (#96)', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-two-regions-'));
  const para = (k) => `Paragraph ${k} with enough ordinary prose to fill a couple of lines in the preview of this test document.`;
  const doc = (first, last) => ['\\documentclass{article}', '\\begin{document}',
    ...Array.from({ length: 24 }, (_, k) => (k === 1 ? first : k === 22 ? last : para(k)) + '\n'), '\\end{document}', ''].join('\n');
  const eng = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  const fresh = new CheckpointEngine({ workDir: path.join(root, 'fresh'), docDir: root });
  try {
    await eng.open(doc(para(1), para(22)));
    await eng.bgTask;
    const before = eng.checkpoints.size;
    const edited = doc(para(1) + ' An early change.', para(22) + ' A late change.');
    const r = await eng.edit(0, eng.getSource().length, edited);
    await eng.bgTask;
    const trace = eng.lastWalkTrace?.blocks ?? [];
    assert.ok(trace.some(([, , flags]) => String(flags).startsWith('skip>')), `the walk skipped to the second region: ${JSON.stringify(trace)}`);
    assert.ok(r.stats.blocksTypeset < 16, `blocks typeset: ${r.stats.blocksTypeset} ${JSON.stringify(trace)} ckpts ${[...eng.checkpoints.keys()]}`);
    assert.ok((eng.diffStats?.multiRegion ?? 0) >= 1);
    assert.ok(eng.checkpoints.size >= Math.min(before, 3));
    // the same layout as a document opened with the new text
    await fresh.open(edited);
    assert.equal(eng.pages.length, fresh.pages.length);
    assert.deepEqual(eng.blocks.map((b) => b.galleyHash), fresh.blocks.map((b) => b.galleyHash));
  } finally {
    await eng.close();
    await fresh.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a touched \\input or \\include file whose bytes did not change does not advance srcRev', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-external-input-'));
  const one = path.join(root, 'one.tex');
  const two = path.join(root, 'two.tex');
  writeFileSync(one, 'First chapter paragraph with ordinary prose.\n');
  writeFileSync(two, 'Second chapter paragraph with ordinary prose.\n');
  const eng = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  // refresh on each event as server.js does, unless a step drives it itself
  const events = [];
  const refreshes = [];
  let autoRefresh = true;
  eng.onExternalChange = (file) => {
    events.push(file);
    if (autoRefresh) refreshes.push(eng.refresh({ changed: [file] }));
  };
  const until = async (done, what) => {
    const deadline = Date.now() + 10_000;
    while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.ok(done(), what);
  };
  try {
    await eng.open([
      '\\documentclass{article}',
      '\\begin{document}',
      '\\input{one}',
      '',
      '\\include{two}',
      '',
      '\\end{document}',
      '',
    ].join('\n'));
    const opened = eng.srcRev;
    const dropped = eng.unchangedInputEvents;
    // what indexers and sync clients do: a touch, and a rewrite of the same bytes
    const later = new Date(Date.now() + 60_000);
    utimesSync(one, later, later);
    writeFileSync(two, readFileSync(two));
    await until(() => eng.unchangedInputEvents >= dropped + 2, 'both watcher events fired');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(eng.srcRev, opened, 'unchanged bytes leave srcRev alone');
    assert.deepEqual(events, []);

    writeFileSync(one, 'First chapter paragraph, revised on disk.\n');
    await until(() => events.length === 1, 'a byte change reaches onExternalChange');
    assert.equal(events[0], one);
    await Promise.all(refreshes);
    assert.ok(eng.srcRev > opened);
    assert.ok(eng.blocks.some((b) => b.text.includes('revised on disk')));
    // the overlay of this same save, arriving after the watcher's refresh,
    // changes no input (server /edit); other bytes still do
    assert.equal(includeHoldsText(eng.includes, one, 'First chapter paragraph, revised on disk.\n'), true);
    assert.equal(includeHoldsText(eng.includes, one, 'First chapter paragraph, revised again.\n'), false);

    // A resident update that re-reads new child bytes without invalidating
    // them on canonical (a cold resume; here a root keystroke) must not
    // swallow the watcher event those bytes raise.
    autoRefresh = false;
    writeFileSync(two, 'Second chapter paragraph, revised before its event.\n');
    const at = eng.getSource().indexOf('\\end{document}');
    await eng.edit(at, at, 'Closing root paragraph.\n\n');
    assert.ok(eng.blocks.some((b) => b.text.includes('revised before its event')), 'the keystroke re-read the child');
    assert.equal(includeReadCurrent(eng.includes, two), false, 'canonical was not told about these bytes');
    assert.equal(includeHoldsText(eng.includes, two, 'Second chapter paragraph, revised before its event.\n'), false);
    await until(() => events.length === 2, 'the event still reaches onExternalChange');
    assert.equal(events[1], two);
    await eng.refresh({ changed: [two] });
    assert.equal(includeReadCurrent(eng.includes, two), true);
    assert.equal(includeHoldsText(eng.includes, two, 'Second chapter paragraph, revised before its event.\n'), true);

    autoRefresh = true;
    const refreshed = eng.srcRev;
    const droppedAfter = eng.unchangedInputEvents;
    utimesSync(two, later, later);
    await until(() => eng.unchangedInputEvents > droppedAfter, 'the touch after the refresh fired');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(eng.srcRev, refreshed);
    assert.equal(events.length, 2);
  } finally {
    await eng.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a touched listing or mid-paragraph \\input whose bytes did not change leaves its block clean and srcRev alone', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-external-resource-'));
  const code = path.join(root, 'code.txt');
  const frag = path.join(root, 'frag.tex');
  writeFileSync(code, 'int main(void) { return 0; }\n');
  writeFileSync(frag, 'an inline fragment');
  const eng = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  const events = [];
  const refreshes = [];
  let autoRefresh = true;
  eng.onExternalChange = (file) => {
    events.push(file);
    if (autoRefresh) refreshes.push(eng.refresh({ changed: [file] }));
  };
  const until = async (done, what) => {
    const deadline = Date.now() + 10_000;
    while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.ok(done(), what);
  };
  const hashes = () => eng.blocks.map((b) => b.hash).join('|');
  try {
    await eng.open([
      '\\documentclass{article}',
      '\\usepackage{verbatim}',
      '\\begin{document}',
      'Before the listing.',
      '',
      '\\verbatiminput{code.txt}',
      '',
      'Text with \\input{frag} inside a paragraph.',
      '',
      '\\end{document}',
      '',
    ].join('\n'));
    const opened = eng.srcRev;
    const identity = hashes();
    const dropped = eng.unchangedInputEvents;
    const later = new Date(Date.now() + 60_000);
    utimesSync(code, later, later);
    writeFileSync(frag, readFileSync(frag));
    await until(() => eng.unchangedInputEvents >= dropped + 2, 'both watcher events fired');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(eng.srcRev, opened, 'unchanged bytes leave srcRev alone');
    assert.deepEqual(events, []);
    // a later expansion (a keystroke) sees the new mtimes: block identity is by content
    const at = eng.getSource().indexOf('Before the listing.');
    await eng.edit(at, at, 'X');
    await eng.edit(at, at + 1, '');
    assert.equal(hashes(), identity, 'a touch does not dirty the owning blocks');

    writeFileSync(code, 'int main(void) { return 1; }\n');
    await until(() => events.length === 1, 'a byte change reaches onExternalChange');
    assert.equal(events[0], code);
    await Promise.all(refreshes);
    assert.notEqual(hashes(), identity, 'the listing block is dirty after a real change');

    // A keystroke that re-reads new resource bytes before their watcher event
    // must not swallow that event: canonical has not been told about them.
    autoRefresh = false;
    writeFileSync(frag, 'a revised fragment');
    await eng.edit(at, at, 'Y');
    assert.equal(inputReadCurrent(eng.includes, eng.resourceReads, frag), false);
    await until(() => events.length === 2, 'the event still reaches onExternalChange');
    assert.equal(events[1], frag);
    await eng.refresh({ changed: [frag] });
    assert.equal(inputReadCurrent(eng.includes, eng.resourceReads, frag), true);
  } finally {
    await eng.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an \\input file saved by renaming a new file over it keeps reaching onExternalChange', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-atomic-input-'));
  const one = path.join(root, 'one.tex');
  writeFileSync(one, 'First chapter paragraph with ordinary prose.\n');
  const eng = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  const events = [];
  const refreshes = [];
  eng.onExternalChange = (file) => {
    events.push(file);
    refreshes.push(eng.refresh({ changed: [file] }));
  };
  const until = async (done, what) => {
    const deadline = Date.now() + 10_000;
    while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.ok(done(), what);
  };
  const shows = (text) => eng.blocks.some((b) => b.text.includes(text));
  // what vim and sync clients do: write a temp file, rename it over the input
  const replace = (text) => {
    writeFileSync(`${one}.tmp`, text);
    renameSync(`${one}.tmp`, one);
  };
  try {
    await eng.open([
      '\\documentclass{article}',
      '\\begin{document}',
      '\\input{one}',
      '',
      '\\end{document}',
      '',
    ].join('\n'));
    const opened = eng.srcRev;
    const dropped = eng.unchangedInputEvents;

    // A save without changes swaps the inode but not the bytes: no refresh
    // re-expands the file, so only the watcher itself can follow the path.
    replace(readFileSync(one));
    await until(() => eng.unchangedInputEvents > dropped, 'the same-bytes replace fired');
    assert.equal(eng.srcRev, opened);
    writeFileSync(one, 'First chapter paragraph, edited in place after a save.\n');
    await until(() => shows('edited in place after a save'), 'an in-place write after the replace reaches the resident');
    await Promise.all(refreshes);
    assert.deepEqual(events, [one]);

    replace('First chapter paragraph, replaced on disk.\n');
    await until(() => shows('replaced on disk'), 'the atomic replace reaches the resident');
    writeFileSync(one, 'First chapter paragraph, replaced and then edited in place.\n');
    await until(() => shows('replaced and then edited in place'), 'the in-place write after it reaches the resident');
    await Promise.all(refreshes);
    assert.ok(events.length >= 3 && events.every((file) => file === one));
    assert.ok(eng.watchers.has(one));
  } finally {
    await eng.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a deleted include resumes on restoration without another expansion', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-deleted-input-'));
  const one = path.join(root, 'one.tex');
  writeFileSync(one, 'before\n');
  const watchers = new Map();
  const events = [];
  const until = async (done, what) => {
    const deadline = Date.now() + 5_000;
    while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.ok(done(), what);
  };
  // libuv registers a watch on a later loop turn
  const armed = () => new Promise((r) => setTimeout(r, 100));
  try {
    watchInclude(one, watchers, (file) => events.push(file));
    await armed();
    rmSync(one);
    await until(() => events.length === 1, 'the deletion is delivered');
    assert.equal(events[0], one);
    assert.ok(watchers.has(one), 'keep watching while the chapter is missing');

    writeFileSync(one, 'after\n');
    await until(() => events.length === 2, 'restoration is delivered without expanding the root');
    writeFileSync(one, 'after, edited\n');
    await until(() => events.length === 3, 'in-place edits continue after restoration');
  } finally {
    for (const watcher of watchers.values()) watcher.close();
    rmSync(root, { recursive: true, force: true });
  }
});
