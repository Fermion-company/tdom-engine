// A page whose new list owes an exact picture keeps what it shows until the
// picture comes (web/app.js renderPage). Two things it may show meanwhile:
// - not another page's paper: the boot's first layout puts other pages'
//   blocks in a page's place for a while, and the booklet's page 26 kept the
//   last of them (page 14) while it owed a Data box the boot never rendered
//   (tex64-internal #121, round 10). Such paper goes; the page waits for its
//   canonical page as a shell does, its box kept.
// - the canonical page, while that page still shows the list: a keystroke
//   elsewhere stages the page again under the new source revision, and that
//   no longer takes the right paper away (canonicalShowsList).
// The viewer's own renderPage and updateCanonState run here; only the DOM and
// the image loads are faked.

import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { provisionalViewer, pageList } from './helpers/provisional-viewer.js';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const spansOf = source => (start, end) => {
  const at = source.indexOf(start);
  return source.slice(at, source.indexOf(end, at + start.length));
};
const span = spansOf(app);
const stagingOf = select => select('const listOwesExactInk', '/** Unified SVG page:');

function fakePage(n) {
  const classes = new Set(['page']);
  const page = {
    dataset: { page: String(n) }, style: { aspectRatio: '600 / 800' }, isConnected: true, children: [],
    classList: {
      add: (name) => classes.add(name),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name, on = !classes.has(name)) => { if (on) classes.add(name); else classes.delete(name); return on; },
    },
    querySelector(selector) {
      if (selector.startsWith(':scope > svg')) return page.children.find((c) => c.kind === 'svg') ?? null;
      if (selector === 'img.canon') return page.children.find((c) => c.kind === 'canon') ?? null;
      return null;
    },
    querySelectorAll: (selector) => selector === ':scope > .chunkwin' ? page.children.filter((c) => c.kind === 'chunkwin') : [],
    getBoundingClientRect: () => ({ top: (n - 1) * 820, bottom: (n - 1) * 820 + 800, left: 0, width: 600, height: 800 }),
    append(child) {
      child.remove ??= () => { page.children = page.children.filter(c => c !== child); };
      page.children.push(child);
    },
    remove() { page.isConnected = false; },
    add(kind, extra = {}) {
      const child = { kind, dataset: {}, style: {}, ...extra, remove() { page.children = page.children.filter((c) => c !== child); } };
      page.children.push(child);
      return child;
    },
    classes: () => [...classes].sort(),
  };
  return page;
}

// committed paper: what tryCommitProvisionalStages leaves on a page
function paint(page, dl, rev) {
  page.add('svg');
  for (const cmd of dl.commands) if (cmd.op === 'chunk') page.add('chunkwin', { dataset: { src: cmd.src } });
  page.provisionalDl = dl;
  page.dataset.prov = '1';
  page.dataset.provRev = String(rev);
}

function viewerOf(pageCount, select = span) {
  const viewer = provisionalViewer([], 0, select);
  const staging = stagingOf(select);
  const canonState = select('function updateCanonState', 'function updateBadge');
  const traced = [];
  Object.assign(viewer, {
    geometry: { paperwidth: 600, paperheight: 800 }, mode: 'structured', embeddedHost: false, directEditor: null,
    traceStage: (ev, page) => traced.push(`${ev}:${page}`), traced,
    canonicalAnchorForPage: () => null, shippingPresentationBlocked: () => false,
    emptyStructuredCanonicalFallback: () => false,
    retainCanonicalFallbackMarker: ({ newlyEligible, previouslyMarked, final, freshTargetPresented }) =>
      newlyEligible || previouslyMarked && final && !freshTargetPresented,
    requestAnimationFrame: (run) => run(), refreshDirectEditGeometry() {},
    document: { createElement() { return {
      dataset: {}, style: { setProperty() {} }, classList: { toggle() {} }, insertAdjacentHTML() {},
      querySelectorAll: () => [], remove() {},
    }; } },
    svgParts: () => [],
    injectFonts() {}, readyFonts: new Set(), fontLoads: new Map(),
    escapeXml: String, chunkShowClip: () => '', chunkImageSrc: cmd => cmd.chunk,
    // (the hit maps of the canonical generations read while they were current: ensurePresentedDomSnapshot)
    presentedDomSnapshots: new Map(), presentedSnapshotKey: (id, rev) => `1:${Number(id)}:${Number(rev)}`,
    // the canonical page's picture is on the page at once
    queueCanonicalImageSwap(page, src, paper, generation) {
      const img = page.querySelector('img.canon') ?? page.add('canon');
      img.dataset.src = src;
      page.dataset.canonPresentedSrc = src;
      if (generation?.id != null) page.dataset.canonPresentedId = String(generation.id);
      if (generation?.rev != null) page.dataset.canonPresentedRev = String(generation.rev);
      page.classList.remove('awaiting-canonical');
      return img;
    },
  });
  viewer.pageDivs.clear();
  for (let n = 1; n <= pageCount; n++) viewer.pageDivs.set(n, fakePage(n));
  vm.runInContext(`${staging}\n${canonState}\nthis.renderPage = renderPage; this.updateCanonState = updateCanonState; this.noteListContent = noteListContent;`, viewer);
  viewer.canonicalAt = (rev) => { viewer.canonical = { id: rev, rev, pageCount }; };
  return viewer;
}

const owing = (page, blocks, extra = []) => pageList(page, [
  { op: 'sourcebox', src: blocks[0], x: 72, y: 100, w: 400, h: 60 },
  { op: 'chunk', src: blocks[0], chunk: blocks[0], x: 72, y: 100, w: 400, h: 60, sy: 0, cv: 1 },
  { op: 'pending-exact', src: blocks[1], x: 72, y: 180, w: 400, h: 40 },
  { op: 'glyphs', src: blocks[2], x: 72, y: 260, w: 200, text: `${blocks[2]} text`, fam: 'f1', size: 10 },
  ...extra,
]);
const bands = (page) => [
  { op: 'chunk', src: '_hf', chunk: `__hf-${page}-h`, x: 0, y: 0, w: 600, h: 90, sy: 0, cv: 1 },
  { op: 'chunk', src: '_hf', chunk: `__hf-${page}-f`, x: 0, y: 760, w: 600, h: 40, sy: 0, cv: 1 },
];
const folio = (page) => ({ op: 'folio', x: 300, y: 780, text: String(page) });

// Eight units fit a sheet. Use actual stage/commit, retirement, anchor and
// count decisions, with decoding and delivery under the test's control.
function sheets(heights) {
  const pages = [];
  let used = 8;
  for (const [id, h, text] of heights) {
    if (used + h > 8) {
      pages.push(pageList(pages.length + 1, []));
      used = 0;
    }
    pages.at(-1).commands.push({ op: 'glyphs', src: 'b' + id, line: 0, x: 72,
      y: 80 + 80 * used + 40 * h, w: 40, text: text ?? 'Text ' + id, size: 10 });
    used += h;
  }
  return pages;
}
const pairs = Array.from({ length: 16 }, (_, i) => [i + 1, 4]);
function reflow(before, { anchor = 1, height = 1620, exact = true, select = span } = {}) {
  const initial = sheets(before);
  if (anchor === 4) for (const dl of initial) for (const c of dl.commands) {
    c.text = String.fromCharCode(64 + Number(c.src.slice(1))).repeat(8);
  }
  const v = viewerOf(initial.length, select);
  v.canonicalAt(1);
  v.committedCanonicalGeneration = { ...v.canonical, epoch: 1, residentLayoutCompatible: true };
  v.appliedSrcRev = 2;
  v.pageTopologyCount = initial.length;
  v.pagesEl.clientHeight = height;
  v.pagesEl.scrollTop = (anchor - 1) * 820;
  v.pagesEl.getBoundingClientRect = () => ({ top: 0, height, bottom: height, left: 0, width: 600 });
  v.window = {};
  vm.runInContext(readFileSync(new URL('../web/view-anchor.js', import.meta.url), 'utf8') +
    '\nthis.TdomViewAnchor = window.TdomViewAnchor;\n' +
    select('function pageAtClientPoint(', 'function sourceColumnForOpaqueClick('), v);
  for (const dl of initial) {
    const d = v.pageDivs.get(dl.page);
    v.provisionalDisplayLists.set(dl.page, dl);
    v.noteListContent(d, dl, 1, false);
    v.committedPageSrcs.set(dl.page, v.displayListSrcs(dl));
    d.getBoundingClientRect = () => {
      const top = (dl.page - 1) * 820 - v.pagesEl.scrollTop;
      return { top, bottom: top + 800, height: 800, width: 600, left: 0 };
    };
    if (exact) {
      const src = '/canonical/' + dl.page + '.svg?c=1';
      const img = d.add('canon', { complete: true, naturalWidth: 600, dataset: { src } });
      if (dl.page === anchor) img.viewAnchorDl = { ...dl, exact: true };
      Object.assign(d.dataset, { canonPresentedId: '1', canonPresentedRev: '1', canonPresentedSrc: src });
      Object.assign(d, { exactListDl: dl, exactListRev: 1, exactListSrc: src });
      d.classList.add('is-final');
    } else {
      paint(d, dl, 1);
      d.provisionalSnapshot = { documentEpoch: 1, srcRev: 1 };
    }
  }
  const micro = [], timers = [];
  let now = 0;
  v.performance = { now: () => now };
  v.queueMicrotask = f => micro.push(f);
  v.setTimeout = (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return t; };
  v.clearTimeout = t => { t.cancelled = true; };
  v.advance = ms => {
    now += ms;
    for (const t of timers) if (!t.cancelled && t.at <= now) { t.cancelled = true; t.fn(); }
    while (micro.length) micro.shift()();
  };
  const build = v.renderPage;
  v.renderPage = dl => {
    if (dl.commands.some(c => c.op === 'pending-exact' || c.op === 'canon')) return build(dl);
    v.pageDirtyRev.set(dl.page, v.appliedSrcRev);
    v.noteListContent(v.pageDivs.get(dl.page), dl, v.appliedSrcRev, false);
    v.provisionalStages.set(dl.page, { dl, sourceRev: v.appliedSrcRev, documentEpoch: 1, ready: true,
      snapshot: { srcRev: v.appliedSrcRev, documentEpoch: 1 }, staging: { childNodes: [{ kind: 'svg' }] } });
  };
  let rev = 1;
  v.send = (after, numbers, missing = [], kind = 'pending-exact', editIds = null) => {
    const lists = sheets(after);
    const patches = numbers.map(n => {
      const dl = lists[n - 1];
      if (missing.includes(n)) dl.commands.push({ op: kind, src: dl.commands[0].src });
      return { type: 'replace-page', displayList: dl };
    });
    v.stageProvisionalPatches(patches, false, lists.length, editIds, ++rev);
    v.advance(0);
  };
  v.frontRows = n => {
    const d = v.pageDivs.get(n);
    if (!d || d.classList.contains('awaiting-canonical')) return [];
    const dl = d.classList.contains('is-final') ? d.querySelector('img.canon') && d.exactListDl : d.provisionalDl;
    return dl?.commands.filter(c => c.op === 'glyphs') ?? [];
  };
  v.front = n => v.frontRows(n).map(c => Number(c.src.slice(1)));
  return v;
}

for (const exact of [true, false]) test('a shortening holds both pages until the replacement is painted, exact=' + exact, () => {
  const v = reflow(pairs, { exact });
  const after = [pairs[0], ...pairs.slice(3)];
  v.send(after, [1, 2, 3, 4], [2]);
  for (const elapsed of [100, 1000]) {
    v.advance(elapsed);
    assert.deepEqual(v.front(1), [1, 2]);
    assert.deepEqual(v.front(2), [3, 4]);
    assert.equal(v.presentationPending([...v.pageDivs].slice(0, 2)), true);
  }
  v.send(after, [2]);
  assert.deepEqual(v.front(1), [1, 4], JSON.stringify([v.traced, v.demands, [...v.provisionalStages.keys()]]));
  assert.deepEqual(v.front(2), [5, 6]);
  assert.equal(v.pageDivs.size, 7);
});

test('the retired reading line is neither an anchor nor a hit while its ink covers the page', () => {
  const v = reflow(pairs, { anchor: 4, height: 800 });
  const after = [...pairs.slice(0, 6), ...pairs.slice(8)];
  const page = v.pageDivs.get(4);
  assert.equal(v.captureViewAnchor().kind, 'reading');
  v.send(after, [4, 5, 6, 7], [4]);
  assert.deepEqual(v.front(4), [7, 8]);
  assert.equal(v.viewAnchorList(page), null);
  assert.equal(v.pagePainted(4), false);
  assert.equal(v.pageAtClientPoint({}, { closest: () => page }), null);
  v.advance(100);
  v.send(after, [4]);
  assert.deepEqual(v.front(4), [9, 10]);
  assert.equal(v.presentationPending([[4, page]]), false);
  assert.equal(v.demands.some(d => d?.residentImpossible), false);
  assert.equal(v.pageAtClientPoint({}, { closest: () => page }), page);
});

const short = [[1, 4], [2, 4], [3, 8], [4, 8], [5, 8], [6, 8]];
for (const [label, before, after, missing] of [
  ['paste', pairs, [...pairs.slice(0, 2), [17, 4], [18, 4], ...pairs.slice(2)], [2, 3]],
  ['word or key', short, [[1, 5], ...short.slice(1)], [2, 3]],
  ['undo after canonical', [pairs[0], ...pairs.slice(3)], pairs, [2, 3]],
]) test(label + ' keeps old ink before a late last sheet', () => {
  const v = reflow(before);
  const old = v.front(2);
  const count = sheets(after).length;
  v.send(after, [2, 3, 4, 5], missing);
  assert.equal(v.provisionalDisplayLists.size, count - 1);
  assert.deepEqual(v.front(2), old);
  v.advance(100);
  v.send(after, [count]);
  assert.deepEqual(v.front(2), old);
  v.send(after, missing);
  assert.deepEqual(v.front(2), sheets(after)[1].commands.map(c => Number(c.src.slice(1))));
});

// Replay both transactions and rendering from the same revision. A shallow
// checkout can lack the pinned blob, so also keep its visible frames below.
const dev = spawnSync('git', ['cat-file', 'blob', '5778e7335d4e62453a1f2e265cf32f83499c5f70:web/app.js'], {
  cwd: new URL('..', import.meta.url), encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
});

// Each fixture has one row per source, disjoint rectangles, and whole sheets
// in view. Spaces have no ink. Track each glyph across the page boundary.
function glyphs(pages) {
  return pages.flatMap((rows, page) => rows.flatMap(row => Array.from(row.text, (ch, i) => ({
    id: row.src + '@' + i + ':' + ch, slot: [page + 1, row.x, row.y].join('/'),
    area: ch.trim() ? row.w * row.size / row.text.length : 0,
  })).filter(g => g.area)));
}

function inkBudget() {
  return {
    range: new Set(), run: 0, longest: 0, total: 0, area: 0,
    sample(affected) {
      for (const g of affected) this.range.add(g.slot + '/' + g.id);
      this.run = affected.length ? this.run + 1 : 0;
      if (this.run) this.total++;
      this.longest = Math.max(this.longest, this.run);
      this.area = Math.max(this.area, affected.reduce((sum, g) => sum + g.area, 0));
    },
  };
}

for (const [label, paste, missing] of [
  ['word, page 2 waiting', false, [2]],
  ['word, pages 2 and 3 waiting', false, [2, 3]],
  ['paste, insertion page waiting', true, [2]],
]) test(label + ': missing and duplicate ink stay within dev while the last sheet is late', t => {
  const before = paste ? pairs : short;
  const after = paste ? [...pairs.slice(0, 2), [17, 4], [18, 4], ...pairs.slice(2)] : [[1, 5], ...short.slice(1)];
  const visible = paste ? [1, 2, 3] : [1, 2];
  const next = sheets(after);
  const wanted = visible.map(n => next[n - 1].commands);
  const oldInk = glyphs(sheets(before).slice(0, visible.length).map(dl => dl.commands));
  const newInk = glyphs(wanted);
  // On 5778e73 the source (word) or destination (paste) switches at once.
  // Only sheet 2 is empty, through the tail delivery at 100 ms until 120 ms.
  const recorded = wanted.map((rows, i) => i === 1 ? [] : rows);

  function replay(select) {
    const v = select && reflow(before, { height: paste ? 2440 : 1620, select });
    if (v) {
      if (!paste) vm.runInContext("viewEditSrcs = new Set(['b1'])", v);
      v.send(after, paste ? [2, 3, 4, 5] : [1, 2, 3, 4], missing);
      assert.equal(v.provisionalDisplayLists.has(next.length), false);
    }
    const gap = inkBudget(), duplicate = inkBudget();
    let switched = false;
    // One sample per virtual millisecond, including the 20 ms after the tail.
    for (let ms = 0; ms < 120; ms++) {
      if (v && ms === 100) {
        v.send(after, paste ? [6, 7, 8, 9] : [5, 6]);
        assert.equal(v.provisionalDisplayLists.has(next.length), true);
      }
      const front = v ? visible.map(v.frontRows) : recorded;
      if (select && select !== span) assert.deepEqual(front, recorded, 'pinned dev frame at ' + ms + ' ms');
      const ink = glyphs(front);
      const present = g => ink.some(c => c.slot === g.slot && c.id === g.id);
      switched ||= newInk.some(g => present(g) && !oldInk.some(c => c.slot === g.slot && c.id === g.id));
      gap.sample((switched ? newInk : oldInk).filter(g => !present(g)));
      duplicate.sample(ink.filter((g, i) => ink.findIndex(c => c.id === g.id) !== i));
      v?.advance(1);
    }
    if (v) {
      v.send(after, missing);
      assert.deepEqual(visible.map(v.frontRows), wanted);
    }
    return { gap, duplicate };
  }

  if (dev.status !== 0) t.diagnostic('Using recorded 5778e73 frames (git blob unavailable)');
  const base = replay(dev.status === 0 ? spansOf(dev.stdout) : null);
  const candidate = replay(span);
  for (const kind of ['gap', 'duplicate']) {
    const limit = base[kind], actual = candidate[kind];
    const added = [...actual.range].filter(id => !limit.range.has(id));
    assert.deepEqual(added, [], kind + ' on additional glyphs');
    for (const metric of ['longest', 'total', 'area']) {
      assert.ok(actual[metric] <= limit[metric],
        `${kind} ${metric}: ${actual[metric]} exceeds dev ${limit[metric]}`);
    }
  }
});

for (const sourceRev of [2, 3]) test('a late sheet cannot restore a deleted row beside a newer spread, revision ' + sourceRev, () => {
  const v = reflow(pairs, { anchor: 1 });
  const after = pairs.slice(4);
  v.send(after, [1, 3, 4]);
  assert.deepEqual(v.front(1), [5, 6]);
  assert.deepEqual(v.front(2), [3, 4]);
  v.appliedSrcRev = sourceRev;
  v.send(after, [2], [2]);
  assert.deepEqual(v.front(2), []);
  assert.equal(v.pageDivs.get(2).heldBody ?? null, null);
  v.send(after, [2]);
  assert.deepEqual(v.front(2), [7, 8]);
});

test('scrolling the held sheet away reveals its ready destination without another delivery', () => {
  const v = reflow(pairs, { anchor: 3, height: 2440 });
  const after = [...pairs.slice(0, 4), ...pairs.slice(6)];
  v.send(after, [3, 4, 5, 6, 7], [4, 5]);
  assert.deepEqual(v.front(4), [7, 8]);
  assert.deepEqual(v.front(5), [9, 10]);
  v.appliedSrcRev++;
  v.send(after, [7]);
  v.pagesEl.scrollTop = 0;
  vm.runInContext(span('const NEAR_SIGHT_PAGES', 'function buildDeferredStages') +
    '\nstageDeferredNearSight()', v);
  v.advance(0);
  assert.deepEqual(v.front(3), [7, 8]);
  assert.deepEqual(v.front(4), []);
  v.send(after, [4, 5]);
  assert.deepEqual(v.front(4), [9, 10]);
});

test('scrolling just before a deletion keeps the outgoing sheet until the visible move can finish', () => {
  const v = reflow(pairs, { anchor: 2, height: 2117 });
  const after = [...pairs.slice(0, 2), ...pairs.slice(4)];
  const frames = [];
  v.requestAnimationFrame = fn => frames.push(fn);
  vm.runInContext(span('const NEAR_SIGHT_PAGES', 'function buildDeferredStages'), v);
  assert.deepEqual(v.front(4), [7, 8]);
  v.pagesEl.scrollTop = 0;
  v.stageDeferredNearSight();
  v.send(after, [2, 3, 4, 5], [3, 4]);
  frames.shift()();
  v.advance(800);
  v.pagesEl.scrollTop = 820;
  v.stageDeferredNearSight();
  frames.shift()();
  assert.deepEqual(v.front(3), [5, 6]);
  assert.deepEqual(v.front(4), [7, 8]);
  v.send(after, [3, 4]);
  assert.deepEqual(v.front(3), [7, 8]);
  assert.deepEqual(v.front(4), [9, 10]);
});

test('a carried list offscreen keeps its old ink only until the group switches', () => {
  const v = reflow(pairs, { anchor: 3, height: 2440 });
  const after = [...pairs.slice(0, 4), ...pairs.slice(6)];
  v.send(after, [3, 4, 5, 6, 7], [4, 5, 6]);
  assert.deepEqual(v.front(6), []);
  v.pagesEl.scrollTop = 820;
  v.appliedSrcRev++;
  v.send(after, [7]);
  v.pagesEl.scrollTop = 1640;
  assert.deepEqual(v.front(5), [9, 10]);
  v.send(after, [4, 5, 6]);
  assert.deepEqual(v.front(4), [9, 10]);
  assert.deepEqual(v.front(5), [11, 12]);
});

test('a deletion before the pasted tail arrives cannot leave deleted text after a failed build', () => {
  const v = reflow(pairs, { height: 3260 });
  const inserted = Array.from({ length: 6 }, (_, i) => [17 + i, 8]);
  const pasted = [...pairs.slice(0, 8), ...inserted, ...pairs.slice(8)];
  v.send(pasted, [5, 6, 7, 8]);
  assert.equal(v.pageTopologyCount, 14);
  assert.equal(v.pageDivs.size, 8);
  Object.assign(v.canonical, { error: 'failed', errorRev: v.appliedSrcRev });
  v.appliedSrcRev++;

  // The retracted tail was never mounted. Only the edit group links
  // sheet 2's deleted paragraphs to the sheets that can switch first.
  const after = pasted.slice(5);
  const lists = sheets(after);
  lists[1].commands.push({ op: 'pending-exact', src: 'b8' });
  const patches = [1, 2, 3, 4, 12].map(n => ({ type: 'replace-page', displayList: lists[n - 1] }));
  patches.push({ type: 'remove-pages', from: 13 });
  const removed = new Set(pasted.slice(0, 5).map(([id]) => 'b' + id));
  v.stageProvisionalPatches(patches, true, lists.length, removed, 3);
  v.advance(0);
  assert.equal(v.pageTopologyCount, 12);
  assert.equal(v.provisionalRemovedPages.size, 0);
  v.advance(300);
  v.send(after, [9, 10, 11]);
  assert.deepEqual(v.front(1), [6, 7]);
  assert.deepEqual(v.front(2), []);
  v.advance(120000);
  assert.deepEqual(v.front(2), []);
  v.send(after, [2]);
  assert.deepEqual(v.front(2), [8]);
});

for (const [at, removed, added, first, neighbour] of [
  [1, 3, 5, 21, [1, 21]],
  [2, 2, 3, 17, [19, 5]],
  [2, 4, 5, 17, [19, 20]],
]) {
  test('replacement paste drops deleted rows when the adjacent sheet switches, at ' + at + ' replacing ' + removed, () => {
    const anchor = at === 1 ? 1 : 2;
    const v = reflow(pairs, { anchor });
    const inserted = Array.from({ length: added }, (_, i) => [first + i, 4]);
    const after = [...pairs.slice(0, at), ...inserted, ...pairs.slice(at + removed)];
    const edited = new Set([...pairs.slice(at, at + removed), ...inserted].map(([id]) => 'b' + id));
    v.send(after, [anchor, anchor + 1, anchor + 2, anchor + 3], [2], 'pending-exact', edited);
    assert.deepEqual(v.front(anchor === 1 ? 1 : 3), neighbour);
    assert.deepEqual(v.front(2), []);
    v.advance(anchor === 1 ? 100 : 150);
    v.send(after, anchor === 1 ? [5, 6, 7, 8, 9] : [6, 7, 8, 9]);
    v.advance(anchor === 1 ? 20 : 200);
    assert.deepEqual(v.front(2), []);
    v.send(after, [2]);
    assert.deepEqual(v.front(2), anchor === 1 ? [22, 23] : [17, 18]);
  });
}

test('a completed word edit on the receiving sheet does not preempt the next page move', () => {
  const v = reflow(pairs);
  const edited = [[1, 4, 'change'], ...pairs.slice(1)];
  v.send(edited, [1]);
  v.advance(400);
  assert.equal(v.presentationPending([...v.pageDivs].slice(0, 2)), false);
  assert.equal(v.frontRows(1)[0].text, 'change');
  v.appliedSrcRev++;
  const after = edited.slice(2);
  v.send(after, [1, 2, 3, 4, 7], [2]);
  for (let frame = 0; frame < 6; frame++) {
    v.advance(16);
    assert.deepEqual(v.front(1), [1, 2]);
    assert.deepEqual(v.front(2), [3, 4]);
  }
  v.advance(4);
  v.send(after, [2]);
  assert.deepEqual(v.front(1), [3, 4]);
  assert.deepEqual(v.front(2), [5, 6]);
});

test('a second scroll while a warm is outstanding keeps the nearest owed page first', () => {
  const v = reflow(pairs, { height: 2440 });
  const after = [...pairs.slice(2), [21, 4], [22, 4], [23, 4], [24, 4]];
  v.send(pairs.slice(2), [1, 2, 3, 4], [2, 3]);
  v.advance(100);
  v.appliedSrcRev++;
  v.send(after, [8, 9]);
  assert.deepEqual(v.front(3), [5, 6]);
  v.pagesEl.scrollTop = 820;
  const warmed = [];
  Object.assign(v, {
    window: { setTimeout: v.setTimeout, clearTimeout(t) { if (t) v.clearTimeout(t); } },
    inFlight: false, composing: false, pendingHeadWarm: null,
    fetch(url, options) {
      assert.equal(url, '/warm');
      warmed.push(JSON.parse(options.body).page);
      return Promise.resolve();
    },
  });
  vm.runInContext('let viewportWarmTimer = null, viewportWarmKey = "";\n' +
    span('function scheduleViewportWarm(', 'function flushDirectPresentationUpdates'), v);
  v.scheduleViewportWarm();
  v.advance(100);
  Object.assign(v.canonical, { error: 'failed', errorRev: v.appliedSrcRev });
  v.advance(60);
  assert.deepEqual(warmed, [3]);
  v.advance(150);
  v.pagesEl.scrollTop += 10;
  v.scheduleViewportWarm();
  v.advance(160);
  assert.deepEqual(warmed, [3]);
  v.advance(190);
  v.send(after, [3]);
  v.advance(160);
  assert.deepEqual(warmed, [3, 2]);
  v.advance(500);
  v.send(after, [2]);
  assert.deepEqual(v.front(2), [5, 6]);
  assert.deepEqual(v.front(3), [7, 8]);
  assert.equal(v.presentationPending([...v.pageDivs].slice(1, 4)), false);
  v.scheduleViewportWarm();
  v.advance(160);
  assert.deepEqual(warmed, [3, 2, 3]);
});

test('a page of the edit whose pictures the engine cannot make at once is asked for', () => {
  const v = reflow(pairs, { height: 2440 });
  const warmed = [];
  Object.assign(v, {
    window: { setTimeout: v.setTimeout, clearTimeout(t) { if (t) v.clearTimeout(t); } },
    inFlight: false, composing: false, pendingHeadWarm: null,
    fetch(url, options) { warmed.push(JSON.parse(options.body).page); return Promise.resolve(); },
  });
  v.send(pairs.map(([id, h]) => id === 3 ? [id, h, 'change'] : [id, h]), [2], [2]);
  v.pageEditGroup.set(2, 1);
  vm.runInContext('let viewportWarmTimer = null, viewportWarmKey = "", editPagesLateRev = null;\nconst EDIT_PAGES_MS = 450;\n' +
    span('function scheduleViewportWarm(', 'function flushDirectPresentationUpdates'), v);
  v.scheduleViewportWarm({ owedOnly: true });
  v.advance(160);
  assert.deepEqual(warmed, [], 'the engine has its time');
  v.advance(450);
  v.advance(160);
  assert.deepEqual(warmed, [2]);
  v.scheduleViewportWarm({ owedOnly: true });
  v.advance(160);
  v.advance(450);
  assert.deepEqual(warmed, [2], 'once per revision');
});

test('a held provisional sheet cannot locate a source line or start a click lookup', async () => {
  const v = reflow(pairs);
  const edited = pairs.map(([id, h]) => id === 3 ? [id, h, 'change'] : [id, h]);
  vm.runInContext("viewEditSrcs = new Set(['b3'])", v);
  v.send(edited, [2]);
  v.advance(400);
  const page = v.pageDivs.get(2);
  const source = { file: 'sample.tex', start: { line: 3 }, end: { line: 3 } };
  page.provisionalSnapshot.blocks = [{ id: 'b3', source }];
  const lookups = [];
  Object.assign(v, {
    sortedPages: () => [...v.pageDivs], sameSourceFile: (a, b) => a === b,
    presentedShippingPageState: () => null, usesDirectEditSurface: () => false,
    openingDirectInput: null, focusDirectOpeningInput: () => lookups.push('focus'),
    editRegionById: async id => { lookups.push(id); },
  });
  vm.runInContext(span('    const handoffLinePlace =', '    let handoffContent =') +
    '\nthis.place = handoffLinePlace;\n' +
    span('async function activateDirectEditorAtPoint(', 'let directPointer ='), v);
  const line = { sourceFile: source.file, sourceLine: 3, page: 2 };
  const target = { dataset: { edit: 'b3' }, closest(selector) {
    if (selector === '#pages > .page') return page;
    return selector.includes('[data-edit]') ? this : null;
  } };
  const click = { target, clientX: 72, clientY: 1060, preventDefault() {}, stopPropagation() {} };
  assert.equal(v.place(line)?.n, 2);
  await v.activateDirectEditorAtPoint(click);
  assert.deepEqual(lookups, ['focus', 'b3']);
  v.appliedSrcRev++;
  v.send(edited.slice(2), [1, 2, 3, 4], [2]);
  assert.equal(page.heldBody, 'provisionalDl');
  assert.equal(v.place(line), null);
  await v.activateDirectEditorAtPoint(click);
  assert.deepEqual(lookups, ['focus', 'b3']);
});

test('a deleted picture and its hit box do not qualify as body text', () => {
  const v = reflow([[1, 8], [2, 8], [3, 8], [4, 8]]);
  const page = v.pageDivs.get(2);
  const picture = pageList(2, [
    { op: 'sourcebox', src: 'b2', ink: 1, line: 0, x: 72, y: 380, w: 240, h: 12 },
    { op: 'chunk', src: 'b2', chunk: 'b2', cv: 1, x: 72, y: 378, w: 240, h: 31, sy: 0, ch: 31 },
  ]);
  page.exactListDl = picture;
  v.provisionalDisplayLists.set(2, picture);
  v.noteListContent(page, picture, 1, false);
  const after = [[1, 8], [3, 8], [4, 8]];
  v.send(after, [2, 3], [2]);
  assert.equal(page.querySelector('img.canon'), null);
  assert.ok(!page.heldBody);
  v.advance(100);
  v.send(after, [2]);
  assert.deepEqual(v.front(2), [3]);
});

for (const mode of ['opaque', 'overlay', 'canonical', 'direct']) test('switching to ' + mode + ' releases held paper', () => {
  for (const exact of [false, true]) {
    const v = reflow(pairs, { exact });
    v.send(pairs.slice(2), [1, 2, 3, 4], [2]);
    v.advance(1000); // Let the reading-line allowance on the provisional sheet expire.
    const page = v.pageDivs.get(2);
    assert.ok(page.heldBody);
    if (mode === 'direct') {
      // Open on the other sheet. Exercise session setup after editor creation.
      v.directEditor = { pageNumber: 1 };
      v.directRevisitTokens = () => [];
      vm.runInContext(span('  directEditor.revisitModelIds = [];', '  if (inputOpening) inputOpening.sessionId'), v);
      assert.deepEqual(v.front(2), []);
    } else if (mode === 'opaque') {
      vm.runInContext(span('function prepareOpaqueShell(', 'function setMode('), v);
      v.mode = 'opaque';
      v.activePaperGeometry = () => ({ width: 600, height: 800 });
      v.prepareOpaqueShell(page);
      assert.deepEqual(v.front(2), []);
    } else {
      if (mode === 'overlay') {
        v.canonicalAnchorForPage = () => ({ baseGeneration: 1, baseRev: 1 });
        v.tryApplyPendingCanonicalAnchor = () => {};
      } else v.canonicalAt(2);
      v.updateCanonState(2);
      assert.ok(page.classList.contains('is-final'));
      assert.equal(page.dataset.canonPresentedRev, mode === 'overlay' ? '1' : '2');
    }
    if (exact && (mode === 'opaque' || mode === 'direct')) assert.equal(page.querySelector('img.canon'), null);
    assert.ok(!page.heldBody);
    assert.ok(!page.provisionalDl);
    assert.equal(page.querySelector(':scope > svg'), null);
  }
});

test('scrolling away before a partial commit cannot leave duplicate or deleted ink on return', () => {
  const v = reflow(pairs, { anchor: 2 });
  const after = [...pairs.slice(0, 3), ...pairs.slice(5)];
  v.send(after, [2, 3, 4, 5], [3]);
  assert.deepEqual(v.front(3), [5, 6]);
  v.advance(100);
  v.pagesEl.scrollTop = 0;
  v.advance(80);
  v.send(after, [6]);
  v.advance(50);
  v.pagesEl.scrollTop = 820;
  assert.deepEqual(v.front(2), [3, 6]);
  assert.deepEqual(v.front(3), []);
});

for (const mode of ['direct', 'overlay', 'canon']) test('no body hold for ' + mode, () => {
  const v = reflow(pairs);
  if (mode === 'direct') v.directEditor = { pageNumber: 1 };
  if (mode === 'overlay') v.canonicalAnchorPreview = { srcRev: 2 };
  v.send([pairs[0], ...pairs.slice(3)], [1, 2], [2], mode === 'canon' ? mode : 'pending-exact');
  assert.deepEqual(v.front(2), []);
});

test('a page that owes a picture and shows another page\'s blocks loses that paper and waits for its canonical page; its own older paper stays', () => {
  const viewer = viewerOf(3);
  viewer.appliedSrcRev = 2;
  const p2 = viewer.pageDivs.get(2), p3 = viewer.pageDivs.get(3);
  // page 2 shows what the boot's first layout had there: another lesson's two-column page
  paint(p2, pageList(2, [{ op: 'chunk', src: 'b69', chunk: 'b69@p1', x: 72, y: 80, w: 450, h: 600, sy: 700, cv: 1 }]), 2);
  // page 3 shows an older version of its own list
  paint(p3, owing(3, ['b30', 'b31', 'b32']), 2);
  viewer.renderPage(owing(2, ['b109', 'b110', 'b111']));
  viewer.renderPage(owing(3, ['b30', 'b33', 'b32']));
  assert.deepEqual(p2.children.filter((c) => c.kind !== 'canon'), [], 'no svg and no chunk window of page 14 left on page 2');
  assert.equal(p2.provisionalDl, null);
  assert.ok(p2.classes().includes('awaiting-canonical'), 'page 2 waits for its canonical page, hidden');
  assert.equal(p2.style.aspectRatio, '600 / 800', 'its box keeps the paper\'s size');
  assert.equal(p2.dataset.provPending, '1', 'the list it owes is still staged');
  assert.ok(viewer.traced.includes('dropped:2'));
  assert.equal(p3.children.length, 2, 'page 3 keeps its older paper');
  assert.ok(!p3.classes().includes('awaiting-canonical'));
  assert.ok(!viewer.traced.includes('dropped:3'));
  // no canonical yet: nothing shows on page 2
  viewer.updateCanonState(2);
  assert.ok(!p2.classes().includes('is-final'));
  // the boot's canonical lands: page 2 shows it
  viewer.canonicalAt(2);
  viewer.updateCanonState(2);
  assert.ok(p2.classes().includes('is-final'));
  assert.ok(!p2.classes().includes('awaiting-canonical'));
});

const foot = (text) => ({ op: 'glyphs', src: '_hf', x: 300, y: 780, w: 20, text, fam: 'f1', size: 9 });

test('a keystroke elsewhere stages an owing page again: the canonical page that still shows its list stays on it', () => {
  const viewer = viewerOf(5);
  viewer.appliedSrcRev = 2;
  const pages = [1, 2, 3, 4, 5].map((n) => viewer.pageDivs.get(n));
  for (const page of pages) paint(page, pageList(Number(page.dataset.page)), 1);
  // boot: pages 2 and 3 owe a picture and draw a provisional folio; page 4 the header job's foot already;
  // page 5 a provisional folio
  const opening = owing(2, ['b1', 'b2', 'b3'], [folio(2)]);
  viewer.renderPage(opening);
  viewer.renderPage(owing(3, ['b4', 'b5', 'b6'], [folio(3)]));
  viewer.renderPage(owing(4, ['b7', 'b8', 'b9'], [foot('— 4 —')]));
  viewer.renderPage(owing(5, ['b10', 'b11', 'b12'], [folio(5)]));
  viewer.canonicalAt(2);
  // keystrokes on page 1 (revisions 3 to 5); the canonical page's bands come to pages 2 and 3; page 4's foot
  // changes (another folio style); page 5 gets its first foot from the header job
  viewer.appliedSrcRev = 3;
  viewer.renderPage(owing(2, ['b1', 'b2', 'b3'], bands(2).map(cmd => ({ ...cmd, hfGeneration: 2 }))));
  // page 3: revision 3 is also an edit of one of its blocks (the edit group stageProvisionalPatches gives it)
  viewer.pageEditGroup.set(3, viewer.editGroupSeq = 1);
  viewer.renderPage(owing(3, ['b4', 'b5', 'b6'], bands(3)));
  viewer.renderPage(owing(4, ['b7', 'b8', 'b9'], [foot('iv')]));
  viewer.renderPage(owing(5, ['b10', 'b11', 'b12'], [foot('— 5 —')]));
  // (the pages carried to the next revisions: stageProvisionalPatches stages their lists again)
  viewer.appliedSrcRev = 5;
  for (const n of [2, 3, 4, 5]) viewer.renderPage(viewer.provisionalStages.get(n).dl);
  for (const n of [2, 3, 4, 5]) {
    assert.equal(viewer.pageDirtyRev.get(n), 5);
    viewer.updateCanonState(n);
  }
  assert.ok(pages[1].classes().includes('is-final'), 'page 2: the revision-2 canonical page still shows its list');
  assert.equal(pages[1].dataset.canonFallback, '1', 'it is not this source\'s pixels: the embed readiness contract is told');
  assert.equal(pages[1].exactListDl, opening, 'the reader\'s place reads the displayed generation\'s list');
  assert.equal(pages[1].querySelector('img.canon').style.clipPath, '', 'late bands certified by the displayed PDF leave it intact');
  assert.ok(!pages[2].classes().includes('is-final'), 'page 3: a block of it was edited since');
  // page 4: its foot changed and is not the canonical page's band: the body stays, the old head and foot do not
  assert.ok(pages[3].classes().includes('is-final'), 'page 4: the canonical page still shows its body');
  assert.notEqual(pages[3].querySelector('img.canon').style.clipPath, '', 'page 4: not the canonical page\'s foot');
  assert.ok(pages[4].classes().includes('is-final'), 'page 5: the first foot after the provisional folio is no change');
  // a page whose list changed (a line moved) since the canonical page is not shown that page
  const moved = owing(2, ['b1', 'b2', 'b3'], bands(2));
  moved.commands[3].y = 270;
  const fresh = viewerOf(2);
  fresh.appliedSrcRev = 2;
  paint(fresh.pageDivs.get(2), pageList(2), 1);
  fresh.renderPage(owing(2, ['b1', 'b2', 'b3'], bands(2)));
  fresh.canonicalAt(2);
  fresh.appliedSrcRev = 6;
  fresh.renderPage(moved);
  fresh.updateCanonState(2);
  assert.ok(!fresh.pageDivs.get(2).classes().includes('is-final'), 'a list that changed since the canonical is not shown by it');
});

test('a sheet whose list did not change leaves canonical\'s with the others when the layouts break their pages differently', () => {
  for (const differs of [false, true]) {
    const viewer = viewerOf(2);
    const page = viewer.pageDivs.get(2);
    const list = owing(2, ['b1', 'b2', 'b3']);
    viewer.appliedSrcRev = 2;
    paint(page, list, 2);
    viewer.renderPage(list);
    viewer.canonicalAt(2);
    viewer.updateCanonState(2);
    assert.ok(page.classes().includes('is-final'));
    // an edit on page 1: page 2 is staged as it was, and committed with it
    viewer.appliedSrcRev = 3;
    viewer.committedCanonicalGeneration = { id: 2, rev: 2, epoch: viewer.documentReset.adoptedEpoch, pageCount: 2,
      residentLayoutCompatible: !differs, residentStaged: differs || undefined };
    viewer.renderPage(list);
    viewer.updateCanonState(2);
    assert.ok(page.classes().includes('is-final'), 'until its own sheet is committed');
    viewer.provisionalStages.delete(2);
    delete page.dataset.provPending;
    viewer.updateCanonState(2);
    assert.equal(page.classes().includes('is-final'), !differs);
  }
});

test('a blocked page retires its previous exact image when all its body blocks move', () => {
  const viewer = viewerOf(2);
  const page = viewer.pageDivs.get(2);
  const old = owing(2, ['old1', 'old2', 'old3'], [folio(2)]);
  viewer.appliedSrcRev = 2;
  paint(page, old, 2);
  viewer.renderPage(old);
  viewer.canonicalAt(2);
  viewer.updateCanonState(2);
  assert.ok(page.classes().includes('is-final'));

  viewer.appliedSrcRev = 6;
  viewer.renderPage(owing(2, ['new1', 'new2', 'new3'], [folio(2)]));
  viewer.updateCanonState(2);
  assert.equal(page.querySelector('img.canon'), null, 'the earlier exact image is retired');
  assert.ok(!page.classes().includes('is-final'));
  assert.equal(page.dataset.canonPresentedSrc, undefined);
  assert.equal(page.dataset.canonFallback, undefined);
  assert.ok(page.classes().includes('awaiting-canonical'));
  assert.equal(page.style.aspectRatio, '600 / 800');
  viewer.canonicalAt(6);
  viewer.updateCanonState(2);
  assert.equal(page.dataset.canonPresentedSrc, '/canonical/2.svg?c=6');
  assert.ok(page.classes().includes('is-final'));
});

const fragment = (sy) => ({
  op: 'chunk', src: 'b1', chunk: 'b1@p1', x: 72, y: 100, w: 400, h: 600, sy, ch: 600, cv: 1,
});
const fragmentPage = (sy) => pageList(2, [
  { op: 'sourcebox', src: 'b1', x: 72, y: 100, w: 400, h: 600 },
  fragment(sy),
  { op: 'pending-exact', src: 'b2', x: 72, y: 705, w: 200, h: 20 },
]);

test('only ink can corroborate a disjoint crop on the same sheet', () => {
  for (const hidden of [
    { op: 'sourcebox', ink: 1 },
    { op: 'editbox' },
    { op: 'glyphs', text: 'invisible math', math: 1 },
    { op: 'rule', h: 0 },
    { op: 'pending-exact' },
  ]) {
    const viewer = viewerOf(2);
    const page = viewer.pageDivs.get(2);
    const decorate = sy => pageList(2, [...fragmentPage(sy).commands,
      { src: 'shared', x: 72, y: 85, w: 400, h: 10, ...hidden }]);
    viewer.appliedSrcRev = 2;
    const old = decorate(0);
    paint(page, old, 2);
    viewer.renderPage(old);
    viewer.canonicalAt(2);
    viewer.updateCanonState(2);
    viewer.appliedSrcRev = 3;
    viewer.renderPage(decorate(600));
    viewer.updateCanonState(2);
    assert.deepEqual(page.children, [], hidden.op);
  }
});

test('moving or adding hit boxes does not change the ink matched by a canonical page', () => {
  const viewer = viewerOf(2);
  const page = viewer.pageDivs.get(2);
  const body = ['same-body', 'owing-picture', 'same-instructions'];
  const old = owing(2, body, bands(2));
  viewer.appliedSrcRev = 2;
  viewer.renderPage(old);
  viewer.canonicalAt(2);
  viewer.updateCanonState(2);
  viewer.appliedSrcRev = 3;
  const next = owing(2, body, [...bands(2), { op: 'editbox', src: 'new-hit', x: 10, y: 20, w: 50, h: 40 }]);
  next.commands[0].y += 40;
  viewer.renderPage(next);
  assert.ok(viewer.canonicalShowsList(page, next, 2));
});

test('a displaced image holds a relocating reading line only until the original page-swap deadline', () => {
  const viewer = viewerOf(3);
  const page = viewer.pageDivs.get(2);
  const old = fragmentPage(0);
  viewer.appliedSrcRev = 2;
  paint(page, old, 2);
  viewer.renderPage(old);
  viewer.canonicalAt(2);
  viewer.updateCanonState(2);
  const img = page.querySelector('img.canon');
  let now = 0;
  const timers = [];
  Object.assign(viewer, {
    TdomViewAnchor: {},
    captureViewAnchor: () => ({ kind: 'reading', page: 2 }),
    viewAnchorNow: () => ({ page: 3, exact: true }),
    performance: { now: () => now },
    setTimeout: (fn, ms) => timers.push({ fn, at: now + ms }),
  });
  viewer.appliedSrcRev = 3;
  viewer.renderPage(fragmentPage(600));
  assert.equal(page.querySelector('img.canon'), img, 'the line can carry the viewport to its new sheet');
  now = 900;
  viewer.appliedSrcRev = 4;
  viewer.renderPage(fragmentPage(800));
  assert.equal(page.querySelector('img.canon'), img);
  now = 1000;
  for (const { at, fn } of timers) if (at <= now) fn();
  assert.equal(page.querySelector('img.canon'), null, 'the old crop is retired if the ready swap still has not happened');
});

for (const { name, keep, clip } of [
  { name: 'head withdrawn', keep: ['f'], clip: 'inset(11.25% 0 0% 0)' },
  { name: 'foot withdrawn', keep: ['h'], clip: 'inset(0% 0 5% 0)' },
  { name: 'both withdrawn', keep: [], clip: 'inset(11.25% 0 5% 0)' },
  // This is the list the engine sends for inseparable art: no band chunks,
  // even though a separately typeset running foot can still be in the list.
  { name: 'art crossing bands withdrawn', keep: [], clip: 'inset(11.25% 0 5% 0)' },
]) {
  test(`retained exact paper masks its old furniture with ${name}`, () => {
    const viewer = viewerOf(2);
    const page = viewer.pageDivs.get(2);
    const body = ['question', 'picture', 'instructions'];
    const old = owing(2, body, bands(2));
    viewer.appliedSrcRev = 2;
    paint(page, old, 2);
    viewer.renderPage(old);
    viewer.canonicalAt(2);
    viewer.updateCanonState(2);
    const img = page.querySelector('img.canon');
    assert.equal(img.style.clipPath, '');

    viewer.appliedSrcRev = 3;
    const furniture = bands(2).filter(band => keep.includes(band.chunk.at(-1)));
    if (name.startsWith('art')) furniture.push(foot('new running foot'));
    viewer.renderPage(owing(2, body, furniture));
    viewer.updateCanonState(2);
    assert.equal(page.querySelector('img.canon'), img, 'the body stays on paper');
    assert.ok(page.classes().includes('is-final'));
    assert.equal(img.style.clipPath, clip);

    viewer.canonicalAt(3);
    viewer.updateCanonState(2);
    assert.equal(page.querySelector('img.canon').style.clipPath, '', 'current exact paper is unmasked');
  });
}

for (const exact of [false, true]) {
  test(`disjoint windows of one block retire the ${exact ? 'canonical' : 'provisional'} paper`, () => {
    const viewer = viewerOf(3);
    const page = viewer.pageDivs.get(2);
    const old = fragmentPage(0);
    viewer.appliedSrcRev = 2;
    paint(page, old, 2);
    if (exact) {
      viewer.renderPage(old);
      viewer.canonicalAt(2);
      viewer.updateCanonState(2);
      assert.ok(page.classes().includes('is-final'));
    }
    viewer.appliedSrcRev = 3;
    viewer.renderPage(fragmentPage(600));
    viewer.updateCanonState(2);
    assert.deepEqual(page.children.map(child => child.kind), []);
    assert.ok(page.classes().includes('awaiting-canonical'));
  });
}

test('a genuinely overlapping crop keeps its paper while another picture is owed', () => {
  const viewer = viewerOf(3);
  const page = viewer.pageDivs.get(2);
  const old = fragmentPage(0);
  paint(page, old, 2);
  viewer.appliedSrcRev = 3;
  viewer.renderPage(fragmentPage(500));
  assert.equal(page.provisionalDl, old);
  assert.deepEqual(page.children.map(child => child.kind), ['svg', 'chunkwin']);
});

test('a shifted exact page is retired when its complete body is now on the next sheet', () => {
  const viewer = viewerOf(3);
  const page = viewer.pageDivs.get(2);
  const old = owing(2, ['b1', 'b2', 'b3']);
  viewer.appliedSrcRev = 2;
  paint(page, old, 2);
  viewer.renderPage(old);
  viewer.canonicalAt(2);
  viewer.updateCanonState(2);
  viewer.appliedSrcRev = 3;
  viewer.provisionalDisplayLists.set(3, pageList(3, old.commands));
  viewer.renderPage(owing(2, ['b1', 'b4', 'b5']));
  viewer.updateCanonState(2);
  assert.equal(page.querySelector('img.canon'), null, 'the old body still belongs together on sheet 3');
});

test('exact paper with a picture-only body is retired when its source block changes', () => {
  const viewer = viewerOf(2);
  const page = viewer.pageDivs.get(2);
  const picture = src => pageList(2, [{ op: 'pending-exact', src, wholePage: 1 }]);
  viewer.appliedSrcRev = 2;
  viewer.renderPage(picture('old-picture'));
  viewer.canonicalAt(2);
  viewer.updateCanonState(2);
  assert.ok(page.classes().includes('is-final'));
  viewer.appliedSrcRev = 3;
  viewer.renderPage(picture('new-picture'));
  viewer.updateCanonState(2);
  assert.equal(page.querySelector('img.canon'), null);
  assert.ok(page.classes().includes('awaiting-canonical'));
});

test('an exact image mounted from the initial snapshot remembers its accepted body list', () => {
  const viewer = viewerOf(2);
  const page = viewer.pageDivs.get(2);
  viewer.appliedSrcRev = 2;
  viewer.canonicalAt(2);
  viewer.provisionalDisplayLists.set(2, owing(2, ['old1', 'old2', 'old3']));
  viewer.committedCanonicalGeneration = { id: 2, rev: 2, epoch: 1, residentLayoutCompatible: true, pageCount: 2 };
  viewer.updateCanonState(2);
  assert.ok(page.classes().includes('is-final'));

  viewer.appliedSrcRev = 3;
  viewer.renderPage(owing(2, ['new1', 'new2', 'new3']));
  viewer.updateCanonState(2);
  assert.equal(page.querySelector('img.canon'), null);
  assert.ok(page.classes().includes('awaiting-canonical'));
});

test('a head or foot band that goes, moves to the other slot or is cut again is a change of the page\'s head and foot', () => {
  const band = (page, slot, cv = 1) => ({ op: 'chunk', src: '_hf', chunk: `__hf-${page}-${slot}`,
    x: 0, y: slot === 'h' ? 0 : 760, w: 600, h: slot === 'h' ? 90 : 40, sy: 0, cv });
  // page: [furniture at the canonical's revision, furniture a keystroke elsewhere later, the canonical's head and foot shown]
  // (the body is the canonical page's in every case: it stays on the paper, round 11 fix 4)
  const cases = new Map([
    [2, [bands(2), [band(2, 'f')], false]], // two bands -> one
    [3, [bands(3), [], false]], // two bands -> none, nothing drawn in their place
    [4, [[band(4, 'h')], [band(4, 'f')], false]], // one band -> the other slot
    [5, [[band(5, 'h')], [band(5, 'h', 2)], false]], // the same slot, cut again
    [6, [[band(6, 'h')], [band(6, 'h')], true]], // (the same band: no change)
    [7, [bands(7), bands(7), true]], // (both bands: the canonical page's own head and foot)
  ]);
  const viewer = viewerOf(7);
  viewer.appliedSrcRev = 2;
  const blocks = (n) => [`b${n}1`, `b${n}2`, `b${n}3`];
  for (const [n, [then]] of cases) {
    paint(viewer.pageDivs.get(n), owing(n, blocks(n)), 1);
    viewer.renderPage(owing(n, blocks(n), then));
  }
  viewer.canonicalAt(2);
  viewer.appliedSrcRev = 3;
  for (const [n, [, now, shown]] of cases) {
    viewer.renderPage(owing(n, blocks(n), now));
    viewer.updateCanonState(n);
    const page = viewer.pageDivs.get(n);
    assert.ok(page.classes().includes('is-final'), `page ${n}: the body`);
    assert.equal(page.querySelector('img.canon').style.clipPath === '', shown, `page ${n}: head and foot`);
  }
});

test('a page kept by its body is shown a canonical generation whose hit map is in hand: the newest one, else the one it shows, else an older one', () => {
  // The booklet (round 11): the canonical of revision 5 landed with the source at 190; /dom describes only the
  // current source, so revision 5's pages could not be shown, and pages not shown before fell back to resident paper.
  const viewer = viewerOf(3);
  viewer.appliedSrcRev = 2;
  const p2 = viewer.pageDivs.get(2), p3 = viewer.pageDivs.get(3);
  paint(p2, owing(2, ['a1', 'a2', 'a3']), 1);
  paint(p3, owing(3, ['c1', 'c2', 'c3']), 1);
  // (the engine's body signature, display-list.js bodySignature: the same while the page's owed picture is drawn)
  const withBody = (list, body) => Object.assign(list, { body });
  viewer.renderPage(withBody(owing(2, ['a1', 'a2', 'a3'], bands(2)), 'body-2'));
  viewer.renderPage(withBody(owing(3, ['c1', 'c2', 'c3'], bands(3)), 'body-3'));
  // generation 1 (revision 2) lands; page 2 is shown it, its map read while it was current; page 3 is out of sight
  viewer.canonical = { id: 1, rev: 2, pageCount: 3 };
  viewer.presentedDomSnapshots.set(viewer.presentedSnapshotKey(1, 2), { srcRev: 2 });
  viewer.updateCanonState(2);
  assert.equal(p2.dataset.canonPresentedSrc, '/canonical/2.svg?c=1');
  // typing elsewhere up to revision 190; generation 2 (revision 5) lands, its map never read
  viewer.appliedSrcRev = 190;
  viewer.renderPage(viewer.provisionalStages.get(2).dl);
  viewer.renderPage(viewer.provisionalStages.get(3).dl);
  viewer.canonical = { id: 2, rev: 5, pageCount: 3 };
  viewer.updateCanonState(2);
  viewer.updateCanonState(3);
  assert.ok(p2.classes().includes('is-final'));
  assert.equal(p2.dataset.canonPresentedSrc, '/canonical/2.svg?c=1', 'page 2 keeps the generation it shows');
  assert.ok(p3.classes().includes('is-final'), 'page 3 is not left to its resident paper');
  assert.equal(p3.dataset.canonPresentedSrc, '/canonical/3.svg?c=1', 'page 3 is shown the older generation, with its map');
  assert.equal(p3.dataset.canonPresentedRev, '2');
  // the list of page 3 completes (its owed picture drawn) and is committed: the older generation stays
  const drawn = withBody(owing(3, ['c1', 'c2', 'c3'], bands(3)), 'body-3');
  drawn.commands[2] = { op: 'chunk', src: 'c2', chunk: 'c2', x: 72, y: 180, w: 400, h: 40, sy: 0, cv: 1 };
  viewer.noteListContent(p3, drawn, 190, false);
  p3.provisionalDl = drawn;
  p3.dataset.provRev = '190';
  delete p3.dataset.provPending;
  viewer.provisionalStages.delete(3);
  viewer.updateCanonState(3);
  assert.ok(p3.classes().includes('is-final'), 'committed, the body stays the exact page\'s');
  assert.equal(p3.dataset.canonPresentedSrc, '/canonical/3.svg?c=1');
  // once generation 2's map is in hand (its revision current again, or read), the newest generation is shown
  viewer.presentedDomSnapshots.set(viewer.presentedSnapshotKey(2, 5), { srcRev: 5 });
  viewer.updateCanonState(2);
  assert.equal(p2.dataset.canonPresentedSrc, '/canonical/2.svg?c=2');
});

test('a body kept whose foot is no longer the page\'s: that slot comes off the image, and the page\'s own foot shows there once committed', () => {
  const viewer = viewerOf(2);
  viewer.appliedSrcRev = 2;
  const page = viewer.pageDivs.get(2);
  const withBody = (list) => Object.assign(list, { body: 'k-body' });
  const then = withBody(owing(2, ['k1', 'k2', 'k3'], [foot('— 2 —')]));
  paint(page, owing(2, ['k1', 'k2', 'k3']), 1);
  viewer.renderPage(then);
  viewer.canonical = { id: 1, rev: 2, pageCount: 2 };
  viewer.updateCanonState(2);
  assert.ok(page.classes().includes('is-final'));
  assert.equal(page.querySelector('img.canon').style.clipPath, '');
  // a keystroke elsewhere changes the page's foot (another folio style): staged, still owing its picture
  viewer.appliedSrcRev = 3;
  const owedNow = withBody(owing(2, ['k1', 'k2', 'k3'], [foot('ii')]));
  viewer.renderPage(owedNow);
  viewer.updateCanonState(2);
  assert.ok(page.classes().includes('is-final'), 'the body stays');
  assert.notEqual(page.querySelector('img.canon').style.clipPath, '', 'the old foot is not shown');
  assert.ok(!page.classes().includes('canon-slots'), 'the paper under the image is not this list: nothing over the slot');
  // the picture comes and the list is committed: the page's own foot shows over the slot
  const drawn = withBody(owing(2, ['k1', 'k2', 'k3'], [foot('ii')]));
  drawn.commands[2] = { op: 'chunk', src: 'k2', chunk: 'k2', x: 72, y: 180, w: 400, h: 40, sy: 0, cv: 1 };
  viewer.noteListContent(page, drawn, 3, false);
  page.provisionalDl = drawn;
  page.dataset.provRev = '3';
  delete page.dataset.provPending;
  viewer.provisionalStages.delete(2);
  viewer.updateCanonState(2);
  assert.ok(page.classes().includes('is-final'));
  assert.notEqual(page.querySelector('img.canon').style.clipPath, '');
  assert.ok(page.classes().includes('canon-slots'), 'the page\'s own foot over the slot');
});

test('a mapped generation keeps its own slot provenance across newer lists and recuts', () => {
  const v = viewerOf(2), page = v.pageDivs.get(2);
  const sheet = furniture => Object.assign(owing(2, ['question', 'picture', 'instructions'], furniture), { body: 'fixed' });
  const before = sheet(bands(2));
  v.appliedSrcRev = 2;
  v.renderPage(before);
  v.presentedDomSnapshots.set(v.presentedSnapshotKey(2, 2), { srcRev: 2 });
  v.canonicalAt(2);
  v.updateCanonState(2);
  const recut = sheet(bands(2).map(cmd => ({ ...cmd, cv: 7 })));
  v.appliedSrcRev = 5;
  v.renderPage(recut);
  v.canonicalAt(4);
  v.updateCanonState(2);
  assert.equal(page.dataset.canonPresentedSrc, '/canonical/2.svg?c=2');
  assert.equal(page.exactListDl, before);
  assert.equal(page.querySelector('img.canon').style.clipPath, 'inset(11.25% 0 5% 0)');
});

test('a committed slot missing from the displayed image is drawn and leaves the other slot alone', () => {
  const v = viewerOf(2), page = v.pageDivs.get(2);
  const sheet = furniture => Object.assign(pageList(2, [
    { op: 'glyphs', src: 'body', x: 72, y: 260, w: 80, size: 10, text: 'Body' }, ...furniture,
  ]), { body: 'fixed' });
  const unchangedFoot = bands(2)[1];
  const before = sheet([unchangedFoot]);
  v.appliedSrcRev = 2;
  paint(page, before, 2);
  v.noteListContent(page, before, 2, false);
  v.presentedDomSnapshots.set(v.presentedSnapshotKey(2, 2), { srcRev: 2 });
  v.canonicalAt(2);
  v.updateCanonState(2);
  const after = sheet([bands(2)[0], unchangedFoot]);
  v.appliedSrcRev = 3;
  paint(page, after, 3);
  v.noteListContent(page, after, 3, false);
  v.pageDirtyRev.set(2, 3);
  v.updateCanonState(2);
  assert.equal(page.querySelector('img.canon').style.clipPath, '');
  assert.ok(page.classes().includes('canon-slot-h'));
  assert.ok(!page.classes().includes('canon-slot-f'));
});

test('render and exact head changes mask the older canonical head while the body waits', () => {
  const v = viewerOf(2), page = v.pageDivs.get(2);
  const [head, foot] = bands(2).map(cmd => ({ ...cmd, hfGeneration: 2 }));
  const sheet = h => Object.assign(pageList(2, [
    { op: 'glyphs', src: 'body', x: 72, y: 260, w: 80, size: 10, text: 'Body' }, h, foot,
  ]), { body: 'fixed' });
  const before = sheet(head);
  v.appliedSrcRev = 2;
  paint(page, before, 2);
  v.noteListContent(page, before, 2, false);
  v.presentedDomSnapshots.set(v.presentedSnapshotKey(2, 2), { srcRev: 2 });
  v.canonicalAt(2);
  v.updateCanonState(2);

  // Source render and PDF cuts have independent version counters.
  const rendered = sheet({ ...head, chunk: '__hfr-2-h' });
  v.appliedSrcRev = 3;
  v.noteListContent(page, rendered, 3, false);
  v.pageDirtyRev.set(2, 3);
  v.provisionalStages.set(2, { dl: rendered, sourceRev: 3 });
  const clip = () => page.querySelector('img.canon').style.clipPath;
  v.updateCanonState(2);
  assert.equal(page.listContent.furnitureRev, 3, 'the source changes even when the counters match');
  assert.equal(clip(), 'inset(11.25% 0 0% 0)', 'the old PDF head is cut before the render decodes');
  paint(page, rendered, 3);
  v.provisionalStages.delete(2);
  v.updateCanonState(2);
  assert.equal(clip(), 'inset(11.25% 0 0% 0)');
  assert.ok(page.classes().includes('canon-slot-h'));
  assert.ok(!page.classes().includes('canon-slot-f'));

  const exact = sheet({ ...head, hfGeneration: 3 });
  v.noteListContent(page, exact, 3, false);
  v.provisionalStages.set(2, { dl: exact, sourceRev: 3 });
  v.updateCanonState(2);
  assert.equal(page.provisionalDl, rendered);
  assert.equal(clip(), 'inset(11.25% 0 0% 0)');
  assert.ok(page.classes().includes('withdrawn-slot-h'), 'the rendered head is hidden while the exact cut decodes');
  paint(page, exact, 3);
  v.provisionalStages.delete(2);
  v.updateCanonState(2);
  assert.equal(page.provisionalDl, exact);
  assert.ok(page.classes().includes('canon-slot-h'), 'the exact head takes the same slot');
  assert.ok(!page.classes().includes('canon-slot-f'));
});

test('a withdrawn rendered head disappears while an unrelated body figure is pending', () => {
  const v = viewerOf(2), page = v.pageDivs.get(2);
  const [head, foot] = bands(2).map(cmd => ({ ...cmd, hfGeneration: 2 }));
  const body = { op: 'glyphs', src: 'body', x: 72, y: 260, w: 80, size: 10, text: 'Body' };
  const sheet = (...commands) => Object.assign(pageList(2, [body, ...commands, foot]), { body: 'fixed' });
  const before = sheet(head);
  v.appliedSrcRev = 2;
  paint(page, before, 2);
  v.noteListContent(page, before, 2, false);
  v.presentedDomSnapshots.set(v.presentedSnapshotKey(2, 2), { srcRev: 2 });
  v.canonicalAt(2);
  v.updateCanonState(2);

  const rendered = sheet({ ...head, chunk: '__hfr-2-h' });
  v.appliedSrcRev = 3;
  paint(page, rendered, 3);
  v.noteListContent(page, rendered, 3, false);
  v.pageDirtyRev.set(2, 3);
  v.updateCanonState(2);
  assert.ok(page.classes().includes('canon-slot-h'), 'the source render is mounted');

  v.appliedSrcRev = 4;
  v.renderPage(sheet({ op: 'pending-exact', src: 'figure' }));
  v.updateCanonState(2);
  assert.equal(page.provisionalDl, rendered, 'the resident body still waits');
  assert.ok(page.classes().includes('is-final'));
  assert.equal(page.querySelector('img.canon').style.clipPath, 'inset(11.25% 0 0% 0)', 'the PDF head is cut');
  assert.ok(!page.classes().includes('canon-slot-h'), 'the withdrawn source render is hidden');
  assert.ok(!page.classes().includes('canon-slot-f'), 'the unchanged PDF foot stays');
});


test('a withdrawn rendered head disappears from resident paper before a pending body image commits', () => {
  const v = viewerOf(2), page = v.pageDivs.get(2);
  const [head, foot] = bands(2);
  const body = { op: 'chunk', src: 'figure', chunk: 'figure', x: 72, y: 200, w: 80, h: 60, sy: 0, cv: 1 };
  const rendered = pageList(2, [body, { ...head, chunk: '__hfr-2-h' }, foot]);
  paint(page, rendered, 3);
  v.appliedSrcRev = 4;
  v.nearSight = () => false;
  const replacement = pageList(2, [{ ...body, cv: 2 }, foot]);

  v.renderPage(replacement, false, true);

  assert.equal(v.provisionalStages.get(2).deferred, true, 'the body image transaction has not committed');
  assert.equal(page.provisionalDl, rendered);
  assert.ok(page.classes().includes('withdrawn-slot-h'), 'hide the mounted head before the next body is available');
  assert.ok(!page.classes().includes('withdrawn-slot-f'), 'leave the independent foot visible');
});


for (const [name, before, after, hidden] of [
  ['exact cut withdrawn', bands(2), [bands(2)[1]], ['h']],
  ['exact cut to rendered head', bands(2), [{ ...bands(2)[0], chunk: '__hfr-2-h' }, bands(2)[1]], ['h']],
  ['rendered head to exact cut', [{ ...bands(2)[0], chunk: '__hfr-2-h' }, bands(2)[1]], bands(2), ['h']],
  ['exact cut version changes', bands(2), [{ ...bands(2)[0], cv: 2 }, bands(2)[1]], ['h']],
  ['both exact cuts withdrawn', bands(2), [], ['h', 'f']],
  ['cross-band art pair withdrawn, independent foot supplied', bands(2), [foot('New running foot')], ['h', 'f']],
  ['old footer runs withdrawn', [foot('Old foot')], [], ['f']],
]) {
  test(`blocked body applies slot changes immediately: ${name}`, () => {
    const v = viewerOf(2), page = v.pageDivs.get(2);
    const body = { op: 'chunk', src: 'figure', chunk: 'figure', x: 72, y: 200, w: 80, h: 60, sy: 0, cv: 1 };
    const rendered = pageList(2, [body, ...before]);
    v.appliedSrcRev = 3;
    paint(page, rendered, 3);
    v.appliedSrcRev = 4;
    v.renderPage(pageList(2, [body, { op: 'pending-exact', src: 'new-figure' }, ...after]));
    v.updateCanonState(2);
    assert.equal(page.provisionalDl, rendered, 'only the body waits');
    assert.deepEqual(['h', 'f'].filter(slot => page.classes().includes(`withdrawn-slot-${slot}`)), hidden);
  });
}

test('a list that does not describe a slot yet leaves what is on it', () => {
  // (the reopened book: the list after the header job's first had no head
  // or foot, and the folio went for the moment its body waited)
  const v = viewerOf(2), page = v.pageDivs.get(2);
  const body = { op: 'chunk', src: 'figure', chunk: 'figure', x: 72, y: 200, w: 80, h: 60, sy: 0, cv: 1 };
  const rendered = pageList(2, [body, ...bands(2)]);
  v.appliedSrcRev = 3;
  paint(page, rendered, 3);
  v.appliedSrcRev = 4;
  v.renderPage({ ...pageList(2, [body, { op: 'pending-exact', src: 'new-figure' }, foot('New running foot')]), hfUnknown: 'hf' });
  v.updateCanonState(2);
  assert.equal(page.provisionalDl, rendered, 'only the body waits');
  assert.deepEqual(['h', 'f'].filter(slot => page.classes().includes(`withdrawn-slot-${slot}`)), ['f'],
    'the foot it draws differs; the head it does not describe stays');
});

test('late accepted cuts identify the retained PDF slots before any resident commit', () => {
  const v = viewerOf(2), page = v.pageDivs.get(2);
  const body = owing(2, ['question', 'figure', 'instructions']);
  v.appliedSrcRev = 2;
  paint(page, body, 2);
  v.renderPage(body);
  v.canonicalAt(2);
  v.updateCanonState(2);
  v.provisionalStages.delete(2);
  const [head, foot] = bands(2).map(cmd => ({ ...cmd, hfGeneration: 2 }));
  v.provisionalDisplayLists.set(2, owing(2, ['question', 'figure', 'instructions'], [head, foot]));
  v.updateCanonState(2);
  assert.equal(page.provisionalDl, body, 'the cuts were accepted without a resident paint');
  v.appliedSrcRev = 3;
  v.renderPage(owing(2, ['question', 'figure', 'instructions'], [foot]));
  v.updateCanonState(2);
  assert.ok(page.classList.contains('is-final'));
  assert.equal(page.querySelector('img.canon').style.clipPath, 'inset(11.25% 0 0% 0)');
});

test('a mounted exact page keeps its body when its first resident commit has the same body', () => {
  const v = viewerOf(2), page = v.pageDivs.get(2);
  const before = { ...pageList(2), body: 'fixed' };
  v.appliedSrcRev = 2;
  v.provisionalDisplayLists.set(2, before);
  v.presentedDomSnapshots.set(v.presentedSnapshotKey(2, 2), { srcRev: 2 });
  v.committedCanonicalGeneration = { epoch: 1, id: 2, rev: 2, residentLayoutCompatible: true };
  v.canonicalAt(2);
  v.updateCanonState(2);
  assert.equal(page.exactListDl, before, 'the accepted layout belongs to the mounted image');
  assert.equal(page.listContent, undefined, 'no resident list was staged for this shell');

  const after = { ...before, commands: [...before.commands, foot('2')] };
  v.appliedSrcRev = 3;
  v.provisionalDisplayLists.set(2, after);
  v.noteListContent(page, after, 3, false);
  v.pageDirtyRev.set(2, 3);
  paint(page, after, 3);
  v.updateCanonState(2);

  assert.equal(page.listContent.bodyRev, 2);
  assert.ok(page.classes().includes('is-final'), 'the exact body still covers the first resident commit');
  assert.equal(page.dataset.canonPresentedSrc, '/canonical/2.svg?c=2');
});

test('footer paint changes cut only the old footer rectangle and protect overlapping body ink', () => {
  const v = viewerOf(2), page = v.pageDivs.get(2);
  const sheet = (color, x) => Object.assign(pageList(2, [
    { op: 'glyphs', src: 'body', x: 72, y: 260, w: 80, size: 10, text: 'Body' }, bands(2)[0],
    { ...foot('Same footer'), color, x, w: 42, gh: 8, gd: 2 },
  ]), { body: 'fixed', bodyOverhang: [[309, 774, 13, 7]] });
  const before = sheet('red', 300);
  v.appliedSrcRev = 2;
  paint(page, before, 2);
  v.noteListContent(page, before, 2, false);
  v.presentedDomSnapshots.set(v.presentedSnapshotKey(2, 2), { srcRev: 2 });
  v.canonicalAt(2);
  v.updateCanonState(2);
  const after = sheet('blue', 320);
  v.appliedSrcRev = 3;
  paint(page, after, 3);
  v.noteListContent(page, after, 3, false);
  v.pageDirtyRev.set(2, 3);
  v.updateCanonState(2);
  const clip = page.querySelector('img.canon').style.clipPath;
  assert.match(clip, /^polygon\(evenodd,/);
  assert.match(clip, /51\.5% 96\.75%/, 'the body-owned rectangle punches through the footer cut');
  assert.ok(page.classes().includes('canon-slot-f'));
  assert.ok(!page.classes().includes('canon-slot-h'));
});

test('Chromium composites exact and rendered furniture independently and preserves overlapping body ink', async t => {
  const requireHost = createRequire(new URL('../../TeX64-Pro/package.json', import.meta.url));
  let chromium;
  try { ({ chromium } = requireHost('playwright')); } catch { return t.skip('Playwright unavailable'); }
  let browser;
  try {
    browser = await chromium.launch({ args: ['--single-process', '--no-zygote', '--in-process-gpu'] });
  } catch (error) { return t.skip('Chromium unavailable (' + error.message.split('\n')[0] + ')'); }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 250, height: 250 } });
  const svg = (width, height, content) => 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">${content}</svg>`);
  const head = '<rect x="12" y="7" width="28" height="6" fill="#000" opacity="0.45"/>';
  const body = '<rect x="48" y="82" width="14" height="8" fill="green"/>';
  const oldFoot = '<rect x="68" y="82" width="12" height="8" fill="red"/>';
  const css = readFileSync(new URL('../web/style.css', import.meta.url), 'utf8');
  await page.setContent(`<style>${css}</style><div class="page is-final" id="sheet" data-canon-presented-rev="2"
    style="position:absolute;left:0;top:0;width:200px;height:200px;margin:0">
    <img class="canon" src="${svg(100, 100, head + body + oldFoot)}">
    <div class="chunkwin" data-src="_hf" data-hf-slot="h" style="left:0%;top:0%;width:100%;height:20%">
      <img class="chunk" src="${svg(100, 20, head)}"></div>
    <svg viewBox="0 0 100 100" style="width:100%;height:100%">
      <rect data-hf-slot="f" x="68" y="82" width="12" height="8" fill="blue"/>
    </svg>
  </div>`);
  await page.evaluate(() => Promise.all([...document.images].map(img => img.decode())));
  const crop = (x, y, width, height) => page.screenshot({ clip: { x: x * 2, y: y * 2, width: width * 2, height: height * 2 } });
  const [headBefore, bodyBefore, footBefore] = await Promise.all([crop(0, 0, 45, 20), crop(49, 83, 11, 6), crop(69, 83, 10, 6)]);
  await page.evaluate(`(() => {
    const geometry = { paperwidth: 100, paperheight: 100 };
    const openingPreview = false;
    const assets = new Map(), readyFonts = new Set(), fontLoads = new Map();
    const injectFonts = () => {}, escapeXml = String, chunkShowClip = () => '';
    const chunkImageSrc = cmd => assets.get(cmd.chunk) ?? '';
    const svgParts = ({ commands }) => ['<svg viewBox="0 0 100 100">',
      ...commands.filter(cmd => cmd.op === 'rule').map(cmd =>
        '<rect x="' + cmd.x + '" y="' + cmd.y + '" width="' + cmd.w + '" height="' + cmd.h + '" fill="' + cmd.color + '"/>'),
      '</svg>'];
    ${span('function listFamilies', 'function injectFonts')}
    ${stagingOf(span)}
    const sheet = document.getElementById('sheet');
    const head = { op: 'chunk', src: '_hf', hfSlot: 'h', chunk: '__hf-1-h', x: 0, y: 0, w: 100, h: 20, sy: 0 };
    const foot = { op: 'chunk', src: '_hf', hfSlot: 'f', chunk: '__hf-1-f', x: 0, y: 75, w: 100, h: 25, sy: 0 };
    const bodyOverhang = [[47, 81, 16, 10]];
    sheet.exactListDl = { commands: [head, foot], bodyOverhang };
    const blueFoot = { op: 'rule', hfSlot: 'f', src: '_hf', x: 68, y: 82, w: 12, h: 8, color: 'blue' };
    const apply = dl => updateOwedFurnitureClip(sheet, sheet.querySelector('img.canon'), { dl, sourceRev: 3 });
    window.setTestHead = (key, src) => {
      const h = { ...head, chunk: key, cv: src ? 1 : undefined };
      const dl = { commands: [h, blueFoot], bodyOverhang };
      if (!src) sheet.provisionalDl = dl;
      else assets.set(key, src);
      return apply(dl);
    };
    window.withdrawHead = () => apply({ commands: [blueFoot], bodyOverhang });
    window.readSheet = () => ({
      oldHead: getComputedStyle(sheet.querySelector(':scope > .chunkwin')).visibility,
      staged: [...sheet.querySelectorAll('.tdom-staged-furniture:not([hidden])')].map(el => el.dataset.hfSlot),
      bodyStillMounted: sheet.provisionalDl.commands[0].chunk === head.chunk,
    });
    const pageDivs = new Map(), provisionalStages = new Map();
    const canonical = null, pagesEl = sheet.parentNode, outerAfterEl = null;
    const usesCanonicalSurface = () => false;
    const activePaperGeometry = () => ({ width: 100, height: 100 });
    ${span('function ensureShell(n)', '/** Reconcile shells')}
    window.openOwingShell = () => {
      provisionalStages.set(2, { sourceRev: 3, dl: {
        commands: [blueFoot, { op: 'pending-exact', src: 'figure' }],
      } });
      ensureShell(2);
    };
    return setTestHead(head.chunk);
  })()`);
  assert.equal(await page.locator('.chunkwin').evaluate(el => getComputedStyle(el).opacity), '0');
  assert.deepEqual(await crop(0, 0, 45, 20), headBefore);
  assert.deepEqual(await crop(49, 83, 11, 6), bodyBefore);
  assert.notDeepEqual(await crop(69, 83, 10, 6), footBefore);
  assert.equal(await page.locator('[data-hf-slot="f"]').evaluate(el => getComputedStyle(el).visibility), 'visible');
  const blueFoot = await crop(69, 83, 10, 6);
  await t.test('a newly staged render appears over the retained PDF while its body waits', async () => {
    const renderedHead = '<rect x="40" y="7" width="20" height="6" fill="purple"/>';
    await page.evaluate(src => window.setTestHead('__hfr-1-h', src), svg(100, 20, renderedHead));
    await page.waitForFunction(() => window.readSheet().staged.includes('h'), null, { timeout: 2000 });
    assert.deepEqual(await page.evaluate(() => window.readSheet()), { oldHead: 'hidden', staged: ['h'], bodyStillMounted: true });
    assert.notDeepEqual(await crop(0, 0, 45, 20), headBefore);
    assert.deepEqual(await crop(49, 83, 11, 6), bodyBefore);
    assert.deepEqual(await crop(69, 83, 10, 6), blueFoot);
  });
  await t.test('a new exact cut replaces the staged render without committing the body', async () => {
    const exactHead = '<rect x="40" y="7" width="20" height="6" fill="orange"/>';
    const renderPixels = await crop(40, 7, 20, 6);
    await page.evaluate(src => window.setTestHead('__hf-1-h', src), svg(100, 20, exactHead));
    await page.waitForFunction(() => window.readSheet().staged.includes('h'), null, { timeout: 2000 });
    assert.notDeepEqual(await crop(40, 7, 20, 6), renderPixels);
    assert.deepEqual(await crop(69, 83, 10, 6), blueFoot);
  });
  await t.test('a withdrawn pending decode cannot remount the head', async () => {
    const newerHead = svg(100, 20, '<rect x="40" y="7" width="20" height="6" fill="red"/>');
    await page.evaluate(src => {
      window.setTestHead('__hfr-1-h', src);
      window.withdrawHead();
    }, newerHead);
    assert.deepEqual(await page.evaluate(() => window.readSheet()), { oldHead: 'hidden', staged: [], bodyStillMounted: true });
    assert.deepEqual(await crop(49, 83, 11, 6), bodyBefore);
  });
  await t.test('a previously absent head becomes visible before the body commits', async () => {
    const blank = await crop(40, 7, 20, 6);
    const restored = svg(100, 20, '<rect x="40" y="7" width="20" height="6" fill="green"/>');
    await page.evaluate(src => window.setTestHead('__hf-1-h', src), restored);
    await page.waitForFunction(() => window.readSheet().staged.includes('h'), null, { timeout: 2000 });
    assert.notDeepEqual(await crop(40, 7, 20, 6), blank);
    assert.ok((await page.evaluate(() => window.readSheet())).bodyStillMounted);
  });
  await t.test('the first slot of a new shell can paint while its first body is owed', async () => {
    await page.evaluate(() => window.openOwingShell());
    const firstSlot = page.locator('.page[data-page="2"] > .tdom-staged-furniture');
    await firstSlot.waitFor({ state: 'attached', timeout: 2000 });
    assert.equal(await firstSlot.evaluate(el => getComputedStyle(el).visibility), 'visible');
  });
});

// B1 (final release review): two-page headings article opening; the PDF of
// revision 1 is on sheet 2 while the document still opens (its list made no
// statement about the head and foot); `\section{Alpha}` on sheet 1 becomes
// Bravo. Sheet 2's head reads that mark, and its body is unchanged, so the
// same-body rule kept the old ALPHA head on screen until the next PDF.
// The sheet keeps its body: only the head and foot areas are cut off it
// (it went blank until the next PDF, up to a minute in a long chapter).
test('an edit that changes a retained sheet\'s head cuts that area off the exact page when its bands are not known, also while opening', () => {
  // (its body owes a picture: the staged list waits, the exact page is retained meanwhile)
  const sheet = (extra = {}) => Object.assign(owing(2, ['b2', 'b3', 'b4']), { body: 'page-two-body', hfUnknown: 'hf' }, extra);
  for (const stamp of [2, null]) {
    const v = viewerOf(2), page = v.pageDivs.get(2);
    v.openingPreview = true;
    v.openingEdited = false;
    v.appliedSrcRev = 1;
    v.renderPage(sheet());
    v.canonicalAt(1);
    v.updateCanonState(2);
    assert.ok(page.classes().includes('is-final'), 'the opening shows the PDF of revision 1');
    // the edit: revision 2, sheet 2's head made from another mark (the engine's stamp) or not
    v.appliedSrcRev = 2;
    v.openingEdited = true;
    v.renderPage(sheet(stamp ? { hfSince: stamp } : {}));
    v.updateCanonState(2);
    if (stamp) {
      const cut = () => page.querySelector('img.canon').style.clipPath;
      assert.match(cut(), /^inset\(\d/, 'the old head is not shown while the next PDF is on its way');
      assert.ok(page.classes().includes('is-final'), 'its body is');
      assert.ok(!v.traced.includes('dropped-canonical:2'));
      // nor by the same generation, asked again
      v.updateCanonState(2);
      assert.match(cut(), /^inset\(\d/);
      // the PDF of the edited source brings the sheet back
      v.canonicalAt(2);
      v.updateCanonState(2);
      assert.ok(page.classes().includes('is-final'));
      assert.equal(page.dataset.canonPresentedRev, '2');
      assert.equal(cut(), '', 'whole again');
    } else {
      assert.ok(page.classes().includes('is-final'), 'an edit that leaves its head and foot keeps the exact page');
      assert.equal(page.dataset.canonPresentedRev, '1');
    }
  }
});

test('an edit that changes a retained sheet\'s head withdraws only that slot when its band is known, also while opening', () => {
  const head = (text) => ({ op: 'glyphs', src: '_hf', hfSlot: 'h', x: 300, y: 40, w: 60, text, fam: 'f1', size: 9 });
  const sheet = (text, extra = {}) => Object.assign(owing(2, ['b2', 'b3', 'b4'], [head(text), foot('2')]),
    { body: 'page-two-body' }, extra);
  for (const opening of [false, true]) {
    const v = viewerOf(2), page = v.pageDivs.get(2);
    v.appliedSrcRev = 1;
    v.renderPage(sheet('1 ALPHA'));
    v.canonicalAt(1);
    v.updateCanonState(2);
    assert.ok(page.classes().includes('is-final'));
    v.openingPreview = opening;
    v.openingEdited = true;
    v.appliedSrcRev = 2;
    v.renderPage(sheet('1 BRAVO', { hfSince: 2 }));
    v.updateCanonState(2);
    assert.ok(page.classes().includes('is-final'), 'the body stays');
    assert.notEqual(page.querySelector('img.canon').style.clipPath, '', 'the old head is cut from the exact page');
  }
});

// A chapter's first page was ready a second after the reader moved to it, and
// stayed under the old chapter's paper for 10 s more: page 2 owed pictures.
test('a ready page of another chapter does not wait for the next one: what the old chapter left beside it goes', () => {
  const chapter = Array.from({ length: 6 }, (_, i) => [i + 101, 4]);
  for (const exact of [true, false]) {
    for (const length of [3, 8, 12]) { // fewer sheets than the old chapter, as many, more
      const v = reflow(pairs, { exact });
      const next = Array.from({ length: length * 2 }, (_, i) => [i + 101, 4]);
      const all = Array.from({ length }, (_, i) => i + 1);
      v.send(next, all, [2]);
      assert.deepEqual(v.front(1), [101, 102], `the first page shows, exact=${exact} length=${length}`);
      assert.deepEqual(v.front(2), [], 'no sheet of the other chapter beside it');
      v.send(next, [2]);
      assert.deepEqual(v.front(2), [103, 104]);
    }
    // neither ready: the old chapter stays, whole
    const v = reflow(pairs, { exact });
    v.send(chapter, [1, 2, 3], [1, 2]);
    assert.deepEqual([v.front(1), v.front(2)], [[1, 2], [3, 4]]);
  }
});

test('on an opening page the sheet that is ready does not wait for an empty one in sight', () => {
  const v = reflow(pairs, { anchor: 3 });
  // nothing painted yet, no canonical, and the settled layout has a sheet less than the first one
  v.canonical = null; v.committedCanonicalGeneration = null;
  for (const d of v.pageDivs.values()) {
    d.querySelector('img.canon')?.remove();
    d.exactListDl = null; delete d.dataset.canonPresentedRev;
    d.classList.remove('is-final'); d.classList.add('awaiting-canonical');
  }
  const after = pairs.slice(0, 14);
  v.stageProvisionalPatches([{ type: 'remove-pages', from: 8 }], false, null, null, 2);
  v.send(after, [1, 2, 3, 4, 5, 6, 7], [3]);
  assert.deepEqual(v.front(4), [7, 8], 'the ready sheet shows');
  assert.deepEqual(v.front(3), []);
  v.send(after, [3]);
  assert.deepEqual(v.front(3), [5, 6]);
});

// (a 19-page chapter: a late cut made 20 sheets 21 with no edit, and the page in sight was blank for 4 s)
test('a sheet laid out again under the same source keeps its ink until its new list is ready', () => {
  const v = reflow(pairs, { exact: false, anchor: 2 });
  const edited = pairs.map(([id, h]) => [id, h, 'Edited ' + id]);
  v.send(edited, [1, 2, 3, 4, 5, 6, 7, 8]); // the edit, on paper: no exact page shows it
  assert.equal(v.pageDivs.get(2).dataset.provRev, '2');
  const after = [[1, 8, 'Edited 1'], [2, 8, 'Edited 2'], ...edited.slice(2)];
  v.send(after, [1, 2, 3, 4, 5, 6, 7, 8, 9], [2, 3]);
  v.advance(5000); // (past the reading line's own allowance)
  assert.deepEqual([2, 3].map(n => v.frontRows(n).map(c => c.text)), [['Edited 3', 'Edited 4'], ['Edited 5', 'Edited 6']]);
  v.send(after, [2, 3]);
  assert.deepEqual([v.front(2), v.front(3)], [[2], [3, 4]]);
});

// A long chapter opened for the first time, typed into before its first exact
// paper: the resident count is the only one, and a late cut changes it under
// the same source (19 sheets, 20, 19 again within a second). Both sheets in
// sight went blank at 20 and came back at 19.
// `carried`: as it was then. The typed sheet fills the pane, the reader's line
// on it, and the top of the next one shows below; that one still owes a
// picture of its own, as most sheets of such a chapter do, so its stage is the
// older one and the next delivery builds it before the typed sheet.
function firstOpening(carried = false) {
  const v = reflow(pairs, { exact: false, anchor: 2, height: carried ? 900 : 1620 });
  v.canonical = { rev: 0, pageCount: 0 };
  v.committedCanonicalGeneration = null;
  const edited = pairs.map(([id, h]) => [id, h, 'Edited ' + id]);
  v.send(edited, [1, 2, 3, 4, 5, 6, 7, 8]);
  // the keystroke: sheet 2 is of the newest source, sheet 3 of the one before
  v.appliedSrcRev = 3;
  const typed = edited.map(([id, h, text]) => [id, h, id === 3 ? 'Typed 3' : text]);
  v.send(typed, carried ? [3, 2] : [2], carried ? [3] : []);
  assert.deepEqual([v.pageDivs.get(2).dataset.provRev, v.pageDivs.get(3).dataset.provRev], ['3', '2']);
  assert.deepEqual([...v.provisionalStages.keys()], carried ? [3] : []);
  v.texts = () => [2, 3].map(n => v.frontRows(n).map(c => c.text));
  v.typed = typed;
  return v;
}
const openedSpread = [['Typed 3', 'Edited 4'], ['Edited 5', 'Edited 6']];
const taller = typed => [[1, 8, 'Edited 1'], [2, 8, 'Edited 2'], ...typed.slice(2)];

for (const carried of [false, true]) {
  const when = 'before the first exact paper' + (carried ? ', the next sheet owing a picture and built first' : '');
  test(when + ': a page count that grows keeps the sheets in sight until their new lists are ready', () => {
    const v = firstOpening(carried);
    const after = taller(v.typed);
    v.send(after, [1, 2, 3, 4, 5, 6, 7, 8, 9], [2, 3]);
    assert.equal(v.pageTopologyCount, 9);
    assert.deepEqual(v.texts(), openedSpread, 'the ink in sight stays');
    assert.equal(v.presentationPending([...v.pageDivs].slice(1, 3)), true);
    v.advance(1200); // (past the reading line's own allowance)
    assert.deepEqual(v.texts(), openedSpread);
    // (kept for the swap only: not the sheet's own paper, so no place to read from or click into)
    for (const n of [2, 3]) assert.equal(v.viewAnchorList(v.pageDivs.get(n)), null);
    // one of the two is ready first: it does not stand beside the other's old lines
    v.send(after, [3]);
    assert.deepEqual(v.texts(), openedSpread, 'no sheet of the new layout beside one of the old');
    v.send(after, [2]);
    assert.deepEqual(v.texts(), [['Edited 2'], ['Typed 3', 'Edited 4']], 'both change together');
    assert.ok(!v.pageDivs.get(2).heldBody && !v.pageDivs.get(3).heldBody);
    assert.equal(v.presentationPending([...v.pageDivs].slice(1, 3)), false);
  });

  test(when + ': a page count that grows and comes back never blanks the sheets in sight', () => {
    const v = firstOpening(carried);
    const after = taller(v.typed);
    v.send(after, [1, 2, 3, 4, 5, 6, 7, 8, 9], [2, 3]);
    assert.deepEqual(v.texts(), openedSpread);
    v.advance(120);
    v.send(after, [3]);
    assert.deepEqual(v.texts(), openedSpread);
    v.advance(900);
    assert.deepEqual(v.texts(), openedSpread);
    // the count comes back, every sheet ready
    v.send(v.typed, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(v.pageDivs.size, 8);
    assert.deepEqual(v.texts(), openedSpread);
    for (const n of [2, 3]) {
      const page = v.pageDivs.get(n);
      assert.ok(!page.heldBody, 'sheet ' + n + ' is its own paper again');
      assert.equal(page.dataset.provRev, '3');
      assert.equal(v.pagePainted(n), true);
    }
    assert.equal(v.presentationPending([...v.pageDivs].slice(1, 3)), false);
  });

  test(when + ': a page count that shrinks keeps the sheets in sight until their new lists are ready', () => {
    const v = firstOpening(carried);
    const after = v.typed.map(([id, h, text]) => [id, id <= 4 ? 2 : h, text]);
    v.send(after, [1, 2, 3, 4, 5, 6, 7], [2, 3]);
    assert.equal(v.pageTopologyCount, 7);
    assert.deepEqual(v.texts(), openedSpread);
    v.advance(1200);
    assert.deepEqual(v.texts(), openedSpread);
    v.send(after, [3]);
    assert.deepEqual(v.texts(), openedSpread, 'no sheet of the new layout beside one of the old');
    v.send(after, [2]);
    assert.deepEqual(v.texts(), [['Edited 5', 'Edited 6'], ['Edited 7', 'Edited 8']]);
    assert.equal(v.pageDivs.size, 7);
  });
}

test('before the first exact paper, ink kept through a page-count change goes when its sheet can only wait for the exact page', () => {
  // the engine says only the exact page can paint the sheet: nothing is kept for a swap that is minutes away
  const waiting = firstOpening();
  const after = taller(waiting.typed);
  waiting.send(after, [1, 2, 3, 4, 5, 6, 7, 8, 9], [2, 3]);
  waiting.send(after, [2], [2], 'canon');
  assert.deepEqual(waiting.front(2), []);
  assert.ok(!waiting.pageDivs.get(2).heldBody);

  // the first exact paper lands meanwhile: the sheet is that page
  const landed = firstOpening();
  landed.send(after, [1, 2, 3, 4, 5, 6, 7, 8, 9], [2, 3]);
  landed.canonical = { id: 3, rev: 3, pageCount: 9 };
  landed.updateCanonState(2);
  const page = landed.pageDivs.get(2);
  assert.ok(page.classList.contains('is-final') && page.querySelector('img.canon'));
  assert.equal(page.dataset.canonPresentedRev, '3');
  assert.ok(!page.heldBody && !page.provisionalDl);

  // the pictures do not come: after its allowance a sheet waits empty, as one that kept nothing, and
  // the sheet that was ready beside it no longer waits for it
  const late = firstOpening();
  late.send(after, [1, 2, 3, 4, 5, 6, 7, 8, 9], [2, 3]);
  late.advance(1100);
  late.send(after, [3]);
  late.advance(1800);
  assert.deepEqual(late.texts(), openedSpread, 'within the allowance');
  late.advance(200);
  assert.deepEqual(late.texts(), [[], ['Typed 3', 'Edited 4']]);
  assert.ok(!late.pageDivs.get(2).heldBody && !late.pageDivs.get(3).heldBody);
  late.advance(120000);
  // (and a later list that still owes its picture has no old ink to bring back)
  late.send(after, [2], [2]);
  assert.deepEqual(late.front(2), []);
  late.send(after, [2]);
  assert.deepEqual(late.texts(), [['Edited 2'], ['Typed 3', 'Edited 4']]);

  // scrolled away from: the sheets that are ready take the pane, and nothing kept comes back with the reader
  const away = firstOpening();
  away.send(after, [1, 2, 3, 4, 5, 6, 7, 8, 9], [2]);
  assert.deepEqual(away.front(2), [3, 4]);
  away.pagesEl.scrollTop = 4 * 820;
  away.advance(50);
  away.send(after, [9]);
  away.pagesEl.scrollTop = 820;
  assert.deepEqual(away.front(2), []);
  assert.deepEqual(away.front(3), [3, 4]);
});

test('before the first exact paper, ink is not kept beside a sheet that already shows its lines in the new layout', () => {
  // the reader's line on sheet 4, the top of sheet 5 below it
  const v = reflow(pairs, { exact: false, anchor: 4, height: 900 });
  v.canonical = { rev: 0, pageCount: 0 };
  v.committedCanonicalGeneration = null;
  const edited = pairs.map(([id, h]) => [id, h, 'Edited ' + id]);
  v.send(edited, [1, 2, 3, 4, 5, 6, 7, 8]);
  // a late cut, ten sheets: rows 7 and 8 leave sheet 4, row 7 for sheet 5. Sheet 5 changes with its list;
  // sheet 4, the reader's line on it, is left out of that commit (keepViewAnchorLine)
  const cut = edited.map(([id, h, text]) => [id, id === 2 || id === 3 ? 8 : h, text]);
  v.send(cut, [1, 2, 3]);
  v.advance(60);
  v.send(cut, [4, 5, 6, 7, 8, 9, 10], [6, 7, 8, 9]);
  assert.deepEqual([v.front(4), v.front(5)], [[7, 8], [6, 7]]);
  assert.deepEqual([4, 5].map(n => v.pageDivs.get(n).provisionalPages), [8, 10]);
  v.advance(500);
  // a keystroke elsewhere, and sheet 4's list comes again, owing a picture now: its paper is of the count
  // before, but sheet 5, of the new count and of the revision before, shows row 7 already
  v.appliedSrcRev = 3;
  const typed = cut.map(([id, h, text]) => [id, h, id === 1 ? 'Typed 1' : text]);
  v.send(typed, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [1, 3, 4, 7]);
  v.advance(1100); // (past the reading line's own allowance)
  assert.ok(!v.pageDivs.get(4).heldBody, 'rows 7 and 8 are not kept beside row 7');
  assert.deepEqual([v.front(4), v.front(5)], [[], [6, 7]]);
  v.send(typed, [4]);
  assert.deepEqual([v.front(4), v.front(5)], [[4, 5], [6, 7]]);
});

test('before the first exact paper, lines an edit took away are not kept where the page count stays', () => {
  const v = firstOpening();
  // two rows of sheet 2 replaced by two others of the same height: eight sheets as before
  const after = v.typed.map(([id, h, text]) => id === 3 || id === 4 ? [id + 20, h, 'New ' + id] : [id, h, text]);
  v.appliedSrcRev = 4;
  v.send(after, [2], [2], 'pending-exact', new Set(['b3', 'b4', 'b23', 'b24']));
  assert.deepEqual(v.front(2), []);
  assert.deepEqual(v.front(3), [5, 6]);
});

// The same once an exact paper is in hand, its count the one the resident count is compared with. The sheet typed
// on shows resident paper of the newest source and of the page count before; the sheet beside it shows its exact
// page, or older resident paper. That neighbour went blank when the count changed: a newer sheet in sight was
// taken for one that had switched to the new layout, whichever of the two the delivery built first.
for (const exact of [true, false]) for (const carried of [false, true]) for (const grows of [true, false]) {
  test('with an exact paper, exact=' + exact + (carried ? ', the next sheet owing a picture and built first' : '') +
      ': a page count that ' + (grows ? 'grows' : 'shrinks') + ' keeps the sheet beside the one typed on', () => {
    const v = reflow(pairs, { exact, anchor: 2, height: carried ? 900 : 1620 });
    const typed = pairs.map(([id, h]) => [id, h, id === 3 ? 'Typed 3' : 'Text ' + id]);
    v.send(typed, carried ? [3, 2] : [2], carried ? [3] : []);
    const texts = () => [2, 3].map(n => v.frontRows(n).map(c => c.text));
    const spread = [['Typed 3', 'Text 4'], ['Text 5', 'Text 6']];
    assert.deepEqual(texts(), spread);
    assert.equal(v.pageDivs.get(2).dataset.provRev, '2');
    const after = grows ? [[1, 8, 'Text 1'], [2, 8, 'Text 2'], ...typed.slice(2)]
      : typed.map(([id, h, text]) => [id, id <= 4 ? 2 : h, text]);
    v.send(after, Array.from({ length: grows ? 9 : 7 }, (_, i) => i + 1), [2, 3]);
    assert.deepEqual(texts(), spread, 'the ink in sight stays');
    v.advance(1200); // (past the reading line's own allowance)
    assert.deepEqual(texts(), spread);
    v.send(after, [3]);
    assert.deepEqual(texts(), spread, 'no sheet of the new layout beside one of the old');
    v.send(after, [2]);
    assert.deepEqual(texts(), grows ? [['Text 2'], ['Typed 3', 'Text 4']] : [['Text 5', 'Text 6'], ['Text 7', 'Text 8']]);
    assert.ok(!v.pageDivs.get(2).heldBody && !v.pageDivs.get(3).heldBody);
    assert.equal(v.pageDivs.size, grows ? 9 : 7);
  });
}

test('the first exact page of a sheet that nothing covers keeps its body when its head is already out of date', () => {
  const v = viewerOf(2), page = v.pageDivs.get(2);
  Object.assign(v.geometry, { topmargin: 0, headheight: 12, headsep: 24, textheight: 600, footskip: 30 });
  v.emptyStructuredCanonicalFallback = (n, div, img) => Boolean(img) && !('prov' in div.dataset) && !div.canonRetired;
  page.classList.add('awaiting-canonical');
  v.appliedSrcRev = 3;
  v.renderPage(Object.assign(owing(2, ['b2', 'b3', 'b4']), { hfUnknown: 'hf', hfSince: 3 }));
  assert.ok(page.classes().includes('awaiting-canonical'));
  v.canonicalAt(2);
  v.updateCanonState(2);
  v.updateCanonState(2); // (the picture that landed, then the next report)
  const img = page.querySelector('img.canon');
  assert.ok(img && page.classes().includes('is-final') && !page.classes().includes('awaiting-canonical'), 'the body is on screen');
  // paper 800 high: text area 108..708, the head above 96, the foot below 723
  assert.equal(img.style.clipPath, 'inset(12% 0 9.625% 0)', 'without the old head and foot');
});
