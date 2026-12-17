import { parentPort, workerData } from 'node:worker_threads';
import { statSync } from 'node:fs';
import { normalizeGalleyFonts } from './font-registry.js';
import { noteFontOutlines, noteGlyphIndices } from './font-outlines.js';
import { lineFidelity, runOutlinePieces } from './fidelity.js';
import { miniUnits } from './stream.js';
import { verifyParagraph, verifyChange, restoredInkFits, flowRisk, flowBottom, composePage } from './reopen-paragraph.js';

function lines(p, galley, fonts, registerFont) {
  normalizeGalleyFonts(galley, { registerFont, diagnostics: [] });
  const units = miniUnits(galley.items, 'paragraph', null);
  const rows = [];
  for (const unit of units) {
    const y = p.first + unit.yRel - units[0].yRel;
    if (p.restored && lineFidelity(unit.ln, fonts, galley.backend).exact) return null;
    const glyphs = [];
    for (const r of unit.ln.runs) {
      // LuaTeX-ja inserts zero-width struts between glyphs.
      if (r.rule && r.w === 0 && !r.t) continue;
      if (!r.t || r.rule || r.m || r.c && r.c !== '#000000') return null;
      const pieces = runOutlinePieces(r, fonts);
      const chars = [...r.t];
      if (pieces?.length !== chars.length) return null;
      for (const [k, piece] of pieces.entries()) {
        if (!piece.d || piece.rule) return null;
        glyphs.push({ text: chars[k], x: p.x + r.x + piece.x, y: y + (r.dy ?? 0) + piece.y,
          d: piece.d.trim(), font: r.f, size: r.s });
      }
    }
    if (!glyphs.length) return null;
    rows.push({y, glyphs});
  }
  return rows;
}

function prove({blocks, image, budget}) {
  const svg = Buffer.from(image, 'base64').toString('utf8');
  const fonts = new Map(), files = new Set();
  let available = budget / 2;
  const registerFont = (key, meta) => {
    if (!/\.(otf|ttf|otc|ttc)$/i.test(meta.file) || meta.vf || meta.md || meta.mth || !meta.gi) return;
    if (!files.has(meta.file)) {
      available -= statSync(meta.file).size;
      files.add(meta.file);
    }
    if (available < 0) return;
    noteFontOutlines(key, meta);
    noteGlyphIndices(key, meta.gi);
    fonts.set(key, meta);
  };
  const checked = [];
  for (const {p, results} of blocks) {
    const old = lines(p, results[0], fonts, registerFont);
    if (!old) return { reason: available < 0 ? 'budget' : 'font' };
    const after = lines(p, results[1], fonts, registerFont);
    const tail = after && old.length !== after.length ? [] : null;
    if (!verifyParagraph(p, old, svg, tail)) return { reason:'original' };
    if (p.restored) {
      if (!restoredInkFits(p, old, after)) return { reason: 'extent' };
      p.after = after.flatMap(r => r.glyphs.map(g => g.text)).join('');
    } else if (!verifyChange(p, old, after)) return { reason:'changed' };
    const reason = flowRisk(p, old, after, svg);
    if (reason) return { reason };
    const bottom = tail ? flowBottom(p, after.at(-1).y - old.at(-1).y, svg, tail) : p.bottom;
    if (bottom == null) return { reason:'tailInk' };
    checked.push({p: { ...p, bottom }, old, after});
  }
  const rows = composePage(checked);
  if (!rows) return { reason:'bounds' };
  return JSON.stringify(rows).length * 2 <= budget / 16 ? {rows} : {reason:'budget'};
}

parentPort.postMessage(prove(workerData));
