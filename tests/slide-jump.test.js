// A Jump from a line of a beamer frame lands on that frame's pages
// (canonical.js jumpToSource with the slide map). One lualatex, no forks.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CanonicalRenderer } from '../engine/checkpoint/canonical.js';

const SOURCE = String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}{One}
first body line

\begin{itemize}
\item<1-> a
\item<2-> b
\end{itemize}
\end{frame}

\begin{frame}{Two}
second body line

\begin{itemize}
\item<1-> c
\item<2-> d
\item<3-> e
\end{itemize}
\end{frame}
\end{document}
`;

test('every line of a frame jumps to a page of that frame', { timeout: 180_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-slide-jump-'));
  const canonical = new CanonicalRenderer({ workDir: dir });
  try {
    await canonical.ensure(SOURCE, 1);
    const map = canonical.slideMap();
    assert.deepEqual(map.frames.map(({ from, to, fromLine, toLine }) => [from, to, fromLine, toLine]), [[1, 2, 3, 10], [3, 5, 12, 20]]);
    const file = path.join(canonical.workDir, 'canon.tex');
    for (const frame of map.frames) {
      for (let line = frame.fromLine; line <= frame.toLine; line++) {
        const hit = await canonical.jumpToSource({ file, line, source: SOURCE, rootSource: SOURCE, rev: 1 });
        assert.ok(hit && hit.page >= frame.from && hit.page <= frame.to && hit.boxes.length > 0,
          `line ${line} of frame ${frame.index}: ${JSON.stringify(hit && { page: hit.page, line: hit.line })}`);
      }
    }
  } finally {
    canonical.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
