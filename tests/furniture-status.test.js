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

// tex64-internal #139 (the owner's rule for it): while the author types, a
// head or foot band the sheet has already shown stays as long as what that
// head and foot are made from has not changed (engine-v3.js #bandStays,
// `hfInputs` since); one whose inputs changed goes at once. A head with a
// rule is drawn only from a band; withdrawn until re-verified, it went from
// the first keystroke after a Build or an opening until the typing stopped.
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

test('a shown head band stays while typing and goes when its mark changes', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  let text = String.raw`\documentclass{article}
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

${lorem('b', 20)} TYPEHERE ${lorem('c', 10)} \textbf{bold BOLDHERE words} ${lorem('e', 4)}

${lorem('d', 40)}
\end{document}
`;
  const { engine, head } = await openWithHead(t, text);
  const missing = [];
  // prose typed in the paragraph, then in an argument that prints where it
  // stands (\textbf)
  for (const mark of ['TYPEHERE', 'BOLDHERE']) {
    let at = engine.getSource().indexOf(mark) + mark.length;
    for (let k = 0; k < 6; k++) {
      await engine.edit(at, at, 'x');
      at++;
      if (!head()) missing.push(`${mark}+${k + 1}`);
      await sleep(150);
    }
  }
  assert.deepEqual(missing, [], 'the head stays through the typing');
  // the mark the head prints changes: its band goes with the keystroke
  text = engine.getSource();
  const titleAt = text.indexOf('Alpha lesson');
  await engine.edit(titleAt, titleAt, 'Z');
  assert.equal(head(), false, 'a head whose mark changed is withdrawn at once');
});

// (Astra audit of #139) letters typed in the argument of a command that may
// store them rather than print them: `\issuedfor{Spring}` → `{Springfield}`,
// where \issuedfor \gdef's what the head prints. The edit is prose, but not
// printed body text (printed-edit.js): the band goes with the keystroke, as
// in ca21f57. It stayed, still reading "Spring", until the exact paper came.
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

// The rule's lexical side (printed-edit.js): where typed letters are printed
// body text, and where they may be stored instead.
test('printed body text: where typing is known to print', async () => {
  const { printedAt, printedProseEdit } = await import('../engine/checkpoint/printed-edit.js');
  // (‸: where the letters are typed)
  const at = (src) => printedAt(src.replace('‸', ''), 0, src.indexOf('‸'));
  assert.equal(at('Some words ‸ here.'), true, 'the block\'s own level');
  assert.equal(at('Some \\textbf{bold ‸ words} here.'), true, 'an argument printed where it stands');
  assert.equal(at('A {\\bfseries plain ‸ group} here.'), true, 'a plain group');
  assert.equal(at('A \\footnote{note ‸ text} and \\emph{x}.'), true, 'a footnote');
  assert.equal(at('Text % a comment ‸ here\nmore'), true, 'a comment');
  assert.equal(at('\\begin{verbatim}\n\\renewcommand{\\rightmark}{X‸}\n\\end{verbatim}'), true, 'a verbatim body');
  assert.equal(at('See \\verb|\\foo{x‸| here.'), true, 'inside \\verb');
  assert.equal(at('\\issuedfor{Spring‸}'), false, 'an argument a command may store');
  assert.equal(at('\\issuedfor{\\textbf{Spr‸ing}}'), false, 'a printing argument inside a storing one');
  assert.equal(at('\\section{Alpha ‸ lesson}'), false, 'a sectioning title (marks)');
  assert.equal(at('\\item[lab‸el] text'), false, 'an optional argument');
  assert.equal(at('\\textcolor{red}{wo‸rd}'), false, 'the second argument of a command not known to print it');
  assert.equal(at('\\textbf{a} b \\issuedfor{c} and ‸ more'), true, 'after the arguments are closed');
  assert.equal(at('The \\LaTeX‸ system'), false, 'joining a control word\'s name');
  // the edit context: prose characters, in a block of the edited file (the
  // blocks after the edit)
  const before = 'Intro.\n\n\\issuedfor{Spring}\n\nBody text.';
  const edit = (start, replacement) => {
    const ctx = { file: 'main.tex', start, end: start, replacement, before,
      after: before.slice(0, start) + replacement + before.slice(start) };
    const n = replacement.length;
    const blocks = [[0, 6], [8, 26], [28, 38]].map(([a, b]) => ({ start: a > start ? a + n : a, end: b >= start ? b + n : b }));
    return printedProseEdit(blocks, ctx, 'main.tex');
  };
  assert.equal(edit(before.indexOf('}'), 'field'), false, 'letters in \\issuedfor{...}');
  assert.equal(edit(before.indexOf('text'), 'more '), true, 'letters in the body');
  assert.equal(edit(before.indexOf('text'), '\\x'), false, 'a control sequence typed');
  assert.equal(edit(before.indexOf('Intro') + 2, 'o'), true, 'letters in another block');
});
