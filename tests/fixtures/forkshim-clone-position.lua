-- Run in LuaTeX's Lua-only mode: lualatex --luaonly <this> <tdomfork.so> <dir>
-- A file is copied for a child about to be forked; the parent then writes on
-- through the descriptor both share. The child's writer goes on in the copy
-- where the copy ends, not where the parent has got to.
local loader, err = package.loadlib(arg[1], 'luaopen_tdomfork')
assert(loader, err)
local shim = loader()
local source, target = arg[2] .. '/chapter.aux', arg[2] .. '/clone.aux'
local out = assert(io.open(source, 'w'))
out:write('first\n')
local copied, at = shim.copy_open_fd(source, target)
assert(copied, 'the open file was not copied')
assert(at == 6, 'the writer stood at ' .. tostring(at))
out:write('written on by the parent\n')
out:flush()
assert(shim.redirect_open_fd(source, target, at), 'the descriptor was not moved to the copy')
out:write('third\n')
out:close()
