// Every limit that memory decides is decided by the memory that is free at
// that moment, never by how much the machine has (available-memory.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { availableMemoryOrLast, freeOrLast, readAvailableMemory, readAvailableMemoryWithin } from '../engine/checkpoint/available-memory.js';
import { aheadKeepMs } from '../engine/checkpoint/canonical.js';
import { argumentLimit, primeOpeningFonts } from '../engine/checkpoint/reopen-fonts.js';
import { previewBudget } from '../engine/reopen-preview.js';
import { ReopenSession } from '../engine/reopen-session.js';
import { TOOL } from '../engine/checkpoint/reopen-record.js';

const GiB = 2 ** 30;
const here = path.dirname(fileURLToPath(import.meta.url));

test('no limit is read off the memory the machine has', () => {
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (
    entry.isDirectory() ? walk(path.join(dir, entry.name)) : /\.(js|cjs|mjs|lua)$/.test(entry.name) ? [path.join(dir, entry.name)] : []));
  const root = path.join(here, '..');
  const files = [...walk(path.join(root, 'engine')), ...walk(path.join(root, 'host')), path.join(root, 'server.js')];
  assert.ok(files.length > 100);
  const found = files.filter((file) => /\btotalmem\b|hw\.memsize|memorystatus_level\s*['"`]/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(found.map((file) => path.relative(root, file)), []);
});

test('the system says how much memory is free; where it does not, a decision of the moment takes what it last said', async () => {
  const said = await readAvailableMemory();
  if (process.platform === 'darwin' || process.platform === 'linux') {
    assert.ok(said > 0 && said <= totalmem(), String(said));
    assert.equal(freeOrLast(null), said, 'the last answer stands in for one that did not come');
    assert.equal(await availableMemoryOrLast(async () => null), said);
    assert.equal(await availableMemoryOrLast(() => { throw new Error('no answer'); }), said);
  }
  // (before the system has ever said: a gigabyte. A module of its own has heard nothing yet.)
  const unheard = await import('../engine/checkpoint/available-memory.js?unheard');
  assert.equal(unheard.freeOrLast(undefined), GiB);
  assert.equal(await unheard.availableMemoryOrLast(async () => null), GiB);
  assert.equal(await availableMemoryOrLast(async () => 123), 123);
  assert.equal(await availableMemoryOrLast(() => 0), 0, 'nothing free is an answer');
  // an answer that is long in coming is not waited for
  const began = Date.now();
  let late;
  const slow = () => new Promise((resolve) => { late = setTimeout(resolve, 5000, 7); });
  assert.equal(await availableMemoryOrLast(slow, 20), freeOrLast(null));
  clearTimeout(late);
  assert.ok(Date.now() - began < 2000);
  assert.equal(await availableMemoryOrLast(async () => 9, 20), 9);
  for (const value of [NaN, -1, '5', Infinity]) assert.equal(freeOrLast(value), freeOrLast(null), String(value));
  assert.equal(freeOrLast(5), 5);
});

test('what is held to for a long time takes no answer of another time: none in time is none', async () => {
  assert.equal(await readAvailableMemoryWithin(50, async () => 3 * GiB), 3 * GiB);
  assert.equal(await readAvailableMemoryWithin(50, () => 0), 0);
  for (const answer of [null, undefined, NaN, -1, '5', Infinity]) {
    assert.equal(await readAvailableMemoryWithin(50, async () => answer), null, String(answer));
  }
  assert.equal(await readAvailableMemoryWithin(50, () => { throw new Error('no answer'); }), null);
  const began = Date.now();
  let late;
  assert.equal(await readAvailableMemoryWithin(20, () => new Promise((resolve) => { late = setTimeout(resolve, 5000, 7 * GiB); })), null);
  clearTimeout(late);
  assert.ok(Date.now() - began < 2000);
  if (process.platform === 'darwin' || process.platform === 'linux') assert.ok(await readAvailableMemoryWithin(5000) > 0);
});

test('an open is given its share of the memory free as it opens, and hands it to what it reads', async () => {
  const source = 'a\n\nb';
  const saved = { env: { tool: TOOL }, files: [{ text: source }], paper: { pdf: 'kept' }, pdf: { sha256: 'kept' }, synctex: {}, dir: '/k', jobs: [{}] };
  const open = async (free) => {
    const seen = {};
    const session = new ReopenSession({ stream: 'demo', epoch: 2, rev: 1, base: source, publish() {}, ...(free === undefined ? {} : { free }),
      read: async (...args) => { seen.read = args[4]; return saved; },
      load: async (...args) => { seen.load = args[6]; return { source, papers: [{ w: 1, h: 1 }], close() {}, patchesFor: async () => [] }; } });
    try {
      await session.receive({ stream: 'demo', seq: 0, source, proof: { pdf: 'kept' } });
      return { ...seen, free: session.free, budget: session.budget, surface: session.surface()?.budget };
    } finally { session.abort(); }
  };
  for (const free of [GiB / 2, 2 * GiB, 6 * GiB]) {
    const budget = previewBudget(free);
    assert.deepEqual(await open(free), { read: free, load: budget, free, budget, surface: budget }, String(free));
  }
  assert.equal(previewBudget(6 * GiB), 3 * previewBudget(2 * GiB));
  // nobody said how much: what the system last said, a gigabyte before it has
  const unsaid = await open();
  assert.equal(unsaid.free, freeOrLast(null));
  assert.equal(unsaid.budget, previewBudget(freeOrLast(null)));
  // a text longer than its part of the budget is not taken in
  const small = new ReopenSession({ stream: 'demo', epoch: 2, rev: 1, base: 'x', publish() {}, free: 32 * 8 * 64, read: async () => null });
  try {
    assert.equal(small.budget, 512);
    assert.equal(small.expand('y'.repeat(32)), 'y'.repeat(32));
    assert.equal(small.expand('y'.repeat(33)), null);
  } finally { small.abort(); }
});

test('the fonts of an open are looked up in one argument list, shorter with little free', () => {
  assert.equal(argumentLimit(16 * GiB), 24000);
  assert.equal(argumentLimit(1.5 * GiB), 24000);
  assert.equal(argumentLimit(GiB), 16384);
  assert.equal(argumentLimit(GiB / 4), 4096);
  assert.equal(argumentLimit(0), 0);
  assert.equal(argumentLimit(null), argumentLimit(freeOrLast(null)));
  const lookups = (limit) => {
    const calls = [];
    const fonts = [{ name: 'cmr10' }, { name: 'cmsy7' }, { name: 'cmmi10' }];
    primeOpeningFonts(fonts, new Map(), (name) => ({ pfb: `${name}.pfb` }), (...files) => { calls.push(files.length); }, limit);
    return calls;
  };
  assert.equal(lookups(argumentLimit(GiB)).length, 1);
  assert.equal(lookups(argumentLimit(2 ** 20)).length, 0, 'with 1 MB free the list is too long: each font is looked up on its own');
});

test('a preamble read for the next edit waits longer with more free, between twenty seconds and four minutes', () => {
  assert.equal(aheadKeepMs(2 * GiB), 60_000);
  assert.equal(aheadKeepMs(4 * GiB), 120_000);
  assert.equal(aheadKeepMs(GiB), 30_000);
  assert.equal(aheadKeepMs(GiB / 2), 20_000);
  assert.equal(aheadKeepMs(0), 20_000);
  assert.equal(aheadKeepMs(64 * GiB), 240_000);
  // (held for minutes: where the system does not say how much is free then, the least)
  for (const unsaid of [null, undefined, NaN, -1]) assert.equal(aheadKeepMs(unsaid), 20_000, String(unsaid));
});

const tex = spawnSync('which', ['lualatex'], { encoding: 'utf8' }).stdout?.trim();
const real = tex && process.platform !== 'win32' ? {} : { skip: 'lualatex not installed' };
const doc = (size, text) => `\\documentclass[${size}]{article}\n\\begin{document}\n${text}\n\\end{document}\n`;

test('a root is given the memory free once the root it replaces has ended; while its document stays open only more is taken', real, async (t) => {
  const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-memory-free-'));
  const engine = new CheckpointEngine({ workDir: path.join(dir, 'work'), docDir: dir });
  t.after(async () => {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const asked = [];
  let free = 5 * GiB, replaced = null;
  const read = () => {
    asked.push({ boots: engine.rootBoots, ended: replaced ? replaced.exitCode != null || replaced.signalCode != null : null });
    return free;
  };
  engine.memoryRead = read;
  const pages = Array.from({ length: 6 }, (_, i) => `Page ${i + 1}.`).join('\n\n\\newpage\n\n');
  const settled = async () => {
    for (const end = Date.now() + 60_000; engine.canonical.last?.rev !== engine.srcRev || !(engine.confirmedLiveHeapKb > 0);) {
      assert.ok(Date.now() < end, 'the compile never came');
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
  };
  const another = async (name) => {
    mkdirSync(path.join(dir, name));
    assert.equal(await engine.setDocumentContext({ docDir: path.join(dir, name) }), true);
    assert.equal(engine.memoryFree, null, 'another document asks again');
  };
  assert.equal(engine.memoryFree, null, 'nothing before a root');
  await engine.open(doc('10pt', pages));
  assert.equal(engine.memoryFree, 5 * GiB);
  assert.deepEqual(asked[0], { boots: 1, ended: null }, 'asked as the root was started');
  // (what is free carries the grid the document asks for)
  await settled();
  assert.ok(engine.maxCheckpoints > 3, `${engine.maxCheckpoints} checkpoints with 5 GB free`);
  // its preamble changes: the root is started again, and asks once the one it
  // replaces has ended. Less is free then (the document's own compile and chain
  // still stand): what it had is kept.
  replaced = engine.root;
  assert.ok(replaced?.pid);
  free = 2 ** 20;
  await engine.open(doc('12pt', pages));
  assert.notEqual(engine.root, replaced);
  assert.deepEqual(asked.find((entry) => entry.boots === 2), { boots: 2, ended: true }, 'asked once the root it replaces had ended');
  assert.equal(engine.memoryFree, 5 * GiB, 'the same document keeps what it had');
  await settled();
  assert.ok(engine.maxCheckpoints > 3);
  // more is free as it starts again: that is taken
  free = 6 * GiB;
  await engine.open(doc('11pt', pages));
  assert.equal(engine.memoryFree, 6 * GiB);
  // no answer as it starts again: what it had
  engine.memoryRead = () => null;
  await engine.open(doc('10pt', pages));
  assert.equal(engine.memoryFree, 6 * GiB);
  // another document, with as much free: it is not held to what the one
  // before it weighed while nothing has been read for it yet
  await settled();
  await another('plenty');
  assert.equal(engine.confirmedLiveHeapKb, 0, 'the weight of the document before is not this one\'s');
  engine.memoryRead = read;
  free = 5 * GiB;
  await engine.open(doc('12pt', pages));
  assert.equal(engine.memoryFree, 5 * GiB);
  assert.ok(engine.maxCheckpoints > 3, `${engine.maxCheckpoints} checkpoints as another document opens with 5 GB free`);
  // another document starts from what is free then, though it is less
  await another('second');
  engine.memoryRead = read;
  free = 2 ** 20;
  await engine.open(doc('12pt', pages));
  assert.equal(engine.memoryFree, 2 ** 20);
  // (with a megabyte free the same pages keep the least grid)
  await settled();
  assert.equal(engine.maxCheckpoints, 3);
  // the system gives no answer as another document's root starts, or none in time: the least until it does
  await another('third');
  engine.memoryRead = () => null;
  await engine.open(doc('11pt', 'Three.'));
  assert.equal(engine.memoryFree, null);
  await another('fourth');
  let late = null;
  engine.memoryRead = () => new Promise((resolve) => { late = setTimeout(resolve, 20_000, 64 * GiB); });
  await engine.open(doc('10pt', 'Four.'));
  clearTimeout(late);
  assert.equal(engine.memoryFree, null, 'an answer that does not come is not waited for beyond two seconds');
  // (a compile that ends asks too, and one question is out at a time)
  const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const asking = [];
  const ask = async (done) => {
    for (const end = Date.now() + 10_000; !done() && Date.now() < end; await pause(5)) asking.push(engine.raiseMemoryFree());
    assert.ok(done());
  };
  engine.memoryRead = () => 2 * GiB;
  await ask(() => engine.memoryFree === 2 * GiB);
  engine.memoryRead = () => GiB;
  await Promise.all(asking);
  await engine.raiseMemoryFree();
  assert.equal(engine.memoryFree, 2 * GiB, 'less is not taken');
  // a reading that comes back for a root no longer there is not taken
  let release = null;
  engine.memoryRead = () => new Promise((resolve) => { release = () => resolve(64 * GiB); });
  await ask(() => release);
  engine.rootBoots += 1;
  release();
  await Promise.all(asking);
  assert.equal(engine.memoryFree, 2 * GiB);
});

test('a chain that what was free did not allow is started when more is free', real, async (t) => {
  const settings = { TDOM_SHIP: '1', TDOM_SHIP_PRIVATE_PDF: '1' };
  const before = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  Object.assign(process.env, settings);
  const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-memory-chain-'));
  const engine = new CheckpointEngine({ workDir: path.join(dir, 'work'), docDir: dir });
  t.after(async () => {
    await engine.close();
    for (const [name, value] of Object.entries(before)) value === undefined ? delete process.env[name] : process.env[name] = value;
    rmSync(dir, { recursive: true, force: true });
  });
  const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const until = async (done, what) => {
    for (const end = Date.now() + 90_000; !done(); await pause(50)) assert.ok(Date.now() < end, what);
  };
  const started = () => engine.shipBootTimer != null || !!engine.shipBooting || engine.shipBootedFor !== null;
  // not one copy of the document fits in what is free: its grid is the least, and no chain is started
  engine.memoryRead = () => 2 ** 20;
  const pages = Array.from({ length: 6 }, (_, i) => `Page ${i + 1}.`).join('\n\n\\newpage\n\n');
  await engine.open(doc('10pt', pages));
  await until(() => engine.canonical.last?.rev === engine.srcRev && engine.confirmedLiveHeapKb > 0, 'the compile never came');
  await pause(1500);
  assert.equal(engine.memoryFree, 2 ** 20);
  assert.equal(engine.maxCheckpoints, 3);
  assert.equal(started(), false, 'no chain with a megabyte free');
  assert.equal(engine.shipping.info().baselineReady, false);
  // more is free: the chain the compile asked for is started without another edit
  engine.memoryRead = () => 8 * GiB;
  await engine.raiseMemoryFree();
  assert.equal(engine.memoryFree, 8 * GiB);
  assert.equal(started(), true, 'the chain is started');
  await until(() => engine.shipping?.info?.().baselineReady === true, 'the chain never stood');
  // a chain that stands is not started again by more being free, though by
  // the number held it would not be allowed (its document came to weigh more
  // than was free): it keeps its shape until it is started again
  await until(() => !engine.shipBooting && engine.shipBootTimer == null && engine.shipBootedFor !== null, 'the chain never settled');
  const standing = engine.shipping;
  engine.memoryFree = 2 ** 20;
  engine.memoryRead = () => 9 * GiB;
  await engine.raiseMemoryFree();
  assert.equal(engine.memoryFree, 9 * GiB);
  assert.equal(engine.shipBootTimer, null, 'no start is queued for a chain that stands');
  assert.equal(engine.shipBooting, false);
  assert.equal(engine.shipping, standing);
});
