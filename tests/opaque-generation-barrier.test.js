import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

await import('../web/opaque-editor-coordinator.js');

const Coordinator = globalThis.TdomOpaqueEditorCoordinator;
const APP = readFileSync(fileURLToPath(new URL('../web/app.js', import.meta.url)), 'utf8');
const INDEX = readFileSync(fileURLToPath(new URL('../web/index.html', import.meta.url)), 'utf8');
const SERVER = readFileSync(fileURLToPath(new URL('../server.js', import.meta.url)), 'utf8');
const STYLE = readFileSync(fileURLToPath(new URL('../web/style.css', import.meta.url)), 'utf8');

const PAGE_COUNT_GATES = Function(`${APP.slice(
  APP.indexOf('function currentCanonicalPageCount'),
  APP.indexOf('function srcOf')
)}; return { currentCanonicalPageCount, residentPageTransactionValid, provisionalCommitGroups };`)();

test('a page waiting for exact pixels that no edit touched does not hold the page next to it', () => {
  const groupsOf = PAGE_COUNT_GATES.provisionalCommitGroups;
  const stage = (page, ...srcs) => ({ dl: { page, commands: srcs.map((src) => ({ op: 'glyphs', src })) } });
  const pages = (groups) => groups.map((group) => group.map((s) => s.dl.page)).sort((a, b) => a[0] - b[0]);
  const painted = () => true;
  const readyOnly = (...ready) => (s) => ready.includes(s.dl.page);
  // the replay towards a keystroke re-delivered 38 and 39 (pictures still
  // owed); the keystroke itself is on 40
  const stages = [stage(38, 'a'), stage(39, 'b'), stage(40, 'c'), stage(41, 'd')];
  assert.deepEqual(pages(groupsOf(stages, new Map(), new Map([[40, 7]]), painted, readyOnly(40, 41))), [[38], [39], [40, 41]]);
  // what the two pages share still ties them: a paragraph running over the break
  const shared = [stage(39, 'b', 'c'), stage(40, 'c')];
  assert.deepEqual(pages(groupsOf(shared, new Map(), new Map([[40, 7]]), painted, readyOnly(40))), [[39, 40]]);
  // and so does the edit itself, when it changed the neighbour too
  assert.deepEqual(pages(groupsOf([stage(39, 'b'), stage(40, 'c')], new Map(), new Map([[39, 7], [40, 7]]), painted, readyOnly(40))), [[39, 40]]);
});

test('a page out of sight that still waits for exact pixels does not hold the pages in sight', () => {
  const groupsOf = PAGE_COUNT_GATES.provisionalCommitGroups;
  const stage = (page, ...srcs) => ({ dl: { page, commands: srcs.map((src) => ({ op: 'glyphs', src })) } });
  const pages = (groups) => groups.map((group) => group.map((s) => s.dl.page)).sort((a, b) => a[0] - b[0]);
  const painted = () => true;
  const readyOnly = (...ready) => (s) => ready.includes(s.dl.page);
  const awayFrom = (...sight) => (page) => !sight.includes(page);
  // a keystroke on page 1 added a line: one line crossed every page break of
  // the chapter, so each page now shows a block the page before it showed
  const stages = [stage(1, 'a', 'b'), stage(2, 'b', 'c', 'd'), stage(3, 'd', 'e'), stage(4, 'e', 'f')];
  const shown = new Map([[1, new Set(['a', 'b', 'c'])], [2, new Set(['c', 'd'])], [3, new Set(['d', 'e'])], [4, new Set(['f'])]]);
  const edit = new Map([[1, 7]]);
  // pages 3 and 4 were never scrolled to and have no exact pixels yet
  assert.deepEqual(pages(groupsOf(stages, shown, edit, painted, readyOnly(1, 2))), [[1, 2, 3, 4]],
    'as before when nothing says where the reader is');
  assert.deepEqual(pages(groupsOf(stages, shown, edit, painted, readyOnly(1, 2), awayFrom(1, 2))), [[1, 2], [3], [4]]);
  // a page in sight that is not ready still holds what it shares
  assert.deepEqual(pages(groupsOf(stages, shown, edit, painted, readyOnly(1), awayFrom(1, 2))), [[1, 2], [3], [4]]);
  // and one out of sight that is ready goes with its neighbours
  assert.deepEqual(pages(groupsOf(stages, shown, edit, painted, readyOnly(1, 2, 3), awayFrom(1, 2))), [[1, 2, 3], [4]]);
});

test('staged pages commit in groups: a reflow, a moved or split paragraph and one edit stay together', () => {
  const groupsOf = PAGE_COUNT_GATES.provisionalCommitGroups;
  const stage = (page, ...srcs) => ({ dl: { page, commands: srcs.map((src) => ({ op: 'glyphs', src })) } });
  const pages = (groups) => groups.map((group) => group.map((s) => s.dl.page)).sort((a, b) => a[0] - b[0]);
  // consecutive pages reflow into each other; a far page is independent
  assert.deepEqual(pages(groupsOf([stage(10, 'a'), stage(11, 'b'), stage(40, 'c')], new Map(), new Map())), [[10, 11], [40]]);
  // one block painted on two non-adjacent pages
  assert.deepEqual(pages(groupsOf([stage(10, 'x'), stage(14, 'x')], new Map(), new Map())), [[10, 14]]);
  // a paragraph moving whole across an unchanged float page (51 → 53): the
  // page it leaves still shows it
  const shown = new Map([[51, new Set(['p', 'q'])], [53, new Set(['r'])]]);
  assert.deepEqual(pages(groupsOf([stage(51, 'q'), stage(53, 'p', 'r')], shown, new Map())), [[51, 53]]);
  // a split names the second half anew: the edit's pages stay together
  assert.deepEqual(pages(groupsOf([stage(51, 'x'), stage(53, 'y')], new Map(), new Map([[51, 1], [53, 1]]))), [[51, 53]]);
  // the previous keystroke's page does not hold back the current one
  assert.deepEqual(pages(groupsOf([stage(30, 'a'), stage(80, 'b')], new Map(), new Map([[30, 1], [80, 2]]))), [[30], [80]]);
  // page furniture ('_…') joins nothing
  assert.deepEqual(pages(groupsOf([stage(10, '_hf', 'a'), stage(20, '_hf', 'b')], new Map(), new Map())), [[10], [20]]);
  // first presentation: blank neighbours cannot disagree across a page break,
  // so each page (or block spanning pages) commits on its own (#83)
  const blank = () => false;
  assert.deepEqual(pages(groupsOf([stage(162, 'a'), stage(163, 'b'), stage(164, 'b')], new Map(), new Map(), blank)), [[162], [163, 164]]);
  // a painted neighbour still ties the reflow
  const paintedAt = (n) => (page) => page === n;
  assert.deepEqual(pages(groupsOf([stage(162, 'a'), stage(163, 'b')], new Map(), new Map(), paintedAt(162))), [[162, 163]]);
  // the next keystroke on the presented page: blank neighbours still waiting
  // for their ink stay blank and do not hold it back
  const readyAt = (n) => (s) => s.dl.page === n;
  assert.deepEqual(pages(groupsOf([stage(162, 'a'), stage(163, 'b', 'c'), stage(164, 'c')], new Map(), new Map(), paintedAt(163), readyAt(163))),
    [[162], [163], [164]]);
  // …but a ready blank neighbour joins the painted page's reflow
  const readyAll = () => true;
  assert.deepEqual(pages(groupsOf([stage(162, 'a'), stage(163, 'b')], new Map(), new Map(), paintedAt(163), readyAll)), [[162, 163]]);
});

test('the VisualCut raster verifier is loaded and served by the preview origin', () => {
  assert.match(INDEX, /<script src="\/canonical-anchor-raster\.js"><\/script>/);
  assert.match(SERVER, /url\.pathname === '\/canonical-anchor-raster\.js'/);
});

test('only a decoded same-document empty shell admits the last-good canonical fallback', () => {
  const source = APP.slice(
    APP.indexOf('function emptyStructuredCanonicalFallback'),
    APP.indexOf('function tryApplyPendingCanonicalAnchor')
  );
  const image = { complete: true, naturalWidth: 665 };
  const page = { dataset: {} };
  const canonical = { id: 7, rev: 11, pageCount: 20 };
  const documentReset = { pending: false, adoptedEpoch: 3 };
  let presented = {
    image, src: '/canonical/12.svg?c=7', id: 7, rev: 11,
    snapshot: { srcRev: 11, documentEpoch: 3 },
  };
  const gates = Function('usesCanonicalSurface', 'documentReset', 'canonical',
    'presentedPageState', `${source}; return {
      fallback: emptyStructuredCanonicalFallback,
      marker: retainCanonicalFallbackMarker,
    };`)(
      () => false, documentReset, canonical, () => presented
    );

  assert.equal(gates.fallback(12, page, image), true);
  page.querySelector = selector => selector === 'svg[data-opening-hold] path[data-char]' ? {} : null;
  assert.equal(gates.fallback(12, page, image), false, 'verified opening ink is not an empty shell');
  page.querySelector = () => null;
  assert.equal(gates.fallback(12, page, image), true, 'an unmarked background still allows fallback');
  page.dataset.prov = '1';
  assert.equal(gates.fallback(12, page, image), false, 'committed provisional ink always wins');
  delete page.dataset.prov;
  presented = { ...presented, id: 6 };
  assert.equal(gates.fallback(12, page, image), false, 'another canonical generation cannot be reused');
  presented = { ...presented, id: 7, snapshot: { srcRev: 11, documentEpoch: 2 } };
  assert.equal(gates.fallback(12, page, image), false, 'a prior document epoch cannot populate this shell');
  presented = { ...presented, snapshot: { srcRev: 11, documentEpoch: 3 } };
  image.complete = false;
  assert.equal(gates.fallback(12, page, image), false, 'decode must finish before the bitmap is exposed');

  assert.equal(gates.marker({ newlyEligible: false, previouslyMarked: true,
    canonicalSurface: false, final: true, freshTargetPresented: false }), true,
  'old fallback stays non-ready while a fresh target is decoding');
  assert.equal(gates.marker({ newlyEligible: false, previouslyMarked: true,
    canonicalSurface: false, final: true, freshTargetPresented: true }), false,
  'the marker retires only after the fresh target commits');
  assert.equal(gates.marker({ newlyEligible: false, previouslyMarked: true,
    canonicalSurface: false, final: false, freshTargetPresented: false }), false,
  'a committed provisional surface retires the fallback marker');
});

const targetSrc = '/canonical/2.svg?c=42';
const base = {
  pageNumber: 2,
  pageConnected: true,
  targetSrc,
  generationId: 42,
  generationRev: 9,
};

test('an active editor target on an older page generation must be staged', () => {
  assert.deepEqual(Coordinator.planGenerationBarrier({
    ...base,
    presentedSrc: '/canonical/2.svg?c=41',
    presentedId: 41,
    presentedRev: 8,
  }), { action: 'stage', pageNumber: 2, targetSrc });

  // A reused canonical URL is not sufficient: the source revision is part
  // of the immutable mapping generation and must be promoted in the batch.
  assert.deepEqual(Coordinator.planGenerationBarrier({
    ...base,
    presentedSrc: targetSrc,
    presentedId: 42,
    presentedRev: 8,
  }), { action: 'stage', pageNumber: 2, targetSrc });
});

test('the editor target waits for decode and becomes ready only with its batch page', () => {
  assert.deepEqual(Coordinator.planGenerationBarrier({
    ...base,
    expectedSrc: targetSrc,
    expectedReady: false,
  }), { action: 'wait', pageNumber: 2, targetSrc });

  assert.deepEqual(Coordinator.planGenerationBarrier({
    ...base,
    expectedSrc: targetSrc,
    expectedReady: true,
  }), { action: 'ready', pageNumber: 2, targetSrc });

  assert.deepEqual(Coordinator.planGenerationBarrier({
    ...base,
    wantedSrc: targetSrc,
    presentedSrc: targetSrc,
    presentedId: 42,
    presentedRev: 9,
  }), { action: 'register', pageNumber: 2, targetSrc });
});

test('a missing target page closes the transient editor instead of reparenting it', () => {
  assert.deepEqual(Coordinator.planGenerationBarrier({ ...base, pageConnected: false }), { action: 'close' });
  assert.deepEqual(Coordinator.planGenerationBarrier({ ...base, pageNumber: NaN }), { action: 'close' });
});

test('embedded Shipping pixels are read-only and rechecked after decode', () => {
  assert.match(APP, /function shippingPresentationBlocked\(\)[\s\S]*?Boolean\(directEditor\)[\s\S]*?queuedDirectOpenings\.length > 0/);
  assert.match(APP, /function tryCommitShipWaveBatch\(batch\) \{[\s\S]*?if \(shippingPresentationBlocked\(\)\)[\s\S]*?cancelShipWaveBatch\(batch\)/);
  assert.match(APP, /if \(readOnlyShipping && shippingPresentationBlocked\(\)\)[\s\S]*?residentImpossible: true/);
  assert.match(APP, /if \(embeddedHost && shippingPresentationBlocked\(\)\)/);
  assert.match(APP, /function presentedShippingPageState\(page\)[\s\S]*?startsWith\('\/ship\/'\)/);
  assert.match(APP, /shipping\?\.rev === Number\(appliedSrcRev\)/);
});

test('provisional page-count transactions fail closed on holes and delayed tail pages', () => {
  const valid = PAGE_COUNT_GATES.residentPageTransactionValid;
  assert.equal(valid(2, [1, 2], [1, 2], [3]), true, 'a complete shrink commits its new paper atomically');
  assert.equal(valid(2, [1, 2], [1, 2, 3], []), false, 'a delayed stage cannot resurrect the removed tail');
  assert.equal(valid(2, [1, 2], [1], [2, 3]), false, 'a surviving resident page cannot also be removed');
  assert.equal(valid(2, [0, 2], [2], []), false, 'page zero cannot disguise a missing first page');
  assert.equal(valid(3, [1, 3], [1, 3], []), false, 'a sparse address space is never published');
});

test('resident page counts are checked against the newest canonical generation', () => {
  const count = PAGE_COUNT_GATES.currentCanonicalPageCount;
  assert.equal(count({ rev: 7, pageCount: 11 }, null, 3, 7), 11);
  // tex64-internal #72: requiring the current revision turned every
  // keystroke into a canonical display demand and a "/ —" toolbar.
  assert.equal(count({ rev: 6, pageCount: 11 }, null, 3, 7), 11, 'the newest canonical is the reference while typing');
  assert.equal(count({ rev: 0, pageCount: 0 }, null, 3, 7), null, 'no canonical yet is unknown');
  assert.equal(count({ rev: 8, pageCount: 11 }, null, 3, 7), null, 'a generation ahead of the source is ignored');
  assert.equal(count({ rev: 5, pageCount: 11 }, { rev: 6, pageCount: 12, epoch: 3 }, 3, 7), 12, 'the newer generation wins');
  assert.equal(count(null, { rev: 7, pageCount: 11, epoch: 3 }, 3, 7), 11);
  assert.equal(count(null, { rev: 7, pageCount: 11, epoch: 2 }, 3, 7), null, 'another document epoch is rejected');
  assert.equal(
    count({ rev: 7, pageCount: 11 }, { rev: 7, pageCount: 12, epoch: 3 }, 3, 7),
    null,
    'conflicting exact generations fail closed'
  );
  assert.match(APP, /let residentPageCountAuthoritative = false;/);
});

test('two-dimensional duplicate math tokens map by canonical reading order', () => {
  const numerator = { text: 'x', left: 10, top: 10, right: 14, bottom: 16 };
  const denominator = { text: 'x', left: 10, top: 28, right: 14, bottom: 34 };
  const bounds = { left: 8, top: 8, right: 16, bottom: 36 };
  assert.equal(Coordinator.mathSourceOffset({
    value: String.raw`\frac{x}{x}`,
    clickedWord: numerator,
    words: [numerator, denominator],
    bounds,
    point: { x: 11, y: 12 },
  }), 6, 'left half of the numerator maps before the first source x');
  assert.equal(Coordinator.mathSourceOffset({
    value: String.raw`\frac{x}{x}`,
    clickedWord: denominator,
    words: [numerator, denominator],
    bounds,
    point: { x: 13, y: 31 },
  }), 10, 'right half of the denominator maps after the second source x');

  const row1 = { text: 'x', left: 10, top: 10, right: 14, bottom: 16 };
  const row2 = { text: 'x', left: 10, top: 28, right: 14, bottom: 34 };
  assert.equal(Coordinator.mathSourceOffset({
    value: String.raw`x&y\\x&y`,
    clickedWord: row2,
    // pdftotext -bbox-layout commonly emits a matrix column-by-column.
    words: [row1, row2, { text: 'y', left: 20, top: 10, right: 24, bottom: 16 }],
    bounds: { left: 8, top: 8, right: 26, bottom: 36 },
    point: { x: 13, y: 31 },
  }), 6, 'the second matrix row maps to the second source occurrence');

  const topLeft = { text: 'x', left: 10, top: 10, right: 14, bottom: 16 };
  const bottomLeft = { text: 'x', left: 10, top: 28, right: 14, bottom: 34 };
  const topRight = { text: 'x', left: 20, top: 10, right: 24, bottom: 16 };
  const bottomRight = { text: 'x', left: 20, top: 28, right: 24, bottom: 34 };
  assert.equal(Coordinator.mathSourceOffset({
    value: String.raw`x&x\\x&x`,
    clickedWord: bottomLeft,
    words: [topLeft, bottomLeft, topRight, bottomRight],
    bounds: { left: 8, top: 8, right: 26, bottom: 36 },
    point: { x: 13, y: 31 },
  }), 6, 'column-major PDF words are reconstructed into TeX matrix row order');
});

test('ambiguous or incomplete duplicate math extraction fails closed', () => {
  const clicked = { text: 'x', left: 10, top: 10, right: 14, bottom: 16 };
  assert.equal(Coordinator.mathSourceOffset({
    value: String.raw`\frac{x}{x}`,
    clickedWord: clicked,
    words: [clicked],
    bounds: { left: 8, top: 8, right: 16, bottom: 36 },
    point: { x: 13, y: 12 },
  }), null, 'PDF/source occurrence counts must agree');
  assert.equal(Coordinator.mathSourceOffset({
    value: String.raw`x+x`,
    clickedWord: clicked,
    words: [],
    bounds: null,
    point: { x: 13, y: 12 },
  }), null, 'an x-only ratio is never used for duplicate tokens');
  assert.equal(Coordinator.mathSourceOffset({
    value: String.raw`x^x`,
    clickedWord: clicked,
    words: [clicked, { ...clicked, top: 2, bottom: 8 }],
    bounds: { left: 8, top: 0, right: 16, bottom: 18 },
    point: { x: 13, y: 12 },
  }), null, 'script visual order is not guessed from vertical position');
  assert.equal(Coordinator.mathSourceOffset({
    value: 'x+x',
    clickedWord: { ...clicked, text: 'x+x', right: 24 },
    words: [{ ...clicked, text: 'x+x', right: 24 }],
    bounds: { left: 8, top: 8, right: 26, bottom: 18 },
    point: { x: 18, y: 12 },
  }), null, 'compound PDF words have no invented per-glyph metric');
  const fractionTop = { ...clicked, top: 2, bottom: 8 };
  const fractionBottom = { ...clicked, top: 20, bottom: 26 };
  assert.equal(Coordinator.mathSourceOffset({
    value: String.raw`x+\frac{x}{x}`,
    clickedWord: fractionBottom,
    words: [fractionTop, clicked, fractionBottom],
    bounds: { left: 8, top: 0, right: 16, bottom: 28 },
    point: { x: 13, y: 23 },
  }), null, 'mixed baseline and nested fraction occurrences are not reordered visually');
  assert.match(APP, /Coordinator\.mathSourceOffset\(\{[\s\S]*?words: clickedWord\?\.pageWords \?\? \[\]/);
  assert.match(APP, /return readingIndex < 0 \? null : \{ \.\.\.words\[readingIndex\], readingIndex, pageWords: words \};/);
});

test('math source probes skip structural-boundary-only SyncTeX geometry', () => {
  const region = {
    sourceValue: String.raw`
h(x)=\begin{cases}x^2,&x>0\\0,&x\leq0\end{cases}
\label{eq:x}
`,
    source: {
      file: '/paper/main.tex',
      start: { line: 20, column: 17 },
      end: { line: 23, column: 1 },
    },
  };
  assert.deepEqual(Coordinator.sourceProbeLocations(region), [
    { file: '/paper/main.tex', line: 20, column: 17 },
    { file: '/paper/main.tex', line: 21, column: 1 },
    { file: '/paper/main.tex', line: 22, column: 1 },
    { file: '/paper/main.tex', line: 23, column: 1 },
  ]);
});

test('source bounds select formula hierarchy instead of a whole two-column line', () => {
  const results = [
    { page: 1, box: { left: 72, top: 128, right: 301, bottom: 139 } },
    { page: 1, box: { left: 72, top: 148, right: 301, bottom: 185 } },
    { page: 1, box: { left: 142, top: 148, right: 231, bottom: 185 } },
    { page: 1, box: { left: 175, top: 148, right: 231, bottom: 185 } },
    { page: 1, box: { left: 183, top: 149, right: 229, bottom: 166 } },
    { page: 1, box: { left: 188, top: 150, right: 193, bottom: 156 } },
    { page: 1, box: { left: 288, top: 155, right: 301, bottom: 170 } },
  ];
  assert.deepEqual(Coordinator.selectSourceBounds({
    results,
    pageNumber: 1,
    near: { page: 1, x: 190, y: 153 },
  }), { page: 1, left: 175, top: 148, right: 231, bottom: 185 });
  assert.ok(
    Coordinator.selectSourceBounds({ results, pageNumber: 1, near: { x: 190, y: 153 } }).left > 100,
    'the unrelated x=72 column edge is rejected'
  );
});

test('native IME anchor preserves its exact relative PDF point across reflow', () => {
  const ratio = Coordinator.caretAnchorRatio(
    { left: 10, top: 20, right: 30, bottom: 60 },
    { x: 15, y: 50 }
  );
  assert.deepEqual(ratio, { x: 0.25, y: 0.75 });
  assert.deepEqual(
    Coordinator.caretAnchorPoint({ left: 100, top: 200, right: 180, bottom: 240 }, ratio),
    { x: 120, y: 230 }
  );
  assert.equal(Coordinator.caretAnchorRatio({ left: 0, top: 0, right: 0, bottom: 10 }, { x: 0, y: 1 }), null);
  assert.match(APP, /control\.style\.transform = `translate3d\(\$\{dx\}px, \$\{dy\}px, 0\)`;/);
  assert.match(APP, /session\.imeComposing !== true[\s\S]*?!session\.canonicalAnchorPoint/);
  const compositionHandlers = APP.slice(APP.indexOf("control.addEventListener('compositionstart'"), APP.indexOf("control.addEventListener('compositionend'") + 900);
  assert.match(compositionHandlers, /directEditor\?\.sessionId === sessionId[\s\S]*?const session = directEditor;[\s\S]*?session\.imeComposing = true/);
  assert.match(compositionHandlers, /compositionend[\s\S]*?directEditor\?\.sessionId === sessionId[\s\S]*?directEditor\.imeComposing = false/);
  assert.match(APP, /const caretAnchorRatio = Coordinator\?\.caretAnchorRatio\?\.\(printBounds, clickOnPaper\) \?\? null;/);
  assert.match(APP, /directEditor\.element\.style\.minHeight[\s\S]*?alignOpaqueNativeCaretAnchor\(\);/);
});

test('client and displayed-paper transforms survive zoom, scroll and iframe offsets', () => {
  const paper = { width: 600, height: 800 };
  const paperPoint = { x: 420, y: 240 };
  const cases = [
    // baseline, app zoom, #pages scroll, and a host iframe's client offset
    { left: 100, top: 50, width: 600, height: 800 },
    { left: 100, top: 50, width: 900, height: 1200 },
    { left: 20, top: -210, width: 900, height: 1200 },
    { left: 157, top: -127, width: 900, height: 1200 },
  ];
  for (const pageRect of cases) {
    const clientX = pageRect.left + (paperPoint.x / paper.width) * pageRect.width;
    const clientY = pageRect.top + (paperPoint.y / paper.height) * pageRect.height;
    assert.deepEqual(Coordinator.paperPoint({ clientX, clientY, pageRect, paper }), paperPoint);
    assert.deepEqual(Coordinator.clientBounds({
      bounds: { left: paperPoint.x, top: paperPoint.y, right: paperPoint.x + 30, bottom: paperPoint.y + 20 },
      pageRect,
      paper,
    }), {
      left: clientX,
      top: clientY,
      right: pageRect.left + ((paperPoint.x + 30) / paper.width) * pageRect.width,
      bottom: pageRect.top + ((paperPoint.y + 20) / paper.height) * pageRect.height,
    });
  }
  assert.match(APP, /const displaysCanonical = page\?\.classList\?\.contains\('is-final'\)/);
  assert.match(APP, /if \(displaysCanonical && displayedWidth > 0 && displayedHeight > 0\)/);
  assert.match(APP, /TdomOpaqueEditorCoordinator\?\.paperPoint/);
  assert.match(APP, /TdomOpaqueEditorCoordinator\?\.clientBounds/);
});

test('visible suggestions are anchored to the canonical click, not the source-range shell', () => {
  const offset = Coordinator.overlayOffset({
    pageRect: { left: 100, top: 50 },
    shellLeft: 20,
    shellTop: 30,
    anchor: { x: 260, y: 210 },
    gap: 5,
  });
  assert.deepEqual(offset, { left: 140, top: 135 });
  assert.deepEqual({
    x: 100 + 20 + offset.left,
    y: 50 + 30 + offset.top - 5,
  }, { x: 260, y: 210 });
  assert.deepEqual(Coordinator.overlayOffset({
    pageRect: { left: 100, top: 50, right: 700, bottom: 850 },
    viewportRect: { left: 0, top: 0, right: 500, bottom: 400 },
    shellLeft: 20,
    shellTop: 30,
    anchor: { x: 480, y: 380 },
    panelRect: { width: 180, height: 80 },
    gap: 5,
    margin: 8,
  }), {
    left: 192,
    top: 215,
  }, 'a visible panel clamps horizontally and flips above the paper anchor');
  assert.match(APP, /canonicalAnchorPoint: clickOnPaper/);
  assert.match(APP, /positionOpaqueSuggestionPanel\(page, pageRect\)/);
  assert.match(APP, /--tdom-canonical-panel-left', `\$\{offset\.left\}px`/);
  assert.match(APP, /--tdom-canonical-panel-top', `\$\{offset\.top\}px`/);
  assert.match(STYLE, /\.tdom-direct-editor\.is-opaque \{ pointer-events: none; \}/);
  assert.match(STYLE, /\.tdom-direct-editor\.is-opaque \.math-wysiwyg-panel \{[\s\S]*?left: var\(--tdom-canonical-panel-left, 0px\) !important;[\s\S]*?top: var\(--tdom-canonical-panel-top,/);
});

test('raw browser math glyphs are never painted before an exact chunk', () => {
  assert.match(STYLE, /\.page svg text\[data-math="1"\] \{ opacity: 0; \}/);
  assert.doesNotMatch(APP, /scheduleProvisionalMath|tdom-provisional-math/);
  assert.doesNotMatch(STYLE, /tdom-provisional-math/);
});

test('incremental font faces fail closed until the real TeX font is ready', () => {
  assert.match(APP, /function applyReport\(report\) \{[\s\S]*?injectFonts\(report\.fonts\);[\s\S]*?for \(const patch of report\.patches\)/);
  assert.match(APP, /const pending = readyFonts\.has\(cmd\.fam\)[\s\S]*?data-font-family=/);
  assert.match(APP, /readyFonts\.add\(k\);[\s\S]*?removeAttribute\('data-font-pending'\)/);
  assert.match(STYLE, /\.page svg text\[data-font-pending="1"\] \{ opacity: 0; \}/);
  assert.match(SERVER, /kind: 'patches', rev: partial\.rev, fonts: partial\.fonts/);
});

test('the browser entrypoint enforces the planner before the batch commit loop', () => {
  const plannerScript = INDEX.indexOf('<script src="/opaque-editor-coordinator.js"></script>');
  const appScript = INDEX.indexOf('<script src="/app.js"></script>');
  assert.ok(plannerScript >= 0 && plannerScript < appScript, 'barrier policy loads before app.js');
  assert.match(SERVER, /url\.pathname === '\/opaque-editor-coordinator\.js'/);

  const guard = APP.indexOf('if (!ensureOpaqueBatchEditorTargetPage(batch)) return;');
  const commitLoop = APP.indexOf('for (const [pageNumber, entry] of [...batch.expected])', guard);
  assert.ok(guard >= 0 && commitLoop > guard, 'editor target barrier runs before page readiness commit');
  assert.match(APP, /targetPage\.dataset\.canonStage = plan\.targetSrc;\s+updateCanonState\(plan\.pageNumber\);/);
});

test('canonical-surface caret placement never falls through to browser hit geometry', () => {
  assert.match(APP, /function usesDirectEditSurface\(page = null\) \{\s+return usesCanonicalSurface\(\) \|\|/);
  const placementStart = APP.indexOf('const sourceCaret = region.kind');
  const placement = APP.slice(placementStart, APP.indexOf('alignOpaqueNativeCaretAnchor(sessionId);', placementStart));
  assert.match(placement, /if \(usesDirectEditSurface\(\)\) \{[\s\S]*?range\.setStart\(textNode,[\s\S]*?\} else if \(clickPoint\) \{\s+range = document\.caretRangeFromPoint/);
  assert.match(placement, /\} else if \(Number\.isInteger\(openingMathOffset\)\) \{\s+setDirectSelection\(directEditor, openingMathOffset\);\s+\} else if \(usesDirectEditSurface\(\)\) \{\s+if \(Number\.isInteger\(sourceCaret\) && sourceCaret >= 0\) control\.position = sourceCaret;\s+\} else if \(clickPoint && typeof control\.getOffsetFromPoint/);
  assert.doesNotMatch(placement, /control\.position = Number\(control\.lastOffset\)/, 'an unresolved PDF caret must not jump to the end of the formula');
});

test('a resolved paper miss finishes its native input before replaying a later formula click', async () => {
  const activate = APP.slice(APP.indexOf('async function activateDirectEditor(event'), APP.indexOf('// Shipping can already'));
  const dispose = APP.slice(APP.indexOf('function disposeDirectOpeningInput'), APP.indexOf('async function waitForDirectOpeningMathGeometry'));
  const run = Function('scenario', `
    let openingDirectInput = null, directEditor = null;
    const queuedDirectOpenings = [];
    const document = { activeElement: {} };
    const flushDirectPresentationUpdates = () => {};
    const focusDirectOpeningInput = (opening, event) => {
      if (!opening.sink) { opening.sink = { focus() {}, remove() {} }; opening.operations.push(event.key); }
    };
    const replayDirectOpeningOperation = (_, operation) => scenario.replayed.push(operation);
    async function activateDirectEditorAtPoint(event) {
      focusDirectOpeningInput(openingDirectInput, event);
      if (event.key === 'miss') {
        if (scenario.ime) {
          openingDirectInput.composing = true;
          const opening = openingDirectInput;
          opening.compositionDone = new Promise(done => {
            scenario.finish = () => { opening.composing = false; done(); };
          });
        } else {
          waitForDirectOpeningNativeInput(openingDirectInput, 'm');
          const opening = openingDirectInput;
          scenario.finish = () => resolveDirectOpeningNativeInput(opening);
        }
        await scenario.lookup;
      } else {
        directEditor = { element: { contains: () => true }, control: { dispatchEvent() {} } };
      }
    }
    ${dispose}
    ${activate}
    return activateDirectEditor;
  `);
  for (const ime of [false, true]) {
    let foundNoTarget;
    const scenario = { ime, replayed: [], lookup: new Promise(resolve => { foundNoTarget = resolve; }) };
    const click = run(scenario);
    const event = key => ({ key, preventDefault() {}, stopPropagation() {} });
    const missed = click(event('miss'));
    const next = click(event('9'));
    foundNoTarget();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(scenario.replayed, []);
    scenario.finish();
    await Promise.all([missed, next]);
    assert.deepEqual(scenario.replayed, ['9']);
  }
});

test('a rejected block can keep the painted page only while its neighbours and the chunk geometry are identical', () => {
  const keeps = Function(`${APP.slice(APP.indexOf('function onlyRejectedInkChanged'), APP.indexOf('/** Staged pages'))}; return onlyRejectedInkChanged;`)();
  const chunk = { op: 'chunk', src: 'b1', cv: 2, y: 3, show: [[0, 0, 10, 10]] };
  const text = { op: 'glyphs', src: 'b2', text: 'abc' };
  const list = (...commands) => ({ commands });
  const before = list(chunk, text);
  const { show, ...failed } = chunk;
  const rejected = new Set(['b1']);
  assert.equal(keeps(before, list(failed, { ...text }), rejected), true);
  assert.equal(keeps(before, list(failed, { ...text, text: 'abcd' }), rejected), false);
  assert.equal(keeps(before, list({ ...failed, cv: 3 }, text), rejected), false);
  assert.equal(keeps(before, list({ ...failed, y: 4 }, text), rejected), false);
  assert.equal(keeps(before, list(failed), rejected), false);
  assert.equal(keeps(before, list(failed, text), new Set()), false);
});

test('the toolbar follows the visible edit or the most exposed page while viewport handoff keeps its top page', () => {
  const activePage = Function(`${APP.slice(APP.indexOf('function activePaperPage('), APP.indexOf('function activePaperGeometry('))}; return activePaperPage`)();
  const box = (top, bottom) => ({ top, bottom, height: bottom - top });
  const makePage = (top, bottom) => ({ getBoundingClientRect: () => box(top, bottom) });
  const pages = [makePage(-650, 100), makePage(115, 865)];
  const viewport = box(0, 800);
  const view = editor => activePage(1, 2, n => pages[n - 1], viewport, editor);
  assert.equal(view(null), 2);
  const edit = { element: { parentElement: pages[0], matches: () => true, getBoundingClientRect: () => box(40, 55) } };
  assert.equal(view(edit), 1);
  edit.element.matches = () => false;
  assert.equal(view(edit), 2);
  edit.element.matches = () => true;
  edit.element.getBoundingClientRect = () => box(-80, -60);
  assert.equal(view(edit), 2);
  pages.splice(0, 2, makePage(0, 280), makePage(300, 580));
  assert.equal(view(null), 1, 'two fully visible sheets retain the first sheet');
});
