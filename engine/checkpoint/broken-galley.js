import { withStateDefs } from './def-watch.js';
import { passthroughState } from './reader-first.js';

/** The copy of `held` a failed block keeps (its chunks stand for it). */
export function keptGalley(held, deferred) {
  const kept = { ...held, tdomStale: true };
  kept.tdomKeptOf = held.tdomKeptOf ?? held; // the galley this copy stands for
  delete kept.tdomColdPreview; // the held copy is no longer a preview (docs/10 §10.4b)
  delete kept.tdomEarlyRender; // nor rendered for its text
  delete kept.tdomRenderPrelude;
  // nor holding the version before a command name: the @state job after it
  // does not carry that version's state (name-run.js releasesHeld)
  delete kept.tdomNameReplayed;
  if (deferred) {
    delete kept.tdomFrozen;
    kept.tdomDeferred = true;
  } else {
    kept.tdomFrozen = true;
  }
  return kept;
}

export async function brokenBlockGalley(engine, idx, frozen, deferred, { jobBlock, stateJobBody }) {
  const block = engine.blocks[idx];
  if (block.galley?.state) {
    const stateJob = await jobBlock(idx, {
      id: block.id + '@state',
      body: stateJobBody({ state: block.galley.state, labels: block.galley.labels ?? [] }),
    });
    return withStateDefs(keptGalley(block.galley, deferred), stateJob);
  }
  const state = passthroughState(engine, idx);
  const stateJob = await jobBlock(idx, {
    id: block.id + '@state',
    body: stateJobBody({ state, labels: [] }),
  });
  // frozen=false: a PENDING placeholder (first-ever rescue queued on the
  // pump), not a freeze — frozenBlockIds derives real freezes from
  // isoFailCache if that compile then fails
  // There is no measured layout yet. Keep that fact separate from an
  // intentionally empty TeX block instead of inventing a placeholder box.
  const g = { items: [], floats: [], w: 0, h: 0, d: 0, state, labels: [], toclines: [], refs: block.galley?.refs ?? [], fonts: {}, tdomPendingPaint: true };
  if (frozen) g.tdomFrozen = true;
  if (deferred) g.tdomDeferred = true;
  return withStateDefs(g, stateJob);
}
