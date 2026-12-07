// The provisional paper of a source against LuaLaTeX's own PDF of the same
// source: which page each marker word is on and how far down (bp from the
// top of the paper). Used by the tests that pin the page builder to LaTeX's
// float and page rules (tests/float-placement.test.js and its neighbours).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CheckpointEngine } from '../../engine/checkpoint/engine-v3.js';
import { drain } from '../../tools/harness.mjs';

export const texReady = spawnSync('lualatex', ['--version']).status === 0 &&
  spawnSync('pdftotext', ['-v']).status === 0;

/** The provisional pages as text lines: glyph commands grouped by baseline
 * (running heads and feet left out), plus the outline/rule/chunk commands. */
export function provisionalLines(engine) {
  return engine.getDisplayLists().map((dl) => {
    const rows = new Map();
    const other = [];
    for (const c of dl.commands) {
      if ((c.op === 'glyphs' || c.op === 'outline') && c.src !== '_hf') {
        const text = c.op === 'glyphs' ? c.text : c.text ?? '';
        if (!text) continue;
        const y = Math.round(c.y);
        if (!rows.has(y)) rows.set(y, []);
        rows.get(y).push({ x: c.x, text });
      } else if (c.op !== 'glyphs' && c.op !== 'outline') {
        other.push({ op: c.op, y: c.y, h: c.h, w: c.w, src: c.src, chunk: c.chunk });
      }
    }
    const lines = [...rows.entries()].sort((a, b) => a[0] - b[0])
      .map(([y, cs]) => ({ y, text: cs.sort((a, b) => a.x - b.x).map((c) => c.text).join(' ') }));
    return { page: dl.page, lines, other };
  });
}

/** LuaLaTeX's pages of `source` (three runs), as text lines with the line's
 * bottom edge (pdftotext -bbox-layout yMax). */
export function exactLines(dir, source, passes = 3) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'main.tex'), source);
  for (let i = 0; i < passes; i++) {
    spawnSync('lualatex', ['-interaction=nonstopmode', 'main.tex'], { cwd: dir, encoding: 'utf8' });
  }
  const pdf = path.join(dir, 'main.pdf');
  if (!existsSync(pdf)) throw new Error('lualatex made no PDF');
  spawnSync('pdftotext', ['-bbox-layout', 'main.pdf', 'bbox.html'], { cwd: dir });
  const html = readFileSync(path.join(dir, 'bbox.html'), 'utf8');
  const pages = [];
  for (const pg of html.split('<page ').slice(1)) {
    const lines = [];
    for (const ln of pg.split('<line ').slice(1)) {
      const y = Number(/yMax="([\d.]+)"/.exec(ln)[1]);
      const words = [...ln.matchAll(/<word [^>]*>([^<]*)<\/word>/g)].map((m) => m[1]
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
      lines.push({ y: Math.round(y), text: words.join(' ') });
    }
    lines.sort((a, b) => a.y - b.y);
    pages.push({ page: pages.length + 1, lines });
  }
  return pages;
}

const squash = (s) => s.replace(/\s+/g, '');

/** Where each marker is: [{ page, y }] in reading order. */
export function markerHits(pages, marker) {
  const hits = [];
  for (const p of pages) {
    for (const l of p.lines) {
      const t = squash(l.text);
      let at = t.indexOf(marker);
      while (at >= 0) {
        hits.push({ page: p.page, y: l.y });
        at = t.indexOf(marker, at + marker.length);
      }
    }
  }
  return hits;
}

/**
 * The differences between the provisional and the exact paper for the
 * markers: page count, and per marker the number of hits, their pages and
 * their heights (provisional baselines sit about 3 bp above pdftotext's
 * line bottoms, hence `yOff`). An empty list means they agree.
 */
export function paperDifferences(provisional, exact, markers, { dyTol = 6, yOff = 3 } = {}) {
  const out = [];
  if (provisional.length !== exact.length) out.push(`pages: provisional ${provisional.length}, LuaLaTeX ${exact.length}`);
  for (const m of markers) {
    const a = markerHits(provisional, m);
    const b = markerHits(exact, m);
    const show = (hits) => hits.map((h) => `p${h.page}@${h.y}`).join(',') || 'absent';
    if (a.length !== b.length) {
      out.push(`${m}: provisional ${show(a)}, LuaLaTeX ${show(b)}`);
      continue;
    }
    for (let i = 0; i < a.length; i++) {
      if (a[i].page !== b[i].page || Math.abs(a[i].y + yOff - b[i].y) > dyTol) {
        out.push(`${m}: provisional ${show(a)}, LuaLaTeX ${show(b)}`);
        break;
      }
    }
  }
  return out;
}

/**
 * For words the provisional paper shows as a picture (a float drawn from its
 * exact render: a chunk command `<block>#<n>`): each marker's line on
 * LuaLaTeX's paper lies inside such a picture on the same page.
 */
export function pictureDifferences(provisional, exact, markers) {
  const out = [];
  for (const m of markers) {
    const hits = markerHits(exact, m);
    for (const hit of hits) {
      const page = provisional.find((p) => p.page === hit.page);
      const covered = page?.other.some((c) => c.op === 'chunk' && /#\d+$/.test(c.chunk ?? '') &&
        hit.y >= c.y - 3 && hit.y <= c.y + c.h + 6);
      if (!covered) out.push(`${m}: LuaLaTeX p${hit.page}@${hit.y}, no float picture there`);
    }
    if (!hits.length) out.push(`${m}: not on LuaLaTeX's paper`);
  }
  return out;
}

/** The words `markers` of LuaLaTeX's paper that the provisional page leaves
 * to it: a canonical-only band (`canon`, display-list.js) covers each, so
 * that page waits for the exact paper. Returns the differences. */
export function waitDifferences(provisional, exact, markers) {
  const out = [];
  for (const m of markers) {
    const hits = markerHits(exact, m);
    for (const hit of hits) {
      const page = provisional.find((p) => p.page === hit.page);
      const covered = page?.other.some((c) => c.op === 'canon' && hit.y >= c.y - 3 && hit.y <= c.y + c.h + 6);
      if (!covered) out.push(`${m}: LuaLaTeX p${hit.page}@${hit.y}, the provisional page does not wait for it`);
    }
    if (!hits.length) out.push(`${m}: not on LuaLaTeX's paper`);
    if (markerHits(provisional, m).length) out.push(`${m}: drawn on the provisional paper`);
  }
  return out;
}

/** For words a block shows in its exact picture (a rescued block: a chunk
 * command of any key): each marker's line on LuaLaTeX's paper lies inside a
 * picture on the same page, and the provisional paper draws no glyphs of it.
 * Returns the differences. */
export function rescueDifferences(provisional, exact, markers) {
  const out = [];
  for (const m of markers) {
    const hits = markerHits(exact, m);
    for (const hit of hits) {
      const page = provisional.find((p) => p.page === hit.page);
      const covered = page?.other.some((c) => c.op === 'chunk' && hit.y >= c.y - 3 && hit.y <= c.y + c.h + 6);
      if (!covered) out.push(`${m}: LuaLaTeX p${hit.page}@${hit.y}, no picture there`);
    }
    if (!hits.length) out.push(`${m}: not on LuaLaTeX's paper`);
    if (markerHits(provisional, m).length) out.push(`${m}: drawn as glyphs on the provisional paper`);
  }
  return out;
}

/** The provisional lines' text in page order, for an assertion message. */
export function dumpLines(pages, max = 60) {
  const s = [];
  for (const p of pages) {
    s.push(`--- page ${p.page}`);
    for (const l of p.lines.slice(0, max)) s.push(`  ${String(l.y).padStart(4)}  ${l.text.slice(0, 90)}`);
  }
  return s.join('\n');
}

/** The \filler of the float reproductions: `n` numbered sentences tagged `tag`. */
export const filler = (tag, n) => Array.from({ length: n }, (_, i) =>
  `${tag}${i + 1} The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes.`).join(' ');

/** Opens `source` in an engine of its own, lets it settle and returns its
 * provisional pages (provisionalLines) and mode. */
export async function provisionalPaper(root, name, source) {
  const engine = new CheckpointEngine({ workDir: path.join(root, name) });
  // (the provisional paper alone, as the issues measured it)
  engine.canonical.schedule = () => {};
  try {
    await engine.open(source);
    await drain(engine, 120_000);
    const g = engine.geometry ?? {};
    // (the text area, from the top of the paper: display-list.js)
    const top = 72 + (g.topmargin ?? 0) + (g.headheight ?? 0) + (g.headsep ?? 0);
    return { pages: provisionalLines(engine), mode: engine.mode, textTop: top, textBottom: top + (g.textheight ?? 0) };
  } finally {
    await engine.close();
  }
}
