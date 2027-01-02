import { textSplice } from './text-splice.js';
import { documentBounds } from './segmenter.js';

// What one open may hold of the paper it shows first (bytes): a share of the
// memory free as it opens, `free`. The limits below are parts of it: the
// sheets kept, a text, a patch. With 2 GB free it is what a 16 GB machine had.
export const previewBudget = free => Math.floor(free / 32);

export function currentPreview(live, request) {
  return !!live && live.epoch === request.epoch && live.stream === request.stream && live.seq === request.seq;
}

const special = /[\\{}$%&#^_~\r\n]/;
// Preserve every label token. A complete local decoration is allowed
// only in the new text, after the authenticated prefix is available.
function localEdit(line, now, start, end) {
  const ref = /\\(?:eqref|ref)\{[a-zA-Z0-9:._-]+\}/g;
  const before = [...line.matchAll(ref)], after = [...now.matchAll(ref)];
  if (before.length !== after.length || before.some((m, i) =>
    m[0] !== after[i][0] || start < m.index + m[0].length && end > m.index)) return false;
  const visible = now.replace(ref, '').replace(/\\(?:textbf|emph)\{([^{}\\$%&#^_~]+)\}/g, '$1');
  return !special.test(line.replace(ref, '')) && !special.test(visible) && !/[\u0000-\u001f]/.test(now);
}

// `whole`: the text is a file the root reads inside its body, all of it body.
export function changedLines(before, after, limit, whole = false) {
  let remaining = limit;
  if (before === after) return [];
  const { body, hasBegin } = whole ? { body: { start: 0, end: before.length }, hasBegin: true } : documentBounds(before);
  if (!hasBegin) return null;
  // Keep only the changed lines. Splitting a whole book costs far more
  // than its text when it contains many short lines.
  const edits = [];
  let offset = 0, next = 0, number = 1;
  while (offset <= before.length) {
    const a = before.indexOf('\n', offset), b = after.indexOf('\n', next);
    if ((a < 0) !== (b < 0)) return null;
    const line = before.slice(offset, a < 0 ? undefined : a);
    const now = after.slice(next, b < 0 ? undefined : b);
    if (line !== now) {
      remaining -= 2 * (line.length + now.length) + 128;
      if (remaining < 0) return null;
      const [start, n, insert] = textSplice(line, now);
      if (offset + start < body.start || offset + start + n > body.end ||
          !line.trim() || !localEdit(line, now, start, start + n) ||
          /[$%]|\\(?:footnote|section|chapter|begin|end|[()[\]])/.test(line) ||
          /\\[a-zA-Z@]*$/.test(line.slice(0, start)) ||
          edits.length >= Math.sqrt(limit) / 128 || line.length + now.length > Math.sqrt(limit) * 4) return null;
      edits.push({ number, line, start, end: start + n, insert, before, offset, newOffset: next });
    }
    if (a < 0) break;
    offset = a + 1;
    next = b + 1;
    number++;
  }
  return edits;
}

// A line that spans sheets cannot identify its own page. Record a
// baseline as well: the same spelling elsewhere is not a source anchor.
export function indexSheets(rows, tag, index, sheet = 0, y = null) {
  if (y && !index.x) index.x = new Float32Array(index.length);
  const re = new RegExp('^\\{(\\d+)\\r?$|^([xgk(])' + Number(tag) +
    ',(\\d+)(?:,\\d+)?:(-?\\d+),(-?\\d+)(?::(-?\\d+))?', 'gm');
  for (const m of rows.matchAll(re)) {
    if (m[1]) sheet = Number(m[1]);
    else if (m[2] === '(') {
      // TeX stamps the line boxes with the source line ending the paragraph.
      // Its nested boxes (punctuation, references) are narrower.
      const line = +m[3], a = index.frames, i = line * 6;
      if (!a || !sheet || line < 1 || line >= index.length || !(+m[6] > 0) ||
          index.select && !index.select.has(line) && !index.select.has(line - 1)) continue;
      const w = +m[6];
      if (!(a[i + 1] >= w)) {
        a[i] = sheet;
        a[i + 1] = w;
        a[i + 2] = +m[4];
        a[i + 3] = a[i + 4] = +m[5];
        a[i + 5] = 1;
      } else if (w === a[i + 1]) {
        if (a[i] !== sheet || a[i + 2] !== +m[4] || a[i + 4] >= +m[5]) a[i] = -1;
        a[i + 4] = +m[5];
        a[i + 5]++;
      }
    }
    else {
      const line = +m[3];
      if (line > 0 && line < index.length && (!index.select || index.select.has(line))) {
        index[line] = !sheet || index[line] && index[line] !== sheet ? -1 : sheet;
        if (y && !y[line]) {
          const scale = 72 / (72.27 * 65536);
          y[line] = +m[5] * scale;
          index.x[line] = +m[4] * scale;
        }
      }
    }
  }
  return sheet;
}

export function printedRows(tsv) {
  const rows = [];
  let row;
  for (const record of tsv.split('\n')) {
    const [level, , , , , , x, y, width, height, , text] = record.split('\t');
    if (level === '4') rows.push(row = []);
    if (level !== '5' || !row) continue;
    if (!text || ![x, y, width, height].map(Number).every(Number.isFinite) || !(width > 0 && height > 0)) return null;
    row.push({ x: +x, y: +y, width: +width, height: +height, text });
  }
  return rows;
}

// What `then` (the text the kept paper shows) reads with the lines typed in
// this session (`open` to `now`) and no others. What else differs was typed
// before the session, between the paper and the open: those lines stay as
// the paper has them. Null when the session's lines are among them.
export function typedOnly(then, open, now) {
  if (then === open) return now;
  if (open === now) return then;
  // then = A X B, open = A Y B, open = C U D, now = C V D, cut at line ends
  const edge = (a, b) => {
    const most = Math.min(a.length, b.length);
    let head = 0, tail = 0;
    while (head < most && a.charCodeAt(head) === b.charCodeAt(head)) head++;
    head = head && a.lastIndexOf('\n', head - 1) + 1;
    while (tail < most - head && a.charCodeAt(a.length - 1 - tail) === b.charCodeAt(b.length - 1 - tail)) tail++;
    const cut = a.indexOf('\n', a.length - tail);
    return [head, cut < 0 ? 0 : a.length - cut];
  };
  const [a, b] = edge(open, then), [c, d] = edge(open, now);
  const typed = now.slice(c, now.length - d);
  // (not `<=`, `>=`: an empty line at the very edge of what was typed before
  // the session is one of those lines; on the paper its place is the end or
  // the start of a neighbour)
  if (open.length - d < a) return then.slice(0, c) + typed + then.slice(open.length - d);
  if (c > open.length - b) return then.slice(0, then.length - (open.length - c)) + typed + then.slice(then.length - d);
  return null;
}
