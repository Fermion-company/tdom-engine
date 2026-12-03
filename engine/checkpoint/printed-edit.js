// Is a keystroke typing ordinary top-level body prose? (tex64-internal #139,
// engine-v3.js #bandStays.) While the author types, a head or foot band the
// sheet has already shown stays only when the edit cannot have changed what
// that head and foot read. That is so when the edit is prose — no control
// sequence, group, comment, parameter, math or alignment character went in
// or out — AND it is proved to stand in the block's own running text:
//
// - outside every brace group of the block (no argument of any command,
//   `\emph` and `\textbf` included, and no plain group either),
// - outside every environment the block opens (an `lrbox` stores what is
//   typed in it, a verbatim-like one changes what the characters are),
//   `document` aside,
// - outside a comment and an optional argument, and
// - not within reach of an undelimited argument: at least nine characters
//   (TeX's most parameters) after the last control sequence, active or
//   special character, star, closing bracket or closing brace, so that no
//   command before it can have taken the typed letters as one of its
//   arguments (`\issuedfor*{Spring}`, `\foo Spring`), and nine characters
//   into the block (the block before may end with such a command).
//
// Everything else withdraws the band, as v0.1.32 (ca21f57) did on every
// keystroke. The rule names no command: a source classifier listing the
// commands that print their argument had holes (Astra audits 1 and 2). Not
// covered: a macro whose parameter text has a delimiter (`\def\foo#1.{...}`,
// an xparse `u` argument) can take text further than nine characters.
//
// The scan reads the edited block from its start to the edit (a block is
// balanced: segmenter.js splits only at depth 0), once per keystroke.

const NOT_PROSE = /[\\%{}#^_~&$]/;

/** No character that can change what TeX does with the text around it went
 * in or out. */
export function proseEdit(editContext) {
  if (!editContext || typeof editContext.replacement !== 'string' || typeof editContext.before !== 'string') return false;
  return !NOT_PROSE.test(editContext.replacement) &&
    !NOT_PROSE.test(editContext.before.slice(editContext.start, editContext.end));
}

// (TeX's most parameters of a macro: each undelimited one takes a token)
const REACH = 9;
const ENV = /^\s*\{([^{}]*)\}/;
// a run of characters that are only text (letters, digits, punctuation)
const TEXT = /[^\\%{}[\]*~#&^_ \t\r\n]+/y;
const isLetter = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 64;

/** Is offset `at` of `text` (the block from `from` on) in the block's own
 * running text, out of every argument's reach (see above)? */
export function topLevelProseAt(text, from, at) {
  let depth = 0;
  const envs = [];
  // characters since the last thing that can take an argument (the block
  // before may end with a command)
  let since = 0;
  let after = false; // just after one (spaces aside): a `[` opens an optional argument
  let i = from;
  while (i < at) {
    const c = text.charCodeAt(i);
    switch (c) {
      case 32: case 9: case 13: case 10: // spaces
        i++;
        continue;
      case 37: { // %: a comment to the end of the line
        const eol = text.indexOf('\n', i);
        if (eol < 0 || eol >= at) return false;
        i = eol + 1;
        continue;
      }
      case 92: { // \: a control sequence
        let j = i + 1;
        if (j < text.length && isLetter(text.charCodeAt(j))) {
          while (j < text.length && isLetter(text.charCodeAt(j))) j++;
          if (j - i === 6 || j - i === 4) {
            const cs = text.slice(i + 1, j);
            if (cs === 'begin' || cs === 'end') {
              const m = ENV.exec(text.slice(j, j + 96));
              if (m && j + m[0].length <= at && m[1] !== 'document') {
                if (cs === 'begin') envs.push(m[1]);
                else if (envs.at(-1) === m[1]) envs.pop();
                else return false;
              }
            }
          }
          i = j;
        } else {
          i += 2;
        }
        since = 0;
        after = true;
        continue;
      }
      case 123: // {
        depth++;
        since = 0;
        after = false;
        i++;
        continue;
      case 125: // }
        if (--depth < 0) return false;
        since = 0;
        after = true;
        i++;
        continue;
      case 91: // [
        if (after) {
          // an optional argument: to its first `]` outside braces
          let d = 0;
          let k = i + 1;
          for (; k < at; k++) {
            const e = text.charCodeAt(k);
            if (e === 123) d++;
            else if (e === 125) d--;
            else if (e === 93 && d === 0) break;
          }
          if (k >= at) return false;
          i = k + 1;
          since = 0;
          after = true;
          continue;
        }
        since++;
        after = false;
        i++;
        continue;
      case 42: case 93: case 126: case 35: case 38: case 94: case 95: // * ] ~ # & ^ _
        since = 0;
        after = true;
        i++;
        continue;
      default: {
        TEXT.lastIndex = i;
        const end = TEXT.test(text) ? Math.min(TEXT.lastIndex, at) : i + 1;
        since += end - i;
        after = false;
        i = end;
      }
    }
  }
  return depth === 0 && envs.length === 0 && since >= REACH;
}

/** A prose edit in the block's own running text (see above), in one block
 * of `blocks`. `rootFile`: the engine's root file name (blocks of the root
 * carry no `file`). */
export function printedProseEdit(blocks, editContext, rootFile) {
  if (!proseEdit(editContext) || typeof editContext.after !== 'string') return false;
  const file = editContext.file === rootFile ? null : editContext.file ?? null;
  const start = editContext.start;
  const end = start + editContext.replacement.length;
  const block = blocks.find((b) => (b.file ?? null) === file && !b.sourceParts &&
    start >= Number(b.start) && end <= Number(b.end));
  if (!block) return false;
  return topLevelProseAt(editContext.after, Number(block.start), start);
}
