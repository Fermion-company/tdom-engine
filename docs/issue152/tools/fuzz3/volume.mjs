// Multi-page fixture. Two editable paragraphs per page, each followed by a
// separate, stationary block. Only the source string goes through the host.
const prefix='\\begin{document}\n\n', suffix='\n\n\\end{document}';
const split=source=>source.root.slice(prefix.length,-suffix.length).split('\n\n');
export const id=(page,slot)=>'p'+page+'b'+slot;
const key=i=>id(1+Math.floor(i/4),i%4);
const baseY=(slot,tall=false)=>90+slot*(tall?260:90);
const rowsOf=(text,n)=>Array.from({length:n},(_,i)=>
  text.slice(Math.floor(i*text.length/n),Math.floor((i+1)*text.length/n)));
const normalCount=text=>text.length>100?Math.ceil(text.length/40):2;

export function volume(count,events=[]) {
  const initial=Array.from({length:count*4},(_,i)=>(i%2?'next':'body')+key(i));
  for(const event of events)if(event.startsWith('dense:')){
    const [,p,,length]=event.split(':');
    initial[(p-1)*4]='仮'.repeat(+length-p.length)+p;
  }
  const built={root:prefix+initial.join('\n\n')+suffix,child:''};
  const history=[built],stack=[],disk={...built};
  const current=()=>history.at(-1);
  const trace=initial.map((_,i)=>'{'+(Math.floor(i/4)+1)+'\nx1,'+(3+2*i)+':4604723,'+
    Math.round(65781.76*baseY(i%4))).join('\n')+'\n';
  function blocks(source) {
    let start=prefix.length;
    return split(source).map((text,i)=>{
      const block={start,end:start+text.length,id:key(i)};
      start=block.end+2;
      return block;
    });
  }
  function edit(op,arg) {
    if(op==='undo'){
      if(!stack.length)return;
      history.push(stack.pop());
      return {path:'main.tex',full:current().root};
    }
    const [p,s,a]=arg.split(':'),i=(p-1)*4+2*Number(s);
    if(i<0||i>=count*4||!Number.isInteger(i))return;
    const before=current(),{start,end}=blocks(before)[i];
    const offset=op==='dense'?start:end;
    const text=op==='dense'?'漢'.repeat(+a-String(p).length)+p:a;
    stack.push(before);
    history.push({root:before.root.slice(0,offset)+text+before.root.slice(end),child:''});
    return {path:'main.tex',changes:[{offset,length:end-offset,text}]};
  }
  // Expected text from raw editor input and the layout ticket. This never
  // looks at the renderer, display lists or simulated image bytes.
  function layout(source,placement) {
    const words=split(source), pages=Array.from({length:count},(_,i)=>words.slice(i*4,i*4+4));
    if(placement?.move){
      const {from,to,slot}=placement.move;
      pages[to-1].push(pages[from-1][slot]);
      pages[from-1][slot]='';
    }
    return pages.map(words=>words.join(''));
  }
  return {name:'main.tex',file:'/book/main.tex',built,history,current,edit,disk,count,trace,
    rows:'',number:0,volume:true,blocks,layout,save:()=>Object.assign(disk,current()),
    words:source=>new Map(split(source).map((word,i)=>[key(i),word]))};
}

// Synthetic replacement for the paragraph worker, downstream of the real
// changedLines, indexSheets, page grouping, and upstream of the wire limits.
export function galley(edits,complexity) {
  return edits.map(e=>{
    const text=e.line.slice(0,e.start)+e.insert+e.line.slice(e.end);
    const i=(e.number-3)/2, n=normalCount(text), first=baseY(i%4);
    const lines=rowsOf(text,n).map((text,j)=>({text,y:first+15*j}));
    const glyphs=lines.flatMap(l=>[...l.text].map((_,k)=>[0,71+10*k,l.y]));
    return {x:70,y:first-10,width:460,height:n*15,bottom:760,delta:0,text,lines,glyphs,
      paths:['M 0 0 '+'L 1 1 '.repeat(n>3?complexity:1)+'Z'],
      source:{file:'root',start:e.newOffset,end:e.newOffset+text.length}};
  });
}

// Actual display-list input, including asynchronous placement changes.
export function resident(doc,source,layout) {
  const pages=Array.from({length:doc.count},(_,i)=>({page:i+1,commands:[]}));
  let moved=[];
  const words=split(source);
  for(const [i,text] of words.entries()){
    const p=1+Math.floor(i/4), slot=i%4,tall=words[(p-1)*4].length>100;
    const prev=words[i-1], count=slot%2?1:layout.wrap[key(i)]??normalCount(text);
    const y=slot%2?baseY(slot-1,tall)+15*(layout.wrap[key(i-1)]??normalCount(prev)):baseY(slot,tall);
    const commands=rowsOf(text,count).map((text,j)=>({op:'glyphs',src:key(i),line:j+1,x:71,y:y+15*j,text}));
    if(layout.move?.from===p&&layout.move.slot===slot)moved=commands;
    else pages[p-1].commands.push(...commands);
  }
  if(moved.length)pages[layout.move.to-1].commands.push(...moved.map(c=>({...c,y:c.y+380})));
  for(const dl of pages)if(layout.pending.has(dl.page))
    dl.commands.push({op:'pending-exact',src:'picture'+dl.page});
  return pages;
}
