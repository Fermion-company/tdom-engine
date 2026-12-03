// Is a keystroke typing printed body text? (tex64-internal #139, engine-v3.js
// #bandStays.) While the author types, a head or foot band the sheet has
// already shown stays only when the edit cannot have changed what that head
// and foot read. That is so when the edit is prose — no control sequence,
// group, comment, parameter, math or alignment character went in or out —
// AND it stands where its text is printed: at the block's own level, in a
// plain group, or in the argument of a command that prints its argument
// where it stands (`\emph`, `\textbf`, `\footnote`, `\frac`, ...). Letters
// typed in the argument of any other command (`\issuedfor{Spring}` →
// `{Springfield}`, where `\issuedfor` \gdef's what the head prints; a
// `\section` title, an optional argument) may be stored rather than printed:
// such an edit is not known to leave the head alone, and its band goes.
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

// Commands whose (every) argument is printed where it stands.
const PRINTS_ARGUMENT = new Set([
  'emph', 'textbf', 'textit', 'textsl', 'textsc', 'textup', 'textmd', 'textrm', 'textsf', 'texttt',
  'textnormal', 'textgt', 'textmc', 'underline', 'uline', 'mbox', 'fbox', 'footnote',
  'textsuperscript', 'textsubscript', 'enquote', 'text', 'textstyle',
  'mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt', 'mathcal', 'mathbb', 'mathfrak', 'boldsymbol', 'bm',
  'frac', 'dfrac', 'tfrac', 'sqrt', 'hat', 'bar', 'vec', 'tilde', 'dot', 'ddot', 'overline',
  'widehat', 'widetilde', 'binom', 'operatorname',
]);
// Environments whose body is printed as it is typed.
const LITERAL_ENV = /^(?:verbatim\*?|lstlisting|minted|[BLV]erbatim\*?)$/;
// (a letter of a control word's name: LuaTeX-ja makes Japanese characters
// letters too)
const LETTER = /[A-Za-z@]|[^\x00-\x7f]/;

/** Is offset `at` of `text` (the block from `from` on) where printed text is
 * typed? */
export function printedAt(text, from, at) {
  const stack = []; // open groups: { cmd } (cmd null: a plain group), or { opt: true }
  let prev = null; // the token before: { cs } a control word, { close, cmd } a group's end
  for (let i = from; i < at; i++) {
    const c = text[i];
    if (c === '\\') {
      const n = text[i + 1];
      if (n !== undefined && LETTER.test(n)) {
        let j = i + 1;
        while (j < text.length && LETTER.test(text[j])) j++;
        // the edit joins or splits a control word's name
        if (j >= at) return false;
        const cs = text.slice(i + 1, j);
        i = j - 1;
        if (cs === 'verb') {
          const d = text[j] === '*' ? j + 1 : j;
          const delim = text[d];
          const close = delim === undefined ? -1 : text.indexOf(delim, d + 1);
          if (close < 0 || close >= at) return true;
          i = close;
          prev = null;
          continue;
        }
        if (cs === 'begin') {
          const m = /^\s*\{([^{}]*)\}/.exec(text.slice(j, j + 64));
          if (m && LITERAL_ENV.test(m[1])) {
            const end = text.indexOf(`\\end{${m[1]}}`, j);
            if (end < 0 || end >= at) return true;
            i = end + `\\end{${m[1]}}`.length - 1;
            prev = null;
            continue;
          }
        }
        prev = { cs };
      } else {
        // a control symbol: an escaped character is text, `\\` takes an
        // optional argument
        prev = n === '\\' ? { cs: '\\' } : null;
        i++;
      }
      continue;
    }
    if (c === '%') {
      const eol = text.indexOf('\n', i);
      // (typed into a comment: nothing TeX reads changed)
      if (eol < 0 || eol >= at) return true;
      i = eol;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') continue;
    if (c === '{') {
      const cmd = prev?.cs ?? (prev?.close ? prev.cmd : null);
      stack.push({ cmd });
      prev = null;
      continue;
    }
    if (c === '}') {
      const top = stack.pop();
      prev = { close: true, cmd: top?.cmd ?? null };
      continue;
    }
    if (c === '[' && (prev?.cs || (prev?.close && prev.cmd))) {
      stack.push({ opt: true });
      prev = null;
      continue;
    }
    if (c === ']' && stack.at(-1)?.opt) {
      stack.pop();
      prev = { close: true, cmd: 'opt' };
      continue;
    }
    prev = null;
  }
  return stack.every((g) => !g.opt && (g.cmd === null || PRINTS_ARGUMENT.has(g.cmd)));
}

/** A prose edit standing where its text is printed (see above), in one block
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
  return printedAt(editContext.after, Number(block.start), start);
}
