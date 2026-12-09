// ShippingChain — the incremental canonical (phase 1 of the standing goal).
// Slice 1: a boot ships every page as a real single-page LuaLaTeX PDF whose
//          text equals a cold 2-pass compile.
// Slice 2: an edit resumes from the page-boundary checkpoint; the re-shipped
//          wave equals a cold compile of the NEW source while prefix pages
//          keep their generation-0 PDFs untouched.
// These fork real lualatex processes; skipped without a TeX installation.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { ShippingChain, joinOpenBracketArguments, sharedLength, contentsEntryFile } from '../engine/checkpoint/shipping.js';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';

const execFileP = promisify(execFile);
const WORK = process.env.TDOM_TEST_WORK_ROOT
  ? path.join(process.env.TDOM_TEST_WORK_ROOT, '.tdom-ship-test')
  : fileURLToPath(new URL('../.tdom-ship-test', import.meta.url));
const DOC = fileURLToPath(new URL('../samples/demo-lua.tex', import.meta.url));

const available = await promisify(execFile)('lualatex', ['--version'], { timeout: 15_000 }).then(
  () => true,
  () => false
);
const opts = available ? {} : { skip: 'lualatex not installed' };

const source = readFileSync(DOC, 'utf8');
const privatePdf = process.env.TDOM_SHIP_PRIVATE_PDF !== '0';
const previousWaveCutoff = process.env.TDOM_SHIP_WAVE_CUTOFF;

async function coldCompile(src, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'main.tex'), src);
  for (let p = 0; p < 2; p++) {
    await execFileP('lualatex', ['-interaction=nonstopmode', 'main.tex'], {
      cwd: dir,
      timeout: 300_000,
    }).catch(() => {});
  }
  return path.join(dir, 'main.pdf');
}

const pageText = async (pdf, p) =>
  (await execFileP('pdftotext', ['-f', String(p), '-l', String(p), pdf, '-'])).stdout
    .replace(/\s+/g, ' ')
    .trim();

function seedsFrom(dir) {
  const aux = readFileSync(path.join(dir, 'main.aux'), 'utf8');
  const labelSeed = [];
  for (const m of aux.matchAll(/\\newlabel\{([^}]+)\}\{\{([^{}]*)\}/g)) {
    labelSeed.push([m[1], m[2]]);
  }
  for (const m of aux.matchAll(/\\bibcite\{([^}]+)\}\{([^{}]*)\}/g)) {
    labelSeed.push(['cite:' + m[1], m[2]]);
  }
  const contents = {};
  for (const ext of ['toc', 'lof', 'lot']) {
    const f = path.join(dir, 'main.' + ext);
    if (existsSync(f)) contents[ext] = readFileSync(f, 'utf8');
  }
  return { labelSeed, contents };
}

async function waitDone(chain, timeoutMs = 120_000) {
  const t0 = Date.now();
  while ((!chain.done || chain.info().waveReady !== true) && !chain.err) {
    if (Date.now() - t0 > timeoutMs) throw new Error('shipping chain timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
  if (chain.err) throw chain.err;
}

let chain;
let truth0;
let baselineOutcomes = [];
before(async () => {
  if (!available) return;
  if (process.env.TDOM_TEST_WAVE_CUTOFF) {
    process.env.TDOM_SHIP_WAVE_CUTOFF = process.env.TDOM_TEST_WAVE_CUTOFF;
  }
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  truth0 = await coldCompile(source, path.join(WORK, 'truth0'));
  chain = new ShippingChain({ workDir: WORK, docDir: path.dirname(DOC) });
  chain.onBaselineOutcome = (outcome) => baselineOutcomes.push(outcome);
  await chain.open(source, seedsFrom(path.join(WORK, 'truth0')));
  await waitDone(chain);
});
after(async () => {
  if (chain) await chain.close();
  if (previousWaveCutoff === undefined) delete process.env.TDOM_SHIP_WAVE_CUTOFF;
  else process.env.TDOM_SHIP_WAVE_CUTOFF = previousWaveCutoff;
});

test('slice 1: every page ships as a real PDF identical to a cold compile', opts, async () => {
  assert.equal(baselineOutcomes.length, 1, 'baseline outcome is one-shot');
  assert.equal(baselineOutcomes[0].outcome, 'CERTIFIED');
  assert.equal(baselineOutcomes[0].baselineGeneration, 0);
  assert.ok(baselineOutcomes[0].pdfCertificateId);
  const { stdout } = await execFileP('pdfinfo', [truth0]);
  const coldPages = Number(stdout.match(/Pages:\s+(\d+)/)?.[1]);
  const shipped = chain.info().shipped;
  assert.equal(shipped.length, coldPages, 'page count');
  for (const p of shipped) {
    assert.equal(
      await pageText(chain.publishedPdf, p),
      await pageText(truth0, p),
      `page ${p} text`
    );
  }
  const [svg1, svg2] = await Promise.all([chain.pageSVG(1), chain.pageSVG(2)]);
  assert.ok(svg1.includes('<svg') && svg2.includes('<svg'));
  assert.notEqual(svg1, svg2, 'concurrent visible pages use independent SVG artifacts');
});

test('slice 2: a tail edit resumes from the page checkpoint, wave == cold truth', opts, async () => {
  const marker = 'renumbers these citations';
  assert.ok(source.includes(marker));
  const edited = source.replace(marker, 'renumbers these very citations');
  const page1Before = await pageText(chain.publishedPdf, 1);

  // A previous server process can leave this generation name behind.  It is
  // a viewer cache, not a TeX output, and must neither poison the manifest
  // nor block an otherwise exact resume.
  for (const page of chain.info().shipped) {
    const staleDir = path.join(WORK, `ship-g1-root-from-${page}`);
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(path.join(staleDir, 'driver-ship.svg'), '<svg>stale viewer cache</svg>');
  }

  const t0 = Date.now();
  const r = chain.resume(edited);
  assert.equal(r.mode, 'resumed', JSON.stringify(r));
  assert.ok(r.fromPage >= 2, 'prefix pages survive');
  await waitDone(chain);
  const waveMs = Date.now() - t0;

  const truth1 = await coldCompile(edited, path.join(WORK, 'truth1'));
  const { stdout } = await execFileP('pdfinfo', [truth1]);
  const coldPages = Number(stdout.match(/Pages:\s+(\d+)/)?.[1]);
  const shipped = chain.info().shipped;
  assert.equal(shipped.length, coldPages, 'page count after resume');
  for (const p of shipped) {
    assert.equal(
      await pageText(chain.publishedPdf, p),
      await pageText(truth1, p),
      `page ${p} text after resume`
    );
  }
  assert.equal(await pageText(chain.publishedPdf, 1), page1Before, 'prefix page remains exact');
  // the whole point: the authority wave is fast (goal: viewed page ≤ 300ms)
  assert.ok(waveMs < 5000, `resume wave took ${waveMs}ms`);
  console.log(`    resume wave: ${waveMs}ms for ${shipped.length - (r.fromPage - 1)} page(s)`);
});

test('R1→R2 preemption clones an immutable checkpoint and publishes only R2', opts, async () => {
  const waves = [];
  chain.onWave = (wave) => waves.push(wave);
  const current = chain.source;
  const marker = 'renumbers these very citations';
  assert.ok(current.includes(marker));
  const r1Source = current.replace(marker, 'renumbers these very rapid citations');
  const r1 = chain.resume(r1Source);
  assert.equal(r1.mode, 'resumed');
  const r1Gen = chain.gen;
  const r2Source = r1Source.replace('very rapid citations', 'very rapid live citations');
  const r2 = chain.resume(r2Source);
  assert.equal(r2.mode, 'resumed');
  const r2Gen = chain.gen;
  assert.ok(r2Gen > r1Gen);
  await waitDone(chain);

  assert.equal(waves.some((wave) => wave.gen === r1Gen), false, 'superseded R1 never published');
  assert.equal(waves.some((wave) => wave.gen === r2Gen), true, 'latest R2 published');
  const truth = await coldCompile(r2Source, path.join(WORK, 'truth-r2'));
  for (const page of chain.info().shipped) {
    assert.equal(
      await pageText(chain.publishedPdf, page),
      await pageText(truth, page),
      `R2 page ${page}`
    );
  }
});

test('unsafe syntax edits fail closed before a replay generation is forked', opts, () => {
  const current = chain.source;
  const gen = chain.gen;
  const at = current.indexOf('very rapid live citations');
  assert.ok(at > 0);
  // Typing the math delimiters themselves changes the unit's syntax.
  const mathEdit = current.slice(0, at) + '$x$' + current.slice(at);
  assert.deepEqual(chain.resume(mathEdit), { mode: 'reboot-needed', reason: 'non-plain-edit' });
  assert.equal(chain.gen, gen, 'no speculative generation was created');
  assert.equal(chain.source, current, 'authority source was not changed');
});

test('12-keystroke burst publishes only the terminal complete-PDF generation', opts, async () => {
  const start = chain.source;
  const marker = 'very rapid live citations';
  assert.ok(start.includes(marker));
  const waves = [];
  chain.onWave = (wave) => waves.push(wave);
  let latest = start;
  for (let index = 1; index <= 12; index++) {
    latest = start.replace(marker, `very rapid live ${'x'.repeat(index)} citations`);
    assert.equal(chain.resume(latest).mode, 'resumed');
  }
  const terminalGen = chain.gen;
  await waitDone(chain);
  assert.deepEqual(waves.map((wave) => wave.gen), [terminalGen]);

  const truth = await coldCompile(latest, path.join(WORK, 'truth-burst'));
  for (const page of chain.info().shipped) {
    assert.equal(await pageText(chain.publishedPdf, page), await pageText(truth, page));
  }
});

test('a replay that outlasts the time the compile is held back for it is shown when it is complete', opts, async () => {
  const previousCutoff = process.env.TDOM_SHIP_WAVE_CUTOFF;
  process.env.TDOM_SHIP_WAVE_CUTOFF = '1';
  const waves = [];
  const outcomes = [];
  chain.onWave = (wave) => waves.push({ ...wave, at: Date.now() });
  chain.onWaveOutcome = (event) => outcomes.push({ ...event, at: Date.now() });
  try {
    const current = chain.source;
    const marker = 'citations';
    const at = current.lastIndexOf(marker);
    assert.ok(at > 0);
    const typed = current.slice(0, at) + 'z' + current.slice(at);
    assert.equal(chain.resume(typed).mode, 'resumed');
    const gen = chain.gen;
    await waitDone(chain);
    // the compile was let go beside the replay, and the replay was not given up
    assert.deepEqual(outcomes.map((event) => [event.gen, event.outcome]), [[gen, 'overdue']]);
    assert.equal(chain.info().rejectReason, null);
    assert.deepEqual(waves.map((wave) => wave.gen), [gen]);
    assert.ok(waves[0].at >= outcomes[0].at, 'the wave came after the compile was let go');
    assert.ok(waves[0].deadlineAt > waves[0].at, 'the renderer has time to put its pages up');
    const truth = await coldCompile(typed, path.join(WORK, 'truth-overdue'));
    for (const page of chain.info().shipped) {
      assert.equal(await pageText(chain.pdfOfPage(page), page), await pageText(truth, page), `page ${page}`);
    }
  } finally {
    chain.onWaveOutcome = null;
    if (previousCutoff === undefined) delete process.env.TDOM_SHIP_WAVE_CUTOFF;
    else process.env.TDOM_SHIP_WAVE_CUTOFF = previousCutoff;
  }
});

test('standard two-column output ships the same physical pages as cold LuaLaTeX', opts, async () => {
  const previousCutoff = process.env.TDOM_SHIP_WAVE_CUTOFF;
  const paragraphs = Array.from({ length: 90 }, (_, index) =>
    `Paragraph ${index + 1}. The quick brown fox follows the exact two column output routine.\n\n`
  ).join('');
  const twoColumn = `\\documentclass[twocolumn]{article}\n\\begin{document}\n${paragraphs}\\end{document}\n`;
  const dir = path.join(WORK, 'two-column');
  const truth = await coldCompile(twoColumn, path.join(dir, 'truth'));
  const local = new ShippingChain({ workDir: dir, docDir: dir });
  try {
    await local.open(twoColumn, seedsFrom(path.join(dir, 'truth')));
    await waitDone(local);
    const { stdout } = await execFileP('pdfinfo', [truth]);
    const pages = Number(stdout.match(/Pages:\s+(\d+)/)?.[1]);
    assert.ok(pages >= 2, 'fixture exercises multiple physical column pages');
    assert.equal(local.info().shipped.length, pages);
    for (const page of local.info().shipped) {
      assert.equal(
        await pageText(local.publishedPdf, page),
        await pageText(truth, page)
      );
    }

    // A lexically plain edit can still repaginate the whole tail. This is a
    // general layout closure test, not a two-column special case: the
    // provisional generation must never publish when physical page count
    // differs from the certified baseline.
    const waves = [];
    local.onWave = (wave) => waves.push(wave);
    const expanded = twoColumn.replace(
      'Paragraph 90.',
      `Paragraph 90.${' additional ordinary prose'.repeat(1200)}`
    );
    // This case verifies the page-count safety gate, not replay speed. Give
    // the deliberately repaginated nine-page tail enough time to reach that
    // gate even on a shared CI runner, before the compile is let go beside it.
    process.env.TDOM_SHIP_WAVE_CUTOFF = '30000';
    const result = local.resume(expanded);
    assert.equal(result.mode, 'resumed');
    await waitDone(local);
    const expandedTruth = await coldCompile(expanded, path.join(dir, 'expanded-truth'));
    const { stdout: expandedInfo } = await execFileP('pdfinfo', [expandedTruth]);
    const expandedPages = Number(expandedInfo.match(/Pages:\s+(\d+)/)?.[1]);
    console.log(`    repagination gate: ${pages}→${expandedPages} pages, ${waves.length} provisional commits`);
    assert.equal(local.info().rejectReason, 'page-count-changed');
    assert.equal(waves.length, 0, 'repaginated wave stayed invisible');
  } finally {
    if (previousCutoff === undefined) delete process.env.TDOM_SHIP_WAVE_CUTOFF;
    else process.env.TDOM_SHIP_WAVE_CUTOFF = previousCutoff;
    await local.close();
  }
});

test('slice 3: engine integration — an edit lands a ship page event', opts, async () => {
  process.env.TDOM_SHIP = '1';
  const work = path.join(WORK, 'engine');
  rmSync(work, { recursive: true, force: true });
  const eng = new CheckpointEngine({ workDir: work, docDir: path.dirname(DOC) });
  try {
    const arrivals = [];
    eng.onShipWave = (info) => arrivals.push(info);
    await eng.open(source);
    // the ship boot is idle-gated (~800ms) and then ships every page
    const t0 = Date.now();
    while ((!eng.shipping?.done || eng.shipBooting) && Date.now() - t0 < 120_000) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(eng.shipping?.done, 'shipping chain booted and completed');
    // Generation 0 establishes the closure baseline but is not a live-edit
    // publication. Only a complete edited wave may reach the renderer.
    assert.equal(arrivals.length, 0);

    // edit tail material: the wave must re-land page 2 at the new srcRev
    const marker = 'renumbers these very citations';
    const src = eng.getSource();
    const at = src.includes(marker) ? src.indexOf(marker) : src.indexOf('renumbers these citations');
    assert.ok(at > 0);
    await eng.edit(at, at, 'X');
    const rev = eng.srcRev;
    const t1 = Date.now();
    while (
      !arrivals.some((a) => a.srcRev === rev && a.pages.includes(2)) &&
      Date.now() - t1 < 30_000
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const hit = arrivals.find((a) => a.srcRev === rev && a.pages.includes(2));
    assert.ok(hit, 'edited page set re-shipped at the new source revision');
    assert.ok(Number.isFinite(hit.acceptedAt), 'renderer receives wave acceptance time');
    assert.ok(Number.isFinite(hit.deadlineAt), 'renderer receives the hard display deadline');
    assert.ok(hit.deadlineAt > hit.acceptedAt);
    // #63: the presentation window follows the adaptive replay budget
    // (at least the legacy one second, longer when canonical is slow).
    assert.equal(hit.deadlineAt - hit.acceptedAt, eng.shipping.visibleCutoffMs(), 'visible commit owns the replay SLA');
    assert.ok(hit.deadlineAt - hit.acceptedAt >= 1000);
    assert.ok(Array.isArray(hit.changedPages) && hit.changedPages.length > 0);
    console.log(`    engine wave: pages ${hit.pages.join(',')} in ${Date.now() - t1}ms after edit`);
    const svg = await eng.shipping.pageSVG(2);
    assert.ok(svg && svg.includes('<svg'), 'shipped page serves as SVG');
    assert.equal(eng.shipStale, false, 'no label divergence on a plain edit');
  } finally {
    delete process.env.TDOM_SHIP;
    await eng.close();
  }
});

test('beamer overlay labels and \\againframe certify the ship baseline (tex64-internal #76)', opts, async () => {
  process.env.TDOM_SHIP = '1';
  const work = path.join(WORK, 'beamer');
  rmSync(work, { recursive: true, force: true });
  const eng = new CheckpointEngine({ workDir: work, docDir: path.dirname(DOC) });
  const deck = [
    '\\documentclass{beamer}',
    '\\begin{document}',
    '\\begin{frame}{Opening}First slide body.\\end{frame}',
    '\\begin{frame}[label=replay]{Replay}',
    '\\only<1>{Overlay one text.}',
    '\\only<2>{Overlay two text.}',
    '\\end{frame}',
    '\\begin{frame}{Plain}See frame \\ref{replay} and plain text here.\\label{plain}\\end{frame}',
    '\\againframe<2>{replay}',
    '\\end{document}',
    '',
  ].join('\n');
  try {
    const arrivals = [];
    eng.onShipWave = (info) => arrivals.push(info);
    await eng.open(deck);
    const t0 = Date.now();
    while ((eng.shipRetry?.state !== 'ready' || eng.shipBooting) && Date.now() - t0 < 120_000) {
      if (eng.shipRetry?.state === 'blocked-same-input') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(!eng.diagnostics.some((d) => /label .* (diverged|left its written values)/.test(d)),
      `no label reseed: ${eng.diagnostics.filter((d) => /shipping/.test(d)).join(' | ')}`);
    assert.equal(eng.shipping?.info?.().baselineReady, true, 'the overlay deck certifies on the first boot');
    const text = await pageText(eng.shipping.publishedPdf, 3);
    assert.ok(!/2>|replay/.test(text), `overlay label syntax is not typeset: ${text}`);

    const src = eng.getSource();
    const at = src.indexOf('plain text here') + 'plain text'.length;
    await eng.edit(at, at, 'X');
    const rev = eng.srcRev;
    const t1 = Date.now();
    while (!arrivals.some((a) => a.srcRev === rev) && Date.now() - t1 < 30_000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(arrivals.some((a) => a.srcRev === rev), 'an edit in the deck lands a ship wave');
  } finally {
    delete process.env.TDOM_SHIP;
    await eng.close();
  }
});

test('a replay keeps canonical\'s index: first-page edits do not lose \\printindex (tex64-internal #77)', opts, async () => {
  process.env.TDOM_SHIP = '1';
  const work = path.join(WORK, 'index');
  rmSync(work, { recursive: true, force: true });
  const eng = new CheckpointEngine({ workDir: work, docDir: path.dirname(DOC) });
  const doc = [
    '\\documentclass{article}',
    '\\usepackage{makeidx}',
    '\\makeindex',
    '\\begin{document}',
    'Opening paragraph on the first page.\\index{opening}',
    '',
    '\\clearpage',
    'Second page body.\\index{second}',
    '',
    '\\printindex',
    '\\end{document}',
    '',
  ].join('\n');
  try {
    const arrivals = [];
    eng.onShipWave = (info) => arrivals.push(info);
    await eng.open(doc);
    const t0 = Date.now();
    while ((eng.shipRetry?.state !== 'ready' || eng.shipBooting) && Date.now() - t0 < 120_000) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(eng.shipping?.info?.().baselineReady, true);
    const baselinePages = eng.shipping.info().pages;
    assert.equal(baselinePages, 3, 'the baseline carries the index page');

    const src = eng.getSource();
    const at = src.indexOf('first page') + 'first page'.length;
    await eng.edit(at, at, 'X');
    const rev = eng.srcRev;
    const t1 = Date.now();
    while (!arrivals.some((a) => a.srcRev === rev) &&
           eng.shipping?.lastRejectReason !== 'page-count-changed' && Date.now() - t1 < 30_000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.notEqual(eng.shipping?.lastRejectReason, 'page-count-changed', 'the replay found the index');
    const hit = arrivals.find((a) => a.srcRev === rev);
    assert.ok(hit, 'the first-page edit lands a ship wave');
    assert.equal(hit.pages.length, baselinePages);
    assert.match(await pageText(eng.shipping.publishedPdf, 3), /opening, 1/);
  } finally {
    delete process.env.TDOM_SHIP;
    await eng.close();
  }
});

const PACED_DOC = [
  '\\documentclass{article}',
  '\\begin{document}',
  ...Array.from({ length: 14 }, (_, i) =>
    `Paragraph ${i + 1} carries ordinary prose that the resident layer paints on its own, ` +
    'so a keystroke here needs the replay only to upgrade the page to exact pixels. ' +
    'It is long enough to wrap over several lines of the text block.\n'),
  '\\end{document}',
  '',
].join('\n');

async function openPaced(work) {
  rmSync(work, { recursive: true, force: true });
  const eng = new CheckpointEngine({ workDir: work, docDir: path.dirname(DOC) });
  const arrivals = [];
  eng.onShipWave = (info) => arrivals.push(info);
  await eng.open(PACED_DOC);
  const t0 = Date.now();
  while ((eng.shipRetry?.state !== 'ready' || eng.shipBooting ||
          eng.canonicalPageCount !== eng.pages.length) && Date.now() - t0 < 120_000) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (eng.shipping?.info?.().baselineReady !== true) {
    // a failed open must not leave its chain holding the test file open
    await eng.close();
    assert.fail('the paced document opens with its shipping baseline');
  }
  return { eng, arrivals };
}

async function typeAt(eng, marker, text) {
  const at = eng.getSource().indexOf(marker) + marker.length;
  await eng.edit(at, at, text);
}

test('a paintable keystroke holds its replay until typing pauses (tex64-internal #72)', opts, async () => {
  process.env.TDOM_SHIP = '1';
  process.env.TDOM_SHIP_CATCHUP_MS = '700';
  const { eng, arrivals } = await openPaced(path.join(WORK, 'paced'));
  try {
    const gen0 = eng.shipping.gen;
    await typeAt(eng, 'Paragraph 3 carries', 'X');
    assert.ok(eng.shipDeferred, 'the replay is held');
    assert.equal(eng.shipping.gen, gen0, 'no replay starts while the resident pages are paintable');
    await typeAt(eng, 'Paragraph 3 carriesX', 'Y');
    assert.equal(eng.shipping.gen, gen0, 'the next keystroke keeps holding');
    const rev = eng.srcRev;
    const t1 = Date.now();
    while (!arrivals.some((a) => a.srcRev === rev) && Date.now() - t1 < 30_000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(arrivals.some((a) => a.srcRev === rev), 'the pause catches the chain up to the newest source');
    assert.equal(eng.shipping.gen, gen0 + 1, 'one replay for the whole burst');
    assert.equal(eng.shipDeferred, null);

    // A viewer that cannot paint asks for canonical: the held replay runs now.
    await typeAt(eng, 'Paragraph 9 carries', 'Z');
    assert.ok(eng.shipDeferred);
    assert.equal(eng.noteDisplayDemand(), true);
    assert.equal(eng.shipping.gen, gen0 + 2, 'a display demand releases the held replay at once');
    await typeAt(eng, 'Paragraph 9 carriesZ', 'W');
    assert.equal(eng.shipDeferred, null, 'after a demand, the passage replays immediately');
  } finally {
    delete process.env.TDOM_SHIP;
    delete process.env.TDOM_SHIP_CATCHUP_MS;
    await eng.close();
  }
});

test('an idle chain retires and the next caret move boots it again (tex64-internal #72)', opts, async () => {
  process.env.TDOM_SHIP = '1';
  // The short quiet period starts after the open: armed at the open itself,
  // it retired the chain while the canonical pass was still arriving, and
  // the open found no baseline (under load; the chain then leaked)
  const { eng } = await openPaced(path.join(WORK, 'idle'));
  try {
    process.env.TDOM_SHIP_IDLE_MS = '2500';
    await eng.warmEditOffset(eng.getSource().indexOf('Paragraph 2'));
    const t0 = Date.now();
    while (!eng.shipIdleRetired && Date.now() - t0 < 30_000) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(eng.shipIdleRetired, true, 'a quiet document retires its chain');
    assert.equal(eng.shipping.rootPeer, null, 'the retired chain holds no process');
    assert.equal(eng.shipBootedFor, null);

    const at = eng.getSource().indexOf('Paragraph 5');
    await eng.warmEditOffset(at);
    assert.equal(eng.shipIdleRetired, false);
    const t1 = Date.now();
    while (!(eng.shipping?.info?.().baselineReady && eng.shipRetry?.state === 'ready') && Date.now() - t1 < 60_000) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(eng.shipping.info().baselineReady, true, 'a caret move boots the chain again');
  } finally {
    delete process.env.TDOM_SHIP;
    delete process.env.TDOM_SHIP_IDLE_MS;
    await eng.close();
  }
});

test('engine.close() during a shipping reboot leaves no ship server or lualatex behind', opts, async () => {
  process.env.TDOM_SHIP = '1';
  const { eng } = await openPaced(path.join(WORK, 'close-during-reboot'));
  // every root and fork either chain reports, by PID
  const pids = new Set();
  const note = (chain) => {
    if (chain?.root?.pid) pids.add(chain.root.pid);
    for (const peer of chain?.peers ?? []) if (peer.pid) pids.add(peer.pid);
  };
  const alive = () => [...pids].filter((pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  });
  let chain = null;
  let sampler = null;
  let closed = false;
  try {
    const previous = eng.shipping;
    note(previous);
    // Hold the old chain's close so that engine.close() lands where a reboot
    // has replaced the chain and not yet opened the new one. The end of
    // tate-preview's shipping test hit this by chance: the new chain opened
    // after the close, and its checkpoint lualatex and server kept the test
    // process alive for hours.
    const close = previous.close.bind(previous);
    previous.close = async () => {
      await new Promise((r) => setTimeout(r, 1500));
      return close();
    };
    const at = eng.getSource().indexOf('\\begin{document}');
    const edited = eng.edit(at, at, '\\newcommand\\tdomCloseDuringReboot{}\n').catch(() => {});
    const t0 = Date.now();
    while (!(eng.shipBooting && eng.shipping !== previous) && Date.now() - t0 < 60_000) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(eng.shipBooting && eng.shipping !== previous, 'the preamble edit reboots the chain');
    chain = eng.shipping;
    sampler = setInterval(() => note(chain), 20);
    closed = true;
    await eng.close();
    await edited;
    // a chain opened after the close has its server, root and checkpoint
    // fork (which outlives the root) well within this
    await new Promise((r) => setTimeout(r, 6000));
    note(chain);
    note(previous);
    assert.ok(pids.size > 0, 'the old chain had processes to account for');
    // the closed chain opens no server and starts no lualatex, and no
    // process of either chain is left
    assert.deepEqual(
      { server: chain.server !== null, root: chain.root?.pid ?? null, alive: alive() },
      { server: false, root: null, alive: [] },
      `processes of both chains: ${[...pids].join(', ')}`);
    assert.equal(chain.close(), chain.close(), 'a second close waits for the first');
  } finally {
    clearInterval(sampler);
    delete process.env.TDOM_SHIP;
    // (on failure: what the test recorded is its own to stop)
    for (const pid of alive()) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
    chain?.server?.close();
    if (!closed) await eng.close();
  }
});

test('pdflscape pages stay structured and ship in their own geometry (tex64-internal #64)', opts, async () => {
  process.env.TDOM_SHIP = '1';
  const work = path.join(WORK, 'landscape');
  rmSync(work, { recursive: true, force: true });
  const eng = new CheckpointEngine({ workDir: work, docDir: path.dirname(DOC) });
  const doc = [
    '\\documentclass{article}',
    '\\usepackage{pdflscape}',
    '\\begin{document}',
    'Portrait opening page with ordinary prose.',
    '',
    '\\begin{landscape}',
    'A wide landscape page whose text runs along the long edge.',
    '\\end{landscape}',
    '',
    'Portrait closing page after the landscape section.',
    '\\end{document}',
    '',
  ].join('\n');
  try {
    const arrivals = [];
    eng.onShipWave = (info) => arrivals.push(info);
    await eng.open(doc);
    assert.equal(eng.previewPolicy, 'shipping-exact');
    const t0 = Date.now();
    while ((eng.shipRetry?.state !== 'ready' || eng.shipBooting) && Date.now() - t0 < 120_000) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(eng.mode, 'structured', 'the rotated canonical page does not demote the document');
    const papers = eng.canonical.info().papers;
    assert.equal(papers.length, 3);
    assert.equal(papers[1].rotation, 90);

    const src = eng.getSource();
    const at = src.indexOf('long edge') + 'long edge'.length;
    await eng.edit(at, at, 'X');
    const rev = eng.srcRev;
    const t1 = Date.now();
    while (!arrivals.some((a) => a.srcRev === rev) && Date.now() - t1 < 30_000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const hit = arrivals.find((a) => a.srcRev === rev);
    assert.ok(hit, 'an edit on the landscape page lands a ship wave');
    assert.deepEqual(hit.papers?.map((paper) => paper.rotation), [0, 90, 0], 'the wave carries each page geometry');
    assert.equal(hit.papers[1].w, papers[1].w);
    assert.equal(hit.papers[1].h, papers[1].h);
  } finally {
    delete process.env.TDOM_SHIP;
    await eng.close();
  }
});

async function shipEditOutcome(work, doc, marker, openOptions = {}) {
  rmSync(work, { recursive: true, force: true });
  const chain = new ShippingChain({ workDir: work, docDir: path.dirname(DOC) });
  const waves = [];
  chain.onWave = (wave) => waves.push(wave);
  try {
    const { shown: _shown, ...chainOptions } = openOptions;
    await chain.open(doc, chainOptions);
    const t0 = Date.now();
    while ((!chain.info().baselineReady || !chain.info().done) && Date.now() - t0 < 120_000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(chain.info().baselineReady, true);
    const next = doc.replace(marker, `${marker} with a longer sentence that wraps onto one more line of the text block`);
    assert.equal(chain.resume(next).mode, 'resumed');
    const generation = chain.info().gen;
    const t1 = Date.now();
    while (!waves.some((wave) => wave.gen === generation) && !chain.info().rejectReason && Date.now() - t1 < 10_000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // (the replay reads on to the end after a wave shown from where it met the displayed run)
    while (!chain.done && !chain.err && Date.now() - t1 < 30_000) await new Promise((r) => setTimeout(r, 20));
    let aux = null;
    try { aux = readFileSync(path.join(chain.rootOutputDir, 'driver-ship.aux'), 'utf8'); } catch { /* none written */ }
    const wave = waves.find((candidate) => candidate.gen === generation);
    if (wave) await openOptions.shown?.(chain, next, waves);
    return { wave, reject: chain.info().rejectReason, auxBefore: chain.baselineAux, aux };
  } finally {
    await chain.close();
  }
}

test('unread TikZ position marks may drift under a replay (tex64-internal #64)', opts, async () => {
  // mdframed's tikz frames are `remember picture`: every edit above them
  // moves their \pgfsyspdfmark lines, but the frames never read them back.
  const doc = [
    '\\documentclass{article}',
    '\\usepackage[framemethod=tikz]{mdframed}',
    '\\begin{document}',
    'Opening paragraph MOVEMARK before the framed material.',
    '',
    '\\begin{mdframed}Framed text inside a tikz frame.\\end{mdframed}',
    '',
    'Closing paragraph.',
    '\\end{document}',
    '',
  ].join('\n');
  const { wave, reject } = await shipEditOutcome(path.join(WORK, 'tikz-marks'), doc, 'MOVEMARK');
  assert.ok(wave, `an unread mark does not reject the wave (${reject})`);
});

test('a TikZ position the document reads back still rejects a drifted replay', opts, async () => {
  const doc = [
    '\\documentclass{article}',
    '\\usepackage{tikz}',
    '\\begin{document}',
    'Opening paragraph MOVEMARK before the overlay.',
    '',
    'Anchor text \\tikz[remember picture,overlay]\\node at (current page.north) {X};',
    '',
    'Closing paragraph.',
    '\\end{document}',
    '',
  ].join('\n');
  const { wave, reject } = await shipEditOutcome(path.join(WORK, 'tikz-read'), doc, 'MOVEMARK');
  assert.equal(wave, undefined, 'a moved mark the page read keeps the wave out');
  assert.equal(reject, 'output-manifest-changed');
});

// Sections whose headings sit close to the page ends: one more line in the
// opening paragraph moves one heading to the next page ("Topic 4" from page
// 1 to page 2 without a table of contents) and changes nothing else in the
// .aux (TeX Live 2026: 7 pages before and after).
const headingsDoc = (contents) => [
  '\\documentclass{article}',
  '\\begin{document}',
  ...(contents === 'front' ? ['\\tableofcontents', ''] : []),
  'Opening paragraph MOVEMARK before the sections.',
  '',
  ...Array.from({ length: 24 }, (_, i) => [
    `\\section{Topic ${i + 1}}`,
    'The quick brown fox jumps over the lazy dog and keeps running along the river bank. '
      .repeat(contents === 'front' ? 7 + (i % 3) : 8 + (i % 2)),
    '',
  ]).flat(),
  ...(contents === 'end' ? ['\\clearpage', '\\tableofcontents'] : []),
  '\\end{document}',
  '',
].join('\n');
const contentsLines = (aux) => (aux ?? '').split('\n').filter((line) => contentsEntryFile(line) === 'toc');
const otherLines = (aux) => (aux ?? '').split('\n').filter((line) => contentsEntryFile(line) === null);

test('a contents entry is one \\@writefile command on a line of its own', () => {
  const raw = String.raw;
  assert.equal(contentsEntryFile(raw`\@writefile{toc}{\contentsline {section}{\numberline {59}Topic 59}{25}{}\protected@file@percent }`), 'toc');
  assert.equal(contentsEntryFile(raw`\@writefile{lof}{\contentsline {figure}{\numberline {1}{\ignorespaces A \} brace}}{3}{}}`), 'lof');
  assert.equal(contentsEntryFile(raw`\@writefile{toc}{a}\newlabel{x}{{1}{2}}`), null, 'another command after it');
  assert.equal(contentsEntryFile(raw`\@writefile{toc}{open`), null, 'not closed on this line');
  assert.equal(contentsEntryFile(raw`\newlabel{sec}{{4}{2}{}{}{}}`), null);
});

test('a heading moved to the next page keeps the wave when the document opens no contents file', opts, async () => {
  const { wave, reject, auxBefore, aux } = await shipEditOutcome(path.join(WORK, 'contents-unopened'), headingsDoc(null), 'MOVEMARK');
  assert.notDeepEqual(contentsLines(aux), contentsLines(auxBefore), 'the edit moved a heading to another page');
  assert.deepEqual(otherLines(aux), otherLines(auxBefore), 'and changed no other line of the .aux');
  assert.ok(wave, `an entry nothing reads back does not reject the wave (${reject})`);
  assert.equal(reject, null);
});

test('a contents file the run starts from and never opens does not make its entries count', opts, async () => {
  // (the engine seeds the chain with the contents files of the last compile)
  const seeds = { toc: '\\contentsline {section}{\\numberline {1}Topic 1}{1}{}%\n', lof: '', lot: '' };
  const { wave, reject, auxBefore, aux } = await shipEditOutcome(path.join(WORK, 'contents-seeded'), headingsDoc(null), 'MOVEMARK',
    { contents: seeds });
  assert.notDeepEqual(contentsLines(aux), contentsLines(auxBefore), 'the edit moved a heading to another page');
  assert.ok(wave, `the seed was only there to be read (${reject})`);
});

// LaTeX until the .aux stops changing: the paper a chain's pages are compared with.
async function convergedCompile(src, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'main.tex'), src);
  let aux = null;
  for (let pass = 0; pass < 6; pass++) {
    await execFileP('lualatex', ['-interaction=nonstopmode', 'main.tex'], { cwd: dir, timeout: 300_000 }).catch(() => {});
    const now = readFileSync(path.join(dir, 'main.aux'), 'utf8');
    if (now === aux) break;
    aux = now;
  }
  const seedFiles = { aux };
  for (const ext of ['toc', 'lof', 'lot']) {
    try { seedFiles[ext] = readFileSync(path.join(dir, `main.${ext}`), 'utf8'); } catch { /* the document writes none */ }
  }
  return { pdf: path.join(dir, 'main.pdf'), seedFiles };
}

const LONGER = 'MOVEMARK with a longer sentence that wraps onto one more line of the text block';
const pageCount = async (pdf) => Number(/^Pages:\s+(\d+)/m.exec((await execFileP('pdfinfo', [pdf])).stdout)[1]);

// headingsDoc with a table of contents, and as many one-line paragraphs
// before the edited one as it takes for the edit to move a heading to the
// next page (which line a page ends on depends on what the contents take:
// LaTeX is asked).
async function movingContentsDoc(name, where, more = (doc) => doc) {
  for (let filler = 0; filler < 12; filler++) {
    const doc = more(headingsDoc(where)).replace(/^(.*MOVEMARK)/m, `${'Filler line.\n\n'.repeat(filler)}$1`);
    assert.ok(doc.includes('MOVEMARK') && doc.includes('Filler line.') === filler > 0);
    const before = await convergedCompile(doc, path.join(WORK, `${name}-cold`));
    const after = await convergedCompile(doc.replace('MOVEMARK', LONGER), path.join(WORK, `${name}-truth`));
    if (contentsLines(before.seedFiles.aux).join('\n') !== contentsLines(after.seedFiles.aux).join('\n') &&
        await pageCount(before.pdf) === await pageCount(after.pdf)) return { doc, before, after };
  }
  return assert.fail('no layout in which the edit moves a heading');
}

// An edit that moves a heading to the next page, in a document that reads
// its contents files back: what the chain shows once the replay of the
// text and the pages that read those files have both been set.
async function contentsEditOutcome(name, where, more, then = null) {
  const { doc, before, after: truth } = await movingContentsDoc(name, where, more);
  const { seedFiles } = before;
  let compared = 0;
  let passes = [];
  let rebases = 0;
  const outcome = await shipEditOutcome(path.join(WORK, name), doc, 'MOVEMARK', {
    seedFiles,
    shown: async (chain, next, waves) => {
      const t0 = Date.now();
      while (chain.info().contentsOwed && !chain.info().rejectReason && Date.now() - t0 < 30_000) {
        await new Promise((r) => setTimeout(r, 20));
      }
      rebases = chain.info().rebases;
      passes = waves.filter((wave) => wave.pass);
      if (chain.info().rejectReason) return;
      assert.equal(next, doc.replace('MOVEMARK', LONGER));
      for (const page of chain.info().shipped) {
        assert.equal(await pageText(chain.pdfOfPage(page), page), await pageText(truth.pdf, page), `page ${page} on display`);
        compared++;
      }
      await then?.(chain, next, waves);
    },
  });
  return { ...outcome, seedAux: seedFiles.aux, compared, passes, rebases };
}

for (const where of ['front', 'end']) {
  test(`a heading moved to the next page under a table of contents at the ${where}: the wave is kept and the contents are set again`, opts, async () => {
    const { wave, reject, seedAux, auxBefore, aux, compared, passes, rebases } = await contentsEditOutcome(`contents-${where}`, where);
    assert.notDeepEqual(contentsLines(aux), contentsLines(seedAux), 'the edit moved a heading to another page');
    assert.ok(wave, `the replay's pages are those of its text (${reject})`);
    assert.equal(rebases, 1, 'its outputs are the ones compared with from here on');
    assert.equal(auxBefore, aux);
    assert.equal(passes.length, 1, 'the pages that read the .toc are shown again, from the new file');
    assert.equal(reject, null);
    assert.ok(compared >= 7, 'every page on display is the page LaTeX converges on');
  });
}

// Short sections under a table of contents of two pages, with the edited
// paragraph in the middle of the text: the processes its replays are
// forked from stand behind the contents.
const inSection = () => [
  '\\documentclass{article}',
  '\\begin{document}',
  '\\tableofcontents',
  '',
  'Opening paragraph.',
  '',
  ...Array.from({ length: 30 }, (_, i) => [
    ...(i === 15 ? ['Middle paragraph MOVEMARK before the rest.', ''] : []),
    `\\section{Topic ${i + 1}}`,
    'The quick brown fox jumps over the lazy dog and keeps running along the river bank. '.repeat(2 + (i % 2)),
    '',
  ]).flat(),
  '\\end{document}',
  '',
].join('\n');

test('the keys after a heading moved are replayed from where they were, over the contents set again', opts, async () => {
  // (the edit lies pages behind the table of contents: the processes its
  // replays are forked from hold the contents page as the old .toc set it)
  let fromPages = [];
  const { wave, reject, passes, rebases } = await contentsEditOutcome('contents-then', 'front', inSection, async (chain, next, waves) => {
    for (const more of [' and', ' one more word']) {
      const text = next.replace(LONGER, `${LONGER}${more}`);
      assert.equal(chain.resume(text).mode, 'resumed');
      const gen = chain.info().gen;
      fromPages.push(chain.info().waveFromPage);
      const t0 = Date.now();
      while (!waves.some((shown) => shown.gen === gen) && !chain.info().rejectReason && Date.now() - t0 < 20_000) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(waves.some((shown) => shown.gen === gen), `the key is shown from the chain (${chain.info().rejectReason})`);
      const truth = await convergedCompile(text, path.join(WORK, 'contents-then-next'));
      for (const page of [1, 2, chain.info().waveFromPage, chain.info().waveFromPage + 1]) {
        assert.equal(await pageText(chain.pdfOfPage(page), page), await pageText(truth.pdf, page), `page ${page} after "${more}"`);
      }
      next = text;
    }
  });
  assert.ok(wave, `shown (${reject})`);
  assert.equal(rebases, 1);
  assert.equal(passes.length, 1);
  assert.ok(fromPages.every((page) => page > 2), `replayed from the page before the edit, behind the contents (${fromPages})`);
});

// A chain on a document whose edit moves a heading (movingContentsDoc),
// open and certified.
async function withContentsChain(name, where, more, run) {
  const { doc, before } = await movingContentsDoc(name, where, more);
  const work = path.join(WORK, name);
  rmSync(work, { recursive: true, force: true });
  const chain = new ShippingChain({ workDir: work, docDir: path.dirname(DOC) });
  const waves = [];
  const waiting = [];
  chain.onWave = (wave) => {
    waves.push(wave);
    for (const resolve of waiting.splice(0)) resolve(wave);
  };
  const until = async (read, label, ms = 30_000) => {
    const t0 = Date.now();
    while (!read()) {
      assert.ok(Date.now() - t0 < ms, label);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  try {
    await chain.open(doc, { seedFiles: before.seedFiles });
    await until(() => chain.info().baselineReady && chain.info().done, 'the chain of the opened document', 120_000);
    await run({ chain, doc, waves, until, nextWave: () => new Promise((resolve) => waiting.push(resolve)) });
  } finally {
    await chain.close();
  }
}

test('a key behind the contents while they are set again does not stop that', opts, async () => {
  await withContentsChain('contents-key', 'front', inSection, async ({ chain, doc, waves, until, nextWave }) => {
    const moved = doc.replace('MOVEMARK', LONGER);
    const shown = nextWave();
    assert.equal(chain.resume(moved).mode, 'resumed');
    await shown; // (the pages of the text: the contents are being set again)
    assert.equal(chain.info().contentsOwed, true);
    const typed = moved.replace('before the rest', 'before the rest, typed');
    assert.equal(chain.resume(typed).mode, 'resumed');
    const gen = chain.info().gen;
    await until(() => waves.some((wave) => wave.gen === gen) || chain.info().rejectReason, 'the wave of the key');
    await until(() => !chain.info().contentsOwed || chain.info().rejectReason, 'the contents');
    assert.equal(chain.info().rejectReason, null);
    assert.deepEqual(chain.info().contentsPasses, { started: 1, landed: 1 }, 'the pass read on under the key');
    const truth = await convergedCompile(typed, path.join(WORK, 'contents-key-typed'));
    for (const page of chain.info().shipped) {
      assert.equal(await pageText(chain.pdfOfPage(page), page), await pageText(truth.pdf, page), `page ${page} on display`);
    }
  });
});

test('a key inside the pages that read the contents, while they are owed, sets them itself', opts, async () => {
  await withContentsChain('contents-key-inside', 'front', inSection, async ({ chain, doc, waves, until, nextWave }) => {
    const moved = doc.replace('MOVEMARK', LONGER);
    const shown = nextWave();
    assert.equal(chain.resume(moved).mode, 'resumed');
    await shown;
    // (the opening paragraph stands on the last page of the contents)
    const typed = moved.replace('Opening paragraph.', 'Opening paragraph, typed.');
    assert.equal(chain.resume(typed).mode, 'resumed');
    const gen = chain.info().gen;
    await until(() => waves.some((wave) => wave.gen === gen) || chain.info().rejectReason, 'the wave of the key');
    await until(() => !chain.info().contentsOwed || chain.info().rejectReason, 'the contents');
    assert.equal(chain.info().rejectReason, null);
    const truth = await convergedCompile(typed, path.join(WORK, 'contents-key-inside-typed'));
    for (const page of chain.info().shipped) {
      assert.equal(await pageText(chain.pdfOfPage(page), page), await pageText(truth.pdf, page), `page ${page} on display`);
    }
    // and a key behind them afterwards is replayed from behind them
    const later = typed.replace('before the rest', 'before the rest, later');
    assert.equal(chain.resume(later).mode, 'resumed');
    const next = chain.info().gen;
    await until(() => waves.some((wave) => wave.gen === next) || chain.info().rejectReason, 'the wave of the later key');
    assert.equal(chain.info().rejectReason, null);
    const truthLater = await convergedCompile(later, path.join(WORK, 'contents-key-inside-later'));
    for (const page of chain.info().shipped) {
      assert.equal(await pageText(chain.pdfOfPage(page), page), await pageText(truthLater.pdf, page), `page ${page} after the later key`);
    }
  });
});

test('contents that are not set again in the time the compile is held back let the compile go, and are set again all the same', opts, async () => {
  const previous = process.env.TDOM_SHIP_WAVE_CUTOFF;
  try {
    await withContentsChain('contents-late', 'front', inSection, async ({ chain, doc, waves, until }) => {
      let overdue = 0;
      chain.onContentsOverdue = () => { overdue++; };
      const onWave = chain.onWave;
      chain.onWave = (wave) => {
        onWave(wave);
        if (!wave.pass) process.env.TDOM_SHIP_WAVE_CUTOFF = '1'; // (read when the pass starts, right after this)
      };
      const moved = doc.replace('MOVEMARK', LONGER);
      assert.equal(chain.resume(moved).mode, 'resumed');
      const gen = chain.info().gen;
      await until(() => chain.info().rejectReason || chain.info().contentsPasses.landed, 'the contents set again');
      assert.equal(overdue, 1, 'the compile was let go beside the pass');
      assert.equal(chain.info().rejectReason, null);
      assert.deepEqual(chain.info().contentsPasses, { started: 1, landed: 1 });
      assert.equal(chain.info().contentsOwed, false);
      assert.ok(waves.some((wave) => wave.gen === gen && wave.pass), 'the pages of the contents were announced');
      const truth = await convergedCompile(moved, path.join(WORK, 'contents-late-truth'));
      for (const page of [1, 2, chain.baselinePages]) {
        assert.equal(await pageText(chain.pdfOfPage(page), page), await pageText(truth.pdf, page), `page ${page}`);
      }
    });
  } finally {
    if (previous === undefined) delete process.env.TDOM_SHIP_WAVE_CUTOFF;
    else process.env.TDOM_SHIP_WAVE_CUTOFF = previous;
  }
});


test('a heading moved under a table of contents still rejects the wave where its page was read', opts, async () => {
  // (every page a heading may leave is read: whichever moves, one was)
  const pages = Array.from({ length: 24 }, (_, i) => `\\pageref{sec:${i + 1}}`).join(',');
  const { wave, reject, rebases } = await contentsEditOutcome('contents-page-read', 'front', (doc) => doc
    .replace(/\\section\{Topic (\d+)\}/g, '\\section{Topic $1}\\label{sec:$1}')
    .replace('Opening paragraph MOVEMARK', `Opening paragraph MOVEMARK (${pages})`));
  assert.equal(wave, undefined, 'the opening paragraph would show the old pages');
  assert.equal(reject, 'output-manifest-changed');
  assert.equal(rebases, 0);
});

test('a heading moved under a table of contents: the chain shows it and stays, and the next compile starts from its page numbers', opts, async () => {
  process.env.TDOM_SHIP = '1';
  process.env.TDOM_SHIP_CATCHUP_MS = '0'; // (the replay of a key is not held for typing to pause)
  const work = path.join(WORK, 'contents-kept');
  rmSync(work, { recursive: true, force: true });
  const { doc } = await movingContentsDoc('contents-kept', 'front');
  const eng = new CheckpointEngine({ workDir: work, docDir: path.dirname(DOC) });
  const until = async (read, label, ms = 60_000) => {
    const t0 = Date.now();
    while (!read()) {
      assert.ok(Date.now() - t0 < ms, label);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const ready = () => eng.shipRetry?.state === 'ready' && !eng.shipBooting && eng.shipping?.info?.().baselineReady;
  try {
    const arrivals = [];
    eng.onShipWave = (info) => arrivals.push(info);
    await eng.open(doc);
    await until(ready, 'the chain of the opened document', 120_000);
    eng.canonical.last.ms = 4000; // (as on a long document)
    const noted = [];
    const note = eng.canonical.noteOutputsMoved.bind(eng.canonical);
    eng.canonical.noteOutputsMoved = (rev, outputs, due) => {
      note(rev, outputs, due);
      noted.push({ rev, due, exts: Object.keys(outputs.after).sort(), seeded: !!eng.canonical.pendingJob?.outputSeed });
    };
    const chain = eng.shipping;
    const at = doc.indexOf('MOVEMARK') + 'MOVEMARK'.length;
    await eng.edit(at, at, LONGER.slice('MOVEMARK'.length));
    const rev = eng.srcRev;
    await until(() => arrivals.some((a) => a.srcRev === rev && a.pass) || chain.lastRejectReason,
      'the pages that read the .toc, shown again', 30_000);
    assert.equal(chain.lastRejectReason, null);
    assert.ok(arrivals.find((a) => a.srcRev === rev && !a.pass), 'the pages of the text came first');
    assert.deepEqual(noted, [{ rev, due: false, exts: ['aux', 'toc'], seeded: true }],
      'the compile of this revision is no more urgent, and starts from the page numbers of the replay');
    assert.equal(eng.shipOutputsMoved, false);
    assert.equal(chain.info().rebases, 1);
    assert.equal(chain.info().contentsOwed, false);

    // the next key is replayed by the same chain, against the outputs of now
    await eng.edit(at, at, 'x');
    const next = eng.srcRev;
    await until(() => arrivals.some((a) => a.srcRev === next) || chain.lastRejectReason, 'the replay of the next key', 30_000);
    assert.equal(chain.lastRejectReason, null);
    assert.equal(eng.shipping, chain, 'no chain was started anew');
  } finally {
    delete process.env.TDOM_SHIP;
    delete process.env.TDOM_SHIP_CATCHUP_MS;
    await eng.close();
  }
});

test('a heading moved under a table of contents whose page was read: its compile starts from the replay\'s page numbers, and the chain from that compile', opts, async () => {
  process.env.TDOM_SHIP = '1';
  process.env.TDOM_SHIP_CATCHUP_MS = '0'; // (the replay of a key is not held for typing to pause)
  const work = path.join(WORK, 'contents-rebase');
  rmSync(work, { recursive: true, force: true });
  const eng = new CheckpointEngine({ workDir: work, docDir: path.dirname(DOC) });
  // (every page a heading may leave is read: the chain cannot set the old one again)
  const pages = Array.from({ length: 24 }, (_, i) => `\\pageref{sec:${i + 1}}`).join(',');
  const { doc } = await movingContentsDoc('contents-rebase', 'front', (plain) => plain
    .replace(/\\section\{Topic (\d+)\}/g, '\\section{Topic $1}\\label{sec:$1}')
    .replace('Opening paragraph MOVEMARK', `Opening paragraph MOVEMARK (${pages})`));
  const until = async (read, label, ms = 60_000) => {
    const t0 = Date.now();
    while (!read()) {
      assert.ok(Date.now() - t0 < ms, label);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const ready = () => eng.shipRetry?.state === 'ready' && !eng.shipBooting && eng.shipping?.info?.().baselineReady;
  try {
    const arrivals = [];
    eng.onShipWave = (info) => arrivals.push(info);
    await eng.open(doc);
    await until(ready, 'the chain of the opened document', 120_000);
    const first = eng.canonical.last;
    assert.ok(first.passes > 1, 'the table of contents takes the opening compile more than one pass');
    // (as on a long document: an edit alone would wait out an idle window of eight seconds)
    first.ms = 4000;
    const noted = [];
    const note = eng.canonical.noteOutputsMoved.bind(eng.canonical);
    eng.canonical.noteOutputsMoved = (rev, outputs, due) => {
      note(rev, outputs, due);
      noted.push({ rev, outputs, due, seeded: !!eng.canonical.pendingJob?.outputSeed });
    };

    const refused = eng.shipping;
    const at = doc.indexOf('MOVEMARK') + 'MOVEMARK'.length;
    const t1 = Date.now();
    await eng.edit(at, at, LONGER.slice('MOVEMARK'.length));
    const rev = eng.srcRev;
    await until(() => eng.canonical.last?.rev === rev, 'the compile of the edited source');
    assert.equal(noted.length, 1, 'the replay was refused for the outputs it wrote');
    assert.equal(noted[0].rev, rev);
    assert.notEqual(noted[0].due, false);
    assert.deepEqual(Object.keys(noted[0].outputs.after).sort(), ['aux', 'toc'], 'page numbers of contents entries, in the .aux and the .toc');
    assert.equal(noted[0].seeded, true);
    const moved = eng.canonical.last;
    assert.equal(moved.passes, 1, 'the pass that would have found those numbers is saved');
    assert.equal(moved.seedFiles.toc, noted[0].outputs.after.toc, 'and they are the ones the compile converged on');
    assert.ok(Date.now() - t1 < 6000, 'the compile did not wait out the idle window');

    // the chain starts again from that compile, and replays the next key
    await until(() => eng.shipping !== refused && ready(), 'the chain of the moved outputs', 120_000);
    assert.equal(eng.shipDesiredCanonicalId, moved.id);
    assert.equal(eng.shipOutputsMoved, false);
    await eng.edit(at, at, 'x');
    const next = eng.srcRev;
    await until(() => arrivals.some((a) => a.srcRev === next) || eng.shipping?.lastRejectReason, 'the replay of the next key', 30_000);
    assert.equal(eng.shipping?.lastRejectReason ?? null, null);
    assert.ok(arrivals.some((a) => a.srcRev === next), 'it is shown from the chain');
  } finally {
    delete process.env.TDOM_SHIP;
    delete process.env.TDOM_SHIP_CATCHUP_MS;
    await eng.close();
  }
});

// The sections of headingsDoc with a label each, and one sentence that
// refers to the heading the edit moves to the next page ("Topic 4").
const labelledDoc = (packages, reference) => headingsDoc(null)
  .replace('\\begin{document}', `${packages}\n\\begin{document}`)
  .replace(/\\section\{Topic (\d+)\}/g, '\\section{Topic $1}\\label{sec:$1}')
  .replace('Opening paragraph MOVEMARK', `Opening paragraph (${reference}) MOVEMARK`);
const labelLine = (aux, name) => (aux ?? '').split('\n').find((line) => line.startsWith(`\\newlabel{${name}}`));

async function labelledEditOutcome(name, packages, reference) {
  const doc = labelledDoc(packages, reference);
  const cold = path.join(WORK, `${name}-cold`);
  await coldCompile(doc, cold);
  let compared = 0;
  const outcome = await shipEditOutcome(path.join(WORK, name), doc, 'MOVEMARK', {
    seedFiles: { aux: readFileSync(path.join(cold, 'main.aux'), 'utf8') },
    shown: async (chain, next) => {
      const truth = await coldCompile(next, path.join(WORK, `${name}-truth`));
      for (const page of chain.info().shipped) {
        assert.equal(await pageText(chain.publishedPdf, page), await pageText(truth, page), `page ${page} of the wave`);
        compared++;
      }
    },
  });
  return { ...outcome, compared };
}

test('a label moved to the next page keeps the wave while nothing reads its page', opts, async () => {
  const { wave, reject, auxBefore, aux, compared } = await labelledEditOutcome('label-page-unread', '', 'see section \\ref{sec:4}');
  assert.match(labelLine(auxBefore, 'sec:4'), /^\\newlabel\{sec:4\}\{\{4\}\{1\}/);
  assert.match(labelLine(aux, 'sec:4'), /^\\newlabel\{sec:4\}\{\{4\}\{2\}/, 'the edit moved the label to page 2');
  assert.ok(wave, `\\ref reads the number of the section, not its page (${reject})`);
  assert.equal(reject, null);
  assert.ok(compared >= 7, 'every page of the wave is the page a fresh compile sets');
});

test('a label moved to the next page still rejects the wave where \\pageref reads its page', opts, async () => {
  const { wave, reject, auxBefore, aux } = await labelledEditOutcome('label-page-read', '', 'on page \\pageref{sec:4}');
  assert.notEqual(labelLine(aux, 'sec:4'), labelLine(auxBefore, 'sec:4'));
  assert.equal(wave, undefined, 'the opening paragraph would show the old page');
  assert.equal(reject, 'output-manifest-changed');
});

test('the page of a label that does not move may be read', opts, async () => {
  const { wave, reject, auxBefore, aux } = await labelledEditOutcome('label-page-other', '', 'on page \\pageref{sec:20}');
  assert.equal(labelLine(aux, 'sec:20'), labelLine(auxBefore, 'sec:20'));
  assert.notEqual(labelLine(aux, 'sec:4'), labelLine(auxBefore, 'sec:4'));
  assert.ok(wave, `the page that was read is the page it still has (${reject})`);
});

// Which heading the edit moves depends on what the packages do to the
// spacing: LaTeX is asked (the opening paragraph is one short line whichever
// section it names).
async function movedSection(name, packages, referenceOf) {
  const probe = labelledDoc(packages, referenceOf('sec:1'));
  const lines = async (doc, dir) => {
    await coldCompile(doc, path.join(WORK, dir));
    return readFileSync(path.join(WORK, dir, 'main.aux'), 'utf8').split('\n').filter((line) => /^\\newlabel\{sec:\d+\}/.test(line));
  };
  const before = await lines(probe, `${name}-probe-a`);
  const after = await lines(probe.replace('MOVEMARK', 'MOVEMARK with a longer sentence that wraps onto one more line of the text block'), `${name}-probe-b`);
  const moved = before.find((line, index) => line !== after[index]);
  assert.ok(moved, 'the edit moves a heading to another page');
  return /^\\newlabel\{(sec:\d+)\}/.exec(moved)[1];
}

test('hyperref: \\ref and \\autoref keep the wave and \\pageref rejects it', opts, async () => {
  const hyperref = '\\usepackage{hyperref}';
  // (short enough to leave the opening paragraph on one line)
  const linked = (label) => `\\ref{${label}}, \\autoref{${label}}`;
  const label = await movedSection('label-hyperref', hyperref, linked);
  const kept = await labelledEditOutcome('label-hyperref', hyperref, linked(label));
  assert.notEqual(labelLine(kept.aux, label), labelLine(kept.auxBefore, label));
  assert.ok(kept.wave, `the link goes to the heading, wherever its page (${kept.reject})`);
  assert.ok(kept.compared >= 7);
  const paged = (name) => `on page \\pageref{${name}}`;
  const read = await labelledEditOutcome('label-hyperref-page', hyperref, paged(await movedSection('label-hyperref-page', hyperref, paged)));
  assert.equal(read.wave, undefined);
  assert.equal(read.reject, 'output-manifest-changed');
});

test('cleveref: \\cref keeps the wave and \\cpageref rejects it', opts, async () => {
  const kept = await labelledEditOutcome('label-cref', '\\usepackage{cleveref}', 'see \\cref{sec:4}');
  assert.notEqual(labelLine(kept.aux, 'sec:4@cref'), labelLine(kept.auxBefore, 'sec:4@cref'), 'cleveref\'s record holds the page as well');
  assert.ok(kept.wave, `\\cref reads the type and the number (${kept.reject})`);
  assert.ok(kept.compared >= 7);
  const read = await labelledEditOutcome('label-cpageref', '\\usepackage{cleveref}', 'see \\cpageref{sec:4}');
  assert.equal(read.wave, undefined);
  assert.equal(read.reject, 'output-manifest-changed');
});

test('an \\include from a subdirectory boots the chain and replays (tex64-internal #62)', opts, async () => {
  // \include writes chapters/ch1.aux relative to the process's own
  // directory: the root, each replay branch and each page child
  const root = path.join(WORK, 'include-subdir');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(path.join(root, 'project', 'chapters'), { recursive: true });
  writeFileSync(path.join(root, 'project', 'chapters', 'ch1.tex'),
    '\\section{Included}\\label{sec:inc}\nIncluded chapter text.\n');
  const doc = [
    '\\documentclass{article}',
    '\\begin{document}',
    'Opening paragraph MOVEMARK before the chapter, see section~\\ref{sec:inc}.',
    '',
    '\\include{chapters/ch1}',
    '',
    'Closing paragraph after the chapter.',
    '\\end{document}',
    '',
  ].join('\n');
  const chain = new ShippingChain({ workDir: path.join(root, 'work'), docDir: path.join(root, 'project') });
  const waves = [];
  chain.onWave = (wave) => waves.push(wave);
  try {
    await chain.open(doc);
    const t0 = Date.now();
    while ((!chain.info().baselineReady || !chain.info().done) && !chain.err && Date.now() - t0 < 120_000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(chain.err?.message ?? null, null, 'the root runs to the end');
    assert.equal(chain.info().baselineReady, true);
    const next = doc.replace('MOVEMARK', 'MOVEMARK with a few more words');
    assert.equal(chain.resume(next).mode, 'resumed');
    const generation = chain.info().gen;
    const t1 = Date.now();
    while (!waves.some((wave) => wave.gen === generation) && !chain.info().rejectReason && !chain.err &&
        Date.now() - t1 < 10_000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(chain.err?.message ?? null, null, 'the replay runs to the end');
    assert.ok(waves.some((wave) => wave.gen === generation), `the replay publishes (${chain.info().rejectReason})`);
  } finally {
    await chain.close();
  }
});

test('ship units never end inside a bracket argument', () => {
  assert.deepEqual(joinOpenBracketArguments(['\\twocolumn[\n', '\\maketitle\n', 'abstract\n]\n\n', 'Body.\n']),
    ['\\twocolumn[\n\\maketitle\nabstract\n]\n\n', 'Body.\n']);
  assert.deepEqual(joinOpenBracketArguments(['a % \\foo[\n', '\\\\[2pt] b\n', '\\[ x \\]\n']),
    ['a % \\foo[\n', '\\\\[2pt] b\n', '\\[ x \\]\n'], 'comments, \\\\[..] and display math open no argument');
  assert.deepEqual(joinOpenBracketArguments(['\\foo[{]}\n', 'x]\n', 'y\n']), ['\\foo[{]}\nx]\n', 'y\n'],
    'a braced ] does not close the argument');
  const literal = ['\\foo[ never closed\n', ...Array.from({ length: 40 }, (_, i) => `p${i}\n`)];
  assert.ok(joinOpenBracketArguments(literal).length > 2, 'an unclosed literal bracket folds a bounded run only');
});

test('units read with what the call before found join as units read anew', () => {
  // (a key changes one unit: the others are not scanned again)
  const before = ['\\twocolumn[\n', '\\maketitle\n', 'abstract\n]\n\n', 'Body.\n', '\\foo[{]}\n', 'x]\n', 'y\n'];
  const found = new Map();
  assert.deepEqual(joinOpenBracketArguments(before, null, found), joinOpenBracketArguments(before));
  for (const after of [
    before.with(3, 'Body, typed into.\n'),
    before.with(2, 'abstract\n\n'), // the argument no longer closes here
    before.with(0, '\\twocolumn\n'), // and no longer opens
    [...before.slice(0, 4), '\\bar[\n', ...before.slice(4)],
  ]) {
    const next = new Map();
    assert.deepEqual(joinOpenBracketArguments(after, found, next), joinOpenBracketArguments(after));
    assert.deepEqual(joinOpenBracketArguments(after, next), joinOpenBracketArguments(after));
  }
});

test('the characters two sources share at their start and end are counted as a character loop counts them', () => {
  const loop = (a, b, limit, fromEnd) => {
    let n = 0;
    while (n < limit && (fromEnd ? a[a.length - 1 - n] === b[b.length - 1 - n] : a[n] === b[n])) n++;
    return n;
  };
  let seed = 7;
  const random = (below) => (seed = (seed * 1103515245 + 12345) % 2147483648) % below;
  const text = (length) => Array.from({ length }, () => 'ab\\{}%\n あ'[random(9)]).join('');
  for (let round = 0; round < 400; round++) {
    const base = text(random(300));
    const at = random(base.length + 1);
    const a = base.slice(0, at) + text(random(4)) + base.slice(at + random(3));
    const b = round % 5 ? base : text(random(300));
    for (const [x, y] of [[a, b], [b, a], [a, a]]) {
      const limit = Math.min(x.length, y.length);
      const start = sharedLength(x, y);
      assert.equal(start, loop(x, y, limit, false));
      assert.equal(sharedLength(x, y, limit - start, true), loop(x, y, limit - start, true));
    }
  }
  assert.equal(sharedLength('', 'abc'), 0);
  assert.equal(sharedLength('abc', 'abc'), 3);
  assert.equal(sharedLength('xabc', 'yabc', 4, true), 3);
});

test('a \\twocolumn[...] title block ships without a TeX error (tex64-internal #62)', opts, async () => {
  const doc = [
    '\\documentclass[twocolumn]{article}',
    '\\title{Two columns}\\author{Stress}',
    '\\begin{document}',
    '',
    '\\twocolumn[',
    '\\maketitle',
    '\\begin{abstract}',
    'An abstract that spans the full width above both columns MOVEMARK.',
    '\\end{abstract}',
    ']',
    '',
    '\\section{Intro}',
    'Body text in the first column.',
    '\\end{document}',
    '',
  ].join('\n');
  const work = path.join(WORK, 'twocolumn-title');
  rmSync(work, { recursive: true, force: true });
  const chain = new ShippingChain({ workDir: work, docDir: path.dirname(DOC) });
  try {
    await chain.open(doc);
    const t0 = Date.now();
    while ((!chain.info().baselineReady || !chain.info().done) && !chain.err && Date.now() - t0 < 120_000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(chain.info().baselineReady, true);
    const log = readFileSync(path.join(work, 'driver-ship.log'), 'utf8');
    assert.doesNotMatch(log, /^! /m, 'the root reads the whole bracket argument from one unit');
  } finally {
    await chain.close();
  }
});

test('four healthy structural rebaselines do not exhaust shipping recovery', opts, async () => {
  process.env.TDOM_SHIP = '1';
  const previousCanonicalIdle = process.env.TDOM_CANON_IDLE;
  const previousCanonicalCooldown = process.env.TDOM_CANON_COOLDOWN;
  // Production intentionally waits for a real typing pause before its next
  // authority compile. This test exercises four completed idle cycles, so
  // collapse only that wall-clock policy while preserving the same compile
  // and canonical-seeded ShippingChain route.
  process.env.TDOM_CANON_IDLE = '10';
  process.env.TDOM_CANON_COOLDOWN = '0';
  // Each '{}' edit must reach the chain at once; pacing (#72) would hold a
  // paintable keystroke until typing pauses.
  process.env.TDOM_SHIP_CATCHUP_MS = '0';
  const work = path.join(WORK, 'engine-rebaseline-recovery');
  rmSync(work, { recursive: true, force: true });
  const eng = new CheckpointEngine({ workDir: work, docDir: path.dirname(DOC) });
  const marker = 'renumbers these citations';
  try {
    const arrivals = [];
    eng.onShipWave = (info) => arrivals.push(info);
    await eng.open(source);

    const waitCurrentBaseline = async (revision, timeoutMs = 120_000) => {
      const t0 = Date.now();
      while (
        !(eng.shipRetry?.state === 'ready' &&
          eng.shipRetry.lastCertifiedSnapshot === eng.shipRetry.desiredSnapshot &&
          eng.srcRev === revision) &&
        Date.now() - t0 < timeoutMs
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(eng.srcRev, revision);
      assert.equal(eng.shipRetry?.state, 'ready', `baseline revision ${revision} certified`);
      assert.equal(eng.shipRetry?.consecutiveFailures, 0);
      assert.equal(eng.shipBootTries, 0);
    };

    await waitCurrentBaseline(eng.srcRev);
    let lastAttemptId = eng.shipRetry.nextAttemptId;
    for (let index = 0; index < 4; index++) {
      const at = eng.getSource().indexOf(marker);
      assert.ok(at > 0);
      await eng.edit(at, at, '{}'); // valid TeX, deliberately outside plain-replay admission
      const revision = eng.srcRev;
      await waitCurrentBaseline(revision);
      assert.ok(eng.shipRetry.nextAttemptId > lastAttemptId, 'a fresh rebaseline attempt ran');
      lastAttemptId = eng.shipRetry.nextAttemptId;
    }

    const at = eng.getSource().indexOf(marker);
    await eng.edit(at, at, 'X');
    const plainRevision = eng.srcRev;
    const t0 = Date.now();
    while (!arrivals.some((wave) => wave.srcRev === plainRevision) && Date.now() - t0 < 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const hit = arrivals.find((wave) => wave.srcRev === plainRevision);
    assert.ok(hit, 'plain prose still publishes after four structural rebaselines');
    assert.ok(hit.elapsedMs < 700, `native shipping wave stayed inside cutoff (${hit.elapsedMs}ms)`);
    assert.ok(hit.deadlineAt > hit.acceptedAt, 'complete deadline envelope survives manager fanout');
  } finally {
    delete process.env.TDOM_SHIP;
    if (previousCanonicalIdle === undefined) delete process.env.TDOM_CANON_IDLE;
    else process.env.TDOM_CANON_IDLE = previousCanonicalIdle;
    if (previousCanonicalCooldown === undefined) delete process.env.TDOM_CANON_COOLDOWN;
    else process.env.TDOM_CANON_COOLDOWN = previousCanonicalCooldown;
    delete process.env.TDOM_SHIP_CATCHUP_MS;
    await eng.close();
  }
});

test('a key the viewer will see through the chain is known before the resident has set its block', async () => {
  const { keySeenThroughChain } = await import('../engine/checkpoint/ship-pacing.js');
  const engine = {
    mode: 'structured', previewPolicy: 'structured', preHash: 'p', shipBootedFor: 'p', shipBooting: false, shipStale: false,
    canonicalPageCount: 4, pages: [1, 2, 3, 4], shipDependentUntil: 0, shipUnpaintedBlock: null,
    shipping: { err: null, info: () => ({ baselineReady: true }) },
  };
  // the resident paints this document's keys: nothing says the chain is needed
  assert.equal(keySeenThroughChain(engine, 'b7', null), false);
  // the last key in this block could not be painted from resident pages
  engine.shipUnpaintedBlock = 'b7';
  assert.equal(keySeenThroughChain(engine, 'b7', null), true);
  assert.equal(keySeenThroughChain(engine, 'b9', null), false);
  assert.equal(keySeenThroughChain(engine, null, null), false, 'an edit that is not one block changed in place');
  engine.shipUnpaintedBlock = null;
  // the viewer asked for exact pixels a moment ago, or the document is shown from exact paper
  engine.shipDependentUntil = Date.now() + 5000;
  assert.equal(keySeenThroughChain(engine, 'b9', null), true);
  engine.shipDependentUntil = 0;
  engine.previewPolicy = 'shipping-exact';
  assert.equal(keySeenThroughChain(engine, 'b9', null), true);
  // not with a file of the project changed beside it, and not without a certified chain
  assert.equal(keySeenThroughChain(engine, 'b9', { changed: ['child.tex'], removed: [], unknown: false }), false);
  engine.shipStale = true;
  assert.equal(keySeenThroughChain(engine, 'b9', null), false);
});

test('a held keystroke in the block the held one changed does not ask the chain to cut the source again', async () => {
  const { deferShipUpdate } = await import('../engine/checkpoint/ship-pacing.js');
  let asked = 0;
  const shipped = [];
  const engine = {
    srcRev: 1,
    shipDeferred: null,
    shipDeferTimer: null,
    shipping: { replayableFrom: () => { asked++; return answer; } },
  };
  let answer = true;
  const run = (text) => shipped.push(text);
  const key = (text, block) => {
    engine.srcRev++;
    deferShipUpdate(engine, text, null, run, block);
    clearTimeout(engine.shipDeferTimer);
  };
  try {
    key('a', 'b7'); // nothing held yet: nothing to ask
    assert.equal(asked, 0);
    assert.deepEqual({ text: engine.shipDeferred.text, block: engine.shipDeferred.block }, { text: 'a', block: 'b7' });
    key('ab', 'b7'); // the same block, the next revision
    key('abc', 'b7');
    assert.equal(asked, 0, 'typing on in one block never asks');
    assert.equal(engine.shipDeferred.text, 'abc');
    assert.equal(shipped.length, 0, 'and stays held');

    // another block: the chain is asked, and a source it cannot replay in one unit ships the held text first
    answer = false;
    key('abc+x', 'b9');
    assert.ok(asked > 0, 'asked');
    assert.deepEqual(shipped, ['abc', 'abc+x']);
    assert.equal(engine.shipDeferred, null);

    // an update that changed more than one block in place carries no block: asked
    shipped.length = 0;
    answer = true;
    key('p', 'b9');
    asked = 0;
    key('pq', null);
    assert.equal(asked, 1);
    key('pqr', 'b9'); // the held one carries no block
    assert.equal(asked, 2);
    // a revision between the two that this function never saw: asked
    key('pqrs', 'b9');
    assert.equal(asked, 2);
    engine.srcRev++; // (an update that neither held nor shipped)
    key('pqrst', 'b9');
    assert.equal(asked, 3);
    assert.equal(shipped.length, 0);
  } finally {
    clearTimeout(engine.shipDeferTimer);
  }
});
