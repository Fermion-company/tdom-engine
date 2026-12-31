// The host makes another chapter of a long document live (app.js
// syncChapterMove): the sheet in view stays in view, and until a page of the
// new chapter is ready the Build's picture of its sheet stands there, never
// the chapter the reader left. The viewer's own code runs; only layout is faked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const SECTION = app.slice(app.indexOf('// ---- outer paper'), app.indexOf("const statusEl = document.getElementById('status')"));
const HEIGHT = 800;

class Element {
  constructor() { Object.assign(this, { children: [], dataset: {}, style: {}, classes: new Set(), parentNode: null }); }
  set className(value) { this.classes = new Set(String(value).split(' ').filter(Boolean)); }
  get classList() {
    const { classes } = this;
    return { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) };
  }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] ?? null; }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  get previousSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) - 1] ?? null; }
  get isConnected() { return this.parentNode !== null; }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((e) => e !== this); this.parentNode = null; }
  append(...items) { for (const item of items) this.insertBefore(item, null); }
  appendChild(item) { this.append(item); }
  insertBefore(item, next) {
    item.remove();
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, item);
    item.parentNode = this;
  }
  replaceChildren(...items) { for (const child of [...this.children]) child.remove(); this.append(...items); }
  addEventListener(type, listener) { this[`on${type}`] = listener; }
}

function viewer(extra = {}) {
  const pagesEl = Object.assign(new Element(), { scrollTop: 0, clientHeight: HEIGHT });
  // the sheets top to bottom: a run adds no box, a hidden page takes no room
  const sheets = () => pagesEl.children.flatMap((e) => (e.classes.has('outer-run') ? e.children : [e]))
    .filter((e) => !e.classes.has('chapter-gone'));
  pagesEl.getBoundingClientRect = () => ({ top: 0, bottom: HEIGHT, height: HEIGHT });
  Element.prototype.getBoundingClientRect = function box() {
    const at = sheets().indexOf(this);
    const top = at * HEIGHT - pagesEl.scrollTop;
    return at < 0 ? { top: 0, bottom: 0, height: 0 } : { top, bottom: top + HEIGHT, height: HEIGHT };
  };
  pagesEl.querySelector = () => [...state.pageDivs.values()][0] ?? null;
  pagesEl.querySelectorAll = () => sheets().filter((e) => e.classes.has('outer-page'));
  const state = {
    URL: { createObjectURL: () => 'blob:typed', revokeObjectURL() {} }, Blob: class {},
    document: { createElement: () => new Element() }, pagesEl, pageDivs: new Map(), appliedSrcRev: 1, canonical: null,
    provisionalDisplayLists: new Map(), pageTopologyCount: 0, activePaperGeometry: () => ({ width: 600, height: HEIGHT }), viewAnchorHeld: () => false, showBuildFrame() {}, ...extra,
  };
  vm.runInNewContext(`${SECTION}\nthis.applyOuterPaper = applyOuterPaper; this.paneOnEdge = paneOnEdge; this.keepPaneEdge = keepPaneEdge; this.moved = () => (chapterMove ? syncChapterMove() : holdOuterPlace()); this.moving = () => chapterMove !== null; this.unfinished = syncUnfinishedLayout; this.typed = takeChapterPatch;`, state);
  const settle = () => { state.moved(); };
  // what the reader sees: a page's own text, or the Build's sheet
  const face = (div) => (div.classes.has('outer-page') ? `Build ${div.dataset.sheet}`
    : div.chapterCover ? `Build ${div.chapterCover.dataset.sheet}` : div.text);
  return {
    // the sheets with something typed on them
    typed: (patch) => state.typed(patch),
    dressed: () => sheets().map((e) => (e.classes.has('outer-page') ? e : e.chapterCover)).filter((e) => e?.children.some((c) => c.classes.has('chapter-patch'))).map((e) => Number(e.dataset.sheet)),
    edge: () => state.paneOnEdge(), keep: (edge) => state.keepPaneEdge(edge),
    pagesEl, outer: (paper) => state.applyOuterPaper(paper), moving: state.moving, unfinished: (left) => state.unfinished(left),
    sheets: () => sheets().map(face),
    // the layout of `total` pages, the lists of the first `count` of them
    lists(rev, count, total = count) {
      state.appliedSrcRev = rev;
      state.pageTopologyCount = total;
      state.provisionalDisplayLists = new Map(Array.from({ length: count }, (_, i) => [i + 1, {}]));
      for (const [n, div] of state.pageDivs) if (n > count) { div.remove(); state.pageDivs.delete(n); }
      for (let n = 1; n <= count; n++) if (!state.pageDivs.has(n)) this.page(n);
      settle();
    },
    page(n, text = null, rev = null) {
      let div = state.pageDivs.get(n);
      if (!div) {
        div = new Element();
        state.pageDivs.set(n, div);
        pagesEl.insertBefore(div, pagesEl.children.at(-1)); // (before the sheets after the chapter)
      }
      div.classList.toggle('awaiting-canonical', text === null);
      Object.assign(div, { text });
      if (rev !== null) div.dataset.provRev = String(rev);
      settle();
    },
    scrollTo(text) {
      const at = sheets().findIndex((e) => face(e) === text);
      assert.ok(at >= 0, `${text} is on the paper`);
      pagesEl.scrollTop = at * HEIGHT;
      pagesEl.onscroll();
    },
    on: (n) => face(state.pageDivs.get(n)),
    shows: () => face(sheets()[Math.round(pagesEl.scrollTop / HEIGHT)]),
  };
}

const paper = (chapter, before, afterFrom, srcRev, build = 'k') =>
  ({ key: `${build}-${before}-${afterFrom}`, paper: build, chapter, before, afterFrom, pages: 60, srcRev });
const open = (extra) => {
  const v = viewer(extra);
  v.outer(paper('a.tex', 20, 40, 1));
  v.lists(1, 19);
  for (let n = 1; n <= 19; n++) v.page(n, `a${n}`, 1);
  return v;
};

test('the sheet of another chapter the reader is on stays in view through the move', () => {
  const v = open();
  v.scrollTo('Build 50');
  v.outer(paper('c.tex', 44, 60, 2)); // sheets 45-59, more than the pages there were before
  assert.equal(v.shows(), 'Build 50');
  v.lists(2, 15);
  assert.equal(v.shows(), 'Build 50');
  v.page(6, 'c6', 2);
  assert.equal(v.shows(), 'c6');
  for (let n = 1; n <= 15; n++) v.page(n, `c${n}`, 2);
  assert.equal(v.moving(), false);
  assert.equal(v.shows(), 'c6');
});

test('from a page of the old chapter the reader comes to the first sheet of the new one, not to the cover', () => {
  const v = open();
  v.scrollTo('a7');
  v.outer(paper('b.tex', 4, 7, 2));
  assert.equal(v.shows(), 'Build 5');
  v.lists(2, 3); // a page more than the Build had
  assert.equal(v.shows(), 'Build 5');
  v.page(1, 'b1', 2);
  assert.equal(v.shows(), 'b1');
});

test('the reader may scroll on while the new chapter is on its way', () => {
  const v = open();
  v.scrollTo('Build 50');
  v.outer(paper('c.tex', 44, 60, 2));
  v.scrollTo('Build 55');
  v.lists(2, 15);
  assert.equal(v.shows(), 'Build 55');
});

test('a move of the reader a page of the chapter comes on top of is not taken back', () => {
  const v = open();
  v.scrollTo('a6');
  v.outer(paper('c.tex', 44, 60, 2));
  assert.equal(v.shows(), 'Build 45');
  // (its scroll event is told a frame later)
  v.pagesEl.scrollTop += 8 * HEIGHT;
  v.lists(2, 15);
  assert.equal(v.shows(), 'Build 53');
  v.page(9, 'c9', 2);
  assert.equal(v.shows(), 'c9');
});

test('a new Build of the same chapter moves nothing and covers nothing', () => {
  const v = open();
  v.scrollTo('a7');
  v.outer(paper('a.tex', 23, 43, 1, 'later'));
  assert.equal(v.moving(), false);
  assert.equal(v.shows(), 'a7');
});

test('a host that names no chapter: another range of the same Build is another chapter', () => {
  const v = open();
  v.scrollTo('a7');
  v.outer({ ...paper(null, 4, 7, 2) });
  assert.equal(v.shows(), 'Build 5');
});

test('the edit behind a move that took no revision: the chapter on screen is uncovered', () => {
  const v = open();
  v.outer(paper('b.tex', 4, 7, 3)); // named behind an edit to chapter c, which was undone before its turn
  v.lists(2, 2);
  v.page(1, 'b1', 2);
  assert.equal(v.on(1), 'Build 5');
  v.outer(paper('b.tex', 4, 7, 2));
  assert.equal(v.on(1), 'b1');
  v.page(2, 'b2', 2);
  assert.equal(v.moving(), false);
});

test('the page in view stays until the picture that takes its place is here', () => {
  const pictures = [];
  const waits = [];
  const v = open({ Image: class { constructor() { pictures.push(this); } }, setTimeout: (run) => { waits.push(run); } });
  v.scrollTo('a7');
  const b = paper('b.tex', 4, 7, 2);
  v.outer(b);
  v.outer(b); // (every status answer names it)
  assert.deepEqual(pictures.map((picture) => picture.src), ['/outer/5.svg?k=k']);
  assert.equal(v.shows(), 'a7');
  // the reader has gone on to a third chapter meanwhile
  v.outer(paper('c.tex', 44, 60, 3));
  pictures[0].onload();
  assert.equal(v.shows(), 'a7');
  pictures[1].onload();
  assert.equal(v.shows(), 'Build 45');
  // a picture that never comes does not hold the move
  v.outer(b);
  assert.equal(v.on(1), 'Build 45');
  waits.at(-1)();
  assert.equal(v.on(1), 'Build 5');
  assert.equal(v.shows(), 'Build 45', 'where the reader had come to');
});

test('a document opened on the chapter before: the Build stands for the one the host went on to', () => {
  const v = viewer();
  v.lists(1, 2);
  v.page(1, 's1', 1);
  v.page(2, 's2', 1);
  v.outer(paper('b.tex', 20, 40, 2));
  assert.ok(v.moving());
  assert.equal(v.shows(), 'Build 21');
  assert.equal(v.on(2), 'Build 22');
  v.scrollTo('Build 34'); // (the host's handoff)
  v.lists(2, 19);
  assert.equal(v.shows(), 'Build 34');
  v.page(14, 'b14', 2);
  assert.equal(v.shows(), 'b14');
});

test('the reader\'s sheet stays while the chapter\'s pages come a few at a time', () => {
  const v = viewer();
  v.lists(1, 2);
  v.page(1, 'a1', 1);
  v.page(2, 'a2', 1);
  v.outer(paper('a.tex', 4, 7, 1));
  v.scrollTo('Build 34');
  v.outer(paper('b.tex', 20, 40, 2));
  assert.equal(v.shows(), 'Build 34');
  for (const here of [5, 9, 20]) {
    v.lists(2, here, 20);
    assert.equal(v.shows(), 'Build 34', `${here} of 20 pages`);
  }
  v.page(14, 'b14', 2);
  assert.equal(v.shows(), 'b14');
});

test('the same when the host\'s paper is known before the document is', () => {
  const v = viewer();
  v.outer(paper('b.tex', 20, 40, 2));
  v.lists(1, 2);
  v.page(1, 's1', 1);
  v.page(2, 's2', 1);
  assert.equal(v.moving(), false);
  v.outer(paper('b.tex', 20, 40, 2)); // (adoptDoc, once its pages are in)
  assert.ok(v.moving());
  assert.equal(v.on(1), 'Build 21');
  assert.equal(v.shows(), 'Build 21', 'on the chapter, as when the pages came first');
  v.scrollTo('Build 34'); // (the host's handoff)
  v.lists(2, 19);
  v.page(14, 'b14', 2);
  assert.equal(v.shows(), 'b14');
});

// A chapter of a long book opened beside its Build came up on the Build's
// cover whenever the host's paper was known before the first page was: the
// sheets before the chapter went into an empty pane, which stood at its top
// from then on, with the chapter being typed in far below.
test('pages put into a paper whose sheets were there first: the reader starts on the chapter, not on the cover', () => {
  const v = viewer();
  v.outer(paper('b.tex', 20, 40, 1));
  assert.equal(v.shows(), 'Build 1'); // (nothing else is there yet)
  v.lists(1, 3);
  for (let n = 1; n <= 3; n++) v.page(n, `b${n}`, 1);
  v.outer(paper('b.tex', 20, 40, 1)); // (adoptDoc, once its pages are in)
  assert.equal(v.shows(), 'b1');
  assert.equal(v.moving(), false);
  // once: a reader who goes up to the cover afterwards stays there
  v.scrollTo('Build 1');
  v.outer(paper('b.tex', 20, 40, 1)); // (the next status poll)
  assert.equal(v.shows(), 'Build 1');
});

test('a reader who went to a sheet before the pages came stays on it', () => {
  const v = viewer();
  v.outer(paper('b.tex', 20, 40, 1));
  v.scrollTo('Build 7'); // (the reader, or the host's handoff)
  v.lists(1, 3);
  for (let n = 1; n <= 3; n++) v.page(n, `b${n}`, 1);
  v.outer(paper('b.tex', 20, 40, 1));
  assert.equal(v.shows(), 'Build 7');
  // and is not taken to the chapter when they go up to the cover later
  v.scrollTo('Build 1');
  v.outer(paper('b.tex', 20, 40, 1));
  assert.equal(v.shows(), 'Build 1');
});

// The host's width (paper-width) comes before it shows the paper. The zoom it
// brings holds a reader to the line at the pane's centre; for a pane on an
// edge that nobody reads at, that line was the wrong thing to hold: the
// chapter came up with the top of its first page at the centre of the pane
// (the zoom took the nearest page of its own for the cover's), and the status
// that starts an unread chapter is a second apart.
const width = (v, zoom = () => {}) => { const edge = v.edge(); zoom(); v.keep(edge); return edge; };
test('the host\'s width starts an unread chapter at once, wherever its zoom left the pane', () => {
  const v = viewer();
  v.outer(paper('b.tex', 20, 40, 1));
  v.lists(1, 3);
  for (let n = 1; n <= 3; n++) v.page(n, `b${n}`, 1);
  assert.equal(v.shows(), 'Build 1'); // (no status since the pages came)
  assert.equal(width(v, () => { v.pagesEl.scrollTop = 20 * HEIGHT - HEIGHT / 2; }), 'unread');
  assert.equal(v.pagesEl.scrollTop, 20 * HEIGHT, 'the top of the chapter\'s first page at the pane\'s');
  // put there, it stays there through a later width
  assert.equal(width(v, () => { v.pagesEl.scrollTop += 39; }), 'chapter');
  assert.equal(v.pagesEl.scrollTop, 20 * HEIGHT);
  // a reader in the chapter keeps what the zoom kept for them
  v.pagesEl.scrollTop += 300;
  assert.equal(width(v, () => { v.pagesEl.scrollTop += 39; }), null);
  assert.equal(v.pagesEl.scrollTop, 20 * HEIGHT + 339);
  // and one who went up to the cover stays on it
  v.scrollTo('Build 1');
  assert.equal(width(v, () => { v.pagesEl.scrollTop += 39; }), 'top');
  assert.equal(v.shows(), 'Build 1');
  assert.equal(v.pagesEl.scrollTop, 0);
});

test('a pane at the very top of a paper with no Build around it stays there through the host\'s width', () => {
  const v = viewer();
  v.lists(1, 3);
  for (let n = 1; n <= 3; n++) v.page(n, `s${n}`, 1);
  assert.equal(width(v, () => { v.pagesEl.scrollTop = 130; }), 'top');
  assert.equal(v.pagesEl.scrollTop, 0);
  // (the top of a later page is a reader's place like any other)
  v.pagesEl.scrollTop = HEIGHT;
  assert.equal(width(v, () => { v.pagesEl.scrollTop += 39; }), null);
  assert.equal(v.pagesEl.scrollTop, HEIGHT + 39);
});

test('the frame holds the pane\'s edge around the zoom the host\'s width brings', () => {
  const at = app.indexOf("else if (d.action === 'paper-width'");
  const handler = app.slice(at, app.indexOf("else if (d.action === 'prepare-slides'", at));
  assert.match(handler, /const edge = paneOnEdge\(\);\n\s*if \(!same \|\| ranged\) setZoom\([^\n]*\n\s*keepPaneEdge\(edge\);/);
});

// (a first start: the paper's proportions are known only with the document,
// and the sheets put before it are given them as its pages come)
test('the same when the sheets that were there first change their proportions as the pages come', () => {
  let width = 0;
  const v = viewer({ activePaperGeometry: () => ({ width, height: HEIGHT }) });
  v.outer(paper('b.tex', 20, 40, 1));
  v.lists(1, 3);
  for (let n = 1; n <= 3; n++) v.page(n, `b${n}`, 1);
  width = 600;
  v.outer(paper('b.tex', 20, 40, 1));
  assert.equal(v.shows(), 'b1');
  assert.equal(v.moving(), false);
  v.scrollTo('Build 1');
  v.outer(paper('b.tex', 20, 40, 1));
  assert.equal(v.shows(), 'Build 1');
});

test('the paper of the chapter the document was opened on covers nothing', () => {
  const v = viewer();
  v.lists(1, 2);
  v.page(1, 's1', 1);
  v.outer(paper('a.tex', 20, 23, 1));
  assert.equal(v.moving(), false);
  v.outer(paper('a.tex', 20, 23, 2, 'next')); // (a Build while the reader types)
  assert.equal(v.moving(), false);
});

test('leaving a chapter whose far pages never came: its own page is no sheet to stay on', () => {
  const v = open();
  v.outer(paper('b.tex', 40, 55, 2));
  v.lists(2, 14);
  v.page(3, 'b3', 2);
  assert.ok(v.moving());
  v.scrollTo('b3');
  v.outer(paper('c.tex', 5, 9, 3));
  assert.equal(v.shows(), 'Build 6');
});

test('a sheet after the chapter stays in view while the chapter finds its length', () => {
  const v = open();
  v.scrollTo('Build 50');
  v.outer(paper('b.tex', 5, 20, 2));
  v.lists(2, 16);
  assert.equal(v.shows(), 'Build 50');
  v.lists(2, 14);
  assert.equal(v.shows(), 'Build 50');
  for (let n = 1; n <= 14; n++) v.page(n, `b${n}`, 2);
  assert.equal(v.moving(), false);
  assert.equal(v.shows(), 'Build 50');
  v.lists(3, 15); // (an edit in the live chapter)
  assert.equal(v.shows(), 'Build 50');
  v.lists(4, 13);
  assert.equal(v.shows(), 'Build 50');
});

test('a chapter laid out as far as the reader\'s page: the Build stands for the pages after it', () => {
  const v = viewer();
  v.outer(paper('a.tex', 20, 40, 1));
  v.lists(1, 6);
  v.unfinished(true);
  for (let n = 1; n <= 6; n++) v.page(n, `a${n}`, 1);
  v.scrollTo('a5');
  assert.deepEqual(v.sheets().slice(24, 28), ['a5', 'a6', 'Build 27', 'Build 28']);
  assert.equal(v.sheets().length, 60, 'every sheet of the book is there once');
  // the rest comes: two pages fewer than the Build had
  v.lists(1, 17);
  v.unfinished(undefined);
  assert.equal(v.shows(), 'a5');
  assert.deepEqual(v.sheets().slice(25, 27), ['a6', 'Build 27'], 'until its own paper is there');
  for (let n = 7; n <= 17; n++) v.page(n, `a${n}`, 1);
  assert.equal(v.moving(), false);
  assert.equal(v.shows(), 'a5');
  assert.deepEqual(v.sheets().slice(35, 38), ['a16', 'a17', 'Build 40']);
});

test('the same when the host\'s paper comes after the unfinished chapter, and when Live moves to one', () => {
  const v = viewer();
  v.lists(1, 6);
  v.unfinished(true);
  v.outer(paper('a.tex', 20, 40, 1));
  for (let n = 1; n <= 6; n++) v.page(n, `a${n}`, 1);
  assert.deepEqual(v.sheets().slice(25, 27), ['a6', 'Build 27']);
  v.lists(1, 19);
  v.unfinished(false);
  for (let n = 7; n <= 19; n++) v.page(n, `a${n}`, 1);
  v.scrollTo('Build 50');
  v.outer(paper('c.tex', 44, 60, 2));
  v.lists(2, 7);
  v.unfinished(true);
  v.page(6, 'c6', 2);
  assert.equal(v.shows(), 'c6');
  assert.deepEqual(v.sheets().slice(50, 53), ['Build 51', 'Build 52', 'Build 53']);
  v.lists(2, 15);
  v.unfinished(false);
  for (let n = 1; n <= 15; n++) v.page(n, `c${n}`, 2);
  assert.equal(v.moving(), false);
  assert.equal(v.shows(), 'c6');
});

test('what is typed in the chapter that is on its way stands on its sheet until the page is there', () => {
  const v = open();
  const row = { x: 70, y: 200, width: 400, height: 24, delta: 12, bottom: 700, cut: 690, foot: 236, image: { svg: '<svg/>', x: 72, y: 190, width: 390, height: 50 } };
  const patch = (key, page, rows = [row]) => ({ key, page, rows, size: { w: 600, h: 800 } });
  v.typed(patch('k-20-40', 25));
  assert.deepEqual(v.dressed(), [], 'no chapter is on its way');
  v.scrollTo('Build 50');
  v.outer(paper('c.tex', 44, 60, 2)); // sheets 45-59 on the 19 pages of the old chapter
  v.typed(patch('k-20-40', 50));
  assert.deepEqual(v.dressed(), [], 'the patch of another chapter');
  v.typed(patch('k-44-60', 50));
  assert.deepEqual(v.dressed(), [50]);
  v.typed(patch('k-44-60', null, []));
  assert.deepEqual(v.dressed(), [], 'undone');
  v.typed(patch('k-44-60', 50));
  v.lists(2, 15);
  assert.deepEqual(v.dressed(), [50], 'the page is laid out and not there yet');
  v.page(6, 'c6', 2);
  assert.deepEqual([v.shows(), v.dressed()], ['c6', []]);
});

test('typed on a sheet that has no page of the old chapter under it', () => {
  const v = open();
  v.scrollTo('Build 5');
  v.outer(paper('b.tex', 0, 30, 2)); // 29 sheets, 19 pages
  const row = { x: 70, y: 200, width: 400, height: 24, delta: 0, bottom: 224, cut: 224, foot: 224, image: { svg: '<svg/>', x: 72, y: 190, width: 390, height: 50 } };
  v.typed({ key: 'k-0-30', page: 25, rows: [row], size: { w: 600, h: 800 } });
  assert.deepEqual(v.dressed(), [25]);
  v.lists(2, 29);
  assert.deepEqual(v.dressed(), [25]);
  for (let n = 1; n <= 29; n++) v.page(n, `b${n}`, 2);
  assert.deepEqual([v.moving(), v.dressed()], [false, []]);
});
