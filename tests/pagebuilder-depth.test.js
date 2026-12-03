import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPages } from '../engine/checkpoint/pagebuilder.js';

const unit = (blockId, h, d = 0) => ({
  blockId,
  li: 0,
  h,
  d,
  ln: { descent: d, boxH: h, runs: [], gfxChunk: null },
});

test('final vfil accounts for the last box depth before forcing a page', () => {
  const stream = [
    { t: 'box', u: unit('first', 80) },
    { t: 'glue', a: 0, st: 20, sh: 0, sto: 0, sho: 0 },
    { t: 'box', u: unit('middle', 10) },
    { t: 'pen', v: -300 },
    { t: 'box', u: unit('deep-last', 6, 5) },
  ];
  const geo = {
    textheight: 100,
    maxdepth: 10,
    topskip: { w: 0, st: 0, sh: 0, sto: 0, sho: 0 },
    raggedbottom: 1,
  };

  const pages = buildPages(stream, geo);

  assert.equal(pages.length, 2);
  assert.deepEqual(pages[0].identity.map((u) => u.blockId), ['first', 'middle']);
  assert.deepEqual(pages[1].identity.map((u) => u.blockId), ['deep-last']);

  const corrected = buildPages(stream, { ...geo, newpageDepthCorrection: 1 });
  assert.equal(corrected.length, 1);
  assert.deepEqual(corrected[0].identity.map((u) => u.blockId), ['first', 'middle', 'deep-last']);
});

test('glue reapplies a negative maxdepth before the final eject', () => {
  const stream = [
    { t: 'box', u: unit('first', 80) },
    { t: 'glue', a: 0, st: 20, sh: 0, sto: 0, sho: 0 },
    { t: 'box', u: unit('middle', 10) },
    { t: 'pen', v: -300 },
    { t: 'box', u: unit('last', 10) },
    { t: 'pen', v: 10000 },
  ];
  const geo = {
    textheight: 100,
    maxdepth: -2,
    topskip: { w: 0, st: 0, sh: 0, sto: 0, sho: 0 },
    raggedbottom: 1,
  };

  const pages = buildPages(stream, geo);

  assert.equal(pages.length, 2);
  assert.deepEqual(pages[0].identity.map((u) => u.blockId), ['first', 'middle']);
  assert.deepEqual(pages[1].identity.map((u) => u.blockId), ['last']);
});

test('a consumed newpage eject does not split a deferred top float from following text', () => {
  const topFloat = {
    id: 'figure-1',
    blockId: 'figure',
    type: 'figure',
    place: { bits: 2, bang: false },
    h: 30,
    d: 0,
    units: [],
  };
  const stream = [
    { t: 'box', u: unit('first', 80) },
    { t: 'fm', f: topFloat, vmode: true },
    { t: 'eject', v: -10000 },
    { t: 'box', u: unit('following', 10) },
  ];
  const geo = {
    textheight: 100,
    maxdepth: 10,
    topskip: { w: 0, st: 0, sh: 0, sto: 0, sho: 0 },
    textfloatsep: { w: 10, st: 0, sh: 0, sto: 0, sho: 0 },
    topfraction: 0.7,
    textfraction: 0.2,
    raggedbottom: 1,
  };

  const pages = buildPages(stream, geo);

  assert.equal(pages.length, 2);
  assert.deepEqual(pages[0].identity.map((u) => u.blockId), ['first']);
  assert.deepEqual(pages[1].topFloats.map((f) => f.id), ['figure-1']);
  assert.deepEqual(pages[1].identity.map((u) => u.blockId), ['figure', 'following']);
});

test('an exact page fit survives the six decimal bp wire format, but one scaled point of excess still breaks', () => {
  const wireBp = scaledPoints => Number((scaledPoints / 65781.76).toFixed(6));
  const boxHeightSp = 500002;
  const stream = Array.from({ length: 46 }, (_, index) => [
    { t: 'box', u: unit(String(index), wireBp(boxHeightSp)) },
    { t: 'glue', a: 0 },
  ]).flat();
  const geo = { topskip: 0, maxdepth: 4, raggedbottom: 1 };
  const firstPageSize = heightSp => buildPages(stream, { ...geo, textheight: wireBp(heightSp) })[0].identity.length;
  assert.equal(firstPageSize(46 * boxHeightSp), 46);
  assert.equal(firstPageSize(46 * boxHeightSp - 1), 45);
});

// LaTeX's \@doclearpage (tex64-internal #125): the floats a page break put in
// \@toplist go back in front of \@deferlist and leave with it.
const float = (id, bits, h) => ({ id, blockId: id, type: 'figure', place: { bits, bang: false }, h, d: 0, units: [] });
const floatGeo = {
  textheight: 100,
  maxdepth: 10,
  topskip: { w: 0, st: 0, sh: 0, sto: 0, sho: 0 },
  textfloatsep: { w: 10, st: 0, sh: 0, sto: 0, sho: 0 },
  floatsep: { w: 5, st: 0, sh: 0, sto: 0, sho: 0 },
  fpsep: { w: 4, st: 0, sh: 0, sto: 0, sho: 0 },
  topfraction: 0.7,
  textfraction: 0.2,
  floatpagefraction: 0.5,
  raggedbottom: 1,
};

test('a clearpage flushes the float a page break put on top together with the deferred one', () => {
  const stream = [
    { t: 'box', u: unit('a', 90) },
    { t: 'fm', f: float('f1', 2, 30), vmode: true }, // [t]
    { t: 'fm', f: float('f2', 2 | 4 | 8, 45), vmode: true }, // [tbp]
    { t: 'box', u: unit('b', 5) },
    { t: 'eject', v: -10000 },
    { t: 'eject', v: -10001 },
    { t: 'box', u: unit('c', 10) },
  ];
  const pages = buildPages(stream, floatGeo);
  assert.deepEqual(pages.map((p) => p.identity.map((u) => u.blockId ?? u.id)), [['a', 'b'], ['f1', 'f2'], ['c']]);
});

test('a clearpage on a page of top floats alone makes a float page of them, not a text page', () => {
  const stream = [
    { t: 'box', u: unit('a', 90) },
    { t: 'fm', f: float('f1', 2, 30), vmode: true },
    { t: 'box', u: unit('b', 5) },
    { t: 'eject', v: -10000 },
    // \newpage again: nothing on the page but the float \@startcolumn put on top
    { t: 'eject', v: -10000 },
    { t: 'eject', v: -10001 },
    { t: 'box', u: unit('c', 10) },
  ];
  const pages = buildPages(stream, floatGeo);
  assert.equal(pages.length, 3);
  assert.deepEqual(pages[1].identity.map((u) => u.id), ['f1']);
  assert.equal(pages[1].floatPage, true, 'a float page (\\@makefcolumn), not text with a top float');
  assert.deepEqual(pages[2].identity.map((u) => u.blockId), ['c']);
});

test('the end of the document flushes top floats waiting for text as a float page', () => {
  const stream = [
    { t: 'box', u: unit('a', 90) },
    { t: 'fm', f: float('f1', 2, 30), vmode: true },
    { t: 'box', u: unit('b', 5) },
    { t: 'eject', v: -10000 },
  ];
  const pages = buildPages(stream, floatGeo);
  assert.deepEqual(pages.map((p) => p.identity.map((u) => u.blockId ?? u.id)), [['a', 'b'], ['f1']]);
  assert.equal(pages[1].floatPage, true);
});

// A box split by its isolated compile at one offset, after text above it grew
// (tex64-internal #127): its first part still ends the page, cut to the room
// left, and nothing after it moves to another page.
test('the first part of a split box keeps its page when the text above it grows', () => {
  const part = (id, h, splitOff) => {
    const u = unit(id, h);
    u.ln.gfxChunk = { blockId: id, yOff: 0, w: 300 };
    if (splitOff !== undefined) u.splitOff = splitOff;
    return u;
  };
  const geo = { textheight: 100, maxdepth: 10, topskip: { w: 0, st: 0, sh: 0, sto: 0, sho: 0 }, raggedbottom: 1 };
  const first = part('box@p1', 100 - 50 - 0.25, 50);
  const rest = [{ t: 'eject', v: -10000 }, { t: 'box', u: part('box@p2', 100) }, { t: 'eject', v: -10000 }, { t: 'box', u: unit('after', 20) }];
  const at = (above) => buildPages([{ t: 'box', u: unit('above', above) }, { t: 'glue', a: 0 }, { t: 'box', u: first }, ...rest], geo);

  const exact = at(50);
  assert.equal(exact.length, 3);
  assert.equal(exact[0].draw[1].u, first, 'split for this offset: shown whole');

  const grown = at(53);
  assert.equal(grown.length, 3, 'no page added while the new split is made');
  assert.deepEqual(grown.map((p) => p.identity.map((u) => u.blockId)), [['above', 'box@p1'], ['box@p2'], ['after']]);
  const shown = grown[0].draw[1].u;
  assert.ok(shown.h <= 47 && shown.h > 46.99, `cut to the room left on its page: ${shown.h}`);
  assert.equal(shown.ln.boxH, shown.h);
  assert.equal(at(53)[0].draw[1].u, shown, 'the same unit from one build to the next');

  // grown by more than the offset explains: the ordinary rule
  const unexplained = buildPages([{ t: 'box', u: unit('above', 53) }, { t: 'glue', a: 0 }, { t: 'box', u: part('box@p1', 49.75, 55) }, ...rest], geo);
  assert.equal(unexplained.length, 4);
});
