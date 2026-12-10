// A LuaLaTeX book (ltjsbook) split into chapter files read with \include, with a marker (Mk###)
// at the end of every place a writer types: body paragraphs, list items, theorem bodies,
// footnotes, captions, table cells, a wrapped paragraph, a breakable box, two columns.
//   node tools/gen-include-book.mjs <out dir> [chapters=4] [sections=5] [split=0] [refs]
// `split` is the number of a chapter whose later sections go to chapters/ch<N>b.tex, read by
// \input at the end of the chapter's own file; `refs` ends the first of those sections with
// references to other chapters. Writes main.tex, chapters/ and markers.json (where each marker
// is). The books ROADMAP.md was measured on, with TeX Live 2026: `4 5` is 69 pages, `4 5 2`
// the same with chapter 2 in two files, `14 5 7 refs` 239 pages (past TeX64's chapter window).
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [OUT, CHAPTERS = '4', SECTIONS = '5', SPLIT = '0', REFS = ''] = process.argv.slice(2);
const firstSplitSection = Math.floor(Number(SECTIONS) / 2) + 1;
mkdirSync(path.join(OUT, 'chapters'), { recursive: true });

const SENT = [
  '位相空間の基本的な性質を確認しておくと後の議論が見通しよくなります',
  'この節では連続写像の定義を述べたあとでいくつかの例を順に調べます',
  '開集合の族が満たすべき条件は三つありそれぞれを別々に検証します',
  '有限個の開集合の共通部分がまた開集合になることは定義から直ちに従います',
  '距離空間の場合には開球を使って位相を具体的に書き下すことができます',
  '収束列の極限が一意に定まるためにはハウスドルフ性が必要になります',
  'コンパクト集合の連続像がコンパクトになることを次の定理で示します',
  '証明の方針は被覆の逆像を取って有限部分被覆を選び直すというものです',
  'ここで使った議論は後の章で一様連続性を扱うときにもう一度現れます',
  '読者は具体的な例として実数直線の閉区間を思い浮かべておくとよいでしょう',
  '記号が増えてきたので本書で使う約束をこの段落でまとめておきます',
  '写像の合成に関する結合法則は以降とくに断らずに用いることにします',
];
let seed = 12345;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
// no sentence twice in the book (a real manuscript does not repeat its lines)
let sentenceNo = 0;
const KANA = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわ';
const uniq = (text) => { const n = ++sentenceNo; return '第' + n + '項' + KANA[n % KANA.length] + KANA[(n * 7) % KANA.length] + 'として' + text; };
let mk = 0;
const markers = [];
const mark = (file, context) => {
  const id = 'Mk' + String(++mk).padStart(3, '0');
  markers.push({ id, file, context });
  return id;
};
const para = (file, context, n, tail = '') => {
  const s = [];
  for (let i = 0; i < n; i++) s.push(uniq(SENT[rnd(SENT.length)]) + (rnd(4) === 0 ? '（$x_{' + (i + 1) + '}\\in U$ とします）' : '') + '。');
  return s.join('') + tail + mark(file, context);
};

for (let c = 1; c <= Number(CHAPTERS); c++) {
  const file = `chapters/ch${c}.tex`;
  const L = [];
  L.push(`\\chapter{位相と連続性 その${c}}`, `\\label{chap:${c}}`, '');
  L.push(para(file, 'body', 4), '');
  const split = c === Number(SPLIT);
  let splitLine = -1, splitMarker = -1;
  for (let s = 1; s <= Number(SECTIONS); s++) {
    if (split && s === firstSplitSection) { splitLine = L.length; splitMarker = markers.length; }
    L.push(`\\section{基本的な構成 ${c}.${s}}`, `\\label{sec:${c}-${s}}`, '');
    L.push(para(file, 'body', 5), '');
    L.push(para(file, 'body', 3) + '\\footnote{脚注の中でも補足を書きます。' + mark(file, 'footnote') + '}', '');
    L.push('\\begin{equation}', `  \\label{eq:${c}-${s}}`, '  d(x,z) \\le d(x,y) + d(y,z)', '\\end{equation}', '');
    L.push(para(file, 'after-equation', 4), '');
    if (s % 2 === 1) {
      L.push('\\begin{theorem}', `\\label{thm:${c}-${s}}`, uniq('コンパクト空間からハウスドルフ空間への連続な全単射は同相写像です') + '。' + mark(file, 'theorem'), '\\end{theorem}', '');
      L.push('\\begin{proof}', '閉集合の像が閉集合になることを示せば十分です。' + uniq(SENT[rnd(SENT.length)]) + '。' + mark(file, 'proof'), '\\end{proof}', '');
    }
    L.push('\\begin{itemize}', `  \\item ${uniq(SENT[rnd(SENT.length)])}。${mark(file, 'item')}`, `  \\item ${uniq(SENT[rnd(SENT.length)])}。${mark(file, 'item')}`, `  \\item ${uniq(SENT[rnd(SENT.length)])}。`, '\\end{itemize}', '');
    L.push(para(file, 'after-list', 6), '');
    if (s % 2 === 0) {
      L.push('\\begin{table}[htbp]', '  \\centering', `  \\caption{性質の比較 ${c}.${s} ${mark(file, 'caption')}}`, `  \\label{tab:${c}-${s}}`,
        '  \\begin{tabular}{lcc}', '    \\toprule', '    空間 & コンパクト & 連結 \\\\', '    \\midrule',
        `    閉区間 ${mark(file, 'cell')} & はい & はい \\\\`, '    開区間 & いいえ & はい \\\\', '    有理数全体 & いいえ & いいえ \\\\', '    \\bottomrule', '  \\end{tabular}', '\\end{table}', '');
      L.push(para(file, 'after-table', 5), '');
    } else {
      L.push('\\begin{figure}[htbp]', '  \\centering', '  \\includegraphics[width=0.6\\linewidth]{example-image-a}', `  \\caption{開被覆の様子 ${c}.${s} ${mark(file, 'caption')}}`, `  \\label{fig:${c}-${s}}`, '\\end{figure}', '');
      L.push(para(file, 'after-figure', 5), '');
    }
    L.push(`式~\\eqref{eq:${c}-${s}} と第~\\ref{sec:${c}-${s}} 節の議論を合わせると次のことが分かります。` + para(file, 'body-ref', 4), '');
    if (s === 1) {
      L.push('\\begin{wrapfigure}{r}{0.35\\linewidth}', '  \\centering', '  \\includegraphics[width=\\linewidth]{example-image-b}', `  \\caption{回り込みの図 ${c}}`, '\\end{wrapfigure}', para(file, 'wrap-para', 8), '');
      L.push(para(file, 'after-wrap', 4), '');
    } else if (s === 2) {
      L.push('\\begin{tcolorbox}[breakable,enhanced,title={補足 ' + c + '}]', para(file, 'tcb', 6), '', para(file, 'tcb', 6), '\\end{tcolorbox}', '');
      L.push(para(file, 'after-tcb', 4), '');
    } else if (s === 3) {
      const rows = [];
      for (let r = 1; r <= 28; r++) rows.push(`    ${r} & ${uniq('空間の例')} ${r % 9 === 0 ? mark(file, 'longtable-cell') : ''} & 可 \\\\`);
      L.push('\\begin{longtable}{rlc}', '    \\toprule', '    番号 & 内容 & 判定 \\\\', '    \\midrule', '    \\endhead', ...rows, '    \\bottomrule', '\\end{longtable}', '');
      L.push(para(file, 'after-longtable', 4), '');
    } else if (s === 4) {
      L.push('\\begin{multicols}{2}', para(file, 'multicol', 6), '', para(file, 'multicol', 6), '\\end{multicols}', '');
      L.push(para(file, 'after-multicol', 4), '');
    } else {
      L.push('\\begin{lstlisting}', 'for i in range(10):', '    print(i * i)', '\\end{lstlisting}', '');
      L.push('\\begin{enumerate}', `  \\item ${uniq('手順を確認します')}。${mark(file, 'enum')}`, '  \\begin{enumerate}', `    \\item ${uniq('入れ子の項目です')}。${mark(file, 'enum-nested')}`, '  \\end{enumerate}', `  \\item ${uniq('結果をまとめます')}。`, '\\end{enumerate}', '');
      L.push(para(file, 'after-enum', 4), '');
    }
    L.push('\\begin{align}', '  f(x) &= \\sum_{n=0}^{\\infty} a_n x^n \\\\', '  g(x) &= \\int_0^x f(t)\\,dt', '\\end{align}', '');
    L.push(para(file, 'after-align', 7), '');
    const last = Number(CHAPTERS);
    const others = split && s === firstSplitSection && REFS === 'refs'
      ? `（第\\ref{chap:1}章と\\ref{sec:${Math.min(c + 2, last)}-2}節、\\pageref{sec:${Math.min(c + 5, last)}-1}ページ、\\ref{sec:${Math.max(c - 4, 1)}-4}節）`
      : '';
    L.push(para(file, 'body', 6, others), '');
  }
  if (splitLine < 0) writeFileSync(path.join(OUT, file), L.join('\n') + '\n');
  else {
    const later = `chapters/ch${c}b.tex`;
    writeFileSync(path.join(OUT, file), L.slice(0, splitLine).join('\n') + '\n' + `\\input{chapters/ch${c}b}\n`);
    writeFileSync(path.join(OUT, later), L.slice(splitLine).join('\n') + '\n');
    for (const marker of markers.slice(splitMarker)) marker.file = later;
  }
}

const main = String.raw`\documentclass[a4paper,11pt]{ltjsbook}
\usepackage{amsmath,amssymb,amsthm}
\usepackage{graphicx}
\usepackage{booktabs}
\usepackage{wrapfig}
\usepackage[most]{tcolorbox}
\usepackage{longtable}
\usepackage{multicol}
\usepackage{listings}
\usepackage{hyperref}
\newtheorem{theorem}{定理}[chapter]
\title{位相空間論の基礎}
\author{試験 太郎}
\date{}
\begin{document}
\frontmatter
\maketitle
\tableofcontents
\mainmatter
${Array.from({ length: Number(CHAPTERS) }, (_, i) => `\\include{chapters/ch${i + 1}}`).join('\n')}
\end{document}
`;
writeFileSync(path.join(OUT, 'main.tex'), main);
writeFileSync(path.join(OUT, 'markers.json'), JSON.stringify(markers));
console.log(JSON.stringify({ markers: markers.length }));
