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
 * a register set without `\global` by its own name (`\tally=3`), the
 * contents of a box register, state kept in Lua, and what the packages of
 * the TeX system assign. The digest reads a macro's meaning as TeX prints
 * it: two meanings that differ only in the category codes of their
 * characters are one. All of this reads text, not tokens: a command that
 * takes a definition command or a name as its argument and does something
 * else with it is read as the definition it looks like.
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
const ASSIGN_CS = new RegExp(String.raw`\\(?:[gex]?def|g?let|[gex]?appto|[gex]?preto|g?undef|advance|multiply|divide` +
  String.raw`|(?:(?:re)?new|provide)command\*?|DeclareRobustCommand\*?|(?:New|Renew|Provide|Declare)(?:Expandable)?DocumentCommand` +
  String.raw`|setlength|addtolength|settowidth|settoheight|settodepth` +
  String.raw`|(?:math)?chardef|countdef|dimendef|skipdef|muskipdef|toksdef|font)\s*\{?\s*` + CS, 'g');
// ... by a name in braces, or between \csname and \endcsname
const ASSIGN_NAME = new RegExp(String.raw`\\(?:cs[gex]?def|cslet|csletcs|cs[gex]?appto|cs[gex]?preto|csg?undef|@namedef)\s*` + LITERAL, 'g');
const ASSIGN_CSNAME = /\\(?:[gex]?def|g?let)\s*\\csname\s+([A-Za-z@_:.*-]+)\s*\\endcsname/g;
// an environment (re)defined: \name and \endname
const ASSIGN_ENV = /\\(?:(?:re)?newenvironment\*?|(?:New|Renew|Provide|Declare)DocumentEnvironment)\s*\{\s*([A-Za-z@*]+)\s*\}/g;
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

/** `text` without its comments, as TeX reads them: `\%` is a percent sign, `\\%` a line break and a comment. */
export function stripTexComments(text) {
  let out = '';
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (ch !== '%') continue;
    out += text.slice(from, i);
    while (i < text.length && text[i] !== '\n') i++;
    from = i;
  }
  return out + text.slice(from);
}

/**
 * `text` with everything outside braces blanked (`nested`, the same length),
 * and for every offset the brace depth there (`depthAt`) and the offset of
 * the outermost open brace around it (`groupAt`, -1 outside braces).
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
  String.raw`|[ico](?:head|foot)|write|toks|newtoks|scantokens|(?:re)?newenvironment|[A-Za-z]*DocumentEnvironment` +
  String.raw`|newtheorem|(?:re)?newtcolorbox|tcbset|pgfkeys|tikzset|setkeys|[A-Za-z]*setup)(?![A-Za-z@])`);
// a token list given to a register by its own name: \mytoks={…}
const TOKS_ASSIGN = /\\[A-Za-z@]+\s*=\s*\{/;
// the groups a definition's body opens and closes by name
const GROUP_TOKEN = /\\(begingroup|bgroup|begin|endgroup|egroup|end)(?![A-Za-z@])/g;
// declarations that fail on a name already taken, up to their target, at the
// start of a line: a name the preamble declares with one, outside braces, is
// its own
const DECLARES_NEW = /^[ \t]*\\(?:newcommand\*?|New(?:Expandable)?DocumentCommand|newlength|newcount|newdimen|newskip|newmuskip)[ \t]*\{?[ \t]*$/;
// definition commands whose target then holds the text given, unexpanded
const KEEPS_TEXT = /^\\(?:g?def|[gex]?appto|[gex]?preto|(?:(?:re)?new|provide)command|DeclareRobustCommand|(?:New|Renew|Provide|Declare)(?:Expandable)?DocumentCommand)/;
// what a definition's body may begin with for its work names to be told:
// plain assignments that replace what their target held
const HEAD_PREFIX = /\\(?:global|long|protected|relax)(?![A-Za-z@])/y;
const HEAD_ASSIGN = /\\(g?def|[ex]def|let|renewcommand\*?|setlength|settowidth|settoheight|settodepth)(?![A-Za-z@])\s*(\{\s*)?\\([A-Za-z@]+)(\s*\})?/y;
// a body that hides text from the scan, or builds a name from text
const HIDES_TEXT = /\\(input|include|subfile|subimport|import|InputIfFileExists|@input|@@input)(?![A-Za-z@])(?:\s*\{((?:[^{}]|\{[^{}]*\})+)\})?/g;
/** The marks a \verb is written with that begin no file's name after \input. */
const QUOTES = ['|', '!', '+', '/'];
const BUILDS_NAME = /\\(?:csname|@nameuse|@namedef|cs[a-z]+|letcs|ifcs[a-z]+|use:c|cs_[a-z_]+:c[A-Za-z]*)(?![A-Za-z@])/;
// a name built from a parameter: any text handed to the definition can become a name
const BUILDS_FROM_PARAMETER = /\\(?:csname|@nameuse|@namedef|cs[a-z]+|letcs|ifcs[a-z]+)(?![A-Za-z@])[^\n]{0,80}#/;

/**
 * The names of a preamble (and the text of the project's own packages) that
 * its definitions assign, without their backslash, sorted: `watch`, and the
 * work names of one definition, not watched unless the body names them:
 * `own`, those the preamble declares as new names, and `scratch`, the
 * others (watched when they turn out to be someone else's). `dynamic`: the
 * text builds names from parameters (a block can then read a name without
 * a control word of it).
 *
 * A work name: assigned only by definition commands that name it as a
 * control word; named, other than by its declaration as a new name at the
 * start of a line outside braces, only inside one outermost brace group;
 * that group begins with plain assignments that replace what their target
 * held (`\def`, `\gdef`, `\edef`, `\renewcommand`, `\setlength`, `\let`),
 * and the first place that names it is the target of one of them (which
 * does not work out its value from the name itself); it is read there
 * afterwards; the group closes no group it did not open and keeps nothing
 * to run later (a hook, a token list, an environment, a key list); and no
 * other name is given a text that names it.
 */
export function scanDefNames(text) {
  const clean = stripTexComments(text);
  const names = new Set();
  const usable = (name) => name && !SCRATCH.test(name) && !NOT_A_TARGET.has(name);
  const { nested, depthAt, groupAt } = braceMap(clean);
  // names that are no work names whatever else holds
  const fixed = new Set();
  // every assignment inside braces: its command, its target, where they are
  const assigns = [];
  for (const re of [ASSIGN_CS, ASSIGN_NAME, ASSIGN_CSNAME, ASSIGN_GLOBAL, EXPL_N, EXPL_C]) {
    for (const match of nested.matchAll(re)) {
      let name = match[1];
      let end = match.index + match[0].length;
      if (re === ASSIGN_CS && /[_:]/.test(nested[end] ?? '')) {
        // \gdef\g_record_tl: one name where _ and : are letters, \g and
        // text otherwise. Both are taken.
        const long = name + /^[A-Za-z@_:]*/.exec(nested.slice(end))[0];
        if (usable(name)) { names.add(name); fixed.add(name); }
        end += long.length - name.length;
        name = long;
      }
      if (!usable(name)) continue;
      names.add(name);
      assigns.push({ name, at: match.index, end, word: re === ASSIGN_CS,
        keepsText: re !== ASSIGN_CS && re !== ASSIGN_GLOBAL || KEEPS_TEXT.test(match[0]) });
    }
  }
  for (const match of nested.matchAll(ASSIGN_ENV)) {
    for (const name of [match[1].replace(/\*$/, ''), 'end' + match[1].replace(/\*$/, '')]) {
      if (usable(name)) { names.add(name); fixed.add(name); }
    }
  }
  const declare = (name) => { if (usable(name)) { names.add(name); fixed.add(name); } };
  for (const match of clean.matchAll(NEWIF)) declare(match[1]);
  for (const match of clean.matchAll(NEWBOOL)) declare('if' + match[1]);
  for (const match of clean.matchAll(NEWTOGGLE)) declare('etb@tgl@' + match[1]);
  for (const match of clean.matchAll(EXPL_BOOL)) declare(match[1]);

  // ---- work names
  /** The offset after the group whose open brace is at `open`. */
  const afterGroup = (open) => {
    let close = open + 1;
    while (close < clean.length && depthAt[close] > depthAt[open]) close++;
    return close + 1;
  };
  /** The offset after the bracket group (an optional argument) opened at `open`. */
  const afterBracket = (open) => {
    let close = open + 1;
    while (close < clean.length && (clean[close] !== ']' || depthAt[close] > depthAt[open])) close++;
    return close + 1;
  };
  const space = (i) => { while (i < clean.length && /\s/.test(clean[i])) i++; return i; };
  /** The plain assignments the group opened at `open` begins with: per target offset, its kind and the text it is given. */
  const headOf = (open) => {
    const head = new Map();
    for (let i = open + 1; ;) {
      i = space(i);
      HEAD_PREFIX.lastIndex = i;
      const prefix = HEAD_PREFIX.exec(clean);
      if (prefix) { i += prefix[0].length; continue; }
      HEAD_ASSIGN.lastIndex = i;
      const match = HEAD_ASSIGN.exec(clean);
      if (!match || !!match[2] !== !!match[4]) break;
      const command = match[1].replace('*', '');
      const target = i + match[0].length - (match[4]?.length ?? 0) - match[3].length - 1;
      let at = i + match[0].length;
      let from;
      let evaluated = false;
      if (/def$/.test(command)) {
        if (match[2]) break;
        while (/[#0-9]/.test(clean[at] ?? '')) at++;
        if (clean[at] !== '{') break;
        from = at;
        at = afterGroup(at);
        evaluated = command === 'edef' || command === 'xdef';
      } else if (command === 'renewcommand') {
        at = space(at);
        from = at;
        while (clean[at] === '[') at = space(afterBracket(at));
        if (clean[at] !== '{') break;
        at = afterGroup(at);
      } else if (command === 'let') {
        if (match[2]) break;
        at = space(at);
        if (clean[at] === '=') at = space(at + 1);
        from = at;
        const token = /^(?:\\[A-Za-z@]+|\\[^A-Za-z@]|[^\\{}\s])/.exec(clean.slice(at, at + 200));
        if (!token) break;
        at += token[0].length;
        evaluated = true;
      } else {
        at = space(at);
        if (clean[at] !== '{') break;
        from = at;
        at = afterGroup(at);
        evaluated = true;
      }
      head.set(target, { at: i, from, to: at, evaluated });
      i = at;
    }
    return head;
  };
  /** The text an assignment keeps for its target: the arguments that follow it, or the rest of its group. */
  const keptText = (assign) => {
    let at = space(assign.end);
    if (clean[at] === '}' && depthAt[at] === depthAt[assign.at]) at = space(at + 1);
    while (/[#0-9*=]/.test(clean[at] ?? '')) at++;
    const from = at;
    for (at = space(at); clean[at] === '[' || clean[at] === '{'; at = space(at)) at = clean[at] === '[' ? afterBracket(at) : afterGroup(at);
    return at > from ? [from, at] : [assign.end, afterGroup(groupAt[assign.at])];
  };
  const heads = new Map();
  /** Whether the text from the start of the line to `at` is a declaration of a new name, outside braces. */
  const declaresNew = (at) => {
    const line = clean.lastIndexOf('\n', at - 1) + 1;
    const before = clean.slice(line, at);
    return DECLARES_NEW.test(before) && groupAt[line + before.search(/\\/)] === -1;
  };
  const work = new Map(); // name -> whether the preamble declares it as a new name
  for (const name of names) {
    if (fixed.has(name) || !/^[A-Za-z@]+$/.test(name)) continue;
    const mine = assigns.filter((assign) => assign.name === name);
    if (!mine.length || mine.some((assign) => !assign.word)) continue;
    // named some other way (\csname name\endcsname, {name}): not ours alone
    if (new RegExp(String.raw`(?<![A-Za-z@\\])${name}(?![A-Za-z@])`).test(clean)) continue;
    // (\name@ is \name and a character where @ is no letter: taken as both)
    const named = [...clean.matchAll(new RegExp(String.raw`\\${name}(?![A-Za-z])`, 'g'))].map((match) => match.index);
    // (\newcommand\name and \newcommand{\name} at the start of a line, outside braces)
    const declared = (at) => (groupAt[at] === -1 ? declaresNew(at)
      : depthAt[groupAt[at]] === 0 && clean.slice(groupAt[at] + 1, at).trim() === '' && declaresNew(at));
    const uses = named.filter((at) => !declared(at));
    if (!uses.length) continue;
    const group = groupAt[uses[0]];
    if (group < 0 || uses.some((at) => groupAt[at] !== group)) continue;
    if (!heads.has(group)) heads.set(group, headOf(group));
    const first = heads.get(group).get(uses[0]);
    if (!first) continue;
    // (\edef, \let, \setlength work out what they give before they assign
    // it: the name read there is read as the last run left it)
    if (first.evaluated && uses.some((at) => at >= first.from && at < first.to)) continue;
    const targets = new Set(mine.map((assign) => assign.end - name.length - 1));
    if (!uses.some((at) => !targets.has(at))) continue;
    const end = afterGroup(group);
    const body = clean.slice(group, end);
    if (DEFERS.test(body) || TOKS_ASSIGN.test(body)) continue;
    // (a group the body closes without having opened it restores what the
    // name held outside it)
    let open = 0;
    let closesOuter = false;
    for (const token of clean.slice(first.to, end).matchAll(GROUP_TOKEN)) {
      open += /^(?:begingroup|bgroup|begin)$/.test(token[1]) ? 1 : -1;
      if (open < 0) closesOuter = true;
    }
    if (closesOuter) continue;
    // another name given a text that names it reads it whenever that name runs
    const held = assigns.some((assign) => {
      if (!assign.keepsText || assign.name === name || assign.at < group || assign.at >= end) return false;
      const [from, to] = keptText(assign);
      return uses.some((at) => at >= from && at < to);
    });
    if (held) continue;
    work.set(name, uses.length < named.length);
  }
  const all = [...names].sort().slice(0, MAX_NAMES);
  return {
    watch: all.filter((name) => !work.has(name)),
    scratch: all.filter((name) => work.get(name) === false),
    own: all.filter((name) => work.get(name) === true),
    dynamic: BUILDS_FROM_PARAMETER.test(clean),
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
  return same(a.watch, b.watch) && same(a.scratch, b.scratch) && same(a.own, b.own) && !!a.dynamic === !!b.dynamic;
}

/**
 * A test for a text of the body that may read one of the work names `names`
 * (null: there is none to read): it names one as a control word; or it
 * builds names from text (always, when the preamble does: `dynamic`) and
 * holds one as a word; or it reads a file that does, or one that is not to
 * be had. `read` gives the files a text reads (include-expander.js
 * blockInputs); without it every such file counts as naming them all.
 */
export function workNameTest(names, dynamic = false) {
  if (!names.length) return null;
  const any = names.join('|');
  const word = new RegExp(String.raw`\\(?:${any})(?![A-Za-z])`);
  const bare = new RegExp(String.raw`(?<![A-Za-z])(?:${any})(?![A-Za-z])`);
  const reads = (text, read, seen) => {
    const clean = stripTexComments(text);
    if (word.test(clean) || ((dynamic || BUILDS_NAME.test(clean)) && bare.test(clean))) return true;
    for (const { 0: all, 1: command, 2: name, index } of clean.matchAll(HIDES_TEXT)) {
      // (a text about the command, \verb|\input| or a \verb of the document's own)
      if (!name && QUOTES.includes(clean[index - 1]) && clean[index - 1] === clean[index + all.length]) continue;
      const file = read && name && (command === 'input' || command === 'include') ? read(name) : null;
      if (!file) return true;
      if (seen.has(file.path)) continue;
      seen.add(file.path);
      if (reads(file.text, file.read, seen)) return true;
    }
    return false;
  };
  return (text, read = null) => reads(text, read, new Set());
}

/** The names of `names` that `texts` (texts of the body) may read: workNameTest, name by name.
 * `reads[i]`: the files text i reads. */
export function namedIn(names, texts, dynamic = false, reads = []) {
  const found = new Set();
  const clean = texts.map((text) => stripTexComments(text));
  for (const name of names) {
    const test = workNameTest([name], dynamic);
    if (clean.some((text, i) => test(text, reads[i]))) found.add(name);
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
