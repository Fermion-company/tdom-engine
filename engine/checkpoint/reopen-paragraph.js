import { knownPrefix, knownJoins, knownBreaks } from './reopen-context.js';
import { printedRows } from '../reopen-preview.js';

const bp = 1 / 65781.76;
const near = (a, b) => Math.abs(a - b) <= 0.49;
const compact = s => s.replace(/\s/g, '');
const plain = s => !/[\\{}$%&#^_~\x00-\x1f]/.test(s.replace(/\r?\n/g, ' '));

export function paragraphRisk(edit) {
  const { before, line, offset, now } = edit;
  if (/\\(?:ref|eqref|pageref|cite)\b/.test(line)) return 'reference';
  if (!plain(line) || !plain(now) || !now.trim()) return 'markup';
  if (!knownPrefix(before.slice(0, offset))) return 'context';
  if (!knownJoins(line, now)) return 'joining';
  return null;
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
    result.push({before:book, number:first, last, line, now, offset, newOffset: (edit.newOffset ?? edit.offset) - edit.offset + offset, start:edit.offset + edit.start - offset,
      ...(edit.file ? { file: edit.file } : {})});
  }
  return result;
}

export function locateParagraph(edit, index, page, tsv, geo, size, restored = false) {
  const { before: book, line, number, offset, start, end, insert } = edit;
  const now = edit.now ?? line.slice(0, start) + insert + line.slice(end);
  if ((!restored && paragraphRisk({ ...edit, now })) ||
      book.indexOf(line) !== offset ||
      book.indexOf(line, offset + 1) !== -1 || index[number] !== page || !index.frames) return null;
  const prefix = book.slice(0, offset), rest = book.slice(offset + line.length);
  // (a file the root reads ends its last paragraph where it ends)
  if (!/(?:\n[ \t]*|\\begin\{document\})\r?\n$/.test(prefix) ||
      !/^\r?\n[ \t]*(?:\r?\n|\\end\{document\})/.test(rest) && !(edit.file && /^\s*$/.test(rest))) return null;
  if (!geo || !near(geo.paperwidth, size.w) || !near(geo.paperheight, size.h) || size.rotation) return null;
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
  if (!restored && compact(line) !== before) return null;
  const after = compact(now);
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
  return { line, now, before, after, offset, restored, bodyStart, number, file: edit.file ?? 0, sourceStart: edit.newOffset ?? offset, prefix: compact(line.slice(0, start)).length,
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
  const body = svg.slice(split + '</defs>'.length);
  // Limit the accepted Cairo dialect. A black outline inside an inherited
  // clip, translucent group or coloured symbol isn't the same ink.
  if (/<(?!\/?(?:svg|defs|symbol|g|path|use)\b|\?xml\b)/.test(svg) ||
      /(?:style|opacity|clip-path|mask|filter|display|visibility|class|color|stroke|fill|transform)\s*=/.test(
        defs.replace(/ fill="(?:black|#000(?:000)?|rgb\(0%, 0%, 0%\))"| (?:fill-)?opacity="1"/g, ''))) return false;
  let count = 0;
  for (const [tag, name] of body.matchAll(/<(\w+)\b[^>]*>/g)) {
    if (name === 'path') continue;
    if (name === 'use') count++;
    if (!/^<(?:g|use)(?: (?:id|(?:xlink:)?href|x|y)="[^"]*"| fill="(?:black|#000(?:000)?|rgb\(0%, 0%, 0%\))"| (?:fill-)?opacity="1")*\s*\/?>$/.test(tag)) return false;
  }
  if (!rules(p, body)) return false;
  if (paths.size + empty.size !== (defs.match(/<(?:g|symbol) id=/g)?.length ?? 0) ||
      paths.size !== (defs.match(/<path\b/g)?.length ?? 0)) return false;
  const uses = [], boxes = new Map();
  for (const m of body.matchAll(/<use [^>]*?href="#([^"]+)" x="([^"]+)" y="([^"]+)"/g)) {
    count--;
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
  return !count && i === uses.length;
}

// A restored prefix can load faces absent from the old paragraph.
// The PDF overlay leaves a transparent gutter for lateral bearings.
export function restoredInkFits(p, old, after) {
  if (!after?.length || !old?.length) return false;
  const boxes = new Map();
  const dy = after.at(-1).y - old.at(-1).y;
  return after.every((row, n) => row.glyphs.length &&
    near(row.y, p.first + n * p.step) && row.glyphs.every(g => {
      const box = inkBox(g.d, boxes);
      return box && near(g.y, row.y) && inside(p, g.x, g.y, box, dy, 0.49);
    }));
}

export function verifyChange(p, old, after) {
  if (!after?.length || after.some(r => !r.glyphs.length) || !knownBreaks(old, after) || after.flatMap(l => l.glyphs).map(g => g.text).join('') !== p.after) return false;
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
  const bottom = rules(p, body, ink);
  if (bottom == null) return null;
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

function rules(p, body, ink) {
  let bottom = p.bottom;
  for (const [path] of body.matchAll(/<path\b[^>]*>/g)) {
    const d = /\sd="(M [-.\d]+ [-.\d]+ L [-.\d]+ [-.\d]+)\s*"/.exec(path);
    const m = /\btransform="matrix\(1, 0, 0, -1, ([-.\d]+), ([-.\d]+)\)"/.exec(path);
    const radius = Number(/\bstroke-width="([.\d]+)"/.exec(path)?.[1]) / 2;
    if (!d || !m || !(radius > 0) || !path.includes('stroke-linecap="butt"')) return null;
    const [a, b, c, e] = d[1].match(/[-.\d]+/g).map(Number);
    const left = +m[1] + Math.min(a, c), right = +m[1] + Math.max(a, c);
    const top = +m[2] - b - radius;
    if (/\b(?:style|filter|mask|clip-path|marker|class)\b/.test(path) ||
        right > p.x - 0.5 && left < p.x + p.width + 0.5 &&
        top < p.y + p.height + 0.5 && top + 2 * radius > p.y - 0.5) return null;
    if (b !== e || ![left, right, top].every(Number.isFinite)) return null;
    if (near(left, p.x) && right < p.x + p.width && top >= p.bottom - 2 * p.step && top < p.bottom) {
      bottom = Math.min(bottom, top - 1);
    }
    ink?.push({ left, right, top, bottom: top + 2 * radius });
  }
  return bottom;
}

export function composePage(blocks) {
  const rows = [];
  for (const {p, old, after} of blocks.sort((a,b) => a.p.y - b.p.y)) {
    const {x, y, width, height, bottom} = p;
    const delta = after.at(-1).y - old.at(-1).y;
    if (y < (rows.at(-1)?.end ?? 0) || y + height + delta > bottom || blocks.length > 1 && !near(delta, 0)) return null;
    // (each outline's font size: the host draws it as text of that size,
    // which the rasterizer thickens as it does the PDF's own text)
    const paths = [], sizes = [], indices = new Map(), glyphs = [];
    for (const {glyphs: line} of after) {
      for (const g of line) {
        if (!indices.has(g.d)) {
          indices.set(g.d, paths.push(g.d) - 1);
          sizes.push(g.size);
        }
        glyphs.push([indices.get(g.d), g.x, g.y]);
      }
    }
    const lines = after.map(r => ({ y: r.y, text: r.glyphs.map(g => g.text).join('') }));
    rows.push({source: { file: p.file || 'root', start: p.sourceStart, end: p.sourceStart + p.now.length }, lines, x, y, width, height, end: y + height, delta, bottom, text: p.after, paths, sizes, glyphs});
  }
  return rows;
}
