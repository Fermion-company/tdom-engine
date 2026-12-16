from pathlib import Path
import os
new=(Path(os.environ['E'])/'engine/checkpoint/reopen-state.lua').read_text()
old=Path('state.lua').read_text()
s=old[:old.index('local function signature')]+new[new.index('local function signature'):new.index('local function pack')]+old[old.index('local function pack'):]
s=s.replace('local v=scan()\n local stamp','local v=scan()\n if first then write(n..".summary",jenc(v)) end\n local stamp')
s=s.replace(' if first then write(n..".summary",jenc(v)) end\n','\n').replace('end\nend\nreturn function','end\nend\nreturn function')
s=s.rstrip()[:-3]+' if first then write(n..".summary",jenc(v)) end\nend\n'
Path('fresh.lua').write_text(s)
s=Path('probe.mjs').read_text().replace("D=Z+'/b'+process","D=Z+'/c'+process").replace('/state.lua','/fresh.lua')
a=s.index(".replace('if cmd")
b=s.index('if ((newckpt',a)
s=s[:a]+".replace('inject_job(body, false)',()=>\u0060"+s[b:]
s=s.replace("if cmd == 'JOB' and newckpt == -1 and flags == 'V' then", "inject_job(body, false)")
Path('fresh.mjs').write_text(s)
s=Path('verified.mjs').read_text().replace("D=Z+'/b'+process","D=Z+'/c'+process")
Path('freshverify.mjs').write_text(s)
