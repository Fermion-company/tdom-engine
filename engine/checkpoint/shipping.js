// ShippingChain — the incremental canonical (docs: goal "invisible
// canonical", phase 1). A second resident lualatex runs the document with
// the REAL output routine; the body is fed line-by-line over a socket. At
// every \shipout a pager child writes THAT page as a single-page PDF (real
// LuaLaTeX pixels) and a checkpoint child freezes the state right after the
// page, together with the consumed-line cursor. An edit whose first changed
// line lies beyond a checkpoint's cursor resumes from it: only the pages
// after the edit are re-shipped — the authority becomes a wave that follows
// the edit instead of a whole-document recompile.
//
// This class is display-agnostic: it reports shipped pages and captured
// labels; the engine decides when a resume is valid and when to fall back
// to the cold CanonicalRenderer (backward effects: a changed label value
// consumed by EARLIER pages).

import os from 'node:os';
import net from 'node:net';
import { spawn, execFile, daemonListenArgs, daemonEndpointLua, releasedByProcesses } from '../proc.js';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import {
  mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, statSync, renameSync, utimesSync, realpathSync,
  promises as fsPromises,
} from '../fs.js';
import path from 'node:path';
import { withProjectInputs, originalSearchInput } from '../project-inputs.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { segmentBody, documentBounds } from '../segmenter.js';
import { IMAKEIDX_READ_ONLY, labelCaptureShim, luaLiteral } from './tex-templates.js';
import { documentBodyRange } from './subfile.js';
import { shipCatchupMs } from './ship-pacing.js';
import { classifyStructuralAliases } from './structural-aliases.js';
import {
  auxWithIncluded, includedAuxFiles, labelPageParts, pageNumberOutputsChange, pageWatchCandidates, paginationAuxChange,
} from './shipping-seeds.js';
import { ensureShim } from './forkshim.js';
import { distinctCheckpointPeerCount } from './checkpoint-retirement.js';
import { readSyncTeXSourcePage, sourceBoxesOnPage } from './pdf-source-boxes.js';
import { pdfPageSvgArgs } from './util/svg.js';
import { PdfReader } from './pdf-reader.js';

const execFileP = promisify(execFile);
const DIR = path.dirname(fileURLToPath(import.meta.url));
// Converged canonical files the chain reads under its own jobname. The index
// (.ind, made by canonical's makeindex) keeps \printindex pages identical to
// canonical; without it the baseline would end short of the index.
const SHIP_SEED_EXTENSIONS = ['aux', 'toc', 'lof', 'lot', 'out', 'ind'];
const SHIP_BOOT_FILE = 'tdom-ship-boot.lua';
// (the time given to the files the baseline run starts from: one it opens for writing gets another)
const SEED_TIME = new Date(Date.UTC(2000, 0, 1));
// Replays that only leave a process for the reader's page are numbered apart
// from the generations of the source.
const PLANT_GEN_BASE = 1_000_000;
const PLAIN_EDIT_UNSAFE = /[\\{}$%&#^_\r\n]/;
const DOCUMENT_EFFECT_UNSAFE = /\\(?:catcode|every(?:par|job|cr|math|display)|output|directlua|latelua|newwrite|openout|write|immediate|special|pdfextension|shipout)\b/;
const INPUT_IDENTITY_UNSAFE = /\\(?:jobname|inputlineno|everyeof|endinput|CurrentFile|currfilename)\b/;
// \today is intentionally allowed: in ordinary LaTeX it expands from the
// date registers already frozen in the checkpoint and a tail replay never
// reevaluates a shipped prefix. Direct clock/register observation remains
// outside the certified profile.
const NONDETERMINISM_UNSAFE = /\\(?:time|day|month|year|pdfelapsedtime|pdfrandomseed|uniformdeviate|openin|read|ifeof|filemoddate|filesize|mdfivesum|ShellEscape)\b|\\input\s*\|/;
const VERBATIM_ENV = /\\(begin|end)\{(verbatim\*?|lstlisting|minted|alltt|filecontents\*?|[BLV]erbatim\*?)\}/g;

const replayProfileSafe = (source) => !DOCUMENT_EFFECT_UNSAFE.test(source) &&
  !INPUT_IDENTITY_UNSAFE.test(source) && !NONDETERMINISM_UNSAFE.test(source);

function literalAt(source, offset) {
  let depth = 0;
  VERBATIM_ENV.lastIndex = 0;
  for (let match; (match = VERBATIM_ENV.exec(source)) && match.index < offset;) {
    depth += match[1] === 'begin' ? 1 : -1;
    if (depth < 0) depth = 0;
  }
  if (depth > 0) return true;

  // Inline \verb changes catcode/scanning rules up to its delimiter.  Only
  // the current physical line can contain the payload.
  const lineStart = source.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
  const prefix = source.slice(lineStart, offset);
  const opener = /\\verb\*?([^A-Za-z\s])/g;
  let match;
  let last = null;
  while ((match = opener.exec(prefix))) last = match;
  if (!last) return false;
  const delimiter = last[1];
  const payloadStart = last.index + last[0].length;
  return !prefix.slice(payloadStart).includes(delimiter);
}

/** How many characters two texts share at their start (`fromEnd`: at their
 * end), at most `limit`. Halves are compared as strings, not character by
 * character: at every key the source of a book is compared with itself. */
export function sharedLength(a, b, limit = Math.min(a.length, b.length), fromEnd = false) {
  const same = fromEnd
    ? (from, to) => a.slice(a.length - to, a.length - from) === b.slice(b.length - to, b.length - from)
    : (from, to) => a.slice(from, to) === b.slice(from, to);
  let shared = 0; // the first `shared` characters are the same
  let end = limit;
  while (shared < end) {
    const middle = shared + Math.ceil((end - shared) / 2);
    if (same(shared, middle)) shared = middle;
    else end = middle - 1;
  }
  return shared;
}

function plainReplayEdit(before, after) {
  const start = sharedLength(before, after);
  const tail = sharedLength(before, after, Math.min(before.length, after.length) - start, true);
  const oldEnd = before.length - tail;
  const newEnd = after.length - tail;
  const removed = before.slice(start, oldEnd);
  const inserted = after.slice(start, newEnd);
  if (PLAIN_EDIT_UNSAFE.test(removed) || PLAIN_EDIT_UNSAFE.test(inserted) ||
      literalAt(before, start) ||
      !replayProfileSafe(before)) return false;

  // Conservative lexical state at the changed byte.  Group depth alone is
  // NOT an admission boundary: a checkpoint preceding the complete source
  // unit re-reads the opening brace, scans the argument again, and closes it
  // before the next unit.  resume() proves that whole-unit replay below.
  // Math is no exception: the replay re-reads the whole unit from a
  // checkpoint before it, so a letter typed inside \[...\] or $...$ is as
  // exact as one typed in prose. Environment math (equation, align) was
  // never tracked here and always replayed; display/inline math went to a
  // full reboot on every keystroke (tex64-internal #64, 04 textbook). The
  // delimiters themselves stay out through PLAIN_EDIT_UNSAFE.
  // Comments and a control-word splice remain unsafe because the changed
  // bytes are not ordinary visible character tokens.
  // (a comment ends with its line, and what a backslash at the end of the
  // line before escapes is that line's end: the state at the changed byte
  // is that of its own line)
  let comment = false;
  for (let index = before.lastIndexOf('\n', start - 1) + 1; index < start; index++) {
    const char = before[index];
    if (comment) {
      if (char === '\n') comment = false;
      continue;
    }
    if (char === '%') { comment = true; continue; }
    if (char === '\\') {
      index++;
      continue;
    }
  }
  return !comment &&
    !/\\[A-Za-z@]*$/.test(before.slice(0, start));
}

/**
 * A braced edit is replayable only when the unit partition itself proves an
 * input cut: exactly one already-balanced source unit changes and every byte
 * around it retains the same unit identity.  The selected page checkpoint is
 * checked separately to be strictly before this unit.  This is command-name
 * agnostic — caption, footnote and TikZ node text get no special privilege.
 */
function singleReplayUnit(oldUnits, newUnits) {
  if (oldUnits.length !== newUnits.length) return null;
  let changed = -1;
  for (let index = 0; index < oldUnits.length; index++) {
    if (oldUnits[index] === newUnits[index]) continue;
    if (changed !== -1) return null;
    changed = index;
  }
  return changed;
}

class Peer {
  constructor(socket) {
    socket.setNoDelay(true);
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.role = null;
    this.idx = 0;
    this.pid = 0;
    this.alive = true;
    socket.on('close', () => (this.alive = false));
    socket.on('error', () => (this.alive = false));
  }
  send(s) {
    if (this.alive) this.socket.write(s);
  }
}

// \include writes <file>.aux relative to the working directory of whichever
// process reaches it: the root, a replay branch or a page child. Each of
// them needs the include's directories, or TeX stops with "I can't write on
// file `chapters/ch1.aux'" and the chain never boots (tex64-internal #62).
export function includeDirectories(source) {
  const dirs = new Set();
  for (const match of String(source ?? '').matchAll(/\\include\s*\{([^{}]+)\}/g)) {
    const dir = path.posix.dirname(match[1].trim());
    if (dir === '.' || path.posix.isAbsolute(dir) || dir.split('/').includes('..')) continue;
    dirs.add(dir);
  }
  return [...dirs];
}

// Each unit is its own input file, and TeX cannot scan a macro argument
// across the end of one ("File ended while scanning use of \@topnewpage").
// The segmenter keeps braces balanced but may cut inside a bracket argument
// that spans lines, such as `\twocolumn[` \maketitle ... `]`. Join units
// until every bracket argument a control word opened is closed again. A
// bracket that stays open that long is literal text (verbatim), not an
// argument, and must not fold the rest of the body into one unit.
// (a saved TikZ position, as pgf writes it to the .aux)
const AUX_MARK = /^\\pgfsyspdfmark \{([^{}\s]+)\}\{-?\d+\}\{-?\d+\}$/;
const CONTENTS_FILES = new Set(['toc', 'lof', 'lot']);
// Lines of an .aux that say nothing of where a page ends or what a counter
// holds: what they define is the same wherever the pages after them end.
const AUX_INERT = /^(?:|\\relax ?|\\gdef \\@abspage@last\{\d+\}|\\(?:citation|bibstyle|bibdata|bibcite|providecommand|HyPL@Entry|ttl@finishall|babel@aux|select@language)(?![A-Za-z@]).*)\r?$/;

/**
 * The contents file a line of an .aux is an entry for: `toc` for
 * \@writefile{toc}{...} when that one command is the whole line, else null.
 */
export function contentsEntryFile(line) {
  const head = /^\\@writefile\{([A-Za-z0-9]+)\}\{/.exec(line);
  if (!head) return null;
  let depth = 1;
  for (let at = head[0].length; at < line.length; at++) {
    const ch = line[at];
    if (ch === '\\') at++;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return at === line.length - 1 ? head[1] : null;
  }
  return null;
}

const MAX_JOINED_UNITS = 32;

/** `known`/`seen`: what the call before found for a text, and what this one
 * finds (a key changes one unit of a book; the others are not read again). */
export function joinOpenBracketArguments(units, known = null, seen = null) {
  const joined = [];
  let pending = '';
  let count = 0;
  const open = (text) => {
    let inside = known?.get(text);
    if (inside === undefined) inside = endsInsideBracketArgument(text);
    seen?.set(text, inside);
    return inside;
  };
  for (const unit of units) {
    pending += unit;
    count++;
    if (count < MAX_JOINED_UNITS && open(pending)) continue;
    joined.push(pending);
    pending = '';
    count = 0;
  }
  if (pending) joined.push(pending);
  return joined;
}

function endsInsideBracketArgument(text) {
  const open = []; // brace depth at which each bracket argument opened
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '%') {
      const newline = text.indexOf('\n', i);
      if (newline < 0) break;
      i = newline;
    } else if (ch === '\\') {
      const word = /^[A-Za-z@]+/.exec(text.slice(i + 1, i + 65));
      if (!word) { i++; continue; }
      i += word[0].length;
      let next = i + 1;
      while (text[next] === ' ' || text[next] === '\t') next++;
      if (text[next] === '[') { open.push(depth); i = next; }
    } else if (ch === '{') depth++;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ']' && open.length && open.at(-1) === depth) open.pop();
  }
  return open.length > 0;
}

// A reader whose file the text does not name: \openin, a test for a file, an
// \input built with \csname.
const IMPORT_READER = /\\(?:subfileinclude|(?:sub)?(?:import|inputfrom|includefrom))\b/;
const UNRESOLVED_READER = /\\(?:openin|read|InputIfFileExists|IfFileExists)\b|\\csname\s*(?:input|include|subfile)\b/;

/** Whether `text` reads no other file, as far as its own text tells. */
export const readsNoFile = (text) => !UNRESOLVED_READER.test(text) && !/\\(?:input|include|subfile)\b/.test(text);

export class ShippingChain {
  constructor({
    workDir, docDir, sourceDir = docDir, overlayDir = null, checkpointBudget = null, waveCutoffMs = null, pageGeometry = null,
    readerPage = null,
  }) {
    this.workDir = path.resolve(workDir);
    this.sourceDir = sourceDir;
    this.docDir = docDir ? path.resolve(docDir) : this.workDir;
    this.overlayDir = overlayDir ? path.resolve(overlayDir) : null;
    this.inputMirrorDir = path.join(this.workDir, 'input-mirror');
    this.inputState = null;
    this.acceptedSnapshotId = null;
    mkdirSync(this.workDir, { recursive: true });
    this.server = null;
    this.port = 0;
    this.root = null; // ChildProcess of the lualatex root
    this.rootPeer = null; // live feeder peer (root or a resumed checkpoint)
    this.peers = new Set(); // every connected fork, including superseded races
    this.gen = 0;
    this.lines = []; // current body lines (1-based via index+1)
    this.unitsHeld = null; // { source, units, open }: the units of the source last asked for (#unitsOf)
    this.unitsSegmentMemo = null;
    this.source = '';
    this.ships = []; // {page, nline, gen} in ship order for the LIVE lineage
    this.checkpoints = new Map(); // page -> Peer (state after that page)
    this.maxCheckpoints = Math.max(1, Math.floor(Number(process.env.TDOM_MAX_CHECKPOINTS) || 64));
    this.checkpointBudget = checkpointBudget;
    this.dynamicWaveCutoffMs = waveCutoffMs;
    // Documents whose canonical pages differ in size or /Rotate (pdflscape)
    // need each wave page's own displayed box; the viewer otherwise draws
    // it into the resident viewport (tex64-internal #64).
    this.pageGeometry = pageGeometry;
    this.wavePapers = null;
    // TikZ positions this lineage read back (\pgfsys@getposition) and the
    // baseline aux they are compared against (tex64-internal #64).
    this.positionReads = new Set();
    this.baselineAux = null;
    // (its .aux reads others through \@input: the files of \include)
    this.baselineAuxIncluded = true;
    // Labels whose page the boot run watches (by their place in the list it
    // was given), and those whose page something has read (#pageDriftUnread).
    this.pageLabels = [];
    this.pageWatched = new Set();
    this.pageReads = new Set();
    this.crefPagesWatched = false;
    this.labels = new Map(); // key -> {val, page} captured this lineage
    this.pagePdf = new Map(); // page -> pdf path (current generation wins)
    this.pageGen = new Map(); // page -> generation owning pagePdf
    this.svgCache = new Map(); // `${pdf}\n${page}` -> svg
    this.done = false; // current run reached EOF
    this.onShip = null; // callback({page, nline, gen})
    this.onPaged = null; // callback({page, gen, pdf}) — pixels ready
    this.onWave = null; // callback({pages, gen, fromPage, elapsedMs}) — closure-ready set
    this.onRebased = null;
    this.onContentsOverdue = null; // callback({gen, outputs}): page numbers a replay moved are the chain's own now
    this.onLabel = null; // callback({key, val, page})
    this.onDone = null; // callback({pages, gen})
    this.onWaveOutcome = null; // callback({gen, outcome, reason, elapsedMs})
    this.onBaselineOutcome = null; // one-shot callback after terminal gen-0 validation
    this.chainId = randomUUID();
    this.baselineIdentity = null;
    this.baselineOutcomeEmitted = false;
    this.retryState = null; // manager-owned diagnostic state
    this.disposed = false;
    this.closing = null; // close()'s one promise
    this.err = null;
    this.baselinePages = null;
    this.baselineManifest = null;
    this.baselineOpened = null; // names the baseline run opened for writing (null: not known)
    this.#resetContents();
    this.seedTimes = new Map();
    this.rootOutputDir = this.workDir;
    this.waveFromPage = 1;
    this.waveStartedAt = 0;
    this.wavePublishedGen = -1;
    this.waveValidatingGen = -1;
    this.waveDeadlineTimer = null;
    this.wavePrefixPage = 0;
    // Page boundaries of the last certified run, by page, and the first
    // unit edited since: boundaries before it still hold for the source now.
    this.certifiedBoundaries = new Map();
    this.certifiedBefore = Infinity;
    // The last such boundary before the edit being replayed — where the
    // next keystroke at that place resumes ({ page, gen, state }: pending
    // until the replay ships that page where the certified run did, shipped
    // until its process waits, then ready; void when the replay disagreed).
    this.frontier = null;
    this.plant = null; // a replay leaving a process before the reader's page
    this.plantSeq = PLANT_GEN_BASE;
    this.publishedPdf = null; // complete wave-end PDF backing the visible generation
    // What the viewer is shown, page by page: each page's boundary, the
    // state its run stood in there and what the page shows (shipd.lua:
    // tdom_ship_state, page_content). A replay that reaches a boundary past
    // its edit in that state ends there (shipd.lua: fork_joiner): its PDF
    // backs the pages up to the boundary (`prefixLayers`, newest first) and
    // the complete PDF before it the rest, until the replay itself has read
    // on to the end of the document and its own complete PDF replaces both.
    this.displayed = new Map();
    this.displayedChangedLast = 0; // last unit edited since a complete run was shown
    this.displayedPapers = null;
    this.prefixLayers = [];
    this.joiner = null; // the process ending the current replay early
    this.joined = null; // { gen, page, settled } once such a wave was shown
    // A replay a newer key overtook before it had shown anything reads on
    // to where it meets the displayed run, beside the replay of that key
    // (#overtake). What it shows then is the paper of a text typed on
    // since: without it, keys that come faster than a replay takes showed
    // nothing until typing paused (30 keys 80 ms apart on a beamer slide,
    // or in a cell of a three-page table: none of 29 shown while typing).
    this.overtaken = null;
    this.overtakenShown = null; // { gen, pdf, from, upTo }: the pages the last such replay showed
    // A replay whose pages have gone their own way (after its edit they
    // end where the displayed run's did not) reads on to the end of the
    // document before its wave can be shown, and on a long document that
    // is most of what a keystroke waits for (52 pages: the exact picture
    // 2.0-3.2 s after the last key against 0.65 s for a replay that met;
    // 130 pages: 5 s, and the compile's 9-13 s where the number of pages
    // changed). One page after the reader's, a child of it ends the job
    // (shipd.lua: fork_cut). The pages from the edit to there are shown
    // from that PDF, beside what is displayed, where nothing they print
    // can come from the text after them (#settleCut); the replay reads on
    // and its wave, or the compile's pages, take their place.
    this.readerPage = readerPage; // () => the page the reader is on, or null
    this.cut = null; // { gen, page, nline, counters, peer }: the PDF being made
    this.cutShown = null; // { gen, pdf, from, upTo }: the pages the last one showed
    this.onCutWave = null; // callback({pages, gen, fromPage, cutAt, elapsedMs})
    // (unit -> the counters a run stood on after it, shipd.lua
    // counters_state: of the run `displayed` describes, and of the text
    // of now as far as a process has read it)
    this.unitCounters = new Map();
    this.lineCounters = new Map();
    this.totalRead = false; // the document prints the number of pages of the run before
    this.waveFromUnit = 0; // the unit the replay of the generation now was forked in
    this.cutWaves = { asked: 0, made: 0, shown: 0, shownGen: -1, refused: null };
    this.onOvertakenWave = null; // callback({pages, gen, fromPage, metAt, elapsedMs})
    this.displayEpoch = 0; // counts the changes of what `displayed` describes
    // The run a replay that was not shown as the wave of its generation
    // leaves for the next replay to meet (#leaveRun, #standOn): one that
    // was overtaken, or one that reached the end of the document past its
    // deadline. A line more or less in a paragraph moves every page break
    // after it, down to the end of the document or to the next forced
    // break: no replay meets the run displayed before that line any more,
    // and each one read all of those pages before it could show anything,
    // however little the text changed between two of them.
    this.candidate = null; // { epoch, gen, displayed, publishedPdf, prefixLayers, papers, changedAfter }
    this.wavePass = 0;
    this.onSettled = null; // callback({gen, elapsedMs, repainted}) — the replay behind a joined wave reached the end
    this.rejoin = process.env.TDOM_SHIP_REJOIN !== '0';
    // The replay behind a wave shown this way waits until it is told to
    // read on. For a key whose replay was held until typing paused
    // (ship-pacing.js: the viewer paints such keys itself) that is once no
    // key has come for as long as reading on is expected to take (what
    // those pages took in the displayed run), at most the catch-up period:
    // a key meanwhile replaces it unread. For any other key it is at once.
    this.readOnTimer = null;
    this.keyAt = 0; // when the held key the running replay is for was typed
    this.heldKeyAt = 0; // a held key typed since that has not been replayed yet
    this.lastShipAt = 0;
    // What a replay of the next key at the same place is expected to take
    // before its pages are shown: what this one took from the boundary it
    // left a process at (the next one starts there) to its announcement.
    this.shownMs = null;
    this.nextStartsAt = 0;
    this.sweepTimer = null;
    this.sweeping = null; // the removal of stale run directories under way
    this.sweepAgain = false;
    // Replays a waiting process was told to start and that have not said
    // hello yet: that process is still filling their directories.
    this.starting = new Set();
    this.pdfReader = null;
    this.lastRejectReason = null;
    // The generation whose replay the compile was let go beside (-1: none).
    this.overdueGen = -1;
    // Experimental hyperref-compatible lineage: each pager/checkpoint owns
    // a private clone of LuaTeX's already-open PDF descriptor. Kept behind a
    // flag until byte/raster stress tests prove it against cold canonical.
    this.privatePdf = process.env.TDOM_SHIP_PRIVATE_PDF !== '0';
  }

  waveCutoffMs() {
    const configured = Number(process.env.TDOM_SHIP_WAVE_CUTOFF);
    if (Number.isFinite(configured) && configured > 0) return Math.max(1, configured);
    const dynamic = Number(this.dynamicWaveCutoffMs?.());
    return Number.isFinite(dynamic) && dynamic > 0 ? Math.max(1, dynamic) : 700;
  }

  visibleCutoffMs() {
    const configured = Number(process.env.TDOM_SHIP_VISIBLE_CUTOFF);
    if (Number.isFinite(configured) && configured > 0) return Math.max(1, configured);
    // Preserve the legacy one-second presentation contract for explicit
    // stress overrides. Production's adaptive replay budget supplies its
    // own matching presentation window below.
    const configuredWave = Number(process.env.TDOM_SHIP_WAVE_CUTOFF);
    if (Number.isFinite(configuredWave) && configuredWave > 0) return 1000;
    return Math.max(1000, this.waveCutoffMs() + 300);
  }

  /** By when the renderer is to have the pages of a wave up: the time a
   * wave has from its start, or that long from now for the wave of a
   * replay the compile is no longer held back for. */
  #presentBy(startedAt) {
    const now = Date.now();
    return (now - startedAt < this.waveCutoffMs() ? startedAt : now) + this.visibleCutoffMs();
  }

  #reportWaveOutcome(outcome, reason = null, pagination = null, outputs = null) {
    // (what a wave here takes is not known from one that was not shown)
    if (outcome === 'rejected') this.shownMs = null;
    try {
      this.onWaveOutcome?.({
        gen: this.gen,
        outcome,
        reason,
        ...(pagination && { pagination }),
        ...(outputs && { outputs }),
        elapsedMs: Math.max(0, Date.now() - this.waveStartedAt),
      });
    } catch {
      /* diagnostics must not interrupt replay cleanup */
    }
  }

  async #ensureServer() {
    if (this.server) return;
    const server = net.createServer((sock) => this.#accept(sock));
    this.server = server;
    await new Promise((resolve) => server.listen(...daemonListenArgs(), resolve));
    // close() during the listen could not stop a server that was not yet
    // listening (it listens once its address resolves): stop it here
    if (this.disposed) {
      if (this.server === server) this.server = null;
      await new Promise((resolve) => server.close(resolve));
      return;
    }
    this.port = daemonEndpointLua(server);
  }

  #accept(sock) {
    const peer = new Peer(sock);
    this.peers.add(peer);
    sock.on('data', (d) => {
      peer.buf = Buffer.concat([peer.buf, d]);
      this.#drain(peer);
    });
    // the live feeder ending its run through \enddocument closes its socket:
    // that IS completion (superseded feeders are replaced before their DIE)
    sock.on('close', () => {
      this.peers.delete(peer);
      if (this.disposed) return;
      // a pager's EXIT is the completion signal for its page: the PDF is
      // fully flushed exactly when the process is gone (an in-run message
      // races the final xref write)
      if (peer.role === 'pager' && peer.gen === this.gen) {
        const dir = path.join(this.workDir, `ship-g${peer.gen}-p${peer.idx}`);
        const pdf = path.join(dir, 'driver-ship.pdf');
        if (existsSync(pdf)) {
          this.pagePdf.set(peer.idx, pdf);
          this.pageGen.set(peer.idx, peer.gen);
          this.onPaged?.({ page: peer.idx, gen: peer.gen, pdf });
          this.#maybeWaveReady();
        }
      }
      if (peer === this.joiner) {
        this.joiner = null;
        // (not shown: the replay completes the wave the ordinary way, now)
        if (!this.#settleJoiner(peer)) this.#readOn(peer.gen);
      }
      if (peer === this.cut?.peer) {
        const cut = this.cut;
        this.cut = null;
        this.#settleCut(cut);
      }
      if (peer === this.overtaken?.joiner) {
        this.overtaken.joiner = null;
        this.#settleOvertaken(peer);
      } else if (peer === this.overtaken?.root) {
        // (gone without meeting the run it was told of: at the end of the
        // document, or before it)
        this.overtaken.root = null;
        if (this.overtaken.joiner || this.overtaken.settling) { /* ends where that process stands */ }
        else if (peer.sentEnd) this.#settleOvertakenEnd();
        else this.#dropOvertaken();
      }
      if (peer === this.plant?.root) this.#stopPlant();
      if (peer === this.pass?.joiner) {
        this.pass.joiner = null;
        this.#settlePass(peer);
      } else if (peer === this.pass?.root) {
        // (gone without meeting the run on display: at the end of the
        // document when no boundary lies behind the files it read)
        this.pass.root = null;
        if (this.pass.joiner || this.pass.settling) { /* ends where that process stands */ }
        else if (peer.sentEnd) this.#settlePassEnd();
        else this.#failPass();
      }
      if (peer === this.rootPeer && !this.done) {
        if (!peer.sentEnd) {
          this.err = new Error('shipping root exited before document end');
        } else {
          this.done = true;
          this.onDone?.({ pages: peer.reportedPages ?? this.ships.length, gen: this.gen });
          this.#maybeWaveReady();
        }
      }
    });
  }

  #drain(peer) {
    for (;;) {
      const nl = peer.buf.indexOf(0x0a);
      if (nl < 0) return;
      const line = peer.buf.slice(0, nl).toString('utf8');
      const parts = line.split(' ');
      const kind = parts[0];
      // messages with trailing byte payloads
      if (kind === 'SLABEL') {
        const page = Number(parts[1]);
        const kl = Number(parts[2]);
        const vl = Number(parts[3]);
        if (peer.buf.length < nl + 1 + kl + vl) return; // wait for payload
        const key = peer.buf.slice(nl + 1, nl + 1 + kl).toString('utf8');
        const val = peer.buf.slice(nl + 1 + kl, nl + 1 + kl + vl).toString('utf8');
        peer.buf = peer.buf.slice(nl + 1 + kl + vl);
        this.labels.set(key, { val, page });
        this.onLabel?.({ key, val, page });
        continue;
      }
      peer.buf = peer.buf.slice(nl + 1);
      this.#onMessage(peer, parts);
    }
  }

  #onMessage(peer, parts) {
    const kind = parts[0];
    if (kind === 'SHELLO') {
      peer.role = parts[1];
      peer.idx = Number(parts[2]);
      peer.pid = Number(parts[3]);
      peer.gen = parts[4] !== undefined ? Number(parts[4]) : this.gen;
      if (peer.role === 'cut') {
        const cut = this.cut;
        if (cut && cut.gen === peer.gen && cut.page === peer.idx && !cut.peer && peer.gen === this.gen &&
            this.wavePublishedGen !== this.gen) cut.peer = peer;
        else this.#stopPeers([peer]);
        return;
      }
      if (peer.role === 'joiner') {
        if (this.overtaken && peer.gen === this.overtaken.gen && !this.overtaken.joiner) {
          this.overtaken.joiner = peer;
          return;
        }
        if (this.pass && peer.gen === this.pass.gen && !this.pass.joiner) {
          this.pass.joiner = peer;
          return;
        }
        // the replay met the displayed run and this child is ending the
        // job there; the replay itself reads on behind everything else
        if (peer.gen !== this.gen || this.wavePublishedGen === this.gen || this.joiner) {
          peer.send('DIE\n');
          if (peer.pid) {
            try { process.kill(peer.pid, 'SIGKILL'); } catch { /* gone */ }
          }
          return;
        }
        this.joiner = peer;
        const root = this.rootPeer;
        if (root?.alive && Number.isInteger(root.pid) && root.pid > 0) {
          try { os.setPriority(root.pid, 10); } catch { /* exited meanwhile */ }
        }
        return;
      }
      if (peer.role === 'root') {
        this.starting.delete(peer.gen);
        if (this.overtaken && peer.gen === this.overtaken.gen && !this.overtaken.root) {
          this.overtaken.root = peer;
          return;
        }
        // (the pages that read the contents files, set again: #startContentsPass)
        if (this.pass && peer.gen === this.pass.gen) {
          this.pass.root = peer;
          return;
        }
        // (a replay for the reader's page: unchanged source, behind everything)
        if (this.plant && peer.gen === this.plant.gen) {
          this.plant.root = peer;
          if (Number.isInteger(peer.pid) && peer.pid > 0) {
            try { os.setPriority(peer.pid, 10); } catch { /* exited meanwhile */ }
          }
          return;
        }
        // An immutable checkpoint may have cloned generation R1 immediately
        // before R2 superseded it. Never let that late HELLO steal the live
        // feeder slot or ask for R2's source units with R1's TeX state.
        if (peer.gen !== this.gen) {
          peer.send('DIE\n');
          if (peer.pid) {
            try { process.kill(peer.pid, 'SIGKILL'); } catch { /* gone */ }
          }
          return;
        }
        this.rootPeer = peer;
      }
      if (peer.role === 'ckpt') {
        const retained = this.ships.some(
          (ship) => ship.page === peer.idx && ship.gen === peer.gen
        );
        // A checkpoint from a superseded continuation can announce after a
        // newer keystroke. Only the current generation, an explicitly
        // retained prefix frontier or the process a replay for the reader's
        // page was asked to leave may enter the reusable checkpoint map.
        const planted = !!this.plant && peer.gen === this.plant.gen && peer.idx === this.plant.page;
        if (peer.gen !== this.gen && !retained && !planted) {
          peer.send('DIE\n');
          if (peer.pid) {
            try { process.kill(peer.pid, 'SIGKILL'); } catch { /* gone */ }
          }
          return;
        }
        peer.outputDir = path.join(this.workDir, `ship-g${peer.gen}-ck${peer.idx}`);
        // (it holds pages that read contents files replaced since)
        peer.old = !!this.contentsStale && this.oldGens.has(peer.gen) &&
          this.#nlineAt(peer.idx) >= this.contentsStale.first;
        const layer = this.contentsLayer;
        if (peer.old && layer && peer.idx >= layer.from && peer.idx < layer.upTo) {
          // (inside the pages set again since: nothing is replayed from there)
          this.#stopPeers([peer]);
          return;
        }
        const previous = this.checkpoints.get(peer.idx);
        if (previous?.alive && previous.gen > peer.gen) {
          peer.send('DIE\n');
          if (peer.pid) {
            try { process.kill(peer.pid, 'SIGKILL'); } catch { /* gone */ }
          }
          return;
        }
        if (previous && previous !== peer && previous.gen <= peer.gen) {
          previous.send('DIE\n');
          if (previous.pid) {
            try { process.kill(previous.pid, 'SIGKILL'); } catch { /* gone */ }
          }
        }
        this.checkpoints.set(peer.idx, peer);
        this.#settleFrontier();
        this.trimCheckpoints();
      }
      return;
    }
    if (kind === 'SJOIN') {
      // (a replay root stands where it met the displayed run and waits)
      peer.waitingAt = Number(parts[1]);
      if (peer.readingOn) peer.send('SGO\n');
      return;
    }
    if (kind === 'SNEED') {
      // (an overtaken replay reads the text it was started for)
      const overtaken = peer === this.overtaken?.root ? this.overtaken : null;
      if (peer.role !== 'ckpt' && peer.gen !== this.gen && peer !== this.plant?.root && !overtaken &&
          peer !== this.pass?.root) {
        peer.send('DIE\n');
        return;
      }
      const lines = overtaken ? overtaken.lines : this.lines;
      const n = Number(parts[1]); // 1-based line wanted
      // (the counters it stands on, the units before this one read)
      if (parts[2] && peer.role === 'root' && peer !== this.pass?.root && peer !== this.plant?.root) {
        if (overtaken) overtaken.counters.set(n - 1, parts[2]);
        else if (peer.gen === this.gen) this.lineCounters.set(n - 1, parts[2]);
      }
      if (peer === this.pass?.root) {
        // (it has come to a unit edited since it started: the run it was
        // to meet is no longer the one on display there; started again later)
        if (n >= this.pass.editedFrom) {
          this.#dropPass();
          return;
        }
        this.pass.served = n;
      }
      if (n <= lines.length) {
        const body = Buffer.from(lines[n - 1] ?? '', 'utf8');
        // The final unit is our fixed \end{document}. A normal source run
        // exits while processing it and therefore never asks for SEOF.
        if (n === lines.length) peer.sentEnd = true;
        peer.send(`SLINE ${body.length} ${n === lines.length ? 'END' : '-'}\n`);
        peer.socket.write(body);
      } else {
        peer.send('SEOF\n');
      }
      return;
    }
    if (kind === 'SSHIP') {
      const page = Number(parts[1]);
      const nline = Number(parts[2]);
      const gen = Number(parts[3] ?? this.gen);
      if (this.plant && gen === this.plant.gen) {
        // the source is the certified one: every boundary up to the page
        // asked for falls where that run put it, or nothing is kept
        const planted = this.frontier;
        if (planted?.gen === gen && planted.state === 'pending' && page <= planted.page) {
          if (this.certifiedBoundaries.get(page) !== nline) this.#stopPlant();
          else if (page === planted.page) {
            planted.state = 'shipped';
            this.#settleFrontier();
          }
        }
        return;
      }
      if (this.overtaken?.gen === gen) {
        this.overtaken.ships.push({
          page, nline, gen, state: parts[4] ?? null, content: parts[5] ?? null, held: parts[6] ?? null,
        });
        return;
      }
      if (this.pass?.gen === gen) {
        this.pass.ships.push({
          page, nline, gen, state: parts[4] ?? null, content: parts[5] ?? null, held: parts[6] ?? null,
        });
        return;
      }
      if (gen !== this.gen) return; // a superseded lineage's late report
      const shippedAt = Date.now();
      this.ships.push({
        page, nline, gen, state: parts[4] ?? null, content: parts[5] ?? null, held: parts[6] ?? null,
        ms: Math.max(0, shippedAt - this.lastShipAt),
      });
      this.lastShipAt = shippedAt;
      if (page === this.frontier?.page && this.frontier.gen === gen) this.nextStartsAt = shippedAt;
      const frontier = this.frontier;
      if (frontier?.gen === gen && frontier.state === 'pending' && page <= frontier.page) {
        // still on the unchanged prefix: every boundary must fall where the
        // certified run put it
        if (this.certifiedBoundaries.get(page) !== nline) frontier.state = 'void';
        else if (page === frontier.page) {
          frontier.state = 'shipped';
          this.#settleFrontier();
        }
      }
      // resume checkpoints are resident processes: trimCheckpoints holds
      // them to the shared budget, spread over the document
      this.trimCheckpoints();
      this.onShip?.({ page, nline, gen });
      return;
    }
    if (kind === 'SPOS') {
      if (parts[1]) this.positionReads.add(parts[1]);
      if (this.driftedMarks.has(parts[1])) this.#breakLineage();
      return;
    }
    if (kind === 'SPG' || kind === 'SPGM') {
      const name = this.pageLabels[Number(parts[1]) - 1];
      if (name === undefined) return;
      if (kind === 'SPG') this.pageReads.add(name);
      else this.pageWatched.delete(name);
      if (this.driftedPages.has(name)) this.#breakLineage();
      return;
    }
    if (kind === 'SPGN') {
      // (the control sequence cleveref read: r@<name>@cref)
      const csname = Buffer.from(parts[1] ?? '', 'hex').toString('utf8');
      if (csname.startsWith('r@')) this.pageReads.add(csname.slice(2));
      if (this.driftedPages.has(csname.slice(2))) this.#breakLineage();
      return;
    }
    if (kind === 'SPGC') {
      this.crefPagesWatched = true;
      return;
    }
    if (kind === 'SCONTX') {
      // (a package reads the contents files by a route that does not report)
      for (const ext of ['toc', 'lof', 'lot']) this.contentsUntracked.add(ext);
      return;
    }
    if (kind === 'SCONT') {
      // (a contents file is read in this unit: shipd.lua tdom_ship_input)
      const ext = parts[1];
      const unit = Number(parts[2]);
      if (!/^(?:toc|lof|lot)$/.test(ext) || !Number.isInteger(unit)) return;
      const reads = this.contentsReads.get(ext);
      if (reads) {
        reads.first = Math.min(reads.first, unit);
        reads.last = Math.max(reads.last, unit);
      } else {
        this.contentsReads.set(ext, { first: unit, last: unit });
      }
      if (peer.gen === 0 && peer.role === 'root') this.bootContentsReads.set(ext, (this.bootContentsReads.get(ext) ?? 0) + 1);
      return;
    }
    if (kind === 'STOT') {
      this.totalRead = true;
      return;
    }
    if (kind === 'SCUT') {
      // (the replay of the generation now has a child end the job where it
      // stands: shipd.lua fork_cut)
      if (peer.role !== 'root' || peer.gen !== this.gen || this.overtaken?.root === peer ||
          peer === this.pass?.root || peer === this.plant?.root || this.cut) return;
      this.cutWaves.made++;
      const cut = { gen: peer.gen, page: Number(parts[1]), nline: Number(parts[2]), counters: parts[3] ?? null, peer: null };
      // (what stands against showing them is mostly known already: the
      // child is told to go when it says hello)
      this.cutWaves.refused = this.#cutRefusal(cut);
      if (!this.cutWaves.refused) this.cut = cut;
      return;
    }
    if (kind === 'SPDFROOT') {
      this.err = new Error('pdf-opened-at-root (hyperref-class document)');
      this.done = true;
      return;
    }
    if (kind === 'SRESUMED') {
      if (peer.gen === this.gen) this.rootPeer = peer;
      return;
    }
    if (kind === 'SEND') {
      // This is EOF at the TeX feeder, not artifact completion. The PDF
      // backend, enddocument hooks and writable streams are authoritative
      // only once this root process closes its socket during normal exit.
      peer.sentEnd = true;
      peer.reportedPages = Number(parts[1]);
      return;
    }
  }

  /** The reader of finished PDFs: a thread of its own (pdf-reader.js). */
  #pdfReader() {
    if (!this.pdfReader) {
      const configured = String(process.env.TDOM_PDFJS_PATH ?? '').trim();
      const local = path.join(DIR, '../../web/pdfjs/pdf.min.mjs');
      const worker = configured && path.isAbsolute(configured)
        ? path.join(path.dirname(configured), path.basename(configured).includes('.min.')
          ? 'pdf.worker.min.mjs'
          : 'pdf.worker.mjs')
        : path.join(DIR, '../../web/pdfjs/pdf.worker.min.mjs');
      this.pdfReader = new PdfReader({
        specifier: configured
          ? (path.isAbsolute(configured) ? pathToFileURL(configured).href : configured)
          : pathToFileURL(local).href,
        workerSrc: pathToFileURL(worker).href,
      });
    }
    return this.pdfReader;
  }

  async #validateCompletePdf(pdf, expectedPages, papers = true) {
    if (this.disposed || !existsSync(pdf)) return false;
    try {
      const read = await this.#pdfReader().ask('count', { file: pdf, papers: papers && !!this.pageGeometry?.() });
      const valid = read?.pages === expectedPages;
      if (papers) {
        this.wavePapers = valid ? read.papers : null;
        this.wavePapersPdf = pdf;
      }
      return valid;
    } catch {
      return false;
    }
  }

  #notOutput(name) {
    return name === 'driver-ship.pdf' || name === 'driver-ship.log' ||
      name === 'driver-ship.tex' || name === 'driver-ship.synctex.gz' || name === 'driver-ship.synctex(busy)' || name === 'tdomfork.so' ||
      name === 'tdomfork.so.sha256' || name === SHIP_BOOT_FILE ||
      /^driver-ship(?:-g\d+-p\d+)?\.svg$/.test(name) ||
      /^feed-u\d+\.tex$/.test(name);
  }

  /**
   * The .aux of the run in `dir` as a run reads it back (auxWithIncluded):
   * `text`, and the `files` of \include it stands for. Those files are
   * compared as part of it, wherever a run's outputs are.
   */
  #auxOf(dir) {
    const files = new Set();
    const text = auxWithIncluded(readFileSync(path.join(dir, 'driver-ship.aux'), 'utf8'), (name) => {
      try {
        return readFileSync(path.join(dir, name), 'utf8');
      } catch {
        return null;
      }
    }, files);
    return { text, files };
  }

  /** Whatever a replay that ended early wrote is the start of what the
   * certified run wrote into the same file (or differs from it in .aux lines
   * nothing reads back: #auxDriftUnread). */
  #outputsStartBaseline(dir, moving = null) {
    try {
      const names = readdirSync(dir);
      const aux = names.includes('driver-ship.aux') ? this.#auxOf(dir) : null;
      for (const name of names) {
        if (this.#notOutput(name) || aux?.files.has(name)) continue;
        const file = path.join(dir, name);
        if (!statSync(file).isFile()) continue;
        const isAux = name === 'driver-ship.aux';
        const part = isAux ? Buffer.from(aux.text, 'utf8') : readFileSync(file);
        if (!part.length) continue;
        // (a contents file whose readers are none of the pages in question)
        if (moving?.has(/^driver-ship\.([a-z]+)$/.exec(name)?.[1])) continue;
        const whole = isAux
          ? Buffer.from(this.#auxOf(this.baselineDir).text, 'utf8')
          : readFileSync(path.join(this.baselineDir, name));
        if (whole.length >= part.length && whole.compare(part, 0, part.length, 0, part.length) === 0) continue;
        if (name !== 'driver-ship.aux' ||
            !this.#auxDriftUnread(whole.toString('utf8'), part.toString('utf8'), true, moving)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** The output files of the baseline run that it opened for writing: those
   * it did not start from, and those whose time is no longer the one their
   * seed was given. */
  #outputsOpened() {
    const opened = new Set();
    try {
      for (const name of readdirSync(this.workDir)) {
        if (this.#notOutput(name)) continue;
        let stat;
        try { stat = statSync(path.join(this.workDir, name)); } catch { continue; }
        if (stat.isFile() && stat.mtimeMs !== this.seedTimes.get(name)) opened.add(name);
      }
    } catch {
      return null;
    }
    return opened;
  }

  #outputManifest(dir) {
    const out = {};
    if (!dir || !existsSync(dir)) return out;
    const names = readdirSync(dir).sort();
    let aux = null;
    try {
      if (names.includes('driver-ship.aux')) aux = this.#auxOf(dir);
    } catch { /* hashed as it is below, or missing */ }
    for (const name of names) {
      if (this.#notOutput(name) || aux?.files.has(name)) continue;
      const file = path.join(dir, name);
      let stat;
      try { stat = statSync(file); } catch { continue; }
      if (!stat.isFile()) continue;
      out[name] = createHash('sha256')
        .update(aux && name === 'driver-ship.aux' ? aux.text : readFileSync(file)).digest('hex');
    }
    return out;
  }

  /**
   * What a complete replay wrote where it differs from the certified run,
   * when that is page numbers alone (`{ before, after }`, texts by
   * extension; null otherwise): the passes of the compile that now owns the
   * revision start from them (CanonicalRenderer#noteOutputsMoved).
   */
  #movedPageNumbers(manifest, dir = this.rootOutputDir) {
    const base = this.baselineManifest ?? {};
    const before = {};
    const after = {};
    const digest = (text) => createHash('sha256').update(text).digest('hex');
    try {
      for (const name of new Set([...Object.keys(base), ...Object.keys(manifest)])) {
        if (base[name] === manifest[name]) continue;
        const ext = /^driver-ship\.(aux|toc|lof|lot)$/.exec(name)?.[1];
        if (!ext || !base[name] || !manifest[name]) return null;
        const certified = path.join(this.baselineDir, name);
        const written = path.join(dir, name);
        if (statSync(certified).size > 1024 * 1024 || statSync(written).size > 1024 * 1024) return null;
        before[ext] = ext === 'aux' ? this.#auxOf(this.baselineDir).text : readFileSync(certified, 'utf8');
        after[ext] = ext === 'aux' ? this.#auxOf(dir).text : readFileSync(written, 'utf8');
        if (digest(before[ext]) !== base[name] || digest(after[ext]) !== manifest[name]) return null;
      }
    } catch {
      return null;
    }
    return pageNumberOutputsChange(before, after) ? { before, after } : null;
  }

  /**
   * The replay's outputs differ from the baseline only in .aux lines nobody
   * in this lineage reads back. Any other byte still rejects the wave.
   */
  #onlyUnreadDrift(manifest, dir = this.rootOutputDir) {
    const base = this.baselineManifest ?? {};
    const names = new Set([...Object.keys(base), ...Object.keys(manifest)]);
    const differing = [...names].filter((name) => base[name] !== manifest[name]);
    if (differing.length !== 1 || differing[0] !== 'driver-ship.aux' ||
        !base['driver-ship.aux'] || !manifest['driver-ship.aux'] || typeof this.baselineAux !== 'string') return false;
    let current;
    try {
      current = this.#auxOf(dir).text;
    } catch {
      return false;
    }
    return this.#auxDriftUnread(this.baselineAux, current);
  }

  /**
   * `after` (a replay's .aux; with `partial`, of a replay that ended early)
   * is `before` (the certified run's) but for lines nothing reads back:
   *
   * - TikZ position marks. mdframed's tikz frames and other `remember
   *   picture` drawings record every picture's position, so any edit above
   *   them moves these marks; the pages depend on a mark only when a
   *   cross-picture reference (or current page) reads it, and each such
   *   read is reported (SPOS).
   * - Entries for a contents file nobody opened. LaTeX copies a
   *   \@writefile{ext}{...} line into \jobname.ext at the end of a run only
   *   when \@starttoc{ext} opened that file, and reads the entry back
   *   through that file alone (the .aux itself is read with \@writefile
   *   switched off). Whether the document opens the file is known from the
   *   baseline run (#outputsOpened); a run that does writes the changed
   *   entry into it, and that file then differs as well. A document with
   *   sections and no table of contents: a heading that a longer paragraph
   *   moved to the next page changed its entry, and every wave after it was
   *   refused, the exact picture 2-4 s after the key (39 pages: 1.8-3.7 s
   *   against 0.1-0.2 s).
   * - The page of a label nothing reads (#pageDriftUnread). A labelled
   *   equation, figure or heading that a longer paragraph moved to the next
   *   page changes the page in its \newlabel line; \ref and \eqref read
   *   the value beside it.
   */
  #auxDriftUnread(beforeText, afterText, partial = false, moving = null) {
    const opened = this.baselineOpened;
    const unopened = (line) => {
      const ext = contentsEntryFile(line);
      return ext !== null && opened !== null && !opened.has(`driver-ship.${ext}`);
    };
    const before = beforeText.split('\n').filter((line) => !unopened(line));
    const after = afterText.split('\n').filter((line) => !unopened(line));
    if (partial) {
      // (whole lines only: a replay that ended has closed its files)
      if (after.pop() !== '' || after.length > before.length) return false;
    } else if (before.length !== after.length) return false;
    for (let index = 0; index < after.length; index++) {
      if (before[index] === after[index]) continue;
      const was = AUX_MARK.exec(before[index]);
      const now = AUX_MARK.exec(after[index]);
      if (was && now && was[1] === now[1] && !this.positionReads.has(was[1])) continue;
      // (an entry of a contents file whose readers are set again from the
      // new file: #rebaseOnMoved, which has found the page alone to differ)
      const file = moving ? contentsEntryFile(before[index]) : null;
      if (file !== null && moving.has(file) && contentsEntryFile(after[index]) === file) continue;
      if (!this.#pageDriftUnread(before[index], after[index])) return false;
    }
    return true;
  }

  /** The two lines are one label whose page alone differs, and nothing this
   * lineage has set read that page: the boot run watches the page of every
   * label it started with (shipd.lua: tdom_ship_pgwrap) and of cleveref's
   * records. */
  #pageDriftUnread(before, after) {
    const was = labelPageParts(before);
    const now = labelPageParts(after);
    if (!was || !now || was.name !== now.name || was.head !== now.head || was.tail !== now.tail) return false;
    if (this.pageReads.has(was.name)) return false;
    return was.name.endsWith('@cref') ? this.crefPagesWatched : this.pageWatched.has(was.name);
  }

  #maybeWaveReady() {
    // (a wave already shown from where it met the displayed run is settled
    // here once its replay has reached the end of the document)
    const joined = this.joined?.gen === this.gen && !this.joined.settled ? this.joined : null;
    if (!this.done || (this.wavePublishedGen === this.gen && !joined)) return;
    const waveShips = this.ships.filter((ship) => ship.gen === this.gen);
    if (!waveShips.length) return;
    const pageCount = this.ships.length;
    const manifest = this.#outputManifest(this.rootOutputDir);
    const completePdf = path.join(this.rootOutputDir, 'driver-ship.pdf');
    // The replay has reached document end: it must preserve the physical
    // page sequence and reproduce every non-PDF output byte. Nothing but a
    // wave that met the displayed run on the way (#settleJoiner) was
    // announced to the renderer before this.
    if (this.gen !== 0 && pageCount !== this.baselinePages) {
      clearTimeout(this.waveDeadlineTimer);
      this.waveDeadlineTimer = null;
      this.lastRejectReason = 'page-count-changed';
      this.wavePublishedGen = this.gen; // fail closed for this generation
      if (joined) joined.settled = true;
      const before = this.baselineManifest ?? {};
      const aux = 'driver-ship.aux';
      let pagination = null;
      if (before[aux] && manifest[aux] && manifest[aux] !== before[aux] &&
          Object.keys(before).length === Object.keys(manifest).length &&
          Object.keys(before).every(name => name === aux || manifest[name] === before[name])) {
        try {
          const file = path.join(this.rootOutputDir, aux);
          if (statSync(file).size <= 1024 * 1024) {
            const next = this.#auxOf(this.rootOutputDir).text;
            if (paginationAuxChange(this.baselineAux, next, this.baselinePages, pageCount) &&
                createHash('sha256').update(next).digest('hex') === manifest[aux]) {
              pagination = { from: this.baselinePages, to: pageCount, before: this.baselineAux, after: next };
            }
          }
        } catch { /* use the ordinary canonical pass loop */ }
      }
      this.#reportWaveOutcome('rejected', this.lastRejectReason, pagination);
      return;
    }
    // (page numbers alone, in files whose readers can be set again: the
    // run's outputs become the ones compared with, #rebaseOnMoved)
    if (this.gen !== 0 && (this.lineageBroken ||
        (JSON.stringify(manifest) !== JSON.stringify(this.baselineManifest) &&
          !this.#onlyUnreadDrift(manifest) && !this.#rebaseOnMoved(manifest)))) {
      clearTimeout(this.waveDeadlineTimer);
      this.waveDeadlineTimer = null;
      this.lastRejectReason = 'output-manifest-changed';
      this.wavePublishedGen = this.gen; // fail closed for this generation
      if (joined) joined.settled = true;
      this.#reportWaveOutcome('rejected', this.lastRejectReason, null,
        this.lineageBroken ? null : this.#movedPageNumbers(manifest));
      return;
    }
    const expected = [];
    for (let page = this.waveFromPage; page <= pageCount; page++) expected.push(page);
    const validatingGen = this.gen;
    const validatingSnapshotId = this.acceptedSnapshotId;
    if (this.waveValidatingGen === validatingGen) return;
    this.waveValidatingGen = validatingGen;
    void this.#validateCompletePdf(completePdf, pageCount).then((valid) => {
      const met = this.joined?.gen === validatingGen && !this.joined.settled ? this.joined : null;
      if (this.disposed || validatingGen !== this.gen || validatingSnapshotId !== this.acceptedSnapshotId ||
          (this.wavePublishedGen === validatingGen && !met)) return;
      this.wavePublishedGen = validatingGen;
      if (met) met.settled = true;
      clearTimeout(this.waveDeadlineTimer);
      this.waveDeadlineTimer = null;
      if (!valid) {
        this.lastRejectReason = 'complete-pdf-invalid';
        if (validatingGen === 0) {
          this.#emitBaselineOutcome({
            outcome: 'FAILED_INVARIANT',
            failureClass: 'complete-pdf-invalid',
          });
        } else {
          this.#reportWaveOutcome('rejected', this.lastRejectReason);
        }
        return;
      }
      this.#countersShown(this.lineCounters, Infinity);
      if (validatingGen === 0) {
        this.baselinePages = pageCount;
        this.#displayChanges();
        this.#certifyBoundaries();
        this.#displayComplete();
        this.baselineManifest = manifest;
        this.baselineOpened = this.#outputsOpened();
        try {
          const aux = this.#auxOf(this.rootOutputDir);
          this.baselineAux = aux.text;
          this.baselineAuxIncluded = aux.files.size > 0 || /^\\@input\{/m.test(aux.text);
        } catch {
          this.baselineAux = null;
          this.baselineAuxIncluded = true;
        }
        this.#checkContentsReads();
        this.publishedPdf = completePdf;
        const pdfHash = createHash('sha256').update(readFileSync(completePdf)).digest('hex');
        const manifestHash = createHash('sha256')
          .update(JSON.stringify(manifest))
          .digest('hex');
        this.#emitBaselineOutcome({
          outcome: 'CERTIFIED',
          pdfCertificateId: `${pdfHash}:${manifestHash}:${pageCount}`,
          pdfHash,
          manifestHash,
          pageCount,
        });
        return;
      }
      const elapsedMs = Date.now() - this.waveStartedAt;
      // The generation authority is the replay root's one complete PDF,
      // never a tail-page pager artifact. Prefix pages may reference objects
      // finalized after the checkpoint (fonts, links, destinations).
      // (a wave shown from where it met the displayed run: the pages after
      // that boundary were left as they stood, on the expectation that this
      // replay would ship the same ones. Those it shipped otherwise are
      // shown now.)
      const overdue = met
        ? this.ships.filter((ship) => ship.page > met.page && ship.content !== this.displayed.get(ship.page)?.content)
          .map((ship) => ship.page)
        : null;
      this.#displayChanges();
      this.publishedPdf = completePdf;
      this.prefixLayers = this.#contentsOver();
      this.#contentsSetBy(this.gen, Infinity);
      this.#certifyBoundaries();
      this.#displayComplete();
      this.#sweepSoon();
      if (met && !overdue.length) {
        this.onSettled?.({ gen: validatingGen, elapsedMs, repainted: false });
        this.#startContentsPass();
        return;
      }
      if (met) this.wavePass++;
      // (the time a replay takes to show its pages: #settleCut has it
      // where the pages around the reader came first)
      else if (this.cutWaves.shownGen !== validatingGen) this.shownMs = Date.now() - this.nextStartsAt;
      this.onWave?.({
        pages: Array.from({ length: pageCount }, (_, index) => index + 1),
        ...(this.wavePapers ? { papers: this.wavePapers } : {}),
        changedPages: met ? overdue : expected,
        gen: validatingGen,
        snapshotId: validatingSnapshotId,
        fromPage: this.waveFromPage,
        elapsedMs,
        acceptedAt: this.waveStartedAt,
        deadlineAt: met ? Date.now() + this.visibleCutoffMs() : this.#presentBy(this.waveStartedAt),
        ...(met && { pass: this.wavePass }),
      });
      if (met) this.onSettled?.({ gen: validatingGen, elapsedMs, repainted: true });
      this.#startContentsPass();
    });
  }

  /** The pages on display are one complete run's. */
  #displayComplete() {
    this.displayed = new Map(this.ships.map((ship) => [ship.page, ship]));
    this.displayedChangedLast = 0;
    this.displayedPapers = this.wavePapers;
  }

  /**
   * The process that ended the replay where it met the displayed run is
   * gone, so its PDF is complete: every page up to that boundary, finished
   * the usual way. It is shown at once when the boundary stands where the
   * displayed run's did and in its state, when whatever else the replay
   * wrote so far is the start of what the certified run wrote, and when the
   * PDF holds exactly those pages. The pages after the boundary stay as
   * they are; the replay reads on and #maybeWaveReady compares.
   */
  #settleJoiner(peer) {
    const gen = peer.gen;
    const page = peer.idx;
    if (this.disposed || gen !== this.gen || this.wavePublishedGen === gen || this.baselinePages === null ||
        this.lineageBroken) return false;
    const here = this.ships.find((ship) => ship.gen === gen && ship.page === page);
    const there = this.displayed.get(page);
    if (!here || !there?.state || here.nline !== there.nline || here.state !== there.state ||
        page >= this.baselinePages || here.nline <= this.displayedChangedLast) return false;
    const dir = path.join(this.workDir, `ship-g${gen}-join${page}`);
    const pdf = path.join(dir, 'driver-ship.pdf');
    if (!this.#outputsStartBaseline(dir)) return false;
    const snapshotId = this.acceptedSnapshotId;
    void this.#validateCompletePdf(pdf, page).then((valid) => {
      // (overtaken while its PDF was read: shown as an overtaken replay's)
      if (!this.disposed && this.overtaken?.gen === gen) {
        this.#settleOvertaken(peer, valid);
        return;
      }
      if (this.disposed || gen !== this.gen || snapshotId !== this.acceptedSnapshotId ||
          this.wavePublishedGen === gen) return;
      const elapsedMs = Date.now() - this.waveStartedAt;
      const own = this.wavePapersPdf === pdf ? this.wavePapers : null;
      // (pages of their own sizes and no box for each: the replay
      // completes the wave the ordinary way)
      if (!valid || !!own !== !!this.displayedPapers) {
        this.#readOn(gen);
        return;
      }
      const papers = own ? [...own, ...this.displayedPapers.slice(page)] : null;
      this.wavePublishedGen = gen;
      clearTimeout(this.waveDeadlineTimer);
      this.waveDeadlineTimer = null;
      this.joined = { gen, page, settled: false };
      this.#countersShown(this.lineCounters, here.nline);
      this.#displayChanges();
      this.prefixLayers = [
        ...this.#contentsOver(),
        { pdf, upTo: page },
        ...this.prefixLayers.filter((layer) => layer.upTo > page),
      ];
      this.#contentsSetBy(gen, this.ships.find((ship) => ship.page === page)?.nline ?? 0);
      for (const ship of this.ships) {
        if (ship.page <= page) this.displayed.set(ship.page, ship);
      }
      this.displayedPapers = papers;
      const changedPages = [];
      for (let at = this.waveFromPage; at <= page; at++) changedPages.push(at);
      this.onWave?.({
        pages: Array.from({ length: this.baselinePages }, (_, index) => index + 1),
        ...(papers ? { papers } : {}),
        changedPages,
        gen,
        snapshotId,
        fromPage: this.waveFromPage,
        metAt: page,
        elapsedMs,
        acceptedAt: this.waveStartedAt,
        deadlineAt: this.#presentBy(this.waveStartedAt),
      });
      this.shownMs = Date.now() - this.nextStartsAt;
      this.#readOnWhenQuiet(gen, page);
      this.#startContentsPass();
    });
    return true;
  }

  /** What `displayed` describes is about to change: an overtaken replay
   * was to meet the run it described, and the pages one showed are the
   * newer wave's from here on. */
  #displayChanges() {
    this.displayEpoch++;
    this.#dropOvertaken();
    this.overtakenShown = null;
    this.cutShown = null;
    this.candidate = null;
  }

  /** `displayed` describes, up to unit `upTo`, the run that stood on
   * `counters` from here on. */
  #countersShown(counters, upTo) {
    for (const [unit, state] of counters ?? []) {
      if (unit <= upTo) this.unitCounters.set(unit, state);
    }
  }

  /** The first boundary at which a replay forked after page `fromPage`
   * may have a PDF of its pages so far made (shipd.lua CUT_FROM), or 0 for
   * none: the one after the page the reader is on, where that page is
   * known and the replay sets it, else after the first page it sets.
   * Nothing is asked for where the pages could not be shown anyway
   * (#settleCut). */
  #cutFrom(fromPage) {
    if (process.env.TDOM_SHIP_CUT === '0' || !this.rejoin || !this.privatePdf || this.lineageBroken ||
        this.displayedPapers || this.pageGeometry?.() || this.totalRead || this.positionReads.size ||
        this.contentsUntracked.size || !this.unitCounters.size || (this.baselineAuxIncluded ?? true)) return 0;
    const reader = Number(this.readerPage?.());
    const first = Math.max(Number.isInteger(reader) ? reader : 0, fromPage) + 1;
    // (the last page is not shown this way: #settleCut)
    return first < this.baselinePages ? first : 0;
  }

  /**
   * The child that ended a replay's job at the boundary `cut.page` is
   * gone, so its PDF is complete: the pages the replay has shipped. They
   * are the pages of this text where nothing on them can come from the
   * text after them, which this replay has not read:
   * - whatever else the child wrote is the start of what the certified
   *   run wrote, as for a replay that met (#outputsStartBaseline);
   * - the counters at the unit it was cut in are those a run on display
   *   stood on there, so every label after it keeps its value;
   * - the page of a label after it may move, and none of those is read
   *   (#pageDriftUnread); no saved position is read at all, nor the number
   *   of pages of the run before, and the last page, which the kernel may
   *   add to, is not among them;
   * - no unit this replay read reads a contents file, nor is what one
   *   set still to be put on a page of this replay; the entries it wrote
   *   for those files may be other ones, as their pages are;
   * - no line of the .aux after it is of a kind not known to be one of
   *   these (AUX_INERT).
   * Nothing of what is displayed changes: the replay reads on, and its
   * wave, or the compile's pages where that is refused, replaces these.
   */
  #settleCut(cut) {
    const { gen, page } = cut;
    const refuse = (why) => {
      this.cutWaves.refused = why;
      return false;
    };
    const why = this.#cutRefusal(cut);
    if (why) return refuse(why);
    const dir = path.join(this.workDir, `ship-g${gen}-cut${page}`);
    const pdf = path.join(dir, 'driver-ship.pdf');
    if (!this.#outputsStartBaseline(dir, CONTENTS_FILES)) return refuse('outputs');
    if (!this.#auxAfterInert(dir)) return refuse('aux-after');
    const snapshotId = this.acceptedSnapshotId;
    const fromPage = this.waveFromPage;
    void this.#validateCompletePdf(pdf, page, false).then((valid) => {
      const later = snapshotId !== this.acceptedSnapshotId ? 'superseded' : this.#cutRefusal(cut) ?? (valid ? null : 'pdf');
      if (later) {
        refuse(later);
        return;
      }
      this.cutShown = { gen, pdf, from: fromPage, upTo: page };
      this.cutWaves.shown++;
      this.cutWaves.shownGen = gen;
      this.cutWaves.refused = null;
      const changedPages = [];
      for (let at = fromPage; at <= page; at++) changedPages.push(at);
      // The pages before the replay's first are the ones on display, and
      // the paper of this text as well, but for those that print a
      // contents file: its entries may be other ones now, and the wave or
      // the pass after it sets them again (#rebaseOnMoved).
      const stale = this.#contentsPages(fromPage - 1);
      const pages = [];
      for (let at = stale ? 1 : fromPage; at <= page; at++) {
        if (!stale?.has(at)) pages.push(at);
      }
      this.onCutWave?.({
        pages,
        changedPages,
        gen,
        snapshotId,
        fromPage,
        cutAt: page,
        elapsedMs: Date.now() - this.waveStartedAt,
        acceptedAt: this.waveStartedAt,
        deadlineAt: this.#presentBy(this.waveStartedAt),
      });
      this.shownMs = Date.now() - this.nextStartsAt;
    });
    return true;
  }

  /** What stands against showing the pages a replay shipped up to the
   * boundary `cut` ahead of its wave, as far as that is known without the
   * PDF of them (#settleCut has the conditions); null for nothing. */
  #cutRefusal({ gen, page, nline, counters }) {
    // (a wave that is about to be shown, or one refused for what the
    // replay wrote, leaves nothing for these pages to say; one refused for
    // the number of pages alone leaves them as true as they were)
    if (this.disposed || gen !== this.gen || this.wavePublishedGen === gen || this.baselinePages === null ||
        this.lineageBroken || (this.lastRejectReason ? this.lastRejectReason !== 'page-count-changed' : this.done)) {
      return 'superseded';
    }
    if (page >= this.baselinePages || page < this.waveFromPage) return 'last-page';
    if (this.displayedPapers || this.pageGeometry?.()) return 'page-sizes';
    if (this.totalRead) return 'total-read';
    if (this.positionReads.size) return 'positions-read';
    if (!counters || this.unitCounters.get(nline) !== counters) return 'counters';
    if (this.contentsUntracked.size) return 'contents-untracked';
    // (what a unit set is on paper by the second page shipped after it:
    // the page shipped while a later unit was read may leave its last
    // lines for the next, and no further)
    const before = this.waveFromPage > 2 ? this.#nlineAt(this.waveFromPage - 2) : 0;
    for (const reads of this.contentsReads.values()) {
      if (reads.first <= nline && !(Number.isFinite(before) && reads.last < before)) return 'contents-read';
    }
    return null;
  }

  /** The pages up to `upTo` that may print what a unit reading a contents
   * file set (null: not known for every page): those shipped while such a
   * unit was read, and the two after (#settleCut: a unit's last lines). */
  #contentsPages(upTo) {
    const pages = new Set();
    for (const reads of this.contentsReads.values()) {
      let after = 0;
      for (let page = 1; page <= upTo && after < 2; page++) {
        const nline = this.#nlineAt(page);
        if (!Number.isFinite(nline)) return null;
        if (nline < reads.first) continue;
        if (nline > reads.last) after++;
        pages.add(page);
      }
    }
    return pages;
  }

  /** Every line the certified run's .aux has after those a replay cut in
   * `dir` wrote is one whose effect on the pages before it is known: a
   * label whose page nothing reads, an entry of a contents file (read
   * through that file), a saved position (none is read: #settleCut), or a
   * line that says nothing of where a page ends. */
  #auxAfterInert(dir) {
    try {
      // (as #auxDriftUnread reads the two: without the entries of a
      // contents file the certified run never opened)
      const opened = this.baselineOpened;
      const read = (line) => {
        const ext = contentsEntryFile(line);
        return ext === null || opened === null || opened.has(`driver-ship.${ext}`);
      };
      const whole = (this.baselineAux ?? '').split('\n').filter(read);
      const part = this.#auxOf(dir).text.split('\n');
      if (!this.baselineAux || part.pop() !== '') return false;
      for (let index = part.filter(read).length; index < whole.length; index++) {
        const line = whole[index];
        if (AUX_INERT.test(line) || AUX_MARK.test(line) || contentsEntryFile(line) !== null) continue;
        const label = labelPageParts(line);
        if (!label || this.pageReads.has(label.name) ||
            !(label.name.endsWith('@cref') ? this.crefPagesWatched : this.pageWatched.has(label.name))) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** A sound run of a newer text than the one displayed, complete to
   * `displayed`'s last page, is kept for the next replay to meet: the one
   * of the newest text, when two replays left one. */
  #leaveRun(gen, displayed, publishedPdf, prefixLayers, changedAfter, counters, countersUpTo) {
    if (this.candidate?.gen > gen) return;
    this.candidate = {
      epoch: this.displayEpoch, gen, displayed, publishedPdf, prefixLayers, papers: null, changedAfter, counters, countersUpTo,
    };
  }

  /** The replay starting now is told to meet the run an earlier one left,
   * and no longer the run displayed before it. Nothing is announced and no
   * page changes: a page of this run is asked for only under the wave of a
   * replay that met it, which takes the pages after the boundary from it
   * as it would from any displayed run. */
  #standOn(candidate) {
    this.displayed = candidate.displayed;
    this.publishedPdf = candidate.publishedPdf;
    this.prefixLayers = candidate.prefixLayers;
    this.displayedPapers = candidate.papers;
    this.displayedChangedLast = candidate.changedAfter;
    this.#countersShown(candidate.counters, candidate.countersUpTo);
  }

  /** A newer key overtakes the replay running now. That replay is left to
   * read on when it has shown nothing yet and no other replay is already
   * reading on behind a newer one: two replays at the most, the one whose
   * pages come next and the one of the last key. It ends where it meets
   * the run it was told of, or at the end of the document. */
  #overtake(root, joiner, inputsChanged, changedNow) {
    const gen = this.gen;
    if (this.overtaken || inputsChanged || !this.rejoin || !this.privatePdf || !this.publishedPdf ||
        this.displayedPapers) return false;
    if (this.wavePublishedGen === gen || root?.readingOn || !(root?.alive || this.starting.has(gen))) return false;
    const run = {
      gen,
      root: root?.alive ? root : null, // (else on its way here: SHELLO)
      joiner: joiner?.alive ? joiner : null,
      lines: this.lines,
      fromPage: this.waveFromPage,
      startedAt: this.waveStartedAt,
      ships: this.ships.filter((ship) => ship.gen === gen),
      // (the pages before its first, as the run it continues shipped them)
      prefixShips: this.ships.filter((ship) => ship.gen !== gen && ship.page < this.waveFromPage),
      rootDir: this.rootOutputDir,
      // (the run it was told about: `displayed` as long as the epoch
      // stands, in the files that hold its pages)
      displayed: this.displayed,
      publishedPdf: this.publishedPdf,
      prefixLayers: [...this.prefixLayers],
      // (its pages that read contents files replaced since: #contentsOver)
      contents: this.#contentsOver(gen),
      epoch: this.displayEpoch,
      changedLast: this.displayedChangedLast,
      changedAfter: changedNow, // last unit edited since its text
      snapshotId: this.acceptedSnapshotId,
      feed: [], // files of text it may still read, removed when it has gone
      // (the counters its text stands on, unit by unit: #countersShown)
      counters: new Map(this.lineCounters),
      settling: false,
    };
    this.overtaken = run;
    return true;
  }

  /** The process ending an overtaken replay where it met the displayed run
   * has gone: its PDF holds the pages from the replay's first to that
   * boundary, as #settleJoiner's does. They are shown beside what is
   * displayed and change nothing of what the chain takes to be displayed:
   * the newer replay was told where that run stood, and its wave covers
   * every page again. */
  #settleOvertaken(peer, validated = null) {
    const run = this.overtaken;
    if (!run || run.settling) return;
    const page = peer.idx;
    const here = run.ships.find((ship) => ship.page === page);
    const there = run.epoch === this.displayEpoch ? run.displayed.get(page) : null;
    const dir = path.join(this.workDir, `ship-g${run.gen}-join${page}`);
    const pdf = path.join(dir, 'driver-ship.pdf');
    if (this.disposed || !here || !there?.state || here.nline !== there.nline || here.state !== there.state ||
        page >= this.baselinePages || here.nline <= run.changedLast || !this.#outputsStartBaseline(dir)) {
      this.#dropOvertaken();
      return;
    }
    run.settling = true;
    const show = (valid) => {
      if (this.disposed || this.overtaken !== run) return;
      const elapsedMs = Date.now() - run.startedAt;
      this.#dropOvertaken();
      if (!valid || run.epoch !== this.displayEpoch) return;
      // its pages up to the boundary over the run it met there
      const displayed = new Map(run.displayed);
      for (const ship of run.ships) {
        if (ship.page <= page) displayed.set(ship.page, ship);
      }
      this.#leaveRun(run.gen, displayed, run.publishedPdf,
        [...run.contents, { pdf, upTo: page }, ...run.prefixLayers.filter((layer) => layer.upTo > page)],
        run.changedAfter, run.counters, here.nline);
      this.#showOvertaken(run, pdf, page, elapsedMs, page);
    };
    if (validated !== null) show(validated);
    else void this.#validateCompletePdf(pdf, page, false).then(show);
  }

  /** The root of an overtaken replay has gone at the end of the document:
   * it met the run it was told of nowhere. With the page sequence and
   * every other output of the certified run reproduced, as #maybeWaveReady
   * asks of any replay, its PDF is the complete paper of its text. It is
   * shown like the pages of one that met the displayed run, when still in
   * time for that, and is the run the next replay is told to meet. */
  #settleOvertakenEnd() {
    const run = this.overtaken;
    if (!run || run.settling) return;
    const pageCount = run.fromPage - 1 + run.ships.length;
    const manifest = this.#outputManifest(run.rootDir);
    const pdf = path.join(run.rootDir, 'driver-ship.pdf');
    if (this.disposed || run.epoch !== this.displayEpoch || pageCount !== this.baselinePages ||
        !run.ships.every((ship, index) => ship.page === run.fromPage + index) ||
        (JSON.stringify(manifest) !== JSON.stringify(this.baselineManifest) &&
          !this.#onlyUnreadDrift(manifest, run.rootDir))) {
      this.#dropOvertaken();
      return;
    }
    run.settling = true;
    void this.#validateCompletePdf(pdf, pageCount, false).then((valid) => {
      if (this.disposed || this.overtaken !== run) return;
      const elapsedMs = Date.now() - run.startedAt;
      this.#dropOvertaken();
      if (!valid || run.epoch !== this.displayEpoch) return;
      this.#leaveRun(run.gen, new Map([...run.prefixShips, ...run.ships].map((ship) => [ship.page, ship])),
        pdf, [...run.contents], run.changedAfter, run.counters, Infinity);
      this.#showOvertaken(run, pdf, pageCount, elapsedMs);
    });
  }

  #showOvertaken(run, pdf, upTo, elapsedMs, metAt = null) {
    this.overtakenShown = { gen: run.gen, pdf, from: run.fromPage, upTo };
    const pages = [];
    for (let at = run.fromPage; at <= upTo; at++) pages.push(at);
    this.onOvertakenWave?.({
      pages,
      changedPages: pages,
      gen: run.gen,
      snapshotId: run.snapshotId,
      fromPage: run.fromPage,
      ...(metAt !== null && { metAt }),
      elapsedMs,
      acceptedAt: run.startedAt,
      deadlineAt: this.#presentBy(run.startedAt),
    });
  }

  #dropOvertaken() {
    const run = this.overtaken;
    if (!run) return;
    this.overtaken = null;
    for (const peer of [run.joiner, run.root]) {
      if (!peer?.alive) continue;
      peer.send('DIE\n');
      if (peer.pid) {
        try { process.kill(peer.pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
    for (const { unit, name } of run.feed) {
      const now = this.lines[unit - 1];
      if (now !== undefined && `u${unit}-${createHash('md5').update(now).digest('hex')}.tex` === name) continue;
      try { rmSync(path.join(this.workDir, 'feed', name), { force: true }); } catch { /* held: stays */ }
    }
    this.#sweepSoon();
  }

  /** Tell the replay waiting behind a wave to read on to the end. */
  #readOn(gen) {
    clearTimeout(this.readOnTimer);
    this.readOnTimer = null;
    const root = this.rootPeer?.alive && this.rootPeer.gen === gen ? this.rootPeer : null;
    if (this.disposed || !root || root.readingOn) return;
    root.readingOn = true;
    if (root.waitingAt == null) return; // told when it gets there (SJOIN)
    this.lastShipAt = Date.now();
    root.send('SGO\n');
  }

  #readOnWhenQuiet(gen, fromPage) {
    clearTimeout(this.readOnTimer);
    this.readOnTimer = null;
    if (this.disposed || gen !== this.gen || !this.rootPeer?.alive || this.rootPeer.readingOn) return;
    const typedAt = Math.max(this.keyAt, this.heldKeyAt);
    let rest = 0;
    for (let page = fromPage + 1; typedAt && page <= this.baselinePages; page++) {
      rest += this.displayed.get(page)?.ms ?? Infinity;
    }
    const wait = typedAt ? Math.min(shipCatchupMs(), rest) - (Date.now() - typedAt) : 0;
    if (!(wait > 0)) {
      this.#readOn(gen);
      return;
    }
    this.readOnTimer = setTimeout(() => {
      this.readOnTimer = null;
      this.#readOnWhenQuiet(gen, fromPage);
    }, wait);
    this.readOnTimer.unref?.();
  }

  /** A key was typed whose replay is held until typing pauses
   * (ship-pacing.js): the replay waiting behind the wave on display waits
   * on, and so will the one for this key. */
  noteKey() {
    this.heldKeyAt = Date.now();
  }

  /** What the last wave shown took from resume to announcement: what the
   * next one at the same place is expected to take. */
  shownEstimateMs() {
    return this.shownMs;
  }

  /** The PDF a page on display comes from. */
  pdfOfPage(page) {
    for (const layer of this.prefixLayers) {
      if (page <= layer.upTo && page >= (layer.from ?? 1)) return layer.pdf;
    }
    return this.publishedPdf ?? this.pagePdf.get(page);
  }

  /** The PDF a page of a generation's wave is drawn from: what is displayed
   * for the current generation, the pages it showed for an overtaken one. */
  pdfOfWavePage(gen, page) {
    // (pages shown ahead of the wave of their generation: #settleCut)
    const cut = this.cutShown;
    if (cut?.gen === gen && page >= cut.from && page <= cut.upTo) return cut.pdf;
    if (gen === this.gen) return this.pdfOfPage(page);
    const shown = this.overtakenShown;
    return shown?.gen === gen && page >= shown.from && page <= shown.upTo ? shown.pdf : null;
  }

  /** Remove, behind the keystroke path, the run directories nothing stands
   * in or reads from any more. Every replay makes one of its own, a copy
   * of the outputs so far included; nothing removed them before the chain
   * was opened anew. The files are unlinked off this thread: a book's run
   * directories took 50-80 ms to remove one after the other, and a key
   * typed meanwhile waited for it. */
  #sweepSoon() {
    if (this.sweepTimer || this.disposed) return;
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      if (this.disposed) return;
      // (one sweep at a time: what it leaves is looked at again after it)
      if (this.sweeping) { this.sweepAgain = true; return; }
      const keep = new Set([path.basename(this.rootOutputDir)]);
      const hold = (file) => { if (file) keep.add(path.basename(path.dirname(file))); };
      hold(this.publishedPdf);
      hold(this.overtakenShown?.pdf);
      hold(this.cutShown?.pdf);
      hold(this.contentsLayer?.pdf);
      // (the run whose outputs every later one is compared with)
      if (this.baselineDir !== this.workDir) keep.add(path.basename(this.baselineDir));
      for (const layer of this.prefixLayers) hold(layer.pdf);
      // (the run an overtaken replay was told of, and the run one left)
      for (const run of [this.overtaken, this.candidate]) {
        hold(run?.publishedPdf);
        for (const layer of [...(run?.prefixLayers ?? []), ...(run?.contents ?? [])]) hold(layer.pdf);
      }
      for (const peer of this.checkpoints.values()) {
        if (peer.alive && peer.outputDir) keep.add(path.basename(peer.outputDir));
      }
      const running = new Set([
        this.gen, this.plant?.gen, this.overtaken?.gen, this.pass?.gen, ...this.starting,
      ]);
      let names = [];
      try { names = readdirSync(this.workDir); } catch { /* being removed */ }
      const stale = names.filter((name) => {
        const run = /^ship-g(\d+)-/.exec(name);
        return run && !keep.has(name) && !running.has(Number(run[1]));
      });
      if (!stale.length) return;
      this.sweeping = (async () => {
        for (const name of stale) {
          if (this.disposed) return;
          await fsPromises.rm(path.join(this.workDir, name), { recursive: true, force: true })
            .catch(() => { /* still held: next time */ });
        }
      })().finally(() => {
        this.sweeping = null;
        if (!this.sweepAgain) return;
        this.sweepAgain = false;
        this.#sweepSoon();
      });
    }, 0);
    this.sweepTimer.unref?.();
  }

  /** \par-complete feed units: segmenter blocks, then \end{document}.
   * Asked for more than once for one source, and at every key for a source
   * that differs from the last in a few bytes: the units of the last source
   * are kept, and the next is scanned only around what changed in it (a
   * 130-page source was segmented whole at every key: 4.4 ms of each). */
  #unitsOf(source) {
    const held = this.unitsHeld;
    if (held?.source === source) return [...held.units];
    const bounds = documentBounds(source);
    const body = source.slice(bounds.body.start, bounds.body.end);
    const structural = classifyStructuralAliases(source.slice(0, bounds.preamble.end), body);
    const segments = segmentBody(body, 0, {
      structuralEvents: structural.segmentEvents,
      literalEnvs: bounds.literalEnvs,
      memo: this.unitsSegmentMemo ??= {},
    });
    // Preserve every source byte, including the blank lines that terminate
    // paragraphs. The segmenter's `text` intentionally excludes separators;
    // rebuilding from those strings and adding an artificial `\\par` is not
    // equivalent for input-buffer callbacks such as LuaTeX-ja. Slice at the
    // same safe boundaries instead, so concatenating the units reconstructs
    // the original body exactly.
    const sliced = segments.map((segment, index) => {
      const start = index === 0 ? 0 : segment.start;
      const end = segments[index + 1]?.start ?? body.length;
      return body.slice(start, end);
    });
    const open = new Map();
    const units = joinOpenBracketArguments(sliced, held?.open, open);
    units.push('\\end{document}');
    this.unitsHeld = { source, units, open };
    return [...units];
  }

  #stageInputState(state) {
    if (!state?.identity?.snapshotId || !Array.isArray(state.mirrorEntries)) {
      throw new Error('shipping input snapshot is incomplete');
    }
    const stage = path.join(this.workDir, `.input-mirror-${randomUUID()}`);
    mkdirSync(stage, { recursive: true });
    try {
      for (const entry of state.mirrorEntries) {
        const rel = String(entry?.projectPath ?? '').split('/').join(path.sep);
        const target = path.resolve(stage, rel);
        const within = path.relative(stage, target);
        if (!rel || within === '..' || within.startsWith(`..${path.sep}`) || path.isAbsolute(within)) {
          throw new Error('shipping input path escapes project mirror');
        }
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, entry.bytes);
      }
      return stage;
    } catch (error) {
      rmSync(stage, { recursive: true, force: true });
      throw error;
    }
  }

  #commitInputStage(stage) {
    const backup = `${this.inputMirrorDir}.old-${randomUUID()}`;
    let hadPrevious = false;
    try {
      if (existsSync(this.inputMirrorDir)) {
        renameSync(this.inputMirrorDir, backup);
        hadPrevious = true;
      }
      renameSync(stage, this.inputMirrorDir);
      if (hadPrevious) rmSync(backup, { recursive: true, force: true });
    } catch (error) {
      if (!existsSync(this.inputMirrorDir) && hadPrevious && existsSync(backup)) {
        try { renameSync(backup, this.inputMirrorDir); } catch { /* caller reboots */ }
      }
      rmSync(stage, { recursive: true, force: true });
      throw error;
    }
  }

  #dependencyReplayUnit(newSource, nextState) {
    const previous = this.inputState;
    if (!previous || !nextState || newSource !== this.source) return null;
    // Child-only replay inherits the same whole-document profile gate as a
    // root edit. Moving the changed bytes to an input must not admit a root
    // that observes clocks/files or mutates TeX's global scanning/output
    // machinery across a checkpoint.
    if (!replayProfileSafe(newSource)) return null;
    const changes = nextState.changes;
    if (!changes || changes.unknown || changes.removed.length !== 0 || changes.changed.length !== 1) return null;
    const changedPath = changes.changed[0]?.projectPath;
    if (!changedPath) return null;
    const oldByPath = new Map(previous.dependencies.map((entry) => [entry.projectPath, entry]));
    const newByPath = new Map(nextState.dependencies.map((entry) => [entry.projectPath, entry]));
    if (oldByPath.size !== newByPath.size || [...oldByPath.keys()].some((key) => !newByPath.has(key))) return null;
    const changed = [...newByPath].filter(([key, entry]) => oldByPath.get(key)?.hash !== entry.hash);
    if (changed.length !== 1 || changed[0][0] !== changedPath) return null;
    const before = oldByPath.get(changedPath);
    const after = changed[0][1];
    if (!before?.readPathSafe || !after?.readPathSafe) return null;
    const reads = after.reads ?? [];
    const oldReads = before.reads ?? [];
    if (reads.length !== 1 || oldReads.length !== 1) return null;
    // A root \subfile runs the whole group, including its import path,
    // again. A reader inside that group need not resolve from the root.
    const subfile = reads[0].command === 'subfile' && reads[0].depth === 0;
    const direct = (command) => command === 'input' || command === 'include' ||
      (subfile && command === 'subfile');
    // The read in the root's own text that leads to the changed file: the
    // file's own when the root reads it, the chapter's when the file is one
    // the chapter reads (a section file, at any depth). Every file on the
    // way is read once, by a literal command, inside that one
    // unit of the root: the unit is replayed whole, with all it reads.
    const fromRoot = (state, entry) => {
      const byActual = new Map(state.dependencies.map((dependency) => [dependency.actualPath, dependency]));
      const unit = entry.reads[0].rootUnit;
      if (!Number.isInteger(unit)) return null;
      let at = entry;
      for (let depth = entry.reads[0].depth; Number.isInteger(depth) && depth >= 0; depth--) {
        if (at?.reads?.length !== 1) return null;
        const read = at.reads[0];
        if (!direct(read.command) || read.depth !== depth || read.rootUnit !== unit) return null;
        if (depth === 0) return path.resolve(read.parentFile) === state.sourceFile ? { read, entry: at } : null;
        at = byActual.get(path.resolve(read.parentFile));
      }
      return null;
    };
    const top = fromRoot(nextState, after);
    const oldTop = fromRoot(previous, before);
    if (!top || !oldTop || !top.entry.projectPath || top.entry.projectPath !== oldTop.entry.projectPath ||
        top.read.command !== oldTop.read.command || top.read.rootUnit !== oldTop.read.rootUnit ||
        reads[0].depth !== oldReads[0].depth || reads[0].command !== oldReads[0].command) return null;
    const read = top.read;
    const unit = this.#unitsOf(newSource)[read.rootUnit - 1] ?? '';
    const literal = unit.match(/^\s*\\(input|include|subfile)\s*\{([^}]+)\}\s*$/);
    if (!literal || literal[1] !== read.command) return null;
    literal.splice(1, 1);
    if (path.isAbsolute(literal[1]) || /[\\#{}]/.test(literal[1])) return null;
    const raw = literal[1].replace(/^\.\//, '').split(path.sep).join('/');
    const candidates = path.extname(raw) ? [raw] : [raw, `${raw}.tex`];
    if (!candidates.includes(top.entry.projectPath)) return null;
    const preamble = newSource.slice(0, documentBounds(newSource).preamble.end);
    const oldText = before.bytes.toString('utf8');
    const newText = after.bytes.toString('utf8');
    if (subfile) {
      if (!/^[ \t]*\\usepackage\{subfiles\}/m.test(preamble) ||
          (path.extname(raw) && path.extname(raw) !== '.tex')) return null;
      const a = documentBodyRange(oldText);
      const b = documentBodyRange(newText);
      if (!a || !b || a.end === oldText.length || b.end === newText.length ||
          oldText.slice(0, a.start) !== newText.slice(0, b.start) ||
          oldText.slice(a.end) !== newText.slice(b.end)) return null;
    }
    const earlierUnits = this.#unitsOf(newSource).slice(0, read.rootUnit - 1);
    const earlier = earlierUnits.join('');
    if (subfile && (IMPORT_READER.test(preamble) || IMPORT_READER.test(earlier))) return null;
    for (const name of new Set([changedPath, top.entry.projectPath])) {
      const alias = name.replace(/\.tex$/i, '');
      if (preamble.includes(name) || preamble.includes(alias) ||
          earlier.includes(name) || earlier.includes(alias)) return null;
    }
    // Every earlier project reader must be statically attributable. A macro
    // path (\input{\p...}), embedded input, \openin or csname-built input
    // could have consumed this child before the apparent direct unit and
    // would leave an otherwise eligible page checkpoint holding old bytes.
    const unresolvedReader = UNRESOLVED_READER;
    const readerCommand = subfile ? /\\(?:input|include|subfile)\b/ : /\\(?:input|include)\b/;
    if (unresolvedReader.test(preamble) || readerCommand.test(preamble)) return null;
    const tracedRootUnits = new Set((nextState.dependencies ?? []).flatMap((entry) => entry.reads ?? [])
      .filter((candidate) => candidate.depth === 0 && direct(candidate.command))
      .map((candidate) => candidate.rootUnit));
    for (let index = 0; index < earlierUnits.length; index++) {
      const earlierUnit = earlierUnits[index];
      if (unresolvedReader.test(earlierUnit)) return null;
      if (readerCommand.test(earlierUnit)) {
        const reader = earlierUnit.match(/^\s*\\(?:input|include|subfile)\s*\{([^{}\\#]+)\}\s*$/);
        if (!reader || !tracedRootUnits.has(index + 1)) return null;
      }
    }
    // The files read from inside a line of other text are as the chain's
    // processes read them: a checkpoint past such a reader holds its bytes.
    const embeddedBytes = (state) => JSON.stringify((state.embedded ?? []).map((entry) => [entry.parent, entry.file, entry.hash]));
    if (embeddedBytes(previous) !== embeddedBytes(nextState)) return null;
    let files = null;
    const projectFiles = () => {
      if (files) return files;
      files = new Set();
      for (const file of [nextState.sourceFile, ...nextState.dependencies.map((entry) => entry.actualPath)]) {
        files.add(file);
        try { files.add(realpathSync(file)); } catch { /* a file the editor holds and the disk does not */ }
      }
      return files;
    };
    for (const dependency of nextState.dependencies ?? []) {
      const firstRead = Math.min(...(dependency.reads ?? []).map((candidate) => candidate.rootUnit ?? Infinity));
      if (!(firstRead < read.rootUnit)) continue;
      const text = dependency.bytes.toString('utf8');
      if (unresolvedReader.test(text)) return null;
      const readerCount = [...text.matchAll(/\\(?:input|include)\b/g)].length;
      const tracedCount = (nextState.dependencies ?? []).flatMap((entry) => entry.reads ?? [])
        .filter((candidate) => path.resolve(candidate.parentFile) === dependency.actualPath).length;
      // A reader inside a line of other text is not in the trace: TeX follows
      // it alone. It has not read the changed file when it names, by absolute
      // path, a file that is none of the document's and reads nothing itself.
      const embedded = (nextState.embedded ?? []).filter((entry) => entry.parent === dependency.actualPath);
      if (embedded.some((entry) => !entry.hash || entry.reads || projectFiles().has(entry.file) || projectFiles().has(entry.real))) return null;
      // An import can reach this chapter by a different relative name.
      if (subfile && (tracedCount || IMPORT_READER.test(text) || /\\subfile\b/.test(text))) return null;
      if (readerCount !== tracedCount + embedded.length) return null;
    }
    if (!plainReplayEdit(oldText, newText)) return null;
    return read.rootUnit;
  }

  #driverSource(preamble, labelSeed, hasCanonicalAux = false) {
    const L = [];
    L.push(preamble.trimEnd());
    L.push(IMAKEIDX_READ_ONLY);
    L.push('\\newcount\\TDOMdiscard');
    L.push(
      '\\AddToHook{shipout/before}{\\directlua{tdom_ship_before()}' +
        '\\ifnum\\TDOMdiscard=1 \\DiscardShipoutBox\\fi}'
    );
    L.push('\\AddToHook{shipout/after}{\\directlua{tdom_ship_after()}}');
    if (this.privatePdf) {
      // Boot before \begin{document}: hyperref may open the PDF from a begin
      // hook, and the fork shim must know that descriptor's original path.
      L.push(`\\directlua{dofile('${SHIP_BOOT_FILE}')}`);
      L.push('\\directlua{tdom_ship_boot_here()}');
    }
    L.push('\\begin{document}');
    if (!this.privatePdf) {
      L.push(`\\directlua{dofile('${SHIP_BOOT_FILE}')}`);
      L.push('\\directlua{tdom_ship_boot_here()}');
    }
    L.push('\\makeatletter');
    // report every saved TikZ position the document reads back
    L.push(
      "\\ifdefined\\pgfsys@getposition\\let\\TDOMshipgetpos\\pgfsys@getposition" +
        "\\def\\pgfsys@getposition#1{\\directlua{tdom_ship_posread('\\luaescapestring{#1}')}\\TDOMshipgetpos{#1}}\\fi"
    );
    // report a read of the number of pages the run before had
    L.push('\\ifdefined\\PreviousTotalPages\\let\\TDOMshipprevtotal\\PreviousTotalPages' +
      '\\def\\PreviousTotalPages{\\directlua{tdom_ship_totalread()}\\TDOMshipprevtotal}\\fi');
    // report every page of a label the document reads (shipd.lua:
    // tdom_ship_pgread). \TDOMshippgwrap{n}{name} rebuilds \r@name with
    // \TDOMshippg{n} in front of its page and every other token as it was
    // (\TDOMshippgG keeps a rest of one group from losing its braces).
    L.push('\\def\\TDOMshippg#1{\\directlua{tdom_ship_pgread(#1)}}');
    L.push('\\def\\TDOMshippgwrap#1#2{\\begingroup\\expandafter\\expandafter\\expandafter\\TDOMshippgA' +
      '\\csname r@#2\\endcsname\\TDOMshippgQ\\TDOMshippgE{#1}{#2}}');
    L.push('\\def\\TDOMshippgA#1#2{\\TDOMshippgB{#1}{#2}\\TDOMshippgG}');
    L.push('\\def\\TDOMshippgB#1#2#3\\TDOMshippgQ\\TDOMshippgE#4#5{' +
      '\\toks0{{#1}{\\TDOMshippg{#4}#2}}\\toks2\\expandafter{\\@gobble#3}' +
      '\\expandafter\\xdef\\csname r@#5\\endcsname{\\the\\toks0 \\the\\toks2 }\\endgroup}');
    if (hasCanonicalAux) L.push('\\directlua{tdom_ship_pgwrap()}');
    L.push(
      '\\ifdefined\\cpageref@getref\\let\\TDOMshipcpgetref\\cpageref@getref' +
        "\\def\\cpageref@getref#1#2{\\directlua{tdom_ship_pgreadname('\\luaescapestring{" +
        "\\expandafter\\csstring\\csname r@#1@cref\\endcsname}')}\\TDOMshipcpgetref{#1}{#2}}" +
        '\\directlua{tdom_ship_pgcref()}\\fi'
    );
    // report every read of a contents file (shipd.lua: tdom_ship_input).
    // \@starttoc and its like read through \@input; a class that reads
    // through \input runs the file hooks. etoc reads the .toc with \read.
    L.push("\\let\\TDOMshipinput\\@input" +
      "\\def\\@input#1{\\directlua{tdom_ship_input('\\luaescapestring{#1}')}\\TDOMshipinput{#1}}");
    for (const ext of ['toc', 'lof', 'lot']) {
      L.push(`\\AddToHook{file/driver-ship.${ext}/before}{\\directlua{tdom_ship_input('driver-ship.${ext}')}}`);
    }
    L.push('\\ifcsname ver@etoc.sty\\endcsname\\directlua{tdom_ship_untracked()}\\fi');
    if (!hasCanonicalAux) {
      for (const [key, val] of labelSeed ?? []) {
        if (key.startsWith('cite:')) {
          L.push(`\\global\\@namedef{b@${key.slice(5)}}{${val}}`);
        } else {
          const v = Array.isArray(val) ? val : [val, 1];
          L.push(`\\global\\@namedef{r@${key}}{{${v[0]}}{${v[1] ?? 1}}}`);
        }
      }
    }
    // capture labels at definition time (the aux is never read back)
    L.push(...labelCaptureShim({
      save: 'TDOMshiplabel',
      ltx: 'TDOMshipltxlabel',
      capture: (key) => `\\directlua{tdom_ship_label('\\luaescapestring{${key}}','\\luaescapestring{\\@currentlabel}')}`,
    }));
    L.push('\\makeatother');
    // TeX-side tail loop: one input level per fed line (see tdom_ship_feed)
    L.push('\\def\\TDOMshiploop{\\directlua{tdom_ship_feed()}\\TDOMshiploop}');
    L.push('\\TDOMshiploop');
    L.push('\\end{document}');
    L.push('');
    return L.join('\n');
  }

  /** Boot the chain on a full source. Body must be \par-line addressable. */
  async open(source, { rootOnly = false, labelSeed, contents, seedFiles, includedAux, baselineIdentity = null, inputState = null } = {}) {
    // A chain closed before or while it opens starts nothing: close() came
    // first and will not run again, so a server or root started after it
    // would outlive the engine (a reboot's open raced engine.close() and
    // left a checkpoint lualatex and the server holding the host process).
    this.#refuseIfClosed();
    this.rootOnly = rootOnly;
    if (rootOnly) this.rejoin = false; // One complete run, no side passes.
    this.#pdfReader().start();
    // Generation directory names restart at zero with each server process.
    // Remove an older chain's private branches before Lua creates this
    // chain's branches, otherwise viewer SVGs or partially written outputs
    // from a previous process can contaminate the semantic manifest.
    for (const name of readdirSync(this.workDir)) {
      if (/^(?:ship-g\d+-(?:p\d+|ck\d+|root-from-\d+|join\d+)|feed)$/.test(name)) {
        rmSync(path.join(this.workDir, name), { recursive: true, force: true });
      } else if (name === 'driver-ship.synctex.gz' || name === 'driver-ship.synctex(busy)' || /^driver-ship(?:-g\d+-p\d+)?\.svg$/.test(name)) {
        rmSync(path.join(this.workDir, name), { force: true });
      }
    }
    await ensureShim(this.workDir);
    this.#refuseIfClosed();
    await this.#ensureServer();
    this.#refuseIfClosed();
    if (inputState) this.#commitInputStage(this.#stageInputState(inputState));
    const bounds = documentBounds(source);
    if (!bounds.hasBegin) throw new Error('shipping chain needs \\begin{document}');
    const preamble = source.slice(0, bounds.preamble.end);
    // Units are \par-complete blocks (the segmenter's invariant): an
    // environment never straddles a feeder-loop iteration, which keeps
    // \halign-style parsers (align, tabular) away from the loop macro.
    // The LAST unit is \end{document}: the run ends through \enddocument
    // (its final \clearpage ships the last partial page).
    this.lines = this.#unitsOf(source);
    this.source = source;
    this.inputState = inputState;
    this.acceptedSnapshotId = inputState?.identity?.snapshotId ?? null;
    this.gen = 0;
    this.ships = [];
    this.labels.clear();
    this.pagePdf.clear();
    this.pageGen.clear();
    this.svgCache.clear();
    this.done = false;
    this.baselineIdentity = baselineIdentity ? Object.freeze({ ...baselineIdentity }) : null;
    this.baselineOutcomeEmitted = false;
    this.baselinePages = null;
    this.certifiedBoundaries = new Map();
    this.certifiedBefore = Infinity;
    this.frontier = null;
    this.#stopPlant();
    this.baselineManifest = null;
    this.baselineOpened = null;
    this.#dropPass();
    this.#resetContents();
    this.rootOutputDir = this.workDir;
    this.waveFromPage = 1;
    this.waveFromUnit = 0;
    if (this.cut) this.#stopPeers([this.cut.peer]);
    this.cut = null;
    this.unitCounters = new Map();
    this.lineCounters = new Map();
    this.totalRead = false;
    this.waveStartedAt = Date.now();
    this.wavePublishedGen = -1;
    this.waveValidatingGen = -1;
    this.publishedPdf = null;
    this.displayed = new Map();
    this.displayedChangedLast = 0;
    this.displayedPapers = null;
    this.prefixLayers = [];
    this.joiner = null;
    this.joined = null;
    this.#displayChanges();
    this.starting.clear();
    clearTimeout(this.readOnTimer);
    this.readOnTimer = null;
    this.lastShipAt = Date.now();
    this.shownMs = null;
    this.lastRejectReason = null;
    // (the labels TeX defines from the seeded .aux; a chain that boots from
    // a label table has no page to compare a replay's against)
    this.pageLabels = pageWatchCandidates(
      auxWithIncluded(seedFiles?.aux, (name) => includedAux?.[name] ?? null));
    this.pageWatched = new Set(this.pageLabels);
    this.pageReads = new Set();
    this.crefPagesWatched = false;
    // The daemon's path and the work directory go to Lua in a file beside the
    // driver, read by its bare name (TeX starts in the work directory): a
    // path in TeX source breaks on `%`, `#`, a brace or two spaces in a row.
    writeFileSync(path.join(this.workDir, SHIP_BOOT_FILE), [
      '-- Written by the engine next to driver-ship.tex; read once at boot.',
      `dofile(${luaLiteral(path.join(DIR, 'shipd.lua'))})`,
      `function tdom_ship_boot_here() tdom_ship_boot(${this.port}, ${luaLiteral(this.workDir)}, ${this.privatePdf ? 1 : 0}, ${this.rootOnly ? 0 : 1}) end`,
      `TDOM_SHIP_PAGE_LABELS = {${this.pageLabels.map((name) => luaLiteral(name, { slashes: false })).join(',')}}`,
      '',
    ].join('\n'));
    writeFileSync(
      path.join(this.workDir, 'driver-ship.tex'),
      this.#driverSource(preamble, labelSeed, seedFiles?.aux !== undefined)
    );
    for (const ext of SHIP_SEED_EXTENSIONS) {
      rmSync(path.join(this.workDir, `driver-ship.${ext}`), { force: true });
    }
    // Prefer the converged canonical files verbatim. In particular,
    // hyperref stores destination names and link metadata in the additional
    // fields of \newlabel; synthesizing only value/page silently changes the
    // painted color/link state even when extracted text is identical.
    for (const [ext, content] of Object.entries(seedFiles ?? {})) {
      if (!SHIP_SEED_EXTENSIONS.includes(ext)) continue;
      writeFileSync(path.join(this.workDir, `driver-ship.${ext}`), content);
    }
    // contents seeds: \tableofcontents & friends read these ONCE at their
    // position in the run — the caller provides converged content (the
    // engine's #computeToc output, or a previous authority's files)
    for (const [ext, content] of Object.entries(contents ?? {})) {
      if (seedFiles?.[ext] !== undefined) continue;
      writeFileSync(path.join(this.workDir, `driver-ship.${ext}`), content);
    }
    // Which of these files the baseline run opens for writing is read from
    // their times once it has ended (#outputsOpened). A seed the run only
    // reads keeps the time it is given here.
    this.seedTimes = new Map();
    for (const name of readdirSync(this.workDir)) {
      if (!/^driver-ship\.[A-Za-z0-9]+$/.test(name) || name === 'driver-ship.tex') continue;
      const file = path.join(this.workDir, name);
      try {
        utimesSync(file, SEED_TIME, SEED_TIME);
        this.seedTimes.set(name, statSync(file).mtimeMs);
      } catch { /* not there to be read either */ }
    }
    // --shell-escape: package.loadlib (the fork shim) is blocked in
    // restricted mode, same reason the resident root runs unrestricted
    const includeDirs = includeDirectories(this.source);
    for (const dir of includeDirs) mkdirSync(path.join(this.workDir, dir), { recursive: true });
    // The files of \include the seeded .aux reads are the ones written with
    // it. One left here by an earlier run of another text is not among them.
    const includedFiles = includedAuxFiles(this.source);
    if (includedAux) {
      for (const name of includedFiles) {
        const file = path.join(this.workDir, name);
        if (typeof includedAux[name] === 'string') writeFileSync(file, includedAux[name]);
        else rmSync(file, { force: true });
      }
    }
    this.root = spawn('lualatex', ['--shell-escape', ...(this.privatePdf ? ['-synctex=1'] : []), '-interaction=nonstopmode', 'driver-ship.tex'], {
      cwd: this.workDir,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...withProjectInputs(process.env, {
          docDir: this.docDir,
          sourceDir: this.sourceDir,
          overlayDir: inputState ? this.inputMirrorDir : this.overlayDir,
        }),
        TDOM_SHIP_INCLUDE_DIRS: includeDirs.join('\n'),
        TDOM_SHIP_INCLUDE_AUX: includedFiles.join('\n'),
      },
    });
    let log = '';
    this.root.stdout.on('data', (d) => {
      log += d;
      if (log.length > 65536) log = log.slice(-32768);
    });
    this.root.stderr.on('data', (d) => (log += d));
    this.rootLog = () => log;
    this.root.on('exit', (code) => {
      // a clean exit is the normal end of a run (completion is signaled by
      // the feeder peer's socket close); only a crash is an error
      if (!this.done && !this.disposed && code !== 0) {
        this.err = new Error(`shipping root exited (${code})`);
        if (this.gen === 0) {
          this.#emitBaselineOutcome({
            outcome: 'FAILED_DETERMINISTIC',
            failureClass: 'root-exit',
            error: this.err.message,
          });
        }
      }
    });
  }

  #emitBaselineOutcome(event) {
    if (this.baselineOutcomeEmitted) return false;
    this.baselineOutcomeEmitted = true;
    this.onBaselineOutcome?.({
      ...event,
      ...this.baselineIdentity,
      chainId: this.chainId,
      baselineGeneration: 0,
    });
    return true;
  }

  /**
   * Apply a new source. Returns {mode:'resumed', fromPage} when a checkpoint
   * covers the edit, {mode:'reboot-needed'} when the change reaches page-1
   * material (caller decides: full reboot or cold canonical only).
   */
  /**
   * `source` is one plain edit of one replay unit away from the chain's
   * current source: resume() can replay it without a reboot. Pacing asks
   * this before it lets a held keystroke wait for the next one
   * (tex64-internal #72).
   */
  replayableFrom(source) {
    if (source === this.source) return true;
    if (!this.source || !plainReplayEdit(this.source, source)) return false;
    return singleReplayUnit(this.lines, this.#unitsOf(source)) !== null;
  }

  resume(newSource, nextInputState = null) {
    if (this.gen === 0 && this.baselinePages === null) {
      this.lastRejectReason = 'baseline-not-certified';
      return { mode: 'reboot-needed', reason: 'baseline-not-certified' };
    }
    if (this.lineageBroken) {
      // (pages were set from values the outputs have left: #breakLineage)
      this.lastRejectReason = 'outputs-left-baseline';
      return { mode: 'reboot-needed', reason: 'outputs-left-baseline' };
    }
    const rootChanged = this.source !== newSource;
    const dependencyContent = (state) => JSON.stringify((state?.dependencies ?? [])
      .map((entry) => [entry.projectPath, entry.hash]));
    const dependencyChanged = dependencyContent(this.inputState) !== dependencyContent(nextInputState ?? this.inputState);
    const hasInputEvidence = !!nextInputState?.changes && (
      nextInputState.changes.unknown || nextInputState.changes.changed.length ||
      nextInputState.changes.removed.length
    );
    let dependencyUnit = null;
    if (rootChanged && hasInputEvidence) {
      this.lastRejectReason = 'mixed-source-dependency-edit';
      return { mode: 'reboot-needed', reason: 'mixed-source-dependency-edit' };
    }
    if (nextInputState && !rootChanged && dependencyChanged) {
      dependencyUnit = this.#dependencyReplayUnit(newSource, nextInputState);
      if (dependencyUnit === null) {
        this.lastRejectReason = 'dependency-reboot-required';
        return { mode: 'reboot-needed', reason: 'dependency-reboot-required' };
      }
    } else if (nextInputState && !rootChanged && hasInputEvidence) {
      this.lastRejectReason = 'dependency-change-unobserved';
      return { mode: 'reboot-needed', reason: 'dependency-change-unobserved' };
    } else if (nextInputState && rootChanged && dependencyChanged) {
      this.lastRejectReason = 'mixed-source-dependency-edit';
      return { mode: 'reboot-needed', reason: 'mixed-source-dependency-edit' };
    }
    if (rootChanged && !plainReplayEdit(this.source, newSource)) {
      this.lastRejectReason = 'non-plain-edit';
      return { mode: 'reboot-needed', reason: 'non-plain-edit' };
    }
    const newLines = this.#unitsOf(newSource);
    const certifiedUnit = dependencyUnit === null ? singleReplayUnit(this.lines, newLines) : dependencyUnit - 1;
    if (dependencyUnit === null && certifiedUnit === null) {
      this.lastRejectReason = 'unit-boundary-changed';
      return { mode: 'reboot-needed', reason: 'unit-boundary-changed' };
    }
    let first = 0;
    while (
      first < this.lines.length &&
      first < newLines.length &&
      this.lines[first] === newLines[first]
    ) {
      first++;
    }
    if (dependencyUnit === null && first >= this.lines.length && newLines.length === this.lines.length) {
      if (nextInputState) {
        this.inputState = nextInputState;
        this.acceptedSnapshotId = nextInputState.identity.snapshotId;
      }
      return { mode: 'unchanged' };
    }
    const firstChanged = dependencyUnit ?? first + 1; // 1-based
    if (dependencyUnit === null && certifiedUnit + 1 !== firstChanged) {
      this.lastRejectReason = 'unit-certificate-mismatch';
      return { mode: 'reboot-needed', reason: 'unit-certificate-mismatch' };
    }
    let lastChanged = firstChanged;
    if (dependencyUnit === null) {
      let same = 0;
      while (same < newLines.length - firstChanged &&
          newLines[newLines.length - 1 - same] === this.lines[this.lines.length - 1 - same]) same++;
      lastChanged = Math.max(firstChanged, newLines.length - same);
    }
    // the newest checkpoint whose consumed-line cursor is strictly before
    // the first changed line can replay the tail exactly
    const rootCheckpoint = this.checkpoints.get(0);
    let best = rootCheckpoint?.alive
      ? { page: 0, nline: 0, gen: rootCheckpoint.gen }
      : null;
    for (const s of this.ships) {
      if (s.gen !== undefined && s.nline < firstChanged && this.checkpoints.get(s.page)?.alive) {
        if (!best || s.page > best.page) best = s;
      }
    }
    if (!best) return { mode: 'reboot-needed', firstChanged };
    const bestOld = !!this.checkpoints.get(best.page)?.old;
    // The last certified boundary before every edit since that run: this
    // replay passes it again, and leaves a process waiting there.
    this.certifiedBefore = Math.min(this.certifiedBefore, firstChanged);
    let frontierPage = 0;
    if (!this.rootOnly) for (const [page, nline] of this.certifiedBoundaries) {
      if (nline < this.certifiedBefore && page > best.page && page > frontierPage) frontierPage = page;
    }
    let inputStage = null;
    if (dependencyUnit !== null) {
      try {
        inputStage = this.#stageInputState(nextInputState);
      } catch {
        this.lastRejectReason = 'dependency-mirror-failed';
        return { mode: 'reboot-needed', reason: 'dependency-mirror-failed' };
      }
    }
    // A contents pass reads on while the text it has still to read is the
    // one it started with (SNEED stops it at the first unit edited since).
    if (this.pass) {
      if (dependencyUnit !== null || inputStage || this.pass.served >= firstChanged) this.#dropPass();
      else this.pass.editedFrom = Math.min(this.pass.editedFrom, firstChanged);
    }
    // kill everything in the stale tail
    clearTimeout(this.waveDeadlineTimer);
    this.waveDeadlineTimer = null;
    for (const [page, peer] of [...this.checkpoints]) {
      if (page > best.page) {
        peer.send('DIE\n');
        this.checkpoints.delete(page);
      }
    }
    const old = this.rootPeer;
    this.rootPeer = null; // a superseded feeder's close is not completion
    this.#stopPlant();
    const joiner = this.joiner;
    this.joiner = null;
    this.joined = null;
    if (this.cut) {
      this.#stopPeers([this.cut.peer]);
      this.cut = null;
    }
    clearTimeout(this.readOnTimer);
    this.readOnTimer = null;
    this.keyAt = this.heldKeyAt;
    this.heldKeyAt = 0;
    const inputsChanged = dependencyUnit !== null || !!inputStage;
    if (this.overtaken) this.overtaken.changedAfter = Math.max(this.overtaken.changedAfter, lastChanged);
    const readsOn = this.#overtake(old, joiner, inputsChanged, lastChanged);
    // (no process has read the text of now from its first edited unit on)
    for (const unit of [...this.lineCounters.keys()]) {
      if (inputsChanged || unit >= firstChanged) this.lineCounters.delete(unit);
    }
    if (!readsOn && joiner?.alive) {
      joiner.send('DIE\n');
      if (joiner.pid) {
        try { process.kill(joiner.pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
    if (!readsOn && old?.alive) {
      old.send('DIE\n');
      // a feeder deep inside typesetting reads the socket only at its next
      // SNEED — kill it outright so the wave preempts instantly
      if (old.pid) {
        try { process.kill(old.pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
    // The run an earlier replay left is what this one is told to meet
    // (after #overtake: the replay overtaken now was told of the other).
    const left = this.candidate;
    this.candidate = null;
    if (left && left.epoch === this.displayEpoch && !inputsChanged && this.rejoin && this.privatePdf) {
      left.changedAfter = Math.max(left.changedAfter, lastChanged);
      this.#standOn(left);
    }
    // (a replay from before the pages that read the contents files sets
    // them itself, from the files of now, and every process after it is
    // its own: none is left for the layer to stand over)
    if (!bestOld) this.contentsLayer = null;
    if (inputStage) {
      try {
        this.#commitInputStage(inputStage);
      } catch {
        this.lastRejectReason = 'dependency-mirror-failed';
        return { mode: 'reboot-needed', reason: 'dependency-mirror-failed' };
      }
    }
    // (the text a unit no longer has: no process left alive reads it, and
    // the pages still showing it map to no source any more)
    if (this.privatePdf && dependencyUnit === null) {
      for (let unit = firstChanged; unit <= lastChanged; unit++) {
        const before = this.lines[unit - 1];
        if (before === undefined || before === newLines[unit - 1]) continue;
        const name = `u${unit}-${createHash('md5').update(before).digest('hex')}.tex`;
        // (an overtaken replay may read it yet: removed when that one has gone)
        if (this.overtaken) this.overtaken.feed.push({ unit, name });
        else try { rmSync(path.join(this.workDir, 'feed', name), { force: true }); } catch { /* held: stays */ }
      }
    }
    this.lines = newLines;
    this.source = newSource;
    if (nextInputState) {
      this.inputState = nextInputState;
      this.acceptedSnapshotId = nextInputState.identity.snapshotId;
    }
    this.displayedChangedLast = Math.max(this.displayedChangedLast, lastChanged);
    this.gen++;
    if (bestOld) this.oldGens.add(this.gen);
    this.#sweepSoon();
    this.frontier = frontierPage ? { page: frontierPage, gen: this.gen, state: 'pending' } : null;
    this.ships = this.ships.filter((s) => s.page <= best.page);
    for (const [page] of [...this.pagePdf]) {
      if (page > best.page) {
        this.pagePdf.delete(page);
        this.pageGen.delete(page);
      }
    }
    this.done = false;
    this.lastRejectReason = null;
    const peer = this.checkpoints.get(best.page);
    this.rootOutputDir = path.join(this.workDir, `ship-g${this.gen}-root-from-${best.page}`);
    this.waveFromPage = best.page + 1;
    this.wavePrefixPage = best.page;
    this.waveFromUnit = best.nline ?? 0;
    this.waveStartedAt = Date.now();
    this.lastShipAt = this.waveStartedAt;
    this.nextStartsAt = this.waveStartedAt;
    // Sample the known tail within its available budget before forking.
    // Creating and then immediately retiring every page checkpoint forces
    // the replay root to copy the same font heap over and over.
    const slots = Math.max(0, this.checkpointLimit() - distinctCheckpointPeerCount(this.checkpoints) - (frontierPage ? 1 : 0));
    const stride = slots > 0 ? Math.max(1, Math.ceil((this.baselinePages - best.page) / slots)) : 0;
    // Where this replay may meet the run on display: its boundaries from
    // here on, each with the state that run stood in there, the tokens it
    // held and the page it had shipped (shipd.lua tdom_ship_after compares).
    const meets = [];
    if (this.rejoin && this.privatePdf && this.publishedPdf) {
      for (const [page, ship] of this.displayed) {
        if (page > best.page && page < this.baselinePages && ship.state && ship.held && ship.content) {
          meets.push(`${page}:${ship.nline}:${ship.state}:${ship.held}:${ship.content}`);
        }
      }
    }
    this.starting.add(this.gen);
    const cutFrom = meets.length && !inputsChanged ? this.#cutFrom(best.page) : 0;
    if (cutFrom) this.cutWaves.asked++;
    peer.send(`RESUME ${this.gen} ${stride} ${frontierPage} ${this.displayedChangedLast} ${meets.join(',') || '-'} ${cutFrom}` +
      `${this.#contentsFor(best.nline ?? 0)}\n`);
    const cutoffMs = this.waveCutoffMs();
    const deadlineGen = this.gen;
    this.waveDeadlineTimer = setTimeout(() => {
      this.waveDeadlineTimer = null;
      if (this.disposed || this.gen !== deadlineGen || this.wavePublishedGen === deadlineGen) return;
      // The compile of this text was held back for the replay until now
      // (shipping-manager.js). From here it runs beside the replay, and the
      // paper that is complete first is shown: the replay goes on as it
      // was, and its wave is announced when it is sound, as any wave is.
      this.overdueGen = deadlineGen;
      this.#reportWaveOutcome('overdue');
    }, cutoffMs);
    this.waveDeadlineTimer.unref?.();
    return { mode: 'resumed', fromPage: best.page + 1, firstChanged };
  }

  /** Lazy per-page SVG of a shipped page. */
  async pageSVG(page, pdf = this.pdfOfPage(page)) {
    if (!pdf || !existsSync(pdf)) return null;
    // (by the PDF it is drawn from: a page a wave left as it stood is not
    // drawn again)
    const key = `${pdf}\n${page}`;
    const hit = this.svgCache.get(key);
    if (hit) return hit;
    // Visible pages are requested concurrently.  A shared driver-ship.svg
    // made page N and N+1 overwrite each other before readFileSync, which
    // either cancelled the atomic batch or returned the wrong page.
    const svgPath = path.join(path.dirname(pdf), `driver-ship-g${this.gen}-p${page}.svg`);
    await execFileP('pdftocairo', pdfPageSvgArgs(page, pdf, svgPath), { timeout: 30_000 });
    const svg = readFileSync(svgPath, 'utf8');
    this.svgCache.set(key, svg);
    if (this.svgCache.size > 200) {
      this.svgCache.delete(this.svgCache.keys().next().value);
    }
    return svg;
  }

  // Tags in the replay PDF name its private input mirror and byte-exact
  // body slices. Map only those inputs back to their accepted source.
  async editSourceRows(page) {
    const pdf = this.publishedPdf ? this.pdfOfPage(page) : null, state = this.inputState, gen = this.gen;
    if (!pdf || !state || state.source !== this.source || this.wavePublishedGen !== gen) return null;
    const sidecar = pdf.slice(0, -4) + '.synctex.gz';
    if (!existsSync(sidecar)) return null;
    const [sheet, info] = await Promise.all([
      readSyncTeXSourcePage(sidecar, page),
      execFileP('pdfinfo', ['-box', '-f', String(page), '-l', String(page), pdf], { timeout: 5000 }),
    ]);
    if (!sheet || this.pdfOfPage(page) !== pdf || this.gen !== gen || this.inputState !== state) return null;
    // Raw SyncTeX coordinates describe the uncropped, unrotated sheet.
    const box = name => info.stdout.match(new RegExp('^Page\\s+' + page + ' ' + name + ':\\s*(.+)$', 'm'))?.[1].trim();
    const media = box('MediaBox'), crop = box('CropBox');
    if (!media || media !== crop || !/^0\.00\s+0\.00\s/.test(media) || box('rot') !== '0') return null;
    const deps = new Map(state.dependencies.filter(d => d.readPathSafe && d.projectPath)
      .map(d => [path.join(this.inputMirrorDir, d.projectPath), { file: d.actualPath, offset: 0 }]));
    const start = documentBounds(this.source).body.start;
    let offset = this.source.slice(0, start).split('\n').length - 1;
    const offsets = this.lines.map(unit => {
      const before = offset;
      offset += unit.split('\n').length - 1;
      return before;
    });
    const pageTags = new Set();
    for (const line of sheet.lines) {
      const match = /^[h(](\d+),/.exec(line);
      if (match) pageTags.add(Number(match[1]));
    }
    const sourceInputs = new Map();
    for (const tag of pageTags) {
      const input = sheet.inputs.get(tag);
      if (!input) continue;
      const dep = deps.get(originalSearchInput(input));
      if (dep) { sourceInputs.set(tag, dep); continue; }
      const name = path.relative(this.workDir, input).split(path.sep).join('/');
      const feed = /^(?:(?:ship-g\d+-(?:root-from-|ck)\d+\/)?feed-u([1-9]\d*)|feed\/u([1-9]\d*)-[0-9a-f]{32})\.tex$/.exec(name);
      const index = feed ? Number(feed[1] ?? feed[2]) - 1 : -1;
      // The final unit is the generated end-document command. A prefix
      // checkpoint can refer back to an earlier branch's feed file.
      if (index >= 0 && index < this.lines.length - 1 && existsSync(input) &&
          readFileSync(input, 'utf8') === this.lines[index]) {
        sourceInputs.set(tag, { file: state.sourceFile, offset: offsets[index] });
      }
    }
    return sourceBoxesOnPage(sheet, { sourceInputs, page, startLine: 1, endLine: Infinity });
  }

  #certifyBoundaries() {
    this.certifiedBoundaries = new Map(this.ships.map((ship) => [ship.page, ship.nline]));
    this.certifiedBefore = Infinity;
    this.onCertified?.();
  }

  #isFrontier(page, gen) {
    const frontier = this.frontier;
    return !!frontier && frontier.state !== 'void' && frontier.page === page && frontier.gen === gen;
  }

  /** The frontier is usable once the replay shipped its page where the
   * certified run did and its process waits there. */
  #settleFrontier() {
    const frontier = this.frontier;
    if (frontier?.state !== 'shipped') return;
    const peer = this.checkpoints.get(frontier.page);
    if (!(peer?.alive && peer.gen === frontier.gen)) return;
    frontier.state = 'ready';
    if (this.plant?.gen !== frontier.gen) return;
    // A key here is replayed from this process through the page its unit
    // ends on and the next: what the displayed run took for those pages is
    // what that replay is expected to take, until one was measured.
    let through = Infinity;
    for (const [page, ship] of this.displayed) {
      if (ship.nline >= this.plant.unit && page < through) through = page;
    }
    let expected = 0;
    for (let page = frontier.page + 1; page <= through + 1 && expected < Infinity; page++) {
      const ship = this.displayed.get(page);
      if (!ship) break;
      expected += ship.ms ?? Infinity;
    }
    this.shownMs = Number.isFinite(expected) ? expected : null;
    // The process stands at a certified boundary of the current source: from
    // here on it is one of that run's, and its replay has nothing left to do.
    const lineage = this.ships.find((ship) => ship.page === frontier.page)?.gen ?? this.gen;
    peer.plantGen = frontier.gen;
    peer.gen = lineage;
    frontier.gen = lineage;
    this.#stopPlant();
  }

  /**
   * Leave a process just before where the next key is expected, while no
   * key is being typed. The run that certified the document kept two
   * boundaries besides the root, chosen before anyone looked at a page; the
   * first key typed elsewhere replayed from the nearer of them, often from
   * the start. The replay here feeds the unchanged source from the nearest
   * process up to the boundary a key at that place would be told to leave
   * (resume: the last certified boundary before its unit), and stops there.
   * Nothing it ships is shown.
   */
  plantBeforeOffset(offset) {
    if (!this.#plantable()) return false;
    let at = Number(offset) - documentBounds(this.source).body.start;
    if (!(at >= 0)) return false;
    let unit = 0;
    while (unit < this.lines.length - 1 && at >= this.lines[unit].length) at -= this.lines[unit++].length;
    return this.#plantBeforeUnit(unit + 1);
  }

  /** The same for a caret in a file the root reads in its unit `unit`
   * (1-based): a key anywhere in that file is replayed from the boundary
   * before the unit (#dependencyReplayUnit). */
  plantBeforeRootUnit(unit) {
    if (!this.#plantable() || !Number.isInteger(unit) || unit < 1 || unit >= this.lines.length) return false;
    return this.#plantBeforeUnit(unit);
  }

  /** The same for a page in sight when no caret is known: every unit that
   * can stand on that page comes after the boundary two pages above it
   * (TeX has read past a page's last line when it ships the page). A
   * process at the boundary just above the page serves all of it but its
   * first paragraph, and is left as it is. */
  plantBefore(readerPage) {
    if (!this.#plantable()) return false;
    const above = this.certifiedBoundaries.get(Number(readerPage) - 2);
    if (above === undefined) return false;
    // A unit TeX was still reading a whole page later (a chapter read with
    // \include or \input, a long table) stands on this page as well: a key
    // in it is replayed from before that unit, and no process within it
    // serves the page.
    if (this.certifiedBoundaries.get(Number(readerPage) - 1) === above) return this.#plantBeforeUnit(above);
    return this.#plantBeforeUnit(above + 1, Number(readerPage) - 1);
  }

  #plantable() {
    return !(this.rootOnly || this.disposed || this.err || !this.done || this.lineageBroken ||
      this.waveDeadlineTimer || this.baselinePages === null || this.certifiedBefore !== Infinity ||
      this.ships.length !== this.baselinePages);
  }

  #plantBeforeUnit(firstUnit, servedUpTo = 0) {
    let page = 0;
    for (const [at, nline] of this.certifiedBoundaries) {
      if (nline < firstUnit && at > page) page = at;
    }
    if (page < 1) return false;
    if (this.plant) {
      // (the caret moved on before the last one stood: only the newest place counts)
      if (this.plant.page === page) return false;
      this.#stopPlant();
    }
    let base = -1;
    for (const [at, peer] of this.checkpoints) {
      if (!peer.alive || at > Math.max(page, servedUpTo)) continue;
      // (a process already stands there, or one page short of it)
      if (at >= page - 1) return false;
      if (at > base) base = at;
    }
    if (base < 0) return false;
    this.#sweepSoon();
    const gen = ++this.plantSeq;
    if (this.checkpoints.get(base).old) this.oldGens.add(gen);
    this.plant = { gen, page, root: null, unit: firstUnit };
    this.frontier = { page, gen, state: 'pending' };
    this.starting.add(gen);
    this.checkpoints.get(base).send(`RESUME ${gen} 0 ${page} 0 - 0${this.#contentsFor(this.#nlineAt(base))}\n`);
    return true;
  }

  #stopPlant() {
    const plant = this.plant;
    if (!plant) return;
    this.plant = null;
    if (this.frontier?.gen === plant.gen && this.frontier.state !== 'ready') this.frontier = null;
    const root = plant.root;
    if (!root?.alive) return;
    root.send('DIE\n');
    if (root.pid) {
      try { process.kill(root.pid, 'SIGKILL'); } catch { /* gone */ }
    }
  }

  #resetContents() {
    // The run whose outputs a replay's are compared with: the boot run,
    // until a replay moved page numbers alone (#rebaseOnMoved).
    this.baselineDir = this.workDir;
    this.rebases = 0;
    // The units in which the document reads its contents files, by
    // extension ({ first, last }), as its runs reported them (SCONT); how
    // often the boot run did; the files read by a route that does not report.
    this.contentsReads = new Map();
    this.bootContentsReads = new Map();
    this.contentsUntracked = new Set();
    // Labels and TikZ positions whose line in the .aux has left the value
    // the processes hold (read at \begin{document} of the boot run): the
    // pages are sound while nothing reads them.
    this.driftedPages = new Set();
    this.driftedMarks = new Set();
    // The units that read a contents file replaced since the chain
    // started ({ first, last }), and the generations whose processes read
    // them before: what those hold of these pages is the files of then.
    this.contentsStale = null;
    this.oldGens = new Set();
    this.contentsOwed = null; // { first, last }: units whose pages on display are still those
    this.contentsLayer = null; // { pdf, from, upTo }: those pages, set from the files of now
    this.contentsPasses = { started: 0, landed: 0 };
    this.pass = null; // the replay setting them (#startContentsPass)
    this.lineageBroken = false;
  }

  /** Every time the boot run opened a contents file it said so (SCONT): the
   * log names each file TeX opened. A file read more often than reported is
   * read by a route the report does not see, and stays as the boot run
   * found it (#rebaseOnMoved refuses). */
  #checkContentsReads() {
    let log = null;
    try {
      log = readFileSync(path.join(this.workDir, 'driver-ship.log'), 'latin1').replace(/\r?\n/g, '');
    } catch { /* not known: nothing is taken as reported */ }
    for (const ext of ['toc', 'lof', 'lot']) {
      const opened = log === null
        ? -1
        : (log.match(new RegExp(`\\((?:[^()\\s]*/)?driver-ship\\.${ext}(?![A-Za-z0-9])`, 'g')) ?? []).length;
      if (opened !== (this.bootContentsReads.get(ext) ?? 0)) this.contentsUntracked.add(ext);
    }
  }

  /** The unit a process waiting at `page` stood in. */
  #nlineAt(page) {
    if (page === 0) return 0;
    return this.certifiedBoundaries.get(page) ?? this.ships.find((ship) => ship.page === page)?.nline ?? Infinity;
  }

  /** What a replay forked in unit `nline` is told of the contents files it
   * has still to read: the ones of the run the outputs are compared with
   * now (shipd.lua take_contents), where that is no longer the boot run. */
  #contentsFor(nline) {
    if (this.baselineDir === this.workDir) return '';
    const exts = [...this.contentsReads].filter(([, reads]) => nline < reads.first).map(([ext]) => ext);
    return exts.length ? ` ${path.basename(this.baselineDir)} ${exts.join(',')}` : '';
  }

  /** A generation whose processes read the contents files before they were
   * replaced holds those pages as the files of then set them: they are
   * shown from the pass that set them again. (A generation forked before
   * the first of them reads the files of now: #contentsFor.) */
  #contentsOver(gen = this.gen) {
    return this.contentsLayer && this.oldGens.has(gen) ? [this.contentsLayer] : [];
  }

  /** Generation `gen` is on display up to unit `nline`: where it read the
   * contents files itself, from the files of now, nothing is owed. */
  #contentsSetBy(gen, nline) {
    if (!this.contentsOwed || this.oldGens.has(gen) || nline <= this.contentsOwed.last) return;
    this.contentsOwed = null;
    this.#dropPass();
  }

  /**
   * A complete replay wrote other page numbers than the run it is compared
   * with, and nothing else: a heading, figure or table went to another
   * page, and its entry in a contents file the document reads changed. The
   * replay's own pages are those of its text; the pages that read the file
   * are not, and they alone are set again (#startContentsPass) instead of
   * the whole document being compiled. From here on the replay's outputs
   * are the ones every run is compared with.
   *
   * Refused, and the wave with it, when the document reads the file where
   * no process stands before it or by a route that does not report, when
   * a label or TikZ position that moved has been read, or when pages have
   * sizes of their own.
   */
  #rebaseOnMoved(manifest, dir = this.rootOutputDir) {
    if (this.lineageBroken || !this.rejoin || !this.privatePdf || this.displayedPapers ||
        typeof this.baselineAux !== 'string' || !this.checkpoints.get(0)?.alive) return false;
    const moved = this.#movedPageNumbers(manifest, dir);
    if (!moved || typeof moved.after.aux !== 'string') return false;
    const exts = Object.keys(moved.after).filter((ext) => ext !== 'aux');
    let first = Infinity;
    let last = 0;
    for (const ext of exts) {
      const reads = this.contentsReads.get(ext);
      if (!reads || reads.first < 1 || this.contentsUntracked.has(ext)) return false;
      first = Math.min(first, reads.first);
      last = Math.max(last, reads.last);
    }
    if (!exts.length || !this.#auxDriftUnread(this.baselineAux, moved.after.aux, false, new Set(exts))) return false;
    const before = this.baselineAux.split('\n');
    const after = moved.after.aux.split('\n');
    for (let index = 0; index < before.length; index++) {
      if (before[index] === after[index]) continue;
      const mark = AUX_MARK.exec(before[index]);
      if (mark) this.driftedMarks.add(mark[1]);
      const label = labelPageParts(before[index]);
      if (label) this.driftedPages.add(label.name);
    }
    this.#dropPass();
    this.baselineManifest = manifest;
    this.baselineAux = moved.after.aux;
    this.baselineDir = dir;
    this.rebases++;
    // Every process that read one of these files holds its pages as the
    // files before set them, and so does every run forked from one.
    this.contentsStale = {
      first: Math.min(first, this.contentsStale?.first ?? Infinity),
      last: Math.max(last, this.contentsStale?.last ?? 0),
    };
    for (const [page, peer] of this.checkpoints) {
      if (this.#nlineAt(page) >= this.contentsStale.first) peer.old = true;
    }
    for (const gen of [this.gen, this.overtaken?.gen, this.candidate?.gen, this.plant?.gen, this.frontier?.gen]) {
      if (gen !== undefined) this.oldGens.add(gen);
    }
    this.contentsOwed = { ...this.contentsStale };
    try { this.onRebased?.({ gen: this.gen, outputs: moved }); } catch { /* a seed for the next compile, no more */ }
    return true;
  }

  /**
   * Set the pages that read the contents files again, from the files of
   * now: a replay beside the one of the text, forked from the newest
   * process that has read none of them. It is told to meet the run on
   * display behind the last unit that reads one; the process ending it
   * there leaves a PDF of the pages up to that boundary (#settlePass). With
   * no boundary to meet (the lists stand at the end of the document) it
   * reads to the end (#settlePassEnd). It reads the text as it stood when
   * it started and is stopped where a later key changed it (SNEED).
   */
  #startContentsPass() {
    const owed = this.contentsOwed;
    if (!owed || this.pass || this.disposed || this.lineageBroken || this.baselinePages === null) return;
    let base = this.checkpoints.get(0)?.alive ? 0 : -1;
    for (const [page, peer] of this.checkpoints) {
      if (peer.alive && !peer.old && page > base && this.#nlineAt(page) < owed.first) base = page;
    }
    if (base < 0) {
      this.#breakLineage();
      return;
    }
    const meets = [];
    for (const [page, ship] of this.displayed) {
      if (page > base && page < this.baselinePages && ship.nline > owed.last && ship.state && ship.held && ship.content) {
        meets.push(`${page}:${ship.nline}:${ship.state}:${ship.held}:${ship.content}`);
      }
    }
    const gen = ++this.plantSeq;
    const pass = {
      gen,
      rebase: this.rebases,
      fromPage: base + 1,
      last: owed.last,
      served: 0, // last unit it was given
      editedFrom: Infinity, // first unit edited since it started
      ships: [],
      root: null,
      joiner: null,
      settling: false,
      startedAt: Date.now(),
      timer: null,
    };
    this.pass = pass;
    this.contentsPasses.started++;
    this.starting.add(gen);
    this.checkpoints.get(base).send(
      `RESUME ${gen} 0 0 ${owed.last} ${meets.join(',') || '-'} 0${this.#contentsFor(this.#nlineAt(base))}\n`);
    // The compile of this text is not hurried while these pages are set
    // again (onRebased). Past the time a wave has it is, beside the pass:
    // the contents are shown from whichever is complete first.
    pass.timer = setTimeout(() => {
      pass.timer = null;
      if (this.pass === pass && !this.disposed) this.onContentsOverdue?.();
    }, this.waveCutoffMs());
    pass.timer.unref?.();
  }

  /** The process ending a contents pass where it met the run on display
   * has gone: its PDF holds the pages up to that boundary. */
  #settlePass(peer) {
    const pass = this.pass;
    if (!pass || pass.settling) return;
    const page = peer.idx;
    const here = pass.ships.find((ship) => ship.page === page);
    const there = this.displayed.get(page);
    const dir = path.join(this.workDir, `ship-g${pass.gen}-join${page}`);
    const pdf = path.join(dir, 'driver-ship.pdf');
    if (this.disposed || pass.rebase !== this.rebases || !here || !there?.state || here.nline !== there.nline ||
        here.state !== there.state || page >= this.baselinePages || here.nline <= pass.last ||
        !this.#outputsStartBaseline(dir)) {
      this.#failPass();
      return;
    }
    pass.settling = true;
    void this.#validateCompletePdf(pdf, page, false).then((valid) => {
      if (this.disposed || this.pass !== pass) return;
      if (valid) this.#landPass(pass, pdf, page);
      else this.#failPass();
    });
  }

  /** A contents pass read to the end of the document: with the page
   * sequence and every output of the run it is compared with reproduced,
   * its PDF is the paper from its first page on. */
  #settlePassEnd() {
    const pass = this.pass;
    if (!pass || pass.settling) return;
    const dir = path.join(this.workDir, `ship-g${pass.gen}-root-from-${pass.fromPage - 1}`);
    const pdf = path.join(dir, 'driver-ship.pdf');
    const manifest = this.#outputManifest(dir);
    if (this.disposed || pass.rebase !== this.rebases ||
        pass.fromPage - 1 + pass.ships.length !== this.baselinePages ||
        !pass.ships.every((ship, index) => ship.page === pass.fromPage + index) ||
        (JSON.stringify(manifest) !== JSON.stringify(this.baselineManifest) && !this.#onlyUnreadDrift(manifest, dir))) {
      this.#failPass();
      return;
    }
    pass.settling = true;
    void this.#validateCompletePdf(pdf, this.baselinePages).then((valid) => {
      if (this.disposed || this.pass !== pass) return;
      if (valid) this.#landPass(pass, pdf, this.baselinePages);
      else this.#failPass();
    });
  }

  /** The pages `pass.fromPage..upTo` are shown from the pass's PDF: over the
   * run on display, and over every run forked behind them (#contentsOver). */
  #landPass(pass, pdf, upTo) {
    this.pass = null;
    clearTimeout(pass.timer);
    this.#stopPeers([pass.joiner, pass.root]); // (the root waits where it met)
    this.contentsPasses.landed++;
    // Nothing is replayed from a process inside these pages that holds
    // them as the files before set them (one after them is shown under
    // the layer: #contentsOver).
    const inside = (page, gen) => page >= pass.fromPage && page < upTo && this.oldGens.has(gen);
    for (const [page, peer] of [...this.checkpoints]) {
      if (!peer.old || page < pass.fromPage || page >= upTo) continue;
      this.checkpoints.delete(page);
      this.#stopPeers([peer]);
    }
    if (this.plant && inside(this.plant.page, this.plant.gen)) this.#stopPlant();
    if (this.frontier && inside(this.frontier.page, this.frontier.gen)) this.frontier = null;
    const layer = { pdf, from: pass.fromPage, upTo, contents: true };
    const over = (layers) => [layer, ...layers.filter((other) => !other.contents)];
    this.contentsLayer = layer;
    this.contentsOwed = null;
    this.prefixLayers = over(this.prefixLayers);
    if (this.candidate) this.candidate.prefixLayers = over(this.candidate.prefixLayers);
    if (this.overtaken) {
      this.overtaken.prefixLayers = over(this.overtaken.prefixLayers);
      if (this.oldGens.has(this.overtaken.gen)) this.overtaken.contents = [layer];
    }
    // (what the next replay is told these pages show, and stood in)
    for (const ship of pass.ships) {
      if (ship.page > upTo) break;
      for (const shown of [this.displayed.get(ship.page), this.ships.find((other) => other.page === ship.page)]) {
        if (shown && shown.nline === ship.nline) {
          shown.state = ship.state;
          shown.content = ship.content;
          shown.held = ship.held;
        }
      }
    }
    this.#sweepSoon();
    // (the generation on its way shows them with its own wave)
    if (this.wavePublishedGen !== this.gen || this.lastRejectReason !== null) return;
    const changedPages = [];
    for (let at = layer.from; at <= upTo; at++) changedPages.push(at);
    this.onWave?.({
      pages: Array.from({ length: this.baselinePages }, (_, index) => index + 1),
      changedPages,
      gen: this.gen,
      snapshotId: this.acceptedSnapshotId,
      fromPage: layer.from,
      elapsedMs: Date.now() - pass.startedAt,
      acceptedAt: pass.startedAt,
      deadlineAt: Date.now() + this.visibleCutoffMs(),
      pass: ++this.wavePass,
    });
  }

  #stopPeers(peers) {
    for (const peer of peers) {
      if (!peer?.alive) continue;
      peer.send('DIE\n');
      if (peer.pid) {
        try { process.kill(peer.pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
  }

  /** Stop a contents pass. What it was to set stays owed. */
  #dropPass() {
    const pass = this.pass;
    if (!pass) return;
    this.pass = null;
    clearTimeout(pass.timer);
    this.starting.delete(pass.gen);
    this.#stopPeers([pass.joiner, pass.root]);
    this.#sweepSoon();
  }

  /** The pages that read the contents files did not come out as pages the
   * run on display continues: the outputs are no fixed point of this
   * document yet, and a compile of the whole of it finds one. */
  #failPass() {
    this.#dropPass();
    this.#breakLineage();
  }

  /** Pages of this lineage were set from values its outputs have left. No
   * wave of it is shown any more, the wave of the generation now is taken
   * back as one whose outputs moved, and the next key asks for a chain on
   * the outputs of now (resume: reboot-needed). */
  #breakLineage() {
    if (this.lineageBroken) return;
    this.lineageBroken = true;
    this.contentsOwed = null;
    this.#dropPass();
    this.#stopPlant();
    if (this.gen === 0 || this.lastRejectReason !== null) return;
    clearTimeout(this.waveDeadlineTimer);
    this.waveDeadlineTimer = null;
    this.lastRejectReason = 'output-manifest-changed';
    this.wavePublishedGen = this.gen;
    if (this.joined) this.joined.settled = true;
    this.#reportWaveOutcome('rejected', this.lastRejectReason);
  }

  checkpointLimit() {
    if (this.rootOnly) return 1;
    const budget = Number(this.checkpointBudget?.() ?? this.maxCheckpoints);
    const configured = Math.max(
      1,
      Math.min(this.maxCheckpoints, Number.isFinite(budget) ? Math.floor(budget) : this.maxCheckpoints)
    );
    // A resumed generation cannot release either its root escape hatch or
    // the certified prefix it forked from.  Temporary resident render pins
    // may reduce the shared allowance below two; preserve correctness and
    // give up the speculative local frontier instead.
    const bases = new Set([0, this.wavePrefixPage]
      .map(page => this.checkpoints.get(page)).filter(Boolean));
    return Math.max(configured, bases.size);
  }

  trimCheckpoints() {
    for (const [page, peer] of this.checkpoints) {
      if (peer.alive === false) this.checkpoints.delete(page);
    }
    const limit = this.checkpointLimit();
    while (distinctCheckpointPeerCount(this.checkpoints) > limit) {
      const pages = [...this.checkpoints.keys()].sort((a, b) => a - b);
      // Root and the last certified prefix base survive until a newer replay
      // has an actual local frontier.  This prevents a keystroke during that
      // handover from falling all the way back to page zero.
      const frontierPage = this.frontier && this.frontier.state !== 'void' ? this.frontier.page : 0;
      const priority = [...new Set([0, frontierPage, this.wavePrefixPage, pages.at(-1)])]
        .filter(page => this.checkpoints.has(page));
      const protectedPeers = new Set();
      for (const page of priority) {
        if (protectedPeers.size >= limit) break;
        protectedPeers.add(this.checkpoints.get(page));
      }
      const candidates = pages.filter(page => !protectedPeers.has(this.checkpoints.get(page)));
      // Where the next key lands is not known, and boundaries arrive one by
      // one. The ones kept are the coarsest of a binary grid (32 before 16
      // before 8 ...; of two alike, the later): what survives a run does
      // not depend on the order its checkpoints reported in, and a resume
      // point stands in the later half of the document.
      let victim;
      let finest = Infinity;
      for (const page of candidates) {
        const level = 31 - Math.clz32(page & -page);
        if (level < finest) { finest = level; victim = page; }
      }
      if (victim === undefined) break;
      const peer = this.checkpoints.get(victim);
      for (const [page, candidate] of [...this.checkpoints]) {
        if (candidate === peer) this.checkpoints.delete(page);
      }
      peer.send('DIE\n');
      if (Number.isInteger(peer.pid) && peer.pid > 0) {
        try { process.kill(peer.pid, 'SIGKILL'); } catch { /* retired child already exited */ }
      }
    }
  }

  info() {
    const retry = this.retryState;
    return {
      gen: this.gen,
      pages: this.ships.length,
      checkpointCount: distinctCheckpointPeerCount(this.checkpoints),
      checkpointLimit: this.checkpointLimit(),
      inputSnapshotId: this.acceptedSnapshotId,
      shipped: [...new Set(this.ships.map((ship) => ship.page))].sort((a, b) => a - b),
      done: this.done,
      error: this.err?.message ?? null,
      waveFromPage: this.waveFromPage,
      // (outputs moved to a replay's; pages that read contents files replaced since)
      rebases: this.rebases,
      contentsOwed: !!this.contentsOwed,
      contentsPasses: { ...this.contentsPasses },
      // (shown, and no replay behind it still reading on to the end)
      waveReady: this.wavePublishedGen === this.gen && !(this.joined?.gen === this.gen && !this.joined.settled),
      waveShown: this.wavePublishedGen === this.gen,
      metAt: this.joined?.gen === this.gen ? this.joined.page : null,
      overtaken: this.overtaken?.gen ?? null,
      overtakenShown: this.overtakenShown ? { ...this.overtakenShown } : null,
      cutShown: this.cutShown ? { ...this.cutShown } : null,
      cutWaves: { ...this.cutWaves },
      leftRun: this.candidate?.gen ?? null,
      baselineReady: this.baselinePages !== null,
      completePdf: this.publishedPdf,
      rejectReason: this.lastRejectReason,
      overdue: this.overdueGen === this.gen,
      frontier: this.frontier ? { page: this.frontier.page, state: this.frontier.state } : null,
      checkpointPages: [...this.checkpoints.keys()].sort((a, b) => a - b),
      waveCutoffMs: this.waveCutoffMs(),
      visibleCutoffMs: this.visibleCutoffMs(),
      retry: retry ? {
        state: retry.state,
        activeAttemptId: retry.activeAttemptId,
        activeChainId: retry.activeChainId,
        consecutiveFailures: retry.consecutiveFailures,
        lastOutcome: retry.lastOutcome,
        lastFailureClass: retry.lastFailureClass,
        lastFailureFingerprint: retry.lastFailureFingerprint,
        cooldownUntil: retry.cooldownUntil,
        lastCertifiedSnapshot: retry.lastCertifiedSnapshot,
        desiredSnapshot: retry.desiredSnapshot,
        recoveryReason: retry.recoveryReason,
      } : null,
    };
  }

  #refuseIfClosed() {
    if (!this.disposed) return;
    const err = new Error('shipping chain closed');
    err.shippingClosed = true;
    throw err;
  }

  /** Once: a second call (the engine's close after a reboot or a retire
   * closed the same chain) waits for the first instead of signalling the
   * root's process group again, whose id may belong to another group by then. */
  close() {
    this.closing ??= this.#close();
    return this.closing;
  }

  async #close() {
    this.disposed = true;
    clearTimeout(this.waveDeadlineTimer);
    this.waveDeadlineTimer = null;
    clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    clearTimeout(this.readOnTimer);
    this.readOnTimer = null;
    clearTimeout(this.pass?.timer);
    void this.pdfReader?.close();
    for (const peer of this.peers) {
      peer.send('DIE\n');
      if (peer.pid) {
        try { process.kill(peer.pid, 'SIGKILL'); } catch { /* gone */ }
      }
      peer.socket.destroy();
    }
    this.peers.clear();
    this.checkpoints.clear();
    if (this.root) {
      try {
        this.root.kill('SIGKILL');
      } catch {
        /* gone */
      }
      if (this.root.pid) {
        try { process.kill(-this.root.pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise((resolve) => server.close(resolve));
    }
    // (no file of this chain is being unlinked once this returns)
    await this.sweeping;
    // (Windows: the chain's directory can be removed once this returns)
    await releasedByProcesses(path.join(this.workDir, 'driver-ship.log'), 3000, path.join(this.workDir, 'tdomfork.so'));
  }
}
