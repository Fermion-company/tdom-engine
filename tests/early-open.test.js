// What is typed in a book whose chapter is still being opened, through the
// server as the app asks it (docs/10 §10.4v): in the chapter it opens with,
// and in one the reader went to while it opened, which Live moves to next.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { pageWords } from '../engine/early-ink.js';
import { texReady } from './helpers/paper-compare.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// (a chapter that takes its time, as one of a book does)
const NOUNS = 'river mountain letter garden window station harbour violin orchard lantern bridge market winter engine paper forest island mirror compass blanket'.split(' ');
const para = (tag, n) => `\\slow\n\n${tag} begins here. ${Array.from({ length: 45 }, (_, i) => `${NOUNS[(i * 7 + n * 3 + i * i * n) % NOUNS.length]}${i % 9 === 8 ? '.' : ''}`).join(' ')}.`;
const chapter = (name, count) => `\\section{Chapter ${name}}\n\n${Array.from({ length: count }, (_, i) => para(`${name}${i + 1}`, i + name.charCodeAt(0))).join('\n\n')}\n`;
const book = '\\documentclass{article}\n\\newcommand\\slow{{\\count255=0 \\loop\\advance\\count255 by 1 \\ifnum\\count255<1500000 \\repeat}}\n\\begin{document}\n\\include{one}\n\\include{two}\n\\include{three}\n\\end{document}\n';

async function startServer(t, work) {
  const port = await new Promise((resolve, reject) => {
    const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), TDOM_SAMPLE: 'demo-lua.tex', TDOM_REOPEN_PREVIEW: '1', TDOM_ISO_REAL_FORK: '1', TDOM_WORKDIR: work, TDOM_MAX_CHECKPOINTS: '8' } });
  let output = '';
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  });
  for (let i = 0; !output.includes('listening on'); i++) {
    assert.ok(child.exitCode === null && i < 1200, `server did not start:\n${output}`);
    await delay(100);
  }
  return { base: `http://127.0.0.1:${port}`, output: () => output };
}

// every event the viewer is sent, as it comes
async function listen(t, base) {
  const stop = new AbortController(), events = [];
  t.after(() => stop.abort());
  const { body } = await fetch(`${base}/events`, { signal: stop.signal });
  void (async () => {
    let carry = '';
    const decoder = new TextDecoder();
    for await (const chunk of body) {
      const parts = (carry + decoder.decode(chunk, { stream: true })).split('\n\n');
      carry = parts.pop();
      for (const part of parts) {
        const data = part.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5)).join('\n');
        if (data) events.push(JSON.parse(data));
      }
    }
  })().catch(() => { /* stopped */ });
  return events;
}

async function until(check, what, ms = 60_000) {
  for (const end = performance.now() + ms; ;) {
    const value = check();
    if (value) return value;
    assert.ok(performance.now() < end, `timed out: ${what()}`);
    await delay(20);
  }
}

// The book built, and being opened with its first chapter as the app does it.
async function openBook(t, readerAt, paragraphs = 9) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tdom-early-open-')));
  const text = { one: chapter('B', paragraphs), two: chapter('C', 9), three: chapter('D', 3) };
  const file = (name) => path.join(dir, `${name}.tex`);
  writeFileSync(file('main'), book);
  for (const name of Object.keys(text)) writeFileSync(file(name), text[name]);
  for (const name of ['main', ...Object.keys(text)]) utimesSync(file(name), Date.now() / 1000 - 60, Date.now() / 1000 - 60);
  execFileSync('lualatex', ['-interaction=batchmode', 'main.tex'], { cwd: dir, stdio: 'ignore' });
  const pdfPath = path.join(dir, 'main.pdf');
  const pages = pageWords(execFileSync('pdftotext', ['-bbox', pdfPath, '-'], { encoding: 'utf8' }));
  const sheetOf = (word) => pages.findIndex((page) => page.some((w) => w.text === word)) + 1;
  const first = ['B1', 'C1', 'D1'].map(sheetOf);
  const chapters = ['one', 'two', 'three'].map((name, i) => ({ chapter: `${name}.tex`, before: first[i] - 1, afterFrom: first[i + 1] ?? pages.length + 1 }));
  const outer = (i) => ({ pdfPath, pages: pages.length, ...chapters[i] });

  const { base, output } = await startServer(t, path.join(dir, 'work'));
  // (behind the server's own end: it writes there until then)
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = await listen(t, base);
  const post = (at, body) => fetch(base + at, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json());
  const surfaces = (seen) => events.filter((e) => e.kind === 'opening-patch').map((e) => e.surface).filter((s) => s && !s.pending && seen(s));

  // the app sends the root with every other chapter empty
  const stream = '01234567-89ab-cdef-0123-456789abcdef';
  const overlays = [{ filePath: file('two'), text: '' }, { filePath: file('three'), text: '' }];
  const opened = post('/open', { text: book, filePath: file('main'), projectRoot: dir, overlays, compactResponse: true,
    reopen: stream, reopenState: 2, book: { ...outer(0), chapters }, reader: { filePath: file('one'), offset: text.one.indexOf(readerAt) } });
  const type = (name, after, add) => {
    const i = text[name].indexOf(after) + after.length;
    return text[name].slice(0, i) + add + text[name].slice(i);
  };
  const reopen = async (seq, name, now) => {
    const body = { stream, seq, source: book, proof: { pdf: createHash('sha256').update(readFileSync(pdfPath)).digest('hex') },
      ...(seq ? { caret: [...now].findIndex((c, i) => c !== text[name][i]), file: file(name), others: [{ path: file(name), open: text[name], text: now }] } : {}) };
    for (;;) {
      const answer = await post('/reopen', body);
      if (!answer.waiting) return answer;
      await delay(50);
    }
  };
  const says = (from) => () => JSON.stringify(events.slice(from).map((e) => [e.kind, e.surface?.seq, e.surface?.pending, e.page ?? e.surface?.patch?.page, e.rows?.length]));
  const on = (at, from) => until(() => events.slice(from).find((e) => e.kind === 'chapter-patch' && e.page === at && e.rows.length), says(from));
  return { base, output, events, post, surfaces, stream, opened, type, reopen, text, file, outer, sheetOf, says, on };
}

for (const typedFirst of [true, false]) test(`typed words stand on the Build's sheet while a book goes to another chapter than it opened with, ${typedFirst ? 'typed while it opens' : 'typed once it is open'}`, { skip: !texReady && 'lualatex not installed', timeout: 240_000 }, async (t) => {
  const { base, output, events, post, surfaces, stream, opened, type, reopen, file, outer, sheetOf, says, on } = await openBook(t, 'B9 begins');
  // it is typed in the second chapter: the engine is opening with the first
  const typed = type('two', 'C4 begins', ' xi');
  assert.deepEqual(await reopen(0), { ready: true });
  if (typedFirst) assert.deepEqual(await reopen(1, 'two', typed), { ready: true });
  const { editStream } = await opened;
  assert.ok(editStream, output());

  // Live moves to it, as the app does: the first chapter's paper, the texts, the second's paper
  // (what was typed has been saved by then: the app has no text of its own to send for it)
  if (typedFirst) writeFileSync(file('two'), typed);
  await post('/outer', outer(0));
  const moving = await post('/edit', { stream: editStream, seq: 1, reader: { filePath: file('two'), offset: 0 }, opening: { stream, seq: typedFirst ? 1 : 0 },
    edits: [{ file: file('one'), full: '' }, { file: file('two'), remove: true }] });
  assert.ok(!moving.error, JSON.stringify(moving));
  await post('/outer', outer(1));
  let seq = 1;
  if (!typedFirst) await post('/edit', { stream: editStream, seq: ++seq, edits: [{ file: file('two'), full: typed }] });

  const at = sheetOf('C4'), patch = await on(at, 0);
  assert.match(patch.rows[0].image.svg, /<svg/);
  // one more word, before the chapter's own pages are there
  const seen = events.length;
  await post('/edit', { stream: editStream, seq: ++seq, edits: [{ file: file('two'), full: typed.replace('begins xi', 'begins xi xi') }] });
  await on(at, seen);
  await until(() => {
    const shown = surfaces((s) => s.patch?.page === at && s.patch.rows.length);
    return shown.length >= 2 && shown.at(-1).seq > shown[0].seq;
  }, () => `the app's own paper has them too: ${says(0)()}`, 20_000);

  // the chapter is laid out with what was typed, and the preview is over
  await until(() => events.some((e) => e.kind === 'reopen-end' && !e.waiting), says(0));
  const doc = await fetch(`${base}/doc`).then((r) => r.json());
  assert.ok(doc.mode === 'structured', `the chapter is served: ${JSON.stringify(doc).slice(0, 400)}`);
});

test('typed words stand on the Build\'s sheet when the book is open and its chapter is still being laid out', { skip: !texReady && 'lualatex not installed', timeout: 240_000 }, async (t) => {
  const { base, output, events, post, surfaces, stream, opened, type, reopen, file, outer, sheetOf, says, on } = await openBook(t, 'B1 begins', 40);
  assert.deepEqual(await reopen(0), { ready: true });
  const { editStream } = await opened;
  assert.ok(editStream, output());
  await post('/outer', outer(0));
  const doc = () => fetch(`${base}/doc`).then((r) => r.json());
  assert.equal((await doc()).layoutUnfinished, true, 'the open is done with the first page');
  const typed = type('one', 'B39 begins', ' xi'), at = sheetOf('B39');
  await post('/edit', { stream: editStream, seq: 1, reader: { filePath: file('one'), offset: typed.indexOf(' xi') }, opening: { stream, seq: 0 },
    edits: [{ file: file('one'), full: typed }] });
  const patch = await on(at, 0);
  assert.match(patch.rows[0].image.svg, /<svg/);
  await until(() => surfaces((s) => s.patch?.page === at && s.patch.rows.length).length, () => `the app's own paper has them too: ${says(0)()}`, 20_000);
  for (let left = 300; (await doc()).layoutUnfinished; left--) {
    assert.ok(left, 'the chapter is laid out');
    await delay(100);
  }
});
