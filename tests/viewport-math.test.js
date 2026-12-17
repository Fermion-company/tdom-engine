import test from 'node:test';
import assert from 'node:assert/strict';

await import('../web/viewport-math.js');

const { capturePageAnchor, calculateAnchoredScroll } = globalThis.TdomViewportMath;

test('TDOM zoom keeps the paper point beneath the trackpad gesture', () => {
  const anchor = capturePageAnchor({
    clientX: 300,
    clientY: 350,
    pageRect: { left: 100, top: 200, width: 400, height: 600 },
  });
  assert.deepEqual(anchor, {
    clientX: 300,
    clientY: 350,
    xRatio: 0.5,
    yRatio: 0.25,
  });
  assert.deepEqual(calculateAnchoredScroll({
    scrollLeft: 25,
    scrollTop: 300,
    pageRect: { left: 50, top: 100, width: 800, height: 1200 },
    anchor,
  }), {
    left: 175,
    top: 350,
  });
});

test('TDOM zoom clamps a gesture in the page margin to the paper edge', () => {
  assert.deepEqual(capturePageAnchor({
    clientX: 20,
    clientY: 900,
    pageRect: { left: 100, top: 200, width: 400, height: 600 },
  }), {
    clientX: 20,
    clientY: 900,
    xRatio: 0,
    yRatio: 1,
  });
});

test('the sheets in view are the viewport\'s only when they are consecutive and no neighbour reaches into it', () => {
  const { sheetsCoverViewport } = globalThis.TdomViewportMath;
  const shell = top => ({ getBoundingClientRect: () => ({ top, bottom: top + 200 }) });
  const page = shell(0);
  const pages = new Map([[1, shell(-190)], [2, page], [3, shell(230)]]);
  const covered = bottom => sheetsCoverViewport([[2, page]], { top: 0, bottom }, pages);
  // the sheet before still reaches into the viewport
  assert.equal(covered(220), false);
  pages.set(1, shell(-210));
  // the sheet after has come into it
  assert.equal(covered(240), false);
  assert.equal(covered(220), true);
  assert.equal(sheetsCoverViewport([], { top: 0, bottom: 220 }, pages), false);
  assert.equal(sheetsCoverViewport([[1, pages.get(1)], [3, pages.get(3)]], { top: -400, bottom: 600 }, pages), false);
});
