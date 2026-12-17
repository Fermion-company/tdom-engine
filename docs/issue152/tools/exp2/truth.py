import sys,os,shutil,json,collections
from pathlib import Path
Z=Path(__file__).resolve().parent
R=Z.parent
sys.path.insert(0,str(R/'precision'))
from judge import checkpdf,build,guarded,release,sha256,progress
def verify(n,run):
 f=Z/n
 spec=json.loads((R/'precision'/(n+'.cases.json')).read_text())
 spec['base']=str(R/'prepared/projects'/n)
 src=Path(spec['base'],'main.tex').read_text()
 assert sha256(src.encode()).hexdigest()==spec['sha256']
 cases=[json.loads(t) for t in open(f/'patches.jsonl')]
 assert len(cases)>=600
 groups=collections.defaultdict(list)
 for c in cases:
    if c['reason']=='paint' and c['action']!='demo':groups[c['action']+str(c['group'])].append(c)
 results=[]
 for group,batch in sorted(groups.items()):
    assert len(set(c['ch'] for c in batch))==len(batch)
    lines=src.split('\n')
    def changed(c):
       l=lines[c['num']-1];q=c['pos']
       return l[:q]+c['ins']+l[q+c['drop']:]
    d=R/'precision/a1'/n/'full'/group
    old=(d/'main.tex').read_text().split('\n') if (d/'main.tex').exists() else None
    if old:
       assert all(old[c['num']-1]==changed(c) for c in batch)
       assert len(old)==len(lines)
       changedlines=[(k,a.split(' ')[0]) for k,(a,b) in enumerate(zip(lines,old)) if a!=b]
       assert len({x.split('x')[0] for _,x in changedlines})==len(changedlines)
       assert all((d/('main.'+ext)).exists() for ext in ['pdf','synctex.gz'])
    else:
       d=f/'full'/group
       d.mkdir(exist_ok=True,parents=True)
       for c in batch:lines[c['num']-1]=changed(c)
       expected='\n'.join(lines)
       if not run and not (d/'main.pdf').exists():continue
       if run:
         for ext in ['aux','toc']:shutil.copyfile(Path(spec['base'])/('main.'+ext),d/('main.'+ext))
         (d/'main.tex').write_text(expected)
         build(d,n+'-'+group)
       assert (d/'main.tex').read_text()==expected
    record=checkpdf(n,spec,src,batch,d)
    results+=record
    print(n,group,len(record),'bad',[(c['key'],c.get('problem')) for c in record if not c['paragraphOk']],flush=True)
    (f/'verdict.json').write_text(json.dumps(results,ensure_ascii=False))
 print(n,len(results),'bad',sum(not c['paragraphOk'] for c in results),'max',max(c.get('dx',0) for c in results),max(c.get('dy',0) for c in results),'tail',sum(not c.get('tailOk') for c in results),'prefix',sum(not c.get('prefixSame') for c in results))
if __name__=='__main__':
 if sys.argv[1]=='guard':
  try:
   for n in sys.argv[2:]:
    name=guarded('exp2-truth-'+n,['nice','-n','10','python3','-u',str(Z/'truth.py'),'run',n])
    progress(name+' 追加編集の全文組版と比較を終了。')
  finally:release()
 else:
  for n in sys.argv[2:]:verify(n,sys.argv[1]=='run')
