// Boots the server, opens a small document and types into it one keystroke
// at a time: is every keystroke answered by the resident engine (a resumed
// checkpoint, a bounded number of blocks), and how long does one take beside
// a full LuaLaTeX run of the same document? Exits non-zero when the resident
// path did not answer. Used by the Windows workflow; runs anywhere.
//   node tools/typing-smoke.mjs [--keys=40] [--out=<dir>] [--profile=app] [--ceiling=8]
// --profile=app sets what the TeX64 app sets (the shipping chain with private
// PDFs, canonical anchoring, the real-output rescue root).
import { spawn, execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const execFileP = promisify(execFile);
const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const KEYS = Number(arg('keys', 40));
const PROFILE = arg('profile', 'plain');
const APP_ENV = PROFILE === 'app'
  ? { TDOM_SHIP: '1', TDOM_SHIP_PRIVATE_PDF: '1', TDOM_CANONICAL_ANCHOR: '1', TDOM_ISO_REAL_FORK: '1' }
  : {};
const out = path.resolve(arg('out', mkdtempSync(path.join(os.tmpdir(), 'tdom-typing-'))));
mkdirSync(out, { recursive: true });

const paragraphs = Array.from({ length: 14 }, (_, i) =>
  `Paragraph ${i + 1} of the smoke document. The resident engine keeps a checkpoint before this block, ` +
  `so a keystroke here is typeset from that state and the blocks before it are not read again. ` +
  `A little inline math, $a_${i} + b_${i} = c_${i}$, and some \\emph{emphasis} keep more than one font in play.`);
const SOURCE = [
  '\\documentclass{article}',
  '\\usepackage{amsmath}',
  '\\usepackage{multicol}',
  '\\begin{document}',
  '\\section{Typing}',
  ...paragraphs.slice(0, 7).flatMap((p) => [p, '']),
  '\\begin{equation}',
  '  \\int_0^1 x^2\\,dx = \\frac{1}{3}',
  '\\end{equation}',
  '',
  // a block the page builder cannot split itself: rescued in an isolated run
  '\\begin{multicols}{2}',
  'Two columns of text that only the real output routine can balance. '.repeat(6).trim(),
  '\\end{multicols}',
  '',
  '\\section{More}',
  ...paragraphs.slice(7).flatMap((p) => [p, '']),
  '\\end{document}',
  '',
].join('\n');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function fullCompile() {
  const dir = path.join(out, 'full');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'main.tex'), SOURCE);
  const times = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    await execFileP('lualatex', ['-interaction=nonstopmode', '-halt-on-error', 'main.tex'], { cwd: dir, timeout: 300_000 });
    times.push(performance.now() - t0);
  }
  return times;
}

async function main() {
  console.log(`platform ${process.platform} ${os.release()}, node ${process.version}, profile ${PROFILE}, out ${out}`);
  const full = await fullCompile();
  console.log(`full LuaLaTeX runs of the document: ${full.map((ms) => ms.toFixed(0) + ' ms').join(', ')}`);

  const port = await freePort();
  const workDir = path.join(out, 'work');
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      TDOM_SAMPLE: 'demo-lua.tex',
      TDOM_WORKDIR: workDir,
      TDOM_MAX_CHECKPOINTS: arg('ceiling', process.env.TDOM_MAX_CHECKPOINTS || '8'),
      ...APP_ENV,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  let exited = null;
  server.on('exit', (code) => { exited = code; });
  const base = `http://127.0.0.1:${port}`;
  const failures = [];
  const finish = async (code) => {
    writeFileSync(path.join(out, 'server.log'), log);
    for (const name of ['driver.log', 'driver.tex', 'ship/driver-ship.log', 'ship/driver-ship.tex']) {
      const file = path.join(workDir, name);
      if (existsSync(file)) writeFileSync(path.join(out, path.basename(name)), readFileSync(file));
    }
    const tree = [];
    const walk = (dir, rel) => {
      for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
        if (entry.isDirectory()) walk(path.join(dir, entry.name), `${rel}${entry.name}/`);
        else tree.push(`${rel}${entry.name} ${statSync(path.join(dir, entry.name)).size}`);
      }
    };
    walk(path.join(workDir, 'ship'), '');
    writeFileSync(path.join(out, 'ship-tree.txt'), tree.join('\n') + '\n');
    if (code !== 0 && tree.length) console.log('--- work/ship ---\n' + tree.join('\n'));
    const driverLog = path.join(out, 'driver.log');
    if (code !== 0 && existsSync(driverLog)) console.log('--- driver.log (tail) ---\n' + readFileSync(driverLog, 'latin1').slice(-2500));
    const shipLog = path.join(out, 'driver-ship.log');
    if (code !== 0 && existsSync(shipLog)) console.log('--- driver-ship.log (tail) ---\n' + readFileSync(shipLog, 'latin1').slice(-5000));
    try { server.kill('SIGTERM'); } catch { /* gone */ }
    await sleep(500);
    if (code !== 0) console.log('--- server log (tail) ---\n' + log.slice(-6000));
    process.exit(code);
  };
  const get = async (route) => (await fetch(base + route)).json();
  const post = async (route, body) => {
    const res = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };

  const bootBy = Date.now() + 300_000;
  for (;;) {
    if (exited !== null) { console.log(`server exited with ${exited} before listening`); return finish(1); }
    if (Date.now() > bootBy) { console.log('server did not start'); return finish(1); }
    try { if ((await get('/status')).up) break; } catch { /* not yet */ }
    await sleep(200);
  }
  console.log(`server up after boot sample; status: ${JSON.stringify((({ mode, structuredBootError }) => ({ mode, structuredBootError }))(await get('/status')))}`);

  const docDir = path.join(out, 'doc');
  mkdirSync(docDir, { recursive: true });
  const filePath = path.join(docDir, 'main.tex');
  writeFileSync(filePath, SOURCE);
  const t0 = performance.now();
  const opened = await post('/open', { text: SOURCE, filePath });
  console.log(`/open: HTTP ${opened.status} in ${(performance.now() - t0).toFixed(0)} ms`);
  if (opened.status !== 200) { console.log(JSON.stringify(opened.body).slice(0, 2000)); return finish(1); }

  // let the boot walk and the first canonical compile settle
  const settleBy = Date.now() + 240_000;
  let status = await get('/status');
  while (Date.now() < settleBy && (status.busy || status.canonical?.inFlight || !(status.canonical?.id > 0))) {
    await sleep(250);
    status = await get('/status');
  }
  console.log(`settled: mode=${status.mode} policy=${status.previewPolicy} structuredBootError=${JSON.stringify(status.structuredBootError)} canonical=${JSON.stringify(status.canonical && { id: status.canonical.id, error: status.canonical.error })}`);
  if (status.mode !== 'structured') {
    // (why the engine gave up the resident layer, in its own words)
    const why = await get('/doc').catch(() => null);
    failures.push(`engine mode is ${status.mode}, not structured: ${JSON.stringify(why?.modeReasons ?? null)}`);
  }
  if (status.structuredBootError) failures.push(`structured boot failed: ${JSON.stringify(status.structuredBootError)}`);

  const shipLine = (label, ship) => ship && console.log(`shipping ${label}: ${JSON.stringify({ gen: ship.gen, pages: ship.pages, done: ship.done,
    error: ship.error, baselineReady: ship.baselineReady, waveReady: ship.waveReady, completePdf: !!ship.completePdf, rejectReason: ship.rejectReason,
    checkpointCount: ship.checkpointCount, retry: ship.retry?.lastOutcome ?? null, state: ship.retry?.state ?? null })}`);
  if (PROFILE === 'app') {
    // the shipping chain's own baseline run follows the first canonical compile
    const shipBy = Date.now() + 120_000;
    while (Date.now() < shipBy && !(status.shipping?.done && status.shipping?.baselineReady)) {
      await sleep(250);
      status = await get('/status');
    }
    shipLine('after open', status.shipping);
  }

  let source = SOURCE;
  const typed = ' Typed by the smoke test, one key at a time, with a pause.';
  const anchor = 'Paragraph 10 of the smoke document.';
  let at = source.indexOf(anchor) + anchor.length;
  const rows = [];
  for (let i = 0; i < KEYS; i++) {
    const ch = typed[i % typed.length];
    const started = performance.now();
    const res = await post('/edit', { start: at, end: at, text: ch });
    const ms = performance.now() - started;
    if (res.status !== 200) {
      failures.push(`/edit ${i} answered HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
      break;
    }
    source = source.slice(0, at) + ch + source.slice(at);
    at += ch.length;
    const stats = res.body.stats ?? {};
    rows.push({ i, ms, mode: res.body.mode, typeset: stats.blocksTypeset, total: stats.blocksTotal, typesetMs: stats.typesetMs,
      verdict: stats.chainVerdict, rebooted: stats.rebooted, checkpoints: stats.checkpoints, patches: res.body.patches?.length ?? 0 });
    await sleep(120);
  }
  for (const row of rows) {
    console.log(`key ${String(row.i).padStart(2)}: ${row.ms.toFixed(1).padStart(7)} ms  mode=${row.mode} typeset=${row.typeset}/${row.total} typesetMs=${row.typesetMs} verdict=${row.verdict} checkpoints=${row.checkpoints} patches=${row.patches}${row.rebooted ? ' REBOOTED' : ''}`);
  }
  const steady = rows.slice(2);
  if (rows.length < KEYS) failures.push(`only ${rows.length} of ${KEYS} keystrokes were answered`);
  for (const row of steady) {
    if (row.mode !== 'structured') { failures.push(`key ${row.i} was answered in ${row.mode} mode`); break; }
    if (row.rebooted) { failures.push(`key ${row.i} rebooted the resident root`); break; }
    if (!(row.typeset >= 1 && row.typeset <= 4)) { failures.push(`key ${row.i} typeset ${row.typeset} blocks (a resumed checkpoint typesets 1 to 4)`); break; }
    // (a keystroke that leaves the galley as it was, a trailing space, has no patch)
    if (PROFILE === 'plain' && row.verdict !== 'clean' && !(row.patches >= 1)) { failures.push(`key ${row.i} produced no page patch`); break; }
  }

  if (PROFILE === 'app') {
    // plain typing is replayed from a page checkpoint of the chain
    const waveBy = Date.now() + 120_000;
    let seen = await get('/status');
    while (Date.now() < waveBy && (seen.busy || !(seen.shipping?.done && seen.shipping?.waveReady))) {
      await sleep(250);
      seen = await get('/status');
    }
    shipLine('after typing', seen.shipping);
    if (!(seen.shipping?.gen > 0)) failures.push('the shipping chain did not replay the typed text from a checkpoint');
  }

  // an equation: the block's exact pixels come from a resident render and
  // pdftocairo, the page from the canonical compile
  const mathAt = source.indexOf('x^2\\,dx');
  const math = await post('/edit', { start: mathAt + 2, end: mathAt + 3, text: '3' });
  source = source.slice(0, mathAt + 2) + '3' + source.slice(mathAt + 3);
  console.log(`equation edit: HTTP ${math.status} mode=${math.body.mode} typeset=${math.body.stats?.blocksTypeset} verdict=${math.body.stats?.chainVerdict}`);
  if (math.status !== 200 || math.body.mode !== 'structured') failures.push('the equation edit was not answered in structured mode');
  const quietBy = Date.now() + 180_000;
  let after = await get('/status');
  while (Date.now() < quietBy && (after.busy || after.canonical?.inFlight || after.canonical?.rev !== after.srcRev)) {
    await sleep(250);
    after = await get('/status');
  }
  console.log(`after the edits: canonical=${JSON.stringify(after.canonical && { id: after.canonical.id, rev: after.canonical.rev, pageCount: after.canonical.pageCount, error: after.canonical.error })} srcRev=${after.srcRev}`);
  if (after.canonical?.error) failures.push(`canonical compile failed: ${after.canonical.error}`);
  if (after.canonical?.rev !== after.srcRev) failures.push('the canonical compile did not reach the typed source');
  if (after.shipping) {
    const ship = after.shipping;
    console.log(`shipping: ${JSON.stringify({ gen: ship.gen, pages: ship.pages, done: ship.done, error: ship.error, baselineReady: ship.baselineReady,
      waveReady: ship.waveReady, completePdf: !!ship.completePdf, rejectReason: ship.rejectReason, checkpointCount: ship.checkpointCount, retry: ship.retry?.lastOutcome ?? null })}`);
    if (ship.error) failures.push(`shipping chain failed: ${ship.error}`);
  }
  const svg = await fetch(`${base}/canonical/1.svg?c=${after.canonical?.id}`);
  const svgText = await svg.text();
  console.log(`canonical page 1 as SVG (pdftocairo): HTTP ${svg.status}, ${svgText.length} bytes`);
  if (svg.status !== 200 || !svgText.includes('<svg')) failures.push('pdftocairo did not produce the canonical page');
  const pdf = await fetch(`${base}/pdf`);
  const pdfBytes = Buffer.from(await pdf.arrayBuffer());
  console.log(`/pdf: HTTP ${pdf.status}, ${pdfBytes.length} bytes`);
  if (pdf.status !== 200 || pdfBytes.subarray(0, 4).toString() !== '%PDF') failures.push('/pdf did not return a PDF');
  // how the blocks ended up (which were rescued in an isolated run, which carry exact pixels)
  const finalDom = await get('/dom');
  const tally = {};
  const count = (key) => { tally[key] = (tally[key] ?? 0) + 1; };
  for (const block of finalDom.blocks ?? []) {
    for (const [key, value] of Object.entries(block)) {
      if (value === true) count(key);
      else if (typeof value === 'string' && /^(kind|mode|state|render|exact|rescue)/i.test(key)) count(`${key}=${value}`);
    }
    for (const chunk of block.chunks ?? []) count(`chunk:${chunk.kind ?? chunk.type ?? (chunk.exact ? 'exact' : 'glyphs')}`);
  }
  console.log(`blocks: ${finalDom.blocks?.length} ${JSON.stringify(tally)} keys=${Object.keys(finalDom.blocks?.[0] ?? {}).join(',')}`);
  const dom = await get('/dom').catch(() => null);
  const final = await get('/status');
  if ((await get('/doc')).source !== source) failures.push('the engine source differs from what was typed');
  if (steady.length) {
    const times = steady.map((row) => row.ms);
    const fullMs = Math.min(...full);
    console.log(`\nper keystroke (HTTP round trip, ${steady.length} keys): median ${median(times).toFixed(1)} ms, p90 ${percentile(times, 0.9).toFixed(1)} ms, max ${Math.max(...times).toFixed(1)} ms`);
    console.log(`engine typeset time per keystroke: median ${median(steady.map((row) => row.typesetMs ?? 0)).toFixed(1)} ms`);
    console.log(`full LuaLaTeX run of the same document: ${fullMs.toFixed(0)} ms (best of ${full.length})`);
    console.log(`ratio: one keystroke is ${(fullMs / median(times)).toFixed(1)}x faster than a full run`);
    if (!(median(times) < fullMs)) failures.push('a keystroke is not faster than a full LuaLaTeX run');
  }
  console.log(`final status: mode=${final.mode} blocks=${dom?.blocks?.length ?? '?'} srcRev=${final.srcRev}`);
  if (failures.length) {
    console.log('\nFAILED:\n' + failures.map((f) => ' - ' + f).join('\n'));
    return finish(1);
  }
  console.log('\nOK: every keystroke was answered by the resident engine');
  return finish(0);
}

main().catch(async (err) => {
  console.error(err);
  process.exit(1);
});
