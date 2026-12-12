// A short column forced by \pagebreak has no \vfil of its own. With
// \newpage that fill alone can hide a misplaced \@textbottom (#156).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { texReady, provisionalPaper, exactLines, markerHits, paperDifferences } from './helpers/paper-compare.js';

const source = (cls, setup) => String.raw`\documentclass{${cls}}
\raggedbottom
${setup}
\begin{document}
First line.\footnote{FirstNote}
\par\pagebreak
\begin{figure}[b]
BottomFigure
\end{figure}
Second line.\footnote{SecondNote}
\par\pagebreak
Third line.
\par\vspace{5pt plus 1pt}
StillNearTop
\par\pagebreak
\begin{figure}[b]
LastFigure
\end{figure}
Last line.\footnote{LastNote}
\end{document}
`;

for (const [cls, setup = ''] of [
  ['ltjsarticle'], ['ltjarticle'], ['article'],
  ['ltjsarticle', String.raw`\flushbottom`],
  ['ltjsarticle', String.raw`\usepackage{stfloats}\fnbelowfloat`],
  ...['floats-space-footnotes', 'space-floats-footnotes', 'space-footnotes-floats',
    'footnotes-space-floats', 'footnotes-floats', 'floats-footnotes'].map(plug =>
    ['article', String.raw`\IfFormatAtLeastTF{2025-06-01}{\AssignSocketPlug{build/column/outputbox}{${plug}}}{}`]),
]) {
  const name = [cls, setup].filter(Boolean).join(' ');
  test(`${name} places footnotes and bottom floats as LuaLaTeX does`, { skip: !texReady }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-footnotes-'));
    try {
      const tex = source(cls, setup);
      const { pages, mode } = await provisionalPaper(root, 'live', tex);
      assert.equal(mode, 'structured');
      const exact = exactLines(path.join(root, 'exact'), tex, 1);
      assert.equal(exact.length, 4);
      const markers = ['FirstNote', 'BottomFigure', 'SecondNote', 'StillNearTop', 'LastFigure', 'LastNote'];
      for (const word of markers) assert.equal(markerHits(exact, word).length, 1, word);
      assert.deepEqual(paperDifferences(pages, exact, markers, { dyTol: 2, yOff: 2 }), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
