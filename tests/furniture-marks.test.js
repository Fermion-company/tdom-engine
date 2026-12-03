// tex64-internal #138: a body that redefines \rightmark (or \leftmark)
// changes what a running head prints from that page on. The head job sets
// both from the page's marks, so its head showed the mark instead of what
// the page prints. What a page prints is the definition TeX had executed at
// its boundary: the furniture state, once the watch holds the marks (a head
// that prints them adds them: header-scheduler.js rememberFurnitureReads).
// The head job replays that definition for the page; one TeX could not
// record leaves the slot unestablished, and the provisional paper shows no
// head there until the exact page gives one. Until the watch holds them,
// the body's text is read for a definition (page-metadata.js pageSpecs
// `mdef`), never inside a verbatim, a \verb or a comment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pageSpecs, hfJobBody } from '../engine/checkpoint/page-metadata.js';
import { texReady, exactLines } from './helpers/paper-compare.js';

const blocks = [
  { id: 'b1', text: 'Opening text.' },
  { id: 'b2', text: String.raw`\renewcommand{\rightmark}{Appendix} % \def\leftmark{commented}` },
  { id: 'b3', text: 'Later text.' },
];
const pages = [
  { number: 1, draw: [{ u: { blockId: 'b1' } }], evs: [] },
  { number: 2, draw: [{ u: { blockId: 'b2' } }, { u: { blockId: 'b3' } }], evs: [] },
  { number: 3, draw: [{ u: { blockId: 'b3' } }], evs: [] },
];

test('a body definition of \\rightmark reaches the pages from its own on', () => {
  const specs = pageSpecs(pages, blocks, 'fancy');
  assert.deepEqual(specs.map((s) => s.mdef ?? ''), ['', 'r', 'r']);
  // (a template of its own: its heads are measured apart from the others')
  assert.notEqual(specs[0].tpl, specs[2].tpl);
  const unchanged = pageSpecs(pages, blocks.map((b) => ({ ...b, text: b.text.replace('\\renewcommand', '% \\renewcommand') })), 'fancy');
  assert.deepEqual(unchanged.map((s) => s.mdef ?? ''), ['', '', '']);
});

test('the head job reads a redefined mark as unestablished and the others from the page', () => {
  const specs = pageSpecs(pages, blocks, 'fancy');
  const body = hfJobBody(specs);
  const rightmarks = [...body.matchAll(/\\def\\rightmark\{(.*?)\}\n/g)].map((m) => m[1]);
  assert.ok(rightmarks.some((v) => v === '\\directlua{tdom_hf_read(32)}'), 'pages 2 and 3');
  assert.ok(rightmarks.some((v) => !v.includes('tdom_hf_read(32)')), 'page 1 from its mark');
  assert.ok(!body.includes('\\def\\leftmark{\\directlua{tdom_hf_read(32)}}'), '\\leftmark was not redefined');
});

// (Astra audit) where the state holds the marks it decides, not the text: a
// definition the text shows but TeX did not execute is not one, one a macro
// executed is, and the definition the state recorded is replayed instead of
// the page's mark. The text alone never reads a verbatim as a definition.
test('the furniture state, where it holds the marks, decides a body definition of them', () => {
  const watched = ['leftmark', 'rightmark', 'thepage'];
  const onePerPage = pages.map((p, i) => ({ ...p, draw: [{ u: { blockId: `b${i + 1}` } }] }));
  // three blocks whose recorded states chain; b2 and b3 end with `values`
  const recorded = (middle, values) => ['Opening text.', middle, 'Later text.'].map((text, i) => ({
    id: `b${i + 1}`, text,
    galley: { furniture: { source: text, before: i ? `s${i}` : undefined, after: `s${i + 1}`, values: i ? values : [] } },
  }));
  const marks = (blocks, opts) => pageSpecs(onePerPage, blocks, 'fancy', opts).map((s) => s.mdef ?? '');
  // the text alone: a verbatim is not a definition, an xparse one is
  const shown = recorded('\\begin{verbatim}\n\\renewcommand{\\rightmark}{Appendix}\n\\end{verbatim}', []);
  assert.deepEqual(marks(shown), ['', '', '']);
  assert.deepEqual(marks(recorded('\\RenewDocumentCommand{\\rightmark}{}{Appendix}', [])), ['', 'r', 'r']);
  // not executed: the text reads a definition, the state has none
  const skipped = recorded('\\iffalse\\renewcommand{\\rightmark}{Appendix}\\fi', []);
  assert.deepEqual(marks(skipped), ['', 'r', 'r'], 'no watch of the marks: the text decides');
  assert.deepEqual(marks(skipped, { watched }), ['', '', '']);
  // executed by a macro: the text shows none, the state records it
  const record = ['rightmark', 'f00d', 'long', 'Appendix'];
  const called = recorded('\\appendixhead', [record]);
  assert.deepEqual(marks(called), ['', '', '']);
  const specs = pageSpecs(onePerPage, called, 'fancy', { watched });
  assert.deepEqual(specs.map((s) => s.mdef ?? ''), ['', 'r', 'r']);
  assert.notEqual(specs[0].tpl, specs[2].tpl);
  // the head job replays the recorded definition, the page's mark does not
  // replace it, and the traced pass checks the replay
  const body = hfJobBody(specs);
  assert.ok(body.includes('tdom_hf_replay_macro("rightmark"'), 'the recorded definition is replayed');
  assert.ok(body.includes('tdom_hf_body_mark("rightmark")'), 'the traced pass checks the replay');
  assert.ok(!body.includes('\\def\\rightmark{\\directlua{tdom_hf_read(32)}}'), 'a replayed definition is not unestablished');
  // one TeX could not record (an xparse command: no recipe) is unestablished
  const unrecorded = pageSpecs(onePerPage, recorded('\\RenewDocumentCommand{\\rightmark}{}{Appendix}', [['rightmark', 'beef', '', '']]), 'fancy', { watched });
  assert.deepEqual(unrecorded.map((s) => s.mdef ?? ''), ['', 'r', 'r']);
  assert.ok(hfJobBody(unrecorded).includes('\\def\\rightmark{\\directlua{tdom_hf_read(32)}}'));
});

// (Astra audit, real TeX) the heads of the pages a body redefinition of
// \rightmark reaches: never the page's mark where LuaLaTeX prints the
// definition, and a definition only shown in a verbatim changes nothing.
const marksDoc = (body) => String.raw`\documentclass{article}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\renewcommand{\headrulewidth}{0pt}
\fancyhead[L]{Survey \rightmark}
\newcommand{\appendixhead}{\renewcommand{\rightmark}{APPENDIX}}
\begin{document}
\markboth{VALLEY}{VALLEY}
Observations on the first visit.

\clearpage
${body}

Survey records. ${Array.from({ length: 14 }, () => 'The survey team visited the upper valley and checked the marks on each of the old boundary stones.').join(' ')}
\end{document}
`;
const markCases = [
  ['\\renewcommand', marksDoc(String.raw`\renewcommand{\rightmark}{APPENDIX}`), 'exact'],
  ['a macro that runs \\renewcommand', marksDoc(String.raw`\appendixhead`), 'exact'],
  ['\\RenewDocumentCommand', marksDoc(String.raw`\RenewDocumentCommand{\rightmark}{}{APPENDIX}`), 'exact-or-none'],
  ['a verbatim that shows \\renewcommand', marksDoc(String.raw`The following example customizes a running head.
\begin{verbatim}
\renewcommand{\rightmark}{APPENDIX}
\end{verbatim}`), 'exact'],
  // (Astra audit 2) a definition that calls a macro the body defines: the
  // job replays both (the watch takes what a recorded mark definition
  // calls), and where it cannot (an xparse command) the head is withheld,
  // never half of it ("Survey Upper")
  ['one that calls a macro the body defines', marksDoc(String.raw`\def\regionname{APPENDIX}\def\rightmark{Upper \regionname}`), 'exact'],
  ['one that calls an xparse command the body defines', marksDoc(String.raw`\NewDocumentCommand{\regionname}{}{APPENDIX}\def\rightmark{Upper \regionname}`), 'exact-or-none'],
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
    for (const [i, head] of heads.entries()) {
      if (want === 'exact-or-none' && head === '') continue;
      assert.equal(head, exact[i], `page ${i + 1}: ${JSON.stringify(heads)} against LuaLaTeX's ${JSON.stringify(exact)}`);
    }
  });
}
