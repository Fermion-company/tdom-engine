import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSlideMap, frameOfPage, frameSourceRanges, parseBeamerNav } from '../engine/checkpoint/slide-map.js';

// What beamer 3.7x writes for a title frame and two frames of three steps.
const NAV = String.raw`\headcommand {\slideentry {0}{0}{1}{1/1}{}{0}}
\headcommand {\beamer@framepages {1}{1}}
\headcommand {\slideentry {0}{0}{2}{2/4}{}{0}}
\headcommand {\beamer@framepages {2}{4}}
\headcommand {\slideentry {0}{0}{3}{5/7}{}{0}}
\headcommand {\beamer@framepages {5}{7}}
\headcommand {\beamer@partpages {1}{7}}
\headcommand {\beamer@documentpages {7}}
\headcommand {\gdef \inserttotalframenumber {3}}
`;

const SOURCE = String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}\titlepage\end{frame}
% \begin{frame} a frame that is commented out \end{frame}
\begin{frame}{One}
\item<2-> a
\pause b
\end{frame}

\begin{frame}{Two}
c \pause d \pause e
\end{frame}
\end{document}
`;

test('a .nav gives every frame its pages', () => {
  assert.deepEqual(parseBeamerNav(NAV), {
    pages: 7,
    frames: [{ from: 1, to: 1 }, { from: 2, to: 4 }, { from: 5, to: 7 }],
  });
});

test('a .nav without frames, or with frames that overlap or run past the paper, gives nothing', () => {
  assert.equal(parseBeamerNav(''), null);
  assert.equal(parseBeamerNav(String.raw`\headcommand {\beamer@documentpages {3}}`), null);
  assert.equal(parseBeamerNav(String.raw`\beamer@framepages {1}{3}\beamer@framepages {3}{4}`), null);
  assert.equal(parseBeamerNav(String.raw`\beamer@framepages {1}{9}\beamer@documentpages {7}`), null);
  assert.equal(parseBeamerNav(String.raw`\beamer@framepages {4}{2}`), null);
});

test('the frames of a source are its frame environments, comments apart', () => {
  assert.deepEqual(frameSourceRanges(SOURCE), [
    { fromLine: 3, toLine: 3 },
    { fromLine: 5, toLine: 8 },
    { fromLine: 10, toLine: 12 },
  ]);
  assert.equal(frameSourceRanges(String.raw`\begin{frame} a \begin{frame} b \end{frame}`), null);
  assert.equal(frameSourceRanges(String.raw`a \end{frame}`), null);
});

test('frames get their lines where the source has as many as the paper', () => {
  const map = buildSlideMap(NAV, SOURCE);
  assert.equal(map.sourcePaired, true);
  assert.deepEqual(map.frames[1], { index: 2, from: 2, to: 4, steps: 3, fromLine: 5, toLine: 8 });
  assert.deepEqual(frameOfPage(map, 6), { frame: 3, step: 2, steps: 3 });
  assert.equal(frameOfPage(map, 8), null);
});

test('a paper with a frame the source has no environment for keeps its pages and names no lines', () => {
  const again = SOURCE.replace(String.raw`\end{document}`, String.raw`\againframe{one}` + '\n' + String.raw`\end{document}`);
  const nav = NAV.replace(String.raw`\headcommand {\beamer@partpages {1}{7}}`, String.raw`\headcommand {\beamer@framepages {8}{10}}`)
    .replace('documentpages {7}', 'documentpages {10}');
  const map = buildSlideMap(nav, again);
  assert.equal(map.sourcePaired, false);
  assert.equal(map.frames.length, 4);
  assert.equal('fromLine' in map.frames[0], false);
  assert.deepEqual(frameOfPage(map, 9), { frame: 4, step: 2, steps: 3 });
});
