// Visual Fidelity Gate — decides what the browser GLYPH layer may draw.
//
// The safety gate (safety.js) answers a different question: "may the JS page
// builder assemble pages for this document at all?" (page mechanisms). This
// gate answers: "does drawing this line as browser SVG text look EXACTLY
// like the LuaLaTeX output?" — per line, per run, per font. Three verdicts,
// mirroring the display tiers:
//
//   safe-glyph               browser SVG <text> with the very font file TeX
//                            used reproduces the print output (positions are
//                            TeX's; only outline rasterization differs)
//   exact-preview-required   the line must be shown as a TeX-derived exact
//                            chunk (resident-checkpoint tight ship → SVG);
//                            glyphs are at best a sub-perceptual bridge
//   canonical-only           provisional rendering is not trusted at all;
//                            the block stays blank until the canonical
//                            LuaLaTeX page covers it
//
// Everything uncertain defaults DOWN to exact-preview-required. Fast but
// wrong displays are the one failure mode this layer exists to prevent.
// What decides is whether the browser can draw the glyph TeX set, not
// whether TeX set it in math mode (glyphRunDrawable): a glyph of a font
// served as it is, reached through that font's character map as TeX
// reached it. Not: legacy Type1/CM fonts, PUA/unencoded glyphs (OpenType
// math size variants, extensible pieces), a slot whose glyph TeX changed
// under it (a math font's script style), unservable font files.
//
// Inputs:
//  - per-line flags harvested by daemon.lua from TeX's own node list:
//      it.x  = 1  line contains math (math nodes / math-font glyphs) or
//                 legacy CM glyphs: read no more, the runs say the same
//      it.xb = 1  line contains glyphs the browser cannot draw at all
//                 (unencoded/PUA slots, >Unicode chars) — no glyph bridge
//  - the orchestrator's font registry: every font carries a delivery tier
//      'native'  the actual TeX font file (otf/ttf) is served to the browser
//      'twin'    legacy font substituted by its Latin Modern OpenType twin
//                (mathmap.js) — close, but a substitution: not exact
//      'none'    no browser-drawable representation exists

import { classifyResidentRun } from './run-semantics.js';
import { cmapAgrees, glyphPieces, servedByIndex } from './font-outlines.js';

export const SAFE_GLYPH = 'safe-glyph';
export const EXACT_PREVIEW = 'exact-preview-required';
export const CANONICAL_ONLY = 'canonical-only';

/**
 * Delivery tier of one registered font. `meta` is the orchestrator's font
 * record; the decision is deliberately conservative: only a real .otf/.ttf
 * file that exists on disk (checked at registration) is 'native'.
 */
export function fontTier(meta) {
  if (!meta) return 'none'; // unknown font id: never fake it
  return meta.tier ?? 'none';
}

// A glyph the browser cannot address through the font's cmap (luaotfload
// parks unencoded glyphs in the private use planes; daemon.lua line_xb).
const UNADDRESSABLE = /[\uE000-\uF8FF\u{F0000}-\u{10FFFF}]/u;

/**
 * Whether the glyph layer draws `run` as TeX printed it: its font is served
 * as it is (`native`), every character is one the font's cmap reaches, and
 * that is the glyph TeX set. A glyph set in math mode is the same glyph; its
 * place is TeX's either way. TeX's glyph index is known for the runs that
 * carry it (the exact runs, daemon.lua encode_runs); math and a math font
 * are drawn only when it is, other text as before.
 */
export function glyphRunDrawable(run, fonts) {
  if (!run?.t || run.rule) return false;
  const meta = fonts.get(run.f);
  // (a font the text matrix slants, widens, flattens or strokes is not the file)
  if (fontTier(meta) !== 'native' || UNADDRESSABLE.test(run.t) || meta?.md || meta?.sl || meta?.xt || meta?.sq) return false;
  const proven = !!(run.m || meta?.mth);
  const chars = [...run.t];
  for (let i = 0; i < chars.length; i++) {
    const slot = chars[i].codePointAt(0);
    if (Array.isArray(run.gc) && run.gc[i] !== slot) return false; // (`t` could not carry it)
    const agrees = cmapAgrees(run.f, slot);
    if (agrees === false || (agrees === null && proven)) return false;
  }
  return true;
}

/**
 * The outlines of `run`, each glyph's at its place from the run's origin
 * (font-outlines.js glyphPieces: the path pdftocairo writes for it, a
 * virtual font's characters as the glyphs and rules they are made of):
 * [{ d, x, y, set } | { rule: [x, top, w, h] }], or null when one glyph has no
 * outline here or the run does not say where its glyphs stand. `set` is the
 * glyph as text of a font the browser is given ({ family, ch, size, matrix }),
 * or null.
 */
export function runOutlinePieces(run, fonts) {
  if (!run?.t || run.rule || !(run.s > 0)) return null;
  const chars = [...run.t];
  if (chars.length > 1 && (!Array.isArray(run.gp) || run.gp.length !== chars.length)) return null;
  if (Array.isArray(run.gc) && run.gc.length !== chars.length) return null;
  if (Array.isArray(run.ge) && run.ge.length !== chars.length) return null;
  const meta = fonts.get(run.f);
  if (!meta) return null;
  // (the font's own file, as it is served: font-registry.js)
  const own = fontTier(meta) === 'native' && servedByIndex(run.f) ? meta.family : null;
  const out = [];
  for (let i = 0; i < chars.length; i++) {
    const slot = Array.isArray(run.gc) ? run.gc[i] : chars[i].codePointAt(0);
    const at = chars.length > 1 ? run.gp[i] : 0;
    const pieces = Number.isSafeInteger(slot) && Number.isFinite(at)
      ? glyphPieces(run.f, run.s, slot, null, Array.isArray(run.ge) ? run.ge[i] : 0) : null;
    if (!pieces) return null;
    for (const piece of pieces) {
      out.push(piece.rule ? { rule: [piece.rule[0] + at, piece.rule[1], piece.rule[2], piece.rule[3]] }
        : { d: piece.d, x: piece.x + at, y: piece.y, set: asServed(piece.set, own) });
    }
  }
  return out;
}

const asServed = (set, own) => (!set || set.family ? set : own ? { ...set, family: own } : null);

/** Fidelity of one galley line (a harvested box item). */
export function lineFidelity(item, fonts, backend = null) {
  // daemon-side verdict: unencoded glyphs (its math verdict, `x`, is the
  // runs' own, and each run is judged below)
  let exact = !!item.xb;
  let noBridge = !!item.xb;
  let nativeText = false;
  let math = false;
  for (const run of item?.runs ?? []) {
    if (!run?.rule) continue;
    // A rule paints nothing or the rectangle of its size, as LuaTeX's
    // backend does (run-semantics.js), and the browser draws that rectangle.
    // Other subtypes and unknown run/profile schemas fail closed.
    if (classifyResidentRun(run, backend).tag === 'Reject') {
      exact = true;
      noBridge = true;
    }
  }
  scanRuns(item.runs, fonts, (tier, meta, run) => {
    // drawn by the glyph layer, or from the outlines of the font TeX used
    const drawable = glyphRunDrawable(run, fonts) || !!runOutlinePieces(run, fonts);
    if (!drawable) exact = true; // no outline here, and not the cmap's glyph
    if (!drawable && tier === 'none') noBridge = true; // nothing presentable to bridge with
    if (!drawable && (run?.m || meta?.mth)) {
      math = true;
    } else if (tier === 'native') {
      nativeText = true;
    }
  });
  return { exact, noBridge, mixedTextMath: nativeText && math };
}

function scanRuns(runs, fonts, visit) {
  for (const r of runs ?? []) {
    if (r.rule || !r.t) continue; // rules are exact by construction
    const meta = fonts.get(r.f);
    visit(fontTier(meta), meta, r);
  }
}

/**
 * Classify a whole galley for the glyph layer. Returns a summary the page
 * stream builder consumes:
 *   level        gate verdict for the block as a whole
 *   exact        any part of the block needs an exact preview chunk
 *   itemFlags    per top-level item (index-aligned): bit1 = exact line,
 *                bit2 = no glyph bridge, bit4 = native text mixed with math
 *   floats       float n -> {exact, noBridge}
 *   ins          ins ordinal (k-th footnote item) -> {exact, noBridge}
 *   lines/exactLines  counts for the inspector
 *
 * The galley is NOT annotated in place: galley hashes must stay a pure
 * function of TeX's output, so fidelity flags live in this parallel
 * structure.
 */
export function classifyGalley(galley, fonts) {
  const items = galley?.items ?? [];
  const itemFlags = new Array(items.length).fill(0);
  let lines = 0;
  let exactLines = 0;
  let noBridge = false;
  const ins = new Map();
  let insOrdinal = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.k === 'box') {
      lines++;
      const f = lineFidelity(it, fonts, galley?.backend);
      if (f.exact) {
        exactLines++;
        itemFlags[i] |= 1;
      }
      if (f.noBridge) {
        noBridge = true;
        itemFlags[i] |= 2;
      }
      if (f.mixedTextMath) itemFlags[i] |= 4;
    } else if (it.k === 'ins') {
      const f = subFidelity(it.items, fonts, galley?.backend);
      if (f.exact || f.noBridge) ins.set(insOrdinal, f);
      insOrdinal++;
    }
  }
  const floats = new Map();
  for (const fl of galley?.floats ?? []) {
    const f = subFidelity(fl.items, fonts, galley?.backend);
    if (fl.gfx) f.exact = true;
    if (f.exact || f.noBridge) floats.set(fl.n, f);
  }
  const exact =
    !!galley?.gfx || exactLines > 0 || ins.size > 0 || floats.size > 0;
  return {
    level: exact ? EXACT_PREVIEW : SAFE_GLYPH,
    exact,
    blockExact: !!galley?.gfx, // whole block must map into one chunk
    canonicalOnly: false,
    noBridge,
    itemFlags,
    floats,
    ins,
    lines,
    exactLines,
  };
}

/** Aggregate fidelity of a mini-galley (float body, footnote text). */
function subFidelity(items, fonts, backend = null) {
  let exact = false;
  let noBridge = false;
  for (const it of items ?? []) {
    if (it.k !== 'box') continue;
    const f = lineFidelity(it, fonts, backend);
    exact ||= f.exact;
    noBridge ||= f.noBridge;
  }
  return { exact, noBridge };
}

/**
 * Verification demotion (sticky until the block's source changes): a region
 * whose glyph rendering was caught diverging from the canonical output loses
 * glyph privileges; one whose EXACT pixels were caught misplaced loses
 * provisional rendering entirely.
 */
export function demoteFidelity(fid, level) {
  const base = fid ?? classifyGalley(null, new Map());
  if (level === 'canonical') {
    return {
      ...base,
      level: CANONICAL_ONLY,
      exact: true,
      blockExact: true,
      canonicalOnly: true,
      noBridge: true,
    };
  }
  return {
    ...base,
    level: EXACT_PREVIEW,
    exact: true,
    blockExact: true,
    noBridge: true,
  };
}
