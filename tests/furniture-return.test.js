// tex64-internal #139: a head or foot that only the exact page draws (a head
// with a rule, or a slot whose reads the runs job could not establish, F5)
// goes with the first key typed, as in ca21f57 (furniture-status.test.js),
// and comes back with the exact paper of the typed source: its bands are cut
// from that source's own canonical PDF and drawn while the engine holds that
// source (canonical-arrival.js markCutPages, bandShown). It never came back:
// an edit that changes no page's spec runs no header job, so no header map of
// the typed revision landed, the binding of its generation was never filled,
// and no page of it was cut (180 s after the exact paper landed, opened or
// after a Build, as in ca21f57). Nothing comes back from a failed compile,
// and the next key takes the bands away again. The booklet of the issue, whose
// heads are pictures, is checked too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { texReady } from './helpers/paper-compare.js';

const engineRoot = fileURLToPath(new URL('..', import.meta.url));
const lorem = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}${i + 1} The quick brown fox jumps over the lazy dog and keeps running through the long field.`).join(' ');
// (the article of the #139 comment: fancyhdr's head with its rule, a section
// mark in the head and the folio in the foot, three sheets)
const article = String.raw`\documentclass{article}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\renewcommand{\headrulewidth}{0.4pt}
\renewcommand{\sectionmark}[1]{\markboth{#1}{#1}}
\fancyhead[L]{\leftmark}
\fancyfoot[C]{Sheet \thepage}
\begin{document}
\section{Alpha lesson}
${lorem('a', 30)}

${lorem('b', 20)} TYPEHERE ${lorem('c', 10)}

\section{Beta lesson}
${lorem('d', 40)}
\end{document}
`;
// (how long after the exact paper of the typed source lands its bands may
// take to be drawn: measured 0.06–0.5 s, generous for a loaded machine)
const BACK_MS = 5000;

const bandOf = (dl, which) => dl?.commands.find((c) => c.op === 'chunk' && c.chunk === `__hf-${dl.page}-${which}`) ?? null;

/** Where the head and foot bands of a page are (canonical-arrival.js furnitureBands). */
function bandEdges(geo) {
  const T = 72 + (geo.topmargin ?? 0) + (geo.headheight ?? 0) + (geo.headsep ?? 0);
  return { head: T, foot: T + geo.textheight };
}

/** The lines of page `n` of a PDF that stand in its head band and in its foot
 * band (pdftotext -bbox-layout). */
function bandLines(pdf, n, geo) {
  const html = spawnSync('pdftotext', ['-bbox-layout', '-f', String(n), '-l', String(n), pdf, '-'], { encoding: 'utf8' }).stdout;
  const { head, foot } = bandEdges(geo);
  const out = { h: [], f: [] };
  for (const ln of html.split('<line ').slice(1)) {
    const yMin = Number(/yMin="([\d.]+)"/.exec(ln)[1]);
    const yMax = Number(/yMax="([\d.]+)"/.exec(ln)[1]);
    const text = [...ln.matchAll(/<word [^>]*>([^<]*)<\/word>/g)].map((m) => m[1]).join(' ');
    if (yMax <= head) out.h.push(`${Math.round(yMax)}:${text}`);
    else if (yMin >= foot) out.f.push(`${Math.round(yMax)}:${text}`);
  }
  return out;
}

/** LuaLaTeX's own PDF of `source` (two runs). */
function lualatexPdf(dir, source) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'main.tex'), source);
  for (let i = 0; i < 2; i++) spawnSync('lualatex', ['-interaction=nonstopmode', 'main.tex'], { cwd: dir });
  return path.join(dir, 'main.pdf');
}

/** The head and foot of page `n` of the exact paper `pdf` are LuaLaTeX's of `source`. */
function assertLuaLaTeXBands(dir, pdf, source, n, geo) {
  const exact = bandLines(lualatexPdf(dir, source), n, geo);
  const shown = bandLines(pdf, n, geo);
  assert.ok(exact.h.length && exact.f.length, `LuaLaTeX prints a head and a foot on sheet ${n}: ${JSON.stringify(exact)}`);
  assert.deepEqual(shown, exact, `the bands drawn are cut from a page whose head and foot are LuaLaTeX's`);
}

async function openArticle(t) {
  const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
  const { drain } = await import('../tools/harness.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-hf-return-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  // (when each exact paper landed or failed, by revision)
  const landed = new Map();
  const report = engine.canonical.onResult;
  engine.canonical.onResult = (info) => {
    const rev = info.error ? info.errorRev : info.rev;
    if (!landed.has(rev)) landed.set(rev, { at: Date.now(), error: !!info.error });
    return report?.(info);
  };
  await engine.open(article);
  await drain(engine, 600_000);
  const sheet1 = () => engine.getDisplayLists()[0];
  const until = Date.now() + 600_000;
  while ((engine.opening || engine.hfPending || engine.canonical.info()?.rev !== engine.srcRev || !bandOf(sheet1(), 'h')) &&
      Date.now() < until) await sleep(200);
  assert.ok(bandOf(sheet1(), 'h'), 'the head of sheet 1 is shown from the exact page before the typing');
  return { engine, root, landed, sheet1, drain };
}

/** Types `text` one character at a time at TYPEHERE's end, 150 ms apart;
 * returns the keys after which sheet 1 drew a head band. */
async function typeAt(engine, sheet1, text, after = 'TYPEHERE') {
  let at = engine.getSource().indexOf(after) + after.length;
  const kept = [];
  for (const ch of text) {
    await engine.edit(at, at, ch);
    at += ch.length;
    if (bandOf(sheet1(), 'h')) kept.push(ch);
    await sleep(150);
  }
  return kept;
}

/** Waits until the exact paper of the engine's revision has landed (or
 * failed, when `failed`) and returns when. */
async function exactOf(engine, landed, failed = false) {
  const until = Date.now() + 300_000;
  while (Date.now() < until && !landed.has(engine.srcRev)) await sleep(20);
  const rec = landed.get(engine.srcRev);
  assert.ok(rec, `the exact paper of revision ${engine.srcRev} ${failed ? 'failed' : 'landed'}`);
  assert.equal(rec.error, failed, failed ? 'it failed' : 'it landed without an error');
  return rec.at;
}

test('the head and foot come back with the exact paper of the typed source, as LuaLaTeX prints them, and go with the next key', { skip: !texReady && 'lualatex not installed', timeout: 900_000 }, async (t) => {
  const { engine, root, landed, sheet1 } = await openArticle(t);
  const kept = await typeAt(engine, sheet1, 'xxxxxxxxxxxx');
  assert.deepEqual(kept, [], 'the head goes with the first key, as in ca21f57');
  const arrived = await exactOf(engine, landed);
  while (Date.now() < arrived + BACK_MS && !(bandOf(sheet1(), 'h') && bandOf(sheet1(), 'f'))) await sleep(20);
  const back = Date.now() - arrived;
  const head = bandOf(sheet1(), 'h'), foot = bandOf(sheet1(), 'f');
  t.diagnostic(`head and foot drawn ${back} ms after the exact paper landed`);
  assert.ok(head && foot, `the head and foot of sheet 1 are drawn within ${BACK_MS} ms of the exact paper of the typed source (${back} ms)`);
  const info = engine.canonical.info();
  assert.equal(info.rev, engine.srcRev);
  assert.ok(head.hfGeneration === info.id && foot.hfGeneration === info.id, 'both are cut from the exact paper of the typed source');
  const pdf = path.join(root, 'canonical.pdf');
  writeFileSync(pdf, engine.canonical.pdfBytes(info.id));
  assertLuaLaTeXBands(path.join(root, 'lualatex'), pdf, engine.getSource(), 1, engine.geometry);
  await typeAt(engine, sheet1, 'y');
  assert.equal(bandOf(sheet1(), 'h'), null, 'the next key takes the head away again');
});

test('nothing comes back when the exact paper of the typed source fails', { skip: !texReady && 'lualatex not installed', timeout: 900_000 }, async (t) => {
  const { engine, landed, sheet1, drain } = await openArticle(t);
  await typeAt(engine, sheet1, ' \\nosuchmacro x');
  await exactOf(engine, landed, true);
  await drain(engine, 120_000);
  await sleep(3000);
  assert.equal(bandOf(sheet1(), 'h'), null, 'no head band');
  assert.equal(bandOf(sheet1(), 'f'), null, 'no foot band');
});

// The 30-page booklet of the issue (fancyhdr heads drawn by a TikZ overlay,
// the folio with them), settled, then prose typed into lesson 1. Its heads are
// pictures whose runs fingerprint is known: a key that leaves the head's
// inputs alone keeps the band the opening's exact page drew, checked against
// the map of the layout (F4 (ii), as in ca21f57), and the exact paper of the
// typed source replaces it with its own. A key in the lesson's title changes
// what the head prints and takes the band away; when the exact paper of that
// source fails, nothing comes back. (The cadence is not under test: the idle
// window and the cost cooldown are cut so that the exact paper of the typed
// source starts a second after the last key.)
const booklet = new URL('../../TeX64-Pro/testing/issue-121-wip/r9/booklet/math-print.tex', import.meta.url);
const bookletSkip = !texReady ? 'lualatex not installed' : !existsSync(booklet) ? 'requires the TeX64-Pro audit booklet' : false;

test('the booklet: the typed sheet gets the head and foot of the exact paper of the typed source, as LuaLaTeX prints them; a key in the title takes them away, and a failed compile brings none', { skip: bookletSkip, timeout: 1_500_000 }, async (t) => {
  const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
  const { drain } = await import('../tools/harness.mjs');
  const source = readFileSync(booklet, 'utf8');
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-hf-return-booklet-'));
  const realFork = process.env.TDOM_ISO_REAL_FORK;
  process.env.TDOM_ISO_REAL_FORK = '1';
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  t.after(async () => {
    await engine.close();
    if (realFork === undefined) delete process.env.TDOM_ISO_REAL_FORK;
    else process.env.TDOM_ISO_REAL_FORK = realFork;
    rmSync(root, { recursive: true, force: true });
  });
  engine.canonical.idleMs = 1000;
  engine.canonical.cooldownFactor = 0;
  const landed = new Map();
  const report = engine.canonical.onResult;
  engine.canonical.onResult = (info) => {
    const rev = info.error ? info.errorRev : info.rev;
    if (!landed.has(rev)) landed.set(rev, { at: Date.now(), error: !!info.error });
    return report?.(info);
  };
  const needle = '難易度：B（軸の位置で場合分けできるか）';
  const title = String.raw`\Kou{1}{二次関数`;
  await engine.open(source, 'main.tex');
  let info = null;
  for (const until = Date.now() + 600_000; Date.now() < until; await sleep(200)) {
    info = engine.canonical.info();
    if (!engine.opening && !engine.hfPending && info?.id && info.rev === engine.srcRev) break;
  }
  assert.equal(info?.rev, engine.srcRev, 'the opening baseline landed');
  const openingId = info.id;
  // (the sheet the typed paragraph stands on, in the exact paper)
  const opening = path.join(root, 'opening.pdf');
  writeFileSync(opening, engine.canonical.pdfBytes(info.id));
  const pages = spawnSync('pdftotext', [opening, '-'], { encoding: 'utf8' }).stdout.split('\f').map((p) => p.replace(/\s+/g, ''));
  const n = pages.findIndex((p) => p.includes('軸の位置で場合分けできるか')) + 1;
  assert.ok(n > 1 && pages[n - 1].includes('数学第1講二次関数'), 'the typed paragraph and its head are found in the exact paper');
  const sheet = () => engine.getDisplayLists()[n - 1];
  const both = (id) => bandOf(sheet(), 'h')?.hfGeneration === id && bandOf(sheet(), 'f')?.hfGeneration === id;
  for (const until = Date.now() + 120_000; Date.now() < until && !both(openingId);) await sleep(200);
  assert.ok(both(openingId), `the head and foot of sheet ${n} are shown from the opening's exact paper before the typing`);

  const kept = await typeAt(engine, sheet, 'xxxxxxxxxxxx', needle);
  t.diagnostic(`sheet ${n}: prose keys after which the opening's head band stood (F4 (ii)): ${kept.length} of 12`);
  const arrived = await exactOf(engine, landed);
  info = engine.canonical.info();
  assert.equal(info.rev, engine.srcRev);
  while (Date.now() < arrived + BACK_MS && !both(info.id)) await sleep(20);
  const back = Date.now() - arrived;
  t.diagnostic(`sheet ${n}: head and foot of the typed source drawn ${back} ms after its exact paper landed`);
  assert.ok(both(info.id), `the head and foot of sheet ${n} are cut from the exact paper of the typed source within ${BACK_MS} ms (${back} ms)`);
  const pdf = path.join(root, 'canonical.pdf');
  writeFileSync(pdf, engine.canonical.pdfBytes(info.id));
  assertLuaLaTeXBands(path.join(root, 'lualatex'), pdf, engine.getSource(), n, engine.geometry);

  await typeAt(engine, sheet, 'z', title);
  assert.equal(bandOf(sheet(), 'h'), null, 'a key in the title the head prints takes the head away');
  await typeAt(engine, sheet, String.raw` \nosuchmacro`, title);
  await exactOf(engine, landed, true);
  await drain(engine, 300_000);
  await sleep(3000);
  assert.equal(bandOf(sheet(), 'h'), null, 'no head band after the failed compile');
  assert.equal(bandOf(sheet(), 'f'), null, 'no foot band after the failed compile');
});

// The same after a Build (the comment's report: the app's Build, imported as
// the exact paper of the source, then 20 keys at 300 ms), in the production
// server: the bands of the Build's PDF go with the first key, and the exact
// paper of the typed source brings its own back.
test('after a Build, the head and foot come back with the exact paper of the typed source (production server)', { skip: !texReady && 'lualatex not installed', timeout: 900_000 }, async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'tdom-hf-return-build-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const filePath = path.join(project, 'main.tex');
  writeFileSync(filePath, article);
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: engineRoot, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), TDOM_WORKDIR: path.join(project, 'work'), TDOM_MAX_CHECKPOINTS: '8',
      TDOM_SAMPLE: 'demo-lua.tex', TDOM_SHIP: '1', TDOM_SHIP_PRIVATE_PDF: '1', TDOM_CANONICAL_ANCHOR: '1', TDOM_ISO_REAL_FORK: '1' },
  });
  let log = '';
  child.stdout.on('data', (c) => { log = (log + c).slice(-20_000); });
  child.stderr.on('data', (c) => { log = (log + c).slice(-20_000); });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([exited, sleep(5500, null, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL');
    }
  });
  const origin = `http://127.0.0.1:${port}`;
  const request = async (url, body) => {
    const r = await fetch(origin + url, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return r.json();
  };
  const idle = async () => {
    const until = Date.now() + 300_000;
    while (Date.now() < until && (await request('/status')).busy) await sleep(200);
  };
  for (let i = 0; i < 1200 && !(await fetch(origin + '/status').then((r) => r.ok, () => false)); i++) {
    assert.equal(child.exitCode, null, log);
    await sleep(100);
  }
  await request('/open', { filePath, projectRoot: project, text: article });
  await idle();
  // the Build: lualatex twice, with -recorder and SyncTeX, as the app's latexmk run
  const t0 = Date.now();
  for (let i = 0; i < 2; i++) {
    spawnSync('lualatex', ['-interaction=nonstopmode', '-halt-on-error', '-file-line-error', '-synctex=1', '-recorder', 'main.tex'], { cwd: project });
  }
  const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
  const desc = (file) => ({ path: file, sha256: hash(file) });
  const requestId = 'build:' + Date.now();
  const lease = await request('/canonical/build-lease/acquire', { requestId, projectRoot: project, mainFile: 'main.tex' });
  assert.ok(lease?.ok, JSON.stringify(lease));
  const imported = await request('/canonical/build-import', { identity: lease.identity, canonicalBuild: {
    schemaVersion: 1, requestId, token: lease.token,
    profile: { runner: 'latexmk', requestedEngine: 'lualatex', effectiveEngine: 'lualatex', synctex: true, interaction: 'nonstopmode',
      haltOnError: true, fileLineError: true, extraArgs: [], mainFile: 'main.tex' },
    provenance: { inputProof: 'build-fls', dynamicInputs: false, unknownInputs: [], systemInputsStable: true },
    metrics: { durationMs: Date.now() - t0 },
    artifacts: { pdf: desc(path.join(project, 'main.pdf')), synctex: { ...desc(path.join(project, 'main.synctex.gz')), compression: 'gzip' },
      fls: desc(path.join(project, 'main.fls')), aux: [{ ...desc(path.join(project, 'main.aux')), ext: 'aux', logicalName: 'main.aux' }] },
    inputs: [desc(filePath)],
  } });
  await request('/canonical/build-lease/release', { requestId, token: lease.token });
  assert.ok(imported?.adopted, JSON.stringify(imported));
  await idle();
  const sheet1 = async () => {
    const doc = await request('/doc');
    return { doc, dl: doc.pages[0] };
  };
  assert.ok(bandOf((await sheet1()).dl, 'h'), 'the Build\'s head band is drawn on sheet 1');
  let at = article.indexOf('TYPEHERE') + 'TYPEHERE'.length;
  const kept = [];
  for (let k = 0; k < 20; k++) {
    await request('/edit', { start: at, end: at, text: 'x' });
    at++;
    if (bandOf((await sheet1()).dl, 'h')) kept.push(k + 1);
    await sleep(300);
  }
  assert.deepEqual(kept, [], 'the head goes with the first key, as in ca21f57');
  let arrived = null, back = null, state = null;
  const until = Date.now() + 300_000;
  while (Date.now() < until) {
    state = await sheet1();
    const c = state.doc.canonical;
    if (arrived === null && c?.rev === state.doc.layoutSrcRev && !c.error) arrived = Date.now();
    if (arrived !== null && bandOf(state.dl, 'h') && bandOf(state.dl, 'f')) { back = Date.now() - arrived; break; }
    if (arrived !== null && Date.now() > arrived + BACK_MS) break;
    await sleep(50);
  }
  assert.ok(arrived !== null, 'the exact paper of the typed source landed');
  t.diagnostic(`head and foot drawn ${back} ms after the exact paper landed (polled every 50 ms)`);
  assert.ok(back !== null, `the head and foot of sheet 1 are drawn within ${BACK_MS} ms of the exact paper of the typed source`);
  const { doc, dl } = state;
  assert.ok(bandOf(dl, 'h').hfGeneration === doc.canonical.id && bandOf(dl, 'f').hfGeneration === doc.canonical.id,
    'both are cut from the exact paper of the typed source');
  const pdf = path.join(project, 'canonical.pdf');
  writeFileSync(pdf, Buffer.from(await (await fetch(`${origin}/canonical.pdf?c=${doc.canonical.id}`)).arrayBuffer()));
  assertLuaLaTeXBands(path.join(project, 'lualatex'), pdf, doc.source, 1, doc.geometry);
  await request('/edit', { start: at, end: at, text: 'y' });
  assert.equal(bandOf((await sheet1()).dl, 'h'), null, 'the next key takes the head away again');
});
