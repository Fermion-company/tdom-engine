import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { resetOpenState } from '../engine/checkpoint/open-state.js';
import { prepareUpdate } from '../engine/checkpoint/update-prepare.js';
import { codeLiterals, kkluaverbLiterals, kkluaverbPreamble } from '../engine/checkpoint/kkluaverb.js';

// tex64-internal #150: a 435-page expl3 book went opaque because a listing
// it shows in a KKluaverb literal (\KKcodeS ... \KKcodeE) uses
// \AddToHookNext{shipout/background}. The scanner reads such a literal as
// text before TeX reads the line (KKluaverb.lua scanner_for_verb).

const LOADED = { pairs: [['|', '|']] };
const HOOK = String.raw`\AddToHookNext{shipout/background}{\put(0,0){X}}`;

test('a \\KKcodeS literal is found as the scanner reads it: to the first \\KKcodeE that the escape does not make text', () => {
  const text = [String.raw`Before \KKcodeS+`, HOOK, String.raw`\\KKcodeE is text`, String.raw`\KKcodeE after.`].join('\n');
  const { zones, open } = codeLiterals(text);
  assert.equal(open, false);
  assert.deepEqual(zones, [[text.indexOf(String.raw`\KKcodeS`), text.lastIndexOf(String.raw`\KKcodeE`) + 8]]);
  // (a \KKcodeE at the start of a line is never escaped by the line before)
  const next = ['\\KKcodeS a\\', '\\KKcodeE'].join('\n');
  assert.deepEqual(codeLiterals(next).zones, [[0, next.length]]);
  assert.equal(codeLiterals(String.raw`\KKcodeS never closed`).open, true);
});

test('the gates read a block without its literals, offsets and lines kept, only where the reading is certain', () => {
  const block = [String.raw`\KKcodeS`, HOOK, String.raw`\KKcodeE and \KKverb|\relax| text`].join('\n');
  const literals = kkluaverbLiterals(LOADED, '', [block]);
  assert.ok(literals);
  const masked = literals.mask(block);
  assert.equal(masked.length, block.length);
  assert.equal(masked.split('\n').length, 3);
  assert.doesNotMatch(masked, /AddToHookNext|KKcodeS|KKcodeE/);
  assert.match(masked, /and \\KKverb\|\\relax\| text$/);

  const uncertain = (blocks, facts = LOADED) => assert.equal(kkluaverbLiterals(facts, '', blocks), null, blocks.join(' / '));
  // the package not loaded
  uncertain([block], null);
  // the scanner turned off, or its state reached, outside a literal
  for (const off of [String.raw`\KKvScanOff`, String.raw`\KKvOpChange{enabled=false}`, String.raw`\directlua{KKLuaVerb.enabled = false}`,
    String.raw`\csname KKvOpChange\endcsname{enabled=false}`, String.raw`\pgfkeys{/kklv/enabled=false}`, String.raw`\KKvSetCodeEscape{!}`,
    String.raw`\KKvSetDelims{#1}{#2}`, String.raw`\KKvSpaceVisible`]) {
    uncertain([off, block]);
  }
  // a literal that runs past its block, or a \KKverb that does
  uncertain([String.raw`\KKcodeS`, String.raw`\AddToHook{shipout}{} \KKcodeE`]);
  uncertain([String.raw`\KKverb|open`, block]);
  // a \KKcodeS that is text of a \KKverb literal does not open one: what
  // follows its \KKverb runs
  uncertain([String.raw`\KKverb|\KKcodeS| ${HOOK} \KKcodeE`]);
  // … with the delimiters the document sets as well
  uncertain([String.raw`\KKvSetDelims{§}{§}`, String.raw`\KKverb§\KKcodeS§ ${HOOK} \KKcodeE`]);
  // settings that leave the scanner on and reading as it does
  assert.ok(kkluaverbLiterals(LOADED, '', [String.raw`\KKvOpChange{color=red, font=\ttfamily}`, String.raw`\KKvSetDelims{§}{§}`, block]));
});

test('the project loads KKluaverb from its preamble or a package of its own, outside braces, and sets nothing that changes the scanner', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tdom-kkluaverb-pre-'));
  try {
    mkdirSync(path.join(dir, 'styles'));
    writeFileSync(path.join(dir, 'styles', 'main.sty'), '\\RequirePackage{\n  % trim,\n  xcolor,\n  KKluaverb,\n  tikz\n}\n\\KKvSetDelims{§}{§}\n% \\KKverb|in a comment|\n');
    writeFileSync(path.join(dir, 'styles', 'off.sty'), '\\RequirePackage{KKluaverb}\n\\KKvScanOff\n');
    writeFileSync(path.join(dir, 'styles', 'shows.sty'), '\\RequirePackage{KKluaverb}\n% \\KKcodeS\n');
    const facts = (preamble) => kkluaverbPreamble(`\\documentclass{article}\n${preamble}\n`, { docDir: dir });
    assert.deepEqual(facts('\\usepackage{KKluaverb}'), { pairs: [] });
    assert.deepEqual(facts('\\usepackage{styles/main}'), { pairs: [['§', '§']] });
    assert.equal(facts(''), null);
    assert.equal(facts('% \\usepackage{KKluaverb}'), null);
    assert.equal(facts('\\IfFileExists{KKluaverb.sty}{\\usepackage{KKluaverb}}{}'), null);
    assert.equal(facts('\\usepackage{styles/off}'), null);
    assert.equal(facts('\\usepackage{styles/shows}'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function harness(t, files = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tdom-kkluaverb-gate-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  const engine = new CheckpointEngine({ workDir: path.join(dir, 'work'), docDir: dir });
  const state = { boots: 0, reasons: null };
  const callbacks = {
    expandIncludes: (blocks) => blocks,
    unindexBlock() {},
    scheduleStructuredReprobe() {},
    opaqueUpdate(_label, _timer, reasons) {
      engine.mode = 'opaque';
      engine.modeReasons = reasons;
      engine.preHash = null;
      state.reasons = reasons;
      return { mode: engine.mode };
    },
    async bootRoot() {
      state.boots++;
    },
  };
  t.after(async () => {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const update = async (label) => {
    state.reasons = null;
    await prepareUpdate(engine, { editLabel: label, callbacks, timer: { lap() {} } });
    return state.reasons;
  };
  const open = (source) => {
    resetOpenState(engine, source, 'main.tex');
    return update('open');
  };
  const edit = (from, to) => {
    const source = engine.store.get(engine.file);
    const at = source.indexOf(from);
    assert.ok(at >= 0, from);
    engine.store.applyEdit(engine.file, at, at + from.length, to);
    return update('edit');
  };
  return { engine, open, edit, state };
}

const book = (preamble, body) => [
  '\\documentclass{article}', preamble, '\\begin{document}',
  'A paragraph.', '',
  '\\begin{center}', '\\KKcodeS+', HOOK, '\\KKcodeE', '\\end{center}', '',
  'Then \\KKverb|\\relax| and more.', '',
  body, '',
  'The end.', '\\end{document}', '',
].join('\n');

test('a book that shows an output-routine hook in a KKluaverb literal stays structured; one that runs it does not', async (t) => {
  const h = harness(t, { 'styles/main.sty': '\\RequirePackage{xcolor, KKluaverb}\n' });
  assert.equal(await h.open(book('\\usepackage{styles/main}', 'Plain.')), null);
  assert.equal(h.engine.mode, 'structured');

  // a hook the document runs, outside the literal: opaque, as before
  const runs = String.raw`\AddToHookNext{shipout/background}{\put(0,0){Y}}`;
  const ran = await h.edit('Plain.', runs);
  assert.ok(ran?.some((reason) => /shipout|output-hook/.test(reason)), String(ran));
  assert.equal(await h.edit(runs, 'Plain.'), null);

  // the scanner turned off in the body: every block is read again as TeX
  const off = await h.edit('Plain.', '\\KKvOpChange{enabled=false}');
  assert.ok(off?.some((reason) => /shipout|output-hook/.test(reason)), String(off));
  assert.equal(await h.edit('\\KKvOpChange{enabled=false}', 'Plain.'), null);
  assert.equal(h.engine.mode, 'structured');
});

test('without KKluaverb, or with a \\KKcodeS a \\KKverb literal holds, the book is judged as TeX reads it', async (t) => {
  const h = harness(t);
  const plain = await h.open(book('', 'Plain.'));
  assert.ok(plain?.some((reason) => /shipout|output-hook/.test(reason)), String(plain));

  const g = harness(t);
  const held = await g.open(book('\\usepackage{KKluaverb}', String.raw`\KKverb|\KKcodeS| ${HOOK} \KKcodeE`));
  assert.ok(held?.some((reason) => /shipout|output-hook/.test(reason)), String(held));
});
