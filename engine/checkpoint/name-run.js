// A command name being typed letter by letter (tex64-internal #131).
//
// On its way to `\includegraphics` the name passes through `\include`, a
// command LuaLaTeX accepts: it takes the `\end` of the `\end{figure}` after
// it as its argument, the block ends with the float's group still open, and
// every later block is typeset inside the float. The next letter is an
// error, and a failed block keeps its last good output (broken-galley.js):
// that `\include` version. Its exit state did not change from one failed
// letter to the next, so nothing typeset the later blocks again until the
// whole command and its argument were typed (seconds of one page for three).
//
// A version is remembered when the edit of its block typed a control word
// at one place into a version that closed what it opened (tdomGroupDelta 0),
// and the control word took the `\end{E}` right after it: the environment E
// the block began is still open at its end (tdomOpenEnv, daemon.lua). While
// the block then fails with a text that still differs from that balanced
// version only by the control word at that place, the block holds the
// balanced version, typed again as its own job from the block's input
// (engine-v3 #heldBeforeName): the state the blocks after it are typeset in
// is the one TeX makes for it, not the counters and labels of a @state job.
// A version LuaLaTeX accepts is always shown as it is, with whatever it
// leaves open (a box a macro opens on purpose), and the failure ends with
// the next version it accepts.
//
// That job runs once while the letters fail: the checkpoint it left after
// the block is kept aside when the next letter's job replaces it, and put
// back when that letter fails too, from the same input with the same job
// (peer-message.js, engine-v3 #heldBeforeName). A version whose own job
// took longer than NAME_REPLAY_MS is not remembered: its block fails as
// any other does. When the block accepts a version again, the blocks after
// it were typeset in the remembered version's state, which can differ from
// the new one's where the exit state does not look (a macro the version
// defines): the walk does not stop at that block, and leaves the blocks
// after the one it stops at to the rebuild (update-typeset-phase.js,
// releasesHeld). So too when the block stops holding it for any other
// reason: a failure of another kind keeps a copy that no longer holds it
// (broken-galley.js keptGalley), and a block that holds it and is no longer
// the same block between the same two boundaries (deleted, merged with a
// neighbour, split, moved, the source replaced or the preamble rebooted)
// loses the version, the checkpoint its job left after it, and the blocks
// after its place are typeset again from the boundary before it
// (loseHeld, update-prepare.js).
//
// One block at a time (engine.groupBase): the one being typed into.

import { keptGalley } from './broken-galley.js';
import { exitStateVec, galleyIdentityHash } from './galley-adoption.js';

/** The longest the remembered version's own JOB may have taken (its block
 * accepted, typeset-dispatch.js) for a failing letter to type it again. */
export const NAME_REPLAY_MS = 16;

const isLetter = (code) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

/** Whether the backslash at `at` begins a control sequence (not the second
 * half of a `\\`). */
function escapes(text, at) {
  let k = at;
  while (k > 0 && text.charCodeAt(k - 1) === 92) k--;
  return (at - k) % 2 === 0;
}

/** Where the control word beginning at `at` ends (`at` when none begins there). */
function wordEnd(text, at) {
  if (text.charCodeAt(at) !== 92 || !escapes(text, at)) return at;
  let end = at + 1;
  while (end < text.length && isLetter(text.charCodeAt(end))) end++;
  return end;
}

/**
 * Where two different texts differ only by the control word at one place:
 * the same text before `at` and after the ends (`endA` in `a`, `endB` in
 * `b`), and from `at` a `\` with the letters after it, or nothing, in each.
 * Null for any other difference, and for the same text.
 */
export function nameSite(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === b) return null;
  const n = Math.min(a.length, b.length);
  let p = 0;
  while (p < n && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  // the difference begins inside a control word: from its backslash
  let q = p;
  while (q > 0 && isLetter(a.charCodeAt(q - 1))) q--;
  if (q > 0 && a.charCodeAt(q - 1) === 92 && escapes(a, q - 1)) q--;
  else q = p;
  const ends = (text) => {
    const end = wordEnd(text, q);
    return end > q ? [end, q] : [q];
  };
  for (const endA of ends(a)) {
    for (const endB of ends(b)) {
      if (a.length - endA !== b.length - endB) continue;
      if (a.slice(endA) === b.slice(endB)) return { at: q, endA, endB };
    }
  }
  return null;
}

/** Whether `\end{env}` follows `at` in `text` (spaces and one line end
 * between, as TeX reads them after a control word). */
function endsAt(text, at, env) {
  const m = /^[ \t]*(?:\r?\n)?[ \t]*\\end[ \t]*\{([^{}]*)\}/.exec(text.slice(at));
  return !!m && m[1] === env;
}

/** Whether the accepted `galley` of `text` is a control word typed at
 * `base.at` that took the `\end` of the environment the block left open. */
function tookEnd(base, text, galley) {
  if (!(galley.tdomGroupDelta > 0) || typeof galley.tdomOpenEnv !== 'string') return false;
  const site = nameSite(base.text, text);
  return !!site && site.at === base.at && site.endB > site.at && endsAt(text, site.endB, galley.tdomOpenEnv);
}

/** A version the block's own native JOB made, closing what it opened. */
function balanced(galley) {
  return !!galley && typeof galley.tdomSourceText === 'string' && galley.tdomGroupDelta === 0 &&
    !!galley.state && !galley.tdomColdPreview && !galley.tdomPendingPaint &&
    !galley.tdomFrozen && !galley.tdomDeferred;
}

/** The block's chunks painted for the galley `hash` names. */
function chunksOf(engine, id, hash) {
  const out = [];
  for (const [key, entry] of engine.chunks) {
    // (a copy: an entry left in the map can be re-addressed in place)
    if ((key === id || key.startsWith(id + '#') || key.startsWith(id + '@')) && entry?.forGalley === hash) {
      out.push([key, { ...entry }]);
    }
  }
  return out;
}

/** Lets the checkpoint the remembered version's job left go, unless the
 * chain still holds it. */
function dropReplay(engine, base) {
  const kept = base?.replay;
  if (!kept) return;
  base.replay = null;
  for (const peer of engine.checkpoints.values()) if (peer === kept.output) return;
  kept.output.send('DIE\n');
  if (kept.output.pid) (engine.dyingPids ??= new Set()).add(kept.output.pid);
}

function remember(engine, base) {
  if (engine.groupBase && engine.groupBase !== base) dropReplay(engine, engine.groupBase);
  engine.groupBase = base;
}

/** No version remembered any more (a document opened, open-state.js). */
export function forgetVersion(engine) {
  remember(engine, null);
}

/**
 * A version of the block that its native JOB accepted (typeset-dispatch.js),
 * before it is adopted: `block.galley` is still the one it replaces.
 */
export function noteAcceptedVersion(engine, block, galley) {
  galley.tdomSourceText = block.text;
  const base = engine.groupBase;
  const mine = base?.blockId === block.id;
  // another block edited: the name is left (and what the remembered version
  // was typeset after may have changed)
  if (base && !mine && block.sourceChanged) remember(engine, null);
  if (mine) {
    // (another letter of the same name, accepted too)
    if (tookEnd(base, block.text, galley)) {
      base.over = galley;
      return;
    }
    remember(engine, null);
  }
  // only an edit of this block (a block typed again unedited, whose state
  // came from an edit before it, is not typing a name)
  if (!block.sourceChanged || !(galley.tdomGroupDelta > 0)) return;
  // the version it replaces (a failed block holds a copy of it: tdomKeptOf)
  const held = block.galley;
  const was = held?.tdomKeptOf ?? held;
  // (and one quick enough to type again on a letter: its own job's time)
  if (!balanced(was) || !(was.tdomJobMs <= (engine.nameReplayMs ?? NAME_REPLAY_MS))) return;
  const site = nameSite(was.tdomSourceText, block.text);
  const candidate = site && { text: was.tdomSourceText, at: site.at };
  if (!candidate || !tookEnd(candidate, block.text, galley)) return;
  // (its chunks now, before the version after it is painted over them;
  // a copy keeps the hash of the galley it stands for)
  remember(engine, {
    blockId: block.id,
    galley: was,
    text: was.tdomSourceText,
    at: site.at,
    hash: block.galleyHash,
    chunks: chunksOf(engine, block.id, block.galleyHash),
    over: galley,
    // the last job that typed it again: { input, key, output, parked }
    replay: null,
  });
}

/** The galley a failing block holds for the remembered version. */
export function heldGalley(base, deferred) {
  return { ...keptGalley(base.galley, deferred), tdomNameReplayed: true };
}

/** Whether a block that held a remembered version (`before`) now has a
 * version of its own again, or a copy kept for a failure of another kind
 * (`galley`). */
export function releasesHeld(before, galley) {
  return !!before?.tdomNameReplayed && !!galley && !galley.tdomNameReplayed;
}

/** The boundary (new numbering) where old boundary `k`, or the nearest one
 * before it that the edit kept, now is. */
function boundaryBefore(map, k) {
  for (let j = k; j >= 0; j--) {
    const to = map.get(j);
    if (to) return to.to;
  }
  return 0;
}

/**
 * After diffBlocks, before the checkpoints are re-keyed (update-prepare.js):
 * a block that held a remembered version and is not the same block between
 * the same two boundaries any more (its id gone, or kept somewhere else, or
 * with another block on one side) loses it. The version is forgotten with
 * the checkpoint its job left after the block (also when the chain holds it:
 * at a deleted block it would stand at the boundary before it), and the
 * boundary before the block's place is returned (null when no block lost
 * one): the walk typesets from there and does not stop on a reproduced
 * galley (update-typeset-phase.js). A reboot forgets the version as well
 * (every block is typeset again).
 */
export function loseHeld(engine, oldBlocks, diff, rebooted) {
  const map = diff.bounds.boundaryMap;
  let from = null;
  // (a walk that stopped before an earlier one's boundary: still owed)
  if (engine.nameLostFrom != null) {
    from = map ? boundaryBefore(map, engine.nameLostFrom) : diff.bounds.prefixLen;
    engine.nameLostFrom = null;
  }
  if (rebooted || (engine.groupBase && diff.removed.includes(engine.groupBase.blockId))) forgetVersion(engine);
  if (rebooted || !map) return from;
  // (a block before the window or after it keeps its two boundaries: only
  // the blocks of the window are looked at, not the document)
  const { prefixLen, oldSuffixStart, newSuffixStart } = diff.bounds;
  for (let h = prefixLen; h < oldSuffixStart; h++) {
    const block = oldBlocks[h];
    if (!block?.galley?.tdomNameReplayed) continue;
    let k = prefixLen;
    while (k < newSuffixStart && engine.blocks[k].id !== block.id) k++;
    if (k < newSuffixStart && map.get(h)?.to === k && map.get(h + 1)?.to === k + 1) continue;
    if (engine.groupBase?.blockId === block.id) forgetVersion(engine);
    const left = engine.checkpoints.get(h + 1);
    if (left) {
      engine.checkpoints.delete(h + 1);
      left.send('DIE\n');
      if (left.pid) (engine.dyingPids ??= new Set()).add(left.pid);
    }
    const to = boundaryBefore(map, h);
    from = from == null ? to : Math.min(from, to);
  }
  return from;
}

/**
 * The checkpoint after the block that the remembered version's last job
 * left, when the version would be typed again from the same input with the
 * same job: still at `idx + 1` (no job of the block ran: its source is not
 * complete), or kept aside when the next letter's job replaced it (parked)
 * and put back. False when it has to be typed again.
 */
export function reuseReplay(engine, idx, base, input, key) {
  const kept = base.replay;
  const there = engine.checkpoints.get(idx + 1);
  if (!kept || kept.input !== input || kept.key !== key || kept.output.sock?.destroyed ||
      (kept.parked ? there : there !== kept.output)) {
    dropReplay(engine, base);
    return false;
  }
  kept.parked = false;
  // (made from the input as a job's checkpoint is, not carried over an edit)
  delete kept.output.vstale;
  engine.checkpoints.set(idx + 1, kept.output);
  return true;
}

/** The checkpoint after the block that the job typing the remembered
 * version again left (engine-v3 #heldBeforeName). */
export function noteReplay(engine, idx, base, input, key, defs = null) {
  // (defs: what the watched names hold in that checkpoint, def-watch.js)
  base.replay = { input, key, output: engine.checkpoints.get(idx + 1), parked: false, defs };
}

/** Whether the checkpoint a job's own one replaces at its boundary is the
 * one the remembered version's job left: kept aside, not ended
 * (peer-message.js CKPT). */
export function parksReplay(engine, peer) {
  const kept = engine.groupBase?.replay;
  if (!kept || kept.output !== peer) return false;
  kept.parked = true;
  return true;
}

/**
 * The remembered version a failing block holds instead of the one it would
 * keep, or null (broken-galley.js keeps `block.galley`).
 */
export function heldBeforeName(engine, idx) {
  const block = engine.blocks[idx];
  const base = engine.groupBase;
  if (!block || !base || base.blockId !== block.id) return null;
  // the version that took the `\end`, or the balanced one held already
  const held = block.galley?.tdomKeptOf ?? block.galley;
  const site = nameSite(base.text, block.text);
  // (the text LuaLaTeX accepted, failing now for another reason: kept)
  if ((held !== base.over && held !== base.galley) || block.text === base.over.tdomSourceText ||
      !site || site.at !== base.at) {
    // (a failure of another kind: what the last typing again left goes)
    dropReplay(engine, base);
    return null;
  }
  return base;
}

/**
 * Whether the job that typed `base.text` again gave the remembered version
 * back: the same boxes, exit state, labels, references and toc lines, the
 * group it began in closed and no error.
 */
export function sameVersion(engine, block, base, galley) {
  if (galley.closure === 'error' || galley.tdomGroupDelta !== 0) return false;
  // (identified as the remembered galley's copy: by the text it was painted for)
  const copy = { ...galley, tdomStale: true, tdomPaintSourceHash: base.galley.tdomPaintSourceHash };
  if (galleyIdentityHash(block, copy) !== base.hash) return false;
  if (exitStateVec(galley, engine.counters) !== exitStateVec(base.galley, engine.counters)) return false;
  const meta = (g) => JSON.stringify([g.labels ?? [], [...new Set(g.refs ?? [])].sort(), g.toclines ?? []]);
  return meta(galley) === meta(base.galley);
}

/** Puts back the chunks painted for the balanced version (the versions
 * after it painted over them), so its page is whole again. */
export function restoreBaseChunks(engine, base) {
  for (const [key, entry] of base.chunks) {
    const now = engine.chunks.get(key);
    if (now?.forGalley === base.hash && now.svg === entry.svg) continue;
    engine.chunks.set(key, { ...entry, v: (now?.v ?? entry.v ?? 0) + 1 });
  }
}
