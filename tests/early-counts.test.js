// What a chapter has counted before a block of it (engine/early-counts.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countsBefore, numbered, theoremsOf } from '../engine/early-counts.js';

const steps = (text, counters = [], theorems = new Map()) =>
  [...countsBefore(text, counters, theorems).matchAll(/\\(stepcounter|setcounter|addtocounter)\{([^}]*)\}(?:\{(-?\d+)\})?|\\appendix/g)]
    .map(([all, how, name, value]) => (how === 'stepcounter' ? name : how ? `${name}=${value}` : all));

test('everything that counts above a block is a step, in its order', () => {
  assert.deepEqual(steps(String.raw`\section{A} a\footnote{b} \subsection*{c} \section*{d} % \section{no}
\subsection{B}\footnote[3]{x}\footnotemark \footnotetext{y} \appendix \section{C}`),
  ['section', 'footnote', 'subsection', 'footnote', '\\appendix', 'section']);
  assert.deepEqual(steps(String.raw`\begin{align}a\\b\notag\\c\end{align}\begin{align*}a\\b\end{align*}\begin{equation}x\end{equation}`),
    ['equation', 'equation', 'equation']);
  assert.deepEqual(steps(String.raw`\begin{figure}\caption{a}\end{figure}\begin{table}\caption{b}\end{table}\caption{lost}\begin{longtable}{l}a\end{longtable}`),
    ['figure', 'table', 'table']);
  assert.deepEqual(steps(String.raw`\setcounter{section}{4}\addtocounter{figure}{-1}\setcounter{page}{\value{x}}`), ['section=4', 'figure=-1']);
});

test('the chapter begins with the counts of the book, under names that are counters\'', () => {
  assert.deepEqual(steps('', [['chapter', 3], ['a@b', 2], ['bad{', 1], ['footnote', '7']]), ['chapter=3', 'a@b=2']);
});

test('a theorem steps the counter it shares', () => {
  const theorems = theoremsOf(String.raw`\newtheorem{thm}{Theorem}[section] \newtheorem{lem}[thm]{Lemma} \newtheorem*{rem}{Remark} %\newtheorem{no}{No}`);
  assert.deepEqual([...theorems], [['thm', 'thm'], ['lem', 'thm']]);
  assert.deepEqual(steps(String.raw`\begin{lem}a\end{lem}\begin{rem}b\end{rem}\begin{thm}c\end{thm}`, [], theorems), ['thm', 'thm']);
  assert.ok(numbered(String.raw`\begin{lem}a\end{lem}`, theorems));
  assert.ok(!numbered(String.raw`\begin{rem}a\end{rem} \section*{b} plain words`, theorems));
});
