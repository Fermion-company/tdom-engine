// What the reader keeps seeing while the next paper is made (web/app.js):
// - a resident layout with another page count than the canonical on screen
//   (a box it does not break where TeX does) still shows the edit: every
//   sheet changes to the one layout together, until canonical lands;
// - a sheet in sight with nothing current on it does not hold a ready one;
// - an exact page whose head or foot went out of date loses those bands, not
//   its body;
// - a sheet laid out again under the same source keeps its ink meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageList, provisionalViewer } from './helpers/provisional-viewer.js';

const replace = dl => ({ type: 'replace-page', displayList: dl });
const owes = n => pageList(n, [{ op: 'glyphs', src: `b${n}`, text: `page ${n}` }, { op: 'pending-exact', src: `p${n}` }]);
const lists = (count, make = pageList) => Array.from({ length: count }, (_, i) => make(i + 1));
const shows = viewer => [...viewer.pageDivs].map(([n, div]) =>
  typeof div.paper === 'string' ? div.paper : div.paper ? `resident:${n}` : `empty:${n}`);

test('an edit on a layout with one page more than canonical shows at once, every sheet from that layout', () => {
  const viewer = provisionalViewer(lists(3), 2);
  viewer.stageProvisionalPatches([replace(pageList(2))], true, 3);
  assert.deepEqual(shows(viewer), ['resident:1', 'resident:2', 'resident:3']);
  assert.ok(viewer.demands.some(options => options?.residentImpossible), 'canonical is still asked for: the count is not settled');
  assert.equal(viewer.residentPageCountAuthoritative, false);
  // the next keystroke is an ordinary delta of that layout
  viewer.appliedSrcRev++;
  viewer.stageProvisionalPatches([replace(pageList(2))], true, 3);
  assert.equal(viewer.pageDivs.get(2).dataset.provRev, '3');
  assert.deepEqual([...viewer.pageDirtyRev.values()], [3, 3, 3], 'an older canonical cannot take single sheets back');
  viewer.commitCanonical(2);
  assert.deepEqual(shows(viewer).slice(0, 2), ['canonical:3:1', 'canonical:3:2']);
  // and after that canonical the layouts differ again: the same once more
  viewer.appliedSrcRev++;
  viewer.stageProvisionalPatches([replace(pageList(1))], true, 3);
  assert.deepEqual(shows(viewer), ['resident:1', 'resident:2', 'resident:3']);
});

test('a layout with a page less than canonical shows the edit and drops the surplus sheet', () => {
  const viewer = provisionalViewer(lists(2), 3);
  viewer.stageProvisionalPatches([replace(pageList(2))], true, 2);
  assert.deepEqual(shows(viewer), ['resident:1', 'resident:2']);
});

test('a differing layout waits for every sheet in sight, and is not used unfinished, far off, or without a change', () => {
  const waiting = provisionalViewer([pageList(1), owes(2), pageList(3)], 2);
  waiting.stageProvisionalPatches([replace(pageList(1))], true, 3);
  assert.deepEqual(shows(waiting).slice(0, 2), ['canonical:1:1', 'canonical:1:2'], 'no sheet of one layout beside one of the other');
  waiting.stageProvisionalPatches([replace(pageList(2))], false, 3);
  assert.deepEqual(shows(waiting), ['resident:1', 'resident:2', 'resident:3']);

  const unfinished = provisionalViewer([pageList(1), pageList(2, [{ op: 'pending-exact', src: 'b2', wholePage: 1 }]), pageList(3)], 2);
  unfinished.stageProvisionalPatches([replace(pageList(1))], true, 3);
  assert.deepEqual(shows(unfinished), ['canonical:1:1', 'canonical:1:2']);

  const far = provisionalViewer(lists(9), 4);
  far.stageProvisionalPatches([replace(pageList(1))], true, 9);
  assert.deepEqual(shows(far), [1, 2, 3, 4].map(n => `canonical:1:${n}`));

  const same = provisionalViewer(lists(3), 2);
  same.stageProvisionalPatches([], true, 3);
  assert.deepEqual(shows(same), ['canonical:1:1', 'canonical:1:2']);
});

test('the canonical of the chapter the reader came from does not hold back the next one, however long either is', () => {
  for (const [from, to] of [[14, 2], [2, 19]]) {
    const viewer = provisionalViewer(lists(to, n => pageList(n, [{ op: 'glyphs', src: `new${n}`, text: `page ${n}` }])), from);
    viewer.appliedSrcRev = 2;
    viewer.chapterMove = { rev: 2 };
    viewer.stageProvisionalPatches([replace(pageList(1, [{ op: 'glyphs', src: 'new1', text: 'typed' }]))], true, to);
    assert.deepEqual(shows(viewer), Array.from({ length: to }, (_, i) => `resident:${i + 1}`));
  }
});

test('an edit out of sight leaves the canonical sheets the reader sees', () => {
  const viewer = provisionalViewer(lists(9), 8);
  viewer.pagesEl = { getBoundingClientRect: () => ({ top: 0, bottom: 1600, left: 0, width: 600, height: 1600 }) };
  viewer.stageProvisionalPatches([replace(pageList(7))], true, 9);
  assert.deepEqual(shows(viewer).slice(0, 2), ['canonical:1:1', 'canonical:1:2']);
});
