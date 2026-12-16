-- Loaded only in a disposable child. Keep the tokens (including catcodes)
-- of nullary definitions; never execute a serialized meaning or .aux file.
local function hex(s) return (s:gsub('.',function(c)return string.format('%02x',c:byte())end)) end
local function unhex(s) return (s:gsub('%x%x',function(a)return string.char(tonumber(a,16))end)) end
local function serial(x,d)
 if type(x)~='table' then return type(x)=='number' and tostring(x) or type(x)=='string' and x or type(x)=='boolean' and tostring(x) or type(x) end
 if d==0 then return '?' end
 local a={}
 for k,v in pairs(x) do a[#a+1]=tostring(k)..'='..serial(v,d-1) end
 table.sort(a);return '{'..table.concat(a,',')..'}'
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
local function macro(name)
 local out={}
 token.put_next({token.create('expandafter'),token.new(123,1),token.create(name),token.new(125,2)})
 local tokens=token.scan_toks(false,false)
 assert(#tokens>0,name..' missing tokens')
 for k,t in ipairs(tokens) do
   assert(t.csname~=name,'unexpanded '..name)
   if t.csname then out[k]='s'..hex(t.csname)
   else out[k]=t.command..'/'..t.mode end
 end
 return table.concat(out,',')
end
local function define(name,body)
 assert(name:match('^r@[%w:._%-]+$') or name=='@svsec' or name=='@thefnmark' or name=='@currentlabel' or name=='@currentHref' or name=='g__mark_tmp_tl')
 local t=token.create(name)
 if t.cmdname=='undefined_cs' then token.set_macro(name,'','global');t=token.create(name) end
 local out={token.create('global'),token.create('def'),t,token.new(123,1)}
 for v in body:gmatch('[^,]+') do
   if v:sub(1,1)=='s' then
     local key=unhex(v:sub(2))
     assert(token.is_defined(key),'alias '..key)
     out[#out+1]=token.create(key)
   else
     local a,b=v:match('^(%d+)/(%d+)$')
     assert(a and ({[1]=1,[2]=1,[10]=1,[11]=1,[12]=1})[tonumber(a)],v)
     out[#out+1]=token.new(tonumber(b),tonumber(a))
   end
 end
 out[#out+1]=token.new(125,2)
 tex.runtoks(function()token.put_next(out)end)
end
local function scan()
 local v={}
 for _,k in ipairs({'count','dimen','attribute','toks','glue','muglue','box'}) do
   local get=tex['get'..k]
   for n=0,65535 do
     local val=nil
     if k=='glue' or k=='muglue' then
       local w,s,h,a,b=get(n)
       if w~=0 or s~=0 or h~=0 or a~=0 or b~=0 then val=table.concat({w,s,h,a,b},',') end
     elseif k=='box' then
       local b=get(n);if b then val=detail(b) end
     elseif k=='toks' then
       local t=get(n);if t and t~='' then val=t end
     else
       local t=get(n);if t and t~=(k=='attribute' and -2147483647 or 0) then val=tostring(t) end
     end
     if val then v[k..':'..n]=val end
   end
 end
 local keys=tex.hashtokens()
 for _,s in pairs(keys) do
   if s~='' then
     local t=token.create(s)
     if t.cmdname~='undefined_cs' then
       local val=token.get_meaning(s)
       v['cs:'..s]=t.cmdname..':'..(val and val~='' and val or tostring(t.index))
     end
   end
 end
 for _,k in ipairs({'mode','prevdepth','prevgraf','spacefactor'}) do v['nest:'..k]=tostring(tex.nest[0][k]) end
 for k in ('language leftskip rightskip parfillskip parskip parindent parshape hangindent hangafter baselineskip lineskip lineskiplimit hsize vsize hyphenpenalty exhyphenpenalty tolerance pretolerance emergencystretch adjdemerits looseness doublehyphendemerits finalhyphendemerits linepenalty clubpenalty widowpenalty brokenpenalty interlinepenalty lefthyphenmin righthyphenmin mathsurround catcodetable spaceskip xspaceskip everypar everydisplay everymath everyhbox everyvbox output pagetotal pagedepth pagefillstretch pagestretch pageshrink currentgrouplevel currentgrouptype currentiflevel'):gmatch('%S+') do
   local ok,t=pcall(tex.get,k)
   if ok and (type(t)=='number' or type(t)=='string') then v['param:'..k]=tostring(t)
   elseif ok and type(t)=='userdata' and t.width then v['param:'..k]=table.concat({t.width,t.stretch or 0,t.shrink or 0,t.stretch_order or 0,t.shrink_order or 0},',') end
 end
 v['font:current']=tostring(font.current())
 for n=1,font.max() do
   local t=font.getfont(n)
   if t then v['font:'..n]=(t.filename or t.name or '?')..':'..tostring(t.size)..':'..(t.fullname or '')..':'..serial(t.specification and t.specification.features,6) end
 end
 if luatexja and luatexja.stack then
   for k,row in pairs(luatexja.stack.charprop_stack_table) do
     v['lua:ltj'..k]=md5.sumhexa(serial(row,8))
   end
 end
 return v
end
local function delta(base,now)
 local d={}
 for k,v in pairs(now) do if v~=base[k] then d[k]=v end end
 for k in pairs(base) do if not now[k] then d[k]='-' end end
 return d
end
-- The clock registers are allocated by the class. Ignore only the
-- bindings with the same value as the corresponding kernel clock.
local function signature(v)
 local clock={['cs:c_sys_timestamp_str']=true}
 for _,part in ipairs({'hour','minute','year','month','day'}) do
   local field='cs:c_sys_'..part..'_int'
   local value=(v[field] or ''):match('^char_given:(%d+)$')
   if value then
     clock[field]=true
     local reg=(v['cs:'..part] or ''):match('^assign_int:(%d+)$')
     if reg and v['count:'..reg]==value then clock['count:'..reg]=true end
   end
 end
 local keys,ar={},{}
 for k in pairs(v) do keys[#keys+1]=k end
 table.sort(keys)
 for _,k in ipairs(keys) do
   if not clock[k] then ar[#ar+1]=k..'\0'..v[k]..'\0' end
 end
 return md5.sumhexa(table.concat(ar))
end
local function pack(d)
 local ar={}
 for k,v in pairs(d) do
   local ty,key=k:match('^(%w+):(.*)$')
   if ty=='cs' and v:sub(1,7)=='call:->' then
     local raw=token.get_macro(key)
     assert(raw and v=='call:->'..raw,key)
     ar[#ar+1]='def:'..hex(key)..'\t'..macro(key)
   else ar[#ar+1]=ty..':'..hex(key)..'\t'..hex(v) end
 end
 table.sort(ar)
 return table.concat(ar,'\n')..'\n'
end
local function apply(data)
 for line in data:gmatch('[^\n]+') do
   local ty,name,body=line:match('^(%w+):(%x+)\t(.*)$')
   if #line>0 then
    local k=unhex(name)
    if ty=='def' then define(k,body)
    else
      local v=unhex(body)
      if ty=='count' or ty=='dimen' then tex['set'..ty](tonumber(k),v=='-' and 0 or tonumber(v))
      elseif ty=='glue' then
        local t={};for x in v:gmatch('[^,]+') do t[#t+1]=assert(tonumber(x)) end
        tex.setglue(tonumber(k),table.unpack(t))
      else error(ty..':'..k) end
    end
   end
 end
end

local function capture(base)
 local state=scan()
 if not base then return state,signature(state) end
 return pack(delta(base,state))
end

local function restore(body)
 local expected,size,pos=body:match('^(%x+) (%d+)\n()')
 assert(expected and #expected==32)
 local seed=scan()
 assert(signature(seed)==expected, 'seed')
 local finish=pos+tonumber(size)
 local data=body:sub(pos,finish-1)
 if #data>0 then
   apply(data)
   assert(pack(delta(seed,scan()))==data, 'readback')
 end
 return body:sub(finish)
end

return {capture=capture,restore=restore}
