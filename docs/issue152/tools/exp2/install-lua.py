from pathlib import Path
Z=Path(__file__).resolve().parent
C=Z.parent.parent/'reopen-engine/engine/checkpoint'
p=(Z/'state.lua').read_text()
p=p[p.index('local function hex'):p.index('return function(mode,i,D,jenc)')]
p=p[:p.index('local function write')]+p[p.index('local function delta'):]
p=p.replace("local function apply(file)\n for line in io.lines(file) do","local function apply(data)\n for line in data:gmatch('[^\\n]+') do")
p=p.replace("local keys,ar,log={},{},{}","local keys,ar={},{}").replace("then log[#log+1]=hex(out)\n   else ar[#ar+1]=out end","then\n     -- Wall clock fields belong to startup diagnostics.\n   else ar[#ar+1]=out end").replace("table.concat(ar)),log","table.concat(ar))")
p=p.replace("local t=token.create(name)\n if t.cmdname", "assert(name:match('^r@[%w:._%-]+$') or name=='@svsec' or name=='@thefnmark' or name=='@currentlabel' or name=='@currentHref' or name=='g__mark_tmp_tl')\n local t=token.create(name)\n if t.cmdname")
p="""-- Loaded only in a disposable child. Keep the tokens (including catcodes)
-- of nullary definitions; never execute a serialized meaning or .aux file.
"""+p+"""
local function capture(base)
 local state=scan()
 if not base then return state,signature(state) end
 return pack(delta(base,state))
end

local function restore(body)
 local expected,size,pos=body:match('^(%x+) (%d+)\\n()')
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
"""
(C/'reopen-state.lua').write_text(p)
p=C/'daemon.lua';s=p.read_text()
s=s.replace("        inject_job(body, false)", """        -- Negative continuation slots below -1 belong to the opening
        -- preview only. Ordinary JOB and STEP never enter the restore path.
        if newckpt < -1 and id:match('^reopen%-') then
          if flags:find('P', 1, true) then
            local ok, result = pcall(function()
              local dir = debug.getinfo(tdom_wait, 'S').source:match('^@(.*[/])')
              return dofile(dir .. 'reopen-state.lua').restore(body)
            end)
            if not ok then
              local reason = tostring(result):match('seed$') and 'seed' or 'readback'
              local message = '{"decline":"' .. reason .. '"}'
              conn:send('GALLEY ' .. id .. ' ' .. #message .. '\\n' .. message)
              fk._exit(0)
            end
            body, JOB.body = result, result
          end
          JOB.outlines = flags:find('O', 1, true) ~= nil
        end
        inject_job(body, false)""")
p.write_text(s)
