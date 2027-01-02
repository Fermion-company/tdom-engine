// CanonicalRenderer — the exact-output authority.
//
// This layer owns the ONLY definition of "correct display": a real, plain
// lualatex compile of the actual source, run to its aux fixpoint exactly the
// way a user would run it. Everything else in the engine (checkpoint chain,
// JS page builder, glyph display lists) is a provisional preview that this
// layer is allowed to override, never the other way around.
//
// Design constraints, matching the engine's two absolute requirements:
//   - it must NEVER sit on the edit hot path: compiles are debounced,
//     serialized, latest-wins, and run in a child process;
//   - it must converge: after the user stops typing, the newest source is
//     compiled (a compile that was in flight when an edit landed is followed
//     by one more compile of the newest source);
//   - page pixels are produced lazily: the compile makes one PDF, and pages
//     are converted to SVG only when the client actually asks for them
//     (viewport-aware — a 500-page document does not pay 500 pdftocairo
//     runs per keystroke pause);
//   - a failed compile (mid-typing syntax errors) keeps the last good
//     canonical result on screen and reports the TeX error.

import { auxWithIncluded, includedAuxOf, pageNumberOutputsChange, paginationAuxChange } from './shipping-seeds.js';
import { buildSlideMap } from './slide-map.js';
import { projectIndexCommand } from './index-tool.js';
import { awakeNow as processAwakeNow } from './awake-clock.js';
import { execFile, texMainFile, resolveTexPath } from '../proc.js';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { copyFile, readFile, stat } from 'node:fs/promises';
import { createReadStream, createWriteStream } from '../fs.js';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync,
  copyFileSync,
  linkSync,
  renameSync,
  realpathSync,
  statSync,
} from '../fs.js';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { fnv1a } from '../hash.js';
import { withProjectInputs, isPathInside, originalSearchInput } from '../project-inputs.js';
import { preambleFromFolder } from './subfile.js';
import { documentBounds } from '../segmenter.js';
import { mapSourceLines } from '../../web/source-line-map.js';
import { parseFlsFiles, MAX_FLS_INPUTS } from './fls.js';
import { PDF_PAINT_INDEX_VERSION } from './canonical-paint-index.js';
import { PdfReader } from './pdf-reader.js';
import { readSyncTeXSourcePage, sourceBoxesOnPage } from './pdf-source-boxes.js';
import { forgetSyncTeXBatchHelper, prepareSyncTeXBatchHelper, querySyncTeXRange } from './synctex-batch.js';
import {
  parseJumpText, parseJumpTsv, parseJumpRecords, jumpRecords, jumpAnchor, locateJump, indexStartRecords,
  verticalRowAtPoint, locateVerticalSource,
} from './jump-sync.js';
import { drawPagePicture } from './page-picture.js';
import { boxesOf } from '../pdf-boxes.js';
import { CompileAhead } from './compile-ahead.js';
import { readAvailableMemory } from './available-memory.js';

const execFileP = promisify(execFile);
// A pass's SyncTeX is read a line at a time, keeping only what a lookup
// needs: inflated whole, a long document's ran to hundreds of megabytes (the
// reason Jump and the source boxes used to give up past 8 MB compressed,
// e.g. a 389-page book, while the status mark was green).
const SYNCTEX_MAX_INFLATED_BYTES = 2 * 1024 * 1024 * 1024;

/** Calls onLine for each line of a (gzipped) SyncTeX file; false when it could not be read through. */
async function eachSyncTeXLine(file, onLine) {
  const raw = createReadStream(file);
  const input = /\.gz$/i.test(file) ? raw.pipe(createGunzip()) : raw;
  // (an unreadable or truncated file ends the iteration below with its error)
  if (input !== raw) raw.on('error', error => input.destroy(error));
  const lines = createInterface({ input, crlfDelay: Infinity });
  let bytes = 0;
  try {
    for await (const line of lines) {
      bytes += line.length + 1;
      if (bytes > SYNCTEX_MAX_INFLATED_BYTES) return false;
      if (onLine(line) === false) return false;
    }
    return true;
  } finally {
    lines.close();
    raw.destroy();
  }
}

/**
 * What Jump reads of a pass's SyncTeX for the inputs `wanted` accepts (paths
 * resolved against `baseDir`): every box, since a record's place is the box
 * around it, and those inputs' records, as parseJumpRecords reads them. Null
 * when the file cannot be read through or is not a form Jump reads.
 */
export async function readJumpRecordsOf(synctexFile, baseDir, wanted) {
  const tags = new Set();
  const kept = [];
  const read = await eachSyncTeXLine(synctexFile, row => {
    const declared = /^Input:(\d+):(.+)$/.exec(row);
    if (declared) {
      if (wanted(resolveTexPath(baseDir, declared[2]))) tags.add(declared[1]);
    } else if (/^[xgk$r]/.test(row) && !tags.has(/^.(\d+),/.exec(row)?.[1])) {
      return; // another input's record
    }
    kept.push(row);
  });
  return read ? parseJumpRecords(kept.join('\n'), baseDir) : null;
}

/**
 * A pass's SyncTeX as parseSyncTeXSourceBoxes reads it for one page: that
 * page, every page's bounds, every input and the header. Null when the file
 * cannot be read through.
 */
export async function readSyncTeXForPage(synctexFile, page) {
  const kept = [];
  let otherPage = false;
  const read = await eachSyncTeXLine(synctexFile, row => {
    const opening = /^\{(\d+)$/.exec(row);
    if (opening) otherPage = Number(opening[1]) !== page;
    else if (row.startsWith('}')) otherPage = false;
    else if (otherPage && !row.startsWith('Input:')) return;
    kept.push(row);
  });
  return read ? kept.join('\n') : null;
}

// LuaTeX writes each form XObject (\saveboxresource, and the fadings pgf
// declares for tcolorbox's `most`) as a sheet that opens with the number of
// the page then being built and closes with another number (`}0`). The
// synctex CLI's edit query reads the first sheet with the page's number, so
// on such a page every click resolved into the form's source (for `most`,
// pgflibraryfadings.code.tex on page 1) and Jump fell back to the start of
// the paragraph (#149). Forward queries are not affected.

/**
 * Passes a (gzipped) SyncTeX file's text, form sheets left out, to `write`
 * one chunk of whole lines at a time. Resolves how many form sheets there
 * were, or -1 when sheets nest, a close has no open, or the file is too
 * large. Without `write` it stops at the first form sheet.
 */
async function eachSyncTeXTextOutsideForms(file, write = null) {
  const raw = createReadStream(file);
  const input = /\.gz$/i.test(file) ? raw.pipe(createGunzip({ chunkSize: 64 * 1024 })) : raw;
  // (an unreadable or truncated file ends the iteration below with its error)
  if (input !== raw) raw.on('error', error => input.destroy(error));
  input.setEncoding('utf8');
  const marks = /^(?:\{(\d+)|\}(\d*))\r?$/gm;
  let carry = '', page = null, sheet = [], forms = 0, bytes = 0;
  const take = (text, kept) => {
    let from = 0;
    marks.lastIndex = 0;
    for (let mark; (mark = marks.exec(text));) {
      const end = Math.min(text.length, mark.index + mark[0].length + 1);
      if (mark[1] !== undefined) {
        if (page !== null) return false;
        kept?.push(text.slice(from, mark.index));
        page = mark[1];
        if (kept) sheet = [text.slice(mark.index, end)];
      } else {
        if (page === null) return false;
        if (mark[2] && mark[2] !== page) forms++;
        else kept?.push(...sheet, text.slice(from, end));
        page = null;
        sheet = [];
      }
      from = end;
    }
    if (kept) (page === null ? kept : sheet).push(text.slice(from));
    return true;
  };
  try {
    for await (const chunk of input) {
      bytes += chunk.length;
      if (bytes > SYNCTEX_MAX_INFLATED_BYTES) return -1;
      const text = carry + chunk;
      const cut = text.lastIndexOf('\n') + 1;
      carry = text.slice(cut);
      const kept = write ? [] : null;
      if (!take(text.slice(0, cut), kept)) return -1;
      if (!write && forms) return forms;
      if (kept?.length) await write(kept.join(''));
    }
    const kept = write ? [] : null;
    if (!take(carry, kept) || page !== null) return -1;
    if (kept?.length) await write(kept.join(''));
    return forms;
  } finally {
    raw.destroy();
  }
}

/**
 * Writes `target` (gzipped) as `synctexFile` without its form sheets. False,
 * writing nothing, when it has none or its sheets are not in order.
 */
export async function writeSyncTeXWithoutForms(synctexFile, target) {
  if (await eachSyncTeXTextOutsideForms(synctexFile) <= 0) return false;
  const part = `${target}.part`;
  // Level 1: a 389-page book's 44 MB inflated in about a tenth of a second,
  // to about the size of the SyncTeX it comes from.
  const gzip = createGzip({ level: 1 });
  const written = pipeline(gzip, createWriteStream(part));
  written.catch(() => {}); // settled below; a failed write also stops the copy
  const write = text => {
    if (gzip.destroyed) throw new Error('SyncTeX copy was not written');
    return gzip.write(text) || Promise.race([once(gzip, 'drain'), written]);
  };
  let forms = -1;
  try {
    forms = await eachSyncTeXTextOutsideForms(synctexFile, write);
  } finally {
    if (forms > 0) gzip.end();
    else gzip.destroy();
    await written.catch(() => { forms = -1; });
    if (forms <= 0) rmSync(part, { force: true });
  }
  if (forms <= 0) return false;
  renameSync(part, target);
  return true;
}
const MAX_PASSES = 3;
const AUX_FILES = ['canon.aux', 'canon.toc', 'canon.lof', 'canon.lot', 'canon.out'];
// How long a chapter's next compile waits at the end of its preamble for an
// edit, holding what a preamble holds: a minute with 2 GB of memory free as
// it begins to wait (`free`, bytes), more or less as more or less is. Where
// the system does not say how much is free then, the least: it is held for
// minutes, and what was free some other time says nothing of them.
export const aheadKeepMs = free => (typeof free === 'number' && free > 0
  ? Math.min(240_000, Math.max(20_000, 60_000 * free / 2 ** 31)) : 20_000);
// chapters whose aux family is kept while another one is live (a few KB each)
const MAX_WINDOW_AUX = 64;
const MAX_CARRIED_BYTES = 256 * 1024;
// how long a compile whose preamble is read waits for text the host has announced
const TEXT_TO_COME_MS = 15_000;
const SVG_CACHE_MAX = 400; // pages kept as SVG strings (LRU)
// Keep the latest result plus three predecessors. A browser may still be
// presenting generation N while generation N+1 is compiling/loading; those
// pixels must continue to resolve against generation N's PDF and SyncTeX.
// The fixed window prevents a long editing session from retaining files
// without bound.
const GENERATION_MAX = 4;
const BUILD_SEED_EXTENSIONS = ['aux', 'toc', 'lof', 'lot', 'out'];
// Aux family of the last promoted compile per project, kept across engine
// restarts (the app's workDir persists). `.json`, so neither the start-up
// sweep nor the mutable-artifact cleanup (MUTABLE_COMPILE_ARTIFACT) sees it.
const PROJECT_SEED_DIR = 'aux-seeds';
const PROJECT_SEED_VERSION = 1;
const PROJECT_SEED_MAX_FILES = 64;
const PROJECT_SEED_MAX_BYTES = 32 * 1024 * 1024;
// the same of each chapter of a long document (#keepWindowSeed), in a folder of its own
const WINDOW_SEED_DIR = 'windows';
const WINDOW_SEED_MAX_FILES = 256;

// the newest `most` of a folder's seed files
function pruneSeeds(dir, most) {
  const names = readdirSync(dir).filter((name) => name.endsWith('.json'));
  if (names.length <= most) return;
  const byAge = names
    .map((name) => {
      try { return { name, mtime: statSync(path.join(dir, name)).mtimeMs }; } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => a.mtime - b.mtime);
  for (const { name } of byAge.slice(0, byAge.length - most)) rmSync(path.join(dir, name), { force: true });
}

function preambleHash(source) {
  const text = String(source ?? '').replace(/\r\n?/g, '\n');
  const begin = text.search(/\\begin\s*\{document\}/);
  return createHash('sha256').update(begin < 0 ? text : text.slice(0, begin)).digest('hex').slice(0, 32);
}

// Input invalidations remembered for content identity (one per child edit,
// external change or bibliography refresh). Older generations cannot be
// proven current and compile again, exactly as before.
const INPUT_INVALIDATION_MAX = 512;
const INPUT_HASH_CACHE_MAX = 4096;
const BUILD_LEASE_DEFAULT_MS = 660_000;
const BUILD_LEASE_MAX_MS = 900_000;
const SYNCTEX_HELPER_PREPARE_MS = 15_000;
const INDEX_TOOL_TIMEOUT_MS = 60_000;
// How long a waiting viewer has to renew its display demand for the revision
// that replaced the one it demanded (it does so as the update reaches it).
const DEMAND_RENEW_MS = 500;
const MUTABLE_COMPILE_ARTIFACT = /(?:^canon\.(?:fls|log|pdf|synctex\.gz)$|\.(?:aux|bcf|blg|idx|ind|ilg|glo|gls|glg|acn|acr|alg|lof|lot|nav|out|run\.xml|snm|toc|vrb)$)/;

export class CanonicalRenderer {
  constructor({
    workDir,
    docDir,
    overlayDir = null,
    // Structured mode: canonical is the AUTHORITY, refreshed after a pause,
    // at the staleness deadline, or on request (export). While a complete
    // provisional page is available, canonical is a background confirmation
    // pass. If the viewer has to retain an older page, requestDisplay()
    // promotes only that pending source revision to the display cadence.
    // Background cadence:
    //   - no compile yet: debounceMs (fast first baseline, one compile)
    //   - after that: idleMs of quiet OR maxStaleMs since the oldest
    //     uncompiled edit, AND the cost cooldown below.
    // Opaque mode uses displayDebounceMs (canonical IS the display there).
    debounceMs = Number(process.env.TDOM_CANON_DEBOUNCE ?? 2500),
    idleMs = process.env.TDOM_CANON_IDLE === undefined ? null : Number(process.env.TDOM_CANON_IDLE),
    maxStaleMs = Number(process.env.TDOM_CANON_MAX_STALE ?? 20_000),
    displayDebounceMs = Number(process.env.TDOM_CANON_DISPLAY_DEBOUNCE ?? 350),
    // When canonical is the display (opaque mode, a fallback, or a viewer that
    // demanded a revision), continuous typing must not keep the paper still:
    // once the paper is this old, a running compile is no longer abandoned
    // between passes for a newer edit; it lands, and the newer edit follows.
    displayMaxWaitMs = Number(process.env.TDOM_CANON_DISPLAY_MAX_WAIT ?? 1000),
    residentDisplayState = null,
    // The clock a compile's cost is taken on. Time the process was suspended
    // for is not part of that cost (awake-clock.js).
    awakeNow = processAwakeNow,
  }) {
    const resolvedWorkDir = path.resolve(workDir);
    mkdirSync(resolvedWorkDir, { recursive: true });
    // SyncTeX matches its Input records as strings even on a case-insensitive
    // filesystem.  macOS can expose the same directory as `TeX64` and
    // `tex64`; letting lualatex record one spelling while the server queries
    // the other yields zero anchors. Bind every canonical path to the native
    // realpath before the first compile.
    this.workDir = existingRealpath(resolvedWorkDir);
    this.docDir = docDir ? existingRealpath(docDir) : this.workDir;
    this.overlayDir = overlayDir ? existingRealpath(overlayDir) : null;
    this.realInputDocDir = this.docDir;
    this.realInputOverlayDir = this.overlayDir;
    this.debounceMs = debounceMs;
    this.configuredIdleMs = idleMs;
    this.maxStaleMs = maxStaleMs;
    this.authorityStaleSince = null;
    this.displayDebounceMs = displayDebounceMs;
    this.displayMaxWaitMs = displayMaxWaitMs;
    // First edit not yet on canonical paper (null once a generation lands).
    this.displayStaleSince = null;
    // When a viewer first demanded paper it still has not got. Carried across
    // edits while each replaced revision was demanded too, so continuous
    // typing cannot restart the viewer's wait (null once a generation lands,
    // the viewer paints resident ink, or a revision goes undemanded).
    this.viewerWaitSince = null;
    this.residentDisplayState = residentDisplayState;
    this.awakeNow = awakeNow;
    this.timer = null;
    this.timerDueAt = 0;
    this.running = null; // in-flight compile promise
    this.runningJob = null; // revision/input ownership for display demand
    // Invalidates a compile which was already running when an exact normal
    // Build generation was adopted. A stopped TeX child can otherwise resume
    // after the Build lease and publish older pixels over the adopted result.
    this.compileEpoch = 0;
    this.pendingJob = null; // {source, rev} superseding the in-flight compile
    this.displayDemand = null; // {rev, inputEpoch}, only for existing work
    this.displayDemandEpoch = null; // viewer document epoch for demand ownership
    this.lastDisplayDemandRev = -1; // finished/failed revisions never retry
    this.displayDemandInputEpoch = null;
    this.displayDemandClosed = false;
    this.activeDisplayDemandIds = new Set();
    this.residentImpossibleDemandIds = new Set();
    this.seenDisplayDemandIds = new Set(); // at most 64 IDs for this revision
    // One pending revision may inherit a short display-catch-up allowance
    // from the first baseline. It survives the baseline's synchronous result
    // broadcast because the viewer can escalate a soft demand only after
    // observing those newly landed canonical pixels.
    this.coldBaselineCatchup = null; // {baselineId, rev, inputEpoch, source}
    // A document reopened onto the Build of its last session took that
    // Build's duration as the cost of a compile which never ran here, and
    // "now" as its end. What was typed while it opened then waited the idle
    // window and the cost cooldown of that phantom compile before its first
    // paper started: 23 s on a 196-page book, 12 to 16 s later than the open
    // which compiles the typed text itself (tex64-internal #152). The first
    // pending job behind such an open starts within openingCatchupMs of its
    // first reservation, once. Every other gate of #drain still applies.
    // The first compile of a document opened here leaves the same allowance
    // to what was typed while it ran (#drain).
    this.openingCatchup = null; // {baselineId, inputEpoch, since}
    this.openingCatchupSpent = null; // the generation whose allowance was used
    this.openingCatchupMs = Number(process.env.TDOM_CANON_OPEN_CATCHUP ?? 5000);
    this.idSeq = 0;
    this.last = null; // last GOOD compile: {id, rev, srcHash, pdf, pageCount, paper, passes, ms}
    this.lastError = null; // {rev, message}
    // Demand-paced authority (docs/10 §I3): in structured mode the canonical
    // output confirms a provisional view after a pause or at its staleness
    // deadline. Display demand can promote one pending revision.
    // Recompiles are paced by their own cost (a cooldown of
    // cooldownFactor × last compile time), which bounds canonical's CPU duty
    // cycle at ~1/(1+factor). The cap exists only so a pathological compile
    // cannot postpone the refresh forever; it must stay far above any real
    // compile time or it silently breaks the duty bound (the old 30s cap put
    // a 60s-compile document at ~2/3 canonical CPU while typing).
    // In opaque mode the compile IS the display: pressure 'display' keeps the
    // short debounce but still paces by cost at half duty — an unpaced
    // display mode recompiled long documents nearly back-to-back.
    this.pressure = 'authority'; // 'authority' | 'display'
    this.lastEndAt = 0;
    // A compile that failed on a source the edits have since moved past:
    // the next one waives the cost cooldown behind it, once per run of
    // failures (#drain, delayFor).
    this.failedBehindRev = null;
    this.failureWaiverUsed = false;
    this.cooldownFactor = Number(process.env.TDOM_CANON_COOLDOWN ?? 2);
    this.cooldownCapMs = Number(process.env.TDOM_CANON_COOLDOWN_CAP ?? 600_000);
    this.displayCooldownFactor = Number(process.env.TDOM_CANON_DISPLAY_COOLDOWN ?? 1);
    this.displayCooldownCapMs = Number(process.env.TDOM_CANON_DISPLAY_COOLDOWN_CAP ?? 60_000);
    this.generations = new Map(); // id -> retained canonical record, oldest first
    this.svgCache = new Map(); // immutable PDF hash + page -> SVG (LRU)
    this.svgInFlight = new Map(); // same PDF bytes and page share a conversion
    this.textCache = new Map(); // id -> [string] (pdftotext page texts)
    this.textInFlight = new Map(); // id -> shared pdftotext promise
    this.textBoxCache = new Map(); // id -> [[{text,left,top,right,bottom}]]
    this.textBoxInFlight = new Map(); // generation or generation:page -> shared Poppler job
    // pdf.js is opened once per immutable generation and paint-safe pages are
    // extracted lazily. Canonical arrival prewarms the document parser; an
    // edit then pays only the candidate pages, not every page of a 500-page
    // paper. A requested page set is returned atomically or not at all.
    this.pdfReader = null; // pdf.js on a thread of its own (pdf-reader.js)
    this.pdfDocumentCache = new Set(); // ids whose PDF the reader holds open
    this.pdfDocumentInFlight = new Map(); // id -> shared open promise
    this.paintPageCache = new Map(); // `${id}:${page}` -> paint page
    this.paintPageInFlight = new Map(); // `${id}:${page}` -> shared extraction promise
    // SyncTeX records TeX's pre-PDF coordinates.  `/Rotate` and a page-wide
    // PDF content matrix (notably pdflscape's counter-rotation) are absent
    // from that file, while pdftocairo/pdftotext expose the final displayed
    // page.  Resolve that PDF content matrix lazily per retained page.
    this.syncTransformCache = new Map(); // `${id}:${page}` -> affine matrix | null (unsafe)
    this.syncTransformInFlight = new Map(); // `${id}:${page}` -> shared probe
    this.sourcePageCache = new Map(); // up to four recent sheets across all generations
    this.sourceBoxInFlight = new Set(); // source-box reads must finish before document reset removes artifacts
    this.svgOutputSeq = 0;
    this.onResult = null; // callback({...info}) after every compile attempt
    this.projectSeedKey = null; // docDir + main file of the open document (restoreProjectSeeds)
    this.projectSeedsPlaced = false; // the next compile starts from kept aux (retried without on failure)
    this.windows = []; // the chapter the host keeps live, from a revision on: { chapter, rev, before } (noteWindow)
    this.windowAux = new Map(); // chapter -> the aux family its last compile ended with
    this.auxWindow = null; // the chapter whose aux family is in the work directory
    this.partOfBook = false; // the open document is one chapter of a long one (server.js)
    this.baselineGaveWay = false; // the first compile of the chapter in front was left for a newer text between two passes
    this.ahead = null; // the next compile, its preamble read before its text is settled (compile-ahead.js)
    this.aheadTimer = null;
    this.aheadFree = null; // how much memory is free, when not asked of the system (tests): () => bytes | null
    this.preambleMs = 0; // what the last one's preamble took
    this.rootSource = null; // the source last scheduled
    this.leftLatex = null; // the run ended because its chapter was left
    this.comingSince = null; // since when a compile has waited for that text
    this.textToCome = null; // (rev) => whether text typed after `rev` is on its way (server.js)
    this.disposed = false;
    this.resetting = false;
    this._texts = null;
    this.children = new Set(); // in-flight lualatex/pdftocairo/pdftotext/pdfinfo
    this.indexToolKeys = new Map(); // .ind path -> hash of the .idx it was made from
    // Authority-only lualatex children run in private process groups. A live
    // edit can stop those independent groups for the shipping foreground
    // lease without killing a half-written aux workdir. Export and opaque
    // display compiles are never placed in this background set.
    this.authorityChildren = new Set();
    this.authorityPausedPids = new Map(); // pid -> true when signalled as a process group
    this.authorityPausedUntil = 0;
    this.authorityResumeTimer = null;
    this.buildLease = null; // {requestId, token, expiresAt, timer}
    this.lastBuildLeaseRelease = null;
    this.buildLeaseWaiters = new Set();
    this.buildHeavyChildren = new Set();
    this.buildPausedPids = new Set();
    // Source text is not the whole compilation input: images, \input files
    // and bibliographies can change without a byte changing in the main
    // buffer.  Capture this epoch in every queued job so those changes
    // invalidate the canonical cache without defeating normal source-hash
    // reuse.
    this.inputEpoch = 0;
    // epoch -> Set of logical input paths that epoch invalidated, or null when
    // the change set was unknown. Lets a generation prove that every input
    // changed since its compile is back to the bytes it was compiled from.
    this.inputInvalidations = new Map();
    this.inputHashCache = new Map(); // readPath -> {size, mtimeMs, ino, sha256}
    this.syncTeXHelperPreparation = null;
    // The first anchor proof has a 700 ms post-typeset deadline, while a cold
    // helper build can take longer. Compile its document-independent binary
    // beside ordinary renderer initialization, before any canonical arrives.
    void this.prepareSyncTeXHelper();
  }

  // The hash walks the whole root source. A keystroke asked for it twice
  // (is the last generation the compile of this text? is the job that runs
  // one of this text?): 4 ms of a keystroke in an 800 KB single file, and
  // more with every page. Both questions are answered without it when the
  // answer cannot be yes: a text of another length is not the text that was
  // hashed (the lengths are kept with the hashes), and a job of another
  // revision is not asked about at all (schedule).
  #sourceHash(source, inputEpoch = this.inputEpoch) {
    const hash = fnv1a(`${inputEpoch}\0${source}`);
    this.hashedLengths ??= new Map();
    this.hashedLengths.delete(hash);
    this.hashedLengths.set(hash, source.length);
    if (this.hashedLengths.size > 64) this.hashedLengths.delete(this.hashedLengths.keys().next().value);
    return hash;
  }

  compilationIdentity(source) {
    return { inputEpoch: this.inputEpoch, srcHash: this.#sourceHash(source) };
  }

  // ------------------------------------------------- content identity
  //
  // A generation is compiled from the root source text plus every project
  // input TeX read. The root is covered by `srcHash`; the inputs by an
  // `inputManifest` (logical path -> sha256 of the bytes TeX read) taken from
  // the recorder file list. `inputEpoch` still advances on every child edit,
  // external change or bibliography refresh, but a generation whose root
  // matches and whose changed inputs all hash back to their manifest bytes is
  // the exact compile of the current revision: it is rebound to that revision
  // instead of being compiled again. Anything unprovable (no manifest, an
  // unknown change set, a changed path the compile never read, an unreadable
  // input) keeps the old fail-closed answer.

  /** Normalize a project input to one spelling: real path, overlay -> logical. */
  #inputIdentity(file) {
    const resolved = path.resolve(file);
    let real = resolved;
    try {
      real = realpathSync(resolved);
    } catch {
      try { real = path.join(realpathSync(path.dirname(resolved)), path.basename(resolved)); }
      catch { real = resolved; }
    }
    if (this.realInputOverlayDir && isPathInside(this.realInputOverlayDir, real)) {
      return path.join(this.docDir, path.relative(this.realInputOverlayDir, real));
    }
    // The compile's own files (canon.tex, canon.bbl, canon.ind) keep the work
    // directory's spelling, which every comparison with path.join(workDir, …)
    // uses (the root's sync source, #recordedProjectInputs), also when the
    // work directory lies under a document directory spelled through a link.
    if (isPathInside(this.workDir, real)) return real;
    if (this.realInputDocDir !== this.docDir && isPathInside(this.realInputDocDir, real)) {
      return path.join(this.docDir, path.relative(this.realInputDocDir, real));
    }
    return real;
  }

  /** The file TeX reads for a logical project input right now. */
  #effectiveInputPath(logical) {
    if (this.overlayDir && isPathInside(this.docDir, logical)) {
      const overlay = path.join(this.overlayDir, path.relative(this.docDir, logical));
      if (existsSync(overlay)) return overlay;
    }
    return logical;
  }

  /** sha256 of the bytes TeX would read for a logical input, or null. */
  #effectiveInputHash(logical) {
    const readPath = this.#effectiveInputPath(logical);
    let stats;
    try { stats = statSync(readPath); } catch { return null; }
    if (!stats.isFile()) return null;
    const cached = this.inputHashCache.get(readPath);
    if (cached && cached.size === stats.size && cached.mtimeMs === stats.mtimeMs && cached.ino === stats.ino) {
      return cached.sha256;
    }
    let sha256;
    try { sha256 = createHash('sha256').update(readFileSync(readPath)).digest('hex'); } catch { return null; }
    if (this.inputHashCache.size >= INPUT_HASH_CACHE_MAX) {
      this.inputHashCache.delete(this.inputHashCache.keys().next().value);
    }
    this.inputHashCache.set(readPath, { size: stats.size, mtimeMs: stats.mtimeMs, ino: stats.ino, sha256 });
    return sha256;
  }

  #recordedProjectInputs() {
    let text;
    try { text = readFileSync(path.join(this.workDir, 'canon.fls'), 'utf8'); } catch { return null; }
    const files = parseFlsFiles(text, this.docDir);
    if (!files) return null;
    const rootTex = path.join(this.workDir, 'canon.tex');
    const inputs = [];
    for (const recorded of files.inputs) {
      if (files.outputs.has(recorded)) continue;
      const logical = this.#inputIdentity(recorded);
      if (logical === rootTex) continue;
      if (isPathInside(this.docDir, logical) || isPathInside(this.workDir, logical)) inputs.push([logical, recorded]);
    }
    return inputs;
  }

  /** The names of the files of its own the last run opened, null when that is not known. */
  #auxOpened() {
    try {
      const files = parseFlsFiles(readFileSync(path.join(this.workDir, 'canon.fls'), 'utf8'), this.docDir);
      return files && new Set([...files.inputs, ...files.outputs].filter((file) => isPathInside(this.workDir, file)).map((file) => path.basename(file)));
    } catch { return null; }
  }

  /** Manifest of the project inputs the compile that just finished read. */
  #inputManifestFromRecorder(syncInputAliases, verifyBytes) {
    const inputs = this.#recordedProjectInputs();
    if (!inputs) return null;
    let manifest = verifyBytes ? new Map() : null;
    for (const [logical, recorded] of inputs) {
      // Forward queries about retained paper need the input that TeX read
      // even if a new edit created or removed an overlay since then.
      if (this.overlayDir || originalSearchInput(recorded) !== recorded) rememberSyncInputAlias(syncInputAliases, logical, recorded);
      if (!manifest || manifest.has(logical)) continue;
      const sha256 = this.#effectiveInputHash(logical);
      if (!sha256 || manifest.size >= MAX_FLS_INPUTS) manifest = null;
      else manifest.set(logical, sha256);
    }
    return manifest;
  }

  #captureSyncSources(generation, rootSource, compileStartedAt = Infinity) {
    const root = path.join(this.workDir, 'canon.tex');
    generation.syncSources = new Map([[root, rootSource]]);
    generation.syncSourcesReady = this.#readSyncSources(generation, compileStartedAt).catch(() => {});
  }

  async #readSyncSources(generation, compileStartedAt) {
    const { syncSources, inputManifest: manifest, synctex } = generation;
    if (!manifest?.size) return;
    const bibliography = path.join(this.workDir, 'canon.bbl');
    const candidates = new Set([...manifest.keys()].filter(file => /\.(?:tex|sty|cls|bib|bbl)$/i.test(file)));
    // SyncTeX names inputs that TeX tokenized, including files with arbitrary
    // extensions. Recorder alone also lists images, fonts and other assets.
    if (synctex && candidates.size !== manifest.size) {
      generation.readers++;
      try {
        await eachSyncTeXLine(synctex, row => {
          if (generation.retired || this.resetting || this.disposed) return false;
          if (!row.startsWith('Input:')) return;
          const separator = row.indexOf(':', 6);
          if (separator < 0) return;
          const recorded = resolveTexPath(this.docDir, row.slice(separator + 1));
          const file = this.#inputIdentity(this.#logicalInputPath(generation, recorded));
          if (manifest.has(file)) candidates.add(file);
        });
      } finally {
        this.#releaseGeneration(generation);
      }
    }
    let remaining = 16 * 1024 * 1024;
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    for (const file of candidates) {
      if (generation.retired || this.resetting || this.disposed || remaining === 0) break;
      if (file !== bibliography && (!isPathInside(this.docDir, file) || isPathInside(this.workDir, file))) continue;
      const sha256 = manifest.get(file);
      const previous = [...this.generations.values()].find(other => other !== generation &&
        other.inputManifest?.get(file) === sha256 && other.syncSources?.has(file));
      try {
        const readable = this.#effectiveInputPath(file);
        const stats = await stat(readable);
        // A recorder lists paths, so a disk write during an uninterrupted
        // pass still prevents those bytes from attesting what TeX read.
        if (!stats.isFile() || stats.size > Math.min(remaining, 4 * 1024 * 1024) ||
            Math.max(stats.mtimeMs, stats.ctimeMs) > compileStartedAt) continue;
        let text = previous?.syncSources.get(file);
        if (text == null) {
          const bytes = await readFile(readable);
          if (bytes.length > remaining || bytes.includes(0) ||
              createHash('sha256').update(bytes).digest('hex') !== sha256) continue;
          text = decoder.decode(bytes);
        }
        const size = Buffer.byteLength(text);
        if (generation.retired || size > remaining) continue;
        syncSources.set(file, text);
        remaining -= size;
      } catch { /* missing, changed or non-text input */ }
    }
  }

  async syncSourcesFor(id) {
    const generation = this.#resolveGeneration(id);
    await generation?.syncSourcesReady;
    return generation?.syncSources;
  }

  syncSource(id, file) {
    return this.#resolveGeneration(id)?.syncSources?.get(this.#inputIdentity(file));
  }

  mapSyncLocation(id, file, current, line, options) {
    const generation = this.#resolveGeneration(id);
    const key = this.#inputIdentity(file);
    const previous = generation?.syncSources?.get(key);
    if (previous == null) return null;
    if (previous === current) return { line, column: options.column ?? 1 };
    const cache = generation.syncLineMaps ??= new Map();
    let entry = cache.get(key);
    if (entry?.current !== current) {
      if (cache.size >= 8) cache.delete(cache.keys().next().value);
      cache.set(key, entry = { current, lines: mapSourceLines(previous, current) });
    }
    return entry.lines.location(line, options);
  }

  /** Validate a manifest handed in by the Build import. */
  #inputManifestFromRecords(records) {
    if (!Array.isArray(records)) return null;
    const manifest = new Map();
    for (const record of records) {
      if (typeof record?.logicalPath !== 'string' || !path.isAbsolute(record.logicalPath) ||
          !/^[0-9a-f]{64}$/i.test(String(record.sha256 || ''))) return null;
      manifest.set(this.#inputIdentity(record.logicalPath), String(record.sha256).toLowerCase());
      if (manifest.size > MAX_FLS_INPUTS) return null;
    }
    return manifest;
  }

  /** Every input invalidated after the generation is back to its compiled bytes. */
  #inputsUnchangedSince(generation) {
    const manifest = generation.inputManifest;
    if (!(manifest instanceof Map)) return false;
    const changed = new Set();
    for (let epoch = generation.inputEpoch + 1; epoch <= this.inputEpoch; epoch++) {
      const paths = this.inputInvalidations.get(epoch);
      if (!paths) return false; // unknown change set, or forgotten epoch
      for (const file of paths) changed.add(file);
    }
    for (const logical of changed) {
      const expected = manifest.get(logical);
      if (!expected) return false; // a file this compile never read: unprovable
      if (this.#effectiveInputHash(logical) !== expected) return false;
    }
    return true;
  }

  #rootDigest(source) {
    if (this.digestedRoot?.source !== source) {
      this.digestedRoot = { source, digest: createHash('sha256').update(source).digest('hex') };
    }
    return this.digestedRoot.digest;
  }

  /** True when `generation` is the exact compile of `source` under the current inputs. */
  #generationCurrent(generation, source) {
    if (!generation || typeof source !== 'string') return false;
    if (generation.rootDigest) {
      if (generation.rootLength !== source.length || generation.rootDigest !== this.#rootDigest(source)) return false;
    } else {
      const length = this.hashedLengths?.get(generation.srcHash);
      if (length !== undefined && length !== source.length) return false;
      if (generation.srcHash !== this.#sourceHash(source, generation.inputEpoch)) return false;
    }
    return generation.inputEpoch === this.inputEpoch || this.#inputsUnchangedSince(generation);
  }

  // Undo can restore paper that has already been superseded by another
  // successful compile. Give its immutable PDF and source map a new, increasing
  // presentation ID. Existing readers keep their previous paths and revision.
  #restoreRetained(source, rev) {
    for (const prior of [...this.generations.values()].reverse()) {
      if (prior === this.last || !prior.rootDigest || !this.#generationCurrent(prior, source)) continue;
      const id = ++this.idSeq;
      const pdf = path.join(this.workDir, `canon-${id}.pdf`);
      const synctex = prior.synctex ? path.join(this.workDir, `canon-${id}.synctex.gz`) : null;
      try { linkSync(prior.pdf, pdf); } catch { return null; }
      try {
        if (synctex) linkSync(prior.synctex, synctex);
      } catch {
        rmSync(pdf, { force: true });
        return null;
      }
      const restored = {
        ...prior, id, pdf, synctex, rev, inputEpoch: this.inputEpoch, srcHash: this.#sourceHash(source),
        readers: 0, retired: false, filesDeleted: false, editGlyphs: undefined, rebound: (prior.rebound ?? 0) + 1,
        reverseSyncPdf: undefined, reverseSyncFile: undefined, copySheets: undefined,
      };
      this.#registerGeneration(restored);
      return restored;
    }
    return null;
  }

  /**
   * Bind the last good generation to `rev` when it already is the exact
   * compile of `source`, and drop any compile queued for that same content.
   * Returns true when no compile is needed. Never moves a revision backwards
   * and never runs under a Build lease, whose adoption owns the pending job.
   */
  #reconcile(source, rev) {
    let last = this.last;
    if (!last || this.disposed || this.resetting || !Number.isSafeInteger(rev) || rev < last.rev) return false;
    if (!this.#generationCurrent(last, source)) {
      last = this.#restoreRetained(source, rev);
      if (!last) return false;
    }
    if (last.rev !== rev || last.inputEpoch !== this.inputEpoch) {
      last.rev = rev;
      last.inputEpoch = this.inputEpoch;
      last.srcHash = this.#sourceHash(source);
      last.rebound = (last.rebound ?? 0) + 1;
    }
    clearTimeout(this.timer);
    this.timer = null;
    this.timerDueAt = 0;
    const job = this.pendingJob;
    this.pendingJob = null;
    // (a chapter undone to what its paper has: the next edit finds the preamble read)
    if (this.#oneChapter()) this.#keepAhead();
    else void this.#dropAhead();
    this.lastError = null;
    // (a good generation is current again: a later failure starts a new run
    // of failures, with its own waiver of the cost cooldown)
    this.failedBehindRev = null;
    this.failureWaiverUsed = false;
    this.displayStaleSince = null;
    this.viewerWaitSince = null;
    this.authorityStaleSince = null;
    if (job) this.#clearDisplayDemand(job);
    try {
      this.onResult?.(this.info());
    } catch {
      /* observer errors must not break the edit path */
    }
    return true;
  }

  /** A compile whose result nobody wants any more: a rebind already made a
   * newer revision current, or (for scheduled work) a newer edit is queued. */
  #compileObsolete(rev, { pending = false } = {}) {
    if (!this.last) return false; // the first baseline always lands
    if (this.last.rev > rev) return true;
    return pending && !!this.pendingJob && this.pendingJob.rev > rev;
  }

  ownsBuildLease(requestId, token) {
    return Boolean(this.buildLease && this.buildLease.requestId === requestId && this.buildLease.token === token);
  }

  #syncInputPath(generation, file) {
    const resolved = path.resolve(file);
    const exact = generation?.syncInputMap?.get(resolved);
    if (exact || !generation) return exact ?? resolved;
    if (!generation.syncInputAliases && generation.syncInputMap) {
      generation.syncInputAliases = new Map();
      for (const [logical, recorded] of generation.syncInputMap) {
        rememberSyncInputAlias(generation.syncInputAliases, this.#inputIdentity(logical), recorded);
      }
    }
    return generation.syncInputAliases?.get(this.#inputIdentity(resolved)) ?? resolved;
  }

  #logicalInputPath(generation, file) {
    const resolved = path.resolve(file);
    return generation?.syncOutputMap?.get(resolved) ?? originalSearchInput(resolved);
  }

  #resolveGeneration(id = null) {
    if (this.disposed || this.resetting) return null;
    if (id == null) return this.last;
    const generationId = Number(id);
    if (!Number.isInteger(generationId)) return null;
    return this.generations.get(generationId) ?? null;
  }

  #acquireGeneration(id = null) {
    const generation = this.#resolveGeneration(id);
    if (!generation) return null;
    generation.readers = (generation.readers ?? 0) + 1;
    return generation;
  }

  #releaseGeneration(generation) {
    generation.readers = Math.max(0, (generation.readers ?? 1) - 1);
    if (generation.retired && generation.readers === 0) this.#deleteGenerationFiles(generation);
  }

  #deleteGenerationFiles(generation) {
    if (!generation || generation.filesDeleted) return;
    generation.filesDeleted = true;
    rmSync(generation.pdf, { force: true });
    if (generation.synctex) rmSync(generation.synctex, { force: true });
    if (generation.reverseSyncFile) rmSync(generation.reverseSyncFile, { force: true });
  }

  #retireGeneration(generation) {
    if (!generation || generation.retired) return;
    generation.retired = true;
    const prefix = `${generation.id}:`;
    const svgOwner = generation.pdfHash ?? generation.id;
    if (![...this.generations.values()].some(other => other !== generation &&
        (other.pdfHash ?? other.id) === svgOwner)) {
      for (const key of this.svgCache.keys()) {
        if (key.startsWith(`${svgOwner}:`)) this.svgCache.delete(key);
      }
    }
    this.textCache.delete(generation.id);
    this.textBoxCache.delete(generation.id);
    if (this.pdfDocumentCache.delete(generation.id)) this.#dropPdfDocument(generation.id);
    for (const key of this.paintPageCache.keys()) {
      if (key.startsWith(prefix)) this.paintPageCache.delete(key);
    }
    for (const key of this.syncTransformCache.keys()) {
      if (key.startsWith(prefix)) this.syncTransformCache.delete(key);
    }
    for (const key of this.sourcePageCache.keys()) {
      if (key.startsWith(prefix)) this.sourcePageCache.delete(key);
    }
    if ((generation.readers ?? 0) === 0) this.#deleteGenerationFiles(generation);
  }

  #seedBuildAuxFiles(seedFiles) {
    const seeds = seedFiles && typeof seedFiles === 'object' ? seedFiles : {};
    try {
      for (const ext of BUILD_SEED_EXTENSIONS) {
        const file = path.join(this.workDir, `canon.${ext}`);
        const content = seeds[ext];
        if (typeof content === 'string') writeFileSync(file, content, 'utf8');
        else rmSync(file, { force: true });
      }
    } catch {
      // A half-written seed set must not survive: the next compile then runs
      // its full fixpoint from nothing, exactly as before seeding existed.
      for (const ext of BUILD_SEED_EXTENSIONS) {
        try { rmSync(path.join(this.workDir, `canon.${ext}`), { force: true }); } catch { /* best effort */ }
      }
    }
  }

  /**
   * Place the aux family the previous engine process converged on for this
   * project (docDir + main file) before the first compile of an open, when
   * the preamble is the one that wrote it. The 316-page book's first
   * baseline then needs one pass instead of three. Seeds only save passes:
   * the compile still reruns until the aux family stops changing, exactly as
   * latexmk does with the aux files it finds, and a seeded compile that
   * fails is repeated once from nothing (#compile). `place: false` only
   * binds the project, for an open that adopts a Build generation and its
   * own seeds or restarts its aux on purpose.
   */
  restoreProjectSeeds(mainFile, source, { place = true, onSameInputs } = {}) {
    this.projectSeedKey = typeof mainFile === 'string' && mainFile
      ? createHash('sha256').update(`${this.docDir}\0${path.resolve(this.docDir, mainFile)}`).digest('hex').slice(0, 32)
      : null;
    this.projectSeedsPlaced = false;
    if (!place || !this.projectSeedKey || process.env.TDOM_CANON_PROJECT_SEEDS === '0' ||
        this.last || this.running || this.disposed) return false;
    // A seed set already in place (a Build import) is newer than ours.
    if (existsSync(path.join(this.workDir, 'canon.aux'))) return false;
    let stored;
    try {
      stored = JSON.parse(readFileSync(path.join(this.workDir, PROJECT_SEED_DIR, `${this.projectSeedKey}.json`), 'utf8'));
    } catch {
      return false;
    }
    if (stored?.version !== PROJECT_SEED_VERSION) return false;
    const { seeds, refs } = stored;
    // Package code writes the aux (biblatex's \abx@aux@..., hyperref's
    // five-field \newlabel): an aux from another preamble can stop the run
    // under -halt-on-error. Only the preamble the seeds were made by.
    if (stored.preamble !== preambleHash(source)) return false;
    // A preamble match is enough for another compile. The resident walk
    // additionally needs the same root and every recorded project input.
    const aux = seeds?.aux ?? refs?.labels;
    if (onSameInputs && typeof aux === 'string' && Buffer.byteLength(aux) <= PROJECT_SEED_MAX_BYTES &&
        this.#openingInputsMatch(refs, source)) onSameInputs(aux);
    if (typeof seeds?.aux !== 'string') return false;
    let bytes = 0;
    for (const ext of BUILD_SEED_EXTENSIONS) {
      if (seeds[ext] === undefined) continue;
      if (typeof seeds[ext] !== 'string') return false;
      bytes += Buffer.byteLength(seeds[ext]);
    }
    if (bytes > PROJECT_SEED_MAX_BYTES) return false;
    this.#seedBuildAuxFiles(seeds);
    this.projectSeedsPlaced = true;
    return true;
  }

  #openingInputsMatch(refs, source) {
    if (!Array.isArray(refs?.inputs) || refs.inputs.length > MAX_FLS_INPUTS ||
        refs.root !== this.#rootDigest(source)) return false;
    for (const entry of refs.inputs) {
      if (!Array.isArray(entry)) return false;
      const [file, digest] = entry;
      if (typeof file !== 'string' || !path.isAbsolute(file) || typeof digest !== 'string') return false;
      // makeindex writes the job's own index between passes. The recorder
      // sees only the read, and resetDocument removes it before every open.
      if (file === path.join(this.workDir, 'canon.ind') && !existsSync(file)) continue;
      if (!isPathInside(this.docDir, file) && file !== path.join(this.workDir, 'canon.ind') &&
          file !== path.join(this.workDir, 'canon.bbl')) return false;
      if (this.#effectiveInputHash(file) !== digest) return false;
    }
    return true;
  }

  #dropProjectSeeds() {
    if (!this.projectSeedKey) return;
    try { rmSync(path.join(this.workDir, PROJECT_SEED_DIR, `${this.projectSeedKey}.json`), { force: true }); } catch { /* best effort */ }
  }

  #persistProjectSeeds({ seedFiles, inputManifest, rootDigest, includedAux }, source) {
    if (!this.projectSeedKey || process.env.TDOM_CANON_PROJECT_SEEDS === '0') return;
    // \include writes one aux per child, which canon.aux only \@input's and
    // the pass loop's aux-family check does not hash: a restored canon.aux
    // could read stale (or another project's) child aux files and stop after
    // one pass. Such projects keep the fixpoint from nothing.
    let outputs;
    try {
      const files = parseFlsFiles(readFileSync(path.join(this.workDir, 'canon.fls'), 'utf8'), this.docDir);
      outputs = files?.outputs;
    } catch { /* no recorder: treat as unknown */ }
    const childAux = !outputs || [...outputs].some((file) =>
      file.endsWith('.aux') && path.resolve(file) !== path.join(this.workDir, 'canon.aux'));
    const refs = inputManifest && process.env.TDOM_OPEN_REFS !== '0'
      ? { root: rootDigest, inputs: [...inputManifest] } : undefined;
    if (childAux && !refs) {
      this.#dropProjectSeeds();
      return;
    }
    const seeds = {};
    let bytes = 0;
    for (const ext of BUILD_SEED_EXTENSIONS) {
      if (typeof seedFiles?.[ext] !== 'string') continue;
      seeds[ext] = seedFiles[ext];
      bytes += Buffer.byteLength(seedFiles[ext]);
    }
    if (typeof seeds.aux !== 'string' || bytes > PROJECT_SEED_MAX_BYTES) return;
    const dir = path.join(this.workDir, PROJECT_SEED_DIR);
    const file = path.join(dir, `${this.projectSeedKey}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(dir, { recursive: true });
      // For \include save only label records for the resident, never
      // anything a later canonical pass could install as canon.aux.
      if (childAux) {
        const aux = auxWithIncluded(seeds.aux, (name) =>
          outputs?.has(path.join(this.workDir, name)) ? includedAux[name] : null);
        refs.labels = aux.split('\n').filter((line) => line.startsWith('\\newlabel{')).join('\n');
      }
      const stored = { version: PROJECT_SEED_VERSION, preamble: preambleHash(source), refs,
        seeds: childAux ? undefined : seeds };
      writeFileSync(tmp, JSON.stringify(stored), 'utf8');
      renameSync(tmp, file);
      pruneSeeds(dir, PROJECT_SEED_MAX_FILES);
    } catch {
      // Seeds are an optimisation: a failed write leaves the next open to
      // run its fixpoint from nothing.
      try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    }
  }

  #registerGeneration(generation, { promote = true } = {}) {
    if (this.coldBaselineCatchup &&
        generation.id !== this.coldBaselineCatchup.baselineId) this.coldBaselineCatchup = null;
    if (this.openingCatchup && generation.id !== this.openingCatchup.baselineId) this.openingCatchup = null;
    this.generations.set(generation.id, generation);
    // An export snapshot that a rebind overtook is retained for its caller
    // but never promoted: canonical must not move to an older revision.
    if (promote) {
      this.last = generation;
      this.displayStaleSince = null;
      // Edits queued during this compile still owe paper. Keep the first
      // one's age, not the latest keystroke's or the compile's finish time.
      this.authorityStaleSince = this.pendingJob &&
        (this.pendingJob.rev > generation.rev || this.pendingJob.inputEpoch > generation.inputEpoch)
        ? (this.pendingJob.staleSince ?? this.pendingJob.scheduledAt) : null;
      // The paper just moved. A viewer still demanding the newer pending
      // revision waits for that one from now.
      this.viewerWaitSince = this.#hasDisplayDemand(this.pendingJob) ? Date.now() : null;
    }
    while (this.generations.size > GENERATION_MAX) {
      const oldestId = this.generations.keys().next().value;
      const oldest = this.generations.get(oldestId);
      this.generations.delete(oldestId);
      this.#retireGeneration(oldest);
    }
  }

  #clearGenerations() {
    for (const generation of this.generations.values()) this.#retireGeneration(generation);
    this.generations.clear();
    this.digestedRoot = null;
    this.last = null;
    this.displayStaleSince = null;
    this.authorityStaleSince = null;
    this.viewerWaitSince = null;
    this.svgCache.clear();
    this.svgInFlight.clear();
    this.textCache.clear();
    this.textInFlight.clear();
    this.textBoxCache.clear();
    this.textBoxInFlight.clear();
    for (const id of this.pdfDocumentCache) this.#dropPdfDocument(id);
    this.pdfDocumentCache.clear();
    this.pdfDocumentInFlight.clear();
    this.paintPageCache.clear();
    this.paintPageInFlight.clear();
    this.syncTransformCache.clear();
    this.syncTransformInFlight.clear();
  }

  #removeWorkArtifacts() {
    for (const name of readFileNames(this.workDir)) {
      if (/^canon(?:-\d+)?\.(?:aux|bbl|bcf|blg|fls|log|lof|lot|out|pdf|run\.xml|svg|synctex\.gz|tex|toc)$/.test(name) ||
          /^canon-\d+-p\d+(?:-\d+)?\.svg$/.test(name) ||
          /^canon-import-[0-9a-f-]+\.(?:pdf|synctex\.gz)$/.test(name) ||
          /^canon-(?:\d+|import-[0-9a-f-]+)-pages\.synctex\.gz(?:\.part)?$/.test(name)) {
        rmSync(path.join(this.workDir, name), { force: true });
      }
    }
  }

  #removeMutableCompileArtifacts() {
    this.auxWindow = undefined; // (no chapter's aux family is left)
    const pending = [this.workDir];
    while (pending.length) {
      const dir = pending.pop();
      let entries = [];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) pending.push(file);
        else if (entry.isFile() && MUTABLE_COMPILE_ARTIFACT.test(entry.name)) {
          rmSync(file, { force: true });
        }
      }
    }
  }

  async #settleReadJobs() {
    const jobs = new Set([
      ...this.svgInFlight.values(),
      ...this.textInFlight.values(),
      ...this.textBoxInFlight.values(),
      ...this.pdfDocumentInFlight.values(),
      ...this.paintPageInFlight.values(),
      ...this.syncTransformInFlight.values(),
      ...this.sourceBoxInFlight,
      this.syncTeXHelperPreparation,
    ]);
    jobs.delete(null);
    if (jobs.size) await Promise.allSettled([...jobs]);
  }

  /** execFile with child tracking, so dispose() can kill in-flight work —
   * an orphaned canonical lualatex otherwise burns a core for up to its
   * 5-minute timeout after the server exits. */
  #exec(cmd, args, opts, { authority = false, buildHeavy = false } = {}) {
    const p = execFileP(cmd, args, authority ? { ...opts, detached: true } : opts);
    if (p.child) {
      if (authority) {
        this.authorityChildren.add(p.child);
        if (this.buildLease || (Date.now() < this.authorityPausedUntil && this.#authorityStaleIn() > 0)) {
          this.#pauseAuthorityChild(p.child);
        }
      } else if (buildHeavy) {
        this.buildHeavyChildren.add(p.child);
        if (this.buildLease) this.#pauseBuildHeavyChild(p.child);
      }
      const cleanup = () => {
        this.children.delete(p.child);
        this.authorityChildren.delete(p.child);
        this.authorityPausedPids.delete(p.child.pid);
        this.buildHeavyChildren.delete(p.child);
        this.buildPausedPids.delete(p.child.pid);
      };
      this.children.add(p.child);
      p.then(cleanup, cleanup);
    }
    return p;
  }

  #pauseBuildHeavyChild(child) {
    const pid = Number(child?.pid);
    if (!(pid > 0) || this.buildPausedPids.has(pid)) return;
    try {
      child.kill('SIGSTOP');
      this.buildPausedPids.add(pid);
    } catch {
      /* the compile may have finished between spawn and lease acquisition */
    }
  }

  #pauseAuthorityChild(child) {
    const pid = Number(child?.pid);
    if (!(pid > 0) || this.authorityPausedPids.has(pid)) return;
    try {
      process.kill(-pid, 'SIGSTOP');
      this.authorityPausedPids.set(pid, true);
    } catch {
      // Electron can keep a detached child in the app's inherited process
      // group on macOS. Never signal that shared group: stop the directly
      // tracked lualatex child instead. Canonical does not invoke latexmk,
      // biber or makeindex, and shell escape is disabled on this path.
      try {
        child.kill('SIGSTOP');
        this.authorityPausedPids.set(pid, false);
      } catch {
        /* the compile may have finished between spawn/tracking and the lease */
      }
    }
  }

  // A run begun in the background that a viewer now waits for.
  #releaseToDisplay(child) {
    if (!this.authorityChildren.delete(child)) return;
    this.buildHeavyChildren.add(child);
    const asGroup = this.authorityPausedPids.get(child.pid);
    if (asGroup === undefined) return;
    this.#continue(child.pid, asGroup);
    this.authorityPausedPids.delete(child.pid);
  }

  #continue(pid, asGroup = false) {
    if (this.ahead?.held && this.ahead.child.pid === pid) return; // (#releaseAhead)
    try { process.kill(asGroup ? -pid : pid, 'SIGCONT'); } catch { /* already gone */ }
  }

  // The run begun beside this compile goes on, unless typing or a Build stops it.
  #releaseAhead() {
    const { ahead } = this;
    if (!ahead?.held) return;
    ahead.held = false;
    const { pid } = ahead.child;
    if (!this.authorityPausedPids.has(pid) && !this.buildPausedPids.has(pid)) this.#continue(pid);
  }

  #resumeAuthority() {
    clearTimeout(this.authorityResumeTimer);
    this.authorityResumeTimer = null;
    if (this.buildLease) return;
    const remaining = Math.min(this.authorityPausedUntil - Date.now(), this.#authorityStaleIn());
    if (remaining > 0) {
      this.authorityResumeTimer = setTimeout(() => this.#resumeAuthority(), remaining);
      this.authorityResumeTimer.unref?.();
      return;
    }
    this.authorityPausedUntil = 0;
    for (const [pid, asGroup] of [...this.authorityPausedPids]) {
      this.#continue(pid, asGroup);
      this.authorityPausedPids.delete(pid);
    }
  }

  #resumeBuildHeavy() {
    if (this.buildLease) return;
    for (const pid of [...this.buildPausedPids]) {
      this.#continue(pid);
      this.buildPausedPids.delete(pid);
    }
    this.#resumeAuthority();
  }

  /**
   * Give a live complete-PDF replay exclusive heavy-TeX time. Canonical
   * authority is independent and generation-checked, so stopping its process
   * group is safe; we resume the same compile instead of discarding partial
   * aux state or spawning a restart storm.
   */
  deferAuthority(delayMs) {
    if (this.disposed || this.pressure !== 'authority') return false;
    const staleIn = this.#authorityStaleIn();
    if (staleIn <= 0) {
      this.#resumeAuthority();
      return false;
    }
    const delay = Math.min(Math.max(0, Number(delayMs) || 0), staleIn);
    if (!delay) return false;
    this.authorityPausedUntil = Math.min(Math.max(this.authorityPausedUntil, Date.now() + delay), Date.now() + staleIn);
    for (const child of this.authorityChildren) this.#pauseAuthorityChild(child);
    clearTimeout(this.authorityResumeTimer);
    this.authorityResumeTimer = setTimeout(() => this.#resumeAuthority(), delay);
    this.authorityResumeTimer.unref?.();
    return true;
  }

  // Only carry verified page numbers into this exact job. It is checked again under the
  // compiler lock; later input or an unrelated export cannot inherit it.
  noteRepagination(rev, pagination) {
    const job = this.pendingJob;
    if (!job || job.rev !== rev || job.inputEpoch !== this.inputEpoch) return;
    job.repaginated = true;
    if (!pagination || this.last?.pageCount !== pagination.from || this.last.seedFiles?.aux !== pagination.before ||
        !paginationAuxChange(pagination.before, pagination.after, pagination.from, pagination.to)) return;
    job.pagination = { ...pagination, baseline: this.last.id };
  }

  // A complete replay was refused because outputs the document reads back
  // moved (a heading or a labelled object went to another page). As after a
  // changed page count, no exact page of this revision can be shown before
  // this compile lands and every later replay is refused against the same
  // outputs, so the job is due like a repaginated one. The page numbers the
  // replay wrote are what the first pass of this compile would find: placed
  // as its seed, they save that pass. The compile still reruns until the
  // aux family stops changing.
  // `due` false: the chain set the pages that read those outputs again
  // itself (ShippingChain #rebaseOnMoved) and goes on showing exact pages;
  // the compile is no more urgent than any other, and only starts from
  // what the replay wrote.
  noteOutputsMoved(rev, outputs, due = true) {
    const job = this.pendingJob;
    if (!job || job.rev !== rev || job.inputEpoch !== this.inputEpoch) return;
    if (due) job.repaginated = true;
    const seeds = this.last?.seedFiles;
    if (!outputs || !seeds || !pageNumberOutputsChange(outputs.before, outputs.after) ||
        Object.keys(outputs.before).some((ext) => seeds[ext] !== outputs.before[ext])) return;
    job.outputSeed = { ...outputs, baseline: this.last.id };
  }

  #placeOutputSeed(job) {
    const hint = job.outputSeed;
    if (!hint || this.last?.id !== hint.baseline || job.inputEpoch !== this.inputEpoch) return false;
    const file = (ext) => path.join(this.workDir, `canon.${ext}`);
    const staged = [];
    try {
      for (const ext of Object.keys(hint.before)) {
        if (readFileSync(file(ext), 'utf8') !== hint.before[ext]) return false;
      }
      for (const ext of Object.keys(hint.after)) {
        staged.push(ext);
        writeFileSync(file(ext) + '.outputs-tmp', hint.after[ext], 'utf8');
      }
      for (const ext of staged) renameSync(file(ext) + '.outputs-tmp', file(ext));
      return true;
    } catch {
      for (const ext of staged) {
        try { rmSync(file(ext) + '.outputs-tmp', { force: true }); } catch { /* preserve the normal compile */ }
      }
      return false;
    }
  }

  /** From revision `rev` on the source is the long document with only
   * `chapter` in it, `before` sheets into the document (server.js setOuterPaper). */
  noteWindow(chapter, rev, before = 0) {
    const now = this.windows.at(-1);
    if ((now?.chapter ?? null) === (chapter ?? null)) {
      if (now && rev < now.rev) now.rev = rev; // (the edit it was named behind took no revision)
      if (now) now.before = before;
      return;
    }
    this.windows = [...this.windows.slice(-3), { chapter: chapter ?? null, rev, before }];
    this.baselineGaveWay = false;
    // (named late: what compiles is this very chapter's)
    if (!(this.runningJob?.rev >= rev)) this.#leaveChapter();
  }

  // Another chapter is in front. What compiles is a chapter nobody sees any
  // more: it ends here, and the preamble of the next one is read while the
  // host's text of it is on its way.
  #leaveChapter() {
    const { running, runningJob } = this;
    if (running) {
      if (!runningJob?.superseding || !runningJob.latex || this.buildLease) return;
      this.leftLatex = runningJob.latex;
      this.#killLatex(runningJob.latex);
    }
    void Promise.resolve(running).then(() => {
      if (typeof this.rootSource === 'string') this.compileAhead(this.rootSource);
    });
  }

  #windowOf(rev) {
    return this.windows.findLast((window) => window.rev <= rev)?.chapter ?? null;
  }

  // No compile of the document, or of the chapter in front, has landed.
  #noPaperYet() {
    return !this.last || this.last.rev < (this.windows.at(-1)?.rev ?? 0);
  }

  // The first compile of a chapter the reader went to: there is no exact page
  // of it, as of a document just opened, and nothing it would repeat.
  #entersChapter(job) {
    const chapter = job && this.last ? this.#windowOf(job.rev) : null;
    return chapter !== null && chapter !== this.#windowOf(this.last.rev) &&
      !(this.lastError && this.#windowOf(this.lastError.rev) === chapter);
  }

  // Another chapter has another aux family: started from the one of the
  // chapter before it, its compile runs twice at least. A chapter the reader
  // comes back to starts from its own, also in a later session.
  #placeWindowSeed(job) {
    const chapter = this.#windowOf(job.rev);
    if (chapter === this.auxWindow) return false;
    this.auxWindow = chapter;
    if (chapter === null) return false;
    const kept = this.windowAux.get(chapter) ?? this.#storedWindowSeed(chapter, job.source);
    if (!kept) return false;
    try {
      for (const name of AUX_FILES) {
        const text = kept.files[path.extname(name).slice(1)];
        if (text === undefined) rmSync(path.join(this.workDir, name), { force: true });
        else writeFileSync(path.join(this.workDir, name), text, 'utf8');
      }
      // (its index too: one that was not there yet asks for another pass, #runIndexTools)
      if (kept.files.ind !== undefined) writeFileSync(path.join(this.workDir, 'canon.ind'), kept.files.ind, 'utf8');
      for (const [name, text] of Object.entries(kept.included)) {
        const file = path.join(this.workDir, name);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, text);
      }
      return true;
    } catch {
      return false; // the compile settles what is there
    }
  }

  // What else a run leaves for the next one to read: a package's own
  // contents or listings file (.ptc, .lol, .mtc1). null: too much to keep.
  #carriedFiles() {
    const carried = {};
    let files = null;
    try { files = parseFlsFiles(readFileSync(path.join(this.workDir, 'canon.fls'), 'utf8'), this.docDir); } catch { /* no recorder */ }
    if (!files) return null;
    const inputs = new Set([...files.inputs].map((file) => path.basename(file)));
    let bytes = 0;
    for (const file of files.outputs) {
      const name = path.basename(file);
      if (!isPathInside(this.workDir, file) || path.dirname(name) !== '.' || !name.startsWith('canon.') || !inputs.has(name) ||
          AUX_FILES.includes(name) || /\.(?:pdf|log|idx|ind|synctex\.gz)$/.test(name)) continue;
      try { carried[name] = readFileSync(path.join(this.workDir, name)); } catch { continue; }
      bytes += carried[name].length;
      if (bytes > MAX_CARRIED_BYTES) return null;
    }
    return carried;
  }

  #ownFile(name) {
    return isPathInside(this.workDir, path.resolve(this.workDir, name));
  }

  #windowSeedFile(chapter) {
    if (!this.projectSeedKey || process.env.TDOM_CANON_PROJECT_SEEDS === '0') return null;
    const key = createHash('sha256').update(`${this.projectSeedKey}\0${chapter}`).digest('hex').slice(0, 32);
    return path.join(this.workDir, PROJECT_SEED_DIR, WINDOW_SEED_DIR, `${key}.json`);
  }

  /** What an engine before this one kept of a chapter, made by the same preamble. */
  #storedWindowSeed(chapter, source) {
    const file = this.#windowSeedFile(chapter);
    if (!file) return null;
    try {
      const stored = JSON.parse(readFileSync(file, 'utf8'));
      if (stored.version !== PROJECT_SEED_VERSION || stored.preamble !== preambleHash(source) ||
          typeof stored.files?.aux !== 'string' || Object.values(stored.files).some((text) => typeof text !== 'string') ||
          Object.keys(stored.included).some((name) => !this.#ownFile(name))) return null;
      const included = Object.fromEntries(Object.entries(stored.included).map(([name, bytes]) => [name, Buffer.from(bytes, 'base64')]));
      return { files: stored.files, included };
    } catch {
      return null;
    }
  }

  #storeWindowSeed(chapter, { files, included }, source) {
    const file = this.#windowSeedFile(chapter);
    if (!file) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      const text = JSON.stringify({ version: PROJECT_SEED_VERSION, preamble: preambleHash(source), files,
        included: Object.fromEntries(Object.entries(included).map(([name, bytes]) => [name, Buffer.from(bytes).toString('base64')])) });
      if (text.length > PROJECT_SEED_MAX_BYTES) return;
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(tmp, text, 'utf8');
      renameSync(tmp, file);
      pruneSeeds(path.dirname(file), WINDOW_SEED_MAX_FILES);
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* the chapter's next first compile starts from none */ }
    }
  }

  // (a run started from it failed)
  #dropWindowSeed(job) {
    const chapter = this.#windowOf(job.rev);
    if (chapter === null) return;
    this.windowAux.delete(chapter);
    const file = this.#windowSeedFile(chapter);
    if (file) try { rmSync(file, { force: true }); } catch { /* best effort */ }
  }

  // the aux family the last run left, and its index
  #seedFiles() {
    const files = {};
    for (const name of [...AUX_FILES, 'canon.ind']) {
      const file = path.join(this.workDir, name);
      if (existsSync(file)) files[path.extname(name).slice(1)] = readFileSync(file, 'utf8');
    }
    return files;
  }

  // (of a compile that landed, or of one left between two passes)
  #keepWindowSeed(generation, source) {
    const chapter = this.#windowOf(generation.rev);
    this.auxWindow = chapter;
    if (chapter === null) return;
    this.windowAux.delete(chapter);
    const carried = this.#carriedFiles();
    if (!carried) return;
    const kept = { files: generation.seedFiles, included: { ...generation.includedAux, ...carried } };
    this.windowAux.set(chapter, kept);
    this.#storeWindowSeed(chapter, kept, source);
    if (this.windowAux.size > MAX_WINDOW_AUX) this.windowAux.delete(this.windowAux.keys().next().value);
  }

  #placePaginationSeed(job) {
    const hint = job.pagination;
    if (!hint || this.last?.id !== hint.baseline || job.inputEpoch !== this.inputEpoch) return false;
    const aux = path.join(this.workDir, 'canon.aux');
    const staged = aux + '.pagination-tmp';
    try {
      if (readFileSync(aux, 'utf8') !== hint.before) return false;
      writeFileSync(staged, hint.after, 'utf8');
      renameSync(staged, aux);
      return true;
    } catch {
      try { rmSync(staged, { force: true }); } catch { /* preserve the normal compile */ }
      return false;
    }
  }

  /** Release a shipping foreground lease after replay rejects the revision. */
  releaseAuthorityDeferral() {
    if (this.disposed || this.pressure !== 'authority') return false;
    const deferred = this.authorityPausedUntil > Date.now() || this.authorityPausedPids.size > 0;
    this.authorityPausedUntil = 0;
    this.#resumeAuthority();
    if (this.pendingJob && !this.running && !this.buildLease) {
      if (this.#hasDisplayDemand(this.pendingJob)) this.#armPending(0, { keepEarlier: true });
      // the refused replay left this compile as the only exact paper
      else if (this.pendingJob.repaginated) this.#armPending(this.delayFor(this.pendingJob), { keepEarlier: true });
    }
    return deferred;
  }

  acquireBuildLease(requestId, ttlMs = BUILD_LEASE_DEFAULT_MS) {
    if (this.disposed || this.resetting || typeof requestId !== 'string' ||
        !/^[A-Za-z0-9:_-]{1,128}$/.test(requestId)) {
      return { acquired: false, reason: 'unavailable' };
    }
    if (this.buildLease) {
      if (this.buildLease.requestId !== requestId) {
        return { acquired: false, reason: 'lease-busy', expiresAt: this.buildLease.expiresAt };
      }
      return {
        acquired: true,
        idempotent: true,
        requestId,
        token: this.buildLease.token,
        expiresAt: this.buildLease.expiresAt,
      };
    }
    const duration = Math.min(BUILD_LEASE_MAX_MS, Math.max(1_000, Number(ttlMs) || BUILD_LEASE_DEFAULT_MS));
    const token = randomUUID();
    const expiresAt = Date.now() + duration;
    const timer = setTimeout(() => this.#releaseBuildLease(requestId, token, 'expired'), duration);
    timer.unref?.();
    this.buildLease = { requestId, token, expiresAt, timer };
    void this.#dropAhead();
    clearTimeout(this.timer);
    this.timer = null;
    this.timerDueAt = 0;
    for (const child of this.authorityChildren) this.#pauseAuthorityChild(child);
    for (const child of this.buildHeavyChildren) this.#pauseBuildHeavyChild(child);
    return { acquired: true, idempotent: false, requestId, token, expiresAt };
  }

  releaseBuildLease(requestId, token) {
    return this.#releaseBuildLease(requestId, token, 'released');
  }

  renewBuildLease(requestId, token, ttlMs = BUILD_LEASE_DEFAULT_MS) {
    if (!this.ownsBuildLease(requestId, token)) return { renewed: false, reason: 'lease-mismatch' };
    const duration = Math.min(BUILD_LEASE_MAX_MS, Math.max(1_000, Number(ttlMs) || BUILD_LEASE_DEFAULT_MS));
    clearTimeout(this.buildLease.timer);
    this.buildLease.expiresAt = Date.now() + duration;
    this.buildLease.timer = setTimeout(
      () => this.#releaseBuildLease(requestId, token, 'expired'),
      duration
    );
    this.buildLease.timer.unref?.();
    return { renewed: true, requestId, token, expiresAt: this.buildLease.expiresAt };
  }

  #releaseBuildLease(requestId, token, reason) {
    const lease = this.buildLease;
    if (!lease) {
      const previous = this.lastBuildLeaseRelease;
      return previous?.requestId === requestId && previous?.token === token
        ? { released: true, alreadyReleased: true, reason: previous.reason }
        : { released: false, reason: 'lease-not-found' };
    }
    if (lease.requestId !== requestId || lease.token !== token) {
      return { released: false, reason: 'lease-mismatch' };
    }
    clearTimeout(lease.timer);
    this.buildLease = null;
    this.lastBuildLeaseRelease = { requestId, token, reason };
    this.#resumeBuildHeavy();
    for (const resolve of this.buildLeaseWaiters) resolve();
    this.buildLeaseWaiters.clear();
    if (this.pendingJob && !this.running && !this.timer && !this.disposed && !this.resetting) {
      this.#armPending(this.delayFor(this.pendingJob, { preserveIdleStart: true }));
    }
    return { released: true, alreadyReleased: false, reason };
  }

  async waitForBuildLease() {
    while (this.buildLease) {
      await new Promise((resolve) => this.buildLeaseWaiters.add(resolve));
    }
  }

  /** Prepare the optional range accelerator through the renderer's tracked
   * process runner. Missing build tools remain an ordinary CLI-fallback case. */
  prepareSyncTeXHelper(timeoutMs = SYNCTEX_HELPER_PREPARE_MS) {
    if (this.disposed || this.resetting) return Promise.resolve(false);
    if (this.syncTeXHelperPreparation) return this.syncTeXHelperPreparation;
    let job;
    job = prepareSyncTeXBatchHelper({
      workDir: this.workDir,
      timeoutMs,
      run: (cmd, args, opts) => this.#exec(cmd, args, opts),
    }).then((executable) => Boolean(executable)).catch(() => false).finally(() => {
      if (this.syncTeXHelperPreparation === job) this.syncTeXHelperPreparation = null;
    });
    this.syncTeXHelperPreparation = job;
    return job;
  }

  async prepareBuildGeneration({
    requestId,
    token,
    source,
    rev,
    inputEpoch = this.inputEpoch,
    pdf,
    pdfHash,
    synctex,
    synctexHash,
    seedFiles = {},
    syncInputMap = [],
    inputManifest = [],
    profile = null,
    passes = 0,
    ms = 0,
  } = {}) {
    if (!this.ownsBuildLease(requestId, token) || this.disposed || this.resetting ||
        typeof source !== 'string' || !Number.isSafeInteger(rev) || rev < 0 ||
        inputEpoch !== this.inputEpoch || typeof pdf !== 'string' || typeof synctex !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(pdfHash || '') || !/^[0-9a-f]{64}$/i.test(synctexHash || '')) {
      throw new Error('invalid Build generation');
    }
    // Usually shared with constructor initialization. Starting here as well
    // covers a helper build interrupted by document reset; artifact hashes,
    // copies and geometry validation proceed in parallel with the C compile.
    const helperPreparation = this.prepareSyncTeXHelper();
    const inputEntries = Array.isArray(syncInputMap) ? syncInputMap : [];
    if (!inputEntries.length || inputEntries.length > 4096) throw new Error('invalid Build SyncTeX input map');
    const inputMap = new Map();
    const outputMap = new Map();
    for (const entry of inputEntries) {
      if (typeof entry?.logicalPath !== 'string' || !path.isAbsolute(entry.logicalPath) ||
          typeof entry?.recordedPath !== 'string' || !path.isAbsolute(entry.recordedPath)) {
        throw new Error('invalid Build SyncTeX input path');
      }
      const logical = path.resolve(entry.logicalPath);
      const recorded = path.resolve(entry.recordedPath);
      if (inputMap.has(logical) && inputMap.get(logical) !== recorded ||
          outputMap.has(recorded) && outputMap.get(recorded) !== logical) {
        throw new Error('ambiguous Build SyncTeX input map');
      }
      inputMap.set(logical, recorded);
      outputMap.set(recorded, logical);
    }
    const allowedSeeds = {};
    let seedBytes = 0;
    for (const [ext, content] of Object.entries(seedFiles ?? {})) {
      if (!['aux', 'toc', 'lof', 'lot', 'out', 'ind'].includes(ext) || typeof content !== 'string') continue;
      seedBytes += Buffer.byteLength(content);
      if (seedBytes > 32 * 1024 * 1024) throw new Error('Build aux seed limit exceeded');
      allowedSeeds[ext] = content;
    }
    const importId = randomUUID();
    const keptPdf = path.join(this.workDir, `canon-import-${importId}.pdf`);
    const keptSynctex = path.join(this.workDir, `canon-import-${importId}.synctex.gz`);
    try {
      const [sourcePdfHash, sourceSynctexHash] = await Promise.all([
        sha256FileAsync(pdf),
        sha256FileAsync(synctex),
      ]);
      if (sourcePdfHash !== pdfHash.toLowerCase() || sourceSynctexHash !== synctexHash.toLowerCase()) {
        throw new Error('Build artifact hash mismatch');
      }
      await Promise.all([copyFile(pdf, keptPdf), copyFile(synctex, keptSynctex)]);
      const [copiedPdfHash, copiedSynctexHash] = await Promise.all([
        sha256FileAsync(keptPdf),
        sha256FileAsync(keptSynctex),
      ]);
      if (copiedPdfHash !== sourcePdfHash || copiedSynctexHash !== sourceSynctexHash) {
        throw new Error('Build artifact changed while copying');
      }
      const info = await this.#exec('pdfinfo', [keptPdf], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
      if (!/^(?:Creator|Producer):.*LuaTeX/im.test(info.stdout || '')) {
        throw new Error('Build PDF was not produced by LuaTeX');
      }
      const pageCount = pdfInfoPageCount(info.stdout || '');
      if (!pageCount) throw new Error('Build PDF has no pages');
      const papers = await pageGeometries(
        keptPdf,
        pageCount,
        (cmd, args, opts) => this.#exec(cmd, args, opts)
      );
      if (papers.length !== pageCount || papers.some((paper) => !paper)) {
        throw new Error('Build PDF geometry is incomplete');
      }
      // A missing helper is non-fatal, but a usable imported generation must
      // not expose its first proof until bounded initialization has settled.
      await helperPreparation;
      if (!this.ownsBuildLease(requestId, token) || this.disposed || this.resetting ||
          inputEpoch !== this.inputEpoch) throw new Error('stale Build generation');
      return {
        requestId,
        token,
        sourceHash: this.#sourceHash(source, inputEpoch),
        rev,
        inputEpoch,
        pdf: keptPdf,
        synctex: keptSynctex,
        pdfHash: copiedPdfHash,
        synctexHash: copiedSynctexHash,
        pageCount,
        papers,
        seedFiles: allowedSeeds,
        syncInputMap: inputMap,
        syncOutputMap: outputMap,
        inputManifest: this.#inputManifestFromRecords(inputManifest),
        profile: profile ? structuredClone(profile) : null,
        passes: Number.isSafeInteger(passes) && passes >= 0 ? passes : 0,
        ms: Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : 0,
      };
    } catch (error) {
      rmSync(keptPdf, { force: true });
      rmSync(keptSynctex, { force: true });
      throw error;
    }
  }

  async commitBuildGeneration(prepared, source, rev) {
    if (!prepared || !this.ownsBuildLease(prepared.requestId, prepared.token) ||
        this.disposed || this.resetting || typeof source !== 'string' || rev !== prepared.rev ||
        prepared.inputEpoch !== this.inputEpoch || prepared.sourceHash !== this.#sourceHash(source, prepared.inputEpoch)) {
      throw new Error('stale Build generation');
    }
    const job = this.pendingJob;
    if (!job || job.rev !== rev || job.inputEpoch !== prepared.inputEpoch ||
        this.#sourceHash(job.source, job.inputEpoch) !== prepared.sourceHash) {
      throw new Error('Build generation does not own the pending source');
    }
    // A Build lease may have stopped a canonical TeX process which began
    // before the lease was acquired. Supersede and settle that exact process
    // before publication. Its catch path is epoch-gated below, so neither a
    // late success nor a timeout may replace/requeue the adopted generation.
    const superseded = this.running;
    this.compileEpoch++;
    if (superseded) {
      for (const child of this.authorityChildren) {
        try {
          if (child.pid) {
            try { process.kill(-child.pid, 'SIGKILL'); }
            catch { child.kill('SIGKILL'); }
          }
        } catch { /* already gone */ }
      }
      for (const child of this.buildHeavyChildren) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      await superseded.catch(() => {});
    }
    if (!this.ownsBuildLease(prepared.requestId, prepared.token) ||
        this.disposed || this.resetting || rev !== prepared.rev ||
        prepared.inputEpoch !== this.inputEpoch ||
        prepared.sourceHash !== this.#sourceHash(source, prepared.inputEpoch)) {
      throw new Error('stale Build generation');
    }
    const currentJob = this.pendingJob;
    if (!currentJob || currentJob.rev !== rev || currentJob.inputEpoch !== prepared.inputEpoch ||
        this.#sourceHash(currentJob.source, currentJob.inputEpoch) !== prepared.sourceHash) {
      throw new Error('Build generation does not own the pending source');
    }
    const id = ++this.idSeq;
    const keptPdf = path.join(this.workDir, `canon-${id}.pdf`);
    const keptSynctex = path.join(this.workDir, `canon-${id}.synctex.gz`);
    try {
      renameSync(prepared.pdf, keptPdf);
      renameSync(prepared.synctex, keptSynctex);
    } catch (error) {
      rmSync(keptPdf, { force: true });
      rmSync(keptSynctex, { force: true });
      this.dropPreparedBuildGeneration(prepared);
      throw error;
    }
    const generation = {
      id,
      rev,
      srcHash: prepared.sourceHash,
      rootDigest: this.#rootDigest(source),
      rootLength: source.length,
      inputEpoch: prepared.inputEpoch,
      pdf: keptPdf,
      synctex: keptSynctex,
      pdfHash: prepared.pdfHash,
      synctexHash: prepared.synctexHash,
      pageCount: prepared.pageCount,
      paper: prepared.papers[0] ? { w: prepared.papers[0].w, h: prepared.papers[0].h } : null,
      papers: prepared.papers,
      passes: prepared.passes,
      ms: prepared.ms,
      readers: 0,
      retired: false,
      filesDeleted: false,
      syncWarnings: [],
      seedFiles: prepared.seedFiles,
      syncInputMap: prepared.syncInputMap,
      syncOutputMap: prepared.syncOutputMap,
      inputManifest: prepared.inputManifest instanceof Map ? prepared.inputManifest : null,
      importedBuildProfile: prepared.profile,
    };
    clearTimeout(this.timer);
    this.timer = null;
    this.timerDueAt = 0;
    this.pendingJob = null;
    this.#clearDisplayDemand(currentJob);
    // The Build already converged this document's aux family. Seed the
    // canonical work directory with it so the first post-Build compile
    // starts at that fixpoint (one pass for a body edit) instead of
    // rebuilding the table of contents from an empty or stale aux over up to
    // three full passes. Every seed extension the Build lacks is removed so
    // no stale file from an older compile survives beside the new ones.
    this.#seedBuildAuxFiles(prepared.seedFiles);
    this.#registerGeneration(generation);
    this.#captureSyncSources(generation, currentJob.source);
    this.lastEndAt = Date.now();
    this.lastError = null;
    this.failedBehindRev = null;
    this.failureWaiverUsed = false;
    void this.prewarmPaintIndex(id);
    try { this.onResult?.(this.info()); } catch { /* observer errors do not revoke a committed generation */ }
    return generation;
  }

  dropPreparedBuildGeneration(prepared) {
    if (!prepared) return;
    if (typeof prepared.pdf === 'string') rmSync(prepared.pdf, { force: true });
    if (typeof prepared.synctex === 'string') rmSync(prepared.synctex, { force: true });
  }

  /** Public snapshot for /doc payloads, reports and SSE events. */
  info() {
    return {
      rev: this.last?.rev ?? 0,
      id: this.last?.id ?? 0,
      pageCount: this.last?.pageCount ?? 0,
      paper: this.last?.paper ?? null,
      papers: this.last?.papers ?? (this.last?.paper ? [this.last.paper] : []),
      passes: this.last?.passes ?? 0,
      ms: this.last?.ms ?? 0,
      rebound: this.last?.rebound ?? 0,
      inFlight: !!(this.running || this.timer || this.pendingJob),
      compiling: Boolean(this.running),
      runningRev: this.runningJob?.rev ?? null,
      scheduledRev: this.pendingJob?.rev ?? null,
      fallbackReason: this.pendingJob?.fallbackReason ?? this.runningJob?.fallbackReason ?? null,
      scheduledInMs: this.timer ? Math.max(0, this.timerDueAt - Date.now()) : null,
      displayDemandRev: this.displayDemand?.rev ?? null,
      viewerWaitingMs: this.viewerWaitSince === null ? null : Date.now() - this.viewerWaitSince,
      error: this.lastError?.message ?? null,
      errorRev: this.lastError?.rev ?? 0,
      ...(this.lastError?.code && { errorCode: this.lastError.code }),
      syncWarnings: this.last?.syncWarnings ?? [],
      authorityPaused: this.authorityPausedPids.size > 0,
      authorityChildren: this.authorityChildren.size,
      authorityPauseRemainingMs: Math.max(0, this.authorityPausedUntil - Date.now()),
      buildLease: this.buildLease ? {
        active: true,
        requestId: this.buildLease.requestId,
        expiresInMs: Math.max(0, this.buildLease.expiresAt - Date.now()),
      } : { active: false },
    };
  }

  /**
   * Debounced, latest-wins scheduling — the ONLY entry point the edit path
   * touches, and it does nothing but store the newest source and arm a
   * timer. The compile itself never blocks an edit.
   */
  schedule(source, rev, { fallbackReason = null, firstPaper = false } = {}) {
    if (this.disposed) return;
    // audit runs (fuzz on CI) compare provisional state only — a full
    // lualatex per engine would OOM a 7GB hosted runner for nothing
    if (process.env.TDOM_NO_CANONICAL === '1') return;
    this.rootSource = source;
    // The edits round-tripped back to compiled content (a root undo, or a
    // child file restored to its compiled bytes): the last generation is the
    // exact compile of this revision and is rebound to it right here, so the
    // edit response and the next anchor see canonical.rev === srcRev.
    if (!this.buildLease && this.#reconcile(source, rev)) {
      // What was typed during the open cancelled out: nothing to catch up.
      this.openingCatchup = null;
      return;
    }
    // engine.open() schedules the opened source before its boot walk, and the
    // walk ends by scheduling the same revision again. That second call must
    // neither queue a second compile of the same bytes behind the running
    // one (it would sit out the cost cooldown as a phantom pending job) nor
    // restart the debounce of the one still waiting. It may only bring the
    // start forward: an opaque document (display pressure) or a closure
    // fallback starts sooner than the structured baseline debounce.
    // A Build lease is exempt: the Build import owns the pending job it
    // creates here (commitBuildGeneration), whatever is already running.
    // A baseline that already failed for these bytes is not compiled again.
    // (the hash only when a job of this very revision runs or failed)
    const sameRunning = this.runningJob?.rev === rev;
    const sameFailed = !this.running && this.lastError?.rev === rev;
    if (!this.buildLease && !this.pendingJob && (sameRunning || sameFailed)) {
      const srcHash = this.#sourceHash(source);
      if (sameRunning && this.runningJob.srcHash === srcHash || sameFailed && this.lastError.srcHash === srcHash) return;
    }
    const waiting = this.pendingJob;
    if (!this.buildLease && waiting && this.timer && waiting.rev === rev && waiting.inputEpoch === this.inputEpoch &&
        waiting.source === source) {
      if (fallbackReason && !waiting.fallbackReason) waiting.fallbackReason = fallbackReason;
      this.#armPending(this.delayFor(waiting), { keepEarlier: true });
      return;
    }
    // A viewer that demanded the revision this edit replaces is still waiting
    // for paper; one that let that revision pass undemanded painted it itself.
    if (waiting && !this.#hasDisplayDemand(waiting)) this.viewerWaitSince = null;
    const now = Date.now();
    this.pendingJob = { source, rev, inputEpoch: this.inputEpoch, scheduledAt: now,
      staleSince: waiting?.staleSince ?? now, fallbackReason };
    this.authorityStaleSince ??= now;
    this.displayStaleSince ??= Date.now();
    if (this.coldBaselineCatchup && !this.#hasColdBaselineCatchup(this.pendingJob)) {
      this.coldBaselineCatchup = null;
    }
    // The allowance runs from this first reservation; later edits join the
    // same pending job and never restart it.
    const opening = this.#openingCatchupFor(this.pendingJob);
    if (opening) opening.since ??= now;
    else this.openingCatchup = null;
    if (!this.#hasDisplayDemand(this.pendingJob)) this.displayDemand = null;
    // Authority re-arms the idle gate, but never the oldest edit's deadline.
    // When canonical is the display, re-arming on every keystroke starved it:
    // typing faster than displayDebounceMs never let a compile start, so the
    // paper only moved once the hands stopped. Keep the earliest due time;
    // the newest pending source is what the timer compiles when it fires.
    // A viewer waiting on demanded paper is the same case in authority mode:
    // each keystroke reset the idle gate before its demand came back, so a
    // page that needed canonical never got it while typing went on.
    const displayCadence = this.pressure !== 'authority' || Boolean(fallbackReason) ||
      this.viewerWaitSince !== null;
    // On a real project open the reader is already waiting for the first
    // sheet. Start its standalone typeset beside the resident boot walk.
    // Edits, the boot sample and imported Build PDFs keep their own cadence.
    const startBaseline = firstPaper && !this.last && !this.runningJob && !this.buildLease;
    this.#armPending(startBaseline ? 0 : this.delayFor(), { keepEarlier: displayCadence });
  }

  /** The display paper has waited past displayMaxWaitMs for canonical. */
  #displayStarved() {
    // In authority mode only a waiting viewer makes the paper due, and its
    // wait, not the first edit, is what has gone on too long.
    const since = this.pressure === 'authority' ? this.viewerWaitSince : this.displayStaleSince;
    return since !== null && Date.now() - since >= this.displayMaxWaitMs;
  }

  #authorityStaleIn() {
    const job = this.pendingJob ?? this.runningJob;
    if (this.pressure !== 'authority' || job?.fallbackReason || this.#hasDisplayDemand(job) ||
        this.authorityStaleSince === null) return Infinity;
    return this.maxStaleMs - (Date.now() - this.authorityStaleSince);
  }

  /** Promote existing work while one or more viewers cannot present this revision. */
  requestDisplay(rev, documentEpoch = 0, { demandId = null, residentImpossible = false } = {}) {
    if (!Number.isSafeInteger(rev) || rev < 0 || !Number.isSafeInteger(documentEpoch) ||
        documentEpoch < 0 || !this.#validDemandId(demandId) || typeof residentImpossible !== 'boolean' ||
        this.disposed || this.resetting)
      return { accepted: false, duplicate: false };
    if (this.displayDemandEpoch !== null && documentEpoch < this.displayDemandEpoch)
      return { accepted: false, duplicate: false };
    if (documentEpoch !== this.displayDemandEpoch) {
      this.displayDemandEpoch = documentEpoch;
      this.lastDisplayDemandRev = -1;
      this.displayDemand = null;
    }
    if (rev < this.lastDisplayDemandRev) return { accepted: false, duplicate: true };
    if (rev > this.lastDisplayDemandRev) {
      this.lastDisplayDemandRev = rev;
      this.displayDemandInputEpoch = this.inputEpoch;
      this.displayDemandClosed = false;
      this.activeDisplayDemandIds.clear();
      this.residentImpossibleDemandIds.clear();
      this.seenDisplayDemandIds.clear();
    }
    const job = this.pendingJob;
    if (this.seenDisplayDemandIds.has(demandId)) {
      // A viewer can discover reflow after first waiting for a chunk. Its
      // existing ownership may escalate once, but never reacquire or extend.
      if (residentImpossible && this.activeDisplayDemandIds.has(demandId) &&
          !this.residentImpossibleDemandIds.has(demandId) && this.#hasDisplayDemand(job) && job.rev === rev) {
        this.residentImpossibleDemandIds.add(demandId);
        this.#armPending(this.delayFor(job), { keepEarlier: true });
      }
      return { accepted: false, duplicate: true };
    }
    if (this.displayDemandClosed || this.displayDemandInputEpoch !== this.inputEpoch ||
        !job || job.rev !== rev || job.inputEpoch !== this.inputEpoch || this.lastError?.rev === rev ||
        this.runningJob?.rev === rev && this.runningJob.inputEpoch === this.inputEpoch)
      return { accepted: false, duplicate: false };
    if (this.seenDisplayDemandIds.size >= 64) return { accepted: false, duplicate: false, limited: true };
    this.seenDisplayDemandIds.add(demandId);
    this.activeDisplayDemandIds.add(demandId);
    if (residentImpossible) this.residentImpossibleDemandIds.add(demandId);
    this.displayDemand = { rev, inputEpoch: job.inputEpoch };
    this.viewerWaitSince ??= Date.now();
    this.#armPending(this.delayFor(job), { keepEarlier: true });
    return { accepted: true, duplicate: false };
  }

  /** A viewer committed complete resident ink before this demanded job started. */
  fulfillDisplay(rev, documentEpoch, demandId) {
    if (!Number.isSafeInteger(rev) || rev < 0 || !Number.isSafeInteger(documentEpoch) ||
        documentEpoch !== this.displayDemandEpoch || !demandId || !this.#validDemandId(demandId) ||
        this.disposed || this.resetting) return { released: false };
    const job = this.pendingJob;
    if (!this.#hasDisplayDemand(job) || job.rev !== rev || !this.activeDisplayDemandIds.has(demandId) ||
        job.inputEpoch !== this.inputEpoch ||
        this.runningJob?.rev === rev && this.runningJob.inputEpoch === this.inputEpoch) return { released: false };
    this.activeDisplayDemandIds.delete(demandId);
    this.residentImpossibleDemandIds.delete(demandId);
    if (this.activeDisplayDemandIds.size) return { released: true, pendingViewers: this.activeDisplayDemandIds.size };
    this.displayDemand = null;
    this.viewerWaitSince = null;
    // Preserve the last edit's idle deadline. Never cancel a running compile
    // or create another job; a prior revision may be running independently.
    if (this.pressure === 'authority') this.#armPending(this.delayFor(job, { preserveIdleStart: true }));
    return { released: true, pendingViewers: 0 };
  }

  #validDemandId(id) {
    return id === null || typeof id === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(id);
  }

  #hasDisplayDemand(job) {
    return !!(job && this.displayDemand && job.rev === this.displayDemand.rev &&
      job.inputEpoch === this.displayDemand.inputEpoch && this.activeDisplayDemandIds.size);
  }

  #hasColdBaselineCatchup(job) {
    const credit = this.coldBaselineCatchup;
    return Boolean(job && credit && this.last?.id === credit.baselineId &&
      job.rev === credit.rev && job.inputEpoch === credit.inputEpoch && job.source === credit.source);
  }

  #openingCatchupFor(job) {
    const credit = this.openingCatchup;
    return job && credit && this.last?.id === credit.baselineId && this.inputEpoch === credit.inputEpoch &&
      job.inputEpoch === credit.inputEpoch ? credit : null;
  }

  /**
   * The host held edits back while the document opened onto `baselineId`, a
   * Build generation adopted by that open, and the edit path has now accepted
   * them. Their first compile may start within openingCatchupMs of its
   * reservation (delayFor). Granted once per adopted generation; it ends with
   * that compile's start, a newer generation, changed inputs, a reset, or the
   * edits cancelling out. It starts nothing by itself.
   */
  grantOpeningCatchup(baselineId) {
    if (this.disposed || this.resetting || !(this.openingCatchupMs >= 0) || !this.last ||
        this.last.id !== baselineId || !this.last.importedBuildProfile ||
        this.openingCatchupSpent === baselineId) return false;
    if (this.openingCatchup?.baselineId === baselineId) return true;
    this.openingCatchup = { baselineId, inputEpoch: this.inputEpoch, since: null };
    return true;
  }

  #clearDisplayDemand(job) {
    if (this.#hasDisplayDemand(job)) this.displayDemand = null;
    if (this.lastDisplayDemandRev === job.rev && this.displayDemandInputEpoch === job.inputEpoch) {
      this.activeDisplayDemandIds.clear();
      this.residentImpossibleDemandIds.clear();
      this.displayDemandClosed = true;
    }
  }

  #armPending(delay, { keepEarlier = false } = {}) {
    if (this.buildLease) return;
    const wait = Math.max(0, Number(delay) || 0);
    const dueAt = Date.now() + wait;
    if (keepEarlier && this.timer && this.timerDueAt <= dueAt) return;
    clearTimeout(this.timer);
    this.timerDueAt = dueAt;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.timerDueAt = 0;
      this.#drain({ waitForResident: true });
    }, wait);
    this.#armAhead();
  }

  // ------------------------------------------- the preamble ahead of the text

  #chapterOfBook() {
    return this.partOfBook || (this.windows.at(-1)?.chapter ?? null) !== null;
  }

  #oneChapter() {
    return this.#chapterOfBook() && process.env.TDOM_CANON_AHEAD !== '0';
  }

  /** canon.tex for a source. */
  #rootText(source) {
    const { preamble } = documentBounds(source);
    return (preambleFromFolder(source.slice(0, preamble.end), source, this) + source.slice(preamble.end)).replace(/\r\n?/g, '\n');
  }

  // The compile the timer waits for is begun so much earlier that its
  // preamble is read when it is due.
  #armAhead() {
    clearTimeout(this.aheadTimer);
    this.aheadTimer = null;
    if (!this.timer || !this.pendingJob || !(this.preambleMs > 0) || !this.#oneChapter()) return;
    this.aheadTimer = setTimeout(() => {
      this.aheadTimer = null;
      if (this.pendingJob && !this.running) this.compileAhead(this.pendingJob.source, { background: !this.#hasDisplayDemand(this.pendingJob) });
    }, Math.max(0, this.timerDueAt - Date.now() - this.preambleMs));
    this.aheadTimer.unref?.();
  }

  /** Begin the next compile of a chapter with the preamble of `source`.
   * `beside`: the run of that same text which is under way. */
  compileAhead(source, { background = true, beside = null } = {}) {
    if (this.disposed || this.resetting || this.buildLease || this.running && !beside || this.aheadLeaving || !this.#oneChapter()) return null;
    const text = beside?.text ?? this.#rootText(source);
    if (this.ahead) {
      if (this.ahead.text === text && this.ahead.state !== 'ended') {
        // (begun in the background, waited for now: typing holds it no more)
        if (!background) this.#releaseToDisplay(this.ahead.child);
        this.#keepAhead();
        return this.ahead;
      }
      void this.#dropAhead();
      return null;
    }
    const furnitureWatch = beside?.furnitureWatch ?? this.furnitureWatch ?? '';
    let run;
    try {
      const tex = path.join(this.workDir, 'canon.tex');
      // (what the run beside it reads is written already)
      if (!beside) writeFileSync(tex, text, 'utf8');
      const watch = beside ? furnitureWatch && path.join(this.workDir, 'canon.furniture-watch') : this.#placeFurnitureWatch(furnitureWatch);
      run = this.#launchLatex(tex, background, watch, true, true);
    } catch {
      return null; // (the compile itself says what is wrong)
    }
    run.catch(() => { /* whoever takes it reports it */ });
    this.ahead = new CompileAhead({ text, run, furnitureWatch, inputEpoch: this.inputEpoch, now: () => this.awakeNow(),
      kill: (child) => this.#killLatex(child), dir: this.workDir, writes: beside?.writes, ...(this.aheadFree ? { free: this.aheadFree } : {}) });
    this.#keepAhead();
    return this.ahead;
  }

  // (begun for a text that did not come: it holds a preamble's memory)
  #keepAhead() {
    const { ahead } = this;
    // (how much memory is free is asked as the wait begins, and the system
    // answers a few ms later: a run that is no longer the one waiting by
    // then is not kept by this. `aheadFree`: the tests say how much.)
    void ahead?.arrival.then(() => {
      clearTimeout(ahead.kept);
      return Promise.resolve().then(this.aheadFree ?? readAvailableMemory).catch(() => null);
    }).then((free) => {
      clearTimeout(ahead.kept);
      if (this.ahead !== ahead) return;
      ahead.kept = setTimeout(() => { if (this.ahead === ahead && !this.pendingJob) void this.#dropAhead(); }, aheadKeepMs(free));
      ahead.kept.unref?.();
    });
  }

  // An edit that moves a label or a page takes a second pass, and that one a
  // preamble as long as the pages: it is read while the first pass sets them,
  // if there is memory for a preamble twice.
  #secondBeside(first, background) {
    if (!first?.spare || this.ahead) return null;
    return first.makeWay(() => this.compileAhead(null, { background, beside: first }));
  }

  // (it writes the same canon.* files: nothing else may start before it is gone)
  #dropAhead() {
    clearTimeout(this.aheadTimer);
    this.aheadTimer = null;
    const ahead = this.ahead;
    if (!ahead) return this.aheadLeaving ?? Promise.resolve();
    this.ahead = null;
    const leaving = this.aheadLeaving = ahead.stop().finally(() => {
      if (this.aheadLeaving === leaving) this.aheadLeaving = null;
    });
    return leaving;
  }

  /** The run begun for this very root, waiting at the end of its preamble,
   * when nothing it has read is another text now; otherwise none is left. */
  async #takeAhead(text) {
    const ahead = this.ahead;
    if (ahead?.text === text && await ahead.arrival && ahead === this.ahead && (ahead.takeNames(), this.#aheadCurrent(ahead))) {
      this.ahead = null;
      this.preambleMs = ahead.ms;
      return ahead;
    }
    await this.#dropAhead();
    return null;
  }

  #aheadCurrent(ahead) {
    const read = this.#recordedProjectInputs();
    if (!read) return false;
    const changed = new Set();
    for (let epoch = ahead.inputEpoch + 1; epoch <= this.inputEpoch; epoch++) {
      const paths = this.inputInvalidations.get(epoch);
      if (!paths) return false;
      for (const file of paths) changed.add(file);
    }
    // (written for this very run, in the millisecond it began)
    const watch = path.join(this.workDir, 'canon.furniture-watch');
    return read.every(([logical, recorded]) => {
      if (logical === watch) return true;
      if (changed.has(logical) || !this.#readsEffective(logical, recorded)) return false;
      try { return statSync(recorded).mtimeMs < ahead.startedAt; } catch { return false; }
    });
  }

  // (a text the editor came to hold after TeX had listed the folders may
  // have been read from its saved file)
  #readsEffective(logical, recorded) {
    try { return realpathSync(this.#effectiveInputPath(logical)) === realpathSync(recorded); } catch { return false; }
  }

  #killLatex(child) {
    if (!child?.pid) return;
    try {
      if (this.authorityChildren.has(child)) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
  }

  // A paragraph in a short article should not wait out the idle window of
  // a book. Use the last successful full compile as a measure of its cost.
  // Even a cached, subsecond compile waits for a real pause in typing.
  // A chapter of a long book waits for that pause alone, not for twice what
  // the compile takes (20 s): its preamble is read already (#armAhead), typing
  // holds the compile (authorityPausedUntil), and the cost cooldown bounds how
  // often it runs.
  get idleMs() {
    if (this.configuredIdleMs != null) return this.configuredIdleMs;
    const cost = this.last?.ms;
    if (!(cost > 0)) return 30_000;
    return this.#chapterOfBook() ? Math.min(5000, Math.max(1500, cost / 2)) : Math.min(30_000, Math.max(1500, 2 * cost));
  }

  // Setting it pins the idle window, as TDOM_CANON_IDLE does.
  set idleMs(value) {
    this.configuredIdleMs = value;
  }

  /**
   * Delay before the next compile may start, measured from the LAST edit
   * (schedule() re-arms the timer on every edit, so this is an idle gate).
   * Authority (structured) mode: one fast baseline compile per document,
   * then idleMs of quiet OR maxStaleMs since the oldest uncompiled edit,
   * always behind the cost-proportional cooldown. Opaque mode, a revision
   * explicitly needed for display and a revision whose native replay was
   * refused for its page count
   * use a short debounce plus a half-duty cost cooldown. Public for tests.
   */
  delayFor(job = this.pendingJob, { preserveIdleStart = false } = {}) {
    if (this.#entersChapter(job)) return 0;
    const now = Date.now();
    const since = now - this.lastEndAt;
    const demanded = this.#hasDisplayDemand(job);
    const needsPDF = demanded && this.residentImpossibleDemandIds.size > 0;
    // The viewer may spend part of this source revision's quiet period
    // checking the resident layout. A definitive refusal must not restart
    // that same debounce from the time its display request reached us.
    // A complete native replay already established that this PDF cannot
    // paint the new page sequence: no exact page of this revision can be
    // shown before this compile lands, and every later replay is refused
    // against the same page count. The replay itself ran through the quiet
    // since the edit, so that time counts toward the debounce.
    const repaginated = !!job?.repaginated;
    const quiet = (needsPDF || repaginated) && Number.isFinite(job.scheduledAt) ? Math.max(0, now - job.scheduledAt) : 0;
    // A waiting viewer starts at once; the cost cooldown below still limits
    // sustained recompilation.
    const displayWait = needsPDF && repaginated ? 0 : Math.max(0, this.displayDebounceMs - quiet);
    // One bounded exception to the display cooldown: the first canonical
    // baseline may land for revision N after an already-accepted edit made
    // revision N+1 the only presentable source. If that edit has no resident
    // display path, waiting another full long-document cooldown merely keeps
    // old pixels on screen. #drain grants this only to the job immediately
    // behind a successfully landed first baseline; later compiles retain the
    // normal duty-cycle bound. The credit persists across the first
    // baseline's result broadcast so a viewer's soft demand can escalate.
    if (needsPDF && this.#hasColdBaselineCatchup(job)) return displayWait;
    // The compile before failed on a source this edit has moved past (a
    // command half typed when it started, typically) and made no paper: the
    // pages only canonical paints stay without it until the next one lands,
    // and the cost cooldown behind a long document's failure was 94 s on
    // top of the compile (tex64-internal #121). The writing-idle gate stays.
    const failedBehind = this.failedBehindRev !== null && Number(job?.rev) > this.failedBehindRev;
    if (this.pressure !== 'authority' || job?.fallbackReason || demanded || repaginated) {
      // canonical is needed for display — stay responsive on small
      // documents, but never let a long document compile back-to-back
      if (!this.last?.ms || failedBehind) return displayWait;
      const cost = this.#chapterOfBook() ? this.#authorityCooldownMs() : this.typesetEstimateMs();
      const cool = Math.min(cost * this.displayCooldownFactor, this.displayCooldownCapMs);
      const wait = Math.max(displayWait, cool - since);
      // (a viewer asking for the paper of what was typed during the open
      // must not get it later than one that asks for nothing)
      return this.pressure !== 'authority' || job?.fallbackReason ? wait : this.#withinOpeningCatchup(job, wait, now);
    }
    const elapsed = preserveIdleStart && Number.isFinite(job?.scheduledAt)
      ? Math.max(0, Date.now() - job.scheduledAt) : 0;
    const stale = this.#authorityStaleIn();
    if (!this.last?.ms) return Math.max(0, Math.min(this.debounceMs - elapsed, stale)); // fast first baseline
    if (failedBehind) return Math.max(0, Math.min(this.idleMs - elapsed, stale));
    const cooldown = Math.min(this.#authorityCooldownMs(), this.cooldownCapMs);
    const wait = Math.max(0, Math.min(this.idleMs - elapsed, stale), cooldown - since);
    return this.#withinOpeningCatchup(job, wait, now);
  }

  /** `wait`, or the rest of the allowance of what was typed while the document opened. */
  #withinOpeningCatchup(job, wait, now) {
    const opening = this.#openingCatchupFor(job);
    if (!opening || opening.since === null) return wait;
    return Math.min(wait, Math.max(0, opening.since + this.openingCatchupMs - now));
  }

  /**
   * Compile now (used by PDF export and tests): skips the debounce, reuses
   * the last good compile when the source is unchanged, and returns the
   * result record (throws when this exact source cannot be compiled).
   * Compiles exactly the snapshot it was handed — it never loop-chases
   * keystrokes that land during the compile (the old settle()-based path
   * ran full compiles back-to-back for as long as the user kept typing
   * during an export). Newer edits stay on the normal cadence timer.
   */
  async ensure(source, rev) {
    await this.waitForBuildLease();
    if (this.#reconcile(source, rev)) return this.last;
    while (this.running) await this.running;
    if (this.disposed) throw new Error('renderer disposed');
    if (this.#reconcile(source, rev)) return this.last;
    const inputEpoch = this.inputEpoch;
    const srcHash = this.#sourceHash(source, inputEpoch);
    // No await between the check above and this assignment: #drain and
    // ensure both claim `running` synchronously, so two compiles can never
    // share the workdir.
    const compileEpoch = this.compileEpoch;
    const queued = this.pendingJob;
    if (queued?.rev === rev && queued.inputEpoch === inputEpoch && queued.source === source) {
      // Export is taking over this opening baseline. Its timer can fire
      // during this compile and leave a phantom job with no wakeup.
      clearTimeout(this.timer);
      this.timer = null;
      this.timerDueAt = 0;
      this.pendingJob = null;
    }
    this.runningJob = { rev, inputEpoch, srcHash };
    this.running = this.#compile({ source, rev, inputEpoch, compileEpoch })
      .catch((err) => {
        if (compileEpoch !== this.compileEpoch || err?.tdomSuperseded) return;
        this.lastError = { rev, message: String(err?.message || err), code: err?.code };
      })
      .finally(() => {
        this.running = null;
        this.runningJob = null;
        this.#clearDisplayDemand({ rev, inputEpoch });
      });
    const compiled = await this.running;
    if (compileEpoch !== this.compileEpoch) {
      if (this.#generationCurrent(this.last, source)) return this.last;
      throw new Error('canonical compile superseded');
    }
    if (compiled?.srcHash === srcHash && this.generations.has(compiled.id)) {
      this.lastEndAt = Date.now();
      try {
        this.onResult?.(this.info());
      } catch {
        /* observer errors must not break the export path */
      }
      return compiled;
    }
    this.lastEndAt = Date.now();
    try {
      this.onResult?.(this.info());
    } catch {
      /* observer errors must not break the export path */
    }
    if (this.last && this.last.srcHash === srcHash) return this.last;
    if (this.#reconcile(source, rev)) return this.last;
    throw new Error(this.lastError?.message || 'canonical compile failed');
  }

  /** Wait until no compile is queued or running (tests / export). */
  async settle() {
    await this.waitForBuildLease();
    while (this.timer || this.running || this.pendingJob) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
        this.timerDueAt = 0;
      }
      await (this.running ?? this.#drain());
    }
  }

  async #drain({ waitForResident = false } = {}) {
    if (this.running) return this.running;
    if (!this.pendingJob) return;
    if (this.buildLease) return;
    const job = this.pendingJob;
    // Every keystroke renews the shipping foreground lease, so while typing
    // goes on it never ends. Once the viewer has waited past
    // displayMaxWaitMs the replay has had its chance and the paper is still
    // missing: the demanded compile stops yielding to it.
    if (this.pressure === 'authority' && this.#hasDisplayDemand(job) &&
        Date.now() < this.authorityPausedUntil && !this.#displayStarved()) {
      this.#armPending(this.authorityPausedUntil - Date.now());
      return;
    }
    if (waitForResident && !job.fallbackReason && this.pressure === 'authority' && !this.#hasDisplayDemand(job) &&
        this.viewerWaitSince !== null) {
      // The timer was kept for a viewer that demanded the revision this one
      // replaced. It renews the demand as soon as this revision's pages reach
      // it; without a renewal it painted them itself, and the job is ordinary
      // authority work again.
      const renew = job.scheduledAt + DEMAND_RENEW_MS - Date.now();
      if (renew > 0) {
        this.#armPending(Math.min(25, renew));
        return;
      }
      this.viewerWaitSince = null;
      this.#armPending(this.delayFor(job, { preserveIdleStart: true }));
      return;
    }
    if (waitForResident && !job.fallbackReason && this.pressure === 'authority' && this.#hasDisplayDemand(job) &&
        !this.residentImpossibleDemandIds.size && typeof this.residentDisplayState === 'function') {
      const state = this.residentDisplayState(job.rev);
      // Give only this foreground cohort a bounded chance to supply exact
      // pixels, then allow its viewer's fulfillment to arrive. Cold queues,
      // isolated fallback, export/settle and canonical-only work never wait.
      // The bound runs from when the viewer began waiting: measured from each
      // newest edit, typing faster than it renewed the chance forever.
      const remaining = Math.min(job.scheduledAt, this.viewerWaitSince ?? Infinity) + 2000 - Date.now();
      const ack = Number.isFinite(state?.settledAt) ? state.settledAt + 500 - Date.now() : 0;
      const wait = state?.pending ? Math.min(25, remaining) : Math.min(ack, remaining);
      if (wait > 0) {
        this.#armPending(wait);
        return;
      }
    }
    if (this.#oneChapter() && !this.#generationCurrent(this.last, job.source)) {
      // The job stays pending while the preamble is read, and while what was
      // typed since is on its way here: the compile is of the newest text.
      if (this.aheadLeaving) await this.aheadLeaving;
      const ahead = this.pendingJob && this.compileAhead(this.pendingJob.source, { background: !this.#hasDisplayDemand(this.pendingJob) });
      if (ahead?.state === 'preamble') {
        await ahead.arrival;
        return this.#drain({ waitForResident });
      }
      // (from when it is waited for: the preamble may have been read long before,
      // and each keystroke makes the job another one)
      if (ahead?.state === 'gate' && this.textToCome?.(job.rev) &&
          this.awakeNow() - (this.comingSince ??= this.awakeNow()) < TEXT_TO_COME_MS) {
        await new Promise((resolve) => { setTimeout(resolve, 50); });
        return this.#drain({ waitForResident });
      }
      this.comingSince = null;
      if (this.running) {
        await this.running;
        if (this.pendingJob && !this.timer && !this.disposed) this.#armPending(this.delayFor(this.pendingJob));
        return;
      }
      if (this.pendingJob !== job || this.buildLease) return this.#drain({ waitForResident });
    }
    if (this.#hasColdBaselineCatchup(job)) this.coldBaselineCatchup = null;
    if (this.openingCatchup) {
      this.openingCatchupSpent = this.openingCatchup.baselineId;
      this.openingCatchup = null;
    }
    this.pendingJob = null;
    if (this.#generationCurrent(this.last, job.source)) {
      // the newest source is already compiled (an export ran it, or the
      // edits round-tripped back) — record the rev, skip the compile
      this.#clearDisplayDemand(job);
      this.#reconcile(job.source, job.rev);
      return;
    }
    const startedWithoutCanonical = !this.last, startedFirst = this.#noPaperYet();
    if (this.failedBehindRev !== null && job.rev > this.failedBehindRev) {
      this.failureWaiverUsed = true;
      this.failedBehindRev = null;
    }
    const compileEpoch = this.compileEpoch;
    this.runningJob = {
      rev: job.rev,
      inputEpoch: job.inputEpoch,
      fallbackReason: job.fallbackReason,
      srcHash: this.#sourceHash(job.source, job.inputEpoch),
      superseding: true,
    };
    this.running = this.#compile({
      ...job,
      compileEpoch,
      // Scheduled authority confirmation is intentionally below the live
      // complete-PDF path. Export, opaque display and demanded revisions stay
      // at normal priority because the user is directly waiting for them.
      background: this.pressure === 'authority' && !job.fallbackReason && !this.#hasDisplayDemand(job),
      // Scheduled work yields between passes once a newer edit is queued or
      // a rebind made a newer revision current; export/ensure never does.
      superseding: true,
    })
      .catch((err) => {
        // (its chapter was left before the one in front has a text: that may yet not come)
        if (err?.tdomLeft && compileEpoch === this.compileEpoch && !this.disposed) this.pendingJob ??= job;
        if (compileEpoch !== this.compileEpoch || err?.tdomSuperseded) return;
        this.lastError = {
          rev: job.rev,
          message: String(err?.message || err),
          code: err?.code,
          srcHash: this.#sourceHash(job.source, job.inputEpoch),
        };
        // execFile's wall timeout keeps advancing while SIGSTOP holds a
        // pre-existing compile. Preserve that exact job for one normal
        // post-Build retry; a newer edit remains latest-wins.
        if (this.buildLease && job.inputEpoch === this.inputEpoch &&
            (!this.pendingJob || this.pendingJob.rev <= job.rev)) {
          this.pendingJob = job;
        } else if (/^Command failed/.test(this.lastError.message) && this.killedRetryRev !== job.rev &&
            !this.disposed && job.inputEpoch === this.inputEpoch &&
            (!this.pendingJob || this.pendingJob.rev <= job.rev)) {
          // The compile was ended from outside and TeX reported nothing (a
          // Build that took over, a busy machine). Nothing else would start
          // it again before the next edit, and until then the document has no
          // canonical page: Live stayed behind the Build PDF. Once per revision.
          this.killedRetryRev = job.rev;
          this.pendingJob = job;
          clearTimeout(this.timer);
          this.timerDueAt = Date.now() + 2000;
          this.timer = setTimeout(() => {
            this.timer = null;
            this.timerDueAt = 0;
            this.#drain({ waitForResident: true });
          }, 2000);
        }
      })
      .finally(() => {
        this.running = null;
        this.runningJob = null;
        this.#clearDisplayDemand(job);
      });
    await this.running;
    if (compileEpoch !== this.compileEpoch) return;
    this.lastEndAt = Date.now();
    // (failed, and no generation of it or later: the next source's compile
    // need not wait out the cost cooldown, once per run of failures)
    if (this.lastError?.rev === job.rev && !(Number(this.last?.rev) >= job.rev) && !this.failureWaiverUsed) {
      this.failedBehindRev = job.rev;
    }
    try {
      this.onResult?.(this.info());
    } catch {
      /* observer errors must not break the drain loop */
    }
    // An edit landed while we compiled: converge on the newest source — at
    // the job's authority/display cadence, not immediately. Unconditional re-drain
    // ran full compiles back-to-back for as long as the user kept typing,
    // which was the single biggest CPU sink on long documents. settle()
    // still converges promptly for exports/tests (it clears the timer and
    // drains directly).
    if (this.pendingJob && !this.disposed) {
      const landedFirst = startedFirst &&
        this.last?.rev === job.rev && this.last?.inputEpoch === job.inputEpoch;
      if (landedFirst && this.pendingJob.rev > job.rev) {
        if (startedWithoutCanonical) {
          this.coldBaselineCatchup = {
            baselineId: this.last.id,
            rev: this.pendingJob.rev,
            inputEpoch: this.pendingJob.inputEpoch,
            source: this.pendingJob.source,
          };
        }
        // What was typed while the document opened, or while Live moved to
        // the chapter, has waited through its first compile already: the
        // paper of it follows within openingCatchupMs of the typing, not a
        // cost cooldown later.
        if (this.openingCatchupMs >= 0 && this.pendingJob.inputEpoch === this.inputEpoch) {
          this.openingCatchup = { baselineId: this.last.id, inputEpoch: this.inputEpoch, since: this.pendingJob.scheduledAt };
        }
      }
      // A timer armed during the compile used the previous compile's cost
      // and end time. Rebase ordinary authority work onto the new cooldown.
      const authority = this.pressure === 'authority' && !this.pendingJob.fallbackReason &&
        !this.#hasDisplayDemand(this.pendingJob) && this.viewerWaitSince === null;
      if (authority || !this.timer) {
        this.#armPending(this.delayFor(this.pendingJob, { preserveIdleStart: authority }));
      }
    } else if (this.last?.rev === job.rev && !this.disposed) {
      // (the chapter's next edit finds the preamble read)
      this.compileAhead(job.source);
    }
  }

  async #compile(job) {
    // The first compile of an open may start from the project's kept aux
    // (restoreProjectSeeds). If that run fails, the kept aux may be why (a
    // package the preamble no longer loads wrote it): forget it and compile
    // once more from nothing, which is exactly the unseeded behaviour. The
    // failed run already removed its mutable aux files.
    const projectSeeded = this.projectSeedsPlaced === true;
    const windowSeeded = this.#placeWindowSeed(job);
    const seeded = windowSeeded || this.#placePaginationSeed(job) || this.#placeOutputSeed(job) || projectSeeded;
    this.projectSeedsPlaced = false;
    try {
      return await this.#compileOnce(job);
    } catch (error) {
      const epoch = job.compileEpoch ?? this.compileEpoch;
      if (!seeded || error?.tdomSuperseded || this.disposed || epoch !== this.compileEpoch) throw error;
      if (projectSeeded) this.#dropProjectSeeds();
      if (windowSeeded) this.#dropWindowSeed(job);
      return this.#compileOnce(job);
    } finally { this.#releaseAhead(); }
  }

  async #compileOnce({ source, rev, inputEpoch = this.inputEpoch, background = false,
    compileEpoch = this.compileEpoch, superseding = false }) {
    const superseded = () => {
      const err = new Error('canonical compile superseded');
      err.tdomSuperseded = true;
      return err;
    };
    // (between two passes)
    const leave = () => {
      const seedFiles = this.#seedFiles();
      this.#keepWindowSeed({ rev, seedFiles, includedAux: includedAuxOf(seedFiles.aux, this.workDir) }, source);
      throw superseded();
    };
    const srcHash = this.#sourceHash(source, inputEpoch);
    const tex = path.join(this.workDir, 'canon.tex');
    const text = this.#rootText(source);
    let ahead = this.ahead || this.aheadLeaving ? await this.#takeAhead(text) : null;
    if (ahead && !background) this.#releaseToDisplay(ahead.child);
    const compileStartedAt = performance.timeOrigin + performance.now();
    // (its cost is the preamble's too)
    const awakeAtStart = this.awakeNow() - (ahead?.ms ?? 0);
    if (!ahead) writeFileSync(tex, text, 'utf8');
    // (a chapter starts from the aux of every \include as well, #placeWindowSeed:
    // there canon.aux stands still while a label in one of them moves)
    const children = this.#oneChapter();
    const auxTexts = () => AUX_FILES.map((f) => {
      try {
        const text = readFileSync(path.join(this.workDir, f), 'utf8');
        return children && f === 'canon.aux' ? [text, ...Object.entries(includedAuxOf(text, this.workDir)).flat()] : [text];
      } catch {
        return null;
      }
    });
    // A chapter prints few of the lists it writes for: a line for a list no
    // run of it opens (\@writefile{toc}, the book's contents being in another
    // chapter) and the bookmarks (.out) change nothing on its pages. A pass
    // for them alone was half of what an edit's exact paper took.
    const settled = (was, is) => {
      const opened = children ? this.#auxOpened() : null;
      const seen = (texts, k) => JSON.stringify(!opened || texts === null ? texts : AUX_FILES[k] === 'canon.out' ? []
        : texts.map((text) => text.replace(/^\\@writefile\{(\w+)\}.*\n?/gm, (line, ext) => (opened.has(`canon.${ext}`) ? line : ''))));
      return is.every((texts, k) => seen(texts, k) === seen(was[k], k));
    };
    const startedAt = Date.now();
    let passes = 0;
    let awakeAtLastPass = awakeAtStart;
    let log = '';
    let furnitureMs = 0;
    // (whether this compile says which pages carried paint added at shipout: ship-paint.lua)
    const shipPaintWatch = !!this.shipPaintWatch;
    const furnitureWatch = ahead ? ahead.furnitureWatch : this.furnitureWatch ?? '';
    const furnitureWatchFile = this.#placeFurnitureWatch(furnitureWatch);
    let before = auxTexts();
    // Whether a newer text is waited for more than this compile's next pass.
    const giveWay = () => {
      if (!superseding) return;
      // A chapter's first page can be of the newer text as well: the compile
      // of that one goes on from here (once: the page must come while typing
      // goes on).
      if (this.#noPaperYet() && !this.baselineGaveWay && this.pendingJob?.rev > rev && children) {
        this.baselineGaveWay = true;
        leave();
      }
      // Another pass of an obsolete snapshot only delays the revision the
      // viewer is waiting for. The first baseline is exempt (#compileObsolete).
      if (this.#compileObsolete(rev, { pending: true }) && !this.#displayStarved() &&
          !(background && this.#authorityStaleIn() <= 0)) leave();
    };
    try {
    // aux fixpoint, the honest way latexmk does it: rerun while the aux
    // family keeps changing (toc page numbers, forward refs), capped
    while (passes < MAX_PASSES) {
      passes++;
      if (passes > 1 && this.ahead) {
        // (what was typed while its preamble was read finds it read)
        this.#releaseAhead();
        await this.ahead.arrival;
        giveWay();
        ahead = await this.#takeAhead(text);
      }
      awakeAtLastPass = passes === 1 ? awakeAtStart : this.awakeNow() - (ahead?.ms ?? 0);
      const begun = ahead;
      ahead = null;
      const run = this.#runLatex(tex, background, furnitureWatchFile, shipPaintWatch, begun);
      const alone = passes === 1 ? this.#secondBeside(begun, background) : null;
      let needed = false;
      try {
        log = await run;
        needed = !settled(before, auxTexts());
      } finally {
        await alone?.(needed);
        if (this.ahead?.stopping) await this.#dropAhead(); // (it could not be held)
      }
      if (furnitureWatch) furnitureMs += Number(/^TDOMHF T (\d+)$/m.exec(log)?.[1] ?? 0) / 1000;
      if (this.disposed) throw new Error('renderer disposed');
      if (compileEpoch !== this.compileEpoch) throw new Error('canonical compile superseded');
      const indexChanged = await this.#runIndexTools(background);
      if (this.disposed) throw new Error('renderer disposed');
      if (compileEpoch !== this.compileEpoch) throw new Error('canonical compile superseded');
      const after = auxTexts();
      const changed = !settled(before, after) || indexChanged ||
        !!begun && !this.#recordedProjectInputs()?.every(([logical, recorded]) => this.#readsEffective(logical, recorded));
      before = after;
      if (!changed) break;
      giveWay();
    }
    // A rebind made a newer revision current while this snapshot compiled:
    // publishing it would move canonical backwards. Scheduled work stops
    // here; an export keeps its bytes without promotion.
    const obsolete = this.#compileObsolete(rev);
    if (obsolete && superseding) throw superseded();
    const pdf = path.join(this.workDir, 'canon.pdf');
    const pageCount = pageCountFrom(log);
    if (!existsSync(pdf) || !pageCount) {
      const error = new Error(texErrorFrom(log) || 'lualatex produced no PDF');
      if (/^(?:warning\s+\(pdf backend\):\s*)?no pages of output\.\s*$/im.test(log)) error.code = 'TDOM_PREVIEW_NO_PAGES';
      throw error;
    }
    // keep the PDF under a per-compile name: a page-SVG request racing the
    // NEXT compile must still read the pixels it was issued against
    const id = ++this.idSeq;
    const kept = path.join(this.workDir, `canon-${id}.pdf`);
    copyFileSync(pdf, kept);
    const synctexSource = path.join(this.workDir, 'canon.synctex.gz');
    const keptSynctex = path.join(this.workDir, `canon-${id}.synctex.gz`);
    const hasSynctex = existsSync(synctexSource);
    if (hasSynctex) copyFileSync(synctexSource, keptSynctex);
    const papers = await pageGeometries(
      kept,
      pageCount,
      (cmd, args, opts) => this.#exec(cmd, args, opts)
    );
    const firstPaper = papers[0] ?? null;
    const seedFiles = this.#seedFiles();
    // Only a compile no input change interrupted can vouch for the bytes it
    // read; otherwise the generation keeps epoch-only identity.
    const syncInputAliases = new Map();
    const inputManifest = this.#inputManifestFromRecorder(syncInputAliases, inputEpoch === this.inputEpoch);
    const generation = {
      id,
      rev,
      srcHash,
      rootDigest: this.#rootDigest(source),
      rootLength: source.length,
      inputEpoch,
      syncInputAliases,
      inputManifest,
      startedAt,
      pdf: kept,
      synctex: hasSynctex ? keptSynctex : null,
      pdfHash: sha256File(kept),
      synctexHash: hasSynctex ? sha256File(keptSynctex) : null,
      pageCount,
      // `paper` remains the legacy first-page shape. `papers` is the exact
      // displayed geometry for every page, including /Rotate orientation.
      paper: firstPaper ? { w: firstPaper.w, h: firstPaper.h } : null,
      papers,
      passes,
      // The cost the next compile is paced by. A sleep in the middle of this
      // one is not cost: counted in, it held the next exact paper back by up
      // to the cooldown cap.
      ms: Math.round(this.awakeNow() - awakeAtStart),
      // (what it would have cost with the aux family it ended with)
      settledPassMs: Math.round(this.awakeNow() - awakeAtLastPass),
      furnitureMs,
      readers: 0,
      retired: false,
      filesDeleted: false,
      syncWarnings: [],
      // Converged production inputs for a ShippingChain boot. Hyperref's
      // full five-field \newlabel records (including destination anchors)
      // cannot be reconstructed from the renderer's scalar label table.
      seedFiles,
      // The .aux of every \include, which canon.aux only \@input's: a run
      // seeded with that file reads these with it.
      includedAux: includedAuxOf(seedFiles.aux, this.workDir),
      furniture: furnitureWatch ? this.#readFurnitureState(pageCount, furnitureWatch) : null,
      // beamer only: which pages are the steps of which frame (slide-map.js).
      slides: this.#readSlideMap(source, pageCount, compileStartedAt),
      shipPaint: shipPaintWatch ? this.#readShipPaint(pageCount) : null,
    };
    if (this.disposed || compileEpoch !== this.compileEpoch) {
      this.#deleteGenerationFiles(generation);
      throw new Error(this.disposed ? 'renderer disposed' : 'canonical compile superseded');
    }
    this.#registerGeneration(generation, { promote: !obsolete });
    this.#captureSyncSources(generation, source, compileStartedAt);
    if (!obsolete) this.#persistProjectSeeds(generation, source);
    this.#keepWindowSeed(generation, source);
    // Keep PDF import/open off the typing path. This intentionally does not
    // await: canonical pixels are already committed and the index is merely
    // an optional fast-proof accelerator.
    void this.prewarmPaintIndex(id);
      this.lastError = null;
      this.failureWaiverUsed = false;
      // A good generation at or past the failed source is current (an export
      // that ran after the failure, typically): nothing waits behind the
      // failure any more, and the next edit keeps the ordinary cost cooldown.
      // A scheduled compile spends the waiver before it starts (#drain).
      if (!obsolete && this.failedBehindRev !== null && rev >= this.failedBehindRev) this.failedBehindRev = null;
      return generation;
    } catch (error) {
      // A failing package can have a macro-generated filename. Capture
      // what TeX actually opened before its temporary recorder is removed.
      if (this.onFailedInputs && !this.disposed && !error?.tdomSuperseded &&
          compileEpoch === this.compileEpoch && inputEpoch === this.inputEpoch) {
        try { this.onFailedInputs(this.#recordedProjectInputs() ?? [], rev, startedAt); } catch { /* keep the TeX error */ }
      }
      try { this.#removeMutableCompileArtifacts(); } catch { /* preserve the compile error */ }
      // (a run that failed may have taken a file of the one begun beside it along)
      if (!error?.tdomSuperseded) void this.#dropAhead();
      throw error;
    }
  }

  /** makeindex, as latexmk runs it between passes.
   *
   * Canonical compiles with -output-directory, so imakeidx's own makeindex
   * call (when shell escape allows it at all) looks for the .idx beside the
   * document and finds nothing: the editing view lacked the index the Build
   * has, with a different page count (issue #68 of tex64-internal).
   * Bibliographies do not need this; the server materializes canon.bbl from
   * the project's .bib files before compiling. makeindex runs only when an
   * .idx changed since it last ran, so an edit that touches no index entry
   * costs nothing. Returns whether an .ind the document reads changed (one
   * more pass): a long document's live chapter writes index entries and
   * prints no index. One that was not there yet may have been asked for. */
  async #runIndexTools(background) {
    let files = null;
    try { files = parseFlsFiles(readFileSync(path.join(this.workDir, 'canon.fls'), 'utf8'), this.docDir); } catch { /* no recorder */ }
    const readText = (file) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
    const requestedNice = Number(process.env.TDOM_CANON_NICE ?? 10);
    const niceLevel = Number.isFinite(requestedNice) ? requestedNice : 10;
    let changed = false;
    for (const idx of files?.outputs ?? []) {
      if (!idx.endsWith('.idx') || !isPathInside(this.workDir, idx)) continue;
      const ind = `${idx.slice(0, -4)}.ind`;
      const key = fnv1a(readText(idx) ?? '');
      if (this.indexToolKeys.get(ind) === key && existsSync(ind)) continue;
      const before = readText(ind);
      // the project's own processor and style when its latexmkrc names one
      const project = projectIndexCommand(this.docDir, idx, ind);
      const tool = project?.command ?? 'makeindex';
      const args = project?.args ?? ['-q', '-o', path.basename(ind), path.basename(idx)];
      try {
        await this.#exec(
          background ? 'nice' : tool,
          background ? ['-n', String(niceLevel), tool, ...args] : args,
          {
            cwd: project?.cwd ?? path.dirname(idx),
            timeout: INDEX_TOOL_TIMEOUT_MS,
            maxBuffer: 16 * 1024 * 1024,
            env: withProjectInputs(process.env, { docDir: this.docDir, sourceDir: this.sourceDir, overlayDir: this.overlayDir, recursive: true }),
          },
          { authority: background, buildHeavy: !background }
        );
      } catch {
        // A missing makeindex or a malformed entry leaves TeX to report the
        // missing index, exactly as a latexmk run would.
      }
      this.indexToolKeys.set(ind, key);
      const read = before === null || [...files.inputs].some((file) => path.basename(file) === path.basename(ind));
      if (read && readText(ind) !== before) changed = true;
    }
    return changed;
  }

  #placeFurnitureWatch(names) {
    if (!names) return null;
    const file = path.join(this.workDir, 'canon.furniture-watch');
    writeFileSync(file, names);
    return file;
  }

  // `ahead`: this pass, begun already (compile-ahead.js).
  async #runLatex(tex, background, furnitureWatchFile, shipPaintWatch = false, ahead = null) {
    let out = '';
    const run = ahead ? ahead.go() : this.#launchLatex(tex, background, furnitureWatchFile, shipPaintWatch);
    if (this.runningJob) this.runningJob.latex = run.child;
    try {
      const r = await run;
      out = (r.stdout || '') + (r.stderr || '');
    } catch (err) {
      if (run.child && this.leftLatex === run.child) {
        const left = new Error('canonical compile superseded');
        left.tdomSuperseded = left.tdomLeft = true;
        throw left;
      }
      out = (err.stdout || '') + (err.stderr || '') || String(err.message || err);
      // TeX can ship pages before failing. Those partial bytes must never
      // replace the last successful generation or hide its error report.
      throw new Error(texErrorFrom(out) || String(err.message || err));
    }
    return out;
  }

  // `gate`: the run stops where its preamble ends (compile-gate.lua).
  #launchLatex(tex, background, furnitureWatchFile, shipPaintWatch, gate = false) {
    // The recorders are installed before the document's first line, and the
    // document is then read as it is.
    const recorders =
      (furnitureWatchFile ? String.raw`local ok,m=pcall(dofile,os.getenv('TDOM_FURNITURE_MODULE')); if ok then m.canonical() end; ` : '') +
      (shipPaintWatch ? String.raw`local okp,p=pcall(dofile,os.getenv('TDOM_SHIP_PAINT_MODULE')); if okp then p.canonical() end; ` : '') +
      (gate ? String.raw`dofile(os.getenv('TDOM_GATE_MODULE')).canonical(); ` : '');
    const latexArgs = [
      '-synctex=1',
      '-recorder',
      '-interaction=nonstopmode',
      '-halt-on-error',
      '-jobname=canon',
      '-output-directory',
      this.workDir,
      recorders
        ? String.raw`\directlua{` + recorders + String.raw`tex.sprint(string.char(92)..'input{'); tex.sprint(-2,os.getenv('TDOM_FURNITURE_INPUT')); tex.sprint('}')}`
        : texMainFile(tex, this.workDir),
    ];
    const command = background ? 'nice' : 'lualatex';
    const requestedNice = Number(process.env.TDOM_CANON_NICE ?? 10);
    const niceLevel = Number.isFinite(requestedNice) ? requestedNice : 10;
    const args = background
      ? ['-n', String(niceLevel), 'lualatex', ...latexArgs]
      : latexArgs;
    return this.#exec(
      command,
      args,
      {
        cwd: this.docDir,
        // One pass of a 389-page book takes about three minutes alone and
        // longer at background priority beside the resident boot; at five
        // minutes it was killed every time and the document never got a
        // canonical page (Live stayed off for the whole session).
        timeout: Number(process.env.TDOM_CANON_TIMEOUT || 900_000),
        maxBuffer: 64 * 1024 * 1024,
        env: withProjectInputs({
          ...process.env,
          TDOM_FURNITURE_MODULE: fileURLToPath(new URL('./furniture-state.lua', import.meta.url)),
          TDOM_SHIP_PAINT_MODULE: fileURLToPath(new URL('./ship-paint.lua', import.meta.url)),
          TDOM_GATE_MODULE: fileURLToPath(new URL('./compile-gate.lua', import.meta.url)),
          // (the bare name, found in the output directory: texMainFile)
          TDOM_FURNITURE_INPUT: texMainFile(tex, this.workDir),
          TDOM_FURNITURE_WATCH: furnitureWatchFile ?? '',
        }, {
          docDir: this.docDir,
          sourceDir: this.sourceDir,
          overlayDir: this.overlayDir,
          recursive: true,
        }),
      },
      { authority: background, buildHeavy: !background }
    );
  }

  // Passes that only settled the aux family are not what the next edit costs:
  // a chapter opened without kept aux took three (37 s), its next keystroke
  // needs one, and the paper of what was typed meanwhile came 80 s after the
  // first. Whatever the passes were, the pause is never shorter than the
  // compile before it: half duty at most, as for a display compile. For a
  // chapter of a long book it is one pass: what is typed as soon as Live is
  // there waited 21 s for a second compile of 2 (typing holds that as ever).
  #authorityCooldownMs() {
    const cost = this.typesetEstimateMs();
    const pass = this.last?.passes > 1 ? Math.min(cost, this.last.settledPassMs ?? cost) : cost;
    if (this.#chapterOfBook()) return pass;
    return Math.max(pass * this.cooldownFactor, Math.min(cost, cost * this.cooldownFactor));
  }

  typesetEstimateMs() {
    // Replay deadlines add this estimate to an integer epoch timestamp.
    return Math.max(0, Math.round((this.last?.ms ?? 0) - (this.last?.furnitureMs ?? 0)));
  }

  /** The pages of the last pass that carried paint added at shipout, as the
   * compile logged them (ship-paint.lua); null when it did not say. */
  #readShipPaint(pageCount) {
    let content;
    try { content = readFileSync(path.join(this.workDir, 'canon.log'), 'utf8'); } catch { return null; }
    // (TeX goes on writing its own log on the same line)
    if (!/^TDOMPAINT T(?= |$)/m.test(content)) return null;
    const pages = new Set();
    for (const [, index] of content.matchAll(/^TDOMPAINT P (\d+)(?= |$)/gm)) {
      const n = Number(index);
      if (n < 1 || n > pageCount) return null;
      pages.add(n);
    }
    return { pages: [...pages].sort((a, b) => a - b) };
  }

  #readFurnitureState(pageCount, watch) {
    let content;
    try { content = readFileSync(path.join(this.workDir, 'canon.log'), 'utf8'); } catch { return null; }
    const pages = new Map();
    const covered = watch.trim().split('\n').filter((name) => name !== 'c@page');
    let values = new Map(), snapshot = [];
    let n, page, name = '';
    for (const [, type, value] of content.matchAll(/^TDOMHF ([PNVE])(?: (.*))?$/gm)) {
      if (type === 'P') {
        const [index, folio] = (value ?? '').split(' ');
        if (!/^\d+$/.test(index) || Number(index) < 1 || Number(index) > pageCount ||
            !/^(?:-?\d+|-)$/.test(folio) || page || pages.has(Number(index))) return null;
        n = Number(index);
        page = { folio: folio === '-' ? null : Number(folio), covered };
        name = '';
      } else if (type === 'N' && page && /^(?:[\da-f]{2})+$/.test(value)) {
        name += value;
      } else if (type === 'V' && page && name && /^(?:[\da-f]{32}|-)(?: switch)?$|^\+$/.test(value)) {
        const [digest, kind] = value.split(' ');
        const cs = Buffer.from(name, 'hex').toString('utf8');
        if (digest === '+') values.delete(cs);
        else values.set(cs, [cs, digest === '-' ? '' : digest, kind]);
        snapshot = null;
        name = '';
      } else if (type === 'E' && page && !name) {
        snapshot ??= [...values.values()];
        pages.set(n, { ...page, values: snapshot });
        page = null;
      } else return null;
    }
    return pages;
  }

  furnitureState(id, page) {
    return this.#resolveGeneration(id)?.furniture?.get(page) ?? null;
  }

  /** Resolve the PDF content transform shared by all text on one page.
   *
   * SyncTeX itself knows neither the page dictionary's `/Rotate` nor PDF
   * graphics-state `cm` operators.  A bare `/Rotate 90` therefore needs the
   * page rotation only, while pdflscape needs its page-wide counter-rotation
   * as well. Poppler's PostScript preserves those `cm` operators, so inspect
   * a page only when synchronization first touches it and keep the result for
   * the retained generation. Normal pages never pay this probe. */
  async #syncContentTransform(generation, page) {
    const n = Math.floor(Number(page));
    const paper = generation?.papers?.[n - 1] ?? null;
    if (!paper || !Number(paper.rotation)) return IDENTITY_AFFINE;
    const key = `${generation.id}:${n}`;
    if (this.syncTransformCache.has(key)) return this.syncTransformCache.get(key);
    const pending = this.syncTransformInFlight.get(key);
    if (pending) return pending;

    let job;
    job = (async () => {
      let matrix = IDENTITY_AFFINE;
      let probeFailed = false;
      try {
        const result = await this.#exec('pdftops', [
          '-f', String(n),
          '-l', String(n),
          '-origpagesizes',
          '-level3',
          generation.pdf,
          '-',
        ], {
          timeout: 30_000,
          maxBuffer: 64 * 1024 * 1024,
        });
        matrix = parsePdfGlobalContentTransform(result.stdout || '');
      } catch {
        // `pdftops` ships with Poppler, but rotation-only synchronization is
        // still correct for ordinary `/Rotate` PDFs if it is unavailable.
        matrix = IDENTITY_AFFINE;
        probeFailed = true;
      }
      // On a quarter-turned page, predominantly horizontal Poppler word
      // boxes prove that PDF content counter-rotates the page (pdflscape is
      // the common case). If the matrix probe failed, silently applying only
      // `/Rotate` would open a different source line. Fail closed instead;
      // sparse/ambiguous pages retain the standard bare-/Rotate fallback.
      if ((probeFailed || sameAffine(matrix, IDENTITY_AFFINE)) &&
          (Number(paper.rotation) === 90 || Number(paper.rotation) === 270)) {
        const pages = await this.pageTextBoxes(generation.id).catch(() => null);
        if (pageTextBoxesShowCounterRotation(pages?.[n - 1], paper)) {
          matrix = null;
          generation.syncWarnings = [
            ...(generation.syncWarnings ?? []).filter((warning) => warning.page !== n),
            { page: n, code: 'unresolved-pdf-content-transform' },
          ];
        } else if (probeFailed) {
          generation.syncWarnings = [
            ...(generation.syncWarnings ?? []).filter((warning) => warning.page !== n),
            { page: n, code: 'rotation-only-synctex-fallback' },
          ];
        }
      }
      if (!generation.retired) this.syncTransformCache.set(key, matrix);
      return matrix;
    })().finally(() => {
      if (this.syncTransformInFlight.get(key) === job) this.syncTransformInFlight.delete(key);
    });
    this.syncTransformInFlight.set(key, job);
    return job;
  }

  /** Reverse-map a point in the latest canonical PDF. This is used only
   * when the structured SVG has no data-src target (opaque/canonical-only
   * pages), so SyncTeX adds no work to the typing path. Public x/y are always
   * canonical SVG (displayed, top-left) coordinates. `beforeCopy`, when
   * given, is asked before the copy without form sheets is: false keeps the
   * answer outside the project (the caller would not take the copy's). */
  async reverseSync({ page, x, y, id = null, beforeCopy = null } = {}) {
    if (![page, x, y].every(Number.isFinite) || page < 1) return null;
    const cur = this.#acquireGeneration(id);
    if (!cur) return null;
    try {
      if (!cur.synctex) return null;
      const pageNumber = Math.floor(page);
      const paper = cur.papers?.[pageNumber - 1] ?? null;
      const contentTransform = await this.#syncContentTransform(cur, pageNumber);
      if (contentTransform == null) return null;
      const syncPoint = displayedPointToSyncTeX({ x, y }, paper, contentTransform);
      const ask = async (pdf) => {
        const result = await this.#exec('synctex', ['edit', '-o', `${pageNumber}:${syncPoint.x}:${syncPoint.y}:${pdf}`], {
          cwd: this.docDir,
          timeout: 15_000,
          maxBuffer: 4 * 1024 * 1024,
          env: process.env,
        });
        const hit = parseSynctexEditOutput(`${result.stdout || ''}\n${result.stderr || ''}`, this.docDir);
        return hit ? { ...hit, file: this.#logicalInputPath(cur, hit.file) } : null;
      };
      const hit = await ask(cur.pdf);
      // Only an answer outside the project (the server's 404) is asked again,
      // of the SyncTeX without form sheets: a form the project defines
      // (\saveboxresource of its own letterhead) is where its words are
      // written, and a page without forms pays nothing more (#149, Astra r10).
      if (!hit || this.#projectSourceFile(hit.file)) return hit;
      const pages = await this.#reverseSyncPdf(cur);
      if (pages === cur.pdf || beforeCopy && !await beforeCopy()) return hit;
      const again = await ask(pages);
      // (marked: the copy has no record of a word a form draws and answers
      // with whatever holds the point, so the click handler takes the answer
      // only where the copy shows the line printed the word there, server.js
      // /synctex and copyLineEvidence; Astra r11–r19)
      return again && this.#projectSourceFile(again.file) ? { ...again, viaCopy: true } : hit;
    } catch {
      return null;
    } finally {
      this.#releaseGeneration(cur);
    }
  }

  /** A file the server opens as a source of the project (server.js /synctex
   * resolveFile): the root, its bibliography, a file in the project folder
   * or in its overlay. */
  #projectSourceFile(file) {
    const resolved = path.resolve(file);
    return resolved === path.join(this.workDir, 'canon.tex') || resolved === path.join(this.workDir, 'canon.bbl') ||
      isPathInside(this.docDir, resolved) || (!!this.overlayDir && isPathInside(this.overlayDir, resolved));
  }

  /** The PDF name `synctex edit` is asked again with when the generation's
   * own SyncTeX answered outside the project: when that SyncTeX has form
   * sheets, a sibling name whose SyncTeX (written once, beside it) leaves
   * them out; otherwise its own. */
  #reverseSyncPdf(cur) {
    cur.reverseSyncPdf ??= (async () => {
      const pdf = cur.pdf.replace(/\.pdf$/i, '-pages.pdf');
      if (pdf === cur.pdf) return cur.pdf;
      const file = pdf.replace(/\.pdf$/i, '.synctex.gz');
      if (!await writeSyncTeXWithoutForms(cur.synctex, file)) return cur.pdf;
      if (cur.filesDeleted) {
        rmSync(file, { force: true });
        return cur.pdf;
      }
      cur.reverseSyncFile = file;
      return pdf;
    })().catch(() => cur.pdf);
    return cur.reverseSyncPdf;
  }

  /**
   * What the SyncTeX copy without form sheets (reverseSync's `viaCopy`
   * answers) records at a printed word (a pdftotext box in displayed
   * coordinates; `next`, the box printed after it on its line) clicked at
   * `click` (displayed coordinates), for the click handler to check the
   * copy's answer against (server.js /synctex). Only records in an hbox that
   * holds the clicked point count (a click between two lines has none):
   * - `typeset`: a glyph run ends inside the word. What a form draws has no
   *   record in the copy (the records around it are whatever placed the form).
   * - `before`, `after`: the lines of the glue (or math) ending where the word
   *   starts, and of the first after it, up to `next` (given `boxes`: up to
   *   the box printed next on the word's line, or that line's right end,
   *   where a \\, \parfillskip or \rightskip ends). TeX gives a space the
   *   line it read it on: the one after a word is read on the word's line, the
   *   one before on the line of the word before it (the end of the line
   *   before, for a word that starts its line). A glyph run's record (`x`)
   *   repeats the line of the record before it (a glue, a font kern made at
   *   the paragraph's end), and a kern's is not where it is read, so neither
   *   names a line.
   * - `pageBreak`: the line of the sheet's outermost box. The output routine
   *   makes the page box, and everything it sets (a running head or foot, as
   *   text or around a form), on the line TeX was reading when it broke the
   *   page, so on this page that line is no evidence for any word.
   * - `words` (given the page's `boxes`): the printed words that TeX set next
   *   to the word, in order, as `{ box, row, first, last }` (`row` 0 is the
   *   word's line, -1 the one above; `first`, `last`: the first or last word
   *   of its line). The word's line is the hbox of a vbox that holds the
   *   word's glyph runs (a line of a paragraph, of a column, of a \parbox, a
   *   row of a table); a word is on it when its glyph runs are, in it or in an
   *   hbox in it (\mbox), on its baseline or near it (a raised mark). The
   *   words run on both sides of the word and on to up to two lines of the
   *   same vbox above and below (of the same size, a line apart), and stop
   *   at what would join words TeX did not set side by side: a word on
   *   another line between them (in a \parbox beside the text, a column
   *   further on), two hboxes in the line (two cells of a table row), a gap
   *   wider than the line's spaces can stretch (the line's word height, or
   *   three times its middle space), a line that does not continue the one
   *   before it, or a line's end. Null when the word's glyph runs are not
   *   on one line.
   * Null when the copy or the page cannot be read, or the page is turned.
   */
  async copyLineEvidence({ id, page, word, next = null, click, boxes = null } = {}) {
    if (!Number.isInteger(page) || page < 1 || !word ||
        ![word.left, word.top, word.right, word.bottom, click?.x, click?.y].every(Number.isFinite) ||
        !(word.right > word.left && word.bottom > word.top)) return null;
    const cur = this.#acquireGeneration(id);
    if (!cur) return null;
    try {
      if (!cur.synctex || await this.#reverseSyncPdf(cur) === cur.pdf || !cur.reverseSyncFile) return null;
      const paper = cur.papers?.[page - 1] ?? null;
      if (Number(paper?.rotation) % 360) return null;
      const transform = await this.#syncContentTransform(cur, page);
      if (transform == null) return null;
      cur.copySheets ??= new Map();
      if (!cur.copySheets.has(page)) {
        cur.copySheets.set(page, readSyncTeXSourcePage(cur.reverseSyncFile, page, { cwd: this.docDir }).catch(() => null));
        while (cur.copySheets.size > 4) cur.copySheets.delete(cur.copySheets.keys().next().value);
      }
      const sheet = await cur.copySheets.get(page);
      if (!sheet || cur.filesDeleted) return null;
      // (records are TeX's position after the node: a glyph run's ends at its
      // last glyph's right edge, a glue's at the start of what follows it; an
      // hbox's is its left end on the baseline)
      const tolerance = 0.5, scale = 72 / 72.27 / 65536;
      const shown = (h, v) => syncTeXResultToDisplayed({ x: (h + sheet.originX) * scale, y: (v + sheet.originY) * scale },
        paper, transform);
      const location = (tag, line) => {
        const file = sheet.inputs.get(Number(tag));
        return file ? { file: this.#logicalInputPath(cur, file), line: Number(line) } : null;
      };
      // (a baseline lies in the lower half of a word's box)
      const lower = box => box.top + (box.bottom - box.top) / 2;
      // (the sheet's boxes as a tree, `[` a vbox, `(` an hbox, each with
      // the records it holds directly; a void box holds nothing)
      const sheetRoot = { kind: '[', parent: null, children: [] }, stack = [sheetRoot], records = [];
      let pageBreak;
      for (const row of sheet.lines) {
        if (row === ')' || row === ']') {
          if (stack.length > 1) stack.pop();
          continue;
        }
        const box = /^([[(hv])(\d+),(\d+)(?:,-?\d+)?:(-?\d+),(-?\d+):(-?\d+),(-?\d+),(-?\d+)$/.exec(row);
        if (box) {
          const [, kind, tag, line] = box, [h, v, width, height, depth] = box.slice(4).map(Number);
          if (pageBreak === undefined) pageBreak = location(tag, line);
          if (kind === '(' || kind === '[') {
            const corners = [shown(h, v - height), shown(h + width, v + depth)];
            const node = {
              kind, parent: stack.at(-1), children: [], baseline: shown(h, v).y,
              left: Math.min(corners[0].x, corners[1].x), right: Math.max(corners[0].x, corners[1].x),
              top: Math.min(corners[0].y, corners[1].y), bottom: Math.max(corners[0].y, corners[1].y),
            };
            node.parent.children.push(node);
            stack.push(node);
          }
          continue;
        }
        const record = /^([xg$])(\d+),(\d+)(?:,-?\d+)?:(-?\d+),(-?\d+)$/.exec(row);
        if (!record) continue;
        const at = shown(Number(record[4]), Number(record[5]));
        records.push({ kind: record[1], tag: record[2], line: record[3], x: at.x, y: at.y, holder: stack.at(-1) });
      }
      // (glyph runs that end inside a word on its baseline)
      const endsIn = (record, box) => record.kind === 'x' && record.x > box.left + tolerance &&
        record.x <= box.right + tolerance && record.y >= lower(box) && record.y <= box.bottom + tolerance;
      const holds = (node, point) => point.x >= node.left && point.x <= node.right && point.y >= node.top && point.y <= node.bottom;
      // (the line of a box: the innermost hbox of a vbox around it)
      const linesOf = new Map();
      const lineOf = (node) => {
        if (!linesOf.has(node)) {
          let line = null;
          for (let at = node; at?.parent && !line; at = at.parent) if (at.kind === '(' && at.parent.kind === '[') line = at;
          linesOf.set(node, line);
        }
        return linesOf.get(node);
      };
      let typeset = false;
      const lines = new Set();
      for (const record of records) {
        if (record.holder.kind !== '(' || !holds(record.holder, click) || !endsIn(record, word)) continue;
        typeset = true;
        lines.add(lineOf(record.holder));
      }
      const line = lines.size === 1 ? [...lines][0] : null;
      const nearby = line && Array.isArray(boxes) ? this.#copyLineWords({ line, word, boxes, records, lineOf, endsIn, lower }) : null;
      const right = nearby?.next ?? (nearby ? null : next);
      const end = Number.isFinite(right?.left) && right.left > word.right ? right.left
        : nearby ? Math.max(word.right, line.right) : word.right;
      const before = [], after = [];
      for (const record of records) {
        const holder = record.holder;
        if (record.kind === 'x' || holder.kind !== '(') continue; // (what a vbox holds directly is vertical)
        if (!(record.y >= lower(word) && record.y <= word.bottom + tolerance) || !holds(holder, click)) continue;
        const here = { x: record.x, at: location(record.tag, record.line) };
        if (Math.abs(record.x - word.left) <= tolerance) before.push(here);
        else if (record.x > word.right - tolerance && record.x <= end + tolerance) after.push(here);
      }
      // (the first space after the word: what follows it, as a \newblock or
      // \quad read on the next line, ends further on)
      const first = after.reduce((least, item) => Math.min(least, item.x), Infinity);
      return {
        typeset,
        before: before.map(item => item.at),
        after: after.filter(item => item.x <= first + tolerance).map(item => item.at),
        pageBreak: pageBreak ?? null,
        ...(Array.isArray(boxes) && { words: nearby?.words ?? null }),
      };
    } catch {
      return null;
    } finally {
      this.#releaseGeneration(cur);
    }
  }

  /** copyLineEvidence's `words` around `word` on `line` (an hbox of the
   * sheet's tree), and `next`, the box printed after the word on its line. */
  #copyLineWords({ line, word, boxes, records, lineOf, endsIn, lower }) {
    const tolerance = 0.5;
    // (glyph runs by the whole point below them, to find those in a box)
    const glyphs = new Map();
    for (const record of records) {
      if (record.kind !== 'x' || record.holder.kind !== '(') continue;
      const key = Math.floor(record.y);
      if (!glyphs.has(key)) glyphs.set(key, []);
      glyphs.get(key).push(record);
    }
    const runsIn = (box) => {
      const found = [];
      for (let key = Math.floor(lower(box)); key <= Math.floor(box.bottom + tolerance); key += 1) {
        for (const record of glyphs.get(key) ?? []) if (endsIn(record, box)) found.push(record);
      }
      return found;
    };
    // (the hbox in the line that holds a glyph run, or the line itself)
    const partOf = (holder, at) => {
      let part = holder;
      while (part !== at && part.parent !== at) part = part.parent;
      return part;
    };
    const height = box => box.bottom - box.top;
    const middle = values => values.sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
    // A line's boxes in order: its words ({ box, part }) and what is printed
    // on its baseline (in the lower half of the box) but set elsewhere
    // ({ box, other: true }).
    const row = (at) => {
      const entries = [];
      for (const box of boxes) {
        if (!(box.right > at.left - tolerance && box.left < at.right + tolerance &&
              box.bottom > at.top - tolerance && box.top < at.bottom + tolerance)) continue;
        const runs = runsIn(box), mine = runs.filter(record => lineOf(record.holder) === at);
        const parts = new Set(mine.map(record => partOf(record.holder, at)));
        const part = parts.has(at) ? at : parts.size === 1 ? [...parts][0] : null;
        if (mine.length && mine.length === runs.length && part &&
            mine.every(record => Math.abs(record.y - at.baseline) <= height(box) / 2)) entries.push({ box, part });
        else if (mine.length || at.baseline >= lower(box) && at.baseline <= box.bottom + tolerance &&
                 (box.left + box.right) / 2 >= at.left - tolerance && (box.left + box.right) / 2 <= at.right + tolerance) {
          entries.push({ box, other: true });
        }
      }
      entries.sort((a, b) => a.box.left - b.box.left);
      const own = entries.filter(entry => !entry.other);
      const gaps = own.slice(1).map((entry, index) => entry.box.left - own[index].box.right);
      const size = own.length ? middle(own.map(entry => height(entry.box))) : 0;
      return { at, entries, own, size, widest: Math.max(size, 3 * (gaps.length ? middle(gaps) : 0)) };
    };
    const clicked = row(line), rows = [clicked];
    if (!clicked.own.some(entry => entry.box === word)) return null;
    // (up to two lines of the same vbox each side, of the same size and a
    // line apart, nothing but space between)
    const siblings = line.parent.children, index = siblings.indexOf(line);
    for (const side of [-1, 1]) {
      for (let k = index + side, last = clicked; Math.abs(k - index) <= 2; k += side) {
        const sibling = siblings[k];
        if (sibling?.kind !== '(') break;
        const next = row(sibling);
        const size = Math.max(next.size, last.size);
        if (!next.own.length || Math.abs(next.size - last.size) > size / 8 ||
            Math.abs(sibling.baseline - last.at.baseline) > 1.6 * size) break;
        if (side < 0) rows.unshift(next);
        else rows.push(next);
        last = next;
      }
    }
    const zero = rows.indexOf(clicked);
    const words = [];
    let cut = true;
    rows.forEach((item, place) => {
      let before = null;
      for (const entry of item.entries) {
        if (entry.other) {
          cut = true;
          continue;
        }
        const apart = before && (before.part !== item.at && entry.part !== item.at && before.part !== entry.part ||
          entry.box.left - before.box.right > item.widest);
        words.push({ box: entry.box, row: place - zero, first: entry === item.own[0], last: entry === item.own.at(-1),
          cut: cut || !!apart });
        cut = false;
        before = entry;
      }
    });
    let from = words.findIndex(item => item.box === word), to = from;
    while (from > 0 && !words[from].cut) from -= 1;
    while (to + 1 < words.length && !words[to + 1].cut) to += 1;
    const after = clicked.entries.find(entry => entry.box.left > word.left && entry.box !== word);
    return { words: words.slice(from, to + 1).map(({ box, row, first, last }) => ({ box, row, first, last })),
      next: after?.box ?? null };
  }

  /** Map a source position into the latest canonical PDF.  Direct editing
   * in opaque mode uses the precise `x/y` anchor plus the containing TeX
   * line box; the visible pixels remain the canonical page itself. */
  async forwardSync({ file, line, column = 1, id = null, page = null, x = null, y = null } = {}) {
    const outputs = await this.forwardSyncAll({ file, line, column, id });
    if (![page, x, y].every(Number.isFinite)) return outputs[0] ?? null;
    return outputs
      .filter((item) => item.page === Math.floor(page))
      .sort((a, b) => pointBoxDistance(a.box, x, y) - pointBoxDistance(b.box, x, y))[0] ??
      outputs[0] ?? null;
  }

  async forwardSyncAll({ file, line, column = 1, id = null, deadline = Infinity, strict = false } = {}) {
    if (!file || !Number.isFinite(line) || line < 1) return [];
    const cur = this.#acquireGeneration(id);
    if (!cur) return [];
    try {
      if (!cur.synctex) return [];
      const input = `${Math.floor(line)}:${Math.max(1, Math.floor(Number(column) || 1))}:${this.#syncInputPath(cur, file)}`;
      // One generation's SyncTeX never changes, and every CLI call re-reads
      // the whole file: a long document's block proof (one query per source
      // line) otherwise cannot fit the canonical-anchor budget. The caret
      // warm prefetches through this cache; the edit's proof reuses it.
      cur.forwardSyncCache ??= new Map();
      let job = cur.forwardSyncCache.get(input);
      if (!job) {
        job = (async () => {
          const remaining = Number.isFinite(deadline)
            ? Math.max(0, Math.floor(deadline - performance.now()))
            : 15_000;
          if (remaining <= 0) throw new Error('SyncTeX query deadline exceeded');
          const result = await this.#exec('synctex', ['view', '-i', input, '-o', cur.pdf], {
            cwd: this.docDir,
            timeout: Math.min(15_000, remaining),
            maxBuffer: 4 * 1024 * 1024,
            env: process.env,
          });
          const raw = parseSynctexViewOutputs(`${result.stdout || ''}\n${result.stderr || ''}`);
          const transforms = new Map();
          await Promise.all([...new Set(raw.map((item) => item.page))].map(async (pageNumber) => {
            transforms.set(pageNumber, await this.#syncContentTransform(cur, pageNumber));
          }));
          return raw.flatMap((item) => {
            const contentTransform = transforms.get(item.page);
            return contentTransform == null ? [] : [syncTeXResultToDisplayed(
              item,
              cur.papers?.[item.page - 1] ?? null,
              contentTransform ?? IDENTITY_AFFINE
            )];
          });
        })();
        job.catch(() => {
          if (cur.forwardSyncCache?.get(input) === job) cur.forwardSyncCache.delete(input);
        });
        cur.forwardSyncCache.set(input, job);
        while (cur.forwardSyncCache.size > 4096) {
          cur.forwardSyncCache.delete(cur.forwardSyncCache.keys().next().value);
        }
      }
      if (Number.isFinite(deadline)) {
        const remaining = Math.max(0, Math.floor(deadline - performance.now()));
        if (remaining <= 0) return strict ? null : [];
        let timer;
        const result = await Promise.race([
          job,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('SyncTeX query deadline exceeded')), remaining);
          }),
        ]).finally(() => clearTimeout(timer));
        return [...result];
      }
      return [...await job];
    } catch {
      return strict ? null : [];
    } finally {
      this.#releaseGeneration(cur);
    }
  }

  /** Query a source-line range against one retained generation. The native
   * helper parses that generation's SyncTeX once. It is only an acceleration:
   * unavailable, malformed, partial, or late helper output falls back to the
   * existing per-line CLI queries before the caller's absolute deadline. */
  async forwardSyncRange({ file, firstLine, lastLine, firstColumn = 1, id = null, deadline = Infinity } = {}) {
    if (!file || !Number.isInteger(firstLine) || !Number.isInteger(lastLine) || firstLine < 1 ||
        lastLine < firstLine || lastLine - firstLine >= 512 ||
        !Number.isInteger(firstColumn) || firstColumn < 1) return null;
    const cur = this.#acquireGeneration(id);
    if (!cur) return null;
    try {
      if (!cur.synctex) return null;
      const remaining = () => Number.isFinite(deadline)
        ? Math.max(0, Math.floor(deadline - performance.now()))
        : 15_000;
      const syncPath = this.#syncInputPath(cur, file);
      cur.forwardSyncCache ??= new Map();
      const inputs = Array.from({ length: lastLine - firstLine + 1 }, (_, index) => {
        const line = firstLine + index;
        const column = index === 0 ? firstColumn : 1;
        return `${line}:${column}:${syncPath}`;
      });
      if (inputs.every((input) => cur.forwardSyncCache.has(input))) {
        const cached = await Promise.all(inputs.map((input) => this.forwardSyncAll({
          file,
          line: Number(input.slice(0, input.indexOf(':'))),
          column: input === inputs[0] ? firstColumn : 1,
          id: cur.id,
          deadline,
          strict: true,
        })));
        if (cached.every((group) => Array.isArray(group))) return cached;
        if (remaining() <= 0) return null;
      }
      const helperBudget = Math.min(5_000, remaining());
      let groups = helperBudget > 0 ? await querySyncTeXRange({
        workDir: this.workDir,
        pdf: cur.pdf,
        file: syncPath,
        firstLine,
        lastLine,
        firstColumn,
        timeoutMs: helperBudget,
        run: (cmd, args, opts) => this.#exec(cmd, args, opts),
      }) : null;
      if (groups) {
        const pages = [...new Set(groups.flat().map((item) => item.page))];
        const transforms = new Map();
        await Promise.all(pages.map(async (pageNumber) => {
          transforms.set(pageNumber, await this.#syncContentTransform(cur, pageNumber));
        }));
        let transformIncomplete = false;
        groups = groups.map((items) => items.map((item) => {
          const contentTransform = transforms.get(item.page);
          if (contentTransform == null) {
            transformIncomplete = true;
            return null;
          }
          return syncTeXResultToDisplayed(
            item,
            cur.papers?.[item.page - 1] ?? null,
            contentTransform ?? IDENTITY_AFFINE
          );
        }));
        if (transformIncomplete || remaining() <= 0) groups = null;
      }
      if (groups) {
        for (let index = 0; index < groups.length; index++) {
          const input = inputs[index];
          if (!cur.forwardSyncCache.has(input)) cur.forwardSyncCache.set(input, Promise.resolve(groups[index]));
        }
        while (cur.forwardSyncCache.size > 4096) {
          cur.forwardSyncCache.delete(cur.forwardSyncCache.keys().next().value);
        }
        return groups;
      }

      const lines = Array.from({ length: lastLine - firstLine + 1 }, (_, index) => firstLine + index);
      groups = Array(lines.length);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(8, lines.length) }, async () => {
        while (cursor < lines.length) {
          if (remaining() <= 0) return;
          const index = cursor++;
          groups[index] = await this.forwardSyncAll({
            file,
            line: lines[index],
            column: index === 0 ? firstColumn : 1,
            id: cur.id,
            deadline,
            strict: true,
          });
        }
      });
      await Promise.all(workers);
      return groups.length === lines.length &&
        lines.every((_, index) => Array.isArray(groups[index])) ? groups : null;
    } catch {
      return null;
    } finally {
      this.#releaseGeneration(cur);
    }
  }

  #jumpRowsFor(cur) {
    cur.jumpRows ??= (async () => {
      const textOptions = { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 };
      return this.#exec('pdftotext', ['-bbox-layout', cur.pdf, '-'], textOptions).then(result => parseJumpText(result.stdout))
        .catch(async () => parseJumpTsv((await this.#exec('pdftotext', ['-tsv', cur.pdf, '-'], textOptions)).stdout));
    })().catch(() => null);
    return cur.jumpRows;
  }

  async verticalSourceAtPoint({ page, x, y, id, rootSource, inputs, tateBody = false }) {
    if (![page, x, y].every(Number.isFinite) || page < 1) return null;
    const cur = this.#acquireGeneration(id);
    if (!cur) return null;
    try {
      const rows = await this.#jumpRowsFor(cur);
      if (!rows) return { direction: 'tate', hit: null };
      const point = verticalRowAtPoint(rows, page, x, y);
      if (!point) return tateBody ? { direction: 'tate', hit: null } : null;
      if (!inputs) {
        await cur.syncSourcesReady;
        const captured = [...(cur.syncSources ?? [])].map(([file, source]) => ({ file, source }));
        return { direction: 'tate', hit: locateVerticalSource(point, captured, true), onInk: true };
      }
      if (!this.sourceMatches(rootSource, cur.id)) return { direction: 'tate', hit: null };
      const checked = inputs.filter(({ file, source }) => {
        if (path.resolve(file) === path.join(this.workDir, 'canon.tex')) {
          return source === rootSource;
        }
        return cur.inputManifest?.get(this.#inputIdentity(file)) === createHash('sha256').update(source).digest('hex');
      });
      return { direction: 'tate', hit: locateVerticalSource(point, checked) };
    } finally {
      this.#releaseGeneration(cur);
    }
  }

  /** Jump never compiles or relabels an old PDF as the editor's revision.
   * Its lazy index is owned (and retired) by the immutable generation. */
  // `why`, when given, is told why there is no answer (`why.reason`):
  //   'not-current'  no pass of this source revision (none yet, or it failed)
  //   'not-an-input' the pass did not read this file, or read other text
  //   'unreadable'   the pass's SyncTeX or PDF text could not be read
  //   'no-ink'       the pass read it all and typeset nothing for this line
  // beamer reads a frame's body as an argument and typesets it once per
  // step, so SyncTeX has no record for most lines of a frame: the lookup
  // below then answers from the nearest line that has one, and for a frame's
  // heading or first paragraph that is the \end{frame} of the frame before
  // (measured: the body line of frame 3 gave a page of frame 2; frame 2's
  // gave no answer). Where the slide map pairs frames with source lines, a
  // line inside a frame is answered on that frame's pages: by its own record
  // when that is there, else by the record of the frame's \end{frame}.
  async jumpToSource(request = {}) {
    const hit = await this.#jumpBySyncTeX(request);
    const { file, line, source, rootSource = source, rev } = request;
    const cur = this.#resolveGeneration(hit?.id ?? null);
    const frame = cur?.slides?.sourcePaired && cur.rev === rev && source === rootSource &&
      existingRealpath(file) === path.join(this.workDir, 'canon.tex')
      ? cur.slides.frames.find((f) => line >= f.fromLine && line <= f.toLine) : null;
    const inFrame = (answer) => answer && answer.page >= frame.from && answer.page <= frame.to;
    if (!frame || inFrame(hit)) return hit;
    const end = line === frame.toLine ? null : await this.#jumpBySyncTeX({ ...request, line: frame.toLine, why: null });
    // (`line` in an answer is the line whose record gave it: here the frame's last)
    return inFrame(end) ? end : hit;
  }

  async #jumpBySyncTeX({ file, line, source, rootSource = source, rev, why = null, verticalWriting = false } = {}) {
    const explain = reason => { if (why && !why.reason) why.reason = reason; };
    if (!file || !Number.isInteger(line) || line < 1 || typeof source !== 'string') return null;
    const cur = this.#acquireGeneration(null);
    if (!cur) { explain('not-current'); return null; }
    try {
      const current = () => cur.rev === rev && this.sourceMatches(rootSource, cur.id);
      if (!current()) { explain('not-current'); return null; }
      if (!cur.synctex) { explain('unreadable'); return null; }
      const syncFile = existingRealpath(file);
      if (syncFile === path.join(this.workDir, 'canon.tex')) {
        if (source !== rootSource) { explain('not-an-input'); return null; }
      } else if (cur.inputManifest?.get(this.#inputIdentity(syncFile)) !==
          createHash('sha256').update(source).digest('hex')) { explain('not-an-input'); return null; }
      const lines = source.split(/\r?\n/);
      const input = this.#syncInputPath(cur, syncFile);
      const printsIndex = /\\printindex\b/.test(String(lines[line - 1] ?? '').replace(/(^|[^\\])%.*$/, '$1'));
      const [rows, records] = await Promise.all([
        this.#jumpRowsFor(cur),
        this.#jumpRecordsFor(cur, input, printsIndex),
      ]);
      const index = rows && records ? { rows, records } : null;
      if (!index) explain('unreadable');
      else if (!current()) explain('not-current');
      if (!index || !current()) return null;
      const verticalRows = rows.some(row => row.direction === 'tate');
      if (printsIndex && !verticalWriting && !verticalRows) {
        // the line that prints the index: where the index starts
        const start = indexStartRecords(index.records);
        if (start.length) {
          const transform = await this.#syncContentTransform(cur, start[0].page);
          const shown = !transform ? [] : start.map(record =>
            syncTeXResultToDisplayed(record, cur.papers?.[record.page - 1], transform)).filter(record => record.box);
          const top = shown.reduce((best, record) => (!best || record.box.top < best.box.top ? record : best), null);
          if (top && current()) return { page: top.page, boxes: [top.box], id: cur.id, srcRev: rev, line };
        }
      }
      let anchor = jumpAnchor(lines, line);
      const ownRaw = anchor.line !== line ? jumpRecords(index.records, input, line) : [];
      const raw = jumpRecords(index.records, input, anchor.line);
      const transforms = new Map();
      await Promise.all([...new Set([...raw, ...ownRaw].map(r => r.page))].map(async page => {
        transforms.set(page, await this.#syncContentTransform(cur, page));
      }));
      const displayed = records => records.flatMap(record => {
        const transform = transforms.get(record.page);
        if (!transform) return [];
        const box = record.box ?? { left: record.x, right: record.x, top: record.y, bottom: record.y };
        return [{ ...record, ...syncTeXResultToDisplayed({ ...record, box }, cur.papers?.[record.page - 1], transform) }];
      });
      // Opening/rule lines can carry their own title, caption or table row.
      // Only an inkless line borrows the neighbouring source anchor.
      let hit = anchor.line !== line && locateJump(index.rows, lines[line - 1] ?? '', displayed(ownRaw), false, true, ownRaw);
      if (hit) anchor = { line, toEnd: false };
      else hit = locateJump(index.rows, lines[anchor.line - 1] ?? '', displayed(raw), anchor.toEnd, verticalWriting && !verticalRows, raw);
      if (!hit && !verticalWriting && !verticalRows) {
        const candidates = await this.forwardSyncAll({ file: syncFile, line: anchor.line, column: 1, id: cur.id });
        hit = locateJump(index.rows, lines[anchor.line - 1] ?? '', candidates.map(c => ({ ...c, ink: true })), anchor.toEnd);
      }
      if (!current()) explain('not-current');
      else if (!hit) explain(verticalWriting || verticalRows || raw.some(r => r.ink) || ownRaw.some(r => r.ink)
        ? 'unreadable' : 'no-ink');
      return current() && hit ? { ...hit, id: cur.id, srcRev: rev, line: anchor.line } : null;
    } finally {
      this.#releaseGeneration(cur);
    }
  }

  // The records Jump reads of one pass: every box (a record's place is the
  // box around it) and the records of `input` (and of the generated index,
  // for a line that prints it), as parseJumpRecords reads them. Kept per
  // pass and input; the file is read once per input asked for.
  #jumpRecordsFor(cur, input, withIndex = false) {
    const key = `${path.resolve(input)}\0${withIndex ? 'ind' : ''}`;
    cur.jumpRecords ??= new Map();
    if (!cur.jumpRecords.has(key)) {
      const wanted = file => file === path.resolve(input) || (withIndex && /\.ind$/i.test(file));
      cur.jumpRecords.set(key, readJumpRecordsOf(cur.synctex, this.workDir, wanted).catch(() => null));
      while (cur.jumpRecords.size > 8) cur.jumpRecords.delete(cur.jumpRecords.keys().next().value);
    }
    return cur.jumpRecords.get(key);
  }

  async #sourceBoxPage(cur, page) {
    const key = `${cur.id}:${page}`;
    if (this.sourcePageCache.has(key)) {
      const sheet = this.sourcePageCache.get(key);
      this.sourcePageCache.delete(key);
      this.sourcePageCache.set(key, sheet);
      return sheet;
    }
    cur.sourcePageReads ??= new Map();
    if (!cur.sourcePageReads.has(page)) {
      const read = readSyncTeXSourcePage(cur.synctex, page).then(sheet => {
        if (sheet && sheet.bytes <= 1024 * 1024 && sheet.lines.length <= 16384 &&
            !cur.retired && !this.disposed && !this.resetting) {
          this.sourcePageCache.set(key, sheet);
          if (this.sourcePageCache.size > 4) this.sourcePageCache.delete(this.sourcePageCache.keys().next().value);
        }
        return sheet;
      }).finally(() => cur.sourcePageReads.delete(page));
      cur.sourcePageReads.set(page, read);
    }
    return cur.sourcePageReads.get(page);
  }

  async sourceEditBoxes({ file, page, startLine, endLine, id, wholePage = false } = {}) {
    if (!file || !Number.isInteger(id) || !Number.isInteger(page) || page < 1) return null;
    if (wholePage) {
      // One bounded physical sheet regardless of how many source lines
      // belong to a longtable. The native reader caps output at 4096 boxes.
      startLine = 1;
      endLine = Number.MAX_SAFE_INTEGER;
    } else if (![startLine, endLine].every(Number.isInteger) ||
        startLine < 1 || endLine < startLine || endLine - startLine > 512) return null;
    const cur = this.#acquireGeneration(id);
    if (!cur) return null;
    try {
      if (!cur.synctex) return null;
      const key = `${file}:${page}:${startLine}:${endLine}`;
      cur.sourceBoxCache ??= new Map();
      if (!cur.sourceBoxCache.has(key)) {
        let job;
        job = (async () => {
          const sheet = await this.#sourceBoxPage(cur, page);
          if (!sheet || this.disposed || this.resetting) return null;
          const boxes = sourceBoxesOnPage(sheet, {
            file: this.#syncInputPath(cur, file), page, startLine, endLine,
          });
          if (!boxes || this.disposed || this.resetting) return null;
          const transform = await this.#syncContentTransform(cur, page);
          if (transform == null) return null;
          return boxes.map(box => ({ ...box, ...syncTeXResultToDisplayed(box, cur.papers?.[page - 1], transform) }));
        })().catch(() => null).finally(() => this.sourceBoxInFlight.delete(job));
        this.sourceBoxInFlight.add(job);
        cur.sourceBoxCache.set(key, job);
        while (cur.sourceBoxCache.size > 32) cur.sourceBoxCache.delete(cur.sourceBoxCache.keys().next().value);
      }
      return await cur.sourceBoxCache.get(key);
    } finally {
      this.#releaseGeneration(cur);
    }
  }

  /** True only when the supplied resident source is byte-identical to the
   * source/input epoch that produced one retained canonical generation. */
  sourceMatches(source, id = null) {
    return this.#generationCurrent(this.#resolveGeneration(id), source);
  }

  /** Immutable identity used by anchor tickets and tests. */
  generationCertificate(id = null) {
    const generation = this.#resolveGeneration(id);
    if (!generation) return null;
    return {
      id: generation.id,
      rev: generation.rev,
      srcHash: generation.srcHash,
      inputEpoch: generation.inputEpoch,
      pdfHash: generation.pdfHash,
      synctexHash: generation.synctexHash,
      paintIndexVersion: PDF_PAINT_INDEX_VERSION,
    };
  }

  /** Start the expensive pdf.js import/document parse as soon as canonical
   * lands. Failure is an ordinary fail-closed condition for fast preview. */
  prewarmPaintIndex(id = null) {
    const generation = this.#resolveGeneration(id);
    if (!generation) return Promise.resolve(null);
    return this.#pdfDocument(generation.id).catch(() => null);
  }

  /** Paint-safe pdf.js pages for one immutable generation. The caller gets
   * the whole requested set or null; a partially extracted set is never used
   * as a proof for this request. */
  async pdfPaintPages(id, pageNumbers) {
    const generation = this.#resolveGeneration(id);
    const pages = [...new Set((pageNumbers ?? []).map(Number))];
    if (!generation || !pages.length || pages.some((page) =>
      !Number.isInteger(page) || page < 1 || page > generation.pageCount
    )) return null;
    const results = await Promise.all(pages.map((page) => this.#pdfPaintPage(generation.id, page)));
    if (results.some((page) => !page)) return null;
    if (!this.#resolveGeneration(generation.id)) return null;
    return results;
  }

  /** pdf.js parses a PDF and builds its fonts in stretches of 100-250 ms
   * for a book. The reader does that on a thread of its own: on this one
   * it stood between a keystroke and its answer whenever a compile landed
   * while the user typed. */
  #reader() {
    if (!this.pdfReader) {
      const configured = String(process.env.TDOM_PDFJS_PATH ?? '').trim();
      this.pdfReader = new PdfReader({
        specifier: configured
          ? (path.isAbsolute(configured) ? pathToFileURL(configured).href : configured)
          : 'pdfjs-dist/legacy/build/pdf.mjs',
      });
    }
    return this.pdfReader;
  }

  #dropPdfDocument(id) {
    void this.pdfReader?.ask('drop', { key: id }).catch(() => {});
  }

  /** Have the reader open one generation's PDF and keep it. Resolves true
   * once it is open, null where it cannot be read or was retired. */
  #pdfDocument(id) {
    const generation = this.#resolveGeneration(id);
    if (!generation) return Promise.resolve(null);
    if (this.pdfDocumentCache.has(generation.id)) return Promise.resolve(true);
    const pending = this.pdfDocumentInFlight.get(generation.id);
    if (pending) return pending;
    let job;
    job = (async () => {
      const reader = this.#reader();
      if (!(await reader.ask('open', { key: generation.id, file: generation.pdf }))) return null;
      if (!this.#resolveGeneration(generation.id)) {
        void reader.ask('drop', { key: generation.id }).catch(() => {});
        return null;
      }
      this.pdfDocumentCache.add(generation.id);
      return true;
    })().catch(() => null).finally(() => {
      if (this.pdfDocumentInFlight.get(generation.id) === job) {
        this.pdfDocumentInFlight.delete(generation.id);
      }
    });
    this.pdfDocumentInFlight.set(generation.id, job);
    return job;
  }

  #pdfPaintPage(id, pageNumber) {
    const generation = this.#resolveGeneration(id);
    if (!generation) return Promise.resolve(null);
    const key = `${generation.id}:${pageNumber}`;
    if (this.paintPageCache.has(key)) return Promise.resolve(this.paintPageCache.get(key));
    const pending = this.paintPageInFlight.get(key);
    if (pending) return pending;
    let job;
    job = (async () => {
      if (!(await this.#pdfDocument(generation.id)) || !this.#resolveGeneration(generation.id)) return null;
      const result = await this.#reader().ask('paint', { key: generation.id, file: generation.pdf, page: pageNumber });
      if (result && this.#resolveGeneration(generation.id)) this.paintPageCache.set(key, result);
      return result;
    })().catch(() => null).finally(() => {
      if (this.paintPageInFlight.get(key) === job) this.paintPageInFlight.delete(key);
    });
    this.paintPageInFlight.set(key, job);
    return job;
  }

  /**
   * Lazy per-page exact pixels: convert one PDF page to SVG on first
   * request. `id` (optional) pins the compile the client saw. Retained old
   * ids resolve against their own PDF; an unknown/pruned id returns null.
   * Concurrent requests for the same id/page share one conversion.
   */
  async pageSVG(page, id = null) {
    const cur = this.#resolveGeneration(id);
    if (!cur) return null;
    const n = Number(page);
    if (!Number.isInteger(n) || n < 1 || n > cur.pageCount) return null;
    const key = `${cur.pdfHash ?? cur.id}:${n}`;
    if (this.svgCache.has(key)) {
      const svg = this.svgCache.get(key);
      this.svgCache.delete(key); // LRU refresh
      this.svgCache.set(key, svg);
      return svg;
    }
    const pending = this.svgInFlight.get(key);
    if (pending) return pending;

    const generation = this.#acquireGeneration(cur.id);
    if (!generation) return null;
    const out = path.join(this.workDir, `canon-${cur.id}-p${n}-${++this.svgOutputSeq}.svg`);
    let job;
    job = (async () => {
      try {
        const svg = await drawPagePicture(n, generation.pdf, out, (args) => this.#exec('pdftocairo', args, { timeout: 60_000 }));
        if (!generation.retired) {
          this.svgCache.set(key, svg);
          while (this.svgCache.size > SVG_CACHE_MAX) {
            this.svgCache.delete(this.svgCache.keys().next().value);
          }
        }
        return svg;
      } finally {
        rmSync(out, { force: true });
        this.#releaseGeneration(generation);
      }
    })().finally(() => {
      if (this.svgInFlight.get(key) === job) this.svgInFlight.delete(key);
    });
    this.svgInFlight.set(key, job);
    return job;
  }

  async pageTextBoxes(id = null, pageNumber = null) {
    const cur = this.#resolveGeneration(id);
    if (!cur || pageNumber !== null && (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > cur.pageCount)) return null;
    const full = this.textBoxCache.get(cur.id) ?? this.textBoxInFlight.get(cur.id);
    if (full) {
      const pages = await full;
      return pages && pageNumber !== null ? pages.slice(pageNumber - 1, pageNumber) : pages;
    }
    const key = pageNumber === null ? cur.id : cur.id + ':' + pageNumber;
    const pending = this.textBoxInFlight.get(key);
    if (pending) return pending;

    const generation = this.#acquireGeneration(cur.id);
    if (!generation) return null;
    let job;
    job = (async () => {
      try {
        const range = pageNumber === null ? [] : ['-f', String(pageNumber), '-l', String(pageNumber)];
        const run = async (args) => (await this.#exec('pdftotext', args, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 })).stdout || '';
        const pages = parsePdfTextBoxes(await boxesOf(run, generation.pdf, { range, layout: true }));
        if (!generation.retired && pageNumber === null) this.textBoxCache.set(generation.id, pages);
        return pages;
      } catch {
        return null;
      } finally {
        this.#releaseGeneration(generation);
      }
    })().finally(() => {
      if (this.textBoxInFlight.get(key) === job) this.textBoxInFlight.delete(key);
    });
    this.textBoxInFlight.set(key, job);
    return job;
  }

  async pageEditGlyphs(id, pageNumber) {
    const generation = this.#resolveGeneration(id);
    if (!generation || !Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > generation.pageCount) return null;
    // Store with the generation itself: retirement releases geometry as
    // well as its PDF, and concurrent clicks share the same parse.
    generation.editGlyphs ??= new Map();
    if (!generation.editGlyphs.has(pageNumber)) {
      generation.editGlyphs.set(pageNumber, (async () => {
        if (!(await this.#pdfDocument(generation.id)) || !this.#resolveGeneration(generation.id)) return null;
        const glyphs = await this.#reader().ask('glyphs', { key: generation.id, file: generation.pdf, page: pageNumber });
        return this.#resolveGeneration(generation.id) ? glyphs : null;
      })().catch(() => null));
    }
    return generation.editGlyphs.get(pageNumber);
  }

  pdfEditGlyphs(bytes, pageNumber) {
    return this.#reader().ask('glyphsOf', { bytes, page: pageNumber });
  }

  /**
   * Per-page plain text of the canonical PDF (for the exactness
   * verification pass). Returns null when pdftotext is unavailable.
   */
  // The .nav of this run, and only of this run: one left by an earlier
  // source (the class changed, or this run stopped writing it) has another
  // paper's frames, so it must be as new as the compile and count its pages.
  #readSlideMap(source, pageCount, compileStartedAt) {
    try {
      const nav = path.join(this.workDir, 'canon.nav');
      if (statSync(nav).mtimeMs < Math.floor(compileStartedAt / 1000) * 1000) return null;
      const map = buildSlideMap(readFileSync(nav, 'utf8'), source);
      return map?.pages === pageCount ? map : null;
    } catch {
      return null;
    }
  }

  /** The slide map of a generation (the current one by default), or null where its paper is not beamer's. */
  slideMap(id = null) {
    const cur = this.#resolveGeneration(id);
    return cur?.slides ? { id: cur.id, rev: cur.rev, ...cur.slides } : null;
  }

  async pageTexts(id = null) {
    const cur = this.#resolveGeneration(id);
    if (!cur) return null;
    if (this.textCache.has(cur.id)) return this.textCache.get(cur.id);
    const pending = this.textInFlight.get(cur.id);
    if (pending) return pending;

    const generation = this.#acquireGeneration(cur.id);
    if (!generation) return null;
    let job;
    job = (async () => {
      try {
        const r = await this.#exec('pdftotext', ['-enc', 'UTF-8', generation.pdf, '-'], {
          timeout: 120_000,
          maxBuffer: 256 * 1024 * 1024,
        });
        const pages = r.stdout.split('\f');
        if (pages[pages.length - 1] === '' || pages[pages.length - 1] === '\n') pages.pop();
        if (!generation.retired) this.textCache.set(generation.id, pages);
        return pages;
      } catch {
        return null;
      } finally {
        this.#releaseGeneration(generation);
      }
    })().finally(() => {
      if (this.textInFlight.get(cur.id) === job) this.textInFlight.delete(cur.id);
    });
    this.textInFlight.set(cur.id, job);
    return job;
  }

  /** The canonical PDF bytes (export path). */
  pdfBytes(id = null) {
    const generation = this.#resolveGeneration(id);
    return generation ? readFileSync(generation.pdf) : null;
  }

  /** Mark non-source inputs dirty. The next schedule/ensure compiles again
   * unless every path in `changes` hashes back to the bytes the last
   * generation was compiled from. No `changes` (or `unknown`) records an
   * unprovable epoch. */
  invalidateInputs(changes = null) {
    this.inputEpoch++;
    let paths = null;
    if (changes && changes.unknown !== true) {
      paths = new Set();
      for (const list of [changes.changed, changes.removed]) {
        for (const file of Array.isArray(list) ? list : []) {
          if (typeof file === 'string' && file) paths.add(this.#inputIdentity(file));
        }
      }
    }
    // Saves and restores can preserve file size, inode and timestamp. A
    // reported change requires fresh bytes before retained paper can match.
    if (paths) {
      for (const logical of paths) {
        this.inputHashCache.delete(logical);
        this.inputHashCache.delete(this.#effectiveInputPath(logical));
      }
    } else this.inputHashCache.clear();
    this.inputInvalidations.set(this.inputEpoch, paths);
    while (this.inputInvalidations.size > INPUT_INVALIDATION_MAX) {
      this.inputInvalidations.delete(this.inputInvalidations.keys().next().value);
    }
    this.coldBaselineCatchup = null;
    this.openingCatchup = null;
    this.displayDemand = null;
    this.activeDisplayDemandIds.clear();
    this.residentImpossibleDemandIds.clear();
    this.seenDisplayDemandIds.clear();
    this.displayDemandClosed = true;
  }

  /**
   * A fresh editor document must not inherit the previous project's exact
   * pages or aux files. Abort an in-flight compile, drop only this renderer's
   * canon artifacts, and retarget TeX's search root.
   */
  async resetDocument(docDir = this.docDir, overlayDir = this.overlayDir, sourceDir = docDir) {
    this.resetting = true;
    this.compileEpoch++;
    clearTimeout(this.authorityResumeTimer);
    this.authorityResumeTimer = null;
    this.authorityPausedUntil = 0;
    clearTimeout(this.timer);
    this.timer = null;
    this.timerDueAt = 0;
    this.pendingJob = null;
    this.coldBaselineCatchup = null;
    this.openingCatchup = null;
    this.displayDemand = null;
    this.displayDemandEpoch = null;
    this.lastDisplayDemandRev = -1;
    this.activeDisplayDemandIds.clear();
    this.residentImpossibleDemandIds.clear();
    this.seenDisplayDemandIds.clear();
    this.displayDemandClosed = true;
    for (const child of this.children) {
      try {
        if (this.authorityChildren.has(child) && child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch { child.kill('SIGKILL'); }
        } else child.kill('SIGKILL');
      } catch { /* already gone */ }
    }
    try {
      if (this.running) await this.running.catch(() => {});
      await this.#dropAhead();
      this.partOfBook = false;
      this.baselineGaveWay = false;
      this.rootSource = null;
      await this.#settleReadJobs();
      this.children.clear();
      this.authorityChildren.clear();
      this.authorityPausedPids.clear();
      this.buildHeavyChildren.clear();
      this.buildPausedPids.clear();
      this.docDir = path.resolve(docDir);
      this.sourceDir = sourceDir;
      this.overlayDir = overlayDir ? path.resolve(overlayDir) : null;
      this.realInputDocDir = existingRealpath(this.docDir);
      this.realInputOverlayDir = this.overlayDir && existingRealpath(this.overlayDir);
      this.projectSeedKey = null;
      this.projectSeedsPlaced = false;
      this.windows = [];
      this.windowAux.clear();
      this.auxWindow = null;
      this.#clearGenerations();
      this.lastError = null;
      this.failedBehindRev = null;
      this.failureWaiverUsed = false;
      this.lastEndAt = 0;
      this.inputEpoch++;
      this.inputInvalidations.clear();
      this.inputHashCache.clear();
      this.#removeWorkArtifacts();
    } finally {
      this.resetting = false;
      if (!this.disposed) void this.prepareSyncTeXHelper();
    }
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.aheadTimer);
    void this.pdfReader?.close();
    forgetSyncTeXBatchHelper(this.workDir);
    this.compileEpoch++;
    clearTimeout(this.authorityResumeTimer);
    this.authorityResumeTimer = null;
    this.authorityPausedUntil = 0;
    if (this.buildLease) this.#releaseBuildLease(this.buildLease.requestId, this.buildLease.token, 'disposed');
    clearTimeout(this.timer);
    this.timer = null;
    this.timerDueAt = 0;
    this.pendingJob = null;
    this.coldBaselineCatchup = null;
    this.openingCatchup = null;
    this.displayDemand = null;
    this.displayDemandEpoch = null;
    this.lastDisplayDemandRev = -1;
    this.activeDisplayDemandIds.clear();
    this.residentImpossibleDemandIds.clear();
    this.seenDisplayDemandIds.clear();
    this.displayDemandClosed = true;
    for (const child of this.children) {
      try {
        if (this.authorityChildren.has(child) && child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch { child.kill('SIGKILL'); }
        } else child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
    this.children.clear();
    this.authorityChildren.clear();
    this.authorityPausedPids.clear();
    this.buildHeavyChildren.clear();
    this.buildPausedPids.clear();
    this.#clearGenerations();
    this.#removeWorkArtifacts();
  }
}

function rememberSyncInputAlias(aliases, logical, recorded) {
  const unique = !aliases.has(logical) || aliases.get(logical) === recorded;
  aliases.set(logical, unique ? recorded : null);
}

function existingRealpath(value) {
  const resolved = path.resolve(value);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function parseSynctexEditOutput(output, cwd = process.cwd()) {
  const results = [];
  let input = null;
  let line = null;
  let column = 1;
  const flush = () => {
    if (input && Number.isFinite(line) && line >= 1) {
      results.push({
        file: path.isAbsolute(input) ? resolveTexPath(input) : resolveTexPath(cwd, input),
        line,
        column: Number.isFinite(column) && column >= 1 ? column : 1,
      });
    }
    input = null;
    line = null;
    column = 1;
  };
  for (const raw of String(output || '').split(/\r?\n/)) {
    const value = raw.trim();
    if (value.startsWith('Input:')) {
      flush();
      input = value.slice('Input:'.length).trim();
    }
    else if (value.startsWith('Line:')) line = Number.parseInt(value.slice('Line:'.length).trim(), 10);
    else if (value.startsWith('Column:')) column = Number.parseInt(value.slice('Column:'.length).trim(), 10);
  }
  flush();
  return results[0] ?? null;
}

export function parseSynctexViewOutputs(output) {
  const results = [];
  let fields = {};
  const flush = () => {
    if (Number.isInteger(fields.Page) && fields.Page >= 1 &&
        [fields.x, fields.y, fields.h, fields.v, fields.W, fields.H].every(Number.isFinite)) {
      results.push({
        page: fields.Page,
        x: fields.x,
        y: fields.y,
        box: {
          left: fields.h,
          top: fields.v - fields.H,
          right: fields.h + Math.max(0, fields.W),
          bottom: fields.v + Math.max(1, fields.H * 0.25),
        },
      });
    }
    fields = {};
  };
  for (const raw of String(output || '').split(/\r?\n/)) {
    const match = /^([A-Za-z]+):\s*(-?(?:\d+(?:\.\d*)?|\.\d+))\s*$/.exec(raw.trim());
    if (!match) continue;
    if (match[1] === 'Page' && fields.Page != null) flush();
    fields[match[1]] = Number(match[2]);
  }
  flush();
  return results;
}

export function parseSynctexViewOutput(output) {
  return parseSynctexViewOutputs(output)[0] ?? null;
}

export function parsePdfTextBoxes(output) {
  const pages = [];
  const pagePattern = /<page\b[^>]*>([\s\S]*?)<\/page>/gi;
  let pageMatch;
  while ((pageMatch = pagePattern.exec(String(output || '')))) {
    const words = [];
    const wordPattern = /<word\b([^>]*)>([\s\S]*?)<\/word>/gi;
    let wordMatch;
    while ((wordMatch = wordPattern.exec(pageMatch[1]))) {
      const attrs = wordMatch[1];
      const number = (name) => {
        const match = new RegExp(`${name}="([^"]+)"`).exec(attrs);
        return match ? Number(match[1]) : NaN;
      };
      const box = {
        text: decodeXmlText(wordMatch[2]),
        left: number('xMin'),
        top: number('yMin'),
        right: number('xMax'),
        bottom: number('yMax'),
      };
      if (box.text && [box.left, box.top, box.right, box.bottom].every(Number.isFinite)) words.push(box);
    }
    pages.push(words);
  }
  return pages;
}

function decodeXmlText(value) {
  return String(value || '')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, raw) =>
      String.fromCodePoint(raw[0].toLowerCase() === 'x' ? Number.parseInt(raw.slice(1), 16) : Number(raw)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function pointBoxDistance(box, x, y) {
  const dx = x < box.left ? box.left - x : x > box.right ? x - box.right : 0;
  const dy = y < box.top ? box.top - y : y > box.bottom ? y - box.bottom : 0;
  return dx * dx + dy * dy;
}

function readFileNames(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** "Output written on …canon.pdf (N pages, …" — nonstopmode always logs it. */
function pageCountFrom(log) {
  const m = String(log).match(/Output written on [^\n]*?\((\d+) pages?/);
  return m ? Number(m[1]) : 0;
}

const IDENTITY_AFFINE = Object.freeze([1, 0, 0, 1, 0, 0]);

function normalizedRotation(value) {
  const rotation = ((Math.round(Number(value) || 0) % 360) + 360) % 360;
  return rotation === 90 || rotation === 180 || rotation === 270 ? rotation : 0;
}

function displayedPaperGeometry(paper) {
  const width = Number(paper?.w ?? paper?.width);
  const height = Number(paper?.h ?? paper?.height);
  if (!(width > 0 && height > 0)) return null;
  const rotation = normalizedRotation(paper?.rotation);
  return {
    width,
    height,
    rotation,
    nativeWidth: rotation === 90 || rotation === 270 ? height : width,
    nativeHeight: rotation === 90 || rotation === 270 ? width : height,
  };
}

function applyAffine(matrix, point) {
  const [a, b, c, d, e, f] = validAffine(matrix) ? matrix : IDENTITY_AFFINE;
  return {
    x: a * point.x + c * point.y + e,
    y: b * point.x + d * point.y + f,
  };
}

function multiplyAffine(left, right) {
  const [a, b, c, d, e, f] = left;
  const [g, h, i, j, k, l] = right;
  return [
    a * g + c * h,
    b * g + d * h,
    a * i + c * j,
    b * i + d * j,
    a * k + c * l + e,
    b * k + d * l + f,
  ];
}

function inverseAffine(matrix) {
  if (!validAffine(matrix)) return IDENTITY_AFFINE;
  const [a, b, c, d, e, f] = matrix;
  const determinant = a * d - b * c;
  if (Math.abs(determinant) < 1e-12) return IDENTITY_AFFINE;
  return [
    d / determinant,
    -b / determinant,
    -c / determinant,
    a / determinant,
    (c * f - d * e) / determinant,
    (b * e - a * f) / determinant,
  ];
}

function validAffine(matrix) {
  return Array.isArray(matrix) && matrix.length === 6 && matrix.every(Number.isFinite);
}

function rotatePdfTopPointToDisplayed(point, geometry) {
  switch (geometry.rotation) {
    case 90: return { x: geometry.width - point.y, y: point.x };
    case 180: return { x: geometry.width - point.x, y: geometry.height - point.y };
    case 270: return { x: point.y, y: geometry.height - point.x };
    default: return { x: point.x, y: point.y };
  }
}

function unrotateDisplayedPointToPdfTop(point, geometry) {
  switch (geometry.rotation) {
    case 90: return { x: point.y, y: geometry.width - point.x };
    case 180: return { x: geometry.width - point.x, y: geometry.height - point.y };
    case 270: return { x: geometry.height - point.y, y: point.x };
    default: return { x: point.x, y: point.y };
  }
}

/** Convert a raw SyncTeX top-left point into the exact coordinate system
 * exposed by pdftocairo's canonical SVG and pdftotext's word rectangles. */
export function syncTeXPointToDisplayed(point, paper, contentTransform = IDENTITY_AFFINE) {
  const geometry = displayedPaperGeometry(paper);
  if (!geometry || ![point?.x, point?.y].every(Number.isFinite)) return point ?? null;
  const pdfBottom = { x: point.x, y: geometry.nativeHeight - point.y };
  const paintedBottom = applyAffine(contentTransform, pdfBottom);
  const paintedTop = { x: paintedBottom.x, y: geometry.nativeHeight - paintedBottom.y };
  return rotatePdfTopPointToDisplayed(paintedTop, geometry);
}

/** Inverse of syncTeXPointToDisplayed(), used before `synctex edit`. */
export function displayedPointToSyncTeX(point, paper, contentTransform = IDENTITY_AFFINE) {
  const geometry = displayedPaperGeometry(paper);
  if (!geometry || ![point?.x, point?.y].every(Number.isFinite)) return point ?? null;
  const paintedTop = unrotateDisplayedPointToPdfTop(point, geometry);
  const paintedBottom = { x: paintedTop.x, y: geometry.nativeHeight - paintedTop.y };
  const syncBottom = applyAffine(inverseAffine(contentTransform), paintedBottom);
  return { x: syncBottom.x, y: geometry.nativeHeight - syncBottom.y };
}

export function syncTeXBoxToDisplayed(box, paper, contentTransform = IDENTITY_AFFINE) {
  if (!box || ![box.left, box.top, box.right, box.bottom].every(Number.isFinite)) return box ?? null;
  const corners = [
    { x: box.left, y: box.top },
    { x: box.right, y: box.top },
    { x: box.left, y: box.bottom },
    { x: box.right, y: box.bottom },
  ].map((point) => syncTeXPointToDisplayed(point, paper, contentTransform));
  return {
    left: Math.min(...corners.map((point) => point.x)),
    top: Math.min(...corners.map((point) => point.y)),
    right: Math.max(...corners.map((point) => point.x)),
    bottom: Math.max(...corners.map((point) => point.y)),
  };
}

export function syncTeXResultToDisplayed(result, paper, contentTransform = IDENTITY_AFFINE) {
  const point = syncTeXPointToDisplayed(result, paper, contentTransform);
  return {
    ...result,
    x: point.x,
    y: point.y,
    box: syncTeXBoxToDisplayed(result.box, paper, contentTransform),
  };
}

/** Conservative fail-closed diagnostic for the rare case where the Poppler
 * content-matrix probe is unavailable. pdftotext rotates word rectangles
 * into displayed space: bare quarter-turn text is predominantly vertical,
 * whereas pdflscape counter-rotates it back to horizontal. Require several
 * decisive words so a sparse one-glyph page still gets the standard
 * rotation-only fallback. */
export function pageTextBoxesShowCounterRotation(words, paper) {
  const rotation = normalizedRotation(paper?.rotation);
  if (rotation !== 90 && rotation !== 270 || !Array.isArray(words)) return false;
  const boxes = words.filter((word) => {
    const width = Number(word?.right) - Number(word?.left);
    const height = Number(word?.bottom) - Number(word?.top);
    return width > 0.25 && height > 0.25;
  });
  if (boxes.length < 3) return false;
  let totalWidth = 0;
  let totalHeight = 0;
  let horizontal = 0;
  for (const box of boxes) {
    const width = box.right - box.left;
    const height = box.bottom - box.top;
    totalWidth += width;
    totalHeight += height;
    if (width > height * 1.25) horizontal++;
  }
  return horizontal / boxes.length >= 0.75 && totalWidth > totalHeight * 1.5;
}

function sameAffine(left, right, epsilon = 1e-7) {
  return validAffine(left) && validAffine(right) &&
    left.every((value, index) => Math.abs(value - right[index]) <= epsilon);
}

/** Extract the deepest PDF graphics-state transform shared by the dominant
 * text paints on a Poppler `pdftops` page. This deliberately ignores local
 * image and glyph matrices. For pdflscape it recovers the outer
 * counter-rotation; for an ordinary page (including a bare `/Rotate`) it is
 * the identity. Headers/folios may be painted after pdflscape restores the
 * graphics state, so requiring literally every Tj to share the matrix would
 * discard the correct body transform. A sparse/non-majority transform stays
 * unresolved and is handled by the existing fail-closed word-box check. */
export function parsePdfGlobalContentTransform(output) {
  const text = String(output || '');
  const pageStart = text.search(/^%%Page:\s/m);
  if (pageStart < 0) return IDENTITY_AFFINE;
  const setupEnd = text.indexOf('%%EndPageSetup', pageStart);
  const bodyStart = setupEnd >= 0 ? setupEnd + '%%EndPageSetup'.length : pageStart;
  const showPage = text.indexOf('\nshowpage', bodyStart);
  const body = text.slice(bodyStart, showPage >= 0 ? showPage : undefined);
  const numeric = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?';
  const matrixPattern = new RegExp(
    `^\\s*\\[(${numeric})\\s+(${numeric})\\s+(${numeric})\\s+(${numeric})\\s+(${numeric})\\s+(${numeric})\\]\\s+cm\\s*$`
  );
  let current = [...IDENTITY_AFFINE];
  const stack = [];
  const paintPaths = [];

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === 'q') {
      stack.push([...current]);
      continue;
    }
    if (line === 'Q') {
      current = stack.pop() ?? [...IDENTITY_AFFINE];
      continue;
    }
    const matrix = matrixPattern.exec(rawLine);
    if (matrix) {
      current = multiplyAffine(current, matrix.slice(1).map(Number));
      continue;
    }
    if (!/\bTj\s*$/.test(line)) continue;
    paintPaths.push([...stack.map((item) => [...item]), [...current]]);
  }

  const candidates = [];
  for (const path of paintPaths) {
    const seen = [];
    for (let depth = 0; depth < path.length; depth++) {
      const matrix = path[depth];
      if (sameAffine(matrix, IDENTITY_AFFINE) || seen.some((item) => sameAffine(item, matrix))) continue;
      seen.push(matrix);
      let candidate = candidates.find((item) => sameAffine(item.matrix, matrix));
      if (!candidate) {
        candidate = { matrix, paints: 0, depth: 0 };
        candidates.push(candidate);
      }
      candidate.paints++;
      candidate.depth = Math.max(candidate.depth, depth);
    }
  }
  const requiredPaints = Math.max(2, Math.ceil(paintPaths.length * 0.6));
  const winner = candidates
    .filter((candidate) => candidate.paints >= requiredPaints)
    .sort((left, right) => right.paints - left.paints || right.depth - left.depth)[0];
  const matrix = winner?.matrix ?? IDENTITY_AFFINE;
  return validAffine(matrix) && Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) > 1e-12
    ? matrix
    : IDENTITY_AFFINE;
}

/** Parse `pdfinfo -f 1 -l N` geometry. PDF page size is the unrotated box,
 * while pdftocairo (and therefore the browser's canonical SVG) exposes the
 * rotated viewport. Store w/h in that displayed coordinate system and keep
 * rotation so consumers can reason about the transform explicitly. */
export function parsePdfPageGeometries(output, pageCount = 0) {
  const rawPages = new Map();
  const getPage = (number) => {
    if (!rawPages.has(number)) rawPages.set(number, {});
    return rawPages.get(number);
  };
  const numeric = '([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+))';
  const indexedSize = new RegExp(`^Page\\s+(\\d+)\\s+size:\\s*${numeric}\\s+x\\s+${numeric}\\s+pts\\b`, 'i');
  const indexedRotation = /^Page\s+(\d+)\s+rot:\s*([+-]?\d+)\s*$/i;
  const plainSize = new RegExp(`^Page\\s+size:\\s*${numeric}\\s+x\\s+${numeric}\\s+pts\\b`, 'i');
  const plainRotation = /^Page\s+rot:\s*([+-]?\d+)\s*$/i;

  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    let match = indexedSize.exec(line);
    if (match) {
      Object.assign(getPage(Number(match[1])), { w: Number(match[2]), h: Number(match[3]) });
      continue;
    }
    match = indexedRotation.exec(line);
    if (match) {
      getPage(Number(match[1])).rotation = Number(match[2]);
      continue;
    }
    match = plainSize.exec(line);
    if (match) {
      Object.assign(getPage(1), { w: Number(match[1]), h: Number(match[2]) });
      continue;
    }
    match = plainRotation.exec(line);
    if (match) getPage(1).rotation = Number(match[1]);
  }

  const count = Math.max(0, Math.floor(Number(pageCount) || 0), ...rawPages.keys());
  return Array.from({ length: count }, (_, index) => {
    const raw = rawPages.get(index + 1);
    if (!raw || ![raw.w, raw.h].every(Number.isFinite)) return null;
    const rotation = ((Math.round(Number(raw.rotation) || 0) % 360) + 360) % 360;
    const quarterTurn = rotation === 90 || rotation === 270;
    return {
      w: quarterTurn ? raw.h : raw.w,
      h: quarterTurn ? raw.w : raw.h,
      rotation,
    };
  });
}

/** Per-page display size in bp via Poppler. MediaBoxes usually live in a
 * compressed object stream and cannot be recovered safely by scanning raw
 * PDF bytes. */
async function pageGeometries(pdfPath, pageCount, exec = execFileP) {
  try {
    const r = await exec('pdfinfo', ['-f', '1', '-l', String(pageCount), pdfPath], { timeout: 30_000 });
    return parsePdfPageGeometries(r.stdout || '', pageCount);
  } catch {
    return [];
  }
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

async function sha256FileAsync(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

function pdfInfoPageCount(output) {
  const match = String(output || '').match(/^Pages:\s*(\d+)\s*$/im);
  const count = Number(match?.[1]);
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

function texErrorFrom(log) {
  const lines = String(log || '').split('\n');
  const idx = lines.findIndex((l) => l.startsWith('! '));
  if (idx < 0) return '';
  return lines
    .slice(idx, idx + 3)
    .join(' ')
    .trim();
}
