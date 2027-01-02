// A chapter's canonical compile reads its preamble before its text is settled
// (compile-ahead.js, compile-gate.lua; docs/10 §10.7b).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { CanonicalRenderer } from '../engine/checkpoint/canonical.js';
import { CompileAhead } from '../engine/checkpoint/compile-ahead.js';

const tex = spawnSync('which', ['lualatex'], { encoding: 'utf8' }).stdout?.trim();
const opts = tex && process.platform !== 'win32' ? {} : { skip: 'lualatex not installed' };
const root = ['\\documentclass{article}', '\\input{style}', '\\begin{document}', '\\input{one}', '\\input{two}', '\\end{document}', ''].join('\n');
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const until = async (what, ms = 20_000) => {
  for (const end = Date.now() + ms; !what();) {
    assert.ok(Date.now() < end, `waited in vain for ${what}`);
    await pause(20);
  }
};

async function book(t, { one = 'The first chapter.', two = 'The second chapter.' } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-ahead-'));
  const at = (...names) => path.join(dir, ...names);
  for (const name of ['doc', 'over', 'work', 'bin']) mkdirSync(at(name));
  // (every TeX run leaves a line)
  writeFileSync(at('bin', 'lualatex'), `#!/bin/sh\necho run >> "${at('runs')}"\nexec "${tex}" "$@"\n`);
  chmodSync(at('bin', 'lualatex'), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${at('bin')}:${before}`;
  writeFileSync(at('doc', 'style.tex'), '\\def\\mark{plain}\n');
  writeFileSync(at('doc', 'one.tex'), `${one}\n`);
  writeFileSync(at('doc', 'two.tex'), `${two}\n`);
  await pause(20);
  const c = new CanonicalRenderer({ workDir: at('work'), debounceMs: 0 });
  await c.resetDocument(at('doc'), at('over'));
  c.partOfBook = true;
  // (these are of what is read and when, not of the machine they run on: the
  // memory for a second pass is free unless a test says it is not)
  c.aheadFree = () => 8 * 2 ** 30;
  const begun = new Set(), begin = c.compileAhead.bind(c);
  c.compileAhead = (...args) => {
    const ahead = begin(...args);
    if (ahead) begun.add(ahead);
    return ahead;
  };
  t.after(() => {
    c.dispose();
    process.env.PATH = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const dropped = () => [...begun].filter((ahead) => ahead.stopping && ahead !== c.ahead).length;
  return { c, at, dropped,
    // (but for the one that waits for the next edit, and those dropped before they had a text)
    runs: () => (existsSync(at('runs')) ? readFileSync(at('runs'), 'utf8').trim().split('\n').length : 0) - (c.ahead ? 1 : 0) - dropped(),
    type(rev, name, text, source = root) {
      writeFileSync(at('over', name), `${text}\n`);
      c.invalidateInputs({ changed: [at('doc', name)] });
      c.schedule(source, rev);
    },
    says: () => execFileSync('pdftotext', [c.last.pdf, '-'], { encoding: 'utf8' }),
    async lands(rev) {
      await until(() => c.last?.rev === rev && !c.running);
      await c.ahead?.arrival;
    } };
}

test('what is typed while the preamble is read is in the first compile', opts, async (t) => {
  const { c, runs, type, says, lands } = await book(t);
  c.shipPaintWatch = true; // (of the document before it; none is found in this one while it is read)
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.ahead);
  assert.equal(c.running, null, 'the job is still the pending one');
  type(2, 'one.tex', 'The first chapter, typed in.');
  await lands(2);
  assert.match(says(), /typed in/);
  assert.equal(runs(), c.last.passes);
  assert.equal(c.info().error, null);
  assert.ok(c.last.inputManifest?.size, 'the bytes it read are vouched for');
  assert.ok(c.preambleMs > 0 && c.last.ms > c.preambleMs, 'its cost is the preamble\'s and the body\'s');
  await c.last.syncSourcesReady;
  assert.ok([...c.last.syncSources.values()].some((text) => /typed in/.test(text)), 'and SyncTeX has the text it printed');
});

test('text the host has announced is waited for, and not for ever', opts, async (t) => {
  const { c, runs, type, says, lands } = await book(t);
  c.textToCome = (rev) => rev < 2;
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.ahead?.state === 'gate');
  await pause(300);
  assert.equal(c.last, null);
  type(2, 'two.tex', 'The second chapter, late.');
  await lands(2);
  assert.match(says(), /late/);
  assert.equal(runs(), c.last.passes);
  // announced, and it never comes
  let asked = 0;
  c.textToCome = () => ++asked < 5;
  c.idleMs = 0;
  c.cooldownFactor = 0;
  type(3, 'two.tex', 'The second chapter, again.');
  await c.settle();
  assert.equal(c.last.rev, 3);
  // the preamble was read long ago (the reader went to another chapter): the text is waited for as well
  c.compileAhead(root);
  await c.ahead.arrival;
  c.ahead.awakeAtStart -= 60_000;
  c.textToCome = (rev) => rev < 5;
  type(4, 'two.tex', 'The second chapter, on its way.');
  await pause(300);
  assert.equal(c.running, null);
  type(5, 'two.tex', 'The second chapter, there.');
  await lands(5);
  assert.match(says(), /there/);
});

test('a file the preamble read is another now: the run is not gone on with', opts, async (t) => {
  const { c, runs, dropped, type, says, lands } = await book(t, { one: 'Set \\mark.' });
  c.textToCome = (rev) => rev < 2;
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.ahead?.state === 'gate');
  type(2, 'style.tex', '\\def\\mark{changed}');
  await lands(2);
  assert.match(says(), /Set changed/);
  assert.equal(runs(), c.last.passes);
  assert.ok(dropped() >= 1, 'the run that waited');
});

test('a root of other words is compiled from its first line', opts, async (t) => {
  const { c, runs, dropped, says, lands } = await book(t);
  c.textToCome = (rev) => rev < 2;
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.ahead?.state === 'gate');
  c.schedule(root.replace('\\input{two}', 'Written in the root.'), 2);
  await lands(2);
  assert.match(says(), /Written in the root/);
  assert.equal(runs(), c.last.passes);
  assert.ok(dropped() >= 1, 'the run that waited');
});

test('the compile of a chapter ends when another is in front, whose own waits for nothing', opts, async (t) => {
  const { c, type, says, lands } = await book(t);
  c.noteWindow('one.tex', 1);
  c.schedule(root, 1, { firstPaper: true });
  await lands(1);
  c.idleMs = 0;
  c.cooldownFactor = 0;
  type(2, 'one.tex', '\\directlua{local e = os.clock() + 60; while os.clock() < e do end}Slow.');
  await until(() => c.runningJob?.latex, 20_000);
  c.idleMs = 60_000;
  c.cooldownFactor = 100;
  writeFileSync(path.join(c.overlayDir, 'one.tex'), '\n');
  c.noteWindow('two.tex', 3);
  await until(() => c.ahead?.state === 'gate');
  assert.equal(c.last.rev, 1);
  assert.equal(c.pendingJob?.rev, 2, 'the chapter that was left is still owed its page');
  c.invalidateInputs({ changed: [path.join(c.docDir, 'one.tex')] });
  type(3, 'two.tex', 'The second chapter, in front.');
  assert.equal(c.delayFor(), 0);
  await lands(3);
  assert.match(says(), /in front/);
  assert.doesNotMatch(says(), /Slow/);
  type(4, 'two.tex', 'The second chapter, typed in.');
  assert.ok(c.delayFor() > 1000, 'the next one is paced as ever');
});

test('an export takes the run that waits, a Build ends it', opts, async (t) => {
  const { c, runs, says } = await book(t);
  c.textToCome = () => true;
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.ahead?.state === 'gate');
  assert.equal((await c.ensure(root, 1)).rev, 1);
  assert.match(says(), /The first chapter/);
  assert.equal(runs(), c.last.passes);
  assert.equal(c.ahead, null);
  c.preambleMs = 60_000;
  c.textToCome = null;
  writeFileSync(path.join(c.overlayDir, 'one.tex'), 'Later.\n');
  c.invalidateInputs({ changed: [path.join(c.docDir, 'one.tex')] });
  c.idleMs = 60_000;
  c.schedule(root, 2);
  await until(() => c.ahead?.state === 'gate');
  assert.equal(c.running, null, 'read ahead of the time the compile is due');
  const { child } = c.ahead;
  const lease = c.acquireBuildLease('build-1');
  await until(() => child.exitCode !== null || child.signalCode !== null);
  assert.equal(c.ahead, null);
  c.releaseBuildLease('build-1', lease.token);
  await c.settle();
  assert.equal(c.last.rev, 2);
  assert.match(says(), /Later/);
});

test('the next edit finds the preamble read already', opts, async (t) => {
  const { c, runs, type, says, lands } = await book(t);
  c.schedule(root, 1, { firstPaper: true });
  await lands(1);
  assert.equal(c.ahead?.state, 'gate');
  c.idleMs = 0;
  c.cooldownFactor = 0;
  for (const [rev, text] of [[2, 'typed in'], [3, 'typed in again']]) {
    const { child } = c.ahead, before = runs();
    type(rev, 'one.tex', `The first chapter, ${text}.`);
    await until(() => c.runningJob?.latex === child);
    await lands(rev);
    assert.ok(says().includes(text));
    assert.deepEqual([c.last.passes, runs() - before], [1, 1], 'the run that waited is the compile, not one more');
  }
  // a document that is no chapter of a book holds none
  c.partOfBook = false;
  type(4, 'one.tex', 'The first chapter, once more.');
  await lands(4);
  assert.equal(c.ahead, null);
});

test('a chapter runs again for what its pages print, not for the lists of the book', opts, async (t) => {
  for (const contents of [false, true]) {
    const { c, type, says, lands } = await book(t, { one: `${contents ? '\\tableofcontents\n' : ''}\\section{Alpha}\\label{alpha}` });
    c.schedule(root, 1, { firstPaper: true });
    await lands(1);
    c.idleMs = 0;
    c.cooldownFactor = 0;
    type(2, 'two.tex', '\\section{Beta}');
    await lands(2);
    assert.equal(c.last.passes, contents ? 2 : 1);
    if (contents) assert.equal(says().match(/Beta/g).length, 2, 'in the list and over its text');
    // a label is looked up by whatever prints it
    type(3, 'two.tex', '\\section{Beta}\\label{beta}See \\ref{beta}.');
    await lands(3);
    assert.equal(c.last.passes, 2);
    assert.match(says(), /See 2\./);
  }
});

test('the names it is given to watch are no news to the run that reads them', opts, async (t) => {
  const { c, at, runs, type, says, lands } = await book(t);
  c.furnitureWatch = 'chapterlook\n';
  c.textToCome = () => true;
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.ahead?.state === 'gate');
  const soon = Date.now() / 1000 + 1;
  utimesSync(at('work', 'canon.furniture-watch'), soon, soon);
  c.textToCome = null;
  type(2, 'one.tex', 'Read once.');
  await lands(2);
  assert.match(says(), /Read once/);
  assert.equal(runs(), c.last.passes);
});

test('edits that cancel out leave the preamble read for the next one', opts, async (t) => {
  const { c, runs, type, says, lands } = await book(t);
  c.schedule(root, 1, { firstPaper: true });
  await lands(1);
  c.preambleMs = 60_000;
  c.idleMs = 60_000;
  type(2, 'one.tex', 'Something else.');
  await until(() => c.ahead?.state === 'gate');
  const { child } = c.ahead;
  type(3, 'one.tex', 'The first chapter.');
  assert.equal(c.last.rev, 3);
  await pause(200);
  assert.equal(c.ahead?.child, child);
  assert.equal(child.signalCode, null);
  c.idleMs = 0;
  c.cooldownFactor = 0;
  const before = runs();
  type(4, 'one.tex', 'Another thing.');
  await lands(4);
  assert.match(says(), /Another thing/);
  assert.equal(c.last.passes, 1);
  assert.equal(runs(), before + 1);
});

test('the second pass finds its preamble read, and each run keeps the files it writes', opts, async (t) => {
  const source = ['\\documentclass{article}', '\\input{style}', '\\usepackage{makeidx}', '\\makeindex', '\\begin{document}', '\\input{one}', '\\input{two}', '\\end{document}', ''].join('\n');
  const slow = '\\directlua{local e = os.clock() + 1; while os.clock() < e do end}';
  const { c, at, runs, type, says, lands } = await book(t, { one: `${slow}\\index{first}Seen on page \\pageref{here}.`, two: 'Nothing yet.' });
  c.idleMs = 0;
  c.cooldownFactor = 0;
  c.schedule(source, 1, { firstPaper: true });
  await lands(1);
  type(2, 'two.tex', 'Nothing here.', source);
  await lands(2);
  assert.equal(c.last.passes, 1);
  assert.ok(c.ahead?.aside?.includes('canon.idx'), 'the one read beside the only pass is the next edit\'s');
  assert.match(readFileSync(at('work', 'canon.idx'), 'utf8'), /first/);
  assert.match(readFileSync(at('work', 'canon.log'), 'utf8'), /Output written/);
  const sheets = () => gunzipSync(readFileSync(c.last.synctex)).toString('latin1').match(/^\{\d+$/gm)?.length;
  assert.equal(sheets(), 1);
  const before = runs();
  let beside = null;
  type(3, 'two.tex', '\\newpage\\label{here}\\index{second}There.', source);
  await until(() => {
    if (c.running && c.ahead) beside = c.ahead;
    return c.last?.rev === 3 && !c.running;
  });
  await lands(3);
  assert.equal(c.last.passes, 2);
  assert.equal(beside?.state, 'ended', 'the second pass was begun beside the first');
  assert.equal(runs(), before + 2);
  assert.match(says(), /Seen on page 2/);
  assert.equal(sheets(), 2);
  assert.match(readFileSync(at('work', 'canon.ind'), 'utf8'), /first[^]*second/);
  assert.ok(c.last.inputManifest?.size);
  // one whose files cannot change their names is not begun beside another
  assert.equal(c.ahead.makeWay(() => assert.fail('begun'), c.ahead.writes = ['canon.log', 'canon.answers']), null);
});

test('a second pass is not begun beside the first when the memory for it is not free', opts, async (t) => {
  const source = ['\\documentclass{article}', '\\input{style}', '\\begin{document}', '\\input{one}', '\\input{two}', '\\end{document}', ''].join('\n');
  const slow = '\\directlua{local e = os.clock() + 1; while os.clock() < e do end}';
  const { c, runs, type, says, lands } = await book(t, { one: `${slow}Seen on page \\pageref{here}.`, two: 'Nothing yet.' });
  // (a megabyte free: less than the preamble of any document holds)
  let asked = 0;
  c.aheadFree = () => (asked++, 2 ** 20);
  c.idleMs = 0;
  c.cooldownFactor = 0;
  c.schedule(source, 1, { firstPaper: true });
  await lands(1);
  type(2, 'two.tex', 'Nothing here.', source);
  await lands(2);
  await until(() => c.ahead);
  assert.equal(await c.ahead.arrival, true, 'the next edit\'s preamble is read all the same');
  assert.equal(c.ahead.spare, false);
  const before = runs();
  let beside = null;
  type(3, 'two.tex', '\\newpage\\label{here}There.', source);
  await until(() => {
    if (c.running && c.ahead) beside = c.ahead;
    return c.last?.rev === 3 && !c.running;
  });
  await lands(3);
  assert.equal(c.last.passes, 2);
  assert.equal(beside, null, 'the second pass read its preamble itself');
  assert.equal(runs(), before + 2);
  assert.match(says(), /Seen on page 2/);
  assert.ok(asked > 0);
});

test('a second pass begun for nothing is gone with its files when the compile fails', opts, async (t) => {
  const { c, at, type } = await book(t);
  c.idleMs = 0;
  c.cooldownFactor = 0;
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.last?.rev === 1 && !c.running);
  type(2, 'one.tex', '\\undefinedthing');
  await until(() => c.info().error);
  await until(() => !c.running);
  type(3, 'one.tex', 'Good again.');
  await until(() => c.last?.rev === 3 && !c.running);
  await c.ahead?.arrival;
  assert.deepEqual(readdirSync(at('work')).filter((name) => /\.pass$/.test(name)), []);
});

test('a first compile gives way to newer text between two passes', opts, async (t) => {
  const slow = '\\directlua{local e = os.clock() + 1.5; while os.clock() < e do end}';
  const { c, runs, type, says, lands } = await book(t, { one: `${slow}\\label{here}On page \\pageref{here}.` });
  c.noteWindow('one.tex', 1);
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.runningJob?.latex);
  type(2, 'one.tex', '\\label{here}Typed on page \\pageref{here}.');
  await lands(2);
  assert.match(says(), /Typed on page 1/);
  assert.equal(c.last.passes, 1, 'it goes on from the pass that was made');
  assert.equal(runs(), 2);
});

test('a chapter Live moves to gives way to what is typed there, once, while its second pass is not begun', opts, async (t) => {
  const { c, at, runs, dropped, type, says, lands } = await book(t, { two: '\\label{there}On page \\pageref{there}.' });
  // (a preamble of a second, and a file it opens last)
  writeFileSync(at('doc', 'style.tex'), '\\directlua{local e = os.clock() + 1; while os.clock() < e do end}\\makeindex\n');
  c.idleMs = 0;
  c.cooldownFactor = 0;
  c.noteWindow('one.tex', 1);
  c.schedule(root, 1, { firstPaper: true });
  await lands(1);
  // an edit that moves nothing is there when its one pass is over
  type(2, 'one.tex', 'The first chapter, typed in.');
  await lands(2);
  assert.match(says(), /first chapter, typed in/);
  assert.equal(c.last.passes, 1);
  assert.ok(c.last.ms - c.preambleMs < 800, `not when a preamble more is read (${c.last.ms} ms, ${Math.round(c.preambleMs)} of them the preamble)`);
  const before = runs();
  c.noteWindow('two.tex', 3);
  type(3, 'two.tex', '\\label{new}On page \\pageref{new}.');
  await until(() => c.runningJob?.rev === 3 && c.ahead);
  type(4, 'two.tex', '\\label{new}Typed on page \\pageref{new}.');
  const seen = new Set();
  await until(() => seen.add(c.last.rev) && c.last.rev === 4 && !c.running);
  assert.ok(!seen.has(3), 'the text before it is not brought to its end');
  assert.match(says(), /Typed on page 1/);
  assert.equal(c.last.passes, 1, 'it goes on from the pass that was made');
  assert.ok(runs() - before <= 3, 'and from the preamble read for the second');
  assert.equal(dropped(), 0, 'none was read for nothing');
});

test('a preamble half read when the paper is there is read on for the next edit, and writes over nothing', opts, async (t) => {
  const { c, at, runs, dropped, type, says, lands } = await book(t);
  writeFileSync(at('doc', 'style.tex'), '\\directlua{local e = os.clock() + 1.5; while os.clock() < e do end}\\newwrite\\late\\makeindex\n');
  c.idleMs = 0;
  c.cooldownFactor = 0;
  c.schedule(root, 1, { firstPaper: true });
  await lands(1);
  let held = null, stopped = null;
  const { hold } = CompileAhead.prototype;
  t.mock.method(CompileAhead.prototype, 'hold', async function () {
    await hold.call(this);
    held = this;
    stopped = execFileSync('ps', ['-o', 'state=', '-p', String(this.child.pid)], { encoding: 'utf8' }).trim();
  });
  type(2, 'one.tex', '\\index{kept}The first chapter, typed in.');
  await until(() => c.last?.rev === 2 && !c.running);
  assert.match(stopped, /^T/);
  assert.equal(held, c.ahead, 'it is still the next one');
  assert.equal(held.held, false);
  assert.match(readFileSync(at('work', 'canon.ind'), 'utf8'), /kept/, 'the index is of what the run wrote');
  assert.match(says(), /typed in/);
  await until(() => held.state === 'gate');
  const before = runs();
  type(3, 'one.tex', '\\index{kept}Typed again.');
  await lands(3);
  assert.match(says(), /Typed again/);
  assert.equal(runs(), before + 1);
  assert.equal(dropped(), 0);
  assert.deepEqual(readdirSync(at('work')).filter((name) => /\.pass$/.test(name)), []);
});

test('where a run cannot be stopped (Windows), a preamble half read is dropped and the paper lands', opts, async (t) => {
  const { c, at, type, says, lands } = await book(t);
  writeFileSync(at('doc', 'style.tex'), '\\directlua{local e = os.clock() + 1.5; while os.clock() < e do end}\\newwrite\\late\\makeindex\n');
  c.idleMs = 0;
  c.cooldownFactor = 0;
  c.schedule(root, 1, { firstPaper: true });
  await lands(1);
  let asked = null;
  const { hold } = CompileAhead.prototype;
  t.mock.method(CompileAhead.prototype, 'hold', async function () {
    asked = this;
    const { child } = this, kill = child.kill.bind(child);
    child.kill = (signal) => {
      if (signal === 'SIGSTOP') throw Object.assign(new TypeError('Unknown signal: SIGSTOP'), { code: 'ERR_UNKNOWN_SIGNAL' });
      return kill(signal);
    };
    await hold.call(this);
  });
  type(2, 'one.tex', '\\index{kept}The first chapter, typed in.');
  await until(() => c.last?.rev === 2 && !c.running);
  assert.equal(asked?.state, 'ended');
  assert.notEqual(asked, c.ahead);
  assert.equal(c.lastError ?? null, null);
  assert.match(says(), /typed in/);
  assert.match(readFileSync(at('work', 'canon.ind'), 'utf8'), /kept/);
  type(3, 'one.tex', '\\index{kept}Typed again.');
  await lands(3);
  assert.match(says(), /Typed again/);
});

test('what was typed while Live moved to a chapter does not wait out the cost of its first compile', opts, async (t) => {
  const slow = '\\directlua{local e = os.clock() + 1; while os.clock() < e do end}';
  const { c, type, says } = await book(t);
  c.noteWindow('one.tex', 1);
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.last?.rev === 1 && !c.running);
  Object.assign(c, { pressure: 'authority', cooldownFactor: 60 });
  c.baselineGaveWay = true;
  c.noteWindow('two.tex', 2);
  c.baselineGaveWay = true; // (it has given way once: this text lands)
  type(2, 'two.tex', `${slow}The second chapter.`);
  await until(() => c.runningJob?.rev === 2);
  type(3, 'two.tex', 'The second chapter, typed in.');
  const landed = [];
  await until(() => {
    if (landed.at(-1)?.rev !== c.last.rev) landed.push(c.last);
    return c.last.rev === 3 && !c.running;
  });
  assert.equal(c.openingCatchupSpent, landed.find(({ rev }) => rev === 2)?.id);
  assert.match(says(), /second chapter, typed in/);
});

test('a chapter of an earlier session settles in one pass', opts, async (t) => {
  const one = '\\label{here}On page \\pageref{here}.';
  const { c, at, says, lands } = await book(t, { one, two: 'Nothing to look up.' });
  const open = async (renderer, chapter) => {
    await renderer.resetDocument(at('doc'), at('over'));
    renderer.partOfBook = true;
    renderer.idleMs = 0;
    renderer.cooldownFactor = 0;
    renderer.restoreProjectSeeds(at('doc', 'main.tex'), root);
    renderer.noteWindow(chapter, 1);
    renderer.schedule(root, 1, { firstPaper: true });
    await until(() => renderer.last?.rev === 1 && !renderer.running);
    return renderer.last;
  };
  assert.equal((await open(c, 'one.tex')).passes, 2);
  c.noteWindow('two.tex', 2);
  c.schedule(`${root}%\n`, 2);
  await lands(2);
  c.dispose();
  const again = async (chapter) => {
    const next = new CanonicalRenderer({ workDir: at('work'), debounceMs: 0 });
    t.after(() => next.dispose());
    return { next, last: await open(next, chapter) };
  };
  const { next, last } = await again('one.tex');
  assert.equal(last.passes, 1);
  assert.match(execFileSync('pdftotext', [last.pdf, '-'], { encoding: 'utf8' }), /On page 1/);
  next.dispose();
  // what was kept stops the run: it is made from nothing, and kept anew
  const dir = at('work', 'aux-seeds', 'windows');
  const broken = '\\relax\n\\nothingofthisname\n';
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...stored, files: { ...stored.files, aux: broken } }));
  }
  const third = await again('one.tex');
  assert.equal(third.last.passes, 2);
  assert.ok(readdirSync(dir).some((name) => /newlabel/.test(readFileSync(path.join(dir, name), 'utf8'))));
});

test('the chapter it compiles is only named late: the compile goes on', opts, async (t) => {
  const { c, runs, lands } = await book(t, { one: '\\directlua{local e = os.clock() + 1; while os.clock() < e do end}Slow.' });
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.runningJob?.latex);
  c.noteWindow('one.tex', 1);
  await lands(1);
  assert.equal(runs(), c.last.passes);
});

test('a chapter that \\include reads: a label moved since the last session is looked up again', opts, async (t) => {
  const source = ['\\documentclass{article}', '\\begin{document}', '\\include{one}', '\\end{document}', ''].join('\n');
  const { c, at } = await book(t, { one: 'See \\ref{here}.\n\\section*{Same}\n\\stepcounter{equation}\\begin{equation}\\label{here}x\\end{equation}' });
  const open = async (renderer) => {
    await renderer.resetDocument(at('doc'), at('over'));
    renderer.partOfBook = true;
    renderer.restoreProjectSeeds(at('doc', 'main.tex'), source);
    renderer.noteWindow('one.tex', 1);
    renderer.schedule(source, 1, { firstPaper: true });
    await until(() => renderer.last?.rev === 1 && !renderer.running);
    return execFileSync('pdftotext', [renderer.last.pdf, '-'], { encoding: 'utf8' });
  };
  assert.match(await open(c), /See 2\./);
  c.dispose();
  writeFileSync(at('doc', 'one.tex'), readFileSync(at('doc', 'one.tex'), 'utf8').replace('\\stepcounter{equation}', ''));
  const next = new CanonicalRenderer({ workDir: at('work'), debounceMs: 0 });
  t.after(() => next.dispose());
  assert.match(await open(next), /See 1\./);
});

test('a run typing holds goes on once a viewer waits for its page', opts, async (t) => {
  const { c, type } = await book(t);
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.last?.rev === 1 && !c.running);
  Object.assign(c, { pressure: 'authority', preambleMs: 60_000, idleMs: 60_000 });
  c.deferAuthority(60_000);
  type(2, 'one.tex', 'The first chapter, waited for.');
  await until(() => c.ahead);
  assert.equal(c.authorityPausedPids.size, 1);
  assert.equal(c.compileAhead(root), c.ahead);
  assert.equal(c.authorityPausedPids.size, 1);
  c.compileAhead(root, { background: false });
  assert.equal(c.authorityPausedPids.size, 0);
  await until(() => c.ahead?.state === 'gate');
});

test('a run held for the paper beside it does not go on because typing is over, and can be ended', opts, async (t) => {
  const { c, at } = await book(t);
  writeFileSync(at('doc', 'style.tex'), '\\directlua{local e = os.clock() + 1; while os.clock() < e do end}\n');
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.last?.rev === 1 && !c.running);
  await c.ahead?.stop();
  c.ahead = null;
  c.pressure = 'authority';
  const ahead = c.compileAhead(`${root}%\n`), stopped = () => /^T/.test(execFileSync('ps', ['-o', 'state=', '-p', String(ahead.child.pid)], { encoding: 'utf8' }));
  await ahead.hold();
  assert.ok(stopped());
  c.deferAuthority(100);
  assert.equal(c.authorityPausedPids.size, 1);
  await until(() => !c.authorityPausedPids.size);
  assert.ok(stopped(), 'typing is over, the paper is not there');
  await ahead.stop();
  assert.equal(ahead.state, 'ended');
});

test('a work directory that takes no file: the compile says so, nothing is thrown', opts, async (t) => {
  const { c, at } = await book(t);
  c.schedule(root, 1, { firstPaper: true });
  await until(() => c.last?.rev === 1 && !c.running);
  rmSync(at('work', 'canon.tex'), { force: true });
  mkdirSync(at('work', 'canon.tex'));
  assert.equal(c.compileAhead(`${root}%\n`), null);
  rmSync(at('work', 'canon.tex'), { recursive: true });
});

test('a file an earlier engine left aside is not put over the one this run writes', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-ahead-left-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (name) => path.join(dir, name);
  const idle = () => Object.assign(new Promise(() => {}), { child: { pid: 0, stdout: new EventEmitter(), stdin: new EventEmitter() } });
  const run = (writes) => new CompileAhead({ text: 'root', run: idle(), kill() {}, inputEpoch: 0, furnitureWatch: '', now: () => 0, dir, writes });
  for (const name of ['canon.log', 'canon.pdf']) writeFileSync(at(name), `${name} of the first`);
  // (that engine ended while its run was held: nobody took the name off again)
  writeFileSync(at('canon.pdf.ahead'), 'the head of a PDF');
  const first = run(['canon.log', 'canon.pdf']), second = run(first.writes);
  second.hold = async () => { second.held = true; };
  const giveBack = first.makeWay(() => {
    writeFileSync(at('canon.log'), 'canon.log of the second'); // its PDF is not open yet
    return second;
  });
  await giveBack(false);
  assert.equal(readFileSync(at('canon.pdf'), 'utf8'), 'canon.pdf of the first');
  rmSync(at('canon.pdf'));
  writeFileSync(at('canon.pdf'), 'canon.pdf of the second');
  second.takeNames();
  assert.equal(readFileSync(at('canon.log'), 'utf8'), 'canon.log of the second');
  assert.equal(readFileSync(at('canon.pdf'), 'utf8'), 'canon.pdf of the second');
});
