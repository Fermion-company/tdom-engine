from pathlib import Path
import collections,sys,json,csv
P=Path(__file__).parent
S=sys.argv[1]
dirs=[P/S/'b196',P/S/'b128',*sorted((P/S).glob('f*'))]
def collect(d):
 spec=json.loads((P/(d.name+'.cases.json')).read_text())
 rows={r['key']:r for r in map(json.loads,(d/'patches.jsonl').read_text().splitlines())}
 assert len(rows)==len(spec['cases'])
 t=json.loads((d/'truth.json').read_text())
 assert len(t)==sum(c['reason']=='paint' for c in rows.values())
 by={k:{n:r.get(n) for n in ['num','tag','page','action','reason','oldLines','newLines','shift','first','expected']} for k,r in rows.items()}
 for k,r in by.items():r.update(key=k,book=spec['fixture'],source=d.name,result='declined')
 for r in t:
   assert by[r['key']]['reason']=='paint'
   assert r.get('single') or r.get('prefixSame') or 'unsafe' in sys.argv
   by[r['key']].update(r,result=('wrong' if not r['paragraphOk'] else 'ok' if r['tailOk'] else 'below'))
 return list(by.values())
a=sum([collect(d) for d in dirs],[])
fields=list(dict.fromkeys(k for c in a for k in c if k not in ['actual','preview']))
with (P/S/'all.csv').open('w') as f:
 w=csv.DictWriter(f,fields,extrasaction='ignore');w.writeheader();w.writerows(a)
b=[a[:400],a[400:800],a[800:]]
assert len(b[2])==228,len(b[2])
names=['196 ページ','128 ページ','farm 15 文書']
groups=list(zip(names,b))
def header():
 print('|対象|編集|段落と下部が一致|下部だけ異なる|段落が異なる|見送り|表示率|')
 print('|---|---:|---:|---:|---:|---:|---:|')
def line(name,cases):
 n=len(cases)
 cnt=collections.Counter(c['result'] for c in cases)
 print(f"|{name}|{n}|{cnt['ok']}|{cnt['below']}|{cnt['wrong']}|{cnt['declined']}|{100*(n-cnt['declined'])/n:.1f}%|")
print('# v0.1.36 開き直し直後の段落表示\n')
header()
for name,x in groups+[('全体',a)]:line(name,x)
print()
shown=[c for c in a if c['reason']=='paint']
bad=[c for c in shown if c['result']=='wrong']
if bad:
 print([c['key'] for c in bad])
 if 'unsafe' not in sys.argv:sys.exit(2)
else:
 print('表示した **%d 件で段落の不一致は 0 件**。比較した文字の輪郭は %s 個で、輪郭の差異は 0。各行の文字列、改行位置、行数が一致し、最大の位置差は横 %.4f bp、縦 %.4f bp。'%(len(shown),format(sum(sum(c['exactCounts']) for c in shown),','),max(c['dx'] for c in shown),max(c['dy'] for c in shown)))
print('\n## 編集別の結果\n')
header()
for name,x in groups:
 for key,label in [('insert','途中に 2 字挿入'),('digit','数字 1 字削除'),('grow','1 行分以上挿入'),('shrink','1 行分以上削除')]:
    line(name+'・'+label,[c for c in x if c['action']==key])
print('\n### 段落より下の差\n')
for name,x in groups:
 ok=[c for c in x if c['result'] in ['ok','below']]
 tail=[c for c in ok if not c['tailOk']]
 breaks=[c for c in tail if c['breakChange']]
 print('- %sで段落より下に残る %s グリフを比較。下部だけの差 %d 件中、正規版で同じページに残る後続本文の字列が変わったのは %d 件（増行 %d、減行 %d）、字列が変わらず配置などが異なったのは %d 件。'%(name,format(sum(c['tailGlyphs'] for c in ok),','),len(tail),len(breaks),sum(c['action']=='grow' for c in breaks),sum(c['action']=='shrink' for c in breaks),len(tail)-len(breaks)))
 for action in ['grow','shrink']:
    k=next((c for c in breaks if c['action']==action),None)
    if k: print("  - %s ページの `%s` は %s → %s 行。下部の文字数は仮 %s、正規 %s。"%(k['page'],k['key'],k['oldLines'],k['newLines'],k['tailGlyphs'],k['truthGlyphs']))
print('\n### 見送りの内訳\n')
print('|主な判定|196|128|farm|計|\n|---|---:|---:|---:|---:|')
defs={'checkpoint':'常駐の初期状態なし','unsupported':'編集の範囲・記号が対象外','noAnchor':'行頭の位置なし','split':'元の段落が複数ページ','lineFrame':'段落末尾の行枠を確定できず','paragraph':'段落を一つの範囲に復元できず','location':'本文・ページ・位置の照合不可','background':'背景か位置の取得不可','original':'元の文字、位置または輪郭を再現できず','changed':'編集後の書体・文字・既存行の一致を確認できず','pageEnd':'行数変更時に下端余白不足','verticalGlue':'上側の本文の行送りが不連続','job':'単独組版の結果が対象外','font':'輪郭なし','budget':'予算超過','bounds':'領域外・重なり','viewer':'表示側で辞退'}
for k,v in collections.Counter(c['reason'] for c in a if c['result']=='declined').most_common():
 print('|%s（%s）|%s|%s|'%(defs.get(k,'通常の単独組版対象外'),k,'|'.join(str(sum(c['reason']==k for c in x)) for x in b),v))
print('\n### farm の文書ごとの内訳\n')
header()
for d in dict.fromkeys(c['book'] for c in b[2]):line(d,[c for c in b[2] if c['book']==d])
print()
print('試行ごとの一覧は `precision/'+S+'/all.csv`。描いたパスと照合結果は各文書の `patches.jsonl` と `truth.json` に保存した。')
