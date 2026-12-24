import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { documentBounds, segmentBody } from '../engine/segmenter.js';
import { expandIncludes } from '../engine/checkpoint/include-expander.js';
import { shippingInputState } from '../engine/checkpoint/shipping-manager.js';
import { ShippingChain } from '../engine/checkpoint/shipping.js';

const source = String.raw`\documentclass{book}
\usepackage{subfiles}
\begin{document}
\subfile{parts/first}
\subfile{parts/second}
\end{document}
`;
const chapter = (body) => String.raw`\documentclass[../main.tex]{subfiles}
\begin{document}
${body}
\end{document}
`;

function replay(t, root, first, before, after) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-subfile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const docDir = path.join(dir, 'project');
  const overlayDir = path.join(dir, 'overlay');
  const workDir = path.join(dir, 'work');
  const child = 'parts/second.tex';
  for (const folder of [docDir, overlayDir]) mkdirSync(path.join(folder, 'parts'), { recursive: true });
  writeFileSync(path.join(docDir, 'main.tex'), root);
  writeFileSync(path.join(docDir, 'parts/first.tex'), chapter(first));
  writeFileSync(path.join(docDir, child), before);
  const { body } = documentBounds(root);
  const state = (srcRev, changes) => {
    const trace = [];
    const engine = { docDir, overlayDir, workDir, file: 'main.tex', srcRev, store: { get: () => root },
      includes: new Map(), shippingIncludeTrace: trace };
    expandIncludes(segmentBody(root.slice(body.start, body.end), body.start), 0, {
      ...engine, source: root, includeTrace: trace, watchInclude: () => {}, diagnostics: [],
    });
    return shippingInputState(engine, changes);
  };
  const chain = new ShippingChain({ workDir, docDir, overlayDir });
  t.after(() => { clearTimeout(chain.waveDeadlineTimer); clearTimeout(chain.sweepTimer); });
  chain.source = root;
  chain.inputState = state(1, null);
  chain.baselinePages = 2;
  for (const page of [1, 2]) {
    chain.ships.push({ page, nline: page, gen: 0 });
    chain.checkpoints.set(page, { alive: true, gen: 0, send() {} });
  }
  writeFileSync(path.join(overlayDir, child), after);
  const result = chain.resume(root, state(2, { changed: [child] }));
  if (result.mode === 'resumed') assert.equal(readFileSync(path.join(chain.inputMirrorDir, child), 'utf8'), after);
  return result;
}

const before = chapter('The tide rose.');
const after = chapter('The tide rose slowly.');

test('a direct subfile edit replays the whole chapter from before its group', (t) => {
  assert.deepEqual(replay(t, source, 'A quiet shore.\\clearpage', before, after),
    { mode: 'resumed', fromPage: 2, firstChanged: 2 });
});

test('a subfile read earlier through an unresolved name has no proven start', (t) => {
  assert.deepEqual(replay(t, source, String.raw`\subfile{\other}`, before, after),
    { mode: 'reboot-needed', reason: 'dependency-reboot-required' });
});

test('changing a subfile preamble is not a body replay', (t) => {
  assert.deepEqual(replay(t, source, '', before, before.replace('main', 'other')),
    { mode: 'reboot-needed', reason: 'dependency-reboot-required' });
});

test('a nested subfile edit cannot assume the import path of the root', (t) => {
  const root = source.replace('\\subfile{parts/second}', '');
  assert.deepEqual(replay(t, root, '\\subfile{second}', before, after),
    { mode: 'reboot-needed', reason: 'dependency-reboot-required' });
});

test('an earlier import can name the edited chapter relative to another directory', (t) => {
  assert.deepEqual(replay(t, source, String.raw`\subimport{./}{second}`, before, after),
    { mode: 'reboot-needed', reason: 'dependency-reboot-required' });
});

test('the root and its feeder leave the resident grid room under memory pressure', async () => {
  const { sharedCheckpointBudget } = await import('../engine/checkpoint/checkpoint-retirement.js');
  const checkpoints = new Map([[0, {}], [1, {}], [2, {}]]);
  const budget = sharedCheckpointBudget({
    maxCheckpoints: 3, checkpoints, currentJob: {}, shippingEnabled: true, shippingRootOnly: true,
  });
  assert.equal(budget.residentLimit, 3);
  assert.equal(budget.shippingLimit, 1);
});

test('a chapter window with room for three checkpoints ships from the root alone', async (t) => {
  const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
  const { totalmem } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const { setTimeout: sleep } = await import('node:timers/promises');
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-subfile-window-'));
  const docDir = path.join(dir, 'book');
  const overlayDir = path.join(dir, 'overlay');
  const file = 'parts/second.tex';
  const first = 'parts/first.tex';
  const body = 'Clouds gathered.\\clearpage\n\nThe tide rose.';
  for (const folder of [docDir, overlayDir]) mkdirSync(path.join(folder, 'parts'), { recursive: true });
  writeFileSync(path.join(docDir, 'main.tex'), source);
  writeFileSync(path.join(docDir, first), chapter('Omitted from this window.'));
  writeFileSync(path.join(overlayDir, first), chapter(''));
  writeFileSync(path.join(docDir, file), chapter(body));
  const settings = { TDOM_SHIP: '1', TDOM_SHIP_PRIVATE_PDF: '1', TDOM_CHECKPOINT_MEMORY_FRACTION: '0.25' };
  const prior = new Map(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  const engine = new CheckpointEngine({ workDir: path.join(dir, 'work'), docDir, overlayDir });
  t.after(async () => {
    await engine.close();
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  // The heavy fonts are immaterial. Report a live heap that fits three
  // times in the quarter of memory allowed to the resident grid.
  const floor = Math.floor(totalmem() / 4 / 3 / 1024);
  Object.defineProperty(engine, 'confirmedLiveHeapKb', { get: () => floor, set() {} });
  const waves = [];
  engine.onShipWave = wave => waves.push(wave);
  const until = async (ready) => {
    const end = Date.now() + 60_000;
    while (!ready() && Date.now() < end && !engine.shipping.err) await sleep(50);
    assert.ok(ready(), JSON.stringify(engine.shipping.info()));
  };
  await engine.open(source);
  await until(() => engine.canonical.last?.rev === engine.srcRev);
  assert.ok(engine.shipBootTimer || engine.shipBooting || engine.shipRetry.lastOutcome !== 'document-reset');
  await until(() => engine.shipping.info().baselineReady);
  assert.deepEqual(engine.shipping.info().checkpointPages, [0]);
  assert.equal(waves.length, 0);
  writeFileSync(path.join(overlayDir, file), chapter(body.replace('rose', 'rose slowly')));
  await engine.edit(0, 0, '', 'main.tex', { changed: [file] });
  await until(() => waves.some(w => w.srcRev === engine.srcRev) && engine.canonical.last?.rev === engine.srcRev);
  assert.deepEqual(engine.shipping.info().checkpointPages, [0]);
  const shipped = engine.shipping.info().completePdf;
  const pixels = pdf => execFileSync('pdftoppm', ['-r', '72', '-gray', pdf], { maxBuffer: 4 * 1024 * 1024 });
  assert.match(execFileSync('pdftotext', [shipped, '-'], { encoding: 'utf8' }), /rose slowly/);
  assert.ok(pixels(shipped).equals(pixels(engine.canonical.last.pdf)));
});

test('only a paintable change in one file can wait for the end of the burst', async () => {
  const { residentPaintable } = await import('../engine/checkpoint/ship-pacing.js');
  const engine = {
    mode: 'structured', previewPolicy: 'structured', canonicalPageCount: 1,
    shipping: { rootOnly: true, info: () => ({ baselineReady: true }) },
  };
  const canWait = (changes, commands = []) => residentPaintable(engine, [{}],
    [{ type: 'replace-page', displayList: { commands } }], changes);
  const edit = { changed: ['chapter.tex'] };
  assert.equal(canWait(edit), true);
  assert.equal(canWait(edit, [{ op: 'pending-exact' }]), false);
  assert.equal(canWait({ ...edit, unknown: true }), false);
  assert.equal(canWait({ ...edit, removed: ['other.tex'] }), false);
  assert.equal(canWait({ changed: ['chapter.tex', 'other.tex'] }), false);
  engine.shipping.rootOnly = false;
  assert.equal(canWait(edit), false);
});

test('an immediate chapter replay copies inputs after the response and only for its own revision', async () => {
  const { immediateShipUpdate, flushDeferredShipUpdate } = await import('../engine/checkpoint/ship-pacing.js');
  const engine = { srcRev: 1, shipping: { rootOnly: true, info: () => ({ baselineReady: true }) } };
  const edit = { changed: ['chapter.tex'] };
  const calls = [];
  const run = (text, changes) => calls.push([text, changes]);
  immediateShipUpdate(engine, source, edit, run);
  assert.deepEqual(calls, []);
  engine.srcRev++;
  assert.equal(flushDeferredShipUpdate(engine, run), false);
  immediateShipUpdate(engine, source, edit, run);
  engine.updating = true;
  assert.equal(flushDeferredShipUpdate(engine, run), false);
  engine.updating = false;
  immediateShipUpdate(engine, source, edit, run);
  assert.equal(flushDeferredShipUpdate(engine, run), true);
  assert.deepEqual(calls, [[source, edit]]);
});

// A chapter opened as the document names its book by ../ from its own folder,
// where TeX, running in the engine's work folder, does not look.
test('a chapter opened on its own names its book from the project', async (t) => {
  const { preambleFromFolder, bookOfChapter } = await import('../engine/checkpoint/subfile.js');
  const { projectPackageText } = await import('../engine/checkpoint/rescue-classifier.js');
  const docDir = mkdtempSync(path.join(tmpdir(), 'tdom-chapter-alone-'));
  t.after(() => rmSync(docDir, { recursive: true, force: true }));
  const sourceDir = path.join(docDir, 'parts');
  mkdirSync(sourceDir);
  const book = '\\documentclass{book}\n\\newtcolorbox{note}{breakable}\n\\begin{document}\n\\newcommand\\inbody{}\n\\end{document}\n';
  writeFileSync(path.join(docDir, 'main.tex'), book);
  writeFileSync(path.join(docDir, 'macros.tex'), '%');
  const at = { docDir, sourceDir };
  const head = (text) => text.slice(0, documentBounds(text).preamble.end);
  const run = (text, where = at) => preambleFromFolder(head(text), text, where);

  const one = '% note\n' + chapter('One.');
  assert.equal(bookOfChapter(head(one), at), path.join(docDir, 'main.tex'));
  assert.match(run(one), /^% note\n\\documentclass\[main\]\{subfiles\}\\makeatletter\\edef\\input@path\{\{parts\/\}\\input@path\}\\AtBeginDocument\{.*\\Ginput@path\}\}\}\\makeatother $/m);
  assert.equal(run(one).split('\n').length, head(one).split('\n').length, 'the lines stay');
  assert.equal(run(one, { docDir, sourceDir: docDir }), head(one), 'a document at the top is left alone');
  // The packages and boxes the book declares are the chapter's, not its body.
  const declared = projectPackageText(head(one), at);
  assert.match(declared, /newtcolorbox\{note\}/);
  assert.doesNotMatch(declared, /inbody/);

  writeFileSync(path.join(sourceDir, 'main.tex'), 'another');
  assert.match(run(one), /\\documentclass\[parts\/\.\.\/main\.tex\]\{subfiles\}/, 'not the file of that name beside the chapter');

  const plain = (name) => `\\documentclass{article}\n\\begin{document}\n\\input{${name}}\n\\end{document}\n`;
  assert.match(run(plain('../macros')), /^\\makeatletter\\edef\\input@path\{\{parts\/\}\}\\AtBeginDocument\{.*\}\\makeatother \\documentclass\{article\}/);
  for (const name of ['macros', '../gone', './macros']) assert.equal(run(plain(name)), head(plain(name)), name);
});
