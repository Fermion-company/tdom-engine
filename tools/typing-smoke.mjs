// Boots the server, opens a small document and types into it one keystroke
// at a time: is every keystroke answered by the resident engine (a resumed
// checkpoint, a bounded number of blocks), and how long does one take beside
// a full LuaLaTeX run of the same document? Exits non-zero when the resident
// path did not answer. Used by the Windows workflow; runs anywhere.
//   node tools/typing-smoke.mjs [--keys=40] [--out=<dir>]
import { spawn, execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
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
const out = path.resolve(arg('out', mkdtempSync(path.join(os.tmpdir(), 'tdom-typing-'))));
mkdirSync(out, { recursive: true });

const paragraphs = Array.from({ length: 14 }, (_, i) =>
  `Paragraph ${i + 1} of the smoke document. The resident engine keeps a checkpoint before this block, ` +
  `so a keystroke here is typeset from that state and the blocks before it are not read again. ` +
  `A little inline math, $a_${i} + b_${i} = c_${i}$, and some \\emph{emphasis} keep more than one font in play.`);
const SOURCE = [
  '\\documentclass{article}',
  '\\usepackage{amsmath}',
  '\\begin{document}',
  '\\section{Typing}',
  ...paragraphs.slice(0, 7).flatMap((p) => [p, '']),
  '\\begin{equation}',
  '  \\int_0^1 x^2\\,dx = \\frac{1}{3}',
  '\\end{equation}',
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
  console.log(`platform ${process.platform} ${os.release()}, node ${process.version}, out ${out}`);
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
      TDOM_MAX_CHECKPOINTS: process.env.TDOM_MAX_CHECKPOINTS || '8',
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
    for (const name of ['driver.log', 'driver.tex']) {
      const file = path.join(workDir, name);
      if (existsSync(file)) writeFileSync(path.join(out, name), readFileSync(file));
    }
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
  if (status.mode !== 'structured') failures.push(`engine mode is ${status.mode}, not structured`);
  if (status.structuredBootError) failures.push(`structured boot failed: ${JSON.stringify(status.structuredBootError)}`);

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
    if (!(row.patches >= 1)) { failures.push(`key ${row.i} produced no page patch`); break; }
  }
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
