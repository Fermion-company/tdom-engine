-- Run in LuaTeX's Lua-only mode: the same ABI as the daemon, without TeX or forks.
local loader, err = package.loadlib(arg[1], 'luaopen_tdomfork')
if not loader then
  -- told on stdout: the text of a load error is in the language of Windows
  local size = string.pack and #string.pack('T', 0) or (#tostring(print):match('%x+$') > 8 and 8 or 4)
  print('TDOM_SHIM_LUATEX_BITS ' .. size * 8)
end
assert(loader, err)
local shim = loader()
for _, name in ipairs({
  'fork', 'set_interactive', 'getpid', 'waitpid', '_exit', 'ignore_sigchld',
  'clone_open_fd', 'copy_open_fd', 'prepare_pdf', 'fork_pdf', 'publish_pdf',
  'redirect_open_fd', 'prepare_read_fd', 'adopt_read_fd', 'close_fd', 'flush',
  'hints_init', 'hints_record', 'wait_readable', 'usage', 'fonts_put', 'fonts_get',
  'spare_fork', 'spare_drop', 'spare_send', 'spare_wait',
}) do
  assert(type(shim[name]) == 'function', 'tdomfork.so missing function: ' .. name)
end
if os.type == 'windows' then
  -- what the Windows library adds: the pipe to the engine and the calls
  -- that stand in for programs a clone cannot start
  for _, name in ipairs({
    'pipe_connect', 'pipe_send', 'pipe_line', 'pipe_read', 'pipe_close', 'pipe_buffered',
    'lower_priority', 'sleep', 'commit', 'last_error',
  }) do
    assert(type(shim[name]) == 'function', 'tdomfork.so missing function: ' .. name)
  end
  assert(type(shim.transport) == 'table' and type(shim.transport.connect) == 'function', 'tdomfork.so has no transport')
else
  -- what the POSIX library adds: a descriptor of its own for every file a
  -- fork is in the middle of reading
  for _, name in ipairs({ 'prepare_read_fds', 'adopt_read_fds', 'close_read_fds' }) do
    assert(type(shim[name]) == 'function', 'tdomfork.so missing function: ' .. name)
  end
end
assert(shim.getpid() > 0)
assert(shim.flush(), 'tdomfork.so flush failed')
assert(type(shim.usage()) == 'number', 'tdomfork.so usage failed')
print('TDOM_SHIM_OK')
