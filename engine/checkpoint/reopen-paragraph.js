import { printedRows } from '../reopen-preview.js';

const bp = 1 / 65781.76;
const near = (a, b) => Math.abs(a - b) <= 0.49;
const compact = s => s.replace(/\s/g, '');
const reference = /\\ref\{([A-Za-z0-9:._-]+)\}/g;
const plain = s => !/[\\{}$%&#^_~\x00-\x1f]/.test(s.replace(reference, ''));

// Only literal text and proven, numeric Build references can enter a
// speculative job. Reference values are data, never TeX from the PDF.
function recover(line, printed) {
  const refs = new Map();
  let i = 0, j = 0;
  for (const m of line.matchAll(reference)) {
    const part = compact(line.slice(i, m.index));
    if (!printed.startsWith(part, j)) return null;
    j += part.length;
    const number = /^\d+(?:\.\d+)*/.exec(printed.slice(j))?.[0];
    if (!number || (refs.has(m[1]) && refs.get(m[1]) !== number)) return null;
    refs.set(m[1], number);
    j += number.length;
    i = m.index + m[0].length;
  }
  return compact(line.slice(i)) === printed.slice(j) ? refs : null;
}

// Keep the original line endings for TeX. A new physical line can be a
// word boundary or a suppressed space depending on the preamble.
export function paragraphEdits(edits, index, page, budget) {
  const result = [];
  let remaining = Math.floor(budget / 32);
  for (let j = 0; j < edits.length;) {
    const edit = edits[j], book = edit.before;
    let first = edit.number, last = first, offset = edit.offset, end = offset + edit.line.length;
    const boundary = s => !s.trim() || /^\\(?:begin|end)\{document\}\s*$/.test(s);
    while (offset > 0) {
      const prev = offset === 1 ? 0 : book.lastIndexOf('\n', offset - 2) + 1;
      if (boundary(book.slice(prev, offset - 1))) break;
      offset = prev;
      first--;
      if (end - offset > remaining) return null;
    }
    while (end < book.length) {
      const eol = book.indexOf('\n', end + 1);
      const next = eol < 0 ? book.length : eol;
      if (boundary(book.slice(end + 1, next))) break;
      end = next;
      last++;
      if (end - offset > remaining) return null;
    }
    if (index[first] !== page) return null;
    for (let n = first; n <= last; n++) if (index[n] && index[n] !== page) return null;
    const line = book.slice(offset, end).replace(/\r$/, '');
    const pieces = [];
    let cursor = offset;
    while (j < edits.length && edits[j].number <= last) {
      const change = edits[j++];
      pieces.push(book.slice(cursor, change.offset + change.start), change.insert);
      cursor = change.offset + change.end;
    }
    const now = pieces.join('') + book.slice(cursor, offset + line.length);
    remaining -= 2 * (line.length + now.length) + 128;
    if (remaining < 0 || line.length + now.length > Math.sqrt(budget) * 2) return null;
    result.push({before:book, number:first, last, line, now, offset, start:edit.offset + edit.start - offset});
  }
  return result;
}

export function locateParagraph(edit, index, page, tsv, geo, size) {
  const { before: book, line, number, offset, start, end, insert } = edit;
  const now = edit.now ?? line.slice(0, start) + insert + line.slice(end);
  if (!plain(line.replace(/\r?\n/g, ' ')) || !plain(now.replace(/\r?\n/g, ' ')) || !now.trim() ||
      book.indexOf(line) !== offset ||
      book.indexOf(line, offset + 1) !== -1 || index[number] !== page || !index.frames) return null;
  const prefix = book.slice(0, offset);
  if (!/(?:\n[ \t]*|\\begin\{document\})\r?\n$/.test(prefix) ||
      !/^\r?\n[ \t]*(?:\r?\n|\\end\{document\})/.test(book.slice(offset + line.length))) return null;
  let depth = 0;
  for (const m of prefix.matchAll(/%[^\n]*|\\(begin|end)\{[^}\n]+\}/g)) {
    if (m[1]) depth += m[1] === 'begin' ? 1 : -1;
  }
  if (depth !== 1 || !geo || !near(geo.paperwidth, size.w) || !near(geo.paperheight, size.h) || size.rotation) return null;
  const a = index.frames;
  const i = ((edit.last ?? number) + 1) * 6;
  const x = a[i + 2] * bp, width = a[i + 1] * bp, first = a[i + 3] * bp, last = a[i + 4] * bp;
  const count = a[i + 5], top = 72 + (geo.voffset ?? 0) + geo.topmargin + geo.headheight + geo.headsep;
  const bottom = top + geo.textheight;
  const margin = 72 + (geo.hoffset ?? 0) + geo.oddsidemargin;
  if (a[i] !== page || !count || !near(first, index.y[number]) ||
      !near(width, geo.textwidth) || !near(x, margin) && !near(x, margin + (geo.evenshift ?? 0)) ||
      !(x >= 0 && x + width <= size.w && top <= first && last <= bottom && bottom <= size.h)) return null;
  const step = count > 1 ? (last - first) / (count - 1) : geo.baselineskip;
  if (!(step > 0)) return null;
  const rows = printedRows(tsv);
  if (!rows) return null;
  const printed = rows.filter(r => r.some(w => w.y <= last && w.y + w.height >= first));
  if (printed.length !== count) return null;
  for (const [k, row] of printed.entries()) {
    const y = first + k * step;
    let right = x;
    for (const w of row) {
      if (w.y > y || w.y + w.height < y || w.x < right - 0.49 || w.x + w.width > x + width + 0.49) return null;
      right = w.x + w.width;
    }
  }
  const firstWord = printed[0][0];
  const indent = Math.max(0, firstWord.x - x);
  if (!(index.x[number] >= x - 0.5 && index.x[number] <= firstWord.x + firstWord.width + firstWord.height)) return null;
  const before = printed.map(row => row.map(w => compact(w.text)).join('')).join('');
  const refs = recover(line, before);
  if (!refs || [...now.matchAll(reference)].some(m => !refs.has(m[1]))) return null;
  const expand = s => compact(s.replace(reference, (_, key) => refs.get(key)));
  const after = expand(now);
  const y = Math.min(...printed[0].map(w => w.y)) - 0.2;
  const edge = Math.max(...printed.at(-1).map(w => w.y + w.height)) + 0.2;
  if (y < top - step || edge > bottom + 0.5 || !after) return null;
  const bodyHeight = Math.max(...printed[0].map(w => w.height));
  let bodyStart = y;
  for (const row of rows) {
    for (const w of row) {
      if (w.y >= top && w.height <= bodyHeight + 0.49) bodyStart = Math.min(bodyStart, w.y);
    }
  }
  return { line, now, refs, before, after, bodyStart, prefix: expand(line.slice(0, start)).length,
    x, width, indent, first, last, step, y, height: edge - y, bottom, printed };
}

function samePoint(a, b) {
  return near(a.x, b.x) && near(a.y, b.y) && a.d === b.d;
}

// Cairo emits absolute M/L/C paths. Their control hull also bounds
// overhangs and descenders that are absent from the word advances.
function inkBox(d, cache) {
  if (cache.has(d)) return cache.get(d);
  if (!d || !/^[MLCZ0-9. -]+$/.test(d)) return null;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  let n = 0;
  for (const m of d.matchAll(/-?[\d.]+/g)) {
    const v = Number(m[0]);
    if (!Number.isFinite(v)) return null;
    if (n++ % 2) {
      top = Math.min(top, v);
      bottom = Math.max(bottom, v);
    } else {
      left = Math.min(left, v);
      right = Math.max(right, v);
    }
  }
  if (!n || n % 2) return null;
  const box = {left, top, right, bottom};
  cache.set(d, box);
  return box;
}

function inside(p, x, y, box, delta = 0, tolerance = 0.001) {
  return x + box.left >= p.x - tolerance && x + box.right <= p.x + p.width + tolerance &&
    y + box.top >= p.y && y + box.bottom <= p.y + p.height + delta;
}

// Compare the original JOB to the actual Build glyphs, including the
// outlines. A matching advance alone cannot prove the face or size.
export function verifyParagraph(p, old, svg, tail = null) {
  if (!old || old.length !== p.printed.length || old.flatMap(l => l.glyphs).map(g => g.text).join('') !== p.before) return false;
  const paths = new Map(), empty = new Set();
  const split = svg.lastIndexOf('</defs>');
  if (split < 0) return false;
  const defs = svg.slice(0, split);
  for (const m of defs.matchAll(/<(?:g|symbol) id="([^"]+)">\s*<\/(?:g|symbol)>/g)) empty.add(m[1]);
  for (const m of defs.matchAll(/<(?:g|symbol) id="([^"]+)">\s*<path [^>]*?d="([^"]+)"/g)) {
    paths.set(m[1], m[2].trim());
  }
  const body = svg.slice(split);
  if (/<(?:g|use)\b[^>]*\btransform=/.test(body)) return false;
  const uses = [], boxes = new Map();
  for (const m of body.matchAll(/<use [^>]*?href="#([^"]+)" x="([^"]+)" y="([^"]+)"/g)) {
    if (empty.has(m[1])) continue;
    const x = +m[2], y = +m[3], d = paths.get(m[1]);
    const box = inkBox(d, boxes);
    if (!box || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (y >= p.y && y <= p.y + p.height) {
      if (!inside(p, x, y, box)) return false;
      uses.push({x, y, d});
    } else if (x + box.right > p.x && x + box.left < p.x + p.width &&
               y + box.bottom > p.y && y + box.top < p.y + p.height) return false;
    else if (tail && y > p.y + p.height) {
      tail.push({ left: x + box.left, right: x + box.right, top: y + box.top, bottom: y + box.bottom });
    }
  }
  let i = 0;
  for (const [k, row] of old.entries()) {
    if (!near(row.y, p.first + k * p.step)) return false;
    let n = 0;
    for (const w of p.printed[k]) {
      if (!near(row.glyphs[n]?.x, w.x)) return false;
      const text = compact(w.text);
      const length = [...text].length;
      if (row.glyphs.slice(n, n + length).map(g => g.text).join('') !== text) return false;
      n += length;
    }
    if (n !== row.glyphs.length) return false;
    for (const g of row.glyphs) if (!uses[i] || !samePoint(g, uses[i++])) return false;
  }
  return i === uses.length;
}

export function verifyChange(p, old, after) {
  if (!after?.length || after.flatMap(l => l.glyphs).map(g => g.text).join('') !== p.after) return false;
  const sizes = new Map(), boxes = new Map();
  const delta = after.at(-1).y - old.at(-1).y;
  for (const g of old.flatMap(l => l.glyphs)) sizes.set(g.font, g.size);
  for (const [k, row] of after.entries()) {
    if (!near(row.y, p.first + k * p.step)) return false;
    for (const g of row.glyphs) {
      // New paths are not clipped to the eraser. Allow ordinary lateral
      // side bearings within the same tolerance as the Build word check.
      const box = inkBox(g.d, boxes);
      if (!box || g.x < p.x - 0.49 || g.x >= p.x + p.width ||
          !inside(p, g.x, g.y, box, delta, 0.49) || sizes.get(g.font) !== g.size) return false;
    }
  }
  let at = 0;
  for (const [i, row] of old.entries()) {
    at += row.glyphs.map(g => g.text).join('').length;
    if (at > p.prefix || i === old.length - 1) break;
    const next = after[i]?.glyphs;
    if (next?.length !== row.glyphs.length ||
        row.glyphs.some((g, j) => !samePoint(g, next[j]) || g.font !== next[j].font || g.text !== next[j].text)) return false;
  }
  return true;
}

// A change in height can split an otherwise intact paragraph or change
// the stretch of earlier vertical glue. Leave two lines at the foot and
// require a continuous run of body baselines after any opening headings.
export function flowRisk(p, old, after, svg) {
  if (old.length === after.length) return null;
  const delta = after.at(-1).y - old.at(-1).y;
  if (p.y + p.height + Math.max(0, delta) + 2 * p.step > p.bottom) return 'pageEnd';
  const seen = new Set();
  for (const m of svg.slice(svg.lastIndexOf('</defs>')).matchAll(/<use [^>]*?\sy="([^"]+)"/g)) {
    const y = +m[1];
    if (y < p.bodyStart || y >= p.y) continue;
    const n = Math.round((p.first - y) / p.step);
    if (n < 1 || !near(y, p.first - n * p.step)) return 'verticalGlue';
    seen.add(n);
  }
  if (p.bodyStart < p.y && (!seen.size || p.first - seen.size * p.step - p.bodyStart > p.step)) return 'verticalGlue';
  for (const n of seen) if (n > seen.size) return 'verticalGlue';
  return null;
}

// A body ending on a footnote baseline is not a safe clipping edge.
// Leave the separator and everything below it on the original paper.
// Only Cairo's straight, axis-aligned rules have known bounds here.
export function flowBottom(p, delta, svg, ink) {
  if (!delta) return p.bottom;
  const body = svg.slice(svg.lastIndexOf('</defs>'));
  if (/<(?:image|rect|line|polyline|polygon|ellipse|circle|text|clipPath)\b/.test(body)) return null;
  let bottom = p.bottom;
  for (const [path] of body.matchAll(/<path\b[^>]*>/g)) {
    const d = /\sd="(M [-.\d]+ [-.\d]+ L [-.\d]+ [-.\d]+)\s*"/.exec(path);
    const m = /\btransform="matrix\(1, 0, 0, -1, ([-.\d]+), ([-.\d]+)\)"/.exec(path);
    const radius = Number(/\bstroke-width="([.\d]+)"/.exec(path)?.[1]) / 2;
    if (!d || !m || !(radius > 0) || !path.includes('stroke-linecap="butt"')) return null;
    const [a, b, c, e] = d[1].match(/[-.\d]+/g).map(Number);
    const left = +m[1] + Math.min(a, c), right = +m[1] + Math.max(a, c);
    const top = +m[2] - b - radius;
    if (b !== e || ![left, right, top].every(Number.isFinite)) return null;
    if (near(left, p.x) && right < p.x + p.width && top >= p.bottom - 2 * p.step && top < p.bottom) {
      bottom = Math.min(bottom, top - 1);
    }
    ink.push({ left, right, top, bottom: top + 2 * radius });
  }
  const end = bottom - Math.max(0, delta);
  const start = p.y + p.height;
  if (end <= start) return null;
  for (const box of ink) {
    if (box.right <= p.x || box.left >= p.x + p.width || box.top >= bottom + 0.5 || box.bottom <= start) continue;
    if (box.top < start || box.bottom > end - 0.5 ||
        box.left < p.x - 0.01 || box.right > p.x + p.width + 0.01) return null;
  }
  return bottom;
}

export function composePage(blocks) {
  const rows = [];
  for (const {p, old, after} of blocks.sort((a,b) => a.p.y - b.p.y)) {
    const {x, y, width, height, bottom} = p;
    const delta = after.at(-1).y - old.at(-1).y;
    if (y < (rows.at(-1)?.end ?? 0) || y + height + delta > bottom || blocks.length > 1 && !near(delta, 0)) return null;
    const paths = [], indices = new Map(), glyphs = [];
    for (const {glyphs: line} of after) {
      for (const g of line) {
        if (!indices.has(g.d)) indices.set(g.d, paths.push(g.d) - 1);
        glyphs.push([indices.get(g.d), g.x, g.y]);
      }
    }
    rows.push({x, y, width, height, end: y + height, delta, bottom, text: p.after, paths, glyphs});
  }
  return rows;
}
