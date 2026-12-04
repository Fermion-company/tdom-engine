// Is a keystroke typing plain words into a plain paragraph? (tex64-internal
// #139, engine-v3.js #bandStays.) While the author types, a head or foot band
// the sheets have already shown stays only when the edit cannot have changed
// what any head and foot read. That is so, by construction and without
// reading any structure of the source, only when:
//
// - the edit inserts and removes nothing (a deletion or a replacement takes
//   out characters whose meaning there is not known: a backspaced active `*`
//   flagged a reading as provisional, Astra audit 4);
// - what it inserts, and the edited block as it was and as it is, are made
//   only of Unicode letters, decimal digits, spaces, tabs, line ends and
//   `. , 、 。`: nothing in it can take, store or reinterpret the letters (no
//   command, argument, group, comment, math or other punctuation, which a
//   package may make active: `~`, `*`, babel's `; : ! ? "`);
// - TeX ran that very text (the galley's `tdomStart`, daemon.lua inject_job,
//   is for it), without an error, and every character of it was a letter,
//   an "other" character or a space there (`tdomSourceCatcodesSafe`, no
//   active character);
// - TeX started the block at the document's own level: in the `document`
//   environment, on the main vertical list, at the group level the body's
//   first block started at. An environment, box or group a macro opened
//   before it (an `lrbox` opened by `\starttitle`) stores what is typed in
//   it;
// - the block before it ended without an error: a macro left reading its
//   arguments at its end ran into the end of its input there; and
// - the edit is at least nine characters into the block: a paragraph hook
//   may take its first tokens as arguments (TeX's most parameters).
//
// Any other edit withdraws every sheet's band (engine-v3.js
// #noteFurnitureInputs), as v0.1.32 (ca21f57) did on every keystroke: a
// later sheet's section title can be printed by an earlier sheet's head
// (`\nameref`, Astra audit 4). Source scanners that classified the text
// around the caret had holes four times (Astra audits 1-4); this rule reads
// no structure. It gives up the band on any deletion, on any paragraph
// holding a command, a brace, a bracket, math or punctuation other than
// `. , 、 。`, in the first letters of a paragraph, and while the block's
// galley is not yet the typed text's, where v0.1.32 also withdrew it.

// (letters, decimal digits, spaces and line ends, `. , 、 。`: nothing else)
const PLAIN = /^[\p{L}\p{Nd} \t\r\n.,、。]*$/u;
// (TeX's most parameters of a macro: each undelimited one takes a token)
const REACH = 9;

/** Is `text` only letters, digits, spaces, line ends and `. , 、 。`? */
export function plainText(text) {
  return typeof text === 'string' && PLAIN.test(text);
}

/** The edit inserts plain text (above) and removes nothing. */
export function proseEdit(editContext) {
  if (!editContext || typeof editContext.replacement !== 'string' || typeof editContext.before !== 'string') return false;
  return editContext.start === editContext.end && editContext.replacement.length > 0 &&
    plainText(editContext.replacement);
}

/** Is `text` (a block's source) plain text, and is offset `at` of it nine
 * characters in? */
export function pureTextAt(text, at) {
  if (!plainText(text)) return false;
  let seen = 0;
  for (let i = 0; i < at && seen < REACH; i++) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) seen++;
  }
  return seen >= REACH;
}

/** Did TeX start `block` where the body's first block started, and run
 * `text` (its source now) there in plain letters without an error (see
 * above)? */
export function startsAtDocumentLevel(block, first, text) {
  const g = block?.galley;
  const at = g?.tdomStart;
  const base = first?.galley?.tdomStart;
  return !!at && !!base && at.text === text && g.closure === 'native' && g.tdomSourceCatcodesSafe === true &&
    !g.tdomActive && at.envir === 'document' && at.nest === 0 && base.envir === 'document' && base.nest === 0 &&
    Number.isInteger(at.group) && at.group === base.group;
}

/** Plain text inserted into a plain paragraph TeX started at the document's
 * own level (see above), in one block of `blocks` (the blocks after the
 * edit). `rootFile`: the engine's root file name (blocks of the root carry
 * no `file`). */
export function printedProseEdit(blocks, editContext, rootFile) {
  if (!proseEdit(editContext) || typeof editContext.after !== 'string') return false;
  const file = editContext.file === rootFile ? null : editContext.file ?? null;
  const start = editContext.start;
  const end = start + editContext.replacement.length;
  const i = blocks.findIndex((b) => (b.file ?? null) === file && !b.sourceParts &&
    start >= Number(b.start) && end <= Number(b.end));
  if (i < 0) return false;
  const block = blocks[i];
  const from = Number(block.start);
  const text = editContext.after.slice(from, Number(block.end));
  // (the block as it was: the same with the inserted text taken out)
  const was = text.slice(0, start - from) + text.slice(end - from);
  if (!plainText(was) || !pureTextAt(text, start - from) || !startsAtDocumentLevel(block, blocks[0], text)) return false;
  return i === 0 || blocks[i - 1].galley?.closure === 'native';
}
