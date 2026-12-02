// Unit tests for the Visual Fidelity Gate (pure classification — no TeX).
//
// The gate's contract: anything that could make browser glyph output differ
// from LuaLaTeX (legacy/twin fonts, unencoded glyphs, a glyph the font's cmap
// does not give, unservable font files, a rule that is not a rectangle)
// classifies DOWN to exact-preview-required; only provably-identical lines
// stay safe-glyph, math mode or not. Verification demotions are strictly
// stronger.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { _internal, noteFontOutlines, noteGlyphIndices } from '../engine/checkpoint/font-outlines.js';
import {
  classifyGalley,
  glyphRunDrawable,
  lineFidelity,
  demoteFidelity,
  fontTier,
  SAFE_GLYPH,
  EXACT_PREVIEW,
  CANONICAL_ONLY,
} from '../engine/checkpoint/fidelity.js';

const fonts = new Map([
  [1, { tier: 'native' }], // the actual TeX .otf served to the browser
  [2, { tier: 'twin' }], // legacy CM substituted by its LM twin
  [3, { tier: 'none' }], // unservable (pfb without twin, missing file)
  [4, { tier: 'native', mth: 1 }], // OpenType MATH font (unicode-math)
]);

const box = (runs, flags = {}) => ({ k: 'box', h: 10, d: 2, w: 300, runs, ...flags });
const textRun = (f, t = 'hello') => ({ f, t, x: 0, dy: 0, s: 10 });
const backend = {
  schema: 2,
  engine: 'luahbtex',
  version: 124,
  revision: 0,
  outputMode: 1,
  capture: 'resident-post-linebreak',
  emptyRuleSubtype: 3,
  format: 'lualatex',
};
const rule = (overrides = {}) => ({
  rule: true,
  rv: 2,
  rs: 0,
  rw: 6578176,
  rh: 26315,
  rd: 0,
  ri: 0,
  rl: 0,
  rr: 0,
  rdir: 'TLT',
  ra: '',
  x: 0,
  dy: 0,
  w: 100,
  h: 0.4,
  ...overrides,
});

test('plain text and a certified ordinary positive-area rule stay safe-glyph', () => {
  const g = { backend, items: [box([textRun(1)]), box([textRun(1), rule()])], floats: [] };
  const fid = classifyGalley(g, fonts);
  assert.equal(fid.level, SAFE_GLYPH);
  assert.equal(fid.exact, false);
  assert.equal(fid.exactLines, 0);
  assert.deepEqual(fid.itemFlags, [0, 0]);
});

test('a math line whose glyphs are not known to be the cmap\'s is exact-preview-required, bridge allowed', () => {
  // (the daemon's x flag is the runs' own verdict and is not read)
  const g = { items: [box([textRun(1)]), box([{ ...textRun(1, 'x'), m: 1 }], { x: 1 })], floats: [] };
  const fid = classifyGalley(g, fonts);
  assert.equal(fid.level, EXACT_PREVIEW);
  assert.equal(fid.exactLines, 1);
  assert.deepEqual(fid.itemFlags, [0, 1]); // only the math line maps to the chunk
  assert.equal(fid.noBridge, false);
  assert.equal(lineFidelity(box([textRun(1)], { x: 1 }), fonts).exact, false, 'a math node alone paints nothing');
});

const lmroman = spawnSync('kpsewhich', ['lmroman10-regular.otf'], { encoding: 'utf8' }).stdout?.trim();

test('a glyph set in math mode is drawn by the glyph layer when the font\'s cmap gives TeX\'s glyph',
  { skip: !lmroman && 'Latin Modern not installed' }, () => {
    // \mathrm{d}, a footnote mark, \url: a native text font in math mode
    noteFontOutlines('Flmr', { file: lmroman, name: 'lmroman10-regular', size: 9.96264 });
    const lmFonts = new Map([['Flmr', { tier: 'native' }]]);
    const d = { f: 'Flmr', t: 'd', x: 0, dy: 0, s: 10, m: 1 };
    assert.equal(glyphRunDrawable(d, lmFonts), false, 'TeX\'s glyph index not known yet');
    const cmapD = _internal.parseCmap(readFileSync(lmroman), 0)(100);
    noteGlyphIndices('Flmr', [100, cmapD, 101, cmapD + 999]);
    assert.equal(glyphRunDrawable(d, lmFonts), true);
    assert.equal(lineFidelity(box([d], { x: 1 }), lmFonts).exact, false);
    // a base-mode feature set another glyph under the same character (a math font's script style)
    assert.equal(glyphRunDrawable({ ...d, t: 'e' }, lmFonts), false);
    assert.equal(glyphRunDrawable({ ...d, t: 'de' }, lmFonts), false);
  });

test('unencoded glyphs (daemon xb flag) forbid even the glyph bridge', () => {
  const g = { items: [box([textRun(1)], { x: 1, xb: 1 })], floats: [] };
  const fid = classifyGalley(g, fonts);
  assert.equal(fid.level, EXACT_PREVIEW);
  assert.equal(fid.itemFlags[0] & 2, 2);
  assert.equal(fid.noBridge, true);
});

test('twin-substituted fonts demand exact preview (substitution is not exact)', () => {
  const fid = lineFidelity(box([textRun(2)]), fonts);
  assert.equal(fid.exact, true);
  assert.equal(fid.noBridge, false); // the twin may bridge the render latency
});

test('unservable fonts demand exact preview with no bridge', () => {
  const fid = lineFidelity(box([textRun(3)]), fonts);
  assert.equal(fid.exact, true);
  assert.equal(fid.noBridge, true);
});

test('OpenType MATH font glyphs are math, whatever the file format', () => {
  const fid = lineFidelity(box([textRun(4)]), fonts);
  assert.equal(fid.exact, true);
});

test('TeX math boundaries identify mixed inline math even when math uses a text font', () => {
  const mathRoman = { ...textRun(1, 'x'), x: 42, m: 1 };
  const fid = classifyGalley({
    items: [box([textRun(1, '本文'), mathRoman], { x: 1 })],
    floats: [],
  }, fonts);
  assert.equal(fid.exactLines, 1);
  assert.equal(fid.itemFlags[0] & 4, 4);
});

test('unknown font ids default DOWN: exact, no bridge', () => {
  const fid = lineFidelity(box([textRun(99)]), fonts);
  assert.equal(fid.exact, true);
  assert.equal(fid.noBridge, true);
  assert.equal(fontTier(undefined), 'none');
});

test('certified positive-area rules alone never demote a line', () => {
  const fid = lineFidelity(box([rule()]), fonts, backend);
  assert.equal(fid.exact, false);
});

test('certified empty_rule is layout-only, even with positive logical height', () => {
  const fid = lineFidelity(box([rule({ rs: 3, rw: 0, w: 0, h: 9.2 })]), fonts, backend);
  assert.deepEqual(fid, { exact: false, noBridge: false, mixedTextMath: false });
});

test('a rule paints what LuaTeX paints: nothing without area, a rectangle with; other subtypes and unknown schemas fail closed', () => {
  // tex.web §624/§633: rule_ht + rule_dp > 0 and rule_wd > 0, after the box resolved running sizes
  for (const noArea of [rule({ rw: 0, w: 0, h: 9.2 }), rule({ rh: 0, h: 0 }), rule({ rw: -1073741824, rh: 0, h: 0 }),
    rule({ rw: -196608, w: -3, h: 8 })]) {
    assert.deepEqual(lineFidelity(box([noArea]), fonts, backend), { exact: false, noBridge: false, mixedTextMath: false });
  }
  const running = lineFidelity(box([rule({ rw: -1073741824, rh: -1073741824, rd: -1073741824, w: 300, h: 12 })]), fonts, backend);
  assert.equal(running.exact, false, 'a running size, resolved by the daemon against the box, is a rectangle');
  const boxRule = lineFidelity(box([rule({ rs: 1 })]), fonts, backend);
  assert.equal(boxRule.exact, true);
  assert.equal(boxRule.noBridge, true);
  const unknown = lineFidelity(box([{ rule: true, x: 0, dy: 0, w: 100, h: 0.4 }]), fonts, backend);
  assert.equal(unknown.exact, true);
  assert.equal(unknown.noBridge, true);
});

test('pdf-literal galleys (gfx) are block-exact', () => {
  const g = { gfx: true, items: [box([textRun(1)])], floats: [] };
  const fid = classifyGalley(g, fonts);
  assert.equal(fid.level, EXACT_PREVIEW);
  assert.equal(fid.blockExact, true);
});

test('floats and footnote inserts classify independently of the body', () => {
  const g = {
    items: [
      box([textRun(1)]),
      { k: 'ins', items: [box([{ ...textRun(1, 'x'), m: 1 }], { x: 1 })] },
      { k: 'ins', items: [box([textRun(1)])] },
    ],
    floats: [
      { n: 1, items: [box([textRun(1)])] },
      { n: 2, items: [box([textRun(2)])] },
    ],
  };
  const fid = classifyGalley(g, fonts);
  assert.equal(fid.level, EXACT_PREVIEW);
  assert.equal(fid.exactLines, 0, 'body lines stay safe');
  assert.ok(fid.ins.get(0)?.exact, 'math footnote flagged');
  assert.equal(fid.ins.has(1), false, 'plain footnote untouched');
  assert.ok(fid.floats.get(2)?.exact, 'twin-font float flagged');
  assert.equal(fid.floats.has(1), false, 'plain float untouched');
});

test('gfx floats stay exact even when their glyph runs look safe', () => {
  const g = { items: [], floats: [{ n: 1, gfx: true, items: [box([textRun(1)])] }] };
  const fid = classifyGalley(g, fonts);
  assert.ok(fid.floats.get(1)?.exact);
});

test('verification demotion: exact strips glyph privileges, canonical strips everything', () => {
  const base = classifyGalley({ items: [box([textRun(1)])], floats: [] }, fonts);
  const exact = demoteFidelity(base, 'exact');
  assert.equal(exact.level, EXACT_PREVIEW);
  assert.equal(exact.blockExact, true);
  assert.equal(exact.noBridge, true);
  assert.equal(exact.canonicalOnly, false);
  const canon = demoteFidelity(base, 'canonical');
  assert.equal(canon.level, CANONICAL_ONLY);
  assert.equal(canon.canonicalOnly, true);
});
