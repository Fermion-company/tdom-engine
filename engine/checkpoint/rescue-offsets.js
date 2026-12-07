import { fnv1a } from '../hash.js';
import { opensPackageBreakable, opensTabularrayLongTable } from './rescue-classifier.js';
import { opensOnFreshPage } from './util/galley.js';
import { continuationRooms } from './pagebuilder.js';

const sameRooms = (a, b) => {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > 0.001) return false;
  return true;
};
// (a split that moves the floats that shorten its own pages could keep
// asking for another one: a few in a row. The count starts again once a split
// matches the rooms the pages give it — a fixed point — so a later change of
// the floats (a figure made taller, then taller again) is split for as often
// as it happens; only splits that keep moving their own floats run out of
// tries. Counted per source of the block, as before: tex64-internal #129, audit.)
const ROOM_RESCUES = 3;

export function queueMovedOffsets(engine, { paginateNow, rescueCacheKey, pumpRescues }) {
  if (engine.mode !== 'structured') return;
  const prov = paginateNow();
  const entry = prov.blockEntry ?? new Map();
  const th = engine.geometry?.textheight ?? 0;
  let queued = false;
  // (asked for every block with every keystroke: the height comes first,
  // and a block that fits where it stands costs nothing more. 1.3 ms on
  // 2,600 blocks.)
  for (let c = 0; c < engine.blocks.length; c++) {
    const block = engine.blocks[c];
    if (!block.rescued) {
      // tex64-internal #88: the fast path typesets a breakable box on the
      // \vsize=\maxdimen page, where it never splits. That is exact while
      // the box fits below the offset it was given (blockEntry is the
      // position before the builder pushes it on); past that the real run
      // splits it, so only the real routine at that offset can show it.
      // tabularray's long tables likewise: TeX's own box has what the body
      // set before the table, which an isolated compile has not, so only a
      // table that does not fit goes there (rescue-classifier.js, #148).
      const items = block.galley?.items;
      if (!items || th <= 0 || !entry.has(block.id)) continue;
      const want = Math.round(entry.get(block.id) * 4) / 4;
      const boxH = (block.galley.h ?? 0) + (block.galley.d ?? 0);
      if (boxH <= th - want + 0.5 || items.some((it) => it.k === 'eject')) continue;
      const table = opensTabularrayLongTable(block.text, block.structuralSinks);
      if (!table && !opensPackageBreakable(block.text, engine._packageBreakableRe)) continue;
      const sig = fnv1a(block.text);
      if (block.contextRescue === sig) continue;
      block.contextRescue = sig;
      block.pageOffset = want;
      block.pageTop = want === 0 && !table;
      engine.rescueQueue.set(block.id, rescueCacheKey(block, c));
      engine.contextRescues = (engine.contextRescues ?? 0) + 1;
      queued = true;
      continue;
    }
    // 0.25bp quantum shared with the rescue key and the iso strut: a
    // want/have pair inside one quantum compiles to the same galley by
    // construction, so only a real grid step queues work
    const want = opensOnFreshPage(block) ? 0 : Math.round((entry.get(block.id) ?? 0) * 4) / 4;
    // "have" is the galley's compile PROVENANCE, not block.pageOffset —
    // the latter is set optimistically when a re-rescue is queued, so a
    // compile that never lands (failed, superseded) would otherwise lock
    // the stale galley in forever (found via stress seed-21 burst 2)
    const have = block.galley?.tdomPageOff ?? block.pageOffset ?? 0;
    // A split block the page starts is set without the box that holds an
    // entry strut, so TeX drops the glue it opens with, as at the top of a
    // printed page (iso-context.js pageTop). That galley is not the block
    // lower down, where the glue belongs to it, nor is a galley set below
    // other material the block at the top: where the one changes into the
    // other, the block is compiled again, whatever the shortcuts below say.
    // A short longtable measured at the top on open and reused 34bp down
    // left the text after it 15bp high (tex64-internal #148, Astra 14).
    // tabularray's long tables are always set below the box: at the top of
    // a page they put an empty box and a kern back up by \topskip, and the
    // picture, cut at the empty box, lost the caption above it.
    const split = !!block.galley?.tdomSplit;
    const top = split && want === 0 && !opensOnFreshPage(block) && entry.has(block.id) &&
      !opensTabularrayLongTable(block.text, block.structuralSinks);
    const topMoved = split && top !== !!block.galley.tdomPageTop;
    const items = block.galley?.items ?? [];
    // a split one: the room the floats leave it on the pages it continues
    // on (tex64-internal #129)
    let roomsMoved = false;
    if (items.some((it) => it.k === 'eject') && th > 0) {
      const wantRooms = continuationRooms(prov, block.id, th);
      const haveRooms = block.galley?.tdomPageRooms ?? [];
      if (sameRooms(wantRooms, haveRooms)) {
        block.roomRescues = null;
      } else {
        const sig = fnv1a(block.text);
        const tries = block.roomRescues?.sig === sig ? block.roomRescues.n : 0;
        if (tries < ROOM_RESCUES) {
          block.roomRescues = { sig, n: tries + 1 };
          block.pageRooms = wantRooms;
          roomsMoved = true;
        }
      }
    }
    block.pageTop = top;
    if (Math.abs(want - have) <= 0.001 && !roomsMoved && !topMoved) {
      block.pageOffset = want;
      continue;
    }
    const boxH = (block.galley?.h ?? 0) + (block.galley?.d ?? 0);
    // offset-independence shortcuts: a leading eject counts only when the
    // galley was compiled at the page TOP — there the break is intrinsic
    // to the block (\clearpage & co). Compiled deep in the page, a leading
    // eject usually means "didn't fit at that offset" (split spill), which
    // is exactly the offset-DEPENDENT case.
    if (
      !roomsMoved && !topMoved && ((items[0]?.k === 'eject' && have <= 0.26) ||
      (!items.some((it) => it.k === 'eject') && boxH <= th - want && boxH <= th - have))
    ) {
      block.pageOffset = want;
      continue;
    }
    block.pageOffset = want;
    engine.rescueQueue.set(block.id, rescueCacheKey(block, c));
    queued = true;
  }
  if (queued) pumpRescues();
}
