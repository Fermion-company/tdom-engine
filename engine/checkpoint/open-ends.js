// tex64-internal #131: a block that ends inside an environment because an
// argument took the token that closed it (`\include` typed on the line
// before `\end{figure}` reads `\end` as the file's name). TeX reports no
// error, and every later block is typeset into the box that stayed open.
//
// The evidence is TeX's own, never the source text's (Astra audits 2–4: a
// printed `\end` — `\verb`, a verbatim opened mid-line, `\string` at the end
// of a line — was counted each time the source decided). The block is held
// (shown as its last good typeset, like a TeX error) only when all of these
// hold:
//   - this run ends inside an environment it did not start in, and is
//     otherwise native (daemon.lua tdom_open_end);
//   - the block has a native typeset of its own in the chain, of other text
//     (`block.lastNative`: galley-adoption.js; carried across an edit in
//     place, never across a merge or a split: segmenter.js), started at the
//     same place (environment, list nesting, group);
//   - that typeset ended at a lower group level than this run ends at, as
//     TeX measured both (`tex.currentgrouplevel` at the end of the block,
//     whatever environment it was: daemon.lua tdom_report). A block that
//     ends at the same level or a shallower one is not held, whatever inner
//     lists the two versions closed (Astra audit 5: `\showhintstrue` →
//     `\showhintsfalse` skips an inner itemize, and the hint stayed in place
//     of the instruction that replaced it), and neither is one whose last
//     typeset's level is not known (Astra audit 6: an inner itemize in an
//     outer one was taken for the place it started, and 2 → 2 was held);
//   - that typeset ran more `\end`s of the environment this run ends inside
//     (daemon.lua tdom_env_ends): one of them was taken;
//   - the source still has at least as many `\end{<name>}` as that typeset
//     ran (the source only narrows the rule: a close deleted on purpose is
//     not held).
// Anything else is shown as TeX typeset it, as v0.1.32 (ca21f57) did: a
// block typeset for the first time, after an error only, or after a change
// of the text before it is never held. A hold lasts until the exact paper of
// the source it was made for lands, with an error or without (engine-v3.js
// #releaseOpenEnds: the text is then accepted as TeX typesets it). Held
// through a canonical error, an unrelated typo elsewhere kept the old
// instruction while ca21f57 showed the new one (Astra audit 6).

/** What a native galley of `text` tells a later version of its block. */
export function nativeTypeset(text, galley) {
  const start = galley.tdomStart;
  return {
    text,
    start: { envir: start.envir, nest: start.nest, group: start.group },
    ends: Array.isArray(galley.tdomEnvEnds) ? galley.tdomEnvEnds : [],
    // the group level it ended at (null: not measured)
    endGroup: Number.isInteger(galley.tdomEndGroup) ? galley.tdomEndGroup : null,
  };
}

/** The `\end{<envir>}` in the source outside `%` comments (any position). */
function sourceEnds(text, envir) {
  let count = 0;
  for (const line of String(text).split('\n')) {
    let code = line;
    for (let at = code.indexOf('%'); at >= 0; at = code.indexOf('%', at + 1)) {
      let slashes = 0;
      while (at - slashes - 1 >= 0 && code[at - slashes - 1] === '\\') slashes++;
      if (slashes % 2 === 0) {
        code = code.slice(0, at);
        break;
      }
    }
    for (const m of code.matchAll(/\\end\s*\{\s*([^{}]*?)\s*\}/g)) if (m[1] === envir) count++;
  }
  return count;
}

/**
 * Why this native galley of `text` is not a closed block, or null.
 * `last`: the block's `lastNative` before this run; `accepted`: a text the
 * exact paper took as it is (engine-v3.js #releaseOpenEnds).
 */
export function openEndHeld(last, galley, text, accepted = null) {
  const open = galley?.tdomOpenEnd;
  if (!open || galley.closure !== 'native' || typeof open.envir !== 'string' || !open.envir) return null;
  if (accepted != null && accepted === text) return null;
  const now = galley.tdomStart;
  const was = last?.start;
  if (!was || !now || typeof last.text !== 'string' || typeof text !== 'string' || last.text === text) return null;
  if (was.envir !== now.envir || was.nest !== now.nest || was.group !== now.group) return null;
  // (held only when this run ends deeper than that typeset did, both measured)
  if (!Number.isInteger(last.endGroup) || !Number.isInteger(galley.tdomEndGroup)) return null;
  if (!(galley.tdomEndGroup > last.endGroup)) return null;
  const pair = last.ends.find((p) => Array.isArray(p) && p[0] === open.envir);
  const closed = Number(pair?.[1]) || 0;
  const ran = Number(open.ran) || 0;
  if (!(closed > ran)) return null;
  if (sourceEnds(text, open.envir) < closed) return null;
  return `the block ends inside the environment ${open.envir}: ${ran} of the ${closed} \\end{${open.envir}} ` +
    'its last typeset ran';
}
