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
import { textSplice } from './text-splice.js';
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
const words = async (pdf, from, to, signal) => {
  const { stdout } = await execute('pdftotext', ['-bbox', '-f', String(from), '-l', String(to), pdf, '-'],
    { maxBuffer: 64 * 1024 * 1024, timeout: SET_MS, signal });
  return pageWords(stdout);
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
 * { idx, was, now, around }, null when they cannot be told (`around`: the
 * same with the blocks beside them, null where one of those counts). The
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
  const counted = COUNTED.test(at.now) || !own(last + 1) || COUNTED.test(blocks[last + 1].text);
  return { ...at, around: counted ? null : both(own(first - 1) && !COUNTED.test(blocks[first - 1].text) ? first - 1 : first, last + 1) };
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
  while (top > 0 && !(blankRow(was.pic, top - 1, from, to) && blankRow(now.pic, top - 1, from, to)) &&
      rows.top - top < 20 * SCALE) top--;
  if (inkUntil(was.pic, page, { top, foot: rows.top, from, to, dx: px, dy: py }) < rows.top) top = rows.top;
  let foot = delta ? wasFoot : Math.min(rows.foot, wasFoot);
  if (!delta) while (foot < wasFoot && !(blankRow(was.pic, foot, from, to) && blankRow(now.pic, foot, from, to))) foot++;
  const until = inkUntil(was.pic, page, { top, foot, from, to, dx: px, dy: py });
  let left = foot;
  if (until < foot) {
    // the rest of the block is on the next sheet: nothing stands below the last line here
    left = until;
    while (left > top && !blankRow(was.pic, left - 1, from, to)) left--;
    const end = Math.min(page.h, Math.round(columnFoot(geo) * SCALE));
    if (left <= rows.top || !blankRows(page, left + py, end, from + px, to + px)) return null;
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
  const H = lastInk(now.pic, 0, now.pic.w), cols = inkColumns(now.pic, 0, H);
  if (!cols) return null;
  const [from, to] = cols, places = placesOf(now.words, now.around).filter((p) => Math.abs(p.dx) < 0.1).slice(0, 6);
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
  const ends = places.map((place) => {
    const at = now.words.filter((w) => now.around.some((o) => o.text === w.text &&
      Math.abs(o.x - w.x - place.dx) < 0.1 && Math.abs(o.y - w.y - place.dy) < 0.1)).sort((a, b) => a.y - b.y);
    return { head: run(place, at[0]), tail: run(place, at.at(-1)) };
  });
  const kept = ({ head, tail }) => head.foot - head.top + tail.foot - tail.top;
  // (the lines above from their first, those below to their last or the page's:
  // a listing whose lines repeat stands on itself a line or two away)
  let first = 0;
  while (blankRow(now.pic, first, from, to)) first++;
  const least = (tail) => Math.min(H, (columnFoot(geo) - tail.dy - 20) * SCALE);
  const pairs = ends.flatMap(({ head }) => ends.map(({ tail }) => ({ head, tail })))
    .filter(({ head, tail }) => head && tail && head.top <= first && tail.foot >= least(tail) && tail.top > head.top && tail.foot > head.foot)
    .sort((a, b) => kept(b) - kept(a));
  for (const { head, tail } of pairs) {
    let foot = Math.max(tail.top, head.top), top = Math.min(head.foot, foot);
    while (top > head.top && !blankRow(now.pic, top - 1, from, to)) top--;
    while (foot < tail.foot && !blankRow(now.pic, foot, from, to)) foot++;
    if (top > now.rows.top || foot <= now.rows.top) continue;
    const y = head.dy + top / SCALE, end = tail.dy + foot / SCALE, moved = head.dy - tail.dy;
    if (end < y - 1) continue;
    const comes = textIn(now.words, top / SCALE, foot / SCALE), goes = textIn(now.around, y, end, from / SCALE + head.dx, to / SCALE + head.dx);
    if (!comes || shareOf(comes, now.source) < LIKE || goes && shareOf(goes, comes) < LIKE) continue;
    const numbers = comes.match(NUMBER) ?? [];
    if ((goes.match(NUMBER) ?? []).some((n) => !numbers.includes(n))) continue;
    return band({ now, page, dx: head.dx, dy: head.dy, geo, from, to, delta: Math.abs(moved) < 0.3 ? 0 : moved,
      top: y, end: Math.max(y, end), foot: head.dy + foot / SCALE });
  }
  return null;
}

/** How much of a text there must be in another for the one to be the other, edited. */
const LIKE = 0.6;
const NUMBER = /\d+(?:\.\d+)*/g;
/** What a run by itself numbers by a count of its own, not the chapter's. */
const COUNTED = /\\(?:part|chapter|(?:sub)*section|(?:sub)?paragraph|caption|label|footnote|item|refstepcounter)\b|\\begin\s*\{(?:equation|align|gather|multline|eqnarray|enumerate|figure|table)\}/;

const textIn = (words, top, foot, from = -Infinity, to = Infinity) => words
  .filter((w) => (w.y + w.b) / 2 > top && (w.y + w.b) / 2 < foot && w.r > from && w.x < to).map((w) => w.text).join(' ');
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

function blankRows(p, top, foot, from, to) {
  for (let y = Math.max(0, top); y < foot; y++) if (!blankRow(p, y, from, to)) return false;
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

/** The sheets of the last Build one chapter is on, and what was set to stand on them. */
export class EarlyBlocks {
  constructor({ engine, pdf, from, to, work, file = null }) {
    Object.assign(this, { engine, pdf, from, to, work });
    this.asked = new Map();
    if (file) void this.newer(file);
    this.controller = new AbortController();
    this.pages = new Map();
    this.made = new Map();
  }

  close() {
    this.closed = true;
    this.controller.abort();
    this.pages.clear();
    this.made.clear();
    if (this.dir) void this.dir.then((dir) => rm(dir, { recursive: true, force: true })).catch(() => {});
  }

  words() {
    return this.text ??= words(this.pdf, this.from, this.to, this.controller.signal);
  }

  page(sheet) {
    if (!this.pages.has(sheet)) {
      for (const old of this.pages.keys()) if (this.pages.size > 1) this.pages.delete(old);
      this.pages.set(sheet, picture(this.pdf, sheet, this.controller.signal));
    }
    return this.pages.get(sheet);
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
    })().catch(() => null);
    if (keep) {
      for (const old of this.made.keys()) if (this.made.size > 3) this.made.delete(old);
      this.made.set(text, job);
      // (one that could not be made is tried again: the walk may have been in its way)
      void job.then((made) => { if (!made && this.made.get(text) === job) this.made.delete(text); });
    }
    return job;
  }

  // The caret's block as the paper has it, before anything is typed there.
  async lead(file, text, offset) {
    const { engine } = this;
    const real = path.resolve(file);
    const idx = engine.blocks.findIndex((b) => !b.sourceParts && path.resolve(engine.docDir, b.file ?? engine.file) === real && b.end >= offset);
    const block = engine.blocks[idx];
    if (!block || text.slice(block.start, block.end).trim() !== block.text.trim()) return;
    const [was, pages] = await Promise.all([this.set(idx, text.slice(block.start, block.end), true), this.words()]);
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
      lead: (request, file, text, offset) => stand(request, () => this.lead(file, text, offset)),
      // the rows for the one file typed in: { patches } or { reason }
      async rows(request, changed) {
        if (!changed.length) return { patches: [] };
        if (changed.length > 1) return { reason: 'files' };
        let reason = 'checkpoint';
        const { file, open, now } = changed[0];
        const made = await stand(request, (current) => early.patchFor(file, open, now, { current, why: (r) => { reason = r; } }));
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
    const { geometry: geo } = this.engine;
    const [was, now, pages] = await Promise.all([this.set(at.idx, at.was, true), this.set(at.idx, at.now), this.words()]);
    if (this.closed || !current()) return not('superseded');
    if (!was || !now) return not(was ? 'after' : 'before');
    let found = null;
    for (const { sheet, dx, dy, votes } of this.places(was, pages)) {
      if (found && votes < found.votes) break;
      const page = await this.page(sheet);
      if (this.closed || !current()) return not('superseded');
      const row = page && bandOf({ was, now, page, dx, dy, geo });
      if (!row) continue;
      // (the same block twice in the chapter: which one was typed in is not known)
      if (found) return not('twice');
      found = { votes, page: sheet, rows: [].concat(row), size: { w: page.w / SCALE, h: page.h / SCALE } };
    }
    return found ?? await this.framed(at, file, current) ?? not('ink');
  }

  // The page of an older text than the one the chapter opened with.
  async framed({ around, now: source }, file, current) {
    if (!around || !await this.newer(file)) return null;
    const [was, now] = await Promise.all([this.set(around.idx, around.was, true), this.set(around.idx, around.now)]);
    if (!was || !now || this.closed || !current()) return null;
    const rows = changedRows(was.pic, now.pic);
    if (!rows) return null;
    const pages = await this.words();
    for (const { sheet } of this.places(now, pages)) {
      const page = await this.page(sheet);
      if (this.closed || !current()) return null;
      const row = page && frameOf({ now: { ...now, source, rows, around: pages[sheet - this.from] }, page, pages, geo: this.engine.geometry });
      if (row) return { page: sheet, rows: [row], size: { w: page.w / SCALE, h: page.h / SCALE } };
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

  // until the engine has the chapter's blocks: `ask()` gives null as long as it has not
  async cut(ask) {
    for (const until = performance.now() + CUT_MS; !this.closed && performance.now() < until; await delay(30)) {
      const at = ask();
      if (at) return at;
    }
    return null;
  }

  // The reader's place, before anything is typed there.
  async lead(file, offset) {
    const text = this.texts.get(file), { sheets } = this;
    if (typeof text !== 'string') return;
    void sheets.words().catch(() => {});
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
      const { file, now } = done, before = this.texts.get(file);
      // (back to what the sheets have: nothing stands on them)
      const made = now === before ? { page: null, rows: [], size: null }
        : await this.cut(() => this.wanted !== done || touched(this.sheets.engine, file, before, now))
          .then((at) => at && at !== true && this.sheets.patchFor(file, before, now)).catch(() => null);
      if (made && !this.closed) this.publish(made);
    }
    this.busy = false;
  }

  // The text is laid out: its own pages show from here on what is typed.
  settle() {
    this.timer ??= setTimeout(() => this.close(), DRAWN_MS);
    this.timer.unref?.();
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.sheets.close();
  }
}
