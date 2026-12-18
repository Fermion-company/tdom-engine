// verify-layout.mjs — the referee for "pseudo PDF == real PDF".
//
// Runs the checkpoint engine headlessly on a .tex file, then compiles the
// same file with plain 2-pass lualatex and extracts exact glyph baselines
// from pdftocairo's SVG output. Compares, per page:
//   - line count (distinct baselines)
//   - each baseline's y position and line-start x
//   - real-PDF lines that fall inside an exact-render chunk window count as
//     covered (the chunk pixels ARE the PDF's pixels)
//
// Usage: node tools/verify-layout.mjs <file.tex> [--tol=0.5] [--verbose]
//
// Exit code 0 when every page matches within tolerance; 1 otherwise.

import { execFileSync, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { pdfRuns } from './pdf-lines.mjs';
import { drain } from './harness.mjs';

const execFileP = promisify(execFile);
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const args = process.argv.slice(2);
const texFile = args.find((a) => !a.startsWith('--'));
const TOL = Number((args.find((a) => a.startsWith('--tol=')) ?? '--tol=0.1').slice(6));
const VERBOSE = args.includes('--verbose');
if (!texFile) {
  console.error('usage: node tools/verify-layout.mjs <file.tex> [--tol=0.5] [--verbose]');
  process.exit(2);
}

const texPath = path.resolve(texFile);
const texSource = readFileSync(texPath, 'utf8');
const name = path.basename(texPath, '.tex');
const scratch = path.join(os.tmpdir(), `tdom-verify-${name}-${process.pid}`);
mkdirSync(scratch, { recursive: true });

// ---------------------------------------------------------------- engine

async function enginePages() {
  let pageDump = null;
  if (process.env.TDOM_DEBUG_PAGE_DUMP) {
    globalThis.__TDOM_PAGE_DUMP__ = (records) => {
      pageDump = records;
    };
  }
  const engine = new CheckpointEngine({
    workDir: path.join(scratch, 'engine'),
    docDir: path.dirname(texPath),
  });
  try {
    await engine.open(texSource);
    // The resident render pump hands cold/missing checkpoints to a separate
    // isolated queue and releases its lane immediately. Waiting for only
    // renderTask can therefore compare a pending-exact table or formula.
    // Canonical completion opens that queue's idle gate; then let every
    // renderer finish and repeat if its arrivals scheduled another pass.
    for (;;) {
      await drain(engine);
      await engine.canonical.settle();
      const tasks = [engine.bgTask, engine.renderTask, engine.hfTask, engine.isoRenderQueue];
      await Promise.allSettled(tasks);
      await drain(engine);
      const current = [engine.bgTask, engine.renderTask, engine.hfTask, engine.isoRenderQueue];
      if (tasks.every((task, index) => task === current[index]) &&
          !engine.renderPumping && !engine.renderWant.size &&
          !(engine.isoRenderPending?.size) && !engine.canonical.info().inFlight) break;
    }
    const dls = engine.getDisplayLists();
    const geo = engine.getGeometry();
    // At opening, the viewer takes an unbound footer from the engine's
    // exact page (web/app.js retainedFurnitureRects). Check those actual
    // baselines against the separate truth compile, with the same tolerance.
    // Never fill in the body, a listed footer, or a different generation.
    const exact = engine.canonical.last;
    if (exact && exact.rev === engine.srcRev && exact.id === engine.openingAuthority?.id &&
        exact.pageCount === dls.length && geo?.textheight > 0) {
      const bottom = 72 + (geo.topmargin ?? 0) + (geo.headheight ?? 0) + (geo.headsep ?? 0) + geo.textheight;
      let pages;
      for (const [i, dl] of dls.entries()) {
        const paper = exact.papers?.[i];
        if (!dl.hfUnknown?.includes('f') || dl.hfSince > exact.rev ||
            dl.commands.some(c => c.op === 'folio' || c.hfSlot === 'f') ||
            !paper || paper.rotation || !(Math.abs(paper.w - geo.paperwidth) < 0.5) ||
            !(Math.abs(paper.h - geo.paperheight) < 0.5)) continue;
        pages ??= pdfRuns(exact.pdf);
        const footer = pages[i].filter(g => g.y > bottom && g.y <= paper.h);
        dls[i] = { ...dl, exactFooter: footer };
      }
    }
    const debug = process.env.TDOM_DEBUG_BLOCKS
      ? {
          blocks: engine.blocks.map((block) => ({
            id: block.id,
            kind: block.kind,
            text: block.text.replace(/\s+/g, ' ').slice(0, 100),
            galleyH: block.galley?.h,
            galleyD: block.galley?.d,
            rescued: block.rescued,
            needsRender: block.needsRender,
            stream: (block.units ?? []).map((entry) => {
              if (entry.t === 'box') {
                return {
                  t: 'box',
                  h: entry.u.h,
                  d: entry.u.d,
                  text: (entry.u.ln?.runs ?? []).map((run) => run.t ?? '').join('').slice(0, 50),
                };
              }
              if (entry.t === 'glue') {
                return { t: 'glue', a: entry.a, st: entry.st, sto: entry.sto, sh: entry.sh };
              }
              if (entry.t === 'kern') return { t: 'kern', a: entry.a };
              if (entry.t === 'pen') return { t: 'pen', v: entry.v };
              if (entry.t === 'ins') return { t: 'ins', h: entry.h, hc: entry.hc };
              if (entry.t === 'fm') return { t: 'fm', h: entry.f.h, d: entry.f.d, p: entry.f.place };
              return { t: entry.t, v: entry.v, k: entry.k };
            }),
          })),
          pages: engine.pages.map((page) => ({
            page: page.number,
            draw: page.draw.map((entry) => ({
              y: entry.y,
              h: entry.u.h,
              d: entry.u.d,
              bid: entry.u.blockId,
              text: (entry.u.ln?.runs ?? [])
                .map((run) => run.t ?? '')
                .join('')
                .replace(/\s+/g, ' ')
                .slice(0, 80),
              chunk: entry.u.ln?.gfxChunk?.blockId,
            })),
          })),
        }
      : null;
    return { dls, geo, pageDump, debug };
  } finally {
    await engine.close();
    if (process.env.TDOM_DEBUG_PAGE_DUMP) delete globalThis.__TDOM_PAGE_DUMP__;
  }
}

// ---------------------------------------------------------------- truth

async function truthPages() {
  const dir = path.join(scratch, 'truth');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'main.tex'), texSource);
  const run = () =>
    execFileP('lualatex', ['-interaction=nonstopmode', 'main.tex'], {
      cwd: dir,
      timeout: 600_000,
      // doc-relative assets (\includegraphics, \includepdf …) resolve against
      // the ORIGINAL document directory, same as the engine's three tiers
      env: {
        ...process.env,
        TEXINPUTS: `${path.dirname(texPath)}:${process.env.TEXINPUTS || ''}`,
        LUAINPUTS: `${path.dirname(texPath)}:${process.env.LUAINPUTS || ''}`,
      },
    }).catch(() => {});
  // compile to FIXPOINT: a non-converged run prints stale toc/ref pages —
  // "the real PDF" the engine must match is the converged document
  const auxState = () => {
    let s = '';
    for (const f of ['main.aux', 'main.toc', 'main.lof', 'main.lot', 'main.out', 'main.idx']) {
      const p = path.join(dir, f);
      if (existsSync(p)) s += f + ':' + createHash('sha256').update(readFileSync(p)).digest('hex') + '\n';
    }
    return s;
  };
  let prev = null;
  for (let pass = 1; pass <= 6; pass++) {
    await run();
    const cur = auxState();
    if (pass >= 2 && cur === prev) break;
    prev = cur;
  }
  const pdf = path.join(dir, 'main.pdf');
  if (!existsSync(pdf)) throw new Error('real lualatex compile failed');
  // exact glyph-run coordinates from the content streams (bp, top-origin)
  return pdfRuns(pdf);
}

/** Cluster glyph runs into lines by baseline (quantized to 0.02bp). */
function toLines(glyphs) {
  const byY = new Map();
  for (const g of glyphs) {
    const key = Math.round(g.y * 50);
    if (!byY.has(key)) byY.set(key, []);
    byY.get(key).push(g);
  }
  const lines = [];
  for (const [key, gs] of byY) {
    lines.push({
      y: key / 50,
      x0: Math.min(...gs.map((g) => g.x)),
      x1: Math.max(...gs.map((g) => g.x)),
      n: gs.reduce((s, g) => s + (g.n ?? 1), 0),
    });
  }
  lines.sort((a, b) => a.y - b.y || a.x0 - b.x0);
  return lines;
}

/** Display list -> glyph line starts + chunk windows. */
function dlLines(dl) {
  const glyphs = [...(dl.exactFooter ?? [])];
  const chunks = [];
  for (const cmd of dl.commands) {
    // (a run drawn from its font's outlines stands where its glyphs would: display-list.js `outline`)
    if (cmd.op === 'glyphs' || cmd.op === 'outline') glyphs.push({ x: cmd.x, y: cmd.y });
    else if (cmd.op === 'folio') glyphs.push({ x: cmd.x, y: cmd.y, folio: true });
    else if (cmd.op === 'chunk') chunks.push({ x: cmd.x, y: cmd.y, w: cmd.w, h: cmd.h });
    // canonical-only bands (margin-bearing blocks): the canonical page owns
    // these pixels — same coverage semantics as an exact chunk window
    else if (cmd.op === 'canon') chunks.push({ x: cmd.x, y: cmd.y, w: cmd.w, h: cmd.h });
  }
  return { lines: toLines(glyphs), chunks };
}

function insideChunk(line, chunks, pad = 2.5) {
  return chunks.some(
    (c) =>
      line.y >= c.y - pad &&
      line.y <= c.y + c.h + pad + 3 && // baseline may dip below the window
      line.x0 >= c.x - pad &&
      line.x0 <= c.x + c.w + pad
  );
}

// ---------------------------------------------------------------- compare

function comparePage(pn, engine, truth, geo) {
  const issues = [];
  // Margin material (\marginpar / todonotes) lives OUTSIDE the text
  // column and is canonical-only by design (engine-v3 #applyFidelity):
  // the provisional layer never draws it, the canonical page supplies
  // the pixels. Real-PDF lines outside the column are therefore not a
  // divergence — exclude them before the y-matching (a margin note
  // shares its baseline with the paragraph's first line and would
  // otherwise steal its engine match).
  if (geo && truth) {
    const textL = 72 + (geo.oddsidemargin ?? 0);
    const textR = textL + (geo.textwidth ?? 1e9);
    truth = truth.filter((l) => l.x0 >= textL - 2 && l.x0 <= textR + 2);
  }
  const eLines = engine ? engine.lines.filter((l) => !l.folio) : [];
  const eFolio = engine ? engine.lines.filter((l) => l.folio) : [];
  const chunks = engine ? engine.chunks : [];
  const tAll = truth ?? [];

  const tUnmatched = [];
  const eUsed = new Set();
  let maxDy = 0;
  let maxDx = 0;
  let matched = 0;
  for (const tl of tAll) {
    let best = null;
    let bestD = Infinity;
    for (let i = 0; i < eLines.length; i++) {
      if (eUsed.has(i)) continue;
      const d = Math.abs(eLines[i].y - tl.y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    // folio candidates too (the real page number line)
    for (let i = 0; i < eFolio.length; i++) {
      const d = Math.abs(eFolio[i].y - tl.y);
      if (d < bestD) {
        bestD = d;
        best = -1 - i;
      }
    }
    if (best !== null && bestD <= TOL) {
      matched++;
      maxDy = Math.max(maxDy, bestD);
      if (best >= 0) {
        eUsed.add(best);
        const dx = Math.abs(eLines[best].x0 - tl.x0);
        if (dx > maxDx) maxDx = dx;
      }
    } else if (insideChunk(tl, chunks)) {
      matched++; // rendered by the exact tier
    } else {
      tUnmatched.push({ ...tl, nearest: bestD === Infinity ? null : bestD });
    }
  }
  const eUnmatched = eLines.filter((_, i) => !eUsed.has(i));
  // engine lines that sit under a chunk window are the instant approximation
  // behind the exact overlay — invisible, not a divergence
  const eVisible = eUnmatched.filter((l) => !insideChunk(l, chunks));

  if (!engine) issues.push(`page ${pn}: missing in engine output`);
  if (!truth) issues.push(`page ${pn}: engine produced an extra page`);
  for (const l of tUnmatched) {
    issues.push(
      `page ${pn}: PDF line y=${l.y.toFixed(2)} x=${l.x0.toFixed(2)} (${l.n} glyphs) has no ` +
        `engine line within ${TOL}bp` +
        (l.nearest != null && l.nearest < 20 ? ` (nearest dy=${l.nearest.toFixed(2)})` : '')
    );
  }
  for (const l of eVisible) {
    if (matchedNearby(l, tAll)) continue;
    issues.push(
      `page ${pn}: engine line y=${l.y.toFixed(2)} x=${l.x0.toFixed(2)} not present in PDF`
    );
  }
  return { issues, matched, total: tAll.length, maxDy, maxDx };

  function matchedNearby(l, ts) {
    return false;
  }
}

const t0 = Date.now();
let failed = false;
try {
  const [{ dls, geo, pageDump, debug }, truth] = await Promise.all([enginePages(), truthPages()]);
  console.log(
    `pages: engine=${dls.length} real=${truth.length}` +
      (dls.length !== truth.length ? '  << PAGE COUNT MISMATCH' : '')
  );
  if (dls.length !== truth.length) failed = true;
  if (pageDump) {
    const summary = pageDump.map((page, index) => ({
      page: index + 1,
      pen: page.pen,
      goal: page.goal,
      total: page.total,
      shrink: page.shrink,
      shrinkInf: page.shrinkInf,
      stretch: page.stretch,
      blank: page.blank,
      floatpage: page.floatpage,
      nodes: page.nodes?.length,
      tail: page.nodes?.slice(-8),
    }));
    console.log(`PAGE MISMATCH DUMP ${JSON.stringify(summary)}`);
  }
  const n = Math.max(dls.length, truth.length);
  let totalMatched = 0;
  let totalLines = 0;
  for (let p = 0; p < n; p++) {
    const e = dls[p] ? dlLines(dls[p]) : null;
    const t = truth[p] ? toLines(truth[p]) : null;
    const r = comparePage(p + 1, e, t, geo);
    totalMatched += r.matched;
    totalLines += r.total;
    const ok = r.issues.length === 0;
    if (!ok) failed = true;
    console.log(
      `page ${p + 1}: ${r.matched}/${r.total} lines matched, maxDy=${r.maxDy.toFixed(3)}bp ` +
        `maxDx=${r.maxDx.toFixed(3)}bp ${ok ? 'OK' : 'DIVERGED'}`
    );
    const show = VERBOSE ? r.issues : r.issues.slice(0, 8);
    for (const i of show) console.log('  ' + i);
    if (!VERBOSE && r.issues.length > 8) console.log(`  ... +${r.issues.length - 8} more`);
  }
  if (failed && debug) console.log(`LAYOUT DEBUG ${JSON.stringify(debug)}`);
  console.log(
    `total: ${totalMatched}/${totalLines} lines matched in ${((Date.now() - t0) / 1000).toFixed(1)}s — ` +
      (failed ? 'DIVERGED' : 'LAYOUT IDENTICAL (within tolerance)')
  );
} catch (err) {
  console.error('verify failed:', err.message);
  failed = true;
} finally {
  if (!args.includes('--keep')) rmSync(scratch, { recursive: true, force: true });
  else console.log('kept scratch dir:', scratch);
}
process.exit(failed ? 1 : 0);
