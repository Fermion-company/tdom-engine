// What the reader's screen shows after a burst of keys, by where in the document the keys land.
// The production server and the Live iframe (as tests/ship-wave-real.test.js drives them), without
// holding the canonical compile off.
//   node tools/live-trace.mjs <engine dir> <modules dir> <host web root> <main.tex> <needle> [bursts=3] [keys=3] [gapMs=150]
// <modules dir> holds node_modules with playwright (the installed Chrome is used); <host web root>
// is the host app's Resources/web. Starts ONE server with one engine: run it alone (AGENTS.md).
// One JSON line per burst: keyToChar (ms from each key to its letter on the sheet), exactMs (last
// key to the exact image of that revision, `by` ship or canonical), finalMs (the replay has read to
// the end), idleMs (the server has nothing left to do).
// Switches (environment): LIVE_CARET=1 puts the caret at the needle first; LIVE_LOOK_MS rests that
// long before a burst; LIVE_SETTLE=canonical for a document that is not structured; LIVE_EXACT_MS
// and LIVE_END_MS are the waits for exactMs and finalMs. For finding where time goes:
// LIVE_SLOWKEY=1 (/edit stats of a slow key), LIVE_SAMPLE=1 and LIVE_ACTIVITY=1 (/status over the
// burst), LIVE_STAGE=1 (the viewer's stage trace), LIVE_VIEWER=1 (viewer long tasks, event sizes),
// LIVE_CPUPROF=<dir> and LIVE_HEAPPROF=<dir> (the server), LIVE_BROWSERPROF=<dir> (the viewer),
// LIVE_SERVER_LOG=<file> with TDOM_TRACE_HTTP=1 (every request and blocked stretch).
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [ENGINE, MODULES, WEBROOT, FILE, NEEDLE, BURSTS = '3', KEYS = '3', GAP = '150'] = process.argv.slice(2);
const require = createRequire(path.join(MODULES, 'package.json'));
const { chromium } = require('playwright');
const source = readFileSync(FILE, 'utf8');
const dir = mkdtempSync(path.join(tmpdir(), 'tdom-live-'));
const filePath = path.join(dir, 'main.tex');
writeFileSync(filePath, source);

const reservation = createServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const { port } = reservation.address();
await new Promise((resolve) => reservation.close(resolve));
const child = spawn(process.execPath, [...(process.env.LIVE_CPUPROF ? ['--cpu-prof', '--cpu-prof-dir=' + process.env.LIVE_CPUPROF] : []), ...(process.env.LIVE_HEAPPROF ? ['--heap-prof', '--heap-prof-dir=' + process.env.LIVE_HEAPPROF] : []), ...(process.env.LIVE_NODE_ARGS ? process.env.LIVE_NODE_ARGS.split(' ') : []), 'server.js'], {
  cwd: ENGINE, detached: true, stdio: ['ignore', process.env.LIVE_SERVER_LOG ? openSync(process.env.LIVE_SERVER_LOG, 'w') : 'ignore', process.env.LIVE_SERVER_LOG ? openSync(process.env.LIVE_SERVER_LOG + '.err', 'w') : 'ignore'],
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
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  await sleep(1500);
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  rmSync(dir, { recursive: true, force: true });
  process.exit(code);
}
async function until(read, label, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await sleep(40);
  } while (Date.now() < deadline);
  if (process.env.LIVE_DUMP === '1') throw new Error(label);
  try { const st = await request('/status'); console.log(JSON.stringify({ failed: { srcRev: st.srcRev, busy: st.busy, shipping: st.shipping, canonical: st.canonical && { rev: st.canonical.rev, ms: st.canonical.ms, passes: st.canonical.passes } } })); } catch { /* none */ }
  console.log(JSON.stringify({ error: label }));
  await finish(1);
}
const request = async (url, body) => {
  const response = await fetch(origin + url, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(url + ' ' + response.status);
  return response.json();
};

try {
  await until(() => fetch(origin + '/status').then((r) => r.ok, () => false), 'server did not listen');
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
  const sseLog = [];
  if (process.env.LIVE_VIEWER === '1') {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    cdp.on('Network.eventSourceMessageReceived', (e) => { sseLog.push({ at: Date.now(), kb: Math.round((e.data?.length ?? 0) / 1024), head: String(e.data ?? '').slice(0, 60) }); });
  }
  await page.goto(origin + '/live-host');
  const netLog = [];
  page.on('request', (r) => { const u = new URL(r.url()); if (/^\/(doc|events|open)$/.test(u.pathname)) netLog.push({ at: Date.now(), what: u.pathname }); });
  page.on('requestfinished', async (r) => { const u = new URL(r.url()); if (u.pathname === '/doc') { const e = netLog.findLast((x) => x.what === '/doc' && !x.ms); if (e) { e.ms = Date.now() - e.at; try { e.mb = +((await r.sizes()).responseBodySize / 1e6).toFixed(1); } catch {} } } });
  await request('/open', { filePath, projectRoot: dir, text: source });
  await page.locator('iframe').evaluate((e) => { e.src = '/?embed=1&theme=light&activationId=live'; });
  const frame = await until(() => page.frames().find((f) => f.url().includes('embed=1')), 'preview frame');
  globalThis.__frame = frame;
  if (process.env.LIVE_VIEWER === '1') {
    await frame.evaluate(() => {
      window.__longTasks = [];
      new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__longTasks.push([Math.round(performance.timeOrigin + e.startTime), Math.round(e.duration)]); }).observe({ type: 'longtask', buffered: true });
    });
  }
  if (process.env.LIVE_SCROLLDBG === '1') await frame.evaluate(() => {
    window.__scrollDbg = [];
    const inner = window.scrollViewAnchor;
    window.scrollViewAnchor = function (anchor, now) {
      const before = document.querySelector('#pages').scrollTop;
      const delta = inner(anchor, now);
      if (delta) window.__scrollDbg.push({ t: Date.now() % 100000, by: (new Error().stack.split('\n').slice(2, 6).map((l) => l.trim().split(' ')[1])).join('<'), kind: anchor?.kind, page: anchor?.page, src: anchor?.src, line: anchor?.line, text: anchor?.content?.text?.slice(0, 30), nowPage: now?.page, nowExact: now?.exact, top: Math.round(now?.top ?? -1), delta: Math.round(delta), before: Math.round(before), applied: appliedSrcRev });
      return delta;
    };
  });
  const settled = () => until(async () => {
    const s = await request('/status');
    return !s.busy && !s.canonical?.inFlight && s.canonical?.rev === s.srcRev &&
      (process.env.LIVE_SETTLE === 'canonical' || s.shipping?.baselineReady) && !(s.rescue?.queued > 0) && !s.rescue?.pumping ? s : null;
  }, 'the document did not settle', 120_000);
  const first = await settled();

  // the sheet the needle stands on, from the exact paper
  const flat = (s) => s.replace(/\s/g, '');
  const canonicalId = (await request('/doc')).canonical.id;
  let sheet = 0;
  for (let n = 1; n <= first.canonical.pageCount && !sheet; n++) {
    const { glyphs } = await request(`/canonical/glyphs?c=${canonicalId}&page=${n}`);
    if (flat((glyphs ?? []).map((g) => g.text ?? '').join('')).includes(flat(NEEDLE))) sheet = n;
  }
  if (!sheet) { console.log(JSON.stringify({ error: 'needle not on the paper' })); await finish(1); }
  await frame.evaluate((n) => document.querySelector(`#pages > .page[data-page="${n}"]`)?.scrollIntoView({ block: 'start', behavior: 'instant' }), sheet);
  const exactNow = () => frame.evaluate((n) => {
    const p = document.querySelector(`#pages > .page[data-page="${n}"]`);
    const img = p?.querySelector('img.canon');
    return p?.classList.contains('is-final') && img?.complete && img.naturalWidth
      ? { src: p.dataset.canonPresentedSrc ?? null, rev: Number(p.dataset.canonPresentedRev) } : null;
  }, sheet);
  await until(exactNow, 'the sheet never showed its exact image');
  // (the editor reports its caret while the cursor rests: tdom-engine.cjs focus)
  if (process.env.LIVE_CARET === '1') await request('/warm', { offset: source.indexOf(NEEDLE) + NEEDLE.length });
  if (process.env.LIVE_RESTLOG === '1') {
    // what the shipping chain does while the reader only looks
    const until0 = Date.now() + Number(process.env.LIVE_LOOK_MS || 1200);
    const began = Date.now();
    let last = '';
    const rows = [];
    while (Date.now() < until0) {
      try {
        const st = await request('/status'); const sh = st.shipping ?? {};
        const row = [sh.gen, sh.done ? 'done' : 'run', 'pages' + sh.pages, 'from' + sh.waveFromPage, sh.waveReady ? 'ready' : 'notready', sh.baselineReady ? 'base' : 'nobase', 'rej:' + (sh.rejectReason ?? '-'),
          'fr:' + JSON.stringify(sh.frontier ?? null), 'proc:' + JSON.stringify(sh.checkpointPages ?? null), 'busy:' + st.busy, 'canon:' + st.canonical?.rev + (st.canonical?.inFlight ? 'run' : ''), 'rescue:' + (st.rescue?.queued ?? '-') + (st.rescue?.pumping ? 'p' : ''), 'retry:' + (sh.retry?.state ?? '-') + '/' + (sh.retry?.recoveryReason ?? '-')].join(' ');
        if (row !== last) { rows.push([Date.now() - began, row]); last = row; }
      } catch { /* next */ }
      await sleep(80);
    }
    console.log(JSON.stringify({ rest: rows }));
  } else await sleep(Number(process.env.LIVE_LOOK_MS || 1200));
  const looked = await settled();
  const resident = (st) => { const found = []; JSON.stringify(st, (k, v) => { if (k === 'checkpoints' && Array.isArray(v)) found.push(v.length); if (k === 'checkpointBudget') found.push('M=' + v); return v; }); return found; };
  console.log(JSON.stringify({ sheet, looked: { frontier: looked.shipping?.frontier ?? null, processes: looked.shipping?.checkpointPages ?? null, limit: looked.shipping?.checkpointLimit, resident: resident(looked) } }));

  // what each painted frame shows on the sheet
  await frame.evaluate((n) => {
    window.liveSheet = n;
    window.liveFrames = [];
    window.liveTarget = '';
    let last;
    const visible = (e) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    function tick() {
      const p = document.querySelector(`#pages > .page[data-page="${n}"]`);
      const img = p?.querySelector('img.canon');
      const exact = Boolean(p?.classList.contains('is-final') && img?.complete && img.naturalWidth && visible(img));
      let typed = 0;
      if (p && window.liveTarget) {
        const text = [...p.querySelectorAll('svg text')].filter(visible).map((t) => t.textContent).join('').replace(/[\s\-\u00ad\u2010]/g, '');
        for (let k = window.liveTarget.length; k > 0; k--) {
          if (text.includes(window.liveTarget.slice(0, k))) { typed = k; break; }
        }
      }
      const state = { exact, rev: exact ? Number(p.dataset.canonPresentedRev) : null,
        ship: exact ? String(p.dataset.canonPresentedSrc ?? '').startsWith('/ship/') : null, typed,
        scroll: Math.round(document.querySelector('#pages')?.scrollTop ?? window.scrollY),
        sheets: document.querySelectorAll('#pages > .page').length };
      const key = JSON.stringify(state);
      if (key !== last) { last = key; window.liveFrames.push({ at: Date.now(), ...state }); }
      requestAnimationFrame(tick);
    }
    tick();
  }, sheet);

  const TOKENS = ['qzj', 'wxk', 'vyq', 'jzw', 'kqx', 'xjv'].map((t) => t.repeat(Math.ceil(Number(KEYS) / 3)).slice(0, Number(KEYS)));
  const at = source.indexOf(NEEDLE) + NEEDLE.length;
  let typedAll = '';
  for (let b = 0; b < Number(BURSTS); b++) {
    const token = TOKENS[b];
    const before = await request('/status');
    await frame.evaluate((target) => { window.liveFrames = window.liveFrames.slice(-1); window.liveTarget = target; }, typedAll + token);
    await frame.evaluate(() => { window.__tdomStageTrace = []; });
    const keyAt = [];
    const editMs = [];
    const samples = [];
    let sampling = process.env.LIVE_SAMPLE === '1';
    const activity = [];
    const burstStartedAt = Date.now();
    if (process.env.LIVE_STAGE === '1') await frame.evaluate(() => { window.__tdomStageTrace = []; });
    if (process.env.LIVE_BROWSERPROF) {
      globalThis.__cdpProf ??= await page.context().newCDPSession(page);
      await globalThis.__cdpProf.send('Profiler.enable');
      await globalThis.__cdpProf.send('Profiler.setSamplingInterval', { interval: 500 });
      await globalThis.__cdpProf.send('Profiler.start');
      setTimeout(async () => {
        try {
          const { profile } = await globalThis.__cdpProf.send('Profiler.stop');
          (await import('node:fs')).writeFileSync(process.env.LIVE_BROWSERPROF + '/burst' + (b + 1) + '.cpuprofile', JSON.stringify(profile));
        } catch (e) { console.error('prof', e.message); }
      }, Number(process.env.LIVE_BROWSERPROF_MS || 9000));
    }
    let watching = process.env.LIVE_ACTIVITY === '1';
    const watcher = (async () => {
      let last = '';
      while (watching) {
        const asked = Date.now();
        try {
          const st = await request('/status'); const took = Date.now() - asked; const sh = st.shipping ?? {};
          const row = ['busy:' + st.busy, 'prog:' + (st.progress ? st.progress.phase + '@' + st.progress.at : '-'), 'resc:' + (st.rescue?.queued ?? '-') + (st.rescue?.pumping ? 'p' : ''),
            'rend:' + JSON.stringify(st.render ?? null).slice(0, 60), 'furn:' + JSON.stringify(st.furniture ?? null).slice(0, 40), 'canon:' + st.canonical?.rev + (st.canonical?.inFlight ? 'F' : '') + (st.canonical?.compiling ? 'C' : ''),
            'ship:' + sh.gen + (sh.done ? 'd' : 'r') + '/' + (sh.retry?.state ?? '-'), 'walk:' + JSON.stringify(st.lastWalk ?? null).slice(0, 90), 'rev' + st.srcRev].join(' ');
          const shape = row.replace(/rev\d+$/, '');
          if (shape !== last || took > 150) { activity.push([asked - burstStartedAt, took, row]); last = shape; }
        } catch { /* next */ }
        await sleep(Math.max(0, 50 - (Date.now() - asked)));
      }
    })();
    const sampler = (async () => {
      let last = '';
      while (sampling) {
        try {
          const st = await request('/status'); const sh = st.shipping ?? {};
          const row = [sh.gen, sh.done ? 'done' : 'run', sh.rejectReason ?? '-', 'met' + (sh.metAt ?? '-'), 'ov' + (sh.overtaken ?? '-'), 'ovs' + (sh.overtakenShown?.gen ?? '-'), 'from' + sh.waveFromPage, sh.baselineReady ? 'base' : 'nobase', st.shipStale ? 'stale' : '', 'cp' + (sh.checkpointPages ?? []).join('.'), 'canon' + (st.canonical?.id ?? '-') + ':' + (st.canonical?.rev ?? '-') + (st.canonical?.running ? 'R' : ''), st.busy ? 'busy' : 'idle', 'rev' + st.srcRev].join(' ');
          const shape = row.replace(/^\d+ /, '').replace(/rev\d+$/, '');
          if (shape !== last) { samples.push([Date.now(), row]); last = shape; }
        } catch { /* next */ }
        await sleep(60);
      }
    })();
    for (let i = 0; i < token.length; i++) {
      const started = Date.now();
      keyAt.push(started);
      const editOut = await request('/edit', { start: at + typedAll.length + i, end: at + typedAll.length + i, text: token[i] });
      editMs.push(Date.now() - started);
      if (process.env.LIVE_SLOWKEY === '1' && Date.now() - started > 300) {
        const st = editOut?.stats ?? editOut?.report?.stats ?? {};
        const flat = Object.fromEntries(Object.entries(st).filter(([, v]) => typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean'));
        console.log(JSON.stringify({ slowKey: i, ms: Date.now() - started, keys: Object.keys(editOut ?? {}).slice(0, 30), stats: flat, cold: st.coldWalk ?? st.coldPreview ?? null, chain: st.chainPending ?? null }).slice(0, 2500));
      }
      if (process.env.LIVE_PROBE === '1' && i === 5) {
        await sleep(60);
        const st = await request('/status');
        const brief = (v, d = 0) => Array.isArray(v) ? (d > 1 ? `[${v.length}]` : v.slice(0, 6).map((x) => brief(x, d + 1))) : v && typeof v === 'object' ? (d > 2 ? '{…}' : Object.fromEntries(Object.entries(v).slice(0, 14).map(([k, x]) => [k, typeof x === 'string' ? x.slice(0, 60) : brief(x, d + 1)]))) : v;
        console.log(JSON.stringify({ probe: 'edit', out: brief(editOut) }).slice(0, 2500));
        console.log(JSON.stringify({ probe: 'status', residentPages: st.residentPages, editPage: st.editPage, editHold: st.editHold, pages: st.pages, pageCount: st.pageCount, mode: st.mode, policy: st.previewPolicy ?? st.policy, canonical: { pageCount: st.canonical?.pageCount, rev: st.canonical?.rev }, srcRev: st.srcRev, keys: Object.keys(st) }).slice(0, 1500));
        console.log(JSON.stringify({ probe: 'view', view: await frame.evaluate((target) => {
          const visible = (e) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
          const rows = [];
          for (const p of document.querySelectorAll('#pages > .page')) {
            const texts = [...p.querySelectorAll('svg text')];
            const all = texts.map((t) => t.textContent).join('').replace(/\s/g, '');
            const vis = texts.filter(visible).map((t) => t.textContent).join('').replace(/\s/g, '');
            if (all.includes(target) || p.classList.length > 2 && p.dataset.page >= 29 && p.dataset.page <= 33) {
              rows.push({ page: p.dataset.page, cls: [...p.classList].join(' '), hasAll: all.includes(target), hasVis: vis.includes(target), svgTexts: texts.length, kids: [...p.children].map((c) => c.tagName + '.' + [...c.classList].join('.')).slice(0, 8), data: Object.fromEntries(Object.entries(p.dataset).map(([k, v]) => [k, String(v).slice(0, 40)])) });
            }
          }
          const trace = window.__tdomStageTrace ?? [];
          const hist = {};
          for (const t of trace) { const k = t.ev + ':' + (t.why ?? '') ; hist[k] = (hist[k] ?? 0) + 1; }
          const holds = trace.filter((t) => t.ev === 'hold').slice(-3);
          const state = window.__tdomViewerState ? window.__tdomViewerState([1, 2, 3, 4, 5, Number(window.liveSheet)]) : null;
          return { hist, holds, state, delivers: trace.filter((t) => t.ev === 'deliver' || t.ev === 'many').map((t) => [t.ev, t.srcRev, t.pages]), first: trace.slice(0, 14).map((t) => [t.ev, t.page, t.why ?? '', t.srcRev, t.at % 100000]), rows, badge: document.querySelector('#badge')?.textContent ?? null, body: [...document.body.classList].join(' ') };
        }, token.slice(0, 3)) }).slice(0, 5000));
      }
      if (i < token.length - 1) await sleep(Math.max(0, Number(GAP) - (Date.now() - started)));
      if (process.env.LIVE_PAUSE_AT !== undefined && i === Number(process.env.LIVE_PAUSE_AT)) await sleep(Number(process.env.LIVE_PAUSE_MS || 1300));
    }
    const lastKeyAt = keyAt.at(-1);
    if (process.env.LIVE_SAMPLE === '1') { await sleep(Number(process.env.LIVE_SAMPLE_TAIL_MS || 700)); sampling = false; await sampler; console.log(JSON.stringify({ samples: samples.map(([t, row]) => [t - keyAt[0], row]), ships: (await request('/status')).shipping?.dbgShips ?? null })); }
    const finalRev = (await request('/status')).srcRev;
    if (process.env.LIVE_TRACE === '1') {
      const trace = [];
      for (let i = 0; i < 12; i++) {
        const st = await request('/status');
        const sh = st.shipping ?? {};
        trace.push([Date.now() - lastKeyAt, sh.gen, sh.done ? 'done' : 'run', sh.waveShown ? 'shown' : '-', sh.waveReady ? 'ready' : '-', sh.rejectReason ?? '-', sh.waveFromPage, st.busy ? 'busy' : 'idle', st.srcRev, st.shipRev ?? st.shipping?.srcRev ?? null].join(' '));
        await sleep(120);
      }
      console.log(JSON.stringify({ trace }));
    }
    const shown = await until(async () => {
      const now = await exactNow();
      return now && now.rev >= finalRev ? now : null;
    }, `burst ${b + 1}: the typed revision's exact image was not shown`, process.env.LIVE_DUMP === '1' ? 1500 : Number(process.env.LIVE_EXACT_MS || 40_000));
    const polledMs = Date.now() - lastKeyAt;
    const met = (await request('/status')).shipping?.metAt ?? null;
    // the replay behind the wave has read to the end (waveReady), and the server has nothing left to do
    await until(async () => { const st = await request('/status'); return st.shipping?.waveReady || st.shipping?.rejectReason ? st : null; }, 'the replay did not end', Number(process.env.LIVE_END_MS || 40_000));
    const finalMs = Date.now() - lastKeyAt;
    if (process.env.LIVE_CANON === '1') { const c = (await request('/status')).canonical ?? {}; console.log(JSON.stringify({ canon: { rev: c.rev, passes: c.passes, ms: c.ms, pageCount: c.pageCount, queuedMs: c.queuedMs, startedAfterMs: c.startedAt ? Math.round(c.startedAt - lastKeyAt) : null, keys: Object.keys(c).slice(0, 40) } })); }
    const after = await settled();
    const idleMs = Date.now() - lastKeyAt;
    await sleep(800);
    const frames = await frame.evaluate(() => window.liveFrames);
    if (process.env.LIVE_TRACE === '2') console.log(JSON.stringify({ dbg: await frame.evaluate(() => { const d = window.__shipDbg ?? []; window.__shipDbg = []; return d.map((e) => e.join(' ')); }) }));
    const afterKey = frames.filter((f) => f.at >= keyAt[0]);
    const prior = typedAll.length;
    const keyToChar = keyAt.map((t, i) => {
      const rev = finalRev - (token.length - 1 - i);
      const seen = afterKey.find((f) => f.typed >= prior + i + 1 || (f.exact && f.rev >= rev));
      return seen ? Math.max(0, seen.at - t) : null;
    });
    const exactFrame = afterKey.find((f) => f.exact && f.rev >= finalRev);
    const stale = afterKey.filter((f) => f.at >= lastKeyAt && f.exact && f.rev < before.srcRev).length;
    console.log(JSON.stringify({ editMs, frames: (await frame.evaluate(() => window.liveFrames)).map((f) => [f.at - keyAt[0], f.typed, f.exact ? 1 : 0, f.rev]).slice(0, 60), timings: (await request('/status')).render?.timings ?? null }));
    if (process.env.LIVE_STAGE === '1') {
      const trace = await frame.evaluate(() => { const t = window.__tdomStageTrace; window.__tdomStageTrace = null; return t; });
      const rows = []; let prev = null;
      for (const t of trace) {
        const at = t.at - keyAt[0]; if (at > Number(process.env.LIVE_STAGE_MS || 9000)) break;
        if (['fonts', 'snapshot', 'decoded', 'stage', 'ready', 'geometry'].includes(t.ev)) continue;
        const kind = t.ev + (t.why ? ':' + t.why : '') + (t.kind ? ':' + t.kind : '');
        if (prev && prev.kind === kind && prev.page === t.page) { prev.n++; prev.to = at; prev.rev2 = t.srcRev; continue; }
        prev = { kind, page: t.page ?? null, at, to: at, n: 1, rev: t.srcRev, rev2: t.srcRev, x: t.ev === 'hold' ? JSON.stringify({ r: t.residentPageCount, c: t.canonicalPageCount, w: t.waiting ?? t.pages ?? undefined }).slice(0, 120) : t.bytes ? t.bytes : t.ms ?? '' };
        rows.push(prev);
      }
      console.log(JSON.stringify({ stage: rows.slice(0, 1200).map((r) => [r.at, r.to, r.n, r.kind, r.page, r.rev, r.rev2, r.x]) }));
    }
    if (process.env.LIVE_VIEWER === '1') {
      const tasks = await frame.evaluate(() => window.__longTasks.splice(0));
      console.log(JSON.stringify({ viewer: {
        longTasks: tasks.filter(([at, ms]) => ms >= 200 && at >= keyAt[0] - 3000).map(([at, ms]) => [at - keyAt[0], ms]),
        sse: sseLog.filter((e) => e.at >= keyAt[0] - 3000 && e.kb >= 300).map((e) => [e.at - keyAt[0], e.kb, e.head]),
        sseCount: sseLog.filter((e) => e.at >= keyAt[0] - 3000).length,
        sseKbTotal: sseLog.filter((e) => e.at >= keyAt[0] - 3000).reduce((n, e) => n + e.kb, 0) } }));
      sseLog.length = 0;
    }
    if (process.env.LIVE_ACTIVITY === '1') { watching = false; await watcher; console.log(JSON.stringify({ activity: activity.slice(0, 400), net: netLog.filter((e) => e.at >= keyAt[0] - 2000).map((e) => ({ ...e, at: e.at - keyAt[0] })) })); }
    if (process.env.LIVE_NET === '1') {
      const net = await frame.evaluate((since) => performance.getEntriesByType('resource')
        .filter((e) => /\/(doc|events|dom)(\?|$)/.test(new URL(e.name).pathname + (new URL(e.name).search ? '?' : '')) && performance.timeOrigin + e.startTime >= since - 500)
        .map((e) => ({ what: new URL(e.name).pathname, at: Math.round(performance.timeOrigin + e.startTime - since), ms: Math.round(e.duration), kb: Math.round((e.decodedBodySize || e.transferSize || 0) / 1024) })), keyAt[0]);
      const docs = net.filter((e) => e.what === '/doc'), events = net.filter((e) => e.what === '/events'), doms = net.filter((e) => e.what === '/dom');
      console.log(JSON.stringify({ net: { doc: docs, events, dom: { n: doms.length, maxMs: Math.max(0, ...doms.map((e) => e.ms)), maxKb: Math.max(0, ...doms.map((e) => e.kb)), slow: doms.filter((e) => e.ms > 300) } } }).slice(0, 3000));
    }
    console.log(JSON.stringify({ burst: b + 1, sheet, keyToChar,
      exactMs: exactFrame ? exactFrame.at - lastKeyAt : polledMs, metAt: met, finalMs, idleMs, by: /^\/ship\//.test(shown.src ?? '') ? 'ship' : 'canonical',
      scrollSeq: frames.map((f) => f.scroll).filter((v, i, all) => i === 0 || v !== all[i - 1]),
      older: stale, scrolls: [...new Set(afterKey.map((f) => f.scroll))], sheets: [...new Set(afterKey.map((f) => f.sheets))],
      pages: after.canonical?.pageCount, frontier: after.shipping?.frontier ?? null, from: after.shipping?.waveFromPage, processes: after.shipping?.checkpointPages, limit: after.shipping?.checkpointLimit, resident: resident(after),
      reject: after.shipping?.rejectReason ?? null, retry: after.shipping?.retry ?? null, policy: [after.mode, after.previewPolicy, after.previewReasons], gen: after.shipping?.gen, ready: after.shipping?.baselineReady }));
    typedAll += token;
  }
  await finish(0);
} catch (error) {
  try {
    const dump = await globalThis.__frame.evaluate(() => {
      const out = {};
      try { out.applied = appliedSrcRev; out.policy = previewPolicy; out.mode = mode; } catch (e) { out.e1 = String(e); }
      try { out.canonical = canonical ? { id: canonical.id, rev: canonical.rev, inFlight: canonical.inFlight } : null; } catch (e) { out.e2 = String(e); }
      try { out.batch = shipWaveBatch ? { key: shipWaveBatch.key, srcRev: shipWaveBatch.srcRev, pages: [...shipWaveBatch.pages], expected: [...shipWaveBatch.expected].map(([p, e]) => [p, e.src, typeof e.apply]) } : null; } catch (e) { out.e3 = String(e); }
      try { out.held = heldShipWave ? { gen: heldShipWave.gen, srcRev: heldShipWave.srcRev } : null; } catch (e) { out.e4 = String(e); }
      try { out.anchor = [canonicalAnchorPreview ? { rev: canonicalAnchorPreview.srcRev, target: canonicalAnchorPreview.targetSrcRev, retiring: canonicalAnchorPreview.retiring, page: canonicalAnchorPreview.page } : null, canonicalAnchorPendingPatch ? { rev: canonicalAnchorPendingPatch.srcRev } : null]; } catch (e) { out.e5 = String(e); }
      try { out.blocked = shippingPresentationBlocked(); } catch (e) { out.e6 = String(e); }
      out.scroll = Math.round(document.querySelector('#pages')?.scrollTop ?? -1);
      out.frames = (window.liveFrames ?? []).slice(-14).map((f) => [f.at % 100000, f.exact ? 'x' : '-', f.rev, f.ship ? 's' : '-', f.typed, f.scroll]);
      out.dbg = (window.__scrollDbg ?? []).slice(-12);
      out.pages = [...document.querySelectorAll('#pages > .page')].filter((p) => { const r = p.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; }).map((p) => {
        let ship = null; try { ship = shipPages.get(Number(p.dataset.page)) ?? null; } catch { /* module scope */ }
        return { n: p.dataset.page, cls: p.className, wanted: p.dataset.canonWanted, pending: p.dataset.canonPending, presented: p.dataset.canonPresentedSrc, rev: p.dataset.canonPresentedRev, retries: p.dataset.canonRetries, ship };
      });
      return out;
    });
    console.log(JSON.stringify({ dump }));
    try { const st = await request('/status'); const sh = st.shipping ?? {}; console.log(JSON.stringify({ failStatus: { srcRev: st.srcRev, busy: st.busy, shipRev: st.shipRev, shipStale: st.shipStale, gen: sh.gen, done: sh.done, waveShown: sh.waveShown, waveReady: sh.waveReady, reject: sh.rejectReason, dbg: sh.dbgReject, from: sh.waveFromPage, metAt: sh.metAt, overtaken: sh.overtaken, overtakenShown: sh.overtakenShown, frontier: sh.frontier, retry: sh.retry?.lastOutcome, keys: Object.keys(sh).join(',') } })); } catch (e) { console.log(JSON.stringify({ failStatusError: String(e) })); }
  } catch (inner) { console.log(JSON.stringify({ dumpError: String(inner).slice(0, 200) })); }
  console.log(JSON.stringify({ error: String(error?.message ?? error).slice(0, 300) }));
  await finish(1);
}
