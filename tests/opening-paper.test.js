// The paper of a document that is still being opened, asked for by the name
// of that open: GET /canonical.pdf?opening=<openRequestId> (docs/10 §10.4w).
// A host with no paper of the document shows it before /open has answered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { texReady } from './helpers/paper-compare.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ALPHA = '\\documentclass{article}\n\\begin{document}\nAlpha sheet.\n\\end{document}\n';
// A document whose walk takes its time and whose paper does not: the loop
// runs in every job but the exact compile's (its job is named canon).
const BETA = [
  '\\documentclass{article}',
  '\\edef\\thisjob{\\jobname}\\edef\\exactjob{\\detokenize{canon}}',
  '\\newcommand\\slow{\\ifx\\thisjob\\exactjob\\else{\\count255=0 \\loop\\advance\\count255 by 1 \\ifnum\\count255<1500000 \\repeat}\\fi}',
  '\\begin{document}',
  ...Array.from({ length: 16 }, (_, i) => `\\slow Beta sheet, paragraph ${i + 1}.\n`),
  '\\end{document}', '',
].join('\n');

// the server as the app starts it
async function startServer(t, work) {
  const port = await new Promise((resolve, reject) => {
    const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), TDOM_SAMPLE: 'demo-lua.tex', TDOM_REOPEN_PREVIEW: '1', TDOM_WORKDIR: work, TDOM_MAX_CHECKPOINTS: '8' } });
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

test('the finished paper of a document being opened is served under that open\'s name before /open answers, and no other document\'s is',
  { skip: !texReady ? 'lualatex not installed' : process.platform === 'win32' && 'its timing has not been run on Windows', timeout: 240_000 }, async (t) => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tdom-opening-paper-')));
    const { base, output } = await startServer(t, path.join(dir, 'work'));
    // (behind the server's own end: it writes there until then)
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = (name) => path.join(dir, name);
    writeFileSync(file('alpha.tex'), ALPHA);
    writeFileSync(file('beta.tex'), BETA);
    const open = (name, text, id) => fetch(base + '/open', { method: 'POST',
      body: JSON.stringify({ text, filePath: file(name), projectRoot: dir, compactResponse: true, openRequestId: id }) }).then((r) => r.json());
    // `{ status, name, bytes }` of what the open named `id` is given
    const paper = async (id, more = '') => {
      const response = await fetch(`${base}/canonical.pdf?opening=${id}${more}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      return { status: response.status, name: response.headers.get('x-tdom-opening'), length: response.headers.get('content-length'), bytes };
    };
    const words = (bytes) => {
      writeFileSync(file('served.pdf'), bytes);
      return execFileSync('pdftotext', [file('served.pdf'), '-'], { encoding: 'utf8' });
    };
    const served = async (id, what) => {
      for (const end = performance.now() + 120_000; ;) {
        const got = await paper(id);
        if (got.status === 200) return got;
        assert.ok(performance.now() < end, `no paper for ${what}:\n${output()}`);
        await delay(50);
      }
    };

    assert.equal((await paper('open-a')).status, 404, 'nothing is being opened');
    assert.ok((await open('alpha.tex', ALPHA, 'open-a')).editStream, output());
    const alpha = await served('open-a', 'the first document');
    assert.equal(alpha.name, 'open-a', 'the answer names the open it is of');
    assert.equal(Number(alpha.length), alpha.bytes.length);
    assert.match(words(alpha.bytes), /Alpha sheet/);
    assert.equal((await paper('open-z')).status, 404, 'an open the engine has not heard of');
    assert.equal((await paper('open-a', '&max=64')).status, 413, 'a paper larger than the host takes');
    assert.equal((await paper('open-a', `&max=${alpha.bytes.length}`)).status, 200);

    // another document: until its own paper is done there is none for it,
    // though the engine still has the one of the document before
    let answered = false;
    const began = performance.now();
    const beta = open('beta.tex', BETA, 'open-b').then((answer) => { answered = performance.now(); return answer; });
    let first = null, early = false;
    for (const end = began + 120_000; !first;) {
      const got = await paper('open-b');
      if (got.status === 200) {
        first = got;
        early = !answered;
        t.diagnostic(`the paper of the second document was served ${Math.round(performance.now() - began)} ms after its open began`);
      } else {
        assert.equal(got.status, 404);
        assert.ok(performance.now() < end && !answered, `no paper while the second document opened:\n${output()}`);
        await delay(25);
      }
    }
    assert.equal(first.name, 'open-b');
    const text = words(first.bytes);
    assert.match(text, /Beta sheet, paragraph 16/);
    assert.doesNotMatch(text, /Alpha/);
    assert.ok(early, 'served while /open was still unanswered');
    assert.equal((await paper('open-a')).status, 404, 'the document before is no longer the one being opened');
    assert.ok((await beta).editStream, output());
    t.diagnostic(`its /open answered after ${Math.round(answered - began)} ms`);
    // (a host may ask a moment after the answer: it is the same paper still)
    assert.deepEqual((await paper('open-b')).bytes, first.bytes);

    // the first document again, under another name: neither the name it had
    // nor the one of the document it replaced is answered
    assert.ok((await open('alpha.tex', ALPHA, 'open-a2')).editStream, output());
    assert.equal((await paper('open-b')).status, 404);
    assert.equal((await paper('open-a')).status, 404);
    assert.match(words((await served('open-a2', 'the first document opened again')).bytes), /Alpha sheet/);
  });
