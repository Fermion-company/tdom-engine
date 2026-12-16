// Legacy two-page image producer. It receives the server's consumed
// source, not the editor history used by book.layout in the verifier.
export function legacyImages({source,exact,server}){
  const root=source.root;
  const first=root.indexOf('\n')+1;
  const start=root.startsWith('\\input',first)?root.indexOf('\n\n',first)+2:first;
  const stop=root.indexOf('\n\n$m',start);
  const head=(source.child?source.child+' ':'')+root.slice(start,stop);
  const tail=root.slice(stop+2,root.lastIndexOf('\n\\end')).replaceAll('$','')
    .replace(/\\footnote\{([^}]*)\}/,'*$1').trim();
  const pages=exact==='move'?['header',head+' '+tail]:[head,tail];
  return pages.map((text,i)=>({page:i+1,text,rev:server.engine.srcRev}));
}
