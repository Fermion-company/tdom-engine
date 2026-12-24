# 06. 正確性確認・性能観測・現在の制限

この章は、現行実装がどこで正確性を確認し、どこに制限を持つかを整理する。将来の性能目標ではなく、現在のコードとテストから読める地図である。

## 6.1 正確性を支える経路

現行 engine は、すべてを自前組版で完全再現しようとしていない。低レイテンシの構造化表示と、canonical TeX 出力を組み合わせる。

| 経路 | 役割 |
| --- | --- |
| resident TeX daemon | 編集 block を速く再処理し、real MVL・refs・labels・font 情報を返す |
| page builder | TeX の page builder と LaTeX output routine 相当を JavaScript 側で再構成する |
| canonical layer | 通常の `lualatex` で PDF/SVG/text/paper 情報を作る正本 |
| visual fidelity gate | structured/exact chunk が canonical と食い違う block を demotion する |
| safety gate | page-global に危険な構文を structured path から外す |
| block-level rescue | 局所的に output routine を変える block を exact chunk として扱う |
| shipping chain | `TDOM_SHIP=1` のとき、実 output routine のページ境界 checkpoint から page SVG を再 ship する |

PDF export は canonical layer から出る。checkpoint 表示 state は編集体験のための高速表示であり、最終 PDF の正本ではない。

## 6.2 テスト

`npm test` は次の 6 ファイルを実行する。

| ファイル | 件数 | 主な対象 |
| --- | ---: | --- |
| `tests/canonical.test.js` | 9 | canonical PDF/SVG/text/paper、aux fixed point |
| `tests/engine-v3.test.js` | 14 | チェックポイントエンジン、編集、rescue/opaque、PDF export |
| `tests/fidelity.test.js` | 12 | verify token、page-window、demotion 判定 |
| `tests/hot-path.test.js` | 10 | 編集ホットパス、bounded verification、background chain、壊れた source の凍結 |
| `tests/server-api.test.js` | 2 | server API と DOM/PDF API |
| `tests/shipping.test.js` | 3 | shipping chain、page resume、engine 統合 |

合計は 50 件である。一部テストは `lualatex` など外部 TeX toolchain が無い環境では skip される。

## 6.3 safety gate の現在地

`engine/checkpoint/safety.js` は、document-level に structured path を壊す package/body token を検出する。現在の unsafe には、custom output routine、shipout hook、`newgeometry`、`balance` などが含まれる。本文で `shipout/background`・`shipout/foreground` に足す描画は document-level ではなく、呼び出しを TeX が読むページから後ろだけが正規の紙面を待つ（docs/10 §10.2b）。標準 class option の `twocolumn`、option なしで `\begin{document}` の時点で二段組の class（IEEEtran。boot が報告する `\if@twocolumn` で決める）と本文中の `\onecolumn` / `\twocolumn` は canonical-addressed policy、`marginpar` / `marginnote` は canonical-only block で扱う。

`pdfpages` の読み込み自体は unsafe package ではない。`\includepdf` は block-level rescue の対象である。

## 6.4 block-level rescue

`engine-v3.js` の `OUTPUT_HIJACK_RE` に一致する block は、通常の構造化 chunk ではなく exact chunk として扱われる。現行対象は、`multicols`、`paracol`、`longtable`、`landscape`、`mdframed`、`framed`、`shaded`、breakable `tcolorbox`、`\includepdf` である。tabularray の `longtblr`・`longtabs` は最初から対象にはしない。isolated compile は preamble しか持たず、本文で表の前に置いた `\SetTblrInner` などが表に効かないためで、TeX が本文の中で組んだ表の box がその位置からページに収まらないときだけ、project package の breakable box と同じく、その位置で isolated compile に回して分割する（`rescue-offsets.js`）。収まる表は TeX の box のまま出し、box が無い表のページは正確な紙面を待つ（#148、Astra 第 14 回）。isolated compile に回せない長い表は、chain の中で TeX に分割させる（次の段落）。

tabularray は長い表を自分で割る。表の前で `\pagegoal` と `\pagetotal` を読み、残りに入る行までを組んで `\newpage` を置き、次のページで読み直す（`\__tblr_build_long_table:n`）。chain の `\vsize=\maxdimen` のページには残りが無いので、そのままでは表は必ず box 一つになる。driver はこの関数を包み（`tex-templates.js`）、JOB と RENDER の間だけ、`\pagegoal` の代わりに page builder が測った残りを読ませる（`daemon.lua` の `tdom_table_open`）。表は本文の流れの中で組まれるので、本文が定義した命令も設定もそのまま効き、`\NewTblrEnviron` と `\SetTblrOuter[…]{long}` で作った環境でも名前を知る必要が無い。表の各部分は先頭に印（galley の item `tb`）を残す。印は、組んだときの残り（`r`）と、同じ行で切れる残りの範囲（`lo` 以上 `hi` 未満）を持つ。page builder は印の位置の残りを `tableRooms` に記録し、`rescue-offsets.js` の `owedTableRooms` が範囲の外に出た表だけを選ぶ。選ばれた block は残りを `block.tableRooms` に持ち、job の prelude（`job-body.js` の `tableRoomsTeX`）で TeX に渡して、async rescue の walk が組み直す（`contextNativeOwed`）。前の表の切れ目が後ろの表を動かすので、一度に一つずつ、文書の順に組み直す。同じテキストで 6 回まで。表に文字を打っている間は `tableRooms` を引き継ぐので、分割は保たれる。まだ残りが分からない最初の walk では割らず、表の前の余白（`presep`）だけを印刷と同じに置く。表がページの先頭に来ると分かったときは、印刷と同じく余白の代わりに `\hbox{}\kern-\topskip` を置かせる。`tests/long-table-rooms.test.js` が LuaLaTeX の紙面と比べる。tabularray の内部がこの読み方をしない版では包まず、表は box 一つのままになる。

収まるかどうかは表の box そのもので測る（Astra 第 22 回）。block には表の後ろに続けて書いた段落も入るので、block の items を page builder と同じく上から置き、表の box がページの下を越えるときだけ分割する。表の後ろの行がページを越えるだけなら、その行は印刷と同じく次のページへ送られ、TeX の box が正しい。表の box は背の高さではなく、tabularray が `\vsize=\maxdimen` のページで表の前に置く印（幅も高さも無い空の `\hbox{}` と、`-\topskip` の kern）の次の box として見分ける（`rescue-offsets.js` の `tableBoxes`）。印の数が block の開く表の数と合わないときは分割しない。同じ block の写真・`tcolorbox`・`minipage`・数式がページを越えても、表は分割しない（Astra 第 23 回）。表を開くかどうかは TeX が実行する部分だけで見る：コメント、`verbatim`・`lstlisting`・`minted` などの literal 環境（preamble が宣言した名前も）、`\verb`・`\lstinline`・`\mintinline`・`\detokenize` の中の `\begin{longtblr}` は表ではない。isolated compile は preamble しか持たないので、分割してよいのは、`\begin{document}` から表までの本文が表の使いうる状態を何も変えていないと示せるときだけである（Astra 第 23 回、`rescue-classifier.js` の `bodyRisk`・`tableRisk`）。本文に定義や設定が一つでもあれば isolated compile には回さず、chain の中で TeX に分割させる。数えるのは、`\newcommand`・`\def`・`\let`・`\Declare…`・`\NewDocumentCommand`・`\NewColumnType`・`\SetTblr…`・`\sisetup`・`\setlength`・`\newcounter`・`\pgfkeys`、expl3 の代入、`\input` などの読み込み、`=` による代入、group の外に残る文字の大きさや書体の切り替え、名前が宣言のように見える未知の命令である。group の中の局所的な定義と切り替えは group を閉じれば消えるので数えないが、`\gdef`・`\global`・`\input` などは group の中でも数える。preamble で定義した命令は、その中身まで同じ規則で調べる。表の中身も、使う命令と環境が既知のもの（tabularray・siunitx・文字・参照・数式の命令）か preamble で定義したものだけのときに限る。ただし、代入先がすべて preamble 自身が作った変数（`\newcount`・`\newlength`・`\newif`・`\…_new:N`、preamble が `.is family` で宣言した pgfkeys の家の `.store in` の先）か expl3 の作業用変数（`\l_tmpa_tl` など）である代入は、表がそれを読めないと示せれば数えない（`readsTargets`）。読めないと言えるのは、表の中身、表が使う preamble の命令（中身までたどる）、preamble 自身の設定とフック（定義の外の `\SetTblrInner`・`\NewColumnType`・`\AtBeginEnvironment` などの引数）のどこにもその名前が無く、表が中身を読めない命令（`\DeclareMathOperator` など）も使わないときである。pgfkeys は、宣言した家の、値をしまうだけの鍵（`.code`・`.style` を持たず、パスを書かない）への代入だけを数えない。マクロが引数で受けた鍵は、使った場所の引数で確かめる。こうして、作業用のレジスタで数えるマクロ（`\k=0 \loop\advance\k…`）や、自分の家の鍵をしまうマクロ（#148 の手引きの `\MetaLine`）の後でも、表は分割される。分割した表は、そのとき TeX の box の寸法を覚えておき（`block.contextNative`）、上の編集などで表が置かれる位置が変わってその box が収まるようになったら、async rescue の walk で表を chain の中で組み直して TeX の box に戻す（`contextNativeOwed`、`engine-v3.js` の `#asyncRescueOne`）。分割の判断は表の文字列ではなく、表の置かれる場所で決まる。

印と表の box の間にある engine 自身の印（`ev`・`tl`）は寸法を持たないので、page builder と同じく読み飛ばす（`tableBoxes`）。cleveref のもとで表の鍵に `label=` があると、見出しの `\label` がページ番号を設定して戻すため `ev` が二つ入る。読み飛ばさなかった間は、打った直後の表が見つからず、815bp の box 一つのまま 550bp のページに置かれていた（tex64-internal #148）。

tabularray がこの印（`\hbox{}\kern-\topskip`）を置くのは `\pagegoal` が `\maxdimen` のとき、つまり表がページの先頭にあるときだけである（残りを渡せない版の tabularray では、chain のページがいつもそう見える）。脚注などの insert は、ページを閉じない組版の上でも `\pagegoal` から自分の分を引く。そのため文書の最初の脚注より後ろでは、長い表に印が付かない（表の前の余白 `presep` で始まる）。印だけを手がかりにしていた間は、脚注のある文書の表が見つからず、ページの下を越えた表が box 一つのまま置かれて、仮の紙面が LuaLaTeX より 1 ページ多くなっていた（#148 の装飾文書は LuaLaTeX が 19 ページ、仮の紙面が 18 ページ。表の 60 行が 1 ページに重なっていた）。印が block の表の数に足りないときは、tabularray がどの長い表の前にも置く並び（vertical mode を出るための空行、高さ 0 の罫線、`\nobreak`。`\__tblr_build_long_table:n`）も表の始まりとして数える。印が全部の表に付いている block の扱いは変わらない。分割は isolated compile が実際のページの残りで行うので、同じページの脚注の分だけ 1 ページ目の表は短くなり、印刷と同じ行で切れる。`tests/live-preview-regressions.test.js` と `tests/split-box-pages.test.js`（脚注の後ろの 48 行の表を LuaLaTeX と比べる）が見る。

分割した表に文字を打っている間は、その分割を保つ（`segmenter.js` が編集された block に付ける `contextSplit`、`typeset-dispatch.js`、`rescue-offsets.js` の `keepsContextSplit`）。打鍵のたびに表を chain の中で組むと、isolated compile が届くまで表はページより背の高い box 一つになり、次のページに表が頭からもう一度出て、文書が 1 ページ増え、walk が表の組版の時間だけ lock を持った（48 行で 1.2 s）。保つのは、前の galley があり、新しいテキストでも isolated compile が本文と同じに組むと示せる（`isolationRisk` が無い）tabularray の長い表だけである。新しいテキストの isolated compile が届くまでは前の分割を見せる（stale-first）。その isolated compile が表をその場所に丸ごと収めたとき（行を消した、上のページが短くなった）、または本文の状態が表に届くようになったときは、`queueMovedOffsets` が `contextNativeOwed` を立てて TeX の box に戻す（同じテキストで 3 回まで）。

isolated compile が組むのは表の block 全体である。表の前の行も、表の後ろに続けた注記も、表と同じ規則（既知の命令か preamble の定義だけを使い、本文が代入した変数を読まない）で調べる（Astra 第 24 回：表の後ろの注記が、本文で 2026 にしたレジスタを preamble の 2024 で印刷した）。preamble の定義は、本体だけでなく引数の指定と省略時の値も中身として調べる。`\newcommand{\campaign}[1][\number\surveyyear]{#1}` の `[…]`、xparse の `O{…}`・`D<>{…}`・`R`・`E` の既定値、`\newenvironment` の省略時の値、`\NewDocumentEnvironment` の引数指定である（同：行が省略時の値からレジスタを読み、12 行とも 2024 になった）。`\let`・`\NewCommandCopy` はその時点の中身を写し、後で元の命令を定義し直しても変わらない。`\providecommand` はすでにある定義を残す。preamble に先の定義が無い名前はパッケージの定義かもしれないので、表の block で使えば分割しない。`\csname` で組み立てた名前の定義は読めないものとして扱う。

isolated compile が受け取るのは、preamble、ラベルの表、前の block の終わりのカウンタの値である（`engine.counters`：part から paragraph までの見出し、equation・figure・table・footnote、preamble の `\newcounter`・`\newtheorem`）。本文が数え方を変えたこと（`\counterwithin`・`\counterwithout`・`\numberwithin`・`\appendix`・`\mainmatter` など、`\pagenumbering`）や、ページの区切り方を変える `\raggedbottom`・`\flushbottom`・`\enlargethispage`・`\twocolumn`・`\onecolumn` は受け取らない（同：本文の `\counterwithin{table}{section}` の後、見出しが 表1.1 のところ 表1 になった）。そこで、これらが本文にあれば分割しない設定として数える（`\graphicspath`・`\urlstyle`・`\allowdisplaybreaks` と、`=` を書かない TeX の内部パラメタの設定 `\hyphenpenalty 10000` も同じ）。渡されないカウンタを `\stepcounter`・`\refstepcounter` するのも数える。tabularray の長い表はどれも table カウンタで番号を振る。分割するのは、`\thetable`（`\p@table` も）が、preamble の `\counterwithin`・`\numberwithin`・`\renewcommand\thetable` を含めて、渡されるカウンタだけで印刷されるときに限る（`counterRisk`）。class 自身の `\thetable` は table と見出しのカウンタしか読まないとみなす。preamble の定義の中で `\counterwithin` などを使うときは、どこで使われるかを追わずに分割しない。tabularray の template（`\DefTblrTemplate`）が渡されないカウンタ（`\thepage` など）を読むときも分割しない。block の中に次のものがあっても分割しない：`\label`（block の番号付きの見出しの後と、番号付きの数式の中を除く。見出しは `\part`・`\chapter`・`\section`・`\subsection` の星無しで、class のものであり、preamble が `secnumdepth` に触れず、番号が渡されるカウンタだけで印刷されるときに限る。tabularray の `label=` は表の番号を取るのでよい）、パッケージのカウンタで番号を振る環境（`auto counter` の tcolorbox、`\newtcbtheorem`、`\newfloat`）、`verbatim`・`comment` 以外の literal 環境（`lstlisting` の caption など）、`resume` で前のリストの番号を続けるリスト。表の前で `\begingroup` が閉じずに残っているときも、その中の宣言が表に届くので分割しない。

これは文書全体を opaque にする処理ではない。局所 block を exact に寄せ、周辺 block は可能なら checkpoint path に残す。

## 6.5 visual fidelity gate

`fidelity.js` は canonical page text と chunk text から verify token を作り、近傍 page window で containment を見る。token は文字 bigram ベースで、ラテン語だけを単語、CJK だけを bigram と分ける実装ではない。

page count mismatch は report されるが、それだけで即座に文書全体を opaque にするわけではない。demotion は block/chunk 単位で起きる。

## 6.6 現在の制限

| 領域 | 現在の扱い |
| --- | --- |
| custom output routine | document-level unsafe として structured path から外れる |
| class option / body-switch two-column | canonical PDF 面 + resident LuaLaTeX 行計測 + 可視本文領域の SyncTeX 実列 overlay |
| margin notes | 本文 galleyを保持する canonical-only block |
| `onecolumn` / `twocolumn` switch | TeXの実出力箱を吸収し、active column stateをcheckpointへ保存 |
| mid-document geometry change / `balance` | safety gate の対象 |
| block-local output hijack | block-level rescue で exact chunk 化 |
| footnote splitting | page builder は footnote を扱うが、TeX と同じ分割を完全再現する実装ではない |
| float placement | 代表的な placement は扱うが、package が output routine を置き換える場合は rescue/opaque 側 |
| shell escape | resident root は `tdomfork.c` の読み込みに `--shell-escape` を使う。canonical/isolated compile は shell-escape flag を渡さない |
| Windows | resident daemon は `tdomfork-win.c` のプロセス複製で動く（docs/03 §3.2a）。複製先は別の program を起動できないので、shell escape で外部 command を呼ぶ block は resident で組めない |
| external tools | `lualatex`、`pdftocairo`、`pdftotext`、`pdfinfo` の有無で canonical 取得範囲が変わる |
| shipping chain | `TDOM_SHIP=1` のときだけ動く。hyperref 系のように root が ship 前に PDF を開く文書では無効化され、cold canonical が表示を持つ |

## 6.7 性能値の読み方

docs では固定の性能保証値を置かない。実際のレイテンシは TeX toolchain、文書サイズ、dirty block 数、exact render の有無、canonical cooldown、外部 PDF tool の有無に依存する。

現行コード上の大きな挙動は次である。

- foreground verification には bounded budget がある。
- background chain は idle 後に走る。
- high-fidelity render は dirty block 数や render budget によって抑制される。
- canonical layer は cooldown と cache を持つ。
- shipping chain は有効時のみ idle boot / resume wave として動く。
- export PDF は表示 state ではなく canonical 経路で作る。
