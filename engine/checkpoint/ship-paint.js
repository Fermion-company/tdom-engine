// Paint a block adds to pages at shipout.
//
// \AddToHook and \AddToHookNext on shipout/background or shipout/foreground
// draw behind or over a page LaTeX has already built. No line moves, so the
// resident layout stays the document's; but the resident ships no page and
// cannot draw that paint. The pages that may carry it wait for their exact
// paper (a page-wide `canon` command, display-list.js) and every other page
// is edited as usual (tex64-internal #150).
//
// Which pages: every page from the one TeX has open when it reads the call.
// What TeX reads can change a page only at a shipout that comes after: the
// paint itself, code the hook keeps or adds again, what that code assigns.
// No page shipped before is touched, and which of the later ones are cannot
// be told from the source, so all of them wait.
//
// Which calls: those the gate reads in the block's text (structural-aliases.js
// shipoutPaintAt: outside a definition, a comment and the literal
// environments the gate knows), unless the resident saw that TeX did not
// read the call as a command (daemon.lua tdom_read_changes):
//   * a callback on the lines TeX reads turned the line into text (KKluaverb
//     between \KKcodeS and \KKcodeE), and what TeX read names no such call;
//   * the line was read while none of its characters was an escape
//     character (a verbatim environment of the document's own);
// and the job that read the block left the two paint hooks as it found
// them (text read as characters can be run later in the same job). Nothing
// is guessed from the name of a command: a block no job reported on, or one
// set by an isolated compile, is read as written.
//
// The resident runs none of the hooks' code. What that code does besides
// painting (a global assignment that changes how the body is set) reaches
// only pages that wait.

import { fnv1a } from '../hash.js';

/** A call that adds paint at shipout, written out (the hook's name as
 * structural-aliases.js reads it: spaces around it and around the slash). */
export const SHIP_PAINT_CALL_RE = /\\(?:AddToHook|AddToHookNext)\s*\{\s*shipout\s*\/\s*(?:background|foreground)\s*\}/;

const NAME_RES = new WeakMap();
/** A test for the document's own names that may reach such a call
 * (structural-aliases.js `shipoutPaint`: `\name` and `env:name` keys). */
function nameTest(names) {
  if (!names?.length) return null;
  let re = NAME_RES.get(names);
  if (re === undefined) {
    const quote = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const parts = names.map((key) => (key.startsWith('env:')
      ? `\\\\(?:begin|end)\\s*\\{\\s*${quote(key.slice(4))}\\s*\\}`
      : `${quote(key)}(?![A-Za-z@])`));
    NAME_RES.set(names, (re = new RegExp(parts.join('|'))));
  }
  return re;
}

/** Whether `text` may add paint at shipout, as far as its characters tell. */
export function mayPaintAtShipout(text, names = null) {
  return SHIP_PAINT_CALL_RE.test(text) || !!nameTest(names)?.test(text);
}

/**
 * What a job says TeX made of `text` as it read it (`report`: daemon.lua
 * tdom_read_changes, by the lines of the job's body, which is `prelude` and
 * then the text). Kept, by the index of the text's own lines: `lines`, the
 * lines TeX did not read as written, with what it read; `literal`, the runs
 * of lines read as characters; `quiet`, whether the job left the paint
 * hooks alone. A line that only gained an ending (LuaTeX-ja marks the end
 * of a line of Japanese) was read as written. Null when there is neither.
 *
 * `gate` ({ at, names }: the calls the gate read in this text) adds
 * `counted`: whether any of them counts by this reading. `cold` marks the
 * report of a cold preview (addsShipPaint).
 */
export function textAsRead(text, prelude, report, gate = null, cold = false) {
  if (!report || typeof report !== 'object') return null;
  let before = 0;
  for (let i = prelude.indexOf('\n'); i !== -1; i = prelude.indexOf('\n', i + 1)) before++;
  let written = null;
  let lines = null;
  for (const change of Array.isArray(report.changed) ? report.changed : []) {
    if (!Array.isArray(change)) continue;
    const [at, was, read] = change;
    if (typeof was !== 'string' || typeof read !== 'string' || read.startsWith(was)) continue;
    const k = at - before - 1;
    written ??= text.split('\n');
    // (a line shared with the prelude or with what closes the body is not
    // the text's own line: it stays as written)
    if (!(k >= 0 && k < written.length) || written[k] !== was) continue;
    // (plain data: a galley is kept in snapshots)
    (lines ??= {})[k] = read;
  }
  let literal = null;
  for (const run of Array.isArray(report.literal) ? report.literal : []) {
    if (!Array.isArray(run) || !Number.isInteger(run[0]) || !Number.isInteger(run[1])) continue;
    const from = Math.max(0, run[0] - before - 1);
    const to = run[1] - before - 1;
    if (to >= from) (literal ??= []).push([from, to]);
  }
  if (!lines && !literal) return null;
  const as = { source: text, lines, literal, quiet: report.quiet === true };
  if (gate?.at) as.counted = readsAsCall(text, gate.at, gate.names ?? null, as);
  if (cold) as.cold = true;
  return as;
}

/** The index of the line of `text` that holds the character at `offset`. */
function lineAt(text, offset) {
  let k = 0;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) k++;
  return k;
}

/** Whether any of the calls at `at` in `text` was read as a command, by the
 * reading `as` (textAsRead; null: as written). */
function readsAsCall(text, at, names, as) {
  if (!as || !as.quiet) return true;
  for (let i = 0; i < at.length; i++) {
    const k = lineAt(text, at[i]);
    const read = as.lines?.[k];
    if (read !== undefined ? mayPaintAtShipout(read, names) : !as.literal?.some(([from, to]) => k >= from && k <= to)) return true;
  }
  return false;
}

const SUSPECT = new WeakMap();
/**
 * Whether `block` may add paint at shipout: the gate reads a call in its
 * text, and nothing shows that TeX did not read it as one. `engine`:
 * shipPaintAt (the calls, by block text) and shipPaintNames.
 *
 * A cold preview reads the block from an older checkpoint, past blocks it
 * did not run: a scanner one of them switches off is still on there. Its
 * reading is taken only where it says what the block's last full job said
 * of the text before this one (`block.previousGalley`): that no call was
 * read as a command.
 */
export function addsShipPaint(block, engine) {
  const at = engine.shipPaintAt?.get(block.text);
  if (!at) return false;
  const galley = block.galley;
  const names = engine.shipPaintNames ?? null;
  const prev = block.previousGalley ?? null;
  let kept = SUSPECT.get(block);
  if (!kept || kept.at !== at || kept.galley !== galley || kept.names !== names || kept.prev !== prev) {
    // (a job that stopped on an error did not read the block to its end; a
    // galley of another text, a rescue's or a placeholder's says nothing of
    // this one)
    let as = galley && galley.closure !== 'error' && galley.tdomReadAs?.source === block.text ? galley.tdomReadAs : null;
    if (as?.cold && prev?.tdomReadAs?.counted !== false) as = null;
    SUSPECT.set(block, (kept = { at, galley, names, prev, may: readsAsCall(block.text, at, names, as) }));
  }
  return kept.may;
}

/**
 * Whether a paragraph break stands in the source between two blocks that
 * follow one another. The segmenter also starts a block at a line that
 * begins with a sectioning command and after a line that holds one command
 * alone (segmenter.js): those end the paragraph themselves as LaTeX defines
 * them, and a document can define them otherwise. Blocks of different
 * files, and a block made of several files' text, are not told apart here.
 */
function parted(prev, next) {
  if ((prev.file ?? null) !== (next.file ?? null) || prev.sourceParts || next.sourceParts) return false;
  if (!Number.isFinite(prev.end) || !Number.isFinite(next.start)) return false;
  // (a block cut at a blank line or at a sectioning line holds the end of
  // its last line; the lines between two blocks are blank)
  return (prev.text.endsWith('\n') ? 1 : 0) + (next.start - prev.end) >= 2;
}

/**
 * The first page that may carry paint a block adds at shipout, with the
 * mark of the pages from there on: { from, mark }, or null when no block
 * adds any.
 *
 * The page open at a call is the one holding the end of what precedes the
 * block, or the block's own first line when that stands earlier. A block
 * the source does not part from the one before it by a blank line may be
 * read while that one's paragraph is still open (a sectioning command of
 * the document's own that adds the paint before it ends the paragraph):
 * the lines of that paragraph are not on a page yet, and the page open is
 * the one before them. TeX may not have shipped the page before the open
 * one yet (it ships a page when it has read past its end, and the last line
 * read can be the next page's first), so that page waits too. A float and
 * a footnote land where LaTeX puts them, not where their source was read:
 * they place no line. Neither does a block still to be set (its mark is on
 * every page: pagebuilder.js `pendingExact`).
 *
 * Lines stand on the pages in the order of their blocks, so the first block
 * that adds paint is the one that says where the wait begins, and no page
 * past that block's is read.
 *
 * The mark is the id of that block and what the paint is made from: the
 * text of every block that adds some, the definitions of the body
 * (`engine.shipPaintDefs`) and the preamble. A page whose own lines an edit
 * left alone keeps its exact paper as good (web/app.js `coldFresh`, and
 * `canonicalShowsBody` by the body signature the mark is part of,
 * display-list.js); when the edit changed the paint's code, the mark
 * changes, and with it the list of every page that waits.
 */
export function placeShipPaint(pages, blocks, engine) {
  if (!engine?.shipPaintAt?.size) return null;
  let lead = -1;
  let made = '';
  for (let i = 0; i < blocks.length; i++) {
    if (!addsShipPaint(blocks[i], engine)) continue;
    if (lead < 0) lead = i;
    made += `${blocks[i].hash ?? fnv1a(blocks[i].text)},`;
  }
  if (lead < 0) return null;
  let head = lead;
  while (head > 0 && !parted(blocks[head - 1], blocks[head])) head--;
  const index = new Map();
  for (let i = 0; i <= lead; i++) index.set(blocks[i].id, i);
  let before = null; // the last page holding a line of a block before `head`
  let first = null; // the first page holding a line of the blocks from `head` to `lead`
  for (const page of pages) {
    let past = false;
    let feet = null;
    for (const foot of page.feet ?? []) {
      for (const unit of foot?.e?.units ?? []) (feet ??= new Set()).add(unit);
    }
    for (const entry of page.draw ?? []) {
      const unit = entry.u;
      if (!unit || unit.blockId == null || entry.float || unit.isFloat || feet?.has(unit)) continue;
      const i = index.get(unit.blockId);
      if (i === undefined) past = true;
      else if (i < head) before = page.number;
      else first ??= page.number;
    }
    if (past) break;
  }
  const open = Math.min(before ?? Infinity, first ?? Infinity);
  return {
    from: Number.isFinite(open) ? Math.max(1, open - 1) : 1,
    mark: `${blocks[lead].id}:${fnv1a(`${engine.preHash ?? ''}|${engine.shipPaintDefs ?? ''}|${made}`)}`,
  };
}

/** The numbers of the pages the blocks account for (`placed`: placeShipPaint). */
export function shipPaintPages(pages, placed) {
  const out = new Set();
  if (placed) for (const page of pages) if (page.number >= placed.from) out.add(page.number);
  return out;
}

/** What begins the mark of a page no block accounts for, while `everywhere` holds. */
export const SHIP_PAINT_UNPLACED = '*';

const WHOLE = new WeakMap();
/** The source as a whole: nothing says which part of it such paint is made
 * from (the blocks with their places: a blank line added between two of
 * them moves those after it). */
function wholeSource(blocks, engine) {
  let kept = WHOLE.get(blocks);
  if (!kept || kept.preHash !== engine.preHash) {
    let made = `${engine.preHash ?? ''}|`;
    for (const block of blocks) made += `${block.file ?? ''}:${block.start ?? ''}:${block.hash ?? fnv1a(block.text)},`;
    WHOLE.set(blocks, (kept = { preHash: engine.preHash, hash: fnv1a(made) }));
  }
  return kept.hash;
}

/**
 * Mark the pages of `pages` that wait for paint added at shipout:
 * `page.shipPaint` (`placed`: placeShipPaint). With `everywhere` (the exact
 * paper showed such paint on a page no block accounts for, engine-v3.js
 * #settleShipPaintStray), every page waits, and waits anew after every
 * edit. Returns whether any page is marked.
 */
export function markShipPaint(pages, placed, blocks, engine, everywhere = false) {
  const all = everywhere ? `${SHIP_PAINT_UNPLACED}:${wholeSource(blocks, engine)}` : null;
  let any = false;
  for (const page of pages) {
    const mark = all ?? (placed && page.number >= placed.from ? placed.mark : null);
    if (mark === null) {
      if (page.shipPaint !== undefined) delete page.shipPaint;
    } else {
      page.shipPaint = mark;
      any = true;
    }
  }
  return any;
}
