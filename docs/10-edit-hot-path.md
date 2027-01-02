# 10. 編集ホットパスの現行実装

この章は、`engine-v3.js` の編集 1 回で同期的に何が走り、何が非同期に回るかを示す地図である。

## 10.1 hot path の入口

`server.js` の `POST /edit` は `engine.edit(start, end, text)` を engine queue に入れる。engine 側では `#update()` が次を行う。

1. 直近編集時刻を記録する。
2. 実行中の background chain を abort する。
3. 必要なら in-flight background JOB を `SIGKILL` する。
4. chain lock を取り、`#updateInner()` を実行する。

編集応答は、この lock 内で作った patch/report を返す。canonical compile、exact chunk render、rescue compile、deferred chain は同期応答に載らない。update と非同期 patch は engine の一つのカウンタ（`rev`）で番号が付くが、update の report は update が返ってから呼び出し側（`server.js`）が出し、その間に着地した仕事（canonical の検証、chain lock を待っていた render の着地）の patch は先に出る。frame は report を report の順にだけ適用し（`appliedReportRev`）、各ページにはそれまでに届いた中で最も新しい display list を残す（`pageListRev`、`web/app.js`）。後の番号の patch と比べて update を捨てると、その source revision ごと失われ、各ページが一つ前の revision の source mapping を求め続けた（tex64-internal #121: undo の後や、preamble の reboot 中に積まれた打鍵の後、次の canonical まで数分 Live に戻らなかった）。後から届いた古い report は、それより新しい patch のあとで手つかずのページの list だけを持ち込み、ページの集合（ページ数、末尾の削除、末尾への追加）は変えない（`pageTopologyRev`。古い report が新しく増えた 3 ページ目を消し、消えた 2 ページ目を戻していた）。その report より新しい patch で、一つ前の source のうちに塗られたページは、絵はそのままでも source revision とクリックの source mapping が古いので、その report の source で組み直す（engine の番号は一つなので、その patch はその report の source から作られている）。

## 10.2 safety と boot

structured 文書の plain 本文が exact graphics の直前にある場合、単一段落の編集で
native closure・投入時 catcode・glyph fidelity を確認し、縦組版の全 item 寸法と報告済み
exit state が一致すれば、本文の更新を返してから隣接 graphics を settle pass で確認する。
応答の chainVerdict は `verify` であり、収束済みとは宣言しない。TeX hook の未報告状態が
あり得るため確認自体は省略しない。同じ段落への連続入力は未完了の確認を引き継ぎ、
裏処理で差分が見つかった場合や別の chain work が合流した場合は通常の保守的経路へ戻る。

`#updateInner()` は最初に document bounds と preamble hash を取り、`classifyDocument()` を呼ぶ。

- safety gate が unsafe なら `#opaqueUpdate()` へ行く。
- preamble hash が変わったら `#bootRoot()` で resident root を起動し直す。
- boot 失敗時は opaque に demote し、同じ preamble で毎打鍵 boot しない。

raw source に危険環境が見えなくても、ローカル macro / custom environment の定義依存が
page-building sink（環境、native column switch、強制列/改ページ、output routine primitive）へ到達する
alias は ordered effect certificate を作る。開始・終了効果を一意に証明できる call site は source offset
上の virtual event として segmenter に渡し、マクロで隠した `multicols` の内側を一つの atomic layout
block にする。ブロックは stale-first を保ったまま exact rescue / ShippingChain へ送り、full canonical は
background audit に限定する。証明不能な新 generation は page tree を公開せず last-known-good を保持する。
解析は source generation ごとに作り直し、未使用の危険定義は structured のままにする。

**KKluaverb の literal の中身も gate はコードとして読む（既知の制限）**（tex64-internal #150）。KKluaverb は `\KKcodeS` … `\KKcodeE` を、TeX が行を読む前に process_input_buffer の scanner で literal の文字にするが、gate はその中身を TeX が実行するものとして読む。435 ページの expl3 の本は、章のデモコードの `\AddToHookNext{shipout/background}`（literal の中にあり、本はそれを実行しない）のために全体が opaque になっていた。この呼び出しは document-global ではなくなり、literal の行を TeX がコードとして読まなかったことを job が報告する（§10.2b）。literal の中にあるほかの document-global な効果は今も同じ扱いである。scanner の読み方が確かな文書でだけ literal を空白にして gate に渡す方式を試したが、Astra の監査 9〜12 で毎回、TeX が実行するコードを gate から隠す文書が見つかったので、すべて戻した（`update-prepare.js`、`rescue-classifier.js`、`engine-v3.js`、engine の状態は 46ce0df と同じ。`kkluaverb.js`・`kkluaverb-probe.js` は消した）。試したもの：
- 本文が始まるときの scanner の状態をソースから推測する（6f61c0b・c5d889a・08fe1db）。読み込みを飛ばしうるものの手前でだけ数え、ファイルを読みうる命令を名前で探して決まった形の `\input` だけを辿り、辿ったファイルを時刻と大きさ、のちに SHA-256 で照合した。条件分岐の中の読み込みと括弧の無い `\input`（監査 9）、expl3 の任意の input とコメントを挟んだ `\input`、子の profile の変更（監査 10）、`\CatchFileDef` で読んだ profile と同じ大きさ・同じ時刻の差し替え（監査 11）を見落とした。
- preamble を LuaLaTeX で組ませ、`\begin{document}` の後の scanner の状態を Lua に報告させる（35a9193）。probe は preamble をもう一度実行するので、preamble の画像変換がプロジェクトの `seal.pdf` を上書きした。ほかに、overlay で変えた preamble の入力を digest から落として前の版の判定を使い、本文のマクロが読む print profile を見ず、probe の job 名（`tdom-kkprobe`）が job 名で選ぶ版を変えた（監査 12）。

やめた理由：scanner の状態は TeX が preamble と本文を実行して初めて決まる。ソースから辿るとファイルを読む書き方の数だけ抜けが残り、TeX に組ませると利用者のファイルとシェルのコマンドに触れ、job 名や overlay まで resident と揃えなければ別の状態を測る。

structured に復帰できる状態になったときは、opaque sticky を外して root を boot し直す。

### 10.2a 表示境界と権威境界

重い多段組文書では「すぐ見せられる範囲」と「正確だと宣言できる範囲」は一致しない。
一つの source offset や page number に両方の責務を持たせず、次の四境界を区別する。

| 境界 | 許されること | 必要な証明 |
| --- | --- | --- |
| `VisualCut` | 旧 exact page 上に編集近傍だけを provisional overlay として見せる | 旧 presentation slot 内に収まり、source region と line witness が一意 |
| `ResumeCut` | 新 generation の TeX replay を開始する | entry state、definition epoch、checkpoint lineage が一致 |
| `PageSealCut` | 一枚の新 exact page を表示候補にする | 完全 replay PDF 内で page ship が閉じ、世代と source snapshot が一致 |
| `TreeCommitCut` | page count と suffix page tree を新世代へ切り替える | 影響 suffix の complete bundle が揃い、generation CAS を通過 |

TeX の実行は編集 offset からではなく、その編集に因果的に先行する最寄りの certified `ResumeCut`
から始める。`multicols` の内部に checkpoint/resume 能力がない場合、開始 alias より前へ戻る。
一方 `VisualCut` は paragraph 内に置いてよいが、常に非権威であり、ページ数・後続ページ位置・
現在 generation の完成を主張しない。複数 generation の共存は presentation slot ごとの
last-known-good と pending 表示に限り、同じ page/tree を途中で splice しない。

現行 Phase A は、ordered effect を証明できた page-building alias を `shipping-exact` policy にする。
source/checkpoint の incremental 処理は維持するが、JS paginator の page patch は表示せず、直前の
exact page を保持して complete ShippingChain wave だけを原子的に昇格する。通常本文の編集応答では
表示不可能な resident state/rescue walk も行わず、source generation を先に ShippingChain へ渡す。
埋め込み画面でも直接編集中の欄がなければ、完成した Shipping の紙面を先に表示する。リプレイごとに SyncTeX の出力も分けて保存する。紙面をクリックすると、その PDF の印字と SyncTeX が指すソースの行を照合して本文や行内数式を開く。照合できない場合は入力を保持して同じ版の canonical PDF を待ち、クリック位置の印字とページ寸法が一致してから編集欄に入力を渡す。直接編集中に届いた Shipping の紙面はその欄に重ねない。
Shipping replay の plain edit admission は brace depth 0 を要求しない。代わりに旧新の source partition が
同じで差分が一つの balanced unit に閉じること、選択した checkpoint の consumed-unit cursor がその unit
より前であることを要求する。したがって `\footnote{...}` や TikZ node の braced visible text も、その
argument 全体を再入力できる cut からだけ replay する。複数ページを生成する巨大 macro argument は一つの
unit のままなので、その unit を既に token list 化した内部 page checkpoint は選ばれない。math、comment、
control word、inline verb / verbatim、TeX 特殊文字は fail closed のままである。moving argument が
出力 manifest を変えた generation は実行できても `TreeCommitCut` を通さず、旧 exact page を保つ。違いが
どの実行も読み返さない `.aux` の行だけの場合は通す（`\listoffigures` の無い文書の `\caption` など。11.7）。
通常の小文書は
`structured` のままなので、この保守策のために canonical 全文 compile を foreground で待たない。
Phase B では lexical paragraph children と `AtomicLayoutRegion` を分離し、領域内でも証明できる
plain-text edit だけを `VisualCut` overlay として先行表示する。

性能契約は、200行級の通常 `structured` 文書で provisional p95 120ms以内、exact/current p95
250ms以内（p99 400ms以内）を目標にする。100ページの `shipping-exact` 文書では source acceptance
p95 150ms以内、edited-page exact p95 850ms以内を目標にし、期限を外した generation は表示せず
last-known-good を保持する。

現行 ShippingChain は `\begin{document}` hook 完了後、最初の user source unit を読む直前に page 0 の
body-root checkpoint を作る。first page の plain edit は preamble を再実行せず、この root から全 body を
exact replay する。replay のために表示要求の canonical を待たせる時間は 700ms を下限とし、直近の canonical 組版より
500ms 以上早く終われる範囲だけ最大3000msまで延長する。その間は重い TeX 処理を並走させない。
replay が拒否された時点か、この時間を過ぎた時点で待機を解除する。過ぎたあとも replay は続け、canonical と
並走させて、先に完成したほうを表示する（11.7）。完成した complete PDF は別の表示期限内に全ページを読み込んでから
原子的に昇格する。どちらも届くまでは旧 exact pixels を保持する。source acceptance と新しい文字の即時描画は同義ではない。

### 10.2b shipout で足される描画（`shipout/background`・`shipout/foreground`）

本文の `\AddToHook` / `\AddToHookNext` がこの二つの hook に足す描画は、LaTeX が組み終えたページの後ろか上に絵を置くだけで、行を動かさない。gate はこの呼び出しを document-global として扱わない（`structural-aliases.js` の `shipout-paint` sink、`safety.js` の `UNSAFE_BODY`）。preamble での呼び出し、`shipout/before`・`shipout/after`・hook 名が `shipout` だけのもの、`\AtBeginShipout` 系は今までどおり document-level unsafe である（tex64-internal #150）。

resident はページを shipout しないので、この描画を出せない。描画が載りうるページの display list にはページ全面の `canon` 命令（`src: '_shipout'`、`paint` はページの印、`display-list.js`）を入れ、その版の正規の紙面が届くまで viewer が確定表示にしない。ほかのページは通常どおり打鍵に追従する。

**待たせるページ**は、呼び出しを TeX が読んだときに開いているページから文書の終わりまでである（`ship-paint.js` `placeShipPaint`）。TeX が読んだコードがページを変えられるのは、それより後の shipout だけである。描画そのもの、hook が持ち続けるコードや足し直すコード、そのコードが行う代入のどれも、すでに shipout されたページには届かない。後ろのどのページに載るかはソースから決められないので、後ろは全部待たせる。開いているページは次のように決める。

- その block より前の内容が終わるページと、block の最初の行のページのうち早いほうとする。
- 前の block との間に空行が無い block は、前の block の段落が閉じる前に読まれうる（文書が定義し直した見出し命令が、段落を閉じる前に描画を足す場合）。その段落の行はまだどのページにも置かれていないので、空行で区切られた block までさかのぼり、そこから数える（`parted`。block の `start`・`end` と本文の末尾の改行で判定する。別ファイルの block どうしと、複数ファイルにまたがる block は区切られていないものとして扱う）。
- TeX がその 1 ページ前をまだ shipout していない場合（読み終えた最後の行が次のページの先頭になる場合）があるので、1 ページ前から待たせる。
- float と脚注は、ソースを読んだ位置ではなく LaTeX が置いた位置に出るので、行の位置に数えない。行を持たない block は前の block の終わりに置く。まだ組めていない block（`pendingExact`。全ページに印が付く）も位置を決めない。

行は block の順にページへ並ぶので、待ちの始まりを決めるのは描画を足す最初の block である。ページはその block のページまでしか読まない。ページ組みのたびに一度だけ求め、正規版の記録との照合と印付けの両方に使う（`engine-v3.js` `#paginateNow`）。

ページの印 `page.shipPaint` は `<block の id>:<描画の元の hash>` である。hash は、描画を足す block すべての本文、本文の中の定義（`classifyStructuralAliasesOfBlocks` の `shipoutPaintDefs`。定義ごとの名前・種類・本体で、同じ block の散文は入らない。`engine.shipPaintDefs`）、preamble（`engine.preHash`）から作る。印は `canon` 命令の `paint` と、ページの本文の署名（`dl.body`、`display-list.js`）の両方に入る。viewer は、display list が変わっていないページ（`web/app.js` `coldFresh`）と、本文の署名が前の版と同じページ（`canonicalShowsBody`）の正規の紙面を有効として扱うので、どちらにも入っていないと、行が動かなかったページは前の描画の紙面を確定として見せ続ける。描画のコードか定義を変えた編集では、待っているページすべての display list が変わる。印が変わったページは `reconcile` が前のページ object を使い回さない（`pagebuilder.js` `sameIdentity`）。

**数える呼び出し**は gate が block の本文に読んだものである（`classifyStructuralAliasesOfBlocks` の `shipoutPaintAt`。block の本文ごとの、呼び出しが始まる位置）。定義の中、コメントの中、gate が知っている literal 環境の中は呼び出しではない。`\AtEndDocument{…}` のような引数の中は呼び出しに数える。`shipoutPaintAt` と `shipoutPaintDefs` は verdict の列挙されない項目で、verdict そのものは本文を連結して判定した結果と同じである。engine の `shipPaintNames`・`shipPaintUsed`・`shipPaintAt`・`shipPaintDefs` は、更新を保留しうる最後の判定（閉じていない構文）の後で書き換える（`update-prepare.js`）。保留された更新は前の block を残すので、前の block と新しい gate の結果が組にならない。

本が見せるだけで実行しないコードは、名前から推測せず、resident がその block を読んだときの観測で外す（`daemon.lua` `tdom_read_observe` / `tdom_read_changes`、JOB の flag `R`）。job の間だけ、LuaTeX が `process_input_buffer` で呼ぶ関数を、もとの関数を呼んでその結果を記録する関数に替える。記録するのは job の本文ファイルの行だけである。報告のときにもとの関数へ戻し、`callback.find` で戻ったことを確かめる。ltluatex が持つ callback の一覧には触れない。一覧に足した関数は文書が宣言した順序の規則（`declare_callback_rule`）で並べ替えられ、後ろへ回った callback の結果を見られない。LuaTeX の `callback.register` は ltluatex が内部に持ち、公開の場所にはエラーを出す関数を置いているので、`luatexbase.uninstall` が戻したものを一度だけ読み、`callback.register` と `luatexbase` をその場で元に戻す。

| 記録 | 意味 | 使い方 |
| --- | --- | --- |
| `changed`（本文の行番号、書かれた行、TeX が読んだ行） | callback が行を書き換えた（KKluaverb は `\KKcodeS` … `\KKcodeE` の行を hex の文字にする） | 呼び出しのある行が書き換えられ、読んだ行に呼び出しの名前が残っていなければ数えない |
| `literal`（行の範囲） | 行を取り出した時点で、その行のどの文字も escape 文字ではなく、次の行を取り出した時点でも backslash が escape 文字ではない（文書が定義した verbatim 環境） | 呼び出しのある行がこの範囲にあれば数えない |
| `quiet` | job の前後で二つの hook の `__hook`・`__hook_toplevel`・`__hook_next` が同じ | 偽なら、文字として読まれたコードが同じ job の中で実行されたとみなし、block の呼び出しを全部数える |

`engine-v3.js` は galley を受け取ったときにこれを block の本文の行に対応づけて `galley.tdomReadAs` に入れる（`ship-paint.js` `textAsRead`）。行末に印が付いただけの行（LuaTeX-ja）は書かれたとおりに読まれた行である。観測が無い block は書かれたとおりに読まれたものとして数える。該当するのは、job がエラーで止まった block、別の本文の galley を持つ block、隔離組版で組む block、job の中で callback が登録し直された job（空の一覧に最初の関数を足した、最後の関数を外した）、callback が行ではない値を返した job、本文ファイルを最後まで読まなかった job、`luatexbase.uninstall` から登録関数を得られなかった process である。flag `R` は、gate が呼び出しを読んだ本文の job にだけ付ける（`engine.shipPaintAt` にその本文がある block。cold preview も同じ）。

cold preview は古い checkpoint から block を読み、間の block を実行しない（間の block が scanner を切っていても、そこではまだ入っている）。cold preview の観測（`tdomReadAs.cold`）は、その block の直前の本文を最後まで組んだ job が「どの呼び出しも命令として読まれなかった」と報告していたとき（`block.previousGalley` の `tdomReadAs.counted === false`）にだけ使う。それ以外は書かれたとおりに数える。

**正規版の記録**は網として残す。`ship-paint.lua` が canonical の shipout のたびに、本文の開始時に無かった内容が hook にあるページを `canon.log` の `TDOMPAINT P <n>` に書き、世代の `shipPaint.pages` になる（`canonical.js` `#readShipPaint`）。待たせているページの外に描画のあるページがあれば `engine.shipPaintStray` を立て、全ページを正規の紙面待ちにする（`engine-v3.js` `#settleShipPaintStray`）。この間の印は `*:<ソース全体の hash>`（preamble と、各 block のファイル・位置・本文）で、どの編集でも全ページの display list が変わる（どの部分がその描画を作るのか分からないため）。現在の版の正規版でそのページが無くなれば戻る。照合は正規版が届いたときと更新の外で行う再ページ組みのときだけで、更新の途中（block は新しい本文、版番号は前の紙面のまま）と、閉じていない構文で更新を保留している間（紙面は打った本文、block とページはその前の本文）には行わない。照合するのは gate が本文にこの呼び出しを読んだ文書だけである。開いた直後の正規版は gate より先に始まるので、記録は常に取る。

制限は次のとおり。

- 実行される呼び出しがあるページから後ろでは、打った文字はその版の正規の紙面（shipping chain か canonical）と一緒に出る。それまでは前の正確な紙面を保つ。打鍵の途中で届いた前の版の canonical はそのページに出ない（viewer が structured で出すのは、その版の hit map を持つ紙面だけである：`web/app.js` `keptGeneration`）。shipping wave は期限（`shipping-manager.js` `usefulShippingCutoffMs`）を過ぎると捨てられ、その版は canonical を待つ。描画を足す block の本文を編集すると、散文だけの編集でも、待っているページすべてが次の正規の紙面を待つ。
- resident は hook のコードを実行しない。hook のコードが本文の組み方を変える大域代入（`\global\leftskip` など）をすると、待っているページの仮表示は正規の紙面と行がずれる。待っていないページには届かない。
- 隔離組版で組む block（breakable な `tcolorbox`、`longtable` など）の中の呼び出しは、見せるだけのコードでも数える。
- 別ファイルの block との境界と、複数ファイルにまたがる block の境界は、空行があっても区切られていないものとして 1 block 分さかのぼる（`\include` の `\clearpage` も見ない）。待つページが前に 1 block 分広がる。
- 空行が段落を閉じない文書（空行を別の文字に置き換える callback など）では、さかのぼりが足りない。block を空行で分ける engine 全体の前提と同じである。
- 文字として読まれたコードを後で実行する文書は、gate にも観測にも見えない。verbatim で保存したファイルを別の block が `\input` する場合と、行を書き換える callback が呼び出しを `\AtEndDocument` の中の `\csname` に置き換える場合がこれに当たる。正規版の記録が届くまで、描画のあるページを待たせない。
- gate が読めない呼び出し（`\csname AddToHookNext\endcsname`）と、`.aux` を通じて次の run の前のページに載る描画も、正規版の記録だけが拾う。gate が読める呼び出しが本文に一つも無い文書では照合しない（この変更の前と同じ）。
- 正規版の記録は hook の中身が本文の開始時と違うページを数える。hook が呼ぶマクロの定義だけを本文が変えた描画は数えない。描画しないコードを足しただけのページは数える。
- 正規版の記録は `shipout/before`・`shipout/after` などに自分のコードを足す（柱の記録 `furniture-state.lua` と同じ）。preamble がこれらの hook が空かどうかで分岐する文書では、記録を付けた正規版の組み方が変わる。
- 観測を付けた job の間は `callback.find('process_input_buffer')` が関数を返す。この callback の有無で分岐するコードは、観測を付けた job でだけ別の分岐に入る。
- resident と正規版のページ数が違う版、Build から取り込んだ世代（記録を持たない）は照合しない。
- 前の block が Lua の状態を変えて同じ本文の読まれ方が変わる場合（scanner を切り替えるフラグ）、本文が同じ block の観測は前のまま残る。正規版の記録が拾う。
- 描画が、gate の読む定義以外の内容に依存する場合（別の block の `\setlength`、柱、カウンタ）、その内容を変えた編集で行が動かなかったページは、次の正規の紙面が届くまで前の紙面を見せる（`canon` 命令一般の扱いと同じ）。
- `shipout/before` のコードが正規版の記録の後で足す描画は記録に現れない。
- package が内部で使う同じ仕組みは gate が読まない（`eso-pic` などは §8.4 のとおり package 名で `shipping-exact` にし、全ページを正規の紙面で出す）。

## 10.3 diff と checkpoint rekey

body は `segmentBody()` と `#expandIncludes()` で block 列になる。`diffBlocks()` は旧 block 列と新 block 列の hash を比較し、dirty block、removed block、共通 prefix/suffix と、編集 window 内の未変更 block の対応を返す。

編集 window の中で変わった block は、同じ位置の旧 block と組にして id、galley、画素を引き継ぐ。本文が別のファイルのもの（`block.file` が違う）なら引き継がず、旧 block を removed、新 block を added にする。ページ数の上限を超える本では host が 1 章だけを本文に残すので、章を移ると全 block が別のファイルのものに入れ替わる。引き継ぐと、描き直しが届くまで前の章の枠がその高さのまま紙面に出る。

現在の checkpoint 処理は次である。

- prefix 内の checkpoint はそのまま残す。
- suffix と、離れた編集領域の間の未変更 block の入口は `boundaryMap` の新 index へ移動し、`vstale` として残す。
- 置換領域の入口も残す。直前の未変更 block の出口なので、次の block の本文が変わっても入口まで捨てる必要はない。
- 削除だけの領域（block が消えて代わりの block がない）では、消えた block の手前の境界と、その後ろに残った block の手前の境界が、新しい同じ境界へ移る。`preserveCheckpointSuffix()` は旧 index の小さい方の peer を残し、もう一方へ `DIE` を送る。手前の peer が今の文書のその境界の状態で、後ろの peer は消えた block が exit vector の外に残した変更（`\gdef` など）を持ったままだからである。手前の peer が居ない場合に後ろの peer を残すかどうかは §10.5 の `removalLeavesState()` が決める。
- 対応のない編集領域内部の checkpoint は `DIE` で捨てる。
- `pendingChain`、`renderHold`、`editHold` も同じ index 移動に追従する。

つまり、現行実装は「編集位置以降を常に全破棄」ではない。suffix を残せる場合は残し、信用できないと分かった時点で async rebuild に回す。

## 10.4 bounded foreground

foreground は nearest checkpoint から始まる。各 block について `#typesetBlock()` を呼び、`#adoptGalley()` で galley、font、label/ref、state を採用する。

同じ cold prefix walk が作った一時 continuation は、前回の native 成功証明があり、deferred・frozen・rescue 状態でない block に限って `STEP` で直接消費する。`STEP` 中に今回初めて native error や timeout が起きた場合、失敗した continuation は捨て、通常予算で残る最寄りの正しい checkpoint から通常 `JOB` でその input を一度だけ復元する。その後に last-good exit state を入れる既存 fallback を行うため、壊れた TeX 状態を後続 block の入口として採用しない。

block の入力 checkpoint（その block の `JOB`、または fallback の `@state` continuation が fork する境界）は、`#typesetBlock` の間（in-chain の JOB が終わってから fallback が fork するまでを含む）と、foreground walk が cold preview を待つ間の立ち位置を `#enforceCheckpointCap` が退役させない（`typesetAt` / `walkAt`）。それでも peer が死ぬなどして無くなっていた場合は、その index 以前で lineage が今の source の checkpoint（edit をまたいで re-key された suffix の peer、`vstale` は使わない。suffix の扱いが決まる前の定義を持ちうる）から不変な prefix を通常 `JOB` で再生して境界を作り直してから続ける（`#restoreInput`）。診断には、その境界が無くなった理由（予算の cap、off-grid、peer の終了）と pid、経過時間を出す（`retiredInputs`）。再生した block の galley・exit state・label/ref/toc は採用する前に比べ、同じなら採用しない（元の galley のまま）。違う、再生中にまた境界を失った、そういう checkpoint が無い、のどれかなら block の内容の失敗ではないので freeze せず rebuild へ上げる。update の外（chain pass、rescue の採択、caret warm）での失敗は、それらの pass の早期終了として飲み込まず、full rebuild を owed にして直ちに update を起こす（`#oweRecoveryRebuild`、`update-typeset-phase.js` の先頭）。以前はこの境界が無いと、打ちかけの box の fallback が投げて update 全体の rebuild になり、文書がリセットされていた（tdom-engine #18）。in-chain の JOB と rescue の `@state` の両方が答えなかった lineage は、その入力を退役させて rebuild へ上げる。rescue に直行した block（output routine の環境）の 1 回の timeout は freeze に留める。

停止判定は次を見る。

| 判定 | 意味 |
| --- | --- |
| `clean` | clean block を組み直して `galleyHash` と `stateVec` が一致した |
| `counters` | galley は同じで counter などが動いた |
| `leak` | galley divergence が budget を超えた、または definition edit・watch している名前の値の変化（§10.5）で suffix を信用できない |
| `cold` | dirty block に届く前の clean prefix 再生が時間予算を超えた（§10.4a） |
| `walked` | 文書末尾まで必要な foreground walk をした |

現在の budget は、layout-coupled galley divergence が 8、local state ripple が 4 である。budget を超えた伝播は hot path で文書末尾まで追わず、`pendingChain` に入る。

複数領域の編集では、途中の clean block の galley と exit state が一致し、定義変更・label 移動がなければ、次に必要な block の手前の保存済み checkpoint へ飛ぶ。実際に exact chunk が欠け、保持済み入口からの RENDER でも用意できない block だけが、このスキップを止める。編集ページ上にあるという理由だけで、描画済みの数式や graphics を再組版しない。state が変わった区間は引き続き順番に歩く。

変更領域が得た block より失った block のほうが多いとき（削除だけの領域と、編集と削除が一続きになった領域）、失われた block の直後に残った block（`diffBlocks` の `bounds.removals` の `at`、`bounds.removedAt`）は、本文が同じでも入口の状態が変わっているので dirty block と同じに扱う。walk はその block を必ず組み直し、手前の clean block からのスキップもその block で止める。その領域の編集された block が galley と exit state を再現しても、そこでは `clean` にしない。削除が最後の変更なら、walk はその block まで進む。walk が時間予算や待っている打鍵で先に止まったとき（`cold`）は、その block を `engine.coldDirty` に入れて resume に渡す。

### 複数編集領域の計測

複数領域の変更も文書順に処理する。キャレット warming は保存地点と exact pixel の準備に使い、編集領域の順番は変えない。未変更区間を飛ばす上記の条件は、warming の有無によらず同じである。

`tools/bench-multi-locus.mjs /tmp/long12.tex --caret=0.5` はキャレット位置を事前に warm し、`--caret=none` は warm せず計測する。`wallMs` は編集応答、`caretPublishMs` と `lastPublishMs` はキャレット領域と全編集領域の新しい block が実際の patch に出るまでの時間である。本文未処理・cold preview・frozen・旧 chunk の block は数えない。block が公開されても、ページ上の別 block に exact pixel が欠ければ viewer はページを差し替えられないため、`caretPagePublishMs` / `lastPagePublishMs` と `pageUnpublishedAtNextEdit` を別に報告する。ページ側は viewer と同じく `pending-exact`・canonical-only・math glyph・未準備／旧 chunk を拒否し、canonical display demand と同じ source revision の成功した canonical event も観測する。両指標に公開経路の件数を付け、ブラウザの画像取得・raster・paint 時間は含めない。各標本は全編集 block の公開または timeout を待ち、次の編集は `edit()` 完了から最低120ms後に送る。timeout 件数と最後の drain までを含む `totalNativeJobs` も報告する。

## 10.4a cold prefix の時間予算

nearest checkpoint が編集 block から遠い（caret warm が間に合わなかった、あるいは骨格の外の場所へ飛んだ）打鍵は、dirty block に届くまで clean block を順に再生する。316 ページの文書で 250 block を超えると 1 打鍵が 50 秒以上 HTTP を塞ぎ、その間の打鍵も同じ walk を最初からやり直していた。

foreground walk は、まだ source-dirty block が先にある状態で clean block を再生している間だけ、`TDOM_COLD_PREFIX_MS`（既定 1500、`0` で無効）を経過した時点で完了済み block 境界で止まり、verdict を `cold` にする。boot・reboot・retry の walk は対象外である。

- 止めた境界は `editHold` に pin する。到達済み prefix は次の walk が再利用する。
- 届かなかった source-dirty block は `coldDirty`（`stats.coldPending`）に記録する。その galley は text より古い。通常の打鍵はこれを追わない（自分の hot path を保つ）が、どの walk でもその block を再組版した時点で記録は消える（`#adoptGalley`）。
- `pendingChain` に `cold` を積む。chain pass は idle gate の後、`coldDirty` の先頭 block の nearest checkpoint から `#retypesetChain` で（STEP を使って）その block の入口まで進む。STEP は入力 checkpoint を消費するので、打鍵はふつうこの walk の子を kill しない（`coldWalking` 中は `bgAbort` を立てるだけで、caret warm と同じく次の block 境界で止まる）。到達境界を pin して次の pass で続きから進むので、打鍵が続いても 1 打ごとに進む。kill すると到達済み prefix が全部失われ、登録直後に死んだ peer を次の JOB が掴んで typeset 失敗 → 全 reboot（107 s）になった。例外は止まった後の最初の 1 打（直前の打鍵から 400 ms 超、`editGapMs`）で、caret warm の子と、打鍵が変えた入力がどれも別のファイルである cold walk・grid 充填の子（向かう block は `bgWalkTarget`）を、`#update` が lock を待つ前に `abortBackgroundJob` で kill する（`walk-preemption.js` の `editElsewhereThanWalk`。root の編集は root のファイル、入力不明の refresh は同じファイルとみなす）。ただし kill するのは、失う分（その walk が最後に残った境界から再生してきた分）が 150 ms 未満のときと、実行中の block の残り見込みが失う分より長いときだけ（`walkKillPaysOff`。どちらも intrinsic コストの 2 倍で見積もる。caret warm の step は checkpoint の GC に当たると intrinsic よりずっと長くなり、残りは見積もれない（以前の 64MB 基準の GC で、intrinsic の小さい block が 1.3〜3 s かかった。いまの基準では打鍵側の JOB が GC を払うことはまれ、docs/03 §3.2）。そこで caret warm の step がすでに 300 ms 走っていれば、失う分によらず kill する）。止まっている間に長く進んだ warm は、次の 1 打で捨てずに境界で止める。同じファイルへ向かう cold walk・grid は kill しない（その到達分が同じ場所の次の打鍵を hot にする）。打鍵が続く間も kill しない（1 打ごとに kill すると、warm も別ファイルの resume も進まなくなる）。kill された STEP は `bgAbort`・`bgActive` が立っているので `typeset-dispatch` が `restoreReplayInput` や rescue を走らせずに投げ直し、walk はそこで終わる（かつて打鍵が warm を kill すると、この組み直しの間 25 s 待たされたので境界停止にしていた）。途中まで組んだ時間は block のコスト標本にしない（最小値が残るので、重い block が軽く見えて keep set が動く）。`#reapDying` を待つ間に kill が来て子がまだ無かったときは、`#jobBlock` がその job を始めない。失うのはその walk の到達分だけで、cold walk と grid は次の idle gate で最後に残った境界から歩き直す。失う分を抑えるため、caret warm と cold walk は再生 `TDOM_WALK_RETAIN_MS`（既定 400 ms）ごとに 1 つ、境界を STEP で消費せず JOB で fork して `editHold` に pin する（walk ごとに最新の 1 つだけを持ち、前の分は外す）。行き着いた walk は最後の pin も外し、打鍵に止められた walk は次の walk の出発点として残す。grid 充填は pin しない（別ファイルの打鍵でしか kill されず、target ごとに pin すると editHold から打鍵位置の pin を押し出す）。打鍵の側はその境界を使わず、自分の walk と cold preview で出る。316 ページで別の章へ飛んだ打鍵は、前の章の cold walk や飛んだ先の caret warm が重い block を 1 つ組み終えるまで 1.2〜2.6 s 待っていた。さらに打鍵は lock を取るまで `editPending` を立てる。warm はこれが立っている間は開始せず `bgAbort` も戻さない（打鍵の直前に届いた warm が同じ bgTask 待ちから先に起き、flag を消して lock を取り、194 block を歩き切るまで打鍵が 56 s 待った）。cold pass と deferred chain の idle gate も `editPending` で止まる。kill する経路（fork JOB の子）では、CKPT を先に登録済みの子が map に残らないよう `abortBackgroundJob` と `#jobBlock` の失敗処理がその pid の checkpoint entry を即座に外す（socket close で外れる前に次の打鍵が nearest checkpoint として掴み、12 s の job timeout → retry reboot になった）。
- 入口に着いたら chain pass は `resume` を返し、scheduler が chain lock の外で `#update({ editLabel: 'cold-resume' })` を走らせる。prepare は `coldDirty` を dirtySource に合流させ、通常の foreground（今度は hot）・finalize を行う。`srcRev` は進めず（canonical / shipping の generation は元の打鍵が予約済み）、`rev` だけ進めて `onDeferredUpdate(report)` で公開する。cold 中に積まれた settle/rebuild は `carry` として resume の verdict の後に再登録する。carry の `from` も `pendingChain.from` と同じく編集ごとに index を付け替える。組版する block が残っていない resume（別の打鍵が cold block を消した）も、`null` を返す前に carry を再登録する。
- resume の walk も予算で cold stop するが、自分の dirty block（`coldDirty`・`coldIds`・galley の無い block）を 1 つ組版するまでは止まらない（lock を待つ打鍵があれば止まる）。lock を待つ打鍵（`keystrokePending`。`editPending` と違い、待っている cold resume は数えない）があれば、resume も foreground walk も予算を待たずに次の clean 境界で止まる（打鍵が resume の予算 1.5 s を使い切るまで 3.7 s 待った）。foreground walk は出発点でも止まり、preview も待たない（新しい打鍵の text の方が新しい）。walk は chain pass が着いた境界より前から始まることがある（入口境界が保持されていない exact 近傍 block への `firstDisplay` の拡張、別の walk が組版済みの `coldIds` の block）。そこで止まると同じ block がそのまま積み直され、次の resume も同じ場所から始まる。この規則により、打鍵が途切れていれば resume を重ねるたびに対象の block は少なくとも 1 つずつ減る。
- 打鍵が resume より先に chain lock に入った場合、その打鍵が block を組版し、resume は dirty なしで `null` を返す（何も公開しない）。
- cold resume の report には `stats.coldWalk`（再生の from/target/歩いた block 数/ms/block ごとの ms と、予算停止からの gate・lock・walk 完了・resume 開始・publish までの `timeline`）が載る。実測（316 ページ、上限 12、warm なし）: 応答 1.7–1.9 s、overlay 8.5–9.8 s のうち walk が 6.3 s（27 block、うち 1 block がメモリ圧で 4.1 s）。walk の長さは keep set の境界に checkpoint 実体が無いことが原因だったので、docs/03 の grid 充填 pass で埋める。cold 打鍵の待ち時間の理論値は「最寄り境界から dirty block までの再生コスト」で、grid が埋まっていれば平均で区間コストの半分、最悪で区間 1 つ分（上限 12・この文書で ≈ 3 s / 6 s）。
- cold pass の idle gate は shipping 優先窓（900 ms）を待たず 300 ms。isolated rescue の adopt walk（`#asyncRescueOne`、chain lock を数秒保持）は `coldDirty` / pending `cold` / `editPending` の間は開始せず、走行中なら block 境界で譲って queue に戻る。採用した block を過ぎてから譲った walk は、着いた境界から `settle` を積む。やり直しはその block の出口がもう同じなので、その場で採用して後ろへ進まない（実測: cold stop の 0.8 s 後に gate を過ぎた cold pass が rescue の walk に lock を取られ 8 s 待った）。
- 打鍵は chain lock を待つ前に `editPending` を立てる。caret warm と chain pass はこれが立っている間は開始せず、走行中なら次の block 境界で譲る（warm が先に lock を取り `bgAbort` を消してしまい、打鍵が prefix 全体の再生を待たされた: 実測 56 s）。`bgAbort` は、それを立てた warm が lock を取った時に消す（`warmsWaiting` が 0 で、打鍵が待っていなければ）。rescue の adopt walk は lock を持つが `bgTask` ではないので、`bgTask` を待っただけで消すと walk はその中断を見ない。止めた JOB が本文の失敗と数えられ、その block が isolated で組まれ、後ろの block がそこから続いた（19 ページの章: adopt walk 27 s、絵 89 個の描き直し）。止まった後の最初の 1 打が warm や別ファイルへの walk を kill する例外は §10.4a の上。
- caret warm（ホストは打鍵直後にも `/warm` を送る）は deferred chain を先取りして止める。warm walk が完了・中断したら `pendingChain` が残っていれば scheduler に返す（`#kickPendingChain`）。warm がその block を組版済みなら cold pass は再生なしで `resume` に進み、`coldIds` に残した block を（今度は hot に）組み直して report と anchor を出す。

server は cold な編集応答に `canonicalAnchorRefused: 'cold-prefix'` を付け、anchor の文脈（edit・base snapshot・lineage・accept 時刻）を `pendingColdAnchor` に置く。同じ block への続く cold 打鍵が lineage を継げるよう、base があれば `coldPending` の lineage entry（pages なし）を残す。deferred update が同じ `srcRev`・documentEpoch・anchorEpoch で届いたら、その文脈で `planTerminalCanonicalAnchor` → 通常の lineage 登録 → `resolveTerminalCanonicalAnchor` を行い、`update` を broadcast する。先に新しい打鍵が公開していた（`rev` が古い）deferred report は捨てる。`/status` の `cold` に未組版 block と walk の進捗が出る。

## 10.4b cold preview

cold stop の応答は編集 block をまだ組んでいないので、打鍵が紙面に出るのは resume の後になる（316 ページ、上限 12・grid 充填済み: 1.4〜4.7 s。ほぼ全部が最寄り境界からの再生距離）。cold preview は、その間の編集 block を walk の出発点の checkpoint から直接組んで先に見せる。

- 条件: source-dirty block が 1 つだけ、定義の編集（§10.5）でない、rescue 対象の環境（§10.8）でない、今の text で `poisoned` でも deep-lineage の壁（`chainTimeouts`）の中でもない、cold resume 自身の walk でない、そして同じページに exact 画素の要る cold な block が他に無い（`firstDisplay`〜`lastDisplay` が編集 block だけ。ほかに要る block があれば、walk がそこへ着くまでページは描けない）。そのうえで、walk の出発点から編集 block までの推定再生コスト（clean block の `typesetCostMs` の和）が `TDOM_COLD_PREVIEW_FROM_MS`（既定 500。推定は最小標本なので、実際の再生は概ねその 2 倍）を超えたとき。
- 出発点の checkpoint に、編集 block の JOB をもう 1 本送る。本文は通常の JOB と同じで、前に vstale lineage と同じ `#volatilePrelude`（直前 block の exit vector から counter・`\prevdepth`・`\if@nobreak`）、label 定義、`\lastskip` primer を付ける。直前の exit が `@nobreak` なら `\@afterheading` も付ける（本来の lineage には見出しの `\everypar` が残っている）。見出し以外が立てた `@nobreak` や、`\everypar` に題を持つ run-in 見出しでは近似になるが、どちらも置き換えられる。子の checkpoint 番号は `-1` で、`peer-message.js` は待たれていない `CKPT` を受理しないので、子は galley を返したあと DIE される。GALLEY を返さずに子が消えたら即座に失敗にし、使わなかった preview の子は kill する（walk が例外で抜けたときは次の update が kill する）。待ちきれずに timeout した preview の子も kill する（まだ FORKED が届いていなければ届いたときに）。
- 間の clean block を再生しないので、1 block 分の組版で済む（316 ページで 0.15〜0.40 s。再生は 2〜4 s）。間の block が変える untracked state（マクロ定義・フォント宣言など）は入らない。316 ページの 6 箇所では、font 参照の正規化前の番号を除いて galley が一致した。
- walk は budget に加えて、preview が届いた時点でも完了済み block 境界で cold stop する。ただし残りの推定再生が閾値の半分以下なら、そのまま歩き切る。preview が届く見込みの時点（編集 block の組版コスト＋100 ms。`TDOM_COLD_PREVIEW_WAIT_MS` 未満のときだけ）でもなお残りが閾値の半分を超えるなら、walk は次の clean block を組まずに今の境界（出発点を含む）で preview を待ち、届いたらそこで cold stop する。両方の子が同じ core を取り合い、重い block 1 つの STEP は preview より長いため、並べて歩くと preview も応答も遅れた。preview が失敗するか `TDOM_COLD_PREVIEW_WAIT_MS` を過ぎたら、そのまま歩く。次の clean block の推定再生（`typesetCostMs` の 2 倍）が 500 ms を超え、組めば budget を越える（組んだ直後に cold stop する）ときは、preview がまだ出ていれば、その block を組まずに境界で preview を待つ。待つのはその推定再生の時間まで（preview の timeout は越えない）で、届いても届かなくてもそこで cold stop する（届かなければ下の budget 停止と同じく待ち続ける。preview が失敗したときだけ歩き続ける）。重い block を組むと、その間打鍵を待たせるうえ preview の子と core を取り合った（316 ページで 1 つの box が負荷下で 3.1 s。tex64-internal #104）。組まずに残した block は、次にそこへ着いた walk が組む（待つのは block ごとに 1 回で、`heavyWaitId`）。連打の間は次の打鍵が前の応答の後ろに並んでいて cold pass の idle gate が来ないので、毎回待つと停止点がその境界から動かなかった（316 ページで 6 打続けて同じ境界で待った）。間が空けば cold pass が idle gate の後に組み、その step は kill しない（毎打鍵 kill すると、打鍵が続く間その block を越えられず、resume がいつまでも来なかった）。どちらの場合も、その block の再生は最初の打鍵から次の打鍵へ移るだけで、合計は増えない。到達境界は §10.4a と同じく pin され、resume がその先を歩く。budget で止まったときは、preview を `TDOM_COLD_PREVIEW_WAIT_MS`（既定 1000）まで待つ。編集 block の入口で止まったときは preview を使わない。
- preview は `tdomColdPreview` 付きの galley として adopt する。block は `coldDirty` に残り、自分の lineage で組む walk（resume・caret warm・chain）が置き換える。その walk が preview を「変化なし」と見て、下流を確かめずに収束しないようにするため、次の 2 点を守る。
  - 各 walk（foreground・`#retypesetChain`・chain pass）は、preview の galley を比較の witness にしない（`before.hash` を持たない）。置き換えた walk は必ず次の block を確かめに進む。
  - block の `stateVec` は編集前のまま残す。後続 block はその exit state を前提に組まれているので、置き換えた walk は native の exit state をそれと比べ、counter が動いていれば §10.4 どおり下流へ運ぶ。
- graphics を含む galley（`gfx`）だけは、identity に `cold-preview` を加える。preview の画素は別 lineage の state（checkpoint と block の間の `\tcbset` など）で描かれていることがあるので、置き換えた galley には使わず描き直す。glyph と数式の chunk はそのまま引き継ぐ。
- label の索引は preview では更新しない。label を消した・変えた打鍵は、置き換えた walk の索引更新で消え、そこで参照の再組版へ回る。
- exact 画素の要る block は、render pump が preview を組んだのと同じ peer（index はその後の編集で動いていてよい）から同じ prelude で RENDER する（`render-pump.js`、`renderStats.coldPreviews`）。その peer は preview の開始から、この RENDER が終わるか、walk が preview を置き換えるか、30 s 経つまで退役させない（`coldPreviewHolds`。これが無いと、walk の最初の JOB の off-grid 退役や grid 充填の cap で先に消え、画素は resume の後の native RENDER まで出なかった）。peer が無ければ block 自身の checkpoint、それも無ければ isolated render に回す。preview が次の打鍵の新しい text に持ち越された場合は描かない。直前の打鍵から 400 ms 以上空いた打鍵（止まった後の最初の 1 打。`editGapMs`）では、この RENDER を preview の JOB の直後に同じ peer・prelude・text で送っておき（`startResidentRender`、`TDOM_COLD_PREVIEW_EARLY_RENDER=0` で無効）、pump は preview が adopt された後にその PDF を切り出すだけにする（`render.timings` の `earlyMs`）。打鍵が続く間は pump の quiet gate に任せ、打鍵ごとに RENDER を起こして kill することはしない。preview が使われなかったとき、walk が preview を置き換えたとき、30 s 経ったときは、pump が取っていなければ子を kill してディレクトリを消す。次の打鍵の preempt で kill された早出しは、pump が通常の RENDER で描き直す。
- preview は証明の入力にしない。次の打鍵の `previousGalley` には preview の前の galley を渡す。resident edit admission・plain preview・canonical anchor の base の witness にも使わない。壊れた TeX の last-good 保持（`broken-galley.js`）と stale-first rescue の複製では印を外す。
- `coldDirty` は文書ごとの状態で、open と resident tree の破棄で空にし、resume が失敗したときも空にする（rescue pump は `coldDirty` が空くのを待つ）。
- 応答の `stats.coldPreview` には block・推定再生コスト・preview の所要時間・walk 時間・adopt の有無が、`/status` の `coldPreviews` には adopt 数が出る。`TDOM_COLD_PREVIEW=0` で無効になる。
- `/edit` の応答と SSE `update` の `timing` には、打鍵の client 時刻・server の受信・engine の完了（epoch ms）に加えて、`lock`（`#update` に入った時刻と lock を取れた時刻、そのとき chain を持っていたもの `heldBy`: update・warm・cold・grid と実行中の job の block と経過 ms）、`walk`（foreground walk の出発点・編集範囲と、block ごとの ms と印。c=clean・d=dirty、x=galley か exit state が変化、r=rescue、p=その時点で preview が届いていた、w=重い block の手前で preview を待った ms）、`coldWalk`（直近の cold walk の block ごとの ms）が出る。
- 実測（316 ページ、上限 12、grid 充填済み、warm なしで 6 章へ 1 打鍵）: 紙面に出るまで 0.82〜1.43 s（従来 1.35〜4.7 s）。内訳は応答 0.38〜0.61 s と、その 0.4〜0.8 s 後に届く exact 画素の late patch。

## 10.4c 編集 block の先行 RENDER

exact 画素の要る block（`needsRender`）を編集すると、render pump は foreground update が終わるのを待ってから、その block の入口の checkpoint から RENDER する（`engine.updating` の間は pump が止まる）。walk が編集 block の手前の block を組み直す打鍵では、walk の時間に RENDER の組版がそのまま足されていた（316 ページ・高負荷: 2 block の walk 0.8〜0.9 s の後に RENDER 0.6〜0.8 s）。

- 編集 block の JOB を送った直後に、同じ checkpoint へ RENDER を送る（`startResidentRender`）。本文は JOB と同じ prelude（label 定義と `\lastskip` primer）＋本文なので、画素の参照番号も galley と揃う。本文が変わった block は必ず fork の JOB で組まれる（walk が STEP で消費するのは最初の dirty block より前の clean block だけ）ので、RENDER の入力は残っている。
- 条件: update（cold resume を含む）の中で、本文が変わった block（`sourceChanged`）で、`needsRender`、この JOB の node list から pump が CAPTURE できる block（`mayCaptureNativeBlock`: display math と、float も改ページも無い native の gfx block）でない、checkpoint が vstale でない。そのうえで lock を取った 1 回の update に 1 本まで（`updateSeq`・`earlyRenderUpdate`）、止まった後の最初の 1 打（`editGapMs` 400 ms 超）で、後ろに打鍵が待っていないとき。打鍵が続く間は pump の quiet gate に任せる。ただし続けて打つ最初の 1 打は単独の打鍵と区別できないので、その RENDER は次の打鍵で kill されて無駄になる（打鍵の続きごとに 1 本）。`TDOM_COLD_PREVIEW_EARLY_RENDER=0` で §10.4b と一緒に止まる。
- JOB が返した galley に `tdomEarlyRender` として付け、pump はその galley が block に付いていて本文が同じときだけ、その PDF を切り出す（`render-pump.js`）。後の update が block を別の state で組み直して galley が替われば使わない。次の打鍵の preempt では子が kill され、PDF の置き場は galley が替わったとき（`#adoptGalley`）か 30 s 後に消える。JOB が失敗したときもその場で捨てる。last-good 保持と stale-first rescue の複製では印を外す。置き場を作れなかったときは送らず、pump がふだんどおり描く。
- pump が自分で送る RENDER も、galley を組んだ JOB の prelude（`tdomRenderPrelude`。vstale でない checkpoint の JOB だけが残す）を本文の前に付けるので、先行 RENDER が kill された打鍵でも参照番号は galley と揃う。isolated rescue などその prelude の無い galley は、従来どおり primer だけを付ける。

## 10.4d 打鍵の JOB を受ける予備の子（spare continuation）

編集 block の JOB は、その block の入口の checkpoint から fork した子が組む。fork したばかりの子には二つの費用が毎打鍵かかっていた。

- **フォントの読み直し**: block が文書の中でその font を最初に使う場所（最初の数式、最初の太字、`\LaTeX` ロゴの小さい A など）だと、入口の checkpoint はその font を持たないので、JOB のたびに読み込む。389 ページの本の章ウィンドウでは、3 行の地の文が 18 ms のうち 17 ms を 6 pt の 1 書体の読み込みに使っていた（同じ子でもう一度組むと 1.5 ms）。章ウィンドウは各章が前文の font だけで始まるので、特に当たりやすい。
- **ページの読み込み直し**: 子の page table は空で、親と共有するメモリを読むたびに fault が起きる（同じ段落で 4,400 回、kernel 時間 5 ms）。fault の費用は fork の世代が深いほど上がる（1 世代 1.7 µs、400 世代 15 µs / page）。

そこで、編集 block の JOB を渡したあと、checkpoint は次の打鍵の JOB を受ける子を先に fork しておく（`daemon.lua` の `SPARE`、`tdomfork.c` の「a spare continuation」）。

- engine は、編集で本文が変わった block の JOB に `K` を付ける（`keystrokeSource`。open と reboot では付けない）。checkpoint は `K` の JOB を渡したあと 8 ms 何も来なければ予備の子を fork する（`fk.spare_fork`）。先行 RENDER など続けて来る命令を先に通すためである。
- 予備の子は、(1) 直前の JOB が checkpoint に無くて持っていた font を、TeX に頼まれたとおりの名前と大きさで、同じ順に読み込む（group の中の `\font\tdomwarmfont=… at …sp`。名前は文書の catcode に左右されないよう plain な文字で渡す）。(2) 直前の JOB の page table にあったページを 1 byte ずつ読む。(3) pipe で JOB を待つ。次の `K` の JOB は fork せずにこの子へ渡す（`fk.spare_send`）。
- font は資源であり、少し前に読み込んであっても段落の組み結果は変わらない。同じ順に読み込めば font 番号も同じになる（単体の LuaLaTeX で、19 書体を先に読み込んだ版と読み込まない版の出力 SVG が一致することを確かめた）。順が変わった場合は番号だけが変わる。galley は自分の font 表を持つので表示は変わらない。
- JOB は `fontList`（checkpoint の `font.max()` より上の font の「大きさ 名前」）、`fontLoads`（JOB 自身が読み込んだ数）、`spare`（予備の子が先に読んだ pages と fonts）を galley に付けて返す。caret が block に来たとき（`warmEditOffset` が ready）、engine はその block の `fontList` を付けて `SPARE` を送るので、最初の 1 打にも予備の子がある。
- ページの一覧は、JOB を終えて checkpoint になった子が、15 ms 何も来なくなってから取る（`fk.hints_record`。自分の page table を答える sysctl `vm.self_region_footprint` と `mach_vm_page_range_query`）。page table 全体を歩くので本では 0.1〜0.5 秒かかる。同じ場所（同じ checkpoint 番号）では 10 秒に 1 回までとし、命令が来たら中断する。JOB が**書いた**ページ（予備の子で先に複製を作れば copy-on-write の fault も減る）は調べない。ページごとの記録（`mach_vm_page_info`）を読むと、系統全体が共有する memory object を世代の数だけ lock する。89 世代目の checkpoint では一覧 1 回に 1 秒かかり、その間、同じ文書の JOB・予備の子・RENDER が lock を待って止まった（72 ページの本の数式段落で、紙面が 5 打鍵ぶん動かなかった）。
- 予備の子は checkpoint の状態の写しである。checkpoint が STEP で先へ進むとき、fault 注入を受けたときは捨てる。checkpoint が終われば pipe が閉じて予備の子も終わる。予備の子を持つ pipe の書き口は checkpoint だけが持つ（他の子は fork 直後に閉じる）。
- 読み込んでも JOB がまた読み込む font（package が自分で定義した font。一覧に同じ行が 2 度出る）がある場所では、先読みをやめる（`fk.fonts_put(tag, false)`）。先読み中に TeX の error が出た予備の子は、それ以上読み込まない。
- (4) font を読み込んだあと、予備の子はその checkpoint の直前の打鍵の本文から、TeX が文字（catcode 11・12）と空白として読む文字だけを取り出し（命令・波括弧・`$`・`%`・active 文字は除く）、`\begingroup\globaldefs=-1` の中の捨てる `\vbox` で一度組む（`warm_text`）。LuaTeX-ja の表、node の確保、Lua の文字列が温まる。`\globaldefs=-1` で global な代入も group の終わりで戻り、段落の命令は一つも実行しない。72 ページの本の段落で子の組版 8.4 → 6.0〜6.7 ms、fault 550 → 250。`TDOM_NO_WARM=1` で止める。和文・脚注・label・太字・数式・active 文字を含む段落で、打鍵ごとの galley と終状態が通常の fork と一致することをテストで確かめている。
- `vm.self_region_footprint` の無い環境（古い macOS、Linux）では `fk.hints_init()` が false を返し、従来どおり毎回 fork する。`TDOM_NO_SPARES=1` は全体を、`TDOM_NO_FONT_AHEAD=1` は font の先読みだけを止める。`TDOM_TRACE_JOB=1` では JOB ごとの user / kernel 時間、fault 数、読み込んだ font 名が `[job-gc]` に出る。

実機（packaged beta、389 ページの本の章ウィンドウ、150 ms 間隔の打鍵）: TeX 側の組版 23 → 6 ms、打鍵から紙面まで中央値 48 → 30 ms。

一覧は系統全体で 1 つ（最後に打った段落のもの）である。font の使用を消しても、その段落で打ち続ける間は一覧に残る。予備の子は先読みした font を自分のメモリに持つ（和文 1 書体で 10〜20 MB）。

## 10.4e galley の中の空の罫の送り方

LuaTeX-ja は和文の文字と文字の間に空の罫（`empty_rule`、幅 0）を 1 つずつ置く。daemon はそれを 1 つずつ、engine が「描かれない」と証明するための生の証拠（RuleRunV2: 16 項目。node の属性の一覧 `ra` を含む）付きで送る。和文の段落の galley の bytes の 6 割がこれである（4 行の段落で 45 KB 中 27 KB。文字の run は 15 KB）。1 行の中の罫は場所 `x` と属性の 1 項目（文字クラス）だけが違い、2〜5 種類が交互に並ぶ。

- engine へ送る galley（`jenc_wire`）では、同じ run の一覧の中で先に丸ごと書いた罫と `x` 以外が同じ罫を `{"rq":[j,x]}` と書く（`j` はその一覧の中で丸ごと書いた罫を 0 から数えた番号。直近 8 個から探す）。engine は message を読んだその場で（`peer.js` → `rule-pack.js`）罫を丸ごとに戻す。項目も並びも同じなので、galley の hash、layout witness、証明は丸ごと送ったときと同じになる。`jenc` 自体の bytes（reference encoder と一致）は変えていない。`TDOM_NO_RULE_PACK=1` で全部を丸ごと送る。
- 属性の一覧の署名（`rule_attr_signature`）は、1 回の walk の間、属性 list ごとに覚える（同じ属性の node は list を共有する）。

72 ページの本の 4 行の段落で、送る bytes は 44.6 → 22.9 KB、2 行の地の文で 34.3 → 16.1 KB。子の中の時間は encode で約 0.2 ms、harvest で 0.5〜0.8 ms 減る。罫そのものを daemon で捨てれば約 3 ms 減るが、`stableRunLayoutRecord` が layout witness に空の罫を含めている（`run-semantics.js`）ので捨てない。

## 10.4g 打鍵のたびに文書やページの全体へ触れていた処理

1 文字の打鍵でも、文書の長さやページの文字数に比例する仕事が 2 つ残っていた。どちらも 1 ファイル 30 ページの文書（和文の地の文。1 ページ 1,470 command、195 KB）で見つけた。

- **shipping chain への問い合わせ**（`ship-pacing.js` の `deferShipUpdate`）: 表示できる打鍵の replay は打鍵が止まるまで持っておく。持っている間に次の打鍵が来ると、chain に「今の source は chain の source と 1 unit しか違わないか」を尋ねていた（`replayableFrom`）。chain はそのために root の source 全体を unit に切り直す（30 ページで 2.5 ms。ページ数に比例する）。1 ファイルの文書では、これが打鍵ごとに走っていた。持っている打鍵と同じ block をその場で変えただけの打鍵（block の追加・削除・分割・結合が無く、間に別の revision も無い）では尋ねない。engine は update ごとに「その場で変えた 1 つの block」の id を渡す（`#updateInner` の `editedInPlace`）。尋ねなくても正しさは変わらない。持っていた text を replay するとき `resume()` が unit を切って比べ直し、2 つ以上違えば reboot を求める。`TDOM_SHIP_CHECK_EVERY_KEY=1` で毎回尋ねる。
- **ページの display list**（`display-list.js`）: 打鍵のあったページは毎回 command を全部作り直し、ページ全体の JSON を hash していた。変わるのは 1〜2 行である。glyph と罫だけの行の command は行（`stream.js` が block ごとに持つ unit）に付けて覚え、同じ場所に立っている間はそのまま使う（`LINE_COMMANDS`）。ページの hash は command ごとの hash（command に付けて覚える）をつないだものにした。内容だけで決まる点は同じで、新しい command だけを直列化する。font の表は行の下で変わらない（family の降格は全 block の行を作り直す）。`TDOM_NO_LINE_REUSE=1` で従来どおり全部作る。

engine だけで測ると、この文書の打鍵の paginate は 3.5 ms → 1.1 ms（同じ負荷で交互に 2 往復）。実機（packaged beta、150 ms 間隔で 30 打鍵、同じ build で交互に 2 往復）では、打った文字が紙面に出るまで 29 ms と 34 ms → 26 ms と 25 ms、engine の時間は 15〜18 ms → 12 ms。

## 10.4h 紙面の差し替え：変わっていない行の要素を残す

viewer（`web/app.js`）は、打鍵のあったページの SVG を毎回まるごと作り、古い SVG と入れ替えていた。変わるのは 1〜2 行でも、browser はページの全要素を作り直し、配置し直し、描き直す。和文の密なページ（1 文字 1 要素で約 1,500 要素）では、入れ替えのあとの layout が 1 打鍵に 13〜18 ms かかっていた（viewer の profile。入れ替えの時刻より後なので、「紙面に出るまで」の計測には入っていなかった）。TeX が段落を組む時間より長い。

- ページの SVG は「開始 tag、SVG に描く command 1 つにつき 1 要素、終了 tag」の列として作る（`svgParts`）。commit したページはこの列を覚える（`div.provisionalSvgParts`）。SVG の子はこの列の順に並び、ほかに子を足したり消したりする code は無い。
- 次のページを stage するとき、列の先頭と末尾で前のページと同じ部分を数え（`svgPartsCut`）、**違う部分だけ**を HTML として解析する。commit では、古い SVG をそのまま残し、違う部分の要素だけを入れ替える（`spliceSvgChildren`）。同じ列なら同じ要素である。要素を作ったあとに変わるのは font の読み込み待ちの印だけで、比較からは外す。
- stage のあとでページが別のものに替わっていたら（stage が比べた列と commit 済みの列が違う）、commit の時に SVG 全体を作って比べ直す（`patchProvisionalSvg`）。用紙が違う、子の数が列と合わない、などのときは従来どおりまるごと入れ替える。chunk の窓（`<div class="chunkwin">`）は従来どおり毎回作り直す。
- `globalThis.__tdomWholePageCommit = true` で、従来どおり全体を作って入れ替える。

実機（packaged beta、1 ファイル 30 ページの文書の密なページ、150 ms 間隔で 30 打鍵）:

- viewer の 1 打鍵あたりの時間: 入れ替え後の layout 13.2 ms → 0.03 ms、stage（HTML の解析）4.3 ms → 1.0 ms、受信から commit まで 5.3 ms → 1.9 ms。
- 打った文字の commit まで（中央値）: 26 ms → 18 ms。その変更を含む描画 frame が終わるまで（変更の 2 frame 後の `requestAnimationFrame`）: 46 ms → 28 ms。
- 30 打鍵のあと、ページの SVG は同じ列から作り直した SVG と一致する（`outerHTML` の比較）。

## 10.4i 1 ファイルの長い文書で打鍵のたびに全文へ触れていた処理

1 ファイル 2,600 段落（191 ページ、826 KB）の文書を packaged app の engine の CPU profile で見ると、1 文字の打鍵で source 全体を読む処理が並んでいた（章ごとの file に分かれた本では root が小さいので目立たない）。

- **local な alias の走査**（`structural-aliases.js` の `maskIgnored`・`collectDefinitions`・`usedStructuralAliases`）: 3 つとも source を 1 文字ずつ進んでいたが、何かをするのは `\`（mask では `%` も）の位置だけである。次の `\` まで `indexOf` で飛ぶ。sink に届く定義が文書に 1 つも無ければ、use の走査はしない（use を記録するのはそういう定義だけ）。結果は変わらない: 手元の TeX source 692 個と TeX Live の package・文書 676 個（15.5 MB）で、前の実装と 4,104 通りの結果がすべて一致。6.7 ms → 約 1 ms。
- **canonical の source hash**（`canonical.js` の `schedule`）: 「直前の generation はこの text の compile か」「走っている job はこの text のものか」を確かめるために、root の全文の hash を打鍵ごとに 2 回取っていた（4.3 ms）。hash と一緒に text の長さを覚え、長さが違えば hash を取らずに「違う」と答える。走っている job・失敗した job の revision が今の revision でなければ、そもそも尋ねない。
- **打鍵のあったページの近くの block 探し**（`update-helpers.js` の `editPageRenderIds`）: 全ページの全行から配列を 2 つずつ作っていた（1.8 ms）。該当する block のあるページだけ配列を作る。
- **source の text の送り方**（`server.js` の `serializeDom`・`domDeltaBody`、`web/app.js` の `applySnapshotDelta`）: snapshot は source file の全文を持つ。打鍵のたびに全 file の text を JSON にし、打った file は全文を viewer へ送っていた（この文書で 29 万字、event は 578 KB）。text が前と同じ file は前の JSON を使い、変わった file は「どこから何文字消して何を入れるか」（`engine/text-splice.js` の `textSplice`）だけを送る。viewer は持っている text に当てはめ、当てはめられなければ snapshot 全体を取り直す。`TDOM_NO_SOURCE_SPLICE=1` で全文を送る。

実機（この文書の中ほどで 150 ms 間隔 30 打鍵）: engine 21.5 ms → 14〜15 ms、打った文字の commit まで 44 ms → 35 ms（§3.5a の修正の前は、ページ数の食い違いで resident のページが出ず 0/30）。このとき残っていた snapshot の作成（`dom` 段 6〜7 ms: 打った位置より後の block は root の中の offset が動くので、1,300 個の entry を作り直して比べていた）は §10.4k で外した。

## 10.4j overlay の file を打鍵のたびに読み直さない

保存していない editor の内容は overlay の file として TeX へ渡る。overlay は server が書き直すたびに変わり、書かれた時刻だけでは「変わっていない」と言えない（時刻の刻みが粗い filesystem では、同じ刻みの中の 2 回の書き込みが同じ時刻になる）ので、展開のたびに毎回読んでいた（`mapped-inputs.js`・`include-expander.js`）。本の 1 章だけを live にする host は残りの章を空の overlay で送るので、打鍵のたびに約 40 個の file を読んでいた（packaged app の engine の profile で 1.0〜1.5 ms）。file を読む block（`\input`・`\include` の行）は、中身の同一性のためにもう一度読んで hash していた。

- overlay は、読んだときと同じ時刻・同じ大きさで、**読んだ時点ですでに `OVERLAY_REST_MS`（3 秒）以上書かれていなかった**ものだけ cache から取る（`include-cache.js` の `includeTextCurrent`、cache の `settled`）。読んだ後の書き込みは、その時刻より新しい時刻を必ず持つ。書かれたばかりの overlay（打っている章）は従来どおり毎回読む。project 自身の file の規則（書かれた時刻）は変えていない。
- 中身の hash は、直前の展開が読んだ（または持っている）text から 1 度だけ取る（`overlayContentSig`）。file の時刻か大きさが違えば読む。
- `TDOM_READ_OVERLAYS_ALWAYS=1` で毎回読む。

章ウィンドウの打鍵で、engine の `readFileSync` は 1.0 → 0.36 ms、`prepareUpdate` は 3.1 → 2.75 ms（同じ build で交互に 1 往復）。

## 10.4k snapshot：動いただけの block を作り直さない・送らない

打鍵のたびに viewer へ届く snapshot（source map）は、block ごとの entry の列である。1 ファイルの文書では、打った位置より後の block はすべて root の中の offset が動く。191 ページ・2,600 block の文書の中ほどで 1 文字打つと、engine は 1,300 個の entry を作り直し、server はそれを JSON にして前の版と比べ、viewer へ 86 KB 送っていた。改行を 1 つ打つと、後ろの block は行番号も変わるので 1,300 個が丸ごと送られた（0.9 MB）。

- **entry は core と place に分かれる**（`inspector.js` の `buildDomSnapshot`）。core は block が何であるか（種類、図、source の行と桁、label、edit region）、place は block がどこにあるか（列の中の番号、載っているページ、root の中の offset）。core が前のままかどうかは、作り直さずに確かめる: block が持つ object（galley、fidelity、edit region の list、text）が同じで、行と桁が root の行頭表（`SourceStore.lineStarts`）に照らして同じなら、前の core である。place だけが動いた block の entry は、前の entry と core の部品をすべて共有する新しい object になり、`domEntriesDifferInPlaceOnly` が中身を読まずにそう判定できる。複数の file にまたがる block、`\maketitle` を持つ block（前付の region が付く）は従来どおり毎回作る。
- **行だけがずれた block**（上に行が増えた・減った）。core を前の core から作る: source と edit region の行だけを動かした複製で、残りの部品は共有する。何行ずれたかは core の `source` をさかのぼれば分かる（`domEntryLinesMovedBy`。viewer が数版前の snapshot を持っていても足し合わせる）。
- **block の載っているページ**（`pagesOfBlocks`）。全ページの全行（この文書で 7,800 行）を毎回読んでいた。engine の memo に置き、行の list が別の object になったページ（打鍵 1 回で 1 ページ）だけを読み直して、そのページの block の list だけを作り替える。渡した list は書き換えない（前の snapshot の entry が持っている）。ページ番号が昇順でない紙面は毎回読む。
- **送り方**（`server.js` の `domDeltaBody`、`web/app.js` の `applySnapshotDelta`）。送るまで何も JSON にしない（全文の JSON は、前の版を持たない viewer に全体を送るときだけ作る）。block の列は「前の列の先頭 `head` 個、名前を挙げた block、末尾 `tail` 個」（`cut`）で表し、block は名前ではなく位置で指す。丸ごと送る block は `blocks` と位置の `at`。同じだけ動いた block の並びは 1 つの run にまとめる: `shift` は `[from, to, by, places]`（root の中の offset が `by` 文字、列の番号が `places` だけ先）、`lines` は `[from, to, down]`（行が `down` 行だけ下）。ページが変わった block は 1 個ずつ（`moved`、位置で指す）。viewer は持っている snapshot に当てはめ、どれか 1 つでも当てはまらなければ全体を取り直す。core から作っていない entry（`.bbl` の block など）は、従来どおり JSON で比べる。
- `SourceStore` の行頭表は、edit のたびに全文を 1 文字ずつ見て作っていた。行末から次の行末へ `indexOf` で進む。

engine と server・viewer の該当 code だけを通した計測（上の文書の中ほど、12 打鍵の中央値）:

| 打鍵 | server 側（snapshot を作って差分にする） | viewer 側（読んで当てはめる） | 送る量 |
|---|---|---|---|
| 1 文字 | 11.1 → 1.7 ms | 1.0 → 0.14 ms | 86 KB → 1.5 KB |
| 改行 1 つ | 13.6 → 3.6 ms | 3.8 → 0.5 ms | 895 KB → 0.9 KB |
| 新しい段落 | 3.0 ms | 0.3 ms | 6.2 KB |

3 種類の打鍵とも、viewer が当てはめた snapshot・server の snapshot・何も覚えていない状態から作った snapshot が、block ごとに一致する（JSON の byte まで）。

## 10.4l event stream：ページの描画命令を変更として送る

update の event は、触れたページの display list を丸ごと運ぶ。打鍵で変わるのは 1〜2 行なのに、密なページ（72 ページの本の 1 ページで 2,000 命令、約 200 KB）では、打鍵のたびに全命令を JSON にして stream へ書き、viewer が読んで parse し、全命令の要素（SVG の断片）を書き出していた。engine が update を返してから viewer に event が届くまでが、普通のページより 3〜4 ms 長かった。

- **命令の JSON は命令と一緒に持つ**（`server.js` の `jsonOfCommand`）。命令は list が作られた後は変わらない（変わらなかった行の命令は build をまたいで同じ object: §10.4g）ので、JSON にするのは新しい命令だけになる。
- **stream ごとの差分**（`cutAtLists`・`broadcastAtLists`・`streamListJson`）。`/events?lists=cut` で開いた stream について、server はページごとに「その stream へ最後に送った list」を覚える。次にそのページの list を送るときは、先頭から一致する命令（`head` 個）と末尾から一致する命令（`tail` 個）を省き、間の命令だけを `{n, base, of, head, tail, mid}` として list の位置に入れる（`base` は基準の list の番号、`of` はその命令数、`n` はこの list の番号）。その stream で初めてのページは `{n, all}`。一致は object の同一性で見て、違う object は JSON で比べる。先頭と末尾の一致で半分以上残らないときは、間で最も長く共通する命令の並び（`sharedRun`。各命令を前の list の 4 か所までで探す）を残し、二か所の変更を `{n, base, of, ops}` で送る（`ops` は前の list から残す数、捨てる数（負）、入れる命令の配列を順に並べたもの）。開いた直後の最初の打鍵（段落の行の組み直しと、開いている間は無かったノンブルが末尾に付く）が一覧全体で送られていた。
- **食い違いが起きない理由**。基準は「同じ stream に、順に流したもの」だけで、`/doc` など stream の外で渡した list は基準にしない。viewer は event を parse した直後、その event を表示に使うかどうかに関係なく list を組み立てて覚える（`web/app.js` の `resolveStreamLists`）。stream が接続し直されたら両側とも空から始める。それでも当てはまらない list が来たら（`base`・`of` が合わない）、viewer は stream を取り直して文書を読み直す。
- **viewer の要素**。組み立てた list の先頭と末尾の命令は、viewer が持っている object そのものである。命令の要素も命令と一緒に持ち（`pieceOfCommand`。要素が命令の外に依存するのは font が届いたかどうかだけ）、変わらなかった行の要素は書き出さない。
- stream を自分で読むほかの client（test、`lists=cut` を付けない接続）と、`/edit` の応答の report は、従来どおりの list を受け取る。`TDOM_LISTS_WHOLE=1` で全 client に従来の list を送る。

`tests/server-api.test.js` は、cut の stream と通常の stream を同時に開いて打鍵し、cut の stream を viewer の code で組み立てた event が通常の stream の event と一致することを確かめる。要素の文字列は、実ページ 96 回分（128,682 命令、font が届く前・途中・後）で前の実装と一致した。

## 10.4m 打ち始めの 1 打鍵：同じ galley を受け取り直しても units を捨てない

block の units（`units.js`。page builder が並べるもので、units が同じ object であることが「そのページは変わっていない」の根拠になる）は、galley を adopt するたびに捨てて作り直していた（`galley-adoption.js`）。打鍵の後、engine は打った block から先を組み直して checkpoint を作り直す。開いた直後も同じである。その walk が通った block は、**前と同じ中身の galley** を受け取り直すだけなのに units が別の object になり、次の pagination は「そこから先のページが全部変わった」と見て、ページを組み直し、display list を作り直していた。払うのは次の打鍵、つまり打ち始めの 1 打鍵である。

- 191 ページ・2,600 block の 1 ファイル文書: 開いた後の最初の打鍵の前に 2,491 block、3 秒休んだ後の打鍵の前に 1,150 block の units が入れ替わっていて、その打鍵は 184 ページ・92 ページを作り直した（engine だけの計測で `paginate` 段 361 ms・167 ms。続く打鍵は 1〜2 ms）。packaged app の同じ文書では最初の打鍵の `paginate` が 64 ms。
- 10 ページの文書でも、最初の打鍵が 10 ページ中 6 ページを作り直していた。

`adoptGalleyBlock` は、adopt した galley が units の元になった galley と同じ（hash が同じ）で、`stream.js` の `buildStream` が読むほかのもの（fidelity の中身、rescued・gfx・needsRender、galley の backend、自分の絵が届いているかどうか）も変わっていなければ、units をそのまま残す（`unitsStillHold`）。絵が前の galley のもののまま（`buildStream` が毎回「何で代えるか」を決め直す場合）、組み立てた絵（synth）が残っている場合、rescue の chunk を持ってきた galley、stale のまま持ち越した galley、paint 待ち・cold preview の galley は、従来どおり作り直す。`TDOM_REBUILD_UNITS_ALWAYS=1` で毎回捨てる。

上の 191 ページの文書で、最初の打鍵・休んだ後の打鍵とも、作り直すのは打った段落のある 1 ページだけになった（`paginate` 2.3 ms・1.7 ms）。`tests/units-kept.test.js` は、開いた直後と休んだ後の打鍵が段落のあるページだけを差し替えること、できあがったページが開き直した engine のページと一致することを確かめる（`TDOM_REBUILD_UNITS_ALWAYS=1` では落ちる）。

## 10.4n 後ろのページを全部動かす打鍵：近いページだけ先に、残りは小分けで

段落が 1 行増える（減る）打鍵は、その後ろの改ページすべてをまたいで 1 行ずつ送る。改ページを強制するもの（章の切れ目など）に当たるまで、後ろのページは全部変わる。191 ページ・2,600 段落の 1 つの流れの中ほどでは 96 ページである。ここに 3 つの問題が重なっていた。

- **engine**: その打鍵の中で 96 ページの display list を作っていた（`paginate` 段 150〜190 ms。打鍵に答える thread の上）。
- **server**: 96 ページの list を 1 つの event（18 MB）で送っていた。event stream は 1 client あたり 8 MB より多く溜めると接続を切っていた（当時の `SSE_MAX_BUFFER`。止まった client のために溜め続けないための上限。今の決め方は 10.4s）。この event はそれを超えるので、**viewer の stream が切られ、EventSource が繋ぎ直すまでの約 3 秒、どの打鍵も紙面に出なかった**（packaged app、70 打鍵のうち行が増えた打鍵から 20 打鍵）。切られた event の中身（後ろのページ）は viewer に届かないままだった。
- **viewer**: 届いたページは見えていなくても全部組み立てていた（markup、parse、差し替え、browser の layout）。stage は revision ごとのものなので、commit されるまでは打鍵のたびに作り直してもいた。

直したのは 3 か所である。

- **1 回の update が作る display list は 4 ページまでで、編集した block を描くページを最初に取る**（`page-patches.js` の `buildPagePatches` の `limit`・`edited`、`EAGER_PAGES`。編集のページは `update-helpers.js` の `pagesDrawing` が `dirtySource` から求め、owed であっても作る。残りの枠は編集のページに近い順）。ページ番号やラベルのページを読むページは、読んだ値が変わると list を作り直す対象になる（`display-list.js` の `blockReadsPageState`・`bodyPageState`）ので、編集のページより前にも list が必要なページがある。目次を刷るページ（`\tableofcontents`・`\listoffigures`・`\listoftables`）は、目次ファイルに書くべき中身（今のページ割りで `computeToc` が出す hash、`engine-v3.js` の `contentsWanted`）が変わったときだけ別の body になる。見出しの文言もページも動かない編集では作り直さず、送らず、その exact page も保つ。見出しが動いたときは、目次の block を組み直す前（`tocOwed`）でも別の body になり、古い source の exact page を目次のページに残さない。`owedFocus` も編集のページにする。残りのページは「owed」として、viewer が今その番号のページに何を表示しているか（最後に送った list の hash）だけを覚える。engine は打鍵の合間に 4 ページずつ作って async の経路（`kind: 'patches'`）で送る（`engine-v3.js` の `#pumpOwedPages`。直前の編集位置に近いページから。update が走っている間は待つ）。owed のページは、後から作った list が viewer の表示と同じなら送らない。次の打鍵は自分のページだけを作り、まだ owed のページは pump に任せる。headers が全ページで変わったとき・async の到着が後ろを全部動かしたとき（`async-repaginate.js`）も同じ扱いになる。boot は従来どおり全ページを一度に作る。`getDisplayLists()`（`/doc`）は owed のページの list もその場で作って返す。`TDOM_EAGER_PAGES=0` で従来どおり全部一度に、`=<n>` で枚数を変える。
- **viewer は、4 ページ以上を組み立てる update では、pane に近くないページを組み立てない**（`web/app.js` の `renderPage` の `mayDefer`、`nearSight`）。見えているページから 2 ページより遠いページは、中身を持たない stage になる（まだ何も表示していない shell も同じ。長い文書では、scroll したことのないページの多くは空の shell で、canonical の絵も近づいたときに読む）。commit にとっては「見えていない、まだ ready でないページ」で、何とも結ばれず、今の表示を保つ（§4.5 の `away`。exact pixel を待つ見えないページと同じ）。scroll・resize で pane に近づいたら、後回しにした list で組み立てる（`stageDeferredNearSight`）。canonical のページが先に届けば組み立てない。shell がまだ無いページ（文書の最初の表示）は従来どおり全部組み立てる。紙面上の editor が開いている間は後回しにしない（そのときの commit は全ページを一緒に替えるので、後回しのページがあれば先に組み立てる。canonical がまだ無く layout 待ちのページがある間も同じ）。`globalThis.__tdomStageAllPages = true` で常に全部。
- **離れたページへ跳ぶとき**（ページ番号の指定、検索、Jump）は、跳んだ先で見えるシートの絵を先に頼み、届いてから紙面を動かす（`arrive`、最長 1.5 秒）。遠いページの絵は近づいたときに読むので、先に動かすと 0.2〜0.4 秒のあいだ白い紙が見えていた。待っている間に別の移動があればそちらを採り、読者が紙面に触れたらその場で動かす。

- **stream の上限は、書く前に見る**（`server.js` の `writeEvent`）。上限は「読んでいない client」のためのものなので、その client がまだ受け取っていない量で判断し、いま書く event の大きさは数えない。追いついている client には、どんな大きさの event も 1 つは届く（長い文書の reboot は今も全ページを 1 つの update で送る）。

engine だけの計測（上の文書、行が増える打鍵）: 223 ms → 39〜44 ms（`paginate` 193 → 10〜11 ms）、その打鍵の report は 17.9 MB → 0.75 MB。残りの 92 ページは 23 回の event（最大 0.77 MB）に分かれ、打鍵の 0.3〜0.4 秒後までに届く。届いた list を順に当てはめた結果は、engine の全ページの list と一致する。`tests/owed-pages.test.js` は `buildPagePatches` の規則を場合ごとに確かめ、TeX を通して「打鍵の応答は近い 4 ページ、残りは後から、全ページが届く、開き直した engine のページと行が一致する」を確かめる。`tests/deferred-pages.test.js` は viewer 自身の stage・commit の code で、近いページだけが組み立てられ、後回しのページが表示を保ち、近づくと組み立てられることを確かめる。

## 10.4o 打鍵のたびに全 block・全ページをなめていた小さな処理

2,600 block・191 ページの文書の engine の profile に、1 つ 0.5〜1.3 ms の「全部を見る」処理が並んでいた。どれも結果は変えずに、見なくてよいものを見ないようにした。

- **`queueMovedOffsets`**（`rescue-offsets.js`。`pagectx` 段のすべて）: rescue されていない block について「package の breakable な箱を開くか」を見るために、全 block の galley の item をたどっていた。文書の package がそういう箱を 1 つも作らない（判定の正規表現が無い）なら、rescue されていない block には見るものが無い。1.3 ms。
- **closure の memo**（`segmenter.js` の `documentBounds`）: block ごとの closure の結果は、literal な環境と conditional の集合が「同じ object」である間だけ使い回す。1 ファイルの文書では root の text が打鍵のたびに変わるので、集合も毎回新しく作られ、全 block の closure を毎回読み直していた。名前が同じなら前の集合をそのまま渡す。0.7 ms。
- **`\includeonly` の検索**（`include-expander.js` の `includeOnlyFromSource`）: 行頭からの正規表現で root 全文を毎回走査していた。その語を含まない source は走査しない。0.45 ms（826 KB）。
- **打ったページの近くの block**（`update-helpers.js` の `editPageRenderIds`。打鍵ごとに 3 回呼ばれる）: 全ページの全行を歩いていた。ページにある block の集合を、ページの行の list（作られた後は変わらない）と一緒に持つ。0.6 ms。
- **units の stamp**（`units.js` の `rebuildUnits`。打鍵ごとに 3〜4 回、全 block）: 「chunk の世代・fidelity の世代・galley の hash」を block ごとに文字列につないで比べていた。3 つの値のまま比べる。

## 10.4p 行が増えた次の打鍵と、開いた直後の打鍵

§10.4n の後も、行が増えた打鍵の**次の**打鍵は 86〜121 ms かかっていた（普段は 23 ms）。engine は 0.3〜0.4 秒のあいだ 0.8 MB の event を 23 回送り、viewer は読むのに engine が作るより長くかかるので、次の打鍵の自分のページの event がその列の後ろで待っていた。owed のページは、**最後の打鍵から `OWED_QUIET_MS`（300 ms）経つまで送らない**（`engine-v3.js` の `#pumpOwedPages`）。打っている間は遠いページは古いままで、手が止まると届く。`TDOM_OWED_QUIET_MS=0` で間を置かない。

開いた直後の最初の打鍵には、打鍵の外でできる仕事が乗っていた（191 ページの文書で、engine に入る前の `anchorBase` 6.3 ms、`segment` 7.5 ms（普段 2.5）、打鍵の後の `dom` 3.9 ms）。

- **snapshot の entry を、組み直しをまたいで保つ**（`inspector.js`）。block を組み直す walk は、同じ箱の galley と、同じ中身の edit region の list を、別の object で渡してくる。entry の core は「galley が同じ object」「region の list が同じ object」のときだけ使い回していたので、walk が通った block は全部作り直しになり、前の snapshot と別の object になって、server は中身を JSON にして比べていた。label・reference が同じ galley（`sameGalleyParts`）、言っていることが同じ region の list（`sameRegionSpecs`）なら、同じ core・同じ entry のままにする。
- **walk が静まったら snapshot を温める**（`engine-v3.js` の `#warmSnapshotSoon`）。打鍵の外で galley を adopt したら、150 ms 何も adopt されず update も走っていない時点で `getDOM()` を 1 回呼ぶ。walk が通った block の確かめ直し（1 block 1.7 µs）は、最初の打鍵の手前（`anchorBase` は打鍵の前の snapshot を取る）ではなく、ここで済む。
- **closure の判定を最初の読み込みで残す**（`update-prepare.js`）。block ごとの closure の memo は block があるときだけ作っていたので、開いた直後は空で、最初の打鍵が全 block を判定していた（2.2 ms）。最初の読み込みでも作る（そこでは何も保留しない）。
- `editPageRenderIds` が呼ばれるたびに作っていた「文書の block の id の集合」を、block の list と一緒に持つ（list は update のたびに新しく作られ、書き換えられない）。

## 10.4q ページに描く絵の render と打鍵

`current page` に描く絵（表紙など。docs/08 §8.5a）は、前にページを足すと canonical に無いページへ移り、exact render の tight picture では正しく描けない。その block は紙面の大きさで組み直す（`page-art.js`）。

- **いつ。** その block の tight picture が着地したとき（`notePageArtLanding`）と、そのページの display list が、行の位置・folio・galley に合う紙面の絵を持たない窓を作ったとき（`pageArtWanted`）。表示側からの要求なので、位置が変わったページの display list が作り直されたときにだけ起き、変わらないページは何もしない。
- **打鍵に譲る。** 1 本ずつ。update 中と、今の編集の exact render（cohort）が動いている間は待ち、最後の update の終わりから 450 ms（`TDOM_COVER_QUIET_MS`）静かになってから始める。待つ起点を update の終わりにするのは、`lastEditAt` が update の始まりなので、150 ms 間隔で 50 ms かかる打鍵では隙間が 100 ms になり、120 ms の quiet では打鍵の合間に lualatex を fork しては次の打鍵で kill していたため。子は `rr@` の request なので、それでも走っていれば次の編集の preempt が kill し、block は次の静寂で組み直す。他の block の render の backlog は待たない。Build lease の間は `withReplaceablePreviewJob` で待つ。
- **費用。** 1 回は RENDER 1〜3 本（位置が前の pass と同じになるまで。remember picture の無い絵は 1 本）と、block のページ数だけの pdftocairo。preamble は読み直さない。
- **失敗。** 他の block の絵の位置・running mark・`\pageref` を読む絵、行が galley と合わない組版、3 pass で止まらない位置は失敗で、そのページは A（`pending-exact`）のまま canonical を待つ。同じ位置の計画は 2 回まで（2 回目は 1 s 後）、編集に追い越された分は 20 回まで。それ以上は位置か galley が変わるまで組まない。loop の各周は timer を経る。

測定（engine だけ、`TDOM_MAX_CHECKPOINTS=8`、他の作業と同じ機械で 1 分 load を併記。数 ms の差は意味を持たない）は下のとおり。比べた画素は、ページの exact chunk の窓を白紙に重ねたものと、同じ source の full compile のページを、どちらも pdftocairo の SVG と librsvg で 72 dpi にしたもの（fuzz 8 %）。

- 6 ページの再現文書（表紙・本文の隅の印・overlay でない章扉・裏表紙。先頭に 1 ページ足す）: 動いた表紙と裏表紙は full compile と一致（差 0 画素）。c53846b は 50 万画素中 49 万画素が違っていた（白紙に帯だけ）。印のある本文のページは block の紙面の絵を全面で見せ、印は紙の右上に出る。紙面の絵は打鍵が止まってから約 1.5 s で出る。
- 30 ページの冊子（`r9/booklet`）: 裏表紙の前に 1 ページ足すと、31 ページ目の裏表紙は編集から 2.0 s で紙面の絵になり、full compile と差 0 画素（c53846b は 1.6 万画素。紙の地が白に近いので fuzz の内に入る分を除いた数）。先頭に 1 ページ足すと、2 ページ目の表紙は 10.3 s（編集そのものが 2.8 s、その後の rescue と表紙の組み直しを含む）で差 0 画素。絵の大きさは表紙 214 KB・裏表紙 104 KB の SVG と、その PDF 52 KB・19 KB（block ごとに 1 組）。普通の絵（69 個の chunk）は c53846b と bytes まで同じで、その render は c53846b と同じ 15 本（CAPTURE 13、RENDER 2）。表紙を見つけるための boot の render が 1〜2 本増える。
- 冊子を開いてから落ち着くまで（約 11 分、rescue が次々に着地してページが動く）に、裏表紙の紙面の絵は 15 回組み直された（pass は計 17。前の位置から始めるので多くは 1 pass）。rescue の placeholder が残っている間（どのページも表示できない）は組まない。この待ちと位置の引き継ぎの前は 53 回・106 pass だった。
- 打鍵（冊子の第 1 講の Data の枠の中、150 ms 間隔で 30 打鍵、`e.edit()` の所要。裏表紙の前に 1 ページ足した直後＝裏表紙の紙面の絵を待っている間と、待っていない間を交互に 2 回ずつ）: 待っていない間 p50 48.4 / p90 73.2 ms（load 3.8）、34.1 / 76.2 ms（4.4〜4.6）。待っている間 45.1 / 63.7 ms（3.9〜4.1）、36.2 / 54.2 ms（4.2〜4.5）。打っている間に紙面の render は 1 本も始まらず、最後の打鍵から 2.27 s と 2.24 s で裏表紙の絵が出た。

## 10.4r 追い越されたページの warm

長い文書の boot は block の exact な絵を一つも queue しない（`background-scheduler.js`、canonical がページを描く）。そういう絵を含むページを viewer が仮の紙面で見せる（編集の後、boot の時に段取りしたページ）とき、そのページはその block が render されるまで exact の画素を負い、それを作るのはページの warm だけである。viewer は、見えていて画素を負うページに `POST /warm {page}` を送る（`web/app.js` の `scheduleViewportWarm`）。編集そのもののページは engine が自分で描くので、しばらく（`EDIT_PAGES_MS`）待ち、まだ画素を負っていれば同じように頼む。描けるのは checkpoint の残る所までで、その先の絵は canonical の組版が終わるまで待つからである（19 ページの章で、離れた所から移ってすぐ見出しを足すと、下に見えていたページの絵を待って 32 s 前の紙面のままだった。頼むと 2.2 s）。`warmPage` はページの最初の block を名指しで渡す：前の block の終わりと次の block の始まりは同じ位置になりうるので、位置で引くと前のページの block に当たる。warm は前の warm を追い越す（`warmEditOffset` の `warmSeq`）ので、1〜2 秒のうちに次のページへ進む読者は、前のページを warm されないまま残し、viewer はそこへ戻るまで頼み直さない。30 ページの冊子で、アプリの probe が講を打った 8 s 後と 45 s 後に 29〜31・25〜28 ページを 0.5 秒ずつ見たとき、26 ページの Data の枠は render されず、8 s 後も 45 s 後も古い紙面のままだった（この直しの前の 4 回のうち 3 回。残りの 1 回は 26 ページが実ページの絵で覆われていた）。

`warmPage` が追い越された（`superseded`）ページは `page-warm-queue.js` に残し（新しい方から 8 ページまで）、update も walk も無く、編集も warm も 600 ms 無い時に、新しい方から warm し直す。もう画素を負わないページは捨て、各ページは source の版ごとに 3 回までにする。読者のページ（`viewPage`、柱の帯を先に切るページ）は変えない。loop の各周は timer を経る。

**読者の周りのページを先に描く。** canonical が紙面を描いても、block の絵になるのは行ごとに照合できたものだけで（`cropCanonicalChunks`）、枠や listing の多くは画素を負ったまま残る。まだ見ていないページへ移ってすぐ打つと、最初の打鍵がそのページの絵を全部待った（19 ページの章で枠 24 個、8.7 s。描いてあるページでは 0.2 s）。今のソースの canonical が着いて切り出しが済むと、`noteOwedPages` が読者（caret、無ければ `viewPage`）の前後 20 ページで画素を負うページを、上と同じ条件で 1 ページずつ warm する。canonical の組版中と、組み残しの block がある間は始めない。順は読者のページから後ろへ、次に手前を頭から（walk は前にしか進まない）。編集が入ると次の canonical まで止まり、同じ絵（block と galley の hash）は一度しか試さない。追い越されたページがあればそちらが先である。

**画素を待つ間に見せるもの（viewer）。** 26 ページが見せていた「古い紙面」は、そのページの古い版ではなく 14 ページの中身だった。boot の最初の配置は rescue する block（multicols）の寸法を持たず、冊子では 56 ページで始まって 30 ページへ縮む。その間、各ページの list は前のページの中身を順に持ち（26 ページは 14〜25 ページの中身）、viewer はインクの揃った list を確定し、Data の枠を負う list を止める。最後の list が負うので、最後に確定した途中の紙面が残っていた（c53846b も同じ）。今の viewer（`web/app.js` の `renderPage`）は、画素を負う list を止める時、紙面の block が新しい list に一つも無ければその紙面を外し、shell と同じく canonical のページを待つ（箱の大きさは保つ。`paperOfAnotherPage`／`dropProvisionalPaper`）。また、画素を負って止まっているページには、canonical のページがまだその list を見せているなら（list の本文がその canonical の版から変わらず、その間にページの block の編集が無く、柱と脚は canonical のページの帯か、これも変わらない。`canonicalShowsList`）、その canonical のページを見せる（`updateCanonState` の `unchangedFresh`）。c53846b が 26 ページに rev 2 の canonical を見せたのは、A の打鍵が canonical anchoring で凍結され、26 ページが読者に見られるまで段取りし直されなかった時だけで、今の木では A の打鍵ごとに段取りし直されて（rev 3〜5）その canonical が「新しく」なくなっていた。

**ページ数が変わる途中に見せるもの（viewer）。** 上の「紙面を外す」は、行き先の list が画素を負っている間、そのページを白くする。ページ数が変わる入れ替えの途中では、外さずに今の字を残す（`web/app.js` の `canHoldBody`、`div.heldBody`）。残した紙面は別のページ番号の場所に出ている中身なので、読者の位置にもクリックにも使わず、そのページの list が確定した時に替える。行を分け合うページは同じ group で一度に替わり（`provisionalCommitGroups`）、同じ行を持つページが先に替わるなら、残した方を先に外す。入れ替えかどうかは canonical のページ数と今のページ数を比べて決める。最初の canonical が届く前は比べる相手が無いので、そのページの紙面を確定した時の resident のページ数（`div.provisionalPages`）と比べる。長い章を初めて開いて打った直後、同じソースのまま resident のページ数が 19 → 20 → 19 と 1 秒のうちに動き、20 の間、見えていた 2 ページがまっ白になった（混んだ機械で 4 回に 1 回）。この時期は canonical が数分先で、残した紙面の引き取り手にならない。だから残すのは 1 枚につき一度、`RECOUNT_HOLD_MS`（3 秒）までとし、過ぎたら今までどおり空で待つ（行を分け合って待っていたページもそこで進む）。打鍵で版だけ新しくなった隣のページは、まだ同じページ数の配置の紙面なので「先に替わったページ」に数えない。これは canonical がある時も同じで、紙面のページ数は、resident の紙面なら確定した時のページ数、canonical のページならその generation のページ数で比べる（`sheetLayoutPages`）。打ったページが resident の紙面、隣が canonical のページのまま、という普通の状態でページ数が変わると、隣だけがまっ白になっていた（どちらを先に組み立てても）。別のページ数の配置へ替わったページが同じ行を見せていれば、版によらず残さない。ページ数が変わらない編集で消えた行は、今までどおり残さない。

末尾のページが消える途中（`provisionalRemovedPages`）と、canonical のページ数と食い違っている間に残した紙面には、この時間の上限を付けていない。その間は見えているページが全部そろうまで何も替えない作りなので、3 秒で外しても新しい紙面は早く出ず、絵が 5〜6 秒かかる縮みで試すと、見えている 2 ページが 3 秒目から絵が着くまでまっ白になるだけだった（上限なしでは白い時間は 0）。

**本文の同一性（round 11 の 4）。** 負っていた絵が warm で揃うと、ページの resident の list が確定して canonical のページと入れ替わる。冊子の書き込み罫（`\notefill`、段の下まで引く罫）は exact なページにしか無い（rescue した二段組の絵は単独で組むので、罫を引く段の下が無い）。25 ページは +8 s に 11 本の罫を見せ、+45 s には 0 本だった（追い越された warm をやり直すこの節の待ち行列で、確定が増えた。c53846b でも warm が間に合えば 27 ページで同じことが起きていた）。engine は各ページの list に本文の署名 `body` を付ける（`display-list.js` の `bodySignature`：ページの block、それぞれの galley の hash、各行の位置。絵が手元にあるか、その版、柱と脚は入れない）。負っている block と、描けた同じ block は同じ本文である。viewer は、canonical のページがその本文を見せている間は、段取り中でも確定後でもそのページを紙面に残し、柱と脚はスロットごとの判定を上に重ねる（`web/app.js` の `canonicalShowsBody`、`updateOwedFurnitureClip`）。もうそのページのものでない柱・脚のスロットは画像から外し、ページの list が確定していれば、そのスロットにだけ resident の柱・脚を画像の上に出す（`showListSlots`、`style.css` の `.canon-slots`）。canonical のページは、その版の hit map（その版の `/dom` の snapshot）と一緒にしか出せず、`/dom` は今のソースしか返さない。冊子では rev 5 の canonical がソース rev 190 の時に届き、まだ画像を出していなかったページは resident に戻って罫を失った。本文で残すページには、hit map が手元にある generation を選ぶ：今の generation、そのページが出している generation、手元にある最新の generation の順で、本文を見せるもの（`keptGeneration`。engine は generation を 4 つ持つ）。クリックはその generation の SyncTeX とその版の snapshot で引くので、版と hit map は食い違わない。

## 10.4s 打鍵に答える thread を止めていた処理

server の JavaScript は 1 本の thread で動く。打鍵の `/edit` もその thread が受けるので、同じ thread の上で長く止まる処理があると、その間に届いた打鍵は待つ。130 ページの文書に 80 ms 間隔で打つと、75 打鍵のうち 1〜3 打鍵が 110〜290 ms かかり、開いた直後には最初の十数打鍵が 1.2〜1.6 秒表示されないことがあった。CPU profile で見ると、原因は TeX ではなく次の 4 つだった。

- **pdf.js の parse**: replay の PDF が揃ったかの確認（`shipping.js` の `#validateCompletePdf`）と、canonical のページの文字位置の読み取り（`canonical.js` の `pdfPaintPages`・`pageEditGlyphs`・`pdfEditGlyphs`）は pdf.js を使う。Node では pdf.js の worker 側も同じ thread で動くので、PDF を開いて font を作る 150〜250 ms のあいだ thread が止まっていた。replay や canonical が打鍵の途中で終わるたびに起きる。今は `pdf-reader.js` の `PdfReader` が専用の thread（`pdf-thread.js`、中身は `pdf-desk.js` の `PdfDesk`）に頼む。結果は同じ値で、`shipping.js` と `canonical.js` は reader を 1 つずつ持つ（replay の確認が canonical の font 作りの後ろに並ばないようにするため）。thread を作れない、または thread で pdf.js を読み込めない環境では、同じ `PdfDesk` を元の thread で動かす（`TDOM_PDF_THREAD=0` でも同じ）。
- **event stream の切断**: server は viewer 1 つあたり 8 MB より多く溜めると stream を切っていた。長い文書を開いた直後は、ページの list を thread が socket に渡すより速く書くので、読むのが追いついている viewer でも 8 MB を超える（130 ページで 8.6 MB。同じ viewer は thread が手を離せば 19 ms で 2 MB を受け取っていた）。切られた viewer は EventSource が繋ぎ直すまでの 3 秒間何も受け取らず、その間の打鍵は `/doc` を読み直すまで表示されなかった。今は `engine/event-backlog.js` の `eventBacklog` が決める。8 MB を超えた viewer には、繋ぎ直しにかかるのと同じ時間（`EVENT_RETRY_MS`。server が `retry:` で viewer に伝える値と同じ）を与え、その時点で溜まっていた分をまだ受け取っていないときだけ切る。
- **使い終わった replay の directory の削除**: `#sweepSoon` は directory を同期の `rmSync` で消していた（1 回 50〜80 ms）。今は消す対象を決めるところまでを同期で行い、削除は `fs.promises.rm` で thread の外に出す。削除は 1 つずつ進め、途中で次の依頼が来たら終わってからもう一度見る。chain の `close()` は進行中の削除を待つ。
- **replay 側の文書全体の読み直し**: `ShippingChain#unitsOf` は打鍵のたびに body 全体を `segmentBody` で分け直していた（130 ページで 1 打鍵あたり 4.4 ms。同じ source について 2 回呼ばれることもあった）。今は直前の source の unit を持ち、同じ source ならそれを返し、違う source は engine の update と同じ `memo` で変わったところの周りだけ読む。`joinOpenBracketArguments` も前回読んだ unit を読み直さない。`plainReplayEdit` は、前後の source の共通部分を 1 文字ずつ比べる代わりに半分ずつ文字列として比べ（`sharedLength`）、comment の判定は打った行の先頭から読む。

130 ページの文書・80 ms 間隔の 75 打鍵で、server が `/edit` を受けてから答えるまでの中央値は 28〜33 ms から 16〜21 ms になり、pdf.js が元の thread で動く時間は 0 になった。replay の再開（`resume`）は 1 打鍵あたり 5.5 ms から 1.9 ms になった。開いた直後の打鍵が 1 秒以上表示されない現象は、直す前は 8 回中 3 回、直した後は 7 回中 0 回である。viewer に文字が出るまでの中央値（24〜27 ms）は変わらない。`tests/pdf-reader.test.js` は thread で読んだ値が元の thread で読んだ値と同じこと、thread が無くなっても依頼が答えられること、読んでいる間に元の thread が止まらないことを見る。`tests/event-backlog.test.js` は、追いついている viewer を切らないことと、受け取らない viewer・書く速さに追いつかない viewer を切ることを見る。

残っているのは、1 回 100 ms 前後の GC と、`/dom` の応答を作る 20〜40 ms である。

## 10.4t 読者の行が絵の中にあるページの差し替え

viewer はページを差し替える前に読者の位置（viewport の中央の行）を取り、差し替えた後のリストにその行が無いときは、行の移った先のページが揃うまで、読者のページの差し替えを最大 1,000 ms 待つ（`web/app.js` の `keepViewAnchorLine`、`VIEW_ANCHOR_WAIT_MS`）。正確な画像の上で取った行は語（glyph の並び）で探す。

表や枠を 1 枚の絵（`chunk`）で描く block に打っているとき、そのページの新しいリストは行のあった場所を絵で描く。行の語は絵の中にあってどのリストにも出てこないので、待っても移った先は見つからない。行の場所（最初の glyph の左端と baseline）を、そのページが受け取るリストの絵が覆っているときは、待たずに差し替える（`web/view-anchor.js` の `pictureAt`。柱の絵 `_…` は数えない）。紙面は動かさない（行が見つからないときの page anchor のまま）。語がどのリストにも無く、その場所に絵も無いときの待ちは変えていない。

測定（製品と同じ設定の server と Live の iframe、LuaLaTeX で 19 ページの装飾文書、脚注の後にある 60 行の `longtblr` のセルに 150 ms 間隔で 24 打鍵、`TDOM_MAX_CHECKPOINTS=8`、1 分 load 2.8〜4.1）: 読者のページの画素を約 55 ms ごとに取ると、打った字を含む表の絵が最初に出るのは打ち始めから 1,548〜1,585 ms（4 回）だったのが 408〜441 ms（2 回）になった。待っていた間も表の絵は 390〜460 ms ごとに届いていて（表 1 つを単独で組む時間）、読者のページの両隣のページには出ていた。その後の絵の間隔は変わらない。回帰テストは `tests/view-anchor.test.js`。

## 10.4u 読んでいるページから先に組む（reader first）

文書を開く walk と、Live を別の章へ移す walk は、block を全部組み終えるまで何も公開しない。19 ページの章では preamble のあと 10.5 s かかり、その間に打った字も出なかった。ホストが「読者の場所」（caret、無ければ前にあるファイルの先頭）を渡すと、walk はその場所のあるページが閉じたところで止まり、残りは裏で組む。実装は `engine/checkpoint/reader-first.js`。

- **場所の渡し方**: `/open` の `reader: { filePath, offset }`、resync の `reader`（`/edit`）、walk の途中で caret が動いたときの `POST /reader`・`/warm`・打鍵。`noteReader` が `engine.reader` に置き、その walk だけが使う（終わりに `null` へ戻す）。渡されなければどの walk も最後まで組む。
- **止まる条件**（`readerFirst().stopsAt`）: 場所の block を過ぎ、そこから 1.25 ページ分を組み、残りの見込み（残り block 数 × ここまでの 1 block の平均）が 800 ms を超えるとき。verdict は `cold`。短い残りのために紙面を 2 回出さない。
- **残した block** は置き場の galley（`unsetGalley`、`tdomUnset`）を持ち、`coldDirty` に入る。直前の block の state をそのまま引き継ぎ、stream では `{t:'unset'}` になる。組むのは §10.4a の cold resume で、打鍵が待っていれば block の境ごとに譲る。`pending-exact` を使わないのは、それが 1 つでもあると全ページの公開が止まるため。
- **公開するページ**は閉じたものだけ（`closedPages`）。残した最初の block が来るページは、後ろの float が載りうるのでまだ文書のページではない。
- **ラベル**: まだ組んでいない block のラベルは決まらないので、`finishHints` は残りが無くなってから確定する。途中の紙面で仮の番号だった参照は、そのとき組み直す。
- **checkpoint**: 場所の block の境とその次を pin する（`readerHold`・`holdLocus`）。残りの walk が pin を使い切ると、次の打鍵が章の頭からの再生になる。同じページで絵を待つ block の境も、場所に近い順に 5 つまで pin する（`enters`・`leaves`）。最初の打鍵はページの絵がそろうまで紙面にならず、境が無いとその絵を描くために章の頭へ戻る（19 ページの章で 5.4 s、残すと 0.17 s）。
- **報告**: 残りがある間だけ report と `/doc` に `layoutUnfinished: true` が付く。viewer（`syncUnfinishedLayout`）は、まだ無いページを章の移動と同じ仕組みで Build の絵にして見せ、残りが届いたところで外す。

## 10.4v 章が組み上がる前の打鍵（early block）

長い本の章を開くとき、章を移るとき、最初のページが出るまでには preamble と読者の場所までの walk がかかる（§10.4u を入れても、block の重い本では十秒前後）。その間は、打った段落だけを単独で組み、最後の Build の紙面の上に出す。実装は `engine/early-block.js`、画素と語の照合は `engine/early-ink.js`。

- **組むもの**: 打鍵が触れた block（3 つまで）の、紙面にあるときの文と今の文。どちらも `engine.setApart()` が文書の root から分岐した子で組む。章の walk を待たず、resident の状態にも触れない。子は foreground JOB と同じ優先度で走る（docs/03 §3.2）。1 ページより長い block も、割れる枠の入った block も、ページで切らずに 1 枚で組む（`unbroken`）。block の上端より上に描かれるもの（表の題、ページの絶対位置に重ねる扉絵）で絵の上が切れていれば、上に 1 ページ分の余白を足して組み直す（`UNDER`）。
- **場所**: 紙面にあるときの文を組んだ結果の語を、章のシートの語（`pdftotext -bbox`）と合わせて候補を選び、行の画素がシートの画素と一致するところだけを採る（`bandOf`）。語の合う数が 1 番でない候補は、block のそのページにある部分全体が合うとき、block が隣のページへ続いていて打った行が上か下の行ごと合うとき（ページをまたぐ箇条書きは、前のページで項目の間が伸びる）、1 番の候補から 36pt 以内（同じ block の行が伸びて離れたもの）のときだけ採る。短い最後の行は、別の段落の最後の行と同じことがある。同じ block が章に 2 つあれば、どちらを打ったかは分からないので出さない。行の間の空きは、枠の縦の罫や地の色を除いて見る（`clearRow`）。章に同じ文が 2 度あるときは、前後の block ごと合わせて見分ける（`framed`）。
- **先に描いておく紙面**: 合わせる相手のシートの絵は 1 枚 0.2 秒かかる（CPU が混んでいればその倍）。caret の場所が分かったら、root が preamble を読んでいる間に、そのあたりの文の文字が載っているシートとその前後を描いておく（`drawAhead`・`likelyPage`）。描いたものは Build ごとに分けて 4 枚まで 30 秒だけ残し（`sheetPicture`）、開き終わったあとの `MovedChapter` もそのまま使う。
- **出すもの**: 変わった行だけ。block の高さが変われば、下の本文を同じだけずらす（脚注の罫まで。入りきらない行は次のページのものとして隠す）。打った行そのものがページの下に入りきらないときは、次のページの頭に出す（下の `brokenFrameOf`）。出すのは 1 ページ分だけで、打った語のある側のページを選ぶ（`typedIn`）。
- **Build のあとに変えた段落**: 章ごとに「Build が読んだ文」を `outer-paper/<Build>/texts/` に控える（`paper-texts.js`。Build の PDF より後に保存された file は、何を読んだか分からないので控えない）。打った場所の前後で、両方の文に 1 度ずつある block を探し、その間の全部を Build の文と今の文で組む（`sincePaper`。片側 6 block まで）。控えは session をまたいで残り、次の Build のものができたら前の Build の folder ごと消す。ただし新しい Build が読んだ文の分からない file（端末で Build し、別のエディタで直してから開いた、など）は、その前に分かっていた文を `older-` として引き継ぐ。違う文なら紙面のインクと合わないので、出ないだけで誤った所には出ない。
- **控えが無いとき**（Build の後に保存された file を初めて開いた）: 前後の block と一緒に組み、上下の同じ行に挟まれた部分を差し替える（`frameOf`）。元は隣り合っていた 2 段落の間に足した段落では、上の下側の空白と下の上側の空白は紙面の同じ行なので、1 度だけ数える。打ったばかりの行がその中に無いとき、番号が変わるとき、上下の行がほかの場所にもあるときは出さない。
  - 隣が見出しなら、その先の block まで入れる。隣も書き換えられていて合わなければ、もう 1 block ずつ外まで入れて 1 度だけやり直す（`wider`）。
  - 端の行に `\ref` の番号などがあって合わないときは、その 1〜3 行内側から合わせる。上下とも、半分より多くの行が合えばよい。
  - 書き換えた段落がページをまたぐときは、上の行を前のページの終わりで、下の行を次のページの頭で合わせる（`brokenFrameOf`）。前のページに入る行数は空きから決め、元の文が次のページから始まっていたなら、そこから始める。
  - 435 ページの本の 2 つの章（19・20 ページ）で、書き換えた段落と足した段落 160 か所はすべて出て、控えがあるときの位置と一致する。
- **番号の付く block**（見出し、脚注、番号付きの式、定理、図表の caption）: 単独で組むと番号が 1 から始まり、紙面と画素が合わない。ホストが章の頭の counter を渡し（`book.counters`・`chapters[].counters`、Build の `.aux` から）、`early-counts.js` が章のその block より前の文を読んで、同じ数だけ `\stepcounter` を進めてから組む。文から分からない数え方（数を進める自作の macro）では紙面と番号が違うので、画素の照合で外れて出ない。文が名指しするラベルと文献は、Build の `.aux` にある値を組む文の前に定義する（`namedIn`。章のラベルは、章が組み上がるまで分からない）。本が自分で作った環境の表などは、そのラベルの番号から counter の値を決める（`countsOfLabels`）。
- **見出しの直後の段落**: 紙面では字下げが無いことがある。単独で組んで合わなければ、見出しごともう一度組んで合わせる（`placed` の `headed`）。
- **出さないとき**: 章の頭の counter が分からないのに、数え上げに依る block（見出し、番号付きの式、`\item` など）が前後にある場合、浮動体、2 つ以上のファイルへの打鍵、紙面と画素が合わない場合。何も出さず、章のページを待つ。
- **開くとき**は、`/open` の `book: { pdfPath, before, afterFrom, … }`（章の Build のシート）から `server.js` の `openingBook` が作り、`reopen-session.js` に渡す。ふつうの再開と同じ形の `rows` を返し、1 行は字形の一覧ではなく絵（`image: { svg, x, y, width, height }`）を持つ。
- **開いている章と違う章に打ったとき**（前回と違う章から書き始めた）: `book.chapters`（ホストが知っているすべての章のシート）からその章の `EarlyBlocks` を作り、block はその章の文から切る（`chapterAside`）。組むのは同じ root から。block の切り方は resident の include の展開より単純である。
- **章がさらに読むファイル**（節ごとのファイル、`\input{\subfix{…}}` の図）に打ったときも、その章のシートの上で同じように出す（`EarlyBlocks.of`）。どの章が読むか、そのファイルの前に章の文が何を数えたかは `chapter-files.js` の `ChapterFiles` が章の文をたどって決める。block は開いている章のファイルでも `chapterAside` で切る。図のファイルのように、resident が block に切らないものもあるため。Build が読んだ文の控えも、これらのファイルの分まで残す。
- **開き終わったあと、移った先の章のページが出るまで**（開いている間に何も打っていなくても）は、viewer がまだ隠れていてホストの PDF が前に出ている。開くときに作った `EarlyBlocks` は `handOver()` で `MovedChapter` が引き継ぎ、その作ったものを `ReopenSession.show()` がホストの紙面へも渡す。比べる元の文は、開いた時点の文（自動保存でディスクの文は先へ進む）。**開いた章そのもの**も、最初のページだけで開き終わり残りを組んでいる間（`layoutUnfinished`）は同じ仕組みで出す。
- **章を移るとき**は、block を章の文から `chapterAside` で切る（edit の順番が来て engine が block を切るまで待たない）。`MovedChapter` が打鍵ごとに作り直し、stream の `chapter-patch` で viewer へ送る。viewer（`takeChapterPatch`）は Build のシートの上に重ね、そのページが組み上がったら外す。
- **章を移っている間の読者の場所**: ページが組み上がるたびに `syncChapterMove` が同じシートを同じ高さへ戻す。読者が動かした分は、scroll の event が届く前でも `scrollTop` の差で分かるので、戻す高さに足す（以前は、その間にページが 1 枚届くと元の場所へ引き戻していた）。

## 10.4w 開き終わる前の最初の紙面（`/canonical.pdf?opening=`）

`/open` が答えるのは boot と walk が終わってからで、ホストの live 面はそれまで出ない。一方、最初の canonical は walk と並んで走り（docs/08 §8.2）、walk より先に終わることがある。前回の紙面（`reopen-state`）も Build の PDF も無い文書では、その間ホストに見せるものが無い。そこで、開いている最中の文書の canonical を、open の名前で取れるようにした。

- **口**: `GET /canonical.pdf?opening=<openRequestId>[&max=<bytes>]`。engine の待ち行列を通らないので `/open` の最中に答える。`server.js` の `openingPaper = { id, rev }` が「いまの文書を作った open」と、その open が公開する revision（`srcRev + 1`、`engine.open()` が baseline を予約する revision）を持つ。
- **返すもの**: `canonical.last` がその revision のときだけ、その PDF。`last` は全 pass が終わった世代しか指さない（aux が変わらなくなるか `MAX_PASSES`）ので、番号や目次が決まる前の pass の紙面は出ない。返事は `X-Tdom-Opening: <id>` と `Content-Length` を持つ。この引数を知らない版の server は、持っている紙面（前の文書のものかもしれない）を名前なしで返すので、ホストは名前の無い返事を捨てる。`/status` の `openingPaper: 1` がこの口のある印。
- **返さないとき**（404）: その名前の open がいまの文書を作っていない（前の文書の open、まだ `setDocumentContext` に達していない次の open、知らない名前）、canonical がまだ無い、打鍵で canonical が次の revision へ進んだ。`beginDocumentReset()` が `openingPaper` を消し、`setDocumentContext()` が前の文書の世代を消した後でだけ置き直すので、前の文書の紙面が次の open の名前で出ることは無い。`max` より大きい PDF は 413。
- **名前を置かない open**: Build を取り込む open（`canonicalBuild`）と、長い本の 1 章だけを開く open（`book`）。どちらもホストが Build の紙面を持っている。
- **どれだけ先に出るか**（自作の文書、10 コアの機械。ほかの TeX も動いていて、load average が 6 前後のときと 8〜15 のときに 1〜2 回ずつ。数字は canonical の完成・`/open` の返事の順）: 初めて開く 5〜15 ページの文書（3 pass）は canonical の方が後で、何も変わらない。初めて開く 102 ページの book は、load が低ければほぼ同時（5.8 s・5.7 s）、高ければ canonical が先（6.8 s・8.1 s、17.8 s・22.7 s）。開き直し（aux の種で 1 pass、docs/08 §8.2b'）は canonical が先で、二段組 22 ページで 1.2 s・2.2 s（load が高いとき 3.4 s・7.3 s）、102 ページの book で 2.0 s・5.0 s（同 3.2 s・8.8 s）。開き直しで前回の紙面が無いのは、二段組や landscape など `previewPolicy` が `structured` でない文書（`reopen-record.js` の `reopenSnapshot` が残さない）と、前の session が紙面を残す前に終わった文書。
- test は `tests/opening-paper.test.js`。

## 10.4x 章を移るたびに書体を読み直していた（font home）

Live が別の章へ移ると、章の block は、最初に変わった block の手前の checkpoint から組み直す。章ファイルに分けた本では、それは root の checkpoint（本文の先頭）である。書体は、それを最初に使う block の JOB の中で読まれ、その block より後ろの checkpoint にしか残らない。root の checkpoint は章が読んだ書体を 1 つも持っていないので、移るたびに同じ書体を読み直していた（14 ページの章で、最初のページまでの 1.0 秒のうち 0.7〜0.9 秒）。

移動の最初の JOB は打鍵の JOB（`K`）で、checkpoint が持つ予備の子（§10.4d の spare）に渡る。`font-home.js` は、章が組み上がって engine に前面の仕事が無くなったとき、次の移動が始まる checkpoint に書体の一覧を渡す（`FONTS`）。その checkpoint は spare を作り直し、新しい spare は JOB を待つ前に一覧の書体を読む。次の章の最初の JOB はその spare の中で走り、後ろの block はその状態を継いでいく。checkpoint は増やさず、どの checkpoint の代わりも立てない。

- どの書体か：JOB が返す `fontList`（その block が新しく読んだ書体。打鍵用の spare が使うもの）。名前で頼み直せない書体が混じる block では `fontList` が出ないので、頼み直せるものだけを `fontHome` で返す。前面の章の分を先頭に、それまでの章の分を後ろに並べる（`fontLinesFrom`、最大 256 行）。中身が同じで並びだけが違う一覧は、前に頼んだ並びのまま使う（章の後ろの組み直しは block の順に一覧を返すので、並びは変わる。頼み直すと spare を作り直して全部読み直すことになる）。
- どこに頼むか：読者の場所を先に組む walk（§10.4u）が、読者のいる章ファイルの先頭より手前から始まった境界（`noteFontHome`）。前面の章ファイルが前と違えば「移動」で、次の移動も同じ境界から始まるとみなす。host が open のときに「長い本の 1 章」と伝えた文書（`/open` の `book`、`canonical.partOfBook`）は、open の walk が始まった境界も同じに扱うので、最初の移動から効く。その境界に checkpoint が立っていないとき（root 自身の行が章の前にあり、その手前の checkpoint が grid に残らない文書）は何も頼まず、今までどおり章が自分で読む。
- いつ頼むか：update が終わるたびに 1.5 秒おきに見て、update 中・組み残しあり・render 待ちあり・打鍵から 1.5 秒以内・canonical の compile に関わる間（`compiling`：compile を待つ timer が掛かっている、preamble を先に読んでいる、compile が走っている、結果を取り込んでいる）のどれでもないときだけ頼む（`settled`）。compile を待つのは、spare が書体を読む 1 秒ほどの CPU が、CPU の埋まった機械では compile の分になったため（打鍵のあとの canonical が 0.8 秒遅れた。実測）。見るのは update のあと 40 回（60 秒）までで、落ち着かない章は次の update まで放っておく。compile だけが理由で待った回は別に数える（400 回まで）。compile は必ず終わり、熱い機械では 60 秒より長くかかるからである。章の後ろで進む background の walk やページの先描きは待たない（長い章では 30 秒近く続く）。頼むのは章の紙面（canonical）が出そろったあとになるので、その前に読者が次の章へ移ったら、何も持たない spare で今までどおり始まる。spare は別 process なので、頼んだあとの打鍵も組版も spare を待たない。例外は、spare が 1 書体を読んでいる最中にその checkpoint へ打鍵の JOB が届いた場合で、JOB はその 1 書体が読み終わるのを待つ（JOB が届いたかは 1 書体ごとに見る。実測は 1 書体あたり最長 0.03〜0.18 秒、CPU の埋まった機械で 0.41 秒。一覧の全部を読むのに 0.4〜1.7 秒、同じく 2.7 秒）。
- 命令：`FONTS <newCkptIdx> <len> <limitKb>` と本文（`<size in sp> <name>` の行）。checkpoint は今の spare を手放し、暇になった所で作る次の spare に一覧を持たせる。spare は `\begingroup\font\tdomwarmfont=… at …sp\relax\endgroup` で 1 行ずつ読み、JOB が届いたとき、Lua heap の増えが `limitKb` を越えたとき、TeX が 1 行でつまずいたときに止まって、読めた所までを持つ。同じ一覧をもう一度頼まれても、その spare が立っていれば何もしない。本文なし（`FONTS <idx> 0 0`）は、書体を持つ spare を普通の spare に戻す。
- 報告：その spare で走った JOB は `spare.home`（読めた行数・書体数・KB・つまずいた行）を返す。engine は galley を受け取った時点でそれを聞く（`noteFontHomeGalley`。章の後ろで組み直された galley に置き換わっても失わない）。先に読んであった書体を block がもう一度読んだとき、JOB は `fontAgain` でその行を返す（package が自分で定義していて、TeX が名前と大きさで見つけない書体）。engine はその行を以後頼まない。spare が TeX のエラーでつまずいた行（名前では file が見つからない書体）は「先に読んであった」に入れない。書体は出来ていないので、block が自分で作ったぶんは 1 回目である。engine は `spare.home` のつまずいた行を見て、その行を以後頼まない。書体を持つ spare で走った JOB の `fontList` は、spare が先に持っていた書体を含まない（その block のものとは限らない）。ただし、その点の spare 用に残してあった一覧（`fk.fonts_get`。前の打鍵の JOB が返したもの）の行は、並びを保って `fontList` に残す。次の打鍵の spare は先読みの書体を持たず、block 自身の書体はその一覧から読むためである。この判定は spare の系統の process だけが持つ表（`FONT_HOME_HELD`）で行うので、書体を持たない状態から章の後ろで組み直した block の `fontList` と混ざらない。
- メモリ：書体を先に持つのは spare 1 つだけで、別の checkpoint に頼むと前の spare は終わる。持てる量は、spare だけが持つメモリが、頼む時点で空いているメモリの 1/4 に収まるところまで（空き 2 GB で 512 MB、1 GB で 256 MB。空きが無ければ何も頼まない）。搭載メモリからは決めない。メモリの多い機械でも空きが少なければ少なく持ち、空きが多ければ小さい機械より多く持つ。空きは `available-memory.js` が読む。macOS では `vm_stat` の Pages free・purgeable・File-backed pages の合計で、アクティビティモニタと同じ見方である（speculative は File-backed に含まれるので足さない）（`kern.memorystatus_level` は、休んでいる program を圧縮・swap すれば空く分まで数える。16 GB の機械で swap が 7.5 GB あるとき、空きが 3.3 GB の所を 10 GB と答えた）。Linux は `/proc/meminfo` の MemAvailable、どちらも読めなければ `os.freemem()`。読むのは章が落ち着いて頼む直前で（`fontHomeLater`。数 ms かかる。その間に打鍵・render・compile が始まって落ち着いていなければ頼まず、落ち着いていなかった回として 1.5 秒後にまた見る）、移動がまだ無い文書（何も頼まない文書）では読まない。spare が持っている間は測り直さない。spare は眠っているので、メモリが足りなくなれば OS がその page を圧縮・swap できる。頼み直すとき（次の移動のあと、一覧に書体が増えたとき、打鍵が spare を使ったあと）に、その時点の空きで決め直す。spare が数えるのは Lua heap の増えで、process の増えはそれより大きい。書体は TeX 本体の表にも載り、checkpoint と共有していた page に Lua が書き込むと、その page は spare のものになるからである。`footprint` での実測では、spare だけが持つメモリは heap の増えの 2.0〜2.8 倍だった（36 書体で heap 192 MB・430〜550 MB、和文を含む 51 書体で heap 299 MB・610〜700 MB）。そこで heap の上限は、空きの 1/4 の 3 分の 1 にする（`fontHomeLimitKb`。空き 2 GB で 170 MB）。16 GB の機械で 435 ページの本を開いている間の空きは 2.0〜2.7 GB で、1/8 では章の 36 書体のうち 14〜18 書体しか持てず、移動のあとの打鍵は早くならなかった（0.30 → 0.27 秒）。1/4 では 33〜36 書体を持ち、0.34 → 0.18 秒になった（最初の 1 ページはどちらでも 0.96 → 0.80 秒前後）。越えた所で止まり（越えるのは最後の 1 書体ぶん）、読めなかった書体は今までどおり JOB が読む。次の章の checkpoint は spare が読んだ書体をそのまま継ぐので、章が使わない書体のぶんは余計に持つ。章の後ろの組み直し（chain pass）が root から組んだ checkpoint に置き換えると、そのぶんは無くなる。
- 正しさ：block の結果は書体を TeX の番号ではなく中身で表してから比べるので、番号や読む順が変わっても同じになる。`tests/font-home-real.test.js` は、spare の状態で組んだ章の block・exit state・ラベル・ページが、書体を持たない状態から開いた章と一致することを、TeX の書体（tfm）と luaotfload の書体（otf）、文書が自分で定義した書体、途中で JOB が届いた spare、1 書体ぶんしか読めない上限、移動の起点の block への打鍵、名前では見つからない書体（spare がつまずく）、章の前に root の行がある本で確かめる。
- Windows：JOB が `fontList` を返さない（spare が無いのと同じ理由）ので、何も頼まない。

効くのは、次の章が、持っている書体と同じ書体を使うぶんである。移動が始まる境界のすぐ後ろの block（章ファイルが root の本文の先頭にある本では、章の最初の段落）へ、書体を持つ spare が JOB を受けた直後に打った字は、その block の書体を自分で読むことがある（その JOB が一覧を返すので、次の打鍵からは spare が読んでおく）。章の後ろで root から組み直す background の walk（chain pass）は spare を使わないので、今までどおり自分で書体を読む。

## 10.5 definition edit

body block の `\def`、`\newcommand`、`\renewcommand`、`\let`、`\newenvironment`、`\newcounter`、`\setlength`、`\catcode`、`\pagestyle` などは、下流 block の意味を state vector だけでは追えない可能性がある。

そのため、編集 window の旧 text/new text に definition-bearing token がある場合、suffix trust は forfeited になり、verdict は `leak` 側へ寄る。rebuild は async chain に送られる。

### 文書の定義が代入する名前（watch）

本文に定義命令が現れなくても、文書自身の macro が実行時に別の名前へ代入することがある（`\newcommand{\includeplot}{\gdef\attachment{Hourly plot}}`）。呼び出した block の galley も exit vector も動かないので、上の規則では見えない。`def-watch.js` の `scanDefNames()` は、root の起動時に preamble と project 自身の package から次の名前を集める。

- 波括弧の中（定義の本体）で `\def`・`\gdef`・`\edef`・`\xdef`・`\let`・`\glet`・`\newcommand` 系・etoolbox の `\appto`／`\preto`／`\csdef`／`\cslet` 系（名前が literal のもの）・`\@namedef`・`\setlength` 系・`\advance`・`\chardef`／`\countdef` 系・`\font`・`\global\name=`・expl3 の setter（N 変数と literal の c 変数）が代入する名前。環境の定義（`\renewenvironment{name}` など）は `\name` と `\endname`。代入先の直後に `_` か `:` が続くとき（`\gdef\g_record_tl`）は、expl3 の名前としての全体と、通常の category code での短い名前の両方。
- 文書が宣言した条件分岐すべて（`\newif`、etoolbox の `\newbool`・`\newtoggle`、`\bool_new:N`）。block は `\draftmodetrue` のように条件分岐自身の名前で値を変えられ、定義命令としては見えないため。

preamble の最上位で宣言しただけの名前は集めない。`\@tempa`・`\next` など慣習上の作業用の名前も集めない。

集めた名前のうち、一つの定義の中だけで使う作業用の名前は watch から外す。`\newcommand{\formatline}[1]{\def\workbuffer{#1}\textbf{\workbuffer}}` の `\workbuffer` は、呼ばれるたびに読む前に書き換えられ、ほかの場所では名指しされないので、block の後に残った値を別の block が読むことがない。watch に入れると、引数に 1 文字打つたびに digest が動いて後続が rebuild に回る。`scanDefNames()` は次をすべて満たす名前を作業用とする。外すのを誤ると後続に古い値が残るので、形がはっきり読める定義に限っている。

- 代入がどれも control word で名指しする定義命令である（`\csname`・literal の名前で触る箇所が無い）。
- 名指しする箇所が、最上位の波括弧 1 組（定義の本体）の中だけにある。行頭にあり波括弧の外にある、新しい名前としての宣言（`\newcommand{\name}`・`\newlength{\name}` など、名前が取られていれば失敗する宣言）は数えない。`\name@` は、`@` が文字でない場所では `\name` と `@` なので、`\name` を名指ししたものとして数える。
- その組が、前の値を捨てる単純な代入の並びで始まる（`\def`・`\gdef`・`\edef`・`\xdef`・`\renewcommand`・`\setlength`・`\settowidth` 系・`\let`。間に置けるのは空白と `\global`・`\long`・`\protected`・`\relax` だけ）。名前を最初に名指しするのが、この並びの中の代入の代入先である。並びの前に分岐・group・引数（`#1=`）などがあれば当たらない。
- その代入が値を先に計算する種類（`\edef`・`\xdef`・`\let`・`\setlength` 系）なら、与える値の中に自分の名前が無い（`\edef\name{\name …}`、`\setlength{\name}{2\name}` は前の値を読む）。`\def` の parameter text は `#` と数字だけ。
- その後ろに読む箇所がある（読む箇所が無い名前は、別の誰かが読むために設定している）。
- 組の中の `\begingroup`・`\bgroup`・`\begin` と `\endgroup`・`\egroup`・`\end` を代入の後ろから数えて、開いていない group を閉じない（閉じると、名前は呼び出し側の値に戻る）。
- 組の中に、中身を後で実行するために取っておく命令（`\AtEndDocument`・`\AtBeginEnvironment`・`\aftergroup`・`\write`・token list への代入・環境や定理の定義・`\pgfkeys`／`\setkeys` など key の一覧を読む命令）が無い。
- 組の中のほかの名前が、この名前を含む text を持たされていない（`\def\shown{\workbuffer}`、`\csgdef{saved}{\workbuffer}`、`\renewcommand{\report}[1][\workbuffer]{…}`）。持たされた側が作業用かどうかは問わない。

結果は三つに分かれる（`engine.defNames`）。`watch` は上に当たらない名前、`own` は作業用で preamble が新しい名前として宣言したもの、`scratch` は作業用でそういう宣言の無いもの。`dynamic` は、preamble が parameter から名前を組み立てている（`\csname field@#1\endcsname`）ことを表す。作業用の名前も、次のときは watch する。

- 本文の block が読むかもしれない（`workNameTest()`。`bootRoot()` が起動時に全 block の text を見る）。control word として名指ししている場合、block が `\csname`・`\@nameuse`・`\csuse` などで名前を組み立てていて（`dynamic` のときは常に）名前が単語として現れる場合、block が自分の text に展開されていないファイルを読む場合（行の途中の `\input{…}` など。名前がそのまま書いてあって見つかるファイルは中身を同じ規則で調べる（`include-expander.js` の `blockInputs()`、`\subfix{…}` もたどる）。見つからないとき、`\import` などのときは作業用の名前すべて）。名前の無い `\input` が同じ記号に挟まれているとき（`\verb|\input|` や文書自身の verb の命令。記号は `|`・`!`・`+`・`/`）は、命令を説明する文なので読み込みとみなさない。調べるファイルの中身は block の hash に入っているので、変われば block が dirty になって調べ直す。コメントは見ない。root が動いている間に block がそうなったら、`prepareUpdate()` が root を再起動する（`engine.defWorkTest`）。再起動後の一覧にはその名前が入る。
- `scratch` の名前が `\begin{document}` の時点で定義されている（`\parindent` のような format の名前、package が使う名前）。文書だけのものでないので、daemon が一覧に加える。

`engine.defWatch`（`watch` と、本文が名指しした作業用の名前）は `tdom_boot()` の 4 番目の引数、`engine.defMaybe`（残りの `scratch`）は 5 番目の引数で daemon に渡る。daemon は 5 番目の名前のうち `token.is_defined()` が真のものを一覧に加える。daemon は JOB の終わり（`tdom_report`）に、一覧の名前が今持つ値の digest を galley の `defs` に入れる（`watch_digest`）。macro は meaning、register と内部パラメータは値、font は名前と大きさ、条件分岐と chardef はそれが指す primitive／数で表す。形は `<一覧の id>:<値の md5>` で、一覧が空なら `defs` は付かない。エラーになった JOB の報告にも付かない。root は接続時の `HELLO ckpt 0 <pid> <一覧の id>` で一覧の id を知らせる（一覧が空なら `-`）。`engine.defsReported` はこれで決まる。daemon が一覧を足すことがあるので、digest を報告する root かどうかは `engine.defWatch` でなくこれで見る。

text が chain で実行されなかった block（失敗した block、stale-first の rescue、isolated rescue の継続）は、chain がその block の後ろへ進むために走らせる `@state` JOB の digest を採る（`withStateDefs()`）。画面に残している galley が組まれたときの値は使わない。コマンド名を打つ前の版を持つ block（`name-run.js`）も、その版を今の入口から組み直した JOB の digest を採る。cold preview と、後から届いた isolated compile の採用では、block の `defSig` を前の値のまま残す。

`adoptGalley()` は `defs` を `block.defSig` に写す。同じ一覧の digest が block の組み直し前後で違えば（`defsMoved()`）、後続 block は古い値で組まれている。

- foreground walk はその block で止まらず（galley と exit state が同じでも `clean` にしない、未変更区間のスキップもしない）、verdict を `leak` にして、止まった位置から後ろを rebuild に送る。新しく入った block は、直前の block の digest（後続 block が組まれたときの入口の値）と比べる。digest を報告する root で、text か入口が変わった block（dirty な block と、失われた block の直後の block）の比較ができないとき（どちらかの digest が無い）は、動いたものとして扱う。
- chain pass の settle は、そういう block を通ったら文書末尾まで進む（`work.heldReleased`）。digest を報告する root で、通った block の前後どちらかの digest が無いときも同じ。
- 目次と後方参照の組み直し（`#retypesetChain`）は、digest が動いた block を「変わった」と数え、再現する block まで進む。
- `#replayPrefix` の入力復元は、digest が違えば失敗として rebuild に上げる。

block が失われた領域では、失われた block の後ろの境界の checkpoint が後続 block の入口になる（削除だけの領域では、そこを作り直す JOB もない）。`removalLeavesState()` が「失われた block が状態を残した」と判定したとき、`prepareUpdate()` はその境界を `boundaryMap` から外す。判定は、失われた text に定義命令がある場合と、digest を報告する root で、失われた block の手前と最後の digest が違うか、どちらかが無い場合（文書の先頭、まだ組まれていない block）である。その checkpoint は `DIE` で終わり、walk は手前の境界、無ければさらに手前の checkpoint から再生する。digest を報告しない root で定義命令も無ければ残す。

preamble の編集で `scanDefNames()` の結果（三つの区分に入る名前と `dynamic`）が変わる場合と、集めた名前の宣言自体が変わった場合（環境の宣言は `\name` と `\endname` の両方）は、`planPreamblePatch()` が patch を断り（`watched-names-changed`、`assigned-by-a-definition`）、root を再起動する。

見えないもの：parameter から作る名前（`\csname item@#1\endcsname`）、`\global` を付けずに自分の名前で設定する register（`\tally=3`）、Lua 側に持つ状態、TeX システムの package が内部で代入する名前。digest は macro の meaning を TeX が表示する文字列で読むので、文字の category code だけが違う二つの meaning は区別しない。watch する名前も作業用の名前も text で判定していて、token として読んではいない。定義命令や名前を引数に取って別のことをする命令（`\capture\newcommand\held` の `\capture`）は、見た目どおりの定義として読む。定義の本体が上の一覧に無い仕組みで中身を後へ回す場合、parameter から組み立てた名前を本文が単語として含まない形で読む場合、`\begin{document}` の時点で未定義で package が後から読む名前を同じ定義の中で設定して読んでいる場合は、作業用と判定する。box register の中身（`\sbox`）は digest に入らない。

費用：digest は JOB ごとに一覧の全部の値を読み直す。値が長い macro（`\gappto` で溜めた一覧など）を watch していると、その長さぶん毎回かかる。作業用と判定できなかった名前（最上位で `\def`・`\renewcommand` して定義の中で書き換える名前、定義の本体の途中や分岐の中で設定する名前、別の名前の text に入る名前など）を引数ごとに書き換える macro は watch に入り、その引数を打つたびに後続が rebuild に回る。作業用の名前を本文が初めて読むようになった打鍵は root の再起動になる。

## 10.6 deferred chain

`#queueChainWork(kind, from, labels, queuedAt, through = from)` は `settle` または `rebuild` を `pendingChain` に登録する。

| kind | 内容 |
| --- | --- |
| `settle` | counter などの動いた exit state を下流へ追い、clean block で一致したら止まる |
| `rebuild` | suffix を信用せず、下流を serial に再組版する |

`#scheduleBackground()` は、編集後 300ms の idle gate、または最初の登録から `TDOM_CHAIN_MAX_STALE`（既定2000ms）の期限を待って `#runChainPass()` を lock 内で走らせる。登録時刻 `queuedAt` は仕事の合流・中断・cold carry の再登録でも引き継ぐ。期限を過ぎた仕事は打鍵間の空き時間で再開し、新しい打鍵による preemption と lock の優先順位は維持する。期限は開始の待機上限で、伝播全体の完了時間ではない。最低優先の grid 充填には期限を適用しない。次の編集が来ると `bgAbort` で止まり、進捗位置から後で再開する。最後の round の後に仕事が残り、pass が前に進んでいれば（grid は境界を実体化した数で見る）、同じ gate の後ろで次の task を走らせる（無操作のまま 8 回まで）。進んでいない grid の計画は捨て、次の予約で `gridMissing` から立て直す（以前は残った仕事を次の編集まで誰も走らせず、chain を待つ呼び出しが止まった）。

settle は再開位置 `from` に加え、合流した伝播の最も後ろの未検証位置 `through` を保持する。新しい仕事との合流では `from` の最小値と `through` の最大値を残し、両方を編集による index 変更と cold carry に引き継ぐ。収束は両位置を通過してから判定する。早い位置で再現できた clean block だけでは、離れた後続の伝播が完了した証拠にならない。`from` の境界が退役していると pass はその手前の checkpoint から再生するが、そこで galley と exit state が一致しても、foreground が更新済みの block を再現しただけで、動いた state が収まった証拠にはならない（cold resume が何度か走ると、その pin が `editHold` から押し出されて起きる）。

`settle` / `rebuild` の blocks phase は `from` の continuation を所有し、cap と off-grid 回収の両方から保護する（`propagationCheckpointHold`）。Shipping 有効時は共有予算の optional coverage を先に減らし、無効時は既存の grid・edit/render hold に追加して保持する。次の編集がページ内の境界で `editHold` の 8 枠を埋めても、この所有権は残る。数値の `from` だけを保存すると、その continuation の回収後は古い grid 境界から同じ区間を再生する。低い ceiling で打鍵間に次の grid 境界まで届かない場合、この再生が入力停止まで繰り返されていた。再生途中で中断し `from` を手前へ戻すときは、元の `from` を `through` にも残す。更新済みの prefix を再現しただけで未検証の suffix まで収束したと判定しないためである。打鍵による JOB の中断と lock の優先順位は変わらない。

label が動いた伝播中に CAPTURE 可能な block の exact chunk が古い／未作成なら、`work.render` に block id・galley hash・入口境界を記録し、入口と出口を保持する。既存 render pump の `propagation` 項目は idle gate と通常の編集 cohort の待機を通らず、既存の並列数制限内で先に処理する。chain は 5ms ごとに中断を確認しながらその項目を待ち、次の打鍵が中断したら同じ所有者から再開する。CAPTURE が中断され RENDER へ戻る場合も、galley の JOB が使った volatile state・label 定義を含む prelude を再利用する。入口も出口も先に回収してしまうと、番号を更新した galley の画素が「入力停止から 3 秒後」の isolated render に回っていた。すでに foreground が galley を更新した block も、画素が古ければこの対象になる。

## 10.7 references と toc

label が動いたとき、後方で定義された label を前方 block が参照していることがある。foreground 中に `pendingChain` が無ければ、ref index から候補 block を取り、必要なものだけ再組版する。

`toc` は provisional pagination から `.toc` 内容を合成し、hash が動けば toc consumer block を再組版する。最大 3 pass である。chain work が pending のときは、`#chainAfterPass()` 側で同じ処理を行う。編集（boot・reboot・retry 以外）で目次が動いたときは、編集した block が目次そのものでなければ、この場で組み直さず `engine.tocOwed` を立てる（`deferToc`）。見出しの打鍵はその場で出し、目次のページは後から追いつく（目次と同じページの見出しの打鍵が、目次の組み直し 74〜128 ms を毎回待っていた）。scheduler は打鍵が止まって quiet gate を過ぎてから目次の block から settle を積み、`#chainAfterPass()` が同じ固定点を回して公開する。すぐ積まないのは、編集 block より前から始まる chain work が pending だと、以後の打鍵が prose keystroke として扱われず、後ろの block の検証を待ってから見せることになるため。非同期の再ページ割りが見つけた目次のずれも同じく owed にする。`#chainAfterPass()` は目次の block を組み直し終えてから `tocHash` を更新する（途中で打鍵に止められたら、次の pass がもう一度組む）。打鍵が止まって積まれた目次だけの settle（`tocOnly`）は、終わる前に打鍵が来れば owed に戻す（積まれたままだと、以後の打鍵はまた後ろの段落の検証を待つ）。打鍵が続いている間（最後の打鍵から 300 ms 以内）に期限切れで始まった pass も、目次は組まずに owed にして残す（目次の組み直しは本で 0.5 s かかり、打鍵の合間ごとに始まっては次の打鍵に止められていた）。prose keystroke の判定は、labels の無い after 段の settle（残りは目次だけで、`plainBlockId` が残っていれば後ろの段落は変わらなかった）を妨げにしない。72 ページの本で行が 1 行増える打鍵は、見出しが次のページへ移って目次の組み直しに 0.5〜3.7 s かかり、後ろの打鍵もそれを待っていた。

長い本の章を開くとき（`/open` の `book`）は、最初の組版の前に Build の `.toc`・`.lof`・`.lot` を置く（`paper-texts.js` の `paperContents`、`boot-root.js`。書きかけや壊れた file は使わない）。目次を持つ章は、最初の一覧から目次のページ数が Build と同じになる。ほかの章の項目は、ホストが窓の中の `\addtocontents` で渡す。

## 10.7a 柱とノンブル

見出しが別のページへ移る、ページ数が変わる、といった編集のあとは、柱とノンブルを組む job（`header-scheduler.js`）が走り、届くと `asyncRepaginate` が display list を作り直す。作り直すのは、**そのページ自身の柱・ノンブルが変わったページだけ**である（`engine-v3.js` の `furnitureSig`：頭と脚のそれぞれについて、描く帯の版か描く entry の枠の署名 `pageHfSig`、それに仮の folio を描くかどうか。`buildPagePatches` はそれが変わったページだけを組み直す）。以前は map 全体の署名で比べていたため、job が届くたびに全ページの display list を、打鍵を受けるスレッドの上で一度に作り直していた（72 ページの本で 20〜45 ms）。

柱と脚の出どころは二つしかない。header job の runs（文字と罫）と、canonical のページから切った exact な帯である。header job の画素（合成の帯）は作らない。帯や、別の配置のために作られた entry をページに描くかどうかは、記録した事実（ソース、ページ、版面、spec、指紋）だけから決める**状態を持たない一つの述語**で、ページを組むたびに評価する（規則 F1〜F7）。占有（ページの行の照合）と、行の hash、8b の同一性の補助は削除した。

**header job（v0.1.32 のもの）。** 一つの job が全ページの spec（`page-metadata.js` の `pageSpecs`）を root の checkpoint 0 で組み、各ページの柱と脚の runs と、図を含むかの印（`hg`/`fg`）を返す。画素は作らない。spec は folio と番号形式、style、mark、float の着地 `fl`、そのページまでに再生する本文の定義（`\fancyhead`/`\fancyfoot`/`\fancyhf`/`\floatpagestyle`）、テンプレート `tpl`（style と、その定義の連なりと、folio の偶奇の hash）、`\pageref{LastPage}` の値 `lp`。spec が変わると走り、届いた map が map 全体を置き換える。job は一度に一つで所有者がいる（`engine.hfJob`）。返事の鍵は job ごと、子が消えたら待たずに終える、別の root・preamble（`rootKey`：file・root boot・preamble digest）で作った返事、所有者でなくなった job の返事は公開しない。map を公開するとき、その map が何から作られたか（`engine.hfIdentity`：配置の `sig`、ソースの revision、root、版面）と各 entry の spec（`engine.hfSpecs`）を記録する。job が失敗したら、その配置について「pending」ではなくなる（`hfFailedSig`）。

**F1：指紋は組まれた枠の全体。** 頭と脚の枠ごとに、runs、罫、図の印に加え、PDF literal の中身すべてが入る（`header-footer.js` の `slotFingerprint`。entry の指紋 `entryFingerprint` と `pageHfSig` はこれを二つ並べたもので、計算は一か所）。LuaTeX 1.24 では TeX が作った literal の中身を Lua から読むとフィールド名（`'data'`）が返るため、同じ大きさで向きの逆な斜線を描く二つの柱が同じ指紋になっていた（audit/scratch r9 diagonal、`50e4d4dc`）。job の中では `\pdfextension` を `tdom_hf_ext`（`daemon.lua`）に置き換え、literal は daemon が中身を文字列として持つ node で作る。収穫（`note_fx`）がその中身を item に記録し、枠ごとの literal の hash を `hx`/`fx` に持つ。special と colorstack の中身はもともと読める。

**F2：感度は job 自身が、その文脈で測る。** 文脈（`probeContext`）はテンプレート（style、定義の連なり、folio の偶奇）と float の着地の組で、文脈ごとに、それを持つ最初のページの柱と脚を組んだ直後に、spec の成分を一つずつ変えて組み直す（probe）：mark（空と、空でない番兵）、上の float、下の float、float ページ、LastPage。folio は変えない（帯も entry も別の folio のページには描かないので）。probe は group の中で組み、pgf の picture の番号と LastPage を元に戻す。返った entry の頭（脚）の指紋が元と違えば、頭（脚）はその成分に「敏感」。probe が返らない、組めないときも敏感とする（`measureSensitivity`）。結果は root ごとに `engine.hfSens` に持つ（文脈 64 個まで。それを超えた文脈は測られず、敏感扱い）。一つの文脈の測定はほかの文脈について何も言わない：twoside の奇数ページの柱が mark を読まなくても偶数ページの柱は読み、`\iftopfloat{\rightmark}{…}` の柱は上に図のあるページでだけ読む。以前はテンプレートの最初のページだけで測っていたため、奇数ページの測定で偶数ページの柱を残し、Build の lease の 4.2 s の間、2 枚目に BEFORE を出し続けた（PDF は AFTER。audit/scratch r10 even）。

mark と LastPage の probe の値（空、番兵）は代わりの値で、変わった先の値ではない。特定の値でだけ枝が変わる柱（mark が AFTER のときだけ「Solutions」）では、二つの代わりの値がどちらも同じ枝を通り、敏感でないと見えた（audit/scratch r11 conditional）。そこで job は各ページの頭と脚を、もう一度、`\leftmark`・`\rightmark` と LastPage の値が展開されたら報告するようにして組み（daemon.lua の `tdom_hf_trace`）、枠ごとに読んだものを `hr`/`fr` に持つ（1 が mark、2 が LastPage）。

**測る組版はページの組版に何も残さない。** job はまず全ページの頭と脚を、ページ順に、それだけで組む（v0.1.32 と同じ。group の中で、floatpag の大域の `\at@float@page` も戻す）。測る組版（上の trace と probe）はその後で、定義の連なりを始めから再生しながら行い、その中では `\immediate` を無効にし（`\write` は捨てられる box の中に残るだけ）、`\label`・`\index`・`\addtocontents`・`\addcontentsline` を捨て、測るたびに LaTeX のすべての counter（`\cl@@ckpt`）と pgf の picture の番号と LastPage を戻す。probe はその状態で組み直したページ自身（`q<i>.base`）と比べる。以前は測る組版がページの組版の間に入り、counter を進める柱（書式番号）がプレビューで 1, 9, 17, 19 と印字した（PDF と v0.1.32 は 1, 2, 3, 4。audit/scratch r12 value）。そのページの設定で一度も展開しなかった枠は、その値が何であっても同じに組まれる。mark と LastPage の変化は、probe で敏感でなく、かつ記録の spec で組んだときにその枠が読まなかった（`hr`/`fr` が分かっていて、そのビットが立っていない）ときだけ無視できる（`specInsensitive` の `reads`。帯は記録 `rec.reads`、残った entry はその map の entry）。`\ifx\rightmark\@empty` のように展開せずに比べる柱は、空と番兵の probe の違いで敏感と分かる。展開せずに特定の値の macro と `\ifx` で比べる柱は見分けられない（既知の限界）。float の probe は、変わる先の状態そのもの（上下の図の有無、float ページ）で組む。ただし測るのは文脈の代表のページの mark と LastPage のもとでである。

**読んだものの判定（trace）。** 枠が読んだ定義は、`\tracingmacros` の展開記録と代入記録から決める（daemon.lua `hf_trace_end`）。展開された本体の中で、同じ本体が先に `\def`・`\let` した名前は読みに数えない。このとき、波括弧の中（定義の本文や group）にある条件分岐は、その後ろの代入を条件付きにしない。また `\let\expandafter\x\expandafter=\y`（LaTeX の `\t@st@ic`）では `\expandafter` を飛ばして代入先を `\x` とする。以前はこの二つを読みと誤り、`\small` が通る `\check@nocorr@` の `\reserved@b`・`\reserved@c` を「本文で変わった定義を読んだ」とみなしていた。その結果、`\ps@plain` を書き換えてノンブルを柱に置いた文書（ltjsbook）では、打っている間ずっと柱が確立しないまま、ノンブルが消えていた。

**F3：記録。** canonical の generation が届き、resident の配置がその generation のソースのもの（同じ revision、同じページ数、ソースが一致）なら、各ページを物理ページに結びつける（`canonical-arrival.js` の `bindCanonicalFurniture`）：generation（revision、長さ、hash、root、配置の `sig`、本文のページ番号の代入）、ページ番号、版面、そのページの spec。指紋は、その generation のソース・配置・root の job から**一度だけ**入れる（結びつけたときにその job の map があればそこで、無ければその job が届いたときに。`furnitureLanded`）。preamble を直して root が立ち直っても、上書きしない。帯はこの記録（`rec`、小さな共有の `gen` を指す）を持つ。残った entry の spec は、その map の job の spec（`hfSpecs`）。同じソースのまま配置が変わったら（spec の `sig` か、各ページの最初と最後の行が変わったら）結びつけ直し（F6 の照合もやり直す）、切ってある同じ generation の帯は新しい記録に付け替える（同じ PDF の同じページの画素なので）。更新の途中で告げられた generation は、その更新が終わってから結びつける。着地のときに配置のページ数が違った generation は、配置が一致した最初のときに結びつける（`bindSettledFurniture`）。

**F4：述語。** 頭と脚は枠ごとに決める。ページ p の枠（頭か脚）に帯を描くのは、folio（番号形式と値）と版面が記録と同じで、かつ次のどれかのとき（`bandShown`。表示、切り出し、`furnitureSig` が同じ関数を使う）。
- (i) 今のソースが、帯の generation のソースそのもの（元に戻す・やり直す）。
- (ii) 今の配置の job が届いていて、帯の generation のその枠の指紋が分かっていて（KNOWN）、今の p のその枠の指紋と同じ。
- (iii) 今の配置の job が pending（届いておらず、失敗もしていない）で、記録の spec と今の spec で違う成分が一つだけで、記録の spec の文脈で、その枠がその成分に敏感でないと F2 で測られている。二つ以上の成分が同時に違う（mark と LastPage、mark と float など：組み合わせの効き方は測っていない）、テンプレート（style・定義の連なり・偶奇）が違う、測られていない、root が違う、は敏感とする。

(ii) と (iii) は、別のソースの帯を使うことである。それは F6 で照合したページ、c53846b が帯を持っていたページ、F7 のページ番号の代入より前のページに限る。F5 の帯は (i) だけ。どれでもなければ帯は隠れる。帯は捨てず、次に評価するときに描かれうる（指紋が元に戻れば (ii) がまた描く：audit/scratch r9 restore）。帯はページ番号の間を移らない。

残った entry（map が今の配置のものでないとき）も枠ごとに、map が今の配置のものなら描き、そうでなければ (iii) と同じ判定（map の job の spec と今の spec、root と版面が同じ）を満たすときだけ描く（`entryShown`）。entry にとって「generation のソース」は map の job のソースと配置そのものなので、(i) は (ii) と同じになる。満たさなければ仮の表示にする：ページの style が `empty` でも float ページでもなければ仮の folio、そうでなければ何も描かない（`provisionalFolio`。`\thispagestyle{empty}` の表紙に余計な folio が出ていた）。host が長い本の章だけを渡している間（`canonical.windows` の `before` が 0 より大きい）は、章の前のページ番号の代入が spec に届くまで仮の folio を描かない。それまでの spec は章の中の紙の順番を数えている。

**帯は、いまの版の検証が通ったときだけ描く。** 柱・ノンブルの帯は、F4（`canonical-arrival.js` `bandShown`）がいまのソースについて証明したときだけ描き、証明できないときやまだ検証が無いときは消す（v0.1.32（ca21f57）と同じ）。一度描いた帯を、検証が通らなくなった後も打鍵のあいだ残す規則（`engine-v3.js` `#bandStays`。残してよい編集を `printed-edit.js` が文字の種類で判定していた）は、Astra の監査 5 で外した。監査 1〜5 のたびに、残した帯が編集前のソースの柱を見せる編集が見つかったためである。引数や `lrbox` が保存する題（`\issuedfor{Spring}`、`\issuedfor*{Spring}`、コメントの中の `]` をまたぐ複数行の省略可能引数、`\starttitle` が開いた `lrbox`：監査 1〜3）、後のシートの節の題を前のシートの柱が `\nameref` で印字する文書と、active にした `*` の削除（監査 4）、段落の頭の hook（`\everypar`）が保存する最初の語に打った 1 文字（`Kaiserslauter` → `Kaiserslautern`）と、柱が `\pageref` で読む `\label` を次のシートへ送る地の文の挿入（監査 5）がそれにあたる。文字の種類の判定を足して規則を延命することはしない。手放したもの：Build や開いた直後の canonical は furniture の watch 無しで組まれていて、その帯の読みは確立していない（`hf_slot_evidence` の 64）。このため罫のある柱の帯は、本文に打った最初の打鍵で消える（ca21f57 と同じ）。消えた枠には resident の runs を描く。最初の観測より前のシート（先頭のシート）には左側の観測が無いので、F8 の照合が通ったテンプレートに限り、記録の差分を取る元の状態（`page-metadata.js` `pageSpecs` の `BODY_START`）を左側の観測として使う。照合が通らないテンプレートと照合がまだ無い間は、先頭のシートの状態は不確かなまま扱い、runs を描かず仮の folio を描く。左側の観測を使わなかったときは、帯が消えた後の先頭のシートに柱も脚も描かれなかった（tex64-internal #139 の再現：fancyhdr の文書で、12 打鍵のどれでも帯も runs も無かった。ca21f57 でも同じ。`tests/furniture-status.test.js`）。

**証明できない枠は、最後の帯を残す（tex64-internal #139）。** 絵を描く枠（entry の `hg`/`fg`。頭の 1 枚の絵が柱の字・罫・ノンブルを描く冊子）には代わりに描ける runs が無く、帯は F4 が通る間しか描かれないので、打ったシートは最初の打鍵から次の正規版まで頭も脚も無かった（組版に 35 秒かかる 30 ページの冊子で、最後の打鍵から 110 秒。打っている間は一度も出ない。v0.1.32 も同じ）。そこで、何も証明できない枠に限り、そのシートが最後に持っていた帯を、次の正規版の帯が置き換えるまで描く（`canonical-arrival.js` `bandKept`、`display-list.js` `furnitureChoice` の `kept`）。対象は、絵を描く枠と、まだどの entry も記述していないシートの枠だけである。文字と罫の枠は今までどおりで、runs が描けるときは runs を描き、描けないときは仮の表示にする（監査 1〜5 の文書は文字の柱なので、最初の打鍵で帯が消える）。絵を描く頭の隣の脚は、自分の runs があればそれを描き、何も印字しない脚（頭の絵がノンブルを描く場合）は頭の帯と一緒に残す。描くものは「その帯を切ったソースの柱」なので、柱の題を変える編集や、章がシートをまたいで移る編集のあとは、次の正規版が届くまで編集前の柱が出る。帯がそのシートのものでないと分かっているときは残さない：別のページ番号のシート（帯はページ番号の間を移らない）、いまの style が `empty` のシートと float ページ、帯を持ったときと style か folio（番号形式と値）が違うシート、版面か root が違うとき、いまの preamble より前の紙面（`hfPaperAfter`）。残した帯の枠は、viewer には記述されていない枠（`hfUnknown`）のままなので、見えているシートはその版の正規版を要求し続ける。本文の配置が未確認のシート（絵を負っているシート）は頭も脚も描かないが、編集したソースで絵を負っている間は、残した帯だけは描く（打っているシートは打鍵のたびに絵を負う。`engine-v3.js` `#unplacedFurniture`）。編集していない開いた直後は今までどおり何も描かない。

**打鍵が追い越した版の紙面の帯。** 開いてすぐ打ち始めた文書では、最初の正規版が打つ前の revision のものとして届き、何も結びつかない（F3）。generation が一つも結びついていない間は、その紙面を「最後の正確な紙面」として、runs で描けないシートの帯を切る（`canonical-arrival.js` `keepEarlierPaper`。条件は `readEarlierPaper` と同じ：この文書・preamble・root の revision、project の入力がその後変わっていない、紙の大きさとページ数がいまの配置と同じ）。切るのは、絵を描く枠のあるシートと、まだ entry の無いシートだけで、変換は header job の手順と同じく打鍵の合間に進める。記録にはそのシートのいまの spec を持たせ、`bandKept` はそれと比べる。最初に結びついた generation が待ち行列を引き継ぎ、その帯で置き換える。

**罫のある柱は、打鍵の後は正規版が届いても戻らない（既知の制限）。** #139 で帯を戻す方式を順に試したが、Astra の監査 8〜11 で毎回 ca21f57 より悪い場面が見つかり、利用者のファイルを書き換える場面まで出たので、すべて戻した（柱・ノンブル、正規版のコンパイルの job 名・作業ディレクトリ・検索パス・placeholder、打鍵の応答のページ選びは 46ce0df と同じ）。試したもの：
- 打った版の正規版が届いたら、その PDF から帯を切って描く（d573a1d）。正規版は `canon` という job 名で組むので、`\jobname` を印字する柱に「canon」が出た（監査 8）。
- 名前を印字しうる枠を、ソースの字面と印字された語で見つけて描かない（26924cd・b65a306。あわせて打鍵の応答を打ったページから出し、owed のページの古い柱を外した）。job 名で文言を選ぶだけの柱（`\ifdefstring`）は見つからず「Working Draft」を出し、語の driver を含む「Driver's handbook」の柱は消えた（監査 9・10）。
- 正規版をプロジェクトの job 名で組み、プロジェクトのフォルダを探す（6f3b6ce）。正規版は前からプロジェクトのフォルダで動くので、package が job 名から作るファイルがプロジェクトのファイルを上書きした（arabluatex の export の `lexicon_out.tex`）。ほかに、前の build が残した externalize の図や glossary を今の版として出し、空の .lof を置いたために図の無い文書に「List of Figures」の 1 ページが増え、長い名前ではログの折り返しで PDF が無いとみなし、空白を含む名前では `canon` に戻って「Working Draft」を出した（監査 11）。

やめた理由：帯を戻すには、正規版の柱がプロジェクトの build の柱と同じでなければならない。それには job 名・作業ディレクトリ・残った補助ファイルまで利用者の build と揃える必要があり、揃えるほど利用者のファイルに触れ、揃えなければ違う柱が出る。

**表示（v0.1.32 の見え方を枠ごとに）。** 枠ごとに決める（`display-list.js` の `furnitureChoice`。`furnitureSig` も同じ選択を読む）。頭と脚の帯がどちらも F4 で描けるなら両方を描く（entry が隠れていても描く）。片方だけが描けるときは、その帯を単独で描くのは、二つの帯がそれぞれ自分の枠のインクしか持たないときに限る（`bandsApart`：切り出すときに読んだ canonical のページの帯の中のインク（本文の縁から 4 bp を除く）が、その帯の generation の job の runs が置く枠の items の縦の範囲から 3 bp 以内にすべて収まる。範囲は枠の box と、その外に立ちうる runs（`\headruleskip` の後の fancyhdr の罫はその位置、字は `svgInkRows` と同じく baseline とその 6 bp 上）を合わせたもので、指紋と一緒に一度だけ入れる）。冊子の柱は `remember picture, overlay` の一枚の絵が頭の罫と柱の字に加えて脚の罫とノンブル（―29―）も描くので、脚の帯のインクは頭の絵のもので、二つの帯は一緒にしか描かない。

**今のソースの柱を組んで見せる。** 柱が変わったページでは、その帯（頭の絵が脚に描いたノンブルも）は次の canonical まで描けず、冊子では講を足すと 29 ページのノンブルが消えた（v0.1.32 は古い、誤った柱と一緒に 29 を出していた。audit/scratch r12 item 5）。配置が変わるたび、また読者が別のページへ移ったとき（`warmPage`）、打鍵が 300 ms 止まり、更新が終わり、前の組版から 1 s 経ったら、図を含む枠が帯を描けないページ（読者のページから 16 ページ以内、一度に 8 ページまで。canonical がまだ一つも結びついていない開いた直後と、結びついた generation の帯がこれから切られるページは除く）について、job と同じ状態（spec、定義の連なり、LastPage、図の着地）で頭と脚を紙の上の `\@outputpage` の位置に置いて ship し（本文は空。`page-metadata.js` の `hfRenderBody`、`furniture-render.js`）、pgf の覚えた位置を page art と同じく pass ごとに持ち越して止まるまで組み、各ページを二つの帯に切る。最初の pass は置くだけで何を読んだかを記録しないので、使う pass は必ず 2 回目以降の記録した pass である（位置を覚えない絵だけの柱は 1 回目で止まり、読みが無いために一度も載らなかった）。この帯（`rec.render`）は、組んだときの spec・root・版面がページの今のものと同じ間（job を待たない）、または今の配置の job がその枠に同じ指紋を与える間、そのページのもの（job が pending の間は (iii) と同じ判定）。job も Build の lease も待たない：数百 ms の daemon の仕事で、打鍵の直後に Build が取る lease は冊子で 1 分を超え、v0.1.32 は数秒でノンブルを見せていたので。打鍵の途中では組まず（300 ms の静けさ）、組む途中で編集や配置が変われば結果を捨てる。同じソースの canonical の帯が切られたページからは消し、文書が短くなれば、閉じれば捨てる。job が知るのは spec だけなので、知らないもの（一度も進めない counter、primitive の mark）を印字する柱は誤って組まれる。そこで毎回、今 exact な帯が描かれているページを一つ対照として一緒に組み、その二つの帯が exact な PDF と同じに塗られている（字はその outline と位置、罫や絵はその枠で、1 bp 以内）ときだけ使う。違えばその root では二度と組まない（帯は今までどおり隠れる）。頭から脚まで下ろした線、ページの枠、背景のように帯をまたぐ絵があれば、二つの帯は一緒にしか描かない（従来どおりの保守的な規則）。帯を描かない枠は、entry を描けるなら、文字と罫だけの枠は runs を描き、図を含む枠は何も描かない。脚が帯でも entry でもなければ仮の表示。ページ全体が一つの chunk のページには仮の folio を描かない。以前は頭と脚を一緒に決めていたため、柱の mark だけを変える編集で、正しいままの 1 枚目の「Sheet 1」の脚が job を待つ間は裸の 1 に、job が届いたあとは何も無しになった（audit/scratch r10 restore）。

**柱と脚が読む本文の状態。** 常駐 TeX は明示改ページの境界とブロック末尾で、正本組版は実際に出力した用紙ごとに、起動時から変化した定義、条件分岐、レジスター、色・フォントの指紋を記録する（`furniture-state.lua`、`daemon.lua`）。ページ配置側ではその記録と本文のブロックを照合し、ページの spec に載せる（`page-metadata.js`）。job は記録と一致する値を使い、マクロの再定義は TeX 上でトークン列の一致を確認できた場合に限る。まだ組版していない区間や、状態を確認できない分離組版の先では、依存する枠を保留する。文字の runs、別ソースの帯の再利用、帯の再描画のいずれも、各枠が読んだ値を確認する。帯の再描画では、対照ページの描画も正本と照合する。

**柱の材料の周辺。** preamble が有効にしたページ style は、ソースの `\pagestyle` を探すだけでなく、driver が preamble の前で `\pagestyle` を包み、`\begin{document}` で TeX が有効にしている名前を GEO の `pagestyle` として読む（KOMA の `\currentpagestyle` があればそれ。scrlayer-scrpage は package の終わりで `\pagestyle{scrheadings}` する）。本文が `\leftmark`・`\rightmark` を定義し直した文書（またはその定義が読むものを定義し直した文書）でも、柱の job は v0.1.32（ca21f57）と同じく、どのページの `\leftmark`・`\rightmark` もページの mark で組む。二つを watch に加えることも、記録された定義を再生することも、差し控えることもしない。定義し直したページの柱は、正規版の紙面が出るまでページの mark で出る（既知の限界）。再生する規則は 4 回の監査で毎回 ca21f57 より悪い場合が見つかったのでやめた（ソースの字面で定義を探すと verbatim の中の定義で柱が消え、状態の定義を再生すると、定義が読む `\thepage` を job が自分の folio で上書きして「Supplement 2」（正しくは「Supplement S1」）を出し、`\regionÉté` を `\region` と読んで「Survey Upper」と柱の半分を出し、エラーで差し控えると ca21f57 が出していた柱を消した：Astra 監査 1〜4）。root が回した watch の baseline（`tdom-hf-base-<version>`）は、新しい版を採用するときに、同じ root の一つ前より古いものと、別の root のものを消す。root を組み直すと `driver.toc` を消すので、読んだ目次の記録（`tocHash`）も消す（残っていると、新しい tree の最初のページ割りが「変わらない」と判断して目次を書かず、仮の目次が空になった）。

**F5：帯の有無は PDF から。** 本文の event（`\pagestyle`、`\fancyhead`、`\floatpagestyle` など）の印は、段落の中で出されると行の中に残り、どのページにも届かなかった。今は `\mark` と同じく `\vadjust` で行の後へ出す（`daemon.lua` の `tdom_event`）。結びつけた generation の job が、style が `empty` でないページ、または float ページについて、頭も脚も空の entry を返したら、そのページの canonical の SVG の頭と脚の帯にインクがあるかを見る（`svgInkRows`：`<defs>` を除いた path・glyph・image の縦の範囲）。あればそのページにも帯を切り（`pdfInk`）、(i) で描く。無ければ切らない（`\floatpagestyle{empty}` の float ページは空のまま）。本文の `\floatpagestyle` は `\fancyhead` と同じく shim が event にし（`tex-templates.js`）、job が再生する（audit/scratch r9 float-fixture/body.tex：3 枚目の TOPFIG）。

**F6：対応を確かめてから別のソースに使う。** 結びつけたあと、更新の合間に、各ページについて resident の配置と generation の PDF が同じ紙面を持つかを確かめる。まず SyncTeX で（`probePoints`・`probesCorrespond`）：配置がページの最初の block と最後の block を置いている所（その block の、高さのある行の縦の中央、本文の幅の中央）で、PDF のそのページに、そこで組んだソースの行を尋ね（`synctex edit`）、その行がその block の行（次の block の行の前まで：TeX は段落を、次に読んだ空行やコマンドの行の名で閉じる）であることを確かめる。SyncTeX は点を含む box の行を返すので、別の所で組まれて置かれた box（multicols のページの上の例題の枠）では別の block の行が返ることがある。そのときはその block 自身の行を SyncTeX で引き、このページでの一番上（最後の block は一番下）が配置の上端（下端）から 10 bp 以内なら、その block がそこにあるとする（1 行ずれたページはこれを超える）。段落一つずれたページでは、そこに前の block か次の block がある（audit/scratch r9 cold-follow：配置が 153 を置く所に PDF は 152 を持つ）。返った行のファイルは、その block を読んだ物理的な入力と完全なパスで比べる（シンボリックリンクを解決して。include はその読み取りのパスと名前、root は canonical が読む `canon.tex` と文書自身のファイル）。以前はファイル名だけで比べていたため、`unit2/chapter.tex` の行を `unit1/chapter.tex` の block の行として受け入れた（audit/scratch r10 check-capture）。package や library の行（TikZ が自分のマクロで描くもの）や、別の入力の行が返ったら何も分からない。冊子のページは大半が exact な絵（例題の枠、図）で runs が少なく、文字だけでは確かめられなかった（round 10 の最終の連鎖：講を足すと、その前の 26〜28 ページの柱と脚が消えた。c53846b は番号で残していた）。SyncTeX が答えないページは、文字で確かめる（`pageCorresponds`）：resident のページの最初の行と最後の行（NFKC、小文字、文字と数字だけ、12 文字以上になるまで最大 4 行）が canonical のページの文字列（pdftotext）にこの順で入っていて、その前に柱の文字数＋16 文字、その後に脚の文字数＋16 文字を超える文字が無いこと。これが合わなくても、文字と数字の数（順序を問わない。柱と脚の文字を足して）が 1 %（最低 4 字）以内で同じなら確かめられたとする（pdftotext は表を列ごとに読み、runs は行ごとに持つ：audit/scratch r9 repeat table）。段落一つが前のページから来たページはこの差を超える。どちらでも決まらないページ（尋ねる行も文字も無い：表紙）は、前後で一番近い決まったページ（または文書の端）がどちらも確かめられたときに確かめられたとする。確かめられないページは (i) だけ。配置が同じソースのまま変われば結びつけ直して確かめ直す。尋ねるのは、この generation の帯が別のソースで描かれうるページ（図を含み、c53846b の集合にあるページ）だけで、1 ページに 2 回（`synctex edit` の呼び出し。1 回ごとに SyncTeX のファイル全体を読む）、更新の合間に順に行う。同じ generation の同じ位置への問いは覚えておき、同じ配置で結びつけ直しても尋ね直さない。

**F7：ページ番号の代入。** 本文で実行した代入のイベントに、代入直前の TeX のページ番号を記録する（`tex-templates.js`、`daemon.lua`）。配置がその位置に与えるノンブルと一致し、直前にページ状態を読んだ履歴や未確認の条件分岐がなく、代入位置と値が確かな場合にだけ、決まった番号を spec に反映する。`\pagenumbering` は番号形式を切り替え、カウンターを 1 に戻す。本文で実行されなかった代入はイベントを出さない。位置や値が確かでない代入があれば、そのページ以降は `folioUnknownFrom` が文字の柱・脚と仮のノンブルを保留する。同じソースの PDF が届けば、その帯を使う。先行するページでは、確定しているノンブルを引き続き描く。

**F8：runs の印字を紙面と照合する。** 結びつけた generation ごとに一度、その配置の runs（header map。job は page spec だけから作るので、同じ配置なら別の revision の map でもよい）が各ページの柱と脚に印字する文字と、その generation の PDF から `pdftotext -bbox-layout` で読んだ帯の中の語を比べる（`canonical-arrival.js` `readPrint`、`provePrint`）。両方を行ごと（上から、行の中は左から）に並べ、NFKC のあと文字と数字だけを残して比べる。枠ごとの結果は三つある。同じ並びなら一致、runs が帯に無い文字を印字していれば不一致、判定できないものは不明（名前の無いグリフ、図を持つ枠、entry の無いページ、帯が runs の文字をすべて含みそれ以外の文字も持つ場合。余白の押印、はみ出した本文の行、複数行の柱で並びだけが違う場合がこれにあたる）。あるテンプレート（`pageSpecs` の `tpl`）のすべてのページで柱と脚の両方が一致したとき、そのテンプレートは証明済みになる（`startProved`）。結果は `engine.hfPrint` に持ち、作ったときと root・版面が同じ間だけ使う（`printReading`）。後から結びつけた generation の結果が前の結果を置き換える。`#noteSpecs` はこの結果を `pageSpecs` に渡し、証明済みのテンプレートの先頭のシートだけが `BODY_START` を左側の観測として使う。結果が変わると spec の `sig` が変わるので、header job が組み直す。runs が紙面と違う文字を印字する文書では先頭のシートは照合前と同じ扱いになる：本文が始まる前に設定したノンブル（`\AtBeginDocument` や preamble の `\setcounter{page}`。runs は「Sheet 1」、紙面は「Sheet iv」）、改ページをまたぐグループの中で再定義した柱のマクロ、柱が `\usebox` するだけの箱、`\jobname`、job が解決できない参照。帯の領域に本文の文字がはみ出したページは不明になり、そのテンプレートの先頭のシートは仮の folio になる。不一致だったページは、テンプレートが同じ間、その枠の runs を描かない（`printsOtherwise`。次のソースの runs も同じ文字を印字するため。観測のあるシートでも「Draft」「File driver」「Sheet 3」が打鍵のたびに描かれていた）。紙面の脚が仮の folio の文字を持たなかったページは、テンプレートと folio が同じ間、仮の folio を描かない（`folioOffPaper`。「Sheet iv」の下に「1」）。

**F8：打鍵が追い越した版の紙面。** 開いた直後に打ち始めた文書では、最初の canonical が打つ前の revision のものとして届く。その generation には何も結びつかず（F3）、次の canonical は打鍵が止まるまで始まらないので、打ち続ける間は照合する紙面が無かった（6 ページの文書で、打っている間どのシートにも柱が出ず、打ち終わって約 2 秒後に出た。tex64-internal #139 の題の場面）。そこで、最新の generation がいまの revision より前のものである間、いまの配置の runs をその紙面と照合する（`readEarlierPaper`）。条件は次のとおり。その generation がこの文書・この preamble・この root の revision のものであること（`engine.hfPaperAfter` より後。open と降格（`releaseFurniture`）、preamble の文字が変わった更新（`update-prepare.js`。root を再起動せず当てる変更も含む）、root の起動（`boot-root.js`）のたびに、その時点の revision を入れる）。project の入力がその compile の後に変わっていないこと（`inputEpoch`）。紙の大きさとページ数がいまの配置と同じであること。header map がいまの配置のものであること。その generation がどの配置にも結びついておらず、使える照合結果がまだ無いこと。generation ごとに一度だけ読む（`engine.hfEarlier`。読んでいる間は `hfPending`）。紙面が別のソースのものなので、一致だけを使う：一致しなかった枠は不明にし（その後に打った文字かもしれない）、不一致と folio の読みは記録しない。どのテンプレートも証明しなかった結果は残さない。残す直前にも同じ条件（文書、root、入力、結びつき、使える照合結果が無いこと）を確かめる。残した結果には `earlier` の印が付き、結びつけた generation の結果が届けば置き換わる。呼ぶのは、前の revision の generation が届いたとき、`#scheduleHeaders` が走るとき、header map が届いたとき。証明で `sig` が変わった後の header job は、root の最初の map と同じく打鍵の静けさを待たない（`engine-v3.js` `#firstFurnitureMap`：map がいまの配置のものでなく、配置を記録した照合結果が、map が最後にその配置のものだったとき（`hfMapPrint`。`#noteSpecs` と map の着地で記録する）と違う間）。待つと、150 ms おきに打ち続ける間は map が届かず、証明したシートに runs が出なかった。

**元に戻す操作。** 使っている generation（`engine.hfCanon`）の帯は、文書が今そのページを持つかどうかにかかわらず、その generation のすべてのページの分をメモリに持ち、次の generation の待ち行列がそれを置き換えるまで持つ（`pruneFurniture`）。42 → 1 → 42 ページの元に戻す操作で、26 ページと 40 ページは新しい SVG の読み取りを待たずに描かれる。ほかの generation の帯は、文書に無いページの分を捨てる。今のソースが結びつけた generation のソースと同じになり、それでも帯の無いページがあれば、その generation の PDF から切り直す（`recutCanonicalFurniture`）。

**入れ替えは一度に。** 新しい generation の帯は古い帯と一度に入れ替わる（両方の帯を同じ更新の間に、新しい版で）。F4 が描かない帯は切らず、公開もしない。

**切り出し（canonical の待ち行列）。** 結びつけた generation の、図を含むページ（と F5 で見るページ）の帯を、8 ページずつ、読者のページ、次に編集のページに近い順に、更新と更新の間に公開する（ページ数の上限は無い）。待ち行列を作るのは、着地では最新の generation だけ、map の着地のときも最新の generation、元に戻す操作では同じソースの generation。ページの境目ごとに Build lease を待つ。変換に失敗したページは 1 s 後に、generation ごとに 3 回まで試す。再試行の起こしは一つで、新しい generation の待ち行列が引き継ぐ。

**縦書き。** 縦書きかどうかは engine が一か所で決める（`update-prepare.js` の `tateExact`：本文の `\tate` や縦書きのクラス、または boot のときに LuaTeX-ja が報告する組方向。`daemon.lua` の `writingDirection`）。縦書きの文書は exact なページとして表示し（`previewPolicy` が `shipping-exact`）、帯は結びつけない（横書きの版面で切る帯には本文が入る）。preamble の文字列を別に調べることはしない：使わないマクロの中の `\tate` で横書きの文書の図を含む柱が 4 つとも消えた（audit/scratch r10 unused）。

**既知の限界。** 常駐組版で観測できない自然改ページや分離組版では、同じソースの正本を待つ場合がある。F6 の文字による照合では、同じ文言のページが一つずれた配置を区別できない。

| 段階 | 決めること・すること | 無効になる・やり直すとき | 残るもの |
|---|---|---|---|
| ページの状態を決める | `pageSpecs` と、その `sig` と revision（`engine.currentSpecs`、ページ配列・block 配列ごとに一つ） | ページ配列か block 配列が替わったとき、F8 の結果（`engine.hfPrint`）が替わったとき | open、opaque への降格、close で捨てる（`releaseFurniture`） |
| job を出す | map が今の配置・root のものでなければ job を一つ。走っている間に変われば、届いたあとにもう一度。打鍵の静かな間を待ち、Build が lease を持つ間は待つ（譲る） | open は `hfQueued` を立てるだけ | 作業ディレクトリ `hf-render/<番号>` は次の job が始まるときに前のものを消す |
| job を公開する | root・preamble が同じで、job がまだ所有者のときだけ、更新と更新の間に map を置き換え、`hfIdentity`・`hfSpecs`・`hfSens` を記録し、その job の generation に指紋を一度だけ入れ、再ページ割りする | 別の root・preamble の返事、所有者でない job の返事は捨てる。失敗はその配置を pending でなくする | map は次の着地まで |
| canonical を結びつけ、切る | F3 の記録を着地のとき（または配置が一致したとき）に。F6 の照合を更新の合間に。帯は記録を持ち、両方の帯を一度に公開する | 新しい generation が待ち行列を置き換える。同じソースで配置が変われば結びつけ直す | 結びつけは最近の四つの generation まで。失敗は 1 s 後、3 回まで |
| 画素を選ぶ | F4（帯と entry）。表示は v0.1.32 の見え方 | — | — |
| 作り直し・転送・退役 | display list は `furnitureSig` が変わったページだけ作り直す。帯は chunk `__hf-<page>-<h/f>` で、command の `cv` が版 | ページ数が減っても、使っている generation の帯は持つ。ほかの generation の帯は無いページの分を捨てる | 帯は、次の generation が切り直すか置き換えるまで（隠れても捨てない） |

### 途中の紙面の柱とタブ（長い本の章）

長い本の章は、開いてから、または移ってからの数十秒、canonical のページを持たない。クラスが shipout で描くもの（小口のタブ、柱の罫、ノンブルの飾り）は canonical のページにしか無いので、その間は最後の Build の同じ番号のシートから借りる（`web/app.js` の `showBuildFrame`）。

- 本文より上と下の帯は借りる。例外は 2 つ。canonical の帯がある slot は借りない。ページが自分の柱・脚を知っていて（`hfUnknown` でない）、そこに Build のシートに無い語があり、元が変わったかもしれない（display list の `hfSince` が Build を置いた後か、章が Build の後に保存されている `stale`）slot も借りない。`stale` は打った直後の自動保存で必ず立つので、それだけのときは、自分の柱が空でも借りる（クラスが shipout で描く柱は engine には空に見える）。元が変わって空になったとき（`hfSince`）は借りない。Build の本文が帯へはみ出した所は切り抜く（`/outer/sides` の `over`）。
- 番号の違うシートからは何も借りない。root に表題や目次があって章の前にページが入ると、n ページ目は Build の n 枚目ではない。シートに刷られた番号は `/outer/sides` の `offset`（番号 − 紙の中の位置。過半のシートで同じ値のときだけ）で分かり、ページが自分の柱・脚に刷る番号（header job が答えた後のもの）と比べる。engine の `page.folio` は使えない。章だけを組むと 1 から数えるので、印刷される番号とはいつも違う。
- 開いている最中と紙が替わる途中は `/outer/sides` が答えられないので、答えが来るまで聞き直す。
- `hfSince` は、総ページ数だけが変わったときは、柱か脚が LastPage を印字するページでだけ動く。印字するかは header job が答えて初めて分かるので、答えが来たときに読み直す（`#furnitureSince`）。
- 本文の左右は、章のほかの同じ偶奇のシートにも同じ場所に同じ語があるシートだけで借りる（`GET /outer/sides`、`early-block.js` の `aroundText`）。傍注は打鍵で動くので借りない。
- 借りた絵が届くまで、ページ自身のノンブルは消さない。canonical のページが出たら全部外す。

## 10.7b 長い本の章の canonical を早める（compile ahead）

章の打鍵は、root も preamble が読むものも変えない。一方、本の preamble は章の本文と同じくらいかかる（435 ページの本で 10 s と 16 s）。長い本の 1 章を Live にしている間だけ（`canonical.js` の `#oneChapter()`）、次の canonical の lualatex を、組む文が決まる前に始める。実装は `engine/checkpoint/compile-ahead.js` と `compile-gate.lua`。

- **止まる場所**: `begindocument/before` のフックで `TDOMGATE` を書き、stdin の `go` を待つ。aux、本文、本文が読むファイルは、どれもその後で開かれる。engine が先に無くなれば stdin が閉じて終わる。フックの無い古い形式では止まらず、普通の compile と同じに終わる。
- **数**: 先に始めるのは次の 1 回そのもので、余分な 1 本ではない。始めるのは、1 pass 目の本文を組み始めた時（下）か、前の compile が着地した直後。無ければタイマーの時刻から preamble の時間だけ前。使われなければ終わらせる（待ち始める時点で空いているメモリが 2 GB なら 60 秒、空きに比例して 20〜240 秒。空きが読めなければ 20 秒。`aheadKeepMs`）。元の文へ戻した編集でも終わらせない。
- **2 pass 目の preamble**（`#secondBeside`）: ラベルやページが動く編集は 2 pass かかり、2 pass 目も preamble から始まる。1 pass 目が本文を組んでいる間に、2 本目が preamble を読んでおく（435 ページの本の 20 ページの章で 24 s → 18 s）。2 本目を始めるのは、1 本目が preamble を読み終えた時点で持っているメモリが、その時点で空いているメモリに収まるときだけである（`compile-ahead.js` の `spare`。空きは `available-memory.js` の読み方で、休んでいるプログラムを圧縮すれば空く分は数えない。読めなければ始めない）。1 pass で済めば、その 2 本目が次の編集の分になる。ただし数ページの章では、2 本目が preamble を読み終える前に 1 pass 目が終わる。2 pass 目が要らないと分かった時に 2 本目がまだファイルを開き終えていなければ、名前を戻せるまで待たず（待つと 10 秒遅れた）、2 本目をその場で止めて（`hold`）できた紙面を先に出し、出し終えたら続きを読ませる（`#releaseAhead`）。捨ててはいけない: 章を移ってすぐ打つと、移った時の文の compile のすぐ後に打った文の compile が続く。捨てて読み直した分だけ、3〜5 ページの章では 2 本並べないときより 2〜14 秒遅くなった。止めている間は、打鍵の pause や Build の lease が解けても動かさない（`#continue`）。canonical の lualatex が 2 本になるのはこの間だけで、preamble が抱えるメモリ（この本で 1.5 GB）が、その時点で空いているメモリに収まるときに限る。
- **2 本が同じ名前のファイルを書く**（`makeWay`）: preamble の間に開く `canon.log`・`.fls`・`.idx`・`.glo`・`.pdf`・`.synctex(busy)` は、1 本目が開いているものを `.pass` へ、1 本目が終わったら 2 本目のものを `.ahead` へ名前だけ移す（開いたファイルは名前が変わっても書ける）。SyncTeX だけは終わりに自分のファイルを名前で探して `canon.synctex.gz` に変えるので、そこで取り違えた分も戻す。preamble がほかのファイルも書く文書では、2 本目を並べない。
- **使う条件**（`#takeAhead`）: root の文が同じで、preamble が読んだファイル（recorder の一覧）が 1 つも変わっていないこと。違えば捨てて初めから組む。
- **文を待つ**: 開く途中に打たれた文がまだ engine に届いていないか、届いた編集を engine が組んでいる最中のとき（`textToCome`）は、15 秒まで止まったまま待つ。打つ前の版の紙面を 1 回分余計に組まないため。15 秒は、その文を待ち始めた時から数える（前の章にいる間に preamble を読み終えていることがある）。
- **最初の紙面を新しい文に譲る**: 開いて最初の compile でも、移った章の最初の compile でも、1 pass 目を終えた時か 2 本目が preamble を読み終えた時に新しい文が待っていれば、古い文の 2 pass 目は組まない（章ごとに 1 回だけ）。終えた pass の aux はその章のものとして残し、新しい文の compile はそこから始める。
- **章の aux**（`#keepWindowSeed`）: 章ごとに、最後の compile の aux 一式（`\include` の子の .aux も）を `aux-seeds/windows/` に残す（256 章まで、preamble の文が同じときだけ使う）。次にその章を開くか訪れたときは 1 pass で済む。`\include` の子の .aux は canon.aux が動かなくても変わるので、長い本の章では pass の収束の判定に子の中身も入れる。逆に、章の紙面に出ないものは判定に入れない: その回が開かなかった一覧（`\@writefile{toc}` など。recorder の一覧で分かる）と、しおり（`.out`）。見出しを足しただけの編集は 1 pass で済む。ラベルは使われていなくても判定に入れる。初めて見る章は 2 pass かかる。`remember picture` の位置のように、aux が無くても TeX が何も警告しないものがあるので、1 pass 目の紙面を先に見せることはしない。
- **章を移ったとき**（`noteWindow`）: 前の章の compile はそこで終わらせ、新しい章の preamble を読み始める。新しい章の最初の compile は、idle と cooldown を待たない（`#entersChapter`）。その compile の間に打たれた文も、開くときと同じで、その費用の cooldown（8 秒前後）を待たない（`openingCatchup`。章ごとに 1 回）。開くときの章の名前は `/open` の `book` が持つので、開いた後に同じ章を名乗る `/outer` が来ても、始めた compile は止めない。
- **切るとき**: `TDOM_CANON_AHEAD=0`。

## 10.8 page-context rescue

非同期 rescue の採択で後続の galley が変わった場合、その block の exact render も再予約する。旧 galley の描画が先に完了していても、修正された段落・数式・脚注の chunk を現在の galley 世代で作り直す。

`mdframed` や breakable `tcolorbox` のような block は、page 上の offset によって分割結果が変わることがある。

現行実装は foreground で長い re-rescue chain を走らせない。`#queueMovedOffsets()` が offset 差分を見て rescue queue に積み、exact pipeline が async に fixed point へ近づける。表示中は stale galley/chunk と canonical overlay が残る。

rescue pump は一度に一件だけ処理する。編集・caret の対象ページの rescue は quiet gate を通らず、foreground 完了と caret focus の更新で待機を即座に解除する（`rescue-scheduling.js`）。起床後に対象 id と最新の cache key を読み直し、待機中の編集や別 block の cold resume があれば再び譲る。backlog は従来の800ms（有効な shipping baseline があれば shipping 優先窓）を保持する。200ms の poll は通知のない状態変更のための上限であり、編集完了後に必ず払う待ち時間ではない。

打っている block の isolated compile は、その block の先行表示の便として走る（`engine-v3.js` の `#asyncRescueOne` が `#startColdRescueCompile(block, idx, true)` で始める。打鍵で変わった block で、前の galley があり、cache に結果が無いとき）。pump の compile は 1 回に TeX がその block を組む時間だけかかり（48 行の tabularray の表で 1.3 s）、その間に次の打鍵が来ると、届いた結果は鍵が違うので採られず、打鍵が続く限り紙面に何も出なかった。便として走らせると、追い越された結果も届いた時点で紙面に出し（`#adoptLateColdPreview`）、その間に打たれたテキストの compile をすぐ続ける（`#followColdRescuePreview`。環境の名前で rescue になる block に加えて、分割を保っている表 `contextRescue` も対象）。compile したテキストがまだ今のテキストなら、pump がこれまでどおり自分で採る。isolated compile は直列のままで、同時に走るのは 1 本である（tex64-internal #148）。この便の compile と、rescue になる block の cold preview の compile（`#coldRescuePreview`）は読者が待っているので、fork した子は foreground JOB と同じ優先度で走る（`ISO` 命令の `F`、docs/03 §3.2）。

cold resume に譲るかどうかは `coldResumeAhead()` の一つの規則で決め、pump の待機と adopt walk の中断の両方がこれを読む。resume がこの block だけのために残っている場合（multicols 内の cold keystroke など）は譲らない（tex64-internal #94）。以前は walk だけが cold chain 全般に譲っていたため、結果が cache 済みの focus rescue が「walk 開始→即中断→再投入」を microtask の中だけで繰り返し、cold resume の idle gate（timer）が永久に来なかった（#121: プリアンブル編集直後に rescued box へ入力すると engine が CPU 100% のまま Live が戻らない）。さらに pump は1件ごとに event loop を1周させ、待ち時間なしの再試行でも timer と socket の処理を止めない。回帰テストは `tests/rescue-cold-yield.test.js`（別プロセスで実行し、heartbeat が止まれば kill する）。

multicols の内側は段落や textbox ごとに分割せず、一つの layout block として実 output routine で組み直す。この rescue は resident RENDER の120ms gate、isolated **render** の3秒 gateとは別経路である。救済PDFが完了した後の SVG 変換は `iso-pages.js` の2レーンで処理し、全ページが揃ってから従来どおり galley/chunk を採択する。変換失敗時も実行中のもう一件を待ってから失敗を返すため、cold retry やディレクトリ削除と競合しない。ページ数によらず converter は最大2本、ISO組版は直列のままである。

real-output root は接続を通知する前に、その sibling 内の捨てる box で標準の `large`・`Large` の roman/sans/bold を準備する。ISO child が毎回見出し用フォントを初期化する費用を起動時へ移す。通常の resident checkpoint はこの準備を通らず、font attribute の識別子も従来どおりである。root の前文・寿命・保持数は変えず、本文の箱・counter・label・列幅を再利用する機構ではない。`TDOM_ISO_FONT_WARM=0` で停止できる。

ISO の `DONE` は `stop_run` で stdio を flush してから送る。`finish_pdffile` は font stream と EOF の生成より前なので完了通知には使わない。受信側の EOF 検査は残すが、正常終了では25msのreadiness pollを待たない。

複数ページの救済PDFは、`iso-page-cache.js` が `qpdf` のJSONからページごとの完全な描画入力を照合する。内容streamだけでなく、font本体、image、form、継承されたresources・用紙寸法・crop・rotationと、その間接参照先をSHA-256に含める。counter・label・列幅・fontの変更は、今回LuaLaTeXが生成したPDFの変化として判定する。任意のTeX状態から未変更を推測しない。未知のcatalog機能、循環・欠損参照、解析の上限超過、`qpdf`不在・失敗は全ページ変換へ戻る。再利用するのは同じページ番号のSVG bytesだけで、今回のPDF・編集座標・galleyと完成bundleの採択は従来どおり更新する。

cache はengineごとに最大8MiB・64ページで、終了時に解放する。`TDOM_ISO_PAGE_CACHE=0` は無効化、`TDOM_ISO_PAGE_CACHE_VERIFY=1` はcache hitも再変換し、全SVG bytesの一致を検査する。`tools/bench-rescue-latency.mjs` は変換数・cache hit/miss・DONE時のEOFを記録し、`--import ./tools/profile-iso.mjs` は計測専用の環境・font・shipout別wall/CPU/heap標本を残す。

## 10.9 壊れた TeX の凍結と決定性の境界

chain と isolated rescue の両方に失敗する block（実 LuaLaTeX 自身が emergency stop するソース — 例: tikz node 内の壊れた色名が pgf 内部でカスケードして子プロセスを殺す）は `#brokenBlockGalley()` で凍結する。未閉鎖の条件文のような軽い破壊は daemon が job 境界で回復するので、ここには来ない。凍結は二形態ある。

- 直前まで正常だった block: 最後の正常 galley と**その exit state をそのまま**保持する。pixel も下流の番号も編集前から一切動かない（打鍵中の番号 churn と全文書 settle を防ぐ）。
- 履歴のない block（fresh boot が壊れたソースを読んだ場合）: 空 galley で凍結し、exit は entry の素通し。

galley 有りの block は stale-first 経路で async rescue に回り、その isolated compile が失敗している間も凍結として扱う。凍結の判定は `frozenBlockIds()` — hard freeze（`#brokenBlockGalley` が galley に付ける `tdomFrozen`）に加え、「現在の rescue key が isoFailCache にヒットする block」を**導出**する。async 側を粘着フラグにしないのは巻き添えのため: 壊れたウィンドウ中の bogus な page offset で正常テキストの分割系 block の compile が失敗しても、offset が正気に戻れば rescue key も戻り自動的に非凍結へ復帰する（テキスト起因の凍結は key がテキストを含むので、テキストが直るまで凍結のまま）。async rescue の superseded 判定（queue 時と pump 時の rescue key 不一致）は捨てずに現在 key で再 queue する — stale-first 採択が block を rescued に反転させた直後は pageOffset の実体化で key が必ずズレるためで、捨てると exact 化が永遠に来ない。

stale-first の複製が保つ絵が今のテキストより前のテキストのもの（galley の `tdomPaintSourceHash` が block の hash と違う）で、その async rescue が split を room に合わせられず拒まれたとき（`iso-result.js`。壊れたテキストと違い、LuaLaTeX の紙面はある）は、絵の chunk を galley のものでないことにし（`rescue-block.js` `outdateFailedPictures`。`forGalley` を替え、版は同じ）、その行を stale として描く。そのページは正確な紙面を待つ（multicols の `figure*` の caption を直したとき、前の caption の絵が今のものとして残った。#147）。テキストが同じ絵（room だけが動いた）と、壊れたテキストの凍結が保つ最後の正常な絵はそのまま描く。

この二形態は**意図的に一致しない**。壊れたソースには LuaLaTeX 自身が PDF を出さないので収束すべき真値が存在せず、「incremental == fresh boot」の等式は compile 可能なソースにのみ適用される。referee（`tools/fuzz.mjs`）は `tdomFrozen` を見てそのバーストの等式判定をスキップし、バーストを逆編集で復元して治癒経路を検証する。凍結は該当 block のテキストが変わる編集で自然に解け、直後の収束で編集前と同一の署名に戻る（`tests/hot-path.test.js` の凍結 2 テストが固定化）。失敗した isolated compile は rescue key で negative cache され、chain pass が凍結 block を跨ぐたびに同じ失敗 compile を払い直さない。

isolated compile の dormant absorb には暴走上限（fires > 50）があり、上限に達すると材料が破棄される。破棄が起きた run は**成功として採択しない**（`state.json` の `discarded` を見て失敗扱い）。silently 空/欠損の galley を真実として採択すると、その galley 自身が作るページネーションの不動点に嵌って自己修復しなくなる（stress seed-21 burst 2 で発見 — 旧実装ではプレビューから box が消えていた）。失敗にすれば stale-first が直前の正常 pixel を保持し、入力が正気に戻れば rescue key も戻って isoCache の正常結果が再採択される。page-context strut も `\textheight` 内にクランプする。

暴走の主因だった構造的ギャップは splitMode で解消済みである: **分割系 env（mdframed / framed / shaded / longtable / multicols / breakable tcolorbox とプリアンブル定義の breakable 名）の分割は本物の output routine の中でしか走らない**ため、これらの block の isolated compile は `\includepdf` と同じく実 routine を残す。ページが満ちるたびに実ページが ship され、per-page chunk になる（先頭ページは entry strut の下でクロップし、pagebuilder が block の on-page offset に部分 box として置く。ページの先頭から始まる block（entry offset 0。`\printindex` を除く）は strut を支える空の box を置かずに組み、見出しや箱の前の glue を印刷と同じくページの先頭で TeX に捨てさせる（空の box の後ろでは残り、`\clearpage` の後の見出しが 35pt 下がって、block の各ページがその分早く割れていた。#148）。ページの先頭として組むのは、pagination がその block を先頭に置いたとき（`rescue-offsets.js` が `block.pageTop` を立てる）だけで、まだ置かれていない block（open の最初の walk）は空の box つきで組む。ページの先頭として組んだ galley と、ほかの素材の下で組んだ galley は互いの代わりにならないので、block が両者の間を動いたら、offset の近道（ページに収まる block の再利用）を使わずに組み直す（Astra 第 14 回：open で先頭として測った短い longtable を 34bp 下で使い回し、後ろの本文が 15bp 上に出ていた）。tabularray の長い表は、ページの先頭でも空の box つきで組む（ページの先頭では tabularray が空の box と `\topskip` を戻す kern を置き、その空の box で切った picture から caption が上に出て切れた）。中間ページは全 textheight。full フラグは付けない — 通常の文書ページなので preview の page furniture がそのまま乗る）。枠が次のページから始まり、先頭ページに block の箱が何も無いときは、そのページは break だけになる。ただし block がそのページに残した glue・kern（枠の before skip。real routine の `pre_output_filter` で読む `tdom_iso_lead`、`state.json` の `lead`）は break の前に置く。印刷ではこの glue がそのページの本文と `[b]` の図の間に入る（#147）。最終の部分ページは routine が発火しないので page_head に残り、通常の remainder 収穫が正確な寸法で拾う。**分割が不要な box は routine が一度も発火せず、absorb 経路と byte 同一の galley になる** — 恒常 frozen だった stress 文書の 9 block（＋multicols/longtable の 1 block）はこれで exact 化され、boot 時の frozen は 0 になった。referee（fuzz）は依然、壊れた TeX の新規凍結のみ skip+revert し、discard class（残existすれば）は比較自体に判定させる。

**分割した block の最初の切れ目が、TeX の選んだものであるとき**（強制の改ページでも、箱が自分で切ったのでもない。harvest の `nat`: penalty、goal までの余り、伸び・縮み）は、そのページの block より前にある切れ目と cost を比べる（`pagebuilder.js` の `#lostBreak`、tex.web §1005–1007）。isolated compile は block の上を空きで埋めて組むので、見出しの前の `\needspace`（penalty -100）のような、上の本文にあるもっと安い切れ目を知らない。そちらが安ければページはそこで終わり、block は見出しごと次のページへ行く。block は移った先の位置で組み直す（`rescue-offsets.js` の `landingOf`）。与えられた位置を先に記録する規則（同じ block に 2 つの安定状態を作らない）は変わらない。前のページで与えられた位置は、途中のページから始めた run でも引き継ぐ。

isolated compile の行の間の penalty（widow・club、`\nopagebreak`）も harvest が item として残す。落としていたときは、page builder が block の中のどこでも同じ cost で切れると見た。

## 10.10 render、shipping、canonical

**引数に `\end` を取られて開いたままの環境（#131）。** `\include` を `\end{figure}` の前の行に打ちかけると `\end` が引数になり、TeX はエラーを出さずに図の箱を開いたまま、後ろの block を全部その箱へ組む。LuaLaTeX が受け付けた版は ca21f57 と同じく TeX の組んだとおりに出す（マクロがわざと開く箱と区別できない）。そうした block を保留して前の版を出し続ける仕組み（`open-ends.js`、daemon の `\end` の計数と終わりの group の深さ、`block.lastNative`）は、保留を解いた後の block に定義の変更が届かない、開いている最中の undo で保留が残るといった問題が監査で残ったので外した（Astra 監査 2〜7）。

その先の文字（`\includeg` …）はエラーになり、失敗した block は最後に受け付けた版、つまり `\include` の版を持ち続ける。その exit state は打鍵ごとに変わらないので、後ろの block はコマンドと引数を打ち終えるまで（数秒）組み直されなかった。これを `name-run.js` が扱う。daemon は JOB の始まりと終わりの group の深さの差（`tdomGroupDelta`）と、差が正で、始まりと違う環境が終わりで current のときその名前（`\@currenvir`、`tdomOpenEnv`）を返す。`typeset-dispatch.js` は受け付けた版に `tdomSourceText` を付けて `noteAcceptedVersion()` に渡す。覚えるのは次をすべて満たす版だけ：その block の編集で受け付けられた（walk が編集なしに組み直した block は覚えない。Astra 第 15 回 指摘 3）、差 0 の版の次に来た、2 つのテキストが 1 か所の control word（`\` と英字の並び、または無し。同じテキストは含まない）だけ違う、その名前のすぐ後（空白と改行 1 つまで）に `\end{E}` があり、E が `tdomOpenEnv`（名前がその環境の閉じを引数に取った）。group をわざと開くコマンド（`\answerline` を縮めた `\answer`、Astra 第 15 回 指摘 2）は環境を開いたままにしないので覚えない。そのとき差 0 の版とその時点の chunk を `engine.groupBase` に覚える（1 block だけ。その block で別の版が受け付けられるか、別の block の編集が受け付けられたら忘れる。同じ名前の別の版が同じ条件で受け付けられたときだけ持ち続ける）。block が失敗したとき（`#brokenBlockGalley()`、deferred・frozen とも）、持っている版がその差が正の版か差 0 の版（かその写し）で、いまのテキストが覚えた版と同じ場所の 1 か所の control word だけ違い、受け付けたテキストそのものではないなら、`#heldBeforeName()` が覚えた版のテキストを block の入力の checkpoint から JOB として組み直す（`@base`。body は native の JOB と同じ作り方で、refs は覚えた版の galley から。`job-body.js` の `override.text`）。その JOB がエラーなく、group を閉じ、覚えた版と同じ箱・exit state・label・ref・toc line を返したときだけ、覚えた版の写しを持ち、`restoreBaseChunks()` がその版の chunk を戻す。後ろの block はその JOB の checkpoint、つまり TeX がその版で作った状態（`\gdef` したマクロを含む）から walk で組み直される。以前（1ddf609）は覚えた版の counter と label だけを `@state` で流していたので、block が `\gdef` で記録したもの（Astra 第 15 回 指摘 1 の `\decision`）を後ろの block が失い、名前を消した後も残った。返らなければ、ほかの失敗した block と同じく最後の版を持つ（`brokenBlockGalley()`）。受け付けた版はどれも置き換えず、次に受け付けられた版で失敗は終わる。

組み直すのは失敗が続く間に 1 回だけ。その JOB が block の後ろに残した checkpoint を `groupBase.replay` に覚え、次の文字の JOB がその境界の checkpoint を差し替えるとき（`peer-message.js` の CKPT）は終わらせずに脇へ置く（parked）。その文字も失敗し、同じ入力の checkpoint から同じ JOB（body と柱の watch が同じ）で組み直すことになるなら、組み直さずにそれを境界へ戻す（`reuseReplay()`）。字句的に閉じていないテキストで JOB が走らなかったときは、その checkpoint がまだ境界にあるのでそのまま使う。入力か JOB が違う、chain がその checkpoint を終わらせた、名前ではない失敗になった、覚えた版を忘れた、のどれかなら、脇へ置いた checkpoint を終わらせる（`dropReplay()`。文書を開くと `forgetVersion()`）。覚えた版を受け付けたときの native JOB の時間（`galley.tdomJobMs`。GC と柱の記録の時間を除く）が `NAME_REPLAY_MS`（16 ms）を超える版は覚えない（Astra 第 20 回 指摘 2：72 点を描く TikZ のマクロを、名前の文字ごとに描き直していた）。その block はほかの失敗した block と同じく最後の版を持つ。

覚えた版を持っていた block が自分の版を受け付けたとき（`releasesHeld()`：前の galley に `tdomNameReplayed` があり、新しい galley に無い）、後ろの block は覚えた版の状態で組まれている。新しい版の状態は exit state が見ないところ（`\gdef` したマクロ、`\global` の条件）で覚えた版と違いうるので、foreground walk はその block の galley と exit state が覚えた版と同じでも、そこでは止まらず次の block を組み、その先は普通の収束の判定で止まる。止まった先の block は rebuild に渡す（verdict は `leak`。定義の編集と同じ）。Astra 第 20 回 指摘 1：`\includeplot` の `plot` を消して `photo` と打ち直すと、`\includephoto` を受け付けた後も `Requested attachment: Hourly plot` が残った（箱と exit state が覚えた版と同じなので walk がその block で止まっていた）。

覚えた版を持っている block が、それ以外の形で持つのをやめたときも同じに扱う。失敗の種類が変わって普通の失敗の経路で galley の写しを持つとき、その写し（`keptGalley()`）は `tdomNameReplayed` を持たない（後ろの checkpoint は `@state` の JOB が作り、覚えた版の状態を運ばない）ので `releasesHeld()` に当たる。chain の settle でもそこで収束しない（`work.heldReleased`）。覚えた版を持っている block が、同じ 2 つの境界の間の同じ block でなくなったとき（消した、前か後ろの block とつながった、2 つに割れた、別の場所へ動いた、まわりごと貼り替えた）は、`diffBlocks()` の直後、checkpoint を付け替える前に `loseHeld()`（`update-prepare.js`）が見る（変わった範囲の block だけ。前後の変わらない block は 2 つの境界がそのまま写る）：id が新しい block に無い、または `boundaryMap` でその block の前の境界が新しい位置へ、後ろの境界がその次へ写らない。そのとき覚えた版を忘れ（脇へ置いた checkpoint も終わらせる）、その block の JOB が後ろに残した checkpoint を、chain が持っていても終わらせる。block を消すと、その前の境界（覚えた版を組む前の入力）と後ろの境界（覚えた版の状態）が新しい同じ境界へ写り、後ろのものが残ると、後ろの block が覚えた版の状態から組まれていた。walk はその block の前の境界から組み、そこから先では released と同じく収束で止まらずに `leak` で rebuild に渡す（`engine.nameLostFrom`。walk がその境界まで来なかったときは次の更新に持ち越す）。root を組み直したときも覚えた版を忘れる。Astra 第 23 回：`\includeplot` を `\includep` まで打ち直して覚えた版を持たせ、`center` の block ごと消すと、footer を直して正規版を組んだ後も `Requested attachment: Hourly plot` が残った（ca21f57 と LuaLaTeX は None）。

対象外：`\include` を打った 1 打鍵（受け付けた版なので TeX のとおり出る。次の文字で戻る）。`\include ` のように名前の後の文字まで受け付けられた版（覚えた版を忘れる）。名前の途中の失敗が一度も walk に来ないうちに、名前の後の空白・`{`・`[` まで打ち進んで失敗した場合（打鍵がまとまって届いたとき）。isolated rescue（`rescue-block.js`）に回った失敗。差 0 の版の chunk がまだ描かれていなかった場合（その間は直前の完成した紙面を保持する）。名前の後に `\end{E}` が無い場合（コメントを挟む、環境の閉じをマクロで書く）と、block が別の環境の中で始まり同じ名前の環境を開いたままにした場合。組み直した版が覚えた版と同じにならなかった場合（label の値が動いたなど。最後の版を持つ）。覚えた版の JOB が `NAME_REPLAY_MS` を超える block（`\include` の版を持つ。ca21f57 と同じ）。名前が `\end` を取った後で、完成したコマンドが block の外まで読む場合は、resident では失敗が続き、名前を打つ前の版を持ち続ける（正規版はそのとおり組む）。覚えた版を持っていた block が版を受け付けたとき、または同じ block でなくなったとき、walk が止まった block より後ろで新しい版のマクロを印字する block は、rebuild が届くまで（打鍵が止まって 300 ms 後、打ち続けても 2 秒）覚えた版の状態で組まれたまま（ca21f57 では、後ろの block が `\include` の状態で組まれていたので、verify の予算の 8 block まではその打鍵で組み直された）。覚えた版と関係なく、`\gdef` するマクロを呼ぶ block を消したときに後ろの block がその状態から組まれたまま残るのは ca21f57 と同じ（消した block の後ろの境界の checkpoint が前の境界の位置に残り、walk はそこから組んで収束する）。打鍵の費用：最初に失敗した文字で覚えた版を 1 回組み直し、後ろの block を組み直す（ca21f57 では最後の `}` で組み直していたもの）。r15 の latency の文書（ca21f57 と交互に 4 回、中央値）で `g` は 20.5 ms（ca21f57 は 6.1 ms）、最後の `}` は 17.8 ms（25.9 ms）。続く文字では組み直さない。`g` を同じにするには組み直しを打鍵の後（chain pass）へ回すしかなく、その間は `\include` の紙面が残るので、しない。

`sourceClosure()` は `\loop\if...\repeat` の条件終端を認識する。字句的に閉じていないソースは `closure-deferred` として resident のブロック・紙面を保持するが、最新 `srcRev` の canonical を display cadence で必ず予約する。これには `external-include` も含む。字句解析ではマクロ定義と実行を完全に区別できないため、正否とエラーは LuaLaTeX が決める。保留中の旧ブロック範囲は直接編集へ渡さず、旧紙面を現在のソースとして検証・cropしない。canonical の `runningRev`・`scheduledRev`・`fallbackReason` で予約と実行の対象を確認できる。エラー終了時の部分PDFは採用せず、最後に成功したPDFと世代を保持する。

hot path の最後に `#shipUpdate(source)`、`canonical.schedule(source, srcRev)`、`#scheduleBackground(fgStop, dirtyBlocks, options)` が呼ばれる。

`#scheduleBackground()` は chain と resident render を予約する。

- pending chain があれば idle または伝播の待機期限後に chain pass を走らせる。
- 編集した source block と同じページの exact block は、foreground walk の前に input/capture 境界を最大8個保持する。walk 後にも未変更の exact neighbor を描画 queue に加える。boot で queue に入らなかった render hold と、描画済みの hold は通常の checkpoint 上限へ戻し、保持を再作成しない。
- dirty block 数が `TDOM_RENDER_HOT_MAX` 以下なら、needsRender な hot block を resident exact-render queue に積む。display math と native closure 済みの graphics（float/insert/eject を含まないもの）は foreground JOB の node list を post-block checkpoint に世代付きで保持し、queue 側は CAPTURE を先に試す。これにより block source の二重組版を避ける。保持 list が退役・世代不一致なら、pre-block checkpoint の従来 RENDER へ自動 fallback する。
- resident の PDF descriptor は boot で読み書き可能にし、各 JOB/CAPTURE/RENDER/ISO fork の直前に現在の bytes と位置を匿名ファイルへ複製する。子だけが複製先を継続し、出力時に専用 job directory へ移す。TikZ/hyperref が先に PDF object を作っていても cold compile は不要。装飾は過去画像を再利用せず、その編集で組版した node list を ship する。graphics の chunk identity には source hash も含め、寸法を変えない色・underlay 編集でも再描画する。エラーで凍結した galley は以前の paint identity を維持する。
- exact chunk の ship は、galley 抽出と同じく前ブロックの lastskip primer と最上位 topskip を除く。RENDER と isolated fallback も前ブロックの lastskip を復元してから組版するため、余白の max-merge と SVG の原点・高さが foreground JOB に一致する。
- 通常編集の foreground で変わった bounded hot 集合には現在の `srcRev` を付け、後着の cold queue より先に、最終編集から `TDOM_RENDER_QUIET_MS`（既定120ms）後に処理する。編集中の block だけでなく、同じ紙面の一括表示に必要な隣接 block も含める。boot/reboot・過去世代・deferred chain は、有効な shipping baseline がある場合の優先時間（既定900ms）を維持し、現世代 hot への後着 background enqueue は優先度を落とさない。
- 新しい編集は、前の edit/boot が残した resident render 子プロセスを preempt し、未着手 queue は保持する。preempt した render の block も queue に戻す（優先印なし）。現在の編集の cohort の render が走っている間、backlog の render は始めない。旧世代の優先印は失効し、同時実行数（既定2）と checkpoint の上限は変えない。render fork は foreground JOB と衝突しない固有 request id で追跡する。

display list は本文 glyph と行単位の exact chunk を別素材として保持する。stale chunk・未取得の exact 素材・透明な math run が残る場合、ビューアはその新しいページ群を公開せず、直前の完成した紙面を保持する。fresh chunk は exact 判定された連続行だけの window にし、安全な散文行や `\texttt` / `\textit` は glyph のまま使う。全素材・文字座標・ソース範囲が揃ってから、影響するページ群を取引ごとに同時に提示する（取引の範囲は docs/04 §4.5）。MathLiveによる別フォントの数式描画で補わない。

各 edit report と async patch は、その時点の font manifest を page patch と同時に送る。client は新しい `@font-face` を登録し、face の decode が完了するまでページ群の提示を待つ。画面外の準備中に該当 run が透明でも、表示中の完成ページは保持する。

`canonical.schedule()` は source/rev を保存して timer を張るだけで、full `lualatex` compile は edit response を待たせない。完成した provisional 面を提示できる structured モードでは、初回だけ `debounceMs`（既定2500ms）で baseline を取得し、以降は最終編集後の `idleMs`（既定は直近の全文組版時間の2倍。下限1.5秒、上限30秒。`TDOM_CANON_IDLE` で固定可能。長い本の章では組版時間の半分、下限1.5秒、上限5秒：前文は休止の間に読み、打鍵中は compile を止め、間隔は cooldown が抑えるので、2倍を待つ理由が無い）か、正本に未反映の最古の編集から `maxStaleMs`（`TDOM_CANON_MAX_STALE`、既定20s）の早い方で予約する。いずれもコスト比例 cooldown（factor 2、cap 600s。長い本の章では、aux を落ち着かせた pass を除いた最後の1 pass 分）を満たしてから開始する。20s は通常の打鍵ごとの再コンパイルを避けつつ、連続編集でも番号・参照・目次の更新機会を確保する間隔である。長い compile では cooldown が優先され、完了までには組版時間も加わる。初回 baseline の debounce にも同じ待機期限を掛ける。期限後の通常 authority compile は、新しい編集が来ても aux fixed point までの pass を打ち切らず、shipping の優先窓による停止も期限で解除する。実行中に届いた編集は、その最初の到着時刻を次の待機期限に引き継ぎ、次回 timer は完了時点の実測コストから cooldown を計算し直す。opaque モードでは `displayDebounceMs`（既定350ms）と display cooldown（factor 1、cap 60s）を使い、長文書の連続再組版を抑える。

欠けた数式・不一致のページ構成・編集位置の未証明などで新しい紙面を提示できない場合、client は `POST /canonical/display-demand` に現在の `documentEpoch`・`srcRev`・表示側の `demandId` を送る。その版の既存予約だけを display cadence へ早め、追加の組版は作らない。完成したresidentページ群を実際に提示できたら同IDの `fulfilled: true` を送り、全表示側の需要が解消した未開始予約だけを通常のauthority cadenceへ戻す。待機の起点は最終編集時刻を保つ。同版を再び保留した場合やiframeを再作成した場合は新IDで再取得でき、遅延したfulfilledは別表示側の需要を消さない。IDは128文字、現在の版の既出IDは最大64件とし、同IDの重複はtimerを延長・再有効化しない。開始済み・成功済み・失敗済みの組版を需要通知から追加・取消・再試行しない。需要は対象の完了・失敗・別版への更新・文書resetで終わり、後続の無関係な編集は通常のauthority cadenceに戻る。`canonical.info()` の `scheduledInMs` は予約までの残り時間、`compiling` は実組版中、`displayDemandRev` は需要対象の版を示す。`ensure()`（export 経路）は渡された snapshot だけを compile し、途中の打鍵を連続して追いかけない。

現在のforeground resident cohortが正確なchunkを生成中の場合だけ、需要で早めたtimerの開始を待たせる。queuedとactiveを同じ原文revisionで追跡し、activeはTeX完了後のPDF変換・cropまで含む。完了後は提示通知用に500msを確保し、待機全体はその原文予約から2000msまでとする。失敗・isolated fallback・対象cohortなしは待機しない。改ページ・ページ数不一致・編集位置の未証明・canonical-onlyの需要は `residentImpossible: true` で待機を外し、複数表示側のうち1つでもこの需要が残れば延期しない。入力先行・anchor返信待ち・読込失敗は一時状態として通常の上限付き待機を保つ。同じIDで許す変更は待機不可への昇格だけ。`ensure()`・`settle()`・opaque組版はこのtimer専用待機を通らない。

## 10.10b checkpoint 予算の硬い上限

structured page の差し替えには、その page の未変更部分も含む exact chunk が必要になる。foreground walk は source-dirty block の後で galley が収束しても、同じ既存 page の未準備 exact block までは続ける。編集した page 上なら、前方の未準備 block も再開位置に含める。前方でつながった隣の page の block へは戻らない（checkpoint が残っていれば render 用に保持し、無ければその page の warm に任せる）。ただし入力 checkpoint が editHold / renderHold または全境界を収める通常予算で保持される block は、既存の RENDER から準備できるため walk を延長しない。editHold は、この page 群の block を編集した block に近い順に pin する（文書順に取ると、つながった前の page が枠を使い切り、編集中の page 自身の box が checkpoint を失って章の先頭からの walk を待つ）。renderHold の枠はこの page 群を優先し、そこへ到達するためだけに再実行した無関係な prefix の描画で埋めない。保持数の上限は変えず、準備済み chunk がある page の通常の収束停止は維持する。

`maxCheckpoints`（既定は env、主サーバは 8）は通常の常駐 checkpoint 骨格の予算である。初回 canonical 後は実ページ数+1でも上限を掛け、小文書だけを root＋1ページあたり最大1本へ縮める。骨格を block 数の等間隔にすると、編集点との間に巨大な TikZ / user macro block が一つあるだけで、無関係な地の文の毎打鍵がその block を再実行する（実測: 160 回の複合 macro 展開を跨いだ日本語 1 文字が 4.4 秒）。そこで各 block の cold typeset 高水位時間を記録し、最も高価な block の入力・出力境界を優先して残し、余りを重み付き分位へ配る。これは `tikzpicture` や `tcolorbox` の名前を判定する局所対応ではなく、未知 package / macro にも同じ実測原理で働く。上記 fixture では同じ編集が fresh-open 直後でも 15ms になった。
末尾用の保存枠は、終端の `\par`・skip・改ページだけの block より前に置く。通常の保存間隔内に明示的な改ページがあればその直後を選び、最後の本文と未変更の見出しを同じ短い walk で用意する。このソース上の手掛かりは保存位置にのみ使い、組版する token は省略しない。選択順は root、高コスト block の入力・出力境界、末尾 anchor、残枠の重み付き分位である。予算内に全候補が収まらない場合は末尾の予測可能性を優先するため、予算値によらず分位境界や最後の高コスト block の出力境界が外れ、末尾以外の編集が追加 block を再実行する場合がある。

ただし骨格選択だけでは生存 checkpoint 数の上限にならない。`#retireOffGrid(idx)` は「その JOB が処理した 1 index」しか退役させないので、mid-document から resume する pass（rescue pump・settle・chain・backward-ref）は各停止点に orphan checkpoint を残し、誰も retire しないまま生存集合が creep する（実測: budget 8 指定でも 25 個生存、boot 時 55 個超で 16GB 機が窒息）。`#enforceCheckpointCap()` が「ckpt0 ＋実測コスト骨格 ＋ editHold ＋ renderHold だけ残し、他は DIE」で畳み直す。`#updateInner()` 末（boot/edit walk 後）・`#asyncRescueOne` 後・`#runChainPass` の finally で呼ぶ。各 checkpoint は累積 dormant page を保持する常駐 lualatex なので、これは実メモリの上限である。

`#shipUpdate()` は `TDOM_SHIP=1` のときだけ意味を持つ。現在の root source と、実際に展開した project input bytes の immutable snapshot を shipping chain に渡し、unit diff から resume できるかを判定する。child-only refresh は root が同一でも `unchanged` ではない。単一の既知 literal `\input` だけを最初の reader より前から replay し、未知・複数・`\include` の変更は新しい canonical seed を待って baseline を作り直す。snapshot を受理していない generation は新 `srcRev` に対応付けず、後着 wave も current revision/snapshot の一致を満たさなければ公開しない。実際の page ship と SVG 化は非同期で、`onShipPage` と SSE `ship` として着地する。 最初の組版結果と補助ファイルがそろった時点で、紙面の表示に使う最初のチェックポイントを準備する。準備中に単一の子ファイルを編集した場合も、組版済みの旧版を引き継いで読込元と差分を照合してから再実行する。

canonical anchor は root 内の plain text に加え、既に読まれた単一 child file の単一 plain-text 差分を扱う。child の公開 DOM span は引き続き `null` とし、編集前の include bytes から差分を算出して、物理 `readPath`、child-local block span、galley witness を非公開 snapshot に固定する。対象は root からの単一 literal `\input` とし、現在の read trace に到達した root/child ごとに字句上の reader 数と trace 数が一致しない場合は採用しない。同じ child が複数 block instance に所有される場合、`sourceParts` を持つ場合、別 input の変更が同居する場合も anchor を作らない。連続入力は最初の canonical snapshot を継承し、input epoch・source revision・canonical generation・PDF/SyncTeX hash のいずれかが変わった後着 proof は公開しない。

block 全体が safe-glyph・副作用なし・全 box が単一行 witness、という条件を満たさない block（見出し box、tcolorbox などの枠つき box、graphics、toc line・label を持つ block）でも、編集がその中の plain な 1 行に閉じていれば anchor できる。box ごとに witness を取り、単一の plain glyph 行でない box は不透明として扱う。編集前に、plain 行の glyph run だけを除いた block の frame（不透明 box の全内容、glue・penalty・marker、plain 行の box 寸法と flag、gfx・float・label・ref・toc line・event、backend profile）を固定し、編集後の frame が完全に一致すること、変わった行が plain 行だけでその fidelity flag が 0 であること、structural state が一致することを要求する。証明は plain 行すべての一意な canonical 対応で行い、不透明 box は照合しない（再描画しないため）。graphics を含む block は全行が exact chunk へ回り表示リストに glyph を出さないので、変わった行は source hit box の位置から、その行の run を表示リストと同じ規則で描く。

frame が「変わっていない」ことの根拠は次のとおり。(1) resident の収穫は box ごとに描画系 whatsit（pdf literal・color stack・matrix・save/restore・special・late_lua）の種類・mode・順序と文字列 payload を `fx` として記録する（LuaTeX 1.24 は TeX が作った pdf literal の token list の中身を Lua に出さないので、その中身は種類と順序でのみ区別する。読めない中身が編集で変わらないことは (6)(7) で示す）。(2) block 本文に通常文字に見える active character（babel shorthand や独自の `\catcode 13`）がある場合は対象外にする（`tdomActive`）。TeX の特殊文字は編集側で既に拒否しているので、残る編集は文字の組版だけで、macro を実行しない。(3) resident 以外で作った galley（rescue）は `fx` も `tdomActive` も持たないので対象外。(4) resident の収穫より後に描画を足す shipout filter と、組版中の node list を見る filter は、callback 名と description の組がすべて既知の集合（LuaTeX-ja・luaotfload・luacolor・lua-ul の underline が実際に登録する組だけ。名前の接頭辞では認めない）に入る場合だけ許す。照合する登録は、`GEO` の `paintCallbacks`（前文での登録）と、計画時点の全 block の galley の `paintLate`（GEO より後にその lineage で登録されたもの）を合わせたもの。resident は driver の最初の行（前文より前）で `luatexbase.add_to_callback` を包んですべての登録を記録する（どの package も包む前の関数を持てないので、同じ block の中で登録して外したものも残る）。block の終わりには registry も読み直す。後の block で登録された shipout filter も同じページに効くので、編集した block だけでなく全 block を見る。galley のない block がある場合、報告がない場合、未知の組がある場合は対象外。(5) luacolor は属性に置いた色を shipout 時に書き込むので、resident の run の色には出ない。黒以外の属性値を持つ glyph・rule を含む box を `ca` として記録し（黒の値は root で luacolor に既登録の黒の値を問い合わせて得る）、変わった行が `ca` を持つときは（plain block でも）anchor しない。(6) 編集より後にある編集していない macro は、編集で変わった TeX の状態（`\badness`、`\prevgraf`・`\prevdepth`、ページの累計、最後の node の値）を読んで、収穫では中身を読めない literal を作れる。resident は main vertical list への移し替え（build_page）のたびにこれらを標本化し、block の state trail（hash）として frame に含める。trail が一致すれば、編集した段落より後のコードは同じ状態から走っているので、中身を読めない literal まで出力が同じになる。(7) 段落の途中（水平モード）の状態は標本化しないので、変わった行を含む移し替え（その段落と、段落が動かした display・`\vadjust`・insert）には、収穫で読める描画しか許さない（`fx`・`ca`・float・insert を持つ項目がないこと）。各 top-level 項目がどの build_page で移されたかは、標本化の時に node に付けた属性から取る（`epochs`）。証明の出所について: SyncTeX は段落の行 box とその中の glue/kern に段落を閉じた行（次の環境の行など）を付けるため、SyncTeX の行番号では prose 行と枠内の行を区別できない。そこで内容で区別する。不透明 box の glyph 列が plain 行の glyph 列を含むときは anchor しない。frame が不透明 box を固定しているので、canonical 上の枠内の行が plain 行の文面と一致することはない。この比較は resident の run の文字列で行い、証明は canonical の ToUnicode 文字列で行うので、不透明 box の文字が native の font file で、remap・math・PUA・U+FFFD を含まない場合に限る。

末尾 glyph の descender だけで plain 行の `h`/`d`、galley の合計高、最終 trail が変わる場合は、上の exact frame と混ぜず、旧レイアウト上の非権威 `VisualCut` を別に判定する。`epochs` は全項目で同一、変更行は 1 本、他の plain 行・不透明項目・副作用・構造状態は同一でなければならない。resident は build_page 標本ごとの `trailMarks` も返し、変更行の contribution epoch より前の mark をすべて照合する。galley の合計高の差が変更行の `(h+d)` 差と一致しない場合も拒否する。変更 epoch 以後の現世代 suffix は正確だと主張せず、旧 canonical pixels をそのまま残す。

VisualCut patch は旧 canonical generation/revision を保持し、通常の行消去範囲 `baseMask` と深い glyph まで含む `mask` を併記する。現在行は旧行の水平 slot 内に収め、複数 mask は重ねない。client は既存 canonical raster の `mask - baseMask` に触れる全 pixel を上限付きで検査し、背景色以外が 1 pixel でもあれば公開しない。イベントは `canonical-visual-cut` として通常の `canonical-anchor` から分離し、この raster 検査を持たない旧 client は未知イベントとして無視する。source revision、input epoch、base generation/revision、表示中 image、700/850ms の proof/publish deadline は従来どおりである。

canonical の行の証明（plain・mixed 共通、同じ証明を使う canonical crop も同じ）は、witness の glyph ごとに文字・大きさ・位置に加えて塗り色を照合する。resident の収穫は color stack を hbox の中（`walk_h`）でしか追わないので、縦モードの push（段落の前や前の block の `\color`）は canonical の行を塗っても run の色に出ない。luacolor を使わない xcolor 文書では、赤い canonical の行を黒の run で描き直し得た。paint index は pdf.js の operator list から glyph ごとの fill color を記録する（pdf.js はどの色空間の fill も `setFillRGBColor` の hex 文字列で渡す。ページの初期値は黒、save/restore と form の終わりで戻す。pattern・透明などそれ以外の fill は不明として、どの witness とも一致させない）。witness は run の色（色のない run は表示リストと同じく黒）を glyph ごとに持つ。黒の表現は揃える: resident はどの色モデルの黒も `#000000` にし、pdf.js は DeviceCMYK の `0 0 0 1 k` を多項式で `#2c2e35` にするので、後者を `#000000` として扱う。すべての glyph で一致しない行は証明しない。

数式と本文が同じ行にある場合は、編集した本文の外側にあるすべての run と行の寸法が一致するかを `changedTextSpan` で照合する。句読点が数式に接していても、フォントに対応するグリフの輪郭があれば印字範囲を字幅と区別できる。追加した文字が余白にはみ出す場合は、塗り直す領域のうち新たに覆う部分が旧 PDF 上で背景色だけであることも確認する。文字の挿入や削除で同じ行の後ろの数式が動く場合は、最初に動いた数式から行末までの全要素で横方向の移動量が等しいかを調べる。文字だけのページに加えて、LuaTeX が水平な実線で分数線を印字したページも対象とする。各文字と添字の位置・色・大きさを照合し、塗り直す範囲内の実線が元の行の分数線と一本ずつ一致することを確かめる。切り取る四辺にインクがなければ、その部分を元の PDF から新しい位置に表示する。移動後の数式をクリックしたときは元の PDF 上の位置に戻して文字を特定し、現在のソースで同じ式を MathLive に開く。インライン数式の途中で改行するときは数式の開始状態を次の行に引き継ぎ、数式の直後から本文として記録する。 折り返しで前後の本文行も変わる場合は、段落の行数と各行の寸法を照合する。変更があった本文行と数式を含む行を一度に描き直す。 行数が変わり PDF の再組版が必要になったときは、その版をキューに入れてから経過した時間を入力待ち時間に含める。直前の組版コストに応じた実行間隔は維持する。

本文をクリックしたときは印字された語とソースを照合する。SyncTeX が段落末の空行を返した場合も、文書全体でソースと印字に一つずつしかない本文に限り、各語の位置と段落の順引き・逆引きが共有する組版上の箱から編集箇所を決める。編集中に表示した差分は新しい PDF の対象ページが表示されるまで維持する。

**累積 lineage（複数ブロック）。** anchor は base generation G に対する「G 以降の全編集の delta」を 1 つの patch で公開する。server の `terminalAnchorLineage` は G に対して編集されたブロックごとに entry（base witness、変わった行、証明済み page patch）を持ち、`ledger`（G が resident の exact compile だった時点の全ブロックの source hash・galleyHash・構造的 exit state）を保持する。別ブロック Y の編集は、(1) lineage が途切れていない（G 以降の全打鍵が anchor された）、(2) Y のブロックが ledger と一致する（G が組んだままである）、の両方が成り立つときだけ、その時点で捕捉した Y の resident witness を G の base witness として `planTerminalCanonicalAnchor` に渡せる（`joinedBase`）。証明は Y の行だけを行い、`resolveTerminalCanonicalAnchor` は他ブロックの証明済み page patch と結合して 1 つの patch（`blockIds`）にする。ブロック間で mask が重なる場合は fallback にする。raster 証明の種類が混在する場合は patch 全体を VisualCut として送り、exact-frame のページは `baseMask = mask`（追加リングなし）で client の raster 検査を通す。client は patch 適用時に全 delta を原子的に置き換えるので、複数ページの overlay を同時に持つ。lease と provisional 抑止は `blockIds` で判定する。covering canonical が着地すれば全 delta が退役する。

anchor を作らなかった編集でも lineage は捨てない（`canonicalAnchorLineageKept`）。証明はつねに base 世代の witness と現在の galley の比較なので、拒否された中間打鍵があっても次の plan は完全な差分を持つ。捨てるのは canonical が現行になった復元（`canonical-current`）、reboot、base 世代が変わったときだけ。client も同様に、intent の無い report で既存 overlay を消さず last-good として保持する（同じ block なら 1 打鍵遅れの証明済み表示、別 block なら overlay のページだけ凍結して他ページの provisional は通す）。以前はどちらも overlay を消して古い base ページを露出し、続く打鍵も次の canonical まで anchor が付かなかった。

anchor を作らなかった編集の report には `canonicalAnchorRefused` に理由を入れる（`canonical-behind`・`base-generation`・`ledger-mismatch`・`mixed-frame-changed`・`edited-contribution-paint`・`paint-callbacks`・`mixed-active-chars` など、capture と plan の各条件に 1 つずつ）。client はこの項目を使わない。条件は fail-closed で数が多く、1 つ外れると表示は canonical を待つだけなので、TeX Live の更新で callback の description が変わった場合などに原因を追う手がかりはこれしかない。証明（SyncTeX・paint index の照合と予算）での失敗は従来どおり `canonical-anchor` の patch の status に出る。

canonical anchor（plain・mixed 共通）の契約の前提（信頼境界）: 既知の callback 集合（上の (4)）の外にある Lua・package のコード、任意の `\directlua`、canonical だけが走らせる実際の `\output` と shipout hook は、既に組まれた node list を読んで、その内容に応じて resident が観測しない描画（TeX が作る literal の中身など）を生成しない、と仮定する。この前提を満たさない文書では anchor の正しさを保証しない。これは resident の galley 再利用（block の出力は source と入口の状態で決まる）と同じ前提で、LuaTeX 1.24 では一般には検査できない。TeX が作った literal の中身は読めず、`\directlua` の実行を捕まえる hook も `debug.getinfo` もない。luatexja 自身が TeX macro から `tex.nest` を読む（`\ltj@@getparam@one{direction}` など）ので、list を読むコードの有無で文書を分けることもできない。block を分けても、後の block が前の block の page list を読めば同じことが起きるので、この前提は block 境界にも block 内にも同じようにかかる。

## 10.11 hot path から外れているもの

現行実装では、次は編集同期応答に載らない。

- canonical full compile。
- page SVG 変換。
- resident CAPTURE/RENDER の PDF/SVG 生成。
- isolated rescue compile。
- long suffix rebuild/settle。
- page-context rescue fixed point。
- canonical crop。
- shipping chain の boot、page ship、page SVG 変換。

これらは async patch、canonical SSE、または次回 `GET /doc` の state として反映される。

## 10.12 direct input の表示処理

文字入力、MathLive の選択変更、スクロール、ズーム、リサイズは同じフレーム予約を共有する。位置の調整が必要なフレームでは、その調整とカーソル描画を一度に行う。クリックで確定した位置と新しい PDF geometry の採択は同期で反映し、古い描画予約を取り消す。

未反映の入力に対しては、直前の紙面で証明したカーソル位置を保つ。新しいモデル全体の caret を計算してから捨てる処理は行わない。通常の選択表示はページ寸法を一度読み、全マーカーを detached fragment に作って一度で置き換える。選択文字数に比例して layout read と DOM write を交互に行わない。IME 未確定文字だけは、候補位置に必要な実ブラウザ寸法を表示後に読む。

## 10.12a canonical のページの数式を click したとき、SyncTeX が段落末の行を返す場合

canonical のページの click は、reverse SyncTeX が返した source の行から edit region を決める（`web/app.js` の `resolveOpaqueEditRegion`）。数式は「その行を含む math region」の中から、forward SyncTeX の箱が click 点を含むものを選ぶ。

段落によっては、inline 数式の node が自分の行を持たない（同じ段落に verbatim 風の macro がある 72 ページの本の段落で確認。標準の `synctex edit` でも同じ）。数式の上を click しても SyncTeX は段落を終えた行（直後の空行）を返し、その行を含む math region は無いので、何も開かなかった。forward SyncTeX もその数式の位置を返さない。

- **ink で探す**（`inlineMathCopies`・`inlineMathUnderPoint`）。SyncTeX の答えには、その行を持つ箱（`anchors`）が付いてくる。段落を終えた行の箱は、その段落の印字行である。返った行を含む block、またはその行の直前（2 行以内）で終わる block の inline 数式について、数式自身の glyph（math field が並べたもの）を、その印字行の範囲に印字された glyph の中から探す（`TdomDirectEditGeometry.mathMaps`）。**その数式が、source にある回数とちょうど同じ回数だけ印字されているときだけ**採る。そのとき印字の順（行、次に左から）が source の順であり、pointer の下の copy がどの数式かが決まる。本文の数字や参照番号など、同じに見える ink が他にあれば回数が合わず、何も開かない（従来どおり）。この経路は、従来の探し方が何も見つけなかったときだけ通る。
- **次の canonical へ付いていく**（`inlineMathBoundsByInk`、`stageDirectEditorForOpaqueBatch`）。開いている editor は、新しい canonical のページが届くたびに、新しい世代の同じ region の位置へ移される。その位置も forward SyncTeX で求めていたので、この種の数式では見つからず、editor が閉じられていた。ink で開いた editor（`openedByInk`）は、前の世代で数式があった点を新しい世代の reverse SyncTeX に尋ね、同じ方法で数式の copy を探す。

`tests/inline-math-click.test.js` は、math field と glyph の照合を代役にして、採る・採らないの規則（回数が合う、同じ数式が 2 つ、数式の中の数式、範囲の外、display 数式）と、次の世代への追従を確かめる。packaged app では、72 ページの本の該当の `$2$` を実際に click して editor が開き、4 打鍵、9 秒の休止、さらに 2 打鍵がすべて source の 36 行の数式に入ることを確かめた。小さな文書の通常の数式 click（12 打鍵）は変わらない。

### 再組版を待つ間の数式の直接編集

PDF 上で編集したインライン数式は、元の文字が占める範囲を特定できれば同じ位置に MathLive の入力結果を表示する。文字の原点をそのページの SVG の字形と照合し、隣の句読点や罫線の輪郭にかからない範囲を使う。字形が重なって元の式を特定できない場合は PDF の更新を待つ。

画像を含む PDF ページの位置を調べるときは、表示中の版の SVG に `geometry=1` を付けて取得する。サーバーは埋め込み画像のデータだけを省く。ビューアは画像の寸法と変換行列から紙面上の範囲を求め、切り抜きパスの範囲が分かるときはその外側を除く。透過画像の色や不透明度を読み取る処理はない。式のすぐ隣に図がある場合は、反対側の余白を使って文字の大きさを保つ。式自体に図が重なる場合は PDF の更新を待つ。

分数では入力前の MathLive モデルから分子と分母に属する字形を記録する。`\frac`・`\tfrac`・`\dfrac` の分数線は、両者の間にある同色の水平線のうち位置と幅が一致する一本に限る。入れ子の分数では内側と外側の線を別々に照合する。前後の行と文字のメトリクスが重なる場合はその余白を詰め、実際の字形を覆わずに表示できる範囲を使う。

平方根と累乗根では、PDF に印字された `√` の輪郭と、その右端でつながる上線を確認する。上線は根号の中身の幅に合い、根号は中身の高さまで届く必要がある。入れ子の式は内側から照合し、内側の根号や分数線の幅を外側の式にも含める。これにより、同じ式が上下の行に繰り返されていても別の行の根号を塗り替えずに済む。

独立した数式では SyncTeX が返した式と段のボックスを照合する。中央揃えなら元の式の中心を保ち、左揃えなら元の書き出し位置を保つ。式全体のボックスが得られないときは、段内の印字された文字が MathLive の各文字に対応するかも確認する。左側に式番号を出す設定で段のボックスに余分な空きが含まれるときは、式番号の位置も使って段の左端を求める。左右にある式番号などの印字にかかる前に一時表示の幅を制限する。文字サイズは PDF の字幅と入力欄の同じ文字の幅から求める。根号などの入力欄が元の印字より高いときは、前後の印字との空きの半分まで使える。`\label` や `\tag` の編集用バッジは紙面に表示しない。

同じ行にある別の式へ移っても、先に入力した値は新しい紙面が届くまで表示する。追加した文字をクリックすると、その文字の位置から編集を再開する。再編集を Escape で取り消すと直前に確定した値に戻る。ページの差し替え時にはそのページの一時表示とサイズ監視を解除する。

## 10.12b form XObject を持つ文書の reverse SyncTeX

LuaTeX は form XObject（`\saveboxresource`、`\usepackage[most]{tcolorbox}` で pgf が宣言する fading）を、そのとき組んでいるページの番号で開き、別の番号（`}0`）で閉じる sheet として SyncTeX に書く。`synctex edit` はページの番号を持つ最初の sheet を読むので、そのページのどこを click しても form のソース（`most` では 1 ページ目に `pgflibraryfadings.code.tex` の 17 行目）が返り、`/synctex` はプロジェクトの外の行として 404 を返し、紙面の click は段落の先頭行に移っていた（#149。389 ページの本の 1 ページ目も同じ）。forward の `synctex view` は正しい。

`reverseSync` は、まず ca21f57 と同じく generation の SyncTeX そのもので引く。答えがプロジェクトの外のファイル（server の `/synctex` が 404 を返すもの。`canon.tex`、`canon.bbl`、プロジェクトのフォルダと overlay の中のファイル以外：`#projectSourceFile`）だったときだけ、form の sheet を除いた写し（`canon-N-pages.synctex.gz`、gzip level 1）で引き直し、その答えがプロジェクトの中なら替える（`writeSyncTeXWithoutForms`。`synctex edit` にはその名の PDF `canon-N-pages.pdf` を渡す。ファイルは無くてよい）。写しは generation の SyncTeX に form の sheet があるときだけ、generation の横に一度だけ書く。sheet の有無は最初の form sheet が見つかるまで読む（389 ページの本で約 40 ms、写しを書いて約 150 ms）。sheet が入れ子になっている、閉じていないなど順序が崩れたファイルは写さない。写しは generation の PDF と一緒に消し、undo で戻した generation は自分の写しを作り直す。初めは写しを常に使っていたが、Astra 第 10 回で二つの退行が見つかった。プロジェクトが自分で定義した form（`\saveboxresource` したレターヘッド）の語の click が、その語を書いた `letterhead.tex` ではなく form を置いた `main.tex` の行に移り、form の無いページの最初の click も写しの読み書きの分だけ遅くなった（240 ページの文書で reverse の中央値 36.8 → 60.1 ms）。いまは、ca21f57 でプロジェクトの中に着いた click は経路も時間も ca21f57 と同じで（同じ 240 ページの文書で `/synctex` の最初の click の中央値は ca21f57 330.6 ms、いま 331.8 ms）、404 だった click だけが写しで直る。`tests/synctex-form-sheets.test.js` が、写しの中身、tcolorbox `most` の文書の 1・2 ページの行の往復、プロジェクトの form の語の click がその form のファイルに着き写しを作らないことを確かめる。

写しの答えはそのまま採らない。写しには form が描く語の記録が無いので、その点を持つ箱の行が返る。Astra 第 11 回では、`tcolorbox[most]` の文書で毎ページの柱に置いたレターヘッドの語「Northbridge」が `\newpage` の行（`main.tex:12`）に着いた（ca21f57 は 404）。いまは `reverseSync` が写しの答えに `viaCopy` を付け、`/synctex` は語による行の補正（`refineSyncHitByWords`）の後で、着いた行がクリックした位置に印字されたものを持つときだけ採る。照合には、組んだときのその行のソース（`syncSource`）と、正規版の PDF でクリックした位置の語と同じ行の前後の語（`wordsAtPaperPoint`）を使う。採る条件は次のどれか：クリックした語が前か後ろの語と並んでその行にある、前後に語が無い 4 文字以上の語がその行にある、和文の語（`scoreReverseText` の一致か 4 文字以上の断片）がその行にある。どれでもないとき、またはクリックした位置に語が無いときは、写しを引く前と同じ 404 を返す。語だけの一致にしないのは、柱の「Laboratory」が本文の `laboratory` の行に着くからである。`tests/synctex-form-sheets.test.js` が server を起動して、この柱の語（「Northbridge」と「Laboratory」）が 404 になり、同じページの本文の語がそれぞれの行に着くことを、`displayedSourceRev` の有無の両方で確かめる。

語が合っても、着いた行がその語を印字したとは限らない。Astra 第 12 回では、本文の 11 行目にも柱と同じ機関名（Northbridge Regional Water Laboratory）があり、form で描いた 1 ページ目の柱の 4 語がどれも `main.tex:11` に着いた（正しい出どころは `letterhead.tex:3`）。第 13 回では次の 3 つが見つかった（どれも ca21f57 は 404）。参考文献の途中でページが切れる文書で、柱のレターヘッドの語が無関係な文献（`reading.bib:64`）に着いた（参考文献への写像が確かめより前に返していた）。`\fancyhead` に字で書いた柱の語が、その名を `\index` に持つ行や次のページに出る `\caption` に持つ行（どちらもその行の `\newpage`／`\clearpage` でページが切れる）に着いた。行の 1 語目に切れずに印字された「calibration」が、同じ語がハイフンで切れて印字された前の行に着いた。第 16 回では次の 4 つが見つかった（どれも ca21f57 は 404）。参考文献の前文（`@preamble`。`canon.bbl` でその上に `\bibitem` が無い）の語が、項目の鍵が無いと最初の .bib の 1 行目へ写す決まりのせいで、別のファイルの文献（`methods.bib:1`）に着いた。2 行にわたる `\caption` で、7 行目の「recorded」が 8 行目に着いた（TeX は引数を閉じ括弧を読んだときに組み、その中の空白すべてに閉じ括弧の行を付ける。2 つの文のどちらにも「station recorded the」がある。脚注、表の `\parbox` でも同じ）。上の行の語の箱の余白にかかる、7 行目の青い字の上の点が 6 行目に着いた（確かめが、選んだ語の中点を使っていた）。`\index` の後の行に段落の最後の語だけがあると、前の空白だけを根拠に前の行に着いた。第 19 回では次の 3 つが見つかった（誤りの 2 つは ca21f57 では 404）。`\twocolumn[…]` の前付けで、4 行目の「station」が 10 行目に着いた（4 行目と 10 行目のどちらにも「The upstream station recorded the」がある。角括弧で閉じる引数を括弧の組として数えておらず、4 行目の並びを捨てていた。2 引数のマクロで前の引数にある語も同じ）。4 行目が `caf\'e`、10 行目が `café` と書いた同じ文で、4 行目の語が 10 行目に着いた（`caf\'e` を `cafe` と読み、4 行目に並びが無いことになっていた。`\label` を挟んだ行、プロジェクトのマクロで書いた行も同じ）。前に記録の無い語（段落の 1 語目「Aa100」）の 404 が、ca21f57 の 2.7 ms から 11.1 ms に遅くなった（確かめる前に、写しと隣の語の SyncTeX を引いていた）。第 23 回では、`\parbox` の 4 行目に `\emph{Gazette}'s`、10 行目に `Gazette's` と書いた同じ文で、4 行目の「editors」が 10 行目に着いた（ca21f57 は 404）。語を読むときに括弧で語を切っていたので、`\emph{Gazette}'s` が「gazette」と「s」の 2 語になり、4 行目にはその並びが無いことになっていた。第 24 回では、左右に並べた 2 つの `\parbox[t]` の左の 1 行目（4 行目の「The Gazette's editors」）の「editors」が、13 行目（閉じる行の「The Gazette's editors reported the second closure.」）に着いた（ca21f57 は 404）。並びに使う印字の語を同じ高さにある語として選んでいたので、64 bp の溝をまたいで右の `\parbox` の「reported the」をつなぎ、13 行目にだけある並びを作っていた。

いまは、写しの答えは、写しが「プロジェクトの .tex ファイルのその行が、クリックした点にその語を印字した」と示すときだけ採り、示さなければ ca21f57 と同じ 404 を返す（`server.js` の `copyConfirms`、`canonical.js` の `copyLineEvidence`）。参考文献（`canon.bbl` から .bib）へは写しの答えを返さない（.bbl の行は、その上の `\bibitem` でしか .bib の項目を指さない）。読むのは写しのそのページの sheet（ページごとに 4 つまで generation に持つ）の記録で、位置は正規版の PDF の語の箱（`pageTextBoxes`、pdftotext の bbox）と同じ表示の座標に直して比べる。採るのは次をすべて満たすときである。
- 写しがその語を組んでいる：語の中で glyph の run が終わる記録（`x`。語の左端より 0.5 bp 右から右端の 0.5 bp 先まで、語の箱の下半分の高さ）がある。form が描く語には記録が無い（周りの記録は form を置いたもの）。
- 語の両側に記録があり、どちらもその行を指す。TeX は空白（glue）にそれを読んだ行を付け、記録の位置は glue の終わりなので、語の後の最初の glue（語の行の箱（下の並びの項）の中で次に印字された語まで、無ければその箱の右端まで。次の行で読んだ `\newblock` や `\quad` はその先で終わる）は語の行、語の始まりで終わる glue は前の語の行を持つ。語がソースの行の 1 語目のときは、前の glue は前の行の終わりなので、同じファイルのその行より上を指せばよい。数式の記録（`$`）も同じに扱う。`x` の記録は前の記録（glue、段落の終わりで作られた font の kern）の行を繰り返し、kern の記録は読んだ場所の行を持たないので、どちらも数えない。行の最後の語の後ろは、行の右端で終わる glue（`\\` の `\hfil`、段落の終わりの `\parfillskip`、`\rightskip`）で、それを読んだ行（`\\` の行、段落を終えた行）を指す。片側にしか記録の無い語（段落の最初の語、行の折り返しで前の空白が消えた印字の行の 1 語目、和文）は採らない。
- その記録を持つ hbox が、実際にクリックした点を含む（語の中点ではない。行の間の点は記録を持たない。vbox が直に持つ記録は縦のもので数えない）。
- その行が答え（語による補正の後の行）で、プロジェクトの .tex ファイルか root の行である。
- その行が、そのページを切った行でない。output routine は、ページの箱と、柱・脚に組むものすべて（字でも、form を置く箱でも）に、ページを切ったときに読んでいた行を付ける。写しの sheet のいちばん外の箱の行がそれで、そのページではその行は語の出どころの証拠にならない（その行の本文の語も 404 になる）。
- クリックした語と、その前後に印字された語の並びが、その行のソースの段落の中で、その行にだけ並ぶ。段落は空行から空行までで、その中で開く・閉じる括弧の組（`{…}` も `[…]` も）が外に出るときは、その組の端まで広げる（`\begin{document}`・`\end{document}` の行は越えない）。TeX は引数（caption、脚注、`\parbox`、`\twocolumn[…]`、マクロの 2 つの引数）を読み終えてから組み、その中の空白すべてに読み終えた行を付けるので、記録は引数のどの行が印字したかを示さない。並びは前後 2 語（印字の行の中）から始め、段落の中の 2 か所以上に並ぶ間は、左右交互に 1 語ずつ伸ばす（上下 2 行の印字の行まで、40 語まで。行末でハイフンで切れた語はつなぎ直す。ソースに無い語に当たった側はそこで止める）。その行の 1 か所（同じ行の何か所かでもよい）に絞れたときだけ採り、絞れなければ 404 にする。
- 並びに使う印字の語は、写しの箱で、TeX がクリックした語の隣に組んだと分かる語だけとする（`copyLineEvidence` の `words`）。語の行の箱は、語の中で終わる glyph の run を持つ hbox から外へたどって最初の、vbox の中の hbox（段落・段・`\parbox`・minipage の行、表の行）で、別の語は、その glyph の run がすべてその箱（か、その中の `\mbox` などの hbox）にあり、箱の baseline から語の高さの半分より離れないとき同じ行にある。行の中では、間に別の箱の語（`\parbox[t]` の 1 行目、wrapfig の図の語）がある、別々の hbox にある（表の行の 2 つのセル）、隙間がその行の語の高さとその行の空白の中央値の 3 倍の大きい方より広い（`\hfill`、`\qquad`）、のどれかで並びを切る。上下には、同じ vbox の続く hbox を、語の高さの差が 8 分の 1 以内、baseline の間が語の高さの 1.6 倍以内のときだけ 2 行までつなぐ（隣の段・`\parbox`・marginpar・柱・脚注・見出しの行はつながない）。行の端で切れた並びは上下の行へはつながない。語の glyph の run が一つの行に無いときは 404 にする。
- 段落のその行以外の行が、印字と語を比べられるものだけでできている。比べられないもの（アクセントや `\ss`、`\cite`・`\ref`、`\hspace`、`\textsuperscript`、プロジェクトのマクロ、数式）を持つ行があれば 404 にする（`caf\'e` の行は、同じ文を `café` と書いた行を一つに見せる）。
- 語を読むとき（`syncCopyItems`）、語を必ず切るのは、印字で空白になるもの（空白、`~`、`\par`、`\quad`、`\\`、行の終わり）だけとする。括弧・命令・ダッシュ・`\,` で接する語は、印字で 1 語にも 2 語にもなる（`\emph{Gazette}'s` は「Gazette's」、`\textit{half}way` は「half way」、`\fbox{box}ed` は「box ed」と印字される）ので、並びはどちらとも比べる。制御綴の後の空白と、`%` か制御綴で終わる行の終わりは、TeX が読まないので語を切らない（`Text\relax joined` は「Textjoined」）。`\textit{…}` などは引数をそのまま読む。`\label{…}`・`\index{…}`・`\rule{…}{…}`・`\parbox` の幅・`\begin{figure}[…]` などは読まない。`\caption`・`\item`・`\section` は、そこに自分で印字するもの（「Figure 1:」、項目の印、節の番号）として 3 語までの何にでも合うものとする（`\item[…]` の見出しは読む）。`\footnote` は印のほかに、引数を、まわりの印字が飛び越すもの（脚注の欄に印字される）とする。`\input` と参考文献は、そこに何語でも入るもの（ただしクリックした語ではない）とする。

確かめは写しで引き直すときだけ行う（ca21f57 でプロジェクトの中に着く click は経路も時間も変わらない）。前提（写しが語を組み、両側の空白に記録があり、後ろの記録が一つの .tex の行を指し、その行がページを切った行でない）は、写しで引き直す前に、キャッシュした写しの sheet で調べ（`reverseSync` の `beforeCopy`）、満たさない click は写しも forward の SyncTeX も隣の語の SyncTeX も引かずに 404 を返す。並びの確かめもその行について forward と語による補正より前に行い、補正の後の行がその行でなければ 404 にする。最小の `tcolorbox[most]` の文書の「Aa100」（前に記録の無い語）の handler の時間は、交互に 16 組測った中央値で ca21f57 1.9 ms、いま 2.0 ms（組ごとの差 −0.1〜0.2 ms。3715218 は 8.1 ms）。写しの答えを採る語は約 11 ms（ca21f57 はその語も 404 で 1.8 ms）。

server.js の `/synctex` の処理をそのまま取り出し、CanonicalRenderer で組んだ PDF・SyncTeX に対して、すべてのページのすべての語の中央と Astra の click 点を `displayedSourceRev` の有無の両方で click し、正しい行と比べた（r16・r19 の文書は印字の語ごとに書き出した行、ほかはソースの並びと印字の並びを合わせて求めた行）。写しで引き直す 1 ページ目で誤った行・ファイルに着く click は、r10〜r13 の 17 文書、r16 の 13 文書、r19 の 9 文書のどれでも 0（3715218 では r19 の文書で 13、Astra の 2 点とも誤り）。Astra の click 点は r16 の 21 点も r19 の 2 点もすべて 404。1 ページ目の正しく着く語は、3715218 と比べて、17 文書で 1,054 から 807、r16 の 13 文書で 113 から 129、r19 の 9 文書で 166 から 143 になった。減ったのは主に、同じ文だけが続く段落（flow の文書、252 から 0。どの行の並びも同じで、行を語で決められない）で、行を越えて並びを伸ばす分とハイフンをつなぎ直す分で増えた語もある。2 ページ目以降（写しを引かない）は ca21f57 と同じ。

第 23 回の後、同じ印字を書式の違う 2 つの綴りで書いた文書を 26 個作った。`\parbox` の初めの行と閉じる行に置いたもの、その逆、段落に置いたもので、綴りは `\emph{…}'s`・`\textbf{pre}fix`・`{\itshape …}s`・`\textit{half}way`・`\textsuperscript`・`\mbox`・`\fbox`・`\-`・`~`・`--` と `---`・`{}`・`\relax`・行末の `%`・`\ldots`・`word(s)`・`\colorbox`・`\,`・`\textcolor`・`\footnote` と Astra の newsroom である。1 ページ目で誤った行に着く語は 1704f5f の 21 から 0 に、正しく着く語は 265 から 276 になった。r10〜r19 の文書では誤りは 0 のままで、正しく着く語は 17 文書で 807（同じ）、r16 の 13 文書で 129 から 131、r19 の 9 文書で 143（同じ）である。Astra の click 点は r16・r19・r23 のどれも 404。

第 24 回の後、別の箱の語が同じ高さに並ぶ版面の文書を 11 個作った。twocolumn、multicols の 2 段と 3 段、横に並べた 2 つの minipage、罫線のある l 列と p 列の表、本文の横の `\parbox` の [t] と [c]、wrapfig、marginpar、twocolumn の右の段の tcolorbox、本文の 1 行目の上の柱、`\sloppy` で行の伸びた狭い minipage を 2 つ並べたものである。伸びた行のもの以外は、ある箱の 1 行目「The Gazette's editors」の横の別の箱に「reported the first closure.」を置き、引数を閉じる行に「The Gazette's editors reported the second closure.」を置く。Astra の press-columns・desk-brief・minutes・newsroom と合わせた 15 文書の 1 ページ目で、誤った行に着く語は b1635b0 の 9 文書の 12 から 0 に、正しく着く語は 100 から 143 になった（伸びた行の文書で 15 から 32。b1635b0 は左右の minipage の語を一つの行に並べていた。段落の終わりの語は、行の箱の右端までの空白の記録で両側の記録がそろうようになった）。b1635b0 で正しく着き、いま 404 になる語は無い。r10〜r19 と r23 の文書でも誤りは 0 のままで、正しく着く語は、r10〜r13 の 17 文書で 807 から 808、r16 の 13 文書で 131 から 136、r19 の 9 文書で 143 から 145、r23 の 26 文書で 276 から 299、書式の境の 1 文書で 87 から 97 になった。Astra の click 点は r16・r19・r23・r24 のどれも 404。前に記録の無い「Aa100」の 404 の handler の時間は、交互に 16 組測った組ごとの差の中央値で、b1635b0 と比べて −0.1 ms と 0.1 ms（2 回）、ca21f57 と比べて 0.2 ms だった（別の担当の組版で負荷の高いときに測った）。

404 のとき viewer は、表示中の正規版のページの display list で click した点に最も近いインクのブロックを選び、その始まりの行（段落の先頭行）へ移す（`web/app.js` の `currentLocationForPaperClick` → `snapshotLocationForInk`。語の文脈を渡さないので段落の中の行は選ばない）。ブロックが無ければ root の 1 行目（`sourceClickFallback`）。最小の `tcolorbox[most]` の文書の 1 ページ目（本文 102 語）を、test と同じに起動した server と embed で実際に Cmd+click すると、押した行に着く語は ca21f57 で 34（段落の 1 行目の語）、いまは 94（88 は `/synctex` の答え、6 は段落の先頭行への fallback）で、ca21f57 より遠い行や別のファイルに着く語は 0 だった。

`tests/synctex-form-sheets.test.js` が、写しの記録（form の語は組まれていない、柱の語のページを切った行、行の 1 語目の前後の行、語の上の行の点では語の記録が無いこと）と、server で次を確かめる。r13 の 3 つの文書の柱の語が 404 になる。1 ページ目のどの語も、自分の行か 404 に着き、.bib には着かない。r16 の caption・`\index` の後の段落の最後の語・青い字の card・参考文献の前文の 4 文書で、印字のどの語も書き出した行か 404 に着き、Astra の click 点が 404 になり、card の語の箱の中のどの点も、その点を箱に持つ語の行か 404 に着く。r19 の `\twocolumn[…]` の前付け・2 引数のマクロ・`caf\'e` と `café`・`\label` を挟んだ行・プロジェクトのマクロの 5 文書でも、印字のどの語も書き出した行か 404 に着き、Astra の click 点が 404 になる。r23 の newsroom と、書式の境で語が接する 10 の綴りを `\parbox` の初めの行と閉じる行に置き、そのうち 3 つを段落にも置いた文書でも、印字のどの語も書き出した行か 404 に着き、Astra の click 点が 404 になり、境をまたぐ並びで決まる語が採られる。r24 の press-columns、左の段を引数にした twocolumn、行の伸びた 2 つの minipage の 3 文書でも、印字のどの語も書き出した行か 404 に着き、Astra の click 点が 404 になり、閉じる行の語、右の段の語、伸びた空白をまたぐ並びで決まる語が採られる。写しの `words` が、隣の `\parbox`・表の隣のセル・隣の段の語を入れず、同じ箱の上下の行の語を入れることも確かめる。字で書いた柱と同じ行でページを切る文書で、その行の語が 404 になる。

残る制限：プロジェクトが定義した form のあるページでは、form の外の本文の click も form のファイルに着く（ca21f57 と同じ。答えがプロジェクトの中なので引き直さない）。写しを引かないページ（2 ページ目以降の柱など）は ca21f57 と同じく語による補正だけで行が決まり、柱の語が本文の行に着くことがある（r12 の文書の 2 ページ目の柱は `main.tex:11`）。写しで引き直すページでは、確かめられない click が ca21f57 と同じ 404（viewer は段落の先頭行へ）に戻る。たとえば、参考文献のすべての語、片側にしか空白の記録が無い語（上のとおり）、ページを切った行の語、同じ文が続く段落の語（上下 2 行・40 語まで伸ばしても並びが段落の 1 か所に絞れない）、段落にアクセント・`\cite`・`\hspace`・`\textsuperscript`・数式・プロジェクトのマクロを持つ行がある語、`%` で継いだ 2 行から印字された語、ハイフンで切れた語、数式の記号、和文である。並びは写しの行の箱で切るので、`\fbox`・`\colorbox` の中の語はその箱の中の語だけで確かめ、その横の語の並びも箱で切れる（並びが短く 404 になりやすい）。glyph の run の記録がその語の中で終わらない語（form が描く語など）も並びを切る。和文だけの段落は、LuaTeX-ja が段落の終わりで入れる glue・kern に段落を終えた行（空行や `\newpage` の行）が付くので、どの行も位置で確かめられず 404（ca21f57 と同じ）。

ソースの箱（`readSyncTeXSourcePage`）は sheet の閉じる番号が開く番号と違うファイルを読まない（null）ので、この種の文書では箱を使う機能は従来どおり働かない（誤った箱は返さない）。
