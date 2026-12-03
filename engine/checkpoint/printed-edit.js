// Is a keystroke typing a pure-text paragraph? (tex64-internal #139,
// engine-v3.js #bandStays.) While the author types, a head or foot band the
// sheet has already shown stays only when the edit cannot have changed what
// that head and foot read. That is so, by construction and without reading
// the source near the caret, only when:
//
// - the edit is prose: no control sequence, group, comment, parameter,
//   math or alignment character went in or out;
// - the edited block, as it is after the edit, holds none of
//   `\ { } [ ] % $ & # ^ _ ~` anywhere: nothing in it can take, store or
//   reinterpret the letters (no command, argument, optional argument,
//   environment, comment or active character);
// - TeX ran that very text (the galley's `tdomStart`, daemon.lua inject_job,
//   is for it), without an error, and every character of it was a letter,
//   an "other" character or a space there (`tdomSourceCatcodesSafe`: no
//   babel shorthand or other active character), as is every character typed;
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
// Everything else withdraws the band, as v0.1.32 (ca21f57) did on every
// keystroke. Source scanners that classified the text around the caret had
// holes three times (Astra audits 1-3: a starred command, a saved box, a
// commented `]` in an optional argument, a macro-opened environment); this
// rule reads no structure. It gives up the band in any paragraph holding a
// command, a brace, a bracket, math or a `~`, in the first letters of a
// paragraph, and while the block's galley is not yet the typed text's, where
// v0.1.32 also withdrew it.

const NOT_PROSE = /[\\%{}#^_~&$]/;
// (anything that can make letters an argument, a stored value or not text)
const MARKUP = /[\\{}[\]%$&#^_~]/;
// (TeX's most parameters of a macro: each undelimited one takes a token)
const REACH = 9;

/** No character that can change what TeX does with the text around it went
 * in or out. */
export function proseEdit(editContext) {
  if (!editContext || typeof editContext.replacement !== 'string' || typeof editContext.before !== 'string') return false;
  return !NOT_PROSE.test(editContext.replacement) &&
    !NOT_PROSE.test(editContext.before.slice(editContext.start, editContext.end));
}

/** Is `text` (a block's source, as it is after the edit) a pure-text
 * paragraph, and is offset `at` of it nine characters in? */
export function pureTextAt(text, at) {
  if (MARKUP.test(text)) return false;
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

/** A prose edit in a pure-text paragraph TeX started at the document's own
 * level (see above), in one block of `blocks` (the blocks after the edit).
 * `rootFile`: the engine's root file name (blocks of the root carry no
 * `file`). */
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
  if (!pureTextAt(text, start - from) || !startsAtDocumentLevel(block, blocks[0], text)) return false;
  return i === 0 || blocks[i - 1].galley?.closure === 'native';
}
