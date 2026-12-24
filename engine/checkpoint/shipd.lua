-- shipd.lua — the in-TeX side of the SHIPPING chain (incremental canonical).
--
-- A second resident lualatex runs the document with the REAL output routine.
-- The body is fed line-by-line over the socket, so "how much source a page
-- consumed" is an exact line counter — the resume cursor after an edit.
--
-- At every \shipout:
--   pager child (fork in shipout/before): lfs.chdir's into its page
--     directory — the parent has never opened a PDF, so the lazy open lands
--     there — lets THIS one \shipout complete, then ends the run so luatex
--     finalizes a real single-page PDF (finish_pdffile → SPAGED). The page
--     pixels are byte-honest LuaLaTeX output.
--   parent: \DiscardShipoutBox (its own PDF stays unopened forever), then
--     in shipout/after forks the resume checkpoint: a paused copy holding
--     the complete TeX state right after page k plus the consumed-line
--     cursor. An edit at a line ≥ that cursor resumes from the checkpoint
--     with the NEW tail; everything before is untouched by construction.
--
-- Labels are captured at definition time (driver macro hooks call
-- tdom_ship_label) — the aux file is never trusted or re-read.

local fk = nil
local sock = nil
local lfs = require('lfs')
local conn = nil
local PORT = 0
local WORKDIR = ''
local GEN = 0 -- generation: bumped per resume so page dirs never collide
local PAGE = 0 -- pages shipped so far in this lineage
local NLINE = 0 -- body lines consumed so far (the resume cursor)
local EOF = false
local ROLE = 'root'
local PRIVATE_PDF = false
local PDFPATH = ''
local ACTIVE_FEED = ''
local BRANCHDIR = ''
local ROOT_CHECKPOINTED = false
local REPLAY_FROM = 0
local REPLAY_STRIDE = 1
local REPLAY_TARGET = 0 -- the page boundary just before the edit being replayed
local REPLAY_CHANGED = 0 -- the last unit whose text is not the displayed run's
local JOIN_REF = nil -- page -> what the displayed run reported at that boundary
local JOIN_AT = 0 -- the boundary where this replay stood in that run's state
local JOIN_SHOWN = false -- a page of this replay differs from the one on display
local CUT_FROM = 0 -- the first boundary a PDF of the pages so far may be made at (0: none)
local CUT_BEHIND = 0 -- the first boundary of this replay that the edit lay behind
local CUT_AT = 0 -- the boundary this replay was not at the displayed run's by
local CUT_DONE = false
local TOTAL_READ = false

local function send(s) conn:send(s) end

local function connect(role, idx)
  conn = assert(sock.connect('127.0.0.1', PORT))
  conn:setoption('tcp-nodelay', true)
  send('SHELLO ' .. role .. ' ' .. idx .. ' ' .. fk.getpid() .. ' ' .. GEN .. '\n')
end

function tdom_ship_boot(port, workdir, private_pdf, stride)
  REPLAY_STRIDE = stride or 1
  PORT = port
  WORKDIR = workdir
  PRIVATE_PDF = tonumber(private_pdf) == 1
  BRANCHDIR = workdir
  PDFPATH = workdir .. '/driver-ship.pdf'
  local shim, lerr = package.loadlib(workdir .. '/tdomfork.so', 'luaopen_tdomfork')
  if not shim then
    texio.write_nl('tdom-ship: FATAL cannot load fork shim: ' .. tostring(lerr))
    os.exit(1)
  end
  fk = shim()
  fk.ignore_sigchld()
  sock = fk.transport or require('socket')
  if PRIVATE_PDF and not lfs.attributes(PDFPATH) then
    -- Give every lineage, including documents without hyperref, a concrete
    -- PDF descriptor before the first shipout. An unreferenced empty object
    -- has no paint effect; it only removes the lazy-open special case so the
    -- same descriptor-clone protocol applies to page 1 and every later page.
    pdf.immediateobj('<<>>')
  end
  connect('root', 0)
end

local function copy_file(source, target)
  local input = io.open(source, 'rb')
  if not input then return false end
  local bytes = input:read('*a')
  input:close()
  local output = assert(io.open(target, 'wb'))
  output:write(bytes)
  output:close()
  return true
end

-- A branch must own every writable output, not only the PDF. Otherwise a
-- paused checkpoint and pager retain the root's shared open-file offsets and
-- append duplicate aux/toc/out records when they continue or finalize.
local OUTPUT_EXTS = {
  'pdf', 'aux', 'toc', 'lof', 'lot', 'out', 'bcf', 'run.xml',
  'idx', 'glo', 'gls', 'nav', 'snm'
}

-- Every other job file of the branch travels too. Converged inputs the run
-- only reads (canonical's makeindex .ind) would otherwise be missing, so a
-- replay's \printindex ended a page short (tex64-internal #77); package
-- "list of" files (bclogo's .bcl, algorithm .loa, listings .lol ...) would be
-- missing from the replay's output manifest and reject every wave, while the
-- replay kept writing into its parent's file through the inherited
-- descriptor (#64). The job's own source, log and pages are not outputs.
local NOT_JOB_OUTPUT = { tex = true, log = true, pdf = true, svg = true }

local function job_extensions()
  local exts, seen = {}, {}
  for _, ext in ipairs(OUTPUT_EXTS) do exts[#exts + 1] = ext; seen[ext] = true end
  for name in lfs.dir(BRANCHDIR) do
    local ext = name:match('^driver%-ship%.([%w%.]+)$')
    if ext and not seen[ext] and not NOT_JOB_OUTPUT[ext] and not ext:match('^synctex') and
        lfs.attributes(BRANCHDIR .. '/' .. name, 'mode') == 'file' then
      exts[#exts + 1] = ext
      seen[ext] = true
    end
  end
  return exts
end

-- \include writes <file>.aux relative to the current directory, so every
-- private directory a replay or page child enters needs the include's
-- directories (the root's are made before it starts)
local INCLUDE_DIRS = {}
for dir in (os.getenv('TDOM_SHIP_INCLUDE_DIRS') or ''):gmatch('[^\n]+') do
  INCLUDE_DIRS[#INCLUDE_DIRS + 1] = dir
end

local function make_include_dirs(base)
  for _, dir in ipairs(INCLUDE_DIRS) do
    local at = base
    for part in dir:gmatch('[^/]+') do
      at = at .. '/' .. part
      lfs.mkdir(at)
    end
  end
end

-- The .aux each \include writes is a job file as well: the one of a chapter
-- the branch stands in is open, and a replay forked there would write the
-- rest of it into its parent's file; those of the chapters before it are
-- what \enddocument reads back through the job's .aux, and a replay without
-- them wrote contents files short of every chapter it had not set itself.
local INCLUDE_AUX = {}
for name in (os.getenv('TDOM_SHIP_INCLUDE_AUX') or ''):gmatch('[^\n]+') do
  INCLUDE_AUX[#INCLUDE_AUX + 1] = name
end

local function prepare_branch(dir)
  lfs.mkdir(dir)
  make_include_dirs(dir)
  local mappings = {}
  local exts = job_extensions()
  -- SyncTeX renames this open gzip stream when the PDF is finalized.
  -- Each replay must finish its own stream from the same checkpoint.
  if PRIVATE_PDF then exts[#exts + 1] = 'synctex(busy)' end
  for _, ext in ipairs(exts) do
    local source = BRANCHDIR .. '/driver-ship.' .. ext
    local target = dir .. '/driver-ship.' .. ext
    local cloned, at = fk.copy_open_fd(source, target)
    if not cloned and lfs.attributes(source) then copy_file(source, target) end
    mappings[#mappings + 1] = {source = source, target = target, cloned = cloned, at = at, ext = ext}
  end
  for _, name in ipairs(INCLUDE_AUX) do
    local source = BRANCHDIR .. '/' .. name
    if lfs.attributes(source) then
      local target = dir .. '/' .. name
      local cloned, at = fk.copy_open_fd(source, target)
      if not cloned then copy_file(source, target) end
      mappings[#mappings + 1] = {source = source, target = target, cloned = cloned, at = at, ext = name}
    end
  end
  if not lfs.attributes(dir .. '/driver-ship.aux') then
    local aux = io.open(dir .. '/driver-ship.aux', 'w')
    if aux then aux:write('\\relax\n') aux:close() end
  end
  return mappings
end

local function adopt_branch(dir, mappings)
  for _, mapping in ipairs(mappings) do
    if mapping.cloned then
      -- (where the writer stood when the copy was made, before the fork)
      assert(fk.redirect_open_fd(mapping.source, mapping.target, mapping.at),
        'cannot redirect private output ' .. mapping.ext)
    end
  end
  BRANCHDIR = dir
  PDFPATH = dir .. '/driver-ship.pdf'
  assert(lfs.chdir(dir), 'cannot enter private branch directory')
end

-- A fork shares the position of every file its parent is halfway through
-- (the feed unit, the .toc under \tableofcontents, a chapter file) with
-- that parent, which reads on: resumed later, the child would find the rest
-- of the file gone. Each child takes descriptors of its own at the position
-- its copied buffers expect. The feed unit alone is the fallback where the
-- helper cannot list descriptors.
local function prepare_private_input()
  if fk.prepare_read_fds then return { all = fk.prepare_read_fds() } end
  if ACTIVE_FEED == '' then return { one = -1 } end
  return { one = fk.prepare_read_fd(ACTIVE_FEED) }
end

local function adopt_private_input(prepared)
  if prepared.all then
    assert(fk.adopt_read_fds(), 'cannot detach input descriptors')
  elseif prepared.one >= 0 then
    assert(fk.adopt_read_fd(ACTIVE_FEED, prepared.one), 'cannot detach input descriptor')
  end
end

local function release_private_input(prepared)
  if prepared.all then fk.close_read_fds() else fk.close_fd(prepared.one) end
end

-- The contents files (.toc, .lof, .lot) this replay reads ahead of it are
-- the ones the orchestrator names: those of the run its outputs are now
-- compared with (ShippingChain #rebaseOnMoved), where a heading has moved to
-- another page since the copies this checkpoint stands on were written. A
-- file this process already writes (its \@starttoc lies behind) is left
-- alone: nothing reads it again.
local function take_contents(dir, mappings, from, exts)
  if not from or not from:match('^ship%-g%d+%-root%-from%-%d+$') then return end
  local writing = {}
  for _, mapping in ipairs(mappings) do
    if mapping.cloned then writing[mapping.ext] = true end
  end
  for ext in (exts or ''):gmatch('%a+') do
    if (ext == 'toc' or ext == 'lof' or ext == 'lot') and not writing[ext] then
      copy_file(WORKDIR .. '/' .. from .. '/driver-ship.' .. ext, dir .. '/driver-ship.' .. ext)
    end
  end
end

local function wait_as_checkpoint()
  fk.set_interactive(0)
  while true do
    local line = conn:receive('*l')
    if not line then fk._exit(0) end
    local cmd, a, stride, target, changed, meets, cut, contents_dir, contents_exts =
      line:match('^(%S+)%s*(%S*)%s*(%S*)%s*(%S*)%s*(%S*)%s*(%S*)%s*(%S*)%s*(%S*)%s*(%S*)')
    if cmd == 'DIE' then
      fk._exit(0)
    elseif cmd == 'RESUME' then
      local resume_gen = tonumber(a) or (GEN + 1)
      -- A checkpoint is immutable and reusable. Fork a continuation instead
      -- of consuming the paused process; a second keystroke can preempt the
      -- first wave and clone the same clean frontier again.
      local resume_dir = WORKDIR .. '/ship-g' .. resume_gen .. '-root-from-' .. PAGE
      local branch = prepare_branch(resume_dir)
      local prepared_input = prepare_private_input()
      local resume_pid = fk.fork()
      if resume_pid == 0 then
        fk.set_interactive(1)
        adopt_private_input(prepared_input)
        adopt_branch(resume_dir, branch)
        take_contents(resume_dir, branch, contents_dir, contents_exts)
        GEN = resume_gen
        REPLAY_FROM = PAGE
        REPLAY_STRIDE = math.max(0, tonumber(stride) or 1)
        REPLAY_TARGET = tonumber(target) or 0
        REPLAY_CHANGED = tonumber(changed) or 0
        JOIN_REF, JOIN_AT, JOIN_SHOWN = nil, 0, false
        CUT_FROM, CUT_BEHIND, CUT_AT, CUT_DONE = tonumber(cut) or 0, 0, 0, false
        if meets and meets ~= '' and meets ~= '-' then
          JOIN_REF = {}
          for page, units, state, held, content in meets:gmatch('(%d+):(%d+):(%x+):(%w+):(%w+)') do
            JOIN_REF[tonumber(page)] = { units = tonumber(units), state = state, held = held, content = content }
          end
        end
        ROLE = 'root'
        EOF = false
        pcall(function() conn:close() end)
        connect('root', PAGE)
        send('SRESUMED ' .. PAGE .. ' ' .. NLINE .. '\n')
        return
      end
      release_private_input(prepared_input)
      -- parent remains the frozen checkpoint and waits for another clone
    end
  end
end

-- Page-zero resume frontier: \begin{document} and every begin-document hook
-- have completed, but no user body unit has entered TeX's input/token buffers.
-- A first-page edit can therefore clone this process and re-read the complete
-- body without re-running the preamble or waiting for a cold full compile.
local function ensure_root_checkpoint()
  if ROOT_CHECKPOINTED or ROLE ~= 'root' or PAGE ~= 0 or NLINE ~= 0 then return end
  ROOT_CHECKPOINTED = true
  collectgarbage('collect')
  collectgarbage('collect')
  local checkpoint_dir = WORKDIR .. '/ship-g' .. GEN .. '-ck0'
  local checkpoint_branch = prepare_branch(checkpoint_dir)
  local cpid = fk.fork()
  if cpid == 0 then
    ROLE = 'ckpt'
    pcall(function() conn:close() end)
    adopt_branch(checkpoint_dir, checkpoint_branch)
    connect('ckpt', 0)
    wait_as_checkpoint()
    return
  end
end

-- ---------------------------------------------------------------- labels

-- (a process that ends the job where it stands reports nothing of what
-- \end makes it read or write on the way out)
local function ending()
  return ROLE == 'pager' or ROLE == 'joiner' or ROLE == 'cut'
end

function tdom_ship_label(key, val)
  if ending() then return end
  -- amsmath hands \ltx@label (and so the kernel label hook) the key WITH
  -- its braces ({eq:x}); strip one pair like the resident daemon does
  if key:sub(1, 1) == '{' and key:sub(-1) == '}' then key = key:sub(2, -2) end
  send('SLABEL ' .. (PAGE + 1) .. ' ' .. #key .. ' ' .. #val .. '\n')
  send(key)
  send(val)
end

-- A saved TikZ position (\pgfsyspdfmark) was read back: this lineage's pages
-- depend on it (pgf reads positions only for cross-picture references,
-- including current page). The orchestrator lets an unread mark drift.
function tdom_ship_posread(id)
  if ending() or not id or id == '' or id:find('%s') then return end
  send('SPOS ' .. id .. '\n')
end

-- A contents file is about to be read (\@input, or a file hook): the pages
-- set from here on show the page numbers it holds. The orchestrator learns
-- in which unit each one is read, and replays from before that unit when
-- the page numbers have moved (ShippingChain #startContentsPass).
function tdom_ship_input(name)
  if ending() or not name then return end
  local ext = name:match('^%.?/?driver%-ship%.(%a+)$')
  if ext == 'toc' or ext == 'lof' or ext == 'lot' then
    send('SCONT ' .. ext .. ' ' .. NLINE .. '\n')
  end
end

function tdom_ship_untracked()
  send('SCONTX\n')
end

-- The number of pages the run before had was read (\PreviousTotalPages):
-- a page that prints it is the page of that run only while the number holds.
function tdom_ship_totalread()
  if ending() or TOTAL_READ then return end
  TOTAL_READ = true
  send('STOT\n')
end

-- What the labels after this place are numbered from: every LaTeX counter
-- but the page's, with how it prints and what it resets. Two runs that read
-- the same text from here on with the same counters give every label after
-- it the same value, wherever the pages end.
local function counters_state()
  local list = token.get_macro('cl@@ckpt')
  if not list then return '-' end
  local parts = {}
  for name in list:gmatch('{([^{}]+)}') do
    if name ~= 'page' then
      local ok, value = pcall(tex.getcount, 'c@' .. name)
      parts[#parts + 1] = name .. '=' .. (ok and value or '?') .. '|' ..
        (token.get_meaning('the' .. name) or '') .. '|' .. (token.get_meaning('p@' .. name) or '') .. '|' ..
        (token.get_meaning('cl@' .. name) or '')
    end
  end
  return md5.sumhexa(table.concat(parts, '\n'))
end

-- The page of a label was read. A label's page moves whenever the text
-- above it grows by a line across a page end; the pages depend on it only
-- where something reads it (\pageref, varioref, a page range), and most
-- documents never do. The driver puts \TDOMshippg{n} in front of the page of
-- every label the chain booted with (tdom_ship_pgwrap), so whatever expands
-- or sets that page reports here first; the orchestrator lets the page of a
-- label nothing has read drift, as it does a TikZ position.
local PG_SENT = {}
function tdom_ship_pgread(index)
  if ending() or PG_SENT[index] then return end
  PG_SENT[index] = true
  send('SPG ' .. index .. '\n')
end

-- cleveref's own record of a label (name@cref) is read by name: the page
-- field is cut apart with delimited macros, which a token in front of it
-- would break, and cleveref reaches it through one macro (\cpageref@getref).
function tdom_ship_pgreadname(csname)
  if ending() or not csname or PG_SENT[csname] then return end
  PG_SENT[csname] = true
  send('SPGN ' .. (csname:gsub('.', function(c) return string.format('%02x', c:byte()) end)) .. '\n')
end

function tdom_ship_pgcref()
  send('SPGC\n')
end

local function group_end(s, i)
  if s:sub(i, i) ~= '{' then return nil end
  local depth, n = 0, #s
  while i <= n do
    local c = s:sub(i, i)
    if c == '\\' then
      i = i + 1
    elseif c == '{' then
      depth = depth + 1
    elseif c == '}' then
      depth = depth - 1
      if depth == 0 then return i end
    end
    i = i + 1
  end
  return nil
end

-- The label as TeX holds it is {value}{page}rest with a page of plain text
-- (12, iv, A-3): only then is the page given its reporter. Anything else is
-- answered as not watched (SPGM), and its page may not drift.
local function watchable(body)
  if not body then return false end
  local head = group_end(body, 1)
  local page = head and group_end(body, head + 1)
  if not page then return false end
  local text = body:sub(head + 2, page - 1)
  if #text == 0 or #text > 24 or not text:match('^[%w%.%-]+$') then return false end
  local depth, i, n = 0, page + 1, #body
  while i <= n do
    local c = body:sub(i, i)
    if c == '\\' then
      i = i + 1
    elseif c == '{' then
      depth = depth + 1
    elseif c == '}' then
      depth = depth - 1
      if depth < 0 then return false end
    end
    i = i + 1
  end
  return depth == 0
end

function tdom_ship_pgwrap()
  for index, name in ipairs(TDOM_SHIP_PAGE_LABELS or {}) do
    if watchable(token.get_macro('r@' .. name)) then
      -- (the name goes in as plain characters: a label may hold a character
      -- that is active or special once the document has begun)
      tex.sprint('\\TDOMshippgwrap{' .. index .. '}{')
      tex.sprint(-2, name)
      tex.sprint('}')
    else
      send('SPGM ' .. index .. '\n')
    end
  end
end

-- ------------------------------------------------------- state at a boundary

-- Two runs that stand at a page boundary in the same state ship the same
-- pages from there on. What a run holds when a page has just shipped is
-- reduced to one number here (tdom_ship_state), and what the page shows to
-- another (page_content): registers, the boxes in them, the material TeX
-- has read but not yet placed, marks, the internal parameters, where the
-- reader of the source stands, and how much token and node memory is in
-- use (a macro that grew or shrank shows there).
local nd = node.direct
local ID_HLIST, ID_VLIST, ID_GLYPH = node.id('hlist'), node.id('vlist'), node.id('glyph')
local ID_GLUE, ID_KERN, ID_PENALTY, ID_RULE = node.id('glue'), node.id('kern'), node.id('penalty'), node.id('rule')
local MIX = 1099511628211
local STATE_DEBUG = os.getenv('TDOM_SHIP_STATE_DEBUG') == '1'
local debug_rows = nil

local function mix_number(h, v)
  if math.type(v) ~= 'integer' then
    v = (v ~= v or v == math.huge or v == -math.huge) and -1 or math.floor(v * 1048576 + 0.5)
  end
  return (h ~ v) * MIX
end

local function mix_string(h, s)
  return (h ~ string.unpack('<i8', md5.sum(s))) * MIX
end

local function flat(value, out)
  for _, item in ipairs(value) do
    if type(item) == 'table' then flat(item, out) else out[#out + 1] = tostring(item) end
  end
  return out
end

local mix_list
local other_fields = {}
-- What a \write or a mark carries is left unread: asking a \write node for
-- its tokens broke the run it was asked in (LuaTeX 1.24, a LuaTeX-ja
-- document: "Missing \endcsname inserted" at the next line read). Neither
-- paints anything; what a \write puts into a file is compared file by file
-- when the run ends, the marks in force are read by name below, and how
-- many tokens are in use is part of the state (status.dyn_used).
local NOT_STATE = { next = true, prev = true, id = true, subtype = true, attr = true }
local ID_WHATSIT, ID_MARK = node.id('whatsit'), node.id('mark')
local TOKENS_ONLY = { [ID_MARK * 65536] = true }
for sub, name in pairs(node.whatsits()) do
  if name == 'write' or name == 'open' or name == 'close' then TOKENS_ONLY[ID_WHATSIT * 65536 + sub] = true end
end

-- node kinds that are rare in a page: every other field the engine lists for them
local function mix_other(h, n, id, sub, attrs)
  local key = id * 65536 + sub
  if TOKENS_ONLY[key] or (id == ID_MARK and TOKENS_ONLY[ID_MARK * 65536]) then return h end
  local fields = other_fields[key]
  if not fields then
    fields = {}
    for _, name in pairs(node.fields(id, sub) or {}) do
      if not NOT_STATE[name] then fields[#fields + 1] = name end
    end
    table.sort(fields)
    other_fields[key] = fields
  end
  local plain = nd.tonode(n)
  for i = 1, #fields do
    local ok, v = pcall(function() return plain[fields[i]] end)
    local kind = ok and type(v) or 'nil'
    if kind == 'number' then h = mix_number(h, v)
    elseif kind == 'string' then h = mix_string(h, v)
    elseif kind == 'boolean' then h = (h ~ (v and 1 or 2)) * MIX
    elseif kind == 'table' then h = mix_string(h, table.concat(flat(v, {}), ' '))
    elseif kind == 'userdata' and node.is_node(v) then h = mix_list(h, nd.todirect(v), attrs)
    end
  end
  return h
end

-- attrs: the attribute lists met so far and what each came to; false when
-- attributes are not to be told (a page that has shipped: nothing reads
-- its attributes any more, and LuaTeX-ja gives every node a list of its own)
mix_list = function(h, head, attrs)
  if not head then return h end
  for n, id, sub in nd.traverse(head) do
    h = (h ~ (id * 65536 + sub)) * MIX
    local attr = attrs and nd.getattributelist(n)
    if attr then
      local seen = attrs[attr]
      if not seen then
        seen = 7
        local a = nd.getnext(attr)
        while a do
          seen = (seen ~ (nd.getfield(a, 'number') * 4294967296 + nd.getfield(a, 'value'))) * MIX
          a = nd.getnext(a)
        end
        attrs[attr] = seen
      end
      h = (h ~ seen) * MIX
    end
    if id == ID_GLYPH then
      local char, font = nd.is_glyph(n)
      local xo, yo = nd.getoffsets(n)
      h = (((((h ~ char) * MIX) ~ font) * MIX) ~ (xo * 4294967296 + yo)) * MIX
      h = (h ~ nd.getexpansion(n)) * MIX
    elseif id == ID_GLUE then
      local w, st, sh, sto, sho = nd.getglue(n)
      h = (((((h ~ w) * MIX) ~ st) * MIX) ~ sh) * MIX
      h = (h ~ (sto * 16 + sho)) * MIX
      local leader = nd.getleader(n)
      if leader then h = mix_list(h, leader, attrs) end
    elseif id == ID_KERN then
      h = (h ~ nd.getkern(n)) * MIX
    elseif id == ID_PENALTY then
      h = (h ~ nd.getpenalty(n)) * MIX
    elseif id == ID_HLIST or id == ID_VLIST then
      local w, ht, dp = nd.getwhd(n)
      h = (((((h ~ w) * MIX) ~ ht) * MIX) ~ dp) * MIX
      h = (h ~ nd.getshift(n)) * MIX
      h = mix_number(h, nd.getfield(n, 'glue_set'))
      h = (h ~ (nd.getfield(n, 'glue_order') * 16 + nd.getfield(n, 'glue_sign'))) * MIX
      h = mix_list((h ~ 3) * MIX, nd.getlist(n), attrs)
      h = (h ~ 5) * MIX
    elseif id == ID_RULE then
      local w, ht, dp = nd.getwhd(n)
      h = (((((h ~ w) * MIX) ~ ht) * MIX) ~ dp) * MIX
    else
      h = mix_other(h, n, id, sub, attrs)
    end
  end
  return h
end

local function note(name, value)
  if debug_rows then debug_rows[#debug_rows + 1] = name .. '=' .. tostring(value) end
end

-- TeX's internal parameters (\hsize, \everypar, \parshape, \pagetotal,
-- \inputlineno, \currentgrouplevel ...), by the command each name stands
-- for, found once. Of the read-only quantities only those that take no
-- argument are asked for: \numexpr, \fontcharwd and their kind would read
-- the document's own tokens as theirs.
local READ_AS = {
  assign_int = tex.get, assign_dimen = tex.get, assign_dir = tex.get, set_page_int = tex.get,
  set_page_dimen = tex.get, set_aux = tex.get, set_prev_graf = tex.get,
  assign_glue = tex.getglue, assign_mu_glue = tex.getmuglue, assign_toks = tex.gettoks,
}
local READ_ALONE = {
  parshape = true, lastpenalty = true, lastkern = true, lastskip = true, lastnodetype = true,
  inputlineno = true, badness = true, currentgrouplevel = true, currentgrouptype = true,
  currentiflevel = true, currentiftype = true, currentifbranch = true,
}
local readable = nil
local function parameters()
  if readable then return readable end
  readable = {}
  local names = tex.primitives()
  table.sort(names)
  for _, name in ipairs(names) do
    local ok, tok = pcall(token.create, name)
    local read = ok and tok and (READ_AS[tok.cmdname] or (READ_ALONE[name] and tex.get))
    if read then
      local fine, v = pcall(read, name)
      local kind = type(v)
      if fine and (kind == 'number' or kind == 'string' or kind == 'table' or kind == 'boolean') then
        readable[#readable + 1] = { name, read }
      end
    end
  end
  return readable
end

local function mix_value(h, v)
  local kind = type(v)
  if kind == 'number' then return mix_number(h, v) end
  if kind == 'string' then return mix_string(h, v) end
  if kind == 'boolean' then return (h ~ (v and 1 or 2)) * MIX end
  if kind == 'table' then return mix_string(h, table.concat(flat(v, {}), ' ')) end
  return (h ~ 11) * MIX
end

local LISTS = { 'contrib_head', 'hold_head', 'page_discards_head', 'split_discards_head' }
local MARKS = { 'top', 'first', 'bot', 'splitfirst', 'splitbot' }

local function register_top(counter)
  local n = tex.getcount(counter)
  return n < 255 and 255 or n
end

local SHIPOUT_BOX = nil
local function shipout_box()
  if SHIPOUT_BOX == nil then
    local ok, tok = pcall(token.create, 'ShipoutBox')
    SHIPOUT_BOX = ok and tok and tok.index or -1
  end
  return SHIPOUT_BOX
end

function tdom_ship_state()
  local h = 1469598103934665603
  local attrs = {}
  local before = h
  local function part(name)
    if debug_rows then note('-- ' .. name, '') end
    before = h
  end
  for i = 0, register_top(10) do
    local v = tex.getcount(i)
    h = (h ~ v) * MIX
    if debug_rows then note('count' .. i, v) end
  end
  part('counts')
  for i = 0, register_top(11) do
    local v = tex.getdimen(i)
    h = (h ~ v) * MIX
    if debug_rows then note('dimen' .. i, v) end
  end
  part('dimens')
  for i = 0, register_top(12) do
    local w, st, sh, sto, sho = tex.getglue(i)
    h = (((((h ~ w) * MIX) ~ st) * MIX) ~ sh) * MIX
    h = (h ~ (sto * 16 + sho)) * MIX
    if debug_rows then note('skip' .. i, w .. '+' .. st .. '-' .. sh) end
  end
  for i = 0, register_top(13) do
    local w, st, sh, sto, sho = tex.getmuglue(i)
    h = (((((h ~ w) * MIX) ~ st) * MIX) ~ sh) * MIX
    h = (h ~ (sto * 16 + sho)) * MIX
  end
  part('skips')
  for i = 0, register_top(15) do
    local v = tex.gettoks(i)
    if v ~= '' then
      h = mix_string((h ~ i) * MIX, v)
      if debug_rows then note('toks' .. i, v) end
    end
  end
  part('toks')
  -- (the page just shipped still lies in \ShipoutBox, which the next page
  -- replaces: what it shows is page_content's to tell)
  local shipped = shipout_box()
  for i = 0, register_top(14) do
    local box = i ~= shipped and nd.getbox(i)
    if box then
      local own = mix_list(i, box, attrs)
      h = (h ~ own) * MIX
      if debug_rows then note('box' .. i, string.format('%016x', own)) end
    end
  end
  part('boxes')
  local ok, attribute_top = pcall(function() return tex.count['e@alloc@attribute@count'] end)
  for i = 0, (ok and attribute_top or 255) do
    local v = tex.getattribute(i)
    h = (h ~ v) * MIX
    if debug_rows then note('attribute' .. i, v) end
  end
  part('attributes')
  for _, name in ipairs(LISTS) do
    local head = tex.lists[name]
    if head then h = mix_list((h ~ 13) * MIX, nd.todirect(head), attrs) end
    part('list ' .. name)
  end
  for level = 0, tex.nest.ptr do
    local nest = tex.nest[level]
    h = mix_number(mix_number(mix_number(h, nest.mode), nest.prevdepth or 0), nest.prevgraf or 0)
    if level > 0 and nest.head then h = mix_list(h, nd.getnext(nd.todirect(nest.head)), attrs) end
    part('nest' .. level)
  end
  for class = 0, status.largest_used_mark do
    for _, which in ipairs(MARKS) do
      local v = tex.getmark(which, class)
      if v and v ~= '' then
        h = mix_string((h ~ class) * MIX, v)
        if debug_rows then note('mark ' .. which .. class, v) end
      end
    end
  end
  part('marks')
  for _, parameter in ipairs(parameters()) do
    local a, b, c, d, e = parameter[2](parameter[1])
    h = mix_value(h, a)
    if b ~= nil then h = mix_value(mix_value(mix_value(mix_value(h, b), c), d), e) end
    if debug_rows then
      note('param ' .. parameter[1], type(a) == 'table' and table.concat(flat(a, {}), ' ') or
        (tostring(a) .. (b ~= nil and ('+' .. tostring(b) .. '-' .. tostring(c)) or '')))
    end
  end
  part('parameters')
  h = (h ~ status.input_ptr) * MIX
  h = (h ~ status.linenumber) * MIX
  h = (h ~ status.cs_count) * MIX
  h = (h ~ status.font_ptr) * MIX
  -- (the nodes in use, but for those of the page just shipped: a copy of it
  -- takes as many again)
  local nodes = status.var_used
  local page = shipped >= 0 and nd.getbox(shipped)
  if page then
    local copy = nd.copy_list(page)
    nodes = nodes - (status.var_used - nodes)
    nd.flush_list(copy)
  end
  h = (h ~ nodes) * MIX
  if debug_rows then
    note('input_ptr', status.input_ptr)
    note('linenumber', status.linenumber)
    note('cs_count', status.cs_count)
    note('font_ptr', status.font_ptr)
    note('dyn_used', status.dyn_used)
    note('var_used', nodes)
    note('node_mem', status.node_mem_usage)
  end
  -- (the tokens held in memory are reported beside the state: what macros
  -- and token lists hold is not read, only how much of it there is)
  return string.format('%016x', h), tostring(status.dyn_used)
end

local function page_content()
  local box = nd.getbox(shipout_box())
  if not box then return '0' end
  return string.format('%016x', mix_list(1469598103934665603, box, false))
end

local function debug_state(page)
  if not STATE_DEBUG then return end
  debug_rows = {}
  local clock = os.clock()
  local state = tdom_ship_state()
  lfs.mkdir(WORKDIR .. '/state')
  local out = io.open(WORKDIR .. '/state/g' .. GEN .. '-p' .. page .. '.txt', 'w')
  if out then
    out:write('state=' .. state .. '\ncontent=' .. page_content() .. '\nms=' .. (os.clock() - clock) * 1000 .. '\n')
    out:write(table.concat(debug_rows, '\n'), '\n')
    out:close()
  end
  debug_rows = nil
end

-- ---------------------------------------------------------------- shipout

-- Inside shipout/before. ALL bookkeeping lives here: \DiscardShipoutBox
-- cancels shipout/after entirely, and \end inside the output routine is
-- illegal — so the pager must not try to stop here either. Design:
--   parent: set the discard flag GLOBALLY, fork the pager (which flips its
--     own copy back to 0 and really ships), fork the resume checkpoint
--     (inherits discard=1: on RESUME it re-discards its stale box copy and
--     feeds the NEW tail), report SSHIP, then discard.
--   pager: ships exactly once; 'pagerdone' afterwards — further shipouts
--     discard, and the next feeder step (main loop, OUTSIDE the routine)
--     ends the run legally so luatex finalizes the single-page PDF.
function tdom_ship_before()
  if PRIVATE_PDF then
    -- The replay root's complete, normally finalized PDF is now the only
    -- publishable artifact. Per-page pager forks used to typeset one extra
    -- page each (quadratic work on long documents) and are unnecessary once
    -- tail fragments are no longer exposed. The real root ships normally;
    -- shipout/after alone snapshots the reusable TeX/PDF frontier.
    -- (the process that ends a replay early ships nothing of its own: what
    -- \end flushes on its way out belongs to the pages after the join)
    tex.setcount('global', 'TDOMdiscard', (ROLE == 'joiner' or ROLE == 'cut') and 1 or 0)
    return
  end
  if ROLE == 'pager' then
    ROLE = 'pagerdone' -- this ship is mine; the next one is not
    return
  end
  if ROLE == 'pagerdone' then
    tex.setcount('global', 'TDOMdiscard', 1)
    return
  end
  tex.setcount('global', 'TDOMdiscard', 1)
  local page = PAGE + 1
  local dir = WORKDIR .. '/ship-g' .. GEN .. '-p' .. page
  lfs.mkdir(dir)
  make_include_dirs(dir)
  -- \enddocument re-inputs \jobname.aux: the pager that ships the FINAL
  -- page (\enddocument's \clearpage) needs one in ITS cwd or it aborts
  -- before finalizing the page PDF
  local aux = io.open(dir .. '/driver-ship.aux', 'w')
  if aux then aux:write('\\relax\n') aux:close() end
  local mygen = GEN
  local prepared_input = prepare_private_input()
  local pid = fk.fork()
  if pid == 0 then
    adopt_private_input(prepared_input)
    ROLE = 'pager'
    lfs.chdir(dir)
    pcall(function() conn:close() end) -- drop the INHERITED parent fd:
    -- otherwise the parent's socket never closes while children live
    -- HELLO carries the generation; page completion is detected by the
    -- ORCHESTRATOR when this process exits (socket close) — finish_pdffile
    -- fires before the file is fully flushed, so a message from inside the
    -- run can race the conversion reading a truncated PDF
    conn = assert(sock.connect('127.0.0.1', PORT))
    conn:setoption('tcp-nodelay', true)
    send('SHELLO pager ' .. page .. ' ' .. fk.getpid() .. ' ' .. mygen .. '\n')
    tex.setcount('global', 'TDOMdiscard', 0) -- this child ships for real
    return
  end
  release_private_input(prepared_input)
  PAGE = page
  send('SSHIP ' .. PAGE .. ' ' .. NLINE .. ' ' .. GEN .. '\n')
  -- resume checkpoint: full state at page PAGE's boundary (its box copy is
  -- discarded on resume exactly like the parent discards it now)
  local cpid = fk.fork()
  if cpid == 0 then
    ROLE = 'ckpt'
    pcall(function() conn:close() end) -- drop the inherited parent fd
    connect('ckpt', PAGE)
    wait_as_checkpoint()
    return
  end
end

-- Inside shipout/after: fires only for REAL shipouts (the pager's page).
function tdom_ship_after()
  if not PRIVATE_PDF or ROLE ~= 'root' then return end
  PAGE = PAGE + 1
  debug_state(PAGE)
  local state, held = tdom_ship_state()
  local content = page_content()
  send('SSHIP ' .. PAGE .. ' ' .. NLINE .. ' ' .. GEN .. ' ' .. state .. ' ' .. content .. ' ' .. held .. '\n')
  if EOF then return end
  -- The edit lies behind (every unit that differs has been read to its end)
  -- and this boundary is in the state the displayed run had here: from here
  -- on the two runs are expected to ship the same pages. The feeder acts on
  -- it between units (tdom_ship_feed).
  -- What macros hold is not part of that state, only how many tokens they
  -- hold together. With as many as the displayed run held, the boundary
  -- counts as met. With a different number (the text of an edited table
  -- cell or heading that a package keeps until its next one) it counts once
  -- the edit has shown on a page of this replay and the page just shipped
  -- came out as the one on display: what the edit changed is behind. An
  -- edit that shows nowhere (a definition) has its whole effect ahead and
  -- is read on to the end.
  local there = JOIN_REF and JOIN_AT == 0 and JOIN_REF[PAGE]
  if there then
    local same_page = there.content == content
    if NLINE > REPLAY_CHANGED and there.units == NLINE and there.state == state and
        (there.held == held or (JOIN_SHOWN and same_page)) then
      JOIN_AT = PAGE
    end
    if not same_page then JOIN_SHOWN = true end
  end
  -- The edit lies behind and this boundary is not the displayed run's: the
  -- pages have gone their own way, and where they are that run's again, if
  -- anywhere, is not known. One page after the first such boundary (the
  -- next page often is that run's again, and the replay ends there), and
  -- after the page the reader is on, the pages so far are made a PDF of
  -- their own (tdom_ship_feed: fork_cut) and this process reads on.
  if CUT_FROM > 0 and not CUT_DONE and CUT_AT == 0 and JOIN_AT == 0 and NLINE > REPLAY_CHANGED then
    if CUT_BEHIND == 0 then CUT_BEHIND = PAGE end
    if PAGE > CUT_BEHIND and PAGE >= CUT_FROM then CUT_AT = PAGE end
  end
  -- Besides the sampled boundaries the orchestrator names one: the last
  -- page that ends before the edit, where the next keystroke there resumes.
  local sampled = REPLAY_STRIDE ~= 0 and (PAGE - REPLAY_FROM) % REPLAY_STRIDE == 0
  if not sampled and PAGE ~= REPLAY_TARGET then return end
  local checkpoint_page = PAGE
  local checkpoint_gen = GEN
  local checkpoint_dir = WORKDIR .. '/ship-g' .. checkpoint_gen .. '-ck' .. checkpoint_page
  local checkpoint_branch = prepare_branch(checkpoint_dir)
  local prepared_input = prepare_private_input()
  local cpid = fk.fork()
  if cpid == 0 then
    adopt_private_input(prepared_input)
    ROLE = 'ckpt'
    pcall(function() conn:close() end)
    adopt_branch(checkpoint_dir, checkpoint_branch)
    connect('ckpt', checkpoint_page)
    wait_as_checkpoint()
    return
  end
  release_private_input(prepared_input)
end

-- ---------------------------------------------------------------- feeder

-- Requests body UNITS from the orchestrator one at a time. A unit is a
-- \par-complete byte slice of the original source: environments never
-- straddle a loop iteration. The bytes are written to a generation-private
-- input file and read by TeX's normal file scanner. This is important for
-- process_input_buffer callbacks (notably LuaTeX-ja); tex.print(body) is not
-- production-equivalent even when its visible characters are identical.
-- Protocol: SNEED <fromUnit> → SLINE <len>\n<bytes> | SEOF | DIE
local function next_unit()
  if EOF then return nil end
  send('SNEED ' .. (NLINE + 1) .. ((PRIVATE_PDF and ROLE == 'root') and (' ' .. counters_state()) or '') .. '\n')
  while true do
    local line = conn:receive('*l')
    if not line then fk._exit(0) end
    local cmd, a, terminal = line:match('^(%S+)%s*(%S*)%s*(%S*)')
    if cmd == 'SLINE' then
      EOF = terminal == 'END'
      local len = tonumber(a) or 0
      return len > 0 and conn:receive(len) or ''
    elseif cmd == 'SEOF' then
      EOF = true
      return nil
    elseif cmd == 'DIE' then
      fk._exit(0)
    end
  end
end

-- A unit is read from a file named after its place and its text: the same
-- file for every run that reads that text there. LaTeX remembers the names
-- of the files it has read, and a name one character longer would be all
-- that tells apart two runs standing in the same state (tdom_ship_state
-- counts the tokens in use); a file per run and unit also grew without
-- bound over a session.
local FEED_DIR_MADE = false
local function feed_path(unit, text)
  if not PRIVATE_PDF then return BRANCHDIR .. '/feed-u' .. unit .. '.tex' end
  local dir = WORKDIR .. '/feed'
  if not FEED_DIR_MADE then
    lfs.mkdir(dir)
    FEED_DIR_MADE = true
  end
  return dir .. '/u' .. unit .. '-' .. md5.sumhexa(text) .. '.tex'
end

-- The replay stood in the displayed run's state at JOIN_AT. A child ends
-- the job here, between two units, where \end is an ordinary command: its
-- PDF holds every page shipped so far, finished the usual way, and is what
-- the viewer is shown at once. This process waits until it is told to read
-- on to the end of the document (SGO: typing has paused, or the child's
-- PDF was not shown); what it finds there is compared with what was shown.
local function fork_joiner()
  local dir = WORKDIR .. '/ship-g' .. GEN .. '-join' .. PAGE
  local branch = prepare_branch(dir)
  local prepared_input = prepare_private_input()
  send('SJOIN ' .. PAGE .. '\n')
  local pid = fk.fork()
  if pid == 0 then
    adopt_private_input(prepared_input)
    adopt_branch(dir, branch)
    ROLE = 'joiner'
    pcall(function() conn:close() end)
    connect('joiner', PAGE)
    return true
  end
  release_private_input(prepared_input)
  fk.set_interactive(0)
  while true do
    local line = conn:receive('*l')
    if not line then fk._exit(0) end
    local cmd = line:match('^(%S+)')
    if cmd == 'SGO' then break end
    if cmd == 'DIE' then fk._exit(0) end
  end
  return false
end

-- The replay has not come to stand where the displayed run stood, and the
-- pages the reader is on are shipped. A child ends the job here as the one
-- of a join does, and its PDF holds those pages; this process does not wait
-- for it. Whether the pages may be shown is the orchestrator's to say
-- (ShippingChain #settleCut): it is told the unit and the counters here.
local function fork_cut()
  local dir = WORKDIR .. '/ship-g' .. GEN .. '-cut' .. PAGE
  local branch = prepare_branch(dir)
  local prepared_input = prepare_private_input()
  send('SCUT ' .. PAGE .. ' ' .. NLINE .. ' ' .. counters_state() .. '\n')
  local pid = fk.fork()
  if pid == 0 then
    adopt_private_input(prepared_input)
    adopt_branch(dir, branch)
    ROLE = 'cut'
    pcall(function() conn:close() end)
    connect('cut', PAGE)
    return true
  end
  release_private_input(prepared_input)
  return false
end

-- One step of the feeder. Called from the TeX-side tail loop
-- (\TDOMshiploop) so each printed unit is a single input level that opens
-- and CLOSES before the next step — a Lua-side recursion would stack input
-- levels and hit "text input levels=15".
-- A PDF that is shown ends with the dictionaries pgf writes at the end of a
-- document, opacities and patterns, as \end{document} would (util/tex.js
-- END_RUN_TEX).
local END_RUN = '\\ifcsname pgfutil@everybye\\endcsname\\the\\csname pgfutil@everybye\\endcsname\\fi\\csname @@end\\endcsname'
local PDFCHECKED = false
function tdom_ship_feed()
  if not PDFCHECKED then
    PDFCHECKED = true
    -- hyperref-class documents write PDF objects during \begin{document}:
    -- the ROOT's pdf is then already open, every pager inherits the shared
    -- fd and the per-page lazy-open scheme cannot work. Report and stop —
    -- the cold canonical owns these documents (same as before phase 1).
    if not PRIVATE_PDF and lfs.attributes(WORKDIR .. '/driver-ship.pdf') then
      send('SPDFROOT\n')
      tex.print('\\csname @@end\\endcsname')
      return
    end
  end
  if ROLE == 'pagerdone' then
    -- main loop, outside any output routine: end the run so luatex
    -- finalizes this pager's single-page PDF (finish_pdffile → SPAGED)
    tex.print(END_RUN)
    return
  end
  if ROLE == 'joiner' or ROLE == 'cut' then
    tex.print(END_RUN)
    return
  end
  ensure_root_checkpoint()
  if JOIN_REF and JOIN_AT > 0 then
    JOIN_REF = nil
    if not EOF and fork_joiner() then
      tex.setcount('global', 'TDOMdiscard', 1)
      tex.print(END_RUN)
      return
    end
  end
  if CUT_AT > 0 and not CUT_DONE then
    CUT_DONE = true
    if not EOF and JOIN_AT == 0 and fork_cut() then
      tex.setcount('global', 'TDOMdiscard', 1)
      tex.print(END_RUN)
      return
    end
  end
  local u = next_unit()
  if u == nil then
    send('SEND ' .. PAGE .. ' ' .. NLINE .. '\n')
    tex.print('\\csname @@end\\endcsname')
    return
  end
  NLINE = NLINE + 1
  -- Pager branches can legally finish the current unit and ask for more
  -- source before their next shipout is discarded. Never let two forked
  -- processes truncate/rewrite the same feed file while another TeX scanner
  -- still has it open: generation+unit alone is not process-unique.
  ACTIVE_FEED = feed_path(NLINE, u)
  if not PRIVATE_PDF then
    local feed = assert(io.open(ACTIVE_FEED, 'wb'))
    feed:write(u)
    feed:close()
  elseif lfs.attributes(ACTIVE_FEED, 'size') ~= #u then
    -- (complete under its name or not there at all: another run may be
    -- reading the same text at this moment)
    local partial = ACTIVE_FEED .. '.' .. fk.getpid()
    local feed = assert(io.open(partial, 'wb'))
    feed:write(u)
    feed:close()
    assert(os.rename(partial, ACTIVE_FEED))
  end
  -- Only this small wrapper is injected. The user's source itself passes
  -- through the ordinary TeX input stack, current catcodes and callbacks.
  -- kpathsea retains the process's original working-directory state across
  -- fork/chdir. A relative `feed-uN.tex` can therefore resolve to the stale
  -- generation-0 file even though this branch just wrote a new one. Pin the
  -- exact generation-private source path into TeX's ordinary input scanner.
  -- The name goes to TeX as tokens, each character one of category 12
  -- ("other"), the space too: TeX's reader never sees it, so a `%`, a `#`,
  -- a `~` or a brace in the user's directory means nothing, and two spaces
  -- in a row stay two (catcode table -2 still reads the text and skips the
  -- second). A name that is not UTF-8 has no characters to give and goes as
  -- text.
  tex.sprint('\\input{')
  local tokens = {}
  local ok = utf8.len(ACTIVE_FEED) and pcall(function()
    for _, c in utf8.codes(ACTIVE_FEED) do tokens[#tokens + 1] = token.create(c, 12) end
  end)
  if ok then
    for i = 1, #tokens do tex.sprint(tokens[i]) end
  else
    tex.sprint(-2, ACTIVE_FEED)
  end
  tex.sprint('}')
end
