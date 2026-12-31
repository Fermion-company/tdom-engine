import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { hasDefinitionEdit, pagesDrawing } from './update-helpers.js';
import { flushVanishedLabels, labelReferenceCandidates, pushLabelDependencies } from './reference-deps.js';
import { push2, resolvedInGalley, vecLocalsEqual } from './util/galley.js';
import { canDeferPlainVerification, sameClearpageContinuation } from './plain-preview.js';
import { chunkTargets } from './chunk-targets.js';
import { releasesHeld } from './name-run.js';
import { defsMoved } from './def-watch.js';
import { anyUnset, readerFirst, unset, unsetGalley } from './reader-first.js';
import { noteFontHome } from './font-home.js';

export async function runUpdateTypesetPhase(engine, {
  oldBlocks,
  diff,
  dirtySource,
  firstDirty,
  timer,
  defRe,
  plainPreviewAdmission = null,
  coldBudgetMs = 0,
  coldResume = false,
  // an edit (not a boot): a table of contents its pages do not show may wait
  deferToc = false,
  callbacks,
}) {
  const {
    nearestCheckpoint,
    typesetBlock,
    adoptGalley,
    queueChainWork,
    retypesetChain,
    paginateNow,
    computeToc,
    queueMovedOffsets,
    coldPreview = null,
    retireOffGrid,
  } = callbacks;
  // An input recovery that failed in a background pass owes this update the
  // full rebuild (engine-v3 #oweRecoveryRebuild): the update-level safety
  // net takes it from here.
  if (engine.recoveryRebuildOwed) {
    const owed = engine.recoveryRebuildOwed;
    engine.recoveryRebuildOwed = null;
    throw owed;
  }
  // The block typed into (one source-dirty block): its renders are the ones
  // the next keystroke spares (render-pump.js, tex64-internal #103)
  if (!coldResume && dirtySource.size === 1) engine.heldFocus = [...dirtySource][0];
  const dirtyBlocks = [];
  const depDirty = [];
  const changedLabels = new Set();
  // Only the first walk of this open, never a retry or an edit.
  if (engine.opening?.aux && !oldBlocks.length) {
    engine.labelTable.beginHints(engine.opening.aux, engine.geometry?.hyperref === 1, engine.blocks);
    engine.opening.aux = null;
  }
  let typesetCount = 0;
  let forkMs = 0;

  // Definition-bearing edits (docs/10 §I2b) forfeit suffix trust: scan the
  // changed window's old AND new text before deciding anything.
  const defEdit = hasDefinitionEdit(oldBlocks, engine.blocks, diff.bounds, defRe);
  // A block that held the version from before a command name accepted one
  // of its own again (name-run.js): the blocks after it were typeset in the
  // state of the held version, and the new one can differ from it where the
  // exit state does not look (a macro it defines). The walk does not stop
  // at that block when it reproduced the held galley and exit state, and
  // the rebuild takes the blocks after the one it stops at, as after a
  // definition edit. The same from the boundary before a block that held
  // one and is no longer the same block (deleted, merged, split, moved:
  // update-prepare.js, name-run.js loseHeld).
  let released = false;
  const lostFrom = engine.nameLostFrom ?? null;
  engine.nameLostFrom = null;

  // Bounded foreground walk (docs/10 §I1): typeset the edited region plus
  // its verification blocks, then STOP with a verdict — never walk the
  // document on the hot path. 'clean' keeps the preserved suffix as-is;
  // 'counters' hands the moving exit state to the async settle pass;
  // 'leak' (galley divergence past the budget, or a definition edit)
  // distrusts the suffix and hands it to the async rebuild pass.
  let verdict = null;
  let verifyGalleyBudget = 8; // layout-coupled clean blocks absorbed inline
  let verifyLocalBudget = 4; // \prevdepth/\lastskip ripple blocks absorbed inline
  // Highest index still missing a galley at walk start. The walk fills
  // galleys monotonically at its own index, so "any hole at >= i" is
  // exactly i <= lastNoGalley — the old per-iteration blocks.slice(i)
  // .some() scan was O(blocks²) on long walks (boot, paste, leak).
  let lastNoGalley = -1;
  for (let k = engine.blocks.length - 1; k >= 0; k--) {
    if (!engine.blocks[k].galley) {
      lastNoGalley = k;
      break;
    }
  }
  let lastDirty = firstDirty;
  for (let k = engine.blocks.length - 1; k >= 0; k--) {
    if (dirtySource.has(engine.blocks[k].id)) {
      lastDirty = k;
      break;
    }
  }
  // The block that follows removed ones (none stands in their place) is
  // read in another state than its galley was typeset in, as the block
  // after an edited one is, but no block before it is dirty: the walk
  // typesets it as it does a dirty block, and does not pass over it on the
  // way to one (it kept "Hourly plot" from a removed block's \gdef,
  // tex64-internal #151).
  const removedAt = new Set((diff.bounds?.removedAt ?? []).filter((k) => k < engine.blocks.length));
  for (const k of removedAt) lastDirty = Math.max(lastDirty, k);
  // The page swaps atomically. A clean galley below the edited box is not
  // a usable stopping point while later exact pixels on that page are cold.
  let firstDisplay = firstDirty;
  let lastDisplay = lastDirty;
  const displayReplay = new Set();
  // the blocks on the pages the edit itself is on
  let editedPages = null;
  const onEditedPage = (id) => (editedPages ??= new Set([...pagesDrawing(engine.pages, dirtySource)]
    .flatMap((page) => (page.draw ?? []).map((draw) => draw.u?.blockId)))).has(id);
  if (engine.previewPolicy === 'structured' && engine.foregroundRenderIds) {
    for (let k = 0; k < engine.blocks.length; k++) {
      const block = engine.blocks[k];
      if (!block.needsRender) continue;
      if (!engine.foregroundRenderIds.has(block.id)) continue;
      if (!chunkTargets(block).some(target => engine.chunks.get(target.key)?.forGalley !== block.galleyHash)) continue;
      // RENDER can use a retained input directly; it needs no foreground
      // replay merely because its exact pixels have not been requested yet.
      if (engine.checkpoints.has(k)) {
        // The checkpoint in front of the block is still there: hold it for
        // the render instead of replaying up to the block. An edit keeps
        // only eight pins, so a page with more blocks than that dropped the
        // pin of its last ones, and the first keystroke after a caret warm
        // re-typeset fifteen blocks (0.4 s on the 389-page book) to draw one.
        if (!(engine.blocks.length + 1 <= engine.maxCheckpoints ||
            engine.editHold.includes(k) || engine.renderHold.has(k))) {
          engine.renderHold.set(k, block.id);
        }
        continue;
      }
      // Pixels missing on the page tied to the edited one from before it do
      // not send the walk back for them: with the boundaries in between
      // retired it started near the head of the chapter, stopped cold, and
      // the typed text itself waited (2.7 s where the block's own checkpoint
      // was standing). The viewer holds the edited page for that one only
      // while it is in sight, and asks for a warm of it then.
      if (k < firstDirty && !onEditedPage(block.id)) continue;
      displayReplay.add(k);
      firstDisplay = Math.min(firstDisplay, k);
      lastDisplay = Math.max(lastDisplay, k);
    }
  }
  const replayToken = {};
  // A document being opened, or a chapter Live moves to, is laid out as far
  // as the reader's page first (reader-first.js). `left`: the walk stopped
  // there, and the blocks after it are the cold resume's.
  const reader = coldResume ? null : readerFirst(engine, { lastDirty, retire: retireOffGrid });
  let left = false;
  let i = nearestCheckpoint(Math.min(firstDisplay, engine.blocks.length));
  // (the next chapter is laid out from here too: its fonts are loaded ahead, font-home.js)
  noteFontHome(engine, i, reader ? reader.at : -1);
  // a walk that threw left its preview running
  engine.coldPreviewActive?.cancel();
  engine.coldPreviewActive = null;
  // Cold preview (docs/10 §10.4b): when the clean prefix between the nearest
  // checkpoint and the one edited block is expected to take a while to
  // replay, typeset that block right away in a fork of the same checkpoint,
  // beside the walk. The walk then stops cold once the preview is in (or at
  // the budget) and shows it, instead of leaving the old text on the page
  // until the resume walk arrives. Not while other blocks on the page still
  // need exact pixels: the page cannot paint before the walk reaches them.
  let preview = null;
  const costTo = (from) => {
    let ms = 0;
    for (let k = from; k < firstDirty; k++) ms += Number(engine.blocks[k].typesetCostMs) || 0;
    return ms;
  };
  if (coldPreview && coldBudgetMs > 0 && !defEdit && dirtySource.size === 1 &&
      firstDirty < engine.blocks.length && dirtySource.has(engine.blocks[firstDirty].id) && i < firstDirty &&
      firstDisplay === firstDirty && lastDisplay === lastDirty) {
    const estimateMs = costTo(i);
    if (estimateMs > (engine.coldPreviewFromMs ?? 500)) {
      const block = engine.blocks[firstDirty];
      const startedAt = performance.now();
      let started = null;
      try {
        started = coldPreview(firstDirty, i);
      } catch (err) {
        engine.diagnostics?.push(`cold preview of ${block.id}: ${err?.message ?? err}`);
      }
      if (started) {
        preview = {
          block, text: block.text, estimateMs: Math.round(estimateMs), galley: undefined, readyMs: null, startedAt,
        };
        preview.cancel = started.cancel;
        preview.release = started.release;
        // a rescue preview is shown when it lands; the walk never waits on it
        preview.noWait = !!started.noWait;
        engine.coldPreviewActive = started;
        preview.compile = started.galley.catch(() => null).then((galley) => {
          preview.galley = galley;
          preview.readyMs = Math.round(performance.now() - startedAt);
          return galley;
        });
      }
    }
  }
  const walkStartedAt = performance.now();
  let recordingMs = 0;
  let typesetDirty = false; // a source-dirty or galley-less block is behind the walk
  // per-block walk timing for the report: [index, ms, flags]
  const walkTrace = [];
  engine.lastWalkTrace = {
    coldResume, firstDirty, lastDirty, from: i, dirty: dirtySource.size, lastNoGalley, blocks: walkTrace,
  };
  // the walk may stop cold here: its starting checkpoint, or the boundary
  // after a clean replay that reproduced its galley and exit state
  let atCleanBoundary = true;
  let previewAwaited = false;
  // Open uses the full foreground walk, unless the host named the reader's
  // place: a paintable prefix can place ink (and its source hits) on a sheet
  // that the rest of the walk moves. The sheets before the last one of a
  // prefix are closed, and the last one waits (reader-first.js unsetGalley).
  while (i < engine.blocks.length) {
    // the boundary the walk stands on: pinned while it waits for a cold
    // preview below (engine-v3 #enforceCheckpointCap)
    engine.walkAt = i;
    // While a cold preview is in flight and the walk would still be far from
    // the block when it lands (so it would stop cold at the next boundary
    // anyway), wait for it here instead of stepping the next clean block
    // beside it: both children compete for the same cores, and one heavy
    // block steps for longer than the preview takes. A short rest is still
    // walked, natively. A preview that fails or is late leaves the walk to
    // go on as before.
    // A keystroke waiting for the lock carries newer text: stop at this
    // boundary (the walk's start included) instead of waiting on it.
    if (!coldResume && coldBudgetMs > 0 && atCleanBoundary && i < firstDirty && engine.keystrokePending > 0) {
      verdict = 'cold';
      break;
    }
    const previewEtaMs = preview
      ? Math.max(0, (Number(preview.block.typesetCostMs) || 300) + 100 - (performance.now() - preview.startedAt))
      : 0;
    if (preview && !preview.noWait && !previewAwaited && atCleanBoundary && i < firstDirty &&
        previewEtaMs < (engine.coldPreviewWaitMs ?? 1000) &&
        costTo(i) - previewEtaMs > (engine.coldPreviewFromMs ?? 500) / 2) {
      previewAwaited = true;
      let timer = null;
      const galley = preview.galley !== undefined ? preview.galley : await Promise.race([
        preview.compile,
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), engine.coldPreviewWaitMs ?? 1000); }),
      ]);
      clearTimeout(timer);
      if (galley) {
        verdict = 'cold';
        break;
      }
    }
    // A heavy clean block next, with the preview still out, and a budget the
    // walk would overrun on it (so it stops cold right after it anyway):
    // stepping it only holds the keystroke, and its replay competes with the
    // preview's child for the cores. Wait for the preview instead, no longer
    // than the step would take (by its estimate), then stop cold here either
    // way: a preview that landed is shown in this reply, one still out gets
    // the ordinary post-walk wait, and the step is the cold pass's to replay
    // behind its idle gate (a keystroke then waits for no more than the
    // rest of it). A failed preview leaves the walk to go on. On the
    // 316-page book a box replayed for 3.1 s under load while its preview
    // landed (tex64-internal #104).
    // Once per block: the next walk that reaches it steps it. In a burst
    // each keystroke queues behind the last reply, the cold pass never gets
    // its idle gate, and every keystroke waited at the same boundary while
    // the walk never moved on (six in a row on the 316-page book).
    const nextReplayMs = 2 * (Number(engine.blocks[i]?.typesetCostMs) || 0);
    const heavyMs = engine.coldHeavyStepMs ?? 500;
    const waitedHere = engine.heavyWaitId != null && engine.heavyWaitId === engine.blocks[i]?.id;
    if (waitedHere) engine.heavyWaitId = null;
    if (preview && !preview.noWait && preview.galley === undefined && !coldResume && coldBudgetMs > 0 && !waitedHere &&
        (engine.coldPreviewWaitMs ?? 1000) > 0 && atCleanBoundary && i < firstDirty && nextReplayMs > heavyMs &&
        performance.now() - walkStartedAt - recordingMs + nextReplayMs > coldBudgetMs) {
      const sinceStart = performance.now() - preview.startedAt;
      const waitMs = Math.min(nextReplayMs, (engine.coldPreviewTimeoutMs ?? 15_000) - sinceStart - 500);
      if (waitMs > 0) {
        const waitedAt = performance.now();
        let timer = null;
        let poll = null;
        await Promise.race([
          preview.compile,
          new Promise((resolve) => { timer = setTimeout(resolve, waitMs); }),
          new Promise((resolve) => {
            poll = setInterval(() => { if (engine.keystrokePending > 0) resolve(); }, 25);
          }),
        ]);
        clearTimeout(timer);
        clearInterval(poll);
        if (walkTrace.length < 48) walkTrace.push([i, Math.round(performance.now() - waitedAt), 'w']);
        if (preview.galley !== null) {
          engine.heavyWaitId = engine.blocks[i]?.id ?? null;
          verdict = 'cold';
          break;
        }
      }
    }
    // /status liveness marker: which block the foreground pass is on —
    // a long boot walk shows movement instead of silence
    engine.progress = { phase: 'typeset', at: i + 1, total: engine.blocks.length };
    const block = engine.blocks[i];
    // a cold preview is no witness of the block's own typeset (§10.4b)
    const before = { hash: block.galley?.tdomColdPreview ? null : block.galleyHash,
      state: block.stateVec, defs: block.defSig, hadGalley: !unset(block), galley: block.galley };
    // The edited source block carries the old galley but not its closure;
    // that certificate was checked on oldBlocks before the walk.
    const plainBefore = plainPreviewAdmission?.blockId === block.id &&
      block.galley === plainPreviewAdmission.galley && block.stateVec === plainPreviewAdmission.stateVec
      ? plainPreviewAdmission.witness : null;
    reader?.enters(i);
    const t0 = performance.now();
    const galley = await typesetBlock(i, i < firstDirty ? replayToken : null);
    if (!released && (releasesHeld(before.galley, galley) || (lostFrom != null && i >= lostFrom))) released = true;
    recordingMs += galley.furnitureMs ?? 0;
    forkMs += performance.now() - t0;
    typesetCount++;
    const wasClean = before.hadGalley && !dirtySource.has(block.id);
    if (!wasClean) typesetDirty = true;
    adoptGalley(block, galley);
    reader?.leaves(i);
    // A name the document's definitions assign holds something else after
    // this block than it did (def-watch.js): the blocks after it were
    // typeset with the old value, which neither the galley nor the exit
    // state shows. As for a released version: the walk does not stop on a
    // reproduced galley, and the rebuild takes the blocks after its stop.
    // A new block is compared with the block before it (what the block
    // after it was typeset with). Where the comparison cannot be made (a
    // side without a digest) for a block whose text or input changed, the
    // names are taken to have moved.
    // (a root whose jobs report what the watched names hold: def-watch.js)
    if (!released && engine.defsReported === true) {
      const was = before.hadGalley ? before.defs : (i > 0 ? engine.blocks[i - 1].defSig : null);
      if (defsMoved(was, block.defSig)) released = true;
      else if ((!wasClean || removedAt.has(i)) && !(was && block.defSig)) released = true;
    }
    // track label movements
    for (const l of galley.labels ?? []) {
      if (engine.labelTable.get(l.k) !== l.v) {
        changedLabels.add(l.k);
        engine.labelTable.set(l.k, l.v);
      }
      if (l.h != null) engine.hrefTable.set(l.k, l.h);
    }
    const changed = block.galleyHash !== before.hash || block.stateVec !== before.state;
    atCleanBoundary = wasClean && !changed;
    if (walkTrace.length < 48) {
      walkTrace.push([i, Math.round(performance.now() - t0),
        `${wasClean ? 'c' : 'd'}${changed ? 'x' : ''}${block.rescued ? 'r' : ''}${preview?.galley ? 'p' : ''}`]);
    }
    if (changed || !wasClean) {
      dirtyBlocks.push(block.id);
      if (wasClean) {
        push2(depDirty, changedLabels.size ? 'label' : 'counter', 'chain', block.id);
      }
    }
    i++;
    // The reader's page is closed, or this is the rest of such a chapter and
    // a keystroke waits: the boundary here is as good as any other to go on
    // from, no block after it has been typeset in another state.
    if (reader?.stopsAt(i, forkMs / typesetCount) ||
        (coldResume && !before.hadGalley && engine.editPending > 0 && i < engine.blocks.length && unset(engine.blocks[i]))) {
      left = true;
      verdict = 'cold';
      break;
    }
    // Cold prefix (docs/10 §10.4a): this block was a clean replay on the way
    // to a source-dirty block that is still ahead. Past the budget, stop at
    // this completed boundary instead of holding the keystroke for the whole
    // sparse replay; the chain pass resumes from here and re-runs the update.
    // A cold resume stops only once it has typeset one of its own blocks, or
    // for a keystroke waiting on the lock: its walk may start before the
    // boundary the chain pass reached (an exact neighbour whose input boundary
    // is not held, a block another walk already typeset), and a stop there
    // re-queues the same blocks with no progress. A waiting keystroke (not a
    // waiting resume) stops any walk at its next such boundary, budget or
    // not: it carries newer text, and the boundary stays pinned for the next
    // pass (measured: a keystroke waited 3.7 s for a resume to spend its
    // budget).
    if (coldBudgetMs > 0 && wasClean && !changed && i <= lastDirty &&
        (!coldResume || typesetDirty || engine.editPending > 0) &&
        (performance.now() - walkStartedAt - recordingMs > coldBudgetMs || engine.keystrokePending > 0 ||
          // a preview in hand ends the walk unless the rest is short
          (preview?.galley && costTo(i) > (engine.coldPreviewFromMs ?? 500) / 2))) {
      verdict = 'cold';
      break;
    }
    // External project updates can dirty disjoint blocks in one source
    // snapshot (for example an included chapter plus the generated .bbl at
    // the end). Never accept an intermediate clean block as convergence
    // while a later source-dirty block is still waiting. But once this
    // clean block reproduced its galley and exit state, the blocks up to the
    // next dirty one would too: resume there, from the boundary the edit
    // kept before it (diffBlocks' boundaryMap), instead of re-typesetting
    // every block in between (tex64-internal #96).
    if (i <= lastDisplay) {
      if (wasClean && !changed && !defEdit && !released && !changedLabels.size && !preview) {
        let next = i;
        while (next < engine.blocks.length && !dirtySource.has(engine.blocks[next].id) &&
          engine.blocks[next].galley && !displayReplay.has(next) && !removedAt.has(next)) next++;
        // the nearest kept boundary at or before that block (the walk
        // replays from it up to the dirty block, as from its start)
        let to = Math.min(next, engine.blocks.length - 1);
        while (to > i && !engine.checkpoints.has(to)) to--;
        if (to > i) {
          if (walkTrace.length < 48) walkTrace.push([i, 0, `skip>${to}`]);
          i = to;
        }
      }
      continue;
    }
    if (!wasClean) {
      if (!defEdit && !released && changed && i > lastNoGalley && i < engine.blocks.length &&
          dirtyBlocks.length === 1 && dirtyBlocks[0] === block.id && !changedLabels.size &&
          canDeferPlainVerification(plainPreviewAdmission, plainBefore, block)) {
        verdict = 'verify';
        break;
      }
      // an EDITED block that reproduced its galley AND exit state exactly
      // (stale-first rescue reuse, comment-only change) moved nothing:
      // converge without paying a verification job
      if (!changed && before.hadGalley && i > lastNoGalley && !released) {
        verdict = 'clean';
        break;
      }
      continue; // still consuming the edited/new region
    }
    if (!changed) {
      // convergence: exit state and galley reproduced exactly. Galley-less
      // blocks ahead (boot/reboot fill) still need a walk; moved-label
      // dependents are handled by the backward-reference pass below.
      const holes = i <= lastNoGalley;
      if (!holes) {
        verdict = 'clean';
        break;
      }
      continue;
    }
    const prose = engine.blocks[i - 2];
    if (!defEdit && !released && !changedLabels.size && plainPreviewAdmission?.prose && prose?.id === plainPreviewAdmission.blockId &&
        before.state === block.stateVec && i > lastNoGalley && i < engine.blocks.length &&
        sameClearpageContinuation(before.galley, galley, plainPreviewAdmission.galley, prose.galley)) {
      verdict = 'verify';
      break;
    }
    if (block.galleyHash !== before.hash) {
      // real layout coupling (\addvspace max-merge, @nobreak …) extends
      // the edited region — within a budget. A long cascade means an
      // untracked state (font switch, macro) is flowing downstream.
      if (verifyGalleyBudget-- > 0) continue;
      verdict = 'leak';
      break;
    }
    // galley identical, exit state moved: counters and/or the local tail
    if (vecLocalsEqual(before.state, block.stateVec)) {
      verdict = 'counters';
      break;
    }
    if (verifyLocalBudget-- > 0) continue; // let \prevdepth ripples settle
    verdict = 'counters';
    break;
  }
  if ((defEdit || released) && verdict && !left) verdict = 'leak';
  // (a walk that stopped before that boundary: the next one owes it)
  if (lostFrom != null && !released && lostFrom < engine.blocks.length) engine.nameLostFrom = lostFrom;
  const fgStop = i;
  const walkMs = Math.round(performance.now() - walkStartedAt);

  // A cold stop leaves every source-dirty block at or past the boundary with
  // a galley older than its text. Remember them: the resume walk targets the
  // first one, and any walk that re-typesets one drops it again (adoptGalley).
  let cold = null;
  if (verdict === 'cold' && preview && fgStop < firstDirty && engine.blocks[firstDirty] === preview.block &&
      preview.block.text === preview.text) {
    // A budget stop can come before the preview: wait a bounded while for
    // it, then show it. The block stays source-dirty below (coldDirty), so
    // the resume walk still typesets it in its own lineage and replaces it.
    // Not while a newer keystroke waits for the lock: it carries newer text.
    let timer = null;
    const galley = preview.galley !== undefined ? preview.galley
      : engine.keystrokePending > 0 || preview.noWait ? null : await Promise.race([
      preview.compile,
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), engine.coldPreviewWaitMs ?? 1000); }),
    ]);
    clearTimeout(timer);
    if (galley && engine.blocks[firstDirty] === preview.block && preview.block.text === preview.text) {
      // Downstream blocks were typeset against the old exit state: keep it
      // on the block, so the walk that typesets it natively compares against
      // what they assumed and carries a moved counter on (§10.4).
      const exitState = preview.block.stateVec;
      const exitDefs = preview.block.defSig;
      adoptGalley(preview.block, galley);
      preview.block.stateVec = exitState;
      preview.block.defSig = exitDefs;
      if (!dirtyBlocks.includes(preview.block.id)) dirtyBlocks.push(preview.block.id);
      engine.coldPreviews = (engine.coldPreviews ?? 0) + 1;
      preview.adopted = true;
      // glyph-only: no RENDER will want the checkpoint it forked
      if (!preview.block.needsRender) preview.release();
    }
  }
  engine.walkAt = null;
  // the walk reached the block itself, or the preview came too late
  if (preview && !preview.adopted) preview.cancel();
  engine.coldPreviewActive = null;
  // (where the next keystroke replays from, until the rest is laid out)
  if (!coldResume) {
    engine.readerHold = reader?.held() ?? null;
    engine.readerHoldAt = Date.now();
  }
  if (left) {
    for (let k = fgStop; k < engine.blocks.length; k++) {
      if (!engine.blocks[k].galley) adoptGalley(engine.blocks[k], unsetGalley(engine, k));
    }
  }
  if (verdict === 'cold') {
    const pending = [];
    for (let k = fgStop; k < engine.blocks.length; k++) {
      const block = engine.blocks[k];
      // (the block after removed ones: its galley predates its input)
      if (dirtySource.has(block.id) || unset(block) || removedAt.has(k)) pending.push(block.id);
    }
    for (const id of pending) engine.coldDirty.add(id);
    cold = {
      pending,
      from: fgStop,
      preview: preview ? {
        block: preview.block.id, adopted: !!preview.adopted, estimateMs: preview.estimateMs,
        readyMs: preview.readyMs, walkMs,
      } : null,
    };
    engine.coldTrace = { stopAt: performance.now() };
    queueChainWork('cold', fgStop, changedLabels);
    // What this walk found and only the rest can finish goes with it: the
    // blocks after the last one left, typeset with another definition, and
    // the paragraphs that name a label the walk set after them.
    if (left) {
      let after = engine.blocks.length;
      while (after > fgStop && !unset(engine.blocks[after - 1])) after--;
      if ((defEdit || released) && after < engine.blocks.length) queueChainWork('rebuild', after, changedLabels);
      else if (changedLabels.size) queueChainWork('settle', fgStop, changedLabels);
    }
  }

  // verdict dispatch: anything beyond the foreground bound is DEFERRED
  if (verdict === 'counters' || verdict === 'leak' || verdict === 'verify') {
    if (verdict === 'leak') {
      // the suffix lineage can no longer be trusted — kill it; the async
      // rebuild re-typesets serially from the stop point
      for (const [idx, peer] of [...engine.checkpoints]) {
        if (idx > fgStop) {
          peer.send('DIE\n');
          if (peer.pid) engine.dyingPids?.add(peer.pid);
          engine.checkpoints.delete(idx);
        }
      }
      for (const idx of [...engine.renderHold.keys()]) {
        if (idx > fgStop) engine.renderHold.delete(idx);
      }
    }
    queueChainWork(verdict === 'leak' ? 'rebuild' : 'settle', fgStop, changedLabels);
    if (verdict === 'verify') engine.pendingChain.plainBlockId = plainPreviewAdmission.blockId;
  }

  if (engine.labelTable.hints && !anyUnset(engine)) {
    engine.labelTable.finishHints(engine.labelCount, engine.hrefTable, oldBlocks.length ? changedLabels : null);
  }
  flushVanishedLabels(engine.vanishedLabels, engine.labelCount, engine.labelTable, changedLabels);

  // Backward references: a label defined LATER in the chain (new figure,
  // renamed equation...) can be referenced by EARLIER blocks, which the
  // forward pass never revisits. Retypeset those ref-users explicitly —
  // candidates come from the ref index, not a full block scan. With chain
  // work pending, labels are still moving: the async pass runs this after
  // the suffix settles (#chainAfterPass) instead.
  if (changedLabels.size && !engine.pendingChain) {
    const candidates = labelReferenceCandidates(changedLabels, engine.refIndex);
    for (let c = 0; c < engine.blocks.length && candidates.size; c++) {
      const block = engine.blocks[c];
      if (!candidates.has(block.id)) continue;
      candidates.delete(block.id);
      const hit = (block.galley?.refs ?? []).some(
        (k) => changedLabels.has(k) && !resolvedInGalley(block, k, engine.labelTable)
      );
      if (!hit) continue;
      const from = nearestCheckpoint(c);
      await retypesetChain(from, c, (j, changed) => {
        typesetCount++;
        if (j === c && changed) {
          dirtyBlocks.push(block.id);
          for (const k of block.galley.refs ?? []) {
            if (changedLabels.has(k)) push2(depDirty, 'label', k, block.id);
          }
        } else if (j > c && changed) {
          dirtyBlocks.push(engine.blocks[j].id);
        }
      });
    }
  }
  timer.lap('typeset');

  pushLabelDependencies(depDirty, changedLabels, engine.refIndex);

  // ---- live table of contents -----------------------------------------
  // Provisional pagination gives page numbers; if the toc data moved,
  // retypeset the \tableofcontents blocks with the fresh toc file.
  // Fixed point: the toc block's own height shifts page numbers, which
  // shift the toc — iterate like latex reruns would, but per block.
  // Deferred to #chainAfterPass while chain work is pending (page numbers
  // are still moving until the suffix settles).
  let tocDeferred = false;
  const tocRuns = !engine.pendingChain;
  for (let pass = 0; pass < 3 && tocRuns && !engine.pendingChain; pass++) {
    const prov = paginateNow();
    const toc = computeToc(prov);
    if (toc.hash === engine.tocHash) break;
    // An edit of anything but the table of contents itself (a heading typed
    // into, a line that moves the headings after it to other pages) is shown
    // at once and leaves the table owed: once the typing is quiet the
    // scheduler queues the settle pass that runs this same fixed point
    // (background-scheduler.js, chain-pass.js chainAfterPass). On a 72-page
    // book it took 0.5 to 3.7 s of the keystroke that added a line, and a
    // heading typed into on the page of the table waited 74 to 128 ms of it
    // with every key. (Not queued now: chain work pending in front of the
    // paragraph typed in sends every later keystroke back to verifying the
    // paragraph after it before it is shown.)
    if (pass === 0 && deferToc && engine.blocks.some((block) => block.consumesToc) &&
        !engine.blocks.some((block) => block.consumesToc && dirtySource.has(block.id))) {
      engine.tocOwed = true;
      tocDeferred = true;
      break;
    }
    engine.tocHash = toc.hash;
    for (const [ext, content] of Object.entries(toc.contents)) {
      writeFileSync(path.join(engine.workDir, `driver.${ext}`), content);
    }
    let anyConsumer = false;
    for (let c = 0; c < engine.blocks.length; c++) {
      const block = engine.blocks[c];
      if (!block.consumesToc) continue;
      anyConsumer = true;
      const from = nearestCheckpoint(c);
      await retypesetChain(from, c, (j, changed) => {
        typesetCount++;
        if (changed && j >= c) {
          dirtyBlocks.push(engine.blocks[j].id);
          if (j === c) push2(depDirty, 'toc', 'contents', block.id);
        }
      });
    }
    if (!anyConsumer) break;
  }
  if (tocRuns && !tocDeferred) engine.tocOwed = false; // (done here after all)
  timer.lap('toc');

  // ---- page-context-sensitive rescues ---------------------------------
  // A rescued environment that reads \pagegoal-\pagetotal (mdframed,
  // breakable tcolorbox …) splits by its position ON the page. An edit
  // near the top of the document moves EVERY later block's offset, so
  // walking re-rescue chains here would be O(document) on the hot path
  // (measured: 2 minutes for a one-character edit). Instead: update the
  // offsets, queue the affected rescues, and let the async exact
  // pipeline iterate to the fixed point — the stale galleys stay on
  // screen meanwhile, and canonical guarantees the final pixels.
  queueMovedOffsets();
  timer.lap('pagectx');
  Object.assign(engine.lastWalkTrace, { typeset: typesetCount, stop: fgStop, verdict, ms: walkMs });
  // (the place named was for this walk: a later one is of its own edit)
  if (!coldResume) engine.reader = null;
  engine._typesetResult = { dirtyBlocks, depDirty, changedLabels, typesetCount, forkMs, fgStop, verdict, cold };
}

