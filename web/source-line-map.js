// Two ordered diffs: whole lines establish the unchanged spans, then words
// align printable words across each replacement.
const LINE_BREAK = /\r\n?|\n/;
const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' });
const normalizeWord = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}_]/gu, '');

function align(before, after, match, maxCells) {
  let start = 0, oldEnd = before.length, newEnd = after.length;
  while (start < oldEnd && start < newEnd && before[start] === after[start]) {
    match(start, start);
    start++;
  }
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    match(--oldEnd, --newEnd);
  }
  const rows = oldEnd - start, width = newEnd - start + 1;
  if (!rows || width === 1 || (rows + 1) * width > maxCells) return;
  const lengths = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = width - 2; j >= 0; j--) {
      const k = i * width + j;
      lengths[k] = before[start + i] === after[start + j] ? 1 + lengths[k + width + 1]
        : Math.max(lengths[k + 1], lengths[k + width]);
    }
  }
  let i = 0, j = 0;
  while (i < rows && j < width - 1) {
    const k = i * width + j;
    if (before[start + i] === after[start + j]) match(start + i++, start + j++);
    else if (lengths[k + 1] > lengths[k + width]) j++;
    else i++;
  }
}

const LITERAL_ENVS = new Set([
  'verbatim', 'verbatim*', 'Verbatim', 'Verbatim*', 'BVerbatim', 'BVerbatim*',
  'LVerbatim', 'LVerbatim*', 'SaveVerbatim', 'VerbatimOut', 'lstlisting', 'minted',
  'filecontents', 'filecontents*', 'tcblisting', 'luacode', 'luacode*',
]);
// While TeX skips a false branch it counts as nested only the tokens whose
// meaning is a conditional: LuaTeX's conditional primitives, and names \let
// to one, which is what \newif makes. A macro whose name begins with \if
// (amsmath's \iff, ifthen's \ifthenelse, etoolbox's \ifdefempty) is not one,
// nor is a name not yet defined. Of the names LaTeX and its packages make,
// these are counted: the \if…@… switches of \newif (with @ not a letter,
// \if@twocolumn is the primitive \if itself) and iftex's and ifpdf's engine
// tests. Those of the document are counted from where it makes them to the
// end of the group it makes them in.
const IF_PRIMITIVE = /^\\if(?:abs(?:num|dim)|case|cat|condition|csname|defined|dim|eof|false|fontchar|hbox|hmode|incsname|inner|mmode|num|odd|primitive|true|vbox|vmode|void|x)?$/;
const IF_SWITCH = /^\\if[A-Za-z@]*@[A-Za-z@]*$/;
const IF_ENGINE = new Set(['luatex', 'LuaTeX', 'luahbtex', 'LuaHBTeX', 'luametatex', 'LuaMetaTeX', 'xetex', 'XeTeX',
  'pdftex', 'PDFTeX', 'pdf', 'etex', 'eTeX', 'tutex', 'TUTeX', 'ptex', 'pTeX', 'ptexng', 'pTeXng', 'uptex', 'upTeX',
  'vtex', 'VTeX', 'alephtex', 'AlephTeX', 'texpadtex', 'TexpadTeX', 'hint', 'HINT', 'prote', 'Prote'].map(name => '\\if' + name));
// The engine TeX64 typesets with (LuaLaTeX, PDF output) decides those tests:
// their branches are taken as TeX takes them. (LuaHBTeX's own test is left
// open: a plain LuaTeX binary answers it the other way.)
const ENGINE_TRUE = new Set(['luatex', 'LuaTeX', 'pdf', 'etex', 'eTeX', 'tutex', 'TUTeX'].map(name => '\\if' + name));
const ENGINE_FALSE = new Set([...IF_ENGINE].filter(name => !ENGINE_TRUE.has(name) && !/^\\ifluahbtex$/i.test(name)));
const NON_PRINTING_ARGUMENT = /^\\(?:label|(?:auto|page|eq|name)?ref|(?:footnote|page)mark)\*?$/;
// \newif\ifX, \let\ifX\iftrue (or `=`), ifthen's \newboolean{X} and
// etoolbox's \newbool{X}, and their \provide… forms: the name they make and
// the length of the declaration.
const IF_DECLARATION = /^\\newif\s*(\\if[A-Za-z@]+)|^\\let\s*(\\if[A-Za-z@]+)\s*=?\s*(\\[A-Za-z@]+)|^\\(?:new|provide)bool(?:ean)?\s*\{\s*([A-Za-z@]+)\s*\}/;
// a definition that makes a name a macro, and its name (braced or not)
const MACRO_DEFINITION = /^\\(?:[gex]?def|(?:re|provide|new)command\*?|DeclareRobustCommand\*?)\s*(?:\{\s*(\\if[A-Za-z@]+)\s*\}|(\\if[A-Za-z@]+))/;
const DECLARING = /^\\(?:newif|let|(?:new|provide)bool(?:ean)?|[gex]?def|(?:re|provide|new)command|DeclareRobustCommand)$/;
// Every one of those declarations is local to the TeX group it is made in
// (\newif and the boolean packages \let the name), unless \global or \gdef /
// \xdef makes it. The groups are \begingroup…\endgroup, \bgroup…\egroup,
// an environment, a cell of an alignment, math, and braces, but for the
// arguments of the commands below that run them where they stand. (Braces
// after a control sequence, a closing brace, a `]`, a `#1` or an `=` hold an
// argument.)
const ASSIGNMENT_PREFIX = /^\\(?:global|long|protected|outer)$/;
const AFTER_ARGUMENT_TEXT = /(?:\]|#\d|=)\s*$/;
// The text-font commands, the boxes, notes, captions and headings set their
// arguments in a group (\textit{…\let\ifreview\iffalse…}: Astra 24). What any
// other macro does with one (runs it in a group, later, in place, or not at
// all) the text does not show; it is taken as a group too, the reading under
// which no click lands elsewhere than the release's did (Astra 24).
// These run theirs where they stand, with no group around them: the hooks,
// the file, package and format tests, LaTeX's and etoolbox's selectors, and
// the ifthen and xparse tests. A declaration in one belongs to the group
// around the command, and with none, lasts (Astra 17, 21).
const CALLER_ARGUMENT = new RegExp('^\\\\(?:AtBeginDocument|AtEndDocument|AtEndPreamble|AfterEndPreamble|AtEndOfPackage|AtEndOfClass' +
  '|AddToHook(?:Next)?|IfFileExists|InputIfFileExists|@ifundefined|@ifpackageloaded|@ifclassloaded|@ifpackagelater' +
  '|@ifclasslater|@ifl@t@r|(?:IfPackageLoaded|IfClassLoaded|IfFormatAtLeast|IfPackageAtLeast|IfClassAtLeast)(?:TF|T|F)' +
  '|@firstoftwo|@secondoftwo|@firstofone|@iden|@ifnextchar|@ifstar|ifthenelse|ifbool|notbool|ifboolexpr|ifboolexpe' +
  '|ifdef(?:macro|param|protected|ltxprotect|empty|void|strequal|string)?|ifundef' +
  '|ifcs(?:def|undef|macro|param|protected|ltxprotect|empty|void|string|strequal)' +
  '|ifstr(?:equal|empty)|ifblank|ifnum(?:comp|equal|greater|less|odd)|ifdim(?:comp|equal|greater|less)' +
  '|(?:IfBoolean|IfValue|IfNoValue|IfBlank)(?:TF|T|F))$');
// (the cells of these environments are groups too: TeX's alignment)
const ALIGNMENT = /^(?:tabular[*xy]?|array|longtable\*?|supertabular\*?|xtabular\*?|tblr|longtblr|talltblr|tabu|longtabu|align(?:at)?\*?|flalign\*?|eqnarray\*?|gather\*?|aligned|alignedat|gathered|split|[pbBvV]?matrix|smallmatrix|cases)$/;
const CELL_END = /^\\(?:\\|tabularnewline|cr|crcr)$/;
// a source that declares an \if… name (only then do its groups matter)
const DECLARES_IF = /\\(?:newif|(?:new|provide)bool(?:ean)?)(?![A-Za-z@])|\\(?:let|[gex]?def|(?:re|provide|new)command\*?|DeclareRobustCommand\*?)\s*\{?\s*\\if/;
// An active \ifdefined, \ifprimitive or \ifx reads its operands as they are,
// unexpanded: a conditional among them (\ifdefined\ifLuaTeX) is not opened.
// Skipped in a false branch, they are tokens like any other, and TeX counts
// such a conditional as one more level.
const OPERANDS = new Map([['\\ifdefined', 1], ['\\ifprimitive', 1], ['\\ifx', 2]]);
// Read, these quote the token after them (\string\ifXeTeX prints the name)
// and \detokenize its whole braced argument: nothing in them is opened or
// declared (Astra 17). Skipped in a false branch, they are tokens like any
// other. (\unexpanded is not one: outside \edef its tokens run.)
const QUOTES_TOKEN = /^\\(?:string|noexpand|meaning|show)$/;

/** the end of the braced argument at `at` (after spaces), or `at` */
function bracedEnd(source, at) {
  // (TeX looks for the brace past spaces, line ends, comments and \relax)
  let open = at;
  for (;;) {
    open += /^\s*/.exec(source.slice(open))[0].length;
    if (source[open] === '%') {
      const length = source.slice(open).search(LINE_BREAK);
      if (length < 0) return at;
      open += length;
    } else if (/^\\relax(?![A-Za-z@])/.test(source.slice(open, open + 7))) open += 6;
    else break;
  }
  if (source[open] !== '{') return at;
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') i++;
    else if (c === '%') {
      const length = source.slice(i).search(LINE_BREAK);
      if (length < 0) return source.length;
      i += length;
    } else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  return source.length;
}

/** where the `count` tokens after a control word at `at` end */
function operandsEnd(source, at, count) {
  let afterWord = true; // (spaces and one line end after a control word are no token)
  for (let n = 0; n < count && at < source.length; n++) {
    for (;;) {
      if (afterWord) at += /^[ \t]*(?:(?:\r\n?|\n)[ \t]*)?/.exec(source.slice(at))[0].length;
      if (source[at] !== '%') break;
      const length = source.slice(at).search(LINE_BREAK);
      if (length < 0) return source.length;
      at += length;
      at += /^(?:\r\n?|\n)[ \t]*/.exec(source.slice(at))[0].length;
      afterWord = false;
    }
    if (at >= source.length) break;
    const control = /^\\(?:[A-Za-z@]+|[^\r\n]?)/.exec(source.slice(at));
    if (control) {
      at += control[0].length;
      afterWord = /^\\[A-Za-z@]/.test(control[0]);
    } else {
      at += String.fromCodePoint(source.codePointAt(at)).length;
      afterWord = false;
    }
  }
  return Math.min(at, source.length);
}

const DEFINITION = /\\(?:(?:re|provide|new)command\*?|DeclareRobustCommand\*?|(?:New|Renew|Provide|Declare)DocumentCommand|([gex]?def)|(let))(?![A-Za-z@])\s*\{?\s*(\\[A-Za-z@]+)/g;

/**
 * The commands the document itself defines to run an argument where they
 * stand: a parameter outside any brace or group of the body
 * (\newcommand\keep[1]{#1}), or a \let to such a command or to one of
 * CALLER_ARGUMENT. (Its other commands are read as groups, like a package's.)
 */
function inPlaceCommands(source) {
  const names = new Set();
  for (const match of source.matchAll(DEFINITION)) {
    const [text, def, alias, name] = match;
    let at = match.index + text.length;
    if (alias) {
      const target = /^\s*=?\s*(\\[A-Za-z@]+)/.exec(source.slice(at))?.[1];
      if (target && (names.has(target) || CALLER_ARGUMENT.test(target))) names.add(name);
      continue;
    }
    // (past the name's brace, the argument count, default or xparse
    // signature, or \def's parameter text, to the body)
    at += /^\s*\}?/.exec(source.slice(at))[0].length;
    if (def) at += /^[^{%]*/.exec(source.slice(at))[0].length;
    else {
      at += /^(?:\s*\[[^\]]*\])*/.exec(source.slice(at))[0].length;
      if (/DocumentCommand/.test(text)) at = bracedEnd(source, at);
    }
    const end = bracedEnd(source, at);
    if (end === at) continue;
    const body = source.slice(at, end).replace(/(?<!\\)%[^\r\n]*/g, '');
    let depth = -1; // (the body's own brace)
    for (const piece of body.matchAll(/\\(?:begingroup|bgroup|endgroup|egroup)(?![A-Za-z@])|\\.|##|#\d|[{}]/g)) {
      const [t] = piece;
      if (t === '{' || t === '\\begingroup' || t === '\\bgroup') depth++;
      else if (t === '}' || t === '\\endgroup' || t === '\\egroup') depth--;
      else if (/^#\d$/.test(t) && depth === 0) {
        names.add(name);
        break;
      }
    }
  }
  return names;
}

// Preserve offsets so the masked text can still give editor columns. Track
// only TeX's known delimiters; arbitrary macros can have arbitrary catcodes.
function printingLines(source) {
  // (a group matters only to a declaration of an \if… name: a source with
  // none is read without its braces)
  const braces = DECLARES_IF.test(source);
  const inPlace = braces ? inPlaceCommands(source) : new Set();
  const tokens = braces ? /%|\\(?:[A-Za-z@]+|[^\r\n])|[{}&$]/g : /%|\\(?:[A-Za-z@]+|[^\r\n])/g;
  const argument = /^\s*\{\s*([^{}]*?)\s*\}/;
  // names the document has made a conditional (true) or a macro (false) so far
  const declared = new Map();
  const isConditional = name => name.startsWith('\\if') && (declared.get(name) ??
    (IF_PRIMITIVE.test(name) || IF_SWITCH.test(name) || IF_ENGINE.has(name)));
  // the open groups and arguments: whether a declaration in one belongs to
  // it ('group') or to the group around it ('caller'), what its local
  // declarations replaced, the command whose argument it is, and whether it
  // is math or an alignment's cell
  const groups = [];
  const open = (scope, more) => groups.push({ scope, saved: null, ...more });
  const ABSENT = Symbol('absent');
  const declare = (name, conditional, global) => {
    // (with no group open, or with \global, it lasts)
    const owner = global ? undefined : groups.findLast(g => g.scope === 'group');
    if (!owner) {
      for (const g of groups) g.saved?.delete(name);
    } else {
      const saved = owner.saved ??= new Map();
      if (!saved.has(name)) saved.set(name, declared.has(name) ? declared.get(name) : ABSENT);
    }
    declared.set(name, conditional);
  };
  const endGroup = () => {
    const g = groups.pop();
    for (const [name, was] of g?.saved ?? []) {
      if (was === ABSENT) declared.delete(name);
      else declared.set(name, was);
    }
    return g;
  };
  // the control word whose arguments the scan may be reading
  let command = null;
  // what the scan read last (to tell an argument's brace from a group's):
  // where it ended, and whether it was a control sequence that may take
  // arguments ('cs'), a closed argument ('close'), an environment's \begin
  // ('env'), or anything else
  let lastEnd = 0, last = 'other';
  let quotedEnd = -1; // the end of a \detokenize argument: characters only
  let prefix = false; // a \global prefix waits for its assignment
  let unless = false; // an \unless waits for its conditional
  const parts = [];
  let copied = 0;
  const hide = (start, end) => {
    parts.push(source.slice(copied, start), source.slice(start, end).replace(/[^\r\n]/g, ' '));
    copied = end;
    tokens.lastIndex = end;
  };
  const branches = [];
  let hidden = false;
  for (let match; (match = tokens.exec(source));) {
    const [token] = match;
    const start = match.index, end = tokens.lastIndex;
    const lineEnd = () => {
      const length = source.slice(end).search(LINE_BREAK);
      return length < 0 ? source.length : end + length;
    };
    const global = prefix, negated = unless;
    prefix = unless = false;
    let kind = 'other';
    if (start < quotedEnd && token !== '%') {
      // (\detokenize's argument: its control sequences are characters)
      if (token.length > 1) hide(start, end);
    } else if (token === '%') {
      prefix = global;
      unless = negated;
      // (a comment is no token: what came before it stays the last thing read)
      const before = braces ? source.slice(lastEnd, start) : '';
      kind = /\S/.test(before) ? (AFTER_ARGUMENT_TEXT.test(before) ? 'close' : 'other') : last;
      hide(start, lineEnd());
    } else if (isConditional(token)) {
      // (true or false when TeX's choice is known here, else both branches)
      let truth = token === '\\iftrue' ? true : token === '\\iffalse' ? false
        : declared.has(token) ? undefined : ENGINE_TRUE.has(token) ? true : ENGINE_FALSE.has(token) ? false : undefined;
      if (negated && truth !== undefined) truth = !truth;
      branches.push({ hidden, knownTrue: truth === true });
      const operands = hidden ? 0 : OPERANDS.get(token) ?? 0;
      hidden ||= truth === false;
      hide(start, operands ? operandsEnd(source, end, operands) : end);
    } else if (token === '\\unless') {
      unless = true;
      hide(start, end);
    } else if (token === '\\fi' || token === '\\else' || token === '\\or') {
      const branch = branches.at(-1);
      if (branch) {
        if (token === '\\fi') {
          branches.pop();
          hidden = branch.hidden;
        } else hidden = branch.hidden || branch.knownTrue;
      }
      hide(start, end);
    } else if (hidden) {
      hide(start, end);
    } else if (token === '{') {
      const before = source.slice(lastEnd, start);
      const blankLine = /(?:\r\n?|\n)[ \t]*(?:\r\n?|\n)/.test(before);
      // (an environment's arguments follow its \begin{…} on the same line:
      // braces on the next line after \begin{document} are a group)
      const isArgument = !blankLine && (/\S/.test(before) ? AFTER_ARGUMENT_TEXT.test(before)
        : last === 'env' ? !/[\r\n]/.test(before) : last !== 'other');
      if (!isArgument) open('group');
      else open(CALLER_ARGUMENT.test(command) || inPlace.has(command) ? 'caller' : 'group', { command });
    } else if (token === '}') {
      // (a brace closes math left open in it, as TeX does after its error;
      // what follows an argument may be the same command's next one)
      if (groups.at(-1)?.math) endGroup();
      command = endGroup()?.command ?? null;
      kind = 'close';
    } else if (token === '$' || token === '\\(' || token === '\\)' || token === '\\[' || token === '\\]') {
      // (math is a group: $…$, $$…$$, \(…\), \[…\])
      const display = token === '$' && source[end] === '$';
      if (groups.at(-1)?.math && (token === '$' || token === '\\)' || token === '\\]')) {
        if (groups.at(-1).math === 'display' && display) tokens.lastIndex = end + 1;
        endGroup();
      } else if (token !== '\\)' && token !== '\\]') {
        if (display) tokens.lastIndex = end + 1;
        open('group', { math: display || token === '\\[' ? 'display' : 'inline' });
      }
      if (token !== '$') kind = 'cs';
    } else if (token === '&' || (CELL_END.test(token) && groups.at(-1)?.cell)) {
      // (each cell of an alignment is a group)
      if (groups.at(-1)?.cell) {
        endGroup();
        open('group', { cell: true });
      }
      if (/^\\[A-Za-z@]/.test(token)) hide(start, end);
      if (token !== '&') kind = 'cs';
    } else if (token === '\\begingroup' || token === '\\bgroup') {
      open('group');
      hide(start, end);
    } else if (token === '\\endgroup' || token === '\\egroup') {
      endGroup();
      hide(start, end);
    } else if (QUOTES_TOKEN.test(token)) {
      hide(start, operandsEnd(source, end, 1));
    } else if (token === '\\detokenize' || token === '\\showtokens') {
      quotedEnd = bracedEnd(source, end);
      hide(start, end);
    } else if (token === '\\begin' || token === '\\end') {
      const arg = argument.exec(source.slice(end));
      if (!arg) {
        hide(start, end);
        lastEnd = end;
        last = 'cs';
        continue;
      }
      kind = token === '\\begin' ? 'env' : 'other';
      const env = arg[1];
      const after = end + arg[0].length;
      if (token === '\\end' && env === 'document') {
        hide(start, source.length);
        break;
      }
      if (token === '\\begin' && (env === 'comment' || LITERAL_ENVS.has(env))) {
        const close = source.indexOf(`\\end{${env}}`, after);
        const closeEnd = close < 0 ? source.length : close + env.length + 6;
        kind = 'other';
        if (env === 'comment' || /^(?:filecontents|luacode|SaveVerbatim|VerbatimOut)/.test(env)) {
          hide(start, closeEnd);
        } else {
          hide(start, after);
          hide(close < 0 ? closeEnd : close, closeEnd);
        }
      } else {
        // (an environment is a group, and so is each cell of an alignment)
        if (token === '\\begin') {
          open('group');
          if (ALIGNMENT.test(env)) open('group', { cell: true });
        } else {
          if (groups.at(-1)?.cell && ALIGNMENT.test(env)) endGroup();
          endGroup();
        }
        hide(start, after);
      }
    } else if (token === '\\verb') {
      const offset = end + Number(source[end] === '*');
      const delimiter = source[offset];
      const close = delimiter && !/\s/.test(delimiter) ? source.indexOf(delimiter, offset + 1) : -1;
      hide(start, close >= 0 && close < lineEnd() ? offset + 1 : end);
      if (close >= 0 && close < lineEnd()) hide(close, close + 1);
    } else if (NON_PRINTING_ARGUMENT.test(token)) {
      const arg = argument.exec(source.slice(end));
      hide(start, end + (arg?.[0].length ?? 0));
      kind = arg ? 'close' : 'cs';
    } else if (ASSIGNMENT_PREFIX.test(token)) {
      prefix = global || token === '\\global';
      hide(start, end);
      kind = 'cs';
    } else if (DECLARING.test(token)) {
      // (the names a declaration reads are not conditionals it opens)
      const rest = source.slice(start);
      const conditional = IF_DECLARATION.exec(rest);
      const macro = !conditional && MACRO_DEFINITION.exec(rest);
      if (conditional) {
        const [text, newif, letName, letValue, bool] = conditional;
        declare(newif ?? letName ?? '\\if' + bool, letName ? isConditional(letValue) : true, global);
        hide(start, start + text.length);
        if (bool) kind = 'close';
      } else if (macro) {
        declare(macro[1] ?? macro[2], false, global || /^\\[gx]def$/.test(token));
        hide(start, start + macro[0].length);
        kind = 'cs'; // (its replacement text follows)
      } else {
        hide(start, end);
        kind = 'cs';
      }
    } else if (/^\\[A-Za-z@]+$/.test(token)) {
      hide(start, end);
      kind = 'cs';
    } else kind = 'cs'; // (a control symbol)
    if (kind === 'cs') command = token;
    else if (kind === 'env') command = null;
    lastEnd = Math.max(end, tokens.lastIndex);
    last = kind;
    if (hidden) {
      // The next conditional token may share this line with skipped prose.
      // (The peek reads that token: the scan goes back to it, also when
      // nothing stands between, as in \ifx\a\b\fi, where it skipped the
      // \fi and hid the rest of the file.)
      tokens.lastIndex = copied;
      const next = tokens.exec(source);
      const stop = next?.index ?? source.length;
      if (copied < stop) hide(copied, stop);
      else tokens.lastIndex = copied;
    }
  }
  parts.push(source.slice(copied));
  return parts.join('').split(LINE_BREAK);
}

function wordSpans(lines, start, end) {
  const words = [];
  for (let line = start; line < end; line++) {
    for (const { segment, index, isWordLike } of WORDS.segment(lines[line])) {
      const text = isWordLike && normalizeWord(segment);
      if (text) words.push({ text, line, column: index + 1, end: index + segment.length + 1 });
    }
  }
  return words;
}

// A PDF word can be a single glyph in a tate column. Use more of the
// surrounding printed sequence when the same word occurs twice on a line.
function clickedWord(words, start, end, { word, prev, next, column }) {
  const target = normalizeWord(word);
  const left = normalizeWord(prev), right = normalizeWord(next);
  let best = -1, bestScore = 0, tied = false;
  for (let i = start; target && i < end; i++) {
    const item = words[i].text;
    const first = item.indexOf(target);
    if (first < 0) continue;
    const before = words.slice(Math.max(0, i - 8), i).map(value => value.text).join('');
    const after = words.slice(i + 1, i + 9).map(value => value.text).join('');
    for (let at = first; at >= 0; at = item.indexOf(target, at + target.length)) {
      const prior = before + item.slice(0, at);
      const following = item.slice(at + target.length) + after;
      const score = 1 + Number(item === target) + 2 * (
        Number(Boolean(left) && prior.endsWith(left)) +
        Number(Boolean(right) && following.startsWith(right)) +
        Number(column > 1 && words[i].column <= column && column < words[i].end));
      if (score > bestScore) {
        best = i;
        bestScore = score;
        tied = false;
      } else if (score === bestScore && best !== i) tied = true;
    }
  }
  if (best >= 0 && !tied) return best;
  if (column > 1) {
    for (let i = start; i < end; i++) {
      if (words[i].column <= column && column < words[i].end) return i;
    }
  }
  return -1;
}

export function findSourceWord(text, range, context) {
  if (!context?.word || typeof text !== 'string') return null;
  const { start, end } = range;
  const lines = printingLines(text);
  const words = wordSpans(lines, start.line - 1, Math.min(end.line, lines.length))
    .filter(item => (item.line + 1 !== start.line || item.end > start.column) &&
      (item.line + 1 !== end.line || item.column < end.column));
  const word = words[clickedWord(words, 0, words.length, context)];
  return word ? { line: word.line + 1, column: word.column } : null;
}

function uniqueUnmatched(lines, isMatched) {
  const counts = new Map();
  lines.forEach((text, index) => {
    if (text.trim() && !isMatched(index)) counts.set(text, counts.has(text) ? -1 : index);
  });
  return counts;
}

function matchedWord(oldWords, newWords, matches, clicked) {
  if (clicked < 0 || matches[clicked] < 0) return null;
  // Restrict the search to the gap between its surviving neighbours. If the
  // diff can place the same word on several lines here, require context.
  let previous = clicked - 1, next = clicked + 1;
  while (previous >= 0 && matches[previous] < 0) previous--;
  while (next < matches.length && matches[next] < 0) next++;
  const start = previous < 0 ? 0 : matches[previous] + 1;
  const end = next === matches.length ? newWords.length : matches[next];
  let result = null, bestScore = -1, tied = false;
  for (let i = start; i < end; i++) {
    const candidate = newWords[i];
    if (candidate.text !== oldWords[clicked].text) continue;
    const score = Number(oldWords[clicked - 1]?.text != null && oldWords[clicked - 1].text === newWords[i - 1]?.text) +
      Number(oldWords[clicked + 1]?.text != null && oldWords[clicked + 1].text === newWords[i + 1]?.text);
    if (score > bestScore) {
      result = candidate;
      bestScore = score;
      tied = false;
    } else if (score === bestScore && result.line !== candidate.line) tied = true;
  }
  return tied ? null : result;
}

export function mapSourceLines(previous, current) {
  const before = previous.split(LINE_BREAK);
  const after = current.split(LINE_BREAK);
  const oldInk = printingLines(previous);
  const newInk = printingLines(current);
  const inkKey = line => line.trim().replace(/\s+/g, ' ');
  let uniqueOld, uniqueNew;
  let allNewWords, byWord;
  function contextMatch(line, options) {
    if (!options.word) return null;
    const words = wordSpans(oldInk, line, line + 1);
    const clicked = clickedWord(words, 0, words.length, options);
    if (clicked < 0) return null;
    if (!byWord) {
      allNewWords = wordSpans(newInk, 0, newInk.length);
      byWord = new Map();
      allNewWords.forEach(({ text }, index) => {
        if (!byWord.has(text)) byWord.set(text, []);
        byWord.get(text).push(index);
      });
    }
    let best, score = 0, tied = false;
    for (const index of byWord.get(words[clicked].text) ?? []) {
      let matches = 0;
      for (const direction of [-1, 1]) {
        for (let step = direction; words[clicked + step]?.text === allNewWords[index + step]?.text &&
          words[clicked + step] && Math.abs(step) <= 8; step += direction) matches++;
        const neighbour = normalizeWord(direction === -1 ? options.prev : options.next);
        if (neighbour && allNewWords[index + direction]?.text === neighbour) matches += 20;
      }
      if (matches > score) {
        best = allNewWords[index];
        score = matches;
        tied = false;
      } else if (best && matches === score && best.line !== allNewWords[index].line) tied = true;
    }
    return best && !tied ? { line: best.line + 1, column: best.column } : null;
  }
  const lines = new Int32Array(before.length + 1);
  const used = new Uint8Array(after.length);
  const anchors = [[-1, -1]];
  align(before, after, (i, j) => {
    lines[i + 1] = j + 1;
    used[j] = 1;
    anchors.push([i, j]);
  }, 8_000_000);
  // The suffix is found backwards. Ordered anchors delimit word diffs even
  // when a whole paragraph was moved across one of them.
  anchors.sort((a, b) => a[0] - b[0]);
  anchors.push([before.length, after.length]);
  const added = uniqueUnmatched(after, index => used[index]);
  for (const [text, index] of uniqueUnmatched(before, index => lines[index + 1])) {
    const newIndex = added.get(text);
    if (index >= 0 && newIndex >= 0) lines[index + 1] = newIndex + 1;
  }

  const hunks = new Map();
  function replacement(line) {
    let low = 0, high = anchors.length - 1;
    while (high - low > 1) {
      const middle = (low + high) >>> 1;
      if (anchors[middle][0] < line) low = middle;
      else high = middle;
    }
    if (!hunks.has(low)) {
      const [oldStart, newStart] = anchors[low];
      const [oldEnd, newEnd] = anchors[high];
      const oldWords = wordSpans(oldInk, oldStart + 1, oldEnd);
      const newWords = wordSpans(newInk, newStart + 1, newEnd);
      const matches = new Int32Array(oldWords.length).fill(-1);
      align(oldWords.map(item => item.text), newWords.map(item => item.text),
        (i, j) => { matches[i] = j; }, 2_000_000);
      hunks.set(low, { start: newStart + 2, oldWords, newWords, matches });
    }
    return hunks.get(low);
  }

  function changedLine(line, options) {
    const { oldWords, newWords, matches } = replacement(line);
    const start = oldWords.findIndex(item => item.line === line);
    if (start < 0) return null;
    let end = start;
    while (end < oldWords.length && oldWords[end].line === line) end++;
    const clicked = clickedWord(oldWords, start, end, options);
    const matched = matchedWord(oldWords, newWords, matches, clicked);
    if (matched) return { line: matched.line + 1, column: matched.column };

    const votes = new Map();
    for (let i = start; i < end; i++) {
      if (i === clicked) continue;
      const match = newWords[matches[i]];
      if (match) votes.set(match.line, (votes.get(match.line) ?? 0) + 1);
    }
    const ranked = [...votes].sort((a, b) => b[1] - a[1]);
    const [destination, count] = ranked[0] ?? [];
    if (count && count * 2 > end - start && count > (ranked[1]?.[1] ?? 0)) {
      return { line: destination + 1, column: 1 };
    }
    return null;
  }

  return {
    location(line, options = {}) {
      const oldLine = Math.max(1, Math.min(before.length, Number(line) || 1));
      const at = (destination, column = 1) => {
        const ink = newInk[destination - 1];
        if (!ink?.trim()) return null;
        return { line: destination, column: /\S/.test(ink[column - 1] ?? '') ? column : ink.search(/\S/) + 1 };
      };
      const direct = lines[oldLine];
      const previousInk = inkKey(oldInk[oldLine - 1]);
      if (direct && previousInk && inkKey(newInk[direct - 1]) === previousInk) return at(direct, options.column);
      if (previousInk) {
        uniqueOld ??= uniqueUnmatched(oldInk.map(inkKey), () => false);
        uniqueNew ??= uniqueUnmatched(newInk.map(inkKey), () => false);
        const occurrence = uniqueNew.get(previousInk);
        if (uniqueOld.get(previousInk) === oldLine - 1 && occurrence >= 0) {
          const offset = (options.column ?? 1) - oldInk[oldLine - 1].search(/\S/);
          return at(occurrence + 1, newInk[occurrence].search(/\S/) + offset);
        }
      }
      const changed = contextMatch(oldLine - 1, options) ?? changedLine(oldLine - 1, options);
      if (changed) return at(changed.line, changed.column);
      const { start = oldLine, end = oldLine, currentStart } = options.block ?? {};
      for (let distance = 1; oldLine - distance >= start || oldLine + distance <= end; distance++) {
        for (const candidate of [oldLine - distance, oldLine + distance]) {
          if (candidate < start || candidate > end) continue;
          const confirmed = at(lines[candidate]);
          if (confirmed) return confirmed;
          const surviving = changedLine(candidate - 1, {});
          if (surviving) return at(surviving.line, surviving.column);
        }
      }
      const fallback = Math.min(after.length, currentStart ?? (direct || replacement(start - 1).start));
      for (let distance = 0; fallback - distance >= 1 || fallback + distance <= after.length; distance++) {
        const printable = at(fallback - distance) ?? at(fallback + distance);
        if (printable) return printable;
      }
      return { line: fallback, column: 1 };
    },
  };
}
