// Drives the clone probe on Windows: a named pipe and a TCP server the
// probes report to, then the Lua-only battery and the TeX run.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dll = path.resolve(process.argv[2]);
const out = path.resolve(process.argv[3] || 'probe-out');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const slash = (p) => p.replace(/\\/g, '/');
const started = Date.now();
const lines = [];
const log = (line) => {
  const text = `${String(Date.now() - started).padStart(6)} ${line}`;
  lines.push(text);
  console.log(text);
};

function serve(kind) {
  return net.createServer((sock) => {
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        const echo = /(?:^|\s)ECHO (\d+) (.*)$/.exec(line);
        if (echo) setTimeout(() => { if (!sock.destroyed) sock.write(echo[2] + '\n'); }, Number(echo[1]));
        else log(`${kind}< ${line}`);
      }
    });
    sock.on('error', (e) => log(`${kind} socket error ${e.code}`));
  });
}

const pipeName = `\\\\.\\pipe\\tdom-probe-${process.pid}`;
const pipeServer = serve('pipe');
const tcpServer = serve('tcp');
await new Promise((ok) => pipeServer.listen(pipeName, ok));
await new Promise((ok) => tcpServer.listen(0, '127.0.0.1', ok));

const env = {
  ...process.env,
  TDOM_PROBE_DLL: slash(dll),
  TDOM_PROBE_PIPE: pipeName,
  TDOM_PROBE_TCP: String(tcpServer.address().port),
  TDOM_PROBE_DIR: slash(out),
  TDOM_PROBE_LUA: slash(path.join(here, 'probe.lua')),
};

function run(label, command, args, options, limit) {
  return new Promise((resolve) => {
    log(`RUN ${label}: ${command} ${args.join(' ')}`);
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.on('data', (d) => { text += d; });
    child.stderr.on('data', (d) => { text += d; });
    const timer = setTimeout(() => {
      log(`RUN ${label}: TIMEOUT after ${limit} ms`);
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)]);
    }, limit);
    child.on('error', (e) => { clearTimeout(timer); log(`RUN ${label}: spawn error ${e.message}`); resolve({ code: -1, text }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      log(`RUN ${label}: exit ${code} ${signal || ''}`);
      fs.writeFileSync(path.join(out, `${label}.stdout.txt`), text);
      resolve({ code, text });
    });
  });
}

const battery = await run('battery', 'luahbtex', ['--luaonly', path.join(here, 'probe.lua')],
  { cwd: out, env: { ...env, TDOM_PROBE_MODE: 'battery' } }, 240_000);
console.log('--- battery output ---\n' + battery.text.slice(-6000));

const levels = 6;
for (let i = 1; i <= levels; i++) {
  fs.mkdirSync(path.join(out, `c${i}`), { recursive: true });
  fs.writeFileSync(path.join(out, `c${i}`, 'probe.aux'), '\\relax \n');
}
fs.copyFileSync(path.join(here, 'probe.tex'), path.join(out, 'probe.tex'));
const tex = await run('tex', 'lualatex', ['--shell-escape', '--interaction=nonstopmode', 'probe.tex'],
  { cwd: out, env: { ...env, TDOM_PROBE_MODE: 'tex' } }, 300_000);
console.log('--- tex output (tail) ---\n' + tex.text.slice(-6000));

await new Promise((ok) => setTimeout(ok, 1500));
const pdfs = [];
for (let i = 0; i <= levels; i++) {
  const file = path.join(out, i ? `c${i}` : '.', 'probe.pdf');
  let verdict = 'missing';
  if (fs.existsSync(file)) {
    const bytes = fs.readFileSync(file);
    const text = bytes.toString('latin1');
    const count = /\/Type\s*\/Pages[^>]*\/Count (\d+)/.exec(text) || /\/Count (\d+)/.exec(text);
    verdict = `${bytes.length} bytes, header=${text.startsWith('%PDF')}, eof=${/%%EOF\s*$/.test(text)}, pages=${count ? count[1] : '?'}`;
    pdfs.push(text.startsWith('%PDF') && /%%EOF\s*$/.test(text) && count && count[1] === '2');
  } else pdfs.push(false);
  log(`PDF level ${i}: ${verdict}`);
}
const trace = path.join(out, 'trace.log');
if (fs.existsSync(trace)) console.log('--- trace.log ---\n' + fs.readFileSync(trace, 'utf8'));
for (const name of ['luahbtex.exe', 'lualatex.exe']) spawnSync('taskkill', ['/F', '/IM', name]);
fs.writeFileSync(path.join(out, 'harness.log'), lines.join('\n') + '\n');
const steps = lines.filter((l) => / (STEP|ISOLATED|COST|TEX|PDF|RUN) /.test(l) || /BATTERY/.test(l));
console.log('=== SUMMARY ===\n' + steps.join('\n'));
const texOk = pdfs.every(Boolean);
console.log(`=== RESULT battery=${battery.code} tex=${tex.code} clonePdfs=${pdfs.filter(Boolean).length}/${pdfs.length} ===`);
pipeServer.close();
tcpServer.close();
process.exit(texOk && battery.code === 0 ? 0 : 1);
