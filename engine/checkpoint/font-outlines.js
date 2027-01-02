// Glyph outlines read from the font file TeX used, drawn as the page
// converter draws them.
//
// An exact picture is the PDF page put through pdftocairo: poppler hands the
// embedded font to FreeType, which loads each glyph unhinted at the size the
// page sets it, and cairo writes that outline once per glyph into the SVG's
// <defs>. The same glyph read here
// from the font file and put through the same arithmetic is the same path:
// FreeType's 26.6 scaling of whole font units, cairo's 24.8 fixed point,
// its conversion of quadratic curves, and the segments its path drops. So a
// formula, or a line of a font the browser cannot be given, can be drawn
// the moment TeX has set it, with glyphs no picture has shown yet.
//
// Read: Type 1 (.pfb/.pfa, through the map file the backend reads, with its
// encoding, SlantFont and ExtendFont), CFF (bare or in OpenType, CID-keyed
// included) and TrueType glyf, one face of a collection included; a glyph
// widened by font expansion. Not read: virtual fonts (the backend draws
// other glyphs, rules and specials for one character), a stroked render
// mode, CFF2 and variable instances, a map line the document added itself,
// and anything this file cannot parse; the glyph has no outline then and
// nothing is drawn from here.
//
// Checked against pdftocairo 26.04 (cairo 1.18.6, FreeType 2.14.3, arm64
// macOS): every glyph of the test pages the same bytes (font-outlines.test.js).

import { execFileSync } from '../proc.js';
import { readFileSync, statSync } from 'node:fs';
import { argumentLimit, primeOpeningFonts } from './reopen-fonts.js';
import { collectionFaces } from './font-collection.js';
import { FIRST_CODE, MAX_GLYPHS, drawContours, indexCharacter, outlineFamily, outlineFont } from './glyph-fonts.js';


// ------------------------------------------------------------ fixed point

// FreeType's FT_MulFix and FT_DivFix: round half away from zero
function mulFix(a, b) {
  const s = Math.sign(a) * Math.sign(b);
  return s * Math.floor((Math.abs(a) * Math.abs(b) + 0x8000) / 0x10000);
}
function divFix(a, b) {
  if (b === 0) return 0x7fffffff;
  const s = Math.sign(a) * Math.sign(b);
  return s * Math.floor((Math.abs(a) * 0x10000 + Math.floor(Math.abs(b) / 2)) / Math.abs(b));
}
// C's (long) conversion and integer division
const trunc = Math.trunc;

// ------------------------------------------------------------ cairo's path

// cairo_path_fixed_t as cairo 1.18 builds it, in 24.8 fixed: a degenerate
// line is skipped, a line in the direction of the line before it extends
// that one, the line a close would draw is dropped.
class FixedPath {
  constructor() {
    this.ops = []; // [op, x, y] / ['C', x1, y1, x2, y2, x3, y3] / ['Z']
    this.cur = null;
    this.lastMove = null;
    this.needsMove = true;
  }
  lastOp() { return this.ops.length ? this.ops[this.ops.length - 1][0] : null; }
  penultimate() {
    const op = this.ops[this.ops.length - 2];
    if (!op) return null;
    return op[0] === 'C' ? [op[5], op[6]] : [op[1], op[2]];
  }
  applyMove() {
    if (!this.needsMove) return;
    this.needsMove = false;
    this.ops.push(['M', this.cur[0], this.cur[1]]);
  }
  dropLine() {
    this.ops.pop();
    const op = this.ops[this.ops.length - 1];
    this.cur = op[0] === 'C' ? [op[5], op[6]] : [op[1], op[2]];
  }
  moveTo(x, y) {
    this.needsMove = true;
    this.cur = [x, y];
    this.lastMove = [x, y];
  }
  lineTo(x, y) {
    if (!this.cur) return this.moveTo(x, y);
    this.applyMove();
    if (this.lastOp() !== 'M' && x === this.cur[0] && y === this.cur[1]) return;
    if (this.lastOp() === 'L') {
      const p = this.penultimate();
      if (p[0] === this.cur[0] && p[1] === this.cur[1]) {
        this.dropLine();
      } else {
        const pdx = this.cur[0] - p[0];
        const pdy = this.cur[1] - p[1];
        const sdx = x - this.cur[0];
        const sdy = y - this.cur[1];
        if (pdy * sdx === sdy * pdx && !((pdx ^ sdx) < 0 || (pdy ^ sdy) < 0)) this.dropLine();
      }
    }
    this.ops.push(['L', x, y]);
    this.cur = [x, y];
  }
  curveTo(x0, y0, x1, y1, x2, y2) {
    if (this.cur && this.cur[0] === x2 && this.cur[1] === y2 &&
        x1 === x2 && x0 === x2 && y1 === y2 && y0 === y2) return this.lineTo(x2, y2);
    if (!this.cur) this.moveTo(x0, y0);
    this.applyMove();
    if (this.lastOp() === 'L') {
      const p = this.penultimate();
      if (p[0] === this.cur[0] && p[1] === this.cur[1]) this.dropLine();
    }
    this.ops.push(['C', x0, y0, x1, y1, x2, y2]);
    this.cur = [x2, y2];
  }
  closePath() {
    if (!this.cur) return;
    this.lineTo(this.lastMove[0], this.lastMove[1]);
    if (this.lastOp() === 'L') this.dropLine();
    this.needsMove = true;
    this.ops.push(['Z']);
    this.cur = [this.lastMove[0], this.lastMove[1]];
  }
}

// cairo's _cairo_dtostr of a 24.8 fixed value: printf's six decimals (more
// below 0.1, to keep six significant digits), rounded half to even as libc
// rounds an exact tie, trailing zeros dropped.
function fixedToStr(k) {
  if (k === 0) return '0';
  const units = Math.abs(k) * 390625; // exact, in 1e-8
  let digits = 6;
  if (units < 1e7) {
    let zeros = 0;
    for (let t = 1e7; units < t; t /= 10) zeros++;
    digits = zeros + 6;
  }
  digits = Math.min(8, digits);
  const step = 10 ** (8 - digits);
  let q = Math.floor(units / step);
  const r = units - q * step;
  if (2 * r > step || (2 * r === step && q % 2 === 1)) q++;
  let text = String(q).padStart(digits + 1, '0');
  text = digits ? `${text.slice(0, -digits)}.${text.slice(-digits)}` : text;
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '');
  return text === '0' ? '0' : (k < 0 ? '-' : '') + text;
}

/** The path data as cairo's SVG surface writes it, '' for a glyph with no ink. */
function pathData(path) {
  const f = fixedToStr;
  let d = '';
  for (const op of path.ops) {
    if (op[0] === 'M') d += `M ${f(op[1])} ${f(op[2])} `;
    else if (op[0] === 'L') d += `L ${f(op[1])} ${f(op[2])} `;
    else if (op[0] === 'C') d += `C ${f(op[1])} ${f(op[2])} ${f(op[3])} ${f(op[4])} ${f(op[5])} ${f(op[6])} `;
    else d += 'Z ';
  }
  if (path.needsMove && path.cur) d += `M ${f(path.cur[0])} ${f(path.cur[1])} `;
  return d;
}
const svgOfPath = (path) => { const d = pathData(path); return d ? `<path d="${d}"/>` : ''; };

// cairo-ft's `x0 + 2.0/3.0 * (c - x0)` into a cairo_fixed_t. The converter
// measured (cairo 1.18 for arm64 macOS) is compiled with the multiply and
// add fused, rounded once: 2/3 as a double is a little under 2/3, so where
// the exact answer is whole the fused one lands just below and truncates
// one 1/256 lower than the same sum rounded twice.
const TWO_THIRDS = 6004799503160661n; // 2/3 as a double, times 2^53
function twoThirds(from, to) {
  const exact = BigInt(from) * 9007199254740992n + TWO_THIRDS * BigInt(to - from);
  return trunc(Number(exact) / 9007199254740992);
}

// FT_Outline_Decompose into cairo-ft's callbacks (after its y flip). `contours`:
// [{ pts: [[x, y, tag]] }] in 26.6, tag 1 on, 0 conic, 2 cubic control.
function decompose(contours) {
  const path = new FixedPath();
  const fx = (v) => v * 4; // 26.6 -> 24.8
  const lineTo = (p) => path.lineTo(fx(p[0]), fx(p[1]));
  const conicTo = (c, to) => {
    const [x0, y0] = path.cur;
    const cx = fx(c[0]); const cy = fx(c[1]);
    const x3 = fx(to[0]); const y3 = fx(to[1]);
    path.curveTo(twoThirds(x0, cx), twoThirds(y0, cy), twoThirds(x3, cx), twoThirds(y3, cy), x3, y3);
  };
  const cubicTo = (a, b, to) => path.curveTo(fx(a[0]), fx(a[1]), fx(b[0]), fx(b[1]), fx(to[0]), fx(to[1]));
  for (const { pts } of contours) {
    if (!pts.length) continue;
    let first = 0;
    let last = pts.length - 1;
    let vStart = pts[first];
    const vLast = pts[last];
    let point = first;
    let tag = pts[first][2];
    if (tag === 2) continue; // a contour cannot start with a cubic control point
    let vControl = vStart;
    if (tag === 0) {
      if (vLast[2] === 1) {
        vStart = vLast;
        last--;
      } else {
        vStart = [trunc((vStart[0] + vLast[0]) / 2), trunc((vStart[1] + vLast[1]) / 2), 1];
      }
      point--;
    }
    path.closePath();
    path.moveTo(fx(vStart[0]), fx(vStart[1]));
    let closed = false;
    while (point < last) {
      point++;
      tag = pts[point][2];
      if (tag === 1) {
        lineTo(pts[point]);
        continue;
      }
      if (tag === 0) {
        vControl = pts[point];
        let handled = false;
        while (point < last) {
          point++;
          const vec = pts[point];
          if (vec[2] === 1) {
            conicTo(vControl, vec);
            handled = true;
            break;
          }
          if (vec[2] !== 0) return null;
          const middle = [trunc((vControl[0] + vec[0]) / 2), trunc((vControl[1] + vec[1]) / 2)];
          conicTo(vControl, middle);
          vControl = vec;
        }
        if (handled) continue;
        conicTo(vControl, vStart);
        closed = true;
        break;
      }
      // cubic
      if (point + 1 > last || pts[point + 1][2] !== 2) return null;
      const vec1 = pts[point];
      const vec2 = pts[point + 1];
      point += 2;
      if (point <= last) {
        cubicTo(vec1, vec2, pts[point]);
        continue;
      }
      cubicTo(vec1, vec2, vStart);
      closed = true;
      break;
    }
    if (!closed) lineTo(vStart);
  }
  path.closePath();
  return path;
}

// ------------------------------------------------------------ PostScript paths

// A Type 1 or Type 2 charstring draws into this, in font units, as FreeType's
// PostScript builder records it: a contour opens at the first segment after
// a move, a closing point that repeats the first is dropped, a contour of
// one point is not kept.
class PsOutline {
  constructor() {
    this.contours = [];
    this.open = null;
    this.pending = null; // [x, y] after a move
  }
  moveTo(x, y) {
    this.close();
    this.pending = [x, y];
  }
  start(x, y) {
    if (this.open) return;
    const at = this.pending ?? [x, y];
    this.open = [[at[0], at[1], 1]];
    this.contours.push(this.open);
    this.pending = null;
  }
  lineTo(x0, y0, x, y) {
    this.start(x0, y0);
    this.open.push([x, y, 1]);
  }
  curveTo(x0, y0, x1, y1, x2, y2, x3, y3) {
    this.start(x0, y0);
    this.open.push([x1, y1, 2], [x2, y2, 2], [x3, y3, 1]);
  }
  close() {
    const c = this.open;
    this.open = null;
    if (!c) return;
    if (c.length > 1) {
      const a = c[0];
      const b = c[c.length - 1];
      if (a[0] === b[0] && a[1] === b[1] && b[2] === 1) c.pop();
    }
    if (c.length <= 1) this.contours.pop();
  }
}

// cf2 renders an unhinted glyph at 1/64 of a unit in 16.16 and the builder
// keeps the 26.6 part: whole font units, rounded down (psaux psobjs.c).
const psUnits = (v) => Math.floor(Math.round(v * 1024) / 1024 + 1e-9);

// ------------------------------------------------------------ Type 1

const STANDARD_ENCODING = (() => {
  const names = [];
  const set = (start, list) => list.split(' ').forEach((name, i) => { names[start + i] = name; });
  set(32, 'space exclam quotedbl numbersign dollar percent ampersand quoteright parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore quoteleft a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde');
  set(161, 'exclamdown cent sterling fraction yen florin section currency quotesingle quotedblleft guillemotleft guilsinglleft guilsinglright fi fl');
  set(177, 'endash dagger daggerdbl periodcentered');
  set(182, 'paragraph bullet quotesinglbase quotedblbase quotedblright guillemotright ellipsis perthousand');
  set(191, 'questiondown');
  set(193, 'grave acute circumflex tilde macron breve dotaccent dieresis');
  set(202, 'ring cedilla');
  set(205, 'hungarumlaut ogonek caron emdash');
  set(225, 'AE');
  set(227, 'ordfeminine');
  set(232, 'Lslash Oslash OE ordmasculine');
  set(241, 'ae');
  set(245, 'dotlessi');
  set(248, 'lslash oslash oe germandbls');
  return names;
})();

function eexecDecrypt(bytes, key, skip) {
  const out = Buffer.alloc(Math.max(0, bytes.length - skip));
  let r = key;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (i >= skip) out[i - skip] = c ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
  }
  return out;
}

function type1Parts(buf) {
  if (buf[0] === 0x80) {
    const clear = [];
    const binary = [];
    let at = 0;
    while (at + 6 <= buf.length && buf[at] === 0x80 && buf[at + 1] !== 3) {
      const len = buf.readUInt32LE(at + 2);
      const seg = buf.subarray(at + 6, at + 6 + len);
      (buf[at + 1] === 1 ? clear : binary).push(seg);
      at += 6 + len;
    }
    let enc = Buffer.concat(binary);
    if (!binary.length) {
      // (a .pfb whose eexec part is an ascii segment)
      const text = Buffer.concat(clear).toString('latin1');
      const cut = text.indexOf('eexec');
      return cut < 0 ? null : { clear: text.slice(0, cut), enc: hexOrBinary(Buffer.from(text.slice(cut + 5), 'latin1')) };
    }
    if (enc.length > 4 && isHex(enc.subarray(0, 4))) enc = hexOrBinary(enc);
    return { clear: Buffer.concat(clear).toString('latin1'), enc };
  }
  const text = buf.toString('latin1');
  const cut = text.indexOf('eexec');
  if (cut < 0) return null;
  return { clear: text.slice(0, cut), enc: hexOrBinary(buf.subarray(cut + 5)) };
}
const isHex = (b) => [...b].every((c) => /[0-9A-Fa-f\s]/.test(String.fromCharCode(c)));
function hexOrBinary(b) {
  let at = 0;
  while (at < b.length && /\s/.test(String.fromCharCode(b[at]))) at++;
  b = b.subarray(at);
  if (!isHex(b.subarray(0, 4))) return b;
  const text = b.toString('latin1');
  const end = text.search(/[^0-9A-Fa-f\s]/);
  return Buffer.from((end < 0 ? text : text.slice(0, end)).replace(/\s+/g, ''), 'hex');
}

function parseType1(buf) {
  const parts = type1Parts(buf);
  if (!parts) return null;
  const clear = parts.clear;
  const matrix = /\/FontMatrix\s*\[([^\]]*)\]/.exec(clear)?.[1].trim().split(/\s+/).map(Number);
  let encoding = null;
  if (/\/Encoding\s+StandardEncoding/.test(clear)) {
    encoding = STANDARD_ENCODING;
  } else {
    encoding = [];
    const body = clear.slice(clear.indexOf('/Encoding'));
    for (const m of body.matchAll(/dup\s+(\d+)\s*\/([^\s/\[\]{}()<>]+)\s+put/g)) encoding[Number(m[1])] = m[2];
  }
  const priv = eexecDecrypt(parts.enc, 55665, 4);
  const text = priv.toString('latin1');
  const lenIV = Number(/\/lenIV\s+(-?\d+)/.exec(text)?.[1] ?? 4);
  const decrypt = (bytes) => (lenIV < 0 ? Buffer.from(bytes) : eexecDecrypt(bytes, 4330, lenIV));
  // `dup 5 23 RD <23 bytes> NP`, `/a 80 RD <80 bytes> ND`: the next entry
  // follows the last one's bytes closely, and nothing is searched for inside them
  const entries = (re, at, limit, take) => {
    for (;;) {
      re.lastIndex = at;
      const m = re.exec(text);
      if (!m || m.index - at > 64 || m.index > limit) return;
      const start = m.index + m[0].length;
      const len = Number(m[2]);
      take(m[1], decrypt(priv.subarray(start, start + len)));
      at = start + len;
    }
  };
  const csAt = text.indexOf('/CharStrings');
  if (csAt < 0) return null;
  const subrs = [];
  const subrsAt = text.indexOf('/Subrs');
  if (subrsAt >= 0 && subrsAt < csAt) {
    entries(/dup\s+(\d+)\s+(\d+)\s+\S+\s/g, text.indexOf('array', subrsAt), csAt, (n, code) => { subrs[Number(n)] = code; });
  }
  const glyphs = new Map();
  const begin = text.indexOf('begin', csAt);
  if (begin < 0) return null;
  entries(/\/([^\s/[\]{}()<>]+)\s+(\d+)\s+\S+\s/g, begin + 5, Infinity, (name, code) => glyphs.set(name, code));
  return {
    kind: 'type1',
    upem: matrix && matrix[0] ? Math.round(1 / matrix[3]) : 1000,
    plainMatrix: !matrix || (Math.abs(matrix[0] - 0.001) < 1e-9 && matrix[1] === 0 && matrix[2] === 0 && Math.abs(matrix[3] - 0.001) < 1e-9),
    encoding,
    subrs,
    glyphs,
  };
}

// A Type 1 charstring, in font units (FreeType psaux, Adobe engine, unhinted).
function type1Outline(font, name) {
  const out = new PsOutline();
  let x = 0;
  let y = 0;
  let lsbX = 0;
  let pos = [0, 0];
  let flex = null;
  let flexFrom = null;
  const ps = []; // results of callothersubr, read by pop
  const run = (code, depth, stack) => {
    if (!code || depth > 12) return false;
    let i = 0;
    while (i < code.length) {
      const v = code[i++];
      if (v >= 32) {
        if (v <= 246) stack.push(v - 139);
        else if (v <= 250) stack.push((v - 247) * 256 + code[i++] + 108);
        else if (v <= 254) stack.push(-(v - 251) * 256 - code[i++] - 108);
        else { stack.push(code.readInt32BE(i)); i += 4; }
        continue;
      }
      switch (v) {
        case 13: // hsbw
          lsbX += stack[0];
          x = pos[0] + stack[0];
          y = pos[1];
          stack.length = 0;
          break;
        case 12: {
          const e = code[i++];
          if (e === 7) { // sbw
            lsbX += stack[0];
            x = pos[0] + stack[0];
            y = pos[1] + stack[1];
          } else if (e === 6) { // seac
            const [asb, adx, ady, bchar, achar] = stack;
            const base = STANDARD_ENCODING[bchar];
            const accent = STANDARD_ENCODING[achar];
            if (!font.glyphs.has(base) || !font.glyphs.has(accent)) return false;
            const offX = adx + lsbX;
            stack.length = 0;
            pos = [0, 0];
            if (!run(font.glyphs.get(base), depth + 1, [])) return false;
            out.close();
            pos = [offX - asb, ady];
            return run(font.glyphs.get(accent), depth + 1, []) && 'end';
          } else if (e === 12) { // div
            const b = stack.pop();
            const a = stack.pop();
            stack.push(a / b);
            continue;
          } else if (e === 16) { // callothersubr
            const other = stack.pop();
            const n = stack.pop();
            const args = stack.splice(stack.length - n, n);
            if (other === 1) {
              flex = [];
              flexFrom = [x, y];
            } else if (other === 2) {
              if (!flex) return false;
              flex.push([x, y]);
            } else if (other === 0) {
              // the first of the seven points is the reference point, not drawn
              if (!flex || flex.length !== 7) return false;
              const p = flex;
              flex = null;
              out.curveTo(flexFrom[0], flexFrom[1], p[1][0], p[1][1], p[2][0], p[2][1], p[3][0], p[3][1]);
              out.curveTo(p[3][0], p[3][1], p[4][0], p[4][1], p[5][0], p[5][1], p[6][0], p[6][1]);
              ps.push(x, y);
            } else if (other === 3) {
              ps.push(3);
            } else if (other >= 14 && other <= 18) {
              return false; // multiple master blends
            } else {
              ps.push(...args.reverse());
            }
            continue;
          } else if (e === 17) { // pop
            stack.push(ps.length ? ps.shift() : 0);
            continue;
          } else if (e === 33) { // setcurrentpoint
            x = stack[0];
            y = stack[1];
          }
          stack.length = 0;
          break;
        }
        case 21: // rmoveto
          x += stack[0]; y += stack[1];
          if (!flex) out.moveTo(x, y);
          stack.length = 0;
          break;
        case 22: // hmoveto
          x += stack[0];
          if (!flex) out.moveTo(x, y);
          stack.length = 0;
          break;
        case 4: // vmoveto
          y += stack[0];
          if (!flex) out.moveTo(x, y);
          stack.length = 0;
          break;
        case 5: out.lineTo(x, y, x += stack[0], y += stack[1]); stack.length = 0; break;
        case 6: out.lineTo(x, y, x += stack[0], y); stack.length = 0; break;
        case 7: out.lineTo(x, y, x, y += stack[0]); stack.length = 0; break;
        case 8: { // rrcurveto
          const [a, b, c, d, e, f] = stack;
          out.curveTo(x, y, x + a, y + b, x + a + c, y + b + d, x = x + a + c + e, y = y + b + d + f);
          stack.length = 0;
          break;
        }
        case 30: { // vhcurveto
          const [a, b, c, d] = stack;
          out.curveTo(x, y, x, y + a, x + b, y + a + c, x = x + b + d, y = y + a + c);
          stack.length = 0;
          break;
        }
        case 31: { // hvcurveto
          const [a, b, c, d] = stack;
          out.curveTo(x, y, x + a, y, x + a + b, y + c, x = x + a + b, y = y + c + d);
          stack.length = 0;
          break;
        }
        case 9: out.close(); stack.length = 0; break;
        case 10: { // callsubr
          const n = stack.pop();
          const r = run(font.subrs[n], depth + 1, stack);
          if (!r) return false;
          if (r === 'end') return 'end';
          continue;
        }
        case 11: return true; // return
        case 14: out.close(); return 'end'; // endchar
        case 1: case 3: stack.length = 0; break; // hstem vstem
        default: stack.length = 0;
      }
    }
    return true;
  };
  const code = font.glyphs.get(name);
  if (!code || !run(code, 0, [])) return null;
  out.close();
  return out.contours;
}

// ------------------------------------------------------------ CFF

function cffIndex(buf, at) {
  const count = buf.readUInt16BE(at);
  if (count === 0) return { items: [], end: at + 2 };
  const offSize = buf[at + 2];
  const read = (k) => {
    let v = 0;
    for (let j = 0; j < offSize; j++) v = v * 256 + buf[at + 3 + k * offSize + j];
    return v;
  };
  const base = at + 3 + (count + 1) * offSize - 1;
  const items = [];
  for (let k = 0; k < count; k++) items.push([base + read(k), base + read(k + 1)]);
  return { items, end: base + read(count) };
}

function cffDict(buf, start, end) {
  const dict = new Map();
  const ops = [];
  let i = start;
  while (i < end) {
    const b = buf[i];
    if (b <= 21) {
      let op = b;
      i++;
      if (b === 12) op = 1200 + buf[i++];
      dict.set(op, ops.splice(0));
    } else if (b === 28) { ops.push(buf.readInt16BE(i + 1)); i += 3; }
    else if (b === 29) { ops.push(buf.readInt32BE(i + 1)); i += 5; }
    else if (b === 30) {
      let s = '';
      i++;
      for (;;) {
        const byte = buf[i++];
        const nib = [byte >> 4, byte & 15];
        let done = false;
        for (const n of nib) {
          if (n === 15) { done = true; break; }
          s += ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '.', 'E', 'E-', '', '-'][n];
        }
        if (done) break;
      }
      ops.push(Number(s));
    } else if (b >= 32 && b <= 246) { ops.push(b - 139); i++; }
    else if (b >= 247 && b <= 250) { ops.push((b - 247) * 256 + buf[i + 1] + 108); i += 2; }
    else if (b >= 251 && b <= 254) { ops.push(-(b - 251) * 256 - buf[i + 1] - 108); i += 2; }
    else i++;
  }
  return dict;
}

const subrBias = (n) => (n < 1240 ? 107 : n < 33900 ? 1131 : 32768);

function parseCff(buf) {
  if (buf[0] !== 1) return null; // CFF2 and beyond
  const hdrSize = buf[2];
  const names = cffIndex(buf, hdrSize);
  const tops = cffIndex(buf, names.end);
  const strings = cffIndex(buf, tops.end);
  const gsubrs = cffIndex(buf, strings.end);
  const top = cffDict(buf, ...tops.items[0]);
  if ((top.get(1206)?.[0] ?? 2) !== 2) return null;
  const matrix = top.get(1207);
  const charStrings = cffIndex(buf, top.get(17)[0]).items.map(([a, b]) => buf.subarray(a, b));
  const privateOf = (entry) => {
    if (!entry) return { subrs: [] };
    const [size, off] = entry;
    const priv = cffDict(buf, off, off + size);
    const subrs = priv.has(19) ? cffIndex(buf, off + priv.get(19)[0]).items.map(([a, b]) => buf.subarray(a, b)) : [];
    return { subrs };
  };
  let fdSelect = null;
  let fds = null;
  if (top.has(1230)) {
    fds = cffIndex(buf, top.get(1236)[0]).items.map(([a, b]) => privateOf(cffDict(buf, a, b).get(18)));
    const at = top.get(1237)[0];
    const format = buf[at];
    const n = charStrings.length;
    fdSelect = new Uint16Array(n);
    if (format === 0) {
      for (let g = 0; g < n; g++) fdSelect[g] = buf[at + 1 + g];
    } else if (format === 3) {
      const ranges = buf.readUInt16BE(at + 1);
      for (let r = 0; r < ranges; r++) {
        const first = buf.readUInt16BE(at + 3 + r * 3);
        const fd = buf[at + 5 + r * 3];
        const next = buf.readUInt16BE(at + 3 + (r + 1) * 3);
        for (let g = first; g < next && g < n; g++) fdSelect[g] = fd;
      }
    } else return null;
  }
  return {
    kind: 'cff',
    upem: matrix ? Math.round(1 / matrix[3]) : 1000,
    plainMatrix: !matrix || (Math.abs(matrix[0] - matrix[3]) < 1e-12 && matrix[1] === 0 && matrix[2] === 0 && !matrix[4] && !matrix[5]),
    charStrings,
    gsubrs: gsubrs.items.map(([a, b]) => buf.subarray(a, b)),
    priv: privateOf(top.get(18)),
    fdSelect,
    fds,
  };
}

// A Type 2 charstring, in font units.
function cffOutline(font, gid) {
  const code = font.charStrings[gid];
  if (!code) return null;
  const local = font.fdSelect ? font.fds[font.fdSelect[gid]]?.subrs ?? [] : font.priv.subrs;
  const out = new PsOutline();
  let x = 0;
  let y = 0;
  let stems = 0;
  let widthSeen = false;
  const stack = [];
  const width = (even) => {
    if (!widthSeen && (stack.length % 2 === 1) === even) stack.shift();
    widthSeen = true;
  };
  const line = (dx, dy) => out.lineTo(x, y, x += dx, y += dy);
  const curve = (a, b, c, d, e, f) => {
    const x1 = x + a; const y1 = y + b;
    const x2 = x1 + c; const y2 = y1 + d;
    out.curveTo(x, y, x1, y1, x2, y2, x = x2 + e, y = y2 + f);
  };
  const run = (cs, depth) => {
    if (!cs || depth > 10) return false;
    let i = 0;
    while (i < cs.length) {
      const v = cs[i++];
      if (v >= 32 || v === 28) {
        if (v === 28) { stack.push(cs.readInt16BE(i)); i += 2; }
        else if (v <= 246) stack.push(v - 139);
        else if (v <= 250) stack.push((v - 247) * 256 + cs[i++] + 108);
        else if (v <= 254) stack.push(-(v - 251) * 256 - cs[i++] - 108);
        else { stack.push(cs.readInt32BE(i) / 65536); i += 4; }
        continue;
      }
      switch (v) {
        case 1: case 3: case 18: case 23: // stems
          width(true);
          stems += stack.length >> 1;
          stack.length = 0;
          break;
        case 19: case 20: // hintmask cntrmask
          width(true);
          stems += stack.length >> 1;
          stack.length = 0;
          i += (stems + 7) >> 3;
          break;
        case 21: width(true); out.moveTo(x += stack[0], y += stack[1]); stack.length = 0; break;
        case 22: width(false); out.moveTo(x += stack[0], y); stack.length = 0; break;
        case 4: width(false); out.moveTo(x, y += stack[0]); stack.length = 0; break;
        case 5: for (let k = 0; k + 1 < stack.length; k += 2) line(stack[k], stack[k + 1]); stack.length = 0; break;
        case 6: case 7: {
          let horizontal = v === 6;
          for (let k = 0; k < stack.length; k++) {
            if (horizontal) line(stack[k], 0); else line(0, stack[k]);
            horizontal = !horizontal;
          }
          stack.length = 0;
          break;
        }
        case 8: for (let k = 0; k + 5 < stack.length; k += 6) curve(...stack.slice(k, k + 6)); stack.length = 0; break;
        case 24: { // rcurveline
          let k = 0;
          for (; k + 7 < stack.length; k += 6) curve(...stack.slice(k, k + 6));
          line(stack[k], stack[k + 1]);
          stack.length = 0;
          break;
        }
        case 25: { // rlinecurve
          let k = 0;
          for (; k + 7 < stack.length; k += 2) line(stack[k], stack[k + 1]);
          curve(...stack.slice(k, k + 6));
          stack.length = 0;
          break;
        }
        case 26: { // vvcurveto
          let k = 0;
          let dx1 = 0;
          if (stack.length % 2) dx1 = stack[k++];
          for (; k + 3 < stack.length; k += 4) { curve(dx1, stack[k], stack[k + 1], stack[k + 2], 0, stack[k + 3]); dx1 = 0; }
          stack.length = 0;
          break;
        }
        case 27: { // hhcurveto
          let k = 0;
          let dy1 = 0;
          if (stack.length % 2) dy1 = stack[k++];
          for (; k + 3 < stack.length; k += 4) { curve(stack[k], dy1, stack[k + 1], stack[k + 2], stack[k + 3], 0); dy1 = 0; }
          stack.length = 0;
          break;
        }
        case 30: case 31: { // vhcurveto hvcurveto
          let horizontal = v === 31;
          let k = 0;
          while (k + 3 < stack.length) {
            const last = stack.length - k === 5 ? stack[k + 4] : 0;
            if (horizontal) curve(stack[k], 0, stack[k + 1], stack[k + 2], last, stack[k + 3]);
            else curve(0, stack[k], stack[k + 1], stack[k + 2], stack[k + 3], last);
            k += 4;
            horizontal = !horizontal;
          }
          stack.length = 0;
          break;
        }
        case 10: case 29: { // callsubr callgsubr
          const subrs = v === 10 ? local : font.gsubrs;
          const n = stack.pop() + subrBias(subrs.length);
          const r = run(subrs[n], depth + 1);
          if (!r) return false;
          if (r === 'end') return 'end';
          break;
        }
        case 11: return true;
        case 14: // endchar (with four arguments: an accented character, not drawn here)
          width(true);
          if (stack.length >= 4) return false;
          out.close();
          return 'end';
        case 12: {
          const e = cs[i++];
          const s = stack;
          if (e === 35) { // flex
            curve(s[0], s[1], s[2], s[3], s[4], s[5]);
            curve(s[6], s[7], s[8], s[9], s[10], s[11]);
          } else if (e === 34) { // hflex
            const y0 = y;
            curve(s[0], 0, s[1], s[2], s[3], 0);
            curve(s[4], 0, s[5], y0 - y, s[6], 0);
          } else if (e === 36) { // hflex1: back to the starting height
            curve(s[0], s[1], s[2], s[3], s[4], 0);
            curve(s[5], 0, s[6], s[7], s[8], -(s[1] + s[3] + s[7]));
          } else if (e === 37) { // flex1: the last point moves along the longer side only
            const dx = s[0] + s[2] + s[4] + s[6] + s[8];
            const dy = s[1] + s[3] + s[5] + s[7] + s[9];
            curve(s[0], s[1], s[2], s[3], s[4], s[5]);
            if (Math.abs(dx) > Math.abs(dy)) curve(s[6], s[7], s[8], s[9], s[10], -dy);
            else curve(s[6], s[7], s[8], s[9], -dx, s[10]);
          } else {
            return false; // arithmetic and storage operators: not in fonts TeX sets
          }
          stack.length = 0;
          break;
        }
        default:
          return false;
      }
    }
    return true;
  };
  if (!run(code, 0)) return null;
  out.close();
  return out.contours;
}

// ------------------------------------------------------------ sfnt

function sfntTables(buf, offset) {
  const tag = buf.toString('latin1', offset, offset + 4);
  if (tag !== '\x00\x01\x00\x00' && tag !== 'OTTO' && tag !== 'true') return null;
  const n = buf.readUInt16BE(offset + 4);
  const tables = new Map();
  for (let i = 0; i < n; i++) {
    const at = offset + 12 + i * 16;
    tables.set(buf.toString('latin1', at, at + 4), [buf.readUInt32BE(at + 8), buf.readUInt32BE(at + 12)]);
  }
  return tables;
}

function parseSfnt(buf, face) {
  let offset = 0;
  if (buf.toString('latin1', 0, 4) === 'ttcf') {
    const faces = collectionFaces(buf);
    if (!faces[face]) return null;
    offset = faces[face].offset;
  }
  const tables = sfntTables(buf, offset);
  if (!tables) return null;
  if (tables.has('fvar') || tables.has('CFF2')) return null; // variable instances are not read here
  const head = tables.get('head');
  const upem = head ? buf.readUInt16BE(head[0] + 18) : 1000;
  const cff = tables.get('CFF ');
  if (cff) {
    const font = parseCff(buf.subarray(cff[0], cff[0] + cff[1]));
    if (!font) return null;
    // FreeType scales an OpenType CFF by the head table's em when the two agree
    return font.upem === upem && font.plainMatrix ? font : null;
  }
  const glyf = tables.get('glyf');
  const loca = tables.get('loca');
  if (!glyf || !loca || !head) return null;
  const longLoca = buf.readInt16BE(head[0] + 50) === 1;
  const count = longLoca ? loca[1] / 4 - 1 : loca[1] / 2 - 1;
  const where = (gid) => {
    if (gid < 0 || gid >= count) return null;
    const a = longLoca ? buf.readUInt32BE(loca[0] + gid * 4) : buf.readUInt16BE(loca[0] + gid * 2) * 2;
    const b = longLoca ? buf.readUInt32BE(loca[0] + gid * 4 + 4) : buf.readUInt16BE(loca[0] + gid * 2 + 2) * 2;
    return [glyf[0] + a, b - a];
  };
  return { kind: 'ttf', upem, buf, where };
}

// A TrueType glyph scaled as FreeType loads it unhinted: points in 26.6,
// each contour [[x, y, tag]]; a component's matrix applies to its scaled
// points, its offset is scaled on its own.
function ttfOutline(font, gid, xScale, yScale, depth = 0) {
  const at = font.where(gid);
  if (!at || depth > 8) return null;
  if (at[1] === 0) return [];
  const buf = font.buf;
  const p = at[0];
  const nContours = buf.readInt16BE(p);
  if (nContours >= 0) {
    const ends = [];
    for (let i = 0; i < nContours; i++) ends.push(buf.readUInt16BE(p + 10 + i * 2));
    const n = nContours ? ends[nContours - 1] + 1 : 0;
    let i = p + 10 + nContours * 2;
    i += 2 + buf.readUInt16BE(i);
    const flags = new Uint8Array(n);
    for (let k = 0; k < n;) {
      const f = buf[i++];
      flags[k++] = f;
      if (f & 8) {
        let r = buf[i++];
        while (r-- > 0 && k < n) flags[k++] = f;
      }
    }
    const xs = new Int32Array(n);
    const ys = new Int32Array(n);
    let v = 0;
    for (let k = 0; k < n; k++) {
      const f = flags[k];
      if (f & 2) { v += (f & 16) ? buf[i] : -buf[i]; i++; }
      else if (!(f & 16)) { v += buf.readInt16BE(i); i += 2; }
      xs[k] = v;
    }
    v = 0;
    for (let k = 0; k < n; k++) {
      const f = flags[k];
      if (f & 4) { v += (f & 32) ? buf[i] : -buf[i]; i++; }
      else if (!(f & 32)) { v += buf.readInt16BE(i); i += 2; }
      ys[k] = v;
    }
    const contours = [];
    let start = 0;
    for (const end of ends) {
      const pts = [];
      for (let k = start; k <= end; k++) pts.push([mulFix(xs[k], xScale), mulFix(ys[k], yScale), flags[k] & 1 ? 1 : 0]);
      contours.push(pts);
      start = end + 1;
    }
    return contours;
  }
  // composite
  const contours = [];
  let i = p + 10;
  for (;;) {
    const flags = buf.readUInt16BE(i);
    const glyph = buf.readUInt16BE(i + 2);
    i += 4;
    let a1;
    let a2;
    if (flags & 1) {
      a1 = flags & 2 ? buf.readInt16BE(i) : buf.readUInt16BE(i);
      a2 = flags & 2 ? buf.readInt16BE(i + 2) : buf.readUInt16BE(i + 2);
      i += 4;
    } else {
      a1 = flags & 2 ? buf.readInt8(i) : buf[i];
      a2 = flags & 2 ? buf.readInt8(i + 1) : buf[i + 1];
      i += 2;
    }
    let m = null; // 16.16
    const f2 = (at) => buf.readInt16BE(at) * 4;
    if (flags & 8) { const s = f2(i); m = [s, 0, 0, s]; i += 2; }
    else if (flags & 0x40) { m = [f2(i), 0, 0, f2(i + 2)]; i += 4; }
    else if (flags & 0x80) { m = [f2(i), f2(i + 2), f2(i + 4), f2(i + 6)]; i += 8; }
    const sub = ttfOutline(font, glyph, xScale, yScale, depth + 1);
    if (!sub) return null;
    if (m) {
      // FT_Vector_Transform: xx = m[0], yx = m[1], xy = m[2], yy = m[3] (F2Dot14 order: xscale, scale01, scale10, yscale)
      for (const c of sub) for (const pt of c) {
        const xx = pt[0];
        const yy = pt[1];
        pt[0] = mulFix(xx, m[0]) + mulFix(yy, m[2]);
        pt[1] = mulFix(xx, m[1]) + mulFix(yy, m[3]);
      }
    }
    let dx = 0;
    let dy = 0;
    if (flags & 2) {
      dx = a1;
      dy = a2;
      if (m && (flags & 0x800) && !(flags & 0x1000)) {
        dx = mulFix(dx, Math.round(Math.hypot(m[0], m[1])));
        dy = mulFix(dy, Math.round(Math.hypot(m[2], m[3])));
      }
      dx = mulFix(dx, xScale);
      dy = mulFix(dy, yScale);
    } else {
      // point matching: a point of the glyph so far meets a point of the component
      const before = contours.flat();
      const mine = sub.flat();
      if (!before[a1] || !mine[a2]) return null;
      dx = before[a1][0] - mine[a2][0];
      dy = before[a1][1] - mine[a2][1];
    }
    for (const c of sub) {
      for (const pt of c) { pt[0] += dx; pt[1] += dy; }
      contours.push(c);
    }
    if (!(flags & 0x20)) break;
  }
  return contours;
}

// ------------------------------------------------------------ the map file

let mapText = null;
let mapPath;
const kpseCache = new Map(); // name -> path | '' (looked up, not there)

// One kpsewhich for several names: it prints the path of each it finds, in
// order, and nothing for the others, so each path is matched by its name.
// Once per name for the life of the process; a font is read the first time
// a galley names it, before any keystroke asks for one of its glyphs.
function kpsewhich(...names) {
  const wanted = names.filter((name) => name && !kpseCache.has(name));
  if (wanted.length) {
    let found = [];
    try {
      found = execFileSync('kpsewhich', wanted, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] })
        .split(/\r?\n/).filter(Boolean);
    } catch (err) {
      found = String(err?.stdout ?? '').split(/\r?\n/).filter(Boolean); // (it exits 1 when any one is missing)
    }
    for (const name of wanted) kpseCache.set(name, found.find((p) => p === name || p.endsWith(`/${name}`) || p.endsWith(`\\${name}`)) ?? '');
  }
  return names.map((name) => kpseCache.get(name) ?? '');
}

/** The pdftex.map line LuaTeX's backend reads for TFM font `tfm`: { pfb, enc, slant, extend } or null. */
function mapEntry(tfm) {
  if (mapText === null) {
    mapPath ??= kpsewhich('pdftex.map')[0];
    try { mapText = mapPath ? '\n' + readFileSync(mapPath, 'latin1') : ''; } catch { mapText = ''; }
  }
  const at = mapText.indexOf(`\n${tfm} `);
  const atTab = mapText.indexOf(`\n${tfm}\t`);
  const start = at < 0 ? atTab : atTab < 0 ? at : Math.min(at, atTab);
  if (start < 0) return null;
  const line = mapText.slice(start + 1, mapText.indexOf('\n', start + 1) >>> 0);
  const quoted = /"([^"]*)"/.exec(line)?.[1] ?? '';
  const files = [...line.replace(/"[^"]*"/g, ' ').matchAll(/<{1,2}\[?\s*([^\s<"]+)/g)].map((m) => m[1]);
  const enc = files.find((f) => /\.enc$/i.test(f)) ?? null;
  const pfb = files.find((f) => /\.(pfb|pfa)$/i.test(f)) ?? null;
  const slant = Number(/(-?[\d.]+)\s+SlantFont/.exec(quoted)?.[1] ?? 0);
  const extend = Number(/(-?[\d.]+)\s+ExtendFont/.exec(quoted)?.[1] ?? 1);
  return { pfb, enc, slant, extend };
}

// `free`: the memory free as the document's root started (bytes).
export function prepareOpeningFonts(fonts, free = null) {
  primeOpeningFonts(fonts, kpseCache, mapEntry, kpsewhich, argumentLimit(free));
}

export function openingTwin(name) {
  return kpseCache.get(name);
}

function parseEnc(text) {
  const body = text.replace(/%[^\n]*/g, '');
  const vector = /\[([\s\S]*?)\]/.exec(body)?.[1] ?? '';
  return [...vector.matchAll(/\/([^\s/\[\]{}()<>]+)/g)].map((m) => m[1]);
}

// ------------------------------------------------------------ TFM and VF

const FIX = 2 ** 20;

// The widths of a TFM file, each a fraction of the font's size.
function parseTfmWidths(buf) {
  const lh = buf.readUInt16BE(2);
  const bc = buf.readUInt16BE(4);
  const ec = buf.readUInt16BE(6);
  const nw = buf.readUInt16BE(8);
  const info = 24 + lh * 4;
  const widths = info + (ec - bc + 1) * 4;
  const out = new Map();
  for (let c = bc; c <= ec; c++) {
    const wi = buf[info + (c - bc) * 4];
    if (wi > 0 && wi < nw) out.set(c, buf.readInt32BE(widths + wi * 4) / FIX);
  }
  return out;
}

// A virtual font: its fonts (`s` the size each is set at, a fraction of the
// virtual font's) and, for each character, the DVI it draws.
function parseVf(buf) {
  if (buf[0] !== 247 || buf[1] !== 202) return null;
  let at = 3 + buf[2] + 8;
  const fonts = new Map();
  const chars = new Map();
  let first = null;
  for (;;) {
    const op = buf[at];
    if (op >= 243 && op <= 246) {
      const n = op - 242;
      let k = 0;
      for (let i = 0; i < n; i++) k = k * 256 + buf[at + 1 + i];
      at += 1 + n;
      const scale = buf.readInt32BE(at + 4) / FIX;
      const a = buf[at + 12];
      const l = buf[at + 13];
      const name = buf.toString('latin1', at + 14 + a, at + 14 + a + l);
      fonts.set(k, { name, scale });
      first ??= k;
      at += 14 + a + l;
    } else if (op === 242) {
      const pl = buf.readUInt32BE(at + 1);
      chars.set(buf.readUInt32BE(at + 5), buf.subarray(at + 13, at + 13 + pl));
      at += 13 + pl;
    } else if (op < 242) {
      chars.set(buf[at + 1], buf.subarray(at + 5, at + 5 + op));
      at += 5 + op;
    } else {
      break; // post
    }
  }
  return { kind: 'vf', fonts, chars, first };
}

// ------------------------------------------------------------ fonts

// One parse per font file (and face) for the life of the process; a CJK
// OpenType file is megabytes, and its glyphs are read only when asked for.
const programs = new Map(); // key -> { stamp, font }
const prepared = new Map(); // registry font key -> ready | null
const tfmReady = new Map(); // TFM name -> ready | null (the fonts virtual fonts are made of)
const tfmWidths = new Map(); // TFM name -> Map(slot -> width) | null
const outlineCache = new Map(); // font|glyph|sizes -> path data | null
const MAX_CACHED = 50_000;

function loadProgram(file, face) {
  const key = `${file}#${face}`;
  const stamp = (() => { try { const st = statSync(file); return `${st.size}:${st.mtimeMs}`; } catch { return null; } })();
  if (!stamp) return null;
  const held = programs.get(key);
  if (held?.stamp === stamp) return held.font;
  let font = null;
  try {
    const buf = readFileSync(file);
    if (/\.(pfb|pfa)$/i.test(file)) font = parseType1(buf);
    else if (/\.cff$/i.test(file)) font = parseCff(buf);
    else if (/\.vf$/i.test(file)) font = parseVf(buf);
    else font = parseSfnt(buf, face);
  } catch {
    font = null;
  }
  programs.set(key, { stamp, font });
  return font;
}

/** A TFM font as the backend draws it: what pdftex.map names for it, or the
 * characters of the virtual font that stands in front of it. */
function resolveTfm(name) {
  if (tfmReady.has(name)) return tfmReady.get(name);
  tfmReady.set(name, null); // (a virtual font that names itself)
  let ready = null;
  const entry = mapEntry(name);
  const [vf, pfb, encPath] = kpsewhich(`${name}.vf`, entry?.pfb, entry?.enc);
  if (vf) {
    const font = loadProgram(vf, 0);
    if (font?.kind === 'vf') ready = { font, vf: true, name };
  } else if (pfb && !(entry.enc && !encPath)) {
    const font = loadProgram(pfb, 0);
    if (font?.kind === 'type1' && font.plainMatrix) {
      let encoding = font.encoding;
      if (entry.enc) {
        try { encoding = parseEnc(readFileSync(encPath, 'latin1')); } catch { encoding = null; }
      }
      if (encoding) ready = { font, encoding, byIndex: false, slant: entry.slant, extend: entry.extend, name, family: programFamily(pfb, font) };
    }
  }
  tfmReady.set(name, ready);
  return ready;
}

function widthsOf(name) {
  if (!tfmWidths.has(name)) {
    let widths = null;
    try {
      const [file] = kpsewhich(`${name}.tfm`);
      if (file) widths = parseTfmWidths(readFileSync(file));
    } catch { widths = null; }
    tfmWidths.set(name, widths);
  }
  return tfmWidths.get(name);
}

/** What draws the glyphs of `meta` (a galley font entry: file, name, sub, sl, xt, sq), or null. */
function resolveFontProgram(meta) {
  const file = meta?.file || '';
  if (file && /\.(otf|ttf|ttc|otc|cff)$/i.test(file)) {
    const face = Math.max(0, (Number(meta.sub) || 1) - 1);
    const font = loadProgram(file, face);
    // (luaotfload's slant, extend and squeeze, in thousandths, reach the
    // text matrix as a map file's do)
    return font && font.kind !== 'type1'
      ? { font, byIndex: true, slant: (Number(meta.sl) || 0) / 1000, extend: (Number(meta.xt) || 1000) / 1000,
        squeeze: (Number(meta.sq) || 1000) / 1000 } : null;
  }
  if (file || !meta?.name || /[:[\]/]/.test(meta.name)) return null;
  return resolveTfm(meta.name);
}

const fontMeta = new Map(); // registry font key -> its galley font entry
const glyphIndex = new Map(); // registry font key -> Map(slot -> glyph index)

/**
 * Read the font behind registry key `key`: once, the first time a galley
 * names it or a glyph of it is wanted. Null when it cannot be read here.
 */
export function prepareFontOutlines(key, meta = fontMeta.get(key)) {
  if (prepared.has(key)) return prepared.get(key);
  // (a render mode other than fill, stroke, or both: not an outline)
  let ready = null;
  if (meta && !(Number(meta.md) > 2)) {
    try { ready = resolveFontProgram(meta); } catch { ready = null; }
  }
  prepared.set(key, ready);
  return ready;
}

/** A font the engine registered (font-registry.js). `eager`: read it now. */
export function noteFontOutlines(key, meta, eager = false) {
  if (!fontMeta.has(key)) fontMeta.set(key, meta);
  if (eager) prepareFontOutlines(key, meta);
}

/** The glyph index of each slot of an OpenType font (a galley font entry's `gi`: slot, index, …). */
export function noteGlyphIndices(key, pairs) {
  if (!Array.isArray(pairs) || !pairs.length) return;
  let map = glyphIndex.get(key);
  if (!map) glyphIndex.set(key, map = new Map());
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    if (Number.isSafeInteger(pairs[i]) && Number.isSafeInteger(pairs[i + 1])) map.set(pairs[i], pairs[i + 1]);
  }
}

// The size the converter asks FreeType for, in 26.6: poppler's font matrix
// is the text matrix times the size the page sets (5 decimals in LuaTeX's
// PDF), and cairo rounds each of its two scales.
const size26 = (scale) => Math.floor(scale * 64 + 0.5);
const pdfSize = (bp) => Math.round(bp * 1e5) / 1e5;

// The path data of one glyph of a font that is not virtual.
function outlineOf(ready, sizeBp, glyph, expansion) {
  const { font } = ready;
  // The text matrix: a font wider by ExtendFont or by expansion, flatter by
  // squeeze, slanted by SlantFont. cairo takes width and height into the two
  // sizes and hands FreeType the slant as a transform of the scaled outline.
  const size = pdfSize(sizeBp);
  const wide = (ready.extend || 1) * (1 + (Number(expansion) || 0) / 1e6);
  const xSize = size26(size * wide);
  const ySize = size26(size * (ready.squeeze || 1));
  const shear = ready.slant ? trunc(ready.slant / (ready.squeeze || 1) * 65536) : 0;
  const cacheKey = `${programKeyOf(font)}|${glyph}|${xSize}|${ySize}|${shear}`;
  if (outlineCache.has(cacheKey)) return outlineCache.get(cacheKey);
  const xScale = divFix(xSize, font.upem);
  const yScale = divFix(ySize, font.upem);
  let contours;
  if (font.kind === 'ttf') {
    contours = ttfOutline(font, glyph, xScale, yScale);
  } else {
    const ps = font.kind === 'type1' ? type1Outline(font, glyph) : cffOutline(font, glyph);
    contours = ps?.map((c) => c.map(([x, y, tag]) => [mulFix(psUnits(x), xScale), mulFix(psUnits(y), yScale), tag]));
  }
  let d = null;
  if (contours) {
    // (cairo turns the glyph over before decomposing it)
    const flipped = contours.map((c) => ({ pts: c.map(([x, y, tag]) => [shear ? x + mulFix(y, shear) : x, -y, tag]) }));
    const path = decompose(flipped);
    if (path) d = pathData(path);
  }
  if (outlineCache.size >= MAX_CACHED) outlineCache.clear();
  outlineCache.set(cacheKey, d);
  return d;
}
const programIds = new WeakMap();
let programCount = 0;
const programKeyOf = (font) => {
  if (!programIds.has(font)) programIds.set(font, ++programCount);
  return programIds.get(font);
};

// ------------------------------------------------------------ the same glyphs as text
//
// A browser draws text heavier than a path (glyph-fonts.js), so beside its
// path each glyph says how it is set from a font the browser can be given: a
// Type 1 program as a font of all its glyphs (`programFontFile`, served under
// its family), an OpenType font as the file it is served as already, by glyph
// index. The path is what is drawn until that font has arrived, and where it
// cannot be had.
const programFiles = new Map(); // family -> .pfb
function programFamily(file, font) {
  if (font.glyphs.size > MAX_GLYPHS) return null;
  const family = outlineFamily(file);
  programFiles.set(family, file);
  return family;
}
const glyphCharacters = new WeakMap(); // a Type 1 font -> Map(glyph name -> its character in programFontFile's font)
function characterOf(font, name) {
  let map = glyphCharacters.get(font);
  if (!map) {
    map = new Map([...font.glyphs.keys()].map((glyph, i) => [glyph, String.fromCharCode(FIRST_CODE + i)]));
    glyphCharacters.set(font, map);
  }
  return map.get(name);
}

const unitContours = (contours) => contours.map((c) => c.map(([x, y, tag]) => [psUnits(x), psUnits(y), tag]));

/** The font served as `family`: all glyphs of a Type 1 program, or null. */
export function programFontFile(family) {
  const file = programFiles.get(family);
  const font = file ? loadProgram(file, 0) : null;
  if (font?.kind !== 'type1') return null;
  return outlineFont([...font.glyphs.keys()].map((name) => (pen) => {
    const contours = type1Outline(font, name);
    if (contours) drawContours(unitContours(contours), pen);
  }), font.upem);
}

// { family, ch, size, matrix }: `matrix` [a, c, d] where the text matrix does
// more than set the size (outlineOf): the glyph's y is downwards, as the page's.
// `family` is null for the font's own file: the registry knows what that is
// served as.
function settingOf(ready, sizeBp, glyph, expansion) {
  const ch = ready.byIndex ? indexCharacter(glyph) : characterOf(ready.font, glyph);
  if (!ch || (!ready.byIndex && !ready.family)) return null;
  const wide = (ready.extend || 1) * (1 + (Number(expansion) || 0) / 1e6);
  const squeeze = ready.squeeze || 1;
  const slant = ready.slant || 0;
  return { family: ready.byIndex ? null : ready.family, ch, size: pdfSize(sizeBp),
    matrix: wide === 1 && squeeze === 1 && !slant ? null : [wide, -slant, squeeze] };
}

// The pieces of one character of a virtual font: its DVI run with the
// fonts' sizes and the widths of their characters, as LuaTeX's backend
// draws it (vf_out).
function vfPieces(ready, sizeBp, slot, depth) {
  const { font } = ready;
  const code = font.chars.get(slot);
  if (!code || depth > 4) return null;
  const unit = sizeBp / FIX; // a DVI distance of the packet, in bp
  const pieces = [];
  let h = 0, v = 0, w = 0, x = 0, y = 0, z = 0;
  const stack = [];
  let current = font.first;
  const num = (at, n, signed) => {
    let value = 0;
    for (let i = 0; i < n; i++) value = value * 256 + code[at + i];
    if (signed && code[at] >= 128) value -= 2 ** (8 * n);
    return value;
  };
  const put = (c) => {
    const sub = font.fonts.get(current);
    if (!sub) return null;
    const subReady = resolveTfm(sub.name);
    const subSize = sizeBp * sub.scale;
    const inner = subReady ? piecesFor(subReady, subSize, c, null, 0, depth + 1) : null;
    if (!inner) return null;
    for (const piece of inner) {
      pieces.push(piece.rule
        ? { rule: [piece.rule[0] + h, piece.rule[1] + v, piece.rule[2], piece.rule[3]] }
        : { ...piece, x: piece.x + h, y: piece.y + v });
    }
    return (widthsOf(sub.name)?.get(c) ?? NaN) * subSize;
  };
  let i = 0;
  while (i < code.length) {
    const op = code[i++];
    if (op < 128 || (op >= 128 && op <= 131) || (op >= 133 && op <= 136)) {
      let c = op;
      const setting = op < 132;
      if (op >= 128) {
        const n = (op - (op <= 131 ? 127 : 132));
        c = num(i, n, false);
        i += n;
      }
      const advance = put(c);
      if (advance === null || !Number.isFinite(advance)) return null;
      if (setting) h += advance;
    } else if (op === 132 || op === 137) {
      const height = num(i, 4, true) * unit;
      const width = num(i + 4, 4, true) * unit;
      i += 8;
      // (TeX's rule: nothing without area)
      if (height > 0 && width > 0) pieces.push({ rule: [h, v - height, width, height] });
      if (op === 132) h += width;
    } else if (op === 138) {
      // nop
    } else if (op === 141) {
      stack.push([h, v, w, x, y, z]);
    } else if (op === 142) {
      [h, v, w, x, y, z] = stack.pop() ?? [h, v, w, x, y, z];
    } else if (op >= 143 && op <= 146) {
      const n = op - 142; h += num(i, n, true) * unit; i += n;
    } else if (op >= 147 && op <= 151) {
      const n = op - 147; if (n) { w = num(i, n, true) * unit; i += n; } h += w;
    } else if (op >= 152 && op <= 156) {
      const n = op - 152; if (n) { x = num(i, n, true) * unit; i += n; } h += x;
    } else if (op >= 157 && op <= 160) {
      const n = op - 156; v += num(i, n, true) * unit; i += n;
    } else if (op >= 161 && op <= 165) {
      const n = op - 161; if (n) { y = num(i, n, true) * unit; i += n; } v += y;
    } else if (op >= 166 && op <= 170) {
      const n = op - 166; if (n) { z = num(i, n, true) * unit; i += n; } v += z;
    } else if (op >= 171 && op <= 234) {
      current = op - 171;
    } else if (op >= 235 && op <= 238) {
      const n = op - 234; current = num(i, n, false); i += n;
    } else if (op >= 239 && op <= 242) {
      // a special: LuaTeX's PDF backend draws one that names it (a literal,
      // a colour) and passes over the others, such as the "Warning: missing
      // glyph" fontinst leaves beside a placeholder rule
      const n = op - 238;
      const length = num(i, n, false);
      const text = code.toString('latin1', i + n, i + n + length);
      i += n + length;
      if (/^\s*(pdf|color|ps|PSfile|header|papersize|background|transparen|opacity)/i.test(text)) return null;
    } else {
      return null;
    }
  }
  return pieces;
}

function piecesFor(ready, sizeBp, slot, index, expansion, depth = 0) {
  if (ready.vf) return expansion ? null : vfPieces(ready, sizeBp, slot, depth);
  let glyph;
  if (ready.byIndex) {
    if (!Number.isSafeInteger(index) || index < 0) return null;
    glyph = index;
  } else {
    glyph = ready.encoding?.[slot];
    if (!glyph || !ready.font.glyphs.has(glyph)) return null;
  }
  const d = outlineOf(ready, sizeBp, glyph, expansion);
  return d === null ? null : [{ d, x: 0, y: 0, set: settingOf(ready, sizeBp, glyph, expansion) }];
}

/**
 * The glyph TeX set as the backend draws it: [{ d, x, y, set }] (the path
 * data pdftocairo writes for the glyph, at its place from the character's
 * origin, y downwards; `set`: the same glyph as text, settingOf, or null)
 * and [{ rule: [x, top, w, h] }] (a virtual font's rules). One piece for a
 * font that is not virtual. `slot` is the character TeX set;
 * `index` the font's glyph index (an OpenType font; noteGlyphIndices by
 * default). `expansion` is the glyph's expansion_factor (millionths), which
 * the backend draws as a font that much wider. Null when the font cannot be
 * read here or has no such glyph.
 */
export function glyphPieces(key, sizeBp, slot, index = null, expansion = 0) {
  if (!(sizeBp > 0)) return null;
  const ready = prepared.has(key) ? prepared.get(key) : fontMeta.has(key) ? prepareFontOutlines(key) : null;
  if (!ready) return null;
  if (ready.byIndex) index ??= glyphIndex.get(key)?.get(slot) ?? null;
  return piecesFor(ready, sizeBp, slot, index, expansion);
}

/** The outline pdftocairo writes for one glyph that is not virtual: the
 * inside of its `<g id="glyph-…">` ('' for one without ink), or null. */
export function glyphOutlineSvg(key, sizeBp, slot, index = null, expansion = 0) {
  const pieces = glyphPieces(key, sizeBp, slot, index, expansion);
  if (!pieces || pieces.length !== 1 || pieces[0].rule) return null;
  return pieces[0].d ? `<path d="${pieces[0].d}"/>` : '';
}

// ------------------------------------------------------------ cmap

// The character map of one face: slot -> glyph index, or null. Only the
// table is kept, not the file it came from.
function parseCmap(buf, face) {
  let offset = 0;
  if (buf.toString('latin1', 0, 4) === 'ttcf') {
    const faces = collectionFaces(buf);
    if (!faces[face]) return null;
    offset = faces[face].offset;
  }
  const at = sfntTables(buf, offset)?.get('cmap');
  if (!at) return null;
  const table = Buffer.from(buf.subarray(at[0], at[0] + at[1]));
  const count = table.readUInt16BE(2);
  let best = null;
  let rank = -1;
  for (let i = 0; i < count; i++) {
    const platform = table.readUInt16BE(4 + i * 8);
    const encoding = table.readUInt16BE(6 + i * 8);
    const sub = table.readUInt32BE(8 + i * 8);
    if (sub + 2 > table.length) continue;
    const format = table.readUInt16BE(sub);
    const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    const r = !unicode ? -1 : format === 12 ? 2 : format === 4 ? 1 : -1;
    if (r > rank) { rank = r; best = { sub, format }; }
  }
  if (!best) return null;
  const { sub } = best;
  if (best.format === 12) {
    const groups = table.readUInt32BE(sub + 12);
    return (cp) => {
      let lo = 0;
      let hi = groups - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const g = sub + 16 + mid * 12;
        const start = table.readUInt32BE(g);
        if (cp < start) hi = mid - 1;
        else if (cp > table.readUInt32BE(g + 4)) lo = mid + 1;
        else return table.readUInt32BE(g + 8) + cp - start;
      }
      return 0;
    };
  }
  const segs = table.readUInt16BE(sub + 6) / 2;
  const ends = sub + 14;
  const starts = ends + segs * 2 + 2;
  const deltas = starts + segs * 2;
  const ranges = deltas + segs * 2;
  return (cp) => {
    if (cp > 0xffff) return 0;
    for (let k = 0; k < segs; k++) {
      if (cp > table.readUInt16BE(ends + k * 2)) continue;
      const start = table.readUInt16BE(starts + k * 2);
      if (cp < start) return 0;
      const delta = table.readInt16BE(deltas + k * 2);
      const range = table.readUInt16BE(ranges + k * 2);
      if (!range) return (cp + delta) & 0xffff;
      const g = table.readUInt16BE(ranges + k * 2 + range + (cp - start) * 2);
      return g ? (g + delta) & 0xffff : 0;
    }
    return 0;
  };
}

const cmaps = new Map(); // registry font key -> lookup | null

/**
 * Whether the browser, given this OpenType font's own file, draws the glyph
 * TeX set for `slot`: the font's character map sends the slot to the glyph
 * index TeX used (a galley font entry's `gi`, noteGlyphIndices). Base-mode
 * features (the script style of a math font, oldstyle figures) set another
 * glyph under the same character. Null when TeX's index is not known.
 */
export function cmapAgrees(key, slot) {
  const gid = glyphIndex.get(key)?.get(slot);
  if (gid === undefined) return null;
  const lookup = cmapOf(key);
  return !!lookup && lookup(slot) === gid;
}

/** Whether the font served for an OpenType font has its glyphs by index:
 * they are added to the map it has (glyph-fonts.js glyphIndexFont). */
export const servedByIndex = (key) => !!cmapOf(key);

function cmapOf(key) {
  if (!cmaps.has(key)) {
    const meta = fontMeta.get(key);
    let lookup = null;
    try {
      if (meta?.file && /\.(otf|ttf|ttc|otc)$/i.test(meta.file)) lookup = parseCmap(readFileSync(meta.file), Math.max(0, (Number(meta.sub) || 1) - 1));
    } catch { lookup = null; }
    cmaps.set(key, lookup);
  }
  return cmaps.get(key);
}

// (exported for the outline tests)
export const _internal = { parseType1, parseCff, parseSfnt, type1Outline, cffOutline, ttfOutline, decompose, svgOfPath, mapEntry, parseEnc, fixedToStr, size26, resolveFontProgram, parseCmap, parseVf, parseTfmWidths };
