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
 * Nor is a work name of one definition (scanDefNames `scratch` and `own`):
 * `\newcommand{\formatline}[1]{\def\workbuffer{#1}\textbf{\workbuffer}}`
 * sets `\workbuffer` before it reads it, every time, and nothing else names
 * it, so what it holds after a block is read by no other block; watched, it
 * would send the rest of the document to a rebuild with every letter typed
 * into the argument. Such a name is watched after all when a block of the
 * body names it (boot-root.js, update-prepare.js), or when it is defined at
 * \begin{document} without the preamble having declared it as a new name
 * (it is someone else's, `\parindent`: daemon.lua tdom_boot).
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
  String.raw`|(?:(?:re)?new|provide)command\*?|DeclareRobustCommand\*?|(?:New|Renew|Provide|Declare)(?:Expandable)?DocumentCommand` +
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

/**
 * `text` with everything outside braces blanked (`nested`, the same length),
 * and for every offset the brace depth there (`depth`) and the offset of the
 * outermost open brace around it (`group`, -1 outside braces).
 */
function braceMap(text) {
  const out = new Array(text.length);
  const depthAt = new Int32Array(text.length);
  const groupAt = new Int32Array(text.length).fill(-1);
  let depth = 0;
  let group = -1;
  const mark = (i) => { depthAt[i] = depth; groupAt[i] = group; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      // a control symbol (\{, \}, \\) opens or closes nothing
      const keep = depth > 0;
      mark(i);
      out[i] = keep ? ch : ' ';
      if (i + 1 < text.length) {
        mark(i + 1);
        out[i + 1] = keep ? text[i + 1] : (text[i + 1] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }
    if (ch === '{') {
      out[i] = depth > 0 ? ch : ' ';
      if (depth === 0) group = i;
      mark(i);
      depth++;
      continue;
    }
    if (ch === '}') {
      depth = Math.max(0, depth - 1);
      out[i] = depth > 0 ? ch : ' ';
      mark(i);
      if (depth === 0) group = -1;
      continue;
    }
    mark(i);
    out[i] = depth > 0 || ch === '\n' ? ch : ' ';
  }
  return { nested: out.join(''), depthAt, groupAt };
}

// commands that keep their argument to run it later: a name read there is
// read after the definition that names it has returned
const DEFERS = new RegExp(String.raw`\\(?:At(?:Begin|End)[A-Za-z]+|AddTo[A-Za-z]+|AfterEndEnvironment|BeforeBeginEnvironment` +
  String.raw`|every[a-z]+|aftergroup|afterassignment|(?:pre|app)tocmd|x?patchcmd|fancy(?:head|foot|hf)|[lcr](?:head|foot)` +
  String.raw`|[ico](?:head|foot)|write|toks|newtoks|scantokens)(?![A-Za-z@])`);
// before these a definition has not run every time the body runs
const BRANCHES = /\\(?:if[A-Za-z@]*|else|or|fi|loop|repeat|foreach|@for|@tfor|@whil[a-z]+|[A-Za-z_]*_if[A-Za-z_]*:[A-Za-z]*|[A-Za-z@]*[Ii]f[A-Z@][A-Za-z@]*)(?![A-Za-z@])/;
// declarations that fail on a name already taken, up to their target: a
// name the preamble declares with one, outside braces, is its own
const DECLARES_NEW = /\\(?:newcommand\*?|New(?:Expandable)?DocumentCommand|newlength|newcount|newdimen|newskip|newmuskip)\s*\{?\s*$/;
// definition commands after which the target holds what they give it,
// whatever it held (not \appto, \advance, \providecommand; nor \newcommand,
// which fails on a name already taken)
const OVERWRITES = /^\\(?:[gex]?def|let|renewcommand\*?|DeclareRobustCommand\*?|(?:Renew|Declare)(?:Expandable)?DocumentCommand|setlength|settowidth|settoheight|settodepth)(?![A-Za-z@])/;
// definition commands whose target then holds the text given, unexpanded
const KEEPS_TEXT = /^\\(?:g?def|[gex]?appto|[gex]?preto|(?:(?:re)?new|provide)command|DeclareRobustCommand|(?:New|Renew|Provide|Declare)(?:Expandable)?DocumentCommand)/;

/**
 * The names of a preamble (and the text of the project's own packages) that
 * its definitions assign, without their backslash, sorted: `watch`, and the
 * work names of one definition, not watched unless the body names them:
 * `own`, those the preamble declares as new names, and `scratch`, the
 * others (watched when they turn out to be someone else's).
 *
 * A work name: assigned by a definition command that names it as a control
 * word; every place that names it, other than its declaration as a new name
 * outside braces, is inside one outermost brace group; the first of them is
 * an assignment that replaces what it held (`\def`, `\renewcommand`,
 * `\setlength`; not `\appto`, `\advance`, nor an `\edef` of its own
 * value), directly in the group and before any branch of it; it is read
 * there afterwards; the group keeps nothing to run later (a hook, a token
 * list, a \write); and no name that is not a work name itself is given a
 * text that names it.
 */
export function scanDefNames(text) {
  const clean = stripComments(text);
  const names = new Set();
  const usable = (name) => name && !SCRATCH.test(name) && !NOT_A_TARGET.has(name);
  const { nested, depthAt, groupAt } = braceMap(clean);
  // every assignment inside braces: its command, its target, where they are
  const assigns = [];
  for (const re of [ASSIGN_CS, ASSIGN_NAME, ASSIGN_CSNAME, ASSIGN_GLOBAL, EXPL_N, EXPL_C]) {
    for (const match of nested.matchAll(re)) {
      if (!usable(match[1])) continue;
      names.add(match[1]);
      assigns.push({ name: match[1], at: match.index, end: match.index + match[0].length, word: re === ASSIGN_CS,
        overwrites: re === ASSIGN_CS && OVERWRITES.test(match[0]),
        keepsText: re !== ASSIGN_CS && re !== ASSIGN_GLOBAL || KEEPS_TEXT.test(match[0]) });
    }
  }
  const declared = new Set();
  const declare = (name) => { if (usable(name)) { names.add(name); declared.add(name); } };
  for (const match of clean.matchAll(NEWIF)) declare(match[1]);
  for (const match of clean.matchAll(NEWBOOL)) declare('if' + match[1]);
  for (const match of clean.matchAll(NEWTOGGLE)) declare('etb@tgl@' + match[1]);
  for (const match of clean.matchAll(EXPL_BOOL)) declare(match[1]);

  // ---- work names
  const groupEnd = (open) => {
    let end = open + 1;
    while (end < clean.length && groupAt[end] === open) end++;
    return end;
  };
  // (the text an assignment gives its target: the next group at its own depth)
  const givenText = (assign) => {
    const depth = depthAt[assign.at];
    for (let i = assign.end; i < clean.length && depthAt[i] >= depth; i++) {
      if (clean[i] === '{' && depthAt[i] === depth) {
        let end = i + 1;
        while (end < clean.length && depthAt[end] > depth) end++;
        return [i, end];
      }
    }
    return null;
  };
  // (\newcommand{\name} outside braces, at the name's offset)
  const declaresNew = (at) => {
    const before = DECLARES_NEW.exec(clean.slice(Math.max(0, at - 48), at));
    return !!before && groupAt[Math.max(0, at - 48) + before.index] === -1;
  };
  const candidates = new Map(); // name -> { group, reads: [offset], own }
  for (const name of names) {
    if (declared.has(name) || !/^[A-Za-z@]+$/.test(name)) continue;
    const mine = assigns.filter((assign) => assign.name === name);
    if (!mine.length || mine.some((assign) => !assign.word)) continue;
    // named some other way (\csname name\endcsname, {name}): not ours alone
    if (new RegExp(String.raw`(?<![A-Za-z@\\])${name}(?![A-Za-z@])`).test(clean)) continue;
    const named = [...clean.matchAll(new RegExp(String.raw`\\${name}(?![A-Za-z@])`, 'g'))].map((match) => match.index);
    const uses = named.filter((at) => !declaresNew(at));
    if (!uses.length) continue;
    const group = groupAt[uses[0]];
    if (group < 0 || uses.some((at) => groupAt[at] !== group)) continue;
    const targets = new Set(mine.map((assign) => assign.end - name.length - 1));
    const first = mine.find((assign) => assign.end - name.length - 1 === uses[0]);
    if (!first || !first.overwrites || depthAt[first.at] !== 1) continue;
    if (BRANCHES.test(clean.slice(group, first.at))) continue;
    const reads = uses.filter((at) => !targets.has(at));
    if (!reads.length) continue;
    // (\edef, \let, \setlength work out what they give before they assign
    // it: the name read there is read as the last run left it)
    if (!first.keepsText) {
      const span = givenText(first);
      if (reads.some((at) => at === first.end + /^\s*=?\s*/.exec(clean.slice(first.end))[0].length ||
          (span && at >= span[0] && at < span[1]))) continue;
    }
    if (DEFERS.test(clean.slice(group, groupEnd(group)))) continue;
    candidates.set(name, { group, reads, own: uses.length < named.length });
  }
  // a name that is no work name and is given a text that names one reads it later
  for (let changed = true; changed;) {
    changed = false;
    for (const assign of assigns) {
      if (!assign.keepsText || candidates.has(assign.name)) continue;
      const span = givenText(assign);
      if (!span) continue;
      for (const [name, { reads }] of candidates) {
        if (reads.some((at) => at >= span[0] && at < span[1])) {
          candidates.delete(name);
          changed = true;
        }
      }
    }
  }
  const all = [...names].sort().slice(0, MAX_NAMES);
  return {
    watch: all.filter((name) => !candidates.has(name)),
    scratch: all.filter((name) => candidates.get(name)?.own === false),
    own: all.filter((name) => candidates.get(name)?.own === true),
  };
}

/** Every name of scanDefNames, sorted. */
export function scanDefWatch(text) {
  const { watch, scratch, own } = scanDefNames(text);
  return [...watch, ...scratch, ...own].sort();
}

/** Whether two results of scanDefNames list the same names the same way. */
export function sameDefNames(a, b) {
  const same = (x, y) => x.length === y.length && x.every((name, i) => name === y[i]);
  return same(a.watch, b.watch) && same(a.scratch, b.scratch) && same(a.own, b.own);
}

/** A regex for a block that names one of `names` as a control word (null: none). */
export function namesRe(names) {
  return names.length ? new RegExp(String.raw`\\(?:${names.join('|')})(?![A-Za-z@])`) : null;
}

/** The names of `names` that `texts` name as control words. */
export function namedIn(names, texts) {
  const found = new Set();
  for (const name of names) {
    const re = new RegExp(String.raw`\\${name}(?![A-Za-z@])`);
    if (texts.some((text) => re.test(text))) found.add(name);
  }
  return found;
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
