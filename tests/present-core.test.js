import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({});
vm.runInContext(fs.readFileSync(new URL('../web/present-core.js', import.meta.url), 'utf8'), context);
const { clamp, pageOf, move, frameNotes, frameKeys, pace, clock } = context.TdomPresent;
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

test('the pace is this run\'s clock against the earlier run\'s time to the same point', () => {
  const keys = new Map([[1, 'a'], [2, 'b'], [3, 'c'], [4, 'd']]);
  const before = new Map([['a', 10_000], ['b', 60_000], ['c', 30_000]]);
  // on slide 2 for 20 s, 35 s in: the earlier run was 10 + 20 = 30 s in
  assert.deepEqual(plain(pace(keys, before, 1, 2, 20_000, 35_000)), { behindMs: 5_000 });
  // still on slide 2 past the minute it took then: every second more is a second behind
  assert.deepEqual(plain(pace(keys, before, 1, 2, 80_000, 90_000)), { behindMs: 20_000 });
  // on to slide 3 early
  assert.deepEqual(plain(pace(keys, before, 1, 3, 0, 50_000)), { behindMs: -20_000 });
  // a run started on slide 2 is compared from slide 2
  assert.deepEqual(plain(pace(keys, before, 2, 3, 5_000, 65_000)), { behindMs: 0 });
  // no ground: a slide without an earlier time on the way, or before the start
  assert.equal(pace(keys, before, 1, 4, 0, 100_000), null);
  assert.equal(pace(keys, before, 3, 2, 0, 1_000), null);
  assert.equal(pace(keys, before, null, 2, 0, 1_000), null);
});

// ---- notes as Markdown with math ----
const { liftMath, mathMark } = context.TdomPresent;

test('math is lifted out of a note before Markdown reads it', () => {
  const lifted = plain(liftMath('面積は $x_1 * x_2$ と $a*b$。\n\n$$\\int_0^1 x^2\\,dx$$\nそして \\(y\\) と \\[z^2\\]'));
  assert.deepEqual(lifted.maths, [
    { tex: 'x_1 * x_2', display: false },
    { tex: 'a*b', display: false },
    { tex: '\\int_0^1 x^2\\,dx', display: true },
    { tex: 'y', display: false },
    { tex: 'z^2', display: true },
  ]);
  assert.equal(lifted.text, `面積は ${mathMark(0)} と ${mathMark(1)}。\n\n${mathMark(2)}\nそして ${mathMark(3)} と ${mathMark(4)}`);
});

test('what is not a formula stays as written', () => {
  // money, a lone $, an escaped \$, and code keep their $
  for (const note of ['$5 and $6', 'それは $ です', '値段は \\$3 と \\$4', '`$a$` と\n```\n$b$\n```', '$ a$']) {
    const lifted = plain(liftMath(note));
    assert.deepEqual(lifted.maths, [], note);
    assert.equal(lifted.text, note);
  }
  // a $ does not reach over a blank line for its partner
  assert.deepEqual(plain(liftMath('一つ目 $a\n\n二つ目 b$')).maths, []);
  // an escaped \$ inside a formula does not close it
  assert.deepEqual(plain(liftMath('$a\\$b$')).maths, [{ tex: 'a\\$b', display: false }]);
});

test('the marks pass through the vendored Markdown, and the vendored KaTeX typesets them', () => {
  const page = vm.createContext({});
  page.window = page;
  page.self = page;
  for (const file of ['../web/notes-vendor/marked/marked.umd.js', '../web/notes-vendor/katex/katex.min.js']) {
    vm.runInContext(fs.readFileSync(new URL(file, import.meta.url), 'utf8'), page);
  }
  page.note = '## 要点\n- **強調** と $x_1 * x_2$ と $a*b$\n- <b>生の HTML</b>\n\n$$\\frac{2^3}{3}$$';
  page.lifted = liftMath(page.note);
  const html = vm.runInContext(`
    const md = new marked.Marked({ gfm: true, breaks: true });
    md.parse(lifted.text).replace(/\\uE000(\\d+)\\uE001/g, (mark, n) =>
      katex.renderToString(lifted.maths[Number(n)].tex, { displayMode: lifted.maths[Number(n)].display, throwOnError: false }));
  `, page);
  assert.match(html, /<h2>要点<\/h2>/);
  assert.match(html, /<strong>強調<\/strong>/);
  // the formulas' * and _ did not become emphasis, and all three were typeset
  assert.doesNotMatch(html, /<em>/);
  assert.equal(html.match(/class="katex"/g).length, 3);
  assert.equal(html.match(/class="katex-display"/g).length, 1);
  assert.doesNotMatch(html, /[]/);
});
