// tex64-internal #139: between a canonical generation landing and its
// binding (bindSettledFurniture, which waits for the engine to be idle), the
// status said done for a moment and then working again while the bands were
// checked. A generation the engine will bind is counted as pending furniture
// already (canonical-arrival.js bindingDue, engine-v3.js hfPending), and only
// such a one: a generation of another revision, another page count, a layout
// whose header map has not landed, or one already bound for this layout is
// not, so the status never waits for a binding nobody will make.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { texReady } from './helpers/paper-compare.js';
import { bindingDue } from '../engine/checkpoint/canonical-arrival.js';
import { rootKey } from '../engine/checkpoint/header-scheduler.js';

function engineWith(overrides = {}) {
  const pages = [{ number: 1, draw: [] }, { number: 2, draw: [] }];
  const engine = {
    opening: null, mode: 'structured', previewPolicy: 'structured', tateExact: false,
    srcRev: 7, pages, file: 'main.tex', rootBoots: 1, preDigest: 'p',
    currentSpecs: { pages, sig: 'layout' },
    hfSig: 'layout',
    canonical: {
      info: () => ({ id: 3, rev: 7, pageCount: 2 }),
      sourceMatches: () => true,
    },
    getSource: () => 'source',
    ...overrides,
  };
  engine.hfIdentity ??= { sig: 'layout', root: rootKey(engine) };
  return engine;
}

test('a generation of this source and layout that is not bound yet is due', () => {
  assert.equal(bindingDue(engineWith()), true);
});

test('nothing is due where no binding will be made', () => {
  assert.equal(bindingDue(engineWith({ canonical: { info: () => ({ id: 3, rev: 6, pageCount: 2 }), sourceMatches: () => true } })), false,
    'another revision');
  assert.equal(bindingDue(engineWith({ canonical: { info: () => ({ id: 3, rev: 7, pageCount: 3 }), sourceMatches: () => true } })), false,
    'another page count');
  assert.equal(bindingDue(engineWith({ hfSig: 'older' })), false, 'the header map of this layout has not landed');
  assert.equal(bindingDue(engineWith({ opening: { rev: 7 } })), false, 'the opening');
  assert.equal(bindingDue(engineWith({ previewPolicy: 'canonical' })), false, 'no resident paper');
  assert.equal(bindingDue(engineWith({ canonical: { info: () => ({ id: 3, rev: 7, pageCount: 2 }), sourceMatches: () => false } })), false,
    'its inputs are not the ones the engine holds');
  assert.equal(bindingDue(engineWith({ canonical: { info: () => ({ id: 3, rev: 7, pageCount: 2, error: 'failed' }), sourceMatches: () => true } })), false,
    'a failed compile');
});

test('a generation bound for this layout is not due again', async () => {
  const { layoutBreaks } = await import('../engine/checkpoint/canonical-arrival.js');
  const engine = engineWith();
  const bound = (sig, root) => new Map([[3, { gen: { layoutSig: sig, root, breaks: layoutBreaks(engine.pages) }, checking: false }]]);
  engine.hfBindings = bound('layout', rootKey(engine));
  assert.equal(bindingDue(engine), false);
  engine.hfBindings = bound('another layout', rootKey(engine));
  assert.equal(bindingDue(engine), true, 'bound for another layout: it binds again');
});

// tex64-internal #139: a head or foot band is drawn only while the check of
// the current source proves it (canonical-arrival.js bandShown), as in
// ca21f57. A band the sheet had shown was kept after its check failed while
// text was typed (engine-v3.js #bandStays, removed in Astra audit 5): each of
// audits 1–5 found an edit for which it kept a head of the source before it
// (a title an argument stores, an lrbox, a later sheet's \nameref, an active
// `*`, the first word an \everypar hook reads, a \pageref the typed text
// moved).
const lorem = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}${i + 1} The quick brown fox jumps over the lazy dog and keeps running through the long field.`).join(' ');

/** Opens `text` and waits until the exact paper of this source has landed
 * and the head band of sheet 1 is shown (on a loaded machine the opening
 * and its exact compile can take minutes: wait for them, not for a fixed
 * time). */
async function openWithHead(t, text) {
  const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
  const { drain } = await import('../tools/harness.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-hf-stays-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  await engine.open(text);
  await drain(engine, 600_000);
  const head = () => !!engine.getDisplayLists()[0]?.commands.some((c) => c.op === 'chunk' && c.chunk === '__hf-1-h');
  const until = Date.now() + 600_000;
  while ((engine.opening || engine.hfPending || engine.canonical.info()?.rev !== engine.srcRev || !head()) && Date.now() < until) await sleep(200);
  assert.ok(head(), 'the head of sheet 1 is shown from the exact page before the typing');
  return { engine, head };
}

// What typing in the running text does to a head with a rule, as it is
// (tex64-internal #139 stays open): the band the opening's exact page drew
// goes with the first key, as in ca21f57, and is drawn again only when a
// check of the typed source proves it. Measured in Astra audit 5's round, on
// ca21f57 and here alike: no key of the 12 had the band, nor had the sheet
// 180 s after the exact paper of the typed source landed. While a band the
// sheet had shown was kept, it stayed through the keys.
test('a head band with a rule goes with the first key typed in the running text, as in ca21f57', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const text = String.raw`\documentclass{article}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\renewcommand{\headrulewidth}{0.4pt}
\renewcommand{\sectionmark}[1]{\markboth{#1}{#1}}
\fancyhead[L]{\leftmark}
\fancyfoot[C]{Sheet \thepage}
\begin{document}
\section{Alpha lesson}
${lorem('a', 30)}

${lorem('b', 20)} TYPEHERE ${lorem('c', 10)}

${lorem('d', 40)}
\end{document}
`;
  const { engine, head } = await openWithHead(t, text);
  const missing = [];
  let at = engine.getSource().indexOf('TYPEHERE') + 'TYPEHERE'.length;
  for (let k = 0; k < 12; k++) {
    await engine.edit(at, at, 'x');
    at++;
    if (!head()) missing.push(`TYPEHERE+${k + 1}`);
    await sleep(150);
  }
  t.diagnostic(`keys without the head: ${missing.length ? missing.join(' ') : 'none'}`);
  assert.equal(missing[0], 'TYPEHERE+1', 'the band goes with the first key, as in ca21f57 (tex64-internal #139)');
});

// (Astra audit of #139) letters typed in the argument of a command that may
// store them rather than print them: `\issuedfor{Spring}` → `{Springfield}`,
// where \issuedfor \gdef's what the head prints. The band goes with the
// keystroke, as in ca21f57. It stayed, still reading "Spring", until the
// exact paper came.
test('a head band goes when letters are typed in an argument the head may read', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const text = String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\newcommand{\editionname}{Draft}
\newcommand{\issuedfor}[1]{\gdef\editionname{#1}}
\fancyhead[L]{Field report --- \editionname}
\begin{document}
\issuedfor{Spring}
\section*{Field observations}
${lorem('a', 20)}

${lorem('b', 40)}
\end{document}
`;
  const { engine, head } = await openWithHead(t, text);
  const at = text.indexOf('{Spring}') + '{Spring'.length;
  await engine.edit(at, at, 'field');
  assert.equal(head(), false, 'the head reading the argument is withdrawn at once');
});

// (Astra audit 2 of #139) letters in a starred command's argument, in an
// `lrbox` the head prints, and in any argument at all (`\textbf`) withdraw
// the band with the keystroke, as ca21f57 did. The first two kept "Spring"
// until the exact paper came.
const storedDoc = (head, body) => String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\newcommand{\editionname}{Draft}
\NewDocumentCommand{\issuedfor}{s m}{\IfBooleanF{#1}{#2}\gdef\editionname{#2}}
\newsavebox{\reportbox}
\fancyhead[L]{Field report --- ${head}}
\begin{document}
${body}
\section*{Field observations}
${lorem('a', 20)} \textbf{bold BOLDHERE words} ${lorem('b', 4)}

${lorem('c', 40)}
\end{document}
`;
const storedCases = [
  ['a starred command\'s argument', storedDoc('\\editionname', '\\issuedfor*{Spring}'), '{Spring', 'field'],
  ['an lrbox the head prints', storedDoc('\\usebox{\\reportbox}', '\\begin{lrbox}{\\reportbox}Spring\\end{lrbox}'), '}Spring', 'field'],
  ['an argument printed where it stands', storedDoc('\\editionname', '\\issuedfor{Spring}'), 'BOLDHERE', 'x'],
];
for (const [name, text, anchor, typed] of storedCases) {
  test(`a head band goes when letters are typed in ${name}`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const { engine, head } = await openWithHead(t, text);
    const at = text.indexOf(anchor) + anchor.length;
    await engine.edit(at, at, typed);
    assert.equal(head(), false, 'the band is withdrawn with the keystroke');
  });
}

// (Astra audit 3 of #139) the stored title, as an optional argument that
// runs across lines past a commented `]`, and in an `lrbox` a macro opens
// (`\starttitle`), on its line or in a paragraph of its own after it: the
// band goes with the keystroke, as ca21f57's did. It kept "Spring" until the
// exact paper came.
const titleDoc = (preamble, head, body) => String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\newcommand{\editionname}{Draft}
${preamble}
\fancyhead[L]{Field report --- ${head}}
\begin{document}
${body}
\section*{Field observations}
${lorem('a', 20)}

${lorem('c', 40)}
\end{document}
`;
const boxed = String.raw`\newsavebox{\reportbox}
\newcommand{\starttitle}{\begin{lrbox}{\reportbox}}\newcommand{\stoptitle}{\end{lrbox}}`;
const titleCases = [
  ['an optional argument across lines, past a commented `]`',
    titleDoc(String.raw`\newcommand{\issuedfor}[1][Draft]{\gdef\editionname{#1}}`, '\\editionname', '\\issuedfor[Western % formerly West]\nNorthern Spring]')],
  ['an lrbox a macro opened on its line', titleDoc(boxed, '\\usebox{\\reportbox}', '\\starttitle Northern district Spring\\stoptitle')],
  ['a paragraph of an lrbox a macro opened before it', titleDoc(boxed, '\\usebox{\\reportbox}', '\\starttitle\n\nNorthern district Spring\n\n\\stoptitle')],
];
for (const [name, text] of titleCases) {
  test(`a head band goes when the stored title is typed in ${name}`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const { engine, head } = await openWithHead(t, text);
    const at = text.indexOf('Spring') + 'Spring'.length;
    await engine.edit(at, at, 'field');
    assert.equal(head(), false, 'the band is withdrawn with the keystroke');
  });
}

// (Astra audit 4 of #139) the edit withdraws every sheet's band, as ca21f57
// did: a section title typed on the last sheet is what sheet 1's head prints
// through `\nameref`; it kept "Spring" until the exact paper came. And
// backspacing an active `*` that set the head to "Provisional" left it there.
const laterTitle = String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\usepackage{nameref}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\fancyhead[L]{Field report --- \nameref{site}}
\begin{document}
\section*{Field observations}
${lorem('a', 20)}

${lorem('c', 40)}

\clearpage
\section{Spring}\label{site}
The final station records are listed below.
\end{document}
`;
test('a head band goes when a later sheet\'s title an earlier head prints is typed', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const { engine, head } = await openWithHead(t, laterTitle);
  const at = laterTitle.indexOf('{Spring}') + '{Spring'.length;
  await engine.edit(at, at, 'field');
  assert.equal(head(), false, 'the band of sheet 1 is withdrawn with the keystroke');
});

const provisional = String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\newcommand{\editionname}{Draft}
\fancyhead[L]{Field report --- \editionname}
\catcode` + '`' + String.raw`\*=13
\def*{\gdef\editionname{Provisional}\textsuperscript{\textasteriskcentered}}
\begin{document}
\gdef\editionname{Confirmed}
\section{Field observations}

${lorem('a', 3)} Spring* ${lorem('b', 17)}

${lorem('c', 40)}
\end{document}
`;
test('a head band goes when a character is deleted, as an active one may be', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const { engine, head } = await openWithHead(t, provisional);
  const at = provisional.indexOf('Spring*') + 'Spring'.length;
  await engine.edit(at, at + 1, '');
  assert.equal(head(), false, 'the band is withdrawn with the keystroke');
});

// (Astra audit 5 of #139) two insertions of plain prose kept a head of the
// source before them while a band the sheet had shown was kept: the final
// `n` of "Kaiserslauter", the first word an \everypar hook stores for the
// head ("Site register --- Kaiserslauter"), and a paragraph of prose that
// moves the \label a head's \pageref reads to the next sheet ("site
// inventory on page 1"). Sheet 1's band goes with the keystroke, as in
// ca21f57. (Astra's documents, sentence for sentence)
const S = 'The survey team visited the upper valley and checked the marks on each of the old boundary stones.';
const E = 'The entries below record the observations made during the second visit to the eastern ridge.';
const A = 'During the afternoon the field crew compared the samples with the notes kept at the station.';
const survey = (units, last = true) => [...Array.from({ length: units }, () => `${S} ${E} ${A}`), ...(last ? [S] : [])].join(' ');
const spring = survey(3).replace('the marks on', 'the marks in Spring on');
const surveyDoc = (head, defs, body) => String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\newcommand{\editionname}{Draft}
${defs}
\fancyhead[L]{${head}}
\begin{document}
${body}
\end{document}
`;
const stationRegister = surveyDoc('Site register --- \\editionname', String.raw`\def\stationentry#1 {\everypar{}\gdef\editionname{#1}\textbf{#1} }
\newcommand{\newstation}{\everypar{\stationentry}}`, String.raw`\gdef\editionname{Site notes}
\section*{Survey stations}

\newstation

Kaiserslauter Germany

${spring}

${survey(3, false)}


${survey(9)}
${survey(9)}

${survey(9)}
`);
const inventoryPages = surveyDoc('Field report --- site inventory on page \\pageref{inventory}',
  String.raw`\NewDocumentCommand{\issuedfor}{s m}{\IfBooleanF{#1}{#2}\gdef\editionname{#2}}`, String.raw`\issuedfor*{Summer}
\section*{Field observations}


${spring}

${survey(3, false)}


${survey(6, false)} 

\noindent\textbf{Site inventory.}\label{inventory} ${survey(3)}
${survey(9)}

${survey(9)}
`);
const inventoryProse = ' The crew also inspected the old stone wall along the north field. They measured the distance between markers and checked the inscriptions against the map. At the second gate the foundations were visible beneath the roots of a fallen tree. Both courses of stone continued east of the path. The lower course could be traced as far as the bend in the stream. Farther downstream the bank had collapsed and the water covered the remaining stones. On the return walk the crew photographed the gate from the lane and from the meadow. The photographs include a scale and a card giving the date of the visit. The plan in the archive shows a second entrance near the orchard. No trace of that entrance was visible from the lane. Access from the orchard will be needed to establish its position.';
const auditFive = [
  ['a letter is typed in the first word an \\everypar hook stores for the head', stationRegister, 'Kaiserslauter', 'n'],
  ['typed prose moves the label a head\'s \\pageref reads to the next sheet', inventoryPages, 'in Spring on each of the old boundary stones.', inventoryProse],
];
for (const [name, text, anchor, typed] of auditFive) {
  test(`a head band goes when ${name}`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const { engine, head } = await openWithHead(t, text);
    const at = text.indexOf(anchor) + anchor.length;
    await engine.edit(at, at, typed);
    assert.equal(head(), false, 'the band of sheet 1 is withdrawn with the keystroke');
  });
}
