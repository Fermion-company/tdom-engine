from pathlib import Path
D=Path(__file__).resolve().parent
X=D.parent/'probe101'
s=(X/'observe.lua').read_text()
s=s[:s.index('   local hi=')]+s[s.index("   for k in ('language"):]
s=s[:s.index(" if mode=='save'")]
s=s.replace("local function fullscan(prefix)",'''local function serial(x,depth,seen)
   if type(x)~='table' then return type(x)=='number' and tostring(x) or type(x)=='string' and x or type(x)=='boolean' and tostring(x) or type(x) end
   if depth==0 then return '?' end
   local a={}
   for k,v in pairs(x) do a[#a+1]=tostring(k)..'='..serial(v,depth-1) end
   table.sort(a)
   return '{'..table.concat(a,',')..'}'
 end
 local function detail(n)
    local v={}
    while n do
      local e={node.type(n.id),n.subtype or -1,n.width or 0,n.height or 0,n.depth or 0,n.char or 0,n.font or 0,n.kern or 0,n.penalty or 0}
      if n.list then e[#e+1]=detail(n.list) end
      v[#v+1]=table.concat(e,',');n=n.next
    end
    return '['..table.concat(v,';')..']'
 end
 local function fullscan(prefix)''')
s=s.replace("ints(b.id,b.width or 0,b.height or 0,b.depth or 0)","detail(b)")
s=s.replace("local def=token.get_meaning(name)","local def=token.get_meaning(name)")
s=s.replace("add('cs',hex(name),cmd..':'..hex(def))","add('cs',name,cmd..':'..md5.sumhexa(def)..':'..(def:len()<180 and hex(def) or ''))")
s=s.replace("add('cs',hex(name),cmd..':'..tostring(idx))","if cmd~='undefined_cs' then add('cs',name,cmd..':'..tostring(idx)) end")
s=s.replace("if name=='' then","if name=='' or name:find('[%c]') then")
s=s.replace("hex((t.filename or t.name or '?')..':'..tostring(t.size))","hex((t.filename or t.name or '?')..':'..tostring(t.size)..':'..(t.fullname or '')..':'..serial(t.specification and t.specification.features,6))")
s=s.replace("md5.sumhexa(table.concat(ar,','))","md5.sumhexa(serial(row,7))")
s=s.replace("local val=table.concat(rows);put(prefix..'.tsv',val);lap('output')","local val=table.concat(rows);put(prefix..'.tsv',val);lap('output')")
s+="""
 if mode=='test' then
   fullscan('test'..i)
 end
end
"""
(D/'observe.lua').write_text(s)
s=(X/'probe.mjs').read_text()
s=s.replace("doc=D+'/input'","doc=D+'/../probe101/input'").replace("load('input-hashes')","load('../probe101/input-hashes')")
s=s.replace('newckpt==1 or (newckpt>=965 and newckpt<=969)','newckpt==5 or newckpt==15 or newckpt==69 or newckpt==965')
s=s[:s.index(" if(mode==='cap')")]+"""
 await op
 console.log('opened',e.blocks.length,e.mode,e.pages?.length,e.diagnostics.slice(-1))
 console.log(e.blocks.map((b,i)=>/^\\\\chapter/.test(b.text.trim())?i:null).filter(Boolean))
 for (const i of [4,14,68,964])assert(exists(D+'/test'+i+'.json'))
}finally{await e.close()}
"""
(D/'probe.mjs').write_text(s)
