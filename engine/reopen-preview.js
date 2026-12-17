import { textSplice } from './text-splice.js';
import { documentBounds } from './segmenter.js';

export const previewBudget = bytes => Math.floor(bytes / 256);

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
export function changedLines(before, after, limit, saved = false, whole = false) {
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
          !line.trim() || (saved ? !localEdit(line, now, start, start + n) : special.test(insert) || special.test(line.slice(start, start + n))) ||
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

// Match a whole printed row, left to right, just once. Do not try
// every suffix of repeated words against every suffix of the source.
function findSpan(rows, { line, start, end, insert, before, offset, baseline, anchorX }) {
  let best;
  for (const row of rows) {
    if (!row.length) continue;
    const first = row[0], last = row.at(-1);
    if (baseline != null && !(first.y <= baseline && baseline <= first.y + first.height)) continue;
    // The first SyncTeX mark may sit in the preceding interword space.
    // It cannot be in another column, even if the baseline agrees.
    if (anchorX != null && (!Number.isFinite(anchorX) ||
        anchorX < first.x - first.height || anchorX > last.x + last.width + last.height)) continue;
    const pos = line.indexOf(first.text);
    if (pos < 0 || pos > start) continue;
    let at = pos, top = first.y, bottom = top + first.height, right = first.x;
    for (const word of row) {
      while (line[at] === ' ') at++;
      if (word.x < right - 0.5 || !line.startsWith(word.text, at) || special.test(word.text)) {
        at = -1;
        break;
      }
      at += word.text.length;
      top = Math.min(top, word.y);
      bottom = Math.max(bottom, word.y + word.height);
      right = word.x + word.width;
    }
    if (at < end) continue;
    const literal = line.slice(pos, at);
    const book = before ?? line;
    if (best || book.indexOf(literal) !== (offset ?? 0) + pos ||
        book.indexOf(literal, (offset ?? 0) + pos + 1) !== -1) return null;
    best = { x: first.x, y: top, width: last.x + last.width - first.x, height: bottom - top,
      text: line.slice(pos, start) + insert + line.slice(end, at) };
  }
  return best ?? null;
}

export function matchRows(tsv, changes) {
  if (!changes) return null;
  const rows = printedRows(tsv);
  if (!rows) return null;
  const patches = [];
  for (const change of changes) {
    const box = findSpan(rows, change);
    if (!box || patches.some(p => p.x < box.x + box.width && box.x < p.x + p.width &&
        p.y < box.y + box.height && box.y < p.y + p.height)) return null;
    patches.push(box);
  }
  return patches;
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
