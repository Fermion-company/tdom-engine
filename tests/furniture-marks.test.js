// tex64-internal #138: a body that redefines \rightmark (or \leftmark, or
// what their definitions read) changes what a running head prints from that
// page on. The head job sets both from each page's marks, as v0.1.32
// (ca21f57) did, whatever the body defines, and the provisional head shows
// the page's mark there until the exact page comes: a known limit. Four
// rules that replayed or withheld such a definition were each worse than
// ca21f57 somewhere (Astra audits 1-4: a definition shown in a verbatim
// withheld both heads, the job's own \thepage under a replayed
// `Supplement \thepage` printed "Supplement 2", `\regionÉté` read as
// `\region` printed half the head, an error withheld a head ca21f57 printed
// right), so none is made: the marks are not watched (daemon.lua
// HF_JOB_STATE), no definition is replayed for them, no slot is withheld.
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
// three blocks whose recorded states chain; b2 and b3 end with `values`
const recorded = (middle, values) => ['Opening text.', middle, 'Later text.'].map((text, i) => ({
  id: `b${i + 1}`, text,
  galley: { furniture: { source: text, before: i ? `s${i}` : undefined, after: `s${i + 1}`, values: i ? values : [] } },
}));
// (the \rightmark each slot of the job is set with)
const pageMarks = (body) => [...body.matchAll(/\\def\\rightmark\{(.*?)\}\n/g)].map((m) => m[1]);
// (a mark left unestablished: what the slot prints is not known)
const WITHHELD = /\\def\\(left|right)mark\{\\directlua\{tdom_hf_read\(32\)\}\}/;

test('every page\'s head is set from its own marks, whatever the body defines', () => {
  const plain = pageMarks(hfJobBody(pageSpecs(pages, recorded('x', []), 'fancy')));
  assert.equal(plain.length > 0, true);
  for (const [text, values] of [
    ['\\renewcommand{\\rightmark}{Appendix}', []],
    ['\\begin{verbatim}\n\\renewcommand{\\rightmark}{Appendix}\n\\end{verbatim}', []],
    // (as a state would record them if the marks were watched: they are not)
    ['\\appendixhead', [['rightmark', 'f00d', 'long', 'Appendix']]],
    ['x', [['rightmark', 'a1', 'macro', 'Supplement \\thepage ']]],
    ['x', [['rightmark', 'a1', 'macro', 'Upper \\regionÉté '], ['region', 'a2', 'macro', 'North']]],
  ]) {
    // (`watched`: the marks a head reads, as an earlier version took them;
    // no option of pageSpecs now)
    const specs = pageSpecs(pages, recorded(text, values), 'fancy', { watched: ['leftmark', 'rightmark'] });
    assert.deepEqual(specs.map((s) => s.mdef ?? ''), ['', '', ''], text);
    const body = hfJobBody(specs);
    // (the same mark reads as without the definition; a recorded value is
    // replayed before them, so the page's mark is what a head reads)
    assert.deepEqual(new Set(pageMarks(body)), new Set(plain), `${text}: \\rightmark from each page's mark`);
    for (let at = body.indexOf('tdom_hf_replay_macro("rightmark"'); at >= 0; at = body.indexOf('tdom_hf_replay_macro("rightmark"', at + 1)) {
      const set = body.indexOf('\\def\\rightmark{', at);
      assert.ok(set >= 0 && set < body.indexOf('\\TDOMhd}', at), `${text}: a replayed \\rightmark is set from the mark before the head`);
    }
    assert.ok(!WITHHELD.test(body) && !body.includes('tdom_hf_body_mark('), `${text}: nothing withheld or checked`);
  }
});

// (Astra audits, real TeX) the heads of the pages a body redefinition of
// \rightmark reaches: the page's mark, as ca21f57 printed (`want`: the heads,
// without spaces; 'exact' where that is LuaLaTeX's too).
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
// (where the body's definition prints APPENDIX: LuaLaTeX's head on sheet 2
// is "Survey APPENDIX", ca21f57's the page's mark)
const asCa21f57 = ['SurveyVALLEY', 'SurveyVALLEY'];
const markCases = [
  ['\\renewcommand', marksDoc(String.raw`\renewcommand{\rightmark}{APPENDIX}`), asCa21f57],
  ['a macro that runs \\renewcommand', marksDoc(String.raw`\appendixhead`), asCa21f57],
  ['\\RenewDocumentCommand', marksDoc(String.raw`\RenewDocumentCommand{\rightmark}{}{APPENDIX}`), asCa21f57],
  ['a verbatim that shows \\renewcommand', marksDoc(String.raw`The following example customizes a running head.
\begin{verbatim}
\renewcommand{\rightmark}{APPENDIX}
\end{verbatim}`), 'exact'],
  ['one that calls a macro the body defines', marksDoc(String.raw`\def\regionname{APPENDIX}\def\rightmark{Upper \regionname}`), asCa21f57],
  ['one that calls an xparse command the body defines', marksDoc(String.raw`\NewDocumentCommand{\regionname}{}{APPENDIX}\def\rightmark{Upper \regionname}`), asCa21f57],
  // (Astra audits 3 and 4) where the page's mark is what LuaLaTeX prints
  ['one that calls a name built with \\csuse', marksDoc(String.raw`\csdef{districtNorth}{VALLEY}\def\rightmark{Upper \csuse{districtNorth}}`,
    { mark: 'Upper VALLEY', packages: 'etoolbox,' }), 'exact'],
  ['a chain of two macros defined before the first page', marksDoc('',
    { mark: 'Upper VALLEY', first: '\\def\\districtname{VALLEY}\\def\\regionname{\\districtname}\\def\\rightmark{Upper \\regionname}\n' }), 'exact'],
  ['one that calls a macro with a parameter', marksDoc(String.raw`\newcommand{\regionname}[1]{Upper #1}\def\rightmark{\regionname{VALLEY}}`,
    { mark: 'Upper VALLEY' }), 'exact'],
  // (Astra audit 4) a definition that reads \thepage the sheet renamed
  // ("Supplement 2" where it is "Supplement S1"), and one that calls a macro
  // whose name goes on past an ASCII prefix that is defined too
  ['one that reads the sheet\'s own \\thepage', marksDoc(String.raw`\markboth{Supplement S1}{Supplement S1}
\renewcommand{\thepage}{S1}\def\rightmark{Supplement \thepage}`, { mark: 'Field notes', packages: 'etoolbox,' }), 'exact'],
  ['one that calls a macro with a non-ASCII name', marksDoc(String.raw`\def\region{North}\def\regionÉté{VALLEY}\def\rightmark{Upper \regionÉté}`,
    { mark: 'Upper VALLEY', packages: 'etoolbox,' }), 'exact'],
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
    assert.deepEqual(heads, expected, `${JSON.stringify(heads)} against ca21f57's ${JSON.stringify(expected)} (LuaLaTeX ${JSON.stringify(exact)})`);
  });
}
