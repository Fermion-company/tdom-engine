// A stand-in for the 435-page book of tex64-internal #150 / the Exp3Translation comparison:
// a ltjsbook with chapters, running heads, a table of contents, cross references, and demo
// code shown with KKluaverb (\KKcodeS ... \KKcodeE). `asis` has one demo listing whose code
// uses an output hook (the cause line of #150); `control` has the same listing without it.
//   node tools/gen-kk-book.mjs <out dir> [chapters=62] [sections=7]
// Writes <out dir>/asis.tex and <out dir>/control.tex. `70 7` is the book ROADMAP.md was measured
// on: 13,383 lines, 438 pages with TeX Live 2026 (KKluaverb 2.3.0).
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
const [OUT, CH = '62', SEC = '7'] = process.argv.slice(2);
const chapters = Number(CH), sections = Number(SEC);
const causeAt = [Math.ceil(chapters / 2), 3];
const GLASS = String.raw`\NewDocumentCommand{\LiquidGlassBox}{m}{%
  \AddToHookNext{shipout/background}{\put(0,-\paperheight){\color{blue!25}\rule{\paperwidth}{\paperheight}}}%
  \fbox{#1}}
\LiquidGlassBox{demo box}`;
const PLAIN = String.raw`\NewDocumentCommand{\PlainFrameBox}{m}{%
  \fboxsep=4pt
  \fbox{#1}}
\PlainFrameBox{demo box}`;
const body = (variant) => {
  const out = [];
  for (let c = 1; c <= chapters; c++) {
    out.push(String.raw`\chapter{翻訳の章 ${c}}\label{ch:${c}}`, '');
    for (let s = 1; s <= sections; s++) {
      out.push(String.raw`\section{節 ${c}.${s} の主題}\label{sec:${c}-${s}}`, '');
      for (let p = 1; p <= 5; p++) {
        out.push(`Mk${c}x${s}p${p} これは第${c}章第${s}節の段落${p}である。翻訳書の本文を模した段落で、用語の定義とその使い方を順に述べ、前の節で導入した記法を引き継いで説明を続ける。読者が途中から読んでも意味が通るように、主語と目的語を省かずに書く。式(\\ref{eq:${c}-${s}})と第\\ref{ch:${c}}章の冒頭も参照する。`, '');
      }
      const cause = c === causeAt[0] && s === causeAt[1];
      out.push(String.raw`\KKcodeS`);
      if (cause) out.push(variant === 'asis' ? GLASS : PLAIN);
      else out.push(String.raw`\newcommand{\demo${'abcdefghij'[s]}}[1]{\textbf{#1}}`, String.raw`\demo${'abcdefghij'[s]}{sample ${c}.${s}}`, String.raw`\begin{itemize}`, String.raw`  \item first entry of listing ${c}.${s}`, String.raw`  \item second entry`, String.raw`\end{itemize}`);
      out.push(String.raw`\KKcodeE`, '');
      out.push(String.raw`\begin{equation}\label{eq:${c}-${s}}`, String.raw`  \int_0^\infty e^{-${s}x}\,dx = \frac{1}{${s}}`, String.raw`\end{equation}`, '');
      out.push(`Tail${c}x${s} 式(\\ref{eq:${c}-${s}})は第${c}章第${s}節の基準式である\\footnote{第${c}章第${s}節の脚注。}。`, '');
    }
  }
  return out.join('\n');
};
const doc = (variant) => String.raw`\documentclass[11pt,a4paper]{ltjsbook}
\usepackage{luatexja}
\usepackage{amsmath,amssymb}
\usepackage{xcolor}
\usepackage[margin=22mm]{geometry}
\usepackage{KKluaverb}
\title{翻訳書の代用原稿}
\author{TDOM Engine}
\begin{document}
\frontmatter
\maketitle
\tableofcontents
\mainmatter
${body(variant)}
\end{document}
`;
mkdirSync(OUT, { recursive: true });
for (const variant of ['asis', 'control']) writeFileSync(path.join(OUT, `${variant}.tex`), doc(variant));
console.log(JSON.stringify({ chapters, sections, causeAt, lines: doc('asis').split('\n').length }));
