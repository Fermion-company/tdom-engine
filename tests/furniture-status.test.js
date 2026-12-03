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
test('a shown head band stays while typing and goes when its mark changes', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
  const { drain } = await import('../tools/harness.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-hf-stays-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  const lorem = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}${i + 1} The quick brown fox jumps over the lazy dog and keeps running through the long field.`).join(' ');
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

${lorem('b', 20)} TYPEHERE ${lorem('c', 10)}

${lorem('d', 40)}
\end{document}
`;
  await engine.open(text);
  await drain(engine, 120_000);
  const until = Date.now() + 90_000;
  while ((engine.opening || engine.hfPending || engine.canonical.info()?.rev !== engine.srcRev) && Date.now() < until) await sleep(200);
  const head = () => engine.getDisplayLists()[0].commands.some((c) => c.op === 'chunk' && c.chunk === '__hf-1-h');
  assert.ok(head(), 'the head of sheet 1 is shown from the exact page before the typing');
  let at = text.indexOf('TYPEHERE') + 'TYPEHERE'.length;
  const missing = [];
  for (let k = 0; k < 12; k++) {
    await engine.edit(at, at, 'x');
    at++;
    if (!head()) missing.push(k + 1);
    await sleep(150);
  }
  assert.deepEqual(missing, [], 'the head stays through the typing');
  // the mark the head prints changes: its band goes with the keystroke
  text = engine.getSource();
  const titleAt = text.indexOf('Alpha lesson');
  await engine.edit(titleAt, titleAt, 'Z');
  assert.equal(head(), false, 'a head whose mark changed is withdrawn at once');
});
