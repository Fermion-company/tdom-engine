import test from 'node:test';
import assert from 'node:assert/strict';
import { changedLines, matchRows, indexSheets, previewBudget, currentPreview, typedOnly } from '../engine/reopen-preview.js';

const document = body => '\\documentclass{article}\n\\begin{document}\n' + body + '\n\\end{document}\n';
const original = 'Sample これは最初の段落。式';
const next = 'Another 別の段落です。';
const base = document(original + '\n\n' + next);
const edit = (after, limit = 100000) => changedLines(base, after, limit);
const first = s => base.replace('これは', s + 'これは');
const rows = [
  '4\t7\t1\t0\t0\t0\t10\t20\t150\t14\t-1\t###LINE###',
  '5\t7\t1\t0\t0\t0\t10\t20\t32\t14\t100\tSample',
  '5\t7\t1\t0\t0\t1\t45\t20\t100\t14\t100\tこれは最初の段落。式',
].join('\n');

test('a preview is always relative to the Build, including undo', () => {
  assert.deepEqual(edit(base), []);
  for (const s of ['訳', '訳注', '訳', '']) {
    const lines = edit(first(s));
    assert.equal(lines.length, s ? 1 : 0);
    if (s) assert.equal(lines[0].number, 3);
  }
});

test('each changed paragraph stays in the snapshot', () => {
  const both = first('訳注').replace('別の', '別々の');
  assert.deepEqual(edit(both).map(c => c.number), [3, 5]);
  assert.deepEqual(edit(both.replace('訳注', '')).map(c => c.number), [5]);
});

test('declines unbounded or structural changes and notes in comments', () => {
  for (const source of [first('\n'), first('\\par '), first('$'), first('%'), first('{'),
    base.replace('article', 'report'), first('\\footnote{note}')]) assert.equal(edit(source), null);
  assert.equal(edit(first('訳'), 1), null);
  const comment = document('Unchanged % comment');
  assert.equal(changedLines(comment, comment.replace('comment', 'new'), 10000), null);
});

test('match a whole literal row with its source position', () => {
  const [patch] = matchRows(rows, edit(first('訳注')));
  assert.equal(patch.text, 'Sample 訳注これは最初の段落。式');
  assert.equal(patch.x, 10);
  assert.equal(patch.width, 135);
  assert.equal(patch.y, 20);
  assert.equal(patch.height, 14);

});

test('deletion and replacement erase the old print exactly once', () => {
  for (const replacement of ['', '第三', '特別な']) {
    const out = matchRows(rows, edit(base.replace('最初', replacement)));
    assert.equal(out.length, 1);
    assert.equal(out[0].text, 'Sample これは' + replacement + 'の段落。式');
  }
});

test('ambiguous, missing or malformed rows cannot be painted', () => {
  for (const tsv of ['', rows + '\n' + rows, rows.replace('最初', '別'), rows.replace('100\t14', '-1\t14')]) {
    assert.equal(matchRows(tsv, edit(first('訳'))), null);
  }
});

test('only a uniquely mapped root line can claim a sheet', () => {
  const trace = 'Input:1:/book.tex\nInput:2:/other.tex\n{7\nx1,3:1,2\ng1,3:2,2\nx2,5:1,1\n}7\n{8\nx1,5:3,2\n}8\n';
  const index = new Int32Array(6);
  const sheet = indexSheets(trace, 1, index);
  assert.deepEqual([...index], [0, 0, 0, 7, 0, 8]);
  indexSheets('x1,5:3,2\n{9\nx1,3:4,5\n}9\n', 1, index, sheet);
  assert.equal(index[3], -1);
  assert.equal(index[5], 8);
});

test('budgets scale on small and large machines', () => {
  for (const gb of [2, 4, 12, 32, 64]) {
    assert.equal(previewBudget(2 * gb * 2 ** 30), 2 * previewBudget(gb * 2 ** 30));
  }
});

test('a late result never crosses the stream or the latest accepted edit', () => {
  const live = { epoch: 2, stream: 'a', seq: 12 };
  assert.ok(currentPreview(live, { ...live }));
  for (const change of [{ epoch: 1 }, { stream: 'b' }, { seq: 11 }, { seq: 13 }]) {
    assert.ok(!currentPreview(live, { ...live, ...change }));
  }
  assert.ok(!currentPreview(null, live));
});

test('math, footnotes, headings and multiline splices wait for the resident', () => {
  for (const line of ['alpha $x$', 'alpha\\footnote{x}', '\\section{alpha}', 'alpha\\(x\\)']) {
    assert.equal(changedLines(document(line), document(line.replace('alpha', 'alphaX')), 4096), null);
  }
});

test('a hyphenated repeat cannot select the wrong printed paragraph', () => {
  const text = document('international\n\ninternational');
  const changes = changedLines(text, text.replace(/international\n\\end/, 'interXnational\n\\end'), 4096);
  const word = s => '4\n5\t1\t1\t0\t0\t0\t1\t10\t82\t14\t100\t' + s;
  assert.equal(matchRows([word('international'), word('inter-'), word('national')].join('\n'), changes), null);
});

test('a literal on a different baseline cannot stand in for an unmatched line', () => {
  const edits = edit(first('訳'));
  edits[0].baseline = 70;
  assert.equal(matchRows(rows, edits), null);
});

test('a repeated word row has one comparison per word', () => {
  const text = Array(128).fill('a').join(' ');
  const line = new String(text);
  let calls = 0;
  line.startsWith = (...args) => { calls++; return text.startsWith(...args); };
  const words = Array.from({ length: 128 }, (_, i) => '5\t1\t1\t0\t0\t0\t' + (12 * i) + '\t10\t10\t10\t100\ta');
  const result = matchRows('4\n' + words.join('\n'), [{ line, start: text.length, end: text.length, insert: 'X' }]);
  assert.equal(result[0].text, text + 'X');
  assert.equal(calls, 128);
});

test('a horizontal SyncTeX anchor cannot select an identical word in another column', () => {
  const edits = edit(first('訳'));
  const index = new Int32Array(8);
  index.y = new Float32Array(8);
  indexSheets('{1\nx2,5:658000,1645000\nx1,3:21050163,1645000\nx1,3:21050163,3025980\n', 1, index, 0, index.y);
  assert.ok(index.x[3] > 310);
  edits[0].anchorX = index.x[3];
  edits[0].baseline = index.y[3];
  assert.equal(matchRows(rows, edits), null);
});

test('a long book can spend a small patch allowance on one short line', () => {
  const source = document('short line\n' + 'unchanged\n'.repeat(20000));
  const change = changedLines(source, source.replace('short', 'shorter'), 4096);
  assert.equal(change.length, 1);
  assert.equal(change[0].insert, 'er');
});

test("this session's lines are put on the paper's text only where the paper has those lines", () => {
  // typed before the session, after the paper: a sentence in B, and D taken out
  const then = 'A\nB\nC\nD\nE\n', open = 'A\nB more\nC\nE\n';
  assert.equal(typedOnly(then, then, 'A!\nB\nC\nD\nE\n'), 'A!\nB\nC\nD\nE\n');
  assert.equal(typedOnly(then, open, open), then);
  assert.equal(typedOnly(then, open, 'A!\nB more\nC\nE\n'), 'A!\nB\nC\nD\nE\n', 'a line before them');
  assert.equal(typedOnly(then, open, 'A\nB more\nC\nE!\n'), 'A\nB\nC\nD\nE!\n', 'a line after them');
  assert.equal(typedOnly(then, open, 'A\nB more!\nC\nE\n'), null, 'one of them');
  assert.equal(typedOnly(then, open, 'A\nB more\nC!\nE\n'), null, 'a line between two of them');
});

test('a line left empty before the session, at the edge of what was typed then, is not a neighbour of it', () => {
  // The paper has P and E. Q was added to P and two empty lines after it,
  // then the session typed Z on the last of those: a paragraph of its own,
  // which the paper has no line for.
  assert.equal(typedOnly('P\n\nE\n', 'PQ\n\n\n\nE\n', 'PQ\n\nZ\n\nE\n'), null);
  // An empty line was put before R, and the session typed Z on it.
  assert.equal(typedOnly('P\nR\n', 'P\n\nR\n', 'P\nZ\nR\n'), null);
  // (the lines next to those still are the paper's)
  assert.equal(typedOnly('P\nR\nS\n', 'P\n\nR\nS\n', 'P\n\nR\nS!\n'), 'P\nR\nS!\n');
  assert.equal(typedOnly('O\nP\nR\n', 'O\nP\n\nR\n', 'O!\nP\n\nR\n'), 'O!\nP\nR\n');
});
