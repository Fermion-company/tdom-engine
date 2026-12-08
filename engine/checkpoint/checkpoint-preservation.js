export function preserveCheckpointSuffix({
  checkpoints,
  renderHold,
  editHold,
  pendingChain,
  bounds,
  dyingPids,
}) {
  const { prefixLen, oldSuffixStart, newSuffixStart } = bounds;
  const delta = newSuffixStart - oldSuffixStart;
  // Where a boundary goes: diffBlocks' boundaryMap (every boundary before a
  // kept block, including those between two changed regions, tex64-internal
  // #96), or the prefix/suffix rule when a caller has none.
  const move = bounds.boundaryMap
    ? (idx) => bounds.boundaryMap.get(idx) ?? null
    : (idx) => (idx <= prefixLen ? { to: idx, exact: true } : idx >= oldSuffixStart ? { to: idx + delta, exact: false } : null);
  const rekeyed = new Map();
  let kept = 0;
  let died = 0;
  const drop = (peer) => {
    peer.send('DIE\n');
    if (peer.pid) dyingPids?.add(peer.pid);
    died++;
  };
  // Two old boundaries meet at one new boundary where every block between
  // them was removed and none stands in their place (diffBlocks): the one
  // before the first removed block, and the one before the block kept after
  // them. The earlier is the state the document has there now. The later
  // still holds what the removed blocks did outside the state vector (a
  // \gdef, a conditional set globally), which #volatilePrelude does not
  // re-seed: it is told to die. (Left in the map under the same key, the
  // later one replaced the earlier, which stayed alive with its spare
  // continuation and was never told to die: tex64-internal #151.)
  const from = new Map();
  for (const [idx, peer] of checkpoints) {
    const to = move(idx);
    if (!to) {
      drop(peer);
      continue;
    }
    const taken = from.get(to.to);
    if (taken !== undefined && taken.idx < idx) {
      drop(peer);
      continue;
    }
    if (taken !== undefined) {
      drop(taken.peer);
      kept--;
    }
    if (!to.exact) peer.vstale = true;
    rekeyed.set(to.to, peer);
    from.set(to.to, { idx, peer });
    kept++;
  }
  const holds = new Map();
  for (const [idx, id] of renderHold) {
    const to = move(idx);
    if (to) holds.set(to.to, id);
  }
  const nextEditHold = editHold
    .map((idx) => move(idx)?.to ?? -1)
    .filter((idx) => idx >= 0);
  const rekey = (f) => move(f)?.to ?? prefixLen;
  if (pendingChain) {
    if (pendingChain.render) pendingChain.render.from = rekey(pendingChain.render.from);
    if (pendingChain.through != null) pendingChain.through = rekey(pendingChain.through);
    pendingChain.from = rekey(pendingChain.from);
    // the settle/rebuild a cold walk carries starts from a block index too
    if (pendingChain.carry) {
      if (pendingChain.carry.through != null) pendingChain.carry.through = rekey(pendingChain.carry.through);
      pendingChain.carry.from = rekey(pendingChain.carry.from);
    }
  }
  return { checkpoints: rekeyed, renderHold: holds, editHold: nextEditHold, kept, died };
}
