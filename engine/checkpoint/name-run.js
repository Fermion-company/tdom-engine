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
// A version that ends at another group level than it began (tdomGroupDelta,
// daemon.lua) after a version that did not, when the two differ only by the
// control word at one place, is remembered with that balanced version. While
// the block then fails, holding that unbalanced version, with a text that
// still differs from the balanced one only by a control word at one place,
// the block holds the balanced version instead, and the blocks after it are
// typeset again from its state. Only a block that fails: a version LuaLaTeX
// accepts is shown as it is, with whatever it leaves open (a box a macro
// opens on purpose).
//
// One block at a time (engine.groupBase): the one being typed into.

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
 * Whether `a` and `b` differ only by the control word at one place: the same
 * text before it and after it, and at that place a `\` with the letters
 * after it, or nothing, in each.
 */
export function differByName(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a === b) return true;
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
  for (const ea of ends(a)) {
    for (const eb of ends(b)) {
      if (a.length - ea !== b.length - eb) continue;
      if (a.slice(ea) === b.slice(eb)) return true;
    }
  }
  return false;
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
  const delta = galley.tdomGroupDelta;
  if (typeof delta !== 'number' || delta === 0) {
    if (mine) engine.groupBase = null;
    return;
  }
  // (another letter of the same name, accepted too)
  if (mine && differByName(base.text, block.text)) {
    base.over = galley;
    return;
  }
  // the version it replaces (a failed block holds a copy of it: tdomKeptOf)
  const held = block.galley;
  const was = held?.tdomKeptOf ?? held;
  if (!balanced(was) || !differByName(was.tdomSourceText, block.text)) {
    if (mine) engine.groupBase = null;
    return;
  }
  // (its chunks now, before the version after it is painted over them;
  // a copy keeps the hash of the galley it stands for)
  engine.groupBase = {
    blockId: block.id,
    galley: was,
    text: was.tdomSourceText,
    hash: block.galleyHash,
    chunks: chunksOf(engine, block.id, block.galleyHash),
    over: galley,
  };
}

/**
 * The balanced version a failing block holds instead of the unbalanced one
 * it would keep, or null (broken-galley.js keeps `block.galley`).
 */
export function heldBeforeName(engine, idx) {
  const block = engine.blocks[idx];
  const base = engine.groupBase;
  if (!block || !base || base.blockId !== block.id) return null;
  const held = block.galley;
  if ((held?.tdomKeptOf ?? held) !== base.over) return null;
  // (the text LuaLaTeX accepted, failing now for another reason: kept)
  if (block.text === base.over.tdomSourceText || !differByName(base.text, block.text)) return null;
  return base;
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
