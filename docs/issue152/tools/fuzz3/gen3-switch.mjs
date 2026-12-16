// A small, fixed coverage prefix followed by stateful random walks. Each
// index owns its own PRNG so changing --count does not change a prefix.
export function generate(seed,index) {
  let x=(seed+Math.imul(index+1,0x9e3779b9))>>>0;
  function rng(n){
    x=(x+0x6d2b79f5)>>>0;
    let t=Math.imul(x^(x>>>15),x|1);
    t^=t+Math.imul(t^(t>>>7),t|61);
    return ((t^(t>>>14))>>>0)%n;
  }
  const pick=arr=>arr[rng(arr.length)],chance=(a,b)=>rng(b)<a;
  const key=()=>pick(['X','Y','Z','Q','P','字','本']);
  const a='type:'+key(),b='type:'+key();
  const probes=[
    ['open',a,'decode','finish','advance'],
    ['open','deny',a],
    [a,'open','decode','exact:move','finish'],
    ['open',a,'decode',b,'finish','advance'],
    ['open',a,'decode','newline'],
    ['open',a,'decode','fail:inner'],
    ['open',a,'decode','fail'],
    ['open',a,'decode','lose','undo','reconnect'],
    ['kind:columns','open',a,'decode'],
    ['kind:child','tabs:root-first',a,'save','open','decode'],
    ['memory:1','tabs:many','open','decode'],
    ['open',a,'decode','finish','refresh','advance'],
    ['open',a,'decode','undo','finish','advance'],
    ['open',a,'decode',b,'finish','tick:2600'],
    ['kind:child','tabs:root-last',a,'save','open','decode','child:Q'],
    ['open','cancel:2','decode:fail','tick:100','request:2','decode:last','tick:500','decode'],
    ['ram:1','memory:1','open','decode:large','request:1','tick:300','decode'],
    ['old-engine','open',a,'decode','finish','advance','reconnect'],
    ['old-host','open',a,'decode','finish','advance','reconnect'],
    ['build:reject','open','math:X','foot:Y','decode','finish','advance'],
    ['open',a,'progress','decode','finish','tick:600','warm','tick:50'],
    ['open',a,'decode','delay',b,'undo','reverse','finish','advance'],
    ['open',a,'decode','drop:reopen-end','finish','advance','reconnect'],
    ['open','pause',a,'switch:child','child:Z','read','decode'],
    ['open','finish',a,'drop:update','advance'],
    ['open','decode','finish','switch',a,'decode','delete','undo','save'],
    ['open','finish','delay',a,'advance',b,'advance','reverse'],
    ['open',a,'decode','finish','advance','math:M','advance','foot:F','advance','delete','undo'],
    ['open','decode','drop:reopen-end','finish'],
    ['open','decode','cancel:2','request:2','decode:fail','tick:100','decode:fail','tick:200','decode:fail',a,'decode'],
    ['open',a,'decode','exact:wait','finish','advance','render'],
    ['open','finish','switch:child','delay',a,'decode','reverse','decode','finish','advance']
  ];
  if(index<probes.length)return probes[index];
  const events=[];
  const add=(...xs)=>events.push(...xs);
  const kind=pick(['single','single','child','child','columns']);
  if(kind!=='single')add('kind:'+kind);
  if(chance(1,5))add(pick(['old-host','old-engine']));
  if(chance(2,5))add('tabs:'+pick(['root-first','root-first','root-last','many']));
  add('ram:'+pick([1,2,4,8,16,32,64]),'memory:'+pick([1,2,4,8]));
  if(chance(1,5))add(pick(['build:reject','build:none']));
  function edit(){
    const op=pick(['type','type','type','type','type','delete','undo','newline','math','foot',kind==='single'?'undo':'child']);
    return ['type','math','foot','child'].includes(op)?op+':'+key():op;
  }
  const before=chance(2,5)?1+rng(3):0;
  for(let i=0;i<before;i++)add(chance(1,2)?edit():'type:'+key());
  if(before&&chance(2,3))add('save');
  if(chance(1,10))add('pause');
  add('open');
  if(chance(1,6))add('deny');
  if(chance(3,4))add(a);
  if(chance(3,5))add('decode');
  if (chance(1,6))add('decode','tick:1500',pick(['reconnect','newline','tick:4000','drop:reopen','cancel:1']), 'request:1','decode:fail','tick:2600');
  let finished=false,switched=false;
  const depth=13+rng(25);
  for(let i=0;i<depth;i++) {
    const choice=rng(100);
    if(choice<13)add(edit());
    else if(choice<23)add('decode');
    else if(choice<32)add(pick(['decode:fail','decode:large','decode:last','request:1','request:2','cancel:1','cancel:2']));
    else if(choice<39)add(pick(['save','tick:100','tick:500','tick:2600','pause','read','deny','warm','progress']));
    else if(choice<65)add(pick(['pause','read','reconnect','drop:reopen-end','drop:update','drop:reopen-end','drop:reopen','drop:any','delay','release','reverse','reconnect']));
    else if(choice<69&&!finished)add('lose',pick(['undo','delete',edit()]),'reconnect');
    else if(choice<72&&!finished)add(pick(['exact:move','exact:wait']));
    else if(choice<88){
      add(pick(['switch','switch:child']));switched=true;finished=false;
    }else if(!finished){
      if(chance(1,6)){add(pick(['fail','fail:inner']));break;}
      add('finish');finished=true;
    }else add(pick(['advance','advance','advance','refresh','render','reconnect']));
  }
  return events;
}
