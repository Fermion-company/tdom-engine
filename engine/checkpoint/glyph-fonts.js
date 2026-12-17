// Fonts for glyphs the page has as outlines only.
//
// A browser draws a glyph of a font heavier than the same outline filled as
// a path: on macOS the text rasterizer thickens it by an amount that depends
// on the size it is set at. The PDF view (PDF.js) draws text, so a page
// whose formulas are paths stands next to it 20 % lighter (issue #21). What
// is here turns the two kinds of outlines the engine has into fonts:
//
//  - typeFontFile: a Type 1 font of TeX's as one OpenType font with all its
//    glyphs, in the font's own units. The browser is given it once (/font/)
//    and draws every formula of the document from it. A font that comes to a
//    page later costs a layout of every page that stands in the document
//    (measured: 10 ms with one page of 1,000 runs, 130 ms with 70), so no
//    font is made for single glyphs as they are typed.
//  - glyphIndexFont: an OpenType font's own file, with each glyph reachable
//    by its index as well: the glyphs a feature sets (a math font's script
//    sizes) have no character of their own.
//  - textPicture: a page or block as pdftocairo draws it, its glyphs as text
//    in fonts the picture carries. An <img> is a document of its own, so
//    these fonts cost the page nothing.
//
// The size a font file claims is part of the result. The thickening follows
// the size the text is set at, so an outline that already has its size (a
// picture's) goes into a font whose em is that size.

import { fnv1a } from '../hash.js';

// ------------------------------------------------------------ bytes

class Bytes {
  constructor(size = 4096) { this.buf = Buffer.allocUnsafe(size); this.length = 0; }
  room(n) {
    if (this.length + n <= this.buf.length) return;
    const grown = Buffer.allocUnsafe(Math.max(this.buf.length * 2, this.length + n));
    this.buf.copy(grown, 0, 0, this.length);
    this.buf = grown;
  }
  u8(v) { this.room(1); this.buf[this.length++] = v; return this; }
  u16(v) { this.room(2); this.length = this.buf.writeUInt16BE(v & 0xffff, this.length); return this; }
  u32(v) { this.room(4); this.length = this.buf.writeUInt32BE(v >>> 0, this.length); return this; }
  add(bytes) { this.room(bytes.length); this.buf.set(bytes, this.length); this.length += bytes.length; return this; }
  text(s) { return this.add(Buffer.from(s, 'latin1')); }
  out() { return this.buf.subarray(0, this.length); }
}

// ------------------------------------------------------------ CFF

/** A number of a Type 2 charstring. */
function charstringNumber(v, out) {
  const r = Math.round(v);
  if (v === r) {
    if (r >= -107 && r <= 107) out.u8(r + 139);
    else if (r >= 108 && r <= 1131) out.u8(((r - 108) >> 8) + 247).u8((r - 108) & 255);
    else if (r >= -1131 && r <= -108) out.u8(((-r - 108) >> 8) + 251).u8((-r - 108) & 255);
    else if (r >= -32768 && r <= 32767) out.u8(28).u16(r);
    else throw new RangeError('charstring number');
    return;
  }
  const fixed = Math.round(v * 65536);
  if (fixed < -0x80000000 || fixed > 0x7fffffff) throw new RangeError('charstring number');
  out.u8(255).u32(fixed);
}

/** A number of a CFF dictionary; `wide`: in the five-byte form, whatever it is. */
function dictNumber(v, out, wide = false) {
  if (wide || v < -32768 || v > 32767) out.u8(29).u32(v);
  else if (v >= -107 && v <= 107) out.u8(v + 139);
  else out.u8(28).u16(v);
}

function cffIndex(items) {
  const out = new Bytes();
  out.u16(items.length);
  if (!items.length) return out.out();
  out.u8(4);
  let at = 1;
  out.u32(at);
  for (const item of items) out.u32(at += item.length);
  for (const item of items) out.add(item);
  return out.out();
}

// A glyph that draws itself into this becomes a Type 2 charstring; the
// numbers are written as the differences the format wants.
class Charstring {
  constructor(box) {
    this.out = new Bytes(256);
    this.box = box;
    this.x = 0;
    this.y = 0;
    this.open = false;
  }
  #to(x, y) {
    const { box } = this;
    if (x < box[0]) box[0] = x;
    if (y < box[1]) box[1] = y;
    if (x > box[2]) box[2] = x;
    if (y > box[3]) box[3] = y;
    charstringNumber(x - this.x, this.out);
    charstringNumber(y - this.y, this.out);
    this.x = x;
    this.y = y;
  }
  moveTo(x, y) { this.#to(x, y); this.out.u8(21); this.open = true; }
  lineTo(x, y) {
    if (!this.open) throw new Error('line outside a contour');
    this.#to(x, y);
    this.out.u8(5);
  }
  curveTo(x1, y1, x2, y2, x, y) {
    if (!this.open) throw new Error('curve outside a contour');
    this.#to(x1, y1);
    this.#to(x2, y2);
    this.#to(x, y);
    this.out.u8(8);
  }
  end() { return this.out.u8(14).out(); }
}

/** The font's glyphs as a CFF table. `glyphs`: charstrings, .notdef first. */
function cffTable(name, glyphs, box) {
  const nameIndex = cffIndex([Buffer.from(name, 'latin1')]);
  const strings = cffIndex(glyphs.slice(1).map((_, i) => Buffer.from(`g${i}`, 'latin1')));
  const globalSubrs = cffIndex([]);
  const charStrings = cffIndex(glyphs);
  const charset = new Bytes(glyphs.length * 2);
  charset.u8(0);
  for (let i = 1; i < glyphs.length; i++) charset.u16(390 + i); // (the standard strings are 0 to 390)
  const priv = new Bytes(8);
  dictNumber(0, priv); priv.u8(20); // defaultWidthX
  dictNumber(0, priv); priv.u8(21); // nominalWidthX
  const top = (charsetAt, charStringsAt, privateAt) => {
    const dict = new Bytes(64);
    for (const v of box) dictNumber(v, dict);
    dict.u8(5);
    dictNumber(charsetAt, dict, true); dict.u8(15);
    dictNumber(charStringsAt, dict, true); dict.u8(17);
    dictNumber(priv.length, dict, true); dictNumber(privateAt, dict, true); dict.u8(18);
    return cffIndex([dict.out()]);
  };
  const charsetAt = 4 + nameIndex.length + top(0, 0, 0).length + strings.length + globalSubrs.length;
  const charStringsAt = charsetAt + charset.length;
  const privateAt = charStringsAt + charStrings.length;
  return Buffer.concat([Buffer.from([1, 0, 4, 4]), nameIndex, top(charsetAt, charStringsAt, privateAt),
    strings, globalSubrs, charset.out(), charStrings, priv.out()]);
}

// ------------------------------------------------------------ sfnt

function checksum(bytes) {
  let sum = 0;
  const whole = bytes.length & ~3;
  for (let i = 0; i < whole; i += 4) sum = (sum + bytes.readUInt32BE(i)) >>> 0;
  let rest = 0;
  for (let i = whole; i < bytes.length; i++) rest += bytes[i] * 2 ** (24 - (i - whole) * 8);
  return (sum + rest) >>> 0;
}

/** A font file of these tables: [tag, bytes, checksum][] (the checksum where
 * it is known: a CJK font is megabytes to add up). `head` comes with its own
 * adjustment at 0. */
function sfntFile(version, tables) {
  const sorted = [...tables].sort(([a], [b]) => (a < b ? -1 : 1));
  const count = sorted.length;
  const power = 2 ** Math.floor(Math.log2(count));
  const placed = [];
  let at = 12 + count * 16;
  for (const [tag, bytes, sum = checksum(bytes)] of sorted) {
    placed.push({ tag, bytes, at, sum });
    at += (bytes.length + 3) & ~3;
  }
  const file = Buffer.alloc(at);
  file.writeUInt32BE(version, 0);
  file.writeUInt16BE(count, 4);
  file.writeUInt16BE(power * 16, 6);
  file.writeUInt16BE(Math.log2(power), 8);
  file.writeUInt16BE(count * 16 - power * 16, 10);
  placed.forEach((table, i) => {
    const record = 12 + i * 16;
    file.write(table.tag, record, 4, 'latin1');
    file.writeUInt32BE(table.sum, record + 4);
    file.writeUInt32BE(table.at, record + 8);
    file.writeUInt32BE(table.bytes.length, record + 12);
    file.set(table.bytes, table.at);
  });
  const head = placed.find((table) => table.tag === 'head');
  if (head) {
    const whole = placed.reduce((sum, table) => (sum + table.sum) >>> 0, checksum(file.subarray(0, 12 + count * 16)));
    file.writeUInt32BE((0xb1b0afba - whole) >>> 0, head.at + 8);
  }
  return file;
}

/** A character map of `groups` ([first, last, glyph index of the first]), in format 12. */
function cmapTable(groups, variations = null) {
  const sorted = [...groups].sort((a, b) => a[0] - b[0]);
  const records = [[0, 4], ...(variations ? [[0, 5]] : []), [3, 10]];
  const start = 4 + records.length * 8;
  const length = 16 + sorted.length * 12;
  const out = new Bytes(start + length + (variations?.length ?? 0));
  out.u16(0).u16(records.length);
  for (const [platform, encoding] of records) out.u16(platform).u16(encoding).u32(encoding === 5 ? start + length : start);
  out.u16(12).u16(0).u32(length).u32(0).u32(sorted.length);
  for (const [first, last, glyph] of sorted) out.u32(first).u32(last).u32(glyph);
  if (variations) out.add(variations);
  return out.out();
}

// ------------------------------------------------------------ a font of outlines

/** Where a font made here has its glyphs: the private use characters from
 * U+E000, in the order they were given. */
export const FIRST_CODE = 0xe000;
export const MAX_GLYPHS = 0xf8ff - FIRST_CODE + 1;

/**
 * An OpenType font of the glyphs given: `draw[i](pen)` draws glyph i with
 * moveTo, lineTo and curveTo, in units of 1/upem, y upwards. The glyphs have
 * no advance worth reading: what sets them says where each one stands. Null
 * when one cannot be written (a number out of the format's range).
 */
export function outlineFont(draw, upem) {
  if (!draw.length || draw.length > MAX_GLYPHS || !Number.isInteger(upem) || upem < 16 || upem > 16384) return null;
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  let glyphs;
  try {
    glyphs = [null, ...draw].map((paint) => {
      const pen = new Charstring(box);
      paint?.(pen);
      return pen.end();
    });
  } catch {
    return null;
  }
  if (!(box[0] <= box[2])) box.fill(0);
  const bounds = [Math.floor(box[0]), Math.floor(box[1]), Math.ceil(box[2]), Math.ceil(box[3])];
  if (bounds.some((v) => v < -32768 || v > 32767)) return null;
  const count = glyphs.length;
  // (the cell a browser gives a character: the em, four fifths above the baseline)
  const ascent = Math.round(upem * 0.8);
  const descent = ascent - upem;
  const head = new Bytes(54).u32(0x10000).u32(0x10000).u32(0).u32(0x5f0f3cf5).u16(3).u16(upem)
    .u32(0).u32(0).u32(0).u32(0).u16(bounds[0]).u16(bounds[1]).u16(bounds[2]).u16(bounds[3])
    .u16(0).u16(8).u16(2).u16(0).u16(0).out();
  const hhea = new Bytes(36).u32(0x10000).u16(ascent).u16(descent).u16(0).u16(upem)
    .u16(bounds[0]).u16(0).u16(bounds[2]).u16(1).u16(0).u16(0)
    .u32(0).u32(0).u16(0).u16(count).out();
  const hmtx = new Bytes(count * 4);
  for (let i = 0; i < count; i++) hmtx.u16(upem).u16(0);
  const maxp = new Bytes(6).u32(0x5000).u16(count).out();
  const last = FIRST_CODE + count - 2;
  const os2 = new Bytes(96).u16(4).u16(upem).u16(400).u16(5).u16(0);
  for (let i = 0; i < 11; i++) os2.u16(0);
  for (let i = 0; i < 10; i++) os2.u8(0);
  os2.u32(0).u32(1 << 28).u32(0).u32(0).text('    ').u16(0x40).u16(FIRST_CODE).u16(last)
    .u16(ascent).u16(descent).u16(0).u16(ascent).u16(-descent).u32(0).u32(0).u16(0).u16(0).u16(0).u16(32).u16(0);
  const post = new Bytes(32).u32(0x30000).u32(0).u32(0).u32(0).u32(0).u32(0).u32(0).u32(0).out();
  const name = 'TdomGlyphs';
  const strings = [[1, name], [2, 'Regular'], [4, name], [6, name]];
  const names = new Bytes().u16(0).u16(strings.length).u16(6 + 12 * strings.length);
  const letters = new Bytes();
  for (const [id, text] of strings) {
    names.u16(3).u16(1).u16(0x409).u16(id).u16(text.length * 2).u16(letters.length);
    for (const c of text) letters.u16(c.charCodeAt(0));
  }
  names.add(letters.out());
  return sfntFile(0x4f54544f, [ // 'OTTO'
    ['CFF ', cffTable(name, glyphs, bounds)], ['OS/2', os2.out()], ['cmap', cmapTable([[FIRST_CODE, last, 1]])],
    ['head', head], ['hhea', hhea], ['hmtx', hmtx.out()], ['maxp', maxp], ['name', names.out()], ['post', post],
  ]);
}

/** A glyph of a PostScript font (font-outlines.js PsOutline: contours of
 * [x, y, tag], tag 1 on the curve and 2 a cubic's control point). */
export function drawContours(contours, pen) {
  for (const points of contours) {
    if (points[0][2] !== 1) throw new Error('contour start');
    pen.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i++) {
      const p = points[i];
      if (p[2] === 1) {
        pen.lineTo(p[0], p[1]);
        continue;
      }
      const second = points[i + 1];
      const end = points[i + 2] ?? points[0];
      if (p[2] !== 2 || second?.[2] !== 2 || end[2] !== 1) throw new Error('contour');
      pen.curveTo(p[0], p[1], second[0], second[1], end[0], end[1]);
      i += 2;
    }
  }
}

// ------------------------------------------------------------ glyphs by index

// The characters a served OpenType font has its glyphs under by index. No
// text of TeX's asks for them: luaotfload parks glyphs without a character
// in these planes, and a run that holds one is never drawn as its text
// (fidelity.js).
const INDEX_PLANE = 0xf0000;
const INDEX_PLANE_LAST = 0xffffd;

/** The character of glyph `index` in a font glyphIndexFont made, or null. */
export function indexCharacter(index) {
  return Number.isInteger(index) && index >= 0 && INDEX_PLANE + index <= INDEX_PLANE_LAST
    ? String.fromCodePoint(INDEX_PLANE + index) : null;
}

// The characters of a font's own map, [first, last, glyph][], from the same
// subtable font-outlines.js parseCmap reads.
function cmapGroups(table) {
  const count = table.readUInt16BE(2);
  let best = null;
  let variations = null;
  for (let i = 0; i < count; i++) {
    const platform = table.readUInt16BE(4 + i * 8);
    const encoding = table.readUInt16BE(6 + i * 8);
    const at = table.readUInt32BE(8 + i * 8);
    if (at + 2 > table.length) continue;
    const format = table.readUInt16BE(at);
    if (format === 14) {
      variations = table.subarray(at, at + table.readUInt32BE(at + 2));
      continue;
    }
    if (platform !== 0 && !(platform === 3 && (encoding === 1 || encoding === 10))) continue;
    const rank = format === 12 ? 2 : format === 4 ? 1 : 0;
    if (rank > (best?.rank ?? 0)) best = { at, rank };
  }
  if (!best) return null;
  const groups = [];
  if (best.rank === 2) {
    const n = table.readUInt32BE(best.at + 12);
    for (let i = 0; i < n; i++) {
      const g = best.at + 16 + i * 12;
      groups.push([table.readUInt32BE(g), table.readUInt32BE(g + 4), table.readUInt32BE(g + 8)]);
    }
    return { groups, variations };
  }
  const segments = table.readUInt16BE(best.at + 6) / 2;
  const ends = best.at + 14;
  const starts = ends + segments * 2 + 2;
  const deltas = starts + segments * 2;
  const ranges = deltas + segments * 2;
  let open = null;
  for (let k = 0; k < segments; k++) {
    const last = table.readUInt16BE(ends + k * 2);
    const delta = table.readInt16BE(deltas + k * 2);
    const range = table.readUInt16BE(ranges + k * 2);
    const first = table.readUInt16BE(starts + k * 2);
    for (let c = first; c <= last && c < 0xffff; c++) {
      let glyph = c;
      if (range) {
        const at = ranges + k * 2 + range + (c - first) * 2;
        glyph = at + 2 <= table.length ? table.readUInt16BE(at) : 0;
        if (!glyph) continue;
      }
      glyph = (glyph + delta) & 0xffff;
      if (!glyph) continue;
      if (open && open[1] === c - 1 && open[2] + c - open[0] === glyph) open[1] = c;
      else groups.push(open = [c, c, glyph]);
    }
  }
  return { groups, variations };
}

/**
 * The font file `file` with its glyphs reachable by index too
 * (indexCharacter). Its characters stay as they are. The file itself when it
 * has no map to add them to (font-outlines.js asks for none by index then).
 */
export function glyphIndexFont(file) {
  try {
    const tables = [];
    for (let i = 0; i < file.readUInt16BE(4); i++) {
      const at = 12 + i * 16;
      const start = file.readUInt32BE(at + 8);
      const tag = file.toString('latin1', at, at + 4);
      let bytes = file.subarray(start, start + file.readUInt32BE(at + 12));
      if (tag === 'head') {
        bytes = Buffer.from(bytes);
        bytes.writeUInt32BE(0, 8); // (its checksum is the one of this)
      }
      tables.push([tag, bytes, file.readUInt32BE(at + 4)]);
    }
    const cmap = tables.find(([tag]) => tag === 'cmap');
    const maxp = tables.find(([tag]) => tag === 'maxp');
    const map = cmap && maxp && cmapGroups(cmap[1]);
    if (!map) return file;
    const glyphs = maxp[1].readUInt16BE(4);
    cmap[1] = cmapTable([
      ...map.groups.filter(([first, last]) => last < INDEX_PLANE || first > INDEX_PLANE_LAST + 2),
      [INDEX_PLANE, Math.min(INDEX_PLANE + glyphs - 1, INDEX_PLANE_LAST), 0],
    ], map.variations);
    cmap[2] = undefined;
    return sfntFile(file.readUInt32BE(0), tables);
  } catch {
    return file;
  }
}

// ------------------------------------------------------------ pictures

// The attribute a picture carries the sizes of its fonts in, until it is
// asked for as text: "0:14.346 1:9.963", by the number pdftocairo gave each.
const SIZES = 'data-glyph-sizes';
// FreeType hands cairo an outline in 1/64 of a point, so that is the unit a
// picture's fonts are written in: nothing is rounded twice.
const PICTURE_UNIT = 64;

/**
 * pdftocairo's picture of a page, `svg`, with the size each of its fonts is
 * set at. `places` is where the page sets its glyphs (pdf-desk.js `places`:
 * x, y, size, x, y, …). cairo numbers a font by face and size together, and
 * the picture itself does not say the size; a glyph standing where the page
 * sets one tells it. A font none of whose glyphs is found keeps no size and
 * stays paths.
 */
export function sizedPicture(svg, places) {
  if (!places?.length || !svg.includes('<g id="glyph-')) return svg;
  const CELL = 4; // (cells of a quarter point, looked up with their neighbours)
  const near = new Map();
  for (let i = 0; i + 2 < places.length; i += 3) {
    const key = `${Math.floor(places[i] * CELL)},${Math.floor(places[i + 1] * CELL)}`;
    const cell = near.get(key);
    if (cell) cell.push(i);
    else near.set(key, [i]);
  }
  const sizeAt = (x, y) => {
    const cx = Math.floor(x * CELL), cy = Math.floor(y * CELL);
    let found = null, best = 0.05; // (both renderers read the same numbers; they differ by their rounding)
    for (let i = cx - 1; i <= cx + 1; i++) {
      for (let j = cy - 1; j <= cy + 1; j++) {
        for (const k of near.get(`${i},${j}`) ?? []) {
          const off = Math.max(Math.abs(places[k] - x), Math.abs(places[k + 1] - y));
          if (off < best) { best = off; found = places[k + 2]; }
        }
      }
    }
    return found;
  };
  // Two fonts can set a glyph at one place (a struck-over letter), so a
  // font's size is the one most of its glyphs stand at.
  const votes = new Map(); // font number -> Map(size -> glyphs)
  for (const m of svg.matchAll(/<use xlink:href="#glyph-(\d+)-\d+" x="([^"]*)" y="([^"]*)"\/>/g)) {
    const size = sizeAt(Number(m[2]), Number(m[3]));
    if (size === null) continue;
    let tally = votes.get(m[1]);
    if (!tally) votes.set(m[1], tally = new Map());
    tally.set(size, (tally.get(size) ?? 0) + 1);
  }
  const sizes = [];
  for (const [font, tally] of votes) {
    const [size] = [...tally].reduce((a, b) => (b[1] > a[1] ? b : a));
    sizes.push([font, Math.round(size * 1000) / 1000]);
  }
  return withSizes(svg, sizes);
}

// "M x y L x y C x y x y x y Z", as cairo writes a glyph. The move that
// follows its last Z draws nothing and is left out. A glyph without ink (a
// space) has no path: it is a glyph of no contours, and the rest of its font
// is still set as text.
function drawPath(d, pen) {
  const t = d.trim().split(/\s+/).filter(Boolean);
  const at = (i) => {
    const v = Number(t[i]) * PICTURE_UNIT;
    if (!Number.isFinite(v)) throw new Error('path number');
    return v;
  };
  let from = null;
  const start = () => {
    if (from) pen.moveTo(...from);
    from = null;
  };
  for (let i = 0; i < t.length;) {
    const op = t[i];
    if (op === 'M') {
      from = [at(i + 1), -at(i + 2)];
      i += 3;
    } else if (op === 'L') {
      start();
      pen.lineTo(at(i + 1), -at(i + 2));
      i += 3;
    } else if (op === 'C') {
      start();
      pen.curveTo(at(i + 1), -at(i + 2), at(i + 3), -at(i + 4), at(i + 5), -at(i + 6));
      i += 7;
    } else if (op === 'Z') {
      i += 1;
    } else throw new Error(`path ${op}`);
  }
}

/** Keeps in `seen` (outline -> size) what size the glyphs of a sized picture
 * are drawn at; 0 for those of a font that was found no size. */
export function rememberSizes(svg, seen) {
  const sizes = namedSizes(svg);
  for (const [, font, , d] of svg.matchAll(GLYPH)) if (d) seen.set(fnv1a(d), sizes.get(font) ?? 0);
}

/**
 * `svg` with its sizes (sizedPicture) from pictures seen before: cairo writes
 * the same outline for a glyph at the same size, so one glyph tells the size
 * of its font. null when that leaves a font open.
 */
export function sizedAsSeen(svg, seen) {
  const sizes = new Map();
  for (const [, font, , d] of svg.matchAll(GLYPH)) {
    if (!sizes.has(font)) sizes.set(font, null);
    const size = d ? seen.get(fnv1a(d)) : undefined;
    if (size === undefined) continue;
    if ((sizes.get(font) ?? size) !== size) return null;
    sizes.set(font, size);
  }
  if ([...sizes.values()].includes(null)) return null;
  return withSizes(svg, [...sizes].filter(([, size]) => size > 0));
}

// (in the fonts' order, however they were found: pictures are compared)
const withSizes = (svg, sizes) =>
  (sizes.length ? svg.replace('<svg ', `<svg ${SIZES}="${sizes.sort((a, b) => a[0] - b[0]).map(([font, size]) => `${font}:${size}`).join(' ')}" `) : svg);
const namedSizes = (svg) => new Map((new RegExp(`<svg ${SIZES}="([^"]*)"`).exec(svg.slice(0, 4096))?.[1] ?? '')
  .split(' ').filter(Boolean).map((entry) => entry.split(':')).map(([font, size]) => [font, Number(size)]));

const GLYPH = /<g id="glyph-(\d+)-(\d+)">\s*(?:<path d="([^"]*)"\/>\s*)?<\/g>\s*/g;
const GLYPH_RUN = /(?:<use xlink:href="#glyph-\d+-\d+" x="[^"]*" y="[^"]*"\/>\s*)+/g;
const GLYPH_USE = /<use xlink:href="#glyph-(\d+)-(\d+)" x="([^"]*)" y="([^"]*)"\/>/g;

/**
 * A sized picture (sizedPicture) with its glyphs as text, in fonts it
 * carries. The glyphs stand where they stood, in the same order, under the
 * same colours and clips. A font without a size, and one that cannot be
 * written, stays paths.
 */
export function textPicture(svg) {
  const sizes = namedSizes(svg);
  if (!sizes.size) return svg;
  const defsEnd = svg.indexOf('</defs>');
  if (defsEnd < 0) return svg;
  const defs = svg.slice(0, defsEnd);
  const body = svg.slice(defsEnd);
  const fonts = new Map(); // font number -> { glyphs: [id, path data][] }
  for (const [, font, glyph, d = ''] of defs.matchAll(GLYPH)) {
    if (!sizes.has(font)) continue;
    if (!fonts.has(font)) fonts.set(font, []);
    fonts.get(font).push([glyph, d]);
  }
  const set = new Map(); // "font-glyph" -> { font, size, ch }
  let css = '';
  for (const [font, glyphs] of fonts) {
    const upem = Math.round(sizes.get(font) * PICTURE_UNIT);
    const file = outlineFont(glyphs.map(([, d]) => (pen) => drawPath(d, pen)), upem);
    if (!file) continue;
    css += `@font-face{font-family:g${font};src:url(data:font/otf;base64,${file.toString('base64')})}`;
    glyphs.forEach(([glyph], i) => set.set(`${font}-${glyph}`,
      { font, size: upem / PICTURE_UNIT, ch: String.fromCharCode(FIRST_CODE + i) }));
  }
  if (!set.size) return svg;
  const text = body.replace(GLYPH_RUN, (run) => {
    let out = '';
    let open = null;
    const close = () => {
      if (open) out += `<text font-family="g${open.font}" font-size="${open.size}" x="${open.x}" y="${open.y}">${open.text}</text>\n`;
      open = null;
    };
    for (const [use, font, glyph, x, y] of run.matchAll(GLYPH_USE)) {
      const g = set.get(`${font}-${glyph}`);
      if (!g) {
        close();
        out += `${use}\n`;
      } else if (open?.font === font) {
        open.x += ` ${x}`;
        open.y += ` ${y}`;
        open.text += g.ch;
      } else {
        close();
        open = { font, size: g.size, x, y, text: g.ch };
      }
    }
    close();
    return out;
  });
  // (a mask or a pattern among the definitions may draw glyphs of its own)
  const left = new Set();
  for (const [, font, glyph] of defs.matchAll(GLYPH_USE)) left.add(`${font}-${glyph}`);
  const rest = defs.replace(GLYPH, (whole, font, glyph) => (set.has(`${font}-${glyph}`) && !left.has(`${font}-${glyph}`) ? '' : whole));
  return rest.replace('<defs>', `<style>${css}text{white-space:pre;font-kerning:none;font-variant-ligatures:none}</style>\n<defs>`) + text;
}

/** The name a font made of `file`'s outlines is served under. */
export const outlineFamily = (file) => `o-${fnv1a(file)}`;
