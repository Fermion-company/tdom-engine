// Projection of the linked stylesheet onto body -> .page -> svg / img.canon.
// No layout engine. Only the selectors and properties of these layers matter.
export function classList(...initial){
  const set=new Set(initial);
  return {set,contains:k=>set.has(k),add:(...ks)=>ks.forEach(k=>set.add(k)),
    remove:(...ks)=>ks.forEach(k=>set.delete(k)),
    toggle(k,on=!set.has(k)){if(on)set.add(k);else set.delete(k);return !!on;}};
}
function predicate(s) {
  const tests=[];
  for(const [,part] of s.matchAll(/:not\(([^)]+)\)/g)){
    const exclude=predicate(part);
    tests.push(n=>!exclude(n));
  }
  s=s.replace(/:not\([^)]+\)/g,'');
  for(const [,name,value] of s.matchAll(/\[([\w-]+)(?:=["']?([^"'\]]+)["']?)?\]/g))
    tests.push(n=>value===undefined?n.attrs?.[name]!=null:n.attrs?.[name]===value);
  s=s.replace(/\[[^\]]+\]/g,'');
  for(const [,name] of s.matchAll(/\.([\w-]+)/g))tests.push(n=>n.classList?.contains(name));
  const tag=s.replace(/\.[\w-]+/g,'');
  if(tag&&tag!=='*')tests.push(n=>n.localName===tag);
  return n=>tests.every(test=>test(n));
}
export function stylesheet(read) {
  if(!/href=["']\/?style\.css/.test(read('web/index.html')))throw Error('style.css not linked');
  const css=read('web/style.css').replace(/\/\*[\s\S]*?\*\//g,'');
  const rules=[];
  for(const [,selectors,block] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)){
    if(!selectors.includes('.page'))continue;
    for(const selector of selectors.split(',')){
      const parts=selector.trim().split(/\s*>\s*|\s+/);
      const at=parts.findIndex(s=>/^\.page\b/.test(s));
      if(at<0||at>1||parts.length>at+2)continue;
      if(parts.length===at+2&&!/^(?:svg|img|\*|\.canon\b|\[data-opening|\[data-reopen)/.test(parts.at(-1)))continue;
      const checks=parts.map(predicate);
      const weight=(selector.match(/[.\[]/g)?.length??0)*100+parts.filter(s=>/^[a-z]/.test(s)).length;
      for(const [,prop,value,important] of block.matchAll(/(?:^|;)\s*(display|visibility|opacity)\s*:\s*([\w.]+)\s*(!important)?/g)){
        rules.push({page:parts.length===at+1,weight:weight+(important?10000:0),prop,value,
          matches:(b,p,n)=>(!at||checks[0](b))&&checks[at](p)&&(!checks[at+1]||checks[at+1](n))});
      }
    }
  }
  if(!rules.length)throw Error('Missing page CSS rules');
  rules.sort((a,b)=>a.weight-b.weight);
  const cache=new Map();
  const hidden=s=>s.display==='none'||s.visibility==='hidden'||s.opacity==='0';
  return (body,page,node)=>{
    if(!page?.isConnected||page.hidden||!node.isConnected||node.hidden)return false;
    const key=[[...body.classList.set],[...page.classList.set],node.localName,
      node.classList?[...node.classList.set]:[],node.attrs['data-opening-hold']!=null,node.attrs['data-reopen']!=null].join('|');
    if(!cache.has(key)){
      const p={},n={};
      for(const rule of rules)if(rule.matches(body,page,node))(rule.page?p:n)[rule.prop]=rule.value;
      cache.set(key,!hidden(p)&&!hidden(n));
    }
    return cache.get(key)&&!hidden(page.style)&&!hidden(node.style??{});
  };
}
