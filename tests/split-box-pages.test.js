// A box that breaks across pages (breakable tcolorbox, longtable) is split
// by its isolated compile (iso-result.js splitMode). The rules each group of
// cases below pins are written above it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalPaper, provisionalLines, exactLines, paperDifferences, dumpLines, markerHits } from './helpers/paper-compare.js';

const FILLER = String.raw`\newcount\k
\newcommand\filler[2]{\k=0 \loop\advance\k by 1 #1\the\k\ The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes. \ifnum\k<#2 \repeat}`;
const doc = (preamble, body) => `\\documentclass{article}\n${preamble}\n${FILLER}\n\\begin{document}\n${body}\n\\end{document}\n`;
const rows = (n) => Array.from({ length: n }, (_, i) => `CELLR${i + 1}X & value ${i + 1}\\\\`).join('\n');
const tcb = String.raw`\usepackage[most]{tcolorbox}`;
const figure = (name, h = '3cm') => String.raw`\begin{figure}[t]
\centering
\rule{5cm}{${h}}
\caption{${name}}
\end{figure}`;

/** The parts of a box drawn as pictures (chunk commands) that reach below
 * the foot of the text area. */
function overflowing(paper) {
  const out = [];
  for (const p of paper.pages) {
    for (const c of p.other) {
      if (c.op === 'chunk' && c.y + c.h > paper.textBottom + 0.75) out.push(`p${p.page}: ${c.src} ${c.y}+${c.h} > ${paper.textBottom}`);
    }
  }
  return out;
}

// tex64-internal #129: on a page whose top a float takes, the part of the
// box that continues there is split for the room the float leaves
// (pagebuilder.js continuationRooms, tex-templates.js rooms): it never runs
// past the foot of the text, and what follows the box is where LuaLaTeX puts
// it. A longtable breaks its pages with its own output routine, which places
// no deferred float on them.
const statics = [
  ['a breakable box continuing below a float that went to the next page',
    doc(tcb, `PARA-A \\filler{a}{29}\n\n${figure('FIGK1')}\n\n\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{30} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['FIGK1', 'PARA-C', 'ENDMARK']],
  ['a breakable box from the foot of page 1 onto a page with a float on top',
    doc(tcb, `PARA-A \\filler{a}{24}\n\n${figure('FIGK1')}\n\n\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{30} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['FIGK1', 'PARA-C', 'ENDMARK']],
  ['a longtable continuing below a float that went to the next page',
    doc('\\usepackage{longtable}', `PARA-A \\filler{a}{24}\n\n${figure('FIGK1')}\n\n\\begin{longtable}{ll}\n${rows(60)}\n\\end{longtable}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['FIGK1', 'CELLR1X', 'CELLR30X', 'CELLR60X', 'PARA-C', 'ENDMARK']],
  ['a breakable box over three pages, a float on top of the second',
    doc(tcb, `PARA-A \\filler{a}{29}\n\n${figure('FIGK1', '5cm')}\n\n\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{60} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['FIGK1', 'PARA-C', 'ENDMARK']],
  ['a breakable box with no float (unchanged)',
    doc(tcb, `PARA-A \\filler{a}{20}\n\n\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{36} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['PARA-C', 'ENDMARK']],
];

for (const [name, source, markers] of statics) {
  test(`split box as LuaLaTeX splits it: ${name}`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-'));
    try {
      const paper = await provisionalPaper(root, 'open', source);
      const exact = exactLines(path.join(root, 'exact'), source);
      assert.deepEqual(overflowing(paper), [], 'no part runs past the foot of the text');
      // (the cells of a longtable are pictures on the provisional paper: their
      // markers are only looked for where they are text)
      const visible = markers.filter((m) => !/^CELL/.test(m));
      assert.deepEqual(paperDifferences(paper.pages, exact, visible), [], dumpLines(paper.pages));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// tex64-internal #127 (#105's extra page): typing above such a box moves its
// entry; until the split made for the new entry arrives, its first part
// still ends its page (pagebuilder.js splitOff): the page count does not
// change on the way.
const typed = ' and more words typed here so that the paragraph gains one more line now';
const flicks = [
  ['typing above a breakable box', doc(tcb, String.raw`PARA-A \filler{a}{6} TYPEHERE

\begin{tcolorbox}[breakable,title=BOXTITLE]
PARA-B \filler{b}{36} BOXEND
\end{tcolorbox}

\begin{figure}[htbp]
\centering
\rule{5cm}{3cm}
\caption{FIGK2}
\end{figure}

PARA-C \filler{c}{20} ENDMARK`)],
  ['typing above a longtable', doc('\\usepackage{longtable}', `PARA-A \\filler{a}{6} TYPEHERE\n\n\\begin{longtable}{ll}\n${rows(60)}\n\\end{longtable}\n\nPARA-C \\filler{c}{20} ENDMARK`)],
];

for (const [name, source] of flicks) {
  test(`the page count holds while ${name}`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-typing-'));
    const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
    engine.canonical.schedule = () => {};
    try {
      const before = exactLines(path.join(root, 'before'), source).length;
      const after = exactLines(path.join(root, 'after'), source.replace('TYPEHERE', 'TYPEHERE' + typed)).length;
      assert.equal(before, after, 'LuaLaTeX: the same number of pages before and after');
      await engine.open(source);
      await drain(engine, 120_000);
      assert.equal(engine.pages.length, before);
      let at = source.indexOf('TYPEHERE') + 'TYPEHERE'.length;
      const counts = [];
      for (const ch of typed) {
        await engine.edit(at, at, ch);
        at += ch.length;
        counts.push(engine.getDisplayLists().length);
        await sleep(100);
      }
      await drain(engine, 120_000);
      counts.push(engine.getDisplayLists().length);
      assert.deepEqual([...new Set(counts)], [before], `pages after each key: ${counts.join(' ')}`);
    } finally {
      await engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// tex64-internal #129 (audit): the rooms reach the isolated compile as a
// comma list. Given as a list of braced groups, the second continuation
// page read its room digit by digit (`Illegal unit`), was split as tall as
// the text area and cut to the room: the material below the cut was lost and
// the document came out a page short. A longtable that starts on a page whose
// top a float takes puts \@colroom back to \@colht (\LT@start): that page's
// room is taken off again after it, or the next page was split that much too
// tall and cut to the room.
const tall = (name) => figure(name, '8cm');
const ltRows = (n) => Array.from({ length: n }, (_, i) => `ROW${String(i + 1).padStart(3, '0')}X & v${i + 1}\\\\`).join('\n');
const ltUnder = (n) => doc('\\usepackage{longtable}', `PARA-A \\filler{a}{29} AEND\n\n${figure('FIGL1', '6cm')}\n\n` +
  `\\begin{longtable}{ll}\nHEADCOL & value\\\\\\hline\\endhead\n${ltRows(n)}\n\\end{longtable}\n\nPARA-C \\filler{c}{10} ENDMARK`);
const survey = (n) => Array.from({ length: n }, (_, i) => [
  'The survey team visited the upper valley and checked the marks on each of the old boundary stones.',
  'The entries below record the observations made during the second visit to the eastern ridge.',
  'During the afternoon the field crew compared the samples with the notes kept at the station.'][i % 3]).join(' ');
const stray = (first) => doc(tcb, `Field report. ${survey(26)}\n\n${figure('FIGS1', '7cm')}\n\n` +
  `\\begin{tcolorbox}[breakable,title=Inspection notes]\n${first ? 'Research & Development' : 'Research and Development'} ` +
  `reviewed the following observations. ${survey(42)}\n${first ? '' : 'Research & Development signed it. '}CLOSINGNOTE. The station was closed at sunset.\n` +
  `\\end{tcolorbox}\n\nSUMMARY. Observations complete.`);
const auditStatics = [
  ['a breakable box running under two tall floats, one on top of each page it continues on',
    doc(tcb, `PARA-A \\filler{a}{24} AEND\n\n${tall('FIGK1')}\n${tall('FIGK2')}\n\n\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{60} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['FIGK1', 'FIGK2', 'PARA-C', 'ENDMARK']],
  ['a framed box running under two tall floats',
    doc('\\usepackage{framed}', `PARA-A \\filler{a}{24} AEND\n\n${tall('FIGK1')}\n${tall('FIGK2')}\n\n\\begin{framed}\nPARA-B \\filler{b}{60} BOXEND\n\\end{framed}\n\nPARA-C \\filler{c}{4} ENDMARK`),
    ['FIGK1', 'FIGK2', 'PARA-C', 'ENDMARK']],
  ['a longtable starting below a float on top of its page, over three pages', ltUnder(75),
    ['FIGL1', 'PARA-C', 'ENDMARK']],
  ['a longtable starting below a float on top of its page, over four pages', ltUnder(90),
    ['FIGL1', 'PARA-C', 'ENDMARK']],
  // (Astra audit) a TeX error in the box's own text — a stray `&`, which
  // LaTeX reports and goes on from, in print as here — does not reject the
  // split: its pages are checked against their rooms like any other. Every
  // errored run was rejected, and the box lost the page it ends on.
  ['a breakable box under a float with a stray & in its first lines', stray(true),
    ['FIGS1', 'SUMMARY']],
  ['a breakable box under a float with a stray & in its last lines', stray(false),
    ['FIGS1', 'SUMMARY']],
];

for (const [name, source, markers] of auditStatics) {
  test(`split box as LuaLaTeX splits it: ${name}`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-'));
    try {
      const paper = await provisionalPaper(root, 'open', source);
      const exact = exactLines(path.join(root, 'exact'), source);
      assert.deepEqual(overflowing(paper), [], 'no part runs past the foot of the text');
      assert.deepEqual(paperDifferences(paper.pages, exact, markers), [], dumpLines(paper.pages));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// tex64-internal #147: a longtable with a foot (\endfoot) leaves the page it
// ends on short: \LT@start sets \@colroom to \@colht less the foot, \vsize
// with it, and with \endfoot alone the end of the table does not give them
// back. The text after the table has that much less room on the page
// (pagebuilder.js 'vsize'), and a float placed on that page starts from that
// \@colroom, which no longer counts a float placed above the table (LaTeX
// then overfills the page, and the provisional paper does the same).
// \endlastfoot gives the room back.
const ltFoot = (foot, n) => String.raw`\begin{longtable}{ll}
HEADCOL & value\\\hline\endhead
\hline FOOTCOL & more\endfoot
${foot}${ltRows(n)}
\end{longtable}`;
const footStatics = [
  ['text after a longtable with a foot, over three pages, a float on its last page',
    doc('\\usepackage{longtable}', `PARA-A \\filler{a}{6} AEND\n\n${figure('FIGL1')}\n\n${ltFoot('', 90)}\n\n${figure('FIGL2')}\n\nPARA-C \\filler{c}{10} ENDMARK`),
    ['FIGL1', 'FIGL2', 'PARA-C', 'ENDMARK']],
  ['text after a longtable with a foot that fits on its page',
    doc('\\usepackage{longtable}', `PARA-A \\filler{a}{6} AEND\n\n${ltFoot('', 8)}\n\nPARA-C \\filler{c}{30} ENDMARK`),
    ['PARA-C', 'ENDMARK']],
  ['a longtable with a foot between two floats on its page',
    doc('\\usepackage{longtable}', `${figure('FIGL1')}\n\nPARA-A \\filler{a}{4} AEND\n\n${ltFoot('', 6)}\n\n${figure('FIGL2')}\n\nPARA-C \\filler{c}{14} ENDMARK`),
    ['FIGL1', 'FIGL2', 'PARA-A', 'AEND', 'PARA-C', 'ENDMARK']],
  ['text after a longtable with a foot and a last foot (unchanged)',
    doc('\\usepackage{longtable}', `PARA-A \\filler{a}{6} AEND\n\n${ltFoot('\\hline LASTCOL & end\\endlastfoot\n', 90)}\n\n${figure('FIGL2')}\n\nPARA-C \\filler{c}{14} ENDMARK`),
    ['FIGL2', 'PARA-C', 'ENDMARK']],
];

// (Astra 14) Every longtable's \LT@start sets \@colroom to \@colht, so a
// table with no foot after one with a foot on the same page gives back the
// room the first foot took: its pair of zero differences is passed on like
// any other (iso-result.js), and the float after the tables is placed in that
// room. Two tables on one page, with text or a float between them.
const surveyDoc = (body) => String.raw`\documentclass{article}
\usepackage[paperwidth=148mm,paperheight=210mm,left=18mm,right=18mm,top=20mm,bottom=20mm]{geometry}
\usepackage{longtable}
\setlength{\LTpre}{0pt}
\setlength{\LTpost}{6pt}
\begin{document}
\section{Inspection report}
The following records cover the spring survey. OPENMARK.

${body}AFTERMARK. ${'The committee reviewed the observations and recorded the condition of the old stone bridge. '.repeat(12)}MIDMARK. ${'The committee reviewed the observations and recorded the condition of the old stone bridge. '.repeat(7)}FINALMARK.
\end{document}
`;
const siteTable = (n, { foot = false, last = false } = {}) => String.raw`\begin{longtable}{ll}
Site & Location\\\hline\endhead
${foot ? String.raw`Status & Preliminary\\
Dates & Local time\\
\hline Continued & overleaf\\\endfoot
` : ''}${last ? String.raw`\hline Closing & table\\\endlastfoot
` : ''}${Array.from({ length: n }, (_, i) => `Site${i + 1} & East ridge ${i + 1}\\\\`).join('\n')}
\end{longtable}

`;
const siteFigure = (caption) => `\\begin{figure}[ht]\\centering\\rule{2cm}{15mm}\\caption{${caption}}\\end{figure}\n\n`;
const units = 'Measurement units for the following sites.\n\n';
const twoTableMarkers = ['OPENMARK', 'RIDGECAP', 'VALLEYCAP', 'AFTERMARK', 'MIDMARK', 'FINALMARK'];
const twoTables = [
  ['a longtable with a foot, then one without, then a float on their page',
    surveyDoc(siteTable(4, { foot: true }) + units + siteTable(3) + siteFigure('RIDGECAP'))],
  ['a longtable without a foot, then one with a foot, then a float on their page',
    surveyDoc(siteTable(4) + units + siteTable(3, { foot: true }) + siteFigure('RIDGECAP'))],
  ['two longtables with a foot, then a float on their page',
    surveyDoc(siteTable(4, { foot: true }) + units + siteTable(3, { foot: true }) + siteFigure('RIDGECAP'))],
  ['a longtable with a foot, then one with a foot and a last foot, then a float on their page',
    surveyDoc(siteTable(4, { foot: true }) + units + siteTable(3, { foot: true, last: true }) + siteFigure('RIDGECAP'))],
  ['a longtable with a foot, a float, then one without a foot, then a float',
    surveyDoc(siteTable(4, { foot: true }) + siteFigure('VALLEYCAP') + units + siteTable(3) + siteFigure('RIDGECAP'))],
];

// (Astra 17) A \marginpar runs LaTeX's \@specialoutput, and its \output
// gives \vsize \@colroom again, as a float's does: after a table with a foot
// the rest of the page is broken for the whole room from the note on, also
// when the note is in the same block as the table.
const note = 'All elevations use the spring datum.\\marginpar{Survey note.}\n\n';
const sameBlock = (table) => table.replace(/\n\n$/, '\n');
const marginNotes = [
  ['a longtable with a foot, then one without, then a margin note on their page',
    surveyDoc(siteTable(4, { foot: true }) + units + siteTable(3) + note)],
  ['a longtable with a foot, then a margin note on its page',
    surveyDoc(siteTable(4, { foot: true }) + note)],
  ['a longtable with a foot, then one without and a margin note in its block',
    surveyDoc(siteTable(4, { foot: true }) + units + sameBlock(siteTable(3)) + note)],
];

for (const [name, source, markers] of [...footStatics, ...[...twoTables, ...marginNotes].map(([n, s]) => [n, s, twoTableMarkers])]) {
  test(`split box as LuaLaTeX splits it: ${name}`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-ltfoot-'));
    try {
      const paper = await provisionalPaper(root, 'open', source);
      const exact = exactLines(path.join(root, 'exact'), source);
      assert.deepEqual(paperDifferences(paper.pages, exact, markers, { dyTol: 3 }), [], dumpLines(paper.pages));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// (Astra 14, 17) the same after the heading and the first table's cell grow
for (const [name, opened] of [['a float', twoTables[0][1]], ['a margin note', marginNotes[0][1]]]) test(`a longtable with a foot, then one without, then ${name}: after editing above them`, { skip: !texReady && 'lualatex not installed' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-ltfoot-edit-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  try {
    let source = opened;
    await engine.open(source);
    await drain(engine, 120_000);
    for (const [from, to] of [['Inspection report}', 'Inspection report for the eastern district, including the spring survey}'],
      ['Site1 & East ridge 1', 'Site1 & East ridge and the adjoining river valley 1']]) {
      const at = source.indexOf(from);
      await engine.edit(at, at + from.length, to);
      source = source.slice(0, at) + to + source.slice(at + from.length);
    }
    await drain(engine, 120_000);
    const pages = provisionalLines(engine);
    const exact = exactLines(path.join(root, 'exact'), source);
    assert.deepEqual(paperDifferences(pages, exact, twoTableMarkers, { dyTol: 3 }), [], dumpLines(pages));
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// (Astra 21) The table without a foot shares its block with the paragraph
// that holds the margin note, and that paragraph runs down to the foot of the
// page. Its isolated compile counted the room the first foot took as
// material above it, which the note's routine cannot give back, and the last
// two lines went to a page of their own; and the builder broke the lines
// after the note for the shorter \vsize too. The run now starts with that
// \vsize (iso-context.js short), and both changes are placed where they
// happen in the block (iso-result.js ltpos, soutpos).
const endParagraph = String.raw`\documentclass{article}
\usepackage[paperwidth=148mm,paperheight=210mm,left=18mm,right=18mm,top=20mm,bottom=20mm]{geometry}
\usepackage{longtable}
\setlength{\LTpre}{0pt}
\setlength{\LTpost}{6pt}
\begin{document}
\section{Inspection report}
The following records cover the spring survey. OPENMARK.

\begin{longtable}{ll}
Station & Observation point\\\hline\endhead
Status & Preliminary\\
Dates & Local time\\
\hline Continued & overleaf\\\endfoot
SiteAA & Upper outlet\\
SiteAB & West abutment\\
SiteAC & Staff gauge\\
SiteAD & Eastern approach\\
\end{longtable}

The eastern approach was dry when the crew arrived. A narrow strip of silt on the lowest course records the peak of the last storm. The water has since receded below both drain outlets. The lower outlet is clear, and the upper one still holds a small amount of gravel.

At the west abutment, the mortar is sound around the survey pin. A hairline crack visible in the April photographs has the same length and direction as before. The crew marked its ends in pencil and took a new photograph from the path. No loose stones were found at the base of the wall.

The downstream staff gauge can be read from the public footpath. Its lower bolt has worked loose, allowing the scale to turn slightly when touched. The readings in the table were taken with the scale held vertical. They are suitable for comparison with the spring survey.

The second table records the water level at each gauge. SECONDMARK.

\begin{longtable}{ll}
Gauge & Reading\\\hline\endhead
SiteAA & 1.24 m\\
SiteAB & 1.18 m\\
SiteAC & 1.08 m\\
\end{longtable}
Before the next visit, clear the gravel by hand\marginpar{Survey note.} and secure the lower bolt. Leave the painted datum mark untouched. Photograph both outlets from the same positions after the first heavy rain, and add the images to the district archive.
The parks office holds the original gauge sheets. Send a copy of the next readings to the duty engineer, who will compare the levels against the rainfall record and confirm whether a return visit is needed.
\end{document}
`;
test('a longtable with a foot, then one without whose block runs with a margin note to the foot of the page: before and after editing above them', { skip: !texReady && 'lualatex not installed' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-ltfoot-end-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  try {
    let source = endParagraph;
    await engine.open(source);
    await drain(engine, 120_000);
    const markers = ['OPENMARK', 'SECONDMARK'];
    const opened = provisionalLines(engine);
    assert.deepEqual(paperDifferences(opened, exactLines(path.join(root, 'exact-open'), source), markers, { dyTol: 3 }), [], dumpLines(opened));
    const from = 'Inspection report}', to = 'Inspection report for the eastern district and the river valley}';
    const at = source.indexOf(from);
    await engine.edit(at, at + from.length, to);
    source = source.slice(0, at) + to + source.slice(at + from.length);
    await drain(engine, 120_000);
    const pages = provisionalLines(engine);
    assert.deepEqual(paperDifferences(pages, exactLines(path.join(root, 'exact'), source), markers, { dyTol: 3 }), [], dumpLines(pages));
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// The same page in two more forms. An [h] figure gives the room back inside
// the block instead of a margin note: \@addtocurcol sets \outputpenalty to 0
// for it, and the run, reading the penalty after the routine, did not see the
// routine and left the block to the exact paper. And the paragraph with the
// note runs on to the next page: its first part fills the room the note gave
// back (iso-compile.js p1restore), where a run with the shortfall in its strut
// broke that page three lines early.
const shortPage = (after, n) => String.raw`\documentclass{article}
\usepackage[paperwidth=148mm,paperheight=210mm,left=18mm,right=18mm,top=20mm,bottom=20mm]{geometry}
\usepackage{longtable}
\setlength{\LTpre}{0pt}
\setlength{\LTpost}{6pt}
\begin{document}
\section{Inspection report}
The following records cover the spring survey. OPENMARK.

\begin{longtable}{ll}
Site & Location\\\hline\endhead
Status & Preliminary\\
Dates & Local time\\
\hline Continued & overleaf\\\endfoot
Site1 & East ridge 1\\
Site2 & East ridge 2\\
Site3 & East ridge 3\\
Site4 & East ridge 4\\
\end{longtable}

The eastern approach was dry when the crew arrived. A narrow strip of silt on the lowest course records the peak of the last storm. MIDMARK.

\begin{longtable}{ll}
Gauge & Location\\\hline\endhead
Gauge1 & East ridge 1\\
Gauge2 & East ridge 2\\
Gauge3 & East ridge 3\\
\end{longtable}
${after}${'The committee reviewed the observations and recorded the condition of the old stone bridge. '.repeat(n)}FINALMARK.

AFTERMARK. The duty engineer will confirm whether a return visit is needed.
\end{document}
`;
for (const [name, opened] of [
  ['an [h] figure in the block', shortPage(String.raw`Before the next visit, clear the gravel by hand and secure the lower bolt. \begin{figure}[h]\centering\rule{2cm}{10mm}\caption{FIGCAP}\end{figure}` + '\n', 11)],
  ['a margin note in a block that runs on to the next page', shortPage(String.raw`Before the next visit, clear the gravel by hand\marginpar{Survey note.} and secure the lower bolt. `, 20)],
]) {
  test(`a longtable with a foot, then one without whose block gives the room back with ${name}: before and after editing above them`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-ltfoot-back-'));
    const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
    engine.canonical.schedule = () => {};
    try {
      let source = opened;
      const markers = ['OPENMARK', 'MIDMARK', 'AFTERMARK'];
      const check = (pages, dir) => {
        assert.deepEqual(paperDifferences(pages, exactLines(path.join(root, dir), source), markers, { dyTol: 3 }), [], dumpLines(pages));
        assert.deepEqual(pages.filter((p) => p.other.some((o) => o.op === 'pending-exact')).map((p) => p.page), [], 'no page waits for the exact paper');
      };
      await engine.open(source);
      await drain(engine, 120_000);
      check(provisionalLines(engine), 'exact-open');
      const from = 'Inspection report}', to = 'Inspection report for the eastern district and the river valley}';
      const at = source.indexOf(from);
      await engine.edit(at, at + from.length, to);
      source = source.slice(0, at) + to + source.slice(at + from.length);
      await drain(engine, 120_000);
      check(provisionalLines(engine), 'exact');
    } finally {
      await engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// tex64-internal #129 (audit): the float above a split box is made taller
// three times in a row. Each change moves the rooms of the box's pages, and
// each is split for: the count of splits that did not match their rooms
// starts again once one matches (rescue-offsets.js ROOM_RESCUES). It ran out
// on the third change and the box kept the rooms of the second.
test('a split box is split again each time the float above it grows', { skip: !texReady && 'lualatex not installed' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-rooms-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  let source = doc(tcb, `PARA-A \\filler{a}{29}\n\n${figure('FIGK1')}\n\n\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{30} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`);
  try {
    await engine.open(source);
    await drain(engine, 120_000);
    const g = engine.geometry ?? {};
    const textBottom = 72 + (g.topmargin ?? 0) + (g.headheight ?? 0) + (g.headsep ?? 0) + (g.textheight ?? 0);
    for (const [from, to] of [['3cm', '4cm'], ['4cm', '5cm'], ['5cm', '6cm']]) {
      const at = source.indexOf(`\\rule{5cm}{${from}}`) + '\\rule{5cm}{'.length;
      await engine.edit(at, at + from.length, to);
      source = source.slice(0, at) + to + source.slice(at + from.length);
      await drain(engine, 120_000);
      const paper = { pages: provisionalLines(engine), textBottom };
      const exact = exactLines(path.join(root, `exact-${to}`), source);
      assert.deepEqual(overflowing(paper), [], `${to}: no part runs past the foot of the text`);
      assert.deepEqual(paperDifferences(paper.pages, exact, ['FIGK1', 'PARA-C', 'ENDMARK']), [], `${to}\n${dumpLines(paper.pages)}`);
    }
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// tex64-internal #126 (audit): the isolated compile of a splitting block
// that runs as a child of the real-output root (TDOM_ISO_REAL_FORK, the
// app's runner) places its floats through LaTeX's own \@xfloat and
// \end@float. Since the driver captures floats there, the per-environment
// originals that run put back no longer existed: \figure was \relax, the
// float's space was lost and everything after the box sat 51bp too high.
// (A float LaTeX puts at the top of the page the block starts on is above
// the part that page shows, as before: only its space is kept.)
test('a float in the same block as a splitting box keeps its space (real-output fork)', { skip: !texReady && 'lualatex not installed' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-realfork-'));
  const was = process.env.TDOM_ISO_REAL_FORK;
  process.env.TDOM_ISO_REAL_FORK = '1';
  const source = doc(tcb, `PARA-A \\filler{a}{10}\n\n${figure('FIGR1')}\n\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{50} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`);
  try {
    const paper = await provisionalPaper(root, 'open', source);
    const exact = exactLines(path.join(root, 'exact'), source);
    assert.deepEqual(overflowing(paper), [], 'no part runs past the foot of the text');
    assert.deepEqual(paperDifferences(paper.pages, exact, ['PARA-C', 'ENDMARK']), [], dumpLines(paper.pages));
  } finally {
    if (was === undefined) delete process.env.TDOM_ISO_REAL_FORK;
    else process.env.TDOM_ISO_REAL_FORK = was;
    rmSync(root, { recursive: true, force: true });
  }
});

// tex64-internal #148: what a document with tcolorbox, tabularray and
// mdframed behind wrapper names, under hyperref, needed of the first
// provisional layout. A splitting block that opens its page with a heading
// (after \clearpage) is compiled without the box that holds an entry strut:
// behind it TeX kept the heading's before-skip at the top of the page, the
// block began 35pt low and every page it filled broke that much early. A
// tabularray long table and an environment made by \newmdenv split like
// longtable and mdframed (each was one box taller than the page). A box that
// \cref's an earlier label under hyperref is compiled with the labels in
// hyperref's five-group form (with two, the compile stopped and the box was
// left out of the paper).
const top = (env) => doc(env === 'multicols' ? '\\usepackage{multicol}' : tcb,
  `PARA-A \\filler{a}{4} AEND\n\n\\clearpage\n\\section{Wrapped heading}\n` +
  (env === 'multicols'
    ? `\\begin{multicols}{2}\nPARA-B \\filler{b}{60} BOXEND\n\\end{multicols}`
    : `\\begin{tcolorbox}[breakable,title=BOXTITLE]\nPARA-B \\filler{b}{50} BOXEND\n\\end{tcolorbox}`) +
  `\n\nPARA-C \\filler{c}{4} ENDMARK`);
const longtblr = doc('\\usepackage{tabularray}', `PARA-A \\filler{a}{8} AEND\n\n` +
  `\\begin{longtblr}[caption={Replay matrix}]{colspec={lX[l]r},rowhead=1,hlines,vlines}\nID & Scenario & Cost\\\\\n` +
  Array.from({ length: 70 }, (_, i) => `G${i + 1} & Scenario ${i + 1} & ${i + 1}\\\\`).join('\n') +
  `\n\\end{longtblr}\n\nPARA-C \\filler{c}{4} ENDMARK`);
const newmdenv = doc('\\usepackage{mdframed}\n\\newmdenv[linewidth=.6pt,skipabove=8pt,skipbelow=8pt]{archiveframe}',
  `PARA-A \\filler{a}{8} AEND\n\n\\begin{archiveframe}\nPARA-B \\filler{b}{50} BOXEND\n\\end{archiveframe}\n\nPARA-C \\filler{c}{4} ENDMARK`);
// (the PDF's information fields are filled in: pdftotext -bbox-layout of
// poppler 26.04 stops on an empty one, and hyperref writes them empty)
const crefBox = doc(`${tcb}\n\\usepackage[pdftitle={T},pdfauthor={A},pdfsubject={S},pdfkeywords={K}]{hyperref}\n\\usepackage{cleveref}`,
  `\\section{First}\\label{sec:first}\nPARA-A \\filler{a}{8} AEND\n\n` +
  `\\begin{tcolorbox}[breakable,title=BOXTITLE]\nAs \\cref{sec:first} says, PARA-B \\filler{b}{40} BOXEND\n\\end{tcolorbox}\n\nPARA-C \\filler{c}{4} ENDMARK`);
const wrapped = [
  ['a breakable box that opens its page under a heading', top('tcolorbox'), ['AEND', 'PARA-C', 'ENDMARK']],
  ['two columns that open their page under a heading', top('multicols'), ['AEND', 'PARA-C', 'ENDMARK']],
  ['a tabularray long table', longtblr, ['AEND', 'PARA-C', 'ENDMARK']],
  ['a frame made by \\newmdenv', newmdenv, ['AEND', 'PARA-C', 'ENDMARK']],
  ['a breakable box that \\cref\'s an earlier section under hyperref', crefBox, ['AEND', 'PARA-C', 'ENDMARK']],
];

for (const [name, source, markers] of wrapped) {
  test(`split box as LuaLaTeX splits it: ${name}`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-'));
    try {
      const paper = await provisionalPaper(root, 'open', source);
      const exact = exactLines(path.join(root, 'exact'), source);
      assert.deepEqual(overflowing(paper), [], 'no part runs past the foot of the text');
      assert.deepEqual(paperDifferences(paper.pages, exact, markers), [], dumpLines(paper.pages));
      if (source === longtblr) {
        // its continued pages open with the caption, at the top of the text
        // (the picture's window began at the empty box under \topskip and
        // cut the caption off: display-list.js)
        const continued = exact.filter((p) => p.lines.some((l) => /\(Continued\)/.test(l.text)));
        assert.ok(continued.length > 0, 'LuaLaTeX continues the table on another page');
        for (const p of continued) {
          const window = paper.pages[p.page - 1]?.other.find((c) => c.op === 'chunk');
          assert.ok(window && window.y <= paper.textTop + 1, `page ${p.page}: picture from ${window?.y}, text from ${paper.textTop}`);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// tex64-internal #148 (Astra 14): a tabularray long table is split in
// isolation only where TeX's own box does not fit (rescue-offsets.js). These
// two fit. On the \vsize=\maxdimen page \pagegoal less a \pagetotal below zero
// was too large a dimension, TeX refused the table, and its page was held for
// the exact paper; told the room it has (daemon.lua tdom_table_open), TeX sets
// the table there with its caption and the body's settings. Split by an
// isolated compile, a captioned table at the top of the first page lost its
// caption (\hbox{}\kern-\topskip after the dropped \topskip raised it above
// the picture), and the table lost a \SetTblrInner the body set before it
// (the provisional page kept the line LuaLaTeX puts on page 2).
const tableAt = (lead, rows) => doc('\\usepackage{tabularray}', `${lead}` +
  `\\begin{longtblr}[caption={Survey results}]{colspec={lX},rowhead=1,hlines}\nSite & Location\\\\\n` +
  Array.from({ length: rows }, (_, i) => `Site${i + 1} & East ridge ${i + 1}\\\\`).join('\n') +
  `\n\\end{longtblr}\n\nPARA-C \\filler{c}{14} ENDMARK`);
const fitting = [
  ['at the top of the first page, with a caption', tableAt('', 6), null],
  ['after a body-level \\SetTblrInner, once the heading above it grows',
    tableAt('\\section{Inspection report}\nPARA-A \\filler{a}{1} AEND\n\\SetTblrInner[longtblr]{rowsep=6pt}\n\n', 6),
    ['Inspection report', 'Inspection report for the eastern district, including the spring survey']],
];

for (const [name, source, edit] of fitting) {
  test(`a tabularray long table that fits is where LuaLaTeX sets it: ${name}`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-tblr-'));
    const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
    engine.canonical.schedule = () => {};
    let text = source;
    try {
      await engine.open(text);
      await drain(engine, 120_000);
      if (edit) {
        const at = text.indexOf(edit[0]);
        await engine.edit(at, at + edit[0].length, edit[1]);
        text = text.slice(0, at) + edit[1] + text.slice(at + edit[0].length);
        await drain(engine, 120_000);
      }
      const exact = exactLines(path.join(root, 'exact'), text);
      const pages = provisionalLines(engine);
      assert.deepEqual(paperDifferences(pages, exact, ['Surveyresults', 'Site1', 'Site6', 'PARA-C', 'ENDMARK']), [], dumpLines(pages));
      const lists = engine.getDisplayLists();
      const pictures = lists.flatMap((dl) => dl.commands.filter((c) => c.op === 'chunk').map((c) => `p${dl.page}:${c.src}`));
      assert.deepEqual(pictures, [], 'no isolated picture of the table');
    } finally {
      await engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// tex64-internal #148 (Astra 14): a split block set as the top of its page
// (no box under the entry strut: TeX drops the glue it opens with) is a
// different galley from the block set below other material. The first walk
// of an open places no block yet: it compiles with the box, which serves the
// block anywhere below the top while it fits; where the block moves between
// the top of a page and below other material, it is compiled again
// (rescue-offsets.js). A short longtable under a heading, measured at the top
// on open and reused 34bp down, left the text after it 15bp high under the
// app's runner. (The cases above that open a page under a heading are
// compiled at the top once the page has placed them.)
test('a short longtable under a heading is where LuaLaTeX puts it from the first walk on (real-output fork)', { skip: !texReady && 'lualatex not installed' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-ltfirst-'));
  const was = process.env.TDOM_ISO_REAL_FORK;
  process.env.TDOM_ISO_REAL_FORK = '1';
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  const heading = 'Inspection report';
  const longer = 'Inspection report for the eastern district, including the spring survey';
  let source = doc('\\usepackage{longtable}', `\\section{${heading}}\nPARA-A \\filler{a}{1} AEND\n\n${ltFoot('', 5)}\nA brief note on these entries.\n\nPARA-C \\filler{c}{14} ENDMARK`);
  try {
    await engine.open(source);
    await drain(engine, 120_000);
    const check = (stage) => {
      const exact = exactLines(path.join(root, `exact-${stage}`), source);
      const pages = provisionalLines(engine);
      assert.deepEqual(paperDifferences(pages, exact, ['AEND', 'PARA-C', 'ENDMARK'], { dyTol: 3 }), [], `${stage}\n${dumpLines(pages)}`);
    };
    check('open');
    const at = source.indexOf(heading);
    await engine.edit(at, at + heading.length, longer);
    source = source.slice(0, at) + longer + source.slice(at + heading.length);
    await drain(engine, 120_000);
    check('heading');
  } finally {
    await engine.close();
    if (was === undefined) delete process.env.TDOM_ISO_REAL_FORK;
    else process.env.TDOM_ISO_REAL_FORK = was;
    rmSync(root, { recursive: true, force: true });
  }
});

// tex64-internal #148 (Astra 22): the gauge register of the audit, a jlreq
// page with a long table whose units the body appends (\SetTblrInner before
// it, or in the preamble), the inspectors' note on the line after the table.
const register = ({ intro, setup = 'body', literal = false }) => {
  const settings = '\\SetTblrInner[longtblr]{rowsep=4pt,cell{2-Z}{2}={appto={~cm}}}';
  const rows = Array.from({ length: 12 }, (_, i) => `Site${String.fromCharCode(65 + i)}X & ${123 + 3 * i}\\\\`).join('\n');
  const table = `\\begin{longtblr}[caption={Survey results}]{colspec={lX},rowhead=1,hlines}\nStation & Gauge reading\\\\\n${rows}\n\\end{longtblr}`;
  // (the manual: the source of a 24-row table, shown after a \\small)
  const example = Array.from({ length: 24 }, (_, i) => `Site${String.fromCharCode(65 + i)}X & ${123 + 3 * i} cm \\\\`).join('\n');
  const body = literal
    ? `${intro}\n\\small\n\nThe example below shows the source of one entry for each gauge.\n\\begin{verbatim}\n` +
      `\\begin{longtblr}{colspec={ll},rowhead=1}\nStation & Gauge reading \\\\\n${example}\n\\end{longtblr}\n\\end{verbatim}\n\n` +
      'The inspectors returned on Friday.\n\nAll readings were entered in the register before the next monitoring visit.'
    : `${intro}\n${setup === 'body' ? settings : ''}\n\n${table}\nThe inspectors returned to the district office on Friday. All photographs and gauge readings were entered in the final register. A copy of the inspection record will accompany the maintenance order. The district surveyor will check the signed register before the next monitoring visit.`;
  return String.raw`\documentclass{jlreq}
\usepackage[paperwidth=148mm,paperheight=210mm,left=18mm,right=18mm,top=20mm,bottom=20mm]{geometry}
\usepackage{tabularray}
` + (setup === 'preamble' ? settings + '\n' : '') + `\\begin{document}\n\\section{Inspection report}\n${body}\n\n\\end{document}\n`;
};
const shortIntro = 'The inspection covered twelve monitoring sites along the eastern ridge.';
const longIntro = `${shortIntro} ${'The field team followed the same route as in the spring survey, and water levels were read from fixed gauges before any samples were taken. '.repeat(5)}`;
// (TeX's box sits about 15bp above print in a jlreq long table: on the
// \vsize=\maxdimen page tabularray puts \hbox{}\kern-\topskip where print has
// its presep, in ca21f57 as here. Pages and counts are compared, not heights.)
const samePages = (pages, exact, markers) => markers.flatMap((m) => {
  const a = markerHits(pages, m).map((h) => h.page);
  const b = markerHits(exact, m).map((h) => h.page);
  return a.join() === b.join() ? [] : [`${m}: provisional pages ${a.join(',') || 'none'}, LuaLaTeX ${b.join(',') || 'none'}`];
});
// (a split block's pictures are its pages: `b2@p1`, then `b2`)
const isTablePicture = (engine, c) => c.op === 'chunk' && engine.blocks.some((b) => /longtblr/.test(b.text) &&
  (c.src === b.id || String(c.src).startsWith(`${b.id}@`)));
const tablePictures = (engine) => engine.getDisplayLists().flatMap((dl) => dl.commands
  .filter((c) => isTablePicture(engine, c))
  .map((c) => `p${dl.page}:${c.src}`));
// (words the split table's pictures show: each of the marker's lines on
// LuaLaTeX's paper lies inside one of them on the same page)
const pictureMisses = (engine, exact, markers) => markers.flatMap((m) => {
  const hits = markerHits(exact, m);
  if (!hits.length) return [`${m}: not on LuaLaTeX's paper`];
  return hits.filter((hit) => !engine.getDisplayLists().find((dl) => dl.page === hit.page)?.commands
    .some((c) => isTablePicture(engine, c) && hit.y >= c.y - 3 && hit.y <= c.y + c.h + 6))
    .map((hit) => `${m}: LuaLaTeX p${hit.page}@${hit.y}, no picture of the table there`);
});

async function registerStages(stages, check) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-register-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  let source = stages[0][1];
  try {
    await engine.open(source);
    await drain(engine, 120_000);
    for (const [stage, next] of stages) {
      if (next !== source) {
        let l = 0;
        while (l < source.length && source[l] === next[l]) l++;
        let r = 0;
        while (r < Math.min(source.length, next.length) - l && source.at(-1 - r) === next.at(-1 - r)) r++;
        await engine.edit(l, source.length - r, next.slice(l, next.length - r));
        source = next;
        await drain(engine, 120_000);
      }
      const exact = exactLines(path.join(root, `exact-${stage}`), source);
      check(stage, engine, provisionalLines(engine), exact);
    }
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// A table that fits where it stands, its note crossing to the next page:
// measured as one height with the note, the table was split in isolation
// without the units the body appended, and the page that LuaLaTeX ends the
// note on was lost (dev 0418bcc: no unit, one page). TeX's box is kept.
test('a tabularray table that fits keeps the units the body appended when its note crosses the page (#148, Astra 22)', { skip: !texReady && 'lualatex not installed' }, async () => {
  await registerStages([['open', register({ intro: shortIntro })]], (stage, engine, pages, exact) => {
    assert.equal(pages.length, exact.length, `${stage}: pages\n${dumpLines(pages)}`);
    assert.equal(markerHits(pages, 'cm').length, 12, `${stage}: the twelve units\n${dumpLines(pages)}`);
    assert.equal(markerHits(exact, 'cm').length, 12);
    assert.deepEqual(samePages(pages, exact, ['SiteAX', 'SiteLX', 'Friday', 'visit']), [], dumpLines(pages));
    assert.deepEqual(tablePictures(engine), [], 'TeX\'s own box, no isolated picture');
  });
});

// A table split in isolation stayed split once an edit above it let it fit:
// the decision was kept for its text. Where it fits again, the walk sets
// TeX's box again; lengthened, it is split again. (Settings in the preamble,
// which the isolated compile has; after a \SetTblrInner in the body the table
// keeps TeX's box throughout, as in ca21f57.)
test('a tabularray table split in isolation goes back to TeX\'s box when an edit above it lets it fit (#148, Astra 22)', { skip: !texReady && 'lualatex not installed' }, async () => {
  const long = register({ intro: longIntro, setup: 'preamble' });
  const short = register({ intro: shortIntro, setup: 'preamble' });
  await registerStages([['open', long], ['short', short], ['long', long], ['short2', short]], (stage, engine, pages, exact) => {
    assert.equal(pages.length, exact.length, `${stage}: pages\n${dumpLines(pages)}`);
    const pictures = tablePictures(engine);
    if (stage.startsWith('short')) {
      assert.deepEqual(pictures, [], `${stage}: TeX's own box again`);
      assert.equal(markerHits(pages, 'cm').length, 12, `${stage}: with its units`);
      assert.deepEqual(samePages(pages, exact, ['Friday', 'visit']), [], `${stage}\n${dumpLines(pages)}`);
    } else {
      // (the note is in the table's block: its lines are in the pictures)
      assert.ok(pictures.length >= 2, `${stage}: split across the page in isolation (${pictures.join(' ')})`);
      assert.deepEqual(pictureMisses(engine, exact, ['SiteAX', 'SiteLX', 'Friday', 'visit']), [], `${stage}: ${pictures.join(' ')}`);
    }
  });
  // the audit's own document: the \SetTblrInner in the body
  await registerStages([['open', register({ intro: longIntro })], ['above', register({ intro: shortIntro })]], (stage, engine, pages, exact) => {
    assert.equal(markerHits(pages, 'cm').length, 12, `${stage}: the twelve units\n${dumpLines(pages)}`);
    assert.deepEqual(tablePictures(engine), [], `${stage}: TeX's own box, which has the body's settings`);
    if (stage === 'above') {
      assert.equal(pages.length, exact.length, dumpLines(pages));
      assert.deepEqual(samePages(pages, exact, ['SiteAX', 'SiteLX', 'visit']), [], dumpLines(pages));
    }
  });
});

// A manual showing a table's source in a verbatim block: the literal opener
// split the block in isolation, stations 12-16 moved to page 2 and the text
// after the example sat 113bp low (the isolated compile also lost the body's
// \small). Only what TeX executes opens a table.
test('a table\'s source shown in a verbatim block is set where LuaLaTeX sets it (#148, Astra 22)', { skip: !texReady && 'lualatex not installed' }, async () => {
  const intro = `${longIntro}${longIntro}`;
  await registerStages([['open', register({ intro, literal: true })]], (stage, engine, pages, exact) => {
    assert.ok(markerHits(exact, '156cm').length === 1, 'the example is printed');
    assert.deepEqual(paperDifferences(pages, exact, ['147cm', '156cm', 'Friday', 'visit']), [], dumpLines(pages));
    assert.deepEqual(tablePictures(engine), []);
  });
});

// tex64-internal #148 (Astra 23): an isolated compile has the preamble and
// the counters, not what the body defined or set before the table. A gauge
// register whose rows use a unit the body defines (\newcommand{\gaugeunit}{cm}
// after the first paragraph) was split in isolation and lost all twelve
// units; a register after a \sisetup that rounds to whole centimetres, which
// fits on page 1 with only the photograph after it in the same block moving
// to page 2, was split too (the photograph's box taken for the table) and
// printed 123.5 where LuaLaTeX prints 124. Both keep TeX's box, as in ca21f57.
const inspection = 'The inspection covered twelve monitoring sites along the eastern ridge. The field team followed the same route as in the spring survey. Water levels were read from fixed gauges before any samples were taken. The overnight rainfall was light, and runoff was confined to the access road. At the two lower crossings, the team checked both banks for erosion. Staff also photographed the upstream face of each culvert and recorded the angle of the camera for the autumn visit. The register below follows the order of the walk. Each entry identifies the gauge and the location used in the field notebook. Where a site had two markers, the measurement came from the one nearest the bridge. The final three sites were reached on foot because the maintenance track was closed. At the end of the survey, the team compared the paper readings with the log kept at the district office. All twelve sites could be matched to that register.';
const gaugeDoc = (pre, setting, rows, after) => String.raw`\documentclass{jlreq}
\usepackage[paperwidth=148mm,paperheight=210mm,left=18mm,right=18mm,top=20mm,bottom=20mm]{geometry}
\usepackage{tabularray}
` + pre + String.raw`\SetTblrInner[longtblr]{rowsep=4pt}
\begin{document}
\section{Inspection report}
` + `${inspection}\n${setting}\n\n\\begin{longtblr}[caption={Survey results}]{colspec={lX},rowhead=1,hlines}\nStation & Gauge reading\\\\\n${rows}\\end{longtblr}\n${after}\n\nThe inspectors returned to the district office on Friday.\n\nAll photographs and gauge readings were entered in the final register. The district surveyor will check the signed register before the next monitoring visit.\n\n\\end{document}\n`;
const tableBlock = (engine) => engine.blocks.find((b) => /longtblr/.test(b.text));
const pictureText = (engine, block) => engine.getDisplayLists().flatMap((dl) => dl.commands
  .filter((c) => c.op === 'chunk' && c.src === block.id))
  .map((c) => engine.chunks.get(c.chunk))
  .filter((m) => m?.editPdf)
  .map((m) => execFileSync('pdftotext', ['-f', String(m.editPage ?? 1), '-l', String(m.editPage ?? 1), '-', '-'], { input: m.editPdf }).toString())
  .join('\n');

test('a tabularray table whose rows use a command the body defines keeps TeX\'s box (#148, Astra 23)', { skip: !texReady && 'lualatex not installed' }, async () => {
  const rows = Array.from({ length: 12 }, (_, i) => `Site${String.fromCharCode(65 + i)}X & ${123 + 3 * i}~\\gaugeunit\\\\\n`).join('');
  await registerStages([['open', gaugeDoc('', '\\newcommand{\\gaugeunit}{cm}', rows, '')]], (stage, engine, pages, exact) => {
    assert.equal(markerHits(exact, 'cm').length, 12);
    assert.equal(markerHits(pages, 'cm').length, 12, `the twelve units\n${dumpLines(pages)}`);
    assert.equal(pages.length, exact.length, dumpLines(pages));
    const block = tableBlock(engine);
    assert.ok(!block.rescued && block.contextRescue == null, 'TeX\'s own box, which has the body\'s \\gaugeunit');
  });
});

test('a tabularray table that fits keeps TeX\'s box when a photograph after it in its block crosses the page (#148, Astra 23)', { skip: !texReady && 'lualatex not installed' }, async () => {
  const rows = ['123.5', '126.5', '129.5'].map((v, i) => `Site${String.fromCharCode(65 + i)}X & \\num{${v}}\\\\\n`).join('');
  const source = gaugeDoc('\\usepackage{siunitx,graphicx}\n', '\\sisetup{round-mode=places,round-precision=0}', rows,
    'Location plate: \\includegraphics[height=70mm,width=95mm]{example-image-a}\\par');
  await registerStages([['open', source]], (stage, engine, pages, exact) => {
    for (const v of ['124', '127', '130']) assert.equal(markerHits(exact, v).length, 1, `LuaLaTeX rounds to ${v}`);
    assert.equal(markerHits(exact, '123.5').length, 0);
    assert.equal(pages.length, exact.length, dumpLines(pages));
    const block = tableBlock(engine);
    assert.ok(!block.rescued && block.contextRescue == null, 'TeX\'s own box, after the body\'s \\sisetup');
    // (the block, with its photograph, is shown as its exact picture)
    const text = pictureText(engine, block).replace(/\s+/g, '');
    for (const v of ['124', '127', '130']) assert.ok(text.includes(v), `${v} in ${text.slice(0, 200)}`);
    assert.ok(!text.includes('123.5'), text.slice(0, 200));
    assert.deepEqual(pictureMisses(engine, exact, ['124', '127', '130']), [], 'where LuaLaTeX prints them');
    assert.deepEqual(samePages(pages, exact, ['Friday']), [], dumpLines(pages));
  });
});

// tex64-internal #148: the body may set the preamble's own variables before
// the table. The #148 handbook stores a desk with \pgfkeys (\MetaLine) and
// fetches an inventory entry into \l_tmpa_tl before its long table, which
// reads neither: the table is split as LuaLaTeX splits it. Rows that read a
// length the body set (through the preamble's \gap) keep TeX's box.
const sinkPreamble = String.raw`\usepackage{pgfkeys}
\pgfkeys{/sink/.is family,/sink,desk/.store in=\SinkDesk,level/.store in=\SinkLevel,desk=core,level=normal}
\NewDocumentCommand{\MetaLine}{O{} m}{\pgfkeys{/sink,desk=core,level=normal,#1}\noindent\textsf{\SinkDesk/\SinkLevel}\quad #2\par}
\ExplSyntaxOn
\prop_new:N \g_sink_prop
\prop_gput:Nnn \g_sink_prop {gauge} {fixed~staff~gauges}
\cs_new_protected:Npn \sink_inventory: {\prop_get:NnN \g_sink_prop {gauge} \l_tmpa_tl \par\noindent Inventory:~\tl_use:N \l_tmpa_tl\par}
\ExplSyntaxOff
`;
const gaugeRows = (cell) => Array.from({ length: 24 }, (_, i) => `Site${String.fromCharCode(65 + i)}X & ${cell}${123 + 3 * i}\\\\\n`).join('');

test('a tabularray table is split as LuaLaTeX splits it after a body that sets only the preamble\'s own keys and scratch variables (#148)', { skip: !texReady && 'lualatex not installed' }, async () => {
  const source = gaugeDoc(sinkPreamble, '\\MetaLine[desk=release,level=R20]{Desk line.}\n\\ExplSyntaxOn\\sink_inventory:\\ExplSyntaxOff', gaugeRows(''), '');
  await registerStages([['open', source]], (stage, engine, pages, exact) => {
    assert.equal(markerHits(exact, 'release/R20').length, 1, 'the body stored its desk');
    assert.equal(pages.length, exact.length, dumpLines(pages));
    const pictures = tablePictures(engine);
    assert.ok(pictures.length >= 2, `split across the page in isolation (${pictures.join(' ')})`);
    assert.deepEqual(pictureMisses(engine, exact, ['SiteAX', 'SiteLX', 'SiteXX']), [], pictures.join(' '));
    assert.deepEqual(samePages(pages, exact, ['release/R20', 'Friday', 'visit']), [], dumpLines(pages));
  });
});

test('a tabularray table whose rows read a length the body set keeps TeX\'s box (#148)', { skip: !texReady && 'lualatex not installed' }, async () => {
  const source = gaugeDoc('\\newlength\\gw\n\\setlength{\\gw}{3mm}\n\\newcommand\\gap{\\rule{0pt}{\\gw}}\n', '\\setlength{\\gw}{6mm}', gaugeRows('\\gap '), '');
  await registerStages([['open', source]], (stage, engine, pages, exact) => {
    const block = tableBlock(engine);
    assert.ok(!block.rescued && block.contextRescue == null, 'TeX\'s own box, with the body\'s \\gw');
    assert.deepEqual(tablePictures(engine), []);
    const step = (lines) => markerHits(lines, 'SiteBX')[0].y - markerHits(lines, 'SiteAX')[0].y;
    assert.ok(Math.abs(step(pages) - step(exact)) <= 1, `rows ${step(pages)}bp apart, LuaLaTeX ${step(exact)}bp`);
  });
});

// tex64-internal #148 (Astra 24): split in isolation, the survey register
// printed 2024 in all twelve rows where the body had set 2026 (the rows read
// the register through \campaign's optional default), the note after the
// table in the same block printed the 2024 survey, and after a
// \counterwithin{table}{section} in the body the caption read 表1 for 表1.1.
// Each keeps TeX's box, as in ca21f57, with what the body set.
const YEAR = '\\newcount\\surveyyear\n\\surveyyear=2024\n';
const yearRows = (cell) => Array.from({ length: 12 }, (_, i) => `Site${String.fromCharCode(65 + i)}X & ${123 + 3 * i}~cm${cell}\\\\\n`).join('');
const keepsBox = (engine) => {
  const block = tableBlock(engine);
  assert.ok(!block.rescued && block.contextRescue == null, 'TeX\'s own box, with what the body set');
  assert.deepEqual(tablePictures(engine), []);
};
for (const [name, source, check] of [
  ['rows that read a register through an optional default',
    gaugeDoc(`${YEAR}\\newcommand{\\campaign}[1][\\number\\surveyyear]{#1}\n`, '\\surveyyear=2026', yearRows(' (\\campaign)'), ''),
    (pages, exact) => {
      assert.equal(markerHits(exact, '2026').length, 12);
      assert.equal(markerHits(pages, '2026').length, 12, `the twelve rows print 2026\n${dumpLines(pages)}`);
      assert.equal(markerHits(pages, '2024').length, 0);
    }],
  ['a note after it in its block that prints a register',
    gaugeDoc(`${YEAR}\\newcommand{\\campaign}{\\number\\surveyyear}\n`, '\\surveyyear=2026', yearRows(''),
      'Readings verified during the \\campaign{} survey.'),
    (pages, exact) => {
      assert.equal(markerHits(exact, 'the2026survey').length, 1);
      assert.equal(markerHits(pages, 'the2026survey').length, 1, `the note prints 2026\n${dumpLines(pages)}`);
      assert.equal(markerHits(pages, '2024').length, 0);
    }],
  ['a caption numbered within sections from the body on',
    gaugeDoc('', '\\counterwithin{table}{section}', yearRows(''), ''),
    (pages, exact) => {
      assert.ok(markerHits(exact, '表1.1:').length > 0, 'LuaLaTeX numbers it 1.1');
      assert.ok(markerHits(pages, '表1.1:').length > 0, `the caption reads 表1.1\n${dumpLines(pages)}`);
      assert.equal(markerHits(pages, '表1:').length, 0);
    }],
]) {
  test(`a tabularray table keeps TeX's box after a body whose setting it reads: ${name} (#148, Astra 24)`, { skip: !texReady && 'lualatex not installed' }, async () => {
    await registerStages([['open', source]], (stage, engine, pages, exact) => {
      keepsBox(engine);
      check(pages, exact);
    });
  });
}

// tex64-internal #148: a \label among a long table's options (cleveref)
// leaves two page-style marks between tabularray's own mark and the table's
// box. Set in the chain after an edit, the table was not found again and
// stayed one box taller than its page (rescue-offsets.js tableBoxes).
const labelledTable = (n) => doc(
  '\\usepackage{tabularray}\n\\usepackage[pdftitle={T},pdfauthor={A},pdfsubject={S},pdfkeywords={K}]{hyperref}\n\\usepackage{cleveref}',
  `\\section{First}\\label{sec:first}\nPARA-A \\filler{a}{8} AEND\n\n` +
  `\\begin{longtblr}[caption={Replay matrix},label={tab:replay}]{colspec={lX[l]r},rowhead=1,hlines,vlines}\nID & Scenario & Cost\\\\\n` +
  Array.from({ length: n }, (_, i) => `G${i + 1} & Scenario ${i + 1}X & ${i + 1}\\\\`).join('\n') +
  `\n\\end{longtblr}\n\nPARA-C \\filler{c}{4} As \\cref{tab:replay} shows. ENDMARK`);

test('a \\label\'led tabularray table grown past the foot of its page is split as LuaLaTeX splits it (#148)', { skip: !texReady && 'lualatex not installed' }, async () => {
  await registerStages([['open', labelledTable(10)], ['grown', labelledTable(48)]], (stage, engine, pages, exact) => {
    assert.equal(pages.length, exact.length, `${stage}: pages\n${dumpLines(pages)}`);
    assert.deepEqual(samePages(pages, exact, ['PARA-C', 'ENDMARK']), [], `${stage}\n${dumpLines(pages)}`);
    if (stage !== 'grown') return;
    const pictures = tablePictures(engine);
    assert.ok(pictures.length >= 2, `split across the page in isolation (${pictures.join(' ')})`);
    assert.deepEqual(pictureMisses(engine, exact, ['Scenario1X', 'Scenario48X']), [], pictures.join(' '));
  });
});

// The same table with a footnote on the page before it. The footnote takes
// its room off \pagegoal on the dormant page, tabularray no longer opens the
// table as on an empty page, and the table was not found: one box past the
// foot of its page and a page more than LuaLaTeX. Its first part is shorter
// by the footnote's room, as in print.
const footnotedTable = (n) => labelledTable(n).replace(' AEND', ' AEND\\footnote{A note at the foot of the page.}');

test('a \\label\'led tabularray table after a footnote is split as LuaLaTeX splits it (#148)', { skip: !texReady && 'lualatex not installed' }, async () => {
  assert.notEqual(footnotedTable(48), labelledTable(48));
  await registerStages([['open', footnotedTable(48)]], (stage, engine, pages, exact) => {
    assert.equal(pages.length, exact.length, `${stage}: pages\n${dumpLines(pages)}`);
    assert.deepEqual(samePages(pages, exact, ['PARA-C', 'ENDMARK']), [], `${stage}\n${dumpLines(pages)}`);
    const pictures = tablePictures(engine);
    assert.ok(pictures.length >= 2, `split across the page in isolation (${pictures.join(' ')})`);
    assert.deepEqual(pictureMisses(engine, exact, Array.from({ length: 48 }, (_, i) => `Scenario${i + 1}X`)), [], pictures.join(' '));
  });
});

// tex64-internal #148: the same table, split for its place on the page and
// typed into. Two things kept the letters off the paper until the exact one
// came.
// Set in the chain with every keystroke, the table was one box until its
// isolated compile came: the page after it showed the whole table again
// from its head, the document was a page longer, and each key held the lock
// for as long as TeX took to set the table. The table keeps its last split
// while its new text is compiled in isolation (typeset-dispatch.js).
// An isolated compile the next key overtook was dropped, and the one of the
// text typed meanwhile was never started for a table: each compile is shown
// as it lands and the next follows at once (engine-v3.js #asyncRescueOne,
// #followColdRescuePreview).
const tablePictureText = (engine) => engine.getDisplayLists().flatMap((dl) => dl.commands.filter((c) => isTablePicture(engine, c)))
  .map((c) => engine.chunks.get(c.chunk))
  .filter((m) => m?.editPdf)
  .map((m) => execFileSync('pdftotext', ['-f', String(m.editPage ?? 1), '-l', String(m.editPage ?? 1), '-', '-'], { input: m.editPdf }).toString())
  .join('\n').replace(/\s+/g, '');

test('a tabularray table split across the page keeps its split while it is typed into, and the letters reach the paper while the typing goes on (#148)', { skip: !texReady && 'lualatex not installed' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-split-typed-'));
  process.env.TDOM_ISO_REAL_FORK = '1';
  let engine;
  try {
    engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  } finally {
    delete process.env.TDOM_ISO_REAL_FORK;
  }
  engine.canonical.schedule = () => {};
  try {
    await engine.open(labelledTable(48));
    await drain(engine, 120_000);
    const sheets = engine.pages.length;
    assert.ok(tablePictures(engine).length >= 2, 'split across the page on open');
    const shownBefore = engine.coldPreviews ?? 0;
    // keys 150 ms apart with no pause, until two compiles of text typed
    // meanwhile have reached the page (TeX takes about a second for each)
    let at = engine.getSource().indexOf('Scenario 20X') + 'Scenario 20'.length;
    let typed = '';
    const until = Date.now() + 45_000;
    while ((engine.coldPreviews ?? 0) - shownBefore < 2) {
      assert.ok(Date.now() < until, `nothing typed reached the paper while the typing went on (${typed.length} keys)`);
      const key = String.fromCharCode(97 + typed.length % 26);
      const started = Date.now();
      await engine.edit(at, at, key);
      at += 1;
      typed += key;
      assert.ok(Date.now() - started < 600, `key ${typed.length} is not held for the table's compile (${Date.now() - started} ms)`);
      assert.equal(engine.pages.length, sheets, `key ${typed.length}: the document is not a page longer`);
      assert.ok(tablePictures(engine).length >= 2, `key ${typed.length}: the table is still split (${tablePictures(engine).join(' ')})`);
      await sleep(Math.max(0, 150 - (Date.now() - started)));
    }
    assert.match(tablePictureText(engine), new RegExp(`Scenario20${typed.slice(0, 1)}`), 'a compile of text typed meanwhile is on the paper');
    // the exact rescue of the last text replaces what was shown meanwhile
    await drain(engine, 120_000);
    const settle = Date.now() + 60_000;
    while (Date.now() < settle && (engine.coldRescuePreviews?.size || tableBlock(engine).galley?.tdomColdPreview || tableBlock(engine).sourceChanged)) {
      await sleep(50);
      await drain(engine, 60_000);
    }
    const block = tableBlock(engine);
    assert.ok(block.rescued && !block.galley.tdomStale && !block.galley.tdomColdPreview && !block.sourceChanged,
      'the split on the paper is the last text\'s own');
    assert.ok(tablePictureText(engine).includes(`Scenario20${typed}X`), 'with every letter typed');
    const exact = exactLines(path.join(root, 'exact'), engine.getSource());
    const pages = provisionalLines(engine);
    assert.equal(pages.length, exact.length, dumpLines(pages));
    assert.deepEqual(pictureMisses(engine, exact, ['Scenario1X', `Scenario20${typed}X`, 'Scenario48X']), [], tablePictures(engine).join(' '));
    assert.deepEqual(samePages(pages, exact, ['PARA-C', 'ENDMARK']), [], dumpLines(pages));
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// The table that kept its split fits again once rows are taken out: the walk
// sets TeX's own box, as the same table opened that short has it.
test('a tabularray table that kept its split through an edit goes back to TeX\'s box once enough rows are deleted (#148)', { skip: !texReady && 'lualatex not installed' }, async () => {
  const typedInto = labelledTable(48).replace('Scenario 20X', 'Scenario 20 editedX');
  await registerStages([['open', labelledTable(48)], ['typed', typedInto], ['short', labelledTable(10)]], (stage, engine, pages, exact) => {
    assert.equal(pages.length, exact.length, `${stage}: pages\n${dumpLines(pages)}`);
    assert.deepEqual(samePages(pages, exact, ['PARA-C', 'ENDMARK']), [], `${stage}\n${dumpLines(pages)}`);
    const pictures = tablePictures(engine);
    if (stage === 'short') {
      assert.deepEqual(pictures, [], 'TeX\'s own box again');
      assert.ok(!tableBlock(engine).rescued && tableBlock(engine).contextRescue == null);
      assert.deepEqual(samePages(pages, exact, ['Scenario1X', 'Scenario10X']), [], dumpLines(pages));
    } else {
      assert.ok(pictures.length >= 2, `${stage}: split across the page in isolation (${pictures.join(' ')})`);
      assert.deepEqual(pictureMisses(engine, exact, ['Scenario1X', stage === 'typed' ? 'Scenario20editedX' : 'Scenario20X', 'Scenario48X']), [], pictures.join(' '));
    }
  });
});
