// A long document with one chapter live shows the sheets of its last Build
// around the chapter's pages (app.js "outer paper"). The reader reads those
// sheets too: a zoom, or a pane that changes the paper's width, keeps the
// paper point they had in view on a sheet as it does on a page. The viewer's
// own code runs; only layout is faked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const span = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start) + start.length));
const ZOOM = span('// ---------------------------------------------------------------- zoom', "document.getElementById('zoom-in').addEventListener");
const AT_POINT = span('function pageAtClientPoint(', '\nfunction sourceColumnForOpaqueClick');
const MATH = readFileSync(new URL('../web/viewport-math.js', import.meta.url), 'utf8');

const PANE = { width: 900, height: 800 };
const GAP = 24; // between sheets: the same at every zoom

class Sheet {
  constructor(kind, n, parent) {
    Object.assign(this, { kind, n, parentNode: parent, dataset: kind === 'page' ? { page: String(n) } : { sheet: String(n) } });
  }
  get isConnected() { return this.parentNode !== null; }
  closest(selector) {
    if (selector === '#pages > .page') return this.kind === 'page' ? this : null;
    if (selector === '.outer-run > .outer-page') return this.kind === 'outer' && this.parentNode?.run ? this : null;
    throw new Error(`closest(${selector})`);
  }
}

// `before` sheets of the Build, `own` pages of the live chapter, `tail` sheets
// the chapter is still to fill (a chapter move), `after` sheets. `cover`: the
// page that wears the Build's picture of its sheet. `unplaced`: nobody put
// the pane anywhere yet.
function viewer({ before, own, tail = 0, after, cover = 0, unplaced = false }) {
  const run = () => ({ run: true, children: [] });
  const runs = { before: run(), after: run(), tail: run() };
  const pageDivs = new Map();
  for (let n = 1; n <= before; n++) runs.before.children.push(new Sheet('outer', n, runs.before));
  for (let n = 1; n <= own; n++) pageDivs.set(n, new Sheet('page', n, {}));
  for (let n = before + own + 1; n <= before + own + tail; n++) runs.tail.children.push(new Sheet('outer', n, runs.tail));
  for (let n = before + own + tail + 1; n <= before + own + tail + after; n++) runs.after.children.push(new Sheet('outer', n, runs.after));
  const sheets = [...runs.before.children, ...pageDivs.values(), ...runs.tail.children, ...runs.after.children];
  const covered = pageDivs.get(cover);
  if (covered) covered.chapterCover = new Sheet('outer', before + cover, covered);
  const paper = { fit: 600, zoom: 1 };
  const width = () => paper.fit * paper.zoom;
  const height = () => width() * 4 / 3;
  const pagesEl = {
    scrollTop: 0, scrollLeft: 0, clientWidth: PANE.width, clientHeight: PANE.height, offsetWidth: PANE.width,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: PANE.width, bottom: PANE.height, width: PANE.width, height: PANE.height }),
    style: { setProperty(key, value) {
      if (key === '--zoom') paper.zoom = Number(value);
      if (key === '--fit-width') paper.fit = parseFloat(value);
    }, getPropertyValue: () => '' },
  };
  for (const [i, sheet] of sheets.entries()) {
    sheet.getBoundingClientRect = () => {
      const top = i * (height() + GAP) - pagesEl.scrollTop, left = (PANE.width - width()) / 2;
      return { left, right: left + width(), top, bottom: top + height(), width: width(), height: height() };
    };
  }
  const inside = (sheet, x, y) => {
    const r = sheet.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  };
  let noted = 0;
  const context = vm.createContext({
    pagesEl, pageDivs, outerBeforeEl: runs.before, outerAfterEl: runs.after, outerTailEl: runs.tail, outerUnplaced: unplaced,
    outerPlaceMoved() { noted++; },
    // (topmost first: a cover lies on its page)
    document: { getElementById: () => ({}), elementsFromPoint: (x, y) => sheets.filter((sheet) => inside(sheet, x, y))
      .flatMap((sheet) => (sheet.chapterCover ? [sheet.chapterCover, sheet] : [sheet])) },
    localStorage: { getItem: () => null, setItem() {} }, directEditor: null, captureViewAnchor: () => null,
    requestAnimationFrame: () => 1, getComputedStyle: () => ({ paddingLeft: '0', paddingRight: '0' }),
  });
  vm.runInContext(MATH, context);
  vm.runInContext(`${AT_POINT}\n${ZOOM}\nthis.setZoom = setZoom; this.noteResizeAnchor = noteResizeAnchor; this.keepResizeAnchor = keepResizeAnchor; this.findZoomAnchorPage = findZoomAnchorPage;`, context);
  const centre = PANE.height / 2;
  return {
    // the sheet `index` (0: the Build's first) with the point `share` of the way down it at the pane's centre
    read(index, share) { pagesEl.scrollTop = index * (height() + GAP) + share * height() - centre; context.noteResizeAnchor(); },
    // what is at the pane's centre: the sheet, and how far down it
    reading() {
      const at = sheets.map((sheet) => [sheet, sheet.getBoundingClientRect()])
        .reduce((best, [sheet, r]) => {
          const off = centre < r.top ? r.top - centre : centre > r.bottom ? centre - r.bottom : 0;
          return !best || off < best.off ? { sheet, r, off } : best;
        }, null);
      return { sheet: `${at.sheet.kind} ${at.sheet.n}`, share: Math.round((centre - at.r.top) / at.r.height * 100) / 100 };
    },
    zoom: (z, origin = null, options = {}) => context.setZoom(z, origin, options),
    // the pane drew the paper at another width (a narrower pane, a host's fit width)
    resize(fit) { paper.fit = fit; context.keepResizeAnchor(); },
    centre, pagesEl, page: (n) => pageDivs.get(n),
    // the paper taken for the pane's centre; how often the place after the chapter was noted again
    anchor: () => context.findZoomAnchorPage(PANE.width / 2, centre), noted: () => noted,
  };
}

const BOOK = { before: 193, own: 19, after: 223 };

test('a zoom keeps the Build sheet the reader has in view before the live chapter', () => {
  const v = viewer(BOOK);
  v.read(99, 0.3);
  assert.deepEqual(v.reading(), { sheet: 'outer 100', share: 0.3 });
  v.zoom(1.3);
  assert.deepEqual(v.reading(), { sheet: 'outer 100', share: 0.3 });
  v.zoom(0.7);
  assert.deepEqual(v.reading(), { sheet: 'outer 100', share: 0.3 });
});

test('a zoom keeps the Build sheet the reader has in view after the live chapter', () => {
  const v = viewer(BOOK);
  v.read(299, 0.75);
  assert.deepEqual(v.reading(), { sheet: 'outer 300', share: 0.75 });
  v.zoom(1.3);
  assert.deepEqual(v.reading(), { sheet: 'outer 300', share: 0.75 });
});

test("the host's paper width keeps the Build sheet in view, as its own zoom does", () => {
  const v = viewer(BOOK);
  v.read(99, 0.3);
  // (a wider pane: the host fits the paper to 698px and names it)
  v.zoom(1, null, { fitPx: 698, quiet: true });
  assert.deepEqual(v.reading(), { sheet: 'outer 100', share: 0.3 });
});

test('a pinch over a Build sheet keeps the point under the pointer', () => {
  const v = viewer(BOOK);
  v.read(99, 0.3);
  // (the pointer a fifth of the pane above its centre)
  v.zoom(1.3, { x: 450, y: v.centre - 160 });
  const { sheet, share } = v.reading();
  assert.equal(sheet, 'outer 100');
  // at 1.3 the sheet is 1040 tall: the point 160 above the centre was 0.1 of an 800 sheet up, 160 / 1040 now
  assert.ok(Math.abs(share - (0.1 + 160 / 1040)) <= 0.01, String(share));
});

test('a pane that draws the paper at another width keeps the Build sheet in view', () => {
  for (const [index, name] of [[99, 'outer 100'], [299, 'outer 300']]) {
    const v = viewer(BOOK);
    v.read(index, 0.6);
    v.resize(460);
    assert.deepEqual(v.reading(), { sheet: name, share: 0.6 });
    v.resize(600);
    assert.deepEqual(v.reading(), { sheet: name, share: 0.6 });
  }
});

test('between two Build sheets the nearer of them is the paper in view, not the chapter', () => {
  const v = viewer(BOOK);
  // (the pane's centre in the gap under sheet 100, 8px below its foot)
  v.read(99, 1 + 8 / 800);
  v.zoom(1.3);
  const { sheet, share } = v.reading();
  assert.equal(sheet, 'outer 100');
  assert.ok(share >= 1 && share < 1.02, String(share));
});

test('a page of the live chapter in view is kept as before', () => {
  const v = viewer(BOOK);
  v.read(193 + 4, 0.4);
  assert.deepEqual(v.reading(), { sheet: 'page 5', share: 0.4 });
  v.zoom(1.3);
  assert.deepEqual(v.reading(), { sheet: 'page 5', share: 0.4 });
  v.resize(460);
  assert.deepEqual(v.reading(), { sheet: 'page 5', share: 0.4 });
});

test('a document with no Build paper around it anchors on its own pages', () => {
  const v = viewer({ before: 0, own: 12, after: 0 });
  v.read(6, 0.5);
  v.zoom(1.3);
  assert.deepEqual(v.reading(), { sheet: 'page 7', share: 0.5 });
});

test('a sheet the chapter is still to fill is kept like the sheets around the chapter', () => {
  const v = viewer({ before: 193, own: 5, tail: 14, after: 223 });
  v.read(193 + 5 + 3, 0.45);
  assert.deepEqual(v.reading(), { sheet: 'outer 202', share: 0.45 });
  v.zoom(1.3);
  assert.deepEqual(v.reading(), { sheet: 'outer 202', share: 0.45 });
  // (the pane's centre in the gap under it)
  v.read(193 + 5 + 3, 1 + 8 / 1040);
  v.zoom(1);
  assert.equal(v.reading().sheet, 'outer 202');
});

test("a page that wears the Build's picture in a chapter move is the paper in view, not its cover", () => {
  const v = viewer({ ...BOOK, cover: 3 });
  v.read(193 + 2, 0.4);
  assert.equal(v.anchor(), v.page(3));
  v.zoom(1.3);
  assert.deepEqual(v.reading(), { sheet: 'page 3', share: 0.4 });
});

test("the Build's cover at the top of a pane nobody placed is not kept: the chapter starts there", () => {
  // the chapter's pages are still to come: the pane stays at its very top
  const waiting = viewer({ before: 193, own: 0, after: 242, unplaced: true });
  waiting.zoom(1.3);
  assert.equal(waiting.pagesEl.scrollTop, 0);
  waiting.resize(460);
  assert.equal(waiting.pagesEl.scrollTop, 0);
  // its pages are in and no status has started it yet: as before, not the cover
  const unread = viewer({ ...BOOK, unplaced: true });
  assert.equal(unread.anchor(), unread.page(1));
  // a reader who went down the cover themselves reads it
  const scrolled = viewer({ ...BOOK, unplaced: true });
  scrolled.read(0, 0.7);
  scrolled.zoom(1.3);
  assert.deepEqual(scrolled.reading(), { sheet: 'outer 1', share: 0.7 });
  // and a pane someone placed, back at its very top
  const placed = viewer(BOOK);
  placed.read(0, 0.5);
  assert.equal(placed.pagesEl.scrollTop, 0);
  placed.zoom(1.3);
  assert.deepEqual(placed.reading(), { sheet: 'outer 1', share: 0.5 });
});

test('a zoom or a resize notes the place after the chapter again, before a page gained in the same frame is held against it', () => {
  const v = viewer(BOOK);
  v.read(299, 0.5);
  const before = v.noted();
  v.zoom(1.3);
  assert.equal(v.noted(), before + 1);
  // (a zoom that moved no scroll moved every sheet all the same)
  const still = viewer({ before: 0, own: 0, after: 0 });
  still.zoom(1.3);
  assert.equal(still.noted(), 1);
  const resized = app.slice(app.indexOf("if (typeof ResizeObserver === 'function') new ResizeObserver(() => {\n  keepOwnFitWidth();"));
  assert.match(resized.slice(0, 400), /keepResizeAnchor\(\);\n\s*outerPlaceMoved\(\);/);
  const scrolled = app.slice(app.indexOf('function outerPlaceMoved()'));
  assert.match(scrolled.slice(0, 400), /top: pagesEl\.scrollTop \}\);\n\s*outerPlaceMoved\(\);/, 'and a scroll, as before');
});
