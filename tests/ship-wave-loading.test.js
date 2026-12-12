// A wave names the whole book. While its visible pages decode, async
// patches can run updateCanonState on all the others (tex64-internal #157).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { eventViewer, pageList } from './helpers/provisional-viewer.js';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const span = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start) + start.length));

test('only the visible members of a ship wave bypass lazy loading during a patch', () => {
  const pages = Array.from({ length: 20 }, (_, i) => i + 1);
  const v = eventViewer(pages.map(n => pageList(n)));
  const observed = new Set(), requests = [];
  let intersect, top = 0;
  Object.assign(v, {
    shipWaveBatch: null, canonicalPageRetries: new WeakMap(), serverBootId: 'boot',
    window: { setTimeout() {}, clearTimeout() {} },
    pagesEl: { getBoundingClientRect: () => ({ top, bottom: top + 900, height: 900 }) },
    IntersectionObserver: class {
      constructor(callback) { intersect = callback; }
      observe(div) { observed.add(div); }
      unobserve(div) { observed.delete(div); }
    },
    createCanonicalImage: () => ({ addEventListener() {}, set src(url) { requests.push(url); } }),
    canonicalIdFromSrc: () => null, getOpaqueCanonicalBatch: () => null,
    shippingPresentationBlocked: () => false, stageShipViewAnchor() {},
    updateCanonState(n) {
      const ship = v.shipPages.get(n);
      if (ship) v.queueCanonicalImageSwap(v.pageDivs.get(n), v.shipPageSrc(n, ship), null,
        { rev: ship.srcRev, shipWaveKey: ship.batchKey });
    },
  });
  vm.runInContext([
    span('const canonicalStageObserver =', '// canonical (exact LuaLaTeX)'),
    span('function registerOpaqueCanonicalBatchPage', 'function reconcilePageCount'),
    span('function cancelShipWaveBatch', 'function ensureShell'),
  ].join('\n'), v);
  const wave = { kind: 'ship-wave', gen: 7, srcRev: v.appliedSrcRev, documentEpoch: 1,
    deadlineAt: Date.now() + 60000, pages };
  v.receivePreviewEvent({ ...wave, partial: true, cutAt: 12, pages: pages.slice(0, 12) });
  const url = n => `/ship/${n}.svg?g=7&r=${wave.srcRev}`;
  assert.deepEqual(requests, [url(1) + '&k=12', url(2) + '&k=12']);
  for (const n of pages) v.updateCanonState(n);
  assert.deepEqual([...v.shipWaveBatch.expected.keys()], [1, 2]);
  assert.deepEqual(requests, [1, 2, 3, 4].map(n => url(n) + '&k=12'));
  const far = v.pageDivs.get(10);
  assert.ok(observed.has(far));

  // The full PDF supersedes the cut before a jump. No new patch on 10.
  v.receivePreviewEvent(wave);
  assert.deepEqual(requests.slice(4), [url(1), url(2)]);
  top = far.getBoundingClientRect().top;
  intersect([{ target: far, isIntersecting: true }]);
  assert.equal(requests.at(-1), url(10));
  assert.ok(!observed.has(far));
  assert.equal(v.shipWaveBatch.expected.size, 2);
});
