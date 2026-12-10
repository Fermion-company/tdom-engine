// Opening speed, paper accuracy and click landing of one engine on the stand-in book, through the
// production server and the Live iframe.
//   node tools/live-land.mjs <engine dir> <modules dir> <host web root> <main.tex> <out dir> [needle] [keys=12] [gapMs=150]
// Needs pdftotext. Starts ONE server with one engine: run it alone (AGENTS.md). LAND_SETTLE=canonical
// for a document that is not structured. Writes result.json, the engine's canonical PDFs at open and
// after typing, and edited.tex (compile it with LuaLaTeX to compare the papers).
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [ENGINE, MODULES, WEBROOT, FILE, OUT, NEEDLE = 'Mk35x4p1 これは', KEYS = '12', GAP = '150'] = process.argv.slice(2);
const require = createRequire(path.join(MODULES, 'package.json'));
const { chromium } = require('playwright');
const source = readFileSync(FILE, 'utf8');
mkdirSync(OUT, { recursive: true });
const dir = mkdtempSync(path.join(tmpdir(), 'tdom-land-'));
const filePath = path.join(dir, 'main.tex');
writeFileSync(filePath, source);

const reservation = createServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const { port } = reservation.address();
await new Promise((resolve) => reservation.close(resolve));
const child = spawn(process.execPath, ['server.js'], {
  cwd: ENGINE, detached: true, stdio: 'ignore',
  env: { ...process.env, PORT: String(port), TDOM_WORKDIR: path.join(dir, 'work'),
    TDOM_MAX_CHECKPOINTS: process.env.TDOM_MAX_CHECKPOINTS || '8',
    DEVELOPER_DIR: process.env.DEVELOPER_DIR || '/Library/Developer/CommandLineTools',
    TDOM_SAMPLE: 'demo-lua.tex', TDOM_SHIP: '1', TDOM_SHIP_PRIVATE_PDF: '1',
    TDOM_CANONICAL_ANCHOR: '1', TDOM_ISO_REAL_FORK: '1',
    TDOM_HOST_WEB_ROOT: WEBROOT, TDOM_PDFJS_PATH: require.resolve('pdfjs-dist/legacy/build/pdf.mjs') },
});
const origin = 'http://127.0.0.1:' + port;
let browser = null;
const result = { engine: ENGINE, file: FILE, needle: NEEDLE };
async function finish(code) {
  writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 1));
  await browser?.close().catch(() => {});
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  await sleep(1500);
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  rmSync(dir, { recursive: true, force: true });
  process.exit(code);
}
async function until(read, label, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await sleep(40);
  } while (Date.now() < deadline);
  result.error = label;
  try { const st = await raw('/status'); result.failedStatus = { srcRev: st.data.srcRev, busy: st.data.busy, mode: st.data.mode, canonical: st.data.canonical && { rev: st.data.canonical.rev, error: st.data.canonical.error } }; } catch {}
  await finish(1);
}
const raw = async (url, body) => {
  const response = await fetch(origin + url, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  let data = null;
  try { data = await response.json(); } catch {}
  return { status: response.status, data };
};
const request = async (url, body) => {
  const reply = await raw(url, body);
  if (reply.status !== 200) throw new Error(url + ' ' + reply.status);
  return reply.data;
};

// word boxes of a PDF (bp from the top left of each page)
function pdfWords(file) {
  const xml = execFileSync('pdftotext', ['-bbox', file, '-'], { encoding: 'utf8', maxBuffer: 1 << 30 });
  const pages = [];
  for (const block of xml.split('<page ').slice(1)) {
    const words = [];
    for (const m of block.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g)) {
      words.push({ left: +m[1], top: +m[2], right: +m[3], bottom: +m[4],
        text: m[5].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"') });
    }
    pages.push(words);
  }
  return pages;
}
const lineOf = (text, token) => {
  const at = text.indexOf(token);
  return at < 0 ? 0 : text.slice(0, at).split('\n').length;
};
// the places a reader clicks: a body paragraph, a line with a footnote, a line of demo code
function targets(text) {
  const list = [];
  for (const c of [2, 13, 24, 35, 46, 57, 68]) {
    for (const s of [1, 3, 6]) {
      list.push({ kind: 'body', id: `Mk${c}x${s}p3`, line: lineOf(text, `Mk${c}x${s}p3 `), find: (w) => w.text === `Mk${c}x${s}p3` });
      list.push({ kind: 'tail', id: `Tail${c}x${s}`, line: lineOf(text, `Tail${c}x${s} `), find: (w) => w.text === `Tail${c}x${s}` });
      const listing = lineOf(text, `first entry of listing ${c}.${s}\n`);
      if (listing) list.push({ kind: 'code', id: `listing ${c}.${s}`, line: listing, find: (w, next) => w.text === 'listing' && next?.text === `${c}.${s}` });
      else list.push({ kind: 'code', id: `demo box ${c}.${s}`, line: lineOf(text, 'Box{demo box}\n'), find: (w, next) => /Box\{demo$/.test(w.text) && next?.text === 'box}' });
    }
  }
  return list.filter((t) => t.line > 0);
}
function place(pages, target) {
  for (let p = 0; p < pages.length; p++) {
    const words = pages[p];
    for (let i = 0; i < words.length; i++) {
      if (target.find(words[i], words[i + 1])) return { page: p + 1, box: words[i] };
    }
  }
  return null;
}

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
  await page.goto(origin + '/live-host');
  // the Live frame is already open on another document when the book is opened, as in the app
  await page.locator('iframe').evaluate((e) => { e.src = '/?embed=1&theme=light&activationId=live'; });
  const frame = await until(() => page.frames().find((f) => f.url().includes('embed=1')), 'preview frame');
  await until(async () => { const s = await request('/status'); return !s.busy && s.canonical?.id && s.canonical.rev === s.srcRev; }, 'the sample did not compile');
  const sample = await until(() => frame.evaluate(() => {
    const p = document.querySelector('#pages > .page');
    const img = p?.querySelector('img.canon');
    return p && p.classList.contains('is-final') && img?.complete && img.naturalWidth
      ? { sheets: document.querySelectorAll('#pages > .page').length, src: img.currentSrc } : null;
  }).catch(() => null), 'the sample never showed');
  const open = { sampleSheets: sample.sheets };
  const openedAt = Date.now();
  const opening = request('/open', { filePath, projectRoot: dir, text: source }).then(() => { open.openReplyMs = Date.now() - openedAt; });
  // the first sheet of the book with something on it, the first exact image, the exact paper of the whole book
  const first = await until(() => frame.evaluate((sample) => {
    const visible = (e) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const sheets = document.querySelectorAll('#pages > .page').length;
    const p = document.querySelector('#pages > .page');
    if (!p) return null;
    const img = p.querySelector('img.canon');
    const text = [...p.querySelectorAll('svg text')].filter(visible).map((t) => t.textContent).join('');
    if (text.includes('翻訳')) return { by: 'provisional', sheets };
    if (sheets !== sample.sheets && p.classList.contains('is-final') && img?.complete && img.naturalWidth && visible(img)) return { by: 'exact', sheets };
    return null;
  }, sample).catch(() => null), 'no first sheet', 400_000);
  open.firstSheetMs = Date.now() - openedAt;
  open.firstSheet = first;
  const statusAtFirst = await request('/status');
  open.atFirstSheet = { mode: statusAtFirst.mode, policy: statusAtFirst.previewPolicy ?? null, canonicalRev: statusAtFirst.canonical?.rev ?? null, srcRev: statusAtFirst.srcRev };
  await opening;
  await until(() => frame.evaluate((sample) => {
    const p = document.querySelector('#pages > .page[data-page="1"]');
    const img = p?.querySelector('img.canon');
    return Boolean(document.querySelectorAll('#pages > .page').length !== sample.sheets && p?.classList.contains('is-final') && img?.complete && img.naturalWidth);
  }, sample).catch(() => false), 'no exact first sheet', 400_000);
  open.firstExactMs = Date.now() - openedAt;
  await until(async () => { const s = await request('/status'); return s.canonical?.id && s.canonical.rev === s.srcRev && s.canonical.pageCount > 100; }, 'no exact paper', 400_000);
  open.canonicalMs = Date.now() - openedAt;
  const settled = () => until(async () => {
    const s = await request('/status');
    return !s.busy && !s.canonical?.inFlight && s.canonical?.rev === s.srcRev &&
      (process.env.LAND_SETTLE === 'canonical' || s.shipping?.baselineReady) && !(s.rescue?.queued > 0) && !s.rescue?.pumping ? s : null;
  }, 'the document did not settle', 240_000);
  let status = await settled();
  open.settledMs = Date.now() - openedAt;
  open.mode = status.mode; open.modeReasons = status.modeReasons ?? null;
  open.policy = status.previewPolicy ?? null; open.policyReasons = status.previewReasons ?? null;
  open.pageCount = status.canonical.pageCount; open.paper = status.canonical.papers?.[0] ?? null;
  open.sheets = await frame.evaluate(() => document.querySelectorAll('#pages > .page').length);
  open.waiting = await frame.evaluate(() => document.querySelectorAll('#pages > .page:not(.is-final)').length);
  result.open = open;

  async function landing(label, pdfName, text, list, displayedRev) {
    const doc = await request('/doc');
    const id = doc.canonical.id;
    const bytes = Buffer.from(await (await fetch(`${origin}/canonical.pdf?c=${id}`)).arrayBuffer());
    const pdf = path.join(OUT, pdfName);
    writeFileSync(pdf, bytes);
    const pages = pdfWords(pdf);
    const rows = [];
    for (const target of list) {
      const at = place(pages, target);
      const row = { kind: target.kind, id: target.id, line: target.line, page: at?.page ?? null };
      if (at) {
        const point = { page: at.page, x: (at.box.left + at.box.right) / 2, y: (at.box.top + at.box.bottom) / 2 };
        const click = await raw('/synctex', { ...point, id, ...(displayedRev != null && { displayedSourceRev: displayedRev }) });
        row.click = click.status === 200 ? { line: click.data.line, column: click.data.column ?? null } : { status: click.status, reason: click.data?.reason ?? click.data?.error ?? null };
        row.clickOk = click.status === 200 && click.data.line === target.line;
        const started = Date.now();
        let jump = null;
        for (let i = 0; i < 100; i++) {
          const now = await request('/doc');
          jump = await raw('/synctex/jump', { file: filePath, line: target.line, documentEpoch: now.documentEpoch, srcRev: now.layoutSrcRev ?? now.srcRev });
          if (!jump.data?.pending) break;
          await sleep(100);
        }
        row.jumpMs = Date.now() - started;
        const hit = jump.data;
        if (hit?.boxes?.length) {
          const top = Math.min(...hit.boxes.map((b) => b.top)), bottom = Math.max(...hit.boxes.map((b) => b.bottom));
          const y = (at.box.top + at.box.bottom) / 2;
          row.jump = { page: hit.page, top: +top.toFixed(1), bottom: +bottom.toFixed(1), y: +y.toFixed(1) };
          row.jumpOk = hit.page === at.page && y >= top - 2 && y <= bottom + 2;
        } else {
          row.jump = { status: jump.status, reason: hit?.reason ?? null, pending: hit?.pending ?? null, page: hit?.page ?? null };
          row.jumpOk = false;
        }
      }
      rows.push(row);
    }
    const count = (kind, key) => rows.filter((r) => r.kind === kind && r[key]).length + '/' + rows.filter((r) => r.kind === kind).length;
    result[label] = { id, pages: pages.length, placed: rows.filter((r) => r.page).length + '/' + rows.length,
      click: { body: count('body', 'clickOk'), tail: count('tail', 'clickOk'), code: count('code', 'clickOk') },
      jump: { body: count('body', 'jumpOk'), tail: count('tail', 'jumpOk'), code: count('code', 'jumpOk') },
      misses: rows.filter((r) => !r.clickOk || !r.jumpOk).slice(0, 12), rows };
    return { id, pages };
  }
  const before = await landing('settled', 'canon-open.pdf', source, targets(source), null);

  // typing in the middle of the book: what the sheet shows right after the last key
  const flat = (s) => s.replace(/\s/g, '');
  let sheet = 0;
  for (let n = 1; n <= before.pages.length && !sheet; n++) {
    if (flat(before.pages[n - 1].map((w) => w.text).join('')).includes(flat(NEEDLE))) sheet = n;
  }
  await frame.evaluate((n) => document.querySelector(`#pages > .page[data-page="${n}"]`)?.scrollIntoView({ block: 'start', behavior: 'instant' }), sheet);
  await until(() => frame.evaluate((n) => {
    const p = document.querySelector(`#pages > .page[data-page="${n}"]`);
    const img = p?.querySelector('img.canon');
    return Boolean(p?.classList.contains('is-final') && img?.complete && img.naturalWidth);
  }, sheet), 'the sheet never showed its exact image');
  await sleep(1200);
  status = await settled();
  const shownRev = status.canonical.rev;
  const token = 'qzjwxkvyqjzw'.slice(0, Number(KEYS));
  const at = source.indexOf(NEEDLE) + NEEDLE.length;
  const editMs = [];
  for (let i = 0; i < token.length; i++) {
    const started = Date.now();
    await request('/edit', { start: at + i, end: at + i, text: token[i] });
    editMs.push(Date.now() - started);
    if (i < token.length - 1) await sleep(Math.max(0, Number(GAP) - (Date.now() - started)));
  }
  const lastKeyAt = Date.now();
  const edited = source.slice(0, at) + token + source.slice(at);
  writeFileSync(path.join(OUT, 'edited.tex'), edited);
  const look = (n) => frame.evaluate((n) => {
    const visible = (e) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const rows = [];
    for (let k = n - 1; k <= n + 3; k++) {
      const p = document.querySelector(`#pages > .page[data-page="${k}"]`);
      if (!p) { rows.push({ page: k, missing: true }); continue; }
      const img = p.querySelector('img.canon');
      const exact = Boolean(p.classList.contains('is-final') && img?.complete && img.naturalWidth && visible(img));
      const rect = p.getBoundingClientRect();
      const texts = [...p.querySelectorAll('svg text')].filter(visible);
      let joined = ''; const owner = [];
      for (const t of texts) { for (const ch of t.textContent) { owner.push(t); joined += ch; } }
      const marks = [];
      for (const m of joined.matchAll(/(Mk|Tail)\d+x\d+(p\d)?/g)) {
        const r = owner[m.index].getBoundingClientRect();
        marks.push({ id: m[0], bottom: (r.bottom - rect.top) / rect.height });
      }
      rows.push({ page: k, exact, rev: exact ? Number(p.dataset.canonPresentedRev) : null, texts: texts.length, typed: joined.replace(/[\s\-­‐]/g, '').includes('qzj'), marks });
    }
    return rows;
  }, n);
  result.typing = { sheet, shownRev, editMs, afterLastKey: await look(sheet), afterLastKeyMs: Date.now() - lastKeyAt };
  // clicks on the paper still on screen (the exact pages of the revision before the keys)
  const later = targets(source).filter((t) => t.line > lineOf(source, NEEDLE));
  const doc0 = await request('/doc');
  const stale = [];
  for (const target of later.slice(0, 12)) {
    const where = place(before.pages, target);
    if (!where) continue;
    const click = await raw('/synctex', { page: where.page, x: (where.box.left + where.box.right) / 2, y: (where.box.top + where.box.bottom) / 2, id: before.id, displayedSourceRev: shownRev });
    stale.push({ id: target.id, line: target.line, status: click.status, got: click.data?.line ?? null, reason: click.data?.reason ?? null, ok: click.status === 200 && click.data.line === target.line });
  }
  result.typing.staleClicks = { asked: stale.length, ok: stale.filter((r) => r.ok).length, wrong: stale.filter((r) => r.status === 200 && !r.ok).length, unavailable: stale.filter((r) => r.status !== 200).length, sinceLastKeyMs: Date.now() - lastKeyAt, canonicalRev: doc0.canonical?.rev ?? null, srcRev: doc0.srcRev, rows: stale };
  await until(() => frame.evaluate(([n, rev]) => {
    const p = document.querySelector(`#pages > .page[data-page="${n}"]`);
    const img = p?.querySelector('img.canon');
    return Boolean(p?.classList.contains('is-final') && img?.complete && img.naturalWidth && Number(p.dataset.canonPresentedRev) >= rev);
  }, [sheet, shownRev + token.length]), 'the typed sheet never showed its exact image');
  result.typing.exactMs = Date.now() - lastKeyAt;
  await until(async () => { const s = await request('/status'); return s.canonical?.rev === s.srcRev; }, 'no exact paper of the typed revision');
  result.typing.canonicalMs = Date.now() - lastKeyAt;
  await settled();
  result.typing.settledMs = Date.now() - lastKeyAt;
  await landing('afterTyping', 'canon-typed.pdf', edited, targets(edited), null);
  await finish(0);
} catch (error) {
  result.error = String(error?.stack ?? error).slice(0, 600);
  await finish(1);
}
