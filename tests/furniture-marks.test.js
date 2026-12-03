// tex64-internal #138: a body that redefines \rightmark (or \leftmark)
// changes what a running head prints from that page on. The head job sets
// both from the page's marks, so its head showed the mark instead of what
// the page prints. What a page prints is the definition TeX had executed at
// its boundary: the furniture state, once the watch holds the marks (a head
// that prints them adds them, and what their recorded definitions call:
// header-scheduler.js rememberFurnitureReads). The head job replays that
// definition for the page only when it is closed there: it and every macro
// it calls is a definition without parameters the state recorded and the job
// replays, made of characters and such macros alone (page-metadata.js
// bodyMarks). Any other page's head is set from the page's marks, as
// v0.1.32 (ca21f57) did: never withheld where ca21f57 showed one, never half
// of the definition. The source's text is not read for definitions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pageSpecs, hfJobBody } from '../engine/checkpoint/page-metadata.js';
import { texReady, exactLines } from './helpers/paper-compare.js';

const pages = [
  { number: 1, draw: [{ u: { blockId: 'b1' } }], evs: [] },
  { number: 2, draw: [{ u: { blockId: 'b2' } }], evs: [] },
  { number: 3, draw: [{ u: { blockId: 'b3' } }], evs: [] },
];
const watched = ['leftmark', 'rightmark', 'thepage'];
// three blocks whose recorded states chain; b2 and b3 end with `values`
const recorded = (middle, values) => ['Opening text.', middle, 'Later text.'].map((text, i) => ({
  id: `b${i + 1}`, text,
  galley: { furniture: { source: text, before: i ? `s${i}` : undefined, after: `s${i + 1}`, values: i ? values : [] } },
}));
const marks = (blocks, opts) => pageSpecs(pages, blocks, 'fancy', opts).map((s) => s.mdef ?? '');
// (the \rightmark each slot of the job is set with, and those of a body that
// defines nothing)
const plainMarks = (opts) => pageMarks(hfJobBody(pageSpecs(pages, recorded('x', []), 'fancy', opts)));
const pageMarks = (body) => [...body.matchAll(/\\def\\rightmark\{(.*?)\}\n/g)].map((m) => m[1]);
// (a mark left unestablished: what the slot prints is not known)
const WITHHELD = /\\def\\(left|right)mark\{\\directlua\{tdom_hf_read\(32\)\}\}/;

// (Astra audit 3) a definition the text shows but no state records is not
// replayed: every page's head is set from its marks, as in ca21f57, and no
// slot is left unestablished for it
test('the source text alone does not redefine a mark: each page prints its own', () => {
  for (const text of ['\\renewcommand{\\rightmark}{Appendix}', '\\RenewDocumentCommand{\\rightmark}{}{Appendix}',
    '\\begin{verbatim}\n\\renewcommand{\\rightmark}{Appendix}\n\\end{verbatim}']) {
    for (const opts of [undefined, { watched }]) {
      const blocks = recorded(text, []);
      assert.deepEqual(marks(blocks, opts), ['', '', ''], text);
      const body = hfJobBody(pageSpecs(pages, blocks, 'fancy', opts));
      assert.ok(!WITHHELD.test(body) && !body.includes('tdom_hf_replay_macro("rightmark"'), text);
      assert.deepEqual(pageMarks(body), plainMarks(opts), 'each page sets \\rightmark from its mark');
    }
  }
});

// the state decides, and replays only a closed definition
test('a recorded mark definition is replayed only when it is closed on the page', () => {
  // executed by a macro (`\appendixhead`): the text shows none, the state records it
  const closed = recorded('\\appendixhead', [['rightmark', 'f00d', 'long', 'Appendix']]);
  assert.deepEqual(marks(closed), ['', '', ''], 'the marks not watched');
  const specs = pageSpecs(pages, closed, 'fancy', { watched });
  assert.deepEqual(specs.map((s) => s.mdef ?? ''), ['', 'r', 'r']);
  assert.notEqual(specs[0].tpl, specs[2].tpl, 'a template of its own');
  const body = hfJobBody(specs);
  assert.ok(body.includes('tdom_hf_replay_macro("rightmark"'), 'the recorded definition is replayed');
  assert.ok(body.includes('tdom_hf_body_mark("rightmark")'), 'the traced pass checks the replay');
  assert.ok(!WITHHELD.test(body), 'nothing is left unestablished');
  // a chain of recorded definitions (Astra audit 2: `\def\rightmark{Upper \regionname}`)
  const chain = [['rightmark', 'a1', 'macro', 'Upper \\regionname '], ['regionname', 'a2', 'macro', '{\\districtname }'],
    ['districtname', 'a3', 'long', 'VALLEY']];
  assert.deepEqual(marks(recorded('x', chain), { watched }), ['', 'r', 'r'], 'all of it recorded');
  // anything else: the page's marks, as ca21f57
  for (const [values, what] of [
    [chain.slice(0, 2), 'a macro it calls not recorded (not watched yet, or the format\'s: \\textsc)'],
    [[['rightmark', 'a1', 'macro', 'Upper \\csuse {districtNorth}'], ['csuse', 'a2', '', '']], 'a name built with \\csname (Astra audit 3)'],
    [[['rightmark', 'a1', 'macro', '\\regionname {VALLEY}'], ['regionname', 'a2', '', '']], 'a macro with a parameter (Astra audit 3)'],
    [[['rightmark', 'beef', '', '']], 'one TeX could not record (an xparse command)'],
    [[['rightmark', 'a1', 'let', 'regionname'], ['regionname', 'a2', 'macro', 'VALLEY']], '\\let'],
    [[['rightmark', 'a1', 'macro', 'Upper \\regionname '], ['regionname', 'a2', 'macro', '\\rightmark ']], 'a macro that calls itself'],
    [[['rightmark', 'a1', 'macro', 'Upper~VALLEY']], 'an active character'],
    [[['rightmark', 'a1', 'macro', 'Upper \\, VALLEY']], 'a control symbol'],
  ]) {
    const blocks = recorded('x', values);
    assert.deepEqual(marks(blocks, { watched }), ['', '', ''], what);
    const body = hfJobBody(pageSpecs(pages, blocks, 'fancy', { watched }));
    assert.ok(!WITHHELD.test(body), `${what}: not withheld`);
    assert.ok(!body.includes('tdom_hf_body_mark('), `${what}: each page sets \\rightmark from its mark`);
  }
});

// (Astra audits, real TeX) the heads of the pages a body redefinition of
// \rightmark reaches: LuaLaTeX's where the definition is closed, else the
// page's mark, as ca21f57 printed (`want`: the heads, without spaces); a
// definition only shown in a verbatim changes nothing.
const marksDoc = (body, { mark = 'VALLEY', packages = '', first = '' } = {}) => String.raw`\documentclass{article}
\usepackage{${packages}fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\renewcommand{\headrulewidth}{0pt}
\fancyhead[L]{Survey \rightmark}
\newcommand{\appendixhead}{\renewcommand{\rightmark}{APPENDIX}}
\begin{document}
\markboth{${mark}}{${mark}}
${first}Observations on the first visit.

\clearpage
${body}

Survey records. ${Array.from({ length: 14 }, () => 'The survey team visited the upper valley and checked the marks on each of the old boundary stones.').join(' ')}
\end{document}
`;
const asCa21f57 = ['SurveyVALLEY', 'SurveyVALLEY'];
const markCases = [
  ['\\renewcommand', marksDoc(String.raw`\renewcommand{\rightmark}{APPENDIX}`), 'exact'],
  ['a macro that runs \\renewcommand', marksDoc(String.raw`\appendixhead`), 'exact'],
  // (not recorded: the page's mark, as ca21f57)
  ['\\RenewDocumentCommand', marksDoc(String.raw`\RenewDocumentCommand{\rightmark}{}{APPENDIX}`), asCa21f57],
  ['a verbatim that shows \\renewcommand', marksDoc(String.raw`The following example customizes a running head.
\begin{verbatim}
\renewcommand{\rightmark}{APPENDIX}
\end{verbatim}`), 'exact'],
  // (Astra audit 2) a definition that calls a macro the body defines: the
  // job replays both (the watch takes what a recorded mark definition
  // calls); where it cannot (an xparse command) the page's mark, never half
  // of the head ("Survey Upper")
  ['one that calls a macro the body defines', marksDoc(String.raw`\def\regionname{APPENDIX}\def\rightmark{Upper \regionname}`), 'exact'],
  ['one that calls an xparse command the body defines', marksDoc(String.raw`\NewDocumentCommand{\regionname}{}{APPENDIX}\def\rightmark{Upper \regionname}`), asCa21f57],
  // (Astra audit 3) where the page's mark is what LuaLaTeX prints, as
  // ca21f57 showed it: a name built with \csname (no TeX error, half the
  // head), a chain of two macros defined before page 1 (both heads
  // withheld) and a macro with a parameter (withheld)
  ['one that calls a name built with \\csuse', marksDoc(String.raw`\csdef{districtNorth}{VALLEY}\def\rightmark{Upper \csuse{districtNorth}}`,
    { mark: 'Upper VALLEY', packages: 'etoolbox,' }), 'exact'],
  ['a chain of two macros defined before the first page', marksDoc('',
    { mark: 'Upper VALLEY', first: '\\def\\districtname{VALLEY}\\def\\regionname{\\districtname}\\def\\rightmark{Upper \\regionname}\n' }), 'exact'],
  ['one that calls a macro with a parameter', marksDoc(String.raw`\newcommand{\regionname}[1]{Upper #1}\def\rightmark{\regionname{VALLEY}}`,
    { mark: 'Upper VALLEY' }), 'exact'],
];
for (const [name, source, want] of markCases) {
  test(`provisional heads after a body redefinition of \\rightmark: ${name}`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
    const { drain } = await import('../tools/harness.mjs');
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-marks-'));
    const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
    engine.canonical.schedule = () => {};
    t.after(async () => {
      await engine.close();
      rmSync(root, { recursive: true, force: true });
    });
    await engine.open(source);
    const at = source.indexOf('Survey records.') + 'Survey'.length;
    await engine.edit(at, at, ' field');
    // (settled: the body idle and no head job queued or running after it)
    const until = Date.now() + 600_000;
    for (;;) {
      await drain(engine, 600_000);
      if (!engine.hfPending || Date.now() > until) break;
      while (engine.hfPending && Date.now() < until) await sleep(125);
    }
    assert.ok(!engine.hfPending, 'the heads settled');
    const edited = engine.getSource();
    // (a head: the furniture's glyphs above the page's body text)
    const heads = engine.getDisplayLists().map(({ commands }) => {
      const glyphs = commands.filter((c) => c.op === 'glyphs');
      const body = Math.min(...glyphs.filter((c) => c.src !== '_hf').map((c) => c.y));
      return glyphs.filter((c) => c.src === '_hf' && c.y < body).map((c) => c.text).join('');
    });
    const exact = exactLines(path.join(root, 'exact'), edited).map((p) => p.lines[0]?.text.replace(/\s+/g, '') ?? '');
    assert.equal(heads.length, exact.length, 'the page count');
    const expected = want === 'exact' ? exact : want;
    assert.deepEqual(heads, expected, `${JSON.stringify(heads)} against ${want === 'exact' ? 'LuaLaTeX' : 'ca21f57'}'s ${JSON.stringify(expected)} (LuaLaTeX ${JSON.stringify(exact)})`);
  });
}
