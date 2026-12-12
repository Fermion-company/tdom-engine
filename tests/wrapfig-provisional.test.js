// A wrapfigure on the provisional paper against LuaLaTeX's own paper of the
// same source. Its block is typeset on its own (rescue-classifier.js
// OUTPUT_HIJACK_RE), and two things went wrong there:
//  - the paragraphs after it were set at the full measure: the chain went on
//    from an @state job that never ran the environment, and wrapfig's
//    wrapping is state of the package (wrapfig-state.js);
//  - the photo ended at the paragraph's last line: wrapfig sets it in the
//    first line with no depth, and the block's picture and its window were
//    cut at the block's lines (iso-result.js belowBp, display-list.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { pdfPageSvgArgs } from '../engine/checkpoint/util/svg.js';
import { buildDisplayList } from '../engine/checkpoint/display-list.js';
import { inkBounds } from '../engine/checkpoint/page-art.js';
import { exitStateVec } from '../engine/checkpoint/galley-adoption.js';
import { wrapfigStateOfVec, wrapfigStateTex } from '../engine/checkpoint/wrapfig-state.js';
import { texReady, provisionalLines, exactLines, paperDifferences, rescueDifferences, dumpLines, filler } from './helpers/paper-compare.js';

test('the wrapping stands in the exit vector between the column state and the local tail', () => {
  const counters = ['page', 'section'];
  const state = { page: 1, section: 2, 'tdom@twocolumn': 0, 'tdom@columnwidth': 22609920,
    'tdom@wflines': 9, 'tdom@wfadjlw': 9699190, 'tdom@wfadjtlm': 0, 'tdom@pd': 14418, 'tdom@nobreak': 0, 'tdom@ls': 7 };
  const vec = JSON.parse(exitStateVec({ state }, counters));
  assert.deepEqual(wrapfigStateOfVec(vec, counters), { 'tdom@wflines': 9, 'tdom@wfadjlw': 9699190, 'tdom@wfadjtlm': 0 });
  // (\prevdepth, \if@nobreak and \lastskip are still read from the end)
  assert.deepEqual(vec.slice(-3), [14418, 0, 7]);
  assert.deepEqual(wrapfigStateOfVec(vec.slice(0, -1), counters), {}, 'a vector of another layout holds no wrapping');
  // no wrapping: one in progress ends, none starts
  assert.doesNotMatch(wrapfigStateTex({}), /WF@startwrapping/);
  assert.match(wrapfigStateTex({}), /WF@finale/);
  // one: wrapfig's own start, with the lines the next paragraph is to narrow
  assert.match(wrapfigStateTex(wrapfigStateOfVec(vec, counters)), /\\gdef\\WF@wli\{8\}.*\\WF@startwrapping\\prevgraf\\z@/);
});

test('ink bounds count a bitmap a <use> draws with its whole extent when asked', () => {
  const svg = '<svg width="10pt" height="10pt" viewBox="0 0 10 10"><defs><image id="source-1" x="0" y="0" width="4" height="6"/></defs>' +
    '<use xlink:href="#source-1" x="1" y="2" transform="matrix(2, 0, 0, 3, 10, 20)"/></svg>';
  assert.deepEqual(inkBounds(svg), { x0: 12, y0: 26, x1: 12, y1: 26 }, 'as before: the point it is placed at');
  assert.deepEqual(inkBounds(svg, { images: true }), { x0: 12, y0: 26, x1: 20, y1: 44 });
});

// A picture of four lines (boxes 12 bp apart, 7 + 2 bp each) that holds 80
// bp of ink below its last box; `lis` are the lines that stand on this page,
// the picture's top `top` bp below the text area's.
function pictureWindows(lis, top) {
  const geometry = { oddsidemargin: 0, topmargin: 0, headheight: 12, headsep: 25, textwidth: 345, textheight: 550,
    paperwidth: 595, paperheight: 842, footskip: 30 };
  const chunks = new Map([['b1', { svg: '<svg/>', wBp: 1035, logicalWBp: 345, hBp: 45, xBp: -345, v: 1, forGalley: 'g1',
    belowBp: 80, boxSpanBp: [0, 45] }]]);
  const draw = lis.map((li) => ({ y: top + li * 12 + 7, u: { blockId: 'b1', li, h: 7, d: 2, ln: { boxH: 7, descent: 2,
    runs: [{ t: 'Text', x: 0, f: 1, s: 10, dy: 0, w: 20 }], gfxChunk: { blockId: 'b1', yOff: li * 12, w: 345 } } } }));
  const list = buildDisplayList({ number: 1, folio: 1, draw, evs: [] }, { geometry, chunks, hf: new Map(),
    fonts: new Map([[1, { family: 'f1' }]]), twinMetrics: null, hfSig: '', hfEntryShown: () => false,
    hfBandShown: () => false, hfProvisional: () => false });
  return list.commands.filter((c) => c.op === 'chunk').map((c) => ({ y: c.y, h: c.h, sy: c.sy }));
}
const TEXT_TOP = 72 + 12 + 25;

test('what a picture holds below its last box shows where all of its boxes stand in one window, and nowhere else', () => {
  assert.deepEqual(pictureWindows([0, 1, 2, 3], 100), [{ y: TEXT_TOP + 100, h: 45 + 80, sy: 0 }], 'the whole picture: down to its ink');
  assert.deepEqual(pictureWindows([0, 1], 500), [{ y: TEXT_TOP + 500, h: 21 + 2, sy: 0 }],
    'its first lines only (the rest on the next page): the lines, as before');
  assert.deepEqual(pictureWindows([2, 3], -24), [{ y: TEXT_TOP + 22 - 24, h: 45 - 22, sy: 22 }],
    'its last lines only: nothing of what hangs from the lines before them');
  // (a picture low on the page: down to the paper's edge)
  assert.deepEqual(pictureWindows([0, 1, 2, 3], 640), [{ y: TEXT_TOP + 640, h: 842 - (TEXT_TOP + 640), sy: 0 }]);
});

const photoReady = texReady &&
  (() => { try { return !!execFileSync('kpsewhich', ['example-image-a.png'], { encoding: 'utf8' }).trim(); } catch { return false; } })();

// `lead` sentences before the figure's paragraph: 6 leave it high on the
// page, 25 near its foot (the photo then hangs over the foot, and the
// wrapping goes on at the top of the next page)
const doc = (lead) => String.raw`\documentclass[a4paper]{article}
\usepackage{graphicx,wrapfig}
\begin{document}
PARA-A ${filler('a', lead)}

\begin{wrapfigure}{r}{0.4\textwidth}
\centering
\includegraphics[width=0.38\textwidth,height=60mm]{example-image-a.png}
\end{wrapfigure}
WRAPPAR ${filler('w', 3)} WRAPEND

NEXTPAR ${filler('n', 12)} NEXTEND

TAILPAR ${filler('t', 4)} TAILEND
\end{document}
`;
// (the figure's own paragraph is in its picture; the rest is text)
const PICTURED = ['WRAPPAR', 'WRAPEND'];
const MARKERS = ['PARA-A', 'NEXTPAR', 'NEXTEND', 'TAILPAR', 'TAILEND'];

/** The bitmaps a pdftocairo SVG draws, in its own units: pdftocairo puts
 * each in <defs> and draws it with a <use> under a matrix. */
function photosIn(svg) {
  const sizes = new Map([...svg.matchAll(/<image\b[^>]*?\bid="([^"]+)"[^>]*?\bwidth="([\d.]+)"[^>]*?\bheight="([\d.]+)"/g)]
    .map((m) => [m[1], [Number(m[2]), Number(m[3])]]));
  const out = [];
  for (const m of svg.matchAll(/<use\b[^>]*?href="#([^"]+)"[^>]*?transform="matrix\(([^)]*)\)"/g)) {
    const size = sizes.get(m[1]);
    if (!size) continue;
    const [a, , , d, e, f] = m[2].split(/[\s,]+/).map(Number);
    out.push({ x0: e, y0: f, x1: e + a * size[0], y1: f + d * size[1] });
  }
  return out;
}

/** Where LuaLaTeX's paper shows a photo, per page (bp from the paper's top left). */
function exactPhotos(dir) {
  const pdf = path.join(dir, 'main.pdf');
  const pages = execFileSync('pdfinfo', [pdf], { encoding: 'utf8' }).match(/Pages:\s+(\d+)/)[1];
  const out = [];
  for (let page = 1; page <= Number(pages); page++) {
    const svg = path.join(dir, `page-${page}.svg`);
    execFileSync('pdftocairo', pdfPageSvgArgs(page, pdf, svg));
    for (const p of photosIn(readFileSync(svg, 'utf8'))) out.push({ page, ...p });
  }
  return out;
}

/** Where the provisional paper shows a photo, per page: the part of each
 * photo of a picture its window lets through. */
function provisionalPhotos(engine) {
  const out = [];
  for (const dl of engine.getDisplayLists()) {
    for (const c of dl.commands) {
      if (c.op !== 'chunk') continue;
      const svg = engine.chunks.get(c.chunk)?.svg;
      if (!svg) continue;
      // (the picture is drawn at its window's width, from the window's top less `sy`)
      const scale = c.w / Number(/viewBox="[\d.]+ [\d.]+ ([\d.]+)/.exec(svg)[1]);
      const top = c.y - c.sy;
      for (const p of photosIn(svg)) {
        const y0 = Math.max(c.y, top + p.y0 * scale);
        const y1 = Math.min(c.y + c.h, top + p.y1 * scale);
        if (y1 > y0) out.push({ page: dl.page, x0: c.x + p.x0 * scale, y0, x1: c.x + p.x1 * scale, y1 });
      }
    }
  }
  return out;
}

async function provisionalPaper(root, name, source) {
  const engine = new CheckpointEngine({ workDir: path.join(root, name) });
  // (the provisional paper alone: no exact page replaces it)
  engine.canonical.schedule = () => {};
  try {
    await engine.open(source);
    await drain(engine, 120_000);
    return { pages: provisionalLines(engine), photos: provisionalPhotos(engine), mode: engine.mode };
  } finally {
    await engine.close();
  }
}

const show = (photos) => photos.map((p) => `p${p.page} x ${p.x0.toFixed(1)}-${p.x1.toFixed(1)} y ${p.y0.toFixed(1)}-${p.y1.toFixed(1)}`).join('; ') || 'none';

for (const [lead, where] of [[6, 'high on the page'], [25, 'near the foot of the page']]) {
  test(`a wrapfigure ${where}: the text wraps around it and its photo shows whole, as LuaLaTeX sets them`, {
    skip: !photoReady && 'needs lualatex, poppler and mwe\'s example-image-a.png',
    timeout: 300_000,
  }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-wrapfig-'));
    try {
      const source = doc(lead);
      const prov = await provisionalPaper(root, 'prov', source);
      const exactDir = path.join(root, 'exact');
      const exact = exactLines(exactDir, source, 2);
      assert.equal(prov.mode, 'structured');
      // the lines after the figure narrow beside it: every marker where
      // LuaLaTeX has it (set at the full measure, the next paragraph took
      // three lines fewer and everything after it stood that much higher)
      const diff = [...paperDifferences(prov.pages, exact, MARKERS, { dyTol: 1.5 }), ...rescueDifferences(prov.pages, exact, PICTURED)];
      assert.deepEqual(diff, [], `${diff.join('\n')}\n--- provisional\n${dumpLines(prov.pages)}\n--- LuaLaTeX\n${dumpLines(exact)}`);
      // the photo: where LuaLaTeX puts it, and all of it (it ended at the
      // paragraph's last line, 80 bp short of its bottom edge)
      const want = exactPhotos(exactDir);
      assert.equal(want.length, 1, `LuaLaTeX shows one photo: ${show(want)}`);
      const got = prov.photos;
      const same = got.length === 1 && got[0].page === want[0].page &&
        ['x0', 'y0', 'x1', 'y1'].every((k) => Math.abs(got[0][k] - want[0][k]) <= 0.5);
      assert.ok(same, `provisional ${show(got)}, LuaLaTeX ${show(want)}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
