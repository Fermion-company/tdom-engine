-- Run in LuaTeX's Lua-only mode: lualatex --luaonly <this> <tdomfork.so>
-- Prints the base priority the scheduler holds for the thread at rest, while
-- it does what the reader waits for, at rest again, and in a fork taken while
-- it was waited for (at rest, waited for, at rest).
local loader, err = package.loadlib(arg[1], 'luaopen_tdomfork')
assert(loader, err)
local shim = loader()
local function priority(interactive)
  local ok, base = shim.set_interactive(interactive)
  assert(ok, 'set_interactive(' .. interactive .. ') was refused')
  assert(type(base) == 'number', 'set_interactive does not tell the priority the thread has')
  return tostring(base)
end
local line = { priority(0), priority(1), priority(1), priority(0), priority(1) }
io.stdout:write(table.concat(line, ' '), '\n')
io.stdout:flush()
local pid = shim.fork()
if pid == 0 then
  io.stdout:write(table.concat({ priority(0), priority(1), priority(0) }, ' '), '\n')
  io.stdout:flush()
  shim._exit(0)
end
shim.waitpid(pid)
