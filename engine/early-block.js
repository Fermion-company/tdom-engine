// What was typed in a chapter of a long book, on the paper of its last Build,
// before the chapter is laid out (docs/10 §10.4v). A chapter's pages come when
// the walk has gone from its first block to the reader's: seconds, on a book
// whose blocks are heavy. The one block typed in needs none of the others: it
// is set by itself from the document's root, as it was and as it is. As it was
// it must be the ink the Build's page has (early-ink.js); where it is, the
// rows that changed are shown there, and what stands below them moves. Where
// it is not (a number the chapter counts, a macro it defines, a text changed
// since the Build), nothing is shown and the reader waits as before.
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { execFile } from './proc.js';
import { documentBounds, segmentBody } from './segmenter.js';
import { documentBodyRange } from './checkpoint/subfile.js';
import { trace } from './checkpoint/reopen-trace.js';
import { countsBefore, countsOfLabels, namedIn, namesOf, numbered, theoremsOf } from './early-counts.js';
import { textSplice } from './text-splice.js';
import { boxesOf } from './pdf-boxes.js';
import { blankRow, changedRows, decodePng, inkColumns, inkUntil, pageWords, placesOf } from './early-ink.js';

const execute = promisify(execFile);
/** Pixels to a point: a stroke of small type is a pixel wide. */
const SCALE = 2;
/** Blocks one edit may touch (a paragraph broken in two, or joined). */
const MOST_BLOCKS = 3;
/** How long one block may take by itself. */
const SET_MS = 5000;

const picture = async (pdf, page, signal) => {
  const { stdout } = await execute('pdftocairo',
    ['-png', '-r', String(72 * SCALE), '-singlefile', '-f', String(page), '-l', String(page), pdf, '-'],
    { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: SET_MS, signal });
  return decodePng(stdout);
};
// The sheets drawn last, of whichever chapter asked: one that opens hands over
// to one Live moves to within a second, and both look at the same sheets.
// Told apart by the Build as well: the next one is written to the same path.
const SHEETS = new Map(), MOST_SHEETS = 4, SHEETS_MS = 30000;
let forget = null;
export async function sheetPicture(pdf, sheet) {
  const { mtimeMs, size } = await stat(pdf), key = `${mtimeMs} ${size} ${sheet} ${pdf}`;
  const made = SHEETS.get(key) ?? picture(pdf, sheet);
  SHEETS.delete(key);
  SHEETS.set(key, made);
  for (const old of SHEETS.keys()) if (SHEETS.size > MOST_SHEETS) SHEETS.delete(old);
  made.catch(() => { if (SHEETS.get(key) === made) SHEETS.delete(key); });
  clearTimeout(forget);
  forget = setTimeout(() => SHEETS.clear(), SHEETS_MS);
  forget.unref();
  return made;
}
// The names the last Build asked for defined (its .aux, and those that reads).
let named = null;
function buildNames(pdf) {
  const read = async (file, depth) => {
    const text = await readFile(file, 'utf8').catch(() => ''), out = [text];
    if (depth < 2) for (const [, inner] of text.matchAll(/^\\@input\{([^{}]+\.aux)\}/gm)) out.push(await read(path.resolve(path.dirname(file), inner), depth + 1));
    return out.join('\n');
  };
  const aux = pdf.replace(/\.pdf$/i, '.aux');
  return stat(aux).then(({ mtimeMs, size }) => {
    const key = `${mtimeMs} ${size} ${aux}`;
    if (named?.key !== key) named = { key, names: read(aux, 0).then(namesOf) };
    return named.names;
  }).catch(() => namesOf(''));
}

const words = async (pdf, from, to, signal) => {
  const run = async (args) => (await execute('pdftotext', args, { maxBuffer: 64 * 1024 * 1024, timeout: SET_MS, signal })).stdout;
  return pageWords(await boxesOf(run, pdf, { range: ['-f', String(from), '-l', String(to)] }));
};

/** What the sheets of a chapter (`from` to `to`) have around the text column
 * { left, right, top, bottom }. `sheets`: those that have beside it what
 * others of their side have there (thumb tabs), not notes of the text.
 * `over`: by sheet, where words of the text reach past its head or its foot,
 * [x, y, w, h]. `said`: by sheet, the words of its head and of its foot.
 * `offset`: how much more the number printed on most of them is than their
 * place in the paper, null when they have none. `pages`: how many the paper
 * has. */
export async function aroundText(pdf, { from, to, pages }, { left, right, top, bottom }) {
  const first = Math.max(1, from - 2), all = await words(pdf, first, Math.min(pages, to + 2));
  const outside = (w) => (w.x + w.r) / 2 < left || (w.x + w.r) / 2 > right;
  const beside = all.map((sheet) => sheet.filter((w) => w.b > top && w.y < bottom && outside(w)));
  const near = (w) => (o) => o.text === w.text && Math.abs(o.x - w.x) < 3 && Math.abs(o.y - w.y) < 3;
  const sheets = [], over = {}, said = {}, votes = new Map();
  const plain = (list) => list.map((w) => w.text).join(' ').normalize('NFKC');
  const ends = all.map((sheet) => ({ h: plain(sheet.filter((w) => w.b <= top + 2)), f: plain(sheet.filter((w) => w.y >= bottom - 2)) }));
  ends.forEach(({ h, f }, k) => {
    for (const n of new Set(`${h} ${f}`.match(/\d+/g))) votes.set(n - first - k, (votes.get(n - first - k) ?? 0) + 1);
  });
  const [most, next] = [...votes].sort((a, b) => b[1] - a[1]);
  const offset = most && most[1] * 2 > all.length && !(next?.[1] === most[1]) ? most[0] : null;
  for (let k = Math.max(0, from - first); k < all.length && first + k <= to; k++) {
    said[first + k] = ends[k];
    if (beside[k].every((w) => beside.some((other, m) => m !== k && (m - k) % 2 === 0 && other.some(near(w))))) sheets.push(first + k);
    const past = all[k].filter((w) => !outside(w) && (w.y < top && w.b > top + 2 || w.y < bottom - 2 && w.b > bottom));
    if (past.length) over[first + k] = past.map((w) => [w.x - 1, w.y - 1, w.r - w.x + 2, w.b - w.y + 3]);
  }
  return { sheets, over, said, offset };
}

/** The blocks an edit of one file touches, as one text before and after:
 * { idx, was, now, above, around }, null when they cannot be told (`above`: the
 * text before them, `around`: the same with the blocks beside them, null where
 * one of those counts, `headed`: with the heading right above them, if any). The
 * engine may have either text cut in blocks, or one typed in between. */
export function touched(engine, file, before, after) {
  const real = path.resolve(file), { blocks } = engine, cut = engine.sourceText(real);
  if (typeof cut !== 'string') return null;
  // (in places of the text the blocks were cut from; two equal texts change nowhere)
  const [a, gone] = textSplice(before, cut), [b, less] = textSplice(cut, after);
  const spans = [before !== cut && [a, a + gone + cut.length - before.length], after !== cut && [b, b + less]].filter(Boolean);
  if (!spans.length) return null;
  const start = Math.min(...spans.map((s) => s[0])), end = Math.max(...spans.map((s) => s[1]));
  const own = (k) => blocks[k] && !blocks[k].sourceParts && path.resolve(engine.docDir, blocks[k].file ?? engine.file) === real;
  let first = -1, last = -1;
  for (let k = 0; k < blocks.length; k++) {
    if (!own(k)) continue;
    if (first < 0 || blocks[k].start <= start) first = k;
    last = k;
    if (blocks[k].end >= end) break;
  }
  if (first < 0 || last < first || last - first >= MOST_BLOCKS) return null;
  if (!(blocks[first].start <= start && blocks[last].end >= end)) return null;
  for (let k = first; k <= last; k++) if (cut.slice(blocks[k].start, blocks[k].end).trim() !== blocks[k].text.trim()) return null;
  // (outside of what differs the texts are the same, counted from either end)
  const both = (from, to) => ({ idx: from, was: before.slice(blocks[from].start, blocks[to].end + before.length - cut.length),
    now: after.slice(blocks[from].start, blocks[to].end + after.length - cut.length) });
  const at = both(first, last);
  const above = (k) => before.slice(0, blocks[k].start);
  const headed = own(first - 1) && HEADING.test(blocks[first - 1].text) ? { ...both(first - 1, last), above: above(first - 1) } : null;
  // (a heading alone is little to find a place by: with the block beyond it)
  const next = (k, step) => (own(k + step) ? HEADING.test(blocks[k + step].text) && own(k + 2 * step) ? k + 2 * step : k + step : k);
  const around = (from, to) => ({ ...both(from, to), above: above(from) });
  const from = next(first, -1), to = next(last, 1), wide = [next(from, -1), next(to, 1)];
  return { ...at, above: above(first), headed, around: to > last ? around(from, to) : null,
    wider: to > last && (wide[0] < from || wide[1] > to) ? around(...wide) : null };
}

const cutText = (engine, text) => {
  const { start, end } = documentBodyRange(text) ?? { start: 0, end: text.length };
  return segmentBody(text.slice(start, end), start, { literalEnvs: documentBounds(engine.getSource()).literalEnvs });
};

/** A block that is a heading: the first paragraph after one may have no indent. */
const HEADING = /^\s*\\(?:part|chapter|(?:sub)*section)(?![A-Za-z])/;

/** Blocks a place may take in, between two the Build's text has as well. */
const MOST_CHANGED = 6;

/** The place [start, end) of a file's text `now`, where the file was changed
 * since the Build that read `built`: { was, now, above, headed }, all that lies between the
 * nearest blocks on either side that stand once in both texts. Null when they
 * are too far, or in another order. */
export function sincePaper(engine, built, now, start, end) {
  const old = cutText(engine, built), cut = cutText(engine, now);
  const told = (list) => {
    const at = new Map();
    list.forEach((seg, k) => { const text = seg.text.trim(); at.set(text, at.has(text) ? -1 : k); });
    return at;
  };
  const inOld = told(old), inCut = told(cut);
  const same = (k) => { const text = cut[k].text.trim(); return inCut.get(text) === k ? inOld.get(text) ?? -1 : -1; };
  // (typed between two blocks: both)
  const next = cut.findIndex((seg) => seg.end >= start), last = cut.findLastIndex((seg) => seg.start <= end);
  if (next < 0 || last < 0) return null;
  let i = Math.min(next, last) - 1, j = Math.max(next, last) + 1;
  while (i >= 0 && same(i) < 0) i--;
  while (j < cut.length && same(j) < 0) j++;
  let a = i < 0 ? -1 : same(i), b = j < cut.length ? same(j) : old.length;
  if (b === a + 1) {
    // a paragraph the Build does not have at all: with the one it follows, or stands before
    if (i >= 0 && !COUNTED.test(cut[i].text)) i--, a--;
    else if (j < cut.length && !COUNTED.test(cut[j].text)) j++, b++;
  }
  if (b < a + 2 || j < i + 2 || b - a - 1 > MOST_CHANGED || j - i - 1 > MOST_CHANGED) return null;
  const from = (o, c) => ({ was: built.slice(old[o].start, old[b - 1].end), now: now.slice(cut[c].start, cut[j - 1].end),
    above: built.slice(0, old[o].start) });
  return { ...from(a + 1, i + 1), headed: a >= 0 && i >= 0 && HEADING.test(old[a].text) ? from(a, i) : null };
}

/** A chapter the engine is not opening, for EarlyBlocks to ask as it asks the
 * engine: `text` cut in blocks, each set from the roots the engine has. */
export function chapterAside(engine, file, text) {
  return { docDir: engine.docDir, file: engine.file, geometry: engine.geometry, getSource: () => engine.getSource(),
    sourceText: (name) => (name === file ? text : undefined),
    blocks: cutText(engine, text).map((seg) => ({ ...seg, file })),
    setApart: (idx, now, timeout) => engine.setApart(0, now, timeout) };
}

const lastBaseline = (items) => {
  let at = 0, base = 0;
  for (const it of items) {
    if (it.k === 'box') {
      base = at + (it.h ?? 0);
      at = base + (it.d ?? 0);
    } else if (it.k === 'glue' || it.k === 'kern') at += it.a ?? 0;
  }
  return base;
};

const lastInk = (p, from, to, foot = p.h) => {
  let y = foot;
  while (y > 0 && blankRow(p, y - 1, from, to)) y--;
  return y;
};

// Whether all of a block that a sheet has room for stands on it at (dx, dy).
// Whether row y is blank between two columns but for what runs down past it: the
// line a box has at its side, the ground it stands on. Longer than a line of
// text is high, of one colour.
const RUN = 22 * SCALE;
function clearRow(p, y, from, to) {
  if (blankRow(p, y, from, to)) return true;
  if (y < 0 || y >= p.h) return true;
  const like = (i, j) => [0, 1, 2].every((k) => Math.abs(p.px[i + k] - p.px[j + k]) <= 8);
  for (let x = Math.max(0, from); x < Math.min(p.w, to); x++) {
    const i = (y * p.w + x) * 3;
    if (p.px[i] >= 250 && p.px[i + 1] >= 250 && p.px[i + 2] >= 250) continue;
    let top = y, foot = y + 1;
    while (top > 0 && foot - top < RUN && like(i, ((top - 1) * p.w + x) * 3)) top--;
    while (foot < p.h && foot - top < RUN && like(i, (foot * p.w + x) * 3)) foot++;
    if (foot - top < RUN) return false;
  }
  return true;
}

function standsOn({ was, page, dx, dy, geo }) {
  const H = lastInk(was.pic, 0, was.pic.w), cols = inkColumns(was.pic, 0, H), column = columnFoot(geo);
  if (!cols) return false;
  const [from, to] = cols, above = Math.round((column - geo.textheight - dy) * SCALE);
  let top = Math.max(0, above), foot = Math.min(H, Math.round((column + 4 - dy) * SCALE));
  if (above > 0) while (top < H && !clearRow(was.pic, top, from, to)) top++;
  if (foot < H) while (foot > top && !clearRow(was.pic, foot - 1, from, to)) foot--;
  return top < foot && inkUntil(was.pic, page, { top, foot, from, to, dx: Math.round(dx * SCALE), dy: Math.round(dy * SCALE) }) >= foot;
}

// Room for what stands above a block's own top.
const UNDER = '\\hbox{}\\nobreak\\vskip\\paperheight ';

// How far the lines of one block stand from where they do set by themselves.
const APART = 36;

// Whether `place` has the part of a block that breaks across two sheets which
// `first`, the place of most of it, has no room for, and the line typed in
// stands there with the whole of the line above it or below it. (The items of
// a list are further apart on the first sheet: not all of it is at one distance.)
function standsBeside({ was, now, page, place: { sheet, dx, dy }, first, geo }) {
  const H = lastInk(was.pic, 0, was.pic.w), cols = inkColumns(was.pic, 0, H), rows = changedRows(was.pic, now.pic);
  if (!cols || !rows) return false;
  const at = rows.top / SCALE + first.dy, column = columnFoot(geo);
  if (!(sheet === first.sheet - 1 && at < column - geo.textheight + APART) && !(sheet === first.sheet + 1 && at > column - APART)) return false;
  const [from, to] = cols, lines = [];
  for (let y = 0; y < H; y++) {
    if (clearRow(was.pic, y, from, to)) continue;
    const top = y;
    while (y < H && !clearRow(was.pic, y, from, to)) y++;
    if (y - top > 4 * SCALE) lines.push([top, y]);
  }
  const k = lines.findIndex(([, foot]) => foot > rows.top);
  const there = (a, b) => a && b && inkUntil(was.pic, page, { top: a[0], foot: b[1], from, to, dx: Math.round(dx * SCALE), dy: Math.round(dy * SCALE) }) >= b[1];
  if (k < 0) return false;
  if (there(lines[k - 1], lines[k]) || there(lines[k], lines[k + 1])) return true;
  // (or it is the one line the sheet before has at its foot)
  return sheet < first.sheet && there(lines[k], lines[k]) &&
    clearRows(page, Math.round(dy * SCALE) + lines[k][1], Math.round(column * SCALE), from + Math.round(dx * SCALE), to + Math.round(dx * SCALE));
}

/** The band of a page `now` takes in place of `was`, in points of the page:
 * { x, y, width, height, delta, bottom, cut, image }, [] when nothing shows,
 * null when the page does not have `was`. */
export function bandOf({ was, now, page, dx, dy, geo }) {
  const rows = changedRows(was.pic, now.pic);
  if (!rows) return [];
  const px = Math.round(dx * SCALE), py = Math.round(dy * SCALE);
  const wasFoot = lastInk(was.pic, 0, was.pic.w, Math.ceil(was.height * SCALE) + 1);
  const nowFoot = lastInk(now.pic, 0, now.pic.w, Math.ceil(now.height * SCALE) + 1);
  const moved = now.base - was.base, delta = Math.abs(moved) < 0.3 ? 0 : moved;
  const all = [inkColumns(was.pic, rows.top, wasFoot), inkColumns(now.pic, rows.top, nowFoot)].filter(Boolean);
  if (!all.length) return null;
  const from = Math.min(...all.map((c) => c[0])), to = Math.max(...all.map((c) => c[1]));
  // whole lines: from the blank row above the first change to the one below the last
  let top = rows.top;
  while (top > 0 && !(clearRow(was.pic, top - 1, from, to) && clearRow(now.pic, top - 1, from, to)) &&
      rows.top - top < 20 * SCALE) top--;
  if (inkUntil(was.pic, page, { top, foot: rows.top, from, to, dx: px, dy: py }) < rows.top) top = rows.top;
  let foot = delta ? wasFoot : Math.min(rows.foot, wasFoot);
  if (!delta) while (foot < wasFoot && !(clearRow(was.pic, foot, from, to) && clearRow(now.pic, foot, from, to))) foot++;
  const until = inkUntil(was.pic, page, { top, foot, from, to, dx: px, dy: py });
  let left = foot;
  if (until < foot) {
    // the rest of the block is on the next sheet: nothing stands below the last line here
    left = until;
    const end = Math.min(page.h, Math.round(columnFoot(geo) * SCALE)), bare = (y) => clearRows(page, y + py, end, from + px, to + px);
    // (the line at a box's side ends with the last line there, a little above its foot)
    let line = until;
    while (line < foot && !clearRow(was.pic, line, from, to)) line++;
    const whole = line - until <= 3 * SCALE && bare(until + 2);
    while (!whole && left > top && !clearRow(was.pic, left - 1, from, to)) left--;
    if (left <= rows.top || !whole && !bare(left)) return null;
  }
  return band({ now, page, dx, dy, geo, from, to, delta, top: dy + top / SCALE, end: dy + left / SCALE,
    foot: dy + (delta ? nowFoot : foot) / SCALE });
}

/** The same where the text has changed since the Build, so that the page has
 * no such block: `now` is set with the blocks before and after it, and what
 * the page has between the lines above and the lines below that are still the
 * same gives way to what the text has there (`source`: the block's
 * text, `pages`: the words of the chapter's sheets, `rows`: what of the picture was typed just now, which the page cannot have). */
export function frameOf({ now, page, pages, geo }) {
  const cols = inkColumns(now.pic, 0, lastInk(now.pic, 0, now.pic.w));
  if (!cols) return null;
  const [from, to] = cols, ends = endsOn({ now, page, around: now.around, pages, geo, from, to });
  const kept = ({ head, tail }) => head.foot - head.top + tail.foot - tail.top;
  const pairs = ends.heads.flatMap((head) => ends.tails.map((tail) => ({ head, tail })))
    .filter(({ head, tail }) => tail.top > head.top && tail.foot > head.foot).sort((a, b) => kept(b) - kept(a));
  for (const { head, tail } of pairs) {
    const gap = between(now, head, tail, from, to);
    if (!gap) continue;
    let { top } = gap;
    const { foot } = gap, end = tail.dy + foot / SCALE, moved = head.dy - tail.dy;
    // (between two paragraphs that stood together the blank under the one and
    // the blank over the other are the same rows of the page: taken once)
    for (let left = Math.round((head.dy - end) * SCALE + top); left > 0 && top > head.top && blankRow(now.pic, top - 1, from, to); left--) top--;
    const y = head.dy + top / SCALE;
    if (end < y - 1) continue;
    if (!edited(now, top, foot, textIn(now.around, y, end, from / SCALE + head.dx, to / SCALE + head.dx))) continue;
    return band({ now, page, dx: head.dx, dy: head.dy, geo, from, to, delta: Math.abs(moved) < 0.3 ? 0 : moved,
      top: y, end: Math.max(y, end), foot: head.dy + foot / SCALE });
  }
  return null;
}

/** The same for a text the Build has at the foot of one sheet and the head of
 * the next, `on` and `next` ({ page, around: its words }): { next: whether it
 * is the next sheet that shows what was typed, row }. */
export function brokenFrameOf({ now, on, next, pages, geo }) {
  const cols = inkColumns(now.pic, 0, lastInk(now.pic, 0, now.pic.w));
  if (!cols) return null;
  const [from, to] = cols, { heads } = endsOn({ now, ...on, pages, geo, from, to }), { tails } = endsOn({ now, ...next, pages, geo, from, to });
  const column = columnFoot(geo), above = column - geo.textheight;
  for (const head of heads) for (const tail of tails) {
    if (Math.abs(head.dx - tail.dx) > 0.1 && geo.evensidemargin === geo.oddsidemargin) continue;
    const gap = between(now, head, tail, from, to);
    if (!gap) continue;
    const { top } = gap, y = head.dy + top / SCALE;
    let { foot } = gap;
    // (the blank over the page's first line is as blank as the one here)
    while (tail.dy + foot / SCALE < above && foot < tail.foot && blankRow(now.pic, foot, from, to)) foot++;
    const end = tail.dy + foot / SCALE;
    const a = Math.max(0, Math.round(from + head.dx * SCALE)), b = Math.min(on.page.w, Math.round(to + head.dx * SCALE));
    if (noteRule(on.page, Math.round(y * SCALE), Math.round(column * SCALE), a, b, geo) !== null) continue;
    const goes = [textIn(on.around, y, column, a / SCALE, b / SCALE), textIn(next.around, above, end, from / SCALE + tail.dx, to / SCALE + tail.dx)];
    if (!edited(now, top, foot, goes.join(''))) continue;
    // the whole lines there is room for (what hangs below the last one's baseline has some too)
    const room = Math.min(foot, Math.round((column + 4 - head.dy) * SCALE));
    // (none, when the same text began on the next sheet before)
    const pushed = !goes[0].trim() && goes[1].trim() && textIn(now.words, top / SCALE, foot / SCALE).trim().split(' ')[0] === goes[1].trim().split(' ')[0];
    let cut = pushed ? top : room;
    if (cut < foot) while (cut > top && !blankRow(now.pic, cut - 1, from, to)) cut--;
    cut = Math.max(cut, top);
    if (cut > now.typed * SCALE) {
      return { next: false, row: band({ now, page: on.page, dx: head.dx, dy: head.dy, geo, from, to, delta: 0,
        top: y, end: column + 4, foot: head.dy + cut / SCALE }) };
    }
    // (the first line there stands where the page's first line does)
    const line = (words) => {
      const first = words.reduce((least, w) => (!least || w.b < least.b ? w : least), null);
      return first && Math.max(...words.filter((w) => w.y < (first.y + first.b) / 2).map((w) => w.b));
    };
    const stands = line(next.around.filter((w) => (w.y + w.b) / 2 > above && w.r > from / SCALE + tail.dx && w.x < to / SCALE + tail.dx));
    const comes = line(now.words.filter((w) => (w.y + w.b) / 2 * SCALE > cut));
    if (!stands || !comes) continue;
    const dy = stands - comes, moved = dy - tail.dy;
    while (cut < foot && blankRow(now.pic, cut, from, to)) cut++;
    const start = Math.min(dy + cut / SCALE - 1, above + 2);
    return { next: true, row: band({ now, page: next.page, dx: tail.dx, dy, geo, from, to, delta: Math.abs(moved) < 0.3 ? 0 : moved,
      top: start, end: Math.max(start, end), foot: dy + foot / SCALE }) };
  }
  return null;
}

// The words of a picture as they are read: by lines, each from its left.
function readingOrder(words) {
  const middle = (w) => (w.y + w.b) / 2, lines = [];
  for (const w of words.toSorted((a, b) => middle(a) - middle(b))) {
    if (lines.length && middle(w) - middle(lines.at(-1)[0]) < 4) lines.at(-1).push(w);
    else lines.push([w]);
  }
  return lines.flatMap((line) => line.sort((a, b) => a.x - b.x));
}

// The middle of the line of `now` where its words are first others than those
// of `was` (points): what comes before may be broken in other lines.
function typedIn(was, now) {
  const plain = (w) => w.text.replace(/-$/, ''), before = readingOrder(was.words).map(plain).join(''), words = readingOrder(now.words);
  let at = 0;
  const first = words.find((w) => {
    const text = plain(w), same = before.startsWith(text, at);
    at += text.length;
    return !same;
  });
  return first ? (first.y + first.b) / 2 : null;
}

// Where the first lines and the last lines of `now` stand on a page as they
// stand here: { heads, tails } of { top, foot, dx, dy }, rows of the picture.
function endsOn({ now, page, around, pages, geo, from, to }) {
  const H = lastInk(now.pic, 0, now.pic.w), places = placesOf(now.words, around).filter((p) => Math.abs(p.dx) < 0.1).slice(0, 6);
  // the rows around a word that stand on the page as they stand here
  const run = (place, word) => {
    const same = (y) => y >= 0 && y < H && inkUntil(now.pic, page,
      { top: y, foot: y + 1, from, to, dx: Math.round(place.dx * SCALE), dy: Math.round(place.dy * SCALE) }) > y;
    let top = Math.round(((word.y + word.b) / 2) * SCALE), foot = top;
    while (same(top - 1)) top--;
    while (same(foot)) foot++;
    if (foot <= top) return null;
    // (lines the chapter has in more than one place, a frame every entry opens with, tell no place)
    const has = now.words.filter((w) => (w.y + w.b) / 2 * SCALE > top && (w.y + w.b) / 2 * SCALE < foot);
    const most = pages.flatMap((words) => placesOf(has, words).slice(0, 2)).sort((a, b) => b.votes - a.votes);
    if (most.length > 1 && most[1].votes === most[0].votes) return null;
    return { top, foot, dy: place.dy, dx: place.dx };
  };
  // (the outermost line may print what a run by itself does not know, the
  // number of a reference: then one of the next three)
  const outermost = (place, at) => {
    for (let k = 0, lines = 0, y = null; k < at.length && lines < 4; k++) {
      if (y !== null && Math.abs(at[k].y - y) < 4) continue;
      y = at[k].y;
      lines++;
      const found = run(place, at[k]);
      if (found) return found;
    }
    return null;
  };
  const ends = places.map((place) => {
    const at = now.words.filter((w) => around.some((o) => o.text === w.text &&
      Math.abs(o.x - w.x - place.dx) < 0.1 && Math.abs(o.y - w.y - place.dy) < 0.1)).sort((a, b) => a.y - b.y);
    return { head: outermost(place, at), tail: outermost(place, at.toReversed()) };
  });
  // (the lines above from their first, those below to their last, or from and
  // to the page's, or most of them: a listing whose lines repeat stands on
  // itself a line or two away)
  let first = 0;
  while (blankRow(now.pic, first, from, to)) first++;
  const most = (head) => Math.max(first, (columnFoot(geo) - geo.textheight - head.dy + 20) * SCALE);
  const least = (tail) => Math.min(H, (columnFoot(geo) - tail.dy - 20) * SCALE);
  const share = ({ top, foot }, a, b) => (foot - top) / (b - a) > 0.6;
  return { heads: ends.map((e) => e.head).filter((head) => head && (head.top <= most(head) || share(head, first, now.rows.top))),
    tails: ends.map((e) => e.tail).filter((tail) => tail && (tail.foot >= least(tail) || share(tail, now.rows.top, H))) };
}

// The rows of `now` between the lines above and those below, in whole lines;
// null when what was typed is not there.
function between(now, head, tail, from, to) {
  let foot = Math.max(tail.top, head.top), top = Math.min(head.foot, foot);
  while (top > head.top && !blankRow(now.pic, top - 1, from, to)) top--;
  while (foot < tail.foot && !blankRow(now.pic, foot, from, to)) foot++;
  while (top > now.rows.top && blankRow(now.pic, top - 1, from, to)) top--;
  return top > now.rows.top || foot <= now.rows.top ? null : { top, foot };
}

// Whether `goes`, a text of the page, is what the rows top..foot of `now` were before they were edited.
function edited(now, top, foot, goes) {
  const comes = textIn(now.words, top / SCALE, foot / SCALE);
  if (!comes || shareOf(comes, now.source) < LIKE || goes && shareOf(goes, comes) < LIKE) return false;
  const numbers = comes.match(NUMBER) ?? [];
  return !(goes.match(NUMBER) ?? []).some((n) => !numbers.includes(n));
}

/** What keeps a box that may break whole where it is with others taller than a page. */
const TALL = '\\vsize=4000pt\\relax\\textheight=\\vsize\\ifdim\\pagegoal<\\maxdimen\\pagegoal=\\vsize\\fi ';

/** How much of a text there must be in another for the one to be the other, edited. */
const LIKE = 0.6;
const NUMBER = /(?<![A-Za-z\d.])\d+(?:\.\d+)*/g;
/** What a run by itself numbers by a count of its own, not the chapter's. */
const COUNTED = /\\(?:part|chapter|(?:sub)*section|(?:sub)?paragraph|caption|label|footnote|item|refstepcounter)\b|\\begin\s*\{(?:equation|align|gather|multline|eqnarray|enumerate|figure|table)\}/;

// (a number may be broken at the end of a line)
const textIn = (words, top, foot, from = -Infinity, to = Infinity) => words
  .filter((w) => (w.y + w.b) / 2 > top && (w.y + w.b) / 2 < foot && w.r > from && w.x < to)
  .reduce((text, w, k, all) => text + (k && /\d$/.test(text) && w.y > (all[k - 1].y + all[k - 1].b) / 2 ? '' : ' ') + w.text, '');
// The part of one text's letters another has.
function shareOf(text, other) {
  const left = new Map();
  for (const c of other) left.set(c, (left.get(c) ?? 0) + 1);
  let all = 0, had = 0;
  for (const c of text) {
    if (!/[\p{L}\p{N}]/u.test(c)) continue;
    all++;
    const n = left.get(c) ?? 0;
    if (n > 0) {
      had++;
      left.set(c, n - 1);
    }
  }
  return all ? had / all : 0;
}

const columnFoot = (geo) => 72 + (geo.voffset ?? 0) + geo.topmargin + geo.headheight + geo.headsep + geo.textheight;

// The page from `top` to `end` gives way to the picture of `now`, laid at
// (dx, dy), down to `foot`; what stands below it moves by `delta`.
function band({ now, page, dx, dy, geo, from, to, delta, top: y, end, foot }) {
  const x0 = Math.min(from / SCALE + dx, delta ? 72 + (geo.hoffset ?? 0) + geo.oddsidemargin + Math.min(0, dx) : Infinity) - 1;
  const x1 = Math.max(to / SCALE + dx, delta ? x0 + 2 + geo.textwidth : 0) + 1;
  let bottom = end, cut = end;
  if (delta) {
    // The page's own text below moves with it, up to the notes at its foot;
    // a line that has no room left there is on the next page.
    const column = Math.round(columnFoot(geo) * SCALE);
    const a = Math.max(0, Math.floor(x0 * SCALE)), b = Math.min(page.w, Math.ceil(x1 * SCALE));
    const most = Math.min(page.h, column + 2 * SCALE), start = Math.round(end * SCALE);
    const note = noteRule(page, start, most, a, b, geo);
    let last = lastInk(page, a, b, note ?? most);
    const room = Math.max(last, Math.min(note ?? most, column));
    while (last > start && last + delta * SCALE > room) {
      while (last > start && !blankRow(page, last - 1, a, b)) last--;
      while (last > start && blankRow(page, last - 1, a, b)) last--;
    }
    bottom = room / SCALE;
    cut = Math.max(end, last / SCALE);
  }
  // (glyphs, paths and lines: a row of a paper known by its outlines has them, reopen-outlines.js)
  return { x: x0, y, width: x1 - x0, height: end - y, delta, bottom, cut, glyphs: [], paths: [], sizes: [], lines: [],
    foot: Math.min(delta ? bottom : end, foot),
    image: { svg: now.svg, x: dx, y: dy, width: now.width, height: now.drawn } };
}

function clearRows(p, top, foot, from, to) {
  for (let y = Math.max(0, top); y < foot; y++) if (!clearRow(p, y, from, to)) return false;
  return true;
}

// The rule over a page's footnotes: thin, from the text's left edge, shorter
// than the column. The row above it, null when the page has none.
function noteRule(p, top, foot, a, b, geo) {
  for (let y = Math.max(1, top); y < foot; y++) {
    const cols = inkColumns(p, y, y + 1, a, b), width = cols ? cols[1] - cols[0] : 0;
    if (width < geo.textwidth * SCALE * 0.2 || width > geo.textwidth * SCALE * 0.7 || cols[0] - a > 4 * SCALE) continue;
    let solid = true;
    for (let x = cols[0] + 1; solid && x < cols[1] - 1; x++) solid = p.px[(y * p.w + x) * 3] < 200;
    if (solid && blankRow(p, y - 3, a, b) && blankRow(p, y + 3, a, b)) return y - 2;
  }
  return null;
}

// How much of a source around the caret says which sheet it is on, and the
// length of the pieces of its letters looked for there.
const NEAR = 300, GRAM = 8;

/** Which of `pages` (the words of each) likely has the text around `offset` of
 * a source, its place in the list, -1 when none has. Read off the letters
 * alone, before any TeX runs: only good for what to draw ahead. */
export function likelyPage(text, offset, pages) {
  const letters = (s) => s.replace(/[^\p{L}\p{N}]+/gu, '');
  const near = letters(text.slice(Math.max(0, offset - NEAR), offset + NEAR).replace(/(?<!\\)%.*/g, '').replace(/\\[\p{L}@]+\*?/gu, ' '));
  const grams = new Set();
  for (let i = 0; i + GRAM <= near.length; i++) grams.add(near.slice(i, i + GRAM));
  let best = -1, most = Math.max(1, grams.size / 4);
  pages.forEach((page, k) => {
    const all = letters(page.map((w) => w.text).join(''));
    let votes = 0;
    for (const gram of grams) if (all.includes(gram)) votes++;
    if (votes >= most) [best, most] = [k, votes + 1];
  });
  return best;
}

/** The sheets of the last Build one chapter is on, and what was set to stand on them. */
export class EarlyBlocks {
  // `chapters`: the sheets of the book's other chapters, file to { from, to }.
  // `textOf(file)`: its text as the Build read it, null when that is not known.
  // `counts`: { file, counters } what the Build had counted where the chapter's
  // own file begins (early-counts.js). `files`: which files the chapters read
  // themselves (chapter-files.js).
  constructor({ engine, pdf, from, to, work, file = null, chapters = null, counts = null, files = null, textOf = async () => null }) {
    Object.assign(this, { engine, pdf, from, to, work, chapters, counts, files, textOf });
    this.asked = new Map();
    if (file) void this.newer(file);
    this.controller = new AbortController();
    this.made = new Map();
  }

  // What to ask of `file`, whose text at the open is `text`: this, or its own
  // chapter's sheets when the book opens with another. A file a chapter reads
  // is asked by itself, on that chapter's sheets: the engine need not have
  // come to it, and may not cut it in blocks at all (a picture).
  of(file, text) {
    const real = path.resolve(file);
    let sheets = this.chapters?.get(real);
    if (!sheets) {
      const chapter = this.files?.chapterOf(real);
      if (!chapter || chapter === real) return this;
      sheets = this.chapters?.get(chapter) ?? (this.read ??= { from: this.from, to: this.to, counts: this.counts });
    }
    const asides = sheets.asides ??= new Map();
    if (!asides.has(real)) {
      asides.set(real, new EarlyBlocks({ ...sheets, pdf: this.pdf, work: this.work, file: real, files: this.files, textOf: this.textOf,
        engine: chapterAside(this.engine, real, text) }));
    }
    return asides.get(real);
  }

  // The same for a chapter and the files it reads, file to what was asked, to
  // go on when this is closed (Live goes to that chapter), with all that was
  // set for them; null when nothing was asked.
  handOver(chapter) {
    const sheets = this.chapters?.get(path.resolve(chapter)), asides = sheets?.asides;
    if (asides) sheets.asides = null;
    return asides ?? null;
  }

  close() {
    this.closed = true;
    for (const sheets of [this.read, ...this.chapters?.values() ?? []]) for (const early of sheets?.asides?.values() ?? []) early.close();
    this.controller.abort();
    this.made.clear();
    if (this.dir) void this.dir.then((dir) => rm(dir, { recursive: true, force: true })).catch(() => {});
  }

  words() {
    return this.text ??= words(this.pdf, this.from, this.to, this.controller.signal);
  }

  page(sheet) {
    return sheetPicture(this.pdf, sheet);
  }

  // The sheet the caret is likely on and those beside it (a block may break
  // across two, or share its words with the next), drawn while TeX is not ready
  // to set the block: placing it needs them, and each takes as long to draw.
  async drawAhead(text, offset) {
    const pages = await this.words(), k = likelyPage(text, offset, pages);
    if (this.closed || k < 0) return;
    await Promise.all([k, k + 1, k - 1].filter((at) => pages[at]).map((at) => this.page(this.from + at)));
  }

  // A text set by itself: its picture, its words, and the drawing to show.
  set(idx, text, keep = false) {
    const known = this.made.get(text);
    if (known) return known;
    const job = (async () => {
      const made = await this.engine.setApart(idx, text, SET_MS);
      const chunk = made?.chunks?.length === 1 ? made.chunks[0] : null;
      if (!chunk?.editPdf || made.floats?.length || this.closed) return null;
      const dir = await (this.dir ??= mkdtemp(path.join(this.work, 'early-')));
      const file = path.join(dir, `${this.serial = (this.serial ?? 0) + 1}.pdf`);
      await writeFile(file, chunk.editPdf);
      const [pic, [text0]] = await Promise.all([picture(file, chunk.editPage, this.controller.signal),
        words(file, chunk.editPage, chunk.editPage, this.controller.signal)]);
      void rm(file, { force: true }).catch(() => {});
      return pic && { pic, words: text0 ?? [], svg: chunk.svg, width: chunk.wBp, height: chunk.hBp,
        drawn: chunk.hBp + (chunk.belowBp ?? 0), base: lastBaseline(made.items) };
    })().catch((error) => { trace?.('apart', { idx, error: String(error?.message ?? error).slice(0, 200) }); return null; });
    if (keep) {
      for (const old of this.made.keys()) if (this.made.size > 3) this.made.delete(old);
      this.made.set(text, job);
      // (one that could not be made is tried again: the walk may have been in its way)
      void job.then((made) => { if (!made && this.made.get(text) === job) this.made.delete(text); });
    }
    return job;
  }

  // Whether what the chapter of `file` starts to count from is known.
  countsFor(file) {
    const real = path.resolve(file);
    return !!this.counts && (this.files?.chapterOf(real) ?? real) === this.counts.file;
  }

  // A text of `file` that prints numbers, behind what counts them: `above`, the
  // file's text up to there, as the Build read it.
  // (and what it names of the book as the Build had it).
  async numbered(file, above, ...texts) {
    const real = path.resolve(file), names = await buildNames(this.pdf);
    const source = this.engine.getSource();
    const theorems = this.theorems ??= theoremsOf(source.slice(0, documentBounds(source).preamble.end));
    const known = texts.some((text) => numbered(text, theorems)), labelled = known ? [] : countsOfLabels(texts[0], names);
    const counted = this.countsFor(real) && (known || labelled.length)
      ? countsBefore(this.files?.above(real, above) ?? above, this.counts.counters, theorems) : '';
    return texts.map((text) => counted + countsBefore('', labelled, theorems) + namedIn(text, names) + text);
  }

  // The caret's block as the paper has it, before anything is typed there.
  async lead(file, text, offset) {
    const { engine } = this;
    const real = path.resolve(file);
    const idx = engine.blocks.findIndex((b) => !b.sourceParts && path.resolve(engine.docDir, b.file ?? engine.file) === real && b.end >= offset);
    const block = engine.blocks[idx];
    if (!block || text.slice(block.start, block.end).trim() !== block.text.trim()) return;
    const built = await this.textOf(real);
    const since = typeof built === 'string' && built !== text ? sincePaper(engine, built, text, offset, offset) : null;
    const [was, pages] = await Promise.all([this.numbered(real, since?.above ?? text.slice(0, block.start),
      since?.was ?? text.slice(block.start, block.end)).then(([one]) => this.set(idx, one, true)), this.words()]);
    const best = was && this.places(was, pages)[0];
    if (best && !this.closed) await this.page(best.sheet);
  }

  places(was, pages) {
    const found = [];
    pages.forEach((page, k) => {
      for (const place of placesOf(was.words, page).slice(0, 2)) found.push({ sheet: this.from + k, ...place });
    });
    const least = Math.max(1, Math.min(4, was.words.length / 4));
    const likely = found.sort((a, b) => b.votes - a.votes);
    const best = likely.filter((p) => p.votes >= least).slice(0, 3);
    // (the rest of a block that breaks across two sheets, a line or two)
    const rest = best.length && likely.find((p) => p.sheet === best[0].sheet + 1);
    return rest && !best.includes(rest) ? [...best, rest] : best;
  }

  /** This as the paper of an opening (reopen-session.js): the host has the
   * Build's PDF on screen, `pdf` by its hash, while the chapter opens.
   * `stand(request, run)` runs `run` once the document's roots stand. */
  async open(pdf, stand) {
    const early = this;
    const bytes = await readFile(this.pdf).catch(() => null);
    if (!bytes || this.closed || createHash('sha256').update(bytes).digest('hex') !== pdf) return null;
    void this.words().catch(() => {});
    return {
      saved: { paper: { pdf } },
      papers: [],
      close: () => this.close(),
      lead: (request, file, text, offset) => {
        // (another chapter's sheets are not known before its text is cut)
        const real = path.resolve(file), chapter = this.files?.chapterOf(real) ?? real;
        if (!this.chapters?.has(real) && !this.chapters?.has(chapter)) void this.drawAhead(text, offset).catch(() => { /* drawn when asked for */ });
        return stand(request, () => this.of(file, text).lead(file, text, offset));
      },
      // the rows for the one file typed in: { patches } or { reason }
      async rows(request, changed) {
        if (!changed.length) return { patches: [] };
        if (changed.length > 1) return { reason: 'files' };
        let reason = 'checkpoint';
        const { file, open, now } = changed[0];
        const made = await stand(request, (current) => early.of(file, open).patchFor(file, open, now, { current, why: (r) => { reason = r; } }));
        if (!made) return { reason };
        this.papers[made.page - 1] = made.size;
        return { patches: made.rows.length ? [{ page: made.page, rows: made.rows }] : [] };
      },
    };
  }

  /** What the page shows for an edit of `file` from `before` (its text on the
   * paper) to `after`: { page, rows }, null and `why` told when it cannot. */
  async patchFor(file, before, after, { current = () => true, why = () => {} } = {}) {
    const not = (reason) => { why(reason); return null; };
    const at = touched(this.engine, file, before, after);
    if (!at) return not('blocks');
    const built = await this.textOf(path.resolve(file));
    if (typeof built === 'string' && built !== before) {
      const [start, gone] = textSplice(before, after);
      const since = sincePaper(this.engine, built, after, start, start + gone + after.length - before.length);
      const made = since && await this.placed({ idx: at.idx, ...since }, file, current, not);
      if (made || this.closed || !current()) return made?.over ? await this.framed(at, file, current) ?? made : made;
    }
    let last = null;
    const made = await this.placed(at, file, current, (reason) => { last = reason; return not(reason); });
    if (made?.over) return await this.framed(at, file, current) ?? made;
    if (made || this.closed || !current()) return made;
    // (the blocks beside it tell the one from the other)
    if (last === 'twice') return await this.framed(at, file, current) ?? not(last);
    if (!await this.newer(file)) return not(last);
    // (`before`, `after`: the block could not be set, which may do in a moment)
    // (the block beside it was changed as well: with those beyond)
    return await this.framed(at, file, current) ?? await this.framed({ around: at.wider, now: at.wider?.now }, file, current) ?? not(last);
  }

  // Two texts of one place, the first of which the paper has.
  async placed(at, file, current, not) {
    let why = null;
    const made = await this.placedAs(at, file, current, (reason) => { why = reason; return null; });
    if (made || why !== 'ink' || !at.headed) return made ?? not(why);
    return this.placedAs({ idx: at.idx, ...at.headed }, file, current, not);
  }

  async placedAs(at, file, current, not, under = '') {
    const { geometry: geo } = this.engine, [before, after] = (await this.numbered(file, at.above, at.was, at.now)).map((text) => under + text);
    const [was, now, pages] = await Promise.all([this.set(at.idx, before, true), this.set(at.idx, after), this.words()]);
    if (this.closed || !current()) return not('superseded');
    if (!was || !now) return not(was ? 'after' : 'before');
    let found = null;
    const places = this.places(was, pages), [first] = places;
    // (the lines of one block, stretched apart)
    const beside = (place) => place.sheet === first.sheet && Math.abs(place.dy - first.dy) < APART;
    // (when none of the block's places has the line typed in: that of the lines around it)
    const near = () => {
      const rows = first && changedRows(was.pic, now.pic);
      if (!rows) return [];
      const y = rows.top / SCALE, within = (top, foot) => was.words.filter((w) => w.b > top && w.y < foot);
      const by = (words, least, sheets) => sheets.flatMap((k) => placesOf(words, pages[first.sheet + k - this.from] ?? []).slice(0, 1)
        .filter((place) => place.votes >= least).map((place) => ({ sheet: first.sheet + k, ...place, near: true })));
      const lines = within(y - 14, y + 30), line = within(y + 4, y + 8), found = by(lines, Math.max(3, lines.length / 3), [0, -1, 1]);
      // (one line may be a word or two)
      if (!found.some((place) => place.sheet < first.sheet) && line.reduce((n, w) => n + w.text.length, 0) >= 6) {
        found.push(...by(line, Math.max(1, line.length * 0.6), [-1]));
      }
      return found.sort((a, b) => b.votes - a.votes);
    };
    const all = places.slice();
    for (const place of all) {
      const { sheet, dx, dy, votes } = place;
      if (found && votes < found.votes) break;
      const page = await this.page(sheet);
      if (this.closed || !current()) return not('superseded');
      // (a short last line stands under many a paragraph)
      const row = page && (!place.near && votes === first.votes || beside(place) || standsOn({ was, page, dx, dy, geo }) || standsBeside({ was, now, page, place, first, geo })) && bandOf({ was, now, page, dx, dy, geo });
      if (!row && !found && place === places.at(-1)) all.push(...near());
      if (!row) continue;
      // (the same block twice in the chapter: which one was typed in is not known)
      if (found) return not('twice');
      // (over: the line typed in went past the foot of the sheet)
      found = { votes, page: sheet, rows: [].concat(row), size: { w: page.w / SCALE, h: page.h / SCALE },
        over: row.foot < dy + typedIn(was, now) };
    }
    // (a table's caption may stand higher than the box it is in: what is above that is cut off)
    if (!found && !under && [was, now].some(({ pic }) => !blankRow(pic, 0))) return this.placedAs(at, file, current, not, UNDER);
    return found ?? not('ink');
  }

  // The same by the blocks around it: on the page of an older text than the one
  // the chapter opened with, and past the foot of a sheet.
  async framed({ around, now: source }, file, current) {
    if (!around || !this.countsFor(file) && COUNTED.test(around.now)) return null;
    const [was, now] = await Promise.all((await this.numbered(file, around.above, around.was, around.now)).map((text, k) => this.set(around.idx, TALL + text, k === 0)));
    if (!was || !now || this.closed || !current()) return null;
    const rows = changedRows(was.pic, now.pic);
    if (!rows) return null;
    // (a picture a part of a pixel higher has other pixels, of the same ink)
    const typed = inkUntil(was.pic, now.pic, { ...rows, from: 0, to: now.pic.w, dx: 0, dy: 0 });
    if (typed < rows.foot) rows.top = typed;
    const pages = await this.words(), sheets = this.places(now, pages).map((place) => place.sheet), { geometry: geo } = this.engine;
    const on = async (sheet) => ({ page: await this.page(sheet), around: pages[sheet - this.from] });
    const shown = (sheet, page, row) => ({ page: sheet, rows: [row], size: { w: page.w / SCALE, h: page.h / SCALE } });
    for (const sheet of sheets) {
      const { page, around: words } = await on(sheet);
      if (this.closed || !current()) return null;
      const row = page && frameOf({ now: { ...now, source, rows, around: words }, page, pages, geo });
      if (row) return shown(sheet, page, row);
    }
    for (const sheet of sheets.filter((k) => sheets.includes(k + 1))) {
      const [one, next] = await Promise.all([on(sheet), on(sheet + 1)]);
      if (this.closed || !current()) return null;
      const made = one.page && next.page && brokenFrameOf({ now: { ...now, source, rows, typed: typedIn(was, now) ?? rows.top / SCALE + 1 }, on: one, next, pages, geo });
      if (made) return shown(sheet + (made.next ? 1 : 0), (made.next ? next : one).page, made.row);
    }
    return null;
  }

  // Whether a file was saved after the Build (asked before what is typed now is).
  newer(file) {
    if (!this.asked.has(file)) {
      this.asked.set(file, Promise.all([stat(this.pdf), stat(file)])
        .then(([paper, typed]) => typed.mtimeMs > paper.mtimeMs, () => false));
    }
    return this.asked.get(file);
  }
}

/** How long the blocks of a chapter Live moves to may take to be cut. */
const CUT_MS = 10000;
/** How long after its text is laid out its pages may still wait for pictures. */
const DRAWN_MS = 8000;

/** What is typed in a chapter Live has moved to, while the Build's sheets
 * stand for its pages (web/app.js syncChapterMove). `texts`: file to text at
 * the move; `publish({ page, rows, size })` for each patch that can be shown. */
export class MovedChapter {
  constructor({ sheets, texts, publish }) {
    Object.assign(this, { sheets, texts, publish });
  }

  // until the engine has the blocks of a file the chapter reads: `ask()` gives null as long as it has not
  async cut(ask) {
    for (const until = performance.now() + CUT_MS; !this.closed && performance.now() < until; await delay(30)) {
      const at = ask();
      if (at) return at;
    }
    return null;
  }

  // The reader's place, before anything is typed there.
  async lead(file, offset) {
    const text = this.texts.get(file);
    if (typeof text !== 'string') return;
    const sheets = this.sheets.of(file, text);
    void sheets.drawAhead(text, offset).catch(() => { /* drawn when asked for */ });
    if (await this.cut(() => sheets.engine.blocks.some((b) => path.resolve(sheets.engine.docDir, b.file ?? sheets.engine.file) === file && b.end >= offset))) {
      if (!this.wanted) await sheets.lead(file, text, offset);
    }
  }

  typed(file, now) {
    if (this.closed || typeof this.texts.get(file) !== 'string' || this.texts.get(file) === now && !this.wanted) return;
    // (typed in two files: which of the two the reader looks at is not known)
    if (this.wanted && this.wanted.file !== file) return this.close();
    this.wanted = { file, now };
    if (!this.busy) void this.paint();
  }

  async paint() {
    this.busy = true;
    for (let done = null; !this.closed && done !== this.wanted;) {
      done = this.wanted;
      const { file, now } = done, before = this.texts.get(file), sheets = this.sheets.of(file, before);
      // (back to what the sheets have: nothing stands on them)
      let made = now === before ? { page: null, rows: [], size: null } : null, why = null;
      // (a block that could not be set is tried again: the engine may just be taking the move up)
      for (let left = 3, again = true; !made && again && left > 0 && !this.closed; left--) {
        if (left < 3) await delay(400);
        again = false;
        made = await this.cut(() => this.wanted !== done || touched(sheets.engine, file, before, now))
          .then((at) => at && at !== true && sheets.patchFor(file, before, now,
            { why: (reason) => { why = reason; again = reason === 'before' || reason === 'after'; } }))
          .catch(() => null);
        trace?.('moved', { page: made?.page ?? null, why: made ? null : why, again, current: this.wanted === done });
        if (this.wanted !== done) break;
      }
      if (made && !this.closed) this.publish(made);
    }
    this.busy = false;
  }

  // The text is laid out: its own pages show from here on what is typed.
  settle() {
    this.timer ??= setTimeout(() => { this.drawn = true; this.close(); }, DRAWN_MS);
    this.timer.unref?.();
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.sheets.close();
  }
}
