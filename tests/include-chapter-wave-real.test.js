// A book whose chapters are read with \include, the production server and
// the Live iframe; a short burst typed in the middle of the second chapter's
// file. A change in a file read with \include made the shipping chain ask
// for a new baseline every time (resume: dependency-reboot-required), so the
// exact image of the typed text was the next canonical compile's: 7-18 s on a
// 69-page book, against 0.5-1.2 s for the same chapters read with \input.
// Whatever the provisional sheet cannot draw (text inside a tcolorbox) stayed
// as it was for that long, on some pages of a chapter and not on others.
//
// Rule: the chapter is one replay unit, as a file read with \input is, and
// so is a chapter for a file the chapter itself reads (a section file). With
// the caret in such a file a process waits at the boundary before the
// chapter; the burst is replayed from there, and the sheet typed on shows
// the exact image of the typed revision, with every letter, without a
// canonical compile. The replay's outputs are those of the certified run
// (the wave is not refused), and no replay writes into a chapter .aux of the
// run it was forked from.
//
// The canonical compile is held off (TDOM_CANON_IDLE) so that only the wave
// can confirm the sheet. Run next to a host checkout:
//   TDOM_REAL_HOST=<TeX64 host dir>      (default ../TeX64-Pro)
//   TDOM_REAL_HOST_MODULES=<dir>         where playwright and pdfjs-dist resolve (default: the host)
//   TDOM_REAL_BROWSER_CHANNEL=chrome     an installed browser instead of Playwright's own
//   TDOM_TYPING_ENGINE=<engine dir>      run the same driver against another tree
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const engine = process.env.TDOM_TYPING_ENGINE || here;
const host = process.env.TDOM_REAL_HOST || path.resolve(here, '../TeX64-Pro');
const modules = process.env.TDOM_REAL_HOST_MODULES || host;
const hostRequire = createRequire(path.join(modules, 'package.json'));
const ready = existsSync(path.join(host, 'Resources/web')) && existsSync(path.join(modules, 'node_modules/playwright'));

async function until(read, label, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await sleep(60);
  } while (Date.now() < deadline);
  assert.fail(label);
}

async function boot(t, project) {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: engine, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), TDOM_WORKDIR: path.join(project, 'work'),
      TDOM_MAX_CHECKPOINTS: '8', DEVELOPER_DIR: process.env.DEVELOPER_DIR || '/Library/Developer/CommandLineTools',
      TDOM_SAMPLE: 'demo-lua.tex', TDOM_SHIP: '1', TDOM_SHIP_PRIVATE_PDF: '1',
      TDOM_CANONICAL_ANCHOR: '1', TDOM_ISO_REAL_FORK: '1', TDOM_CANON_IDLE: '30000',
      TDOM_HOST_WEB_ROOT: path.join(host, 'Resources/web'),
      TDOM_PDFJS_PATH: hostRequire.resolve('pdfjs-dist/legacy/build/pdf.mjs') },
  });
  let log = '';
  const append = (chunk) => { log = (log + chunk).slice(-65_536); };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([exited, sleep(5500, null, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL');
    }
  });
  const origin = 'http://127.0.0.1:' + port;
  await until(async () => {
    if (child.exitCode !== null) assert.fail(log);
    return fetch(origin + '/status').then((response) => response.ok, () => false);
  }, 'server did not listen');
  const request = async (url, body) => {
    const response = await fetch(origin + url, body === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.ok(response.ok, url + ' ' + response.status + ' ' + (response.ok ? '' : await response.text()));
    return response.json();
  };
  return { origin, request };
}

const para = (tag) => Array.from({ length: 6 }, (_, i) =>
  `${tag}${i + 1} The survey team read each gauge twice and wrote both values in the register before moving on to the next station along the ridge.`).join(' ');
const root = String.raw`\documentclass{report}
\begin{document}
\tableofcontents
\include{chapters/one}
\include{chapters/two}
\include{chapters/three}
\end{document}
`;
const chapters = {
  one: `\\chapter{One}\\label{ch:one}\n${para('A')}\n\n\\clearpage\n\\section{Slopes}\\label{sec:slopes}\n${para('B')}\n`,
  two: `\\chapter{Two}\\label{ch:two}\nAs chapter~\\ref{ch:one} and section~\\ref{sec:ridge} say. ${para('C')}\n\n\\clearpage\n\n` +
    `\\input{chapters/stations}\n\n\\clearpage\n\\section{Returns}\nThe returns begin here and go on. ${para('E')}\n`,
  // (a section of chapter two, in a file of its own)
  stations: `\\section{Stations}\\label{sec:stations}\nThe readings begin here and go on. ${para('D')}\n`,
  three: `\\chapter{Three}\nSee section~\\ref{sec:stations} on page~\\pageref{sec:stations}. ${para('F')}\n\n\\section{Ridge}\\label{sec:ridge}\n${para('G')}\n`,
};
const typed = ' zaqe wixo ruvy';
// (contents, two sheets of chapter one, then chapter two: three sheets)
const chapterFirstSheet = 4;
const pages = 7;
const places = [
  { where: 'the chapter\'s own file', file: 'two', needle: 'The returns begin here', sheet: 6 },
  { where: 'a file the chapter reads', file: 'stations', needle: 'The readings begin here', sheet: 5 },
];

for (const { where, file, needle, sheet } of places) test(`a burst typed in a chapter read with \\include (${where}) is confirmed by the shipping wave replayed from the chapter's start`, {
  skip: !ready && `no host checkout with playwright at ${host}`, timeout: 300_000,
}, async (t) => {
  const { chromium } = hostRequire('playwright');
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-include-wave-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'main.tex');
  const chapterPath = path.join(dir, 'chapters', `${file}.tex`);
  mkdirSync(path.join(dir, 'chapters'));
  writeFileSync(filePath, root);
  for (const [name, text] of Object.entries(chapters)) writeFileSync(path.join(dir, 'chapters', `${name}.tex`), text);
  const { origin, request } = await boot(t, dir);
  const channel = process.env.TDOM_REAL_BROWSER_CHANNEL;
  const browser = await chromium.launch(channel ? { channel, headless: true }
    : { headless: true, args: ['--single-process', '--no-zygote', '--in-process-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 950, height: 1050 } });
  await page.addInitScript(() => {
    window.addEventListener('message', ({ data, source }) => {
      if (data?.source === 'tdom-embed' && data.action === 'reset-pending') {
        source.postMessage({ source: 'tdom-host', activationId: 'wave', action: 'reset-ack', documentEpoch: data.documentEpoch }, '*');
      }
    });
  });
  await page.route(origin + '/wave-host', (route) => route.fulfill({ contentType: 'text/html',
    body: '<style>*{margin:0}iframe{border:0;width:100vw;height:100vh}</style><iframe></iframe>' }));
  await page.goto(origin + '/wave-host');
  await request('/open', { filePath, projectRoot: dir, text: root });
  await page.locator('iframe').evaluate((e) => { e.src = '/?embed=1&theme=light&activationId=wave'; });
  const frame = await until(() => page.frames().find((f) => f.url().includes('embed=1')), 'preview frame');
  const settled = () => until(async () => {
    const s = await request('/status');
    return !s.busy && !s.canonical?.inFlight && s.canonical?.rev === s.srcRev && s.canonical?.pageCount === pages &&
      s.shipping?.baselineReady && s.shipping.done && !(s.rescue?.queued > 0) && !s.rescue?.pumping ? s : null;
  }, 'the document did not settle', 120_000);
  await settled();
  await frame.evaluate((n) => document.querySelector(`#pages > .page[data-page="${n}"]`)?.scrollIntoView({ block: 'start', behavior: 'instant' }), sheet);
  const exactNow = () => frame.evaluate((n) => {
    const p = document.querySelector(`#pages > .page[data-page="${n}"]`);
    const img = p?.querySelector('img.canon');
    return p?.classList.contains('is-final') && img?.complete && img.naturalWidth
      ? { src: p.dataset.canonPresentedSrc ?? null, rev: Number(p.dataset.canonPresentedRev) } : null;
  }, sheet);
  await until(exactNow, 'the sheet never showed its exact image');
  let text = chapters[file];
  const at = text.indexOf(needle) + needle.length;
  // the caret in the chapter's file: a process is left at the boundary before the chapter
  await request('/warm', { offset: at, filePath: chapterPath });
  await until(async () => (await request('/status')).shipping?.checkpointPages?.includes(chapterFirstSheet - 1),
    `no process was left before the chapter (${JSON.stringify((await request('/status')).shipping?.checkpointPages)})`, 20_000);
  const before = await settled();
  for (let i = 0; i < typed.length; i++) {
    const started = Date.now();
    text = text.slice(0, at + i) + typed[i] + text.slice(at + i);
    await request('/edit', { start: 0, end: 0, text: '', overlays: [{ filePath: chapterPath, text }] });
    await sleep(Math.max(0, 65 - (Date.now() - started)));
  }
  const lastKeyAt = Date.now();
  const finalRev = (await request('/status')).srcRev;
  assert.ok(finalRev > before.srcRev);
  const shown = await until(async () => {
    const now = await exactNow();
    return now && now.rev >= finalRev ? now : null;
  }, `the typed revision's exact image was not shown (${JSON.stringify((await request('/status')).shipping?.rejectReason)})`, 15_000);
  const confirmedMs = Date.now() - lastKeyAt;
  const status = await request('/status');
  assert.ok(status.canonical?.rev < finalRev, `no canonical compile of the typed revision yet (canonical ${status.canonical?.rev}, source ${finalRev}; the wave: ${JSON.stringify(status.shipping?.rejectReason)}, shown ${shown.src})`);
  const ship = /^\/ship\/(\d+)\.svg\?g=(\d+)&r=(\d+)/.exec(shown.src ?? '');
  assert.ok(ship, `the image is the shipping chain's (${shown.src})`);
  const glyphs = await request(`/ship-glyphs?page=${ship[1]}&g=${ship[2]}&r=${ship[3]}`);
  const read = (glyphs.glyphs ?? []).map((g) => g.text ?? g.ch ?? g.c ?? '').join('').replace(/[\s-]/g, '');
  assert.ok(read.includes((needle + typed).replace(/\s/g, '')), 'with every letter typed');
  assert.equal(status.shipping.waveFromPage, chapterFirstSheet, 'replayed from the chapter\'s first sheet');
  // the replay reaches the end of the document, or the run it meets, with the outputs of the certified run
  const ended = await until(async () => {
    const s = await request('/status');
    return s.shipping?.waveReady || s.shipping?.rejectReason ? s : null;
  }, 'the wave was neither settled nor refused', 30_000);
  assert.equal(ended.shipping.rejectReason, null, 'the wave is not refused');
  assert.equal(ended.shipping.gen > 0 && ended.shipping.baselineReady, true, 'and the chain was not started again');
  const count = (file, re) => (readFileSync(path.join(dir, 'work', 'ship', file), 'utf8').match(re) ?? []).length;
  assert.equal(count('chapters/one.aux', /\\@setckpt\{chapters\/one\}/g), 1,
    'no replay wrote the end of chapter one into the .aux of the run it was forked from');
  assert.equal(count('chapters/two.aux', /\\@setckpt\{chapters\/two\}/g), 1, 'nor the typed chapter\'s');
  t.diagnostic(`last key to the exact image of its revision: ${confirmedMs} ms (rev ${shown.rev}, ${shown.src}, from sheet ${status.shipping.waveFromPage})`);
});
