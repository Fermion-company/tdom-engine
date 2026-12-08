import { performance } from 'node:perf_hooks';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolvedInGalley } from './util/galley.js';
import { endWalkRetain } from './walk-preemption.js';
import { releasesHeld } from './name-run.js';
import { defsMoved } from './def-watch.js';

/**
 * The deferred chain pass. 'settle': re-typeset forward from the stop
 * point until a clean block reproduces its galley AND exit state exactly
 * (the moving counters have been chased to convergence). 'rebuild': same
 * walk but to the end of the document — after a definition edit or an
 * untracked-state leak no early convergence can be trusted. Both are
 * resumable: bgAbort (set by the next edit) exits between blocks with
 * work.from advanced, and the pass re-runs after that edit's own
 * foreground. Changed galleys stream to the client through the async
 * patch channel; stale galleys stay on screen meanwhile (old-but-clean
 * beats fast-but-wrong, and canonical owns the final pixels regardless).
 */
export async function runChainPass(engine, callbacks) {
  const {
    nearestCheckpoint,
    typesetBlock,
    adoptGalley,
    queueRender,
    asyncRepaginate,
    chainAfterPass,
    enforceCheckpointCap,
    retypesetChain,
    pinBoundary,
    gridMissing,
  } = callbacks;
  const work = engine.pendingChain;
  if (!work) return;
  engine.bgActive = true;
  try {
    if (work.kind === 'grid') {
      // Materialize keep-set boundaries that have no resident continuation
      // (docs/03). Each target is reached by the same consuming STEP replay
      // as the cold walk, from the nearest boundary below it; the fork at
      // the target stays because the keep set holds it, and the cap then
      // retires the near-miss neighbour the boot walk left instead. Lowest
      // priority: any other chain work replaces it, an edit or a caret warm
      // stops it at the next block boundary, and it resumes on the next
      // idle gate. Bounded per pass so a keep set that keeps moving with
      // fresh cost samples cannot spin.
      // A queued rescue waiting to adopt (engine #asyncRescueOne) fixes a
      // page on screen now; a grid boundary only speeds up a later cold
      // edit. Yield to it at the next block boundary as to an edit.
      const yieldGrid = () => engine.bgAbort || engine.editPending > 0 || engine.rescueAdoptWaiting > 0;
      let budget = work.budget ?? Infinity;
      while (budget-- > 0) {
        if (yieldGrid()) return;
        const missing = gridMissing();
        if (!missing.length) break;
        // A boundary this plan already materialized is missing again: the
        // resident cap (shared with shipping) retired it, so filling would
        // only churn forks. Stall until the plan changes.
        if (missing.some((idx) => engine.gridFill.given.has(idx))) {
          engine.gridFill.stalled = true;
          break;
        }
        const target = missing[0];
        const from = nearestCheckpoint(target);
        if (from >= target) break;
        const startedAt = performance.now();
        if (process.env.TDOM_TRACE_GRID) console.error('[grid] walk', JSON.stringify({ from, target, missing: missing.length, t: Math.round(performance.now()) }));
        engine.progress = { phase: 'grid', at: from + 1, total: target };
        engine.coldWalking = true; // killed mid-block only by an edit elsewhere (see #update)
        engine.bgWalkTarget = target;
        let n;
        try {
          n = await retypesetChain(
            from,
            target - 1,
            (j) => { engine.progress = { phase: 'grid', at: j + 2, total: target }; },
            yieldGrid
          );
        } finally {
          engine.coldWalking = false;
          engine.bgWalkTarget = null;
        }
        const reached = from + (n < 0 ? -n - 1 : n);
        if (process.env.TDOM_TRACE_GRID) console.error('[grid] done', JSON.stringify({ from, target, reached, n, abort: engine.bgAbort, has: engine.checkpoints.has(target), t: Math.round(performance.now()) }));
        engine.gridFill.passes++;
        engine.gridFill.ms += Math.round(performance.now() - startedAt);
        engine.gridFill.last = { from, target, reached, at: Date.now() };
        if (n < 0 || yieldGrid()) {
          pinBoundary(reached);
          return; // resumes from the pinned boundary on the next idle gate
        }
        if (!engine.checkpoints.has(target)) break; // refused or retired at once: stop the churn
        engine.gridFill.materialized++;
        engine.gridFill.given.add(target);
        enforceCheckpointCap();
      }
      if (engine.pendingChain === work) engine.pendingChain = null;
      return;
    }
    if (work.kind === 'cold') {
      if (engine.coldTrace) engine.coldTrace.passLockAt = performance.now();
      // Cold resume (docs/10 §10.4a): finish the sparse replay a budgeted
      // keystroke stopped, up to the first block whose galley predates its
      // text. The replay consumes its own continuations (STEP) exactly like
      // the foreground prefix walk; an edit aborts it between blocks and the
      // boundary it reached is pinned so the next pass resumes there. When
      // the input boundary of that block is live, the scheduler re-runs the
      // update outside this lock ('resume'); a pending settle/rebuild that
      // was queued before is carried through and re-queued by that update.
      if (work.phase === 'blocks') {
        // Every block is typeset already when another walk (a caret warm)
        // passed over it: nothing to replay, but the keystroke still owes
        // its report and anchor — go straight to the resume.
        const target = engine.blocks.findIndex((block) => engine.coldDirty?.has(block.id));
        const from = target < 0 ? -1 : nearestCheckpoint(target);
        if (target >= 0 && from < target) {
          engine.progress = { phase: 'cold', at: from + 1, total: target };
          // Not killed mid-block by an edit of the same file (see #update):
          // it sets bgAbort and the walk returns at its next boundary, which
          // stays live.
          engine.coldWalking = true;
          engine.bgWalkTarget = target;
          engine.walkRetains = true;
          engine.walkRetainedAt = performance.now();
          engine.walkRetainedIdx = null;
          // walk telemetry for the deferred report (docs/10 §10.4a): where
          // the replay started, how far it got, and each block's cost
          const walkStartedAt = performance.now();
          let lastAt = walkStartedAt;
          engine.coldWalkTrace = []; // report timing only
          const perBlockMs = [];
          let n;
          try {
            n = await retypesetChain(
              from,
              target - 1,
              (j) => {
                engine.progress = { phase: 'cold', at: j + 2, total: target };
                const now = performance.now();
                perBlockMs.push(Math.round(now - lastAt));
                engine.coldWalkTrace?.push([j, Math.round(now - lastAt), engine.blocks[j]?.rescued ? 'r' : '']);
                lastAt = now;
              },
              () => engine.bgAbort || engine.editPending > 0
            );
          } finally {
            engine.coldWalking = false;
            engine.bgWalkTarget = null;
            endWalkRetain(engine);
          }
          const reached = from + (n < 0 ? -n - 1 : n);
          const prev = engine.coldWalk?.target === target ? engine.coldWalk : null;
          engine.coldWalk = {
            from: prev?.from ?? from,
            target,
            walked: (prev?.walked ?? 0) + perBlockMs.length,
            ms: (prev?.ms ?? 0) + Math.round(performance.now() - walkStartedAt),
            passes: (prev?.passes ?? 0) + 1,
            perBlockMs: [...(prev?.perBlockMs ?? []), ...perBlockMs].slice(-128),
          };
          pinBoundary(reached);
          if (engine.coldTrace) engine.coldTrace.walkDoneAt = performance.now();
          if (n < 0 || engine.bgAbort) return;
        }
        work.phase = 'resume';
      }
      return;
    }
    if (work.phase === 'blocks') {
      // Ship changed display math while its JOB/CAPTURE owners are still
      // resident. Retiring both hands it to the pause-only isolated queue.
      // This wait yields to an edit; the frontier retains both owners until
      // the bounded render pump has finished or the galley is superseded.
      const finishRender = async () => {
        const pending = work.render;
        if (!pending) return true;
        const block = engine.blocks.find(b => b.id === pending.id);
        if (block?.galleyHash === pending.hash) {
          queueRender(block.id, { propagation: true });
          while (!engine.bgAbort && (engine.renderWant.has(block.id) || engine.renderBusy?.has(block.id))) {
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          if (engine.bgAbort) return false;
        }
        delete work.render;
        return true;
      };
      if (work.render && !(await finishRender())) return;
      let sinceRepaint = 0;
      // highest galley-less index at pass start — the walk fills galleys at
      // its own index only, so "holes at >= j" is j <= lastNoGalley (the
      // old per-block suffix scan was O(blocks²) over a long settle)
      let lastNoGalley = -1;
      for (let k = engine.blocks.length - 1; k >= 0; k--) {
        if (!engine.blocks[k].galley) {
          lastNoGalley = k;
          break;
        }
      }
      let j = nearestCheckpoint(Math.min(work.from, engine.blocks.length));
      // A retired boundary needs prefix replay; merged work can also have
      // clean islands before its last frontier. Neither proves convergence.
      const staleFrom = Math.max(work.from, work.through ?? work.from);
      // (body work only: the furniture witness replay has its own owner and
      // frontier, runWitnessPass below)
      while (j < engine.blocks.length) {
        if (engine.bgAbort) {
          work.through = Math.max(work.from, work.through ?? work.from);
          work.from = Math.min(work.from, j);
          return;
        }
        engine.progress = { phase: 'chain', at: j + 1, total: engine.blocks.length };
        const block = engine.blocks[j];
        // a cold preview is no witness of the block's own typeset (docs/10 §10.4b)
        const before = { hash: block.galley?.tdomColdPreview ? null : block.galleyHash, state: block.stateVec, defs: block.defSig, hadGalley: !!block.galley };
        const held = block.galley;
        let galley;
        try {
          galley = await typesetBlock(j);
        } catch (err) {
          // a failed input recovery owes the full rebuild (engine-v3
          // #oweRecoveryRebuild): no resume over the same boundary
          if (err?.tdomInputRecovery) throw err;
          work.through = Math.max(work.from, work.through ?? work.from);
          work.from = Math.min(work.from, j);
          return; // killed by an incoming edit — resume afterwards
        }
        // a block that stops holding the version before a command name: the
        // blocks after it were typeset in that version's state, which the
        // exit state does not show (name-run.js releasesHeld)
        if (releasesHeld(held, galley)) work.heldReleased = true;
        adoptGalley(block, galley);
        // and one after which a watched name holds something else
        // (def-watch.js): a settle goes on to the end as a rebuild does.
        // A block without a digest on one side (a new block is compared
        // with the one before it) is not known to have left them alone.
        if (engine.defsReported === true) {
          const was = before.hadGalley ? before.defs : (j > 0 ? engine.blocks[j - 1].defSig : null);
          if (defsMoved(was, block.defSig) || !(was && block.defSig)) work.heldReleased = true;
        }
        for (const l of galley.labels ?? []) {
          if (engine.labelTable.get(l.k) !== l.v) {
            work.labels.add(l.k);
            engine.labelTable.set(l.k, l.v);
          }
          if (l.h != null) engine.hrefTable.set(l.k, l.h);
        }
        const changed = block.galleyHash !== before.hash || block.stateVec !== before.state;
        const render = block.needsRender && galley.capture &&
          engine.chunks.get(block.id)?.forGalley !== block.galleyHash;
        if (changed) {
          delete work.plainBlockId;
          if (block.needsRender && !render) queueRender(block.id);
          if (++sinceRepaint >= 8) {
            asyncRepaginate();
            sinceRepaint = 0;
          }
        }
        if (render) {
          work.render = { id: block.id, hash: block.galleyHash, from: j };
        }
        j++;
        work.from = Math.max(work.from, j);
        if (work.render && !(await finishRender())) return;
        if (work.kind === 'settle' && before.hadGalley && !changed && j > lastNoGalley && j > staleFrom && !work.heldReleased) {
          break; // exit state converged — the untouched suffix is exact
        }
      }
      if (sinceRepaint) asyncRepaginate();
      work.phase = 'after';
    }
    if (engine.bgAbort) return;
    await chainAfterPass(work);
    if (engine.bgAbort) return;
    if (engine.pendingChain === work) engine.pendingChain = null;
  } finally {
    engine.bgActive = false;
    engine.progress = null;
    // the settle/rebuild/after walks left checkpoints at every block they
    // re-typeset — collapse back to the grid
    enforceCheckpointCap();
  }
}

/**
 * The furniture witness replay (engine-v3 #replayFurnitureWitness): every
 * block of an established body typeset again from its own input, so that
 * its galley records the furniture state of the current root and watch
 * (`witness.ck`, `witness.version`). It is not body verification, and it is
 * owned apart from it: it never sits in pendingChain (where a keystroke
 * would be classified against it and verify its neighbour, A2), it stops at
 * the next block boundary for input and resumes from its own frontier
 * (`witness.from`), and it renders only blocks whose pixels the body
 * already owes: an untouched cold picture stays cold (B3). A block the
 * replay finds changed is body work after all; its successors are replayed
 * anyway, and the changed labels go to an ordinary settle.
 *
 * Returns 'done', 'yielded' (an edit), 'stale' (another root or watch) or
 * 'failed' (the typeset failed without an edit: a fork failure, B2).
 */
export async function runWitnessPass(engine, witness, callbacks) {
  const { nearestCheckpoint, typesetBlock, adoptGalley, queueRender, asyncRepaginate, enforceCheckpointCap, current,
    queueChainWork, bodyDue = () => false } = callbacks;
  const yieldNow = () => engine.bgAbort || engine.editPending > 0 || bodyDue();
  engine.bgActive = true;
  engine.witnessActive = true;
  // A boundary is kept every walkRetainMs of the replay (engine-v3 #jobBlock,
  // as for a cold walk): a keystroke that ends a step loses at most that much,
  // and the next pass starts there.
  engine.walkRetains = true;
  engine.walkRetainedAt = performance.now();
  engine.walkRetainedIdx = null;
  // (the replay observes an established body: the clean-replay admission may
  // consume the continuations it does not retain)
  const replayToken = {};
  const labels = new Set();
  let sinceRepaint = 0;
  let labelFrom = null;
  try {
    // (from the nearest boundary at or before the frontier: the replay's own
    // continuations do not outlive a pass)
    let j = nearestCheckpoint(Math.min(witness.from, engine.blocks.length));
    while (j < engine.blocks.length) {
      if (!current()) return 'stale';
      if (yieldNow()) return 'yielded';
      engine.progress = { phase: 'witness', at: j + 1, total: engine.blocks.length };
      const block = engine.blocks[j];
      const before = { hash: block.galley?.tdomColdPreview ? null : block.galleyHash, state: block.stateVec };
      let galley;
      try {
        galley = await typesetBlock(j, replayToken);
      } catch (err) {
        if (err?.tdomInputRecovery) throw err;
        if (yieldNow()) return 'yielded';
        witness.lastError = err?.message ?? String(err);
        return 'failed';
      }
      adoptGalley(block, galley);
      for (const l of galley.labels ?? []) {
        if (engine.labelTable.get(l.k) !== l.v) {
          labels.add(l.k);
          labelFrom ??= j + 1;
          engine.labelTable.set(l.k, l.v);
        }
        if (l.h != null) engine.hrefTable.set(l.k, l.h);
      }
      const changed = block.galleyHash !== before.hash || block.stateVec !== before.state;
      // (pixels only where the body scheduler already holds or wants them)
      const owned = engine.chunks.has(block.id) || engine.renderWant.has(block.id) ||
        engine.renderBusy?.has(block.id) || engine.isoRenderPending?.has(block.id);
      const stale = owned && block.needsRender && galley.capture &&
        engine.chunks.get(block.id)?.forGalley !== block.galleyHash;
      if (changed && owned && block.needsRender && !stale) queueRender(block.id);
      if (changed && ++sinceRepaint >= 8) {
        asyncRepaginate();
        sinceRepaint = 0;
      }
      j++;
      witness.from = Math.max(witness.from, j);
      if (stale) {
        // (its capture is resident now: ship it before the walk moves on)
        queueRender(block.id, { propagation: true });
        while (!yieldNow() && (engine.renderWant.has(block.id) || engine.renderBusy?.has(block.id))) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        if (yieldNow()) return 'yielded';
      }
    }
    asyncRepaginate();
    return 'done';
  } finally {
    endWalkRetain(engine);
    // (a label the replay moved is body work: its references, an ordinary settle)
    if (labels.size) queueChainWork('settle', labelFrom, [...labels]);
    engine.bgActive = false;
    engine.witnessActive = false;
    engine.progress = null;
    enforceCheckpointCap();
  }
}

// (the time since the last keystroke after which the typing counts as stopped)
const TOC_QUIET_MS = 300;

/**
 * Post-settle dependency passes — the async twins of the foreground's
 * inline backward-reference and toc sections, run once the suffix state
 * has stopped moving. Abortable and re-entrant (work.phase = 'after').
 */
export async function chainAfterPass(engine, work, callbacks) {
  const { nearestCheckpoint, retypesetChain, paginateNow, computeToc, queueMovedOffsets, asyncRepaginate } =
    callbacks;
  const changedLabels = work.labels;
  if (changedLabels.size) {
    const candidates = new Set();
    for (const k of changedLabels) {
      for (const bid of engine.refIndex.get(k) ?? []) candidates.add(bid);
    }
    for (let c = 0; c < engine.blocks.length && candidates.size; c++) {
      if (engine.bgAbort) return;
      const block = engine.blocks[c];
      if (!candidates.has(block.id)) continue;
      candidates.delete(block.id);
      const hit = (block.galley?.refs ?? []).some(
        (k) => changedLabels.has(k) && !resolvedInGalley(block, k, engine.labelTable)
      );
      if (!hit) continue;
      const n = await retypesetChain(nearestCheckpoint(c), c, () => {}, () => engine.bgAbort);
      if (n < 0) return;
    }
  }
  // A pass that runs while the typing goes on (chain work past its deadline)
  // leaves the table of contents owed: typesetting it took half a second
  // and the next keystroke killed it, gap after gap. The scheduler queues it
  // once the typing is quiet (background-scheduler.js).
  const typing = Date.now() - (engine.lastEditAt ?? 0) < TOC_QUIET_MS;
  if (typing && engine.blocks.some((block) => block.consumesToc)) engine.tocOwed = true;
  for (let pass = 0; pass < 3 && !typing; pass++) {
    if (engine.bgAbort) return;
    const prov = paginateNow();
    const toc = computeToc(prov);
    if (toc.hash === engine.tocHash) break;
    for (const [ext, content] of Object.entries(toc.contents)) {
      writeFileSync(path.join(engine.workDir, `driver.${ext}`), content);
    }
    let anyConsumer = false;
    for (let c = 0; c < engine.blocks.length; c++) {
      if (engine.bgAbort) return;
      const block = engine.blocks[c];
      if (!block.consumesToc) continue;
      anyConsumer = true;
      const n = await retypesetChain(nearestCheckpoint(c), c, () => {}, () => engine.bgAbort);
      if (n < 0) return;
    }
    // (only now: a pass stopped by a keystroke before its table of contents
    // was typeset again must find the hash still different and do it again)
    engine.tocHash = toc.hash;
    if (!anyConsumer) break;
  }
  if (!typing) engine.tocOwed = false;
  queueMovedOffsets();
  asyncRepaginate();
}
