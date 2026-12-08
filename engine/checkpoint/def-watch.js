import { stripComments } from './safety.js';

/**
 * The names whose value is part of a block's exit state (tex64-internal #151).
 *
 * The exit state vector holds counters and a few layout switches. A macro of
 * the document that assigns another one when it runs
 * (`\newcommand{\includeplot}{\gdef\attachment{Hourly plot}}`) changes what
 * later blocks read without moving the vector or the galley of the block
 * that calls it, and no text of the body shows the assignment (DEF_RE reads
 * the body). The names such assignments target are found here, in the
 * preamble and the project's own packages, and every job reports a digest of
 * their meanings at its end (daemon.lua watch_digest): a block whose digest
 * moved leaves the blocks after it to be typeset again
 * (update-typeset-phase.js).
 *
 * Watched:
 * - what a definition's body (anything inside braces) defines, lets, appends
 *   to or sets: `\def`, `\gdef`, `\edef`, `\xdef`, `\let`, `\newcommand` and
 *   its relatives, etoolbox's `\appto`, `\preto`, `\csdef`, `\cslet` and
 *   theirs (literal names), `\@namedef`, `\setlength` and its relatives,
 *   `\advance`, `\global\name=`, and expl3 setters of an N or a literal c
 *   variable;
 * - every conditional the document declares (`\newif`, etoolbox's
 *   `\newbool` and `\newtoggle`, `\bool_new:N`): a block can set one by its
 *   own name, `\draftmodetrue`, which no definition command shows.
 *
 * A name the preamble only declares at its top level is not watched: no
 * block changes it without a definition command of its own, and
 * preamble-patch.js re-runs such declarations in front of single jobs.
 *
 * Not seen: a name built from a parameter (`\csname item@#1\endcsname`),
 * a register set without `\global` by its own name (`\tally=3`), state
 * kept in Lua, and what the packages of the TeX system assign. The digest
 * reads a macro's meaning as TeX prints it: two meanings that differ only
 * in the category codes of their characters are one.
 */

// scratch names by convention: what they hold after a block is read by
// nothing, and it moves with any text that passes through them
const SCRATCH = /^(?:@temp|@gtemp|@tmp|reserved@|tmp|temp|scratch)|^(?:next|@next|@let@token|@elt)$/i;
// what follows a definition command without being its target (\gdef\csname …)
const NOT_A_TARGET = new Set(['csname', 'expandafter', 'global', 'long', 'protected', 'outer', 'relax']);
const MAX_NAMES = 2000;

const CS = String.raw`\\([A-Za-z@]+)`;
const CS_EXPL = String.raw`\\([A-Za-z@_:]+)`;
const LITERAL = String.raw`\{\s*([A-Za-z@_:.*-]+)\s*\}`;
// definition commands followed by the control sequence they assign
const ASSIGN_CS = new RegExp(String.raw`\\(?:[gex]?def|let|[gex]?appto|[gex]?preto|g?undef|advance|multiply|divide` +
  String.raw`|(?:re|provide)?newcommand\*?|DeclareRobustCommand\*?|(?:New|Renew|Provide|Declare)(?:Expandable)?DocumentCommand` +
  String.raw`|setlength|addtolength|settowidth|settoheight|settodepth)\s*\{?\s*` + CS, 'g');
// ... by a name in braces, or between \csname and \endcsname
const ASSIGN_NAME = new RegExp(String.raw`\\(?:cs[gex]?def|cslet|csletcs|cs[gex]?appto|cs[gex]?preto|csg?undef|@namedef)\s*` + LITERAL, 'g');
const ASSIGN_CSNAME = /\\(?:[gex]?def|let)\s*\\csname\s+([A-Za-z@_:.*-]+)\s*\\endcsname/g;
// a register or parameter set for good by its own name: \global\tally=3
const ASSIGN_GLOBAL = /\\global\s*\\([A-Za-z@]+)\s*=/g;
// expl3: \tl_gset:Nn \g_my_tl {…}, \int_gincr:N, \seq_gput_right:cn {name} {…}
const EXPL_KINDS = String.raw`(?:tl|str|seq|clist|prop|int|dim|skip|muskip|fp|bool|flag)`;
const EXPL_VERB = String.raw`g?(?:set|put|clear|incr|decr|add|sub|push|pop|concat|remove|reverse|zero|raise|trim|replace|sort)[a-z_]*`;
const EXPL_N = new RegExp(String.raw`\\` + EXPL_KINDS + '_' + EXPL_VERB + String.raw`:N[A-Za-z]*\s*` + CS_EXPL, 'g');
const EXPL_C = new RegExp(String.raw`\\` + EXPL_KINDS + '_' + EXPL_VERB + String.raw`:c[A-Za-z]*\s*` + LITERAL, 'g');
// declared conditionals, at any depth
const NEWIF = /\\newif\s*\\(if[A-Za-z@]+)/g;
const NEWBOOL = /\\(?:new|provide)bool\s*\{\s*([A-Za-z@]+)\s*\}/g;
const NEWTOGGLE = /\\(?:new|provide)toggle\s*\{\s*([A-Za-z@_:.*-]+)\s*\}/g;
const EXPL_BOOL = /\\bool_new:N\s*\\([A-Za-z@_:]+)/g;

/** `text` with everything outside braces blanked (the same length). */
function insideBraces(text) {
  const out = new Array(text.length);
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      // a control symbol (\{, \}, \\) opens or closes nothing
      const keep = depth > 0;
      out[i] = keep ? ch : ' ';
      if (i + 1 < text.length) {
        out[i + 1] = keep ? text[i + 1] : (text[i + 1] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }
    if (ch === '{') {
      out[i] = depth > 0 ? ch : ' ';
      depth++;
      continue;
    }
    if (ch === '}') {
      depth = Math.max(0, depth - 1);
      out[i] = depth > 0 ? ch : ' ';
      continue;
    }
    out[i] = depth > 0 || ch === '\n' ? ch : ' ';
  }
  return out.join('');
}

/**
 * The watched names of a preamble (and the text of the project's own
 * packages), without their backslash, sorted.
 */
export function scanDefWatch(text) {
  const clean = stripComments(text);
  const names = new Set();
  const add = (name) => {
    if (name && !SCRATCH.test(name) && !NOT_A_TARGET.has(name)) names.add(name);
  };
  const nested = insideBraces(clean);
  for (const re of [ASSIGN_CS, ASSIGN_NAME, ASSIGN_CSNAME, ASSIGN_GLOBAL, EXPL_N, EXPL_C]) {
    for (const match of nested.matchAll(re)) add(match[1]);
  }
  for (const match of clean.matchAll(NEWIF)) add(match[1]);
  for (const match of clean.matchAll(NEWBOOL)) add('if' + match[1]);
  for (const match of clean.matchAll(NEWTOGGLE)) add('etb@tgl@' + match[1]);
  for (const match of clean.matchAll(EXPL_BOOL)) add(match[1]);
  return [...names].sort().slice(0, MAX_NAMES);
}

/**
 * Whether two digests of the watched names (daemon.lua watch_digest:
 * "<id of the list>:<digest of the meanings>") are of the same list and
 * differ. A block without one (no watched name, a rescue, a galley from
 * before a reboot with another list) proves nothing either way.
 */
export function defsMoved(a, b) {
  if (!a || !b || a === b) return false;
  const cut = a.indexOf(':');
  return cut > 0 && b.startsWith(a.slice(0, cut + 1));
}

/**
 * Whether the old blocks [oldFrom, oldTo), removed with nothing in their
 * place, left something a later block reads that a job forked after them
 * does not re-seed (#volatilePrelude re-seeds the exit state vector): a
 * definition in their own text (`defRe`), or, when names are watched
 * (`watched`), one that held something else after them than before them.
 * The checkpoint after them is then no input for the block that follows
 * (update-prepare.js). A side without a digest (the root's own state, a
 * block that was never typeset) is not known to be the same.
 */
export function removalLeavesState(oldBlocks, { oldFrom, oldTo }, defRe, watched) {
  for (let k = oldFrom; k < oldTo; k++) {
    if (defRe?.test(stripComments(oldBlocks[k]?.text ?? ''))) return true;
  }
  if (!watched) return false;
  const after = oldBlocks[oldTo - 1]?.defSig ?? null;
  const before = oldFrom > 0 ? oldBlocks[oldFrom - 1]?.defSig ?? null : null;
  return before == null || after == null || before !== after;
}

/**
 * The galley a block adopts when its own text did not run in the chain (a
 * rescue, a failed block: the chain goes on from an @state job): what the
 * watched names hold after it is what that job reports, not what the
 * galley it shows was typeset with.
 */
export function withStateDefs(galley, stateJob) {
  if (stateJob?.defs != null) galley.defs = stateJob.defs;
  else delete galley.defs;
  return galley;
}
