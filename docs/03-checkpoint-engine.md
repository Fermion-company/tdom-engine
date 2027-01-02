# 03. チェックポイントエンジン

この章は、現在実行される `engine/checkpoint/engine-v3.js` 周辺の地図である。現行サーバーはこの engine だけを使う。

## 3.1 構成ファイル

| ファイル | 役割 |
| --- | --- |
| `engine/checkpoint/engine-v3.js` | Node.js 側の orchestration。差分 block、checkpoint、page build、exact chunk、opaque/canonical 連携を扱う |
| `engine/checkpoint/daemon.lua` | resident `lualatex` 内で動く Lua daemon。JOB/RENDER を受け、real MVL と metadata を返す |
| `engine/checkpoint/tdomfork.c` | LuaTeX から POSIX `fork()` / `_exit()` / `waitpid()` などを呼ぶ C shim |
| `engine/checkpoint/tdomfork-win.c` | 同じ Lua API を Windows のプロセス複製（`RtlCloneUserProcess`）で実装した shim（3.2a） |
| `engine/checkpoint/forkshim.js` / `forkshim-probe.lua` | 同梱・キャッシュ shim の検査と、必要時の build |
| `engine/checkpoint/pagebuilder.js` | 収穫した node stream からページを組む JavaScript page builder |
| `engine/checkpoint/canonical.js` | full `lualatex` の正本 compile と PDF/SVG/text 取得 |
| `engine/checkpoint/shipping.js` / `shipd.lua` | `TDOM_SHIP=1` で動く任意の増分 canonical 経路 |
| `engine/checkpoint/safety.js` | structured path に入れてよい文書かを判定する |
| `engine/checkpoint/fidelity.js` | glyph 表示と exact chunk の切り替え判定 |
| `engine/checkpoint/mathmap.js` | legacy math font の twin font mapping |
| `engine/checkpoint/mapped-inputs.js` | `\input` を展開してから段落を分割し、複数ファイルにまたがる block の元ソース位置を保持する |

`\input` の前後には段落境界を追加しない。空行・明示的な `\par`・sectioning が block の境界になる。複数ファイルを含む block の `sourceParts` は各テキスト範囲と元ファイル位置を持ち、DOM の `sourceRanges` と個々の `editRegions.source` に変換される。カーソル位置の warming もこの対応で対象 block を解決する。

ShippingChain は root bytes に加えて、現在の静的 expander が実際に読んだ project input の logical path・bytes・read order を revision snapshot に固定する。過去の include cache は snapshot/mirror に持ち込まない。既知の単一 brace-literal `\input` の plain-text 変更だけは、その input を読む root feed unit より前の page checkpoint から再開する。chain 専用 mirror が同じ logical path を immutable bytes で shadow し、変更前 child の input buffer を持つ unit 内 checkpoint は再利用しない。root と child の両方に既存の replay safety profile を適用する。未知 reader、`\include`、複数・削除・構造変更は baseline/canonical へ戻し、旧 shipping generation を新 `srcRev` に付け替えない。

編集 wave のために display-demand canonical を待たせる時間は通常700msである。直近 canonical の実測時間より500ms以上短い場合だけ最大3000msまで延長する。ship が拒否された時点か、この時間を過ぎた時点で待機を解除する。過ぎたあとも ship の replay は続け、全文 compile と並走させて先に完成したほうを表示する。完全PDFの検証、ページ数、出力manifest、source snapshotの各 gateは、時間を過ぎた wave でも省略しない。

`ensureShim` は `engine/checkpoint/prebuilt/tdomfork-<platform>-<arch>.so`、workDir の
`tdomfork.so`、ローカル `cc` の順に試す。同梱版とキャッシュは隣の `.so.sha256` が
現在の `tdomfork.c` の SHA-256 と一致することを確認する。どの経路でも
`lualatex --luaonly forkshim-probe.lua <library>` でロードと全 API（`flush` を含む）を
検査する。同梱版は workDir の一時ファイルにも検査を行い、検査済みのバイナリだけを
rename してから stamp を書く。壊れたキャッシュは削除する。同一 workDir の同時取得は合流する。
同じプロセスで一度通ったライブラリは、ファイルが同じ（inode・大きさ・更新時刻・source の hash）なら次の root では検査し直さない。`server.js` は
起動した時に検査を始めておくので、最初の文書は検査を待たない。

macOS の runtime build は通常の環境で失敗した場合、`xcrun --sdk macosx --show-sdk-path`、
`xcode-select -p` 配下の MacOSX SDK、CommandLineTools の versioned SDK（新しい順）を試す。
明示的な `SDKROOT` がある場合はその選択だけを使う。全体60秒、コンパイル1回15秒、
SDK探索1回2秒、ロード検査1回5秒を上限とし、各試行をログに残す。
`buildPrebuiltShim` は配布ビルド用の入口で、指定された platform/arch のバイナリと source stamp を作る。
macOS 配布用の deployment target は既定11.0（明示指定を優先）とし、runner の OS バージョンに依存させない。
ビルド環境には TeX を要求せず、利用前のロード検査は実際に使う LuaTeX で行う。

Windows の source は `tdomfork-win.c` で、ライブラリの名前は同じ `tdomfork.so`（中身は DLL。`LoadLibrary` は拡張子を指定した絶対パスをそのまま読むので、daemon と各ファイル一覧は全 OS で同じ名前を使う）、同梱版は `prebuilt/tdomfork-win32-x64.so` である。利用者の Windows には C コンパイラが無いので同梱版が通常の経路で、runtime build（`gcc`、`clang`、`cc` の順。MinGW を想定）は配布ビルドと開発機のためにある。Windows の同梱版は置き場所では読み込まず、stamp だけをそこで確かめ、workDir へ写した物を検査して使う（Store の package は `WindowsApps` の下にあり、TeX Live の LuaTeX はそこの file を読めるが library としては読み込めない。「Access is denied」になり、利用者の機械には代わりの compiler が無い）。Windows は実行中の process が読み込んだライブラリを置き換えられないので、workDir の検査済みキャッシュが現在の source と一致すればそれを先に使う（root の再起動時、終了させる前の tree がまだ読み込んでいる）。

shim 取得失敗は `TDOM_SHIM_UNAVAILABLE` と試行結果を持つ例外になる。
`GET /status` の `structuredBootError` は成功時・文書再オープン時に `null`、boot 失敗時に
`{ code, message }`（shim 失敗では `platform`, `arch`, `sourceHash`, `attempts` も含む）を返す。
失敗後は従来どおり opaque 表示を続け、再オープンで structured boot を再試行する。

## 3.2 プロセスモデル

常駐 checkpoint の予算は文書の大きさに追従する。`TDOM_MAX_CHECKPOINTS` は上限で、初回 segmentation は `min(ceiling, blocks + 1)` を使う。canonical が実ページ数を証明した後は `min(ceiling, blocks + 1, canonical pages + 1)` へ縮め、root と1ページあたり最大1本の coverage checkpoint を残す。これにより3ページ15 blockの文書が十数本の resident fork を持ち続けることはない一方、初回組版前に不正確な仮ページ数を予算へ使わない。長い文書はメモリ上限まで持って実測コストで配る。休眠 fork の実コストは fork 以降に活動中 process が書き換えたページ分だけなので、上限はメモリの knob である。骨格は実測コストの等分割で選ぶ（`checkpointKeepSet`）。block のコストは**観測した最小値**（`nextTypesetCost`）で、遅い外れ値（fork の停滞、swap、checkpoint の GC）は無視し、速い標本だけが推定を更新する（旧: 最大値を採っていたため、メモリ圧で 200 ms の段落が 6.7 s と測られると「高コスト block」になって以後の境界が全部動き、grid 充填が動く的を追いかけて 27 回歩いた）。文書全体の block コスト合計を `limit-1` 等分した再生コストごとに境界を置き、単独で重い block（`max(中央値×8, 区間コスト/2)` 以上: TikZ 図や重いユーザーマクロ）はその入口と出口の両方を境界にして、その block 自体の編集も直後の本文の編集もその block を再生しないようにする。枠が余れば最もコストの大きい区間をコスト中点で割り、足りなければ隣接区間の合計が最小になる内側境界（末尾は除く）を落とす。keep set は保持方針であって生成計画ではない: boot walk はその時点までの部分的なコストで計算した境界しか fork で残さず、全 block を測り終えたあとの最終 keep set とはずれる（316 ページ実測: 上限 12 の最終 keep 12 境界のうち 6 に continuation が無く、隣の「惜しい」境界だけが残っていて中盤に 119 block の空白ができ、cold 打鍵が 27 block・6 s を再生した）。そこで **grid 充填 pass**（`pendingChain.kind === 'grid'`）を最低優先の chain work として置く: scheduler は queue が空になり idle gate を過ぎたあと `gridMissing()`（`gridMissingBoundaries`: keep set の境界のうち、直前の resident 境界からの再生コストも、直後の resident 境界までのコストも等コスト区間の 15% を超えるもの。root と文書末は除く。1〜2 block ずれた隣の境界で十分に代替できる境界は追いかけない — コスト標本が更新されるたびに plan が数 block ずれるので、厳密一致を要求すると文書全体を fork し直し続ける）が空でなければこれを積み、各境界へ最寄りの resident 境界から cold walk と同じ消費型 STEP 再生で進む。到達した境界は keep set にあるので fork が残り、cap が隣の惜しい境界を回収する。他の chain work はこれを置き換え（queue が掃けたら再度積む）、打鍵と caret warm、chain lock を待っている isolated rescue の採用（`rescueAdoptWaiting`。画面上のページを直す仕事で、grid は後の cold 編集を速くするだけ）は次の block 境界で止めて（`coldWalking` と同じく kill しない。ただし止まった後の最初の 1 打が向かう境界の block と別のファイルを変えたときは kill する、docs/10 §10.4a）、次の idle gate で続きから再開する。1 pass あたりの境界数は 64 に抑え、コスト標本の更新で keep set が動き続けても空回りしない。shipping bootstrap 中は積まず、bootstrap 終了時に `maintainGrid()` で起こす。queue も grid 需要も無いときは bgTask を即座に settle させる（`#update` は lock を取る前に bgTask を待つので、idle gate 分だけ打鍵が遅れてはいけない）。`TDOM_GRID_FILL=0` で無効化、`/status?grid=1` で checkpoint 実体・keep set・欠落境界・充填統計・高コスト block を確認できる。

常駐骨格は配信の有無にかかわらず、その文書のために空いているメモリ（`engine.memoryFree`。読み方は `available-memory.js`）の `TDOM_CHECKPOINT_MEMORY_FRACTION`（既定 1/2）を使って計画する。配信 chain は同じ数をもう一組持つので（次の段落）、常駐骨格と chain を合わせて空きの全部までを計画し、それを超えない。搭載メモリは使わない: 同じ機械でも、ほかのプログラムが持っている分はその時々で違う。空きは root を起動するたびに `boot-root.js` が読む。読むのは、置き換える前の root が終わったあとである（その tree が持っていた分は新しい root のために空く）。root の起動は待たせず、並行して読む。2 秒以内に答えが無ければ待たない。同じ文書を開いたまま root を起動し直すとき（preamble の編集など）は、前の数より多いときだけ採る。その時点では文書自身の配信 chain や compile がまだ動いていて、その分だけ空きが少なく見えるからである。別の文書に切り替えたとき（`setDocumentContext`）は、読んだ値をそのまま使う。compile が終わるたびにも読み、多いときだけ採る（`raiseMemoryFree`）。このとき、空きが足りずに始めていなかった chain は始める。文書を開いている間は数を下げない: 読み直した空きには自分の fork が持つ分が入っていないので、下げると fork を止めては作り直すことになる。予算を live heap と Windows の clone charge の大きい方で割り、端数を切り捨てた枠数を B とする。メモリ上限は `max(3, B)`。空きが読めなかったときは B を 0 とする。空きが搭載メモリの半分のとき、以前の既定（搭載の 1/4）と同じ値になる。`/status` の `memory`（`free` と 1 個あたりの `heapKb`）で確かめられる。ホスト上限、block 数、確定後のページ数も適用した常駐骨格の上限が M（`maxCheckpoints`）である。heap が未計測ならメモリ上限はかからない。

共有する論理目標は `2 * M`。配信側は resident が使っていない枠から feeder 1 枠を引いた分を使う。live heap による上限がホスト上限を下回る文書では、配信を追加しても常駐骨格 M を削らない。B が 3 以下のときは root と feeder だけを追加する（chain の最小の形。常駐骨格も最小の 3 なので、空きがそれより少なくてもこの形で動く）。空きの全部に文書 1 個分（live heap）も入らないときと、空きが読めなかったときは追加しない。始めた chain の形は、次に始め直すまで変えない。配信を必要とする `shipping-exact` と、Windows の clone charge だけで制限された文書には通常の配信枠を使う。resident root、実行中 JOB の入力と未 materialize continuation、実行中 RENDER/CAPTURE の所有者、edit/render hold は回収しないため、それらが多い間だけ Shipping の frontier 枠を減らす。小さい枠や一時 pin の集中で root と certified base まで目標内に収まらない場合は、正しさを優先して目標を超える。root と certified base は新しい再開 base が実在するまで残す。同じ process が複数 boundary に現れても1個と数え、DIE 済み PID は保持数ではなく reap queue で別に観測する。再開時は保持済み prefix を除いた残枠から tail の保存間隔を決め、最終 `\end{document}` の後には新しい checkpoint を作らない。

root は `lualatex --shell-escape -interaction=nonstopmode driver.tex` として起動される。`--shell-escape` は `tdomfork.c` の共有ライブラリを `package.loadlib` するために使われる。

checkpoint 0 の準備完了は font warmup と初期 GC の後に通知する。初期 GC は 1 回だけ回す（すぐ後の 2 回目は、970 MB の heap で 1 MB しか減らさずに 0.26 秒かかる）。初期本文の最終 JOB で一度回収を完了させ、本文フォントを含む live heap を測る。それ以外の JOB は、その lineage のゴミが自分の実測 live heap を超えるまで Lua の GC をしない（許容量は live heap の `TDOM_GC_GARBAGE_RATIO` 倍、既定 1。最低 64MB、最大 `TDOM_GC_MAX_GARBAGE_MB` 既定 1GB）。full GC は live object の mark byte をすべて書き換えるので、fork した process は checkpoint 同士で共有していた heap（日本語フォントで約 900MB）を丸ごと自分用に複製し、1 回に 0.8〜2.5 s かかる。再生 1 block が残すゴミは約 3MB なので、回収量が複製量を上回るまでは集めない方が速く、メモリも少ない。foreground JOB は許容量の 2 倍まで待つ（ゴミは最大 2GB）。編集の入力 checkpoint は打鍵のたびに fork し直されるので、その子で回収すると毎回同じ GC を払う。打鍵が GC を待たないよう、回収は background の walk が受け持つ。組版だけで 6 s を超えた JOB は、ゴミが上限を大きく超えていない限り回収を後の JOB に回す（engine の JOB timeout 12 s に GC も含まれる）。JOB の実行中は mode によらず collector を止める。collector を再開すると Lua 5.3 はすぐに新しい周回を始め、割り当てのたびに共有 heap へ少しずつ印を付けるので、full GC と同じ複製が lineage のすべての JOB に散らばる。代わりに、block がメイン縦リストへ material を出すたびに使用量を見て、許容量の 2 倍＋256MB を超えていればその場で回収する（Lua を多く使う package の保険。box の中や 1 回の `\directlua` の中では見ない）。その回収は lineage の live heap として記録せず、JOB の末尾で測り直す。luaotfload が cache 読み込みで自分で進める GC は止めない。上限の起点は、自分の実測 live heap と、engine がこの root で測った最大の live heap の大きい方にする（その lineage がまだ読んでいない font は、ゴミでなく live の増加）。root を作り直すと engine 側の値は 0 に戻る。316 ページ実測（同じ負荷の組、`testing/large-typing-20260924/README.md`）: 以前の 64MB 基準では、開く間に full GC が 36 回（計 51.6 s）走り、遠い章への編集 6 回の walk の中で 11 回の GC（1 回 1.0〜2.3 s）を払い、常駐 engine は実メモリ 3.4GB を持っていた。いまの基準では、開く間の GC は 2〜3 回（4.4〜5.1 s）、開く時間は 104〜107 s、walk の中で打鍵側が払う GC は 0 回、常駐 engine は 1.5〜2.2GB になった。ゴミの量と block の組版時間に相関は見られなかった。

macOS の foreground JOB（編集・cold resume・caret warm が待つ JOB。rescue 済み block の @state 継続と、まだ galley の無い block も含む）と Shipping の編集継続は、その worker thread を「読者が待っている仕事」の優先度に上げる（`tdomfork.c` の `set_interactive`）。まず `QOS_CLASS_USER_INITIATED` を求める。ただしアプリが起動した program（engine とその TeX process）では、求めは成功しても thread は default の base priority 31 から動かない（アプリ自身の thread なら 37 になる。macOS 27 で確認）。求めの前後で base priority が上がらなかったときは、同じ幅（+6）を task 内の precedence（`THREAD_PRECEDENCE_POLICY`）で与える。nice の付いた process ではその分だけ低くなり、system が抑えている task（utility 以下）は抑えられたままになる。precedence を 1 度持った thread は class を受け付けなくなるので、戻すのも precedence で行う。fork した子は precedence を引き継がない。そのため JOB ごとに設定し、対話 JOB は checkpoint になった時点で戻す（休んでいる checkpoint と spare は default のまま）。非対話 JOB と Shipping の保存用待機も default にする。打った block を単独で組む ISO compile（`setApart`、rescue になる block を打ったときの cold preview と先行表示の便。docs/10 §10.4v・§10.8）は、`ISO` 命令の末尾に `F` を付けて送り、子が同じ優先度で走る。それ以外の rescue の ISO compile には付けない。Windows と Linux の `set_interactive` は何もしない。

上げ幅は class と同じに留める。ほかのアプリの画面を描く thread（46 以上）より上には行かず、同じ default で走る仕事（engine 自身の canonical・render・背景の walk、ほかの program）より先に CPU をもらうだけである。`TDOM_TRACE_JOB` を付けると、JOB の trace と ISO の `DONE` が実際の base priority を返す。求めが成功するだけでは上がったことにならないので、試験は base priority を見る（`tests/forkshim.test.js`、`tests/reader-priority.test.js`。どちらも macOS でだけ走る）。

実測（10 core、同じ engine で 1 回おきに切り替えて比較）。ほかの仕事で機械が埋まっているとき（load average 10〜13、canonical も並走）、組むのに CPU を 0.2 s 使う block への打鍵は、CPU を待つ時間を含めた TeX の所要が CPU 時間の 1.3〜3.3 倍から 1.1〜1.2 倍になり、打鍵 1 回の応答は中央値で 0.62 s から 0.30 s になった。機械が空いているとき（load average 6）と、組むのが数 ms の block では変わらない。打った block の ISO compile は、CPU を使い続ける仕事を 5 本足したときに中央値 0.27 s が 0.19 s になり、足さないときは揺れの範囲だった。root が preamble を読む間も同じ扱いにする案は、揺れの範囲でしか変わらなかったので入れていない（混んでいるときに延びるのは大半が CPU 時間そのもので、CPU を待つ時間は 1〜3 割）。

```text
Node.js engine
  └─ root lualatex
      ├─ ckpt0
      ├─ ckpt1
      ├─ ckpt2 ...
      ├─ JOB child -> 組版後に次 checkpoint へ昇格
      ├─ CAPTURE child -> JOB が保持した node list を tight PDF に shipout
      └─ RENDER child -> block を再実行して tight PDF を shipout（fallback）
```

checkpoint は「ある block 境界まで処理済みの TeX プロセス」である。OS の copy-on-write `fork()` が TeX 状態の snapshot になるため、マクロ、catcode、counter、font、box register などを JavaScript 側で保存・復元しない。

cold prefix の walk は、直前に自身が作った未保持の continuation に限り `STEP` で進める。さらに、その block が直前の実行で native 成功済みで、deferred・frozen・rescue 中ではないことを必要とする。今回の `STEP` が新たに失敗した場合は、失敗後の TeX 状態を採用せず、残っている最寄りの祖先 checkpoint から通常の `JOB` だけで入力境界を一度再構築してから既存の state fallback を行う。ブロックごとの native 組版、galley/state 検証は従来と同じで、既存の保存状態・編集中の input・描画中の所有者では必ず fork する。保存対象の境界では直前の JOB node list も保持し、未変更の exact neighbor を再組版せず描画できる。

checkpoint の配置は、回収処理を除いた再組版時間で選ぶ。平均的な block に保存枠を集中させず、中央値の8倍かつ全体の再実行費用に対して十分重い block だけ両側を優先し、残りを費用の分位点へ配置する。末尾用の枠は終端の空白・改ページ処理より前、近い明示改ページがある場合は最後の本文ページの冒頭に置く。未測定 block には測定済み中央値を使い、boot の測定進行に応じて配置を更新する。新しい保存先がまだ存在しない間は、近い既存 checkpoint を枠内で残す。各 JOB の完了時に、次の処理に必要な continuation を残して保持数を整理する。

未作成の保存先を既存 checkpoint で代替する際、edit/render 用に別枠で保持する checkpoint は後回しにする。編集中の局所的な保存状態が文書全体の到達性を奪わない。page warming の完了地点も既存の editHold 上限内に残す。既に費用を計測した block の warming は配置費用を更新しないため、古い snapshot からの一時的な font 再読込で大域的な配置が変わらない。

## 3.2a Windows のプロセス複製

Windows には `fork()` が無い。`tdomfork-win.c` は ntdll の `RtlCloneUserProcess` で process のアドレス空間を copy-on-write で複製し、`tdomfork.c` と同じ Lua API（`fork`、`fork_pdf`、`publish_pdf`、descriptor の付け替え一式）をその上に作る。daemon.lua と shipd.lua は OS を区別せず同じ protocol で動く。TeX Live 2026 の Windows 版（`lualatex.exe` は起動用で、本体は同じ process の `luahbtex.dll`、Lua は `lua53w64.dll`、C runtime は UCRT）で確認した。Lua の API と、LuaTeX の FILE と descriptor を持つ C runtime は、ライブラリの読み込み時に host process の module から探す（特定の DLL 名に link しない）。

POSIX の子と違う点と、その扱いは次のとおりである。

- **handle**: 複製先は inheritable な handle だけを受け取る。複製の直前に process の handle を列挙し、File・Directory・Key・Section を inheritable にする。Event、thread pool、ALPC port は親の thread が使うものなので渡さない。
- **引き継がれない共有 view**: Windows は process の起動時に共有 section（subsystem server の静的データ、win32k の共有情報など。Windows 11 24H2 で 5 個、計 1.8 MB）を map するが、これらは複製先に写らない。複製先の kernel32 / user32 はそこへの pointer を持ったままなので、kpathsea が呼ぶ `GetWindowsDirectory` や `GetSystemMetrics` が未 map の番地を読んで落ちる。最初の複製の前に一度だけ「偵察」の複製を作り、親の mapped region のうち自分に無いものを pipe で報告させる。親はそれぞれの写しを持つ。複製先は生まれた直後にその番地を予約し、初めて読まれたときに vectored exception handler が写しを置く。module が増えたときだけ偵察をやり直す。
- **通信**: 複製先では Winsock が使えない（新しい socket も引き継いだ socket も `WSAENOTSOCK`）。daemon と engine は名前付きパイプで話す。`engine/proc.js` の `daemonListenArgs()` が pipe 名を作り、driver には `daemonEndpointLua()` が `'//./pipe/tdom-…'` を渡す。Lua 側は shim の `transport`（LuaSocket の connection のうち daemon が使う `send`・`receive`・`close`・`getfd`・`dirty` を pipe の同期 `ReadFile` / `WriteFile` で実装したもの）を `require('socket')` の代わりに使う。
- **PDF の私有化**: `fork_pdf` は PDF の内容を削除予約付きの一時ファイルへ写し、複製先で `_dup2` して同じ descriptor に付ける。descriptor の探索は host の C runtime の descriptor を走査し、file の同一性（volume と file index）で照合する。
- **終了**: Windows には signal を送れる process group が無い。shim を読み込んだ process（resident root、shipping root）は最初の複製の前に、engine の pid と起動時刻から名前を付けた job（`KILL_ON_JOB_CLOSE`）に入る。最初の root が job を作り、残り続ける唯一の handle を自分を起動した process（engine）へ `DuplicateHandle` で渡す。同じ engine の後の root は名前で開いて入る。複製先は親の job に属するので、engine がどう終わっても tree 全体が終わる。root 自身は handle を持たない（shipping root は文書を組み終えて exit するが、その page checkpoint は生き続ける。root が handle を持つと exit の瞬間に checkpoint が全部終わり、打鍵のたびに baseline からやり直していた）。engine が動いている間に root を作り直すときは、engine が知っている pid を個別に終わらせる。engine は root を detached にしない（libuv が engine と一緒に root を終わらせる）。
- **memory**: Windows は overcommit しない。複製のたびに親の private bytes がそのまま commit に計上される（429 MB の process を 12 個複製して system commit が 5.1 GB 増えた）。daemon は `CKPT` に自分の private bytes を添え、`checkpointMemoryFloorKb()` が live Lua heap とその値の大きい方を checkpoint の予算に使う（予算だけ。shipping chain を止める判定 `#memoryBound()` は全 OS で live heap だけを見る）。
- **できないこと**: 複製先は Windows の subsystem server に登録されていないので、別の program を起動できない（`CreateProcess` が ntdll の中で落ちる）。shell escape で外部 command を呼ぶ block は複製先で組めない。daemon 自身の `renice` と `sleep` は shim の `lower_priority`・`sleep` に置き換えてある。spare continuation と page hint（macOS の page table 問い合わせに依る）は Linux と同じく使わない。

実測（GitHub Actions の `windows-2025`、Windows Server 2025 build 26100、`tools/typing-smoke.mjs`）: 複製 1 回は約 10 MB の process で平均 0.8 ms、110〜140 MB の LuaLaTeX で 6〜8 ms、440 MB で平均 7〜10 ms。2 ページ・16 block の文書で打鍵 1 回の HTTP 往復は中央値 14〜19 ms（engine 内の組版 8〜11 ms）、同じ文書の全文 LuaLaTeX は 470〜650 ms（runner の個体差で実行ごとに動く）。同じ実行の Linux runner では 9〜17 ms と 470〜680 ms。`TDOM_SHIP=1` ほか TeX64 の設定でも、日本語と空白を含む directory の下でも同じ範囲で、shipping chain は打鍵を page checkpoint から再開する。

path の扱い（全 OS 共通）: engine の work directory は利用者の folder の下にあり、空白、和文、`~`（Windows の短い名前）、`%`、`#`、`{`、`}`、連続した空白を含みうる。TeX の source に書いた path は TeX が字句として読むので、これらの文字で壊れる。engine は path を TeX の source に書かない。

- driver の起動: daemon の path と work directory は Lua の file（resident は `tdom-boot.lua`、shipping は `tdom-ship-boot.lua`。`buildDriverBoot`・`luaLiteral`）に Lua の文字列として書き、driver は bare name で `dofile` する（TeX は work directory で起動する）。
- TeX に読ませる file 名: 本文の `tdom-body-<pid>.tex` は process が動いている folder（`lfs.currentdir()`）に書き、相対名 `./tdom-body-<pid>.tex` で読ませる。利用者の folder 名は TeX にも kpathsea にも渡らない。shipping の `feed-uN.tex` は絶対 path のまま渡す（SyncTeX の入力名を work directory からの相対位置で feed に対応付けているため。`shipping.js`）。どちらの名前も 1 文字ずつ category 12 の token にして `tex.sprint` する（`token.create(c, 12)`。空白も 12。`tdom_sprint_name`）。TeX の字句解析を通らないので、どの文字も意味を持たず、連続した空白も減らない。catcode table -2 で文字列として渡すと字句解析は通るため、連続した空白が 1 つになり file が見つからなかった。UTF-8 でない名前だけは -2 の文字列で渡す。絶対 path で渡す feed に残る制約は TeX と kpathsea のもの: `"` は `\input` の名前に入れられない（Windows の file 名には使えない文字）。`$` の後ろが定義済みの環境変数・texmf 変数の名前だと kpathsea が展開する（未定義なら文字のまま）。
- 隔離組版の shipout hook が戻る directory: daemon が入った directory を Lua の変数 `TDOM_JOBDIR` で持つ。
- TeX の主 file（canonical の `canon.tex`、bibliography、style preview）: `-output-directory` の中にあるので bare name で渡す（`texMainFile()`）。LuaTeX は入力 file をまず output directory から探し、directory は option として渡るので字句解析を通らない。log・recorder・SyncTeX に出る名前は従来と同じ full path になる。

Windows 固有: Lua に渡す path は forward slash にする。Poppler の道具は出力 file を ANSI code page で開くので、path に ASCII 以外があるときは最初の file の directory を cwd にして相対 path で渡す（`popplerPaths`。work directory の中の名前は ASCII）。

`closeEngine` と `ShippingChain.close()` は Windows でだけ、tree の全 process が root の log を手放すまで待ってから返る（`releasedByProcesses`。log を rename して戻せるかで確かめる。終わらせた process は数 ms のあいだ file と cwd を持ち続け、その間は呼び出し側が work directory を消せない）。

`engine/fs.js` は Windows でだけ `rmSync`・`unlinkSync`・`renameSync`・`rmdirSync` を「開いている process が居なくなるまで最大 2 s 待つ」ものに差し替える。Windows は開いている file を消せず、終わらせた直後の TeX process は数 ms のあいだ file を持ち続ける（root の再起動が `driver.aux` を消せずに structured boot を落としていた）。`engine/proc.js` は Windows でだけ、子に console window を出させず、`nice -n N cmd` を通常以下の優先度の `cmd` として起動し、`pdftotext` と `pdfinfo` を `pdftocairo` と同じ directory から取る（TeX Live の Windows 版は同名の xpdf の道具を PATH に置く）。

## 3.3 driver.tex の注入内容

`engine-v3.js` の `#driverSource()` は、ユーザーの preamble の後に制御コードを注入する。主な内容は次である。

- `daemon.lua` の読み込みと `tdom_boot()`。
- galley 収穫用 box と geometry 送信。
- `\label`、`\ref`、`\eqref`、`\cref`、`\Cref`、`\cite`、bibliography、toc、float、page style、page numbering などの shim。float は環境ごとではなく `\@xfloat` と `\end@float` で取り込む（figure・table、1 段組の星付き、float.sty の `\newfloat`（algorithm）、newfloat の型、tcolorbox と listings の `float`、rotating の `sidewaysfigure`・`sidewaystable`）。取り込みの始めに `\@xfloat` と同じく `\@fps` と `\@tempcnta`（placement の bit ＋ 32 × `\ftype@<型>`）を置く（amsart の `\@makecaption` は `\@tempcnta` で figure と table を見分け、figure の caption の上にだけ `\abovecaptionskip` を入れる）。twoside の文書の `sidewaysfigure`・`sidewaystable` は aux のページの偶奇で回す向きを決めるので、`\rot@pageref` を包んで印を付け（`tdom_float` の `wait`）、その float の行は canonical-only の帯（`canon`）にして正確な紙面を待つ。回す向きが決まっているもの（option の `figuresright`・`figuresleft`）は印 `s`（`tdom_float` の `side`）を付けて絵で描くが、その絵は奇数ページの余白で作るので、twoside で両側の余白が違う文書の偶数ページではその行を `canon` にする（プレビューはどのページも `\oddsidemargin` で組む。geometry の `evenshift`、`stream.js` の `oddSide`、`display-list.js`）。isolated compile が返す float（下の `defer`・`force`）の絵も同じ（その run は `\evensidemargin` を `\oddsidemargin` にする）。`[H]` は preamble が残した `\@xfloat`（float.sty の分岐）へ渡し（rotfloat の `[H]` の `sidewaysfigure`・`sidewaystable` は `\@HHfloat` がその場で組んで回し、取り込みを通らないので rescue で描く。`[H]` は行に書かれていなくても、`\floatplacement` や包む環境・マクロから来る。そのため取り込みに回すのは、ふつうの float だと示せるものだけにする。block の中に `\begin{sideways…}` と直接書かれ、block のどの group・環境の中にもなく、placement が無いか t・b・p・h・! だけで、文書のどこにも `\floatplacement`・`\restylefloat`・`\newfloat` などの設定、`fps@` や float の内部、floatrow・endfloat、回す向き以外の rotating・rotfloat の option が無く、この環境の名前が preamble と project の package に出てこない（本文では `\begin`・`\end` のほかに出てこない）もの。ほかは ca21f57 と同じく rescue で描き、包む環境・マクロを使う block も rescue にする。`rescue-classifier.js`）、二段組の星付きは LaTeX の経路のまま。実出力の root の子で走る isolated compile は `\@xfloat`・`\end@float`・`\@xdblfloat` を LaTeX のものへ戻す。その run が終わったときに `\@deferlist`・`\@toplist`・`\@botlist` に残っている float（multicol の `figure*` は `\@deferlist` に直接入る）は、remainder の後ろに 1 ページずつ ship し、block の float（`<block>#<n>` の絵）として返す（`tdom_iso_keepfloat`、`iso-result.js`）。`\@deferlist` のものは remainder の始まりで pagebuilder の保留の float に入れ（`defer`）、次のページの `\@startcolumn` が置く。`\@toplist`・`\@botlist` のものは remainder の最初の box の後ろで、そのページの上部・下部にそのまま置く（`force`）。ただし同じ型の前の float が `\@deferlist` に残っている（上部なら `\@midlist`・`\@botlist` にある）ときは、LaTeX の `\@addtonextcol` と同じくそのページの始まりの規則で置き直す（多くは前の float の後ろで保留になる）。そのページの room は run がすでに取っているので、block の room（`roomAt`、`continuationRooms`）はその前に読む。in-chain で失敗した block を rescue に回さず最後の galley を保つかは、galley が float を持つか（名前を知らない float も含む）と、galley の無い block では環境名で決める（`typeset-dispatch.js` `holdsFloats`）。`\ref`・`\pageref` の shim は robust で、hyperref の星付き（`\ref*`。subcaption の `\subref` が使う）も通す。hyperref は draft にしない（リンクの色が colour stack として run に載る。begin-document で開く PDF は boot が fork ごとに複製する）。
- `\cleardoublepage` や jsclasses parity clear の扱い。
- `\@starttoc`、`\bibitem`、`\lbibitem`、`addcontentsline` / `addtocontents` の捕捉。
- geometry、float spacing、footnote rule、header/footer job に必要な値の測定。
- 既知 label/ref の注入。
- font warmup と legacy math twin metrics の取得。
- TeX built-in page builder を眠らせるための設定。

この driver は表示用の structured path で使われる。PDF export の正本は `canonical.js` の full compile であり、この driver の出力ではない。

## 3.4 daemon protocol

通信は localhost TCP（Windows は名前付きパイプ、3.2a）上の行指向 protocol である。JSON payload は長さ付きで送られる。

**Node -> daemon**

| command | 内容 |
| --- | --- |
| `JOB <blockId> <newCkptIdx> <len> <captureToken\|-> <F\|B\|C> <liveFloorKb>` | block を組版し、結果を返して次 checkpoint になる。display math の hot job は node list を世代付きで保持する |
| `STEP` | 同じ walk が作った一時 continuation を次の block へ進める。JOB と同じ引数・結果で、保存用 checkpoint は消費しない |
| `CAPTURE <blockId> <token> <jobDir> <requestId>` | post-block checkpoint が保持する JOB node list を再組版せず shipout する |
| `RENDER <blockId> <jobDir> <len> <requestId>` | block を tight PDF として shipout する |
| `DROP_CAPTURE <blockId> <token>` | exact pixel が不要だった保持 node list を解放する |
| `DIE` | checkpoint を終了する |
| `PING` | 生存確認 |

**daemon -> Node**

| command | 内容 |
| --- | --- |
| `HELLO` | role/index/pid の通知 |
| `GEO` | paper/text/float/footnote などの geometry |
| `TWIN` | twin math font の glyph metrics |
| `GALLEY` | block の node-list 抽出結果 |
| `CKPT` | checkpoint 昇格通知と、その lineage が最後の回収で測った live heap・回収にかかった時間。Windows ではその process の private bytes も添える |
| `FORKED` | 子 process pid 通知 |
| `DONE` | RENDER PDF 完了通知 |
| `CAPTUREMISS` | capture が無い、または編集世代が一致しないため fallback を要求 |
| `PONG` | 生存応答 |

JOB の子だけが `tdom_wait()` から抜け、block source を TeX に読ませる。block source は process が動いている folder（通常は作業ディレクトリ）の子プロセスごとのファイル（`tdom-body-<pid>.tex`）に書き、相対名 `./tdom-body-<pid>.tex` を `\@@input` で読ませる（`tdom_body_input`）。本文を読み終える前に終わった process（新しい編集で止められた、退役した）のファイルは peer の後始末で消す（`peer-accept.js`）。各行は文書を読むときと同じく、読まれる時点で `process_input_buffer` を通るので、本文の命令が途中で登録する callback も後ろの行に効く（LuaTeX-ja の listings は lstlisting の始まりで登録し、和文の字間と色をそこで付ける）。相対名なので作業ディレクトリの path の文字（Windows の短い名前の `~`、`%`、`#`、`$NAME`、`"`、連続した空白）は TeX に渡らない（絶対 path で渡していたときは、名前が変わって file が見つからず、全 block が組めなくて opaque に落ちた）。名前は 1 文字ずつ category 12 の token にして渡す（`tdom_sprint_name`）。読み終えたファイルは消す。書けないときと隔離組版（`inject_raw`）は、従来どおり各行を前もって callback に通して `tex.print()` する。親 checkpoint は待機 loop に残る。

## 3.5 galley

daemon は block を real main vertical list 上で組み、その結果を JSON として返す。galley には、行 box、glue、kern、penalty、insert、float anchor、label/ref、counter state、font metadata が含まれる。

glyph run は同一 font/size/color/baseline shift の連続として送られる。ただし kern/glue で必ず分割されるため、run 内の描画位置は font advance の積み上げで確定する。

large math glyph、OpenType math、PUA/unencoded glyph、PDF literal などは daemon 側で flag され、`fidelity.js` が glyph 表示か exact chunk かを決める。

resident RENDER / CAPTURE と isolated RENDER の PDF は、TeX の論理幅の左右に元の用紙幅だけ余白を持つ。`render-padding.txt` の実測余白を chunk の `xBp` と画像幅へ反映し、文字原点と sourcebox の論理幅を保つ。負の x 座標に描く枠線も PDF 化の時点で失われず、最終的な表示範囲は物理ページが切り取る。

### 3.5a dormant page の積算を block ごとに戻す

resident の TeX は、どの block も高さ `\maxdimen` の 1 枚の page（dormant page）の上で組む。組んだ node は block ごとに取り出す（`harvest_nodes`）が、page builder が持つ積算（`\pagetotal` など page_so_far の一族）は TeX が自分では戻さない（page が「空」に戻らないので `freeze_page_specs` が走らない）。

- `daemon.lua` は取り出しのたびにこの一族を 0 に戻す（`reseed_page`）。**Lua からの代入は効かない**。`tex.pagetotal = 0` は error にならず、何も変えない（LuaTeX 1.24: box 2 つ、代入、box 1 つのあと `\pagetotal` は 3 つ分を返す）。以前はこの代入だけだったので、積算は系統の全 block で増え続けていた。
- 積算が `\maxdimen`（16383 pt。11 pt の本文で 933 行、約 23 ページ）に達すると、page builder が段落の途中で発火し、absorb が文書に無い eject の印を galley に入れる。自前の改ページの無い流れがそれより長い文書は、23 ページごとに 10 行短いページができていた（2,600 段落の 1 ファイル: LuaLaTeX の 191 ページに対して 193 ページ。page 数が違うので viewer は resident のページを出さない。400 段落: 同じ 30 ページだが 23 ページ目から割り付けが違う）。`\clearpage` のある文書（章ごとに改ページする本）は、そこで積算が切れるので当たらなかった。
- 今は TeX 自身の代入で戻す（`reset_page_so_far`: `\pagetotal=0pt` ほかを 1 度だけ定義した macro に入れ、`tex.runtoks` で実行する。その時点の catcode に左右されない）。`TDOM_NO_PAGE_RESET=1` で以前の動作。
- 確認: 2,600 段落の文書で resident の 191 ページすべての先頭行が LuaLaTeX の PDF と一致。`tests/long-flow.test.js`（400 pt の block 60 個: resident のページ数が LuaLaTeX と同じで eject の印が無い。戻さないと 30 個目より後の block に印が付く）。

## 3.6 `#updateInner()` の現行順序

`open()`、`edit()`、`refresh()` は最終的に `#updateInner()` に入る。現在の大きな流れは次である。

1. `safety.js` で document-level unsafe を判定する。unsafe なら opaque path へ行く。
2. preamble hash が変わっていれば root を boot し直す。boot 失敗は opaque demotion になる。
3. `segmentBody()` と `#expandIncludes()` で body を block 列にする。
4. `diffBlocks()` で旧 block 列と新 block 列を比較する。
5. 共通 prefix/suffix に基づき checkpoint を再キー化する。編集 window 内の checkpoint だけを破棄し、suffix 側は `vstale` として残す。
6. nearest checkpoint から foreground 組版を始める。
7. 編集 block と検証 block を組み、`galleyHash` と `stateVec` で収束を判定する。
8. foreground の budget を超える伝播は `pendingChain` に回す。
9. label 消滅、backward reference、toc fixed point を処理する。ただし chain work が pending のときは async pass 側へ送る。
10. page-context-sensitive rescue の offset 変化を queue する。
11. `pagebuilder.buildPages()` で page を組み、`reconcile()` で前回 page を再利用する。
12. header/footer job を schedule する。
13. dirty block の high-fidelity render と deferred chain を schedule する。
14. `canonical.schedule(source, srcRev)` で正本 compile を予約する。

beamer class は frame ごとに実ページ高と output routine を使うため、dormant galley のページ割りを表示できない。safety gate は `shipping-exact` 表示を選び、編集時は直前の canonical slides を保持する。差し替えには完成した Shipping 出力、または新しい canonical を使う。開くときの walk も、この表示の文書では frame の単独の組版（boot rescue）を待たない。測っても画面に出ず、`/open` の応答だけが遅れるため。その分は開いたあとの pump が行う。

beamer は overlay の 1 手ごとに 1 ページを出すので、PDF のページ数は frame の数と一致しない。どのページがどの frame の何手目かは、その run の `.nav` にある `\beamer@framepages` だけが持っている。`slide-map.js` がこれを読み、canonical の世代に `slides`（frame ごとの `from` / `to` / `steps`）として残す。`GET /canonical/slides` がそれを返し、beamer でない紙面では 404 になる。frame の行範囲（`fromLine` / `toLine`）は、root の source にある `frame` 環境の数が `.nav` の frame 数と一致するときだけ順番で対応づけ、`sourcePaired` で有無を示す（`\againframe`、マクロで作った frame、読み込んだファイルの中の frame があると数が合わず、行は付かない）。build-import で取り込んだ世代は `slides` を持たない。

viewer は `web/slide-steps.js` でこの表を使う。frame ごとに、表示中の 1 手（既定は最後の手）を紙面の幅で出し、残りの手をその下に小さく並べる。小さい手を押すと、その手が表示中になる。ページの箱と番号は変えず、class と並び順（CSS grid の `order`）だけを付ける。画面のページ数が表のページ数と違う間（手を増減した直後で、新しい canonical がまだ無いとき）は並べ替えをやめて、ふつうの縦並びに戻す。

小さい手は、表示中の手の横に置いた操作部品で、縦に積んだ紙面の 1 枚ではない。そのため「この高さにあるのは何ページか」を求める箇所（`activePaperPage`、`currentTopPage`、`embeddedViewport`）は小さい手を飛ばす。ページ番号で行き先を指定する経路（`pageEntryFor` を通る goto-page、Jump、handoff）は、先にその手を表示中にしてから移動する。ホストのページ送りは「今のページ ± 1」への goto-page なので、送るたびに同じ frame の次の手がその場で入れ替わり、最後の手の次で次の frame へ進む。

beamer は frame の中身を引数として読み、手ごとに組み直すので、SyncTeX は frame の中の多くの行に記録を持たない。`jumpToSource` は、表が行と対応づいている（`sourcePaired`）とき、frame の中の行からの Jump をその frame のページで答える。行自身の記録がその frame のページを指していればそれを使い、そうでなければ frame の `\end{frame}` の行の記録を使う。枠の位置は frame の単位でしか分からない。viewer は Jump の行き先が小さい手なら、手を切り替えずに、その frame の表示中の手の同じ位置へ行く（`\item<2->` の行の記録は、まだその項目が出ていない 1 手目を指すため）。handoff とページ番号での移動は、名指しされたページを表示中の手にする。

embed 表示では、表示中の手にポインタを乗せると、つかむ取っ手と ↑ ↓ のボタンが出る。押すと viewer は `GET /slides/source`（root の本文と、その本文の slide map。正確な紙面が現在の source のもので、行と対応づいているときだけ答える）を取り、`moveFrame` で隣の frame と入れ替える 1 回の置換を作って、紙面上の直接編集と同じ `edit` メッセージで host に送る。入れ替わるのは 2 つの frame の行だけで、間にある行（空行、`\section`、コメント）は動かさない。frame が自分の行を占有していない（`\begin{frame}` の前や `\end{frame}` の後ろに同じ行の文字がある）ときは動かさない。取っ手をつかんで動かすと、落ちる位置（slide と slide の間、先頭の上、末尾の下）に線が出て、離すとそこへ 1 回の置換で移る（`dropBy` が何個ぶん動くかを決め、`moveFrame` は通り過ぎた frame を 1 つずつ反対へ送る）。紙面の上下の端に寄せると紙面が自分で送られる。Escape か、元の位置の隣で離したときは何も動かさない。送った直後は、frame の手数が変わらない前提で入れ替え後の表を自分で作って並べ直し、次の canonical の表が届いたら置き換える。

同じ帯の複製・追加・削除のボタンは、slide の複製（その後ろに同じ frame）、空の slide の追加（その後ろに `\begin{frame}{}`）、削除で、どれも `slide-steps.js` の `copyFrame` / `addFrame` / `dropFrame` が作る 1 回の置換を同じ `edit` で送る。条件は並べ替えと同じ（frame が自分の行を占有していること）で、最後の 1 枚は消さない。page 数が変わるので、送った直後は古い紙面に古い表を当てたままにし、新しい表は同じ page 数の紙面が来たときに使う（`slideMapAhead`）。host の editor では普通の編集として元に戻せる。

`GET /present` は発表者の画面、`GET /present?view=audience` は聴衆に見せる画面（`web/present.html`、`web/present.js`、純関数は `web/present-core.js`）。発表の位置は page ではなく frame と手で持ち、いまの canonical の slide map に当てて page を読む。だからリハーサル中に前の slide へ行を足しても、発表は同じ slide の同じ手に留まる。発表者の画面は、いまの手、次の手（同じ slide の続きか次の slide か）、その frame の `\note{...}` の本文（`/slides/source` の本文から読む。組版はしない）、経過時間を出す。絵は正確な紙面の `/canonical/N.svg` で、1 秒ごとに `/canonical/slides` を聞いて世代が変わったら差し替える。その間の打鍵は shipping の page（`/ship/N.svg`）で先に出す：`GET /present/events` は完全な wave が来たことだけ（gen、srcRev、page 数）を知らせる stream で、発表の画面は `/events` の viewer にはならない（打鍵ごとの display list を受けない）。wave の page 数が slide map と同じで、map より新しい revision のときだけその page を使う。page 数が違う wave は手か slide の増減なので、どの page がどの手かは次の map が来るまで分からない。そのあいだは正確な紙面のまま待つ。

kkbeamer の動きの再生と編集は `web/kkbeamer/` の部品が行い、`web/present-motion.js` がそれを slide の表示と発表の画面につなぐ。`web/kkbeamer/` は写しで、元は別のリポジトリ kkbeamer（非公開）の `viewer/` にある。ここでは直さず、kkbeamer を直して `tools/tex64-sync.mjs` で書き出す。書き出しは各ファイルの SHA-256 を `SOURCE.json` に残し、`tests/kkbeamer-copy.test.js` が写しと比べる。

動きのある slide では、次の page の分解と SVG の読み込みが同じ thread で走り、再生中の frame を落とす。だから次の page は動きが止まってから用意し、一つ前の page は戻るときのために残す。発表者の画面の「次」は page の切り替わりが終わったときに替える（その後も長く描き続ける page で、前の絵を残さない）。その絵は一つ前の page で止まっているあいだに読んでおく。host は「スライド」の button に pointer か focus が来たら `prepare-slides` を送り、slide の表示に使う page だけを先に分解させる（再生も通知もしない）。

発表者の画面の「この画面でスライドショー」（F5）は、発表者の画面の slide そのものを画面いっぱいに黒地で出す（`#now` の全画面）。送り戻しのキーとクリックはそのまま効き、時計も進む。Esc で発表者の画面に戻る。

発表者の画面の「一覧」（G）は、全 slide を完成した姿（最後の手）で並べ、番号・手数・リハーサルの時間を添える。選んだ slide の最初の手へ発表が移り、ほかの窓もそれに従う。開いているあいだも時計は止めない。

発表者の画面のメモ（`\note{...}`）は Markdown として読み、数式（`$…$`・`$$…$$`・`\(…\)`・`\[…\]`）は KaTeX で組む。数式は Markdown に渡す前に抜き出して印に置き換え（present-core.js `liftMath`）、あとで組んだものに戻す。メモに書かれた HTML は実行せず文字として出す。marked と KaTeX は `web/notes-vendor/` に同梱している（どちらも MIT）。

viewer も同じ BroadcastChannel を聞く：発表の位置が来ると、その slide をその手で表示して見える位置へ送り、slide が替わったときは embed の host に `source`（紙面のクリックと同じメッセージ）でその frame の開始行を見せてもらう。行と root のパスは slide map（`/canonical/slides` の `file`、`fromLine`）から取る。

発表者の画面は、時計が動いているあいだ各 slide にいた時間を数え、slide を離れたとき・止めたとき・窓を閉じたときに `POST /present/timings` で engine に渡す。slide の名前は開始行（`\begin{frame}` の行）と、同じ開始行のうち何番目か（`frameKeys`）。だから並べ替えても、前後に slide を足しても、時間はその slide に付いたままで、見出しを書き換えると離れる。engine はそれを project の `.tex64/rehearsal.json` に書く（`engine/checkpoint/rehearsal-times.js`。root のファイルごとに 1 項目、開いたときに読む。読めないファイルは「時間なし」として扱う。engine 自身の sample には書かない）。もう一度リハーサルした slide は新しい時間に置き換わり、`DELETE /present/timings`（発表者の画面の「時間の記録を消す」）はその root の項目を消す。渡されるたびに `/events` に `present-timings` を流し、viewer は `GET /present/timings` と `/slides/source` から frame 番号ごとの時間を読んで、各 slide の表示中の手の左下に出す。発表者の画面には、開いたときに engine が持っていた時間が「前回」として出る。時計が動いているあいだは、前回の同じ地点との差（`pace`）も出す：時計を動かし始めた slide からいまの slide の手前までの前回の時間と、いまの slide にいる時間（前回かけた時間まで）を足したものを、今回の経過時間から引く。途中に前回の時間がない slide があるとき、開始した slide より前に戻ったときは出さない。同じ engine の窓どうしは BroadcastChannel で位置を揃え、どちらの窓のキーでも両方が動く。embed の viewer では、↑ ↓ と同じ帯の発表のボタンがその slide の表示中の手から発表者の画面を別の窓で開く。そのとき viewer が host から受けた theme（`?theme=`）を渡し、発表者の画面はそれに合わせて明暗を切り替える（渡されないときは OS の設定に従う。聴衆の画面は常に黒）。

structured safety は raw 本文だけでは判定しない。preamble と展開済み project body にある
ローカル定義（`newcommand` / primitive `def` / `let` / `newenvironment` / xparse 系）を軽量 lexer で読み、
`multicols`・`paracol`・`longtable`・`twocolumn` / `onecolumn`・強制列/改ページ・output routine
primitive などの page-building sink への依存を worklist で
固定点伝播する。使用された alias の ordered structural effect を一意に証明できる場合は、元 source
offset 上の virtual event として segmenter へ渡し、隠れた begin/end の内側を atomic layout block にする。
その block は JS page builder ではなく exact rescue / ShippingChain が担当し、preview policy は
`shipping-exact` になる。source/checkpoint は structured のまま保つが、resident page patch は表示せず、
complete replay PDF の ship wave だけを新しい物理ページへ昇格する。証明できない generation は
新しい page tree を公開せず last-known-good を保持し、full canonical を foreground では待たない。
コメント・inline verb・verbatim 系環境は解析対象外である。

foreground verification の現在の初期 budget は、galley divergence 用が 8 block、local state ripple 用が 4 block である。ここを超えた伝播は、編集応答の中で文書末尾まで歩かず async chain に送られる。

## 3.7 checkpoint suffix の扱い

現行実装は「編集位置以降を常に全破棄」ではない。

- 共通 prefix の checkpoint はそのまま残る。
- 共通 suffix の checkpoint は新 index に移され、`vstale` として残る。
- body 中の macro/definition edit や、検証 block で未追跡状態が流れたと判断された場合は suffix を信用せず、async rebuild に回す。
- counter だけが動いた場合は async settle に回す。

`vstale` checkpoint から JOB する場合は、counter、`\prevdepth`、`\if@nobreak`、`\lastskip` などの揮発状態を prelude で補正する。

## 3.8 page builder

`pagebuilder.js` は、daemon から受けた real node stream を page に割る。現在扱う主なものは次である。

- TeX の合法 break point と badness/penalty による page break。
- `\topskip`、`\maxdepth`、`\skip\footins`、footnote rule。脚注区切りの幅・伸縮は各ページの最初の脚注で一度だけ改ページ判断へ計上する。
- LaTeX float placement の主要経路。
- `\newpage` / `\clearpage` などの eject marker。本文の無いページ（box が無い。脚注だけ・上部 float だけのページも）の `\newpage`（-10000）は TeX と同じく捨てる。`\clearpage` の 2 回目の eject（-10001）は `\@doclearpage` と同じに、そのページの上部・下部の float を保留の float の前へ戻し、最小充填なしの float ページですべて出す（脚注があれば先にそのページを `\vfil` 付きで出す）。文書の終わりも `\clearpage` として扱う（`#doClearPage`）。
- `\suppressfloats` と placeins の `\FloatBarrier` は stream の marker（`sf`、`fb`。driver の `\TDOM@floatmark` が置き、harvest は直後の `\lastskip` primer を捨てる）で届き、page builder がその位置で LaTeX と同じに判断する。`\FloatBarrier` は、そのページの下部 float（`[below]` でなければ）か保留の float があれば `\newpage` して見直し、まだあれば `\clearpage`、最後に `\suppressfloats[t]`（`[above]` でなければ）（`#floatBarrier`）。段落の中で読まれた `\suppressfloats` は、読まれた時点のページ（段落の前の材料があるページ）に効くので、`\vadjust` で出した印（`tdom:par:`）を harvest がその段落の `\parskip` の前へ移す（`daemon.lua` `extract_items`）。
- 分割された箱（breakable tcolorbox・longtable など、isolated compile が実ページで割ったもの）。最初の部分は割ったときの入口 offset（`splitOff`）でそのページを埋める。上の本文が伸びて入らなくなっても、新しい offset で割り直した結果が届くまで、その部分は本文域の下端で切って（隠れた行は次の結果で戻る）このページに置き、後ろのページを動かさない。
- 分割された箱の続きのページ。各続きのページで、そのページの上部・下部の float が取る高さ（`\@colroom`）をページごとに記録し（`page.rooms`、`continuationRooms`）、isolated compile はその高さで割る（docs/08）。longtable の改ページはそれ自身の output routine で `\@startcolumn` を通らないので、その改ページ（`lt` の eject）の次のページには保留の float を置かない。
- longtable が終わったページの残り。`\LT@start` は `\@colroom` を `\@colht` から表の foot（`\endfoot`）の高さを引いた値にし、`\vsize` も同じだけ縮める。表の終わりでは foot の box が残っているとき（`\endlastfoot` があるとき）だけ戻すので、`\endfoot` だけの表では、そのページの残りの本文はその短い `\vsize` で割られ、そのページに置く float はその `\@colroom` から数える（表より前に上部へ置いた float の分は数えない）。isolated compile が表の終わりの `\vsize` と `\@colroom` を読み（`tex-templates.js` の `\endlongtable` の包み、`state.json` の `ltend`）、block の末尾の `vsize` 項目で page builder に渡す。差が 0 の組も渡す（foot の無い表も `\@colroom` を `\@colht` に戻すので、同じページの前の表の foot の分はそこで戻る。Astra 第 14 回）。page builder は `\vsize` と `\@colroom` の差（`vsizeOff`）をそのページの間だけ持ち、TeX が `\vsize` を `\@colroom` にする所で 0 に戻す。LaTeX の `\output` は、改ページ（ページが埋まったとき、`\newpage`・`\pagebreak` の penalty -10000）、`\clearpage`（-10001）、float と `\marginpar`（`\end@float` の -10002・-10003。`\todo` も `\marginpar` を使う）のどれでも最後に `\vsize` を `\@colroom` にする（-10004 以下は次の -10002・-10003 までページを保留するだけ）。`\enlargethispage`（`\@kludgeins` への insert）と脚注の insert は output routine を起こさず、`\pagegoal` を変えるだけ。page builder は改ページと `\clearpage` を自身の境界で、float をその宣言の印（`fm`）で、`\marginpar` を resident の absorb が置く印（`tdom:sout`、stream の `sout`）で見る。表と同じ block の後ろの本文に `\marginpar` があれば、isolated compile が表の終わりの後の `\@specialoutput` を数え（`ltend` の 3 つ目の値 1）、`vsize` の後に `sout` を渡す。表の後に `\vsize` がそれ以外の形で変わった run は使わず、その block は正確な紙面を待つ（Astra 第 17 回）。表が終わった後にそのページを ship した run（同じ block の後ろの本文が改ページした）では渡さない。`vsize` と `sout` は、isolated compile がその場所に印を付けられたとき（表の終わりと `\@specialoutput` の時点で組んでいるリストの最後の node に attribute 8125・8126 を付け、harvest が `ltpos`・`soutpos` として読む）は block の中のその位置に置く。末尾に置くと、`\marginpar` の後の行も短い `\vsize` で割られた。このページで後から始まる block を real output で組む isolated compile は、その入口 offset のうち `\@colht` と `\@colroom` の差、`\vsize` と `\@colroom` の差（page builder の `blockShort`）を strut に含めず、run の `\@colroom` と `\vsize` をその分短くして始める（`iso-context.js` の `short`）。strut に含めると、後ろの `\LT@start` や `\marginpar` の routine が戻すはずの高さが本文として残り、段落の最後の行が次のページへ送られた（Astra 第 21 回）。その run がページを ship したときは、1 ページ目が出る前に `\marginpar` や float の routine が高さを戻していれば（routine の前の -10004 の時点で `\vsize` が `\@colroom` と違えば。`state.json` の `p1restore`）、そのページは LaTeX と同じに割られているので、最初の部分の前に `vsize`（差 0）と `sout` を置いて page builder にそのページの column 全体を使わせる（使わせないと、本文域の下端まで切った最初の部分が foot の分だけ入らず、次のページへ送られた）。戻していなければ strut に全部含めて組み直す。その routine が `\@colroom` も変えた（上部・下部に float を置いた）run は使わず、その block は正確な紙面を待つ（`p1float`、`iso-compile.js`）。routine が渡す `\outputpenalty` は routine に入る前の値を使う（`\@addtocurcol` はここに置く float（`[h]`）で 0 にする）。
- raggedbottom / flushbottom の余白と脚注の位置。driver は `\begin{document}` 後に `build/column/outputbox` に割り当てられた plug の定義を読む（`daemon.lua` の `tdom_column_geometry`）。`\@outputbox@attachfloats` と `\@outputbox@appendfootnotes` の順が下部 float と脚注の順になる。脚注の前に `\@textbottom` を移して末尾で無効にするか、脚注より先に `\@outputbox@appendfil` があれば `fnfixbottom=1`。旧形式の `\iffnfixbottom` が真のときも 1 にする。
  - LuaTeX-ja の `floats-footnotes-platex` は下部 float を置き、脚注があるページだけ `\@textbottom` を `\skip\footins` の直前に移す。通常の `\raggedbottom` は従来の `0pt plus .0001fil` を使う。それ以外の定義は driver が glue を測る（`\flushbottom` は伸びなし、または jsclasses の有限の伸び）。`\newpage` などの末尾の伸びは本文の直後に残る。
  - カーネルの `space-*` は下部 float と脚注の両方の前、`floats-space-footnotes` は脚注の前、`footnotes-space-floats` は下部 float の前に、対象があれば `\vfil` を入れる。対象がないときと `floats-footnotes`・`footnotes-floats` では本文末から外した無限伸びの glue を最後に戻す。標準の `footnotes-floats-legacy` は本文直後に戻す。いずれも `\@textbottom` は末尾に残る。
- `\enlargethispage` の本文組版高とstar版の縮小。計測driverはmarkerを記録し、実際に出力するisolated childではLaTeXの元命令を使う。通常ページの紙面高・フッター位置は維持する。
- page boundary snapshot による incremental rebuild と page reuse。

warm/rescue の組版結果が同一でも、chunkの版が変わった場合は表示リストを再生成し、画像と入力座標が参照する版を揃える。

`/warm` は `offset` と任意の `filePath` を受け取り、そのソースファイルに属する block の前後を保持する。子ファイルの offset は子ファイルの本文長と照合し、親ファイルの同じ数値の位置へ置き換えない。`filePath` 省略時は従来どおり root を対象にする。offset 指定の warm が `ready` になり canonical がその時点のソースと一致していれば、サーバはキャレットの block の canonical-anchor 証明材料（ソース行ごとの SyncTeX 候補とページの paint index）を先に取得する。どちらも canonical generation ごとの cache に入り（SyncTeX は `synctex view` の呼び出し 1 回ずつがファイル全体を読み直すため、行数の多い block は編集後の予算内に取れない）、最初の打鍵の証明はそこから読む。

同じページに欠けている exact chunk があれば、その block まで同じ中断可能な chain を準備し、既存の並列数制限付き render pump へ渡す。欠けている block の入口の checkpoint がどれも残っていれば（caret の block の前後の境界も含めて）walk はせず、render だけを頼んで ready を返す（warm は入口で scheduler を止めているので、打鍵が後回しにした chain work はここで scheduler に戻す）。数式のある段落を打っている間は、打鍵のたびにその段落が「最新の本文の画素が無い block」になる。以前は warm が毎回その段落と直後の block（本の見出しで 50〜85 ms）を組み直し、次の打鍵がその block の終わりを待っていた（2 秒ほど打ち続けたあとは 1 打ごとに 22〜68 ms）。walk が要る warm も、連打の間（直前の 2 打の間隔が 400 ms 未満で、最後の打鍵から 400 ms 以内）は始めず、打鍵が止まってから歩く。打ち続けている間に settle が後ろの block を組み直すと、その block の入口の checkpoint が無くなって warm が歩き始め、次の打鍵が 40〜60 ms 待っていた。待っている間に次の打鍵や warm が来れば、その warm は superseded で終わる。単独の 1 打（その前の打鍵が 400 ms より前）の warm は待たせない。`/warm` の `page` 指定はそのページの先頭 block を起点にする。viewer は canonical の表示確定後とスクロール停止後に表示中のページを準備する。入力や文書切替による世代変更は既存の abort 経路で優先される。新しい warm が実行中の warm walk を置き換えるときは、実行中の子を kill せず次の block 境界で止める（replay の STEP 子は walk の唯一の続きで、kill すると再実行分が全部失われる）。止まった walk は到達した境界を editHold に固定し、新しい warm はそこから再開する。止まった後の最初の 1 打は warm の子を kill する（到達分は固定されない。docs/10 §10.4a）。

標準 class option の二段組と本文中の `\onecolumn` / `\twocolumn` は、page builder の結果を表示せず、resident LuaLaTeX の実定義・実列幅による行組みだけを canonical-addressed overlay に使う。option なしで `\begin{document}` の時点で二段組の class（IEEEtran）も同じ扱いにする。boot が報告する `\if@twocolumn`（`tex-templates.js` の geometry の `twocolumn`）を `update-prepare.js` の `bootTwoColumn` に置き、次の boot まで使う。preamble の編集で reboot しても表示面は reset せず、reboot した preamble が 1 段組なら、そのとき reset する（option を外したときと同じ）。本文の途中で二段組になる class（acmart の `\maketitle`）と、`\if@twocolumn` を使わない revtex4-2（ltxgrid）は対象外。列切替時の `\box255` はTeXプリミティブで通常boxへ移してから dormant pageへ戻し、active column mode / width を exit state vector に含める。overlay は編集位置が可視本文 region 内であることと、内部段落なら行数が変わらないことを確認し、TeXのline boxが変化したsuffixだけを物理列上で差し替える。mid-document geometry change と `\balance` は `safety.js` 側で structured path から外れる。margin note は canonical-only block である。footnote は扱うが、TeX と同じ page-spanning split を完全再現する実装ではない。

## 3.9 exact chunk の経路

exact chunk は主に四つの経路から来る。

| 経路 | 内容 |
| --- | --- |
| resident CAPTURE | display math の foreground JOB が既に組んだ node list を post-block checkpoint から copy-free で引き渡し、再組版せず shipout する |
| resident RENDER | warm pre-block checkpoint から block を再実行して tight PDF として shipout する（capture 非対象・miss 時の fallback）。止まった後の最初の打鍵では、CAPTURE できない編集 block に限り、JOB の直後に同じ checkpoint から RENDER を送り、pump はその PDF を切り出す（docs/10 §10.4c） |
| canonical crop | source・SyncTeX・PDFの全行の位置を照合でき、未検証の描画がない場合に限りSVGから切り出す |
| isolated render | standalone `lualatex` で該当 block を compile し、rescue chunk を作る |

resident CAPTURE/RENDER は hot dirty block と async chain で実際に変化した block に寄せられる。大量の cold block を全文 sweep しない。dirty block 数が `TDOM_RENDER_HOT_MAX` を超える場合は hot render を抑制し、cold boot の全 checkpoint に node list を保持しない。

各 resident render は foreground JOB の block id とは別の単調増加 `requestId` を持つ。新しい編集が始まると、実行中の resident render を破棄し、現在の dirty block を空いた lane の先頭へ入れる。破棄した render の block は、新しい編集の cohort の後ろに queue し直す（前の打鍵のページはその画素を待っている。queue に無ければ、その block が次に組版されるまで誰も描かなかった）。孤立 compile は結果を cache として再利用できるため、この preemption の対象外である。fork 通知が cancellation より遅れて到着した場合も `requestId` で識別して子 process を回収する。
render lane の終了時にも queue を再確認する。全 lane が終了判定を済ませてから pumping counter を下げるまでの間に新しい item が入っても、次の打鍵を待たず replacement pump を起動する。

CAPTURE の初期対象は `\[...\]`、`$$...$$`、equation/align/gather/multline 等の display math に限定する。token は source edit ごとに単調増加し、block id と token の両方が一致した場合だけ shipout する。capture child を fork した直後に checkpoint 親の list を解放し、次の JOB child は継承した古い list を組版前に破棄する。graphics、float、breakable box は backend/output-routine state の所有境界が異なるため、従来の RENDER/isolated 経路を使う。

通常driverとisolated rescueの吸収用output routineは、TeXの `\global\setbox...=\box255\relax` で出力boxを専用boxへ移してからLuaで回収する。`\relax` はbox番号の読み取りを終え、代入前に後続の `\directlua` が展開されることを防ぐ。吸収は ship しないので毎回 dead cycle になるが、LuaTeX は `tex.deadcycles` への代入を無視する。回収関数は `tex.sprint('\\deadcycles=0\\relax')` で TeX 自身に戻させ（output routine の中で Lua 呼び出しの直後に実行される）、fork の系列に沿って `\maxdeadcycles` へ積み上がらないようにする。暴走上限（fires > 50）に達した発火では戻さない。isolated rescueの最終回収はpage listとcontribution listの両方を連結し、改ページ直後にcontribution側へ戻った本文も保持する。

通常の `\newpage`・`\clearpage`・`\cleardoublepage` は native の吸収処理で前後の素材と eject marker を保持し、命令名だけでは isolated rescue にしない。`\maketitle` の class 固有出力と、独自 output routine を使う環境は rescue 判定を維持する。

isolated render は idle-gated の低優先度経路である。`rescueQueue` が空、canonical が compile 中でない、直近編集から一定時間が経過、などの条件を見て動く。

## 3.10 HTTP 境界

現行 `server.js` は単一 engine instance を持つ。主要 endpoint は次である。

| route | 内容 |
| --- | --- |
| `GET /` | editor/preview UI |
| `GET /doc` | source、display list、geometry、font manifest、report |
| `POST /edit` | `{start,end,text}` の範囲編集 |
| `POST /open` | source/template で文書を開き直す |
| `GET /dom` | engine 観測用 JSON |
| `GET /canonical/:n.svg?c=<id>` | canonical PDF の page SVG |
| `GET /chunk/:id.svg` | exact chunk SVG |
| `GET /font/:key` | TeX が使った font file |
| `POST /font-fail` | browser font load failure の報告 |
| `GET /canonical.pdf` | 最後に成功した canonical PDF。`?opening=<openRequestId>` はその open が開いている文書の最初の canonical だけ（第13章 §13.4） |
| `GET /pdf` | 現 source を canonical layer で ensure して PDF を返す |
| `GET /events` | SSE |
| `GET /status` | queue/canonical/mode の lightweight status |
