import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { reopenPaper, ReopenPaper, readSheets } from '../engine/reopen-paper.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const trace = name => gzipSync('Input:3:' + name + '\nMagnification:1000\nUnit:1\nX Offset:0\nY Offset:0\n{2\nx3,2:1,400000\n}2\n');
async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdom-reopen-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.tex');
  const source = '\\begin{document}\nHere is some text\n\\end{document}';
  const artifact = async (name, bytes) => {
    const filePath = path.join(dir, name);
    await writeFile(filePath, bytes);
    return { filePath, sha256: hash(bytes) };
  };
  const proof = { source, rootHash: hash(source),
    pdf: await artifact('stored.bin', 'fake'), synctex: await artifact('stored.gz', trace(file)) };
  const controller = new AbortController();
  const render = async cmd => {
    assert.equal(cmd, 'pdfinfo');
    return { stdout: 'Pages: 2\nPage 1 size: 612 x 792 pts\nPage 2 size: 792 x 612 pts\n' };
  };
  const open = () => reopenPaper(dir, file, proof, dir, controller.signal, render);
  return { file, proof, open, controller, source };
}

test('stored Build locations work after autosave with no prior engine import', async t => {
  const { file, open, source } = await fixture(t);
  const now = source.replace('some', 'more');
  await writeFile(file, now);
  const paper = await open();
  assert.equal(paper.source, source);
  assert.equal(await readFile(paper.pdf, 'utf8'), 'fake');
  assert.equal(paper.papers[1].w, 792);
  paper.seq = 8;
  paper.page = async page => {
    assert.equal(page, 2);
    return { tsv: '4\n5\t2\t0\t0\t0\t0\t1\t1\t40\t9\t100\tHere is some text' };
  };
  assert.equal(await paper.patchesFor(now, 8), null);
  const rows = await paper.patchesFor(now, 8, ({page, edits}) => {
    assert.equal(page, 2);
    assert.equal(edits.length, 1);
    return [{text: 'Here is more text'}];
  });
  assert.equal(rows[0].rows[0].text, 'Here is more text');
  assert.equal(await paper.patchesFor(now, 7), null);
  assert.deepEqual(await paper.patchesFor(source, 8), []);
  paper.close();
  assert.equal(await paper.patchesFor(now, 8), null);
});

for (const artifact of ['pdf', 'synctex']) {
  test('a changed ' + artifact + ' cannot be mixed into an older snapshot', async t => {
    const { proof, open } = await fixture(t);
    await writeFile(proof[artifact].filePath, 'substitute');
    assert.equal(await open(), null);
  });
}

test('reject an unproved root or a cancelled open', async t => {
  const { proof, open, controller } = await fixture(t);
  const source = proof.source;
  proof.source += 'X';
  assert.equal(await open(), null);
  proof.source = source;
  controller.abort();
  assert.equal(await open(), null);
});

test('subdirectory inputs resolve from the Build cwd', async () => {
  const cwd = path.resolve('project'), file = path.join(cwd, 'chapter', 'main.tex');
  const index = await readSheets(trace('chapter/main.tex'), file, 'a\nb', cwd);
  assert.equal(index[2], 2);
  assert.equal(await readSheets(trace('other/main.tex'), file, 'a\nb', cwd), null);
});

test('a file the root reads is indexed by any name the map may have for it, however far into the map it is named', async () => {
  const cwd = path.resolve('work');
  const head = 'Input:1:canon.tex\nMagnification:1000\nUnit:1\nX Offset:0\nY Offset:0\n';
  // (more sheets than a header may hold before the file is first read)
  const filler = '{1\n' + 'x1,1:5,6\n'.repeat(400000) + '}1\n{2\nx1,2:5,6\n}2\n';
  const late = name => gzipSync(head + filler + 'Input:7:' + name + '\n{3\nx7,2:65536,131072\n}3\nPost scriptum:\n');
  const own = path.resolve('project/ch1.tex'), copy = path.join(cwd, 'overlay/ch1.tex');
  for (const named of [own, copy, 'overlay/ch1.tex']) {
    const index = await readSheets(late(named), [copy, own], 'a\nb\nc', cwd);
    assert.equal(index[2], 3, named);
    assert.ok(index.y[2] > 0);
  }
  assert.equal(await readSheets(late(path.resolve('project/ch2.tex')), [copy, own], 'a\nb\nc', cwd), null, 'another file');
  // (both names in one map: which was read is not known)
  const both = gzipSync(head + '{1\nx1,1:5,6\n}1\nInput:7:' + own + '\nInput:8:' + copy + '\n{2\nx7,2:5,6\n}2\nPost scriptum:\n');
  assert.equal(await readSheets(both, [copy, own], 'a\nb\nc', cwd), null);
});

test('simultaneous requests share a render and never evict a pending page', async () => {
  const calls = [];
  const render = async (cmd, args) => {
    calls.push(cmd);
    return { stdout: cmd === 'pdftocairo' ? Buffer.from(args[2]) : '4' };
  };
  const p = new ReopenPaper({ pageCount: 5, render });
  const replies = await Promise.all([1, 2, 2, 3, 4, 5].map(n => p.page(n)));
  assert.equal(replies.filter(Boolean).length, 6);
  assert.equal(calls.length, 10);
  assert.equal(p.pending.size, 0);
});

test('a SyncTeX offset after the footer invalidates the whole index even across inflater buffers', async () => {
  const header = 'Input:1:a.tex\nMagnification:1000\nUnit:1\nX Offset:0\nY Offset:0\n{1\nx1,1:5,6\n}1\n';
  const post = 'Post scriptum:\n';
  const aligned = header + '!'.repeat(16383 - header.length - post.length) + '\n' + post;
  const scan = str => readSheets(gzipSync(str), path.resolve('a.tex'), 'abc');
  for (const offset of [-5, 0, 2]) {
    const body = aligned.replace('!!!!!!!!', '!'.repeat(8 + offset));
    assert.equal((await scan(body))[1], 1);
    assert.equal(await scan(body + 'X Offset:10bp'), null);
    assert.equal(await scan(body + '\nY Offset:5bp\r\n'), null);
  }
});

test('lines typed on two pages make nothing, lines on one page make its patch', async () => {
  const source = '\\begin{document}\na\n\nb\n\nc\n\\end{document}';
  const sheets = { 2: 1, 4: 2, 6: 2, y: { 2: 100, 4: 200, 6: 300 } };
  const p = new ReopenPaper({ source, sheets, papers: [{}, {}], pageCount: 2 });
  p.seq = 1;
  p.page = async () => ({});
  const typeset = ({ page, edits }) => [{ page, lines: edits.map(edit => edit.number) }];
  const two = source.replace('\na\n', '\nax\n').replace('\nb\n', '\nby\n');
  assert.equal(await p.patchesFor(two, 1, typeset), null);
  const one = source.replace('\nb\n', '\nby\n').replace('\nc\n', '\ncz\n');
  assert.deepEqual(await p.patchesFor(one, 1, typeset), [{ page: 2, rows: [{ page: 2, lines: [4, 6] }] }]);
  p.close();
});
