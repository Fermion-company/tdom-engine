// The names whose value is part of a block's exit state (def-watch.js,
// tex64-internal #151): which names a preamble makes watched, when two
// digests of them differ, and when removed blocks left something behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanDefNames, scanDefWatch, sameDefNames, namesRe, namedIn, defsMoved, removalLeavesState, withStateDefs } from '../engine/checkpoint/def-watch.js';
import { planPreamblePatch } from '../engine/checkpoint/preamble-patch.js';

test('the names a definition assigns when it runs are watched', () => {
  const preamble = String.raw`\documentclass{article}
\usepackage{etoolbox}
\newcommand{\attachment}{None}
\newcommand{\includeplot}{\gdef\attachment{Hourly plot}}
% \newcommand{\commented}{\gdef\hidden{x}}
\newlength{\gap}
\newcommand{\wider}{\addtolength{\gap}{2pt}\global\advance\tally by 1 \let\last=\relax}
\newcommand{\collect}[1]{\gappto\collected{#1 }\csgdef{seen}{yes}\expandafter\gdef\csname flag.one\endcsname{1}}
\makeatletter
\def\setowner#1{\gdef\@owner{#1}\expandafter\gdef\csname owner@#1\endcsname{}}
\makeatother
\ExplSyntaxOn
\NewDocumentCommand{\remember}{m}{\tl_gset:Nn \g_my_tl {#1} \int_gincr:N \g_my_int \seq_gput_right:cn {g_my_seq} {#1}}
\ExplSyntaxOff
`;
  assert.deepEqual(scanDefWatch(preamble), ['@owner', 'attachment', 'collected', 'flag.one', 'g_my_int', 'g_my_seq',
    'g_my_tl', 'gap', 'last', 'seen', 'tally']);
});

test('a name the preamble only declares at its top level is not watched', () => {
  assert.deepEqual(scanDefWatch(String.raw`\newcommand{\attachment}{None}
\def\toplevel{only declared}
\renewcommand{\thesection}{\Roman{section}}
\setlength{\parindent}{0pt}
\let\oldsection\section
`), []);
});

test('every conditional the document declares is watched', () => {
  assert.deepEqual(scanDefWatch(String.raw`\newif\ifdraftmode
\newbool{final}
\providetoggle{answers}
\ExplSyntaxOn \bool_new:N \g_my_bool \ExplSyntaxOff
\newcommand{\inner}{\newif\ifnested}
`), ['etb@tgl@answers', 'g_my_bool', 'ifdraftmode', 'iffinal', 'ifnested']);
});

test('scratch names and what is no target are left out', () => {
  assert.deepEqual(scanDefWatch(String.raw`\makeatletter
\newcommand{\work}[1]{\def\@tempa{#1}\def\next{x}\let\tmp=\relax\edef\reserved@a{#1}\global\let\kept\@tempa}
\newcommand{\escaped}{\{\gdef\inside{1}\}}
\makeatother
`), ['inside', 'kept']);
});

test('two digests differ only when they are of the same list of names', () => {
  assert.equal(defsMoved('ab12:x', 'ab12:y'), true);
  assert.equal(defsMoved('ab12:x', 'ab12:x'), false);
  assert.equal(defsMoved('ab12:x', 'cd34:y'), false);
  assert.equal(defsMoved(null, 'ab12:x'), false);
  assert.equal(defsMoved('ab12:x', undefined), false);
});

test('removed blocks left something behind: a definition of their own, or a watched name they changed', () => {
  const defRe = /\\(def|renewcommand)\b/;
  const block = (text, defSig = null) => ({ text, defSig });
  const gone = { at: 1, oldFrom: 1, oldTo: 2 };
  // nothing watched, plain text
  assert.equal(removalLeavesState([block('a'), block('b'), block('c')], gone, defRe, false), false);
  // a definition in the removed text, but not in a comment
  assert.equal(removalLeavesState([block('a'), block('\\renewcommand{\\x}{y}'), block('c')], gone, defRe, false), true);
  assert.equal(removalLeavesState([block('a'), block('b % \\def\\x{y}'), block('c')], gone, defRe, false), false);
  // the watched names as they were before the removed blocks
  assert.equal(removalLeavesState([block('a', 'w:1'), block('b', 'w:1'), block('c', 'w:1')], gone, defRe, true), false);
  assert.equal(removalLeavesState([block('a', 'w:1'), block('b', 'w:2'), block('c', 'w:2')], gone, defRe, true), true);
  // several removed: the last one's exit against the exit before the first
  assert.equal(removalLeavesState([block('a', 'w:1'), block('b', 'w:2'), block('c', 'w:1'), block('d', 'w:1')],
    { at: 1, oldFrom: 1, oldTo: 3 }, defRe, true), false);
  // a side without a digest while names are watched: not known to be the same
  assert.equal(removalLeavesState([block('a', 'w:1'), block('b'), block('c')], gone, defRe, true), true);
  assert.equal(removalLeavesState([block('a'), block('b'), block('c')], gone, defRe, true), true);
  // the first blocks of the document: the root's own state has no digest
  assert.equal(removalLeavesState([block('a', 'w:1'), block('b', 'w:1')], { at: 0, oldFrom: 0, oldTo: 1 }, defRe, true), true);
  assert.equal(removalLeavesState([block('a'), block('b')], { at: 0, oldFrom: 0, oldTo: 1 }, defRe, false), false);
});

test('a block whose text did not run in the chain reports what the @state job after it holds', () => {
  // (the galley it keeps on screen was typeset with other values)
  assert.equal(withStateDefs({ items: [], defs: 'w:held' }, { defs: 'w:entry' }).defs, 'w:entry');
  assert.equal('defs' in withStateDefs({ items: [], defs: 'w:held' }, { items: [] }), false);
  assert.equal('defs' in withStateDefs({ items: [] }, null), false);
});

test('a register set for good by its own name is watched', () => {
  assert.deepEqual(scanDefWatch(String.raw`\newcount\tally
\newcommand{\one}{\global\tally=1\relax}
\newcommand{\two}{\global\let\kept=\relax \global\advance\tally by 1 }
\newcommand{\local}{\scratchcount=3 }
`), ['kept', 'tally']);
});

test('a preamble edit that changes what is watched, or declares a watched name anew, reboots', () => {
  const boot = String.raw`\newcommand{\attachment}{None}
\newcommand{\includeplot}{\gdef\attachment{Hourly plot}}
\newcommand{\office}{Survey office}
`;
  const plan = (preamble) => planPreamblePatch({ bootPreamble: boot, prevPreamble: boot, preamble, defNames: scanDefNames(boot) });
  // another value assigned to the same name: the declaration is re-run in front of its jobs
  assert.equal(plan(boot.replace('Hourly plot', 'Daily plot')).ok, true);
  assert.equal(plan(boot.replace('Survey office', 'Regional office')).ok, true);
  // another name assigned
  assert.deepEqual(plan(boot.replace('\\gdef\\attachment{Hourly plot}', '\\gdef\\enclosure{Hourly plot}')),
    { ok: false, reason: 'watched-names-changed' });
  // the declared value of a name a definition assigns
  assert.deepEqual(plan(boot.replace('{None}', '{Nothing}')), { ok: false, reason: 'assigned-by-a-definition' });
});

test('an environment whose end command a definition assigns is not re-declared in front of a job', () => {
  const boot = String.raw`\newenvironment{carrier}{open}{A}
\newcommand{\installcleanup}{\gdef\endcarrier{B}}
\newenvironment{plain}{open}{A}
`;
  const plan = (preamble) => planPreamblePatch({ bootPreamble: boot, prevPreamble: boot, preamble, defNames: scanDefNames(boot) });
  assert.deepEqual(scanDefWatch(boot), ['endcarrier']);
  assert.deepEqual(plan(boot.replace('{carrier}{open}{A}', '{carrier}{open}{C}')), { ok: false, reason: 'assigned-by-a-definition' });
  assert.equal(plan(boot.replace('{plain}{open}{A}', '{plain}{open}{C}')).ok, true);
});

test('a work name of one definition is told apart from a name another block reads', () => {
  const names = (preamble) => scanDefNames(preamble);
  const work = (preamble) => { const { scratch, own } = names(preamble); return { scratch, own }; };
  // set before it is read, every time, and named nowhere else
  assert.deepEqual(names(String.raw`\newcommand{\formatline}[1]{\def\workbuffer{#1}\textbf{\workbuffer}}`),
    { watch: [], scratch: ['workbuffer'], own: [] });
  assert.deepEqual(work(String.raw`\newcommand{\pair}[2]{\def\first{#1}\def\second{#2}\first--\second}`),
    { scratch: ['first', 'second'], own: [] });
  assert.deepEqual(work(String.raw`\newcommand{\expand}[1]{\edef\held{#1}\held}`), { scratch: ['held'], own: [] });
  // declared as a new name by the preamble: its own
  assert.deepEqual(names(String.raw`\newcommand{\currenttitle}{}
\newcommand{\mysection}[1]{\renewcommand{\currenttitle}{#1}\section{\currenttitle}}`),
    { watch: [], scratch: [], own: ['currenttitle'] });
  assert.deepEqual(work(String.raw`\newlength{\gap}\newcommand{\spaced}[1]{\setlength{\gap}{#1}\vspace{\gap}}`),
    { scratch: [], own: ['gap'] });
  // a name of the format looks the same here: the daemon tells (tdom_boot)
  assert.deepEqual(work(String.raw`\newcommand{\tight}{\setlength{\parindent}{0pt}\hspace*{\parindent}}`),
    { scratch: ['parindent'], own: [] });
  // not work names: every one of these is read as an earlier run left it
  for (const preamble of [
    String.raw`\newcommand{\includeplot}{\gdef\attachment{Hourly plot}}`, // never read here
    String.raw`\newcommand{\seta}[1]{\def\held{#1}\held}\newcommand{\geta}{\held}`, // read by another definition
    String.raw`\newcommand{\setup}{\def\held{x}\def\shown{\held}}`, // kept in a text another name holds
    String.raw`\newcommand{\keep}[1]{\def\held{#1}\csgdef{saved}{\held}}`,
    String.raw`\newcommand{\maybe}[1]{\ifdraft\def\held{#1}\fi\held}`, // not set every time
    String.raw`\newcommand{\later}[1]{\def\held{#1}\AtEndDocument{\held}}`, // read after the definition returned
    String.raw`\newcommand{\collect}[1]{\appto\held{#1}\held}`, // adds to what it held
    String.raw`\newcommand{\grow}[1]{\edef\held{\held #1}\held}`,
    String.raw`\newcommand{\same}{\let\held=\held \held}`,
    String.raw`\newlength{\gap}\newcommand{\twice}{\setlength{\gap}{2\gap}\hspace{\gap}}`,
    String.raw`\newlength{\gap}\newcommand{\wider}{\addtolength{\gap}{2pt}\hspace{\gap}}`,
    String.raw`\newcommand{\once}[1]{\providecommand{\held}{#1}\held}`,
    String.raw`\newcommand{\outer}{\newcommand{\inner}[1]{\def\held{##1}\held}}`, // not directly in the definition
    String.raw`\newcommand{\byname}[1]{\def\held{#1}\csname held\endcsname}`,
    String.raw`\renewcommand{\currenttitle}{}\newcommand{\mysection}[1]{\renewcommand{\currenttitle}{#1}\currenttitle}`,
    String.raw`\newcommand{\currenttitle}{}\let\saved\currenttitle
\newcommand{\mysection}[1]{\renewcommand{\currenttitle}{#1}\currenttitle}`,
  ]) {
    assert.deepEqual(work(preamble), { scratch: [], own: [] }, preamble);
    assert.ok(names(preamble).watch.length > 0, preamble);
  }
});

test('a work name the body names is found, as a control word', () => {
  assert.equal(namesRe([]), null);
  const re = namesRe(['held', 'workbuffer']);
  assert.equal(re.test('Buffer: \\workbuffer.'), true);
  assert.equal(re.test('\\workbuffers and the workbuffer and \\withheld'), false);
  assert.deepEqual([...namedIn(['held', 'workbuffer'], ['plain text', 'so far: \\held{}'])], ['held']);
});

test('a preamble edit that makes a work name another reader reboots', () => {
  const boot = String.raw`\newcommand{\formatline}[1]{\def\workbuffer{#1}\textbf{\workbuffer}}
\newcommand{\office}{Survey office}
`;
  const plan = (preamble) => planPreamblePatch({ bootPreamble: boot, prevPreamble: boot, preamble, defNames: scanDefNames(boot) });
  assert.equal(plan(boot.replace('Survey office', 'Regional office')).ok, true);
  // the same names, one of them now read where another block's value shows
  const read = boot.replace('{Survey office}', '{Survey office \\workbuffer}');
  assert.deepEqual(scanDefWatch(read), scanDefWatch(boot));
  assert.equal(sameDefNames(scanDefNames(read), scanDefNames(boot)), false);
  assert.deepEqual(plan(read), { ok: false, reason: 'watched-names-changed' });
});
