// The provisional paper places floats by LaTeX's own rules. Each case opens
// a source and compares the page and height of its marker words with
// LuaLaTeX's PDF of the same source (tests/helpers/paper-compare.js): the
// reproductions of the tex64-internal issues named at each group, and their
// neighbours.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { texReady, provisionalPaper, exactLines, markerHits, paperDifferences, pictureDifferences, waitDifferences, rescueDifferences, dumpLines } from './helpers/paper-compare.js';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';

const FILLER = String.raw`\newcount\k
\newcommand\filler[2]{\k=0 \loop\advance\k by 1 #1\the\k\ The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes. \ifnum\k<#2 \repeat}`;

const doc = (cls, preamble, body) =>
  `\\documentclass{${cls}}\n${preamble}\n${FILLER}\n\\begin{document}\n${body}\n\\end{document}\n`;

// the sources of the audit's reproductions (#147, round 18): one sentence
// repeated; `cls` and `pkg` may carry their [options]
const said = (n) => 'The instruments record wind and rain at the station every hour. '.repeat(n);
const said19 = (cls, pkg, body) => {
  const opt = (s) => s.startsWith('[') ? s.replace(/^(\[[^\]]*\])(.*)$/, '$1{$2}') : `{${s}}`;
  return `\\documentclass${opt(cls)}\n\\usepackage${opt(pkg)}\n\\begin{document}\n${body}\n\\end{document}\n`;
};

const twoFloats = String.raw`PARA-A \filler{a}{26}

\begin{figure}[t]
\centering
\rule{5cm}{6cm}
\caption{FIGB1}
\end{figure}
\begin{figure}[tbp]
\centering
\rule{5cm}{9cm}
\caption{FIGB2}
\end{figure}
PARA-B \filler{b}{3}
`;

async function samePaper(root, name, source, markers) {
  const provisional = await provisionalPaper(root, name, source);
  assert.equal(provisional.mode, 'structured', `${name}: the resident path shows it`);
  const exact = exactLines(path.join(root, `${name}-exact`), source);
  // (`#WORD`: a word of a float drawn as its picture; `!WORD`: one the
  // provisional page leaves to LuaLaTeX's paper; `@WORD`: one a rescued
  // block shows in its picture)
  const text = markers.filter((m) => !/^[#!@]/.test(m));
  const pictures = markers.filter((m) => m.startsWith('#')).map((m) => m.slice(1));
  const waits = markers.filter((m) => m.startsWith('!')).map((m) => m.slice(1));
  const rescued = markers.filter((m) => m.startsWith('@')).map((m) => m.slice(1));
  assert.deepEqual([...paperDifferences(provisional.pages, exact, text), ...pictureDifferences(provisional.pages, exact, pictures),
    ...waitDifferences(provisional.pages, exact, waits), ...rescueDifferences(provisional.pages, exact, rescued)], [],
    `${name}, provisional paper:\n${dumpLines(provisional.pages)}\n${JSON.stringify(provisional.pages.map((p) => p.other))}`);
}

const cases = [
  // ---- #125: \clearpage after two queued floats, the first on top of the next page
  ['clearpage after two queued floats', doc('article', '', twoFloats + '\n\\clearpage\n\nPARA-C \\filler{c}{12} ENDMARK'),
    ['FIGB1', 'FIGB2', 'PARA-C', 'c12', 'ENDMARK']],
  ['chapter after two queued floats', doc('report', '', twoFloats + '\n\\chapter{Two}\n\nPARA-C \\filler{c}{12} ENDMARK'),
    ['FIGB1', 'FIGB2', 'PARA-C', 'ENDMARK']],
  ['clearpage after two queued floats, ltjsarticle', doc('ltjsarticle', '', twoFloats + '\n\\clearpage\n\nPARA-C \\filler{c}{12} ENDMARK'),
    ['FIGB1', 'FIGB2', 'PARA-C', 'ENDMARK']],
  ['clearpage after three queued floats', doc('article', '', twoFloats.replace('PARA-B', String.raw`\begin{table}[tb]
\centering
\rule{4cm}{2cm}
\caption{TABC3}
\end{table}
PARA-B`) + '\n\\clearpage\n\nPARA-C \\filler{c}{12} ENDMARK'),
  ['FIGB1', 'FIGB2', 'TABC3', 'PARA-C', 'ENDMARK']],
  ['the end of the document after two queued floats', doc('article', '', twoFloats),
    ['FIGB1', 'FIGB2', 'PARA-B', 'b3']],
  // ---- #126: floats other than figure and table
  ...[
    ['figure* in one column', '', String.raw`\begin{figure*}[htbp]
\centering
\rule{5cm}{3cm}
\caption{CAPX caption}
\end{figure*}`],
    ['table* in one column', '', String.raw`\begin{table*}[htbp]
\centering
\rule{5cm}{2cm}
\caption{CAPX caption}
\end{table*}`],
    ['a float.sty \\newfloat', String.raw`\usepackage{float}\newfloat{program}{tbp}{lop}\floatname{program}{Program}`, String.raw`\begin{program}[htbp]
\centering BODYX text of the program
\caption{CAPX caption}
\end{program}`],
    ['a newfloat environment', String.raw`\usepackage{newfloat}\DeclareFloatingEnvironment[name=Scheme]{scheme}`, String.raw`\begin{scheme}[htbp]
\centering BODYX text of the scheme
\caption{CAPX caption}
\end{scheme}`],
    ['a floating tcolorbox', String.raw`\usepackage[most]{tcolorbox}`, String.raw`\begin{tcolorbox}[float=htbp,title=CAPX title]
BODYX floating box body
\end{tcolorbox}`],
    ['a floating listing', String.raw`\usepackage{listings}`, String.raw`\begin{lstlisting}[float=htbp,caption={CAPX caption}]
BODYX = 1
\end{lstlisting}`],
    ['a floating algorithm', String.raw`\usepackage{algorithm,algpseudocode}`, String.raw`\begin{algorithm}[htbp]
\caption{CAPX caption}
\begin{algorithmic}[1]
\State BODYX second
\State third line
\end{algorithmic}
\end{algorithm}`],
  ].map(([name, preamble, float]) => [name, doc('article', preamble, `PARA-A text before the float. \\filler{a}{2}\n\n${float}\n\nPARA-B text after the float. \\filler{b}{2}`),
    ['PARA-A', /tcolorbox/.test(preamble) ? '#CAPX' : 'CAPX', 'PARA-B', 'b2']]),
  ['figure* on a page that fills', doc('article', '', String.raw`PARA-A \filler{a}{24}

\begin{figure*}[tbp]
\centering
\rule{5cm}{4cm}
\caption{CAPX caption}
\end{figure*}

PARA-B \filler{b}{30} ENDMARK`), ['CAPX', 'PARA-B', 'b30', 'ENDMARK']],
  // ---- #128: [H] floats and boxes whose content is text and rules only
  ['an [H] figure of text lines', doc('article', '\\usepackage{float}', String.raw`PARA-A text before the float. \filler{a}{1}

\begin{figure}[H]
\centering
BODYX first line of a text-only figure\\
second line\\
third line\\
fourth line
\caption{CAPX caption}
\end{figure}

PARA-B text after the float. \filler{b}{1}`), ['PARA-A', 'BODYX', 'fourthline', 'CAPX', 'PARA-B']],
  ['an [H] figure of a rule and text', doc('article', '\\usepackage{float}', String.raw`PARA-A text before the float. \filler{a}{1}

\begin{figure}[H]
\centering
\rule{6cm}{5cm}\par
RULEBELOW text under the rule
\caption{CAPX caption}
\end{figure}

PARA-B text after the float. \filler{b}{1}`), ['PARA-A', 'RULEBELOW', 'CAPX', 'PARA-B']],
  ['a vbox in the vertical list', doc('article', '', String.raw`PARA-A text before the box. \filler{a}{1}

\vbox{\hbox{VBOXONE first}\hbox{VBOXTWO second}\hbox{VBOXTHREE third}}

PARA-B text after the box. \filler{b}{1}`), ['PARA-A', 'VBOXONE', 'VBOXTHREE', 'PARA-B']],
  ['an [H] table of text in ltjsarticle', doc('ltjsarticle', '\\usepackage{float}', String.raw`PARA-A 本文の段落。\filler{a}{1}

\begin{table}[H]
\centering
TABX 表の一行目\\
二行目
\caption{CAPX 表}
\end{table}

PARA-B 後ろの段落。\filler{b}{1}`), ['PARA-A', 'TABX', 'CAPX', 'PARA-B']],
  // ---- #130: placeins' \FloatBarrier
  ['a FloatBarrier after two queued floats', doc('article', '\\usepackage{placeins}', twoFloats + '\n\\FloatBarrier\n\nPARA-C \\filler{c}{12} ENDMARK'),
    ['FIGB1', 'FIGB2', 'PARA-C', 'ENDMARK']],
  ['a FloatBarrier with no float held', doc('article', '\\usepackage{placeins}', String.raw`PARA-A \filler{a}{3}

\FloatBarrier

PARA-C \filler{c}{3} ENDMARK`), ['PARA-A', 'PARA-C', 'ENDMARK']],
  ['placeins [section] after two queued floats', doc('article', '\\usepackage[section]{placeins}', twoFloats + '\n\\section{NEXTSEC}\n\nPARA-C \\filler{c}{12} ENDMARK'),
    ['FIGB1', 'FIGB2', 'NEXTSEC', 'PARA-C', 'ENDMARK']],
  ['a FloatBarrier holding a bottom float', doc('article', '\\usepackage{placeins}', String.raw`PARA-A \filler{a}{6}

\begin{figure}[b]
\centering
\rule{5cm}{3cm}
\caption{FIGBOT}
\end{figure}

PARA-B \filler{b}{2}

\FloatBarrier

PARA-C \filler{c}{4} ENDMARK`), ['FIGBOT', 'PARA-B', 'PARA-C', 'ENDMARK']],
  ['suppressfloats[t] keeps a float off the top', doc('article', '', String.raw`PARA-A \filler{a}{6}

\suppressfloats[t]
\begin{figure}[tb]
\centering
\rule{5cm}{3cm}
\caption{FIGSUP}
\end{figure}

PARA-B \filler{b}{2} ENDMARK`), ['PARA-A', 'FIGSUP', 'PARA-B', 'ENDMARK']],
  // (#130, audit) \suppressfloats read in a paragraph applies to the page the
  // paragraph starts on: crossing onto the next page, the float after it
  // still takes that page's top; on one page, it stays off that page's top
  ['suppressfloats[t] in a paragraph that crosses a page', doc('article', '', String.raw`PARA-A \filler{a}{20} AEND

PARA-X \filler{x}{12} XMID \suppressfloats[t] \filler{y}{3} XEND

\begin{figure}[t]
\centering\rule{5cm}{2cm}
\caption{FIGS1 caption}
\end{figure}

PARA-C \filler{c}{60} CEND

PARA-D \filler{d}{6} ENDMARK`), ['FIGS1', 'XMID', 'XEND', 'PARA-C', 'ENDMARK']],
  ['suppressfloats[t] in a paragraph on one page', doc('article', '', String.raw`PARA-A \filler{a}{4} AEND

PARA-X \filler{x}{3} XMID \suppressfloats[t] \filler{y}{2} XEND

\begin{figure}[tb]
\centering\rule{5cm}{2cm}
\caption{FIGS2 caption}
\end{figure}

PARA-C \filler{c}{4} ENDMARK`), ['FIGS2', 'XEND', 'PARA-C', 'ENDMARK']],
  // ---- #147: amsart's \@makecaption reads the float type \@xfloat leaves
  // in \@tempcnta: \abovecaptionskip above a figure's caption, none above a
  // table's
  ['amsart figure and table captions', doc('amsart', '', String.raw`PARA-A \filler{a}{3}

\begin{figure}[h]
\centering
\rule{5cm}{2cm}
\caption{FIGA1 caption}
\end{figure}

\begin{table}[h]
\centering
\caption{TABA1 caption}
\begin{tabular}{cc}CELLA & b\\ c & d\end{tabular}
\end{table}

PARA-B \filler{b}{3} ENDMARK`), ['FIGA1', 'TABA1', 'CELLA', 'PARA-B', 'ENDMARK']],
  // ---- #147: rotating's sidewaysfigure is a float \textheight tall, turned
  // inside its box: it takes a float page of its own, and the figure after
  // it waits behind it
  ['a sidewaysfigure', doc('article', '\\usepackage{rotating}', String.raw`PARA-A \filler{a}{4} AEND

\begin{sidewaysfigure}
\centering\rule{8cm}{4cm}
\caption{FIGSW caption}
\end{sidewaysfigure}

PARA-B \filler{b}{6} BEND

\begin{figure}[htbp]
\centering
\rule{5cm}{2cm}
\caption{FIGN2 caption}
\end{figure}

PARA-C \filler{c}{6} ENDMARK`), ['AEND', '#FIGSW', 'BEND', 'FIGN2', 'PARA-C', 'ENDMARK']],
  // twoside, it turns by the parity of the page the aux gave it: that page
  // waits for LuaLaTeX's paper
  ['a sidewaysfigure in a twoside document', doc('article', '\\usepackage{rotating}', String.raw`PARA-A \filler{a}{40} AEND

\begin{sidewaysfigure}
\centering\rule{8cm}{4cm}
\caption{FIGSW caption}
\end{sidewaysfigure}

PARA-B \filler{b}{30} BEND

PARA-C \filler{c}{6} ENDMARK`).replace('{article}', '[twoside]{article}'), ['AEND', '!FIGSW', 'BEND', 'ENDMARK']],
  // a float that scales its table (pdf_setmatrix) is drawn as its picture
  ['a float with a resizebox table', doc('article', '\\usepackage{graphicx}', String.raw`PARA-A \filler{a}{4} AEND

\begin{table}[t]
\centering
\caption{TABRZ caption}
\resizebox{\linewidth}{!}{\begin{tabular}{lll}CELLRZ & b & c\\ d & e & f\end{tabular}}
\end{table}

PARA-B \filler{b}{6} ENDMARK`), ['AEND', '#TABRZ', '#CELLRZ', 'PARA-B', 'ENDMARK']],
  // a breakable box that starts on the next page leaves its before-skip on
  // this one, between the text and the bottom figure
  ['a bottom figure on the page a breakable box leaves', doc('article', '\\usepackage[most]{tcolorbox}', String.raw`PARA-A \filler{a}{20} AEND

\begin{figure}[b]
\centering
\rule{5cm}{3cm}
\caption{FIGK1 caption}
\end{figure}

\begin{tcolorbox}[breakable,title=BOXTITLE]
PARA-B \filler{b}{80} BOXEND
\end{tcolorbox}

PARA-C \filler{c}{4} ENDMARK`), ['AEND', 'FIGK1', 'PARA-C', 'ENDMARK']],
  // multicol puts a figure* on \@deferlist: the next page's top takes it,
  // after the columns (the isolated compile of the multicols keeps it)
  ['a figure* in multicols', doc('article', '\\usepackage{multicol}', String.raw`PARA-A \filler{a}{4} AEND

\begin{multicols}{2}
PARA-B \filler{b}{10} BEND
\begin{figure*}[t]
\centering
\rule{5cm}{3cm}
\caption{FIGM1 caption}
\end{figure*}
PARA-D \filler{d}{10} DEND
\end{multicols}

PARA-C \filler{c}{6} ENDMARK`), ['AEND', '#FIGM1', 'PARA-C', 'ENDMARK']],
  // ... and when the columns go on to the next page, its top takes the
  // figure* above them
  ['a figure* in multicols that cross a page', doc('article', '\\usepackage{multicol}', String.raw`PARA-A \filler{a}{4} AEND

\begin{multicols}{2}
PARA-B \filler{b}{34} BEND
\begin{figure*}[t]
\centering
\rule{5cm}{3cm}
\caption{FIGM1 caption}
\end{figure*}
PARA-D \filler{d}{4} DEND
\end{multicols}

PARA-C \filler{c}{6} ENDMARK`), ['AEND', '#FIGM1', 'PARA-C', 'ENDMARK']],
  // ---- #147 (audit 18): the audit's reproductions, one sentence repeated
  // rotfloat's [H] sidewaysfigure is set where it stands, past the float
  // capture, and turned there: the rescue shows its turned picture
  ['an [H] sidewaysfigure of rotfloat', said19('article', 'rotfloat', String.raw`Beforemark ${said(2)}Firstend.

\begin{sidewaysfigure}[H]
\centering
\begin{tabular}{lr}Windmark & 32\\Rainmark & 54\end{tabular}
\caption{Copper measurements}
\end{sidewaysfigure}

Aftermark ${said(2)}Lastend.`), ['Firstend', '@Copper', '@Windmark', 'Lastend']],
  // ... and so is one made [H] another way than on its line: by
  // \floatplacement, or by a wrapper environment or macro (Astra 24)
  ...[
    ['made [H] by \\floatplacement', '\\floatplacement{figure}{H}', (fig) => fig],
    ['in an [H] wrapper environment', '\\newenvironment{rotfig}{\\begin{sidewaysfigure}[H]}{\\end{sidewaysfigure}}',
      (fig) => fig.replace(/sidewaysfigure/g, 'rotfig')],
    ['in an [H] wrapper macro', '\\newcommand{\\rotfig}[1]{\\begin{sidewaysfigure}[H]#1\\end{sidewaysfigure}}',
      (fig) => fig.replace('\\begin{sidewaysfigure}', '\\rotfig{').replace('\n\\end{sidewaysfigure}', '}')],
  ].map(([name, preamble, use]) => [`a sidewaysfigure of rotfloat ${name}`, said19('article', 'rotfloat', String.raw`Beforemark ${said(2)}Firstend.

${use(String.raw`\begin{sidewaysfigure}
\centering
\begin{tabular}{lr}Windmark & 32\\Rainmark & 54\end{tabular}
\caption{Copper measurements}
\end{sidewaysfigure}`)}

Aftermark ${said(2)}Lastend.`).replace('\\begin{document}', `${preamble}\n\\begin{document}`), ['Firstend', '@Copper', '@Windmark', 'Lastend']]),
  // a [p] figure still waits when the figure* the columns left arrives: the
  // figure* waits behind it, and the end of the document gives both a float
  // page, in their order
  ['a [p] figure waiting before a figure* in multicols', said19('article', 'multicol', String.raw`Beforemark ${said(31)}Firstend.

\begin{figure}[p]
\centering
\rule{4cm}{45mm}
\caption{Ruby}
\end{figure}

\begin{multicols}{2}
Colstart ${said(3)}
\begin{figure*}[t]
\centering
\rule{42mm}{23mm}
\caption{Copper measurements}
\end{figure*}
Coltail ${said(19)}Colend.
\end{multicols}

Aftermark ${said(11)}Lastend.`), ['Firstend', 'Ruby', '#Copper', '@Colend', 'Aftermark', 'Lastend']],
  // pictures made at the odd page's margin: on an even page of a twoside
  // document LaTeX sets them at \evensidemargin, and that page waits for
  // LuaLaTeX's paper (a fixed-turn sidewaysfigure; the figure* and table*
  // of multicols); on an odd page they are drawn
  ['a fixed-turn sidewaysfigure on an even page of a twoside document', said19('[twoside]article', '[figuresright]rotating', String.raw`Beforemark ${said(8)}Firstend.

\begin{sidewaysfigure}
\centering
\rule{42mm}{23mm}
\caption{Copper measurements}
\end{sidewaysfigure}

\begin{sidewaystable}
\centering
\caption{Gaugemark}
\begin{tabular}{lr}Windmark & 32\\Rainmark & 54\end{tabular}
\end{sidewaystable}

Aftermark ${said(12)}Lastend.`), ['Firstend', '!Copper', '#Gaugemark', 'Lastend']],
  ['a figure* in multicols on an even page of a twoside document', said19('[twoside]article', 'multicol', String.raw`Beforemark ${said(3)}Firstend.

\begin{multicols}{2}
Colstart ${said(6)}
\begin{figure*}[t]
\centering
\rule{42mm}{23mm}
\caption{Copper measurements}
\end{figure*}
Colmiddle ${said(3)}
\begin{table*}[t]
\centering
\begin{tabular}{lr}Windmark & 32\\Rainmark & 54\end{tabular}
\caption{Gaugemark}
\end{table*}
Coltail ${said(6)}Colend.
\end{multicols}

Aftermark ${said(16)}Lastend.`), ['Firstend', '@Colend', 'Lastend', '!Copper', '!Gaugemark']],
];

for (const [name, source, markers] of cases) {
  test(`provisional paper as LuaLaTeX's: ${name}`, { skip: !texReady && 'lualatex not installed' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-floats-'));
    try {
      await samePaper(root, name.replace(/[^A-Za-z0-9]+/g, '-'), source, markers);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// a multicols below a [!t] figure, its figure* taken to the next page: its
// split at its place on the page is rejected (iso-result.js: not split for
// the rooms the figure leaves it)
const tightMulticols = said19('article', 'multicol', String.raw`Beforemark ${said(33)}Firstend.

\begin{figure}[!t]
\centering
\rule{4cm}{90mm}
\caption{Ruby}
\end{figure}

\begin{multicols}{2}
Colstart ${said(3)}
\begin{figure*}[t]
\centering
\rule{42mm}{23mm}
\caption{Copper measurements}
\end{figure*}
Coltail ${said(70)}Colend.
\end{multicols}

Aftermark ${said(3)}Lastend.`);

// ---- #147 (audit 18): the exact compile of an edited multicols figure*
// fails (its re-split does not fit the rooms the page gives it): the picture
// of the old caption is not drawn as the current text, its page waits for
// the exact paper (rescue-block.js outdateFailedPictures)
test('an edited figure* whose exact compile fails shows no old caption as current', { skip: !texReady && 'lualatex not installed' }, async () => {
  const source = tightMulticols;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-floats-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'engine') });
  engine.canonical.schedule = () => {};
  try {
    await engine.open(source);
    await drain(engine, 120_000);
    const at = source.indexOf('Copper');
    await engine.edit(at, at + 'Copper'.length, 'Nickel');
    await drain(engine, 120_000);
    const block = engine.blocks.find((b) => b.text.includes('\\begin{multicols}'));
    assert.ok(block, 'the multicols block');
    const ofBlock = (key) => key === block.id || key.startsWith(`${block.id}#`) || key.startsWith(`${block.id}@`);
    const pictures = [];
    const old = [];
    for (const dl of engine.getDisplayLists()) {
      for (const c of dl.commands) {
        if (c.op !== 'chunk' || !ofBlock(c.chunk ?? '')) continue;
        pictures.push(c.chunk);
        if (c.st) continue;
        // the words of the picture drawn as current (its page of the
        // isolated compile's PDF)
        const meta = engine.chunks.get(c.chunk);
        const page = String(meta?.editPage ?? 1);
        const words = meta?.editPdf
          ? spawnSync('pdftotext', ['-f', page, '-l', page, '-', '-'], { input: meta.editPdf }).stdout.toString()
          : '';
        if (/Copper/.test(words)) old.push(`page ${dl.page}: ${c.chunk}`);
      }
    }
    assert.ok(pictures.length, 'the multicols is drawn from its pictures');
    assert.deepEqual(old, [], 'a picture of the old caption drawn as the current text');
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ... and opened, the same block keeps the split compiled before its place
// was known (page offset 0, no rooms) when its split at its place is
// rejected: those pictures are not this page's (the columns began 10bp low
// and broke where LaTeX does not), so they are not drawn as current either
// (rescue-block.js outdateFailedPictures; external-tight of the audit)
test('a multicols whose split at its place is rejected draws no split made for another place', { skip: !texReady && 'lualatex not installed' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-floats-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'engine') });
  engine.canonical.schedule = () => {};
  try {
    await engine.open(tightMulticols);
    await drain(engine, 120_000);
    const exact = exactLines(path.join(root, 'exact'), tightMulticols);
    const [hit] = markerHits(exact, 'Colstart');
    assert.ok(hit, 'Colstart on LuaLaTeX\'s paper');
    const block = engine.blocks.find((b) => b.text.includes('\\begin{multicols}'));
    assert.ok(block, 'the multicols block');
    const ofBlock = (key) => key === block.id || key.startsWith(`${block.id}#`) || key.startsWith(`${block.id}@`);
    let pictures = 0;
    const off = [];
    for (const dl of engine.getDisplayLists()) {
      for (const c of dl.commands) {
        if (c.op !== 'chunk' || !ofBlock(c.chunk ?? '')) continue;
        pictures++;
        if (c.st) continue;
        // the picture's words where the page draws them (its page of the
        // isolated compile's PDF, moved as the chunk command moves it)
        const meta = engine.chunks.get(c.chunk);
        if (!meta?.editPdf) continue;
        const page = String(meta.editPage ?? 1);
        const html = spawnSync('pdftotext', ['-f', page, '-l', page, '-bbox', '-', '-'], { input: meta.editPdf }).stdout.toString();
        for (const m of html.matchAll(/<word [^>]*yMax="([\d.]+)">Colstart<\/word>/g)) {
          const y = Number(m[1]) + c.y - (c.sy ?? 0) - (meta.editY ?? 0);
          if (y < c.y - 1 || y > c.y + c.h + 1) continue;
          if (dl.page !== hit.page || Math.abs(y - hit.y) > 3) off.push(`p${dl.page}@${y.toFixed(1)}, LuaLaTeX p${hit.page}@${hit.y}`);
        }
      }
    }
    assert.ok(pictures, 'the multicols is drawn from its pictures');
    assert.deepEqual(off, [], 'Colstart drawn as current where LuaLaTeX does not print it');
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});
