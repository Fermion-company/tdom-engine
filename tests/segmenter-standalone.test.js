// Standalone generated-content commands (\maketitle, \tableofcontents, …)
// must be isolated into their own block on BOTH sides: text typed on the
// very next line (no blank line) is the user's paragraph, and it must not
// share the fate of the title block (whole-block exact chunk, freezable).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { segmentBody } from '../engine/segmenter.js';

const texts = (src) => segmentBody(src, 0).map((s) => s.text);

test('a line holding only \\maketitle becomes its own block', () => {
  assert.deepEqual(texts('\\maketitle\nTEXT LINE\n\n\\section{A}\nBody text'), [
    '\\maketitle',
    'TEXT LINE\n',
    '\\section{A}\nBody text',
  ]);
});

test('standalone command splits away from the paragraph above it', () => {
  assert.deepEqual(texts('para above\n\\maketitle\npara below'), [
    'para above\n',
    '\\maketitle',
    'para below',
  ]);
});

test('inside an environment the command does not split', () => {
  assert.deepEqual(texts('\\begin{titlepage}\n\\maketitle\n\\end{titlepage}'), [
    '\\begin{titlepage}\n\\maketitle\n\\end{titlepage}',
  ]);
});

test('a trailing comment still counts as standalone', () => {
  assert.deepEqual(texts('\\maketitle % comment\nafter'), ['\\maketitle % comment', 'after']);
});

test('toc family is isolated the same way', () => {
  assert.deepEqual(texts('\\tableofcontents\nchapter text'), ['\\tableofcontents', 'chapter text']);
});

test('documents without standalone lines segment as before', () => {
  assert.deepEqual(texts('one para\n\nsecond para\n\n\\section{S}\nsec body'), [
    'one para\n',
    'second para\n',
    '\\section{S}\nsec body',
  ]);
});

test('\\maketitle with an argument-like tail stays a normal paragraph start', () => {
  // not "only the command on the line" — the conservative rule leaves it merged
  assert.deepEqual(texts('\\maketitle text on the same line\nmore'), [
    '\\maketitle text on the same line\nmore',
  ]);
});

test('align row spacing does not swallow the following prose', () => {
  assert.deepEqual(texts('\\begin{align}\na&=b\\\\[2mm]\nc&=d\n\\end{align}\n\nplain tail'), [
    '\\begin{align}\na&=b\\\\[2mm]\nc&=d\n\\end{align}\n',
    'plain tail',
  ]);
});

test('a real display delimiter still owns internal blank lines', () => {
  assert.deepEqual(texts('before\\[\nx=1\n\ny=2\n\\]\nafter\n\ntail'), [
    'before\\[\nx=1\n\ny=2\n\\]\nafter\n',
    'tail',
  ]);
});

test('KKluaverb payloads do not open braces or comments for the segmenter', () => {
  assert.deepEqual(texts('A \\KKverb|{| B.\n\nNext.'), ['A \\KKverb|{| B.\n', 'Next.']);
  assert.deepEqual(texts('\\KKcodeS\n\\begin{itemize} % {\n\n\\KKcodeE\n\nNext.'), [
    '\\KKcodeS\n\\begin{itemize} % {\n\n\\KKcodeE\n',
    'Next.',
  ]);
});

test('diffBlocks keeps the unchanged blocks between two changed regions (#96)', async () => {
  const { diffBlocks } = await import('../engine/segmenter.js');
  const old = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].map((t, i) => ({ id: `o${i}`, hash: t, text: t, start: 0, end: 0 }));
  const segs = ['a', 'B', 'X', 'c', 'd', 'e', 'f', 'g', 'h', 'I', 'j'].map((t) => ({ hash: t, text: t, start: 0, end: 0 }));
  let n = 0;
  const d = diffBlocks(old, segs, () => n++);
  assert.deepEqual(d.blocks.map((b) => b.id), ['o0', 'o1', 'b0', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7', 'o8', 'o9']);
  assert.deepEqual([...d.dirty], ['o1', 'b0', 'o8']);
  assert.equal(d.bounds.regions, 2);
  // the boundary before c (old 2) survives before its new place (3), after an edit
  assert.deepEqual(d.bounds.boundaryMap.get(2), { to: 3, exact: false });
  assert.deepEqual(d.bounds.boundaryMap.get(1), { to: 1, exact: true });
  assert.deepEqual(d.bounds.boundaryMap.get(8), { to: 9, exact: false },
    'the exit of unchanged h remains the input of edited I');
  assert.deepEqual(d.bounds.changedOld, [1, 8]);
  assert.deepEqual(d.bounds.changedNew, [1, 2, 9]);
});

test('the boundaries on both sides of a pure deletion map to the place of the removed blocks', async () => {
  const { diffBlocks } = await import('../engine/segmenter.js');
  const { preserveCheckpointSuffix } = await import('../engine/checkpoint/checkpoint-preservation.js');
  const blocks = text => text.split('').map((hash, index) => ({ id: `b${index}`, hash, text: hash, start: index, end: index + 1 }));
  const old = blocks('abcdefghij');
  for (const [next, before, after, to, exact] of [
    ['aBcdfghiJ', 4, 5, 4, false], // e removed between two other changes
    ['abcdfghij', 4, 5, 4, true], // e removed, nothing else changed
    ['abcghij', 3, 6, 3, true], // d, e and f removed
  ]) {
    const diff = diffBlocks(old, blocks(next), () => 99);
    assert.deepEqual(diff.bounds.boundaryMap.get(before), { to, exact }, `${next}: the boundary before the removed blocks`);
    assert.deepEqual(diff.bounds.boundaryMap.get(after), { to, exact: false }, `${next}: the boundary after them`);
    // the peer of the earlier one is kept there, whichever the map lists first
    for (const order of [(a, b) => a - b, (a, b) => b - a]) {
      const sent = [];
      const dyingPids = new Set();
      const checkpoints = new Map(old.map((_, index) => index).concat(old.length).sort(order)
        .map(index => [index, { was: index, pid: 100 + index, send: line => sent.push([index, line]) }]));
      const kept = preserveCheckpointSuffix({ checkpoints, renderHold: new Map(), editHold: [], bounds: diff.bounds, dyingPids });
      assert.equal(kept.checkpoints.get(to).was, before, `${next}: the state before the removed blocks stands there`);
      assert.equal(!!kept.checkpoints.get(to).vstale, !exact);
      assert.ok(sent.some(([index, line]) => index === after && line === 'DIE\n'), `${next}: the one after them is told to die`);
      assert.ok(dyingPids.has(100 + after));
      const alive = new Set([...kept.checkpoints.values()].map(peer => peer.was));
      for (const index of checkpoints.keys()) {
        assert.equal(alive.has(index) || sent.some(([dead]) => dead === index), true, `${next}: peer ${index} is kept or told to die`);
      }
      assert.equal(kept.kept, kept.checkpoints.size);
      assert.equal(kept.kept + kept.died, checkpoints.size);
    }
  }
});

test('a group that ends in a line break and a brace closes', () => {
  // `\\}` is \\ followed by a real closing brace, not an escaped one
  const src = '\\funcentry{a\\\\\nb}{}%\n{c \\meta{box} \\\\}\n\\index{q}%\n\nNext paragraph.\n\nThird \\{ printed \\} braces.\n\nLast.\n';
  assert.deepEqual(texts(src).map((t) => t.trim().split('\n')[0]),
    ['\\funcentry{a\\\\', 'Next paragraph.', 'Third \\{ printed \\} braces.', 'Last.']);
});

test('a page eject after an explicit paragraph stays with the page it finishes', () => {
  const paragraph = String.raw`Ratio $\frac{a}{b}$.\par`;
  const eject = '\n\\newpage % End of sheet\n';
  const source = paragraph + eject + paragraph + eject + 'Last';
  assert.deepEqual(texts(source), [
    paragraph + eject.trimEnd(), paragraph + eject.trimEnd(), 'Last',
  ]);
  const memo = {};
  segmentBody(source, 0, { memo });
  const joined = source.replace('\\par', '');
  assert.deepEqual(segmentBody(joined, 0, { memo }), segmentBody(joined, 0));
});

test('an eject in a literal, a group or a conditional keeps the enclosing block', () => {
  for (const [open, close] of [
    ['{', '}'], ['\\begin{verbatim}', '\\end{verbatim}'], ['\\iffalse', '\\fi'],
    ['\\begingroup', '\\endgroup'], ['$', '$'],
  ]) {
    assert.equal(texts([open, 'text.\\par', '\\newpage', 'Next', close].join('\n')).length, 1);
  }
});
