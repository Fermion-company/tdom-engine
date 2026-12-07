// `base`: the version to hold instead of block.galley (name-run.js)
export async function brokenBlockGalley(engine, idx, frozen, deferred, { jobBlock, stateJobBody, base = null }) {
  const block = engine.blocks[idx];
  const held = base ?? block.galley;
  if (held?.state) {
    await jobBlock(idx, {
      id: block.id + '@state',
      body: stateJobBody({ state: held.state, labels: held.labels ?? [] }),
    });
    const kept = { ...held, tdomStale: true };
    kept.tdomKeptOf = held.tdomKeptOf ?? held; // the galley this copy stands for
    delete kept.tdomColdPreview; // the held copy is no longer a preview (docs/10 §10.4b)
    delete kept.tdomEarlyRender; // nor rendered for its text
    delete kept.tdomRenderPrelude;
    if (deferred) {
      delete kept.tdomFrozen;
      kept.tdomDeferred = true;
    } else {
      kept.tdomFrozen = true;
    }
    return kept;
  }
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
  state['tdom@pd'] = prevVec.length >= 3 ? prevVec[prevVec.length - 3] : -65536000;
  state['tdom@nobreak'] = prevVec.length >= 2 ? prevVec[prevVec.length - 2] : 0;
  state['tdom@ls'] = prevVec.length >= 1 ? prevVec[prevVec.length - 1] : 0;
  await jobBlock(idx, {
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
  return g;
}
