from output import *
import statistics
titles=['','日本語変換（12の交代も）','読み込み開始後','太字と強調','文中数式','段落を分けてつなぐ','2段落を往復','貼り付け・範囲削除','取り消し・やり直し','128ページで変換','保存点なし']
lines=[]
def say(text=''):lines.append(text)
S=lambda ms: '—' if ms is None else f'{ms*.001:.3f}'
def ab(a,b,key):
 return ' / '.join(S(r[key])for r in [a,b])
def sec(j):
 return S(j['firstVisible']['delayMs'])
def build(pairs):
 say('# TeX64 開き直しの比較用素材')
 say()
 say('オーナー確認用。A はホスト `9307e6ed` とエンジン `5778e73`、B は `35926b82` と `2b10293`。各場面を別々に実行し、映像の合成・字幕・音声・早送りは加えていない。')
 say()
 say('## 入力から紙面に見えるまで')
 say()
 say('単位は秒。最初の3列は入力から、その後の列は開く操作から。各セルの組は A / B の順。初出は右の紙面に編集結果が見える最初のCDP原画。1・9・10は変換確定、3・4は命令・数式の入力開始、ほかは最初の文字入力または貼り付けを起点にした。通常表示はホストがLiveに切り替えた時刻で、白紙が間に入ると実際の文字の初出より早くなる。')
 say()
 say('|場面（動画）|A 入力→初出|B 入力→初出|入力→通常 A / B|開く→入力 A / B|開く→初出 A / B|開く→通常 A / B|開く→正規の画像 A / B|開く→処理完了 A / B|')
 say('|---|---:|---:|---:|---:|---:|---:|---:|---:|')
 for i,(a,b,drift) in pairs.items():
  link=f'{i} {titles[i]} [A]({i}-A.mp4) [B]({i}-B.mp4)'
  say('|'+ '|'.join([link,sec(a),sec(b),' / '.join(S(z['ordinarySwitchMs']-z['firstVisible']['inputMs'])for z in [a,b]),ab(a['firstVisible'],b['firstVisible'],'inputMs'),ab(a['firstVisible'],b['firstVisible'],'ms'),ab(a,b,'ordinarySwitchMs'),ab(a,b,'canonicalPageMs'),ab(a,b,'processingCompleteMs')])+'|')
 say()
 say('場面7のAで貼った文は表示されなかった。表の28.837秒は貼り付けから削除後の結果が見えるまで。')
 say()
 say('各組1回。各版のJSONは同名のMP4に対応し、開く操作が0 ms。アプリの通常表示への交代から3秒のところまでが動画の範囲。正規の画像と処理完了は録画後も追跡した。正規画像は対象ページで最新原稿版の画像が可視かつ読み込み済みになった画面側の観測値で、CDP原画と数コマずれることがある。完了は同じ版の組版が終わってサーバーが処理中でなくなった観測値。後者は状態照会の間隔だけ遅れうる。秒数は繰り返しの中央値ではない。')
 say()
 say('## 編集時の目印')
 say()
 say('開いてからの秒数。赤丸は原画に見えた開始–終了。時刻差はA・Bで対応する打鍵・変換・編集の実送信時刻差の最大値。選択を含めた最大値も併記。キーの実送信時刻と応答時刻は `inputs` の `ms` と `ack`。日本語はCDPの変換中の文字列を更新し確定。貼り付けはクリップボードを触らず同じ文字列を一括入力した。')
 say()
 say('|場面|Aの紙面|Bの紙面|Bの赤丸|最大時刻差（選択含む）|')
 say('|---|---|---|---|---:|')
 for i,(a,b,drift) in pairs.items():
  stamps=lambda x:'、'.join(S(r['ms'])+' '+r['what']for r in x['visible'])
  times=[S(e['ms'])for e in b['redDot']]
  red='、'.join('–'.join(times[k:k+2])for k in range(0,len(times),2)) or 'なし'
  typing=max(abs(x['ms']-y['ms']) for x,y in zip(a['inputs'],b['inputs']) if x['event']!='selection')
  say(f"|{i}|{stamps(a)}|{stamps(b)}|{red}|{typing} ms（{drift} ms）|")
 say()
 say('場面1の変換開始の実送信はAの0.597秒、Bの0.596秒。Bでは準備が済み次第送る予定を0.540秒に設定した。Aはこの実送信に合わせた。各JSONに予定と実際の両方を残した。')
 say()
 say('### 並べるときのコマ番号')
 say()
 say('MP4先頭を0とした30fpsの番号。初出は対象の字が見えた原画時刻以降の最初のコマ。交代は通常表示で本文が見えた最初のコマ。場面12には場面1を使用。各行のJSONにキーごとの時刻も記載。')
 say()
 say('|場面とJSON|A 初出|B 初出|A 交代|B 交代|B 赤丸の開始–消失|')
 say('|---|---:|---:|---:|---:|---|')
 for i,(a,b,drift) in pairs.items():
  ordinary=lambda x:next(e['mp4Frame'] for e in x['visible']if e['ms']>=x['ordinarySwitchMs']-40)
  dots=[str(q['mp4Frame']) for q in b['redDot']]
  ranges='、'.join('–'.join(dots[k:k+2])for k in range(0,len(dots),2))or 'なし'
  say(f"|{i} [A]({i}-A.json) [B]({i}-B.json)|{a['firstVisible']['mp4Frame']}|{b['firstVisible']['mp4Frame']}|{ordinary(a)}|{ordinary(b)}|{ranges}|")
 say()
 say('## 映像で確認した挙動と不具合')
 say()
 say(Path('notes.md').read_text() if Path('notes.md').exists() else '')
 say('### 通常表示への交代付近で紙面が白くなった区間')
 say()
 say('前回のPDFが最初に出る前は除いた。CDPで紙面本文の領域を追って文字がなくなった時刻から、次の文字を確認した時刻までを示す。操作中の編集欄は表示されたまま。原画は表示が変化したときの採取なので、間隔は観測された値。30fpsのコマ境界の間で終わると動画には残らない。')
 say()
 say('|場面|A 原画の秒区間・長さ・動画コマ数|B 原画の秒区間・長さ・動画コマ数|')
 say('|---|---|---|')
 for i,(a,b,_)in pairs.items():
  text=lambda x:'、'.join(f"{S(s['startMs'])}–{S(s['endMs'])}（{s['durationMs']:.1f} ms、{len(s['mp4Frames'])}コマ）"for s in x['blank']) or '検出なし'
  say(f'|{i}|{text(a)}|{text(b)}|')
 say()
 say('## 撮り方と検査')
 say()
 say('各回とも専用プロファイルの非表示Electron窓を使った。メインのWebContentsだけをCDPで録画し、論理1600×1000、原画3200×2000。左がエディタ、右が紙面。別のアプリ、OSの画面、物理ディスプレイ、マイクは取得していない。PDFは両版とも同じ位置に合わせた。代用本は196ページの101ページ、場面9は128ページの69ページ。場面10は作業用の複製から章頭の保存データだけを外し、前回のPDFとBuildの記録は残した。')
 say()
 say('収録の間は使用中の印を置き、エンジンは同時に1本、上限は8。採用した20回はすべて蓋を開けて電源に接続し、実行前後の低電力モードと睡眠履歴、負荷、各回の描画頻度を記録した。開く前に同じ窓の中でPDFビューアとLiveの画面を2秒測定し、実際の文書のLiveでも再確認した。撮影対象はTeX64のアプリ内のみ。PDFの表示倍率は92%。')
 say()
 flat=[r for a,b,d in pairs.values() for r in [a,b]]
 if flat:
  say('1分負荷は %.2f〜%.2f、事前描画の毎秒の最小は%d回。' % (min(r['conditions']['load1']for r in flat),max(r['conditions']['load1']for r in flat),min(min(s['first'],s['second']) for r in flat for s in r['frameRate']['preflight'].values())))
  media=[j['media'] for j in flat if j['media']]
  if media:
   say('H.264・30fpsの%d本、計%dコマを全編デコード。各コマのPTSを検査し、画面の変化がない間も実時間どおり直前の原画を保持。表示時刻以下の最新の原画を採用し、元の映像を補間しない。各動画の末尾と通常表示＋3秒の差は最大%.2f ms。' % (len(media),sum(m['framesDecoded'] for m in media),max(m['endDifferenceMs'] for m in media)))
 say()
 say('画面が白くなる区間と字幕を付ける位置を追えるよう、同名のJSONに、原画を切り替える時刻とコマ番号を残した。採用した20本で対応する入力の時刻差は最大3 ms、選択操作を含めて最大13 ms。')
 say()
 say('### 撮り直しと観測上の制約')
 say()
 say(Path('retake.md').read_text()if Path('retake.md').exists()else '')
 say('全区間で毎秒30枚の異なる画面が描けたことまでは保証しない。CDPで採れなかった表示やフレーム間の変化を後から検出することはできない。')
 say()
 say('### JSONの使い方')
 say()
 say('- `visible` は原画照合済みの変化。msはCDPの表示時刻、mp4Frameは0始まり、mp4Msはその時刻以後の動画の最初のコマの時刻。selectedがfalseの場合、30fpsのコマ境界までに新たな原画に変わった。実際に映る原画の番号はpresentedRawFrame。')
 say('- `provisionalFirstMs` は仮の段落の初出（出なかった場合はnull）。`previewDom` は仮の段落を載せた画面側の検出、`redDot` は赤丸の原画、`redDotDom` はその画面側の検出。切り替え時刻は `ordinarySwitchMs`、正規の画像は `canonicalPageMs`、処理完了は `processingCompleteMs`。')
 say('- `headingDisplacement` は節見出しの位置の変化。原画の座標で右と下が正。`timeline` は原画が入れ替わるたびのコマ・時刻の対応表。`blank` は原画の白紙と動画での該当コマ。`events` は録画後を含む観測列。`conditions`、`frameRate`、`media` に機械の状態、描画頻度、動画の検査結果を記録した。')
 Path('README.md').write_text('\n'.join(lines)+'\n')
if __name__=='__main__':
 pairs={i:pair(i)for i in range(1,11) if all(f'{i}-{v}' in read('takes/marks.json') and Path(f'{i}-{v}.take').exists() for v in 'AB')}
 build(pairs)
