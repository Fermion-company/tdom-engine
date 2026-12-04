import { stripComments } from './safety.js';

export function firstDirtyIndex(oldBlocks, blocks, dirtySource, diff) {
  // First index whose checkpoint chain is invalid. A checkpoint at idx
  // holds the state after blocks[0..idx-1], so it survives exactly when
  // that prefix is unchanged — pure deletions/insertions invalidate from
  // the end of the common prefix even when no block is "dirty".
  let commonPrefix = 0;
  while (
    commonPrefix < oldBlocks.length &&
    commonPrefix < blocks.length &&
    oldBlocks[commonPrefix].hash === blocks[commonPrefix].hash
  ) {
    commonPrefix++;
  }
  let firstDirty = blocks.length;
  for (let i = 0; i < blocks.length; i++) {
    if (!blocks[i].galley || dirtySource.has(blocks[i].id)) {
      firstDirty = i;
      break;
    }
  }
  if (oldBlocks.length !== blocks.length || diff.removed.length) {
    firstDirty = Math.min(firstDirty, commonPrefix);
  }
  return firstDirty;
}

export function hasDefinitionEdit(oldBlocks, blocks, bounds, defRe) {
  // comment-stripped: a `% \newcommand` in the window must not forfeit
  // suffix trust (it costs a full async suffix rebuild)
  // Only the blocks that changed: an unchanged definition between two
  // edited regions is the same definition (tex64-internal #96).
  const { prefixLen, oldSuffixStart, newSuffixStart } = bounds;
  const range = (from, to) => Array.from({ length: Math.max(0, to - from) }, (_, k) => from + k);
  const oldIdx = bounds.changedOld ?? range(prefixLen, oldSuffixStart);
  const newIdx = bounds.changedNew ?? range(prefixLen, newSuffixStart);
  for (const k of oldIdx) {
    if (defRe.test(stripComments(oldBlocks[k]?.text ?? ''))) return true;
  }
  for (const k of newIdx) {
    if (defRe.test(stripComments(blocks[k]?.text ?? ''))) return true;
  }
  return false;
}

// The blocks on a page, kept with its list of lines (which is never changed
// once the page is built: a page built again has another list).
const pageBlockIds = new WeakMap();
const realBlockIds = new WeakMap(); // a list of blocks -> the ids in it
const NO_IDS = new Set();
function blockIdsOn(page) {
  const draw = page.draw;
  if (!draw) return NO_IDS;
  let ids = pageBlockIds.get(draw);
  if (!ids) {
    ids = new Set();
    for (const item of draw) {
      const id = item.u?.blockId;
      if (id != null) ids.add(id);
    }
    pageBlockIds.set(draw, ids);
  }
  return ids;
}

const holds = (page, ids) => {
  const here = blockIdsOn(page);
  const [few, many] = ids.size <= here.size ? [ids, here] : [here, ids];
  for (const id of few) if (many.has(id)) return true;
  return false;
};

// What a line prints: its size and its runs (font, place, text; a rule's
// box) as the galley gives them. The same line typeset again prints the same.
const lineInk = new WeakMap();
function inkOf(unit) {
  let ink = lineInk.get(unit);
  if (ink === undefined) {
    const runs = unit.ln?.editRuns ?? unit.ln?.runs ?? [];
    ink = `${unit.h ?? 0},${unit.d ?? 0}` + runs.map((run) => (run.rule
      ? `|R${run.x},${run.dy ?? 0},${run.w},${run.h}`
      : `|${run.f},${run.x},${run.dy ?? 0},${run.t ?? ''}`)).join('');
    lineInk.set(unit, ink);
  }
  return ink;
}

// The lines of blocks `ids` on `pages`, block by block in page order.
function linesOf(pages, ids) {
  const lines = new Map();
  for (const page of pages) {
    if (!page.draw || !holds(page, ids)) continue;
    for (const item of page.draw) {
      const id = item.u?.blockId;
      if (id == null || !ids.has(id)) continue;
      let list = lines.get(id);
      if (!list) lines.set(id, (list = []));
      list.push({ page: page.number, unit: item.u });
    }
  }
  return lines;
}

// Beyond this many edited blocks, their first page (an edit of a definition
// sets many blocks again; their lines are not compared).
const FOCUS_COMPARED_BLOCKS = 16;

/**
 * The page the edit shows on: the first page where a line of the edited
 * blocks (`dirtySource`) prints otherwise than on `prevPages`, the pages
 * before the edit; their first page when none does, when nothing is known
 * of the pages before, or when too many blocks were edited; null when no
 * page holds one. A checklist that runs over three sheets is one block: with
 * its first page as the focus, an `s` added on its third sheet (sheet 12)
 * answered with sheets 8–11, and the letter showed with the pump at 308 ms
 * (Astra round 9; ca21f57 46 ms).
 */
export function editFocusPage(pages, dirtySource, prevPages = null) {
  if (!dirtySource?.size) return null;
  const first = pages.find((page) => holds(page, dirtySource))?.number ?? null;
  if (first === null || !prevPages?.length || dirtySource.size > FOCUS_COMPARED_BLOCKS) return first;
  const before = linesOf(prevPages, dirtySource);
  let focus = null;
  for (const [id, now] of linesOf(pages, dirtySource)) {
    const old = before.get(id) ?? [];
    let k = 0;
    while (k < now.length && k < old.length && (now[k].unit === old[k].unit || inkOf(now[k].unit) === inkOf(old[k].unit))) k++;
    // (lines taken off its end: the page of its last line)
    if (k === now.length && k === old.length) continue;
    const page = now[Math.min(k, now.length - 1)].page;
    if (focus === null || page < focus) focus = page;
  }
  return focus ?? first;
}

export function editPageRenderIds(blocks, pages, dirtySource, { includeAdjacent = false } = {}) {
  // Only the document's own blocks tie pages together. A draw can also name
  // something every page carries (the running head's source): counted as a
  // block it tied the whole chapter to the edited page, and each keystroke
  // replayed from the chapter's first picture.
  // (every page of the document is looked at with every keystroke, three
  // times: the blocks of a page are read off its lines once and kept with
  // them, and the set of the document's blocks is made only once a page
  // holds one of the blocks asked about. 191 pages of 41 lines: 1.8 ms a
  // keystroke as two lists a page, then 0.6 ms as a walk over every line.)
  // (the ids of the document's blocks, kept with the list of blocks: the
  // engine makes a new list with every update and never changes one)
  let real = null;
  const isReal = id => {
    if (!real) {
      real = realBlockIds.get(blocks);
      if (!real) realBlockIds.set(blocks, real = new Set(blocks.map(block => block.id)));
    }
    return real.has(id);
  };
  const holdsOneOf = (page, ids) => {
    const here = blockIdsOn(page);
    const [few, many] = ids.size <= here.size ? [ids, here] : [here, ids];
    for (const id of few) if (many.has(id) && isReal(id)) return true;
    return false;
  };
  const idsOf = page => [...blockIdsOn(page)].filter(id => isReal(id));
  const nearby = new Set();
  const adjacent = new Set();
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index];
    if (!holdsOneOf(page, dirtySource)) continue;
    for (const id of idsOf(page)) nearby.add(id);
    if (includeAdjacent) {
      if (index > 0) adjacent.add(pages[index - 1]);
      if (index + 1 < pages.length) adjacent.add(pages[index + 1]);
    }
  }
  // A block that runs over the page boundary ties the next page to this one:
  // the viewer shows both or neither. In a long document the boot leaves far
  // blocks without exact pixels (background-scheduler.js), so a code box on
  // that neighbour held the page being typed on until the next canonical.
  const tied = new Set(nearby);
  for (const page of pages) {
    if (!holdsOneOf(page, nearby)) continue;
    for (const id of idsOf(page)) tied.add(id);
  }
  // A line added or removed can cross a boundary that no block straddled
  // before the edit. Those pages may use cached ink without replaying TeX.
  for (const page of adjacent) for (const id of idsOf(page)) tied.add(id);
  return blocks.filter(block => tied.has(block.id) && block.needsRender).map(block => block.id);
}

/**
 * Queued exact rescues that keep a page in front of the user unpaintable:
 * the pages holding any of `focusIds` (the edited block, the caret's block)
 * and their blocks, or page-wide pending markers, still in the rescue queue.
 * The pump serves these before the rest of the boot backlog, which runs in
 * document order (31 multicols on the 316-page book, about four minutes).
 */
export function focusRescueIds(pages, focusIds, rescueQueue) {
  const ids = new Set();
  if (!rescueQueue?.size || !focusIds?.size) return ids;
  for (const page of pages) {
    const pending = page.pendingExact ?? [];
    if (!page.draw?.some(draw => focusIds.has(draw.u?.blockId)) && !pending.some(id => focusIds.has(id))) continue;
    for (const id of pending) if (rescueQueue.has(id)) ids.add(id);
    for (const draw of page.draw ?? []) if (rescueQueue.has(draw.u?.blockId)) ids.add(draw.u.blockId);
  }
  for (const id of focusIds) if (rescueQueue.has(id)) ids.add(id);
  return ids;
}

export function nextEditHold(fgStop, dirtyBlocks, blocks, editHold) {
  const locusPins = [fgStop];
  for (const id of dirtyBlocks) {
    const idx = blocks.findIndex((b) => b.id === id);
    if (idx >= 0) locusPins.push(idx, idx + 1);
  }
  return [...new Set([...locusPins, ...editHold])].slice(0, 8);
}
