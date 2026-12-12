import { maybeHoldRenderCheckpoint } from './render-hold.js';

// A resumed propagation owns its continuation even when the next edit's
// page fills every edit pin. Shipping's shared cap charges these owners
// against optional coverage; without Shipping they are additional pins.
export function propagationCheckpointHold(work) {
  return work?.phase === 'blocks' && (work.kind === 'settle' || work.kind === 'rebuild')
    ? [work.from, ...(work.render ? [work.render.from, work.render.from + 1] : [])] : [];
}

export function distinctCheckpointPeerCount(checkpoints) {
  return new Set(checkpoints.values()).size;
}

export function checkpointIndicesForPeers(checkpoints, peers) {
  const wanted = new Set(peers);
  return [...checkpoints]
    .filter(([, peer]) => wanted.has(peer))
    .map(([index]) => index);
}

export function sharedCheckpointBudget({
  maxCheckpoints,
  checkpoints,
  shippingEnabled,
  shippingRootOnly = false,
  currentJob = null,
  activeResidentRenders = new Map(),
}) {
  // The shared logical target is 2M. Mandatory roots/bases can exceed it
  // when the target is too small; correctness owners win and optional
  // coverage degrades first. Dying PIDs are observed by the reap queue.
  const base = Math.max(1, Math.floor(Number(maxCheckpoints) || 1));
  const total = base * 2;
  // The chain stands on three processes of its own whatever the resident
  // layer does: its root, the boundary the running replay started from and
  // the one left before the edit. A chain that always starts from the
  // root has no other boundaries to reserve.
  const shippingRoles = shippingEnabled ? Math.min(shippingRootOnly ? 1 : 3, base) : 0;
  const shippingFeeder = shippingEnabled ? 1 : 0;
  const materializedJob = currentJob?.pid &&
    [...checkpoints.values()].some(peer => peer.pid === currentJob.pid);
  const residentReservations = (currentJob && !materializedJob ? 1 : 0) +
    (activeResidentRenders?.size ?? 0);
  const residentLimit = shippingEnabled
    ? Math.max(1, total - shippingRoles - shippingFeeder - residentReservations)
    : Infinity;
  const residentLogical = distinctCheckpointPeerCount(checkpoints) + residentReservations;
  // Beyond its three the chain keeps a process on every slot of the target
  // the resident layer leaves free. Each one shortens what the first key at
  // a new place replays (52 pages of LuaTeX-ja, a key on page 27 with no
  // process left before it: 876 ms with two processes, 190 ms with eight)
  // and costs what any fork here costs once its parent has run on, its own
  // copy of the heap (50-140 MB each there) -- which is what the target is
  // derived from (checkpoint-selection.js: memoryCheckpointCeiling). The
  // resident layer takes a slot back by filling it: the chain trims to
  // this limit after every resident cap (ShippingChain#trimCheckpoints).
  const shippingLimit = shippingEnabled
    ? shippingRootOnly ? 1 : Math.max(1, total - residentLogical - shippingFeeder)
    : 0;
  return { residentLimit, shippingLimit, residentReservations };
}

function availableKeepSet(
  checkpoints,
  desired,
  mandatoryIndices,
  coverageExcludedIndices = mandatoryIndices,
  maxPeers = Infinity
) {
  const mandatoryPeers = new Set([...mandatoryIndices]
    .map(index => checkpoints.get(index)).filter(Boolean));
  const coverageExcludedPeers = new Set([...coverageExcludedIndices]
    .map(index => checkpoints.get(index)).filter(Boolean));
  const kept = new Set();
  const retainedPeers = new Set(mandatoryPeers);
  for (const index of desired) {
    const peer = checkpoints.get(index);
    if (!peer || retainedPeers.has(peer)) continue;
    if (retainedPeers.size >= maxPeers) break;
    kept.add(index);
    retainedPeers.add(peer);
  }
  for (const target of desired) {
    if (retainedPeers.size >= maxPeers) break;
    if (checkpoints.has(target)) continue;
    let nearest = null;
    const candidates = [...checkpoints.keys()].filter(index =>
      !retainedPeers.has(checkpoints.get(index)));
    const unpinned = candidates.filter(index =>
      !coverageExcludedIndices.has(index) && !coverageExcludedPeers.has(checkpoints.get(index)));
    // Edit/render owners already survive outside the coverage budget. Using
    // them as substitutes can evict a distant frontier without saving a PID.
    for (const index of unpinned.length ? unpinned : candidates) {
      if (nearest === null || Math.abs(index - target) < Math.abs(nearest - target) ||
          (Math.abs(index - target) === Math.abs(nearest - target) && index < nearest)) nearest = index;
    }
    if (nearest !== null) {
      const peer = checkpoints.get(nearest);
      if (retainedPeers.has(peer)) continue;
      kept.add(nearest);
      retainedPeers.add(peer);
    }
  }
  return kept;
}

export function enforceCheckpointCap({
  checkpoints,
  keep,
  editHold,
  coveragePins = editHold,
  renderHold,
  activeHold = [],
  maxPeers = Infinity,
  dyingPids,
  // boundary -> who retired it (engine-v3 #restoreInput reports it)
  retired = null,
}) {
  const protectedIndices = new Set([...editHold, ...renderHold.keys(), ...activeHold]);
  const available = availableKeepSet(
    checkpoints,
    keep,
    protectedIndices,
    new Set([...coveragePins, ...renderHold.keys(), ...activeHold]),
    maxPeers
  );
  const retainedPeers = new Set([...protectedIndices, ...available]
    .map(index => checkpoints.get(index)).filter(Boolean));
  const retiredPeers = new Set();
  for (const [, peer] of [...checkpoints]) {
    if (retainedPeers.has(peer) || retiredPeers.has(peer)) continue;
    peer.send('DIE\n');
    if (peer.pid) dyingPids?.add(peer.pid);
    retiredPeers.add(peer);
  }
  for (const [idx, peer] of [...checkpoints]) {
    if (!retiredPeers.has(peer)) continue;
    retired?.set(idx, { why: 'cap', pid: peer.pid, at: Date.now() });
    checkpoints.delete(idx);
  }
}

export function retireOffGrid({ idx, keep, checkpoints, editHold, renderHold, block, dyingPids, retired = null }) {
  const protectedIndices = new Set([...editHold, ...renderHold.keys()]);
  const available = availableKeepSet(checkpoints, keep, protectedIndices, protectedIndices);
  const peer = checkpoints.get(idx);
  const aliases = [...checkpoints].filter(([, candidate]) => candidate === peer).map(([index]) => index);
  if (aliases.some(index => available.has(index) || editHold.includes(index) || renderHold.has(index))) return;
  if (!checkpoints.has(idx + 1) || checkpoints.get(idx + 1) === peer) return; // successor must exist first
  // edit-locus pin: keep the boundaries around the block being typed in,
  // so a keystroke burst never pays a grid replay
  if (editHold.includes(idx)) return;
  // Render hold: the resident RENDER path needs the state AT the block,
  // so a block that will want a high-fidelity chunk (math/gfx — typically
  // the one being edited) keeps its checkpoint alive until the chunk
  // lands. Small budget: a boot-time flood must not hold half the
  // document's process tree — beyond it the isolated render path covers.
  if (renderHold.has(idx) || maybeHoldRenderCheckpoint(idx, block, renderHold)) return;
  if (peer) {
    peer.send('DIE\n');
    if (peer.pid) dyingPids?.add(peer.pid);
    for (const index of aliases) {
      retired?.set(index, { why: 'off-grid', pid: peer.pid, at: Date.now() });
      checkpoints.delete(index);
    }
  }
}
