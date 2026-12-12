import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalLines, exactLines, paperDifferences } from './helpers/paper-compare.js';

// A command the engine does not know merges its 10pt with the 16pt
// already on the page. Summed instead, they push Closing off the page
// when the paragraph above it gains a line (tex64-internal #154).
const macro = String.raw`\documentclass{article}
\usepackage[textheight=132pt]{geometry}
\newcommand{\NextPanel}{\addvspace{10pt}\nointerlineskip}
\begin{document}
\rule{0pt}{55pt} Opening.\par\vskip16pt

\NextPanel
\rule{0pt}{20pt} Panel.

Middle.

Closing.
\end{document}
`;

// The isolated run must see the same 24pt both in the entry offset
// and as the last skip. Counted twice, they leave no room for the
// first part of the box on page one.
const box = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\usepackage[textheight=180pt]{geometry}
\begin{document}
\rule{0pt}{90pt} Opening.\par\vskip24pt

\begin{tcolorbox}[breakable,before skip=10pt,after skip=4pt]
${Array.from({ length: 14 }, (_, i) => 'Row ' + i + '.').join('\\par\n')}
\end{tcolorbox}

Middle.

Closing.
\end{document}
`;

for (const [name, source, pages] of [['a command', macro, 1], ['a split box', box, 2]]) {
  test(`the vertical skip before ${name} counts once after an edit`, { skip: !texReady }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-skip-'));
    const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
    engine.canonical.schedule = () => {};
    try {
      const at = source.indexOf('Middle.');
      const insert = 'Another line.\\\\';
      const exact = exactLines(path.join(root, 'exact'), source.slice(0, at) + insert + source.slice(at), 1);
      assert.equal(exact.length, pages);
      await engine.open(source);
      await drain(engine);
      assert.equal(engine.mode, 'structured');
      assert.equal(engine.pages.length, pages, 'on open');
      await engine.edit(at, at, insert);
      assert.equal(engine.pages.length, pages, 'on the edit');
      await drain(engine);
      assert.deepEqual(paperDifferences(provisionalLines(engine), exact, ['Middle', 'Closing']), []);
    } finally {
      await engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
