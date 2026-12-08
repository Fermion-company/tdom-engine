-- ship-paint.lua: the canonical compile's own account of the pages that
-- carried paint added at shipout (ship-paint.js, tex64-internal #150).
--
-- The engine places such paint by the calls its gate reads in the blocks
-- (the pages from a call on wait for their exact paper). Paint no such call
-- accounts for (added by a class, by a file the next run reads, by code the
-- gate cannot follow) is seen only here: before each page ships, whether
-- shipout/background or shipout/foreground hold anything they did not hold
-- when the body began.
-- One log line per such page, and one when the document ended:
--   TDOMPAINT P <physical page>
--   TDOMPAINT T
local M = {}

local HOOKS = { 'shipout/background', 'shipout/foreground' }

local function state()
  if token.get_macro('__hook ' .. HOOKS[1]) == nil then return nil end
  local lasting, next_code = {}, {}
  for _, name in ipairs(HOOKS) do
    lasting[#lasting + 1] = token.get_macro('__hook ' .. name) or ''
    lasting[#lasting + 1] = token.get_macro('__hook_toplevel ' .. name) or ''
    next_code[#next_code + 1] = token.get_macro('__hook_next ' .. name) or ''
  end
  return { lasting = table.concat(lasting, '\0'), next = table.concat(next_code, '\0') }
end

function M.canonical()
  -- (a format without these hooks has no \AddToHook either)
  if state() == nil then return end
  local base, painted, page = nil, false, 0
  local function hook(name, body)
    tex.sprint('\\AddToHook{' .. name .. '}{\\directlua{' .. body .. '}}')
  end
  function tdom_canonical_paint_begin()
    base = state()
  end
  function tdom_canonical_paint_before()
    local now = base and state()
    -- (code the preamble left for the first page is the preamble's own)
    painted = now ~= nil and (now.lasting ~= base.lasting or
      (now.next ~= '\0' and not (page == 0 and now.next == base.next)))
  end
  -- Number only pages that shipped (furniture-state.lua does the same).
  function tdom_canonical_paint_after()
    page = page + 1
    if painted then texio.write_nl('log', 'TDOMPAINT P ' .. page) end
    painted = false
  end
  function tdom_canonical_paint_finish()
    if base then texio.write_nl('log', 'TDOMPAINT T') end
  end
  hook('begindocument/end', 'tdom_canonical_paint_begin()')
  hook('shipout/before', 'tdom_canonical_paint_before()')
  hook('shipout/after', 'tdom_canonical_paint_after()')
  hook('enddocument/afterlastpage', 'tdom_canonical_paint_finish()')
end

return M
