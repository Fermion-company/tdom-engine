import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({});
vm.runInContext(fs.readFileSync(new URL('../web/present-core.js', import.meta.url), 'utf8'), context);
const { clamp, pageOf, move, frameNotes, frameKeys, clock } = context.TdomPresent;
const plain = (value) => JSON.parse(JSON.stringify(value));

const MAP = { pages: 6, frames: [
  { index: 1, from: 1, to: 1, steps: 1 },
  { index: 2, from: 2, to: 4, steps: 3 },
  { index: 3, from: 5, to: 6, steps: 2 },
] };

test('a place is a frame and a step; its page is read from the map', () => {
  assert.equal(pageOf(MAP, { frame: 2, step: 3 }), 4);
  assert.equal(pageOf(MAP, { frame: 9, step: 1 }), null);
  // a step typed into frame 1: the same place is another page
  const grown = { pages: 7, frames: [{ index: 1, from: 1, to: 2, steps: 2 }, { index: 2, from: 3, to: 5, steps: 3 }, { index: 3, from: 6, to: 7, steps: 2 }] };
  assert.equal(pageOf(grown, { frame: 2, step: 3 }), 5);
});

test('next and prev walk the steps and cross frames; a slide move lands on a first step', () => {
  const walk = [];
  for (let pos = move(MAP, null, 'first'); pos; pos = move(MAP, pos, 'next')) walk.push(pageOf(MAP, pos));
  assert.deepEqual(walk, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(plain(move(MAP, { frame: 3, step: 1 }, 'prev')), { frame: 2, step: 3 });
  assert.deepEqual(plain(move(MAP, { frame: 2, step: 2 }, 'next-slide')), { frame: 3, step: 1 });
  assert.deepEqual(plain(move(MAP, { frame: 2, step: 2 }, 'prev-slide')), { frame: 2, step: 1 });
  assert.deepEqual(plain(move(MAP, { frame: 2, step: 1 }, 'prev-slide')), { frame: 1, step: 1 });
  assert.deepEqual(plain(move(MAP, { frame: 1, step: 1 }, 'last')), { frame: 3, step: 2 });
  assert.equal(move(MAP, { frame: 3, step: 2 }, 'next'), null);
  assert.equal(move(MAP, { frame: 1, step: 1 }, 'prev'), null);
  assert.equal(move({ frames: [] }, { frame: 1, step: 1 }, 'next'), null);
});

test('a place the map no longer has becomes the nearest it has', () => {
  assert.deepEqual(plain(clamp(MAP, { frame: 2, step: 7 })), { frame: 2, step: 3 });
  assert.deepEqual(plain(clamp(MAP, { frame: 8, step: 1 })), { frame: 3, step: 1 });
  assert.deepEqual(plain(clamp(MAP, {})), { frame: 1, step: 1 });
});

test('the notes of a frame are the \\note arguments within its lines', () => {
  const text = String.raw`\begin{frame}{A}
x \note{say {this} first} % \note{not this}
\note[item]<2>{ignored form}
\note[item]{second
  line}
\end{frame}
\begin{frame}{B}\note{other}\end{frame}
`;
  assert.deepEqual(plain(frameNotes(text, { fromLine: 1, toLine: 6 })), ['say {this} first', 'second\nline']);
  assert.deepEqual(plain(frameNotes(text, { fromLine: 7, toLine: 7 })), ['other']);
  assert.deepEqual(plain(frameNotes(text, { index: 1 })), []);
});

test('the clock reads minutes and seconds, hours from the first', () => {
  assert.deepEqual([0, 59_999, 60_000, 3_599_000, 3_600_000].map(clock), ['0:00', '0:59', '1:00', '59:59', '1:00:00']);
});

test('a slide is named by its opening line and its turn among the same lines, so its name moves with it', () => {
  const a = String.raw`\begin{frame}{A}
\end{frame}
\begin{frame}{B} % note
\end{frame}
\begin{frame}{A}
\end{frame}
`;
  const frames = [{ index: 1, fromLine: 1 }, { index: 2, fromLine: 3 }, { index: 3, fromLine: 5 }];
  assert.deepEqual(plain([...frameKeys(a, frames)]), [[1, String.raw`\begin{frame}{A}#1`], [2, String.raw`\begin{frame}{B}#1`], [3, String.raw`\begin{frame}{A}#2`]]);
  // B moved to the front: it keeps its name
  const b = String.raw`\begin{frame}{B} % note
\end{frame}
\begin{frame}{A}
\end{frame}
`;
  assert.equal(frameKeys(b, [{ index: 1, fromLine: 1 }, { index: 2, fromLine: 3 }]).get(1), String.raw`\begin{frame}{B}#1`);
  assert.equal(frameKeys(a, [{ index: 1 }]).size, 0);
});
