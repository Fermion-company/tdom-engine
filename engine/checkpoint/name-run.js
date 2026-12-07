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
// One block at a time (engine.groupBase): the one being typed into.

import { exitStateVec, galleyIdentityHash } from './galley-adoption.js';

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
  if (base && !mine && block.sourceChanged) engine.groupBase = null;
  if (mine) {
    // (another letter of the same name, accepted too)
    if (tookEnd(base, block.text, galley)) {
      base.over = galley;
      return;
    }
    engine.groupBase = null;
  }
  // only an edit of this block (a block typed again unedited, whose state
  // came from an edit before it, is not typing a name)
  if (!block.sourceChanged || !(galley.tdomGroupDelta > 0)) return;
  // the version it replaces (a failed block holds a copy of it: tdomKeptOf)
  const held = block.galley;
  const was = held?.tdomKeptOf ?? held;
  if (!balanced(was)) return;
  const site = nameSite(was.tdomSourceText, block.text);
  const candidate = site && { text: was.tdomSourceText, at: site.at };
  if (!candidate || !tookEnd(candidate, block.text, galley)) return;
  // (its chunks now, before the version after it is painted over them;
  // a copy keeps the hash of the galley it stands for)
  engine.groupBase = {
    blockId: block.id,
    galley: was,
    text: was.tdomSourceText,
    at: site.at,
    hash: block.galleyHash,
    chunks: chunksOf(engine, block.id, block.galleyHash),
    over: galley,
  };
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
  if (held !== base.over && held !== base.galley) return null;
  // (the text LuaLaTeX accepted, failing now for another reason: kept)
  if (block.text === base.over.tdomSourceText) return null;
  const site = nameSite(base.text, block.text);
  if (!site || site.at !== base.at) return null;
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
