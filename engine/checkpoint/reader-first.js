import path from 'node:path';
import { wrapfigStateOfVec } from './wrapfig-state.js';

// The page the reader is on, laid out before the rest of a chapter
// (docs/10 §10.4u). The host names the place (the caret, or the head of the
// file in front) when it opens a document or moves Live to another chapter.
// The walk pins the boundary of the block there, goes on until the page it
// is on is certainly closed, and leaves the blocks after that to the cold
// resume, which typesets them in the background and gives way to a
// keystroke at every block. Without a place named every walk is whole.

/** How far the walk goes past the reader's block, in pages: the page the
 * block ends on closes within one, whatever stands above it. */
const PAGES_PAST = 1.25;
/** A rest that takes no longer than this is not worth a second paper. */
const REST_MS = 800;
/** Boundaries kept for the pictures of the reader's page (editHold has eight). */
const MOST_DRAWN = 5;

/** A block of the document no walk has typeset yet. */
export const unset = (block) => !block?.galley || block.galley.tdomUnset === true;
export const anyUnset = (engine) => engine.blocks.some((block) => block.galley?.tdomUnset === true);

/** The index of the block at a place in a source file: the one that holds
 * the offset, or the next one of the file (-1: the file has none here). */
export function readerIndex(engine, place) {
  if (!place) return -1;
  const file = path.resolve(engine.docDir, place.file ?? engine.file);
  let last = -1;
  for (let k = 0; k < engine.blocks.length; k++) {
    const block = engine.blocks[k];
    const parts = block.sourceParts ?? [{ file: block.file ?? engine.file, end: block.end }];
    for (const part of parts) {
      if (path.resolve(engine.docDir, part.file) !== file) continue;
      if (Number(part.end) >= place.offset) return k;
      last = k;
    }
  }
  return last;
}

function extent(block) {
  const galley = block.galley;
  let bp = Math.max(0, galley?.h ?? 0) + Math.max(0, galley?.d ?? 0);
  for (const float of galley?.floats ?? []) bp += Math.max(0, float.h ?? 0) + Math.max(0, float.d ?? 0);
  return bp;
}

/** What the coming walk owes the reader: null when it is whole. */
export function readerFirst(engine, { lastDirty, retire = () => {} }) {
  let place = engine.reader;
  let at = readerIndex(engine, place);
  const named = at >= 0 && unset(engine.blocks[at]);
  // (an edit made while blocks are still left: the reader is where it is)
  if (!named) at = anyUnset(engine) ? lastDirty : -1;
  // (a chapter the reader has left already: its first block)
  if (at < 0 && place?.gone) at = 0;
  if (at < 0) return null;
  // The boundaries before the blocks of the reader's page that wait for a
  // picture: without them the first keystroke replays the chapter from its
  // head to draw a box above the line typed in (5 s of a 19-page chapter).
  let drawn = [];
  const held = () => [at, at + 1, ...drawn];
  const pin = () => { engine.editHold = [...new Set([...held(), ...engine.editHold])].slice(0, 8); };
  const letGo = (gone) => {
    drawn = drawn.filter((k) => !gone.includes(k));
    engine.editHold = engine.editHold.filter((k) => !gone.includes(k));
    for (const k of gone) if (k !== at && k !== at + 1) retire(k);
  };
  pin();
  return {
    get at() { return at; },
    held,
    /** Before the walk typesets block `i`: its boundary stays for now.
     * (Of a block that is only replayed, the edit's own pins do it.) */
    enters(i) {
      if (i === at || i === at + 1 || !unset(engine.blocks[i])) return;
      drawn.push(i);
      pin();
    },
    /** After it: the boundary stays if the block waits for a picture that
     * can be on the reader's page. */
    leaves(i) {
      const height = engine.geometry?.textheight ?? 0;
      let first = Math.min(i, at - 1);
      for (let past = 0; first >= 0 && past <= height; first--) past += extent(engine.blocks[first]);
      let past = 0;
      for (let k = at + 1; k < i; k++) past += extent(engine.blocks[k]);
      const gone = drawn.filter((k) => k <= first || (k === i && (!engine.blocks[k].needsRender || past > height)));
      const near = drawn.filter((k) => !gone.includes(k)).sort((x, y) => Math.abs(x - at) - Math.abs(y - at));
      gone.push(...near.slice(MOST_DRAWN));
      if (gone.length) letGo(gone);
    },
    /** Whether the walk that stands at the boundary before block `i` may leave the rest. */
    stopsAt(i, blockMs) {
      const { blocks } = engine;
      // (another chapter is in front: nobody waits for a page of this one)
      if (engine.reader?.gone && i < blocks.length && unset(blocks[i])) return true;
      if (named && engine.reader !== place) {
        // (the caret moved, or the reader typed, while the walk was under way)
        place = engine.reader;
        const now = readerIndex(engine, place);
        if (now >= i || (now >= 0 && engine.checkpoints.has(now))) {
          at = now;
          pin();
        }
      }
      if (i <= at || i >= blocks.length || !unset(blocks[i])) return false;
      let past = 0;
      for (let k = at + 1; k < i; k++) past += extent(blocks[k]);
      if (past < PAGES_PAST * (engine.geometry?.textheight ?? Infinity)) return false;
      let rest = 0;
      for (let k = i; k < blocks.length; k++) if (unset(blocks[k])) rest++;
      return rest * blockMs > (engine.readerRestMs ?? REST_MS);
    },
  };
}

/** How long the rest of a chapter waits for the pictures of the reader's page. */
const DRAW_FIRST_MS = 2500;

/** Whether the reader's page still waits for a picture while blocks are left.
 * The pictures are made between updates, and the rest is one long update: the
 * page was laid out and stood without them until the chapter was (2.3 s of a
 * 19-page one). The rest starts when they are in. */
export function readerPageOwed(engine) {
  const hold = engine.readerHold;
  if (!hold || !(Date.now() - (engine.readerHoldAt ?? 0) < DRAW_FIRST_MS) || !anyUnset(engine)) return false;
  return hold.some((k) => {
    const block = engine.blocks[k];
    return !unset(block) && (engine.renderWant.has(block.id) || engine.renderBusy?.has(block.id));
  });
}

/** The state a block that sets nothing leaves: that of the block before it. */
export function passthroughState(engine, idx) {
  const prevVec = idx > 0 ? JSON.parse(engine.blocks[idx - 1].stateVec ?? '[]') : [];
  const state = {};
  engine.counters.forEach((c, i) => {
    state[c] = prevVec[i] ?? 0;
  });
  const hasColumnState = prevVec.length >= engine.counters.length + 5;
  state['tdom@twocolumn'] = hasColumnState
    ? prevVec[engine.counters.length]
    : Number(engine.geometry?.twocolumn ?? 0);
  state['tdom@columnwidth'] = hasColumnState
    ? prevVec[engine.counters.length + 1]
    : Math.round(Number(engine.geometry?.columnwidth ?? engine.geometry?.textwidth ?? 0) * 65781.76);
  Object.assign(state, wrapfigStateOfVec(prevVec, engine.counters));
  state['tdom@pd'] = prevVec.length >= 3 ? prevVec[prevVec.length - 3] : -65536000;
  state['tdom@nobreak'] = prevVec.length >= 2 ? prevVec[prevVec.length - 2] : 0;
  state['tdom@ls'] = prevVec.length >= 1 ? prevVec[prevVec.length - 1] : 0;
  return state;
}

/** What stands for a block the walk left: no layout, and its page waits. */
export function unsetGalley(engine, idx) {
  return {
    items: [], floats: [], w: 0, h: 0, d: 0, state: passthroughState(engine, idx),
    labels: [], toclines: [], refs: [], fonts: {},
    tdomPendingPaint: true, tdomDeferred: true, tdomUnset: true,
  };
}

/** The pages that are closed: those before the page the first block left
 * comes to. That one is no page of the document yet (what follows may still
 * put a float on it): the viewer shows the host's picture of it. */
export function closedPages(engine, pages) {
  let k = engine.blocks.findIndex((block) => block.galley?.tdomUnset === true);
  if (k < 0) return pages;
  // (a block given to a page already past its goal has no entry of its own)
  while (k > 0 && !pages.blockEntryPage?.has(engine.blocks[k].id)) k--;
  const open = pages.blockEntryPage?.get(engine.blocks[k].id) ?? 1;
  const closed = pages.slice(0, Math.max(1, open - 1));
  closed.blockEntry = pages.blockEntry;
  closed.blockEntryPage = pages.blockEntryPage;
  return closed;
}
