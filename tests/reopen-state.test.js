import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, symlink, mkdir, readdir, utimes, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { restoredInkFits } from '../engine/checkpoint/reopen-paragraph.js';
import { decodeState, digest, keepState, readKept, stateHome, stateSlot } from '../engine/checkpoint/reopen-state.js';
import { ReopenRecord, jobBodyOf, reopenSnapshot, TOOL } from '../engine/checkpoint/reopen-record.js';
import { ReopenReplay, recordedBody, replayAhead, restoredJobs } from '../engine/checkpoint/reopen-run.js';
import { ReopenKeeper } from '../engine/reopen-keep.js';
import { changedLines } from '../engine/reopen-preview.js';
import { ReopenSession } from '../engine/reopen-session.js';
import { handlePeerMessage } from '../engine/checkpoint/peer-message.js';
import { fulfillWaiter } from '../engine/checkpoint/waiters.js';

const source = '\\begin{document}\n\nHello \\ref{fig:a}.\n\n\\end{document}';

async function fixture(t) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'kept-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project'), work = path.join(base, 'work');
  await mkdir(root);
  await mkdir(work);
  const file = path.join(root, 'sample.tex');
  await writeFile(file, source);
  await writeFile(path.join(root, 'style.sty'), 'test');
  const pdf = path.join(work, 'canon-1.pdf'), synctex = path.join(work, 'canon-1.synctex.gz');
  await writeFile(pdf, 'pdf');
  await writeFile(synctex, 'trace');
  const { size, mtimeMs } = await (await import('node:fs/promises')).stat(path.join(root, 'style.sty'));
  const record = {
    file, files: [{ path: 'sample.tex', text: source }], env: { tool: TOOL, backend: null },
    jobs: [{ job: digest('x'), raw: 'x' }],
    inputs: [['style.sty', digest('test'), size, mtimeMs]],
    paper: { pdf: digest('pdf'), synctex: digest('trace'), pages: 1, sync: { cwd: work, file: path.join(work, 'canon.tex') } },
  };
  return { root, work, file, record, paper: { pdf, synctex }, read: () => readKept(work, root, file, new AbortController().signal) };
}

test('a kept record is read back with its paper; a changed input or a moved document gives none', async t => {
  const f = await fixture(t);
  assert.equal(await f.read(), null);
  const dir = await keepState(f.work, f.record, f.paper);
  const saved = await f.read();
  assert.equal(saved.files[0].text, source);
  assert.equal(saved.pdf.filePath, path.join(dir, 'paper.pdf'));
  assert.equal(await readFile(saved.pdf.filePath, 'utf8'), 'pdf');
  assert.equal(saved.pdf.sha256, digest('pdf'));
  assert.equal(await readFile(saved.synctex.filePath, 'utf8'), 'trace');
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'paper.json'), 'utf8')).source, digest(source));
  // the document's own text may have been typed into since: that is what the session shows
  await writeFile(f.file, source.replace('Hello', 'Hello there'));
  assert.ok(await f.read());
  // same size, another time: the bytes decide
  await writeFile(path.join(f.root, 'style.sty'), 'tess');
  assert.equal(await f.read(), null);
  await writeFile(path.join(f.root, 'style.sty'), 'test');
  assert.ok(await f.read(), 'the recorded bytes under a new time');
  await writeFile(path.join(f.root, 'style.sty'), 'longer');
  assert.equal(await f.read(), null);
  await writeFile(path.join(f.root, 'style.sty'), 'test');
  await keepState(f.work, { ...f.record, file: path.join(f.root, 'other.tex') }, f.paper);
  await writeFile(path.join(f.root, 'other.tex'), source);
  assert.ok(await f.read(), 'another root file has a place of its own');
  assert.equal((await readKept(f.work, f.root, path.join(f.root, 'other.tex')))?.file, path.join(f.root, 'other.tex'));
});

test('a save replaces the last one whole, and leaves nothing half written', async t => {
  const f = await fixture(t);
  await keepState(f.work, f.record, f.paper);
  await writeFile(f.paper.pdf, 'pdf2');
  await keepState(f.work, { ...f.record, paper: { ...f.record.paper, pdf: digest('pdf2') } }, f.paper);
  const saved = await f.read();
  assert.equal(saved.pdf.sha256, digest('pdf2'));
  assert.equal(await readFile(saved.pdf.filePath, 'utf8'), 'pdf2');
  assert.deepEqual(await readdir(await stateHome(f.work)), [stateSlot(f.file)]);
  // a save that was interrupted long ago goes with the next one
  const stale = path.join(await stateHome(f.work), stateSlot(f.file) + '.00000000-0000-4000-8000-000000000000.new');
  await mkdir(stale);
  await utimes(stale, new Date(Date.now() - 3600000), new Date(Date.now() - 3600000));
  await keepState(f.work, f.record, f.paper);
  assert.deepEqual(await readdir(await stateHome(f.work)), [stateSlot(f.file)]);
});

test('a kept record may take a part of what is free when it is kept or read', async t => {
  const f = await fixture(t);
  const dir = await keepState(f.work, f.record, f.paper, 2 ** 30);
  const bytes = await readFile(path.join(dir, 'state.bin'));
  // (a 256th of what is free: the record fits in 1 GB, not in 64 times its own size)
  const tight = bytes.length * 255, roomy = bytes.length * 257;
  assert.equal(await decodeState(bytes, tight), null);
  assert.equal((await decodeState(bytes, roomy)).schema, 2);
  await assert.rejects(keepState(f.work, f.record, f.paper, tight), /state budget/);
  assert.equal(await readKept(f.work, f.root, f.file, new AbortController().signal, tight), null);
  assert.equal((await readKept(f.work, f.root, f.file, new AbortController().signal, roomy))?.files[0].text, source);
  // (nobody says how much: what the system last said, a gigabyte before it has)
  assert.equal((await f.read())?.files[0].text, source);
});

test('a record of another format, or bytes that are not one, are not read', async t => {
  const f = await fixture(t);
  const dir = await keepState(f.work, f.record, f.paper);
  const bytes = await readFile(path.join(dir, 'state.bin'));
  assert.equal((await decodeState(bytes)).schema, 2);
  assert.equal(await decodeState(gzipSync(JSON.stringify({ schema: 1 }))), null);
  await writeFile(path.join(dir, 'state.bin'), 'not a record');
  assert.equal(await f.read(), null);
});

test('a redirected state directory is never followed', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  await symlink(f.root, path.join(f.work, 'reopen-state'));
  await assert.rejects(keepState(f.work, f.record, f.paper));
  assert.equal(await f.read(), null);
});

test('the record holds each block\'s last body, up to the first block it has none for', () => {
  const record = new ReopenRecord();
  const text = ['one', 'two \\textbf{b}', 'three', 'four'];
  const blocks = text.map((t, i) => ({ id: 'b' + i, text: t, start: i * 20, end: i * 20 + t.length }));
  const send = (block, prelude, body = jobBodyOf(prelude, block.text)) => record.note(block, block.text, prelude, '', Buffer.from(body));
  send(blocks[0], '');
  send(blocks[1], '\\relax ');
  send(blocks[1], '\\def\\x{1}');
  // (the continuation of a block typeset elsewhere has no text of its own)
  record.note(blocks[2], null, '', '', Buffer.from('\\setcounter{page}{3}'));
  const entries = record.entries(blocks, () => 0);
  assert.equal(entries.length, 3, 'nothing was sent for the fourth');
  assert.deepEqual(entries[0], { job: digest('one'), file: 0, start: 0, end: 3, source: digest('one'), pre: '' });
  assert.equal(entries[1].pre, '\\def\\x{1}', 'the last body sent');
  assert.equal(entries[1].job, digest(jobBodyOf('\\def\\x{1}', text[1])));
  assert.deepEqual(entries[2], { job: digest('\\setcounter{page}{3}'), raw: '\\setcounter{page}{3}' });
  // a block typed into since its body was sent ends the record there
  blocks[1].text = 'two!';
  assert.equal(record.entries(blocks, () => 0).length, 1);
  // and a text that is not a range of a file is replayed, never edited
  assert.deepEqual(record.entries(blocks.slice(0, 1), () => -1), [{ job: digest('one'), raw: 'one' }]);
});

test('a snapshot is taken only of a settled engine whose paper is this revision\'s', () => {
  const record = new ReopenRecord();
  const block = { id: 'b1', text: 'Hello \\ref{fig:a}.', start: 18, end: 36, galley: { backend: { engine: 'luahbtex' } } };
  record.note(block, block.text, '', '', Buffer.from(jobBodyOf('', block.text)));
  const paper = { id: 4, rev: 7, pdf: '/w/canon-4.pdf', synctex: '/w/canon-4.synctex.gz', pdfHash: 'p', synctexHash: 's',
    pageCount: 1, rootDigest: digest(source), inputManifest: new Map() };
  const engine = { reopenRecord: record, mode: 'structured', previewPolicy: 'structured', blocks: [block], srcRev: 7,
    file: 'tests/reopen-state.test.js', docDir: process.cwd(), includes: new Map(), getSource: () => source,
    canonical: { last: paper, workDir: '/w', sourceMatches: () => true } };
  const taken = reopenSnapshot(engine, false);
  assert.equal(taken.record.jobs.length, 1);
  assert.equal(taken.record.env.tool, TOOL);
  assert.deepEqual(taken.record.env.backend, { engine: 'luahbtex' });
  assert.deepEqual(taken.paper, { pdf: '/w/canon-4.pdf', synctex: '/w/canon-4.synctex.gz' });
  assert.equal(taken.record.paper.sync.file, path.join('/w', 'canon.tex'));
  assert.equal(reopenSnapshot(engine, true), null, 'work is owed');
  assert.equal(reopenSnapshot({ ...engine, opening: {} }, false), null);
  assert.equal(reopenSnapshot({ ...engine, srcRev: 8 }, false), null, 'the paper is of an older text');
  assert.equal(reopenSnapshot({ ...engine, canonical: { ...engine.canonical, pendingJob: {} } }, false), null);
  assert.equal(reopenSnapshot({ ...engine, canonical: { ...engine.canonical, sourceMatches: () => false } }, false), null);
  assert.equal(reopenSnapshot({ ...engine, mode: 'opaque' }, false), null);
});

test('the keeper saves once it is quiet, once per paper, and looks again while the engine is busy', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saves = [];
  let taken = null;
  const keeper = new ReopenKeeper({ snapshot: () => taken, work: '/w', quietMs: 100,
    save: async (work, record) => { saves.push(record); } });
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  keeper.touch();
  t.mock.timers.tick(99);
  keeper.touch();
  t.mock.timers.tick(99);
  await settle();
  assert.equal(saves.length, 0, 'not while it keeps changing');
  t.mock.timers.tick(1);
  await settle();
  assert.equal(saves.length, 0, 'busy');
  taken = { identity: 'a', record: 1, paper: {} };
  t.mock.timers.tick(200);
  await settle();
  assert.deepEqual(saves, [1], 'looked again by itself');
  keeper.touch();
  t.mock.timers.tick(100);
  await settle();
  assert.deepEqual(saves, [1], 'the same paper is not written twice');
  taken = { identity: 'b', record: 2, paper: {} };
  keeper.touch();
  t.mock.timers.tick(100);
  await settle();
  assert.deepEqual(saves, [1, 2]);
  keeper.close();
  taken = { identity: 'c', record: 3, paper: {} };
  keeper.touch();
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(await keeper.run(), false);
  assert.deepEqual(saves, [1, 2]);
});

test('local formatting is taken in a line of plain text. Ref changes and incomplete commands still wait', () => {
  const edit = s => changedLines(source, source.replace('Hello', s), 65536);
  assert.equal(edit('\\textbf{new}').length, 1);
  assert.equal(edit('\\emph{word}').length, 1);
  for (const s of ['\\textbf{', '\\label{z}', '\\input{z}', '\\textbf{\\input{a}}', '$a$', 'x\n\ny']) assert.equal(edit(s), null);
  assert.equal(changedLines(source, source.replace('fig:a', 'fig:b'), 65536), null);
});

test('without a kept record the paper is never loaded and no paragraph job starts', async () => {
  let loaded = 0;
  const session = new ReopenSession({ stream: 'demo', epoch: 2, rev: 1, base: source,
    read: async () => null, load: async () => { loaded++; }, publish() {} });
  try {
    assert.equal(await session.receive({ stream: 'demo', seq: 0, source, proof: { pdf: 'x' } }), true);
    assert.equal(session.outcome.result, 'no-state');
    assert.equal(await session.receive({ stream: 'demo', seq: 1, source: source + 'x' }), true);
    assert.equal(session.outcome.result, 'no-state');
    assert.equal(loaded, 0);
  } finally { session.abort(); }
  assert.equal(session.surface(), null);
});

test('the session works on the kept paper only while the host has that very PDF on screen', async () => {
  const saved = { env: { tool: TOOL }, files: [{ text: source }], paper: { pdf: 'kept-pdf', sync: { cwd: '/w', file: '/w/canon.tex' } },
    pdf: { filePath: '/k/paper.pdf', sha256: 'kept-pdf' }, synctex: { filePath: '/k/paper.synctex.gz', sha256: 't' }, dir: '/k', jobs: [{}] };
  const open = async (proof, record = saved) => {
    let shown = null, surface;
    const session = new ReopenSession({ stream: 'demo', epoch: 2, rev: 1, base: source,
      read: async () => record, publish() {},
      load: async (work, file, proof) => { shown = proof; return { source, papers: [{ w: 1, h: 1 }], close() {}, patchesFor: async () => [] }; } });
    try {
      await session.receive({ stream: 'demo', seq: 0, source, proof });
      surface = session.surface();
    } finally { session.abort(); }
    return shown && { ...shown, surface };
  };
  const kept = await open({ pdf: 'kept-pdf' });
  assert.equal(kept.home, '/k');
  assert.deepEqual(kept.sync, saved.paper.sync);
  assert.deepEqual([kept.pdf, kept.synctex], [saved.pdf, saved.synctex]);
  assert.equal(kept.rootHash, digest(source));
  assert.equal(kept.surface.pdf, 'kept-pdf', 'the rows name their paper');
  assert.equal(await open({ pdf: 'another' }), null, 'the host shows other bytes');
  assert.equal(await open(undefined), null, 'the host shows no paper');
  assert.equal(await open({ pdf: 'kept-pdf' }, { ...saved, env: { tool: 'older' } }), null, 'a record of another engine');
  // a Build taken in as it was is read by the project's own names
  const built = await open({ pdf: 'kept-pdf' }, { ...saved, paper: { pdf: 'kept-pdf', sync: null } });
  assert.equal(built.sync, undefined);
});

test('the caret is led to in the record\'s text, wherever the typing since has moved it', async () => {
  const then = 'aaaa\n\nbbbb\n\ncccc';
  const led = [];
  const open = async (now, caret, early = false) => {
    const session = new ReopenSession({ stream: 'demo', epoch: 2, rev: 1, base: now,
      read: async () => ({ env: { tool: TOOL }, files: [{ text: then }], paper: { pdf: 'p' }, pdf: {}, synctex: {}, dir: '/k', jobs: [{}] }),
      publish() {}, ahead: async request => { led.push(request.offset); },
      load: async () => ({ source: then, papers: [{ w: 1, h: 1 }], close() {}, patchesFor: async () => [] }) });
    try {
      if (early) assert.equal(await session.receive({ stream: 'demo', caret }), true);
      await session.receive({ stream: 'demo', seq: 0, source: now, proof: { pdf: 'p' } });
      if (!early) assert.equal(await session.receive({ stream: 'demo', caret }), true);
      assert.equal(await session.receive({ stream: 'other', caret }), false);
      await new Promise(resolve => setImmediate(resolve));
    } finally { session.abort(); }
    return led.pop();
  };
  assert.equal(await open(then, 7), 7, 'the same text');
  assert.equal(await open(then, 7, true), 7, 'a caret that came before the paper was read');
  {
    const session = new ReopenSession({ stream: 'demo', epoch: 2, rev: 1, base: then,
      read: async () => ({ env: { tool: TOOL }, files: [{ text: then }], paper: { pdf: 'p' }, pdf: {}, synctex: {}, dir: '/k', jobs: [{}] }),
      publish() {}, ahead: async request => { led.push(request.offset); },
      load: async () => ({ source: then, papers: [{ w: 1, h: 1 }], close() {}, patchesFor: async () => [] }) });
    await session.receive({ stream: 'demo', seq: 0, source: then, proof: { pdf: 'p' }, caret: 12 });
    await new Promise(resolve => setImmediate(resolve));
    session.abort();
    assert.deepEqual(led.splice(0), [12], 'a caret that came with the first text');
  }
  const typed = 'aaaa\n\nbbXXbb\n\ncccc';
  assert.equal(await open(typed, 3), 3, 'before what was typed');
  assert.equal(await open(typed, 9), 8, 'inside it: where it begins');
  assert.equal(await open(typed, 16), 14, 'after it: moved back by its length');
  assert.equal(await open('aaaa\n\nbb\n\ncccc', 12), 14, 'after a deletion');
});

function fakeEngine() {
  const dead = [], sent = [];
  const root = { pid: 20, name: 'root' };
  const engine = { waiters: new Map(), checkpoints: new Map([[0, root]]), _fulfill: (...a) => fulfillWaiter(engine.waiters, ...a) };
  let pid = 21;
  const wire = peer => {
    peer.send = line => {
      if (line === 'DIE\n') dead.push(peer.pid);
      else peer.command = line.trim().split(' ');
    };
    peer.sendRaw = body => {
      const [verb, id, slot] = peer.command;
      const child = verb === 'JOB' ? wire({ pid: pid++ }) : peer;
      sent.push([verb, peer.pid, body.toString()]);
      handlePeerMessage(engine, child, { kind: 'GALLEY', id, json: {} });
      handlePeerMessage(engine, child, { kind: 'CKPT', pid: child.pid, idx: Number(slot) });
      engine.last = [child, Number(slot)];
    };
    return peer;
  };
  wire(root);
  return { engine, root, dead, sent };
}

const record = texts => ({
  files: [{ text: texts.join('\n\n') }],
  jobs: texts.map((text, i) => {
    const start = texts.slice(0, i).reduce((n, t) => n + t.length + 2, 0);
    return { pre: '', source: digest(text), job: digest(jobBodyOf('', text)), file: 0, start, end: start + text.length };
  }),
});

test('a child is led to the block typed in and stays in front of it; typing elsewhere forks, never moves it', async () => {
  const { engine, root, dead, sent } = fakeEngine();
  const saved = record(['one', 'two', 'three', 'four']);
  const replay = new ReopenReplay(saved, 8);
  const seen = [];
  const job = async (e, peer, raw) => { seen.push([peer.pid, raw.toString()]); return { closure: 'native', items: [{ k: 'box' }] }; };
  const signal = new AbortController().signal;
  const at = text => saved.files[0].text.indexOf(text);
  const blocks = await restoredJobs(engine, root, replay, [{ line: 'three', now: 'tree', offset: at('three') }], signal, () => true, job);
  assert.equal(blocks.length, 1);
  assert.deepEqual(sent, [['JOB', 20, 'one'], ['STEP', 21, 'two']], 'a fork of the root, then that child alone');
  assert.deepEqual(seen, [[21, 'three'], [21, 'tree']]);
  assert.deepEqual(replay.places, [2]);
  // the next key in that paragraph: nothing is replayed again
  await restoredJobs(engine, root, replay, [{ line: 'three', now: 'trees', offset: at('three') }], signal, () => true, job);
  assert.equal(sent.length, 2);
  assert.deepEqual(seen.slice(2), [[21, 'three'], [21, 'trees']]);
  // further down: a fork of the child that is nearest, which stays
  await restoredJobs(engine, root, replay, [{ line: 'four', now: '4', offset: at('four') }], signal, () => true, job);
  assert.deepEqual(sent.slice(2), [['JOB', 21, 'three']]);
  assert.deepEqual(seen.slice(-2), [[22, 'four'], [22, '4']]);
  // further up: from the root again, the others kept
  await restoredJobs(engine, root, replay, [{ line: 'two', now: '2', offset: at('two') }], signal, () => true, job);
  assert.deepEqual(sent.slice(3), [['JOB', 20, 'one']]);
  assert.deepEqual(seen.slice(-2), [[23, 'two'], [23, '2']]);
  assert.deepEqual(replay.places, [1, 2, 3]);
  assert.deepEqual(dead, []);
  // back where it has been: nothing to replay
  await restoredJobs(engine, root, replay, [{ line: 'three', now: 'tree!', offset: at('three') }], signal, () => true, job);
  assert.equal(sent.length, 4);
  // the first block is typeset in the root itself, which nothing ever advances
  await restoredJobs(engine, root, replay, [{ line: 'one', now: '1', offset: 0 }], signal, () => true, job);
  assert.deepEqual(seen.slice(-2), [[20, 'one'], [20, '1']]);
  assert.equal(engine.waiters.size, 0);
  replay.drop();
  assert.deepEqual(dead, [21, 22, 23]);
  // a continuation that answers after its lineage was let go is told to end
  handlePeerMessage(engine, engine.last[0], { kind: 'CKPT', pid: engine.last[0].pid, idx: engine.last[1] });
  assert.deepEqual([...engine.checkpoints], [[0, root]]);
});

test('two paragraphs of one page: a child in front of each', async () => {
  const { engine, root, dead, sent } = fakeEngine();
  const saved = record(['one', 'two', 'three', 'four']);
  const replay = new ReopenReplay(saved);
  const seen = [];
  const job = async (e, peer, raw) => { seen.push([peer.pid, raw.toString()]); return { closure: 'native', items: [{ k: 'box' }] }; };
  const at = text => saved.files[0].text.indexOf(text);
  const edits = [{ line: 'four', now: '4', offset: at('four') }, { line: 'two', now: '2', offset: at('two') }];
  const blocks = await restoredJobs(engine, root, replay, edits, new AbortController().signal, () => true, job);
  assert.deepEqual(blocks.map(b => b.p.line), ['two', 'four']);
  assert.deepEqual(sent, [['JOB', 20, 'one'], ['JOB', 21, 'two'], ['STEP', 22, 'three']]);
  assert.deepEqual(seen, [[21, 'two'], [21, '2'], [22, 'four'], [22, '4']]);
  assert.deepEqual(dead, []);
  assert.deepEqual(replay.places, [1, 3]);
});

test('a long run leaves children behind it, and no more are kept than the machine is given', async () => {
  const texts = Array.from({ length: 40 }, (_, i) => 'block' + String(i).padStart(2, '0'));
  const saved = record(texts);
  const signal = new AbortController().signal;
  {
    const { engine, root, dead, sent } = fakeEngine();
    const replay = new ReopenReplay(saved, 8);
    await replay.exclusive(() => replay.reach(engine, root, 30, signal, () => true));
    assert.deepEqual(replay.places, [14, 30], 'sixteen blocks before the end of the run');
    assert.equal(sent.length, 30);
    assert.deepEqual(sent.filter(s => s[0] === 'JOB').map(s => s[2]), ['block00', 'block14']);
    // a paragraph a little above: from the child left behind, not from the top
    await replay.exclusive(() => replay.reach(engine, root, 20, signal, () => true));
    assert.equal(sent.length, 36);
    assert.deepEqual(replay.places, [14, 20, 30]);
    assert.deepEqual(dead, []);
    assert.equal(replay.steps, 36);
  }
  {
    const { engine, root, dead } = fakeEngine();
    const replay = new ReopenReplay(saved, 2);
    await replay.exclusive(() => replay.reach(engine, root, 30, signal, () => true));
    await replay.exclusive(() => replay.reach(engine, root, 20, signal, () => true));
    assert.equal(replay.places.length, 2);
    assert.ok(replay.places.includes(20), 'the one just asked for is kept');
    assert.equal(dead.length, 1);
  }
});

test('the caret names a block before anything is typed: a child is led there, and gives way to a request', async () => {
  const texts = ['one', 'two', 'three', 'four', 'five'];
  const saved = record(texts);
  const signal = new AbortController().signal;
  const at = text => saved.files[0].text.indexOf(text);
  const { engine, root, sent } = fakeEngine();
  const replay = new ReopenReplay(saved);
  assert.equal(await replayAhead(engine, root, replay, at('four') + 2, signal, () => true), 3);
  assert.deepEqual(replay.places, [3]);
  assert.deepEqual(sent.map(s => s[2]), ['one', 'two', 'three']);
  const job = async () => ({ closure: 'native', items: [{ k: 'box' }] });
  await restoredJobs(engine, root, replay, [{ line: 'four', now: '4', offset: at('four') }], signal, () => true, job);
  assert.equal(sent.length, 3, 'the keystroke finds the child there');
  assert.equal(await replayAhead(engine, root, replay, 1, signal, () => true), null, 'the first block needs none');
  // a request made while a run ahead is waiting its turn goes first, from where the children stand
  const other = new ReopenReplay(saved);
  const second = fakeEngine();
  const ahead = replayAhead(second.engine, second.root, other, at('five'), signal, () => true);
  const wanted = restoredJobs(second.engine, second.root, other, [{ line: 'three', now: '3', offset: at('three') }], signal, () => true, job);
  await assert.rejects(ahead, /superseded/);
  await wanted;
  assert.deepEqual(other.places, [2]);
  assert.deepEqual(second.sent.map(s => s[2]), ['one', 'two']);
});

test('a body is replayed only as the record made it, and a text is typed only into a block that has one', async () => {
  const saved = record(['one', 'two']);
  assert.equal(recordedBody(saved, 0), 'one');
  assert.equal(recordedBody(saved, 1, 'too'), 'too');
  assert.throws(() => recordedBody(saved, 2), /incomplete/);
  const moved = record(['one', 'two']);
  moved.files[0].text = 'onE\n\ntwo';
  assert.throws(() => recordedBody(moved, 0), /input/);
  const other = record(['one', 'two']);
  other.jobs[0].pre = '\\relax';
  assert.throws(() => recordedBody(other, 0), /input/);
  const raw = { files: [{ text: '' }], jobs: [{ job: digest('\\x'), raw: '\\x' }] };
  assert.equal(recordedBody(raw, 0), '\\x');
  assert.throws(() => recordedBody(raw, 0, 'y'), /state/);
  assert.throws(() => recordedBody({ files: [], jobs: [{ job: digest('a'), raw: 'b' }] }, 0), /input/);
  // nothing typed into a block the record only replays, and none found for an unknown place
  const { engine, root } = fakeEngine();
  const job = async () => ({ closure: 'native', items: [{ k: 'box' }] });
  const signal = new AbortController().signal;
  await assert.rejects(restoredJobs(engine, root, new ReopenReplay(raw), [{ line: 'x', now: 'y', offset: 0 }], signal, () => true, job), /boundary/);
  await assert.rejects(restoredJobs(engine, root, new ReopenReplay(saved), [{ line: 'on', now: 'y', offset: 0 }], signal, () => true, job), /range/);
  // a paper of another TeX
  const env = { ...record(['one']), env: { backend: { version: 1 } } };
  await assert.rejects(restoredJobs(engine, root, new ReopenReplay(env), [{ line: 'one', now: 'y', offset: 0 }], signal, () => true,
    async () => ({ closure: 'native', items: [{ k: 'box' }], backend: { version: 2 } })), /environment/);
});

test('allow side bearings in the transparent gutter but no clipped ink', () => {
  const page = { x: 0, y: 0, first: 8, step: 10, width: 20, height: 10 };
  const fits = (x, y) => restoredInkFits(page, [{ y: 8 }], [
    { y: 8, glyphs: [{ x, y: 8, d: 'M0 -7L5 -7L5 ' + y + 'Z' }] },
  ]);
  assert.ok(fits(15.03, 1));
  assert.ok(fits(-0.3, 1));
  assert.equal(fits(15.6, 1), false);
  assert.equal(fits(15, 2.01), false);
});

test('an open parks as many children as half of the free memory carries of the document', async () => {
  const { parkedLimit } = await import('../engine/checkpoint/reopen-run.js');
  const GB = 2 ** 30, MB = 1024;
  assert.equal(parkedLimit(250 * MB, 4 * GB), 8);
  assert.equal(parkedLimit(250 * MB, 2 * GB), 4);
  assert.equal(parkedLimit(700 * MB, 4 * GB), 2);
  assert.equal(parkedLimit(700 * MB, 16 * GB), 11);
  assert.equal(parkedLimit(50 * MB, 16 * GB), 12, 'never more than twelve');
  assert.equal(parkedLimit(2000 * MB, 2 * GB), 2, 'never fewer than two');
  assert.equal(parkedLimit(250 * MB, 0), 2, 'nothing free');
  assert.equal(parkedLimit(0, 4 * GB), 2, 'not known yet');
  // a run keeps what was free as its document opened
  const replay = (free) => {
    const run = new ReopenReplay(record(['one']), null, free);
    run.root = { gcFloorKb: 250 * MB };
    return run.limit;
  };
  assert.equal(replay(4 * GB), 8);
  assert.equal(replay(GB), 2);
  assert.equal(new ReopenReplay(record(['one']), 5, GB).limit, 5, 'a number given');
});

test('a keystroke that takes another one\'s place finds the run where it has got to', async () => {
  const texts = ['one', 'two', 'three', 'four', 'five', 'six'];
  const saved = record(texts);
  const signal = new AbortController().signal;
  const at = text => saved.files[0].text.indexOf(text);
  const { engine, root, sent } = fakeEngine();
  const replay = new ReopenReplay(saved, 8);
  const job = async () => ({ closure: 'native', items: [{ k: 'box' }] });
  // the first request is superseded as soon as the run has made its first step
  let newest = true;
  const first = restoredJobs(engine, root, replay, [{ line: 'six', now: '6', offset: at('six') }], signal,
    () => newest && sent.length < 1, job, () => true);
  await assert.rejects(first, /superseded/);
  const forks = () => sent.filter(s => s[0] === 'JOB').length;
  // (the run went on without it)
  const second = await restoredJobs(engine, root, replay, [{ line: 'six', now: '6', offset: at('six') }], signal, () => true, job, () => true);
  assert.equal(second.length, 1);
  assert.deepEqual(sent.map(s => s[2]), ['one', 'two', 'three', 'four', 'five'], 'each block once');
  assert.equal(forks(), 1 + [16, 64, 256, 1024].filter(back => 5 - back > 0).length, 'one run');
  assert.equal(replay.places.at(-1), 5);
  // another block asked for: the run in flight stops where it is, and a new one starts from the children
  const other = new ReopenReplay(saved, 8);
  const far = fakeEngine();
  const ahead = replayAhead(far.engine, far.root, other, at('six'), signal, () => true);
  const near = restoredJobs(far.engine, far.root, other, [{ line: 'two', now: '2', offset: at('two') }], signal, () => true, job, () => true);
  await assert.rejects(ahead, /superseded/);
  await near;
  assert.ok(other.places.includes(1));
  // an open that no longer stands leads nobody anywhere
  const gone = new ReopenReplay(saved, 8);
  const last = fakeEngine();
  await assert.rejects(restoredJobs(last.engine, last.root, gone, [{ line: 'six', now: '6', offset: at('six') }], signal,
    () => true, job, () => last.sent.length < 2), /superseded/);
  assert.equal(last.sent.length, 2);
});

test('a text typed in a file the root reads is asked of that file, and only what this session typed when the paper is older', async () => {
  const root = '\\begin{document}\n\\input{ch1}\n\\end{document}\n';
  const then = 'one one\n\ntwo two\n\nthree three\n';
  const chapter = '/p/ch1.tex', style = '/p/own.sty';
  const open = (overlaid = []) => {
    const asked = [];
    const session = new ReopenSession({ stream: 'demo', epoch: 2, rev: 1, base: root, file: '/p/main.tex', cwd: '/p',
      overlaid, publish() {}, ahead: async request => { asked.push(['ahead', request.file, request.offset]); },
      read: async () => ({ env: { tool: TOOL }, files: [{ path: 'main.tex', text: root }, { path: chapter, text: then, sync: '/w/overlay/ch1.tex' }],
        inputs: [['own.sty', 'h', 1, 1]], paper: { pdf: 'p' }, pdf: {}, synctex: {}, dir: '/k', jobs: [{}] }),
      load: async (work, file, proof) => ({ source: proof.source, others: proof.others, papers: [{ w: 1, h: 1 }], close() {},
        textOf(n) { return n ? this.others[n - 1].text : this.source; },
        // (one paragraph's worth is made, not more)
        patchesFor: async (text, seq, typeset, n) => {
          asked.push([n, text]);
          const a = (n ? then : root).split('\n'), b = text.split('\n');
          return a.length === b.length && a.filter((line, i) => line !== b[i]).length < 2 ? [{ page: 1, rows: [] }] : null;
        } }) });
    const send = (seq, others, more = {}) => session.receive({ stream: 'demo', seq, source: root, proof: { pdf: 'p' }, others, ...more });
    const settled = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
    return { session, asked, send, settled };
  };
  {
    // the file reads as the paper has it at the open; a keystroke in it
    const { session, asked, send, settled } = open();
    assert.equal(await send(0), true);
    await settled();
    assert.deepEqual(session.paper.others, [{ names: ['/w/overlay/ch1.tex', chapter], text: then }], 'the names its lines may have in the map');
    const now = then.replace('two two', 'two 2 two');
    assert.equal(await send(1, [{ path: chapter, open: then, text: now }]), true);
    await settled();
    assert.deepEqual(asked, [[1, now]]);
    assert.equal(session.outcome.result, 'placed');
    // (the next keystroke comes as the span of the open text it replaces)
    const start = then.indexOf('two two') + 4;
    assert.equal(await send(2, [{ path: chapter, text: { start, end: start, text: '22 ' } }]), true);
    await settled();
    assert.deepEqual(asked.at(-1), [1, then.replace('two two', 'two 22 two')]);
    // the caret in that file is led to in the paper's text
    assert.equal(await session.receive({ stream: 'demo', caret: now.indexOf('three') + 1, file: chapter }), true);
    await settled();
    assert.deepEqual(asked.at(-1), ['ahead', 1, then.indexOf('three')]);
    // a second file typed in: more than one paragraph's worth, nothing is made
    assert.equal(await send(3, [{ path: '/p/else.tex', open: 'x', text: 'xy' }]), true, 'a file TeX did not read is no part of it');
    await settled();
    assert.equal(session.outcome.result, 'placed');
    assert.equal(await send(4, [{ path: style, open: 'x', text: 'xy' }]), true);
    await settled();
    assert.equal(session.outcome.result, 'unsupported', 'a file TeX read outside the record');
    session.abort();
  }
  {
    // the paper is older than the file: what was typed before the session stays as the paper has it
    const { session, asked, send, settled } = open();
    const before = then.replace('one one', 'one, one');
    await send(0);
    await settled();
    assert.equal(await send(1, [{ path: chapter, open: before, text: before.replace('two two', 'two 2 two') }]), true);
    await settled();
    assert.deepEqual(asked.at(-1), [1, then.replace('two two', 'two 2 two')]);
    // (the session's line among those typed before it: no such text)
    assert.equal(await send(2, [{ path: chapter, text: before.replace('one, one', 'one, 1 one').replace('three three', 'three 3 three') }]), true);
    await settled();
    assert.equal(session.outcome.result, 'unsupported');
    // what was typed is still owed after the open: the changes stay until the edits arrive
    session.opened(root);
    assert.equal(session.resident, true);
    session.abort();
  }
  {
    // a text not saved at the open: of the record's files it is that file's open text, of TeX's other inputs it voids the record
    const mine = open([chapter]);
    assert.equal(await mine.send(0, [{ path: chapter, open: then, text: then }]), true);
    await mine.settled();
    assert.equal(mine.session.outcome.result, 'unchanged');
    mine.session.abort();
    const other = open([style]);
    await other.send(0);
    await other.settled();
    assert.equal(other.session.outcome.result, 'no-state');
    other.session.abort();
  }
});

test('a file the record does not know is owed what is typed in it when a text reads it, and a file is the same under either spelling', async t => {
  const then = '\\begin{document}\n\\input{ch1}\n\\end{document}\n';
  const chapter = 'one one\n\ntwo two\n';
  const open = ({ cwd = '/p', root = then, files = [{ path: 'main.tex', text: then }, { path: 'ch1.tex', text: chapter }] } = {}) => {
    const asked = [];
    const session = new ReopenSession({ stream: 'demo', epoch: 2, rev: 1, base: root, file: path.join(cwd, 'main.tex'), cwd,
      publish() {}, read: async () => ({ env: { tool: TOOL }, files, inputs: [], paper: { pdf: 'p' }, pdf: {}, synctex: {}, dir: '/k', jobs: [{}] }),
      load: async (work, file, proof) => ({ source: proof.source, others: proof.others, papers: [{ w: 1, h: 1 }], close() {},
        textOf(n) { return n ? this.others[n - 1].text : this.source; },
        patchesFor: async (text, seq, typeset, n) => {
          asked.push([n, text]);
          const a = (n ? chapter : then).split('\n'), b = text.split('\n');
          return a.length === b.length && a.filter((line, i) => line !== b[i]).length < 2 ? [{ page: 1, rows: [] }] : null;
        } }) });
    const send = (seq, others) => session.receive({ stream: 'demo', seq, source: root, proof: { pdf: 'p' }, others });
    const settled = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
    return { session, asked, send, settled };
  };
  {
    // A chapter added after the paper was made (its line typed before this
    // session): the paper cannot show what is typed in it.
    const root = then.replace('\\input{ch1}\n', '\\input{ch1}\n\\input{parts/ch2}\n');
    const { session, send, settled } = open({ root });
    await send(0);
    await settled();
    assert.equal(await send(1, [{ path: '/p/parts/ch2.tex', open: 'new', text: 'new text' }]), true);
    await settled();
    assert.equal(session.outcome.result, 'unsupported', 'typed, and not on the paper');
    session.abort();
  }
  {
    // (a file no text reads is none of the document's: what is typed in the chapter still shows)
    const { session, asked, send, settled } = open();
    await send(0);
    await settled();
    const now = chapter.replace('two two', 'two 2 two');
    assert.equal(await send(1, [{ path: '/p/notes.tex', open: 'x', text: 'xy' }, { path: '/p/ch1.tex', open: chapter, text: now }]), true);
    await settled();
    assert.deepEqual(asked.at(-1), [1, now]);
    assert.equal(session.outcome.result, 'placed');
    session.abort();
  }
  {
    // The record has the folder as the source spells it, the editor as the volume does.
    const real = await realpath(await mkdtemp(path.join(tmpdir(), 'tdom-reopen-spelt-')));
    t.after(() => rm(real, { recursive: true, force: true }));
    await mkdir(path.join(real, 'book'));
    await writeFile(path.join(real, 'book', 'ch1.tex'), chapter);
    await writeFile(path.join(real, 'book', 'main.tex'), then);
    try { await symlink(path.join(real, 'book'), path.join(real, 'spelt'), 'dir'); } catch { return t.diagnostic('no links here'); }
    const { session, asked, send, settled } = open({ cwd: path.join(real, 'spelt') });
    await send(0);
    await settled();
    const now = chapter.replace('two two', 'two 2 two');
    assert.equal(await send(1, [{ path: path.join(real, 'book', 'ch1.tex'), open: chapter, text: now }]), true);
    await settled();
    assert.deepEqual(asked.at(-1), [1, now], 'the same file');
    assert.equal(session.outcome.result, 'placed');
    session.abort();
  }
});

test('a run that runs out of time stays where it has got to: the next one goes on from there', async t => {
  const saved = record(Array.from({ length: 40 }, (_, i) => 'block' + String(i).padStart(2, '0')));
  const signal = new AbortController().signal;
  const { engine, root, dead, sent } = fakeEngine();
  const replay = new ReopenReplay(saved, 8);
  // (each look at the clock finds it 1.2 s later: twelve steps fit in a run's time)
  let clock = 0;
  t.mock.method(performance, 'now', () => (clock += 1200));
  await assert.rejects(replay.exclusive(() => replay.reach(engine, root, 30, signal, () => true)), /expired/);
  assert.deepEqual(replay.places, [12]);
  assert.deepEqual(dead, [], 'the child it was advancing is in a known state');
  await assert.rejects(replay.exclusive(() => replay.reach(engine, root, 30, signal, () => true)), /expired/);
  assert.deepEqual(replay.places, [12, 14, 24]);
  await replay.exclusive(() => replay.reach(engine, root, 30, signal, () => true));
  assert.ok(replay.places.includes(30));
  assert.equal(sent.length, 30, 'no block was replayed twice');
  assert.deepEqual(dead, []);
  replay.drop();
});

test('a parked child costs the machine what a Windows clone is charged, when that is more than its heap', async () => {
  const { parkedLimit, parkedCostKb } = await import('../engine/checkpoint/reopen-run.js');
  const MB = 1024;
  assert.equal(parkedCostKb({ gcFloorKb: 100 * MB }), 100 * MB);
  assert.equal(parkedCostKb({ gcFloorKb: 100 * MB, chargeKb: 800 * MB }), 800 * MB);
  assert.equal(parkedCostKb(null), 0);
  const replay = new ReopenReplay(record(['one']), null, 8 * 2 ** 30);
  replay.root = { gcFloorKb: 100 * MB };
  replay.parked = [{ peer: { gcFloorKb: 120 * MB, chargeKb: 800 * MB } }];
  assert.equal(replay.limit, parkedLimit(800 * MB, 8 * 2 ** 30));
  assert.equal(replay.limit, 5);
  // the daemon's report of a child made for the open carries it
  const { engine, root } = fakeEngine();
  const child = { pid: 31, send() {} };
  engine.waiters.set('opening:-7', { resolve() {}, reject() {}, timer: null });
  handlePeerMessage(engine, child, { kind: 'CKPT', pid: 31, idx: -7, gcFloorKb: 100 * MB, chargeKb: 800 * MB });
  assert.equal(parkedCostKb(child), 800 * MB);
  assert.equal(root.chargeKb, undefined);
});

test('a file is the document\'s when a text reads it by name, whatever the command and however the name is kept', async () => {
  const session = new ReopenSession({ stream: 'demo', epoch: 1, rev: 1, file: '/p/main.tex', cwd: '/p', publish() {} });
  const reads = (text, file = '/p/parts/ch2.tex') => { session.source = text; return session.reads(file); };
  for (const line of ['\\input{ch2}', '\\input{parts/ch2}', '\\input{./parts/ch2.tex}', '\\include{ch2}', '\\includeonly{ch1,ch2}',
    '\\includeonly{ch1, ch2 ,ch3}', '\\subfile{parts/ch2}', '\\import{parts/}{ch2}', '\\subimport{parts/}{ch2.tex}', 'a \\input{ch1} b \\input{ch2} c']) {
    assert.equal(reads('x\n' + line + '\ny\n'), true, line);
  }
  for (const line of ['\\section{ch2}', '\\label{ch2}', '\\input{ch20}', '\\input{mych2}', 'ch2}', '\\input{ch1}\n{ch2}']) {
    assert.equal(reads('x\n' + line + '\ny\n'), false, line);
  }
  // a name the volume keeps with its letters apart, in a text that has them composed
  const name = 'ガイド';
  assert.notEqual(name.normalize('NFD'), name.normalize('NFC'));
  assert.equal(reads('\\input{' + name.normalize('NFC') + '}\n', '/p/' + name.normalize('NFD') + '.tex'), true);
  assert.equal(reads('\\input{' + name.normalize('NFD') + '}\n', '/p/' + name.normalize('NFC') + '.tex'), true);
  // one long line of such commands is read once
  const started = performance.now();
  assert.equal(reads('\\input{other} '.repeat(60000)), false);
  assert.ok(performance.now() - started < 1000, 'in time');
  // a file typed in the editor names it too, and a file once found not to be the document's is asked again
  session.source = 'nothing';
  session.typed.set('/p/ch1.tex', { open: 'a', now: 'a\n\\input{parts/ch2}\n' });
  assert.equal(session.reads('/p/parts/ch2.tex'), true);
  session.abort();
});

test('a file that was none of the document\'s is one of them once a text typed in reads it', async () => {
  const root = '\\begin{document}\n\\input{ch1}\n\\end{document}\n';
  const chapter = 'one one\n\ntwo two\n';
  const session = new ReopenSession({ stream: 'demo', epoch: 2, rev: 1, base: root, file: '/p/main.tex', cwd: '/p', publish() {},
    read: async () => ({ env: { tool: TOOL }, files: [{ path: 'main.tex', text: root }, { path: 'ch1.tex', text: chapter }], inputs: [],
      paper: { pdf: 'p' }, pdf: {}, synctex: {}, dir: '/k', jobs: [{}] }),
    load: async (work, file, proof) => ({ source: proof.source, others: proof.others, papers: [{ w: 1, h: 1 }], close() {},
      textOf(n) { return n ? this.others[n - 1].text : this.source; },
      patchesFor: async (text, seq, typeset, n) => {
        const a = (n ? chapter : root).split('\n'), b = text.split('\n');
        return a.length === b.length && a.filter((line, i) => line !== b[i]).length < 2 ? [{ page: 1, rows: [] }] : null;
      } }) });
  const send = (seq, others) => session.receive({ stream: 'demo', seq, source: root, proof: { pdf: 'p' }, others });
  const settled = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
  await send(0);
  await settled();
  assert.equal(await send(1, [{ path: '/p/x.tex', open: 'a', text: 'ab' }]), true);
  await settled();
  assert.equal(session.outcome.result, 'unchanged', 'no text reads it');
  // the chapter had a line reading it before the session; a keystroke in the chapter brings its text
  const open = chapter + '\\input{x}\n';
  assert.equal(await send(2, [{ path: '/p/ch1.tex', open, text: open.replace('two two', 'two 2 two') }]), true);
  await settled();
  assert.equal(session.outcome.result, 'unsupported', 'what was typed in x.tex is owed');
  session.abort();
});
