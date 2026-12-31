-- daemon.lua — the in-TeX side of the checkpoint engine.
--
-- The engine process never restarts. Every block boundary is frozen as a
-- fork()ed process (copy-on-write snapshot of the COMPLETE TeX state:
-- catcodes, macros, fonts, counters, label table, everything). An edit
-- preserves exact prefix checkpoints, lets the orchestrator rekey reusable
-- suffix checkpoints, and typesets the bounded foreground window from the
-- nearest valid snapshot.
--
-- THE EXACTNESS CONTRACT (v3.2): blocks are typeset on the REAL main
-- vertical list — no \vbox wrapper, no group. TeX's page builder is kept
-- dormant (\vsize=\maxdimen, a dummy box keeps the page "started" so nothing
-- is discarded, \holdinginserts=1 keeps footnotes in the stream) and after
-- each block the freshly contributed MVL nodes are harvested from
-- tex.lists.page_head. The harvested stream is BYTE-IDENTICAL to what a
-- vanilla run of lualatex builds for the whole document: inter-paragraph
-- glue, \parskip, \addvspace, club/widow penalties, \everypar effects and
-- \prevdepth all come from the same continuous TeX run — the orchestrator's
-- page builder never invents a single dimension.
--
-- Render children (exact-render tier) harvest the same nodes, vpack them
-- and \shipout a real PDF page, so the chunk pixels are the PDF's pixels.

local fk = nil
local PDF_FD = -1
local sock = nil
local conn = nil
local PORT = 0
local WORKDIR = ''
local COUNTERS = {}
-- Names whose value is part of a block's exit state, beside the counters
-- (def-watch.js: what the document's own definitions assign when they run,
-- and its conditionals), and the id of the list
local WATCH = nil
local WATCH_ID = ''
local CKPT = 0
local JOB = nil -- set in a freshly forked job child
local Furniture = (function()
  local filename = debug.getinfo(1, 'S').source:match('^@(.*[/])') .. 'furniture-state.lua'
  local loaded
  return function()
    loaded = loaded or dofile(filename)
    return loaded
  end
end)()
local furniture = {}
local furniture_clock = os.gettimeofday or os.clock
local paragraph_hooks = { 'para/before', 'para/begin', 'para/end', 'para/after' }
local paragraph_callbacks_safe

local function paragraph_hooks_empty()
  for _, name in ipairs(paragraph_hooks) do
    local code = token.get_macro('__hook ' .. name) or ''
    if code ~= '' and (code:gsub('%s+', '') ~= '\\__hook_toplevel' .. name .. '\\__hook_next' .. name) then return false end
    if (token.get_macro('__hook_toplevel ' .. name) or '') ~= '' or
        (token.get_macro('__hook_next ' .. name) or '') ~= '' then return false end
  end
  return true
end

local function can_carry_furniture()
  if not JOB.sourceCatcodesSafe or JOB.activeChars ~= '' or not furniture.last or
      furniture.lastVersion ~= furniture.version or not TDOM_PARAGRAPH_CONTROLS then return false end
  local ok, everypar = pcall(tex.gettoks, 'everypar')
  if not ok or everypar ~= '' or not paragraph_hooks_empty() or not paragraph_callbacks_safe() then return false end
  for name, baseline in pairs(TDOM_PARAGRAPH_CONTROLS) do
    if (token.get_meaning(name) or false) ~= baseline then return false end
  end
  return true
end

local function furniture_snapshot()
  if not JOB or not JOB.furnitureWatch or JOB.had_error then return end
  return Furniture().capture(furniture.base, false, furniture.pinned, JOB.furnitureWatch)
end

local function set_furniture_watch(version)
  if version == furniture.version then return end
  local read = loadfile(WORKDIR .. '/tdom-hf-base-' .. version, 't', {})
  if not read then return end
  furniture.names, furniture.base = read()
  furniture.prior = furniture.prior or md5.sumhexa('[]')
  furniture.version = version
  furniture.pinned = nil
  furniture.last = nil
end

local function write_furniture_base(version, contents, plainParagraph)
  if plainParagraph and not TDOM_PARAGRAPH_CONTROLS then
    TDOM_PARAGRAPH_CONTROLS = {}
    for _, name in ipairs({ 'par', '@@par', 'endgraf', 'g__para_standard_everypar_tl', 'hook_use:n',
      '@kernel@before@para@before', '@kernel@before@para@begin', '@kernel@after@para@end', '@kernel@after@para@after' }) do
      TDOM_PARAGRAPH_CONTROLS[name] = token.get_meaning(name) or false
    end
  end
  local names = {}
  for name in contents:gmatch('[^\n]+') do names[#names + 1] = name end
  local baseline = Furniture().capture(nil, false, nil, names, true)
  for name, value in pairs(Furniture().capture(nil, false, nil, {})) do baseline[name] = value end
  local file = assert(io.open(WORKDIR .. '/tdom-hf-base-' .. version, 'w'))
  file:write('return {')
  for _, name in ipairs(names) do file:write(string.format('%q,', name)) end
  file:write('},{')
  for name, value in pairs(baseline) do file:write(string.format('[%q]=%q,', name, value)) end
  file:write('}')
  file:close()
  set_furniture_watch(version)
  furniture.pinned = Furniture().pinBaseline(furniture.base)
end

-- fault injection (tests): 'FAULT FORKFAIL <n>' makes the next n fork()
-- attempts report failure; 'FAULT WEDGE <n>' makes the next n fork children
-- hang before ever connecting (a wedged lineage). Counters live per process,
-- so tests arm the specific peer they are about to exercise.
local FAULT_FORKFAIL = 0
local FAULT_WEDGE = 0
local FAULT_SILENT = 0 -- swallow the job without forking or replying at all
-- Spare continuations (fork shim, "a spare continuation"): after the job of
-- a keystroke's own block this checkpoint forks the child the NEXT
-- keystroke's job would be forked into. While it waits, that child loads
-- the fonts the last job had to load and reads the pages it read. `on` only
-- where a job can say which pages those were.
--   pid       the spare this checkpoint has waiting
--   due       this checkpoint owes itself a spare (made once it is idle)
--   owed      this checkpoint owes the list of pages its own job read
--   base      (in a spare, and the job it becomes) font.max() of the
--             checkpoint it was forked from
--   fontSeq   (in a spare) the font list it has loaded
--   resume    (in a spare) its pipe, while TeX loads fonts for it
--   ahead     (in a spare) fonts loaded ahead; touched, ms: pages read ahead
--   home      the fonts of the chapter before (FONTS): lines, limit (KB);
--             in the spare that loads them also next, kb, base. Then
--             homeLines, homeFonts, homeKb, homeFailed: what it loaded.
--             homePid: the spare that holds them
local SPARE = { on = false, fonts = false, pid = nil, due = false, owed = false }
local FONT_SPEC = {} -- font id -> "<size in sp> <name>" (as TeX was asked for it)
local WARM_NAMES = {} -- names of the fonts a spare is loading (tdomwarmname)
local FONT_HOME_SPEC = {} -- font id -> its line, for a name TeX gives back in quotes (false: none)
local FONT_HOME_HELD = nil -- lines a spare of this lineage loaded ahead (FONTS)
local TRACE_USAGE = false -- TDOM_TRACE_JOB with a shim that can tell (tdom_boot)
local function drop_spare()
  if SPARE.pid then
    fk.spare_drop()
    SPARE.pid = nil
  end
end
local seen_fonts = {}
local blk_labels = {}
local blk_refs = {}
local blk_counters = {}
local blk_toclines = {}
local blk_events = {}
local blk_gfx = false
local blk_floats = {}
-- fonts referenced by the CURRENT job's harvested runs. Reported in full
-- with every galley: font ids are allocation-order artifacts of one fork
-- lineage (two lineages can give the same font different ids — or worse,
-- different fonts the same id), so the orchestrator must be able to
-- resolve every id from the galley payload alone, never from lineage
-- history. seen_fonts stays as the per-process meta cache.
local blk_fonts = {}
local pending_fmarks = {}
local geo_extra = {}
local RENDER_MODE = false
T_JOB = 0 -- wall clock at JOB child start (phase timing)
local FLOAT_COPIES = {}
local FOOT_COPIES = {}
-- A hot display-math JOB may retain its already-typeset MVL nodes in the
-- post-block checkpoint.  The orchestrator addresses the list with BOTH the
-- block id and a monotonic generation token, so a preserved stale checkpoint
-- can never ship pixels from an earlier edit.
local CAPTURE_HEAD = nil
local CAPTURE_ID = nil
local CAPTURE_TOKEN = nil

local function drop_capture(id, token)
  if id and (CAPTURE_ID ~= id or CAPTURE_TOKEN ~= token) then return false end
  if CAPTURE_HEAD then node.flush_list(CAPTURE_HEAD) end
  CAPTURE_HEAD = nil
  CAPTURE_ID = nil
  CAPTURE_TOKEN = nil
  return true
end
-- Visual-fidelity flags for the CURRENT top-level line box being walked
-- (reset per box item in extract_items, accumulated through nested boxes):
--   line_x   the line needs an exact preview chunk (math nodes, math-font
--            or legacy CM glyphs — browser glyph output would differ)
--   line_xb  the line contains glyphs the browser cannot draw at all
--            (unencoded/PUA slots: OpenType math size variants, extensible
--            pieces) — not even a glyph bridge is presentable
local line_x = false
local line_xb = false
-- paint-state whatsits (literals, color stack, matrices, specials) met in
-- the current top-level box; hashed onto the item so a galley records the
-- graphics it draws, not just that it draws some
local line_fx = nil
local line_ca = false

local SP2BP = 65781.76
-- 6 decimals: page assembly sums hundreds of these; 3 decimals accumulated
-- into ~0.1bp glue-set drift over a full page
local function bp(sp) return math.floor(((sp or 0) / SP2BP) * 1000000 + 0.5) / 1000000 end

local DUMMY_ATTR = 8123
local LASTSKIP_ATTR = 8124 -- marks the \lastskip primer glue (see tdom_prime_lastskip)
local HLIST = node.id('hlist')
local VLIST = node.id('vlist')
-- The build_page call that moved a top-level node (see note_trail). The
-- canonical-anchor proof reads it, so it takes an allocated attribute rather
-- than a fixed number a document could also set; the daemon loads after the
-- preamble, so no package's attribute moves. Without one, nothing is stamped:
-- every epoch reads 0 and the mixed anchor refuses (fail-closed).
local EPOCH_ATTR = (function()
  local ok, attr = pcall(function() return luatexbase.new_attribute('tdom@epoch') end)
  return ok and tonumber(attr) or nil
end)()

-- The state trail. A plain-text edit reaches later, unedited code in its
-- block only through what TeX keeps between contributions to the main
-- vertical list: the nest's \prevgraf/\prevdepth, \badness, the page totals
-- and the last-node quantities. Every build_page samples them; equal trails
-- mean everything after the edited paragraph ran from the same state, so its
-- output is the same even where the harvest cannot read it (a TeX-built
-- pdf_literal's token list). Each sample also stamps the nodes it is about
-- to move, so the harvest knows which contribution a top-level item was.
local blk_trail = nil -- per job; nil outside one
-- Lua GC policy (docs/03 §3.2). A full GC marks every live object, so a
-- forked process copies the whole heap it shares with its checkpoint
-- relatives (~900 MB with Japanese fonts) and spends 0.8-2.5 s on it, while a
-- replayed block leaves ~3 MB of garbage (316 pages: a 64MB allowance made
-- every 24th replayed block pay a GC, and the resident engine held 3.4 GB).
-- A lineage therefore collects only once its garbage outweighs that copy:
-- more than its own measured live heap (TDOM_GC_GARBAGE_RATIO of it, at least
-- 64MB, at most TDOM_GC_MAX_GARBAGE_MB). A foreground JOB waits for twice
-- that: the edit's input checkpoint is forked again on every keystroke, and a
-- collect in its child would repeat each time; background walks collect.
local GC_GARBAGE_RATIO = math.max(0, tonumber(os.getenv('TDOM_GC_GARBAGE_RATIO')) or 1)
local GC_MAX_GARBAGE_KB = math.max(65536, (tonumber(os.getenv('TDOM_GC_MAX_GARBAGE_MB')) or 1024) * 1024)
-- a block that has already run this long leaves its collect to a later JOB:
-- the engine's JOB timeout (12 s) counts it
local GC_DEFER_AFTER_S = 6
-- per JOB: the largest live heap the engine measured in this root. A font
-- this lineage has not loaded yet is live growth, not garbage.
local gc_base_kb = 0

local function gc_limit_kb(allowances)
  local live = TDOM_GC_FLOOR or 0
  local allowance = math.max(65536, math.min(GC_MAX_GARBAGE_KB, live * GC_GARBAGE_RATIO))
  return math.max(live, gc_base_kb) + allowances * allowance
end

-- One cycle. A second one right after it frees only what a finalizer kept
-- (1 MB of the 970 MB a Japanese book's preamble leaves) and walks the whole
-- heap again for it: 0.26 s before the first word of a chapter can be set.
local function gc_collect()
  collectgarbage('collect')
  TDOM_GC_FLOOR = collectgarbage('count') -- this lineage's measured live heap
end

-- JOBs run with the collector stopped. A block that allocates far past the
-- allowance (a Lua-heavy package) is collected where it stands, when it next
-- contributes to the main vertical list, instead of growing until the block
-- ends. Its working set is not the lineage's live heap: the JOB measures that
-- again at its end.
local gc_guard_kb = nil -- per JOB: usage after the last in-block collect
local gc_guard_ms = 0
local function gc_guard()
  if not (JOB and TDOM_GC_FLOOR) then return end
  local kb = collectgarbage('count')
  if kb <= math.max(gc_limit_kb(2), gc_guard_kb or 0) + 262144 then return end
  local started = os.gettimeofday and os.gettimeofday() or os.clock()
  collectgarbage('collect')
  gc_guard_kb = collectgarbage('count')
  gc_guard_ms = gc_guard_ms + ((os.gettimeofday and os.gettimeofday() or os.clock()) - started) * 1000
end

local function note_trail(info)
  gc_guard()
  if not blk_trail then return end
  local epoch = #blk_trail + 1
  local n = EPOCH_ATTR and tex.lists.contrib_head
  while n do
    if not node.has_attribute(n, EPOCH_ATTR) then
      node.set_attribute(n, EPOCH_ATTR, epoch)
      if furniture.trackFolio and JOB and not RENDER_MODE and (n.id == HLIST or n.id == VLIST) and not node.has_attribute(n, DUMMY_ATTR) then
        furniture.bodySinceEject = true
      end
    end
    n = n.next
  end
  local nest = tex.nest[0]
  local function get(name)
    local ok, value = pcall(tex.get, name)
    return ok and type(value) == 'number' and value or '?'
  end
  blk_trail[epoch] = table.concat({ tostring(info), nest.prevgraf or '?', nest.prevdepth or '?',
    get('badness'), get('inputlineno'), tex.pagetotal or '?', tex.pagegoal or '?', tex.pagedepth or '?',
    tex.pagestretch or '?', tex.pagefilstretch or '?', tex.pagefillstretch or '?',
    tex.pagefilllstretch or '?', tex.pageshrink or '?', get('insertpenalties'),
    tostring(tex.lastpenalty), tostring(tex.lastkern), tostring(tex.lastnodetype) }, ':')
end

-- A block is harvested on a freshly-seeded page, so \lastskip is 0 when it
-- starts — but in a continuous run the previous block's trailing \addvspace
-- would still be on the list, and this block's leading \addvspace MAXes
-- against it (LaTeX \addvspace merges, never sums). Contribute a marked
-- primer glue of the previous block's trailing skip so \lastskip is correct;
-- extract_items drops the primer (it's already counted in the previous
-- block's galley). Without it, tcolorbox/list after-skip + a following
-- \section before-skip come out summed instead of maxed.
-- \enlargethispage{X}: the REAL page builder honors it via \pagegoal; the
-- dormant run only records a marker so the orchestrator's page builder can
-- grow the CURRENT page's goal at exactly this stream position.
function tdom_enlarge(sp, star)
  local m = node.new('whatsit', node.subtype('special'))
  m.data = 'tdom:enlarge:' .. math.floor(tonumber(sp) or 0) .. ':' .. (star or 0)
  node.write(m)
end

-- \suppressfloats and placeins' \FloatBarrier act on the float queue of the
-- page they are read on, which the page builder keeps (pagebuilder.js):
-- they travel to it as markers in the stream ('sf:<t|b|>', 'fb:<below>:<above>',
-- tex-templates.js TDOM@floatmark).
function tdom_float_mark(data)
  local m = node.new('whatsit', node.subtype('special'))
  m.data = 'tdom:' .. tostring(data)
  node.write(m)
end

function tdom_prime_lastskip(sp, stretch, shrink, stretch_order, shrink_order)
  sp = tonumber(sp) or 0
  if sp == 0 then return end
  local g = node.new('glue')
  g.width = sp
  g.stretch = tonumber(stretch) or 0
  g.shrink = tonumber(shrink) or 0
  g.stretch_order = tonumber(stretch_order) or 0
  g.shrink_order = tonumber(shrink_order) or 0
  node.set_attribute(g, LASTSKIP_ATTR, 1)
  node.write(g)
end

-- ---------------------------------------------------------------- json

-- The encoder's helpers live in their own block: the main chunk is near
-- Lua's limit of 200 local variables, and only jenc and jenc_wire are used
-- outside it.
local jenc, jenc_wire
do

-- A galley is tens of kilobytes of small tables, encoded once per JOB while
-- the keystroke waits (5 ms of a 14 ms job on a 72-page book). The output
-- is written into one list instead of a string per table, a string with
-- nothing to escape is taken as it is, and key names are escaped once.
-- The bytes are the same as before for every value: galley hashes rest on
-- them.
local function jstr(s)
  s = tostring(s)
  if not s:find('[%z\1-\31\\"]') then return '"' .. s .. '"' end
  s = s:gsub('\\', '\\\\'):gsub('"', '\\"'):gsub('\n', '\\n'):gsub('\r', ''):gsub('\t', '\\t')
  s = s:gsub('[%z\1-\31]', '')
  return '"' .. s .. '"'
end

local jkey_cache, jkey_count = {}, 0
local function jkey(k)
  local s = jkey_cache[k]
  if not s then
    s = jstr(k) .. ':'
    -- names are a small vocabulary; a document that makes them up (label
    -- keys used as table keys) must not grow this for ever
    if jkey_count >= 4096 then jkey_cache, jkey_count = {}, 0 end
    jkey_cache[k] = s
    jkey_count = jkey_count + 1
  end
  return s
end

local function by_string(a, b) return tostring(a) < tostring(b) end

-- The sorted key list of a table of string keys, by the keys as pairs()
-- gave them. A galley is hundreds of runs of the same few shapes: sorting
-- each one's keys was most of the 9 to 12 ms a keystroke's report took to
-- encode (a five-line Japanese paragraph, 48 KB). The order is the sorted
-- one as before, so the bytes are the same.
local sorted_keys, sorted_count = {}, 0
local function sorted_string_keys(keys, count)
  local signature = table.concat(keys, '\1', 1, count)
  local held = sorted_keys[signature]
  if held then return held end
  table.sort(keys)
  if sorted_count < 4096 then
    sorted_keys[signature] = keys
    sorted_count = sorted_count + 1
  end
  return keys
end

-- A number as jput writes it.
local function jnum(v)
  if math.type(v) == 'integer' and v > -10000000000 and v < 10000000000 then return tostring(v) end
  if v ~= v or v == math.huge or v == -math.huge then return '0' end
  return string.format('%.10g', v)
end

-- The two run shapes a galley is made of, written in one piece: the same
-- bytes jput writes (keys sorted), with a third of the garbage. A
-- five-line Japanese paragraph is some 400 of them, half glyph runs and half
-- the empty rules of its JFM glue; written key by key they were most of the
-- 5 ms a keystroke's report took to encode in the job (offline 4.3 -> 2.6 ms
-- and 902 -> 401 KB allocated for 110 KB). Nil for any other shape.
local function jglyph(r)
  local c, t, m = r.c, r.t, r.m
  if type(c) ~= 'string' or type(t) ~= 'string' then return nil end
  local count = 0
  for _ in pairs(r) do count = count + 1 end
  if count ~= (m == nil and 9 or 10) then return nil end
  local dy, f, gd, gh, s, w, x = r.dy, r.f, r.gd, r.gh, r.s, r.w, r.x
  if type(dy) ~= 'number' or type(f) ~= 'number' or type(gd) ~= 'number' or type(gh) ~= 'number' or
      type(s) ~= 'number' or type(w) ~= 'number' or type(x) ~= 'number' or (m ~= nil and type(m) ~= 'number') then
    return nil
  end
  return '{"c":' .. jstr(c) .. ',"dy":' .. jnum(dy) .. ',"f":' .. jnum(f) .. ',"gd":' .. jnum(gd) .. ',"gh":' .. jnum(gh) ..
    (m == nil and '' or (',"m":' .. jnum(m))) .. ',"s":' .. jnum(s) .. ',"t":' .. jstr(t) .. ',"w":' .. jnum(w) ..
    ',"x":' .. jnum(x) .. '}'
end
local RULE_NUMBERS = { 'dy', 'h', 'rd', 'rh', 'ri', 'rl', 'rr', 'rs', 'rv', 'rw', 'w', 'x' }
local function rule_shape(r)
  local count = 0
  for _ in pairs(r) do count = count + 1 end
  if count ~= 16 then return false end
  if type(r.c) ~= 'string' or type(r.ra) ~= 'string' or type(r.rdir) ~= 'string' then return false end
  for i = 1, #RULE_NUMBERS do
    if type(r[RULE_NUMBERS[i]]) ~= 'number' then return false end
  end
  return true
end
local function jrule(r)
  if not rule_shape(r) then return nil end
  local c, ra, rdir = r.c, r.ra, r.rdir
  return '{"c":' .. jstr(c) .. ',"dy":' .. jnum(r.dy) .. ',"h":' .. jnum(r.h) .. ',"ra":' .. jstr(ra) .. ',"rd":' .. jnum(r.rd) ..
    ',"rdir":' .. jstr(rdir) .. ',"rh":' .. jnum(r.rh) .. ',"ri":' .. jnum(r.ri) .. ',"rl":' .. jnum(r.rl) ..
    ',"rr":' .. jnum(r.rr) .. ',"rs":' .. jnum(r.rs) .. ',"rule":true,"rv":' .. jnum(r.rv) .. ',"rw":' .. jnum(r.rw) ..
    ',"w":' .. jnum(r.w) .. ',"x":' .. jnum(r.x) .. '}'
end

-- ---- rules on the wire
--
-- LuaTeX-ja puts an empty rule between every two characters, and each one
-- travels with the raw evidence the engine certifies it by (RuleRunV2: 16
-- fields, among them the node's whole attribute list): 60 % of the bytes of
-- a Japanese paragraph's galley, 115 rules of 235 bytes in a four-line one,
-- alike but for where they stand and, in two to five kinds a line, for one
-- attribute (the character class). In a galley sent to the engine
-- (jenc_wire) a rule that differs from a whole rule written earlier in its
-- run list in nothing but x is written as {"rq":[j,x]}, j counting the whole
-- rules of that list from 0; the engine puts the whole rule back as it reads
-- the message (rule-pack.js), so every run it sees, hashes and proves with
-- is what it was. jenc itself writes the reference bytes as before.
-- TDOM_NO_RULE_PACK=1 sends every rule whole.
local PACK_RULES = not os.getenv('TDOM_NO_RULE_PACK')
local PACKING = false -- inside jenc_wire
local RULE_SAME = { 'ra', 'dy', 'h', 'c', 'rd', 'rdir', 'rh', 'ri', 'rl', 'rr', 'rs', 'rv', 'rw', 'w' }
local RULE_LOOK_BACK = 8 -- whole rules of the list a short form is looked for among
local function same_rule(a, b)
  for i = 1, #RULE_SAME do
    local k = RULE_SAME[i]
    local x, y = a[k], b[k]
    -- (the same bytes on the wire: 5 and 5.0 are, 0.0 and -0.0 are not)
    if x ~= y or (x == 0 and 1 / x ~= 1 / y) then return false end
  end
  return true
end

local jput
local function jruns(out, n, runs)
  n = n + 1
  out[n] = '['
  -- the rules written whole so far, in order (false: one no short form may stand for)
  local whole, count = {}, 0
  for i = 1, #runs do
    if i > 1 then
      n = n + 1
      out[n] = ','
    end
    local r = runs[i]
    if type(r) == 'table' and r.rule == true then
      if not rule_shape(r) then
        count = count + 1
        whole[count] = false
        n = jput(out, n, r)
      else
        local found = nil
        for j = count, count > RULE_LOOK_BACK and count - RULE_LOOK_BACK + 1 or 1, -1 do
          local p = whole[j]
          if p and same_rule(r, p) then
            found = j
            break
          end
        end
        n = n + 1
        if found then
          out[n] = '{"rq":[' .. (found - 1) .. ',' .. jnum(r.x) .. ']}'
        else
          count = count + 1
          whole[count] = r
          out[n] = jrule(r)
        end
      end
    else
      n = jput(out, n, r)
    end
  end
  n = n + 1
  out[n] = ']'
  return n
end

function jput(out, n, v)
  local t = type(v)
  if t == 'number' then
    n = n + 1
    if math.type(v) == 'integer' and v > -10000000000 and v < 10000000000 then
      out[n] = tostring(v)
    elseif v ~= v or v == math.huge or v == -math.huge then
      out[n] = '0'
    else
      out[n] = string.format('%.10g', v)
    end
  elseif t == 'string' then
    n = n + 1
    out[n] = jstr(v)
  elseif t == 'boolean' then
    n = n + 1
    out[n] = v and 'true' or 'false'
  elseif t == 'table' then
    local whole = (v.t ~= nil and jglyph(v)) or (v.rule == true and jrule(v)) or nil
    if whole then
      n = n + 1
      out[n] = whole
      return n
    end
    if v[1] ~= nil or next(v) == nil then
      n = n + 1
      out[n] = '['
      for i = 1, #v do
        if i > 1 then
          n = n + 1
          out[n] = ','
        end
        n = jput(out, n, v[i])
      end
      n = n + 1
      out[n] = ']'
    else
      -- SORTED keys: pairs() order depends on the Lua hash seed, which
      -- differs per process — two lineages typesetting identical content
      -- would otherwise emit differently-ordered JSON, making every galley
      -- hash (and thus page identity) a per-lineage artifact. Deterministic
      -- bytes here are what make "same output ⇒ same hash" true end to end.
      local keys, count, strings = {}, 0, true
      for k in pairs(v) do
        count = count + 1
        keys[count] = k
        if type(k) ~= 'string' then strings = false end
      end
      if count > 1 then
        if strings then keys = sorted_string_keys(keys, count) else table.sort(keys, by_string) end
      end
      n = n + 1
      out[n] = '{'
      for i = 1, count do
        local k = keys[i]
        n = n + 1
        out[n] = i > 1 and (',' .. jkey(k)) or jkey(k)
        local value = v[k]
        if PACKING and k == 'runs' and type(value) == 'table' and (value[1] ~= nil or next(value) == nil) then
          n = jruns(out, n, value)
        else
          n = jput(out, n, value)
        end
      end
      n = n + 1
      out[n] = '}'
    end
  else
    n = n + 1
    out[n] = 'null'
  end
  return n
end

function jenc(v)
  PACKING = false
  local out = {}
  jput(out, 0, v)
  return table.concat(out)
end

-- A galley for the engine: jenc's bytes, with the rules of each run list
-- written short where they repeat (see "rules on the wire").
function jenc_wire(v)
  PACKING = PACK_RULES
  local out = {}
  local ok, err = pcall(jput, out, 0, v)
  PACKING = false
  if not ok then error(err, 0) end
  return table.concat(out)
end

-- ---------------------------------------------------------------- boot
end -- json (the tests read the section above this line on its own)

-- What the watched names hold now: "<id of the list>:<digest>", nil without
-- a list. A macro by its meaning, a register or parameter by its value, a
-- font by its name and size, a conditional or character by the primitive or
-- number it stands for.
-- (300 names: 0.1 ms)
local function watch_value(get, name)
  local r = { pcall(get, name) }
  if not r[1] then return nil end
  for k = 2, #r do r[k] = tostring(r[k]) end
  return table.concat(r, ',', 2)
end
local WATCH_GET = {
  assign_int = tex.getcount, assign_dimen = tex.getdimen, assign_glue = tex.getglue,
  assign_mu_glue = tex.getmuglue, assign_toks = tex.gettoks,
}
local function watch_digest()
  if not WATCH then return nil end
  local parts = {}
  for k = 1, #WATCH do
    local name = WATCH[k]
    if not token.is_defined(name) then
      parts[k] = '?'
    else
      local meaning = token.get_meaning(name)
      local t = token.create(name)
      local cmd = t.cmdname
      local value = meaning
      if not value and WATCH_GET[cmd] then
        value = watch_value(WATCH_GET[cmd], name) or watch_value(tex.get, name)
      end
      -- (a font by its name and size: its id is an artifact of the fork's loads)
      if not value and cmd == 'set_font' then value = watch_value(tex.fontname, t.mode) end
      if not value and cmd ~= 'set_font' then value = t.mode end
      parts[k] = cmd .. '>' .. tostring(value)
    end
  end
  return WATCH_ID .. ':' .. md5.sumhexa(table.concat(parts, '\n'))
end

function tdom_boot(port, workdir, counters, watch, maybe)
  PORT = port
  WORKDIR = workdir
  COUNTERS = counters
  if md5 and token.is_defined then
    watch = watch or {}
    -- A work name of one definition (def-watch.js scanDefNames) that means
    -- something here, before any block ran, is not that definition's alone
    -- (\parindent, a name a package also uses): it is watched as the others.
    for _, name in ipairs(maybe or {}) do
      if token.is_defined(name) then watch[#watch + 1] = name end
    end
    if #watch > 0 then
      table.sort(watch)
      WATCH = watch
      WATCH_ID = md5.sumhexa(table.concat(watch, ' ')):sub(1, 8)
    end
  end
  local shim, lerr = package.loadlib(workdir .. '/tdomfork.so', 'luaopen_tdomfork')
  if not shim then
    texio.write_nl('tdom: FATAL cannot load fork shim: ' .. tostring(lerr))
    os.exit(1)
  end
  fk = shim()
  fk.ignore_sigchld()
  SPARE.on = not os.getenv('TDOM_NO_SPARES') and fk.hints_init ~= nil and fk.hints_init() == true
  SPARE.fonts = SPARE.on and not os.getenv('TDOM_NO_FONT_AHEAD') and fk.fonts_put ~= nil
  TRACE_USAGE = os.getenv('TDOM_TRACE_JOB') ~= nil and fk.usage ~= nil
  -- Establish one descriptor even when the preamble has not opened PDF yet.
  -- Every descendant clones it together with its backend object state.
  pdf.immediateobj('<<>>')
  PDF_FD = fk.prepare_pdf(workdir .. '/driver.pdf')
  assert(PDF_FD >= 0, 'cannot privatize resident PDF output')
  -- Read the default font map file (pdftex.map) here, once, if the preamble
  -- has left it to be read at the first font the PDF backend meets. No
  -- resident process ships a page, so every render child met its first font
  -- anew and read the whole file again: 33 to 56 ms of each exact render,
  -- more than typesetting and shipping the block. '+' with no name reads
  -- the pending default and adds nothing (LuaTeX process_map_item); the PDF
  -- a child writes is byte for byte the same.
  pcall(pdf.mapfile, '+')
  -- (Windows: the library's named pipe stands in for LuaSocket, whose
  -- sockets do not work in a cloned process)
  sock = fk.transport or require('socket')
  conn = assert(sock.connect('127.0.0.1', PORT))
  conn:setoption('tcp-nodelay', true)
  -- A recovered TeX error may still reach the injected tdom_report().  That
  -- output is not a successful preview generation: mark the JOB so the host
  -- can discard its child checkpoint and keep the previous good galley.
  if luatexbase and luatexbase.add_to_callback then
    pcall(luatexbase.add_to_callback, 'show_error_hook', function()
      if JOB then
        JOB.had_error = true
        JOB.error = tostring(status.lasterrorstring or 'unknown')
      elseif SPARE.loading or SPARE.warming or SPARE.homeLoading then
        SPARE.failed = true -- (a font could not be loaded, or the warm-up stumbled: this spare does no more of either)
      end
      if os.getenv('TDOM_TRACE_ERRORS') then
        texio.write_nl('term and log', 'tdom: native error: ' .. tostring(status.lasterrorstring or 'unknown'))
        texio.write_nl('term and log', tostring(status.lasterrorcontext or ''))
      end
    end, 'tdom-closure-certificate')
  end
end

-- Paint added after the resident's harvest (shipout filters) and node-list
-- filters that see typed text: canonical-anchor repaints a resident line
-- over canonical pixels only when it recognizes every one of them. GEO
-- reports the preamble's registrations; each galley then reports every one
-- made after that snapshot along its lineage (paint_late is inherited by
-- forks), including one a block adds and removes again: the driver's first
-- line logs each add_to_callback call (TDOM_CALLBACK_LOG, tex-templates.js),
-- and every report also re-reads the registry.
local PAINT_CALLBACKS = { 'pre_shipout_filter', 'pre_linebreak_filter', 'post_linebreak_filter',
  'hpack_filter', 'vpack_filter', 'buildpage_filter', 'pre_output_filter', 'contribute_filter',
  'append_to_vlist_filter', 'hyphenate', 'ligaturing', 'kerning', 'linebreak_filter',
  'mlist_to_hlist', 'process_rule' }
local PAINT_WATCH = {}
for _, name in ipairs(PAINT_CALLBACKS) do PAINT_WATCH[name] = true end
local TRAIL_CALLBACK = 'tdom.state-trail' -- the resident's own instrument (below)
local paint_seen = {}
local paint_late = nil

local function note_paint_callback(name, description, late)
  if not PAINT_WATCH[name] or description == TRAIL_CALLBACK then return end
  local key = name .. '\0' .. tostring(description)
  if paint_seen[key] then return end
  paint_seen[key] = true
  if late then
    paint_late = paint_late or {}
    paint_late[name] = paint_late[name] or {}
    table.insert(paint_late[name], tostring(description))
  end
end

local paint_logged = 0 -- TDOM_CALLBACK_LOG entries already read
local function scan_paint_callbacks(late)
  local log = TDOM_CALLBACK_LOG or {}
  if late then
    for i = paint_logged + 1, #log do note_paint_callback(log[i][1], log[i][2], true) end
  end
  paint_logged = #log
  for _, name in ipairs(PAINT_CALLBACKS) do
    local ok, desc = pcall(function() return luatexbase.callback_descriptions(name) end)
    if ok and type(desc) == 'table' then
      for _, description in ipairs(desc) do note_paint_callback(name, description, late) end
    end
  end
end

-- The node filters used by supported glyph shaping and Japanese line
-- breaking do not execute a paragraph's text as TeX assignments.
local plain_filters = {
  ['pre_linebreak_filter\0luaotfload.node_processor'] = true,
  ['post_linebreak_filter\0luaotfload.harf.finalize_vlist'] = true,
  ['hpack_filter\0luaotfload.node_processor'] = true,
  ['hpack_filter\0luaotfload.harf.finalize_hlist'] = true,
}
paragraph_callbacks_safe = function()
  for key in pairs(paint_seen) do
    if not plain_filters[key] then return false end
  end
  return true
end

function tdom_geo()
  local function dim(name)
    local ok, v = pcall(function() return tex.dimen[name] end)
    return ok and bp(v or 0) or 0
  end
  local geo = {
    fancyhdr = token.is_defined('fancyhead') or nil,
    -- The PDF canvas is LuaTeX's actual output page, not necessarily the
    -- LaTeX layout registers. With a site-wide A4 pdftexconfig, plain
    -- article leaves \paperwidth at Letter while LuaTeX ships an A4
    -- MediaBox. Using the register made the provisional SVG/hit map 612x792
    -- over canonical 595x842 pixels. Keep text/margin registers below, but
    -- publish the same canvas dimensions the PDF backend will ship.
    paperwidth = bp(tex.pagewidth or tex.dimen.paperwidth or 0),
    paperheight = bp(tex.pageheight or tex.dimen.paperheight or 0),
    -- the document's own (the driver sets both to -1in after this report so
    -- that render children ship tight pages; page-art.js ships on the paper)
    hoffset = bp(tex.hoffset or 0),
    voffset = bp(tex.voffset or 0),
    textwidth = dim('textwidth'),
    columnwidth = dim('columnwidth'),
    columnsep = dim('columnsep'),
    textheight = dim('textheight'),
    oddsidemargin = dim('oddsidemargin'),
    -- \evensidemargin - \oddsidemargin: the preview lays every page at the
    -- odd margin; display-list.js reads this for the pictures it does not
    -- draw on an even page. (A field of its own: the readers of an absent
    -- `evensidemargin`, canonical-anchor.js and canonical-arrival.js, take
    -- the odd one, and keep doing so.)
    evenshift = dim('evensidemargin') - dim('oddsidemargin'),
    topmargin = dim('topmargin'),
    headheight = dim('headheight'),
    headsep = dim('headsep'),
    footskip = dim('footskip'),
    maxdepth = bp(tex.maxdepth or 0),
    baselineskip = bp(tex.baselineskip.width or 0),
    lineskip = bp(tex.lineskip.width or 0),
    parskip = bp(tex.parskip.width or 0),
    parindent = bp(tex.parindent or 0),
    -- full interline specs: the page builder re-runs \box's append_to_vlist
    -- when it commits an inline float (tex.web §679)
    lineskiplimit = bp(tex.lineskiplimit or 0),
    baselineskipst = bp(tex.baselineskip.stretch or 0),
    baselineskipsto = tex.baselineskip.stretch_order or 0,
    baselineskipsh = bp(tex.baselineskip.shrink or 0),
    baselineskipsho = tex.baselineskip.shrink_order or 0,
    lineskipst = bp(tex.lineskip.stretch or 0),
    lineskipsto = tex.lineskip.stretch_order or 0,
    lineskipsh = bp(tex.lineskip.shrink or 0),
    lineskipsho = tex.lineskip.shrink_order or 0,
  }
  -- The driver is already inside the document, after class and begin hooks.
  -- LuaTeX's own box direction is still horizontal in LuaTeX-ja tate mode.
  local ltj = luatexja
  if ltj and ltj.direction and ltj.direction.get_dir_count then
    local dir = ltj.direction.get_dir_count()
    if dir and dir > 0 then geo.writingDirection = dir == ltj.dir_table.dir_yoko and 'yoko' or 'tate' end
  end
  local callbacks = {}
  for _, name in ipairs(PAINT_CALLBACKS) do
    local ok, desc = pcall(function() return luatexbase.callback_descriptions(name) end)
    if ok and type(desc) == 'table' and #desc > 0 then callbacks[name] = desc end
  end
  scan_paint_callbacks(false)
  geo.paintCallbacks = next(callbacks) and callbacks or 'none'
  for k, v in pairs(geo_extra) do geo[k] = v end
  local payload = jenc(geo)
  conn:send('GEO ' .. #payload .. '\n')
  conn:send(payload)
end

-- Measure the unicode twin math font so the orchestrator can align legacy
-- cmex glyph ink exactly (TeX extents vs twin extents).
function tdom_twin_metrics(fid)
  local f = font.getfont(fid)
  if not f or not f.characters then return end
  local parts = {}
  for cp, ch in pairs(f.characters) do
    local h = bp(ch.height or 0)
    local d = bp(ch.depth or 0)
    if h ~= 0 or d ~= 0 then
      parts[#parts + 1] = '"' .. tostring(cp) .. '":[' .. h .. ',' .. d .. ']'
    end
  end
  local payload = '{' .. table.concat(parts, ',') .. '}'
  conn:send('TWIN ' .. #payload .. '\n')
  conn:send(payload)
end

local function reconnect(role, idx)
  -- a forked child must not speak on the inherited descriptor
  if conn then conn:close() end
  conn = assert(sock.connect('127.0.0.1', PORT))
  conn:setoption('tcp-nodelay', true)
  conn:send('HELLO ' .. role .. ' ' .. idx .. ' ' .. fk.getpid() .. '\n')
end

-- ---------------------------------------------------------------- shims

-- amsmath's \label@in@display hands \ltx@label the key WITH its braces
-- ({eq:x}) — strip one surrounding pair or the live \r@… name is wrong
local function unbrace(s)
  if s and s:sub(1, 1) == '{' and s:sub(-1) == '}' then return s:sub(2, -2) end
  return s
end

function tdom_label(key, value)
  key = unbrace(key)
  local entry = { k = key, v = value }
  -- Define the label LIVE in this process lineage: \label only writes to the
  -- aux (which a resident engine never re-reads), so \r@<key> must be set
  -- here for in-chain \ref resolution to track edits. Under hyperref the
  -- \r@… body carries FIVE groups ({label}{page}{name}{anchor}{ext}) and
  -- hyperref's \@setref/\hyperref parse exactly that — a two-group body
  -- makes them grab stray tokens and typeset garbage.
  pcall(function()
    local href = token.get_macro('@currentHref')
    local body
    if href ~= nil then
      entry.h = href
      body = '{' .. value .. '}{1}{}{' .. href .. '}{}'
    else
      body = '{' .. value .. '}{1}'
    end
    token.set_macro('r@' .. key, body, 'global')
  end)
  blk_labels[#blk_labels + 1] = entry
end

function tdom_ref(key)
  blk_refs[#blk_refs + 1] = key
end

-- cleveref: \cref resolves through r@<key>@cref (the second aux macro the
-- package writes next to every \newlabel). Capture its value at \label time
-- and define it LIVE, exactly like the plain form — the [1][1][]1 page field
-- is the placeholder cleveref's parser expects (pages are the orchestrator's).
function tdom_label_cref(key, value)
  key = unbrace(key)
  local entry = { k = key .. '@cref', v = value }
  blk_labels[#blk_labels + 1] = entry
  pcall(function()
    -- Under hyperref the companion has the plain label's five fields
    -- (\@firstoffive reads it); two groups broke every later \cref.
    local href = token.get_macro('@currentHref')
    local body = '{' .. value .. '}{[1][1][]1}'
    if href ~= nil then
      entry.h = href
      body = body .. '{}{' .. href .. '}{}'
    end
    token.set_macro('r@' .. key .. '@cref', body, 'global')
  end)
end

-- \cref{a,b,...}: one dependency per key, under the @cref name it reads
function tdom_ref_cref(keys)
  for k in string.gmatch(keys or '', '[^,%s]+') do
    blk_refs[#blk_refs + 1] = k .. '@cref'
  end
end

-- Table-of-contents lines are TeX's own: the driver shims \addcontentsline
-- and reports the entry exactly as \protected@write would have expanded it
-- (real \thechapter.\thesection formatting, class-specific levels). The
-- orchestrator substitutes only the page number — the one value it owns.
-- \addcontentsline routes through \addtocontents in modern kernels — the
-- flag lets the @raw capture skip what the entry capture already recorded.
tdom_in_acl = false

function tdom_tocline(ext, level, text, anchor)
  if level == '@raw' and tdom_in_acl then return end
  blk_toclines[#blk_toclines + 1] = { e = ext, l = level, t = text, a = anchor ~= '' and anchor or nil }
  -- stream marker: a tocline's PAGE must come from where it sits in the
  -- node stream, not from its block (one block can span many pages)
  pcall(function()
    local m = node.new('whatsit', node.subtype('special'))
    m.data = 'tdom:tl:' .. (#blk_toclines - 1)
    node.write(m)
  end)
end

-- Page-style layer events (\pagestyle/\thispagestyle/\pagenumbering/marks):
-- captured per block AND marked in the node stream at the exact point they
-- occur, so the page builder knows which page each event lands on even when
-- one block spans several pages. The header/footer boxes themselves are
-- typeset by TeX (tdom_hf_*) — nothing is invented.
-- (the value of tex.nest's mode in a paragraph: tex.getmodevalues)
local HMODE = nil
local function paragraph_mode(mode)
  if HMODE == nil then
    HMODE = false
    local ok, values = pcall(tex.getmodevalues)
    for value, name in pairs(ok and values or {}) do
      if name == 'horizontal' then HMODE = value end
    end
  end
  return HMODE and mode == HMODE
end

function tdom_event(kind, a, b, outer)
  if RENDER_MODE and (kind == 'fancy' or kind == 'fpstyle') then return end
  blk_events[#blk_events + 1] = { k = kind, a = a, b = b }
  local ok, err = pcall(function()
    local m = node.new('whatsit', node.subtype('special'))
    m.data = 'tdom:ev:' .. (#blk_events - 1)
    -- In a paragraph the marker stayed inside its line, where the item
    -- stream does not look for it, and the event reached no page (a body
    -- \floatpagestyle after a sentence, audit/scratch r9 float-fixture):
    -- like a \mark, it leaves the line after it (\vadjust).
    if outer and tex.nest.ptr > 0 then
      -- A global page assignment takes effect while TeX is still building
      -- the paragraph/box, even if that material later moves or is thrown
      -- away. Anchor uncertainty before it on the surrounding page list.
      local list = tex.nest[0]
      node.insert_after(list.head, list.tail, m)
      list.tail = m
    elseif paragraph_mode(tex.nest[tex.nest.ptr].mode) then
      local adjust = node.new('adjust')
      adjust.head = m
      node.write(adjust)
    else
      node.write(m)
    end
  end)
  if os.getenv('TDOM_TRACE_EV') then
    texio.write_nl('term and log', 'TDOMEV ' .. kind .. ' idx=' .. (#blk_events - 1) ..
      ' mode=' .. tostring(tex.nest[tex.nest.ptr].mode) .. ' nestptr=' .. tostring(tex.nest.ptr) ..
      ' ok=' .. tostring(ok) .. ' err=' .. tostring(err))
  end
end



function tdom_counter(name, value)
  blk_counters[name] = tonumber(value) or 0
end

function tdom_cites(keys)
  for k in keys:gmatch('[^,%s]+') do
    blk_refs[#blk_refs + 1] = 'cite:' .. k
  end
end

function tdom_bib(key, value)
  blk_labels[#blk_labels + 1] = { k = 'cite:' .. key, v = value }
  pcall(function()
    token.set_macro('b@' .. key, value, 'global')
  end)
end

-- geometry extras collected before tdom_geo (dimens/counts from LaTeX)
function tdom_dim(name, sp)
  geo_extra[name] = bp(tonumber(sp) or 0)
end

function tdom_num(name, value)
  geo_extra[name] = tonumber(value) or 0
end

function tdom_geo_text(name, value)
  geo_extra[name] = tostring(value or '')
end

-- The final clearpage is synthesized by the JS page builder. Read the live
-- newpage definition so older formats and classes using plain vfil keep
-- their original behavior.
function tdom_newpage_geometry()
  local body = (token.get_macro('newpage') or ''):gsub('%s+', '')
  local correction = [[\ifdim\prevdepth>\z@\vskip-\ifdim\prevdepth>\maxdepth\maxdepth\else\prevdepth\fi\fi\vfil]]
  tdom_num('newpageDepthCorrection', body:find(correction, 1, true) and 1 or 0)
end

-- Read the active outputbox plug without running the output routine. The
-- kernel puts a full \vfil at the indicated join; LuaTeX-ja instead moves
-- \@textbottom to the footnotes, leaving \newpage's own fill in place.
function tdom_column_geometry(legacy)
  local name = token.get_macro('l__socket_build/column/outputbox_plug_str')
  local plug = name and token.get_macro('__socket_build/column/outputbox_plug_' .. name .. ':w')
  local body = (plug or ''):gsub('%s+', '')
  local notes = body:find([[\@outputbox@appendfootnotes]], 1, true)
  local floats = body:find([[\@outputbox@attachfloats]], 1, true)
  local fil = body:find([[\@outputbox@appendfil]], 1, true)
  local bottom = body:find([[\@outputbox@append{\@textbottom}\let\@textbottom\relax]], 1, true)
  local saved = body:find([[\@outputbox@reinsertbskip]], 1, true)
  local move = notes and bottom and bottom < notes
  -- Keep the builder's .0001fil for ordinary raggedbottom. Reading it
  -- back rounded to sp would also move lines on title pages with \vfil.
  if move and (token.get_macro('@textbottom') or ''):gsub('%s+', '') ~= [[\vskip\z@\@plus.0001fil]] then
    tex.sprint([[\TDOMmeasurebottom]])
  end
  local fixed = move or (notes and fil and fil < notes)
  tdom_num('fnfixbottom', fixed and 1 or legacy)
  if not (notes and floats) then return end
  tdom_num('bottomFloatsFirst', floats < notes and 1 or 0)
  if fil then
    tdom_geo_text('columnSpace', fil < math.min(notes, floats) and 'before' or 'between')
  elseif saved and saved > math.max(notes, floats) then
    tdom_geo_text('columnSpace', 'after')
  end
end

-- full glue parameters: natural, stretch, shrink + orders (driver sends the
-- components via \gluestretch etc. so nothing is approximated)
function tdom_glue(name, w, st, sh, sto, sho)
  geo_extra[name] = {
    w = bp(tonumber(w) or 0),
    st = bp(tonumber(st) or 0),
    sh = bp(tonumber(sh) or 0),
    sto = tonumber(sto) or 0,
    sho = tonumber(sho) or 0,
  }
end

-- The class's \footnoterule, measured for real: the driver typesets it into
-- box0 and we report its exact vertical recipe (kerns + rules). The page
-- builder replays these items verbatim — no hardcoded class knowledge.
function tdom_footrule(boxnum)
  local box = tex.box[boxnum]
  if not box then return end
  local items = extract_items_of(box.list, box)
  geo_extra['footruleitems'] = items
end

-- ------------------------------------------------------- galley walking

local GLYPH = node.id('glyph')
local RULE = node.id('rule')
local GLUE = node.id('glue')
local KERN = node.id('kern')
local PENALTY = node.id('penalty')
local DISC = node.id('disc')
local WHATSIT = node.id('whatsit')
local INS = node.id('ins')
local MARK = node.id('mark')
local MATH = node.id('math')
local ATTRIBUTE = node.id('attribute')
local MARGIN_KERN = node.id('margin_kern')

local EMPTY_RULE_SUBTYPE = nil
do
  local ok, subtypes = pcall(node.subtypes, 'rule')
  if ok and subtypes then
    for subtype, name in pairs(subtypes) do
      if name == 'empty' then EMPTY_RULE_SUBTYPE = tonumber(subtype) end
    end
  end
end

local LIT_SUB = node.subtype and node.subtype('pdf_literal')
local COL_SUB = node.subtype and node.subtype('pdf_colorstack')
local SPECIAL_SUB = node.subtype and node.subtype('special')
local FX_KIND = {}
for _, name in ipairs({ 'pdf_literal', 'pdf_colorstack', 'pdf_setmatrix', 'pdf_save', 'pdf_restore', 'special', 'late_lua' }) do
  local subtype = node.subtype and node.subtype(name)
  if subtype then FX_KIND[subtype] = name end
end

-- luacolor keeps colors in an attribute and writes them into the page only
-- at shipout (pre_shipout_filter), after this harvest: a box whose glyphs or
-- rules carry that attribute paints a color the resident runs do not show.
local LUACOLOR_ATTR = nil -- resolved once: the preamble has run before any harvest
local function luacolor_attribute()
  if LUACOLOR_ATTR == nil then
    local ok, attr = pcall(function() return oberdiek.luacolor.getattribute() end)
    LUACOLOR_ATTR = ok and tonumber(attr) or false
  end
  return LUACOLOR_ATTR or nil
end

-- Black is the one color the resident runs already paint. luacolor's value
-- table is private, but getvalue() answers an already registered color with
-- its value (a new one only adds an unused entry); ask once, in the root, so
-- every fork inherits the same answer.
local LUACOLOR_BLACK = nil
local function luacolor_black()
  if LUACOLOR_BLACK == nil then
    LUACOLOR_BLACK = {}
    pcall(function()
      for _, color in ipairs({ '0 g 0 G', '0 0 0 rg 0 0 0 RG', '0 0 0 1 k 0 0 0 1 K' }) do
        LUACOLOR_BLACK[oberdiek.luacolor.getvalue(color)] = true
      end
    end)
  end
  return LUACOLOR_BLACK
end

local function note_shipout_color(n)
  if line_fx == nil or line_ca then return end
  local attr = luacolor_attribute()
  local value = attr and node.has_attribute(n, attr)
  if value and not luacolor_black()[value] then line_ca = true end
end

local function note_fx(n)
  local kind = line_fx and FX_KIND[n.subtype]
  if not kind then return end
  -- A late_lua payload may be a Lua function: its tostring() is a heap
  -- address, and galley hashes must stay a pure function of TeX's output.
  local payload = n.data or n.token or ''
  line_fx[#line_fx + 1] = kind .. ':' .. tostring(n.mode or '') .. ':' .. tostring(n.stack or '') .. ':' ..
    tostring(n.command or n.cmd or '') .. ':' .. (type(payload) == 'string' and payload or type(payload))
end

local function check_special(n)
  if SPECIAL_SUB and n.subtype == SPECIAL_SUB and n.data then
    local fn = n.data:match('^tdomfloat:(%d+)$')
    if fn then
      pending_fmarks[#pending_fmarks + 1] = tonumber(fn)
      return true
    end
  end
  return false
end

local function note_font(fid)
  if not fid or fid <= 0 then return end
  -- (the glyph index of each slot an exact run of this block set, for a
  -- font that has one: encode_runs, tdom_font_report)
  blk_fonts[fid] = blk_fonts[fid] or {}
  if not seen_fonts[fid] then
    local f = font.getfont(fid) or {}
    local nz = function(v, plain) if v ~= nil and v ~= plain then return v end end
    seen_fonts[fid] = {
      file = f.filename or '',
      name = f.name or f.fullname or ('font' .. fid),
      size = bp(f.size or 655360),
      encb = f.encodingbytes or 0,
      fmt = f.format or '',
      -- OpenType MATH fonts (unicode-math &c.): their glyphs ARE math even
      -- when individually cmap-clean — the fidelity gate keys off this
      mth = (f.mathparameters or f.MathConstants) and 1 or nil,
      -- what the backend draws a glyph of this font with besides its outline
      -- (font-outlines.js): the face of a collection, slant and extend in
      -- the text matrix, a stroked render mode and its line width, characters
      -- drawn by commands
      sub = nz(f.subfont, 1) and f.subfont > 1 and f.subfont or nil,
      sl = nz(f.slant, 0), xt = nz(f.extend, 1000), sq = nz(f.squeeze, 1000),
      md = nz(f.mode, 0), vf = f.type == 'virtual' and 1 or nil,
      mw = nz(f.mode, 0) and f.width or nil,
    }
  end
end

-- A galley's entry for one font: what the engine registers it by, and what
-- drawing its glyphs from the font file needs. Not part of the galley's
-- identity (galleyIdentityHash hashes the items, not this table).
function tdom_font_report(f, slots)
  local gi, chars = nil, {}
  for c in pairs(slots or {}) do chars[#chars + 1] = c end
  if #chars > 0 then
    table.sort(chars)
    gi = {}
    for i, c in ipairs(chars) do gi[2 * i - 1] = c; gi[2 * i] = slots[c] end
  end
  return { file = f.file, name = f.name, size = f.size, fmt = f.fmt, mth = f.mth,
    sub = f.sub, sl = f.sl, xt = f.xt, sq = f.sq, md = f.md, mw = f.mw, vf = f.vf, gi = gi }
end

local function hex2(v)
  return string.format('%02x', math.max(0, math.min(255, math.floor(v + 0.5))))
end

local function parse_color(data)
  if not data then return nil end
  -- recognize the common color ops emitted by the LaTeX color stack
  local r, g, b = data:match('^([%d.]+)%s+([%d.]+)%s+([%d.]+)%s+rg')
  if r then return '#' .. hex2(r * 255) .. hex2(g * 255) .. hex2(b * 255) end
  local gr = data:match('^([%d.]+)%s+g')
  if gr then local v = hex2(gr * 255) return '#' .. v .. v .. v end
  local c, m, y, k = data:match('^([%d.]+)%s+([%d.]+)%s+([%d.]+)%s+([%d.]+)%s+k')
  if c then
    return '#' .. hex2(255 * (1 - math.min(1, c + k))) ..
      hex2(255 * (1 - math.min(1, m + k))) ..
      hex2(255 * (1 - math.min(1, y + k)))
  end
  return nil
end

-- Walker state: color stack shared across the whole galley walk.
local colstack = {}
local function curcolor()
  return colstack[#colstack] or '#000000'
end

-- The color luacolor gives a node (its attribute value -> the PDF color
-- operator luacolor will write at shipout). luacolor's value table is a
-- private upvalue of getvalue(); it is read once and kept by reference, so
-- colors registered later are found too. Without it every glyph and rule a
-- luacolor document colors (luwa-ul loads it) was painted black on the
-- browser-drawn layer over an exact picture (tdom-engine #17).
local LUACOLOR_MAP = nil
local function luacolor_map()
  if LUACOLOR_MAP == nil then
    LUACOLOR_MAP = false
    pcall(function()
      local getvalue = oberdiek.luacolor.getvalue
      for i = 1, 16 do
        local name, value = debug.getupvalue(getvalue, i)
        if not name then break end
        if name == 'map' and type(value) == 'table' then
          LUACOLOR_MAP = value
          break
        end
      end
    end)
  end
  return LUACOLOR_MAP or nil
end
local LUACOLOR_PARSED = {}
local function node_color(n)
  local attr = n and luacolor_attribute()
  local value = attr and node.has_attribute(n, attr)
  if value then
    local map = luacolor_map()
    local data = map and map[value]
    if type(data) == 'string' then
      local col = LUACOLOR_PARSED[data]
      if col == nil then
        col = parse_color(data) or false
        LUACOLOR_PARSED[data] = col
      end
      if col then return col end
    end
  end
  return curcolor()
end

-- RuleRunV2 retains the raw LuaTeX evidence that `rule=true` used to erase.
-- In particular subtype=3 is empty_rule in certified LuaTeX PDF profiles:
-- it participates in layout but the production backend emits no paint.
-- (Nodes with the same attributes share one attribute list, and the empty
-- rules of a paragraph all do: the signature is kept by list for the length
-- of one walk, during which no list is made or freed.)
local ATTR_SIG = {}
local attr_list_of = node.direct and node.direct.getattributelist and node.direct.todirect and function(n)
  return node.direct.getattributelist(node.direct.todirect(n))
end or nil
local function rule_attr_signature(n)
  local list = n and attr_list_of and attr_list_of(n) or nil
  local kept = list and ATTR_SIG[list]
  if kept then return kept end
  local parts = {}
  local a = n and n.attr
  if a and a.id ~= ATTRIBUTE then a = a.next end -- skip attribute_list head
  while a and a.id == ATTRIBUTE do
    parts[#parts + 1] = tostring(a.number or 0) .. ':' .. tostring(a.value or 0)
    a = a.next
  end
  local sig = table.concat(parts, ',')
  if list then ATTR_SIG[list] = sig end
  return sig
end

local function rule_run(n, x, dy, effective_w, effective_h, effective_d, color)
  return {
    rule = true,
    rv = 2,
    rs = n and (n.subtype or -1) or -1,
    rw = n and (n.width or 0) or 0,
    rh = n and (n.height or 0) or 0,
    rd = n and (n.depth or 0) or 0,
    ri = n and (n.index or 0) or 0,
    rl = n and (n.left or 0) or 0,
    rr = n and (n.right or 0) or 0,
    rdir = n and (n.dir or '') or '',
    ra = rule_attr_signature(n),
    x = x,
    dy = dy,
    w = bp(effective_w),
    h = bp(effective_h) + bp(effective_d),
    c = color or curcolor(),
  }
end

local function resident_backend_profile()
  return {
    schema = 2,
    engine = status.luatex_engine or 'luatex',
    version = status.luatex_version or 0,
    revision = tonumber(status.luatex_revision) or 0,
    outputMode = tex.outputmode or 0,
    capture = 'resident-post-linebreak',
    emptyRuleSubtype = EMPTY_RULE_SUBTYPE or -1,
    format = status.format_id or '',
  }
end

-- Emit into `out` flat runs: {f=,s=,dy=,x=,c=,m=,g='utf8 string'}
-- and rules {rule=true,x=,dy=,w=,h=}. dy is relative to the line baseline
-- (negative = raised). Runs are split at every kern/glue so the browser does
-- no shaping of its own: positions are TeX's. m=1 comes from TeX's inline
-- math boundary nodes, so \mathrm and other text-font math remain identifiable.

local walk_h, walk_v
local ltj_dirs = luatexja and luatexja.dir_table
local ltj_dir_attr = ltj_dirs and luatexbase.attributes['ltj@dir']
local ltj_dir_id = ltj_dirs and luatexja.userid_table.DIR
local ltj_user_whatsit = node.subtype('user_defined')

local function note_vertical_list(n)
  if not JOB or JOB.tate or not ltj_dir_attr or n.subtype ~= ltj_user_whatsit or n.user_id ~= ltj_dir_id then return end
  local dir = node.has_attribute(n, ltj_dir_attr)
  if dir and dir > 0 and dir ~= ltj_dirs.dir_yoko then JOB.tate = true end
end

local function leader_rule(n)
  if node.getleader then
    return node.getleader(n)
  end
  return n.leader
end

local function emit_leader_rule(n, parent, x, dy0, out)
  local lead = leader_rule(n)
  if not lead or lead.id ~= RULE then return false end
  local w = node.effective_glue(n, parent) or n.width or 0
  if w <= 0 then return false end
  -- (a running height or depth is the box's, as hlist_out resolves it)
  local h = lead.height or 0
  local d = lead.depth or 0
  if h < -1073741823 then h = parent and parent.height or 0 end
  if d < -1073741823 then d = parent and parent.depth or 0 end
  out[#out + 1] = rule_run(lead, x, dy0 - bp(h), w, h, d, node_color(lead))
  return true
end

-- (punctuation_ink is walk_h's alone, in a block: the main chunk is near
-- Lua's limit of 200 locals)
do
-- Japanese punctuation can have a full-em PDF advance but a much smaller
-- outline. Capture the real native glyph's horizontal bounds, in bp from
-- its origin. Unmeasured or transformed fonts keep their full advance.
local function punctuation_ink(f, ch, cp, n)
  if not f or not ch or ch.commands or f.type == 'virtual' or
      (f.slant or 0) ~= 0 or (f.extend or 1000) ~= 1000 or
      (f.squeeze or 1000) ~= 1000 or (f.mode or 0) ~= 0 or
      (n.expansion_factor or 0) ~= 0 then return nil end
  local desc = f.descriptions and f.descriptions[cp]
  local box = desc and desc.boundingbox
  local factor = f.parameters and f.parameters.hfactor
  if not box or not ch.index or desc.index ~= ch.index or not factor or factor <= 0 or
      type(box[1]) ~= 'number' or type(box[3]) ~= 'number' or box[1] >= box[3] then return nil end
  return {bp(box[1] * factor), bp(box[3] * factor)}
end

-- Box leaders (\dotfill, the dots of a table of contents): copies of the
-- box, placed as hlist_out places them (tex.web §626), in sp from the left
-- edge of the box around them. Aligned leaders stand on multiples of their
-- width from that edge; \cleaders and \xleaders share out what is left.
-- (\gleaders align to the page, which a galley does not know: not drawn.)
local function emit_leader_boxes(n, parent, x, x0, dy0, out, in_math)
  local box = leader_rule(n)
  if not box or (box.id ~= HLIST and box.id ~= VLIST) or n.subtype == 103 then return end
  local rule_wd = node.effective_glue(n, parent) or 0
  local leader_wd = box.width or 0
  if leader_wd <= 0 or rule_wd <= 0 then return end
  local cur = math.floor((x - x0) * SP2BP + 0.5)
  rule_wd = rule_wd + 10 -- (compensates for floating-point rounding, as TeX does)
  local edge = cur + rule_wd
  local lx = 0
  if n.subtype == 100 then
    local save = cur
    cur = leader_wd * (cur // leader_wd)
    if cur < save then cur = cur + leader_wd end
  else
    local lq, lr = rule_wd // leader_wd, rule_wd % leader_wd
    if n.subtype == 101 then
      cur = cur + lr // 2
    else
      lx = lr // (lq + 1)
      cur = cur + (lr - (lq - 1) * lx) // 2
    end
  end
  while cur + leader_wd <= edge do
    local bx = x0 + bp(cur)
    if box.id == HLIST then
      walk_h(box.list, box, bx, dy0 + bp(box.shift or 0), out, in_math)
    else
      walk_v(box, bx, dy0 + bp(box.shift or 0), out, in_math)
    end
    cur = cur + leader_wd + lx
  end
end

walk_h = function(head, parent, x0, dy0, out, math_mode, continued_math)
  local x = x0
  local run = nil
  local in_math = math_mode or continued_math or false
  local function flush()
    if run and #run.g > 0 then
      run.w = math.max(0, x - run.x)
      out[#out + 1] = run
    end
    run = nil
  end
  local n = head
  while n do
    local id = n.id
    if id == GLYPH or id == RULE then note_shipout_color(n) end
    if id == GLYPH then
      note_font(n.font)
      local fi = seen_fonts[n.font]
      local gy = dy0 - bp(n.yoffset or 0)
      local gx = x + bp(n.xoffset or 0)
      local gc = node_color(n)
      if not run or run.f ~= n.font or run.dy ~= gy or run.c ~= gc or
          (run.m and true or false) ~= in_math then
        flush()
        run = {
          f = n.font,
          s = fi and fi.size or 10,
          dy = gy,
          x = gx,
          c = gc,
          m = in_math and 1 or nil,
          g = {},
          gh = 0,
          gd = 0,
        }
      end
      -- slots below 32 (legacy greek etc.) travel as PUA so JSON stays clean
      local c = n.char or 63
      local legacy = fi and fi.name and fi.name:find('^cm%l*%d')
      -- Legacy Computer Modern (Type1) glyphs — i.e. classic math setups —
      -- cannot be reproduced exactly in the browser (no Type1 @font-face,
      -- twins differ subtly), and OpenType MATH font glyphs go through
      -- TeX's math machinery (variants, extensibles, italic correction).
      -- Either way the LINE needs an exact preview chunk; the twin/glyph
      -- approximation is at best a brief bridge until it lands.
      if in_math or legacy or (fi and fi.mth) then
        line_x = true
      end
      -- (a run that is shown as exact pixels says where each of its glyphs
      -- stands and which slot of the font it is: encode_runs)
      -- So does every glyph of a font the browser is not given as it is
      -- (a TFM font: Type 1 behind pdftex.map; one slanted, extended,
      -- squeezed or stroked by the text matrix) and one parked in the PUA.
      if in_math or legacy or (fi and (fi.mth or fi.encb ~= 2 or fi.sl or fi.xt or fi.sq or fi.md)) then run.ex = true end
      -- Glyphs outside cmap reach: luaotfload parks unencoded glyphs
      -- (math size variants, extensible pieces) in the PUA planes, and
      -- anything ≥ 0x110000 is not even valid UTF-8 for the payload.
      -- The browser has no way to address these — no glyph bridge.
      if c >= 0x110000 then
        c = 63
        line_x = true
        line_xb = true
      elseif (c >= 0xE000 and c <= 0xF8FF and not legacy) or c >= 0xF0000 then
        line_x = true
        line_xb = true
        run.ex = true
      end
      if c < 32 then c = 0xE000 + c end
      run.g[#run.g + 1] = { c, gx, n.char or 63, n.expansion_factor or 0 }
      -- actual glyph extents from TeX's font tables (needed for the OMX
      -- vertical correction when substituting unicode twins client-side)
      local fdata = font.getfont(n.font)
      local cinfo = fdata and fdata.characters and fdata.characters[n.char]
      if cinfo then
        if #run.g == 1 and not in_math and ((c >= 0x3001 and c <= 0x301b) or
            c == 0xff08 or c == 0xff09 or c == 0xff0c or c == 0xff0e) then
          run.ink = punctuation_ink(fdata, cinfo, c, n)
        elseif run.ink then
          run.ink = nil
        end
        if bp(cinfo.height or 0) > run.gh then run.gh = bp(cinfo.height or 0) end
        if bp(cinfo.depth or 0) > run.gd then run.gd = bp(cinfo.depth or 0) end
      end
      -- font expansion (microtype): the paragraph builder scales each
      -- glyph by expansion_factor millionths; font kerns carry the added
      -- amount itself. Without it every later glyph on the line drifts.
      local w = n.width or 0
      x = x + bp(w + w * (n.expansion_factor or 0) / 1000000)
    elseif id == KERN then
      flush()
      x = x + bp((n.kern or 0) + (n.expansion_factor or 0))
    elseif id == MARGIN_KERN then
      -- character protrusion shifts the line's glyphs into the margin
      flush()
      x = x + bp(n.width or 0)
    elseif id == GLUE then
      flush()
      if not emit_leader_rule(n, parent, x, dy0, out) then emit_leader_boxes(n, parent, x, x0, dy0, out, in_math) end
      x = x + bp(node.effective_glue(n, parent) or 0)
    elseif id == HLIST then
      flush()
      walk_h(n.list, n, x, dy0 + bp(n.shift or 0), out, in_math)
      x = x + bp(n.width or 0)
    elseif id == VLIST then
      flush()
      walk_v(n, x, dy0 + bp(n.shift or 0), out, in_math)
      x = x + bp(n.width or 0)
    elseif id == RULE then
      flush()
      local w = n.width
      local h = n.height
      local d = n.depth
      if w and w < -1073741823 then w = parent and parent.width or 0 end
      if h and h < -1073741823 then h = parent and parent.height or 0 end
      if d and d < -1073741823 then d = parent and parent.depth or 0 end
      out[#out + 1] = rule_run(n, x, dy0 - bp(h), w, h, d, node_color(n))
      x = x + bp(w or 0)
    elseif id == MATH then
      -- inline math on/off marker: the surrounding line must be shown as
      -- an exact preview chunk (fidelity gate) — math never rides the
      -- browser glyph path by default
      flush()
      line_x = true
      in_math = math_mode or n.subtype == 0
      -- \mathsurround travels on the math node (kern-like, or glue in
      -- LuaTeX's mathsurroundskip form); zero in almost every document
      local mw = 0
      pcall(function() mw = node.effective_glue(n, parent) or 0 end)
      if mw == 0 then mw = n.surround or 0 end
      x = x + bp(mw)
    elseif id == DISC then
      -- post-linebreak: the replace text is what shows mid-line
      flush()
      if n.replace then
        local fake = node.hpack(node.copy_list(n.replace))
        walk_h(fake.list, fake, x, dy0, out, in_math)
        x = x + bp(fake.width or 0)
        node.free(fake)
      end
    elseif id == WHATSIT then
      note_vertical_list(n)
      note_fx(n)
      if COL_SUB and n.subtype == COL_SUB then
        flush()
        local cmd = n.command or n.cmd
        local col = n.data and parse_color(n.data)
        if cmd == 1 then
          colstack[#colstack + 1] = col or curcolor()
        elseif cmd == 2 then
          colstack[#colstack] = nil
        elseif col then
          colstack[#colstack] = col
        end
      elseif LIT_SUB and n.subtype == LIT_SUB then
        blk_gfx = true
      else
        check_special(n)
      end
    end
    n = n.next
  end
  flush()
  return in_math
end
end

-- A paragraph may break inside inline math. Only its line hboxes share
-- the open math state; nested boxes have their own lists. (HLIST subtype 1
-- is a paragraph line; a literal, not a local: see punctuation_ink.)

walk_v = function(box, x0, baseline_dy, out, math_mode)
  -- box is a vlist whose baseline sits at baseline_dy; contents start at its top
  local y = baseline_dy - bp(box.height or 0)
  local n = box.list
  local continued_math = false
  while n do
    local id = n.id
    if id == HLIST then
      local base = y + bp(n.height or 0)
      local is_line = n.subtype == 1
      local open = walk_h(n.list, n, x0 + bp(n.shift or 0), base, out, math_mode, is_line and continued_math)
      if is_line then continued_math = open end
      y = y + bp(n.height or 0) + bp(n.depth or 0)
    elseif id == VLIST then
      walk_v(n, x0 + bp(n.shift or 0), y + bp(n.height or 0), out, math_mode)
      y = y + bp(n.height or 0) + bp(n.depth or 0)
    elseif id == RULE then
      note_shipout_color(n)
      local h = n.height
      local d = n.depth
      local w = n.width
      if h and h < -1073741823 then h = 26214 end
      if d and d < -1073741823 then d = 0 end
      if w and w < -1073741823 then w = box.width end
      out[#out + 1] = rule_run(n, x0, y, w, h, d, node_color(n))
      y = y + bp(h) + bp(d)
    elseif id == GLUE then
      local gh = node.effective_glue(n, box) or 0
      -- rule leaders in a vlist (vlist_out): as tall as the glue, as wide
      -- as the rule or, running, as the box, at the box's left edge
      local lead = leader_rule(n)
      if lead and lead.id == RULE and gh > 0 then
        note_shipout_color(lead)
        local w = lead.width or 0
        if w < -1073741823 then w = box.width or 0 end
        out[#out + 1] = rule_run(lead, x0, y, w, gh, 0, node_color(lead))
      end
      y = y + bp(gh)
    elseif id == KERN then
      y = y + bp(n.kern or 0)
    elseif id == WHATSIT then
      note_vertical_list(n)
      note_fx(n)
      if LIT_SUB and n.subtype == LIT_SUB then blk_gfx = true end
    end
    n = n.next
  end
end

TDOM_FLOATBOX = 253 -- overwritten after \newbox\TDOMfloatbox

local function is_dummy(n)
  return n and n.id == HLIST and node.has_attribute(n, DUMMY_ATTR) ~= nil
end

local function new_dummy()
  local d = node.new('hlist')
  d.width = 0
  d.height = 0
  d.depth = 0
  node.set_attribute(d, DUMMY_ATTR, 1)
  return d
end

-- Walk a vertical node list into items. Glue carries its FULL specification
-- (natural/stretch/shrink + orders, subtype) because the orchestrator's page
-- builder runs TeX's own break-cost arithmetic over these values.
-- `parentBox` is nil for the top-level MVL harvest (glue there is unset, so
-- natural width IS the effective width).
local top_epochs = {} -- per top-level item: the EPOCH_ATTR stamp of its node
local function extract_items(head, parentBox)
  local items = {}
  local continued_math = false
  local n = head
  while n do
    local id = n.id
    if id == WHATSIT then note_vertical_list(n) end
    local before = #items
    if is_dummy(n) then
      -- the page-keeper box: not document content
    elseif not parentBox and node.has_attribute(n, LASTSKIP_ATTR) then
      -- the \lastskip primer: only present to make this block's leading
      -- \addvspace merge; its height belongs to the PREVIOUS block's galley
    elseif id == HLIST or id == VLIST or id == RULE then
      local h = n.height or 0
      local d = n.depth or 0
      local w = n.width or 0
      if id == RULE then
        if w < -1073741823 then w = (parentBox and parentBox.width) or tex.dimen.textwidth or 0 end
        if h < -1073741823 then h = 26214 end
        if d < -1073741823 then d = 0 end
      end
      local runs = {}
      -- visual-fidelity flags accumulate across the whole (possibly nested)
      -- walk of this one top-level line box
      line_x = false
      line_xb = false
      line_fx = {}
      line_ca = false
      if id == HLIST then
        -- shift_amount is how TeX indents \parshape/\hangindent lines —
        -- LaTeX lists live on it. The nested walks (519/587) honored it;
        -- the top-level line boxes must too, or every \item renders at the
        -- body margin (found by the Phase-0 farm's dx metric).
        local is_line = n.subtype == 1
        local open = walk_h(n.list, n, bp(n.shift or 0), 0, runs, false, is_line and continued_math)
        if is_line then continued_math = open end
      elseif id == VLIST then
        -- (runs stand from the item's baseline, as for a line: the box's
        -- contents start its height above it. Passing the height put them
        -- that far down, over the text below: tex64-internal #128)
        walk_v(n, bp(n.shift or 0), 0, runs)
      else
        note_shipout_color(n)
        runs[1] = rule_run(n, 0, -bp(h), w, h, d, '#000000')
      end
      local item = { k = 'box', h = bp(h), d = bp(d), w = bp(w), runs = runs }
      if line_x then item.x = 1 end
      if line_xb then item.xb = 1 end
      if #line_fx > 0 then item.fx = md5.sumhexa(table.concat(line_fx, '\n')) end
      if line_ca then item.ca = 1 end
      line_fx = nil
      line_ca = false
      if #pending_fmarks > 0 then
        item.fm = pending_fmarks
        pending_fmarks = {}
      end
      items[#items + 1] = item
    elseif id == GLUE then
      if not parentBox and (n.subtype or 0) == 10 then
        -- \topskip glue is page-builder machinery, not document content:
        -- the orchestrator's page builder inserts its own \topskip at real
        -- page tops. (It can appear here when TeX's dormant builder saw an
        -- "empty" page, e.g. right after boot or an absorbed output.)
      else
        local eff
        if parentBox then
          eff = bp(node.effective_glue(n, parentBox) or n.width)
        else
          eff = bp(n.width or 0)
        end
        local it = { k = 'glue', a = eff, sub = n.subtype or 0 }
        -- stretch/shrink only matter for the top-level stream (page
        -- breaking); inside packed boxes the set values are already final
        if not parentBox then
          if (n.stretch or 0) ~= 0 then
            it.st = bp(n.stretch)
            it.sto = n.stretch_order or 0
          end
          if (n.shrink or 0) ~= 0 then
            it.sh = bp(n.shrink)
            it.sho = n.shrink_order or 0
          end
        end
        items[#items + 1] = it
      end
    elseif id == KERN then
      items[#items + 1] = { k = 'kern', a = bp(n.kern or 0) }
    elseif id == PENALTY then
      items[#items + 1] = { k = 'pen', v = n.penalty or 0 }
    elseif id == INS then
      -- a footnote (or other insert): capture its typeset content.
      -- n.height is what TeX subtracts from the page goal.
      local content = n.head or n.list
      local sub = extract_items(content, n)
      local total = 0
      for _, it in ipairs(sub) do
        if it.k == 'box' then total = total + it.h + it.d
        elseif it.k == 'glue' or it.k == 'kern' then total = total + (it.a or 0) end
      end
      items[#items + 1] = {
        k = 'ins',
        class = n.subtype or 0,
        items = sub,
        h = bp(n.height or 0),
        d = bp(n.depth or 0),
        hc = total,
      }
    elseif id == WHATSIT then
      if check_special(n) then
        -- a vertical-mode float anchor: record it as a stream item at its
        -- exact position (LaTeX considers the float exactly here)
        for _, fn in ipairs(pending_fmarks) do
          items[#items + 1] = { k = 'fm', n = fn }
        end
        pending_fmarks = {}
      elseif SPECIAL_SUB and n.subtype == SPECIAL_SUB and n.data and n.data:match('^tdom:eject') then
        local pen, witness = n.data:match('^tdom:eject:(%-?%d+):?(%d*)$')
        if witness and witness ~= '' then items[#items + 1] = { k = 'ev', n = tonumber(witness) } end
        items[#items + 1] = { k = 'eject', v = tonumber(pen) or -10000 }
      elseif SPECIAL_SUB and n.subtype == SPECIAL_SUB and n.data and n.data:match('^tdom:sout:') then
        items[#items + 1] = { k = 'sout', v = tonumber(n.data:match('^tdom:sout:(%-?%d+)')) or -10002 }
      elseif SPECIAL_SUB and n.subtype == SPECIAL_SUB and n.data and n.data:match('^tdom:tb:') then
        -- a part of a tabularray long table begins here (tdom_table_open)
        local t, part, top, room, lo, hi = n.data:match('^tdom:tb:(%d+):(%d+):(%d):(%-?%d*):(%-?%d*):(%-?%d*)$')
        local function at(sp) return sp ~= '' and bp(tonumber(sp)) or nil end
        items[#items + 1] = { k = 'tb', n = tonumber(t), s = tonumber(part), top = top == '1' and 1 or nil,
          r = at(room), lo = at(lo), hi = at(hi) }
      elseif SPECIAL_SUB and n.subtype == SPECIAL_SUB and n.data and n.data:match('^tdom:fb:') then
        local below, above = n.data:match('^tdom:fb:(%d):(%d)')
        items[#items + 1] = { k = 'fb', below = tonumber(below) or 0, above = tonumber(above) or 0 }
      elseif SPECIAL_SUB and n.subtype == SPECIAL_SUB and n.data and n.data:match('^tdom:sf:') then
        items[#items + 1] = { k = 'sf', a = n.data:match('^tdom:sf:(%a?)') or '' }
      elseif SPECIAL_SUB and n.subtype == SPECIAL_SUB and n.data and n.data:match('^tdom:par:sf:') then
        -- read in a paragraph: it belongs before the paragraph (moved below)
        items[#items + 1] = { k = 'sf', a = n.data:match('^tdom:par:sf:(%a?)') or '', par = (not parentBox) or nil }
      elseif SPECIAL_SUB and n.subtype == SPECIAL_SUB and n.data and n.data:match('^tdom:enlarge') then
        local sp, star = n.data:match('^tdom:enlarge:(-?%d+):(%d)')
        items[#items + 1] = { k = 'enlarge', a = bp(tonumber(sp) or 0), star = tonumber(star) }
      elseif SPECIAL_SUB and n.subtype == SPECIAL_SUB and n.data and n.data:match('^tdom:ev:') then
        -- page-style event marker: travels in the stream so the page
        -- builder knows EXACTLY which page the event lands on (a single
        -- block can span pages with \pagenumbering changes in between)
        local ei = tonumber(n.data:match('^tdom:ev:(%d+)')) or 0
        items[#items + 1] = { k = 'ev', n = ei }
      elseif SPECIAL_SUB and n.subtype == SPECIAL_SUB and n.data and n.data:match('^tdom:tl:') then
        -- tocline marker: same stream-anchoring for contents entries
        local ti = tonumber(n.data:match('^tdom:tl:(%d+)')) or 0
        items[#items + 1] = { k = 'tl', n = ti }
      elseif LIT_SUB and n.subtype == LIT_SUB then
        blk_gfx = true
      end
    end
    if not parentBox and #items > before then
      local epoch = EPOCH_ATTR and node.has_attribute(n, EPOCH_ATTR) or 0
      for i = before + 1, #items do top_epochs[i] = epoch end
    end
    n = n.next
  end
  -- \suppressfloats read in a paragraph applies to the page the material
  -- before the paragraph is on (LaTeX sets the flag as it reads the macro,
  -- before the paragraph's lines reach the page): its mark, which \vadjust
  -- put below its line, goes to before the paragraph's \parskip
  -- (tex-templates.js TDOM@floatmark; tex64-internal #130, audit)
  if not parentBox then
    for i = 1, #items do
      local it = items[i]
      if it.par then
        it.par = nil
        local j = i - 1
        while j >= 1 and not (items[j].k == 'glue' and items[j].sub == 3) do j = j - 1 end
        if j < 1 then j = 1 end
        if j < i then
          table.remove(items, i)
          table.insert(items, j, it)
          if top_epochs[i] ~= nil and #top_epochs >= i then
            local e = table.remove(top_epochs, i)
            table.insert(top_epochs, j, e)
          end
        end
      end
    end
  end
  return items
end

-- referenced before definition inside tdom_footrule
function extract_items_of(head, parentBox)
  return extract_items(head, parentBox)
end

-- --------------------------------------------------- MVL harvest core

-- Reseed the dormant page with a fresh dummy box. The dummy keeps the page
-- non-empty so the page builder never discards leading glue (TeX drops
-- discardables on an empty page) and never inserts \topskip glue — both are
-- the orchestrator's job at real page boundaries.
--
-- IMPORTANT: the builder's internal page_contents FLAG is not reachable
-- from Lua; the driver first contributes a real \hbox to0pt{} (which sets
-- the flag to box_there) and only then calls tdom_seed to swap the list.
-- The flag survives all later list surgery.
-- Reseed THROUGH the real page builder: empty the page, hand a fresh dummy
-- to the CONTRIBUTION list and let build_page move it — TeX then resets its
-- internal page_so_far state (\pagegoal, \pagetotal, \pagedepth) itself.
-- Assigning tex.pagetotal directly does NOT stick: the dormant \pagetotal
-- kept accumulating across blocks and, at \maxdimen (~16384pt ≈ 25 pages of
-- content), the output routine started firing on every contribution — every
-- block past that point died in-chain and fell back to the isolated rescue,
-- which is exactly the "long documents crawl" wall.
-- The page_so_far family (\pagetotal and the rest) cannot be set from Lua:
-- `tex.pagetotal = 0` runs without an error and changes nothing (LuaTeX
-- 1.24: two boxes, the assignment, one more box, and \pagetotal reads all
-- three). The zeroing below was written that way, so the dormant page's
-- total still grew with every block of the lineage, and at \maxdimen
-- (16383 pt: 933 lines of an 11 pt text, 23 pages) the builder fired in the
-- middle of a paragraph. The absorb planted an eject marker the document
-- does not have: a document that runs longer than that without a page break
-- of its own was paginated with a short page every 23 pages (2,600
-- paragraphs: 193 pages against LuaLaTeX's 191; 400 paragraphs: the same 30
-- pages, laid out differently from page 23 on). TeX's own assignment does
-- reset the family; it is run from a macro defined once, so the catcodes of
-- the moment do not matter.
local RESET_PAGE_MACRO = 'tdom@resetpagesofar'
local reset_page_ready = nil
local function reset_page_so_far()
  if reset_page_ready == nil then
    reset_page_ready = pcall(function()
      local body = '\\pagetotal=0pt \\pagestretch=0pt \\pagefilstretch=0pt \\pagefillstretch=0pt ' ..
        '\\pagefilllstretch=0pt \\pageshrink=0pt \\pagedepth=0pt '
      local latex = luatexbase and luatexbase.registernumber and luatexbase.registernumber('catcodetable@latex')
      if latex then token.set_macro(latex, RESET_PAGE_MACRO, body, 'global')
      else token.set_macro(RESET_PAGE_MACRO, body, 'global') end
    end)
  end
  if not reset_page_ready then return false end
  return pcall(function()
    tex.runtoks(function() tex.sprint(token.create(RESET_PAGE_MACRO)) end)
  end)
end

local function reseed_page()
  -- The dormant page is \vsize=\maxdimen, set once by the boot template,
  -- and a class may put the real height back in the middle of a document:
  -- jlreq's \tableofcontents leaves \vsize at \textheight. From there on
  -- the builder filled a real page across blocks and fired the absorb about
  -- once per page of content, each time planting an eject marker the
  -- document does not have (a 72-page book paginated to 74), and a block
  -- taller than the page fired it until the runaway guard killed its fork.
  -- The goal of the page seeded below is read from \vsize, so restore it
  -- first.
  pcall(tex.set, 'global', 'vsize', 1073741823) -- \maxdimen
  local d = new_dummy()
  local oldc = tex.lists.contrib_head
  d.next = oldc
  if oldc then oldc.prev = d end
  tex.lists.page_head = nil
  tex.lists.contrib_head = d
  pcall(function() tex.triggerbuildpage() end)
  -- the builder inserts \topskip glue above the first box of a fresh page;
  -- the dummy is machinery, not content — unlink the glue or every block's
  -- harvest would begin with a phantom 10pt
  local h = tex.lists.page_head
  if h and h.id == GLUE and h.next and is_dummy(h.next) then
    tex.lists.page_head = h.next
    h.next.prev = nil
    h.next = nil
    node.free(h)
  end
  -- Zero the WHOLE page_so_far family. The dormant page never goes through
  -- fire_up, so the stretch/shrink accumulators grow monotonically across
  -- every block in the lineage; past ~25 pages of cumulative content the
  -- typesetting child starts spinning forever (every in-chain job times
  -- out and the whole document degrades to the rescue path).
  -- (through TeX: the assignments from Lua below are kept for an engine
  -- where they work, but in LuaTeX 1.24 they do nothing)
  if not os.getenv('TDOM_NO_PAGE_RESET') then reset_page_so_far() end
  pcall(function()
    tex.pagetotal = 0
    tex.pagestretch = 0
    tex.pagefistretch = 0
    tex.pagefilstretch = 0
    tex.pagefillstretch = 0
    tex.pagefilllstretch = 0
    tex.pageshrink = 0
    tex.pagedepth = 0
  end)
  -- The builder also remembers where it would break and what the inserts
  -- on this page cost, and none of that is reset either (the page never
  -- becomes empty, so freeze_page_specs never runs). Once the accumulated
  -- insert height of some class passes its \dimen, every later insert adds
  -- its \floatingpenalty to \insertpenalties; at 10000 the cost is
  -- awful_bad and the builder fires at best_page_break, a node of a page
  -- harvested long ago. fire_up then walks the page list for a pointer that
  -- is not on it and never returns (a silent C spin: every in-chain job of a
  -- book timed out from the third list item of its first chapter on).
  pcall(function() tex.insertpenalties = 0 end)
  pcall(function() tex.lists.best_page_break = nil end)
  pcall(function() tex.lists.least_page_cost = 1073741823 end) -- awful_bad
  pcall(function() tex.lists.page_ins_head = nil end)
end

-- The engine keeps this file in the work directory while a keystroke waits
-- for the chain lock (engine-v3.js #keystrokeWaiting). A background JOB then
-- takes the interactive allowance: the keystroke waits for this step's
-- collect, and a later background step collects instead.
local function keystroke_waiting()
  if not WORKDIR then return false end
  local f = io.open(WORKDIR .. '/keystroke-waiting', 'r')
  if not f then return false end
  f:close()
  return true
end

-- A background step collects in slices and stops when a keystroke starts
-- waiting meanwhile: arriving mid-collect it used to wait for the rest
-- (0.8-2.5 s). The cycle stays open in this checkpoint, and the next step
-- that collects finishes it. Returns whether the cycle finished.
local GC_SLICE_KB = 16384
local function gc_finish_background_cycle()
  while not collectgarbage('step', GC_SLICE_KB) do
    if keystroke_waiting() then return false end
  end
  return true
end

local function gc_collect_background()
  if not gc_finish_background_cycle() then return false end
  local live = collectgarbage('count')
  -- A cycle may have started before the current JOB's allocations. Its
  -- first count can still include dead tables and token userdata from
  -- furniture recording. Confirm growth with a fresh cycle before it can
  -- permanently reduce the document's resident checkpoint budget.
  if live > math.max(TDOM_GC_FLOOR, gc_base_kb) then
    if keystroke_waiting() or not gc_finish_background_cycle() then return false end
    live = collectgarbage('count')
  end
  TDOM_GC_FLOOR = live
  return true
end

local function checkpoint_gc(initial, interactive, elapsed_s)
  if os.getenv('TDOM_NO_CKPT_GC') then return end
  if initial or not TDOM_GC_FLOOR then
    gc_collect()
    return
  end
  local background = not interactive
  interactive = interactive or keystroke_waiting()
  local kb = collectgarbage('count')
  -- a block the guard collected is measured again at its boundary
  if not gc_guard_kb and kb <= gc_limit_kb(interactive and 2 or 1) then return end
  if (elapsed_s or 0) > GC_DEFER_AFTER_S and kb <= gc_limit_kb(2) + 262144 then return end
  if background and not gc_guard_kb then
    gc_collect_background()
    return
  end
  gc_collect()
end

function tdom_seed()
  luacolor_black() -- once in the root, before any fork
  -- (read right after this call, before the first fork: the positions a
  -- block's pictures read are recorded, tdom_page_art_query)
  tex.print(tdom_pos_query_wrap())
  scan_paint_callbacks(true) -- anything the boot template added after GEO
  if luatexbase and luatexbase.add_to_callback then
    pcall(luatexbase.add_to_callback, 'buildpage_filter', note_trail, TRAIL_CALLBACK)
  end
  pcall(function() tex.triggerbuildpage() end)
  local old = tex.lists.page_head
  local oldc = tex.lists.contrib_head
  tex.lists.contrib_head = nil
  tex.lists.page_head = nil
  if old then node.flush_list(old) end
  if oldc then node.flush_list(oldc) end
  reseed_page()
  -- fresh document start: no interline glue above the first line
  tex.nest[0].prevdepth = -65536000
  -- tdom_real_root already settled the heap right before its fork; a
  -- second full cycle here would only re-dirty the pages that root shares
  if not TDOM_GC_FLOOR then checkpoint_gc(true) end
  -- Readiness includes the font warmup and heap cleanup. A JOB measured
  -- before this point would charge preamble work to its source block.
  -- (with the id of the list of names its jobs report a digest of, or -)
  conn:send('HELLO ckpt 0 ' .. fk.getpid() .. ' ' .. (WATCH_ID or '-') .. '\n')
  texio.write_nl('tdom: daemon resident, checkpoint 0, pid ' .. fk.getpid())
end

-- Collect the freshly typeset MVL nodes (page list + any contributions the
-- page builder has not moved yet), as one continuous node list COPY-FREE.
local function harvest_nodes()
  pcall(function() tex.triggerbuildpage() end)
  if os.getenv('TDOM_TRACE_OUTPUT') then
    texio.write_nl('term and log', 'TDOMTRACE harvest job=' .. tostring(JOB and JOB.id) .. ' vsize=' .. tostring(tex.vsize) .. ' goal=' .. tostring(tex.pagegoal) .. ' total=' .. tostring(tex.pagetotal) .. ' inspen=' .. tostring(tex.insertpenalties))
  end
  local head = tex.lists.page_head
  local contrib = tex.lists.contrib_head
  -- detach both lists from TeX first, then reseed through the builder
  tex.lists.page_head = nil
  tex.lists.contrib_head = nil
  reseed_page()
  if head and contrib then
    local tail = node.tail(head)
    tail.next = contrib
    contrib.prev = tail
  end
  return head or contrib
end

-- Safety net: if something in the document force-ejects a page (\pagebreak,
-- \clearpage internals, a package's raw \penalty-10000), the output routine
-- fires. We absorb \box255 back into the dormant page, plant an eject marker
-- so the orchestrator breaks the page at exactly this point, and continue.
-- Resetting deadcycles below disables TeX's own output-loop protection, so
-- the absorb routine carries its own: a sane block fires the output routine
-- at most a handful of times (\clearpage = 2). A block that keeps firing is
-- caught in a page-builder cycle the dormant-page model cannot represent —
-- exit the fork child cleanly; the orchestrator rescues the block through
-- the isolated exact-render path instead of spinning forever.
local absorb_fires = 0
function tdom_absorb_reset()
  absorb_fires = 0
end

-- tabularray breaks a long table itself: it asks \pagegoal and \pagetotal how
-- much of the page is left and ends the part with \newpage. On the dormant
-- page \pagegoal is \maxdimen, so every table was one box, taller than the
-- page or not. In a JOB or RENDER the driver reads \pagegoal through
-- tdom_table_goal while such a table is built (tex-templates.js): the room the
-- page builder gave each part of the table on the last pass, which the block's
-- job carries (job-body.js), or no end where nothing is known yet.
--
-- Each part leaves a marker `tdom:tb:<table>:<part>:<top>:<room>:<lo>:<hi>`
-- (sp): the room it was set for, and the rooms from `lo` up to `hi` for which
-- tabularray breaks at the same row. The page builder reports the room it has
-- there; outside those limits the table is set again (rescue-offsets.js).
-- (\pagetotal and its kin come from TeX: after `tex.pagetotal = 0`, which
-- reseed_page runs, `tex.pagetotal` reads that 0 and no longer TeX's value.)
do
  local NO_END = 1000000000
  local rooms, count, st = {}, 0, nil

  function tdom_tables_reset()
    rooms, count, st = {}, 0, nil
  end

  -- { table, part, room, 1 when nothing stands above it on its page, shrink }
  function tdom_table_rooms(list)
    for _, r in ipairs(list) do
      rooms[r[1]] = rooms[r[1]] or {}
      rooms[r[1]][r[2]] = { room = r[3], top = r[4] == 1, shrink = r[5] }
    end
  end

  -- What the wrapper relies on: a tabularray that reads \pageshrink just
  -- before it pushes a table that has no room for its first row.
  function tdom_table_ready()
    local body = token.get_macro('__tblr_build_long_table:n')
    local ok = body and body:find('\\pageshrink', 1, true) and body:find('\\TblrNewPage', 1, true) and
      pcall(function()
        return tex.dimen['l__tblr_remain_height_dim'] + tex.dimen['l__tblr_next_rows_dim']
      end)
    tex.sprint(ok and '1' or '0')
  end

  local function plant()
    local m = node.new('whatsit', SPECIAL_SUB)
    local given = st.given
    st.head = ('tdom:tb:%d:%d:%d:%s:'):format(st.table, st.part, st.top and 1 or 0, given and given.room or '')
    m.data = st.head .. ':'
    st.mark = m
    if tex.nest.ptr > 0 then
      local list = tex.nest[0]
      node.insert_after(list.head, list.tail, m)
      list.tail = m
    else
      node.write(m)
    end
  end

  local function size(name)
    local b = tex.box[name]
    return b and b.height + b.depth or 0
  end

  -- The limits of the part that ends here: `left` is what it has left below
  -- its last row, `next` the rows that did not fit (or the last ones set).
  local function settle(how)
    local left = tex.dimen['l__tblr_remain_height_dim']
    local rows = tex.dimen['l__tblr_next_rows_dim']
    local kind = st.first and 'first' or 'middle'
    local around = size('l__tblr_table_' .. kind .. 'head_box') + size('l__tblr_table_' .. kind .. 'foot_box')
    local lo, hi = '', ''
    if how == 'end' then
      lo = st.room - (left - around)
    elseif around + rows <= left then
      lo = st.room - (left - around - rows) -- (a break the author asked for)
    else
      hi = st.room + (around + rows - left)
      if how ~= 'push' then lo = st.room - (left - around) end
    end
    st.mark.data = st.head .. lo .. ':' .. hi
  end

  function tdom_table_open(total, depth, shrink)
    if not (JOB and JOB.tables) or tex.nest.ptr ~= 0 or tex.vsize < 1073741823 then
      tex.sprint('0')
      return
    end
    count = count + 1
    local own = rooms[count] or {}
    local given = own[0]
    st = {
      table = count, part = 0, own = own, given = given, top = given and given.top or false,
      first = true, fires = absorb_fires, shrink = shrink,
    }
    local at = total + depth
    st.room = given and given.room or NO_END - at
    if not st.top then st.goal = at + st.room end
    plant()
    tex.sprint('1')
  end

  local function goal(total)
    if st.pushed or absorb_fires ~= st.fires then
      settle(st.pushed and 'push' or 'break')
      if not st.pushed then st.first = false end
      st.pushed, st.fires = false, absorb_fires
      st.part = st.part + 1
      st.given, st.top = st.own[st.part], false
      st.room = st.given and st.given.room or tex.dimen.textheight
      st.goal = total + st.room
      plant()
    elseif not st.goal then
      -- the first question is whether the page is empty, the second how much
      -- of it is left once the table's own first box stands on it
      if not st.asked then
        st.asked = true
        return 1073741823
      end
      st.goal = total + st.room
    end
    return st.goal
  end

  function tdom_table_goal(total)
    tex.sprint(goal(total) .. 'sp')
  end

  -- Read for the glue that pushes the whole table to the next page: it has to
  -- overfill the page the block lands on, whose shrink is not on this one.
  -- (The same length is taken back after the break: a point more is no error.)
  function tdom_table_shrink(shrink)
    local above = st.given and st.given.shrink or 0
    st.pushed = true
    tex.sprint(above + shrink - st.shrink + 65536 .. 'sp')
  end

  function tdom_table_close()
    if st.goal then settle('end') end
    st = nil
  end
end

function tdom_absorb_output(boxnum)
  absorb_fires = absorb_fires + 1
  if absorb_fires > 50 then
    texio.write_nl('term and log', 'tdom: output routine fired ' .. absorb_fires ..
      ' times in one block — page-builder cycle, bailing out of this fork')
    fk._exit(3)
  end
  -- LuaTeX ignores a tex.deadcycles assignment. Queue TeX's own reset to
  -- run inside \output after this call; without it every absorbed fire
  -- (two per \clearpage) accumulated along the fork lineage, and ~100 pages
  -- in each later eject died with "Output loop" and a forced \shipout.
  tex.sprint('\\deadcycles=0\\relax')
  local pen = tex.outputpenalty or -10000
  if os.getenv('TDOM_TRACE_OUTPUT') then
    local jid = JOB and JOB.id or '?'
    local desc = {}
    local dlen = 0
    local n = tex.box[boxnum] and tex.box[boxnum].list or nil
    while n and dlen < 10 do
      dlen = dlen + 1
      local t = node.type(n.id)
      if t == 'penalty' then t = t .. '(' .. (n.penalty or 0) .. ')' end
      desc[dlen] = t
      n = n.next
    end
    texio.write_nl('term and log', 'TDOMTRACE absorb job=' .. jid .. ' pen=' .. pen ..
      ' box255=[' .. table.concat(desc, ' ') .. (n and ' ...' or '') .. ']')
  end
  local b = tex.box[boxnum]
  local list = nil
  if b then
    list = b.list
    b.list = nil
    tex.box[boxnum] = nil -- frees the (now empty) ordinary box register
  end
  -- (a page-art render: \c@page becomes the folio of the next line's page)
  if TDOM_PAGE_ART and list then tdom_page_art_absorbed(list) end
  -- An explicit eject is a real TeX boundary in the continuous body job.
  -- Carry its witness on the existing eject node. Harvest places it just
  -- before the break without adding any material to TeX's vertical list.
  local witness
  if pen == -10000 and furniture.trackFolio and not RENDER_MODE then
    -- Harvest leaves only a dummy at a block boundary. The next block's
    -- eject can still end the placed sheet containing the previous blocks.
    local has_body = furniture.bodySinceEject
    furniture.bodySinceEject = false
    -- The placer can have material on the sheet even when the resident
    -- list is empty here: an isolated block typeset that material.
    if JOB and JOB.furnitureWatch then
      local started = furniture_clock()
      local values = furniture_snapshot()
      if values then
        JOB.furnitureSeconds = (JOB.furnitureSeconds or 0) + furniture_clock() - started
        blk_events[#blk_events + 1] = { k = 'hfstate', a = values, b = furniture.folios, watch = furniture.version }
        furniture.folios = nil
        witness = #blk_events - 1
      end
    end
    if has_body then
      -- The dormant walk can count explicit sheets only. JS compares this
      -- count with the actual placed folio before trusting an assignment.
      tex.setcount('global', 'TDOM@realpage', tex.getcount('TDOM@realpage') + 1)
    end
  end
  local marker = nil
  if pen > -10002 then
    -- a genuine eject (\newpage -10000 / \clearpage -10001), not a float
    -- signal: plant the marker at the break position
    marker = node.new('whatsit', SPECIAL_SUB)
    marker.data = 'tdom:eject:' .. pen .. (witness and (':' .. witness) or '')
  elseif pen >= -10003 then
    -- LaTeX's \end@float signal (-10002 from a paragraph, -10003 between
    -- them) of a \marginpar, or of a float the capture did not take: in
    -- print \@specialoutput handles it here and \output ends with
    -- \global\vsize\@colroom. The page builder takes that \vsize at this
    -- position (pagebuilder.js 'sout'): after a longtable with a foot the
    -- rest of the page is broken for the whole \@colroom again
    -- (tex64-internal #147, Astra 17). (-10004, \end@float's first
    -- penalty, only holds the page: \vsize\maxdimen until this one.)
    marker = node.new('whatsit', SPECIAL_SUB)
    marker.data = 'tdom:sout:' .. pen
  end
  local newhead = list
  if not newhead or not is_dummy(newhead) then
    local d = new_dummy()
    d.next = newhead
    if newhead then newhead.prev = d end
    newhead = d
  end
  if marker then
    local tail = node.tail(newhead)
    tail.next = marker
    marker.prev = tail
  end
  -- The output routine left the page truly empty (its internal
  -- page_contents flag included). Hand the material back through the
  -- CONTRIBUTION list so the first box (our dummy) restores the flag; the
  -- \topskip glue the builder puts above the dummy is dropped at harvest.
  local oldc = tex.lists.contrib_head
  if oldc then
    local tail = node.tail(newhead)
    tail.next = oldc
    oldc.prev = tail
  end
  tex.lists.contrib_head = newhead
  pcall(function() tex.pagetotal = 0 end)
end

-- Called from the float environment shims: capture the float box galley.
function tdom_float(n, placement, ftype, wait)
  local box = tex.box[TDOM_FLOATBOX]
  if not box then return end
  colstack = {}
  ATTR_SIG = {}
  local saved_gfx = blk_gfx
  blk_gfx = false
  local saved_marks = pending_fmarks
  pending_fmarks = {}
  local items = extract_items(box.list, box)
  pending_fmarks = saved_marks
  local fgfx = blk_gfx
  blk_gfx = saved_gfx
  -- A float that turns or scales part of itself (\rotatebox, \scalebox,
  -- \resizebox: pdf_setmatrix) is drawn as its picture: the harvest reads
  -- its glyphs where they stand before the matrix, unturned. rotating's
  -- sidewaysfigure is one (tex64-internal #147).
  if not fgfx then
    local function turns(head)
      for m in node.traverse(head) do
        local id = m.id
        if id == WHATSIT and FX_KIND[m.subtype] == 'pdf_setmatrix' then return true end
        if (id == HLIST or id == VLIST) and m.list and turns(m.list) then return true end
      end
      return false
    end
    fgfx = turns(box.list)
  end
  blk_floats[#blk_floats + 1] = {
    n = n,
    placement = placement or 'tbp',
    type = ftype or 'figure',
    w = bp(box.width or 0),
    h = bp(box.height or 0),
    d = bp(box.depth or 0),
    gfx = fgfx,
    -- (drawn from the exact paper only: a twoside sidewaysfigure, whose turn
    -- follows its page's parity, tex-templates.js \TDOM@rotwait)
    wait = wait == '1' or nil,
    -- (a sidewaysfigure turned one fixed way: its picture is made at the odd
    -- page's margin, display-list.js)
    side = wait == 's' or nil,
    items = items,
  }
  if RENDER_MODE then
    FLOAT_COPIES[#FLOAT_COPIES + 1] = node.copy_list(box)
  end
end

-- ---------------------------------------------------------- reporting

local function encode_runs(items)
  -- Runs are split at every kern/glue during the walk, so within a run the
  -- browser reproduces TeX's positions from pure font advances; only the
  -- run-start x needs to travel. Recurses into footnote inserts.
  for _, it in ipairs(items) do
    if it.runs then
      for _, r in ipairs(it.runs) do
        if r.g then
          local chars = {}
          for i, pair in ipairs(r.g) do
            chars[i] = unicode.utf8.char(pair[1] > 0 and pair[1] or 63)
          end
          r.t = table.concat(chars)
          -- A run the browser may not draw from the font it is given
          -- (mathematics, a math or legacy font) also says where each glyph
          -- after the first stands (`gp`, from the run's x) and, where `t`
          -- could not carry it, which slot of the font each glyph is (`gc`):
          -- it is then drawn from the font's outlines (display-list.js `outline`).
          -- An opening paragraph needs every slot, including native text.
          if r.ex or (JOB and JOB.outlines) then
            r.ex = nil
            if #r.g > 1 then
              local gp = {}
              for i, pair in ipairs(r.g) do gp[i] = math.floor((pair[2] - r.x) * 1000 + 0.5) / 1000 end
              r.gp = gp
            end
            local gc, differs = {}, false
            local ge, expanded = {}, false
            for i, pair in ipairs(r.g) do
              gc[i] = pair[3]
              if pair[3] ~= pair[1] then differs = true end
              -- (font expansion: the backend draws the glyph that much wider)
              ge[i] = pair[4]
              if pair[4] ~= 0 then expanded = true end
            end
            if differs then r.gc = gc end
            if expanded then r.ge = ge end
            -- an OpenType font's slot is not its glyph (variants, ssty, PUA):
            -- the index each slot set comes with the font (tdom_font_report)
            local fi, chars = seen_fonts[r.f], blk_fonts[r.f]
            local cs = fi and fi.encb == 2 and chars and font.getfont(r.f)
            cs = cs and cs.characters
            if cs then
              for _, pair in ipairs(r.g) do
                local ch = cs[pair[3]]
                if ch and ch.index and not ch.commands then chars[pair[3]] = ch.index end
              end
            end
          end
          r.g = nil
        end
      end
    end
    if it.items then encode_runs(it.items) end
  end
end

-- Header/footer harvest for the page-style job: the orchestrator sets the
-- page's exact state (folio, \thepage format, style, marks), typesets the
-- head/foot boxes, and we extract their glyph runs like any other galley.
local hf_pages = {}
-- The PDF literals the job's current box drew. A literal TeX makes keeps its
-- payload as a token list, and LuaTeX 1.24 hands Lua the field's name for
-- it (n.data == 'data'), so two heads drawing equal-size opposite diagonals
-- had one fingerprint (audit/scratch r9 diagonal). In the runs job
-- \pdfextension is tdom_hf_ext (hfJobBody): each literal is made here with
-- its payload as a string, which the harvest records with the item
-- (note_fx), and the slot keeps their hash as `hx`/`fx`.
local HF_LITS = {}
local HF_LIT_MODES = { { 'direct', 2 }, { 'page', 1 }, { 'raw', 3 }, { 'text', 4 }, { 'font', 5 } }
local function hf_toks_text(toks)
  local out = {}
  for _, t in ipairs(toks) do
    if t.csname then
      out[#out + 1] = '\\' .. t.csname .. ' '
    elseif t.mode then
      out[#out + 1] = utf8.char(t.mode)
    end
  end
  return table.concat(out)
end
function tdom_hf_ext()
  if not token.scan_keyword('literal') then
    -- any other extension: the primitive reads it as it stands
    token.put_next(token.create('TDOM@pdfext'))
    return
  end
  token.scan_keyword('shipout')
  local mode = 0
  for _, km in ipairs(HF_LIT_MODES) do
    if token.scan_keyword(km[1]) then
      mode = km[2]
      break
    end
  end
  local s = hf_toks_text(token.scan_toks(false, true))
  HF_LITS[#HF_LITS + 1] = mode .. ':' .. s
  local n = node.new('whatsit', 'pdf_literal')
  n.mode = mode
  n.data = s
  node.write(n)
end
function tdom_hf_box(boxnum, page, which)
  local lits = HF_LITS
  HF_LITS = {}
  local box = tex.box[boxnum]
  if not box then return end
  colstack = {}
  ATTR_SIG = {}
  local saved_marks = pending_fmarks
  local saved_gfx = blk_gfx
  pending_fmarks = {}
  blk_gfx = false
  local items = extract_items(box.list, box)
  local gfx = blk_gfx
  blk_gfx = saved_gfx
  pending_fmarks = saved_marks
  -- string key: consecutive integer keys would json-encode as an array
  local key = 'p' .. page
  hf_pages[key] = hf_pages[key] or {}
  hf_pages[key][which] = items
  -- PDF literals (TikZ, often `remember picture, overlay` placed against
  -- `current page`): the runs neither carry that paint nor stand where the
  -- shipped page puts them. The preview takes this band from the canonical
  -- page instead (display-list.js, tdom-engine #17).
  if gfx then hf_pages[key][which .. 'g'] = 1 end
  if #lits > 0 then hf_pages[key][which .. 'x'] = md5.sumhexa(table.concat(lits, '\n')) end
end

-- What a page's head and foot read of its spec (docs/10 §10.7a F2): the job
-- sets each page's two boxes once more with \leftmark, \rightmark and
-- LastPage's value made to report here when they are expanded (hfJobBody,
-- the trace), and keeps for each slot (`hr`, `fr`) what it expanded: 1 the
-- marks, 2 LastPage. A slot that expanded neither on its page came out the
-- same whatever their values; two sampled values cannot show that (a head
-- that prints "Solutions" for one mark only, audit/scratch r11 conditional).
local HF_READS = 0
function tdom_hf_read(bit)
  HF_READS = HF_READS | bit
end
function tdom_hf_trace_begin(initial)
  HF_READS = initial or 0
end
do
local HF_LOG_START, HF_TRACING_MACROS, HF_TRACING_ASSIGNS, HF_TRACING_RESTORES
local HF_STYLE_READS, HF_STYLE_NAMES, HF_STYLE_WRITES = 0, {}, {}
local HF_VALUES, HF_UNCERTAIN, HF_COVERED = {}, {}, nil
local HF_TRACE_ENABLED = true
-- The job supplies these inputs before it even selects the page style.
-- Reads of their values are handled by the page spec and its probes.
local HF_JOB_STATE = {
  ['c@page'] = true, thepage = true, leftmark = true, rightmark = true,
  ['r@LastPage'] = true, ['if@fcolmade'] = true,
  ['f@nch@topfloat'] = true, ['f@nch@botfloat'] = true,
}

function tdom_hf_positions(names)
  for _, name in ipairs(names) do HF_JOB_STATE['pgf@sys@pdf@mark@pos@' .. name] = true end
end

function tdom_hf_state(values, uncertain, covered)
  if not HF_TRACE_ENABLED then return end
  HF_VALUES, HF_UNCERTAIN, HF_COVERED = {}, uncertain, covered
  for name, fingerprint in pairs(values) do
    -- The style/mark timeline can establish a definition on its own. The
    -- same comparison also verifies the TeX state after each replay.
    if Furniture().fingerprint(name) ~= fingerprint then HF_VALUES[name] = true end
  end
end

local function hf_trace_begin(initial)
  if not HF_TRACE_ENABLED then return end
  tdom_hf_trace_begin(initial)
  HF_LOG_START = fk.flush() and lfs.attributes(HF_TRACE_LOG or (WORKDIR .. '/driver.log'), 'size')
  HF_TRACING_MACROS = tex.tracingmacros
  HF_TRACING_ASSIGNS = tex.tracingassigns
  HF_TRACING_RESTORES = tex.tracingrestores
  tex.tracingmacros = 1
  tex.tracingassigns = 1
  tex.tracingrestores = 1
end

local trace_width = tonumber(kpse.var_value('max_print_line')) or 79
local register_prefix = { assign_int = 'count', assign_dimen = 'dimen', assign_glue = 'skip', assign_toks = 'toks' }
local operand_count = { ifx = 2, ifcat = 2, ifdefined = 1, meaning = 1 }
local definition = { def = true, gdef = true, edef = true, xdef = true }
local numeric = { ifnum = true, ifdim = true, ifodd = true, ifcase = true,
  ['the'] = true, number = true, numexpr = true, dimexpr = true, advance = true, divide = true, multiply = true }

-- Adjacent sheets often execute the very same expansions even when their
-- output contains different folios. Reuse the parse only for identical log
-- bytes, starting writes and live token classifications.
local trace_cache, trace_order, trace_bytes = {}, {}, 0
local operand_cache, operand_count_cached = {}, 0
local function trace_operands(body)
  local known = operand_cache[body]
  if known then return known end
  local terms, adjacent = {}, 1
  for at, name, nextAt in body:gmatch('()\\([%w@:_]+)()') do
    local gap = body:sub(adjacent, at - 1)
    local depth = 0
    for c in gap:gmatch('[{}]') do depth = depth + (c == '{' and 1 or -1) end
    terms[#terms + 1] = { name, depth, gap:find('[}#]'), gap:find('[^%s=]'), body:find('^%s*=', nextAt) }
    adjacent = nextAt
  end
  if operand_count_cached >= 4096 then
    operand_cache, operand_count_cached = {}, 0
  end
  operand_cache[body] = terms
  operand_count_cached = operand_count_cached + 1
  return terms
end

local function trace_property(name)
  local t = token.create(name)
  local cmd = t and t.cmdname
  local idx = t and register_prefix[cmd] and t.index
  return idx and idx >= 0 and register_prefix[cmd] .. idx or name, cmd
end

local function trace_matches(kept, initialized)
  for name in pairs(initialized) do if not kept.initialized[name] then return false end end
  for name in pairs(kept.initialized) do if not initialized[name] then return false end end
  for name, value in pairs(kept.properties) do
    local key, cmd = trace_property(name)
    if value.key ~= key or value.command ~= cmd then return false end
  end
  return true
end

local function hf_trace_end(names, initialized)
  if not HF_TRACE_ENABLED then return true end
  tex.tracingrestores = HF_TRACING_RESTORES
  tex.tracingassigns = HF_TRACING_ASSIGNS
  tex.tracingmacros = HF_TRACING_MACROS
  if not HF_LOG_START or not fk.flush() then return false end
  local log = io.open(HF_TRACE_LOG or (WORKDIR .. '/driver.log'), 'rb')
  if not log then return false end
  local length = log:seek('end') - HF_LOG_START
  local trace
  if length > 0 and length <= 8 * 1024 * 1024 and log:seek('set', HF_LOG_START) then trace = log:read(length) end
  log:close()
  if not trace then return false end
  local kept = trace_cache[trace]
  if kept and trace_matches(kept, initialized) then
    for name in pairs(kept.read) do names[name] = true end
    for name in pairs(initialized) do initialized[name] = nil end
    for name in pairs(kept.written) do initialized[name] = true end
    if kept.folio then tdom_hf_read(128) end
    return true
  end
  -- Expansion records name the macro TeX actually ran. References in its
  -- replacement are not expansions: they can be destinations, deferred
  -- definitions, or in paths that were never taken. Inspect the operands
  -- which TeX reads without expanding, and follow native writes/restores.
  local properties, pending, wrapped = {}, {}, {}
  local initial, observed, written = {}, {}, {}
  local folio = false
  for name in pairs(initialized) do initial[name] = true end
  local computed
  local function property(name)
    local cached = properties[name]
    if cached then return cached end
    local key, cmd = trace_property(name)
    cached = { key = key, command = cmd }
    properties[name] = cached
    return cached
  end
  local function read(name)
    local key = property(name).key
    if initialized[name] or initialized[key] then return end
    if name == 'thepage' or name == 'c@page' or key == property('TDOM@realpage').key then folio = true end
    names[name] = true
    observed[name] = true
  end
  local function operands(body, ownPictureId)
    local remaining, previous, destination = 0, nil, nil
    local depth, conditional = 0, false
    local writes, planned = {}, nil
    for _, term in ipairs(trace_operands(body)) do
      local name = term[1]
      depth = depth + term[2]
      if planned and depth == 0 and term[3] then
        writes[planned] = true
        planned = nil
      end
      if term[4] then remaining, previous, destination = 0, nil, nil end
      -- \let\expandafter\x\expandafter=\y (LaTeX's \t@st@ic): the
      -- \expandafters run first; the \let still assigns \x from \y
      if name == 'expandafter' and (previous == 'let' or destination) then goto next_term end
      if destination then
        pending[destination] = name
        if depth == 0 and not conditional then writes[destination] = true end
        destination = nil
      elseif previous == 'let' then
        destination = name
        if depth == 0 and not conditional then planned = name end
      elseif definition[previous] then
        if depth == 0 and not conditional then planned = name end
      elseif remaining > 0 then
        if depth ~= 0 or not writes[name] then read(name) end
        remaining = remaining - 1
      elseif previous ~= 'futurelet' then
        local cmd = property(name).command
        -- PGF allocates the remembered-position key in this PDF. A read
        -- of its counter elsewhere (e.g. printed by the header) still
        -- needs the body record.
        if not (ownPictureId and name == 'pgf@picture@serial@count') and (depth ~= 0 or not writes[name]) and
            (cmd == 'if_test' or cmd == 'set_font' or
              (register_prefix[cmd] and (numeric[previous] or not term[5]))) then
          read(name)
        end
        -- (a conditional inside braces is a definition's text or a group's:
        -- it does not make the assignments after the group conditional)
        if cmd == 'if_test' and depth == 0 then conditional = true end
      end
      remaining = operand_count[name] or remaining
      previous = name
      ::next_term::
    end
  end
  local function record(line)
    local lead = line:byte()
    if lead == 123 then -- {
      local assigned = line:match('^{into \\([%w@:_]+)[= ]') or line:match('^{reassigning \\([%w@:_]+)[= ]')
      if assigned then
        local from = pending[assigned]
        if from then read(from) end
        pending[assigned], initialized[assigned] = nil, true
      else
        local restored = line:match('^{restoring \\([%w@:_]+)[= ]')
        if restored then initialized[restored] = nil end
      end
    elseif lead == 92 then -- backslash
      local name, body = line:match('^\\([%w@:_]+)[^>]*%-%>(.*)$')
      if name then
        pending = {}
        read(name)
        operands(body, name == 'pgfpicture')
        computed = nil
        if body:find('\\csname', 1, true) then
          for prefix, argument in body:gmatch('\\csname%s*([%w@:_]*)#(%d)%s*\\endcsname') do
            computed = computed or {}
            computed[argument] = prefix
          end
        end
      end
    elseif lead == 35 then -- #
      local argument, body = line:match('^#(%d+)<%-(.*)$')
      if body then
        operands(body)
        local name = computed and computed[argument] and body:match('^([%w@:_]+)%s*$')
        if name then read(computed[argument] .. name) end
      end
    end
  end
  for line in (trace .. '\n'):gmatch('([^\n]*)\n') do
    if #line >= trace_width then
      wrapped[#wrapped + 1] = line
    elseif #wrapped > 0 then
      wrapped[#wrapped + 1] = line
      record(table.concat(wrapped))
      for i = #wrapped, 1, -1 do wrapped[i] = nil end
    else
      record(line)
    end
  end
  if folio then tdom_hf_read(128) end
  if #trace <= 1024 * 1024 then
    if not kept then
      while #trace_order >= 24 or trace_bytes + #trace > 4 * 1024 * 1024 do
        local evicted = table.remove(trace_order, 1)
        trace_cache[evicted] = nil
        trace_bytes = trace_bytes - #evicted
      end
      trace_order[#trace_order + 1] = trace
      trace_bytes = trace_bytes + #trace
    end
    for name in pairs(initialized) do written[name] = true end
    trace_cache[trace] = { initialized = initial, properties = properties, read = observed, written = written, folio = folio }
  end
  return true
end

local HF_REPLAY_WRITES, HF_REPLAY_READS = {}, {}
function tdom_hf_replay_reset() HF_REPLAY_WRITES, HF_REPLAY_READS = {}, {} end
function tdom_hf_replay_begin() hf_trace_begin(0) end

function tdom_hf_replay_end()
  hf_trace_end(HF_REPLAY_READS, HF_REPLAY_WRITES)
end

local function hf_slot_evidence()
  local names = { ['$font'] = true, ['$color'] = true }
  for name in pairs(HF_STYLE_NAMES) do names[name] = true end
  local initialized = {}
  for name in pairs(HF_STYLE_WRITES) do initialized[name] = true end
  if not hf_trace_end(names, initialized) then tdom_hf_read(64) end
  local deps = {}
  local blocked = {}
  for name in pairs(names) do
    if not HF_JOB_STATE[name] and name:sub(1, 4) ~= 'TDOM' then
      if HF_UNCERTAIN[name] or HF_VALUES[name] or
          (HF_COVERED and not HF_COVERED[name] and name ~= '$font' and name ~= '$color') then
        tdom_hf_read(64)
        blocked[#blocked + 1] = name
      end
      deps[#deps + 1] = name
    end
  end
  table.sort(deps)
  table.sort(blocked)
  return HF_READS, deps, blocked
end

function tdom_hf_style_begin()
  hf_trace_begin(0)
end

function tdom_hf_style_end()
  HF_STYLE_NAMES, HF_STYLE_WRITES = {}, {}
  for name in pairs(HF_REPLAY_READS) do HF_STYLE_NAMES[name] = true end
  for name in pairs(HF_REPLAY_WRITES) do HF_STYLE_WRITES[name] = true end
  if not hf_trace_end(HF_STYLE_NAMES, HF_STYLE_WRITES) then tdom_hf_read(64) end
  HF_STYLE_READS = HF_READS
end

function tdom_hf_slot_begin()
  hf_trace_begin(HF_STYLE_READS)
end

function tdom_hf_render_trace(page, which)
  if not HF_TRACE_ENABLED then return end
  local out = assert(io.open('tdom-hf-reads', 'a'))
  local reads, deps, blocked = hf_slot_evidence()
  out:write(page, ' ', which, ' ', reads, ' ', table.concat(deps, ','), '\n')
  out:close()
  if os.getenv('TDOM_TRACE_HF') then texio.write_nl('log', 'TDOM furniture ' .. page .. which .. ' blocked: ' .. table.concat(blocked, ',')) end
end

function tdom_hf_position_pass() HF_TRACE_ENABLED = false end

function tdom_page_read()
  if furniture.trackFolio and JOB and JOB.ckpt >= 0 and not furniture.before then
    furniture.read = true
    if tex.currentiflevel > 0 then
      local value = tex.getcount('TDOM@realpage')
      furniture.folios = furniture.folios or {}
      if furniture.folios[#furniture.folios] ~= value then
        furniture.folios[#furniture.folios + 1] = value
      end
    end
  end
end

function tdom_pagectr_begin(before, wrapperDepth)
  if not furniture.trackFolio then return end
  furniture.before = before
  -- A copied primitive register may bypass the read hook. An enclosing
  -- conditional is then unproved, even when the current folio agrees.
  furniture.guard = furniture.read or (wrapperDepth and tex.currentiflevel > wrapperDepth)
end

function tdom_clear_to(parity, twoside)
  tdom_event('cleardouble', parity, '')
  if twoside and furniture.trackFolio and JOB and JOB.ckpt >= 0 then
    local value = tex.getcount('TDOM@realpage')
    if (value % 2 == 1) ~= (parity == 'odd') then tex.setcount('global', 'TDOM@realpage', value + 1) end
  end
end

function tdom_pagenum(format)
  if not furniture.trackFolio then
    tdom_event('pagenum', format, '')
    return
  end
  local placed = tex.nest.ptr == 0
  tdom_event('pagenum', format, nil, not placed)
  local event = blk_events[#blk_events]
  event.before, event.guard = furniture.before, furniture.guard or not placed or nil
  furniture.before = nil
end

function tdom_pagectr(kind, after, operand)
  local before, guard = furniture.before, furniture.guard
  furniture.before = nil
  if before == nil then return end
  local n = kind == 'add' and after - before or after
  local literal = operand:match('^%s*[+-]?%s*%d+%s*$') or
    operand:match('^%s*\\numexpr%s+[%d%s()+*/-]+\\relax%s*$') or
    (kind == 'add' and operand:match('^%s*\\@ne%s*$') and n == 1)
  if (kind == 'add' and literal and n == 0) or (kind == 'set' and after == before and
      (operand:match('^%s*\\value%s*{page}%s*$') or operand:match('^%s*\\c@page%s*$'))) then return end
  local placed = tex.nest.ptr == 0
  tdom_event('pagectr', kind, placed and literal and tostring(n) or '?', not placed)
  local event = blk_events[#blk_events]
  event.before, event.guard = before, guard or nil
end

function tdom_hf_trace(page, which)
  local key = 'p' .. page
  hf_pages[key] = hf_pages[key] or {}
  local reads, deps, blocked = hf_slot_evidence()
  hf_pages[key][which .. 'r'] = reads
  hf_pages[key][which .. 'deps'] = deps
  if os.getenv('TDOM_TRACE_HF') then hf_pages[key][which .. 'blocked'] = blocked end
  HF_READS = 0
  HF_LITS = {}
end

end -- furniture expansion trace

function tdom_hf_flush()
  for _, page in pairs(hf_pages) do
    if page.h then encode_runs(page.h) end
    if page.f then encode_runs(page.f) end
  end
  local fonts = {}
  for fid in pairs(blk_fonts) do
    local f = seen_fonts[fid]
    if f then
      fonts[tostring(fid)] = tdom_font_report(f, blk_fonts[fid])
    end
  end
  -- answered under the job's own request id: a reply that outlived its
  -- wait can never be taken for a later job's (header-scheduler.js)
  local id = (JOB and JOB.id) or '__hf'
  local payload = jenc({ block = id, hf = hf_pages, fonts = fonts, backend = resident_backend_profile() })
  conn:send('GALLEY ' .. id .. ' ' .. #payload .. '\n')
  conn:send(payload)
  fk._exit(0)
end

function tdom_furniture_prepare()
  if JOB.furnitureWatch and JOB.furnitureCarry and #blk_events == 0 and
      not JOB.had_error and furniture.last then
    furniture.snapshot = furniture.last
    return
  end
  local started = furniture_clock()
  local snapshot = furniture_snapshot()
  if not snapshot then return end
  JOB.furnitureStarted = started
  local observations = {snapshot}
  for _, event in ipairs(blk_events) do
    if event.k == 'hfstate' then observations[#observations + 1] = event.a end
  end
  furniture.snapshot = snapshot
  Furniture().prepareChecks(observations)
end

function tdom_report()
  -- (always: it takes the observer off the callback)
  local job_read = tdom_read_changes(JOB.read)
  JOB.read = nil
  if JOB.had_error then job_read = nil end
  if JOB.furnitureStarted then
    JOB.furnitureSeconds = (JOB.furnitureSeconds or 0) + furniture_clock() - JOB.furnitureStarted
  end
  if os.getenv('TDOM_TRACE_MEM') then
    local ok, st = pcall(status.list)
    st = ok and st or {}
    local t0 = os.clock()
    for _ = 1, 5000 do
      local g = node.new('glue')
      node.free(g)
    end
    local tg = (os.clock() - t0) * 1000
    t0 = os.clock()
    for _ = 1, 2000 do
      local h = node.new('hlist')
      node.free(h)
    end
    local th = (os.clock() - t0) * 1000
    texio.write_nl('term and log', string.format(
      'TDOMMEM job=%s tot=%s str=%s fil=%s fill=%s shr=%s dep=%s',
      tostring(JOB and JOB.id or '?'),
      tostring(tex.pagetotal), tostring(tex.pagestretch), tostring(tex.pagefilstretch),
      tostring(tex.pagefillstretch), tostring(tex.pageshrink), tostring(tex.pagedepth)))
  end
  -- cross-block layout state: the next block's leading interline glue and
  -- \@afterheading behavior depend on these — they join the state vector so
  -- the orchestrator's convergence check re-typesets downstream blocks
  -- whenever they move (same mechanism as counters).
  blk_counters['tdom@pd'] = math.floor(tex.nest[0].prevdepth or 0)
  -- trailing vertical skip (for the NEXT block's \addvspace merge): the last
  -- glue on the list before harvest, in sp. Non-glue tail = no mergeable skip.
  do
    pcall(function() tex.triggerbuildpage() end)
    local list = tex.lists.contrib_head or tex.lists.page_head
    local t = list and node.tail(list)
    local ls = 0
    while t do
      if is_dummy(t) then
        -- keeper box: keep scanning past it
      elseif t.id == GLUE then ls = t.width break
      else break end
      t = t.prev
    end
    blk_counters['tdom@ls'] = math.floor(ls)
  end
  local TR0 = os.gettimeofday and os.gettimeofday() or os.clock()
  local head = harvest_nodes()
  colstack = {}
  ATTR_SIG = {}
  pending_fmarks = {}
  top_epochs = {}
  -- A skimmed job (the opening preview's replay of a block nobody reads:
  -- reopen-run.js) leaves TeX as any job does and reports nothing of what it
  -- typeset: its nodes are let go unread.
  local items = JOB.skim and {} or extract_items(head, nil)
  local epochs = {}
  for i = 1, #items do epochs[i] = top_epochs[i] or 0 end
  scan_paint_callbacks(true)
  local w, hsum = 0, 0
  for _, it in ipairs(items) do
    if it.k == 'box' then
      if (it.w or 0) > w then w = it.w end
      hsum = hsum + it.h + it.d
    elseif it.k == 'glue' or it.k == 'kern' then
      hsum = hsum + (it.a or 0)
    end
  end
  encode_runs(items)
  if not JOB.skim then
    for _, f in ipairs(blk_floats) do encode_runs(f.items) end
  end
  local trail_marks = {}
  for i, sample in ipairs(blk_trail or {}) do trail_marks[i] = md5.sumhexa(sample) end
  -- complete font table for THIS galley: every id its runs reference
  local fonts = {}
  for fid in pairs(blk_fonts) do
    local f = seen_fonts[fid]
    if f then
      fonts[tostring(fid)] = tdom_font_report(f, blk_fonts[fid])
    end
  end
  local TR1 = os.gettimeofday and os.gettimeofday() or os.clock()
  local tm = nil
  if os.getenv('TDOM_TRACE_JOB') then
    -- where the job's time went: its own CPU, the kernel's (page faults), and how many of those
    local was, now = JOB.usage, JOB.usage and { fk.usage() }
    tm = {
      userMs = was and math.floor((now[1] - was[1]) * 100 + 0.5) / 100 or nil,
      sysMs = was and math.floor((now[2] - was[2]) * 100 + 0.5) / 100 or nil,
      faults = was and now[3] - was[3] or nil,
      cowFaults = was and now[4] - was[4] or nil,
      -- fonts this job had to load: ones the checkpoint it was forked from did not have
      fontsLoaded = JOB.fontMax and (function()
        local names = {}
        for id = JOB.fontMax + 1, font.max() do
          local ok, f = pcall(font.getfont, id)
          names[#names + 1] = ok and f and (tostring(f.name or f.fullname or '?'):sub(1, 60) .. '@' .. tostring(f.size and math.floor(f.size / 65536 * 100 + 0.5) / 100 or '?')) or ('#' .. id)
        end
        return #names > 0 and names or nil
      end)() or nil,
      typeset = math.floor((TR0 - (T_JOB or TR0)) * 100000 + 0.5) / 100,
      harvest = math.floor((TR1 - TR0) * 100000 + 0.5) / 100,
      heapKb = collectgarbage('count'),
      -- this job ran in a spare continuation: pages it read ahead, ms that
      -- took, fonts it loaded ahead
      spareTouched = SPARE.touched,
      spareMs = SPARE.ms and math.floor(SPARE.ms * 100 + 0.5) / 100 or nil,
      fontsAhead = SPARE.ahead,
      warmMs = SPARE.warmMs and math.floor(SPARE.warmMs * 100 + 0.5) / 100 or nil,
      -- epoch ms, to place the job between the orchestrator's own stamps
      -- (seconds and the fraction apart: the encoder keeps few digits)
      forkMs = T_RECV and T_FORKED and (T_FORKED - T_RECV) * 1000 or nil,
      setupMs = T_FORKED and T_JOB and (T_JOB - T_FORKED) * 1000 or nil,
      recvSec = T_RECV and math.floor(T_RECV) or nil,
      recvFrac = T_RECV and (T_RECV - math.floor(T_RECV)) * 1000 or nil,
      doneSec = os.gettimeofday and math.floor(TR1) or nil,
      doneFrac = os.gettimeofday and (TR1 - math.floor(TR1)) * 1000 or nil,
      gcFloorKb = TDOM_GC_FLOOR,
      interactive = JOB.interactive,
      -- the base priority the scheduler gave the job (macOS; tdomfork.c set_interactive)
      priority = JOB.priority,
    }
  end
  local capture = nil
  if JOB.capture and head then
    -- COPY-FREE hand-off: extraction only walked the list, so the very nodes
    -- TeX just built can remain owned by this checkpoint and be shipped by a
    -- later fork.  A descendant JOB drops the inherited list before it
    -- typesets, preventing captures from accumulating down the lineage.
    drop_capture()
    CAPTURE_HEAD = head
    CAPTURE_ID = JOB.id
    CAPTURE_TOKEN = JOB.capture
    capture = JOB.capture
  end
  -- the fonts this job holds that the checkpoint it was forked from has not
  -- ("<size in sp> <name>" lines)
  local font_list = SPARE.fonts and JOB.fontBase and font_specs_since(JOB.fontBase) or nil
  -- (where not all of them can be asked for again: those that can, FONTS)
  local font_home = SPARE.fonts and JOB.fontBase and not font_list and font_specs_since(JOB.fontBase, true) or nil
  -- (one of them that its lineage held ahead: TeX did not find it by its name and size)
  local font_again = nil
  if FONT_HOME_HELD then
    local again = {}
    for spec in (font_list or font_home or ''):gmatch('[^\n]+') do
      if FONT_HOME_HELD[spec] then again[#again + 1] = spec end
    end
    if #again > 0 then font_again = table.concat(again, '\n') end
  end
  -- A job that ran in the spare that held fonts ahead (FONTS) lists none of
  -- those: they are not its own. The list left for the spares of this point
  -- (what the job before it here had to load) stays the block's all the
  -- same: the next keystroke's spare holds none ahead, and is to load them.
  -- They stay on the list, in their order; one that this spare loaded for
  -- the point itself is there once, as in any spare's job.
  if font_list and SPARE.homeLines and FONT_HOME_HELD then
    local left = fk.fonts_get(JOB.ckpt, 1)
    if left and left ~= '' then
      local lines, ahead = {}, {}
      for spec in left:gmatch('[^\n]+') do
        lines[#lines + 1] = spec
        if not FONT_HOME_HELD[spec] then ahead[spec] = (ahead[spec] or 0) + 1 end
      end
      for spec in font_list:gmatch('[^\n]+') do
        if (ahead[spec] or 0) > 0 then ahead[spec] = ahead[spec] - 1 else lines[#lines + 1] = spec end
      end
      font_list = table.concat(lines, '\n')
    end
  end
  JOB.fontList = font_list
  local snapshot = furniture.snapshot
  furniture.snapshot = nil
  if snapshot then
    Furniture().finishChecks()
    local digest = snapshot == furniture.last and furniture.prior or md5.sumhexa(jenc({snapshot, furniture.version}))
    furniture.block = { before = furniture.prior, after = digest, values = snapshot,
      watch = furniture.version, folios = furniture.folios }
    furniture.prior = digest
    furniture.last, furniture.lastVersion = snapshot, furniture.version
  end
  local payload = JOB.skim and jenc_wire({
    tm = tm,
    block = JOB.id,
    skim = 1,
    closure = JOB.had_error and 'error' or 'native',
    closure_error = JOB.error,
    backend = resident_backend_profile(),
  }) or jenc_wire({
    tm = tm,
    -- this job ran in a spare continuation: pages it read ahead, fonts it loaded ahead
    spare = SPARE.touched and { pages = SPARE.touched, fonts = SPARE.ahead or 0,
      -- (the fonts of the chapter before it had loaded, FONTS: lines read, fonts, KB, the line that would not load)
      home = SPARE.homeLines and { lines = SPARE.homeLines, fonts = SPARE.homeFonts, kb = SPARE.homeKb, failed = SPARE.homeFailed } or nil } or nil,
    -- fonts this job itself had to load
    fontLoads = JOB.fontBase and font.max() - JOB.fontBase - (SPARE.ahead or 0) or nil,
    -- (the engine hands the list back when the caret comes to this block: SPARE)
    fontList = font_list and font_list ~= '' and font_list or nil,
    fontHome = font_home and font_home ~= '' and font_home or nil,
    fontAgain = font_again,
    block = JOB.id,
    capture = capture,
    gfx = blk_gfx,
    tdomTate = JOB.tate or nil,
    w = w,
    h = hsum,
    d = 0,
    items = items,
    floats = blk_floats,
    fonts = fonts,
    labels = blk_labels,
    refs = blk_refs,
    state = blk_counters,
    -- what the watched names hold at the block's end (nil: none watched)
    defs = (not JOB.had_error) and watch_digest() or nil,
    toclines = blk_toclines,
    events = blk_events,
    furniture = furniture.block,
    furnitureMs = JOB.furnitureSeconds and JOB.furnitureSeconds * 1000 or nil,
    closure = JOB.had_error and 'error' or 'native',
    closure_error = JOB.error,
    tdomSourceCatcodesSafe = JOB.sourceCatcodesSafe == true,
    tdomRead = job_read,
    tdomActive = JOB.activeChars ~= '' and JOB.activeChars or nil,
    tdomMathMacros = not JOB.had_error and JOB.mathMacros or nil,
    -- the groups the block left open (+) or closed (-) of those it began
    -- in: a command name being typed can take the `\end` after it as its
    -- argument (name-run.js, tex64-internal #131)
    tdomGroupDelta = (not JOB.had_error and JOB.group0) and tex.currentgrouplevel - JOB.group0 or nil,
    -- and the environment current at its end, when the block began in
    -- another one and left a group open (one it began and did not close)
    tdomOpenEnv = (not JOB.had_error and JOB.group0 and tex.currentgrouplevel > JOB.group0 and
      token.get_macro('@currenvir') ~= JOB.env0) and token.get_macro('@currenvir') or nil,
    tdomMathActive = JOB.mathActiveChars ~= '' and JOB.mathActiveChars or nil,
    trail = md5.sumhexa(table.concat(blk_trail or {}, '\n')),
    trailMarks = trail_marks,
    epochs = epochs,
    paintLate = paint_late,
    -- the block's pictures read positions on the page (page-art.js)
    posq = tdom_pos_queried() and 1 or nil,
    backend = resident_backend_profile(),
  })
  local TJ = os.gettimeofday and os.gettimeofday() or os.clock()
  if head and not capture then node.flush_list(head) end
  local TE = os.gettimeofday and os.gettimeofday() or os.clock()
  conn:send('GALLEY ' .. JOB.id .. ' ' .. #payload .. '\n')
  conn:send(payload)
  if TRACE_USAGE and WORKDIR and JOB.keystroke then
    local f = io.open(WORKDIR .. '/spare-trace.log', 'a')
    if f then
      f:write(string.format('payload %d bytes encode %.2f ms flush %.2f ms send %.2f ms\n', #payload, (TJ - TR1) * 1000,
        (TE - TJ) * 1000, ((os.gettimeofday and os.gettimeofday() or os.clock()) - TE) * 1000))
      f:close()
    end
  end
  payload, items = nil, nil -- not live across the collect
  local gc_started = os.gettimeofday and os.gettimeofday() or os.clock()
  local recording = (JOB.furnitureSeconds or 0) - (JOB.furnitureSetupSeconds or 0)
  checkpoint_gc(JOB.calibrate, JOB.interactive, (T_JOB or 0) > 0 and gc_started - T_JOB - recording or 0)
  local gc_ms = ((os.gettimeofday and os.gettimeofday() or os.clock()) - gc_started) * 1000 + gc_guard_ms
  -- this child now becomes the next checkpoint in the chain
  CKPT = JOB.ckpt
  -- (Windows: and the private memory a clone of this checkpoint is charged)
  conn:send('CKPT ' .. CKPT .. ' ' .. fk.getpid() .. ' ' .. (TDOM_GC_FLOOR or 0) .. ' ' .. gc_ms ..
    (fk.commit and ' ' .. fk.commit() or '') .. '\n')
  -- (the reader waited for the job, not for what this checkpoint does while it rests)
  if JOB.interactive then fk.set_interactive(0) end
  local keystroke, list = JOB.keystroke, JOB.fontList
  JOB = nil
  SPARE.touched, SPARE.ms, SPARE.ahead, SPARE.base, SPARE.warmMs = nil, nil, nil, nil, nil
  SPARE.home, SPARE.homeLines, SPARE.homeFonts, SPARE.homeKb, SPARE.homeFailed = nil, nil, nil, nil, nil
  if SPARE.on and keystroke then
    -- this job's pages are told to the next keystroke's spare (tdom_wait)
    SPARE.owed = true
    -- and the fonts it had that the checkpoint before it has not
    -- (left as it is when it says the same: a spare that has loaded the
    -- list is not asked again)
    if list and list ~= (fk.fonts_get(CKPT, 1) or '') then
      -- A font listed twice was loaded ahead and then loaded again by the
      -- job: it is not one TeX finds again by its name and size (a package
      -- defined it itself). Loading ahead only costs here: leave this point
      -- of the document to ordinary jobs.
      local seen, twice = {}, false
      for line in list:gmatch('[^\n]+') do
        twice = twice or seen[line] == true
        seen[line] = true
      end
      fk.fonts_put(CKPT, not twice and list)
    end
  end
end

-- ------------------------------------------------------------ shipping

-- Graphics may paint outside their logical TeX box. Preserve a physical
-- page's horizontal overhang; the host still clips at the document page.
local function render_horizontal_padding()
  local pad = math.max(tex.dimen.paperwidth or tex.pagewidth or 0, 65536)
  tex.hoffset = pad - tex.sp('1in')
  local file = assert(io.open('render-padding.txt', 'w'))
  file:write(string.format('%.8f', bp(pad)))
  file:close()
  return pad
end

-- ---- page art (docs/08 §8.5a)
--
-- A block whose exact picture has ink far outside its tight page draws
-- against `current page` (a cover, a page-anchored mark): on the tight page
-- that is the wrong rectangle. page-art.js renders such a block again on the
-- document's paper, with the places the page builder gave its lines:
--   TDOM_PAGE_ART = { segs = { { f = <folio>, lines = { { <li>, <top> }, ... } }, ... } }
-- one segment a page; `li` counts the block's top-level boxes from 0 as
-- extract_items counts the galley's lines, `top` is the line's top below the
-- text area's top (sp). Each segment ships as a page of its own (PDF page k =
-- segment k): its lines at their places, at \oddsidemargin as the preview
-- lays every page out. Lines the page builder placed nowhere (the empty box
-- of a \clearpage) and the glue and penalties between lines are not shipped;
-- other nodes stay beside the line before them. \c@page is the folio of the
-- page the block's next line is on (tdom_page_art_absorbed), so art that
-- prints \thepage or tests its parity reads the page it is on.
local ART_PAGES = {}
local function art_is_line(n)
  return (n.id == HLIST or n.id == VLIST or n.id == RULE) and not is_dummy(n) and
    node.has_attribute(n, LASTSKIP_ATTR) == nil
end

-- the folio of the segment that holds line `li`, or the first placed line after it
local function art_folio(li)
  local best, folio = nil, nil
  for _, s in ipairs(TDOM_PAGE_ART.segs or {}) do
    for _, l in ipairs(s.lines or {}) do
      if l[1] >= li and (not best or l[1] < best) then best, folio = l[1], s.f end
    end
  end
  return folio
end

-- the dormant output routine fired (tdom_absorb_output): what comes next is
-- on the page that holds the next line
function tdom_page_art_absorbed(list)
  local count = 0
  local n = list
  while n do
    if art_is_line(n) then count = count + 1 end
    n = n.next
  end
  local f = art_folio(count)
  if f then
    local counter = token.is_defined('TDOM@realpage') and 'TDOM@realpage' or 'c@page'
    pcall(tex.setcount, 'global', counter, f)
  end
end

local function ship_page_art(out)
  local segs = TDOM_PAGE_ART.segs or {}
  local where = {}
  for k, s in ipairs(segs) do
    for _, l in ipairs(s.lines or {}) do where[l[1]] = { k, l[2] } end
  end
  local top0 = (tex.dimen.topmargin or 0) + (tex.dimen.headheight or 0) + (tex.dimen.headsep or 0)
  local pages, early, cur, li = {}, {}, nil, -1
  local report = { 'offsets ' .. (tex.hoffset or 0) .. ' ' .. (tex.voffset or 0) }
  local n = out
  while n do
    local nxt = n.next
    n.next = nil
    n.prev = nil
    if art_is_line(n) then
      li = li + 1
      local w = where[li]
      if w then
        local pg = pages[w[1]]
        if not pg then
          pg = { y = 0, nodes = {} }
          pages[w[1]] = pg
          -- (nodes before the block's first placed line open its first page)
          for _, m in ipairs(early) do pg.nodes[#pg.nodes + 1] = m end
          early = {}
        end
        local k = node.new('kern')
        k.kern = top0 + w[2] - pg.y
        pg.nodes[#pg.nodes + 1] = k
        pg.nodes[#pg.nodes + 1] = n
        pg.y = top0 + w[2] + (n.height or 0) + (n.depth or 0)
        cur = w[1]
        report[#report + 1] = string.format('line %d %d %d', li, n.height or 0, n.depth or 0)
      else
        node.flush_node(n)
      end
    elseif n.id == GLUE or n.id == KERN or n.id == PENALTY then
      node.flush_node(n)
    elseif cur then
      local pg = pages[cur]
      pg.nodes[#pg.nodes + 1] = n
    else
      early[#early + 1] = n
    end
    n = nxt
  end
  for _, m in ipairs(early) do node.flush_node(m) end
  report[#report + 1] = 'lines ' .. (li + 1)
  ART_PAGES = {}
  for k = 1, math.max(#segs, 1) do
    local head, tail = nil, nil
    for _, m in ipairs(pages[k] and pages[k].nodes or { node.new('kern') }) do
      if tail then
        tail.next = m
        m.prev = tail
      else
        head = m
      end
      tail = m
    end
    local inner = node.vpack(head)
    inner.shift = tex.dimen.oddsidemargin or 0
    ART_PAGES[k] = node.vpack(inner)
  end
  tex.box[255] = ART_PAGES[1]
  ART_PAGES[1] = false
  -- the paper as the document has it (\pagewidth, \pageheight); no padding
  local file = assert(io.open('render-padding.txt', 'w'))
  file:write('0')
  file:close()
  file = assert(io.open('tdomart.txt', 'w'))
  file:write(table.concat(report, '\n') .. '\n')
  file:close()
end

function tdom_load_art(k)
  local b = ART_PAGES[k]
  if not b then return end
  ART_PAGES[k] = false
  tex.box[255] = b
end

-- Vpack an owned MVL node list and install it as one tight PDF page.
-- Both paths call this exact routine: legacy RENDER harvests a second
-- typesetting pass, while CAPTURE consumes the original JOB list.
local function ship_node_list(head)
  if not head then return end
  -- drop the leading dummy and any held ins nodes: footnote bodies are
  -- placed by the orchestrator's page builder, not inside the block chunk
  -- (they contribute no vertical space in the item stream either). The ins
  -- CONTENT is kept: each footnote body ships as its own tight page after
  -- the floats, so math-bearing footnotes get exact preview chunks too.
  local out = nil
  local tail = nil
  local n = head
  while n do
    local nxt = n.next
    n.next = nil
    n.prev = nil
    if n.id == INS then
      local content = n.head or n.list
      if content then
        FOOT_COPIES[#FOOT_COPIES + 1] = node.vpack(node.copy_list(content))
      end
      node.free(n)
    elseif is_dummy(n) or node.has_attribute(n, LASTSKIP_ATTR) ~= nil or
        (n.id == GLUE and (n.subtype or 0) == 10) then
      -- Match extract_items: primer and top-level topskip have no galley
      -- extent, so shipping them would shift pixels outside the chunk clip.
      node.free(n)
    else
      if tail then
        tail.next = n
        n.prev = tail
      else
        out = n
      end
      tail = n
    end
    n = nxt
  end
  if not out then return end
  if TDOM_PAGE_ART then
    -- a block drawn against `current page`: its pages, on the paper
    ship_page_art(out)
    return
  end
  local b = node.vpack(out)
  local w = math.max(b.width or 0, 65536)
  local total = math.max((b.height or 0) + (b.depth or 0), 65536)
  tex.box[255] = b
  tex.pagewidth = w + 2 * render_horizontal_padding()
  tex.pageheight = total
end

-- A page-art render records where each remembered picture landed on its
-- page (pgf's \pgfsys@markposition, rerouted by the job body to a late_lua
-- here: pdf.getpos() is \lastxpos/\lastypos). The next pass defines the
-- positions before typesetting, as a second LaTeX run reads them from its
-- .aux; page-art.js runs passes until they no longer move.
function tdom_page_art_mark(name)
  local x, y = pdf.getpos()
  local file = io.open('tdompos.aux', 'a')
  if not file then return end
  file:write(string.format('\\pgfsyspdfmark{%s}{%d}{%d}\n', name, x or 0, y or 0))
  file:close()
end

-- Which positions the block's pictures read (\pgfsys@getposition: `current
-- page` reads pgfpageorigin, a node of another picture that picture's
-- mark). On the tight page every such position is wrong, and art placed by
-- one can lie wholly outside the page, where the converted picture has no
-- trace of it at all (page-art.js). The root wraps the command once
-- (tdom_seed); a JOB says in its galley that its block read one (`posq`,
-- for a picture CAPTUREd from its nodes), a RENDER child writes the names as
-- tdomart-q.txt when it ends (tdom_render_end). Each job and render starts
-- with none (tdom_pos_queries_reset).
local POS_QUERIES = {}
local POS_QUERY_WRAP = '\\ifdefined\\TDOMgetpos\\else' ..
  '\\expandafter\\ifx\\csname pgfsys@getposition\\endcsname\\relax\\else' ..
  '\\expandafter\\let\\expandafter\\TDOMgetpos\\csname pgfsys@getposition\\endcsname' ..
  "\\expandafter\\def\\csname pgfsys@getposition\\endcsname#1{\\directlua{tdom_page_art_query('\\luaescapestring{#1}')}" ..
  '\\TDOMgetpos{#1}}\\fi\\fi'
function tdom_page_art_query(name)
  POS_QUERIES[name] = true
end
function tdom_pos_queries_reset()
  POS_QUERIES = {}
end
function tdom_pos_queried()
  return next(POS_QUERIES) ~= nil
end
function tdom_pos_query_wrap()
  return POS_QUERY_WRAP
end
local function write_pos_queries()
  local names = {}
  for name in pairs(POS_QUERIES) do names[#names + 1] = name end
  if #names == 0 then return end
  table.sort(names)
  local file = io.open('tdomart-q.txt', 'w')
  if not file then return end
  file:write(table.concat(names, '\n') .. '\n')
  file:close()
end

-- Legacy render child: retypeset then harvest. Kept as the universal
-- fallback for graphics/floats and whenever a capture is unavailable.
function tdom_ship()
  ship_node_list(harvest_nodes())
end

-- Fast exact render child: consume the nodes retained by the foreground JOB
-- and ship them without executing the block source again.
function tdom_ship_capture()
  local head = CAPTURE_HEAD
  CAPTURE_HEAD = nil
  CAPTURE_ID = nil
  CAPTURE_TOKEN = nil
  ship_node_list(head)
end

-- Render child epilogue: leave the dormant page truly empty so the \end
-- primitive can finalize the PDF without exercising the output routine.
function tdom_render_end()
  write_pos_queries()
  local old = tex.lists.page_head
  tex.lists.page_head = nil
  tex.lists.contrib_head = nil
  pcall(function() tex.pagetotal = 0 end)
  if old then node.flush_list(old) end
end

-- Render children: after the main galley page, ship one tight page per
-- captured float box, then one per captured footnote body (queued tokens
-- run before the final \end). Page map: 1 = galley, 2..1+F = floats in
-- order, 2+F..1+F+N = footnote inserts in order.
function tdom_ship_floats()
  local lines = {}
  if TDOM_PAGE_ART then
    -- a page-art render ships the block's pages only (its floats and
    -- footnotes keep the pictures of its ordinary render)
    for k = 2, #ART_PAGES do
      lines[#lines + 1] = '\\directlua{tdom_load_art(' .. k .. ')}'
      lines[#lines + 1] = '\\shipout\\box255'
    end
    if #lines > 0 then tex.print(lines) end
    return
  end
  for i = 1, #FLOAT_COPIES do
    lines[#lines + 1] = '\\directlua{tdom_load_float(' .. i .. ')}'
    lines[#lines + 1] = '\\shipout\\box255'
  end
  for i = 1, #FOOT_COPIES do
    lines[#lines + 1] = '\\directlua{tdom_load_foot(' .. i .. ')}'
    lines[#lines + 1] = '\\shipout\\box255'
  end
  if #lines > 0 then tex.print(lines) end
end

local function load_ship_box(b)
  local w = math.max(b.width or 0, 65536)
  local total = math.max((b.height or 0) + (b.depth or 0), 65536)
  tex.box[255] = b
  tex.pagewidth = w + 2 * render_horizontal_padding()
  tex.pageheight = total
end

function tdom_load_float(i)
  local b = FLOAT_COPIES[i]
  if not b then return end
  FLOAT_COPIES[i] = false
  load_ship_box(b)
end

function tdom_load_foot(i)
  local b = FOOT_COPIES[i]
  if not b then return end
  FOOT_COPIES[i] = false
  load_ship_box(b)
end

-- --------------------------------------------------------- the loop

-- fork with failure reporting: a failed fork() (EAGAIN/ENOMEM — the system
-- is out of processes or memory) must reach the orchestrator as an explicit
-- FORKFAIL line. Silence here used to cost the engine a full job timeout per
-- attempt — and the old announce path even sent 'FORKED <id> -1', which the
-- orchestrator could later hand to kill(2). Returns nil on failure.
local function fork_for(id)
  if FAULT_FORKFAIL > 0 then
    FAULT_FORKFAIL = FAULT_FORKFAIL - 1
    texio.write_nl('term and log', 'TDOMFAULT forkfail job=' .. tostring(id))
    conn:send('FORKFAIL ' .. id .. '\n')
    return nil
  end
  local pid = fk.fork_pdf(PDF_FD)
  if not pid or pid < 0 then
    texio.write_nl('term and log', 'TDOMFORKFAIL job=' .. tostring(id) .. ' ckpt=' .. tostring(CKPT))
    conn:send('FORKFAIL ' .. id .. '\n')
    return nil
  end
  return pid
end

-- fault injection: should this fork's CHILD wedge (hang before connecting)?
-- decremented in the PARENT so consecutive faults count deterministically
local function take_wedge_fault()
  if FAULT_WEDGE > 0 then
    FAULT_WEDGE = FAULT_WEDGE - 1
    return true
  end
  return false
end


-- Control-line tokens are split on whitespace, so a jobdir under a path
-- with spaces (macOS "Application Support"!) used to shear the line: the
-- length token became part of the path, len parsed as 0, and the body
-- bytes stayed in the stream to be consumed as garbage commands — every
-- later job on this peer silently vanished (observed live in the TeX64
-- embedding, 2026-08-20). Paths now travel percent-encoded.
local function pctdecode(s)
  return (s:gsub('%%(%x%x)', function(h) return string.char(tonumber(h, 16)) end))
end

-- receive exactly n bytes: luasocket may return nil,err,partial mid-stream;
-- dropping the partial (the old `len > 0 and conn:receive(len) or ''`)
-- both lost the body AND desynced the framing for every later command.
local function recv_exact(n)
  local parts, got = {}, 0
  while got < n do
    local chunk, err, partial = conn:receive(n - got)
    local piece = chunk or partial
    if piece and #piece > 0 then
      parts[#parts + 1] = piece
      got = got + #piece
    end
    if not chunk and err == 'closed' then
      fk._exit(0) -- orchestrator went away mid-body
    end
  end
  return table.concat(parts)
end

-- TDOM_TRACE_JOB: what a render child spent from its fork to its finished
-- PDF (wall, its own CPU, the kernel's, page faults, copy-on-write faults).
local function render_usage_start(kind)
  if TRACE_USAGE then
    RENDER_USAGE = { kind = kind, at = os.gettimeofday(), fk.usage() }
  end
end
local function render_usage_end()
  local was = RENDER_USAGE
  if not was or not WORKDIR then return end
  local now = { fk.usage() }
  local f = io.open(WORKDIR .. '/spare-trace.log', 'a')
  if f then
    f:write(string.format('%s pid %d wall %.1f user %.1f sys %.1f faults %d cow %d\n', was.kind, fk.getpid(),
      (os.gettimeofday() - was.at) * 1000, now[1] - was[1], now[2] - was[2], now[3] - was[3], now[4] - was[4]))
    f:close()
  end
end

-- ---- fonts ahead of the job
--
-- A block that is the first in the document to use a font (the first math,
-- the first bold, a logo's small capital) loads it in every job: the
-- checkpoint the job is forked from never has it. One paragraph of a book
-- spent 17 of its 18 ms loading a 6 pt face for \LaTeX, at each keystroke.
-- So a keystroke's job says which fonts it holds that its checkpoint does
-- not, and the spare of the next keystroke loads them, by the name and size
-- TeX was asked for and in the same order, before the job arrives. A font is
-- a resource: the paragraph is set the same whether its fonts were loaded a
-- moment earlier or in its middle (and TeX gives them the same numbers).

-- "<size in sp> <name>" of every font above `base`, a line each; nil when
-- one of them cannot be asked for again by name. `some`: those that can be,
-- the others left out; a name with a space in it, which TeX gives back in
-- quotes, is one that can (tdomwarmname puts the quotes back).
function font_specs_since(base, some)
  local lines = {}
  for id = base + 1, font.max() do
    local spec = FONT_SPEC[id]
    if spec == nil then
      local ok, f = pcall(font.getfont, id)
      local name, size = ok and f and f.name, ok and f and tonumber(f.size)
      spec = type(name) == 'string' and name ~= '' and not name:find('["\n\r]') and size and size > 0 and
        string.format('%d %s', size, name) or false
      FONT_SPEC[id] = spec
    end
    if not spec and some then
      spec = FONT_HOME_SPEC[id]
      if spec == nil then
        local ok, f = pcall(font.getfont, id)
        local name, size = ok and f and f.name, ok and f and tonumber(f.size)
        local inner = type(name) == 'string' and name:match('^"([^"\n\r]+)"$')
        spec = inner and size and size > 0 and string.format('%d %s', size, inner) or false
        FONT_HOME_SPEC[id] = spec
      end
    end
    if spec then
      lines[#lines + 1] = spec
    elseif not some then
      return nil
    end
  end
  return table.concat(lines, '\n')
end

-- (the name goes to TeX as plain characters, whatever the document has made
-- of the characters in it)
function tdomwarmname(i)
  tex.sprint(-2, '"' .. tostring(WARM_NAMES[i] or '') .. '"')
end

-- TeX lines that load the listed fonts and leave nothing else behind.
local function font_load_lines(list)
  local ok, primitive = pcall(function() return token.create('font').cmdname == 'def_font' end)
  if not ok or not primitive then return nil end
  local lines = { '\\begingroup' }
  WARM_NAMES = {}
  for size, name in list:gmatch('(%d+) ([^\n]+)') do
    WARM_NAMES[#WARM_NAMES + 1] = name
    lines[#lines + 1] = '\\font\\tdomwarmfont=\\directlua{tdomwarmname(' .. #WARM_NAMES .. ')} at ' .. size .. 'sp\\relax'
  end
  if #WARM_NAMES == 0 then return nil end
  lines[#lines + 1] = '\\endgroup'
  return lines
end

-- ---- the paragraph typeset once ahead of its keystroke
--
-- A job forked from a checkpoint typesets its paragraph with every cache
-- cold: LuaTeX-ja's tables, the node allocator, Lua's strings. The same
-- paragraph typeset a second time in the same process took a fraction of
-- the time. So a spare, while it waits, typesets the characters of the
-- paragraph its checkpoint's last keystroke sent (no command, brace, math
-- shift, comment sign or active character: only characters TeX reads as
-- letters, others and spaces) in a box it throws away, inside a group with
-- \globaldefs=-1: every assignment, global or not, is undone at the end of
-- the group, and no command of the paragraph runs. TDOM_NO_WARM=1 turns it off.
local WARM = not os.getenv('TDOM_NO_WARM')
local WARM_LIMIT = 6000 -- characters

local function warm_text(body)
  local ok, text = pcall(function()
    local out, n, skip_name = {}, 0, false
    for _, cp in utf8.codes(body) do
      if n >= WARM_LIMIT then break end
      local cat = tex.getcatcode(cp)
      if skip_name and cat == 11 then
        -- the rest of a command's name
      else
        skip_name = false
        if cat == 0 then
          skip_name = true
        elseif cat == 11 or cat == 12 then
          n = n + 1
          out[n] = utf8.char(cp)
        elseif cat == 10 or cat == 5 then
          if n > 0 and out[n] ~= ' ' then
            n = n + 1
            out[n] = ' '
          end
        end
      end
    end
    return table.concat(out, '', 1, n)
  end)
  return ok and text:find('%S') and text or nil
end

-- In a spare continuation: wait for the job. Returns its JOB line and body;
-- or nothing, having handed TeX the fonts to load first (tdom_wait comes
-- back here through SPARE.resume).
local function spare_serve(rfd)
  -- The fonts of the chapter before (FONTS), ahead of everything else this
  -- spare does: one at a time, and no more once its job is here or they
  -- have taken the memory they may. They are not the job's own: its list
  -- begins after them.
  local home = SPARE.home
  if home then
    SPARE.homeLoading = nil
    if not home.next then home.next, home.kb, home.base, home.at = 1, collectgarbage('count'), font.max(), os.gettimeofday() end
    -- (a job that comes while TeX loads one waits for that one: the longest, for the trace)
    if home.since then home.slow, home.since = math.max(home.slow or 0, os.gettimeofday() - home.since), nil end
    while not SPARE.failed and home.next <= #home.lines and not fk.wait_readable(rfd, 0) and
        collectgarbage('count') - home.kb <= home.limit do
      local lines = font_load_lines(home.lines[home.next])
      home.next = home.next + 1
      if lines then
        SPARE.resume, SPARE.homeLoading, home.since = rfd, true, os.gettimeofday()
        tex.print(lines)
        return nil
      end
    end
    SPARE.homeLines, SPARE.homeFonts = home.next - 1, font.max() - home.base
    -- (a job of this lineage that lists one of them has loaded it again;
    -- not the one TeX stumbled on, the last: no font came of it, and the
    -- job that loads it has loaded it once)
    FONT_HOME_HELD = FONT_HOME_HELD or {}
    for i = 1, home.next - (SPARE.failed and 2 or 1) do FONT_HOME_HELD[home.lines[i]] = true end
    SPARE.homeKb = math.max(0, math.floor(collectgarbage('count') - home.kb + 0.5))
    -- (the line TeX stumbled on; the spare is as good for its job as before)
    SPARE.homeFailed, SPARE.failed = SPARE.failed and home.next - 1 or nil, nil
    if os.getenv('TDOM_TRACE_JOB') and WORKDIR then
      local f = io.open(WORKDIR .. '/spare-trace.log', 'a')
      if f then
        f:write(string.format('home pid %d ckpt %d lines %d of %d fonts %d kb %d failed %s %.1f ms longest %.1f ms\n', fk.getpid(), CKPT, SPARE.homeLines,
          #home.lines, SPARE.homeFonts, SPARE.homeKb, tostring(SPARE.homeFailed), (os.gettimeofday() - home.at) * 1000, (home.slow or 0) * 1000))
        f:close()
      end
    end
    SPARE.home = nil
    SPARE.base = font.max()
    if fk.wait_readable(rfd, 0) then SPARE.warmBody = nil end -- (the job is here: no warm-up in front of it)
  end
  if SPARE.loading then
    -- back from loading fonts
    SPARE.loading = nil
    SPARE.ahead = font.max() - SPARE.base
    font_specs_since(SPARE.base) -- (described now, not while the job's report waits)
  end
  if SPARE.warming then
    SPARE.warming = nil
    SPARE.warmMs = (os.gettimeofday() - SPARE.warmAt) * 1000
  elseif WARM and SPARE.warmBody and not SPARE.failed and not SPARE.loading then
    -- the paragraph once, ahead of its keystroke (fonts first: the job's own
    -- loading of them would differ from a warm-up's)
    local fonts_waiting = SPARE.fonts and fk.fonts_get(CKPT + 1, SPARE.fontSeq) ~= nil
    if not fonts_waiting then
      local text = warm_text(SPARE.warmBody)
      SPARE.warmBody = nil
      if text then
        SPARE.resume, SPARE.warming, SPARE.warmAt = rfd, true, os.gettimeofday()
        WARM_TEXT = text
        tex.print({ '\\begingroup\\globaldefs=-1\\relax\\setbox0=\\vbox{\\directlua{tex.sprint(-2, WARM_TEXT)}\\par}\\endgroup' })
        return nil
      end
    end
  end
  while true do
    local message, touched, ms = fk.spare_wait(rfd, SPARE.fonts and CKPT + 1 or -1, SPARE.fontSeq)
    if message ~= false then
      local line, body = message:match('^([^\n]*)\n(.*)$')
      if not line then fk._exit(0) end
      SPARE.touched, SPARE.ms = touched, ms
      return line, body
    end
    local list, seq = fk.fonts_get(CKPT + 1, SPARE.fontSeq)
    if list then
      SPARE.fontSeq = seq
      local lines = not SPARE.failed and font_load_lines(list)
      if lines then
        SPARE.resume, SPARE.loading = rfd, true
        tex.print(lines)
        return nil
      end
    end
  end
end

-- This checkpoint's spare. In the parent: nothing. In the spare itself: as
-- spare_serve.
local function make_spare()
  local spid, rfd = fk.spare_fork(PDF_FD)
  if spid ~= 0 then
    if spid and spid > 0 then SPARE.pid = spid end
    return nil, nil, false
  end
  -- a forked child must not hold the inherited descriptor
  conn:close()
  conn = nil
  SPARE.pid, SPARE.homePid, SPARE.due, SPARE.owed = nil, nil, false, false
  SPARE.base, SPARE.fontSeq, SPARE.ahead, SPARE.failed = font.max(), 0, nil, nil
  local line, body = spare_serve(rfd)
  return line, body, true
end

function tdom_wait()
  -- set in a spare continuation once its parent has handed it a job: the
  -- JOB line and body the parent received
  local spare_line, spare_body = nil, nil
  if SPARE.resume then
    -- a spare, back from loading fonts
    local rfd = SPARE.resume
    SPARE.resume = nil
    spare_line, spare_body = spare_serve(rfd)
    if not spare_line then return end -- (more fonts)
  end
  while true do
    local line, err = spare_line, nil
    -- (the job handed to this spare is this turn's command, once)
    local handed_body = spare_body
    spare_line, spare_body = nil, nil
    if not line then
      if not conn then fk._exit(0) end
      -- What this checkpoint does once nothing has asked anything of it for
      -- a moment (a render forked beside a job, or captured from it, comes
      -- first):
      while (SPARE.due or SPARE.owed) and not conn:dirty() and
          not fk.wait_readable(conn:getfd(), SPARE.due and 8 or 15) do
        if SPARE.due then
          -- the continuation of the next keystroke's job
          SPARE.due = false
          if not SPARE.pid then
            local in_spare
            line, handed_body, in_spare = make_spare()
            if in_spare and not line then return end -- the spare: TeX loads its fonts
            if line then break end -- the spare, and here is its job
            -- (the spare has them: the one after it is asked again)
            SPARE.homePid, SPARE.homeList, SPARE.home = SPARE.home and SPARE.pid or nil, SPARE.home and SPARE.home.list or nil, nil
          end
        else
          -- Say which pages the job that made this checkpoint read, for the
          -- spare of the next keystroke. Listing them walks this process's
          -- whole page table (0.1 to 0.5 s in a book): once per point of the
          -- document and then every ten seconds, since one paragraph's
          -- keystrokes read the same pages. (Dropped the moment something
          -- does ask: false, and asked again.)
          local pages, runs, ms = fk.hints_record(CKPT, 10000, conn:getfd())
          SPARE.owed = pages == false
          if pages and os.getenv('TDOM_TRACE_JOB') and WORKDIR then
            local f = io.open(WORKDIR .. '/spare-trace.log', 'a')
            if f then
              f:write(string.format('record pid %d ckpt %d pages %d runs %d %.2f ms\n', fk.getpid(), CKPT, pages, runs, ms))
              f:close()
            end
          end
        end
      end
      if not line then line, err = conn:receive('*l') end
    end
    if not line then
      fk._exit(0) -- orchestrator went away
    end
    local cmd, a, b, c, d, mode, live_floor, flags =
      line:match('^(%S+)%s*(%S*)%s*(%S*)%s*(%S*)%s*(%S*)%s*(%S*)%s*(%S*)%s*(%S*)')
    if cmd == 'DIE' then
      fk._exit(0)
    elseif cmd == 'PING' then
      conn:send('PONG ' .. CKPT .. '\n')
    elseif cmd == 'HFBASE' and CKPT == 0 then
      local body = recv_exact(tonumber(c))
      local ok = pcall(write_furniture_base, a, body, d == 'P')
      local payload = ok and '{}' or '{"error":"could not write furniture baseline"}'
      conn:send('GALLEY ' .. b .. ' ' .. #payload .. '\n')
      conn:send(payload)
      return -- run the pinning aliases before waiting for the next command
    elseif cmd == 'FAULT' then
      -- test-only fault injection: FAULT FORKFAIL <n> | FAULT WEDGE <n>
      -- (a spare forked before the fault was set would not carry it)
      drop_spare()
      SPARE.on, SPARE.due = false, false
      if a == 'FORKFAIL' then
        FAULT_FORKFAIL = tonumber(b) or 0
      elseif a == 'WEDGE' then
        FAULT_WEDGE = tonumber(b) or 0
      elseif a == 'SILENT' then
        FAULT_SILENT = tonumber(b) or 0
      end
    elseif cmd == 'SPARE' then
      -- SPARE <newCkptIdx> <bodyLen>: the caret has come to the block this
      -- checkpoint stands in front of. Make the spare continuation of its
      -- first keystroke now. Body: the fonts that block's last job held
      -- that this checkpoint has not (a job's fontList).
      local tag = tonumber(a)
      local len = tonumber(b) or 0
      local list = len > 0 and recv_exact(len) or ''
      if SPARE.on and tag == CKPT + 1 then
        if SPARE.fonts and list ~= '' and list ~= (fk.fonts_get(tag, 1) or '') then fk.fonts_put(tag, list) end
        if not SPARE.pid then SPARE.due = true end
      end
    elseif cmd == 'FONTS' then
      -- FONTS <newCkptIdx> <bodyLen> <limitKb>: the chapter in front is laid
      -- out, and the next one Live moves to will be laid out from this
      -- checkpoint: its first job is a keystroke's, and goes to the spare.
      -- The spare loads the fonts of the body ahead ("<size in sp> <name>"
      -- lines: what the blocks of the chapters before had to load), within
      -- limitKb of memory. (A spare that sleeps for its job looks for no
      -- fonts any more: another is made, once this checkpoint is idle.)
      -- No body: the spare that holds such fonts ends.
      local tag = tonumber(a)
      local len = tonumber(b) or 0
      local list = len > 0 and recv_exact(len) or ''
      local limit = tonumber(c) or 0
      if SPARE.on and SPARE.fonts and tag == CKPT + 1 then
        local lines = {}
        for spec in list:gmatch('[^\n]+') do lines[#lines + 1] = spec end
        local holds = SPARE.pid ~= nil and SPARE.pid == SPARE.homePid
        if #lines > 0 and limit > 0 then
          -- (the spare that stands has read this very list, or the one about to be made will: nothing to do)
          local same = holds and SPARE.homeList == list or SPARE.home ~= nil and SPARE.home.list == list
          if not same then
            drop_spare()
            SPARE.home = { lines = lines, limit = limit, list = list }
            SPARE.due = true
          end
        elseif holds or SPARE.home then
          SPARE.home = nil
          if holds then
            drop_spare()
            SPARE.due = true -- (the next keystroke's, without them)
          end
        end
      end
    elseif cmd == 'JOB' or cmd == 'STEP' then
      -- JOB <blockId> <newCkptIdx> <bodyLen> <captureToken|-> <F|B|C> <liveFloorKb> [KW]
      -- K is the edited block. W<version> selects a traced furniture baseline.
      local id = a
      T_RECV = os.gettimeofday and os.gettimeofday() or nil
      local newckpt = tonumber(b) or (CKPT + 1)
      local len = tonumber(c) or 0
      local capture = d ~= '' and d ~= '-' and d or nil
      local body = handed_body or (len > 0 and recv_exact(len) or '')
      if FAULT_SILENT > 0 then
        -- body already consumed (protocol stays in sync); reply with nothing
        FAULT_SILENT = FAULT_SILENT - 1
        texio.write_nl('term and log', 'TDOMFAULT silent job=' .. tostring(id))
      else
      local wedge = take_wedge_fault()
      -- a keystroke's job goes to the spare continuation when there is one
      local keystroke = flags:find('K', 1, true) ~= nil
      local sparable = SPARE.on and cmd == 'JOB' and keystroke and not wedge
      -- (and the next spare typesets its characters once ahead: warm_text)
      if sparable and not handed_body then SPARE.warmBody = body end
      local pid
      if handed_body then
        pid = 0 -- this process is that continuation
      elseif cmd == 'STEP' then
        -- this checkpoint itself moves on: a spare of the state it leaves is of no use
        drop_spare()
        SPARE.due = false
        pid = 0
      elseif sparable and SPARE.pid and fk.spare_send(line .. '\n' .. body) then
        pid = SPARE.pid
        SPARE.pid = nil
      else
        if sparable then
          SPARE.pid = nil -- (spare_send let a spare that could not take the job go)
          SPARE.home = nil -- (asked for while this job was on its way: not beside the walk it begins)
        end
        pid = fork_for(id)
      end
      if pid == 0 then
        if wedge then
          if fk.sleep then fk.sleep(30000) else os.execute('/bin/sleep 30') end
          fk._exit(9)
        end
        -- Do not propagate a previous block's retained nodes into the next
        -- checkpoint generation. The parent keeps its own COW copy until
        -- CAPTURE or checkpoint retirement.
        T_FORKED = os.gettimeofday and os.gettimeofday() or nil
        drop_capture()
        JOB = { id = id, ckpt = newckpt, body = body, capture = capture, had_error = false, error = nil, interactive = mode == 'F', calibrate = mode == 'C',
          keystroke = keystroke,
          fontBase = handed_body and SPARE.base or font.max() }
        furniture.trackFolio = flags:find('F', 1, true) ~= nil
        JOB.outlines = newckpt == -1 and flags:find('O', 1, true) ~= nil
        JOB.readWatch = flags:find('R', 1, true) ~= nil
        local watch = flags:match('W(%d+)')
        if watch then
          local started = furniture_clock()
          set_furniture_watch(watch)
          if furniture.version == watch then
            JOB.furnitureWatch = furniture.names
            JOB.furnitureSetupSeconds = furniture_clock() - started
            JOB.furnitureSeconds = JOB.furnitureSetupSeconds
          end
        end
        if furniture.trackFolio and not furniture.folioHooksInstalled then
          tex.sprint('\\csname TDOMinstallPageCounterProbes\\endcsname')
          furniture.folioHooksInstalled = true
        end
        if not JOB.furnitureWatch then
          -- This continuation may have crossed an unobserved assignment.
          -- Its next witnessed job must acquire live state before carrying it.
          furniture.last, furniture.prior = nil, nil
        end
        SPARE.pid, SPARE.homePid, SPARE.due, SPARE.owed = nil, nil, false, false
        JOB.priority = select(2, fk.set_interactive(JOB.interactive and 1 or 0))
        gc_base_kb = tonumber(live_floor) or 0
        gc_guard_kb, gc_guard_ms = nil, 0
        -- Collected only by checkpoint_gc and gc_guard. A running collector
        -- would start a cycle at once (restart zeroes the debt) and mark the
        -- shared heap a little per allocation: the same copy as a full GC,
        -- spread over every job of the lineage.
        collectgarbage('stop')
        T_JOB = os.gettimeofday and os.gettimeofday() or os.clock()
        if TRACE_USAGE then
          JOB.usage = { fk.usage() }
          JOB.fontMax = font.max()
        end
        blk_labels = {}
        blk_refs = {}
        blk_counters = {}
        blk_toclines = {}
        blk_events = {}
        furniture.block, furniture.read, furniture.before, furniture.guard = nil, nil, nil, nil
        furniture.folios = nil
        blk_gfx = false
        blk_floats = {}
        blk_fonts = {}
        blk_trail = {}
        pending_fmarks = {}
        tdom_absorb_reset()
        tdom_tables_reset()
        JOB.tables = true
        tdom_pos_queries_reset()
        RENDER_MODE = false
        if cmd == 'STEP' then
          conn:send('FORKED ' .. id .. ' ' .. fk.getpid() .. '\n')
        else
          reconnect('job', newckpt)
        end
        if os.getenv('TDOM_TRACE_HANG') then
          -- hang forensics: if this job burns absurd Lua instruction counts,
          -- dump WHERE and bail — a silent C-side spin never trips this hook
          local ticks = 0
          debug.sethook(function()
            ticks = ticks + 1
            if ticks > 40 then
              texio.write_nl('term and log', 'TDOMHANG job=' .. tostring(id) .. ' ' ..
                debug.traceback('', 2):gsub('\n', ' | '):sub(1, 600))
              io.stdout:write('\n')
              pcall(io.stdout.flush, io.stdout)
              fk._exit(7)
            end
          end, '', 10000000)
        end
        -- Negative continuation slots below -1 belong to the opening
        -- preview only: no ordinary JOB or STEP reads these flags.
        if newckpt < -1 and id:match('^reopen%-') then
          JOB.outlines = flags:find('O', 1, true) ~= nil
          -- S: a block replayed only for the state it leaves (tdom_report)
          JOB.skim = not JOB.outlines and flags:find('S', 1, true) ~= nil
        end
        inject_job(body, false)
        return -- resume TeX: typeset, report, then \TDOMloop brings us back
      elseif pid then
        conn:send('FORKED ' .. id .. ' ' .. pid .. '\n')
        -- the continuation of the next keystroke's job is made once this
        -- checkpoint is idle (above)
        if sparable and not SPARE.pid then SPARE.due = true end
      end
      end
    elseif cmd == 'RENDER' then
      local id = a
      local jobdir = pctdecode(b)
      local len = tonumber(c) or 0
      local request = d ~= '' and d or id
      local body = len > 0 and recv_exact(len) or ''
      local pid = fork_for(request)
      if pid == 0 then
        drop_capture()
        JOB = { id = request, ckpt = -1, body = body, tables = true }
        tdom_tables_reset()
        blk_floats = {}
        pending_fmarks = {}
        RENDER_MODE = true
        FLOAT_COPIES = {}
        FOOT_COPIES = {}
        render_usage_start('render')
        reconnect('render', 0)
        assert(fk.publish_pdf(PDF_FD, jobdir .. '/driver.pdf'), 'cannot publish resident PDF')
        if id == '__hf' or id == '__hfart' then
          if not furniture.folioHooksInstalled then tex.sprint('\\csname TDOMinstallPageCounterProbes\\endcsname') end
          -- Only the isolated furniture child gives up CPU priority.
          if fk.lower_priority then
            fk.lower_priority() -- (a Windows clone cannot start another program)
          else
            os.execute('/usr/bin/renice -n 10 -p ' .. fk.getpid() .. ' >/dev/null 2>&1')
          end
          local trace = jobdir .. '/tdom-hf-trace.log'
          local f = io.open(trace, 'w')
          if f then
            f:close()
            if fk.redirect_open_fd(WORKDIR .. '/driver.log', trace) then HF_TRACE_LOG = trace end
          end
        end
        lfs.chdir(jobdir)
        -- under LaTeX, raw callback.register is owned by luatexbase
        local notify = function()
          pcall(function()
            conn:send('DONE ' .. request .. '\n')
          end)
          pcall(render_usage_end)
        end
        if luatexbase and luatexbase.add_to_callback then
          pcall(luatexbase.add_to_callback, 'finish_pdffile', notify, 'tdom')
        else
          pcall(callback.register, 'finish_pdffile', notify)
        end
        -- (the positions the block's pictures read: write_pos_queries)
        tdom_pos_queries_reset()
        inject_job(body, true)
        return
      elseif pid then
        conn:send('FORKED ' .. request .. ' ' .. pid .. '\n')
      end
    elseif cmd == 'CAPTURE' then
      -- CAPTURE <blockId> <generationToken> <percentEncodedJobDir>
      -- The post-JOB checkpoint owns the exact nodes.  A token mismatch is
      -- expected when an edit superseded/retired that checkpoint, so report
      -- it explicitly and let Node fall back to legacy RENDER.
      local id = a
      local token = b
      local jobdir = pctdecode(c)
      local request = d ~= '' and d or id
      if not CAPTURE_HEAD or CAPTURE_ID ~= id or CAPTURE_TOKEN ~= token then
        conn:send('CAPTUREMISS ' .. request .. '\n')
      else
        local pid = fork_for(request)
        if pid == 0 then
          JOB = { id = request, ckpt = -1, body = '' }
          RENDER_MODE = true
          FLOAT_COPIES = {}
          FOOT_COPIES = {}
          tdom_pos_queries_reset()
          render_usage_start('capture')
          reconnect('render', 0)
          assert(fk.publish_pdf(PDF_FD, jobdir .. '/driver.pdf'), 'cannot publish captured PDF')
          lfs.chdir(jobdir)
          local notify = function()
            pcall(function()
              conn:send('DONE ' .. request .. '\n')
            end)
            pcall(render_usage_end)
          end
          if luatexbase and luatexbase.add_to_callback then
            pcall(luatexbase.add_to_callback, 'finish_pdffile', notify, 'tdom')
          else
            pcall(callback.register, 'finish_pdffile', notify)
          end
          inject_capture()
          return
        elseif pid then
          conn:send('FORKED ' .. request .. ' ' .. pid .. '\n')
          -- The child owns a COW view of the list. Free the checkpoint's
          -- copy now so an already-rendered equation costs no retained RAM.
          drop_capture(id, token)
        end
      end
    elseif cmd == 'DROP_CAPTURE' then
      drop_capture(a, b)
    elseif cmd == 'ISO' then
      -- isolated rescue in a fork: the child already holds the loaded
      -- preamble (10-15s and 300-500MB saved vs a cold lualatex per
      -- rescue). The body is a COMPLETE program — it leaves the dormant
      -- regime, installs its own output routine (iso absorb or the saved
      -- real one), typesets the block, writes state.json, ships its galley
      -- and ends — so it is injected raw, without the JOB/RENDER wrappers.
      local id = a
      local jobdir = pctdecode(b)
      local len = tonumber(c) or 0
      local body = len > 0 and recv_exact(len) or ''
      if iso_fork(id, jobdir, body, d == 'F') then
        return -- the ISO child: TeX now runs the injected program
      end
    end
  end
end

-- ISO job fork shared by checkpoint 0 (dormant regime, iso absorb) and the
-- real-output root (pre-dormant, real \output). Parent: announces FORKED
-- and returns false. Child: reconnects as 'iso', privatizes its PDF,
-- injects the program and returns true so the caller hands control back
-- to TeX. `interactive`: the reader waits for this compile (the block that
-- is being typed in), as for a JOB of mode F.
function iso_fork(id, jobdir, body, interactive)
  local wedge = take_wedge_fault()
  local pid = fork_for(id)
  if pid == 0 then
    if wedge then
      if fk.sleep then fk.sleep(30000) else os.execute('/bin/sleep 30') end
      fk._exit(9)
    end
    -- a job child may collect normally again (the real root keeps the
    -- collector stopped so the COW pages it shares stay untouched)
    collectgarbage('restart')
    drop_capture()
    JOB = { id = id, ckpt = -1, body = body }
    local priority = select(2, fk.set_interactive(interactive and 1 or 0))
    RENDER_MODE = false
    reconnect('iso', 0)
    assert(fk.publish_pdf(PDF_FD, jobdir .. '/driver.pdf'), 'cannot publish isolated PDF')
    TDOM_JOBDIR = jobdir -- (the program's shipout hook returns here: tex-templates.js)
    lfs.chdir(jobdir)
    -- stop_run follows PDF finalization; finish_pdffile precedes the
    -- font streams and EOF, forcing the receiver to poll an unfinished PDF.
    local notify = function()
      fk.flush()
      pcall(function()
        -- (TDOM_TRACE_JOB: with the base priority the compile ran at)
        conn:send('DONE ' .. id .. (TRACE_USAGE and priority and ' ' .. priority or '') .. '\n')
      end)
    end
    if luatexbase and luatexbase.add_to_callback then
      pcall(luatexbase.add_to_callback, 'stop_run', notify, 'tdom')
    else
      pcall(callback.register, 'stop_run', notify)
    end
    inject_raw(body)
    return true
  elseif pid then
    conn:send('FORKED ' .. id .. ' ' .. pid .. '\n')
  end
  return false
end

-- ---------------------------------------------------------- real root
--
-- Splitting environments (multicols, longtable, mdframed, breakable
-- tcolorbox) and page-emitting blocks (\includepdf) only make progress
-- inside TeX's REAL output routine. Checkpoint 0 is frozen inside the
-- dormant regime (\vsize=\maxdimen, absorbing \output, seed box on the
-- page), and a child forked from it could not be trusted to run the real
-- routine (luatexja page state, tcolorbox waiting forever), so those
-- rescues used to pay a cold lualatex — the whole preamble again, ~5s on a
-- package-heavy book. The real-output root is a sibling of checkpoint 0,
-- forked by the driver BEFORE the dormant setup: preamble loaded, real
-- \output, real \vsize, empty page. It shares the preamble heap with
-- checkpoint 0 copy-on-write and only ever forks ISO children; it keeps
-- its collector stopped so it never dirties those shared pages while
-- waiting (the same treatment an interactive JOB child gets).
function tdom_real_root()
  -- Settle the heap in the PARENT before forking: a full cycle rewrites
  -- every object's mark byte, so a collect on either side after the fork
  -- would copy the whole Lua heap. tdom_seed reuses this floor instead of
  -- collecting again, and the child never collects at all.
  checkpoint_gc(true)
  local pid = fk.fork_pdf(PDF_FD)
  if not pid or pid < 0 then
    texio.write_nl('term and log', 'tdom: real-output root fork failed; splitting rescues stay cold')
    return
  end
  if pid ~= 0 then
    texio.write_nl('tdom: real-output root pid ' .. pid)
    return
  end
  collectgarbage('stop')
  -- Warm the common heading faces only in the isolated-output sibling.
  -- Doing this before the fork changes resident font attribute identities.
  if os.getenv('TDOM_ISO_FONT_WARM') == '0' or not token.is_defined('Large') then
    tdom_real_ready()
    return
  end
  tex.print({
    '\\begingroup\\setbox0=\\hbox{\\large large \\sffamily sans \\bfseries bold ' ..
      '\\normalfont\\Large large \\sffamily sans \\bfseries bold}\\endgroup',
    '\\directlua{tdom_real_ready()}',
  })
end

function tdom_real_ready()
  reconnect('realroot', 0)
  tdom_real_wait()
  -- only an ISO child returns here: TeX resumes on the injected program
end

function tdom_real_wait()
  while true do
    local line, err = conn:receive('*l')
    if not line then
      fk._exit(0) -- orchestrator went away
    end
    local cmd, a, b, c, d = line:match('^(%S+)%s*(%S*)%s*(%S*)%s*(%S*)%s*(%S*)')
    if cmd == 'DIE' then
      fk._exit(0)
    elseif cmd == 'PING' then
      conn:send('PONG realroot\n')
    elseif cmd == 'FAULT' then
      if a == 'FORKFAIL' then
        FAULT_FORKFAIL = tonumber(b) or 0
      elseif a == 'WEDGE' then
        FAULT_WEDGE = tonumber(b) or 0
      end
    elseif cmd == 'ISO' then
      local id = a
      local jobdir = pctdecode(b)
      local len = tonumber(c) or 0
      local body = len > 0 and recv_exact(len) or ''
      if iso_fork(id, jobdir, body, d == 'F') then
        return
      end
    else
      -- JOB/STEP/RENDER/CAPTURE never belong here: the real root holds no
      -- checkpoint state and must never typeset in place
      texio.write_nl('term and log', 'tdom: real root ignores ' .. tostring(cmd))
    end
  end
end

-- Ends the run of one block's picture, with the PDF dictionaries pgf writes at
-- the end of a document: opacities and patterns (util/tex.js END_RUN_TEX).
END_RUN = '\\ifcsname pgfutil@everybye\\endcsname\\the\\csname pgfutil@everybye\\endcsname\\fi\\csname @@end\\endcsname'

function inject_capture()
  tex.print({
    '\\directlua{tdom_ship_capture()}',
    '\\shipout\\box255',
    '\\directlua{tdom_ship_floats()}',
    '\\directlua{tdom_render_end()}',
    END_RUN,
  })
end

-- The lines of an injected body, each run through process_input_buffer as
-- if TeX read it from a file. tex.print lines never reach that callback, so
-- a package that rewrites source lines while they are read (KKluaverb turns
-- \KKverb|...| and \KKcodeS...\KKcodeE into literal text there) saw raw
-- source instead: `\section{x}` inside a verb became a heading and a `%`
-- ate the rest of the paragraph, with no error.
local function input_lines(body)
  local filter = callback.find and callback.find('process_input_buffer')
  local lines = {}
  for l in (body .. '\n'):gmatch('(.-)\n') do
    if filter then
      local ok, out = pcall(filter, l)
      if ok and type(out) == 'string' then l = out end
    end
    lines[#lines + 1] = l
  end
  return lines
end

-- What TeX made of a job's own lines as it read them. The engine's gate
-- finds in a block's source the calls that add paint at shipout
-- (ship-paint.js): a call TeX read as a command makes the pages from there
-- on wait for their exact paper. A call a book only shows is not one:
--   * a callback rewrote the line before TeX saw it (KKluaverb makes the
--     lines of \KKcodeS...\KKcodeE hex text there);
--   * the line was read while no character of it was an escape character (a
--     verbatim environment of the document's own), and the next line was
--     fetched with the backslash still not one.
-- Neither is guessed from a name: for the length of the job the function
-- LuaTeX calls for process_input_buffer is one that calls the function it
-- found there and notes, for each line of the body's own file, what that
-- one returned and the catcodes of that moment. The list ltluatex keeps for
-- the callback is not touched: a function added to it would be sorted with
-- the others by the rules the document declares (declare_callback_rule),
-- and could not see what a callback sorted behind it returns.
-- Text read as characters can still be run later in the same job (a listing
-- box that also sets its code): the job says whether it left the two paint
-- hooks as it found them (`quiet`).
-- Only for a job the engine asks it of (flag R: a source the gate read such
-- a call in).
-- (in a block of their own: the main chunk is near Lua's limit of locals)
do
local READ_CALLBACK = 'process_input_buffer'
local READ_REPORT_MAX = 262144
local PAINT_HOOKS = { 'shipout/background', 'shipout/foreground' }
-- (the same three lists ship-paint.lua reads in the canonical compile)
local function paint_hooks()
  if token.get_macro('__hook ' .. PAINT_HOOKS[1]) == nil then return nil end
  local held = {}
  for _, name in ipairs(PAINT_HOOKS) do
    held[#held + 1] = token.get_macro('__hook ' .. name) or ''
    held[#held + 1] = token.get_macro('__hook_toplevel ' .. name) or ''
    held[#held + 1] = token.get_macro('__hook_next ' .. name) or ''
  end
  return table.concat(held, '\0')
end
local function no_escape_in(line)
  local ok, found = pcall(function()
    for _, c in utf8.codes(line) do
      if tex.getcatcode(c) == 0 then return true end
    end
    return false
  end)
  return ok and not found
end
-- LuaTeX's own callback.register. ltluatex keeps it to itself and leaves in
-- its place a function that raises an error; luatexbase.uninstall puts it
-- back (and drops the global `luatexbase`), so it is read from there once
-- and both are set back as they were before anything else runs.
local engine_register = nil
local function register_of_engine()
  if engine_register == nil then
    engine_register = false
    local kernel, guard = luatexbase, callback.register
    if type(kernel) == 'table' and type(kernel.uninstall) == 'function' and callback.find then
      local ok = pcall(kernel.uninstall)
      local found = callback.register
      callback.register = guard
      luatexbase = kernel
      if ok and type(found) == 'function' and found ~= guard then engine_register = found end
    end
  end
  return engine_register or nil
end
-- The observation a job has not taken off yet.
local watching = nil
local function unwatch()
  local read = watching
  watching = nil
  if not read then return false end
  -- (from here on it only hands the line on, wherever it is still called)
  read.done = true
  -- (a function added to an empty list, or the last one removed, in the
  -- job: ltluatex has registered its own since, and that one stays)
  if callback.find(READ_CALLBACK) ~= read.watch then return false end
  -- (callback.register says a failure by what it returns)
  local ok, id = pcall(read.register, READ_CALLBACK, read.inner)
  return ok and id ~= nil and callback.find(READ_CALLBACK) ~= read.watch
end
function tdom_read_observe(body, file)
  unwatch()
  local register = register_of_engine()
  if not register then return nil end
  local lines, count = {}, 0
  for line in (body .. '\n'):gmatch('(.-)\n') do
    count = count + 1
    lines[count] = line
  end
  local inner = callback.find(READ_CALLBACK)
  local read = { lines = lines, count = count, name = file:match('[^/]+$'), n = 0, final = {}, plain = {}, bare = {},
    paint = paint_hooks(), register = register, inner = inner or nil }
  read.watch = function(line)
    local out = nil
    if inner then out = inner(line) end
    local at = not read.done and status.filename
    if at and at:sub(-#read.name) == read.name then
      local n = read.n + 1
      read.n = n
      -- (nil: the callbacks left the line as TeX fetched it)
      if out ~= nil and out ~= line then
        if type(out) == 'string' then read.final[n] = out else read.odd = true end
      end
      if tex.getcatcode(92) ~= 0 then
        read.bare[n] = true
        local text = type(out) == 'string' and out or line
        if text and text:find('\\', 1, true) and no_escape_in(text) then read.plain[n] = true end
      end
    end
    return out
  end
  local ok, id = pcall(register, READ_CALLBACK, read.watch)
  if not ok or id == nil then return nil end
  watching = read
  return read
end
-- What the job's lines were read as: `changed`, the lines a callback
-- rewrote ({ line number in the body, written, read } each); `literal`, the
-- runs of lines read as characters ({ first, last } each); `quiet`, whether
-- the paint hooks are as the job found them. Nil when there is neither kind
-- of line, or when the count is not to be trusted (the callback registered
-- anew in the job, a file not read to its end, a callback that returned
-- something that is not a line, text that is not UTF-8, more than the
-- report carries): the engine then judges the block by its source.
function tdom_read_changes(read)
  if not read then return nil end
  local held = watching == read and unwatch()
  if not held or read.odd or read.n ~= read.count then return nil end
  local changed, literal, size = {}, {}, 0
  for i = 1, read.count do
    local written, final = read.lines[i], read.final[i]
    if final ~= nil then
      if not utf8.len(final) or not utf8.len(written) then return nil end
      size = size + #final + #written
      if size > READ_REPORT_MAX then return nil end
      changed[#changed + 1] = { i, written, final }
    end
    if read.plain[i] and read.bare[i + 1] then
      local run = literal[#literal]
      if run and run[2] == i - 1 then run[2] = i else literal[#literal + 1] = { i, i } end
    end
  end
  if #changed == 0 and #literal == 0 then return nil end
  local now = paint_hooks()
  return {
    changed = #changed > 0 and changed or nil,
    literal = #literal > 0 and literal or nil,
    quiet = read.paint ~= nil and now == read.paint,
  }
end
end

-- The body of a job, read by TeX from a file of its own, line by line, as
-- it reads the document: each line meets process_input_buffer as it is
-- read, after the commands before it have run. A callback that a command of
-- the body registers then applies to the lines after it, as it does in the
-- document: LuaTeX-ja's listings registers one when an lstlisting begins
-- and marks each Japanese character of the listing there; run over every
-- line before the body ran (input_lines), it was not yet there, and the
-- Japanese of a listing came out unspaced and uncoloured. Returns what
-- inputs the file as three pieces for tex.sprint (no end of line after
-- them): the command, the file's name, the end. The file is written in the
-- directory the process runs in (the work directory, or the job directory a
-- ship or isolated job entered) and TeX gets it by a name relative to that
-- directory, so no part of the user's folder reaches TeX: read as text a `~`
-- in a folder is an active character (a Windows short name, RUNNER~1), a `%`
-- a comment, a `#` a parameter, two spaces in a row are one, kpathsea expands
-- `${...}` and `$NAME` in a name it is given, and a `"` would end the quoted
-- name early. The name still goes to TeX as tokens, not as text to read
-- (tdom_sprint_name). Returns nil when the file cannot be written.
function tdom_body_input(body)
  local name = 'tdom-body-' .. fk.getpid() .. '.tex'
  local dir = lfs.currentdir()
  local file = dir and (dir .. '/' .. name) or name
  local f = io.open(file, 'wb')
  if not f then return nil end
  f:write(body, '\n')
  f:close()
  TDOM_BODY_FILE = file
  local input = token.is_defined('@@input') and '\\csname @@input\\endcsname' or '\\input'
  return { input .. ' "', './' .. name, '"\\relax' }
end
-- A file's name for \input: each character as one token of category 12
-- ("other"), the space too. TeX's reader never sees the name, so no
-- character of it means anything and none is dropped; catcode table -2 still
-- reads the text, where a second space in a row and a space at the start are
-- skipped. (A name that is not UTF-8 has no characters to give: it goes as
-- text.)
function tdom_sprint_name(name)
  local tokens = {}
  local ok = utf8.len(name) and pcall(function()
    for _, c in utf8.codes(name) do tokens[#tokens + 1] = token.create(c, 12) end
  end)
  if not ok then
    tex.sprint(-2, name)
    return
  end
  for i = 1, #tokens do tex.sprint(tokens[i]) end
end
function tdom_sprint_body_input(input)
  tex.sprint(input[1])
  tdom_sprint_name(input[2])
  tex.sprint(input[3])
end
-- (read to its end: TeX has closed the file)
function tdom_body_done()
  if TDOM_BODY_FILE then os.remove(TDOM_BODY_FILE) end
  TDOM_BODY_FILE = nil
end

function inject_raw(body)
  -- feed a self-contained program (iso rescue): no \par, no harvest, no
  -- report — the body carries its own ending (\shipout + @@end)
  tex.print(input_lines(body))
end

-- This certifies only input tokenization, never the complete TeX state.
local function native_source_catcodes_safe(body)
  local ok, safe = pcall(function()
    if body == '' or tex.endlinechar ~= 13 or tex.getcatcode(13) ~= 5 then return false end
    local special = { [92]=true, [36]=true, [37]=true, [123]=true, [125]=true,
      [35]=true, [38]=true, [94]=true, [95]=true, [126]=true }
    for _, cp in utf8.codes(body) do
      if special[cp] then return false end
      if cp ~= 10 then
        if cp < 32 or cp == 127 then return false end
        local cc = tex.getcatcode(cp)
        if cc ~= 10 and cc ~= 11 and cc ~= 12 then return false end
      end
    end
    return true
  end)
  return ok and safe == true
end

-- Ordinary-looking characters that are active at the block's entry (babel
-- shorthands, a document's own \catcode 13): typing one runs a macro, so an
-- edit made of them is not plain paint. TeX's own specials are excluded:
-- canonical-anchor already refuses edits that contain them.
local function source_active_chars(body)
  local ok, found = pcall(function()
    local special = { [92]=true, [36]=true, [37]=true, [123]=true, [125]=true,
      [35]=true, [38]=true, [94]=true, [95]=true, [126]=true }
    local seen, out = {}, {}
    for _, cp in utf8.codes(body) do
      if cp >= 32 and not special[cp] and not seen[cp] and tex.getcatcode(cp) == 13 then
        seen[cp] = true
        out[#out + 1] = utf8.char(cp)
      end
    end
    return table.concat(out)
  end)
  return ok and found or '?'
end

-- The characters of `body` that run a macro when typed in mathematics
-- (mathcode "8000: the prime, a comma under icomma, a document's own). A
-- keystroke inside a formula is only taken for a keystroke of ordinary
-- characters when it touches none of them (plain-preview.js).
local function source_math_active_chars(body)
  local ok, found = pcall(function()
    local seen, out = {}, {}
    for _, cp in utf8.codes(body) do
      if cp >= 32 and cp < 0x110000 and not seen[cp] then
        seen[cp] = true
        local code = tex.getmathcode(cp)
        if type(code) == 'table' and code[1] == 8 then out[#out + 1] = utf8.char(cp) end
      end
    end
    return table.concat(out)
  end)
  return ok and found or '?'
end

-- The resident checkpoint knows which definition is in scope here, even
-- when it came from an included file. Publish only supported, pure math
-- templates; never execute a user command to discover its expansion.
-- (The helpers are locals of a function of their own: the main chunk is at
-- Lua's limit of 200 active locals, and only math_macro_templates is used
-- outside them.)
local math_macro_templates = (function()
local math_template_commands = { frac=true, dfrac=true, tfrac=true, sqrt=true, alpha=true, beta=true, gamma=true,
  delta=true, theta=true, lambda=true, mu=true, pi=true, sigma=true, phi=true, omega=true, infty=true,
  times=true, pm=true, partial=true, le=true, ge=true, ne=true, int=true, sum=true, prod=true,
  -- delimiters and alphabets the formula editor reads and writes back as
  -- they are (\abs, \norm, \R in a preamble: \left\lvert #1 \right\rvert)
  left=true, right=true, lvert=true, rvert=true, lVert=true, rVert=true, vert=true, Vert=true,
  langle=true, rangle=true, mathbb=true, mathrm=true, mathbf=true, mathcal=true,
  cdot=true, ldots=true, cdots=true, quad=true, qquad=true, mid=true }
local math_template_scope = { def=true, gdef=true, edef=true, xdef=true, let=true, futurelet=true, catcode=true,
  newcommand=true, renewcommand=true, providecommand=true, DeclareRobustCommand=true,
  NewDocumentCommand=true, RenewDocumentCommand=true, csname=true }
local function pure_math_template(value, n)
  if #value > 512 or value:find('[^%w%s#{}_%^%+%*%=().,%-%[%]\\]') then return false end
  local plain = value:gsub('\\([A-Za-z]+)', function(c) return math_template_commands[c] and 'x' or '!' end)
  plain = plain:gsub('#([1-9])', function(i) return tonumber(i) <= n and 'x' or '!' end)
  return not plain:find('[!#\\]')
end

local function math_macro_meaning(name)
  if not token.is_defined(name) then return nil end
  local kind = token.create(name).cmdname
  if kind == 'long_call' or kind == 'call' then return token.get_meaning(name) end
end

local function math_macro_template(name)
  local meaning = math_macro_meaning(name)
  if not meaning then return nil end
  local default
  -- LaTeX stores the optional default in the public dispatcher and the actual
  -- parameter text/body under a second control sequence with a leading slash.
  local prefix = '->\\@protected@testopt \\' .. name .. ' \\\\' .. name .. ' '
  if meaning:sub(1, #prefix) == prefix then
    default = meaning:sub(#prefix + 1):match('^(%b{})$')
    if not default then return nil end
    default = default:sub(2, -2)
    if not pure_math_template(default, 0) then return nil end
    meaning = math_macro_meaning('\\' .. name)
    if not meaning or meaning:sub(1, 4) ~= '[#1]' then return nil end
    meaning = '#1' .. meaning:sub(5)
  end
  local params, value = meaning:match('^([#%d]*)%->(.+)$')
  if not params then return nil end
  local n = #params // 2
  if n > 9 or not pure_math_template(value, n) then return nil end
  local expected = ''
  for i=1,n do expected = expected .. '#' .. i end
  if params == expected then return { args=n, body=value, default=default } end
end

local function math_macro_templates(body)
  if not body:find('\\', 1, true) then return nil end
  local seen, result, count = {}, {}, 0
  for name in body:gmatch('\\([A-Za-z]+)') do
    if math_template_scope[name] then return nil end
    if not seen[name] and not math_template_commands[name] then
      seen[name] = true
      local template = math_macro_template(name)
      if template then
        result[name] = template
        count = count + 1
        if count > 32 then return nil end
      end
    end
  end
  return count > 0 and result or nil
end
return math_macro_templates
end)()

function inject_job(body, ship)
  -- Typeset ON the main vertical list — full state continuity with the
  -- previous blocks (prevdepth, \everypar, spacefactor, open counters...).
  -- The dormant page collects the nodes; tdom_report harvests them.
  JOB.sourceCatcodesSafe = native_source_catcodes_safe(body)
  JOB.activeChars = source_active_chars(body)
  JOB.mathActiveChars = source_math_active_chars(body)
  if JOB.furnitureWatch and can_carry_furniture() then
    JOB.furnitureCarry = true
    JOB.furnitureSeconds = nil
  end
  JOB.mathMacros = math_macro_templates(body)
  -- (the group level and environment the block is read in: tdom_report's
  -- tdomGroupDelta, tdomOpenEnv)
  if not ship then
    JOB.group0 = tex.currentgrouplevel
    JOB.env0 = token.get_macro('@currenvir')
  end
  local input = tdom_body_input(body)
  if input and not ship and JOB.readWatch then JOB.read = tdom_read_observe(body, TDOM_BODY_FILE) end
  -- (the file's last line ends the body as the document's line does; the
  -- \par after it must stand on the same line as the cleanup, or the end of
  -- that line would add a space to the paragraph)
  local lines = input and { '\\directlua{tdom_body_done()}\\par' } or input_lines(body)
  if not input then lines[#lines + 1] = '\\par' end
  if ship then
    lines[#lines + 1] = '\\directlua{tdom_ship()}'
    lines[#lines + 1] = '\\shipout\\box255'
    lines[#lines + 1] = '\\directlua{tdom_ship_floats()}'
    lines[#lines + 1] = '\\directlua{tdom_render_end()}'
    lines[#lines + 1] = END_RUN
  else
    for _, name in ipairs(COUNTERS) do
      lines[#lines + 1] = '\\ifcsname c@' .. name .. '\\endcsname\\directlua{tdom_counter(\'' ..
        name .. '\',\\number\\value{' .. name .. '})}\\fi'
    end
    -- \if@nobreak (post-heading state) is part of the exit state vector
    lines[#lines + 1] = '\\csname if@nobreak\\endcsname\\directlua{tdom_counter(\'tdom@nobreak\',1)}' ..
      '\\else\\directlua{tdom_counter(\'tdom@nobreak\',0)}\\fi'
    -- Column mode is ordinary TeX state, not a browser approximation. Keep
    -- it in the exit vector so a body-level \onecolumn/\twocolumn switch
    -- invalidates downstream checkpoints and exact-render continuations.
    lines[#lines + 1] = '\\csname if@twocolumn\\endcsname' ..
      '\\directlua{tdom_counter(\'tdom@twocolumn\',1)}' ..
      '\\else\\directlua{tdom_counter(\'tdom@twocolumn\',0)}\\fi'
    lines[#lines + 1] =
      '\\directlua{tdom_counter(\'tdom@columnwidth\',\\number\\dimexpr\\columnwidth\\relax)}'
    -- wrapfig's wrapping, while it lasts (wrapfig-state.js): the lines still
    -- to narrow and by how much. Part of the exit vector as the column mode
    -- is; nothing is reported outside a wrapping (the vector reads zeros).
    lines[#lines + 1] = '\\ifcsname WF@fudgeparshape\\endcsname' ..
      '\\expandafter\\ifx\\csname WF@fudgeparshape\\endcsname\\parshape' ..
      '\\directlua{tdom_counter(\'tdom@wflines\',\\number\\csname c@WF@wrappedlines\\endcsname) ' ..
      'tdom_counter(\'tdom@wfadjlw\',\\number\\dimexpr\\csname WF@adjlw\\endcsname\\relax) ' ..
      'tdom_counter(\'tdom@wfadjtlm\',\\number\\dimexpr\\csname WF@adjtlm\\endcsname\\relax)}' ..
      '\\fi\\fi'
    if JOB.furnitureWatch then lines[#lines + 1] = '\\directlua{tdom_furniture_prepare()}' end
    lines[#lines + 1] = '\\directlua{tdom_report()}'
  end
  if input then tdom_sprint_body_input(input) end
  tex.print(lines)
end
