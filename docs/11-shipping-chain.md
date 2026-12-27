# 11. shipping chain（増分 canonical）

この章は、`engine/checkpoint/shipping.js` と `engine/checkpoint/shipd.lua` が実装する任意の増分 canonical 経路の地図である。`TDOM_SHIP=1` のときだけ `CheckpointEngine` に接続される。

## 11.1 何をする層か

通常の `canonical.js` は、現在 source 全体を `lualatex` で compile して正本 PDF を作る。shipping chain は、それとは別にもう一つ resident `lualatex` を起動し、実 output routine のまま page を ship する。

狙っている対象は「実 `lualatex` の page pixels」である。`pagebuilder.js` の再構成ではなく、実際の `\shipout` から単ページ PDF を作る。

## 11.2 起動条件

`engine-v3.js` の constructor は、環境変数 `TDOM_SHIP=1` のときだけ `new ShippingChain(...)` を作る。

有効時の主な接続は次である。

| 場所 | 内容 |
| --- | --- |
| `#makeShipping()` | `ShippingChain` を作り、page 着地・label 捕捉 callback を接続する |
| `#bootShipping()` | 現 source、label seed、toc/lof/lot seed で shipping chain を boot する |
| `#shipUpdate(text)` | 編集後 source を shipping chain に渡し、resume / reboot-needed を判定する |
| `server.js` | `onShipPage` を SSE `ship` として broadcast する |
| `GET /ship/:n.svg` | shipped page PDF を lazy に SVG 化して返す |
| `web/app.js` | cold canonical と shipped page の鮮度を比べ、使える方を page overlay に使う |

## 11.3 TeX 側の構造

`shipd.lua` は、通常の output routine を残したまま body unit を socket 経由で供給する。

shipout ごとの動き:

1. 親 process は `shipout/before` hook に入る。
2. pager 子を `fork()` する。pager 子だけがその page を実際に ship し、単ページ PDF を作る。
3. 親側は `\DiscardShipoutBox` で自分の PDF を開かない。
4. 親は page 境界の resume checkpoint 子を `fork()` する。
5. `SSHIP page nline gen` で、その page と消費済み unit cursor を Node 側へ報告する。

pager の完了は、TeX 内部 callback ではなく pager process の socket close で検出する。PDF の flush と競合しないためである。

## 11.4 供給単位

`ShippingChain#unitsOf()` は body を `segmentBody()` で block/unit に分け、最後に `\end{document}` を追加する。直前の source の unit を持っていて、同じ source にはそれを返し、違う source は変わったところの周りだけ読む（docs/10 §10.4s）。変数名や protocol 名には `line` が残っているが、現在の供給単位は行ではなく segmenter の unit である。

unit は `SNEED n` に対して `SLINE <len>` payload として送られる。環境が feeder loop の反復をまたがないため、`align` や `tabular` のような構造を途中で割らない。

`SSHIP` の `nline` は「その page 境界までに消費した unit cursor」である。編集後、最初に変わった unit より前の cursor を持つ checkpoint があれば、そこから tail を resume できる。

## 11.5 resume

`resume(newSource)` は、旧 unit 列と新 unit 列を先頭から比較する。

| 結果 | 意味 |
| --- | --- |
| `unchanged` | unit 列が変わっていない |
| `resumed` | page checkpoint から tail を再 ship できる |
| `reboot-needed` | 使える page checkpoint がない |

resume 時は世代 `gen` を進め、古い tail の checkpoint と page PDF を捨てる。旧 feeder が深い TeX 実行中で `DIE` を読まない場合は、pid があれば `SIGKILL` する。

## 11.6 label と seed

shipping boot 時、engine は現在の `labelTable` と provisional page から label seed を作る。toc/lof/lot も engine 側の `#computeToc()` 結果を seed として渡す。

ship run 内で `\label` が実行されると `SLABEL` が Node 側へ送られる。seed と異なる label 値が観測された場合、前の page が古い値を印字している可能性があるため、engine は `shipStale` にし、観測値を `shipLabelOverrides` に保存して再 boot を queue する。再 boot は preamble ごとに回数上限を持つ。

## 11.7 cache と resource

shipping chain は page PDF と page SVG cache を持つ。

- page PDF は `ship-g<gen>-p<page>/driver-ship.pdf` に置かれる。
- `pageSVG(page)` は `pdftocairo -svg` で lazy 変換する。
- SVG cache key は `gen:page` である。
- `sharedCheckpointBudget` は共有目標（docs/03 §3.2）から resident が使う枠と feeder の 1 枠を引き、残りを配信用の `shippingLimit` にする。最小構成（`rootOnly`）はページ境界で fork せず、root から再生する。通常の構成では resident の枠が増えると `trimCheckpoints` が配信側を減らす。root、編集直前の局所 frontier、直前の certified prefix base、最後の page の順に優先し、残りは page 番号が 2 の高い冪で割り切れる境界から残す（同じなら後ろの page）。例えば編集前の 2 枠は root と最後の page、3 枠ならさらに途中の境界 1 つが残る。
- 最初の baseline の検証が、打鍵の処理の途中で終わることがある。打った字は source にもう入っているが、`srcRev` はその update が終わるまで 1 つ前のままである。ここで決着させると、打った字まで進めた wave に前の revision の番号が付き、届いたときには古いものとして捨てられる。そこで決着は、その update が終わるまで待つ（`shipHeldBaseline`、`releaseHeldBaseline()`）。待つ間は baseline を構築中として扱い、update は source と変更された file を `shipPendingInputChanges` に残す。
- 局所 frontier は、最後に certified された実行の page 境界のうち、それ以降に編集された最初の unit より前で終わる最後の page である（`certifiedBoundaries` / `certifiedBefore`）。`resume()` は `RESUME <gen> <stride> <page>` でその page を replay root に伝え、root は stride の標本とは別にその境界で checkpoint を fork する。replay が報告する `(page, nline)` が certified の値と一致した場合だけ frontier として保持し、同じ場所の次の keystroke はそこから再開する。
- wave に許す時間（`waveCutoffMs`）は、その revision の canonical を replay のために待たせる時間である。この時間を過ぎると chain は `onWaveOutcome` に `overdue` を渡し、manager が canonical の待機を解く（`releaseAuthorityDeferral`）。replay は止めず、優先度も変えない。表示中の実行と合流した場合も文書末尾に着いた場合も、時間内の wave と同じ条件で確かめて出す。先に完成したほうの紙面が表示される。renderer に渡す表示期限（`deadlineAt`）は、時間内に出た wave では replay の開始から数え、過ぎてから出た wave では出した時点から数える（`#presentBy`）。次の keystroke は、時間内の replay と同じ扱いでこの replay を止めるか追い越す。
- 文書末尾に着いた replay は、page 数と PDF 以外の出力（`#outputManifest`）を baseline と比べる。違うのが `.aux` だけで、違う行が次の 3 つのどれかだけなら wave を通す（`#onlyUnreadDrift` / `#auxDriftUnread`）。1 つ目は、どの系統も読み返していない TikZ の位置 mark（`\pgfsyspdfmark`。読んだ mark は `SPOS` で届く）。2 つ目は、baseline の実行が書き込み用に開かなかった目次ファイル向けの `\@writefile{<ext>}{…}` である（`contentsEntryFile`）。LaTeX は `\@starttoc{<ext>}` がそのファイルを開いたときだけ、`\enddocument` でこの行を `\jobname.<ext>` へ写す。開いたかどうかは、boot が置いた出力ファイルへ付けた時刻（`SEED_TIME`）が gen 0 の certification の時点で変わっているかで決める（`#outputsOpened`、結果は `baselineOpened`。分からないときは開いたものとして扱う）。途中で合流した子の出力は baseline の出力の先頭と一致することを確かめ、`.aux` だけは同じ規則で行ごとに比べる（`#outputsStartBaseline`）。文書が読み返す目次ファイルの page 番号だけが動いた場合は、後の項のとおり目次を読む page を組み直す。名前が変わった label、読まれた page が変わった label、読み返される位置 mark は `output-manifest-changed` で退け、canonical が表示を持つ。回帰テストは `tests/shipping.test.js` と `tests/hot-path.test.js`。 3 つ目は、どの系統も page を読んでいない label の `\newlabel` 行で、page 欄だけが違うものである（`#pageDriftUnread`、行の切り分けは `shipping-seeds.js` の `labelPageParts`）。長くなった段落が label 付きの式・図・見出しを次の page へ押すと、その行の page が変わる。`\ref` と `\eqref` が読むのは隣の値で、page を読むのは `\pageref`・varioref・page の範囲などに限られる。読んだかどうかは boot の実行に報告させる。driver は `\begin{document}` の直後に、seed の `.aux` が 1 行で定義している label（`pageWatchCandidates`）それぞれについて、TeX が持つ `\r@<name>` の page 欄の先頭へ `\TDOMshippg{<n>}` を足す（`shipd.lua` の `tdom_ship_pgwrap` が `{値}{page}残り` の形で page が単純な文字列のものだけを選び、`\TDOMshippgwrap` が他の token をそのままに定義し直す。選ばなかった label は `SPGM <n>` で返り、その page の差は通さない）。page 欄を展開するか組むと `\TDOMshippg` が先に動き、`SPG <n>` が届く（`pageReads`）。cleveref の記録（`<name>@cref`）は page 欄を区切り付きの macro で切り分けるので token を足さず、page を読む唯一の入口 `\cpageref@getref` に報告を付ける（`SPGN`、付けられたことは `SPGC`）。label table から boot する chain（seed の `.aux` が無い場合）は page を見張らない。page 欄を展開せずに取り出して `\ifx` で比べる code は、この token のぶん結果が変わりうる。
- `output-manifest-changed` で退けた replay は、その chain の certified の出力がもう今の source の出力でないことを示す。同じ差は後の replay にも毎回出るので、chain は基準を取り直すまで wave を出せない。そこで 3 つを行う（`shipping-manager.js` の `onWaveOutcome`）。まず `engine.shipOutputsMoved` を立て、その source の canonical が届いたときに chain をその出力から boot し直す（`EngineV3#onCanonical` の `needsBaseline`。canonical が先に届いていれば `rebaseOnMovedOutputs` がその場で boot を頼む）。次に、その revision の canonical を page 数が変わったときと同じ扱いで待たせずに始める（`CanonicalRenderer#noteOutputsMoved` が `job.repaginated` を立てる。exact の page だけを見せる policy では viewer に `ship-repaginated` も送る）。最後に、replay が書いた出力の差が page 番号だけのとき（label の page、目次行の page。`shipping-seeds.js` の `pageNumberOutputsChange`、対象は `.aux`・`.toc`・`.lof`・`.lot`）、その出力を canonical の最初の pass の種に置く（`#movedPageNumbers` → `#placeOutputSeed`）。canonical は自分の出力が変わらなくなるまで pass を重ねる規則のままなので、種は pass を 1 つ省くだけである。締め切りを過ぎてから文書末尾に着いた replay の出力が違った場合も、同じ報告を出す（`#settleLateWave`）。後の replay の wave が通れば `shipOutputsMoved` を下ろす。回帰テストは `tests/shipping.test.js`、`tests/shipping-retry.test.js`、`tests/canonical.test.js`。
- 文書末尾に着いた replay の出力が、文書の読み返す目次ファイルの page 番号だけ違う場合（見出し・図・表が別の page へ動いた場合）は、wave を通し、目次を読む page だけを組み直す（`#rebaseOnMoved` → `#startContentsPass`）。通す条件は 3 つある。差が `#movedPageNumbers` の認める page 番号だけであること。変わった `.toc`・`.lof`・`.lot` のそれぞれについて、文書がそのファイルを読む unit を chain が知っていること。`.aux` の差が、変わったファイル向けの `\@writefile` 行と、読まれていない label の page・位置 mark だけであること（`#auxDriftUnread` の `moving`）。読む unit は driver が報告する。`\@starttoc` が使う `\@input` を包み、`\input` で読む class のために file hook も付け、`driver-ship.<ext>` を開くたびに `SCONT <ext> <unit>` を送る（`shipd.lua` の `tdom_ship_input`、chain 側は `contentsReads`）。gen 0 の certification では、boot の log に出たファイルを開いた回数と報告の回数を比べ、合わないファイルは報告されない経路で読まれているものとして対象から外す（`#checkContentsReads`、`contentsUntracked`。etoc を読み込んだ文書は `SCONTX` で 3 つとも外す）。`\begin{document}` の処理の中（unit 0）で読む文書も対象から外す。
- 条件を満たした replay の出力は、その後の比較の基準になる（`baselineManifest`・`baselineAux`・`baselineDir`、回数は `info().rebases`）。その revision の canonical には page 番号を種として渡すだけで、急がせない（`onRebased` → `noteOutputsMoved(rev, outputs, false)`）。基準を移した時点で、目次を読む unit の範囲を `contentsStale` に足し、その unit 以降に立つ checkpoint と進行中の世代を、古い目次を持つものとして記録する（`peer.old`、`oldGens`）。表示中の目次 page はまだ古いので `contentsOwed` を立てる。
- 組み直しは、目次を読む最初の unit より前に立つ最新の checkpoint から脇の replay を fork して行う（`#startContentsPass`。generation は plant と同じ番号帯を使う）。`RESUME` の第 6・第 7 引数で基準の出力 directory とファイルの種類を渡し、fork した子は読み始める前にそのファイルを自分の directory へ写す（`#contentsFor`、`shipd.lua` の `take_contents`。その process がすでに書き込み用に開いているファイルは写さない）。replay は、目次を読む最後の unit より後ろの境界で表示中の実行と合流し、子が残した PDF がその page までの目次の層になる（`#settlePass` → `#landPass`、`contentsLayer`。`prefixLayers` の先頭に置き、`pdfOfPage` は `from`〜`upTo` の範囲で引く）。合流する境界が無い文書（目次や一覧が末尾にある場合）は末尾まで読み、出力が基準と一致することを確かめて着地する（`#settlePassEnd`）。着地すると、表示中の世代に `pass` を付けた wave を出す。
- 古い目次を持つ世代から fork した replay は、自分の PDF の中に古い目次 page を持つので、表示では層を重ねる（`#contentsOver`）。層の page の内側に立つ古い checkpoint は着地時に止め、後から届いたものも受け取らない。目次より前の checkpoint から fork した replay は、新しいファイルで目次を自分で組むので層を使わない（`resume()` が `contentsLayer` を外す。その replay が目次の unit を過ぎて表示されれば `#contentsSetBy` が `contentsOwed` を下ろす）。
- 組み直しの最中の打鍵は、replay がまだ読んでいない unit への編集なら組み直しを続け、読み終えた unit への編集なら止める（`pass.served` / `pass.editedFrom`。`SNEED` で判定する）。止めても `contentsOwed` は残り、次の wave のあとにやり直す。
- 基準を移したあとは、動いた label の page と位置 mark を process が古い値で持っている（`driftedPages`、`driftedMarks`）。それが読まれた場合と、組み直しが合流も末尾の一致もしなかった場合は、この系統を打ち切る（`#breakLineage`）。組み直しが wave に許す時間（`waveCutoffMs`）を過ぎた場合は、組み直しを続けたまま canonical を急がせる（`onContentsOverdue` → `noteOutputsMoved` と `releaseAuthorityDeferral`）。表示中の世代を `output-manifest-changed` で退け、次の `resume()` は `reboot-needed`（`outputs-left-baseline`）を返す。以降は前項の手順で canonical が表示を持ち、chain はその出力から boot し直す。
- 組み直さない場合は次のとおりで、従来どおり canonical へ回る。目次ファイルの行の数や見出しの文字が変わる編集。page ごとに紙の大きさが違う文書。`.toc`・`.lof`・`.lot` 以外を読み返す package（minitoc、beamer の `.nav` など）。回帰テストは `tests/shipping.test.js`。
- 打鍵のない間は、次の打鍵が来そうな場所の手前に process を 1 つ置く（`plantBeforeOffset` / `plantBefore`、呼び出しは `shipping-manager.js` の `plantForReader`）。場所は editor が伝えた caret（`warmEditOffset`）、無ければ表示中の page（`warmPage`）で決める。置く境界は、その場所への打鍵が局所 frontier として指定するのと同じ certified 境界である。replay は変更のない source を近い process から流し、境界ごとに `(page, nline)` が certified の値と一致することを確かめ、目的の page で止める。出力は公開しない。打鍵・再起動・別の場所への植え替えで中断する。generation は source の generation と別の番号（`PLANT_GEN_BASE` 以降）を使い、置けた process は certified の系列の generation に付け替える。
- replay は、編集した unit を読み終えたあとの page 境界で、表示中の実行と同じ状態に立ったらそこで打ち切って先に見せる。root は page を出すたびに `SSHIP <page> <nline> <gen> <state> <content> <held>` を送る。`state` はその境界での TeX の状態（count・dimen・skip・toks・box の各 register、まだ page に置かれていない list、mark、内部 parameter、入力の位置、node の使用量）を 1 つの数にしたもの、`content` は出した page の中身を 1 つの数にしたもの、`held` は memory にある token の数である（`shipd.lua` の `tdom_ship_state` / `page_content`）。macro が持つ中身は `state` に入らず、量だけが `held` に出る。`resume()` は表示中の実行の境界ごとの `page:nline:state:held:content` を `RESUME` に載せて渡す。root は `nline` と `state` が一致した境界で、`held` も一致していれば合流とみなす。`held` が違う場合（表の package が cell の文字列を次の表まで持つ、class が直前の見出しを持つ、など）は、この replay の page のどれかが表示中と違う `content` で出たあと、いま出した page の `content` が表示中と同じになった境界で合流とみなす（`tdom_ship_after`）。どの page にも現れない編集（定義の書き換え）はこの条件を満たさず、末尾まで読む。root は合流した境界のあと、unit の切れ目で子を fork する（`fork_joiner`）。子は `\@@end` で job を終え、そこまでの page を普通に仕上げた PDF を残す。`#settleJoiner` は、境界の位置と状態、PDF 以外の出力が baseline の先頭と一致すること、PDF の page 数を確かめてから wave を出す。その境界までの page は子の PDF（`prefixLayers`）、それより後ろは前の完全な PDF のまま表示する（`pdfOfPage`）。root は優先度を下げて文書末尾まで進み、`#maybeWaveReady` が完全な PDF に差し替える。後ろの page の `content` が表示中と違っていたときだけ、同じ世代に `pass` を付けた wave をもう一度出す（`web/app.js` は `pass` を画像 URL に付けて描き直す）。`info().waveReady` は末尾まで確かめ終えたとき、`waveShown` は見せたときに真になる。`TDOM_SHIP_REJOIN=0` で無効になる。
- feed unit は `feed/u<unit>-<本文の md5>.tex` から読む。同じ場所で同じ本文を読む実行は同じファイルを使う。LaTeX は読んだファイル名を覚えるので、実行ごとに名前の長さが違うと token の使用量が変わり、同じ状態の境界が違って見える。本文が変わった unit の古いファイルは `resume()` が消す。
- 合流した replay の root は、子を fork する前に `SJOIN <page>` を送り、`SGO` が来るまでその境界で待つ（`fork_joiner`）。`#readOn` が `SGO` を送る。打鍵がそのまま chain に届く文書では wave を出した直後に送る。viewer が自分で描ける打鍵（`ship-pacing.js` が replay を保留する打鍵、`noteKey()` で chain に伝わる）では、最後の打鍵から「末尾まで読むのにかかる見込み」だけ打鍵が無かったときに送る（`#readOnWhenQuiet`）。見込みは表示中の実行が残りの page にかけた時間（`SSHIP` の到着間隔 `ms`）の合計で、上限は catch-up の時間である。子の PDF を出せなかったときは待たせない。
- 新しい打鍵が追い越した replay は、まだ何も見せておらず、表示中の実行の境界を受け取っていれば、止めずに `overtaken` として合流まで読み進める（`#overtake`）。同時に持つのは 1 つで、動く replay は最後の打鍵のものと合わせて 2 つまでである。合流した子の PDF は `#settleOvertaken` が境界の一致と出力の prefix を確かめ、`onOvertakenWave` で manager に渡す。manager はその世代に結び付いた `srcRev` の `ship-wave` として送る（`shipping-manager.js`）。`displayed`・`prefixLayers`・`publishedPdf` は変えず、見せた範囲だけを `overtakenShown` に持つ。`/ship/<page>.svg` と `/ship-glyphs` は、その世代の page を `pdfOfWavePage(gen, page)` が返す PDF から描く。表示中の実行が入れ替わる公開は `#displayChanges` を通り、`displayEpoch` を進めて `overtaken` と `overtakenShown` を捨てる。page ごとに紙の大きさが違う文書と、入力ファイルが変わった打鍵では使わない。回帰テストは `tests/ship-rejoin.test.js`。
- 段落の行数が変わると、その後ろの page 境界は文書末尾か次の強制改ページまで全部ずれ、表示中の実行と合流できる replay が無くなる。そこで、その世代の wave として出なかった replay が残した実行を、次の replay の合流先にする（`#leaveRun` が `candidate` に置き、`resume()` が `#standOn` で採る）。残すのは次の 2 つである。`overtaken` が合流した場合は、合流先の実行にその replay の page を境界まで重ねたもの（`#settleOvertaken`）。`overtaken` がどこにも合流せず文書末尾に着いた場合は、page 数と PDF 以外の出力が baseline と一致し PDF が妥当なら、その完全な PDF（`#settleOvertakenEnd`。`onOvertakenWave` で最初の page から最後の page までを見せる）。`#standOn` は `displayed`・`publishedPdf`・`prefixLayers`・`displayedPapers`・`displayedChangedLast` を入れ替えるだけで、viewer には何も送らない。その page は、この実行に合流した replay の wave が境界より後ろの page として取るときに初めて使われる。`overtaken` は締め切りを過ぎても止めず、優先度を下げて読み進める（見せない）。締め切りを過ぎて読み進めている現世代の root（`lateRoot`）も、次の打鍵のときに `overtaken` の枠が空いていれば止めずにそこへ移す。2 つの replay が実行を残したときは新しい世代のものを残す。表示が入れ替わる公開（`#displayChanges`）と入力ファイルが変わった打鍵は `candidate` を捨てる。回帰テストは `tests/ship-rejoin.test.js`。
- どこにも合流しない replay は、文書末尾まで読んで初めて wave を出せる。長い文書ではその時間が、最後の打鍵から正確な画像までの時間の大半になる（製品の server と Live iframe で 75 字を 80 ms 間隔で打った計測：52 page で 1,560 ms、130 page で page 数が変わる編集は canonical を待って 9,612 ms）。そこで root は、編集した unit より後ろの page 境界で表示中の実行と一致しなかったら、その次以降の境界で、かつ読者のいる page の次以降の境界（`RESUME` の 6 番目の引数 `CUT_FROM`。`#cutFrom` が `readerPage` から決める。分からなければ replay の最初の page の次）に着いたとき、unit の切れ目で子を fork して先へ読み進める（`shipd.lua` の `fork_cut`）。子は `ship-g<gen>-cut<page>` に自分の PDF を持ち、合流の子と同じく job をそこで終える。root は fork の前に `SCUT <page> <nline> <counters>` を送り、子を待たない。子の socket が閉じたら `#settleCut` が次を確かめ、全部通れば `onCutWave` でその page までを見せる（同じ計測で 681 ms と 285 ms）。通らなければ理由を `cutWaves.refused` に残し、何も見せない。
  - 子が書いた出力は baseline の出力の先頭と一致する（`#outputsStartBaseline`）。`.aux` の違いは、どこからも読まれていない label の page と位置 mark、目次ファイルの entry に限る。
  - 境界での LaTeX counter の状態（`\cl@@ckpt` にある counter の値と、`\the<name>`・`\p@<name>`・`\cl@<name>` の意味。page は除く。`shipd.lua` の `counters_state`）が、表示中の実行のその unit での状態と同じである。同じなら境界より後ろの label の値は変わらない。root は unit を受け取るたびに `SNEED <n> <counters>` でこの状態を送る。chain は現在の本文を読んだ process の値を `lineCounters` に、`displayed` が表す実行の値を `unitCounters` に持ち、wave・合流・`#standOn` のときに写す（`#countersShown`）。
  - baseline の `.aux` のうち子が書いた行より後ろにある行が、page を読まれていない label、目次ファイルの entry、位置 mark、page の終わり方に関わらない行（`AUX_INERT`）だけである（`#auxAfterInert`）。`\@input` のある `.aux` は対象にしない。
  - 位置 mark を読む箇所が文書に無い。前回の総 page 数（`\PreviousTotalPages`。読むと `STOT` が届く）を読んでいない。境界が最後の page でない。page ごとに大きさの違う文書でない。
  - replay が読んだ unit は目次ファイルを読んでいない。目次を読んだ unit の組版も replay の page に残っていない（その unit より後の unit を読んでいる間に出た page が、replay の最初の page の前に 2 つある）。
- `onCutWave` の `pages` は 1 から境界までのうち目次ファイルを刷る page（`#contentsPages`）を除いたもの、`changedPages` は replay の最初の page から境界までである。`displayed`・`prefixLayers`・`publishedPdf` は変えず、範囲と PDF を `cutShown` に持つ。`pdfOfWavePage(gen, page)` はその範囲の page を子の PDF から返す。同じ世代の wave が出るか、表示中の実行が入れ替わると、`#displayChanges` が `cutShown` を消す。wave が rejected になった場合（page 数が変わる編集など）は、canonical の page が来るまでその page を出し続ける。manager は `partial: true` を付けた `ship-wave` として送る（`shipping-manager.js` の `chain.onCutWave`）。`TDOM_SHIP_CUT=0` で止まる。
- viewer が chain の wave でしか見られない打鍵（`ship-pacing.js` の `keySeenThroughChain`：`residentSufficient` が偽の文書、または同じ block の直前の打鍵を resident の page から描けなかった場合）は、resident がその block を組む前に replay を始める（`engine-v3.js` の `#updateInner` → `#shipNow(text, changes, true)`）。`shipUpdate` はその世代を「この update が次に付ける `srcRev`」に結び付けて `engine.shipEarly` に残し、update の終わりに同じ text でもう一度呼ばれたとき `resume()` を呼び直さずに結び付けを確定する。その間に届いた wave と wave outcome は `heldForItsRevision` が預かり、確定時に渡す。viewer は自分がまだ適用していない `srcRev` の `ship-wave` を 1 つ預かり、その revision の report を適用したあとで処理する（`web/app.js` の `heldShipWave`）。
- 保留した打鍵の replay を始めるまでの時間は `shipHoldMs` が決める。次の replay が表示までにかかる見込み（`shownEstimateMs`）と catch-up の時間の小さいほうである。見込みは、直前の replay が編集位置の手前に残した process の境界を通ってから wave を出すまでにかかった時間で、caret の手前に process を置いた直後は、表示中の実行がその区間の page にかけた時間である（`#settleFrontier`）。wave が rejected になったら見込みを捨てる。
- 実行ごとの directory（`ship-g<gen>-root-from-<page>` / `-ck<page>` / `-join<page>` / `-cut<page>`）は、表示中の PDF、生きている checkpoint、動いている世代、立ち上げ中の世代（`starting`）のどれにも当たらなくなったら消す（`#sweepSoon`。削除は thread の外で行う）。
- page 境界の fork は、読みかけの通常ファイル（feed unit、`\tableofcontents` が読んでいる `.toc`、`\input` の途中のファイル）ごとに同じ位置の descriptor を fork の前に開き、子がそれを引き継ぐ（`tdomfork.c` の `prepare_read_fds` / `adopt_read_fds` / `close_read_fds`）。Windows は feed unit だけを引き継ぐ。
- feeder または生成中 continuation のために checkpoint 外の1枠を予約する。同じ peer の複数 boundary は1枠として数え、DIE 後の PID は reap 側で追う。
- `close()` は一度だけ動く。二度目からの呼び出しは最初の close の完了を待ち、root の process group に二度 signal を送らない。`open()` は `ensureShim()` と server の listen の後で chain が閉じていないかを確かめ、閉じていれば server を閉じ、root を起動せずに抜ける。`#bootShipping()` は古い chain の `close()` を待った後に engine が閉じていれば、新しい chain を開かない。再起動の途中で `engine.close()` が来ても、server と `ship-g<gen>-ck<idx>` の `lualatex` は残らない。

## 11.8 無効化される場合

hyperref 系の文書では、`\begin{document}` 時点で root process が PDF object を書き、root の PDF が ship 前に開くことがある。この場合、pager 子が page ごとに独立 PDF を lazy open する前提が崩れる。

`shipd.lua` は初回 feeder step で `driver-ship.pdf` の存在を検出すると `SPDFROOT` を送り、shipping chain を止める。`engine-v3.js` はその preamble では shipping を disabled とし、cold canonical が表示を持つ。

## 11.9 server / client

page が ship され SVG として提供可能になると、engine は `onShipPage({page, gen, srcRev})` を呼ぶ。`server.js` はこれを SSE `{kind:'ship', page, gen, srcRev}` として配信する。

client は page ごとに次を比べる。

- cold canonical が現在 source rev に対して fresh か。
- shipping page がその page の dirty rev 以上の `srcRev` を持つか。

使える shipped page が cold canonical より新しければ、`/ship/:n.svg?g=<gen>&r=<srcRev>` を page overlay に使う。

一つの版のページをまとめて差し替えるとき（SSE `ship-wave`、`web/app.js` の `tryCommitShipWaveBatch`）は、波を受けた時点で見えていた対象ページの画像をすべて載せてから、各ページの層を決め直し（`updateCanonState`）、最後に読者の位置を戻す。決め直さなかった間は、波のページは次の canonical compile まで仮の層を上に出したままだった（18 ページの文書で、最後の打鍵から正確な画像まで 16.5 s。決め直すと 1.7 s。tex64-internal #148）。回帰テストは `tests/ship-wave-real.test.js`（製品と同じ設定の server と Live の iframe。host の checkout の隣で手で走らせる）。
- `pages` はその世代の画像を使える範囲で、`changedPages` は再生などで更新した範囲を表す。画像を一括で差し替えるのは `batch.pages` に入れた画面内のページだけである。画像の読み込み中に別のページの patch が届いても、同じ波に属するだけでは遠くの画像を読み込まない（`queueCanonicalImageSwap`）。画面の上下 2 画面分を超えるページは、近づいたときに `canonicalStageObserver` から `updateCanonState` を呼び、その時点の世代を選び直す（`tests/ship-wave-loading.test.js`）。
- `partial` の付いた `ship-wave`（`cutAt` までの page だけを先に見せる wave。11.7 の `onCutWave`）は、画像の URL に `&k=<cutAt>` を付けて同じ世代の wave の画像と区別する（`shipPageSrc`）。同じ世代の wave が届くと、その page は完全な PDF から描き直す。canonical の表示要求は、見えている page が全部 wave の `pages` にあるときだけ満たしたことにする（`tryCommitShipWaveBatch`）。
- `ship-wave` が届いたとき、その revision 以前を対象にした canonical-anchor の overlay は retiring にする（`web/app.js` の `ship-wave` 受信）。overlay は wave の画像がそのページの画像を置き換える DOM 操作の中で外れる（`retireCanonicalAnchorOnPage`）。
- `shipping-exact` の文書（全 page が正確な画像で、打鍵は chain の wave でしか見えない）では、viewer が通り過ぎた revision の `ship-wave` も使う（`web/app.js` の `passedShipWaveShowable`）。差し替えるのは、見えている page のうち、いま出ている画像の revision がその wave より古い page だけである（`pageShowsOlderThan`）。より新しい revision の wave を読み込んでいる間と、canonical-anchor の overlay が出ている間は使わない。通り過ぎた wave では canonical の表示要求を満たしたことにせず（`fulfillCanonicalDisplay` を呼ばない）、`/ship-presented` も送らない。回帰テストは `tests/doc-resync.test.js`。
- 読者の位置を戻すとき、読者がいた page の画像が新しくなって行の位置（glyph）がまだ分からない間は、同じ語が別の page にあってもそこへ動かさない（`web/view-anchor.js` の `locateAnchor`、`web/app.js` の `exactLinePlace` と `stageShipViewAnchor`）。同じ文が各 page にある文書で、差し替えのたびに 1 page ずつ上へずれていた。回帰テストは `tests/view-anchor.test.js`。

## 11.10 テスト

`tests/shipping.test.js` は 3 件である。

| test | 見ているもの |
| --- | --- |
| slice 1 | boot で ship された各 page の text が cold compile と一致する |
| slice 2 | tail edit 後の resume wave が新 source の cold compile と一致し、prefix page の PDF は保持される |
| slice 3 | `CheckpointEngine` 統合で edit 後に `onShipPage` が着地し、`pageSVG()` が SVG を返す |

`tests/ship-cut.test.js` は、合流しない replay が読者の次の page までを先に見せること、その page が同じ本文の compile と一致すること、page 数が変わる編集でも見せること、目次を刷る page を含めないこと、見せない 3 つの場合（後ろの label の page を読む文書、counter を変える編集、replay が目次ファイルを読む場合）を見る。
