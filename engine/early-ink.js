// Pictures of paper compared as ink (early-block.js): a block set by itself
// against the page of the last Build it stands on.
import { inflateSync } from 'node:zlib';

/** An 8-bit PNG without interlacing, as pdftocairo writes it: { w, h, px } with three bytes a pixel, on white. */
export function decodePng(buf) {
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), depth = buf[24], kind = buf[25];
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[kind];
  if (depth !== 8 || !channels || buf[28]) return null;
  const parts = [];
  for (let at = 8; at + 8 <= buf.length;) {
    const size = buf.readUInt32BE(at), name = buf.toString('latin1', at + 4, at + 8);
    if (name === 'IDAT') parts.push(buf.subarray(at + 8, at + 8 + size));
    if (name === 'IEND') break;
    at += size + 12;
  }
  const raw = inflateSync(Buffer.concat(parts)), row = w * channels;
  if (raw.length < (row + 1) * h) return null;
  const px = new Uint8Array(w * h * 3);
  let last = new Uint8Array(row), line = new Uint8Array(row);
  for (let y = 0; y < h; y++) {
    const at = y * (row + 1), filter = raw[at];
    for (let x = 0; x < row; x++) {
      const a = x >= channels ? line[x - channels] : 0, b = last[x], c = x >= channels ? last[x - channels] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[x] = raw[at + 1 + x] + add;
    }
    for (let x = 0; x < w; x++) {
      const i = x * channels, o = (y * w + x) * 3, gray = channels < 3;
      const alpha = channels === 2 ? line[i + 1] : channels === 4 ? line[i + 3] : 255;
      for (let k = 0; k < 3; k++) px[o + k] = 255 + ((line[i + (gray ? 0 : k)] - 255) * alpha) / 255;
    }
    [last, line] = [line, last];
  }
  return { w, h, px };
}

/** The words of each page of `pdftotext -bbox`: [[{ text, x, y, r, b }]]. */
export function pageWords(html) {
  return html.split('<page ').slice(1).map((page) => Array.from(
    page.matchAll(/<word xMin="([-\d.]+)" yMin="([-\d.]+)" xMax="([-\d.]+)" yMax="([-\d.]+)">([^<]*)</g),
    (m) => ({ text: m[5], x: +m[1], y: +m[2], r: +m[3], b: +m[4] })));
}

/** Where `words` may stand on a page with the words `page`: [{ dx, dy, votes }], the likeliest first. */
export function placesOf(words, page) {
  const named = new Map();
  for (const w of page) {
    if (!named.has(w.text)) named.set(w.text, []);
    named.get(w.text).push(w);
  }
  const votes = [];
  for (const w of words) {
    for (const at of named.get(w.text) ?? []) {
      const dx = at.x - w.x, dy = at.y - w.y;
      const known = votes.find((v) => Math.abs(v.dx - dx) < 0.1 && Math.abs(v.dy - dy) < 0.1);
      if (known) known.votes++;
      else votes.push({ dx, dy, votes: 1 });
    }
  }
  return votes.sort((a, b) => b.votes - a.votes);
}

/** Two pictures of the same lines, one a line longer than the other, are not
 * the same to the last bit: 1 of 255 in the rows of a rule. */
const SAME_PIXEL = 8;
const same = (a, b, i) => Math.abs(a.px[i] - b.px[i]) <= SAME_PIXEL && Math.abs(a.px[i + 1] - b.px[i + 1]) <= SAME_PIXEL &&
  Math.abs(a.px[i + 2] - b.px[i + 2]) <= SAME_PIXEL;
const inked = (p, i) => p.px[i] < 250 || p.px[i + 1] < 250 || p.px[i + 2] < 250;

/** The rows two pictures of one width differ in: { top, foot } (foot past the last), null when in none. */
export function changedRows(a, b) {
  const row = (y) => {
    for (let x = 0; x < a.w; x++) if (!same(a, b, (y * a.w + x) * 3)) return true;
    return false;
  };
  const h = Math.min(a.h, b.h);
  let top = 0, foot = h;
  while (top < h && !row(top)) top++;
  if (top === h) return null;
  while (foot > top && !row(foot - 1)) foot--;
  return { top, foot };
}

/** Whether row y of a picture has no ink between two columns. */
export function blankRow(p, y, from = 0, to = p.w) {
  if (y < 0 || y >= p.h) return true;
  for (let x = Math.max(0, from), i = (y * p.w + x) * 3; x < Math.min(p.w, to); x++, i += 3) if (inked(p, i)) return false;
  return true;
}

/** The columns with ink in the rows top..foot, of those from `a` to `b`: [from, to), null when there are none. */
export function inkColumns(p, top, foot, a = 0, b = p.w) {
  let from = b, to = a;
  for (let y = Math.max(0, top); y < Math.min(p.h, foot); y++) {
    for (let x = a, i = (y * p.w + a) * 3; x < b; x++, i += 3) {
      if ((x < from || x >= to) && inked(p, i)) {
        from = Math.min(from, x);
        to = Math.max(to, x + 1);
      }
    }
  }
  return to > from ? [from, to] : null;
}

/** How far apart two colours of the same ink may be: antialiasing alone
 * comes to 41 of 255, one letter for another to 80 and more. */
const SAME_INK = 60;

// Row y of a picture with every pixel the mean of the nine around it.
function meanRow(p, y) {
  p.means ??= [];
  if (p.means[y]) return p.means[y];
  const row = p.w * 3, sums = new Uint16Array(row), out = new Uint8Array(row);
  for (let v = y - 1; v <= y + 1; v++) {
    const at = v * row, on = v >= 0 && v < p.h;
    for (let i = 0; i < row; i++) sums[i] += on ? p.px[at + i] : 255;
  }
  for (let i = 0; i < row; i++) {
    out[i] = ((i < 3 ? 765 : sums[i - 3]) + sums[i] + (i + 3 < row ? sums[i + 3] : 765)) / 9;
  }
  return (p.means[y] = out);
}

const BARE = new Map();
const bareRow = (w) => BARE.get(w) ?? BARE.set(w, new Uint8Array(w * 3).fill(255)).get(w);

/**
 * The first row from `top` to `foot` of `a` that is not the same ink in `b`,
 * moved by (dx, dy) pixels; `foot` when every row is. The two pictures stand
 * a part of a pixel apart, so what is compared is the mean of nine pixels,
 * with the nearest of the means around the same place in the other picture.
 */
export function inkUntil(a, b, { top, foot, from, to, dx, dy, most = SAME_INK }) {
  const mean = (p, y) => (y < 0 || y >= p.h ? bareRow(p.w) : meanRow(p, y));
  // whether every mean of row y of p, columns x0..x1, is near one around (x + ox, y + oy) of q
  const near = (p, q, y, x0, x1, ox, oy) => {
    const own = mean(p, y), rows = [mean(q, y + oy - 1), mean(q, y + oy), mean(q, y + oy + 1)];
    for (let x = Math.max(0, x0); x < Math.min(p.w, x1); x++) {
      let best = 255;
      for (let v = 0; v < 3 && best > most; v++) {
        for (let u = x + ox - 1; u <= x + ox + 1; u++) {
          let far = 0;
          for (let k = 0; k < 3; k++) {
            const other = u < 0 || u >= q.w ? 255 : rows[v][u * 3 + k];
            far = Math.max(far, Math.abs(own[x * 3 + k] - other));
          }
          if (far < best) best = far;
        }
      }
      if (best > most) return false;
    }
    return true;
  };
  for (let y = top; y < foot; y++) {
    if (y + dy < 0 || y + dy >= b.h) return y;
    if (!near(a, b, y, from, to, dx, dy) || !near(b, a, y + dy, from + dx, to + dx, -dx, -dy)) return y;
  }
  return foot;
}
