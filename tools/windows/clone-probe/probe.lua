-- probe.lua — what a clone of a running LuaTeX can and cannot do on Windows.
-- Run as `luahbtex --luaonly probe.lua` (the battery) and from probe.tex
-- (clones of a TeX run that each finish their own document).
local DLL = os.getenv('TDOM_PROBE_DLL')
local PIPE = os.getenv('TDOM_PROBE_PIPE')
local TCPPORT = tonumber(os.getenv('TDOM_PROBE_TCP'))
local DIR = os.getenv('TDOM_PROBE_DIR')

local loader, lerr = package.loadlib(DLL, 'luaopen_tdomfork')
if not loader then
  io.stderr:write('PROBE loadlib failed: ' .. tostring(lerr) .. '\n')
  os.exit(3)
end
local fk = loader()
if type(fk) ~= 'table' then
  io.stderr:write('PROBE the library returned ' .. type(fk) .. '\n')
  os.exit(4)
end
fk.set_trace(DIR .. '/trace.log')
fk.set_inherit(tonumber(os.getenv('TDOM_PROBE_INHERIT') or '0'))

local ROLE = 'root'
local pipe = nil

local function T(msg)
  fk.trace(string.format('[%d %s] %s', fk.getpid(), ROLE, msg))
end

local function say(msg)
  T(msg)
  if pipe then fk.pipe_send(pipe, string.format('%s %d %s\n', ROLE, fk.getpid(), msg)) end
end

local function connect_pipe()
  local h, err = fk.pipe_connect(PIPE)
  if not h then
    T('pipe_connect failed ' .. tostring(err))
    return false
  end
  pipe = h
  return true
end

local function step(name, f)
  T('BEGIN ' .. name)
  local ok, a, b = pcall(f)
  say(string.format('STEP %s %s %s %s', name, ok and 'OK' or 'FAIL', tostring(a), b ~= nil and tostring(b) or ''))
  return ok
end

-- Run f in a clone of this process and wait for it. A step that hangs or
-- kills its process costs only that clone.
local function isolated(name, f, limit)
  fk.flush()
  local t0 = fk.now()
  local pid, status = fk.fork()
  if pid == 0 then
    ROLE = ROLE .. '/' .. name
    T('clone alive')
    pipe = nil
    local connected = connect_pipe()
    local ok = connected and step(name, f)
    fk._exit(ok and 0 or 1)
  end
  if pid < 0 then
    say(string.format('ISOLATED %s FORKFAIL status=%08x', name, status or 0))
    return false
  end
  local forkms = fk.now() - t0
  local code = fk.wait(pid, limit or 20000)
  if code == nil then
    fk.kill(pid)
    say(string.format('ISOLATED %s HANG pid=%d forkms=%.2f', name, pid, forkms))
    return false
  end
  say(string.format('ISOLATED %s exit=%d pid=%d forkms=%.2f totalms=%.1f', name, code, pid, forkms, fk.now() - t0))
  return code == 0
end

local function mem_line()
  local ws, private, commit, limit = fk.mem()
  return string.format('ws=%dKB private=%dKB sysCommit=%dMB sysLimit=%dMB', ws, private, commit // 1024, limit // 1024)
end

-- ------------------------------------------------------------- Lua only

local function battery()
  local socket = require('socket')
  kpse.set_program_name('luahbtex')
  say('INFO ' .. fk.info())
  say('INFO threads=' .. fk.threads() .. ' handles: ' .. tostring(fk.handles()))
  say('INFO ffi=' .. type(ffi) .. ' ' .. mem_line())
  local tcp = assert(socket.connect('127.0.0.1', TCPPORT))
  tcp:setoption('tcp-nodelay', true)
  tcp:settimeout(8)
  assert(tcp:send('root-tcp-hello\n'))
  step('root-tcp-echo', function()
    assert(tcp:send('ECHO 200 root-tcp\n'))
    return assert(tcp:receive('*l'))
  end)
  say('INFO after winsock threads=' .. fk.threads() .. ' handles: ' .. tostring(fk.handles()))

  isolated('alive', function() return fk.getpid() end)
  say('INFO ' .. fk.lost())
  isolated('lua-alloc', function()
    local t = {}
    for i = 1, 300000 do t[i] = ('x'):rep(100) .. i end
    t = nil
    collectgarbage()
    return collectgarbage('count')
  end)
  isolated('io', function()
    local p = DIR .. '/clone-io.txt'
    local f = assert(io.open(p, 'w'))
    f:write('hello\n')
    f:close()
    local g = assert(io.open(p))
    local s = g:read('a')
    g:close()
    assert(s == 'hello\n')
    assert(lfs.chdir(DIR))
    assert(lfs.mkdir(DIR .. '/made-by-clone') or lfs.attributes(DIR .. '/made-by-clone'))
    return lfs.currentdir()
  end)
  isolated('stdout', function()
    io.stdout:write('PROBE clone stdout line\n')
    io.stdout:flush()
    io.stderr:write('PROBE clone stderr line\n')
    return true
  end)
  isolated('kpse', function()
    return tostring(kpse.find_file('article.cls')), tostring(kpse.find_file('lmroman10-regular.otf', 'opentype fonts'))
  end)
  isolated('time-env', function()
    return os.time() .. ' ' .. os.clock(), tostring(os.getenv('PATH') ~= nil) .. ' ' .. os.date('%H:%M:%S')
  end)
  isolated('tmpname', function()
    local n = os.tmpname()
    os.remove(n)
    return n
  end)
  isolated('pipe-wait', function()
    assert(fk.pipe_send(pipe, 'ECHO 400 pipe-reply\n'))
    return assert(fk.pipe_recv_line(pipe))
  end)
  isolated('tcp-new', function()
    local c = assert(socket.connect('127.0.0.1', TCPPORT))
    c:settimeout(8)
    assert(c:send('ECHO 400 tcp-new\n'))
    local line = assert(c:receive('*l'))
    c:close()
    return line
  end)
  isolated('tcp-inherited', function()
    assert(tcp:send('ECHO 400 tcp-inherited\n'))
    return assert(tcp:receive('*l'))
  end)
  -- does a clone's socket traffic disturb the parent's blocking receive?
  step('crosstalk-tcp', function()
    fk.flush()
    local pid = fk.fork()
    if pid == 0 then
      ROLE = ROLE .. '/talker'
      pipe = nil
      connect_pipe()
      local ok, err = pcall(function()
        fk.sleep(200)
        local c = assert(socket.connect('127.0.0.1', TCPPORT))
        c:settimeout(8)
        for i = 1, 5 do
          assert(c:send('ECHO 60 talk' .. i .. '\n'))
          assert(c:receive('*l'))
        end
      end)
      say('STEP talker ' .. (ok and 'OK' or 'FAIL ' .. tostring(err)))
      fk._exit(ok and 0 or 1)
    end
    local t0 = fk.now()
    assert(tcp:send('ECHO 1500 parent-waits\n'))
    local line, err = tcp:receive('*l')
    local waited = fk.now() - t0
    local code = fk.wait(pid, 10000)
    assert(line == 'parent-waits', tostring(line) .. ' ' .. tostring(err))
    assert(waited > 1300, 'returned early after ' .. waited .. ' ms')
    return string.format('waited=%.0fms', waited), 'talker=' .. tostring(code)
  end)
  isolated('loadlib', function() return fk.loadlib_test('winhttp.dll') end)
  isolated('windir', function() return tostring(os.getenv('WINDIR')), fk.loadlib_test('kernel32.dll') end)
  isolated('os.execute', function() return tostring(os.execute('cmd /c exit 3')) end)
  isolated('popen', function()
    local p = assert(io.popen('cmd /c echo popen-ok'))
    local s = p:read('a')
    p:close()
    return (s:gsub('%s+$', ''))
  end)
  isolated('normal-exit', function()
    say('STEP normal-exit-before OK')
    os.exit(0)
  end)

  -- a clone of a clone of a clone ...
  step('chain', function()
    local depth, max = 0, 40
    while depth < max do
      fk.flush()
      local pid = fk.fork()
      if pid < 0 then error('fork failed at depth ' .. depth) end
      if pid ~= 0 then
        local code = fk.wait(pid, 60000)
        if depth == 0 then
          assert(code == 0, 'chain exit ' .. tostring(code))
          return 'depth ' .. max
        end
        fk._exit(code or 99)
      end
      depth = depth + 1
      ROLE = 'chain' .. depth
    end
    pipe = nil
    connect_pipe()
    local f = assert(io.open(DIR .. '/chain-leaf.txt', 'w'))
    f:write('leaf at depth ' .. depth .. '\n')
    f:close()
    say('STEP chain-leaf OK depth=' .. depth .. ' ' .. mem_line())
    fk._exit(0)
  end)

  -- what one clone costs
  local function fork_cost(label, n)
    local total, worst = 0, 0
    for _ = 1, n do
      fk.flush()
      local t0 = fk.now()
      local pid = fk.fork()
      if pid == 0 then fk._exit(0) end
      local ms = fk.now() - t0
      total = total + ms
      if ms > worst then worst = ms end
      fk.wait(pid, 10000)
    end
    say(string.format('COST %s forks=%d avg=%.2fms worst=%.2fms %s', label, n, total / n, worst, mem_line()))
  end
  fork_cost('small', 100)
  HOLD = {}
  for i = 1, 2000000 do HOLD[i] = ('y'):rep(100) .. i end
  fork_cost('plus-2M-strings', 30)
  -- commit charge of clones that stay alive untouched
  step('resident', function()
    local before = { fk.mem() }
    local pids = {}
    for i = 1, 12 do
      fk.flush()
      local pid = fk.fork()
      if pid == 0 then
        fk.sleep(4000)
        fk._exit(0)
      end
      pids[i] = pid
    end
    local after = { fk.mem() }
    for _, pid in ipairs(pids) do fk.kill(pid) end
    return string.format('12 clones: sysCommit %dMB -> %dMB', before[3] // 1024, after[3] // 1024),
      string.format('private=%dMB', before[2] // 1024)
  end)
  step('root-after', function()
    assert(tcp:send('ECHO 100 root-after\n'))
    return assert(tcp:receive('*l'))
  end)
  say('INFO ' .. fk.lost())
  say('BATTERY_DONE')
end

-- ------------------------------------------------------------- inside TeX

local LEVEL, MAXLEVEL = 0, 6

function probe_tex_start()
  connect_pipe()
  say('INFO ' .. fk.info())
  say('INFO tex threads=' .. fk.threads() .. ' handles: ' .. tostring(fk.handles()) .. ' ' .. mem_line())
end

-- Each level clones itself; the clone moves to its own directory, typesets
-- more (new fonts), clones again. Every level then finishes its own PDF.
function probe_checkpoint()
  if LEVEL >= MAXLEVEL then
    say('TEX leaf ' .. mem_line() .. ' ' .. fk.lost())
    return
  end
  fk.flush()
  local t0 = fk.now()
  local pid, status = fk.fork()
  if pid == 0 then
    LEVEL = LEVEL + 1
    ROLE = 'L' .. LEVEL
    pipe = nil
    connect_pipe()
    assert(lfs.chdir(DIR .. '/c' .. LEVEL))
    say('TEX clone alive in ' .. lfs.currentdir())
    tex.print(string.format(
      '\\fontsize{%d}{%d}\\selectfont Level %d text, \\textit{italic %d}, \\texttt{mono %d}, \\textsf{sans}. $x_%d^2$\\par' ..
      '\\directlua{probe_checkpoint()}',
      10 + LEVEL, 13 + LEVEL, LEVEL, LEVEL, LEVEL, LEVEL))
    return
  end
  if pid < 0 then
    say(string.format('TEX FORKFAIL level=%d status=%08x', LEVEL, status or 0))
    return
  end
  local forkms = fk.now() - t0
  local code = fk.wait(pid, 180000)
  if code == nil then fk.kill(pid) end
  say(string.format('TEX level=%d clone=%d forkms=%.2f cloneExit=%s %s', LEVEL, pid, forkms, tostring(code), mem_line()))
end

function probe_level()
  tex.sprint(tostring(LEVEL))
end

function probe_tex_end()
  say('TEX level=' .. LEVEL .. ' reached the end of the document')
end

if os.getenv('TDOM_PROBE_MODE') == 'battery' then
  connect_pipe()
  local ok, err = pcall(battery)
  if not ok then say('BATTERY_ERROR ' .. tostring(err)) end
  fk.flush()
  os.exit(ok and 0 or 2)
end
