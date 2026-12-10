// Does every page of a chapter take the keys typed on it? The production server and the Live
// iframe, a project whose root reads its chapters with \include or \input, a burst of keys at
// every marked place of ONE file (the keys reach the engine as the host sends them: the file's
// text as an overlay of /edit).
//   node tools/live-pages.mjs <engine dir> <modules dir> <host web root> <project dir> <root file> <file> [keys=3] [gapMs=150]
// <modules dir> holds node_modules with playwright (the installed Chrome is used); <host web root>
// is the host app's Resources/web. Starts ONE server with one engine: run it alone (AGENTS.md).
// The places are the markers `Mk###` in the file's text (tools/gen-include-book.mjs writes them).
// One JSON line per place: the sheet, shownMs (last key -> the whole token readable on the sheet's
// provisional text), exactMs (last key -> the exact image of that revision, `by` ship or
// canonical), paper (`ok` when the certified PDF of the last revision has the token after its
// marker, on the same sheet).
// Switches (environment): PAGES_PICK=sheet types at one marker per sheet and context, PAGES_ONLY=
// Mk012,Mk040 at those alone. PAGES_WINDOW=<the host's electron/services/live-preview-window.cjs>
// hands the document over as TeX64 does past its Live length: a Build beside the root, every
// other chapter emptied. PAGES_NEAR=<n> has the watcher in the page read only the sheets within
// n of the typed one: reading every sheet on every frame slows the page being measured as the
// session goes on. PAGES_CARET=0 leaves the caret where it was; PAGES_LOOK_MS rests that long
// before a burst; PAGES_SETTLE=canonical for a document that is not structured; PAGES_SHOWN_MS
// and PAGES_EXACT_MS are the waits. For finding where time goes: PAGES_SHIP=1 logs the shipping
// chain's state through the burst, PAGES_STAGE=1 the page's staging, PAGES_SCROLLDBG=1 its
// scrolls, PAGES_SERVER_LOG=<file> keeps the server's output, PAGES_PROF=1 profiles the server,
// PAGES_NODE_ARGS passes flags to it, PAGES_KEEP=1 keeps the working directory.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [ENGINE, MODULES, WEBROOT, PROJECT, ROOT, CHAPTER, KEYS = '3', GAP = '150'] = process.argv.slice(2);
const require = createRequire(path.join(MODULES, 'package.json'));
const { chromium } = require('playwright');
const dir = mkdtempSync(path.join(tmpdir(), 'tdom-pages-'));
const project = path.join(dir, 'project');
cpSync(PROJECT, project, { recursive: true });
const rootPath = path.join(project, ROOT);
const chapterPath = path.join(project, CHAPTER);
const rootSource = readFileSync(rootPath, 'utf8');
let chapterText = readFileSync(chapterPath, 'utf8');

const reservation = createServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const { port } = reservation.address();
await new Promise((resolve) => reservation.close(resolve));
const log = process.env.PAGES_SERVER_LOG;
const child = spawn(process.execPath, [...(process.env.PAGES_NODE_ARGS ? process.env.PAGES_NODE_ARGS.split(' ') : []), ...(process.env.PAGES_PROF ? ['--cpu-prof', '--cpu-prof-interval', '2000', '--cpu-prof-dir', process.env.PAGES_PROF] : []), 'server.js'], {
  cwd: ENGINE, detached: true, stdio: ['ignore', log ? openSync(log, 'w') : 'ignore', log ? openSync(log + '.err', 'w') : 'ignore'],
  env: { ...process.env, PORT: String(port), TDOM_WORKDIR: path.join(dir, 'work'),
    TDOM_MAX_CHECKPOINTS: process.env.TDOM_MAX_CHECKPOINTS || '8',
    DEVELOPER_DIR: process.env.DEVELOPER_DIR || '/Library/Developer/CommandLineTools',
    TDOM_SAMPLE: 'demo-lua.tex', TDOM_SHIP: '1', TDOM_SHIP_PRIVATE_PDF: '1',
    TDOM_CANONICAL_ANCHOR: '1', TDOM_ISO_REAL_FORK: '1',
    TDOM_HOST_WEB_ROOT: WEBROOT, TDOM_PDFJS_PATH: require.resolve('pdfjs-dist/legacy/build/pdf.mjs') },
});
const origin = 'http://127.0.0.1:' + port;
let browser = null;
async function finish(code) {
  await browser?.close().catch(() => {});
  try { process.kill(process.env.PAGES_PROF ? child.pid : -child.pid, 'SIGTERM'); } catch {}
  await sleep(process.env.PAGES_PROF ? 12000 : 1500);
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  if (process.env.PAGES_KEEP) console.log(JSON.stringify({ kept: dir }));
  else rmSync(dir, { recursive: true, force: true });
  process.exit(code);
}
const request = async (url, body) => {
  const response = await fetch(origin + url, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(url + ' ' + response.status);
  return response.json();
};
async function until(read, label, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await sleep(40);
  } while (Date.now() < deadline);
  return null;
}
const flat = (s) => s.replace(/[\s\-­‐]/g, '');

try {
  if (!await until(() => fetch(origin + '/status').then((r) => r.ok, () => false), 'listen')) throw new Error('server did not listen');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 950, height: 1050 } });
  await page.addInitScript(() => {
    window.addEventListener('message', ({ data, source }) => {
      if (data?.source === 'tdom-embed' && data.action === 'reset-pending') {
        source.postMessage({ source: 'tdom-host', activationId: 'live', action: 'reset-ack', documentEpoch: data.documentEpoch }, '*');
      }
    });
  });
  await page.route(origin + '/live-host', (route) => route.fulfill({ contentType: 'text/html',
    body: '<style>*{margin:0}iframe{border:0;width:100vw;height:100vh}</style><iframe></iframe>' }));
  await page.goto(origin + '/live-host');
  // PAGES_WINDOW=<the host's live-preview-window.cjs>: the document as the host hands it over past
  // its Live length: a Build beside the root, every other chapter file empty, the Build paper around.
  let plan = null;
  if (process.env.PAGES_WINDOW) {
    const { spawnSync } = await import('node:child_process');
    const job = path.basename(rootPath).replace(/\.tex$/i, '');
    for (let pass = 0; pass < 3; pass++) spawnSync('lualatex', ['-interaction=nonstopmode', '-synctex=1', path.basename(rootPath)], { cwd: path.dirname(rootPath), stdio: 'ignore' });
    const pdf = rootPath.replace(/\.tex$/i, '.pdf');
    const { statSync } = await import('node:fs');
    const st = statSync(pdf);
    const pages = Number(/Pages:\s+(\d+)/.exec(spawnSync('pdfinfo', [pdf], { encoding: 'utf8' }).stdout)?.[1]);
    const { LivePreviewWindow } = require(process.env.PAGES_WINDOW);
    const live = new LivePreviewWindow();
    const paper = { pages, mtimeMs: st.mtimeMs, size: st.size };
    plan = await until(async () => {
      const made = await live.plan({ rootPath, rootText: rootSource, projectRoot: project, activePath: chapterPath, paper });
      return made && !made.pending && made.overlays ? made : null;
    }, 'window plan', 300_000);
    if (!plan) throw new Error('the host made no window for this document');
    console.log(JSON.stringify({ window: { build: job + '.pdf', pages, unit: path.relative(project, plan.unitPath), outer: plan.outer && { before: plan.outer.before, afterFrom: plan.outer.afterFrom },
      emptied: [...plan.overlays].map(([file, text]) => path.relative(project, file) + (text ? ' (seed ' + text.length + ' chars)' : '')) } }));
  }
  const openedAt = Date.now();
  await request('/open', plan
    ? { filePath: rootPath, projectRoot: project, text: plan.rootText, overlays: [...plan.overlays].map(([filePath, text]) => ({ filePath, text })) }
    : { filePath: rootPath, projectRoot: project, text: rootSource });
  if (plan?.outer) await request('/outer', plan.outer);
  await page.locator('iframe').evaluate((e) => { e.src = '/?embed=1&theme=light&activationId=live'; });
  const frame = await until(() => page.frames().find((f) => f.url().includes('embed=1')), 'frame');
  const settled = (timeout = 180_000) => until(async () => {
    const s = await request('/status');
    return !s.busy && !s.canonical?.inFlight && s.canonical?.rev === s.srcRev &&
      (process.env.PAGES_SETTLE === 'canonical' || s.shipping?.baselineReady) && !(s.rescue?.queued > 0) && !s.rescue?.pumping ? s : null;
  }, 'settle', timeout);
  const first = await settled();
  if (!first) { console.log(JSON.stringify({ error: 'the document did not settle', status: await request('/status').then((s) => ({ busy: s.busy, mode: s.mode, srcRev: s.srcRev, canonical: s.canonical && { rev: s.canonical.rev, inFlight: s.canonical.inFlight }, shipping: s.shipping && { baselineReady: s.shipping.baselineReady, done: s.shipping.done, rejectReason: s.shipping.rejectReason } })) })); await finish(1); }
  console.log(JSON.stringify({ opened: { ms: Date.now() - openedAt, mode: first.mode, pages: first.canonical.pageCount, previewPolicy: first.previewPolicy ?? null,
    shipping: first.shipping && { gen: first.shipping.gen, done: first.shipping.done, baselineReady: first.shipping.baselineReady, pages: first.shipping.pages, rejectReason: first.shipping.rejectReason ?? null } } }));

  if (plan) {
    await sleep(1500);
    console.log(JSON.stringify({ sheets: await frame.evaluate(() => [...document.querySelectorAll('#pages .outer-page, #pages > .page')].map((e) =>
      e.classList.contains('outer-page') ? 'B' + (e.dataset.sheet ?? e.querySelector('img')?.getAttribute('src')?.match(/outer\/(\d+)/)?.[1] ?? '?') : 'L' + e.dataset.page).join(' ')) }));
  }
  // where each marker of the chapter stands on the exact paper
  const sheetsOf = async () => {
    const st = await request('/status');
    const id = (await request('/doc')).canonical.id;
    const where = new Map();
    for (let n = 1; n <= st.canonical.pageCount; n++) {
      const { glyphs } = await request(`/canonical/glyphs?c=${id}&page=${n}`);
      const text = flat((glyphs ?? []).map((g) => g.text ?? '').join(''));
      for (const m of text.matchAll(/Mk\d{3}[a-z]*/g)) if (!where.has(m[0].slice(0, 5))) where.set(m[0].slice(0, 5), { sheet: n, text: m[0] });
    }
    return where;
  };
  let where = await sheetsOf();
  const contexts = new Map(JSON.parse(readFileSync(path.join(PROJECT, 'markers.json'), 'utf8')).map((m) => [m.id, m.context]));
  let places = [...chapterText.matchAll(/Mk\d{3}/g)].map((m) => m[0]);
  if (process.env.PAGES_ONLY) places = process.env.PAGES_ONLY.split(',').filter((id) => places.includes(id));
  else if (process.env.PAGES_PICK === 'sheet') {
    const seen = new Set();
    places = places.filter((id) => { const key = where.get(id)?.sheet + ':' + contexts.get(id); if (seen.has(key)) return false; seen.add(key); return true; });
  }

  await frame.evaluate((near) => {
    window.liveTarget = ''; window.liveBase = 0; window.liveSheet = 0; window.liveFrames = [];
    window.liveNear = near;
    let last;
    const visible = (e) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const strip = (s) => s.replace(/[\s\-­‐]/g, '');
    function tick() {
      if (window.liveTarget) {
        let typed = 0; let on = 0;
        for (const p of document.querySelectorAll('#pages > .page')) {
          // (PAGES_NEAR: the watcher reads only the sheets around the typed one;
          // reading every sheet's text each frame is the watcher's own load)
          if (window.liveNear && Math.abs(Number(p.dataset.page) - window.liveSheet) > window.liveNear) continue;
          const text = strip([...p.querySelectorAll('svg text')].filter(visible).map((t) => t.textContent).join(''));
          if (!text.includes(window.liveTarget.slice(0, window.liveBase))) continue;
          for (let k = window.liveTarget.length; k > window.liveBase; k--) {
            if (text.includes(window.liveTarget.slice(0, k))) { if (k - window.liveBase > typed) { typed = k - window.liveBase; on = Number(p.dataset.page); } break; }
          }
          if (!on) on = -Number(p.dataset.page);
        }
        const p = document.querySelector(`#pages > .page[data-page="${window.liveSheet}"]`);
        const img = p?.querySelector('img.canon');
        const exact = Boolean(p?.classList.contains('is-final') && img?.complete && img.naturalWidth && visible(img));
        const pics = p ? [...p.querySelectorAll(':scope > .chunkwin')].filter((w) => !w.dataset.hfSlot).map((w) => {
          const img = w.querySelector('img.chunk');
          return (w.classList.contains('stale') ? 's' : '') + (w.classList.contains('held') ? 'h' : '') + (img?.complete && img.naturalWidth ? '' : 'l') + '|' + (img?.getAttribute('src') ?? '');
        }) : [];
        const state = { typed, on, exact, pics, rev: exact ? Number(p.dataset.canonPresentedRev) : null,
          ship: exact ? String(p.dataset.canonPresentedSrc ?? '').startsWith('/ship/') : null,
          cls: p ? [...p.classList].filter((c) => c !== 'page').join('.') : 'absent' };
        const key = JSON.stringify(state);
        if (key !== last) { last = key; window.liveFrames.push({ at: Date.now(), ...state }); }
      }
      requestAnimationFrame(tick);
    }
    tick();
  }, Number(process.env.PAGES_NEAR) || 0);

  if (process.env.PAGES_SCROLLDBG === '1') await frame.evaluate(() => {
    const pane = document.querySelector('#pages');
    const proto = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    window.__scrollLog = [];
    const note = (how, to) => {
      const from = Math.round(proto.get.call(pane));
      window.__scrollLog.push({ at: Date.now(), how, from, to: Math.round(to), by: new Error().stack.split('\n').slice(2, 8).map((l) => l.trim().replace(/^at /, '').replace(/\(?https?:\/\/[^/]+\//, '(').slice(0, 60)).join(' < ') });
    };
    Object.defineProperty(pane, 'scrollTop', { configurable: true, get() { return proto.get.call(this); }, set(v) { if (Math.abs(v - proto.get.call(this)) > 2) note('scrollTop=', v); proto.set.call(this, v); } });
    for (const name of ['scrollTo', 'scrollBy']) { const inner = pane[name]; pane[name] = function (...a) { note(name, typeof a[0] === 'object' ? a[0].top ?? NaN : a[1]); return inner.apply(this, a); }; }
    const into = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (...a) { note('scrollIntoView ' + (this.className || this.tagName) + ' ' + (this.dataset?.page ?? this.dataset?.sheet ?? ''), NaN); return into.apply(this, a); };
    const innerRestore = window.restoreCanonicalViewAnchor;
    window.restoreCanonicalViewAnchor = function (anchor, stage) {
      const box = (n) => { const d = document.querySelector(`#pages > .page[data-page="${n}"]`); const r = d?.getBoundingClientRect(); return r ? [Math.round(r.top), Math.round(r.height)] : null; };
      const sum = anchor && { kind: anchor.kind, page: anchor.page, y: Math.round(anchor.y ?? NaN), top: Math.round(anchor.top ?? NaN), fraction: anchor.fraction, src: anchor.src, line: anchor.line,
        boxes: (anchor.boxes ?? []).map((b) => [b.page, Math.round(b.top), Math.round(b.height)]), nowBoxes: (anchor.boxes ?? []).map((b) => [b.page, ...(box(b.page) ?? [])]) };
      const out = innerRestore(anchor, stage);
      window.__scrollLog.push({ at: Date.now(), how: 'restoreCanonicalViewAnchor delta=' + Math.round(out), from: 0, to: 0, by: JSON.stringify({ anchor: sum, stage: stage && { page: stage.page, top: Math.round(stage.top ?? NaN), fraction: stage.fraction, anchorPage: stage.anchor?.page, anchorKind: stage.anchor?.kind } }) });
      return out;
    };
    let last = proto.get.call(pane);
    pane.addEventListener('scroll', () => { const now = proto.get.call(pane); if (Math.abs(now - last) > 200) window.__scrollLog.push({ at: Date.now(), how: 'scroll event', from: Math.round(last), to: Math.round(now) }); last = now; });
  });
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  for (let i = 0; i < places.length; i++) {
    const id = places[i];
    const spot = where.get(id);
    if (!spot) { console.log(JSON.stringify({ id, context: contexts.get(id), error: 'not on the paper' })); continue; }
    const token = ('q' + letters[Math.floor(i / 26) % 26] + letters[i % 26] + 'zjx').slice(0, Number(KEYS));
    await frame.evaluate((n) => document.querySelector(`#pages > .page[data-page="${n}"]`)?.scrollIntoView({ block: 'start', behavior: 'instant' }), spot.sheet);
    await until(() => frame.evaluate((n) => {
      const p = document.querySelector(`#pages > .page[data-page="${n}"]`);
      const img = p?.querySelector('img.canon');
      return Boolean(p?.classList.contains('is-final') && img?.complete && img.naturalWidth);
    }, spot.sheet), 'exact first', 20_000);
    const at = chapterText.indexOf(id) + id.length;
    if (process.env.PAGES_CARET !== '0') await request('/warm', { offset: at, filePath: chapterPath }).catch(() => null);
    await sleep(Number(process.env.PAGES_LOOK_MS || 800));
    const before = await settled(60_000);
    const picsBefore = new Set(await frame.evaluate((n) => [...document.querySelectorAll(`#pages > .page[data-page="${n}"] > .chunkwin img.chunk`)].map((i) => i.getAttribute('src')), spot.sheet));
    await frame.evaluate(([target, base, sheet]) => { window.liveFrames = []; window.liveTarget = target; window.liveBase = base; window.liveSheet = sheet; }, [id + token, id.length, spot.sheet]);
    if (process.env.PAGES_STAGE === '1') await frame.evaluate(() => { window.__tdomStageTrace = []; });
    const shipLog = [];
    let shipWatch = process.env.PAGES_SHIP === '1';
    const shipWatcher = (async () => {
      let last = '';
      const began = Date.now();
      while (shipWatch) {
        try {
          const st = await request('/status'); const sh = st.shipping ?? {};
          const row = ['gen' + sh.gen, sh.done ? 'done' : 'run', 'rej:' + (sh.rejectReason ?? '-'), sh.waveReady ? 'wave' : 'nowave', 'from' + sh.waveFromPage, 'met' + (sh.metAt ?? '-'), 'ck[' + (sh.checkpointPages ?? []).join(',') + ']', 'rb' + sh.rebases, 'retry:' + (sh.retry?.lastOutcome ?? '-') + '/' + (sh.retry?.recoveryReason ?? '-'), sh.baselineReady ? 'base' : 'nobase', 'canon:' + st.canonical?.rev + (st.canonical?.inFlight ? 'F' : ''), 'rev' + st.srcRev].join(' ');
          if (row !== last) { shipLog.push([Date.now() - began, row]); last = row; }
        } catch { /* next */ }
        await sleep(80);
      }
    })();
    const keyAt = [];
    const keyLog = [];
    let rev = before?.srcRev ?? 0;
    for (let k = 0; k < token.length; k++) {
      const started = Date.now();
      keyAt.push(started);
      chapterText = chapterText.slice(0, at + k) + token[k] + chapterText.slice(at + k);
      // (the root itself: a range of its text, as the editor sends it)
      const out = chapterPath === rootPath
        ? await request('/edit', { start: at + k, end: at + k, text: token[k] })
        : await request('/edit', { start: 0, end: 0, text: '', overlays: [{ filePath: chapterPath, text: chapterText }] });
      rev = out?.srcRev ?? out?.report?.srcRev ?? rev;
      keyLog.push({ k, rt: Date.now() - started, rev: out?.srcRev ?? out?.report?.srcRev ?? null,
        ms: Object.fromEntries(Object.entries(out?.report?.stats ?? out?.stats ?? {}).filter(([key, value]) => /(Ms|Us)$/.test(key) && Number.isFinite(value) && (key.endsWith('Us') ? value >= 20000 : value >= 20)).map(([key, value]) => [key, Math.round(key.endsWith('Us') ? value / 1000 : value)])) });
      const wait = Number(GAP) - (Date.now() - started);
      if (wait > 0) await sleep(wait);
    }
    const lastKey = keyAt.at(-1);
    const statusAfterKeys = await request('/status');
    const srcRev = statusAfterKeys.srcRev;
    const engineAfterKeys = { busy: statusAfterKeys.busy, queued: statusAfterKeys.queued, busyMs: statusAfterKeys.busyMs, lastEdit: statusAfterKeys.lastEdit, walk: statusAfterKeys.lastWalk && { from: statusAfterKeys.lastWalk.from, typeset: statusAfterKeys.lastWalk.typeset, ms: statusAfterKeys.lastWalk.ms, stop: statusAfterKeys.lastWalk.stop }, ck: statusAfterKeys.checkpoints, render: { q: statusAfterKeys.render?.queued?.length, active: statusAfterKeys.render?.active?.length }, rescue: statusAfterKeys.rescue?.queued, progress: statusAfterKeys.progress?.phase ?? null };
    const picText = new Map();
    const shown = await until(async () => {
      const hit = await frame.evaluate((n) => window.liveFrames.find((f) => f.typed >= n) ?? null, token.length);
      if (hit) return hit;
      // the block is drawn as a picture: read the picture's own text
      const latest = await frame.evaluate(() => window.liveFrames.at(-1) ?? null);
      for (const pic of latest?.pics ?? []) {
        const [flags, src] = pic.split('|');
        if (!src || flags.includes('s') || flags.includes('h') || flags.includes('l') || picsBefore.has(src)) continue;
        if (!picText.has(src)) {
          const u = new URL(src, origin);
          const key = decodeURIComponent(u.pathname.slice('/chunk/'.length).replace(/\.svg$/, ''));
          const got = await fetch(`${origin}/chunk-glyphs?key=${encodeURIComponent(key)}&v=${u.searchParams.get('v')}`).then((r) => (r.ok ? r.json() : null), () => null);
          picText.set(src, got ? flat((got.glyphs ?? []).map((g) => g.text ?? '').join('')) : null);
        }
        const text = picText.get(src);
        if (text?.includes(id + token)) return { at: Date.now(), on: spot.sheet, via: 'picture' };
        if (text === null) return { at: Date.now(), on: spot.sheet, via: 'picture (text not readable)' };
      }
      return null;
    }, 'shown', Number(process.env.PAGES_SHOWN_MS || 8000));
    shipWatch = false; await shipWatcher;
    const exact = await until(() => frame.evaluate((r) => window.liveFrames.find((f) => f.exact && f.rev >= r) ?? null, srcRev), 'exact', Number(process.env.PAGES_EXACT_MS || 45_000));
    const frames = await frame.evaluate(() => window.liveFrames);
    const viewNow = process.env.PAGES_STAGE === '1' ? await frame.evaluate(() => {
      const pane = document.querySelector('#pages'); const v = pane.getBoundingClientRect();
      const inView = (e) => { const b = e.getBoundingClientRect(); return b.bottom > v.top && b.top < v.bottom; };
      let stages = null;
      try { stages = [...provisionalStages].map(([n, st]) => n + ':' + (st.deferred ? 'deferred' : st.ready ? 'ready' : 'building') + '@' + st.sourceRev); } catch { /* module scope */ }
      let sight = null;
      try { sight = [...pagesInSight()]; } catch { /* module scope */ }
      return { scrollTop: Math.round(pane.scrollTop), live: [...document.querySelectorAll('#pages > .page')].filter(inView).map((e) => e.dataset.page),
        outer: [...document.querySelectorAll('#pages .outer-page')].filter(inView).map((e) => e.dataset.sheet), stages, sight, applied: typeof appliedSrcRev === 'undefined' ? null : appliedSrcRev };
    }) : null;
    const stageTrace = process.env.PAGES_STAGE === '1' ? await frame.evaluate((t0) => (window.__tdomStageTrace ?? []).map((e) => [Math.round((e.at ?? e.t ?? 0) - t0), ...Object.entries(e).filter(([k]) => k !== 'at' && k !== 't').map(([k, v]) => k + '=' + (typeof v === 'object' ? JSON.stringify(v) : v))].join(' ')).slice(0, 120), lastKey) : null;
    await frame.evaluate(() => { window.liveTarget = ''; });
    const after = await settled();
    where = after ? await sheetsOf() : where;
    const now = where.get(id);
    const firstKey = frames.find((f) => f.typed >= 1);
    console.log(JSON.stringify({ id, context: contexts.get(id), sheet: spot.sheet,
      firstMs: firstKey ? firstKey.at - keyAt[0] : null, keys: keyLog, engineAfterKeys,
      shownMs: shown ? shown.at - lastKey : null, shownOn: shown?.on ?? null, ...(shown?.via ? { via: shown.via } : {}),
      exactMs: exact ? exact.at - lastKey : null, by: exact ? (exact.ship ? 'ship' : 'canonical') : null,
      paper: now ? (now.text.startsWith(id + token) ? 'ok' : 'paper has ' + now.text) + (now.sheet !== spot.sheet ? ' on sheet ' + now.sheet : '') : 'gone from the paper',
      ...(shipLog.length ? { ship: shipLog } : {}),
      ...(viewNow ? { view: viewNow } : {}),
      ...(process.env.PAGES_SCROLLDBG === '1' ? { scrolls: await frame.evaluate((t0) => window.__scrollLog.splice(0).map((e) => [e.at - t0, e.how, e.from, e.to, e.by ?? '']), lastKey) } : {}),
      ...(stageTrace && !shown ? { stage: stageTrace } : {}),
      ...(shown ? {} : { frames: frames.slice(0, 14).map((f) => [f.at - lastKey, f.typed, f.on, f.exact ? 'E' + f.rev : f.cls, f.pics.map((x) => x.split('|')[0] + x.split('/chunk/')[1]?.slice(0, 30)).join(',')]) }) }));
  }
  await finish(0);
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
  await finish(1);
}
