// tex64-internal #131 (as in ca21f57): a block whose argument took the token
// that closed its box or environment (`\include` typed on the line before
// `\end{figure}` reads `\end` as its file) is shown as TeX typesets it, with
// every later block inside the box. (The letters typed after it, which fail:
// tests/name-run.test.js.) The hold that kept the last version of such a
// block was taken out (Astra audits 2–7). These are the documents of those
// audits that must show as LuaLaTeX prints them: a box
// or an environment that blocks open and close on purpose, and blocks that
// end inside a list at a different depth than before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalLines, provisionalPaper, exactLines, paperDifferences, dumpLines, markerHits } from './helpers/paper-compare.js';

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

// Neighbours that end where they started though their source alone does not
// show it: shown as typed.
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

// A box a macro opens and a later block's macro closes (across a blank line):
// every version of the block ends inside it. Shown as LuaLaTeX prints it,
// whatever `\end`s the block's source prints.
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
  // block still ends inside the macro's.
  ['two minipages side by side in a minipage a macro opens', nested('')],
  ['the same, the macro and the first inner minipage on one line', nested('', true)],
  ['the same, with an `\end{minipage}` in a comment of the block', nested('% (\\end{minipage} closes each one)\n')],
  // (Astra audit 2) an `\end{minipage}` the block prints is not one TeX ran
  ['the same, with an `\\end{minipage}` printed by \\verb', nested('', false, 'WEST. Use \\verb|\\end{minipage}| here. Observations from the west transect.')],
  ['the same, with an `\\end{minipage}` printed in a verbatim', nested('', false, 'WEST. Example:\n\\begin{verbatim}\n\\end{minipage}\n\\end{verbatim}\nObservations from the west transect.')],
  // (Astra audit 3) an inline literal whose delimiter no list holds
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

// (Astra audit 4) typed into the printed example: every panel stays, whatever
// the block's source prints. (What is typed into a box that a later block
// closes shows when that block is typeset again, as in v0.1.32.)
test('typing into a block that prints an `\\end` it ends inside keeps every panel', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const markers = ['WEST', 'EAST', 'NOTES', 'ENDMARK'];
  const states = await typeInto(t, printedExample, 'Observations from the west transect', ' TYPED', markers);
  const lost = states.filter((s) => markers.some((m) => s[m] !== 1));
  assert.deepEqual(lost, [], JSON.stringify(states));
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

// (Astra audit 6) a block that started in an outer itemize and ended in an
// inner one (2) now ends in an enumerate at the same level, or one that ended
// at 3 now ends at 2: shown as TeX typesets it at the keystroke (a hold kept
// "NOTE the colour of the rinse water" where LuaLaTeX prints "RECORD the
// second rinse in the log").
const numberedNotes = (inspect) => String.raw`\documentclass{article}
\newif\ifnumbernotes
\newcommand\startchecklist{\begin{itemize}}
\newcommand\stopchecklist{\end{itemize}}
\newcommand\numberedsteps{\begin{enumerate}}
\newcommand\finishsteps{\end{enumerate}}
\begin{document}
Field sampling protocol.

\startchecklist
\item Bottle preparation.

\numbernotesfalse
\begin{enumerate}
\item Rinse the bottle twice.
\ifnumbernotes
\item RECORD the second rinse in the log.
\else
\end{enumerate}
\item Optional observations.
\startchecklist
${inspect ? '\\item Inspect the rinse water.\n\\startchecklist\n' : ''}\item NOTE the colour of the rinse water.
\fi

\item Check the cap before storage.
\ifnumbernotes\finishsteps\else\stopchecklist${inspect ? '\\stopchecklist' : ''}\fi
\stopchecklist

SUMMARY. Sign the chain of custody.
\end{document}
`;
for (const [name, source] of [['2 → 2', numberedNotes(false)], ['3 → 2', numberedNotes(true)]]) {
  test(`a block that ends no deeper than its last typeset shows as LuaLaTeX prints it: ${name}`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const { root, pages, source: edited } = await editedPaper(t, source, [['\\numbernotesfalse', '\\numbernotestrue']]);
    const exact = exactLines(path.join(root, 'exact'), edited);
    assert.deepEqual(paperDifferences(pages, exact, ['RECORD', 'NOTE', 'Optional', 'Inspect', 'Checkthecap', 'SUMMARY']), [], dumpLines(pages));
  });
}
