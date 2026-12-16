// Source of truth independent of StreamText, the mirror and the display lists.
export function book(kind='single', number=0) {
  const columns = kind==='columns', child = kind!=='single';
  const word = columns ? 'international' : number ? 'delta' : 'alpha';
  const prefix = '\\begin{document}\n'+(child ? '\\input{child}\n\n' : '');
  const built = {root:prefix+word+'\n\n$m+1$\nNote\\footnote{item}\n\\end{document}',
    child:child ? columns ? 'international' : 'beta' : ''};
  const history = [built], undo = [];
  let cursor = prefix.length+(columns ? 5 : word.length);
  const disk = {...built};
  const current = ()=>history.at(-1);
  const name = number ? 'other'+number+'.tex' : 'main.tex';
  const tsv = (s,y=12,x=10) => '4\n5\t1\t0\t0\t0\t0\t'+x+'\t'+y+'\t42\t10\t100\t'+s;
  const trace = '{1\n'+(columns ? 'x2,1:658000,1184072\nx1,4:21050163,1184072\nx1,4:21050163,2499700\n'
    : 'x1,'+(child?4:2)+':658000,1184072\n')+'}1\n';
  const rows = columns ? [tsv(word),tsv('inter-',12,320),tsv('national',32,320)].join('\n') : tsv(word);
  const body = source => source.root.slice(prefix.length).split('\n\n$m')[0];
  function layout(source, exact='') {
    const line = body(source);
    const tail = source.root.slice(prefix.length+line.length).split('\n\\end')[0]
      .replace(/[$]/g,'').replace('\\footnote{','*').replace('}','').trim();
    const first = (child ? source.child+' ' : '')+line;
    return exact==='move' ? ['header',first+' '+tail] : [first,tail];
  }
  function edit(op,value='K') {
    const was=current();
    let key=op==='child'?'child':'root', start=cursor, length=0, text=value;
    if (key==='child'&&!child) return;
    if (op==='undo') {
      const entry=undo.pop();
      if (!entry) return;
      key=entry.key;
      cursor=entry.cursor;
      history.push(entry.source);
      return {path:key==='child'?'child.tex':name,full:current()[key]};
    }
    if(op==='delete') {
      if(cursor<=prefix.length+1) return;
      length=1;start--;text='';
    }
    if(op==='newline') text='\nnext';
    if(op==='math') start=was.root.indexOf('+1$');
    if(op==='foot') start=was.root.indexOf('}\n\\end{document}');
    if(op==='child') start=was.child.length;
    undo.push({key,cursor,source:was});
    const next={...was,[key]:was[key].slice(0,start)+text+was[key].slice(start+length)};
    history.push(next);
    if(['type','newline','delete'].includes(op))cursor=start+text.length;
    return key==='child' ? {path:'child.tex',full:next.child} : {path:name,changes:[{offset:start,length,text}]};
  }
  return {name,kind,number,child,columns,built,history,disk,current,edit,layout,body,rows,trace,
    file:'/book/'+name,save:()=>Object.assign(disk,current())};
}
export const lists = (doc,source,exact) => doc.layout(source,exact).map((text,i)=>({
  page:i+1,commands:[exact&&i===0 ? {op:'canon',src:'_shipout'} : {op:'glyphs',src:'b'+(i+1),text}]
}));
export const same = (a,b) => a?.root===b?.root && a?.child===b?.child;
