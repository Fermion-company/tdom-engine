import { fnv1a } from '../hash.js';
import {
  bodyState, counterRisk, opensPackageBreakable, opensTabularrayLongTable, preambleDefinitions, readsTargets,
  tableLead, tableState, tabularrayLongTables,
} from './rescue-classifier.js';
import { opensOnFreshPage, compileShort, sameShort } from './util/galley.js';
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
// (a table split in isolation that fits again goes back to TeX's own box;
// one whose two states keep moving each other stops after a few changes)
const CONTEXT_FLIPS = 3;
// (a long table broken in the chain whose break moves what decides it, a
// float above it or a footnote in it, is not set again without end)
const TABLE_TRIES = 6;
// (a splitting block compiled for the page it goes to, whose lines then break
// on the page it was given after all, stays with that one)
const LOST_BREAKS = 3;

/**
 * The indices of the block's tabularray table boxes in TeX's galley, or null
 * when they cannot be told apart. At the top of a page tabularray opens a
 * long table with an empty \hbox{} and a kern of -\topskip, then penalties,
 * glue and empty boxes, then the table as one box; the \vsize=\maxdimen page
 * is such a page to a tabularray the engine does not tell the room it has
 * (daemon.lua tdom_table_ready).
 * One such box for each table the block opens, or none is taken: the tallest
 * box of the block was a photograph after the table, and the table that
 * fitted was split in isolation without the body's \sisetup (tex64-internal
 * #148, Astra 23).
 * The engine's own markers (ev, tl, tb) have no size and are looked through, as
 * the page builder looks through them: under cleveref the caption's \label
 * sets the page counter and puts it back, two `ev` between the mark and the
 * table, and the table of a cell just typed in was never split (816bp in one
 * box on a 550bp page, until the exact paper came).
 * tabularray leaves that mark only where \pagegoal is \maxdimen. An insert
 * takes its room off \pagegoal on the dormant page too, so after the first
 * footnote of a document no long table has the mark: the table of a document
 * with one footnote before it stayed one box past the foot of its page (a
 * page more than print, until the exact paper came). Where the marks do not
 * account for every table, what tabularray sets before each of its long
 * tables whatever the page is counted as well: the empty line it leaves
 * vertical mode with, a rule of no height and a \nobreak
 * (\__tblr_build_long_table:n).
 */
export function tableBoxes(items, topskip, tables) {
  if (!(topskip > 0) || !(tables > 0)) return null;
  return tableBoxesBehind(items, tables, (i) => pageTopMark(items, i, topskip)) ??
    tableBoxesBehind(items, tables, (i) => pageTopMark(items, i, topskip) || longTableOpening(items, i));
}

const noHeight = (it) => it?.k === 'box' && !it.h && !it.d;

/** How many items tabularray's page-top mark takes at `i` (none: 0). */
function pageTopMark(items, i, topskip) {
  const it = items[i];
  if (!noHeight(it) || it.w || it.runs?.length) return 0;
  const kern = items[i + 1];
  return kern?.k === 'kern' && Math.abs((kern.a ?? 0) + topskip) <= 0.01 ? 2 : 0;
}

/** How many items the lines tabularray sets before a long table take at `i`. */
function longTableOpening(items, i) {
  if (!noHeight(items[i]) || items[i].runs?.length) return 0;
  const rule = items[i + 1];
  if (!noHeight(rule) || rule.runs?.length !== 1 || !rule.runs[0].rule || rule.runs[0].h || rule.runs[0].rd) return 0;
  return items[i + 2]?.k === 'pen' && (items[i + 2].v ?? 0) >= 10000 ? 3 : 0;
}

function tableBoxesBehind(items, tables, opening) {
  const found = [];
  for (let i = 0; i + 1 < items.length; i++) {
    const taken = opening(i);
    if (!taken) continue;
    let j = i + taken;
    while (j < items.length && (items[j].k === 'pen' || items[j].k === 'glue' || items[j].k === 'kern' ||
      items[j].k === 'ev' || items[j].k === 'tl' || items[j].k === 'tb' || noHeight(items[j]))) j++;
    if (items[j]?.k !== 'box') return null;
    found.push(j);
    i = j;
  }
  return found.length === tables ? found : null;
}

/**
 * Whether one of the block's tabularray tables runs past the foot of the page
 * it lands on, the block set from `want` down as the page builder sets it.
 * `boxes` are the tables' boxes (tableBoxes). A line of the text after the
 * table that does not fit moves to the next page in print as here: TeX's
 * box, with what the body set before the table, is right there. Measured as
 * the whole block, a table that fitted with its note crossing the page was
 * split in isolation without the units the body's \SetTblrInner appended
 * (tex64-internal #148, Astra 22).
 */
export function tableCrossesPage(items, want, th, topskip, boxes) {
  const tall = new Set(boxes);
  let pos = want;
  let top = want <= 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.k === 'glue' || it.k === 'kern') {
      if (!top) pos += it.a ?? 0;
      continue;
    }
    if (it.k === 'pen') {
      if ((it.v ?? 0) <= -10000) top = true;
      continue;
    }
    if (it.k !== 'box' && it.k !== 'rule') continue;
    const h = it.h ?? 0;
    if (top) pos = Math.max(topskip - h, 0);
    top = false;
    if (pos + h > th + 0.5) {
      if (tall.has(i)) return true;
      pos = Math.max(topskip - h, 0); // the builder breaks before it
    }
    pos += h + (it.d ?? 0);
  }
  return false;
}

/**
 * Why an isolated compile of block `c`'s table might set it otherwise than
 * the body does, or null when it provably does not (rescue-classifier.js
 * bodyState, tableState, readsTargets, counterRisk): the isolated compile has
 * the preamble, the labels and the values of engine.counters, not what the
 * body before the block defined or set. Such a table stays in the chain, where
 * TeX breaks it with all of that (owedTableRooms): in isolation a \small, a
 * \sisetup or a \newcommand the rows use was lost (tex64-internal #148, Astra
 * 22–23), and so were a register read through a command's optional default, a
 * note after the table that printed it, and the section in the caption's
 * number after \counterwithin (Astra 24). Everything the isolated compile sets
 * is checked: the whole block. Once per block text.
 */
export function isolationRisk(engine, c) {
  const preamble = engine.lastPreamble ?? engine.preambleText ?? '';
  let memo = engine.isolationMemo;
  if (!memo || memo.preamble !== preamble || memo.literalEnvs !== engine.literalEnvs ||
      memo.counters !== engine.counters || memo.body.size > 4096) {
    const defs = preambleDefinitions(preamble, engine.literalEnvs, engine.counters);
    memo = engine.isolationMemo = {
      preamble, literalEnvs: engine.literalEnvs, counters: engine.counters, defs, numbers: counterRisk(defs),
      body: new Map(), table: new Map(),
    };
  }
  if (memo.numbers) return memo.numbers;
  const once = (map, text, check) => {
    let why = map.get(text);
    if (why === undefined) map.set(text, (why = check(text, memo.defs, engine.literalEnvs)));
    return why;
  };
  // (the preamble's own variables the body sets are let through where the
  // block provably does not read them: readsTargets)
  const targets = new Set();
  let open = 0;
  for (let i = 0; i < c; i++) {
    const s = once(memo.body, engine.blocks[i].text, bodyState);
    if (s.risk) return `${engine.blocks[i].id}: ${s.risk}`;
    for (const t of s.targets) targets.add(t);
    open += s.open;
  }
  if (open > 0) return 'a \\begingroup before the table is still open';
  const before = once(memo.body, tableLead(engine.blocks[c].text, engine.literalEnvs), bodyState);
  if (before.risk) return before.risk;
  for (const t of before.targets) targets.add(t);
  const state = once(memo.table, engine.blocks[c].text, tableState);
  return state.risk ?? readsTargets(targets, state, memo.defs);
}

/**
 * Whether block `c`, split for its place on the page and edited since, keeps
 * that split for its new text: a tabularray long table whose isolated compile
 * provably sets it as the body does (isolationRisk), with a last galley to
 * show meanwhile. The split that fits again is found by queueMovedOffsets
 * from the isolated compile's own galley.
 */
export function keepsContextSplit(engine, c) {
  const block = engine.blocks[c];
  return !!block?.galley?.state &&
    tabularrayLongTables(block.text, block.structuralSinks, engine.literalEnvs) > 0 && !isolationRisk(engine, c);
}

/**
 * The rooms block's tabularray long tables have to be set for, or null while
 * they break as print breaks them where they now stand. tabularray decides by
 * what the page has left, so TeX itself breaks the table in the chain, with
 * everything the body set before it, once it is told that room (daemon.lua
 * tdom_table_open). `parts` is what the page builder found where each part
 * begins (pagebuilder.js tableRooms); a part stays as it is between the limits
 * TeX gave for it, and first of all when it was set for that very room.
 */
export function owedTableRooms(block, parts) {
  const marks = parts && !block.galley.tdomStale && !block.galley.tdomColdPreview
    ? block.galley.items.filter((it) => it.k === 'tb') : [];
  let owed = false;
  const rooms = [];
  for (const m of marks) {
    const at = parts.get(`${m.n}:${m.s}`);
    if (!at) continue;
    rooms.push({ n: m.n, s: m.s, ...at });
    if (m.s === 0 && at.top !== !!m.top) owed = true;
    if (m.r != null && Math.abs(m.r - at.room) <= 0.01) continue;
    if ((m.lo != null && at.room < m.lo) || (m.hi != null && at.room >= m.hi)) owed = true;
  }
  return owed ? rooms : null;
}

/**
 * Where a splitting block goes that leaves the page it was given: its own
 * break there, one TeX chose, lost to a better one above it (pagebuilder.js
 * #lostBreak), and the page after that one takes it. It is compiled for the
 * position it has there: [position, page], or null where the position it was
 * given holds. That is so again when it is given another position (the text
 * above it changed), when it stays on the page after all, and when its
 * commands change. Letters typed into it do not ask the first compile again.
 */
function landingOf(block, prov, given) {
  const landing = prov.blockLanding?.get(block.id);
  const lost = !!prov.blockLost?.has(block.id);
  if (!lost && !block.breakLost) return null;
  const sig = (block.text.match(/\\(?:begin\s*\{[^{}]*\}|[A-Za-z@]+)/g) ?? []).join('');
  const same = block.breakLost?.sig === sig && block.breakLost.given === given ? block.breakLost : null;
  if (lost) block.breakLost = { sig, given, lost, n: (same?.n ?? 0) + (same?.lost ? 0 : 1) };
  else block.breakLost = same && { ...same, lost };
  if (!block.breakLost || block.breakLost.n > LOST_BREAKS || !landing) return null;
  return landing[1] > (prov.blockEntryPage?.get(block.id) ?? landing[1]) ? landing : null;
}

export function queueMovedOffsets(engine, { paginateNow, rescueCacheKey, pumpRescues }) {
  if (engine.mode !== 'structured') return;
  const prov = paginateNow();
  const entry = prov.blockEntry ?? new Map();
  const th = engine.geometry?.textheight ?? 0;
  const ts = engine.geometry?.topskip;
  const topskip = typeof ts === 'object' ? ts?.w ?? 0 : ts ?? 0;
  let queued = false;
  // The tables are broken one after the other: the break of one moves the next.
  let tableOwed = false;
  const breakTable = (block, c) => {
    const rooms = tableOwed ? null : owedTableRooms(block, prov.tableRooms?.get(block.id));
    if (!rooms) return;
    const sig = fnv1a(block.text);
    const waiting = block.contextNativeOwed === sig && engine.rescueQueue.has(block.id);
    const tries = block.tableTries?.sig === sig ? block.tableTries.n : 0;
    if (!waiting && tries >= TABLE_TRIES) return;
    if (!waiting) block.tableTries = { sig, n: tries + 1 };
    block.tableRooms = rooms;
    block.contextNativeOwed = sig;
    engine.rescueQueue.set(block.id, rescueCacheKey(block, c));
    tableOwed = true;
    queued = true;
  };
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
      // A table that was split in isolation and fits again where it now
      // stands (an edit above it shortened the page) goes back to that box:
      // the decision is the table's room, not its text (Astra 22).
      const items = block.galley?.items;
      if (!items || th <= 0 || !entry.has(block.id)) continue;
      const want = Math.round(entry.get(block.id) * 4) / 4;
      const boxH = (block.galley.h ?? 0) + (block.galley.d ?? 0);
      const over = boxH > th - want + 0.5 && !items.some((it) => it.k === 'eject');
      const tables = over ? tabularrayLongTables(block.text, block.structuralSinks, engine.literalEnvs) : 0;
      const boxes = tables > 0 ? tableBoxes(items, topskip, tables) : null;
      if (!over || (tables > 0 &&
          (!boxes || !tableCrossesPage(items, want, th, topskip, boxes) || isolationRisk(engine, c)))) {
        // (a table's isolated compile, queued and not yet in, is not wanted
        // now; and TeX's box stands here, so the changes start counting again)
        if (block.contextFlips) block.contextFlips = null;
        if (block.contextRescue != null && block.contextNative != null) {
          const sig = fnv1a(block.text);
          if (block.contextRescue === sig && block.contextNative.sig === sig) {
            block.contextRescue = null;
            engine.rescueQueue.delete(block.id);
          }
        }
        breakTable(block, c);
        continue;
      }
      const table = tables > 0;
      if (!table && !opensPackageBreakable(block.text, engine._packageBreakableRe)) {
        breakTable(block, c);
        continue;
      }
      const sig = fnv1a(block.text);
      if (block.contextRescue === sig) continue;
      block.contextRescue = sig;
      block.contextNativeOwed = null;
      // (what TeX's own box needs, to see where the table fits again)
      block.contextNative = table
        ? { sig, boxes, items: items.map(({ k, h, d, a, v }) => ({ k, h, d, a, v })) }
        : null;
      block.pageOffset = want;
      block.pageTop = want === 0 && !table;
      block.pageShort = prov.blockShort?.get(block.id) ?? null;
      engine.rescueQueue.set(block.id, rescueCacheKey(block, c));
      engine.contextRescues = (engine.contextRescues ?? 0) + 1;
      queued = true;
      continue;
    }
    // a tabularray table split in isolation that fits again where it now
    // stands goes back to TeX's own box: the walk typesets it in the chain
    // (engine-v3.js #asyncRescueOne, contextNativeOwed). Opened shortened,
    // the same table was right; edited to that, it stayed split without
    // the units the body appended (tex64-internal #148, Astra 22).
    const native = block.contextNative;
    if (native && th > 0 && entry.has(block.id) && native.sig === fnv1a(block.text)) {
      const at = Math.round(entry.get(block.id) * 4) / 4;
      const flips = block.contextFlips?.sig === native.sig ? block.contextFlips.n : 0;
      if (flips < CONTEXT_FLIPS &&
          (!tableCrossesPage(native.items, at, th, topskip, native.boxes) || isolationRisk(engine, c))) {
        block.contextFlips = { sig: native.sig, n: flips + 1 };
        block.contextRescue = null;
        block.contextNative = null;
        block.contextNativeOwed = native.sig;
        block.pageOffset = at;
        engine.rescueQueue.set(block.id, rescueCacheKey(block, c));
        queued = true;
        continue;
      }
    }
    // A table that kept its split through an edit (keepsContextSplit) has
    // no box of TeX's own for its text. It goes back to that box where the
    // body's state now reaches it, and where the isolated compile of its
    // text fits its place whole (rows deleted, or the page above it
    // shortened): the walk sets it in the chain as above.
    if (!native && block.contextRescue != null && th > 0 && entry.has(block.id) &&
        block.contextRescue === fnv1a(block.text) &&
        tabularrayLongTables(block.text, block.structuralSinks, engine.literalEnvs) > 0) {
      const sig = block.contextRescue;
      const at = Math.round(entry.get(block.id) * 4) / 4;
      const g = block.galley;
      const whole = !!g?.tdomSplit && g.tdomPaintSourceHash === block.hash && !g.tdomStale &&
        Math.abs((g.tdomPageOff ?? 0) - at) <= 0.001 &&
        !g.items.some((it) => it.k === 'eject') && (g.h ?? 0) + (g.d ?? 0) <= th - at + 0.5;
      const flips = block.contextFlips?.sig === sig ? block.contextFlips.n : 0;
      if (flips < CONTEXT_FLIPS && (whole || isolationRisk(engine, c))) {
        block.contextFlips = { sig, n: flips + 1 };
        block.contextRescue = null;
        block.contextNativeOwed = sig;
        block.pageOffset = at;
        engine.rescueQueue.set(block.id, rescueCacheKey(block, c));
        queued = true;
        continue;
      }
    }
    // 0.25bp quantum shared with the rescue key and the iso strut: a
    // want/have pair inside one quantum compiles to the same galley by
    // construction, so only a real grid step queues work
    const given = Math.round((entry.get(block.id) ?? 0) * 4) / 4;
    const landing = landingOf(block, prov, given);
    const want = opensOnFreshPage(block) ? 0 : landing ? Math.round(landing[0] * 4) / 4 : given;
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
      !opensTabularrayLongTable(block.text, block.structuralSinks, engine.literalEnvs);
    const topMoved = split && top !== !!block.galley.tdomPageTop;
    // the part of the offset a longtable took off the page for the moment
    // (pagebuilder.js blockShort), compiled as a shorter \vsize rather than
    // as material (iso-context.js); a galley compiled for another one is
    // re-split like one compiled at another offset
    block.pageShort = landing ? null : prov.blockShort?.get(block.id) ?? null;
    const shortMoved = !sameShort(compileShort(block), block.galley?.tdomPageShort ?? null);
    const items = block.galley?.items ?? [];
    // a split one: the room the floats leave it on the pages it continues
    // on (tex64-internal #129)
    let roomsMoved = false;
    if (items.some((it) => it.k === 'eject') && th > 0) {
      const wantRooms = continuationRooms(prov, block.id, th, landing?.[1]);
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
    if (Math.abs(want - have) <= 0.001 && !roomsMoved && !topMoved && !shortMoved) {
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
