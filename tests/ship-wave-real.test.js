// tex64-internal #148: the production server and the Live iframe, a short
// burst typed on sheet 2 of three. The shipping chain's exact images of the
// typed revision reach the frame within two seconds (SSE ship-wave) and were
// mounted, but each page of the wave kept its provisional layer on top until
// the next canonical compile decided it again: on the 18-page decorated
// document of the issue, whose canonical waits out a 14 s idle window, the
// page was confirmed 16.5 s after the last key (dev bb0fbce; 1.7 s with the
// wave's pages decided as they are mounted, web/app.js tryCommitShipWaveBatch).
//
// Rule: once the wave of the last typed revision is in, the edited sheet
// shows that revision's exact image, with every letter typed, without a
// canonical compile; it never goes back to an exact image of an earlier
// revision; and the reader's place does not move.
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
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  // (the production server's configuration; the authority compile after an
  // edit waits out half a minute of quiet)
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
const source = String.raw`\documentclass{article}
\begin{document}
\section{First sheet}
` + `${para('A')}\n\n\\clearpage\n\\section{Second sheet}\nThe readings begin here TYPEDAT and go on. ${para('B')}\n\n${para('C')}\n\n` +
  `\\clearpage\n\\section{Third sheet}\n${para('D')}\n\\end{document}\n`;
const needle = 'The readings begin here';
const typed = ' zaqe wixo ruvy';
const sheet = 2;

test('the sheet typed on shows the exact image of the typed revision as soon as its shipping wave is in (#148)', {
  skip: !ready && `no host checkout with playwright at ${host}`, timeout: 240_000,
}, async (t) => {
  const { chromium } = hostRequire('playwright');
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-ship-wave-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'main.tex');
  writeFileSync(filePath, source);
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
  await request('/open', { filePath, projectRoot: dir, text: source });
  await page.locator('iframe').evaluate((e) => { e.src = '/?embed=1&theme=light&activationId=wave'; });
  const frame = await until(() => page.frames().find((f) => f.url().includes('embed=1')), 'preview frame');
  const settled = () => until(async () => {
    const s = await request('/status');
    return !s.busy && !s.canonical?.inFlight && s.canonical?.rev === s.srcRev && s.canonical?.pageCount === 3 &&
      s.shipping?.baselineReady && !(s.rescue?.queued > 0) && !s.rescue?.pumping ? s : null;
  }, 'the document did not settle', 90_000);
  await settled();
  await frame.evaluate((n) => document.querySelector(`#pages > .page[data-page="${n}"]`)?.scrollIntoView({ block: 'start', behavior: 'instant' }), sheet);
  const exactNow = () => frame.evaluate((n) => {
    const p = document.querySelector(`#pages > .page[data-page="${n}"]`);
    const img = p?.querySelector('img.canon');
    return p?.classList.contains('is-final') && img?.complete && img.naturalWidth
      ? { src: p.dataset.canonPresentedSrc ?? null, rev: Number(p.dataset.canonPresentedRev) } : null;
  }, sheet);
  await until(exactNow, 'the sheet never showed its exact image');
  await sleep(1200);
  const before = await settled();
  // what each painted frame shows on the sheet
  await frame.evaluate((n) => {
    window.waveFrames = [];
    let last;
    const visible = (e) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    function tick() {
      const p = document.querySelector(`#pages > .page[data-page="${n}"]`);
      const img = p?.querySelector('img.canon');
      const exact = Boolean(p?.classList.contains('is-final') && img?.complete && img.naturalWidth && visible(img));
      const state = { exact, rev: exact ? Number(p.dataset.canonPresentedRev) : null, src: exact ? p.dataset.canonPresentedSrc ?? null : null,
        scroll: Math.round(document.querySelector('#pages')?.scrollTop ?? window.scrollY) };
      const key = JSON.stringify(state);
      if (key !== last) { last = key; window.waveFrames.push({ at: Date.now(), ...state }); }
      requestAnimationFrame(tick);
    }
    tick();
  }, sheet);
  const at = source.indexOf(needle) + needle.length;
  for (let i = 0; i < typed.length; i++) {
    const started = Date.now();
    await request('/edit', { start: at + i, end: at + i, text: typed[i] });
    await sleep(Math.max(0, 65 - (Date.now() - started)));
  }
  const lastKeyAt = Date.now();
  const finalRev = (await request('/status')).srcRev;
  assert.ok(finalRev > before.srcRev);
  // the wave of the last revision confirms the sheet; the canonical compile has not run
  const shown = await until(async () => {
    const now = await exactNow();
    return now && now.rev >= finalRev ? now : null;
  }, 'the typed revision\'s exact image was not shown', 15_000);
  const confirmedMs = Date.now() - lastKeyAt;
  const status = await request('/status');
  assert.ok(status.canonical?.rev < finalRev, `no canonical compile of the typed revision yet (canonical ${status.canonical?.rev}, source ${finalRev})`);
  const ship = /^\/ship\/(\d+)\.svg\?g=(\d+)&r=(\d+)/.exec(shown.src ?? '');
  assert.ok(ship, `the image is the shipping chain's (${shown.src})`);
  const glyphs = await request(`/ship-glyphs?page=${ship[1]}&g=${ship[2]}&r=${ship[3]}`);
  const text = (glyphs.glyphs ?? []).map((g) => g.text ?? g.ch ?? g.c ?? '').join('').replace(/[\s-]/g, '');
  assert.ok(text.includes((needle + typed).replace(/\s/g, '')), 'with every letter typed');
  await sleep(500);
  const frames = await frame.evaluate(() => window.waveFrames);
  const stale = frames.filter((f) => f.at >= lastKeyAt && f.exact && f.rev < finalRev);
  assert.deepEqual(stale, [], 'no exact image of an earlier revision after the last key');
  assert.deepEqual([...new Set(frames.map((f) => f.scroll))].length, 1, `the reader's place does not move (${[...new Set(frames.map((f) => f.scroll))].join(' ')})`);
  t.diagnostic(`last key to the exact image of its revision: ${confirmedMs} ms (rev ${shown.rev}, ${shown.src})`);
});
