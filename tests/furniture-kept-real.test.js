// tex64-internal #139, with TeX: a document whose running head is one
// picture (a `remember picture, overlay` tikzpicture in \fancyhead that
// paints the head's text, both rules and the folio; the foot is empty). The
// runs job sets no picture, so the sheet's head and folio come from the
// exact page's two bands alone, and F4 proves those only for the source the
// engine holds: typed into, the sheet lost both until the next exact PDF.
//
// The rule tried (tests/furniture-kept.test.js): a slot nothing can prove
// keeps the band its sheet last had until the next exact page replaces it.
//  - typing on a sheet keeps its two bands, and its list still says the
//    slots are not described, so the viewer goes on asking for the exact page
//  - the next exact page of the source replaces them with proved ones
//  - an edit that changes what the head prints shows the old head until then
//    (the inaccuracy the rule accepts), but a sheet whose style is made
//    empty shows none
//  - a document typed in before its first exact PDF lands takes the bands of
//    that PDF (of the revision it has passed) for its sheets
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { hfBandChunkKey } from '../engine/checkpoint/display-list.js';

const skip = spawnSync('lualatex', ['--version']).status !== 0 || spawnSync('kpsewhich', ['tikz.sty']).status !== 0
  ? 'lualatex with TikZ unavailable' : false;

const sheet = (n) => String.raw`\markboth{Title ${n}}{Title ${n}}
\section*{Sheet ${n}}
Sheet ${n} opens with a short note for the reader. The note says what the sheet is for.

The first task on sheet ${n} asks for a sketch. Draw the two lines and mark where they cross.

The last task on sheet ${n} is a check. Put the point back into both lines.
`;
const source = String.raw`\documentclass[twoside]{article}
\usepackage[a5paper,top=24mm,bottom=24mm,left=18mm,right=18mm,headheight=14pt]{geometry}
\usepackage{tikz}
\usepackage{fancyhdr}
\newcommand{\sheetart}{\begin{tikzpicture}[remember picture, overlay]
  \draw[line width=.4pt] ([xshift=18mm,yshift=-17mm]current page.north west) -- ([xshift=-18mm,yshift=-17mm]current page.north east);
  \node[anchor=south] at ([yshift=-16mm]current page.north) {\small \leftmark};
  \draw[line width=.4pt] ([xshift=18mm,yshift=17mm]current page.south west) -- ([xshift=-18mm,yshift=17mm]current page.south east);
  \node[anchor=center] at ([yshift=11mm]current page.south) {\footnotesize --- \thepage\ ---};
\end{tikzpicture}}
\pagestyle{fancy}
\fancyhf{}
\renewcommand{\headrulewidth}{0pt}
\fancyhead[ER]{\sheetart}
\fancyhead[OL]{\sheetart}
\begin{document}
${['one', 'two', 'three', 'four'].map(sheet).join('\\clearpage\n')}\end{document}
`;

async function until(check, timeout) {
  const end = performance.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(50);
  } while (performance.now() < end);
  return null;
}

function harness() {
  const workDir = mkdtempSync(path.join(tmpdir(), 'tdom-furniture-kept-'));
  const engine = new CheckpointEngine({ workDir });
  const list = (n) => engine.getDisplayLists()[n - 1];
  // the two bands sheet `n` draws: [version, generation] of each, or null
  const bands = (n) => ['h', 'f'].map((which) => {
    const command = list(n)?.commands.find((c) => c.chunk === hfBandChunkKey(n, which));
    return command ? [command.cv, command.hfGeneration] : null;
  });
  const drawn = (n) => bands(n).every(Boolean);
  // the exact PDF of the source the engine holds has landed and its bands are on sheets 1–4
  const settled = () => until(() => {
    const info = engine.canonical.info();
    return info.id && info.rev === engine.srcRev && !engine.opening && !engine.hfPending &&
      [1, 2, 3, 4].every((n) => drawn(n) && bands(n).every(([, id]) => id === info.id));
  }, 150_000);
  const close = async () => {
    await engine.close();
    rmSync(workDir, { recursive: true, force: true });
  };
  return { engine, list, bands, drawn, settled, close };
}

test('a head that is one picture stays on the sheet being typed on, and the next exact page replaces it', { skip, timeout: 300_000 }, async () => {
  const { engine, list, bands, drawn, settled, close } = harness();
  try {
    await engine.open(source, 'main.tex');
    assert.ok(await settled(), 'the opening shows its exact bands');
    assert.ok(!list(2).hfUnknown, 'both slots are the exact page\'s own');
    const before = bands(2);
    // (no exact page of the typed source until asked for below)
    const schedule = engine.canonical.schedule;
    engine.canonical.schedule = () => {};
    const needle = 'The first task on sheet two asks for a sketch.';
    let at = source.indexOf(needle) + needle.length;
    for (const key of ' Typed.') {
      await engine.edit(at, at, key);
      at++;
      assert.deepEqual(bands(2), before, `sheet 2 keeps its two bands after "${key}"`);
      assert.ok(drawn(3) && drawn(1), 'as do the sheets around it');
    }
    engine.canonical.schedule = schedule;
    const exact = await engine.canonical.ensure(engine.getSource(), engine.srcRev);
    assert.ok(await until(() => drawn(2) && bands(2).every(([, id]) => id === exact.id) && !list(2).hfUnknown, 120_000),
      'the exact page of the typed source replaces them, proved');
    assert.notDeepEqual(bands(2), before);
  } finally {
    await close();
  }
});

test('an edit that changes the head shows the old head until its exact page lands; a sheet made empty shows none', { skip, timeout: 300_000 }, async () => {
  const { engine, list, bands, drawn, settled, close } = harness();
  try {
    await engine.open(source, 'main.tex');
    assert.ok(await settled(), 'the opening shows its exact bands');
    const before = bands(2);
    const schedule = engine.canonical.schedule;
    engine.canonical.schedule = () => {};
    const title = engine.getSource().indexOf('Title two');
    await engine.edit(title, title + 5, 'Bravo');
    assert.deepEqual(bands(2), before, 'the head of the source before the edit stays (what the rule accepts)');
    assert.equal(list(2).hfUnknown, 'hf');
    const mark = engine.getSource().indexOf('\\section*{Sheet three}');
    await engine.edit(mark, mark, '\\thispagestyle{empty}');
    assert.ok(await until(() => !drawn(3), 20_000), 'a sheet whose style draws nothing now keeps no band');
    assert.deepEqual(bands(3), [null, null]);
    assert.deepEqual(bands(2), before);
    engine.canonical.schedule = schedule;
    const exact = await engine.canonical.ensure(engine.getSource(), engine.srcRev);
    assert.ok(await until(() => drawn(2) && bands(2).every(([, id]) => id === exact.id) && !list(2).hfUnknown, 120_000),
      'the exact page with the new head replaces it');
    assert.notEqual(engine.chunks.get(hfBandChunkKey(2, 'h')).svg, undefined);
    assert.deepEqual(bands(3), [null, null], 'the empty sheet has none');
  } finally {
    await close();
  }
});

test('typed in before its first exact PDF lands, a document takes that PDF\'s bands for its sheets', { skip, timeout: 300_000 }, async () => {
  const { engine, list, bands, drawn, close } = harness();
  try {
    await engine.open(source, 'main.tex');
    assert.ok(await until(() => engine.canonical.running, 60_000), 'the first exact PDF is being compiled');
    const compiled = engine.srcRev;
    const needle = 'The first task on sheet two asks for a sketch.';
    let at = source.indexOf(needle) + needle.length;
    // (the typing goes on past it, and no later PDF comes)
    engine.canonical.schedule = () => {};
    for (const key of ' Typed.') {
      await engine.edit(at, at, key);
      at++;
    }
    const info = await until(() => (engine.canonical.info().id ? engine.canonical.info() : null), 120_000);
    assert.ok(info, 'the first exact PDF landed');
    assert.equal(info.rev, compiled, 'for the revision the typing has passed');
    assert.ok(info.rev < engine.srcRev);
    assert.ok(await until(() => drawn(2) && bands(2).every(([, id]) => id === info.id), 60_000),
      'sheet 2 draws the bands of that PDF: ' + JSON.stringify({ bands: bands(2), hfCanon: engine.hfCanon?.id, loose: engine.hfCanon?.loose,
        bindings: engine.hfBindings?.size ?? 0, paperAfter: engine.hfPaperAfter, opening: !!engine.opening, pages: engine.pages.length,
        pageCount: info.pageCount, entry: !!engine.hf?.get(2) }));
    assert.equal(list(2).hfUnknown, 'hf', 'unproved: the viewer goes on asking for the exact page');
    assert.equal(engine.hfBindings?.size ?? 0, 0, 'nothing is bound to it (F3)');
  } finally {
    await close();
  }
});
