// The names whose value is part of a block's exit state (def-watch.js,
// tex64-internal #151): which names a preamble makes watched, when two
// digests of them differ, and when removed blocks left something behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanDefNames, scanDefWatch, sameDefNames, workNameTest, namedIn, stripTexComments, defsMoved, removalLeavesState, withStateDefs } from '../engine/checkpoint/def-watch.js';
import { planPreamblePatch } from '../engine/checkpoint/preamble-patch.js';
import { blockInputs, expandIncludes } from '../engine/checkpoint/include-expander.js';
import { segmentBody } from '../engine/segmenter.js';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
  assert.deepEqual(scanDefNames(preamble).watch, ['@owner', 'attachment', 'collected', 'flag.one', 'g_my_int', 'g_my_seq',
    'g_my_tl', 'gap', 'last', 'seen', 'tally']);
  // (scanDefWatch: these and the work names, of which this preamble has none)
  assert.deepEqual(scanDefWatch(preamble), scanDefNames(preamble).watch);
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
  const names = (preamble) => { const { watch, scratch, own } = scanDefNames(preamble); return { watch, scratch, own }; };
  // set before it is read, every time, and named nowhere else
  assert.deepEqual(names(String.raw`\newcommand{\formatline}[1]{\def\workbuffer{#1}\textbf{\workbuffer}}`),
    { watch: [], scratch: ['workbuffer'], own: [] });
  assert.deepEqual(names(String.raw`\newcommand{\pair}[2]{\def\first{#1}\def\second{#2}\first--\second}`),
    { watch: [], scratch: ['first', 'second'], own: [] });
  assert.deepEqual(names(String.raw`\newcommand{\expand}[1]{\edef\held{#1}\held}`), { watch: [], scratch: ['held'], own: [] });
  assert.deepEqual(names(String.raw`\newcommand{\centred}[1]{\def\held{#1}\begin{center}\held\end{center}}`),
    { watch: [], scratch: ['held'], own: [] });
  // declared as a new name by the preamble: its own
  assert.deepEqual(names(String.raw`\newcommand{\currenttitle}{}
\newcommand{\mysection}[1]{\renewcommand{\currenttitle}{#1}\section{\currenttitle}}`),
    { watch: [], scratch: [], own: ['currenttitle'] });
  assert.deepEqual(names(String.raw`\newcommand\currenttitle{}
\newcommand{\mysection}[1]{\renewcommand{\currenttitle}[1][x]{#1}\currenttitle}`),
    { watch: [], scratch: [], own: ['currenttitle'] });
  assert.deepEqual(names(String.raw`\newlength{\gap}
\newcommand{\spaced}[1]{\setlength{\gap}{#1}\vspace{\gap}}`), { watch: [], scratch: [], own: ['gap'] });
  // a name of the format looks the same here: the daemon tells (tdom_boot)
  assert.deepEqual(names(String.raw`\newcommand{\tight}{\setlength{\parindent}{0pt}\hspace*{\parindent}}`),
    { watch: [], scratch: ['parindent'], own: [] });
});

test('a name read as an earlier run left it is no work name', () => {
  // [the name that has to stay watched, the preamble]
  for (const [name, preamble] of [
    ['attachment', String.raw`\newcommand{\includeplot}{\gdef\attachment{Hourly plot}}`], // never read here
    ['held', String.raw`\newcommand{\seta}[1]{\def\held{#1}\held}\newcommand{\geta}{\held}`], // read by another definition
    ['held', String.raw`\newcommand{\setup}{\def\held{x}\def\shown{\held}}`], // kept in a text another name holds
    ['held', String.raw`\newcommand{\keep}[1]{\def\held{#1}\csgdef{saved}{\held}}`],
    ['held', String.raw`\newcommand{\recordvalue}[1]{\gdef\held{#1}\gdef\relay##1{##1\held}\setbox0=\hbox{\relay{}}}`],
    ['held', String.raw`\newcommand{\report}{}
\newcommand{\recordvalue}[1]{\gdef\held{#1}\renewcommand{\report}[1][{Default}]{##1: \held}}`], // after an optional default
    ['held', String.raw`\newcommand{\report}{}
\newcommand{\recordvalue}[1]{\gdef\held{#1}\renewcommand{\report}[1][\held]{##1}}`], // as an optional default
    ['held', String.raw`\newtoks\recordtokens
\newcommand{\recordvalue}[1]{\gdef\held{#1}\global\recordtokens={\held}}`], // kept in a token list
    ['held', String.raw`\newcommand{\maybe}[1]{\ifdraft\def\held{#1}\fi\held}`], // not set every time
    ['held', String.raw`\newcommand{\recordvalue}[2]{Read: \held. \gdef\held{#2}\held}`], // read before it is set
    ['held', String.raw`\newcommand{\held}{Seed}
\newenvironment{recordvalue}[2]{\begingroup\def\held{Local}\endgroup
  \ifnum#1=0\relax Read: \held.\else\gdef\held{#2}\fi}{}`], // set in a group that ends before the read
    ['held', String.raw`\newcommand{\recordvalue}[1]{\def\held{#1}\endgroup\held}`], // the group around the call ends
    ['held', String.raw`\newcommand{\recordkeys}[3]{#1=\global\let\held#3,#2=\held}`], // a key list: not run as one
    ['held', String.raw`\newcommand{\later}[1]{\def\held{#1}\AtEndDocument{\held}}`], // read after the definition returned
    ['held', String.raw`\newcommand{\collect}[1]{\appto\held{#1}\held}`], // adds to what it held
    ['held', String.raw`\newcommand{\grow}[1]{\edef\held{\held #1}\held}`],
    ['held', String.raw`\newcommand{\recordvalue}[2]{\edef\held\{{\ifdefined\held\held\{\fi#2}\ifnum#1=0 \held\{.\fi}`],
    ['held', String.raw`\newcommand{\same}{\let\held=\held \held}`],
    ['gap', String.raw`\newlength{\gap}
\newcommand{\twice}{\setlength{\gap}{2\gap}\hspace{\gap}}`],
    ['gap', String.raw`\newlength{\gap}
\newcommand{\wider}{\addtolength{\gap}{2pt}\hspace{\gap}}`],
    ['held', String.raw`\newcommand{\once}[1]{\providecommand{\held}{#1}\held}`],
    ['held', String.raw`\newcommand{\outer}{\newcommand{\inner}[1]{\def\held{##1}\held}}`], // not directly in the definition
    ['held', String.raw`\newcommand{\byname}[1]{\def\held{#1}\csname held\endcsname}`],
    ['held', String.raw`\newcommand{\recordvalue}[1]{\gdef\held{#1}\setbox0=\hbox{\held}}
\newcommand{\report}{Read: \held@.}`], // \held and a character, where @ is no letter
    ['held', String.raw`\newcommand{\held}{Seed}
\newcommand{\recordvalue}[2]{Line\\% \gdef\held{Never executed}
  \ifnum#1=0\relax Read: \held.\else\gdef\held{#2}\fi}`], // a comment after a line break
    ['currenttitle', String.raw`\renewcommand{\currenttitle}{}
\newcommand{\mysection}[1]{\renewcommand{\currenttitle}{#1}\currenttitle}`], // someone else's name
    ['currenttitle', String.raw`\newcommand{\currenttitle}{}\let\saved\currenttitle
\newcommand{\mysection}[1]{\renewcommand{\currenttitle}{#1}\currenttitle}`],
    ['held', String.raw`\newcommand{\held}{Seed}
\newcommand{\capture}[2]{\gdef\report{#2}}
\capture\newcommand\held
\newcommand{\recordvalue}[1]{\gdef\held{#1}\setbox0=\hbox{\held}}`], // \newcommand handed to another command
    ['held', String.raw`\newcommand{\held}{Alpha}
\newcommand{\recordvalue}{\glet\held=\replacement}`],
  ]) {
    const found = scanDefNames(preamble);
    assert.ok(found.watch.includes(name), `${name} is watched: ${preamble}`);
    assert.ok(!found.scratch.includes(name) && !found.own.includes(name), preamble);
  }
});

test('a name where _ and : are letters is watched under both readings', () => {
  assert.deepEqual(scanDefNames(String.raw`\ExplSyntaxOn
\newcommand{\recordvalue}[1]{\gdef\g_record_tl{#1}\setbox0=\hbox{\g_record_tl}}
\ExplSyntaxOff`).watch, ['g', 'g_record_tl']);
});

test('an environment a definition defines again, a chardef and a font are assignments', () => {
  assert.deepEqual(scanDefNames(String.raw`\newcommand{\restyle}{\renewenvironment{notice}{\itshape}{}\chardef\level=2 \font\small=cmr8 }`).watch,
    ['endnotice', 'level', 'notice', 'small']);
});

test('comments are read as TeX reads them', () => {
  assert.equal(stripTexComments('a % b\nc \\% d % e\nf\\\\% g\nh'), 'a \nc \\% d \nf\\\\\nh');
});

test('a text of the body that may read a work name is found', () => {
  assert.equal(workNameTest([]), null);
  const test = workNameTest(['held', 'workbuffer']);
  assert.equal(test('Buffer: \\workbuffer.'), true);
  assert.equal(test('so far: \\held@ and on'), true, '\\held and a character');
  assert.equal(test('\\workbuffers, the workbuffer and \\withheld'), false);
  assert.equal(test('written % \\held\nplainly'), false, 'a comment names nothing');
  // a name built from text
  assert.equal(test('\\csname held\\endcsname'), true);
  assert.equal(test('\\getfield{held}'), false);
  assert.equal(workNameTest(['held'], true)('\\getfield{held}'), true, 'the preamble builds names from parameters');
  // a text about \input reads no file; the command with a name that is not to be had may
  for (const text of ['The primitive \\verb|\\input| reads', '\\Code!\\input! and \\Code+\\include+']) assert.equal(test(text), false, text);
  for (const text of ['\\input|"ls"', '\\input chapter', '|\\input{chapter}|', '\\verb|\\held|']) assert.equal(test(text), true, text);
  // a file whose text is not in the block
  assert.equal(test('Read: {\\input{read.tex}}'), true);
  assert.deepEqual([...namedIn(['held', 'workbuffer'], ['plain text', 'so far: \\held{}'])], ['held']);
  assert.deepEqual([...namedIn(['held', 'workbuffer'], ['{\\input{read}}'])], ['held', 'workbuffer']);
  // ... unless it can be read: then it names what it says, and what the files it reads say
  const files = { plain: 'text', labels: '\\csname r@#1\\endcsname', deep: '\\input{nested}', nested: '\\held', loop: '\\input{loop}', gone: '\\input{missing}' };
  const read = (name) => name in files ? { path: name, text: files[name], read } : null;
  assert.equal(test('{\\input{plain}\\input{labels}\\input{loop}}', read), false);
  assert.equal(test('{\\input{plain}\\input{deep}}', read), true, 'two files down');
  assert.equal(test('{\\input{gone}}', read), true);
  assert.equal(test('\\verb|\\input| and \\input{plain}', read), false, 'the first is a text about it');
  assert.equal(test('\\input plain and \\input{plain}', read), true, 'no name to look up');
  assert.equal(test('\\InputIfFileExists{plain}{}{}', read), true);
  assert.deepEqual([...namedIn(['held', 'workbuffer'], ['{\\input{deep}}', 'x'], false, [read])], ['held']);
  assert.equal(scanDefNames(String.raw`\newcommand{\getfield}[1]{\csname field@#1\endcsname}`).dynamic, true);
  assert.equal(scanDefNames(String.raw`\newcommand{\getfield}{\csname field\endcsname}`).dynamic, false);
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

test('a chapter whose block reads a file of labels or a figure does not name the work names', () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tdom-block-inputs-')));
  try {
    for (const folder of ['tex', 'figures', 'overlay/figures']) mkdirSync(path.join(dir, folder), { recursive: true });
    const put = (name, text) => writeFileSync(path.join(dir, name), text);
    put('labels.tex', '\\newlabel{sec:one}{{1}{1}}\n');
    put('figures/one.tex', '\\input{shared}\n');
    put('figures/shared.tex', 'a figure\n');
    put('tex/two.tex', `\\documentclass[../all]{subfiles}\n\\begin{document}\n\\begingroup\\input{${dir}/labels.tex}\\endgroup\n\n` +
      'Text.\n\n\\begin{center}\\input{\\subfix{../figures/one}}\\end{center}\n\\end{document}\n');
    const where = { docDir: dir, sourceDir: dir, workDir: dir, overlayDir: path.join(dir, 'overlay') };
    const blocks = () => expandIncludes(segmentBody('\\subfile{tex/two}\n'), 0, { ...where, source: '\\subfile{tex/two}\n', file: path.join(dir, 'all.tex'),
      includes: new Map(), resources: new Map(), diagnostics: [], watchInclude() {} });
    const test = workNameTest(['held'], true);
    const hit = (list) => list.map((block) => test(block.text, blockInputs(block, where)));
    const first = blocks();
    assert.deepEqual(hit(first), first.map(() => false));
    assert.equal(first.filter((block) => test(block.text)).length, 2, 'both would count without being read');
    // the figure is in the block's hash: a change makes the block dirty, and it is asked again
    put('overlay/figures/shared.tex', '\\held\n');
    const then = blocks();
    assert.deepEqual(then.map((block, i) => block.hash !== first[i].hash), hit(then));
    assert.equal(hit(then).filter(Boolean).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
