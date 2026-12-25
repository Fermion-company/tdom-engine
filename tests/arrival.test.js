// A move to a sheet far from the viewport (app.js arrive): the sheets it
// brings into view are asked for their pictures first and the paper moves when
// they are drawn, not onto white paper. The viewer's own code runs; only
// layout and the pictures are faked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { jumpViewer } from './helpers/provisional-viewer.js';

const PITCH = 820;

// Twelve pages of 800, a viewport of 500: the pages past the third have no
// picture yet, and one that is asked for comes when `draw` says so.
function viewer() {
  const v = jumpViewer({ fetch: async () => ({ ok: false, json: async () => ({}) }), pages: 12 });
  v.asked = [];
  for (const [n, page] of v.pageDivs) {
    const classes = new Set(['page', ...(n > 3 ? ['awaiting-canonical'] : [])]);
    page.classList = { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c), toggle() {} };
    Object.assign(page.dataset, { page: String(n), canonWanted: `/canonical/${n}.svg?c=1` });
    page.canonDeferred = n > 3;
    page.isConnected = true;
  }
  v.updateCanonState = (n) => {
    const page = v.pageDivs.get(n);
    if (page.dataset.canonStage !== page.dataset.canonWanted) return;
    page.canonDeferred = false;
    v.asked.push(n);
  };
  v.draw = (...pages) => { for (const n of pages) v.pageDivs.get(n).classList.remove('awaiting-canonical'); };
  const timers = [];
  v.setTimeout = (fn, ms) => { timers.push({ fn, at: (v.clock ?? 0) + ms }); return timers.length; };
  v.pass = (ms) => {
    const end = (v.clock ?? 0) + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0].at > end) break;
      const timer = timers.shift();
      v.clock = timer.at;
      timer.fn();
    }
    v.clock = end;
  };
  return v;
}

test('a move to a page with no picture yet waits for it, and for its neighbour in view', () => {
  const v = viewer();
  v.goTo(8);
  assert.equal(v.pagesEl.scrollTop, 0);
  assert.deepEqual(v.asked, [8]);
  v.pass(200);
  assert.equal(v.pagesEl.scrollTop, 0, 'white paper is not moved onto');
  v.draw(8);
  v.pass(40);
  assert.equal(v.pagesEl.scrollTop, 7 * PITCH);

  // (a Jump to the foot of page 5 shows the head of page 6 as well)
  v.jump({ page: 5, x: 10, y: 780, sourceFile: null });
  assert.deepEqual(v.asked, [8, 5, 6]);
  v.draw(5);
  v.pass(100);
  assert.equal(v.pagesEl.scrollTop, 7 * PITCH, 'page 6 is in view too');
  v.draw(6);
  v.pass(40);
  assert.equal(v.pagesEl.scrollTop, 4 * PITCH + 780 - 250);
});

test('a page whose picture is there is moved to at once', () => {
  const v = viewer();
  v.goTo(3);
  assert.equal(v.pagesEl.scrollTop, 2 * PITCH);
  assert.deepEqual(v.asked, []);
});

test('a picture that does not come holds the move no longer than a second and a half', () => {
  const v = viewer();
  v.goTo(9);
  v.pass(1400);
  assert.equal(v.pagesEl.scrollTop, 0);
  v.pass(200);
  assert.equal(v.pagesEl.scrollTop, 8 * PITCH);
});

test('a page nothing exact was made of yet is not waited for', () => {
  const v = viewer();
  v.pageDivs.get(7).dataset.canonWanted = '';
  v.goTo(7);
  assert.equal(v.pagesEl.scrollTop, 6 * PITCH);
});

test('a newer move takes the place of one that waits, and the reader\'s hand makes it at once', () => {
  const v = viewer();
  v.goTo(9);
  v.goTo(6);
  v.draw(6, 9);
  v.pass(100);
  assert.equal(v.pagesEl.scrollTop, 5 * PITCH);
  v.goTo(11);
  v.dispatch('wheel');
  assert.equal(v.pagesEl.scrollTop, 10 * PITCH);
  v.pass(2000);
  assert.equal(v.pagesEl.scrollTop, 10 * PITCH, 'made once');
});

test('the sheets in view are found with what the whole viewer has, not one part of it', () => {
  // (the helper above lends the code names of the embedded viewer's own part)
  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const from = app.indexOf('const ARRIVAL_MS = '), code = app.slice(from, app.indexOf('function settleArrival', from));
  const at = (top) => ({ getBoundingClientRect: () => ({ top, height: 800 }) });
  const [before, one, two, after] = [at(0), at(PITCH), at(2 * PITCH), at(3 * PITCH)];
  const context = { outerPaper: {}, outerBeforeEl: { children: [before] }, outerTailEl: { children: [] }, outerAfterEl: { children: [after] },
    pageDivs: new Map([[1, one], [2, two]]), pagesEl: { clientHeight: 500 }, activePaperGeometry: () => ({ height: 800 }) };
  vm.runInNewContext(`${code}\nthis.sheetsAround = sheetsAround;`, context);
  assert.deepEqual([...context.sheetsAround(two, 0, true)], [one, two]);
  assert.deepEqual([...context.sheetsAround(after, 0, false)], [after]);
});
