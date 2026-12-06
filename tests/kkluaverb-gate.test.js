import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { resetOpenState } from '../engine/checkpoint/open-state.js';
import { prepareUpdate } from '../engine/checkpoint/update-prepare.js';
import { codeLiterals, kkluaverbLiterals } from '../engine/checkpoint/kkluaverb.js';
import {
  forgetKKluaverbOnInputChange, kkluaverbFactsOfReport, kkluaverbReadsCurrent, probeKKluaverb,
} from '../engine/checkpoint/kkluaverb-probe.js';

// tex64-internal #150: a 435-page expl3 book went opaque because a listing
// it shows in a KKluaverb literal (\KKcodeS ... \KKcodeE) uses
// \AddToHookNext{shipout/background}. The scanner reads such a literal as
// text before TeX reads the line (KKluaverb.lua scanner_for_verb).

// (KKluaverb loaded with its own delimiters, in force where the body starts)
const LOADED = { pairs: [['|', '|']], base: ['|', '|'] };
const HOOK = String.raw`\AddToHookNext{shipout/background}{\put(0,0){X}}`;
const SAME_TIME = 1_700_000_000;

// What the scanner is when the body starts is measured by a LuaLaTeX run of
// the preamble (kkluaverb-probe.js): those tests need LuaLaTeX and KKluaverb.
const texOpts = (() => {
  try {
    execFileSync('kpsewhich', ['KKluaverb.sty'], { stdio: 'pipe' });
    execFileSync('lualatex', ['--version'], { stdio: 'pipe' });
    return {};
  } catch {
    return { skip: 'LuaLaTeX with KKluaverb not installed' };
  }
})();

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

// The report of a probe run, as kkluaverb-probe.js's Lua writes it.
const REPORT = ['loaded\t1', 'enabled\t1', 'escape\t\\', 'texmap\t0', 'open\t0', 'delims\t{|}{|}',
  'callback\tkkluaverb_scanner_for_verb', 'add\tkkluaverb_scanner_for_verb\t1', 'own\t1', 'end\t1'];
const report = (...rows) => {
  const keys = new Set(rows.filter((row) => !/^(?:callback|add|macro|changed)\t/.test(row)).map((row) => row.split('\t')[0]));
  return [...REPORT.filter((row) => !keys.has(row.split('\t')[0])), ...rows].join('\n');
};

test('the scanner is certain where the run saw it loaded, on and reading as it does, and nothing left that could change it', () => {
  assert.deepEqual(kkluaverbFactsOfReport(report()), LOADED);
  // LuaTeX-ja's line-end marks beside it
  assert.deepEqual(kkluaverbFactsOfReport(report('callback\tltj.process_input_buffer')), LOADED);
  // its font and colour set, its line-break style, pgfkeys' last key
  assert.deepEqual(kkluaverbFactsOfReport(report('changed\tkklv@set@font', 'macro\tkklv@set@font\t\\small \\KKfont ',
    'changed\tkklv@linebreak', 'macro\tpgfkeyscurrentkey\t/kklv/color', 'macro\topt@KKluaverb.sty\t')), LOADED);
  // a macro of the project's that only prints a literal or sets a font
  assert.deepEqual(kkluaverbFactsOfReport(report('macro\tcode\t\\KKverb |#1|', 'macro\tsmall\t\\KKvOpChange {font=\\small }')), LOADED);
  // another pair in force, or one a macro of the project's switches to: the pair is not known
  assert.deepEqual(kkluaverbFactsOfReport(report('delims\t{<}{>}')), { pairs: [['<', '>']], base: null });
  assert.deepEqual(kkluaverbFactsOfReport(report('macro\tangled\t\\KKvSetDelims {<}{>}')),
    { pairs: [['|', '|'], ['<', '>']], base: null });
  for (const rows of [
    ['loaded\t0'], ['enabled\t0'], ['escape\t!'], ['texmap\t1'], ['open\t1'], ['own\t0'], ['end\t0'],
    ['delims\t{#1}{#2}'], ['callback\tmine'], ['callback\tkkluaverb_scanner_for_verb'],
    ['add\tkkluaverb_scanner_for_verb\t0'], ['add\tkkluaverb_scanner_for_verb\t1'],
    ['changed\tKKlvStart*'], ['changed\tpgfk@/kklv/enabled/.@cmd'],
    ['macro\tprintmode\t\\KKvScanOff '], ['macro\toff\t\\pgfkeys {/kklv/enabled=false}'],
    ['macro\tquiet\t\\KKvOpChange {enabled=false}'], ['macro\tpgfk@/kklv/quiet/.@cmd\t\\pgfkeysalso {wrap=true}\\pgfeov '],
    ['macro\tlua\t\\directlua {KKLuaVerb.enabled = false}'], ['macro\tTDOMkkevery\t\\KKvSetCodeEscape {!}'],
  ]) assert.equal(kkluaverbFactsOfReport(report(...rows)), null, rows.join(' / '));
  assert.equal(kkluaverbFactsOfReport(''), null);
});

// A keystroke in a chapter reaches the engine as a change to that input: the
// run is not made again for it (the expl3 book's preamble takes about 4 s).
test('what the run measured is forgotten when an input other than the body\'s includes changes', () => {
  const engine = (kkluaverb = LOADED) => ({
    workDir: '/w', preGate: { kkluaverb, kkluaverbProbe: null },
    includes: new Map([['/p/tex/chap1.tex', { readPath: '/o/tex/chap1.tex' }]]),
  });
  const kept = (changes) => {
    const e = engine();
    forgetKKluaverbOnInputChange(e, changes);
    return e.preGate.kkluaverb !== undefined;
  };
  assert.equal(kept({ changed: ['/p/tex/chap1.tex'] }), true);
  assert.equal(kept({ changed: ['/o/tex/chap1.tex'], removed: [] }), true);
  assert.equal(kept({ changed: ['/w/driver.bbl'] }), true);
  assert.equal(kept({ changed: ['/p/styles/main.sty'] }), false);
  assert.equal(kept({ changed: ['/p/tex/chap1.tex', '/p/print-options.tex'] }), false);
  assert.equal(kept({ changed: [], removed: ['/p/print-options.tex'] }), false);
  assert.equal(kept({ changed: [], removed: [], unknown: true }), false);
  // (a run still going is not taken)
  const running = engine(undefined);
  running.preGate.kkluaverbProbe = Promise.resolve();
  forgetKKluaverbOnInputChange(running, { unknown: true });
  assert.equal(running.preGate.kkluaverbProbe, null);
});

function probeIn(t, files = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tdom-kkluaverb-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  const engine = { workDir: path.join(dir, 'work'), docDir: dir, sourceDir: dir, overlayDir: null, isoChildren: new Set() };
  return {
    dir,
    probe: (preamble) => probeKKluaverb(engine, `\\documentclass{article}\n${preamble}\n`),
    facts: async (preamble) => (await probeKKluaverb(engine, `\\documentclass{article}\n${preamble}\n`)).facts,
  };
}

// Astra round 9: a load TeX does not make leaves the reading uncertain, and
// the printed REVIEW COPY stamp was lost. TeX decides it now.
test('KKluaverb counts as loaded where TeX loaded it, from the preamble or a package of the project', texOpts, async (t) => {
  const { facts } = probeIn(t, {
    'styles/main.sty': '\\NeedsTeXFormat{LaTeX2e}\n\\ProvidesPackage{main}\n\\RequirePackage{\n  xcolor,% colour\n  KKluaverb,\n  tikz\n}\n',
    'exampleprint.sty': '\\RequirePackage{KKluaverb}\n',
    'inspection.sty': '\\ProvidesPackage{inspection}\n\\endinput\nAn example for the training edition:\n\\usepackage{KKluaverb}\n',
    'guarded.sty': '\\newif\\ifexamples\n\\ifexamples\n\\RequirePackage{KKluaverb}\n\\fi\n',
    'chain.sty': '\\RequirePackage{exampleprint}\n',
  });
  assert.deepEqual(await facts('\\usepackage{KKluaverb}'), LOADED);
  assert.deepEqual(await facts('\\usepackage{styles/main}'), LOADED);
  assert.deepEqual(await facts('\\usepackage{chain}'), LOADED);
  // (what the source tracing could not follow: TeX ran it)
  assert.deepEqual(await facts('\\newif\\ifshowexamples\\showexamplestrue\n\\ifshowexamples\n\\usepackage{KKluaverb}\n\\fi'), LOADED);
  for (const preamble of [
    '',
    '% \\usepackage{KKluaverb}',
    '\\newif\\ifshowexamples\n\\ifshowexamples\n\\usepackage{KKluaverb}\n\\fi',
    '\\iffalse\n\\usepackage{KKluaverb}\n\\fi',
    '\\IfFileExists{training-edition.cfg}{\\usepackage{exampleprint}}{}',
    '\\usepackage{inspection}',
    '\\usepackage{guarded}',
    '\\def\\skip#1\\stop{}\n\\skip\n\\usepackage{KKluaverb}\n\\stop',
    '\\csname iffalse\\endcsname\n\\usepackage{KKluaverb}\n\\fi',
    // (a run that ends with an error reports nothing)
    '\\input{setup}\n\\usepackage{KKluaverb}',
  ]) assert.equal(await facts(preamble), null, preamble);
});

// Astra rounds 9-11: a file the preamble reads that turns the scanner off, by
// whatever command reads it (\input print-options, \input% comment,
// \file_if_exist_input:n, \CatchFileDef of a print profile).
test('whatever reads a file in the preamble, the run reports the scanner as TeX left it', texOpts, async (t) => {
  const { facts } = probeIn(t, {
    'print-options.tex': '\\KKvScanOff\n',
    'colours.tex': '\\definecolor{x}{gray}{0.5}\n',
    'tikzlibraryhouse.code.tex': '\\KKvScanOff\n',
    'house-profile.sty': '\\RequirePackage{KKluaverb}\n\\KKvScanOff\n',
    'settings.lua': 'KKLuaVerb.enabled = false\n',
    'house.cfg': '\\KKvSetDelims{!}{!}\n',
  });
  const KK = '\\usepackage{KKluaverb}\n';
  assert.deepEqual(await facts(`${KK}\\input{colours}\n\\usepackage{tikz}\n\\usetikzlibrary{calc, arrows.meta}`), LOADED);
  assert.deepEqual(await facts(`${KK}\\input% the shared profile\n  {colours}`), LOADED);
  assert.deepEqual(await facts(`${KK}\\InputIfFileExists{house.cfg}{}{}`), { pairs: [['!', '!']], base: null });
  for (const preamble of [
    '\\input print-options',
    '\\input{print-options}',
    '\\input% the shared profile\n  {print-options}',
    '\\ExplSyntaxOn\n\\file_if_exist_input:n {print-options.tex}\n\\ExplSyntaxOff',
    '\\ExplSyntaxOn\n\\file_input:n {print-options}\n\\ExplSyntaxOff',
    '\\InputIfFileExists{print-options}{}{}',
    '\\makeatletter\n\\@input{print-options.tex}\n\\makeatother',
    '\\usepackage{catchfile}\n\\CatchFileDef{\\PrintProfile}{print-options.tex}{}\n\\PrintProfile',
    '\\directlua{tex.print("\\\\KKvScanOff")}',
    '\\directlua{require("settings")}',
    '\\usepackage{tikz}\n\\usetikzlibrary{house}',
    '\\def\\profilename{house-profile}\n\\usepackage{\\profilename}',
    '\\AtBeginDocument{\\KKvScanOff}',
    // what the body could run: a macro, a token list, a hook
    '\\newcommand\\printmode{\\KKvScanOff}',
    '\\newtoks\\later \\later{\\KKvOpChange{enabled=false}}',
    '\\everyhbox{\\KKvScanOff}',
    '\\AddToHook{env/center/begin}{\\KKvScanOff}',
    '\\KKvSetCodeEscape{!}',
    '\\KKvSpaceVisible',
    '\\makeatletter\\long\\def\\KKlvStart*#1\\KKlvEnd*{#1}\\makeatother',
    '\\directlua{luatexbase.add_to_callback("process_input_buffer", function(l) return l end, "mine")}',
  ]) assert.equal(await facts(`${KK}${preamble}`), null, preamble);
  // (and a macro defined before the load)
  assert.equal(await facts(`\\newcommand\\printmode{\\KKvScanOff}\n${KK}`), null);
  // (\everypar is emptied by \begin{document}: the body never runs what the preamble put there)
  assert.deepEqual(await facts(`${KK}\\everypar{\\KKvScanOff}`), LOADED);
});

test('the files of the project a run read are kept with a digest of their bytes', texOpts, async (t) => {
  const { dir, probe } = probeIn(t, { 'print-options.tex': '% Default.\n' });
  const { facts, reads } = await probe('\\usepackage{KKluaverb}\n\\usepackage{catchfile}\n\\CatchFileDef{\\PrintProfile}{print-options.tex}{}\n\\PrintProfile');
  assert.deepEqual(facts, LOADED);
  assert.deepEqual(reads.map(([file]) => path.basename(file)), ['print-options.tex']);
  assert.ok(kkluaverbReadsCurrent(reads));
  // the same size and time, other bytes
  const file = path.join(dir, 'print-options.tex');
  utimesSync(file, SAME_TIME, SAME_TIME);
  assert.ok(kkluaverbReadsCurrent(reads));
  writeFileSync(file, '\\KKvScanOff');
  utimesSync(file, SAME_TIME, SAME_TIME);
  assert.equal(statSync(file).size, '% Default.\n'.length);
  assert.equal(kkluaverbReadsCurrent(reads), false);
});

function harness(t, files = {}, expandIncludes = (blocks) => blocks) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tdom-kkluaverb-gate-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  const engine = new CheckpointEngine({ workDir: path.join(dir, 'work'), docDir: dir });
  const state = { boots: 0, reasons: null };
  const callbacks = {
    expandIncludes,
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

test('a book that shows an output-routine hook in a KKluaverb literal stays structured; one that runs it does not', texOpts, async (t) => {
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

// The run is made only for a document whose gates meet a \KKcodeS: in the
// root's body, or only in a file it includes.
test('a \\KKcodeS only in an included file asks the run; a document without one does not', texOpts, async (t) => {
  const plain = (preamble) => ['\\documentclass{article}', preamble, '\\begin{document}', 'A paragraph.', '',
    'The end.', '\\end{document}', ''].join('\n');
  const listing = ['\\KKcodeS', HOOK, '\\KKcodeE'].join('\n');
  const including = (segs) => [...segs, { ...segs.at(-1), text: listing }];
  const h = harness(t, {}, including);
  assert.equal(await h.open(plain('\\usepackage{KKluaverb}')), null);
  assert.equal(h.engine.mode, 'structured');
  assert.ok(existsSync(path.join(h.engine.workDir, 'tdom-kkprobe.tex')));
  const off = harness(t, {}, including);
  const reasons = await off.open(plain('\\usepackage{KKluaverb}\n\\AtBeginDocument{\\KKvScanOff}'));
  assert.ok(reasons?.some((reason) => /shipout|output-hook/.test(reason)), String(reasons));
  const none = harness(t);
  assert.equal(await none.open(plain('\\usepackage{KKluaverb}')), null);
  assert.equal(existsSync(path.join(none.engine.workDir, 'tdom-kkprobe.tex')), false, 'no run');
});

test('without KKluaverb, or with a \\KKcodeS a \\KKverb literal holds, the book is judged as TeX reads it', texOpts, async (t) => {
  const h = harness(t);
  const plain = await h.open(book('', 'Plain.'));
  assert.ok(plain?.some((reason) => /shipout|output-hook/.test(reason)), String(plain));

  const g = harness(t);
  const held = await g.open(book('\\usepackage{KKluaverb}', String.raw`\KKverb|\KKcodeS| ${HOOK} \KKcodeE`));
  assert.ok(held?.some((reason) => /shipout|output-hook/.test(reason)), String(held));
});

// Astra round 9: a file the gates do not read leaves the reading uncertain.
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
test('what a block or the preamble inputs is read again when any file below it changes', texOpts, async (t) => {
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

  // Astra round 11: replaced by one of the same size and time (a whole
  // second, so that the time set again is the same to the nanosecond)
  const profile = path.join(h.engine.docDir, 'print-options.tex');
  utimesSync(profile, SAME_TIME, SAME_TIME);
  assert.equal(await h.edit('The end!', 'The end.'), null);
  const { mtimeMs, size } = statSync(profile);
  writeFileSync(profile, '\\KKvScanOff'.padEnd(size - 1, ' ') + '\n');
  utimesSync(profile, SAME_TIME, SAME_TIME);
  assert.deepEqual([statSync(profile).mtimeMs, statSync(profile).size], [mtimeMs, size]);
  const same = await h.edit('The end.', 'The end!');
  assert.ok(same?.some((reason) => /shipout|output-hook/.test(reason)), String(same));
  writeFileSync(profile, '% Default profile, again\n');
  assert.equal(await h.edit('The end!', 'The end.'), null);
  assert.equal(h.engine.mode, 'structured');
  await h.edit('The end.', 'The end!');

  // the preamble's: a file its \input reads inputs one that turns the scanner off
  writeFileSync(path.join(h.engine.docDir, 'colours.tex'), '\\definecolor{x}{gray}{0.5}\n\\KKvScanOff\n');
  const preamble = await h.edit('The end!', 'The end.');
  assert.ok(preamble?.some((reason) => /shipout|output-hook/.test(reason)), String(preamble));
});

test('the review copy documents of Astra round 9 are judged as TeX reads them', texOpts, async (t) => {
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
  // Astra round 11: the print profile read with \CatchFileDef
  const caught = harness(t, files);
  const reasons = await caught.open(report(
    '\\usepackage{KKluaverb}\n\\usepackage{catchfile}\n\\CatchFileDef{\\PrintProfile}{print-options.tex}{}\n\\PrintProfile'));
  assert.ok(reasons?.some((reason) => /shipout|output-hook/.test(reason)), String(reasons));
});
