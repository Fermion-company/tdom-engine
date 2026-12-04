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
//   - that typeset ran more `\end`s of that environment than this run did
//     (daemon.lua tdom_env_ends): one of them was taken;
//   - the source still has at least as many `\end{<name>}` as that typeset
//     ran (the source only narrows the rule: a close deleted on purpose is
//     not held).
// Anything else is shown as TeX typeset it, as v0.1.32 (ca21f57) did: a
// block typeset for the first time, after an error only, or after a change
// of the text before it is never held.

/** What a native galley of `text` tells a later version of its block. */
export function nativeTypeset(text, galley) {
  const start = galley.tdomStart;
  return {
    text,
    start: { envir: start.envir, nest: start.nest, group: start.group },
    ends: Array.isArray(galley.tdomEnvEnds) ? galley.tdomEnvEnds : [],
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
 * `last`: the block's `lastNative` before this run.
 */
export function openEndHeld(last, galley, text) {
  const open = galley?.tdomOpenEnd;
  if (!open || galley.closure !== 'native' || typeof open.envir !== 'string' || !open.envir) return null;
  const now = galley.tdomStart;
  const was = last?.start;
  if (!was || !now || typeof last.text !== 'string' || typeof text !== 'string' || last.text === text) return null;
  if (was.envir !== now.envir || was.nest !== now.nest || was.group !== now.group) return null;
  const pair = last.ends.find((p) => Array.isArray(p) && p[0] === open.envir);
  const closed = Number(pair?.[1]) || 0;
  const ran = Number(open.ran) || 0;
  if (!(closed > ran)) return null;
  if (sourceEnds(text, open.envir) < closed) return null;
  return `the block ends inside the environment ${open.envir}: ${ran} of the ${closed} \\end{${open.envir}} ` +
    'its last typeset ran';
}
