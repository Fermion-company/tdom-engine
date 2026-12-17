// The steps of a beamer frame as one slide (web/slide-steps.js): the plan only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../web/slide-steps.js', import.meta.url), 'utf8'), context);
const { plan, moveFrame, dropBy, copyFrame, addFrame, dropFrame } = context.TdomSlideSteps;
const MAP = { pages: 5, frames: [{ index: 1, from: 1, to: 1, steps: 1 }, { index: 2, from: 2, to: 4, steps: 3 }, { index: 3, from: 5, to: 5, steps: 1 }] };
const row = (steps, page) => ({ ...steps.get(page) });

test('a frame shows its last step and keeps the others, in order, after it', () => {
  const steps = plan(MAP, 5, new Map());
  assert.deepEqual(row(steps, 4), { frame: 2, step: 3, steps: 3, shown: true, order: 4 });
  assert.deepEqual([2, 3].map((page) => [steps.get(page).shown, steps.get(page).order]), [[false, 5], [false, 5]]);
  assert.ok(steps.get(1).order < steps.get(4).order && steps.get(3).order < steps.get(5).order);
});

test('the step picked for a frame is the one shown; a pick the frame does not have is not', () => {
  assert.equal(plan(MAP, 5, new Map([[2, 1]])).get(2).shown, true);
  assert.equal(plan(MAP, 5, new Map([[2, 1]])).get(4).shown, false);
  assert.equal(plan(MAP, 5, new Map([[2, 7]])).get(4).shown, true);
});

test('a map of a paper with another number of pages groups nothing', () => {
  assert.equal(plan(MAP, 6, new Map()), null);
  assert.equal(plan(null, 5, new Map()), null);
  assert.equal(plan({ pages: 5, frames: [MAP.frames[1]] }, 5, new Map()), null);
});

const TEXT = String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}\titlepage\end{frame}
% between one and two
\begin{frame}{Two}
a \pause b
\end{frame}

\section{S}
\begin{frame}{Three}
c
\end{frame}
\end{document}
`;
const FRAMES = [
  { index: 1, from: 1, to: 1, steps: 1, fromLine: 3, toLine: 3 },
  { index: 2, from: 2, to: 3, steps: 2, fromLine: 5, toLine: 7 },
  { index: 3, from: 4, to: 4, steps: 1, fromLine: 10, toLine: 12 },
];
const applyEdit = (text, edit) => {
  const lines = text.split('\n');
  const offset = ({ line, column }) => lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + column - 1;
  assert.equal(text.slice(offset(edit.start), offset(edit.end)), edit.baseValue);
  return text.slice(0, offset(edit.start)) + edit.replacement + text.slice(offset(edit.end));
};

test('moving a frame later trades it with the next and leaves what stands between', () => {
  const edit = moveFrame(TEXT, FRAMES, 2, 1);
  const moved = applyEdit(TEXT, edit);
  assert.equal(moved, String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}\titlepage\end{frame}
% between one and two
\begin{frame}{Three}
c
\end{frame}

\section{S}
\begin{frame}{Two}
a \pause b
\end{frame}
\end{document}
`);
  assert.deepEqual(Array.from(edit.frames, (({ index, was, from, to, fromLine, toLine }) => [index, was, from, to, fromLine, toLine])),
    [[1, 1, 1, 1, 3, 3], [2, 3, 2, 2, 5, 7], [3, 2, 3, 4, 10, 12]]);
});

test('moving a frame earlier is the same trade from the other side, and twice is the source again', () => {
  const earlier = moveFrame(TEXT, FRAMES, 2, -1);
  const once = applyEdit(TEXT, earlier);
  assert.ok(once.indexOf('{Two}') < once.indexOf('titlepage'));
  assert.deepEqual(Array.from(earlier.frames, (({ was, from, to, fromLine, toLine }) => [was, from, to, fromLine, toLine])),
    [[2, 1, 2, 3, 5], [1, 3, 3, 7, 7], [3, 4, 4, 10, 12]]);
  const back = moveFrame(once, earlier.frames, 1, 1);
  assert.equal(applyEdit(once, back), TEXT);
});

test('no move past either end, nor of a frame that shares its lines with other text', () => {
  assert.equal(moveFrame(TEXT, FRAMES, 1, -1), null);
  assert.equal(moveFrame(TEXT, FRAMES, 3, 1), null);
  const shared = TEXT.replace(String.raw`\begin{frame}{Two}`, String.raw`x \begin{frame}{Two}`);
  assert.equal(moveFrame(shared, FRAMES, 2, 1), null);
  const tail = TEXT.replace('c\n' + String.raw`\end{frame}`, 'c\n' + String.raw`\end{frame} y`);
  assert.equal(moveFrame(tail, FRAMES, 2, 1), null);
  assert.equal(moveFrame(TEXT, FRAMES.map(({ fromLine, toLine, ...frame }) => frame), 2, 1), null);
});

test('a frame moved past several takes the far place and the ones passed step back one each', () => {
  const edit = moveFrame(TEXT, FRAMES, 1, 2);
  const moved = applyEdit(TEXT, edit);
  assert.equal(moved, String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}{Two}
a \pause b
\end{frame}
% between one and two
\begin{frame}{Three}
c
\end{frame}

\section{S}
\begin{frame}\titlepage\end{frame}
\end{document}
`);
  assert.deepEqual(Array.from(edit.frames, (({ index, was, from, to, fromLine, toLine }) => [index, was, from, to, fromLine, toLine])),
    [[1, 2, 1, 2, 3, 5], [2, 3, 3, 3, 7, 9], [3, 1, 4, 4, 12, 12]]);
  assert.equal(applyEdit(moved, moveFrame(moved, edit.frames, 3, -2)), TEXT);
  assert.equal(moveFrame(TEXT, FRAMES, 1, 3), null);
  assert.equal(moveFrame(TEXT, FRAMES, 2, 0), null);
});

test('a drop in a gap beside the frame is no move; elsewhere it is the places between', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map((gap) => dropBy(2, gap)), [-1, 0, 0, 1, 2]);
  assert.deepEqual([0, 1, 2].map((gap) => dropBy(1, gap)), [0, 0, 1]);
});

const shape = (edit) => Array.from(edit.frames, ({ index, was, from, to, fromLine, toLine }) => [index, was, from, to, fromLine, toLine]);

test('a slide copied stands after itself, with its steps', () => {
  const edit = copyFrame(TEXT, FRAMES, 2);
  const out = applyEdit(TEXT, edit);
  assert.equal(out.split(String.raw`\begin{frame}{Two}`).length, 3);
  assert.ok(out.indexOf('\\section{S}') > out.lastIndexOf('{Two}'));
  assert.equal(edit.pages, 6);
  assert.deepEqual(shape(edit), [[1, 1, 1, 1, 3, 3], [2, 2, 2, 3, 5, 7], [3, null, 4, 5, 8, 10], [4, 3, 6, 6, 13, 15]]);
});

test('a slide added is an empty frame of one step after the one named', () => {
  const edit = addFrame(TEXT, FRAMES, 1);
  const out = applyEdit(TEXT, edit);
  assert.ok(out.includes('\\titlepage\\end{frame}\n\\begin{frame}{}\n\n\\end{frame}\n% between'));
  assert.equal(edit.pages, 5);
  assert.deepEqual(shape(edit), [[1, 1, 1, 1, 3, 3], [2, null, 2, 2, 4, 6], [3, 2, 3, 4, 8, 10], [4, 3, 5, 5, 13, 15]]);
});

test('a slide taken out leaves the lines around it; the copy taken out again is the source', () => {
  const edit = dropFrame(TEXT, FRAMES, 2);
  const out = applyEdit(TEXT, edit);
  assert.ok(!out.includes('{Two}'));
  assert.ok(out.includes('% between one and two\n\n\\section{S}'));
  assert.equal(edit.pages, 2);
  assert.deepEqual(shape(edit), [[1, 1, 1, 1, 3, 3], [2, 3, 2, 2, 7, 9]]);
  const copied = copyFrame(TEXT, FRAMES, 2);
  assert.equal(applyEdit(applyEdit(TEXT, copied), dropFrame(applyEdit(TEXT, copied), copied.frames, 3)), TEXT);
  assert.equal(dropFrame(TEXT, [FRAMES[0]], 1), null);
  const shared = TEXT.replace(String.raw`\begin{frame}{Two}`, String.raw`x \begin{frame}{Two}`);
  assert.equal(dropFrame(shared, FRAMES, 2), null);
  assert.equal(copyFrame(shared, FRAMES, 2), null);
});
