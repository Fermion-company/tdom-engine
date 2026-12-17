from judge import *
def assess(name):
 data=json.load(open(P/'a1'/name/'truth.json'))
 pdf=Path(json.load(open(P/(name+'.cases.json')))['base'])/'main.pdf'
 a={c['key']:c for c in map(json.loads,open(P/'a1'/name/'patches.jsonl'))}
 words=rows(pdf)
 counts=Counter()
 for r in data:
  c=a[r['key']]
  if c['delta']==0:continue
  first=c['first'];step=c['step'];bottom=c['bottom']
  end=float(c['mask']['y'])+c['height']+max(c['delta'],0)
  if end+2*step>bottom:result='edge'
  else:
    prior=[(y+h*.5,h) for x,y,w,h,t in words[c['page']] if y>=62.3 and y+h<first-.49]
    head=max(h for x,y,w,h,t in words[c['page']] if y<=first<y+h)
    first_body=min([y for y,h in prior if h<=head+.49]+[first])
    top=[(y,h) for y,h in prior if y>=first_body]
    result='pass'
    if any(h>head+.49 or h<head*.7 or abs((first-y-h*.25+step/2)%step-step/2)>2 for y,h in top):result='mixed'
  counts[result]+=1
  if not r['paragraphOk']:print(r['key'],result)
 print(name,counts)
assess('b196');assess('b128')
