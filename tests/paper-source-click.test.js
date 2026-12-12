import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import vm from 'node:vm';

const source = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\usepackage{fancyvrb,listings}
\NewDocumentEnvironment{buffered}{+b}{\par\ttfamily #1\par}{}
\begin{document}
First line of the paragraph
\textbf{Harbourside} and the lighthouse.
\begin{verbatim}
bluegate = 13
\end{verbatim}
\begin{Verbatim}
greengate = 17
\end{Verbatim}
\begin{lstlisting}[basicstyle=\ttfamily,columns=fullflexible]
redgate = 21
\end{lstlisting}
\begin{buffered}
north beacon 43\\
south beacon 45
\end{buffered}
\newpage
\begin{verbatim}
7=8 parallel
\end{verbatim}
A separate paragraph.

The answer is $7{}\mathord{=}{}8$ parallel to the shore.
\end{document}`;
const lineOf = token => source.split('\n').findIndex(line => line.includes(token)) + 1;

async function open(t) {
  const project = realpathSync(mkdtempSync(path.join(tmpdir(), 'tdom-navigation-')));
  const file = path.join(project, 'main.tex');
  writeFileSync(file, source);
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url), detached: true, stdio: 'ignore',
    env: { ...process.env, PORT: String(port), TDOM_WORKDIR: path.join(project, 'work'), TDOM_SAMPLE: 'demo-lua.tex' },
  });
  const stopped = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      child.kill('SIGTERM');
      await Promise.race([stopped, sleep(5000, null, { ref: false })]);
      if (child.exitCode === null && !child.signalCode) process.kill(-child.pid, 'SIGKILL');
      await stopped;
    }
    rmSync(project, { recursive: true, force: true });
  });
  const request = async (url, body) => {
    const response = await fetch('http://127.0.0.1:' + port + url, body && { method: 'POST', body: JSON.stringify(body) });
    return { status: response.status, ...await response.json() };
  };
  async function until(read) {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      assert.equal(child.exitCode, null);
      const result = await read();
      if (result) return result;
      await sleep(100);
    }
    assert.fail('server did not settle');
  }
  await until(() => request('/status').catch(() => null));
  assert.equal((await request('/open', { filePath: file, projectRoot: project, text: source })).status, 200);
  const { id, rev } = await until(async () => {
    const { canonical, srcRev, busy } = await request('/status');
    assert.ok(!canonical?.error, canonical?.error);
    return !busy && canonical?.id && canonical.rev === srcRev && canonical;
  });
  const { pages } = await request('/canonical/boxes?c=' + id);
  return { snapshot: await request('/dom'), pages, id, rev, click: point => request('/synctex', { ...point, id, displayedSourceRev: rev }) };
}

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
function viewer(pages, appliedSrcRev) {
  const context = vm.createContext({
    appliedSrcRev, canonicalTextBoxes: async (id, page) => [pages[page - 1]],
    commandDrawsInk: () => true, snapshotLocationForInk: (snapshot, block) => block.source.start,
  });
  vm.runInContext(app.slice(app.indexOf('function clickSourceText('), app.indexOf('async function snapshotLocationForInk(')) +
    app.slice(app.indexOf('async function currentLocationForPaperClick('), app.indexOf('function sourceDistanceToRegion(')) +
    app.slice(app.indexOf('function printedKey('), app.indexOf('function textRegionNodes(')), context);
  return context;
}

test('navigation on canonical paper with form sheets', { skip: spawnSync('lualatex', ['--version']).status !== 0,
  timeout: 210000 }, async t => {
  const { snapshot, pages, id, rev, click } = await open(t);
  const view = viewer(pages, rev);
  const center = (page, word) => {
    const box = pages[page - 1].findLast(b => b.text === word);
    assert.ok(box, JSON.stringify(pages[page - 1].map(b => b.text)));
    return { page, x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 };
  };
  await t.test('a compact equation in a listing cannot steal a spaced formula', async () => {
    const answer = await click(center(2, '7=8'));
    assert.equal(answer.line, lineOf('The answer'));
  });
  for (const [word, token] of [['Harbourside'], ['bluegate'], ['greengate'], ['redgate'], ['beacon', 'south']]) {
    await t.test(word, async () => {
      const point = center(1, word);
      const answer = await click(point);
      // Supply one resident chunk as the nearest ink. Its page and source
      // ranges, and those of the other blocks, are the server's /dom.
      const block = snapshot.blocks.find(b => b.source.start.line <= lineOf(token ?? word) &&
        b.source.end.line >= lineOf(token ?? word));
      assert.ok(block, JSON.stringify(snapshot.blocks.map(b => b.source)));
      const dl = { commands: [{ ...point, src: block.id, op: 'chunk' }] };
      const location = answer.status === 200 ? answer :
        await view.currentLocationForPaperClick(snapshot, dl, point, () => true, null, { id, rev, page: 1 });
      assert.equal(answer.status, 404);
      assert.equal(location.line, lineOf(token ?? word));
    });
  }
});

test('a repeated row, a different revision and a margin click keep the block fallback', async () => {
  const view = viewer([[{ text: 'sparkle', left: 1, right: 10, top: 1, bottom: 9 }]], 2);
  const source = { file: 'main.tex', start: { line: 1 }, end: { line: 3 } };
  const blocks = [{ id: 'b', source, pages: [1] }];
  const dl = { commands: [{ src: 'b', x: 0, y: 0 }] };
  const at = (text, x, rev) => view.currentLocationForPaperClick({
    blocks, sources: [{ file: source.file, text }], srcRev: rev,
  }, dl, { x, y: 5 }, () => true, null, { id: 1, rev, page: 1 });
  assert.equal((await at('title\nsparkle\nsparkle', 4, 2)).line, 1);
  assert.equal((await at('title\nsparkle', 4, 1)).line, 1);
  assert.equal((await at('title\nsparkle', 12, 2)).line, 1);
});
