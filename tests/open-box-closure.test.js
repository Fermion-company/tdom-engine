// tex64-internal #131: a block whose source closes what it opens can still
// end inside a box or an environment, when an argument took the token that
// closed it (`\include` typed on the line before `\end{figure}` reads `\end`
// as its file). TeX says nothing; every later block was typeset into the box
// that stayed open, and the provisional paper lost everything after the
// figure until the typing went on. Such a block is not closed: the paper
// keeps the last version that was. The evidence is TeX's: the block's own
// last native typeset ended shallower (where it started, or at a lower group
// level) and ran more `\end`s of the environment it now ends inside than this
// run did (open-ends.js). The source text never holds a block (Astra audits
// 2–4); a block that ended inside the same list before is not held (Astra
// audit 5); a hold ends when the exact paper of the source lands without an
// error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { openEndHeld } from '../engine/checkpoint/open-ends.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalLines, provisionalPaper, exactLines, paperDifferences, dumpLines, markerHits } from './helpers/paper-compare.js';

const FILLER = String.raw`\newcount\k
\newcommand\filler[2]{\k=0 \loop\advance\k by 1 #1\the\k\ The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes. \ifnum\k<#2 \repeat}`;
const doc = (body) => `\\documentclass{article}\n\\usepackage{graphicx}\n${FILLER}\n\\begin{document}\n${body}\n\\end{document}\n`;

async function typeInto(t, source, anchor, typed, markers = ['PARA-B', 'ENDMARK']) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-open-end-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  await engine.open(source);
  await drain(engine, 120_000);
  const states = [];
  const look = () => {
    const pages = provisionalLines(engine);
    return { pages: pages.length, ...Object.fromEntries(markers.map((m) => [m, markerHits(pages, m).length])) };
  };
  states.push(look());
  let at = source.indexOf(anchor) + anchor.length;
  for (const ch of typed) {
    await engine.edit(at, at, ch);
    at += ch.length;
    states.push(look());
    await sleep(60);
  }
  await drain(engine, 120_000);
  states.push(look());
  return states;
}

const figure = doc(String.raw`\section{One}
PARA-A \filler{a}{6}

\begin{figure}[htbp]
\centering

\end{figure}

PARA-B \filler{b}{30}

PARA-C \filler{c}{30} ENDMARK`);

test('typing \\includegraphics on the last line of a figure keeps the paper after it', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const states = await typeInto(t, figure, '\\centering\n', '\\includegraphics[width=4cm]{example-image}');
  const lost = states.filter((s) => s.ENDMARK !== 1 || s['PARA-B'] !== 1);
  assert.deepEqual(lost, [], `every state shows the text after the figure: ${JSON.stringify(states)}`);
  assert.deepEqual([...new Set(states.map((s) => s.pages))], [3], 'three pages throughout');
});

test('typing \\include on the last line of a center environment keeps the paper after it', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const source = figure.replace('\\begin{figure}[htbp]\n\\centering\n\n\\end{figure}', '\\begin{center}\nCENTERED\n\n\\end{center}');
  const states = await typeInto(t, source, 'CENTERED\n', '\\include');
  const lost = states.filter((s) => s.ENDMARK !== 1 || s['PARA-B'] !== 1);
  assert.deepEqual(lost, [], JSON.stringify(states));
  assert.equal(new Set(states.map((s) => s.pages)).size, 1, `the page count holds: ${states.map((s) => s.pages).join(' ')}`);
});

// Neighbours that end where they started though their source alone does not
// show it: they are closed and shown as typed.
test('a group or an environment left open on purpose across blocks still shows', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const source = String.raw`\documentclass{article}
\newcommand\bc{\begin{center}}
\newcommand\ec{\end{center}}
\begin{document}
GROUPA \begingroup\small grouped text

GROUPB still grouped\endgroup

\bc
CENTERA centred by a macro

CENTERB still centred
\ec

ENDMARK
\end{document}
`;
  const markers = ['GROUPA', 'GROUPB', 'TYPED', 'CENTERA', 'CENTERB', 'ENDMARK'];
  const states = await typeInto(t, source, 'GROUPB still grouped', ' TYPED', markers);
  const last = states.at(-1);
  assert.deepEqual(markers.map((m) => last[m]), [1, 1, 1, 1, 1, 1], JSON.stringify(states));
});

// (Astra audit 4) `\verb|100%|` and `\begin{verbatim}` on one line: the
// verbatim prints a line-initial `\end{minipage}`
const printedExample = nested('', false, undefined, '',
  'A line containing \\verb|100%| ends the example: \\begin{verbatim}\n\\end{minipage}\n\\end{verbatim}\n');

// A box a macro opens and a later block's macro closes (across a blank line)
// is not an argument that took a closing token: every version of the block
// ends inside it, and none was typeset closing more of it. Such blocks are
// closed and shown, opened as they are here, whatever their source holds.
const opened = [
  ['a minipage and a \\vbox opened and closed by macros', String.raw`\documentclass{article}
\newcommand\bmp{\begin{minipage}{8cm}}
\newcommand\emp{\end{minipage}}
\newcommand\bfr{\par\noindent\setbox0\vbox\bgroup\hsize=8cm }
\newcommand\efr{\egroup\fbox{\box0}\par}
\begin{document}
PARA-A text before. AEND

\noindent\bmp
MINIA first paragraph in the minipage.

MINIB second paragraph in the minipage.
\emp

PARA-B text between. BEND

\bfr
FRAMEA first paragraph in the frame.

FRAMEB second paragraph in the frame.
\efr

PARA-C text after. ENDMARK
\end{document}
`],
  ['an environment used by its commands, and a minipage in a center environment', String.raw`\documentclass{article}
\newenvironment{boxed}{\par\noindent\setbox0\vbox\bgroup\hsize=8cm }{\egroup\fbox{\box0}\par}
\begin{document}
PARA-A text before. AEND

\boxed
FRAMEA first paragraph in the frame.

FRAMEB second paragraph in the frame.
\endboxed

PARA-B text between. BEND

\begin{center}
CENTA line

\begin{minipage}{6cm}
MINIA text

MINIB text
\end{minipage}
\end{center}

PARA-C text after. ENDMARK
\end{document}
`],
  // (Astra audit) a macro opens a minipage holding two side-by-side ones of
  // the source: the source's `\end{minipage}`s close its own two, and the
  // block still ends inside the macro's. It was never typeset closing more
  // of them: nothing is held.
  ['two minipages side by side in a minipage a macro opens', nested('')],
  ['the same, the macro and the first inner minipage on one line', nested('', true)],
  ['the same, with an `\end{minipage}` in a comment of the block', nested('% (\\end{minipage} closes each one)\n')],
  // (Astra audit 2) an `\end{minipage}` the block prints is not one TeX
  // ran: a count that cannot leave out what may be text is not made
  ['the same, with an `\\end{minipage}` printed by \\verb', nested('', false, 'WEST. Use \\verb|\\end{minipage}| here. Observations from the west transect.')],
  ['the same, with an `\\end{minipage}` printed in a verbatim', nested('', false, 'WEST. Example:\n\\begin{verbatim}\n\\end{minipage}\n\\end{verbatim}\nObservations from the west transect.')],
  // (Astra audit 3) an inline literal whose delimiter no list holds: an
  // `\end` that is not the first thing on its line is not counted
  ['the same, with an `\\end{minipage}` printed by \\lstinline*...*', nested('', false, 'WEST shows \\lstinline*\\end{minipage}* here. Observations from the west transect.', '\\usepackage{listings}\n')],
  // (Astra audit 4) a verbatim opened after `\verb|100%|` on its line prints
  // a line-initial `\end{minipage}`; a `\string` at the end of a line makes
  // the next line's `\end` text
  ['the same, with an `\\end{minipage}` printed in a verbatim opened after \\verb|100%|', printedExample],
  ['the same, with an `\\end{minipage}` made text by \\string on the line before', nested('', false, 'WEST. The closing command is \\string\n\\end{minipage}. Observations from the west transect.')],
];

function nested(comment, oneLine = false, west = 'WEST. Observations from the west transect.', packages = '', tail = '') {
  return String.raw`\documentclass{article}
${packages}\newcommand{\startnote}{\noindent\begin{minipage}{\linewidth}}
\newcommand{\stopnote}{\end{minipage}\par}
\begin{document}
PARA-A Introduction to the field guide.

\startnote${oneLine ? '' : '\n'}\begin{minipage}{.45\linewidth}
${comment}${west}
\end{minipage}\hfill
\begin{minipage}{.45\linewidth}
EAST. Observations from the east transect.
\end{minipage}
${tail}
NOTES. Both crews followed the same protocol.
\stopnote

PARA-C End of the field guide. ENDMARK
\end{document}
`;
}

for (const [name, source] of opened) {
  test(`a box opened across blocks shows as LuaLaTeX prints it: ${name}`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-open-box-'));
    try {
      const paper = await provisionalPaper(root, 'open', source);
      const exact = exactLines(path.join(root, 'exact'), source);
      const held = paper.pages.flatMap((p) => p.other.filter((c) => c.op === 'pending-exact').map((c) => `p${p.page}: ${c.src}`));
      assert.deepEqual(held, [], 'no block is held');
      const markers = ['PARA-A', 'PARA-B', 'PARA-C', 'ENDMARK', 'WEST', 'EAST', 'NOTES'].filter((m) => source.includes(m));
      assert.deepEqual(paperDifferences(paper.pages, exact, markers), [], dumpLines(paper.pages));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// (Astra audit 4) typed into the printed example: the block was never
// typeset closing more minipages than it does now, so no version of it is
// held, whatever its source prints. (What is typed into a box that a later
// block closes shows when that block is typeset again, as in v0.1.32.)
test('typing into a block that prints an `\\end` it ends inside keeps every panel', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const markers = ['WEST', 'EAST', 'NOTES', 'ENDMARK'];
  const states = await typeInto(t, printedExample, 'Observations from the west transect', ' TYPED', markers);
  const lost = states.filter((s) => markers.some((m) => s[m] !== 1));
  assert.deepEqual(lost, [], JSON.stringify(states));
});

test('a block is held only against its own last native typeset that ran more `\\end`s', () => {
  const start = { envir: 'document', nest: 0, group: 0 };
  const text = 'A\n\\include\n\\end{figure}';
  const last = { text: 'A\n\n\\end{figure}', start, ends: [['figure', 1]], end: null };
  const galley = (more = {}) => ({ closure: 'native', tdomStart: { ...start }, tdomOpenEnd: { envir: 'figure', ran: 0, group: 1 }, ...more });
  assert.match(openEndHeld(last, galley(), text), /figure: 0 of the 1/);
  // ends where it started, or TeX reported the error itself
  assert.equal(openEndHeld(last, galley({ tdomOpenEnd: undefined }), text), null);
  assert.equal(openEndHeld(last, galley({ closure: 'error' }), text), null);
  // typeset for the first time, or the same text again (a change before it)
  assert.equal(openEndHeld(null, galley(), text), null);
  assert.equal(openEndHeld({ ...last, text }, galley(), text), null);
  // that typeset started elsewhere
  for (const key of ['envir', 'nest', 'group']) {
    assert.equal(openEndHeld({ ...last, start: { ...start, [key]: key === 'envir' ? 'center' : 1 } }, galley(), text), null, key);
  }
  // it ran no more of them than this run did
  assert.equal(openEndHeld({ ...last, ends: [['center', 1]] }, galley(), text), null);
  assert.equal(openEndHeld(last, galley({ tdomOpenEnd: { envir: 'figure', ran: 1, group: 1 } }), text), null);
  // the source no longer has them: a close deleted or commented out on purpose
  assert.equal(openEndHeld(last, galley(), 'A\n\\include\n'), null);
  assert.equal(openEndHeld(last, galley(), 'A\n\\include\n% \\end{figure}'), null);
  assert.match(openEndHeld(last, galley(), 'A\n\\include 50\\%\\end{figure}'), /figure/);
  // (Astra audit 5) it ended inside a list before too: held only when this
  // run ends deeper (an inner list skipped or deleted ends at the same level)
  const list = { text: '\\begin{itemize}\n\\item a\n\\begin{itemize}\\item b\\end{itemize}', start,
    ends: [['itemize', 1]], end: { envir: 'itemize', group: 1 } };
  const inList = (group) => galley({ tdomOpenEnd: { envir: 'itemize', ran: 0, group } });
  const skipped = '\\begin{itemize}\n\\item a\n\\iffalse\\begin{itemize}\\item b\\end{itemize}\\fi';
  assert.equal(openEndHeld(list, inList(1), skipped), null);
  assert.equal(openEndHeld(list, inList(0), skipped), null);
  assert.match(openEndHeld(list, inList(2), skipped), /itemize/);
  // (where it ended is not known: not held)
  assert.equal(openEndHeld({ ...list, end: undefined }, inList(2), skipped), null);
  assert.equal(openEndHeld(list, galley({ tdomOpenEnd: { envir: 'itemize', ran: 0 } }), skipped), null);
  // the exact paper took this text as it is
  assert.equal(openEndHeld(last, galley(), text, text), null);
  assert.match(openEndHeld(last, galley(), text, 'other'), /figure/);
});

/** Opens `source`, makes `edits` ([text to find, its replacement]) one by
 * one, each settled, and returns the provisional paper and the source. */
async function editedPaper(t, source, edits) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-open-end-edit-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  await engine.open(source);
  await drain(engine, 120_000);
  for (const [find, replacement] of edits) {
    const at = engine.getSource().indexOf(find);
    assert.ok(at >= 0, find);
    await engine.edit(at, at + find.length, replacement);
    await drain(engine, 120_000);
  }
  return { engine, root, pages: provisionalLines(engine), source: engine.getSource() };
}

// (Astra audit 5) both versions end inside the outer list; the old one ran
// the `\end{itemize}` of an inner list the new one skips or no longer has.
// It is not an argument that took a close: shown as TeX typesets it.
const checklist = String.raw`\documentclass{article}
\newcommand{\startchecklist}{\begin{itemize}}
\newcommand{\stopchecklist}{\end{itemize}}
\newif\ifshowhints
\begin{document}
Field sampling checklist.

\startchecklist\showhintstrue
\item Prepare the sampling bottle.
\ifshowhints
\begin{itemize}
\item HINT. Rinse the bottle with site water.
\end{itemize}
\else
\item RECORD. Write down the sample number.
\fi

\item NOTES. Record the collection time.
\stopchecklist

SUMMARY. Sign and date the form.
\end{document}
`;
const workshop = String.raw`\documentclass{article}
\newcommand{\startchecklist}{\begin{itemize}}
\newcommand{\stopchecklist}{\end{itemize}}
\usepackage{comment}
\begin{document}
LaTeX workshop checklist.

\startchecklist
\item Enter the list items. Use \verb|\end{itemize}| to close the list.
\begin{itemize}
\item HINT. Indent nested items in your source.
\end{itemize}


\item NOTES. Save a copy of the source file.
\stopchecklist

SUMMARY. Compare your output with the example.
\end{document}
`;
const sublistInner = '\\begin{itemize}\n\\item HINT. Rinse the bottle with site water.\n\\end{itemize}\n';
const sublist = String.raw`\documentclass{article}
\newcommand{\startchecklist}{\begin{itemize}}
\newcommand{\stopchecklist}{\end{itemize}}
\usepackage{comment}
\begin{document}
Field sampling checklist.

\startchecklist
\item Prepare the sampling bottle.
${sublistInner}

\item NOTES. Record the collection time.
\stopchecklist

SUMMARY. Sign and date the form.
\end{document}
`;
const listEdits = [
  ['a conditional that now skips an inner list', checklist, [['\\showhintstrue', '\\showhintsfalse']], ['HINT', 'RECORD', 'NOTES', 'SUMMARY']],
  ['an inner list deleted', workshop, [['\\begin{itemize}\n\\item HINT. Indent nested items in your source.\n\\end{itemize}',
    '\\item CHECK. Compile the document twice.']], ['HINT', 'CHECK', 'NOTES', 'SUMMARY']],
  ['an inner list put in a comment environment', sublist, [[sublistInner, `\\begin{comment}\n${sublistInner}\\end{comment}\n`]],
    ['HINT', 'NOTES', 'SUMMARY']],
];
for (const [name, source, edits, markers] of listEdits) {
  test(`a block that ended inside the same list before shows as LuaLaTeX prints it: ${name}`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const { root, pages, source: edited } = await editedPaper(t, source, edits);
    const exact = exactLines(path.join(root, 'exact'), edited);
    assert.deepEqual(paperDifferences(pages, exact, markers), [], dumpLines(pages));
  });
}

// A hold ends when the exact paper of its source lands without an error: a
// block whose inner list's close is skipped on purpose, closed by the next
// block, is shown as TeX typesets it from then on. It stayed held as long as
// its text, also after the exact paper showed it otherwise.
test('a held block is shown as TeX typesets it once the exact paper of its source has landed', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const source = String.raw`\documentclass{article}
\newcommand\bc{\begin{center}}
\newcommand\ec{\end{center}}
\newcommand\ei{\csname end\endcsname{itemize}}
\begin{document}
PARA-A text before.

\bc
CENTA first line
\begin{itemize}
\item ITEMA
\end{itemize}

CENTB second paragraph
\ec

ENDMARK
\end{document}
`;
  const { engine, root } = await editedPaper(t, source, [
    ['\\ec\n', '\\item ITEMB\n\\ei\n\\ec\n'],
    ['\\end{itemize}\n', '\\iffalse\\end{itemize}\\fi\n'],
  ]);
  // (shown as its last good typeset, as after a TeX error: typeset-dispatch.js)
  const held = () => {
    const block = engine.blocks.find((b) => b.text.includes('ITEMA'));
    return !!block?.galley?.tdomDeferred && block.closure?.reason === 'native-error';
  };
  assert.ok(held(), 'the block that now ends inside the inner list is held');
  delete engine.canonical.schedule;
  engine.canonical.schedule(engine.getSource(), engine.srcRev);
  const until = Date.now() + 300_000;
  while (Date.now() < until && !(engine.canonical.info()?.rev === engine.srcRev && !engine.canonical.info()?.error)) await sleep(200);
  assert.equal(engine.canonical.info()?.rev, engine.srcRev, 'the exact paper of the source landed');
  await sleep(200);
  await drain(engine, 120_000);
  assert.ok(!held(), 'no longer held');
  const exact = exactLines(path.join(root, 'exact'), engine.getSource());
  const pages = provisionalLines(engine);
  assert.deepEqual(paperDifferences(pages, exact, ['PARA-A', 'CENTA', 'ITEMA', 'CENTB', 'ITEMB', 'ENDMARK']), [], dumpLines(pages));
});
