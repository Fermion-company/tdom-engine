// Which pages of a beamer paper belong to which frame.
//
// beamer writes one page per overlay step and records, in the .nav file of
// the run, the first and last page of every frame it shipped. That record is
// the only place the grouping exists: the PDF holds 73 pages for 25 frames
// and nothing in a page says which frame it is a step of.
//
// The source range of a frame is NOT in the .nav. It is paired here by order
// with the frame environments of the source, and only where the two counts
// agree: \againframe, a frame made by a macro of the document, or a frame in
// a file the root reads each add a record the root's text has no environment
// for, and a pairing by order would then name the wrong lines.
import { stripComments } from './safety.js';

const FRAMEPAGES_RE = /\\beamer@framepages\s*\{(\d+)\}\s*\{(\d+)\}/g;
const DOCUMENTPAGES_RE = /\\beamer@documentpages\s*\{(\d+)\}/;
const FRAME_ENV_RE = /\\(begin|end)\s*\{frame\}/g;

/**
 * The frames a .nav records, in page order.
 * Returns null where the text holds no frame record or the records do not
 * tile the pages they claim (a .nav cut short by a failed run).
 */
export function parseBeamerNav(nav) {
  const text = String(nav ?? '');
  const frames = [];
  for (const m of text.matchAll(FRAMEPAGES_RE)) {
    const from = Number(m[1]);
    const to = Number(m[2]);
    if (!(from >= 1) || to < from) return null;
    frames.push({ from, to });
  }
  if (!frames.length) return null;
  frames.sort((a, b) => a.from - b.from);
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].from <= frames[i - 1].to) return null;
  }
  const total = DOCUMENTPAGES_RE.exec(text);
  const pages = total ? Number(total[1]) : frames.at(-1).to;
  if (frames.at(-1).to > pages) return null;
  return { pages, frames };
}

/**
 * The frame environments of a source, as 1-based line ranges, in order.
 * Comments are removed first; their line breaks stay, so a line number here
 * is the source's.
 * Returns null where \begin{frame} and \end{frame} do not pair up.
 */
export function frameSourceRanges(source) {
  const text = stripComments(String(source ?? ''));
  const lineOf = lineIndex(text);
  const ranges = [];
  let open = null;
  for (const m of text.matchAll(FRAME_ENV_RE)) {
    if (m[1] === 'begin') {
      if (open !== null) return null;
      open = m.index;
    } else {
      if (open === null) return null;
      ranges.push({ fromLine: lineOf(open), toLine: lineOf(m.index + m[0].length - 1) });
      open = null;
    }
  }
  return open === null ? ranges : null;
}

function lineIndex(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/**
 * The slide map of one run: every frame with its pages (one per overlay
 * step) and, where the source's frames pair with them, its lines.
 * `sourcePaired` says whether the lines are there; a host must not offer to
 * move or delete frames by line when it is false.
 */
export function buildSlideMap(nav, source) {
  const parsed = parseBeamerNav(nav);
  if (!parsed) return null;
  const ranges = frameSourceRanges(source);
  const sourcePaired = !!ranges && ranges.length === parsed.frames.length;
  return {
    pages: parsed.pages,
    // A hint for the presenter only. Playback still requires KKB1 in the exact PDF.
    ...(/\bkkbeamer\b|\\kkb(?:animate|object|transition|beamersetup)\b/.test(stripComments(String(source ?? ''))) ? { kkbeamer: true } : {}),
    sourcePaired,
    frames: parsed.frames.map((frame, i) => ({
      index: i + 1,
      from: frame.from,
      to: frame.to,
      steps: frame.to - frame.from + 1,
      ...(sourcePaired ? ranges[i] : {}),
    })),
  };
}

/** The frame a page is a step of, with the step's number in it (both 1-based). */
export function frameOfPage(map, page) {
  const frames = map?.frames ?? [];
  let lo = 0;
  let hi = frames.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const frame = frames[mid];
    if (page < frame.from) hi = mid - 1;
    else if (page > frame.to) lo = mid + 1;
    else return { frame: frame.index, step: page - frame.from + 1, steps: frame.steps };
  }
  return null;
}
