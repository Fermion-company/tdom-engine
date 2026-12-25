-- compile-gate.lua: a canonical compile that stops where its preamble ends.
--
-- What a book's preamble loads takes as long as a chapter of it, and nothing
-- typed in a chapter is read before it is done. canonical.js starts such a
-- compile before the text to compile is settled; here it says that the
-- preamble is behind it and waits for the word to read on. The aux files, the
-- body and every file the body reads are opened after that.
-- On stdout, a line of its own:
--   TDOMGATE
-- On stdin: "go". Anything else (the engine is gone) ends the run.
local M = {}

function M.canonical()
  -- (a format without this hook has no \AddToHook either: the run does not stop)
  if token.get_macro('__hook shipout/background') == nil then return end
  function tdom_canonical_gate()
    io.stdout:write('\nTDOMGATE\n')
    io.stdout:flush()
    if io.stdin:read('*l') ~= 'go' then os.exit(1) end
  end
  tex.sprint('\\AddToHook{begindocument/before}{\\directlua{tdom_canonical_gate()}}')
end

return M
