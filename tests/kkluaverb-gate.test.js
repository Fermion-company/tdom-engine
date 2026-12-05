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

// (KKluaverb loaded with its own delimiters, in force where the body starts)
const LOADED = { pairs: [['|', '|']], base: ['|', '|'] };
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
    assert.deepEqual(facts('\\usepackage{KKluaverb}'), { pairs: [], base: ['|', '|'] });
    assert.deepEqual(facts('\\usepackage{styles/main}'), { pairs: [['§', '§']], base: null });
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

// Astra round 9: a load TeX does not make, or a file the gates do not read,
// leaves the reading uncertain, and the printed REVIEW COPY stamp was lost.
test('KKluaverb counts as loaded only where the load is made whenever the document is compiled', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tdom-kkluaverb-load-'));
  try {
    const write = (name, text) => {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), text);
    };
    write('styles/main.sty', '\\NeedsTeXFormat{LaTeX2e}\n\\ProvidesPackage{main}\n\\RequirePackage{\n  xcolor,% colour\n  KKluaverb,\n  tikz\n}\n');
    write('exampleprint.sty', '\\RequirePackage{KKluaverb}\n');
    write('inspection.sty', '\\ProvidesPackage{inspection}\n\\endinput\nAn example for the training edition:\n\\usepackage{KKluaverb}\n');
    write('guarded.sty', '\\newif\\ifexamples\n\\ifexamples\n\\RequirePackage{KKluaverb}\n\\fi\n');
    write('chain.sty', '\\RequirePackage{exampleprint}\n');
    const facts = (preamble) => kkluaverbPreamble(`\\documentclass{article}\n${preamble}\n`, { docDir: dir });
    assert.deepEqual(facts('\\usepackage{styles/main}'), { pairs: [], base: ['|', '|'] });
    assert.deepEqual(facts('\\usepackage{chain}'), { pairs: [], base: ['|', '|'] });
    assert.deepEqual(facts('\\usepackage{subfiles}\n\\usepackage{styles/main}\n\\newif\\ifshort\n\\usepackage{tikz}'), { pairs: [], base: ['|', '|'] });
    for (const preamble of [
      '\\newif\\ifshowexamples\n\\ifshowexamples\n\\usepackage{KKluaverb}\n\\fi',
      '\\iffalse\n\\usepackage{KKluaverb}\n\\fi',
      '\\IfFileExists{training-edition.cfg}{\\usepackage{exampleprint}}{}',
      '\\usepackage{inspection}',
      '\\usepackage{guarded}',
      '\\begin{filecontents*}{x.sty}\n\\usepackage{KKluaverb}\n\\end{filecontents*}',
      '\\def\\skip#1\\stop{}\n\\skip\n\\usepackage{KKluaverb}\n\\stop',
      '\\csname iffalse\\endcsname\n\\usepackage{KKluaverb}\n\\fi',
      '\\input{setup}\n\\usepackage{KKluaverb}',
    ]) assert.equal(facts(preamble), null, preamble);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a file read through the scanner that the gates do not read leaves the reading uncertain', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tdom-kkluaverb-input-'));
  try {
    const write = (name, text) => {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), text);
    };
    write('print-options.tex', '\\KKvScanOff\n');
    write('colours.tex', '\\definecolor{x}{gray}{0.5}\n');
    write('figures/plain.tikz', '\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}\n');
    write('figures/off.tikz', '\\KKvScanOff\n');
    write('figures/lists.tex', '\\KKcodeS\n\\AddToHook{shipout}{}\n\\KKcodeE\n\\input{figures/plain.tikz}\n');
    write('figures/runs-on.tex', '\\KKcodeS\nnever closed\n');
    // the preamble and its packages: only \input{…} of the project's own files
    const facts = (preamble) => kkluaverbPreamble(`\\documentclass{article}\n\\usepackage{KKluaverb}\n${preamble}\n`, { docDir: dir });
    assert.deepEqual(facts('\\input{colours}'), { pairs: [], base: ['|', '|'] });
    assert.equal(facts('\\input print-options'), null);
    assert.equal(facts('\\input{print-options}'), null);
    assert.equal(facts('\\input{missing}'), null);
    assert.equal(facts('\\directlua{require("settings")}'), null);

    // the body: a block's \input of the project's own file is read as a block is
    const block = [String.raw`\KKcodeS`, HOOK, String.raw`\KKcodeE`].join('\n');
    const read = (blocks) => kkluaverbLiterals(LOADED, '', blocks, { docDir: dir });
    const chapter = (text) => ({ text, baseDir: path.join(dir, 'tex') });
    assert.ok(read([block, String.raw`\input{figures/plain.tikz}\par`]));
    assert.ok(read([block, chapter(String.raw`\input{\subfix{../figures/plain.tikz}}\par`)]));
    assert.ok(read([block, String.raw`\input{figures/lists}`]), 'its own literals close in it');
    assert.ok(read([block, String.raw`Prose on \KKverb|\input| and \KKverb|\directlua|.`]), 'no file named');
    for (const text of [
      String.raw`\input{figures/off.tikz}`, String.raw`\input figures/off.tikz `, chapter(String.raw`\input{\subfix{../figures/off.tikz}}`),
      String.raw`\input{figures/runs-on}`, String.raw`\input{missing}`, String.raw`\input{\jobname.extra}`,
      String.raw`\lstinputlisting{figures/plain.tikz}`, String.raw`\include{figures/plain.tikz} after`, String.raw`\openin5=figures/plain.tikz`,
      String.raw`\directlua{require("settings")}`, String.raw`\begin{luacode}dofile("x.lua")\end{luacode}`,
    ]) assert.equal(read([block, text]), null, typeof text === 'string' ? text : text.text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Astra round 10: a command that can read a file was looked for in the forms
// the gates follow, so `\input% comment` before the name and expl3's
// \file_if_exist_input:n read print-options.tex (\KKvScanOff) unseen. Every
// such command is found by its name; only the strict forms are followed.
test('every command that can read a file is found by its name, and only the strict forms are followed', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tdom-kkluaverb-reads-'));
  try {
    const write = (name, text) => {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), text);
    };
    write('print-options.tex', '\\KKvScanOff\n');
    write('colours.tex', '\\definecolor{x}{gray}{0.5}\n');
    write('tikzlibraryhouse.code.tex', '\\KKvScanOff\n');
    const facts = (preamble) => kkluaverbPreamble(`\\documentclass{article}\n\\usepackage{KKluaverb}\n${preamble}\n`, { docDir: dir });
    assert.deepEqual(facts('\\input{colours}\n\\usetikzlibrary{calc, arrows.meta}'), { pairs: [], base: ['|', '|'] });
    for (const preamble of [
      '\\ExplSyntaxOn\n\\file_if_exist_input:n {print-options.tex}\n\\ExplSyntaxOff',
      '\\ExplSyntaxOn\n\\file_input:n {print-options}\n\\ExplSyntaxOff',
      '\\InputIfFileExists{print-options}{}{}',
      '\\input% the shared profile\n  {colours}',
      '\\makeatletter\n\\@input{print-options.tex}\n\\makeatother',
      '\\directlua{tex.print("\\\\KKvScanOff")}',
      '\\ExplSyntaxOn\n\\lua_now:e {tex.print("x")}\n\\ExplSyntaxOff',
      '\\usetikzlibrary{house}',
      '\\usepackage{\\profilename}',
    ]) assert.equal(facts(preamble), null, preamble);

    const block = [String.raw`\KKcodeS`, HOOK, String.raw`\KKcodeE`].join('\n');
    const read = (blocks, facts = LOADED) => kkluaverbLiterals(facts, '', blocks, { docDir: dir });
    assert.ok(read([block, String.raw`\input{colours}\relax The field team`, String.raw`\input colours The field team`]));
    for (const text of [
      '\\input% use the shared print profile\n  {print-options.tex} The field team confirms the plan.',
      '\\input% use the shared print profile\n  {colours} The field team confirms the plan.',
      String.raw`\ExplSyntaxOn \file_if_exist_input:n {colours} \ExplSyntaxOff`,
      String.raw`\InputIfFileExists{colours}{}{}`, String.raw`\input colours\relax`, String.raw`\input{colours}\input\profile`,
      String.raw`\directlua{tex.print("x")}`, String.raw`\ExplSyntaxOn \lua_now:e {x} \ExplSyntaxOff`, String.raw`\usetikzlibrary{calc}`,
      String.raw`\ExplSyntaxOn \ior_open:Nn \g_tmpa_ior {colours} \ExplSyntaxOff`,
      String.raw`\csname input\endcsname{print-options}`, String.raw`\ExplSyntaxOn \use:c {file_input:n} {print-options} \ExplSyntaxOff`,
    ]) assert.equal(read([block, text]), null, text);
    // a command in a \KKverb literal is text only where the pair in force is
    // known: the project's own, switched away and back in one block with
    // nothing between that could make one switch without the other
    const prose = String.raw`Prose on \KKverb|\input| and \KKverb|\file_input:n|.`;
    assert.ok(read([block, prose]));
    const note = ['\\KKvSetDelims{§}{§}', '\\TeXnote{\\KKverb§#1§ and \\KKverb§||§ and', '\\begin{center}\\KKverb§\\relax§\\end{center}}', '\\KKvSetDelims{|}{|}'];
    assert.ok(read([block, note.join('\n'), prose]));
    for (const blocks of [
      ['\\KKvSetDelims{§}{§}', prose],
      [note.slice(0, 3).join('\n'), note[3], prose],
      [[note[0], '\\iffalse', note[3], '\\fi'].join('\n'), prose],
      [[note[0], `{${note[3]}}`].join('\n'), prose],
      [[note[0], '\\TeXnote{', note[3], '}'].join('\n'), prose],
      [[note[0], `\\KKverb§${note[3]}§`, note[3]].join('\n'), prose],
      [[`${note[0]} ${note[3]}`].join('\n'), prose],
    ]) assert.equal(read([block, ...blocks]), null, blocks.join(' / '));
    assert.equal(read([block, prose], { pairs: [['§', '§']], base: null }), null);
    // the switch inside the bracket reads its lines with either pair: a command in a literal of one only runs
    assert.equal(read([block, [note[0], '\\KKverb§\\input§', note[3]].join('\n')]), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Astra round 10: a file read again only when it changed kept the reading of
// a file below it, so \KKvScanOff written into the profile a profile inputs
// went unseen, and the printed REVIEW COPY stamp was lost.
test('what a block or the preamble inputs is read again when any file below it changes', async (t) => {
  const h = harness(t, {
    'house-profile.tex': '\\input{print-options}\n',
    'print-options.tex': '% Default profile\n',
    'setup.tex': '\\input{colours}\n',
    'colours.tex': '\\definecolor{x}{gray}{0.5}\n',
  });
  assert.equal(await h.open(book('\\usepackage{KKluaverb}\n\\input{setup}', '\\input{house-profile}\\relax The field team.')), null);
  assert.equal(h.engine.mode, 'structured');
  assert.equal(await h.edit('The end.', 'The end!'), null);

  writeFileSync(path.join(h.engine.docDir, 'print-options.tex'), '\\KKvScanOff\n');
  const changed = await h.edit('The end!', 'The end.');
  assert.ok(changed?.some((reason) => /shipout|output-hook/.test(reason)), String(changed));
  writeFileSync(path.join(h.engine.docDir, 'print-options.tex'), '% Default profile, again\n');
  assert.equal(await h.edit('The end.', 'The end!'), null);
  assert.equal(h.engine.mode, 'structured');

  // the preamble's: a file its \input reads inputs one that turns the scanner off
  writeFileSync(path.join(h.engine.docDir, 'colours.tex'), '\\definecolor{x}{gray}{0.5}\n\\KKvScanOff\n');
  const preamble = await h.edit('The end!', 'The end.');
  assert.ok(preamble?.some((reason) => /shipout|output-hook/.test(reason)), String(preamble));
});

test('the review copy documents of Astra round 9 are judged as TeX reads them', async (t) => {
  const stamp = String.raw`\AddToHookNext{shipout/foreground}{\put(72,-48){\normalfont REVIEW COPY}}`;
  const report = (preamble, open = '\\KKcodeS', close = '\\KKcodeE') => [
    '\\documentclass{article}', preamble, '\\begin{document}', '\\section*{Water quality inspection}',
    'The field team confirms the sampling plan.', '', open, stamp, close, '', 'The report is ready.', '\\end{document}', '',
  ].join('\n');
  const files = {
    'exampleprint.sty': '\\RequirePackage{KKluaverb}\n',
    'print-options.tex': '\\KKvScanOff\n',
    'inspection.sty': '\\ProvidesPackage{inspection}\n\\endinput\n\\usepackage{KKluaverb}\n',
  };
  for (const preamble of [
    '\\newif\\ifshowexamples\n\\ifshowexamples\n\\usepackage{KKluaverb}\n\\fi',
    '\\IfFileExists{training-edition.cfg}{\\usepackage{exampleprint}}{}',
    '\\usepackage{KKluaverb}\n\\input print-options',
    '\\usepackage{inspection}',
  ]) {
    const h = harness(t, files);
    const reasons = await h.open(report(preamble, '% \\KKcodeS', '% \\KKcodeE'));
    assert.ok(reasons?.some((reason) => /shipout|output-hook/.test(reason)), `${preamble}: ${reasons}`);
  }
  const listing = harness(t, files);
  assert.equal(await listing.open(report('\\usepackage{KKluaverb}')), null);
  assert.equal(listing.engine.mode, 'structured');
});
