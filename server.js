// Resident engine server.
//
// The TDOM engine lives in this process, holding the full document state
// between requests. Two display layers, strictly ranked:
//   - canonical: real lualatex output (async, always wins — /canonical/:n.svg)
//   - provisional: the fork-checkpointed resident lualatex chain painting
//     keystroke-synchronous display-list patches
//
// Clients are thin: the editor POSTs text deltas, the viewer applies
// display-list patches and converges each page to the canonical render
// (from the POST response and/or the SSE stream).
//
// lualatex + poppler are REQUIRED: the engine's first absolute condition is
// that the final display equals LuaLaTeX's real output, which no fallback
// engine can promise.

import http from 'node:http';
import { execFile, texMainFile } from './engine/proc.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from './engine/fs.js';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';
import { CheckpointEngine } from './engine/checkpoint/engine-v3.js';
import { ensureShim } from './engine/checkpoint/forkshim.js';
import { scoreReverseText } from './engine/checkpoint/jump-sync.js';
import { readRehearsalTimes, writeRehearsalTimes } from './engine/checkpoint/rehearsal-times.js';
import { documentBounds, segmentBody } from './engine/segmenter.js';
import { SourceStore } from './engine/source-store.js';
import { editPageRenderIds } from './engine/checkpoint/update-helpers.js';
import {
  buildTerminalCanonicalPatch,
  captureCanonicalAnchorBase,
  captureCanonicalAnchorLedger,
  ledgerAdmitsBlock,
  mergeCumulativeAnchorPatch,
  dirtyWithoutPatchFallback,
  flattenCompleteAnchorCandidateGroups,
  planTerminalCanonicalAnchor,
  canonicalAnchorClientEditTimestamp,
  classifyChildInputMutation,
  isOwnAutosavePlainInput,
  removedOverlayPlainTextDelta,
  singlePlainTextDelta,
  warmCanonicalProofOutcome,
} from './engine/checkpoint/canonical-anchor.js';
import { certifyCanonicalBlock } from './engine/checkpoint/canonical-paint-index.js';
import { singleLiteralChildReadProof } from './engine/checkpoint/dependency-read-proof.js';
import { validateCanonicalBuildImport } from './engine/checkpoint/canonical-build-import.js';
import { acquirePreviewBuildLease } from './engine/checkpoint/build-lease-preview.js';
import { watchInclude } from './engine/checkpoint/include-expander.js';
import { PreambleInputs, styleInput } from './engine/checkpoint/preamble-inputs.js';
import { includeHoldsText, inputReadCurrent, rebindIncludeRead } from './engine/checkpoint/include-cache.js';
import { OpenRequestCache, openRequestIdentity } from './engine/open-request-cache.js';

// Certified canonical anchoring is deliberately narrow: only plain-text
// edits whose unchanged line structure, backend run semantics, SyncTeX
// location and canonical PDF paint all agree may publish. Arbitrary TeX
// callbacks/output-routine effects still fall through to ShippingChain or a
// full canonical build. Keep the old variable as a compatibility alias for
// existing development scripts.
const ENABLE_CANONICAL_ANCHOR = process.env.TDOM_CANONICAL_ANCHOR === '1' ||
  process.env.TDOM_UNSAFE_CANONICAL_ANCHOR === '1';
import {
  describeExternalBibliography,
  prepareExternalBibliography,
} from './engine/project-bibliography.js';
import { isPathInside } from './engine/project-inputs.js';
import { domEntriesDifferInPlaceOnly, domEntryLinesMovedBy, filesOfRegions, serializeDomBlock } from './engine/checkpoint/inspector.js';
import { ReopenSession } from './engine/reopen-session.js';
import { availableMemoryOrLast } from './engine/checkpoint/available-memory.js';
import { checkpointMemoryFloorKb } from './engine/checkpoint/checkpoint-selection.js';
import { EarlyBlocks, MovedChapter, aroundText } from './engine/early-block.js';
import { ChapterFiles } from './engine/chapter-files.js';
import { dropOlderPapers, keepPaperTexts, paperContents, paperText } from './engine/paper-texts.js';
import { ReopenKeeper } from './engine/reopen-keep.js';
import { textSplice } from './engine/text-splice.js';
import { fnv1a } from './engine/hash.js';
import { eventBacklog, EVENT_RETRY_MS } from './engine/event-backlog.js';
import { drawPagePicture, shownPicture } from './engine/checkpoint/page-picture.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4633);
const HOST_WEB_ROOT = path.isAbsolute(process.env.TDOM_HOST_WEB_ROOT || '')
  ? path.resolve(process.env.TDOM_HOST_WEB_ROOT)
  : null;

const TEMPLATES_DIR = path.join(ROOT, 'templates');
const CUSTOM_TEMPLATES_DIR = path.join(TEMPLATES_DIR, 'custom');
const UPLOADS_DIR = path.join(ROOT, 'samples', 'uploads');
const AI_PREVIEWS_DIR = path.join(ROOT, '.ai-previews');
const execFileP = promisify(execFile);

function templateFiles() {
  const out = [];
  function walk(dir, prefix = '') {
    try {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (f.isDirectory()) {
          walk(path.join(dir, f.name), `${prefix}${f.name}/`);
          continue;
        }
        if (f.isFile() && f.name.endsWith('.tex')) out.push({ id: `${prefix}${f.name.slice(0, -4)}`, file: path.join(dir, f.name) });
      }
    } catch {
      /* no templates dir */
    }
  }
  walk(TEMPLATES_DIR);
  return out;
}

function listTemplates() {
  const out = [];
  for (const entry of templateFiles()) {
    const head = readFileSync(entry.file, 'utf8').slice(0, 400);
    const name = head.match(/^%% name:\s*(.+)$/m)?.[1]?.trim() ?? entry.id;
    const desc = head.match(/^%% desc:\s*(.+)$/m)?.[1]?.trim() ?? '';
    out.push({ id: entry.id, name, desc, custom: entry.id.startsWith('custom/') });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function readTemplate(id) {
  if (!/^(?:custom\/)?[a-z0-9-]+$/i.test(id)) return null;
  const file = path.resolve(TEMPLATES_DIR, id + '.tex');
  if (!file.startsWith(TEMPLATES_DIR + path.sep)) return null;
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function slugifyTemplateName(name) {
  const ascii = String(name || 'template')
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return ascii || `template-${Date.now()}`;
}

function saveCustomTemplate({ name, desc = '', source }) {
  if (typeof source !== 'string' || !source.trim()) throw new Error('template source is empty');
  if (source.length > 1_000_000) throw new Error('template source is too large');
  const cleanName = String(name || 'Custom template').trim().slice(0, 120) || 'Custom template';
  const cleanDesc = String(desc || '').replace(/\r?\n/g, ' ').trim().slice(0, 240);
  mkdirSync(CUSTOM_TEMPLATES_DIR, { recursive: true });
  const base = slugifyTemplateName(cleanName);
  let id = `custom/${base}`;
  let file = path.join(TEMPLATES_DIR, id + '.tex');
  let suffix = 2;
  while (existsSync(file)) {
    id = `custom/${base}-${suffix++}`;
    file = path.join(TEMPLATES_DIR, id + '.tex');
  }
  const body = source.replace(/^%% (?:name|desc):.*\n/gm, '').replace(/\s*$/, '\n');
  writeFileSync(file, `%% name: ${cleanName}\n%% desc: ${cleanDesc || 'ユーザー作成テンプレート'}\n${body}`, 'utf8');
  return { id, name: cleanName, desc: cleanDesc, custom: true };
}

function slugifyAssetName(name) {
  const parsed = path.parse(String(name || 'image.png'));
  const ext = parsed.ext.toLowerCase();
  const base =
    parsed.name
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || `asset-${Date.now()}`;
  return { base, ext };
}

function saveUploadedAsset({ name, data }) {
  if (typeof data !== 'string' || !data) throw new Error('asset data is empty');
  const { base, ext } = slugifyAssetName(name);
  const allowed = new Set(['.png', '.jpg', '.jpeg', '.pdf']);
  if (!allowed.has(ext)) throw new Error('only png, jpg, jpeg, and pdf assets are supported');
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length) throw new Error('asset data is empty');
  if (bytes.length > 8 * 1024 * 1024) throw new Error('asset is too large');
  mkdirSync(UPLOADS_DIR, { recursive: true });
  let filename = `${base}${ext}`;
  let file = path.join(UPLOADS_DIR, filename);
  let suffix = 2;
  while (existsSync(file)) {
    filename = `${base}-${suffix++}${ext}`;
    file = path.join(UPLOADS_DIR, filename);
  }
  writeFileSync(file, bytes);
  return { filename, texPath: `uploads/${filename}`, url: `/assets/${filename}`, size: bytes.length };
}

function cleanTexPath(name) {
  const raw = String(name || 'part.tex').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = raw
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const parsed = path.parse(part);
      const base =
        parsed.name
          .normalize('NFKD')
          .replace(/[^\w\s-]/g, '')
          .trim()
          .toLowerCase()
          .replace(/[\s_]+/g, '-')
          .replace(/-+/g, '-')
          .replace(/^-|-$/g, '') || 'file';
      return `${base}${parsed.ext.toLowerCase()}`;
    });
  const rel = parts.join('/') || 'part.tex';
  const ext = path.extname(rel).toLowerCase();
  const allowed = new Set(['.tex', '.sty', '.cls', '.bib']);
  if (!allowed.has(ext)) throw new Error('only tex, sty, cls, and bib files are supported');
  return rel;
}

function packageNameForTexPath(texPath) {
  return texPath.replace(/\.(sty|cls)$/i, '');
}

function saveUploadedTexFile({ name, text = '' }) {
  const rel = cleanTexPath(name);
  const body = String(text ?? '');
  if (body.length > 1_000_000) throw new Error('tex file is too large');
  mkdirSync(UPLOADS_DIR, { recursive: true });
  const file = path.resolve(UPLOADS_DIR, rel);
  if (!file.startsWith(UPLOADS_DIR + path.sep)) throw new Error('bad tex file path');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body.replace(/\r\n?/g, '\n'), 'utf8');
  const texPath = `uploads/${rel}`;
  return {
    filename: rel,
    texPath,
    packageName: packageNameForTexPath(texPath),
    size: Buffer.byteLength(body, 'utf8'),
  };
}

function listUploadedTexFiles() {
  const out = [];
  function walk(dir, prefix = '') {
    try {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (f.isDirectory()) {
          walk(path.join(dir, f.name), `${prefix}${f.name}/`);
          continue;
        }
        if (!f.isFile()) continue;
        const ext = path.extname(f.name).toLowerCase();
        if (!['.tex', '.sty', '.cls', '.bib'].includes(ext)) continue;
        const filename = `${prefix}${f.name}`;
        const texPath = `uploads/${filename}`;
        out.push({ filename, texPath, packageName: packageNameForTexPath(texPath) });
      }
    } catch {
      /* no uploaded tex files */
    }
  }
  walk(UPLOADS_DIR);
  out.sort((a, b) => a.filename.localeCompare(b.filename));
  return out;
}

function readUploadedTexFile(texPath) {
  const raw = String(texPath || '').replace(/^uploads\//, '');
  const rel = cleanTexPath(raw);
  const file = path.resolve(UPLOADS_DIR, rel);
  if (!file.startsWith(UPLOADS_DIR + path.sep)) throw new Error('bad tex file path');
  const text = readFileSync(file, 'utf8');
  return {
    filename: rel,
    texPath: `uploads/${rel}`,
    packageName: packageNameForTexPath(`uploads/${rel}`),
    text,
    size: Buffer.byteLength(text, 'utf8'),
  };
}

function previewId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function texErrorExcerpt(log) {
  const lines = String(log || '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^! /.test(line));
  if (start >= 0) return lines.slice(start, start + 8).join('\n');
  return lines.slice(-18).join('\n');
}

function serveAiPreview(res, name) {
  try {
    if (!/^[a-z0-9-]+\.pdf$/i.test(name)) throw new Error('bad preview name');
    const file = path.resolve(AI_PREVIEWS_DIR, name);
    if (!file.startsWith(AI_PREVIEWS_DIR + path.sep)) throw new Error('bad preview path');
    const body = readFileSync(file);
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Cache-Control': 'no-cache',
      'Content-Disposition': 'inline; filename="ai-style-preview.pdf"',
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
}

async function compilePreviewPdf(source) {
  const body = String(source || '');
  if (!body.trim()) throw new Error('preview source is empty');
  if (body.length > 1_000_000) throw new Error('preview source is too large');
  mkdirSync(AI_PREVIEWS_DIR, { recursive: true });
  const work = mkdtempSync(path.join(tmpdir(), 'fermion-ai-preview-'));
  try {
    const tex = path.join(work, 'preview.tex');
    writeFileSync(tex, body.replace(/\r\n?/g, '\n'), 'utf8');
    try {
      await execFileP('lualatex', ['-interaction=nonstopmode', '-halt-on-error', '-output-directory', work, texMainFile(tex, work)], {
        cwd: path.join(ROOT, 'samples'),
        timeout: 60_000,
        env: {
          ...process.env,
          TEXINPUTS: `${path.join(ROOT, 'samples')}//:${ROOT}//:${process.env.TEXINPUTS || ''}`,
          LUAINPUTS: `${path.join(ROOT, 'samples')}//:${ROOT}//:${process.env.LUAINPUTS || ''}`,
        },
      });
    } catch (err) {
      const log = existsSync(path.join(work, 'preview.log')) ? readFileSync(path.join(work, 'preview.log'), 'utf8') : err.stderr || err.stdout || err.message;
      throw new Error(texErrorExcerpt(log));
    }
    const pdf = path.join(work, 'preview.pdf');
    if (!existsSync(pdf)) throw new Error('preview compile produced no PDF');
    const id = previewId();
    const dest = path.join(AI_PREVIEWS_DIR, `${id}.pdf`);
    writeFileSync(dest, readFileSync(pdf));
    return { id, url: `/ai-preview/${id}.pdf` };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function requireToolchain() {
  const missing = [];
  for (const [cmd, hint] of [
    ['lualatex', 'TeX Live (brew install --cask mactex-no-gui / apt install texlive-luatex)'],
    ['pdftocairo', 'poppler (brew install poppler / apt install poppler-utils)'],
  ]) {
    try {
      await execFileP(cmd, ['-v'], { timeout: 15_000 });
    } catch (err) {
      if (err?.code === 'ENOENT') missing.push(`${cmd} — ${hint}`);
      // any other exit means the binary exists and answered
    }
  }
  if (missing.length) {
    console.error(
      '[tdom] required toolchain missing (the final display must equal real LuaLaTeX output):\n' +
        missing.map((m) => `  - ${m}`).join('\n')
    );
    process.exit(1);
  }
}

await requireToolchain();
const backend = 'checkpoint';
// TDOM_WORKDIR isolates parallel instances (benchmarks, tests) — two
// engines sharing one workdir would clobber each other's driver/canonical.
// An absolute path is accepted verbatim so an embedding app (TeX64) can put
// the live state outside a read-only install location.
const rawWorkDir = (process.env.TDOM_WORKDIR || '').trim();
const workDirName = path.isAbsolute(rawWorkDir)
  ? rawWorkDir
  : /^[.a-z0-9_-]+$/i.test(rawWorkDir)
    ? rawWorkDir
    : '.tdom-v3';
// The work directory is a live process's private state (driver.tex, format,
// render jobs, canonical PDFs). TWO servers sharing one silently corrupt
// each other — a concurrently rewritten driver.tex reads back as NUL
// garbage and the boot demotes to opaque. A pid lockfile detects a living
// owner and moves this instance to a suffixed directory instead.
function claimWorkDir(base) {
  const dir = path.isAbsolute(base) ? base : path.join(ROOT, base);
  const lock = path.join(dir, '.tdom-owner');
  try {
    const pid = Number(readFileSync(lock, 'utf8'));
    if (pid && pid !== process.pid) {
      process.kill(pid, 0); // throws when the owner is gone
      const fallback = `${base}-${process.pid}`;
      console.warn(
        `[tdom] work dir ${base} is owned by live pid ${pid} — using ${fallback} instead`
      );
      return claimWorkDir(fallback);
    }
  } catch {
    /* no lock, stale lock, or unreadable — claim it */
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(lock, String(process.pid));
  sweepStaleArtifacts(dir, base);
  return dir;
}

// Previous sessions leave per-job artifacts behind (render/rescue job dirs,
// superseded canonical PDFs, fallback workdirs whose owner died). None are
// live state — the engine reconstructs everything — so reclaim the disk at
// boot instead of growing forever (observed: 464 render dirs / 73MB).
function sweepStaleArtifacts(dir, base) {
  try {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      if (f.isDirectory() && /^(render|rescue|iso)-/.test(f.name)) {
        rmSync(path.join(dir, f.name), { recursive: true, force: true });
      }
    }
  } catch { /* fresh dir */ }
  try {
    const canonDir = path.join(dir, 'canonical');
    for (const f of readdirSync(canonDir)) {
      if (/^canon(-\d+)?\.(pdf|svg)$/.test(f) || /^canon-\d+-p\d+\.svg$/.test(f) || /^canon\..+\.(ahead|pass)$/.test(f)) {
        rmSync(path.join(canonDir, f), { force: true });
      }
    }
  } catch { /* no canonical dir yet */ }
  // sibling PID-fallback workdirs (.tdom-v3-<pid>) whose owner is gone.
  // Strictly `${base}-<digits>` WITH a dead-owner lockfile: anything else
  // (test workdirs like .tdom-v3-test carry no lock) is not ours to touch.
  try {
    const parent = path.isAbsolute(base) ? path.dirname(base) : ROOT;
    const baseName = path.basename(base);
    const fallbackRe = new RegExp(`^${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+$`);
    for (const f of readdirSync(parent, { withFileTypes: true })) {
      if (!f.isDirectory() || !fallbackRe.test(f.name)) continue;
      const sib = path.join(parent, f.name);
      let dead = false;
      try {
        const pid = Number(readFileSync(path.join(sib, '.tdom-owner'), 'utf8'));
        if (!pid) continue;
        process.kill(pid, 0); // throws when the owner is gone
      } catch (err) {
        dead = err?.code === 'ESRCH' || err?.code === 'ENOENT' ? err.code === 'ESRCH' : false;
      }
      if (dead) rmSync(sib, { recursive: true, force: true });
    }
  } catch { /* nothing to sweep */ }
  // AI style previews: keep only the newest handful
  try {
    const previews = readdirSync(AI_PREVIEWS_DIR)
      .filter((f) => f.endsWith('.pdf'))
      .sort();
    for (const f of previews.slice(0, Math.max(0, previews.length - 20))) {
      rmSync(path.join(AI_PREVIEWS_DIR, f), { force: true });
    }
  } catch { /* no previews dir */ }
}
const engine = new CheckpointEngine({
  workDir: claimWorkDir(workDirName),
  docDir: path.join(ROOT, 'samples'),
});
const PROJECT_OVERLAY_DIR = path.join(engine.workDir, 'project-overlay');
// TDOM_SAMPLE picks the boot document (tests use the small demo — booting
// the 70-page stress doc takes ~2 minutes)
const sampleFile = /^[a-z0-9-]+\.tex$/i.test(process.env.TDOM_SAMPLE || '')
  ? process.env.TDOM_SAMPLE
  : 'stress-test-ja.tex';
const sample = readFileSync(path.join(ROOT, 'samples', sampleFile), 'utf8');
// A host that requests the opening mirror supplies its own document.
const openingMirror = process.env.TDOM_REOPEN_PREVIEW === '1' && engine.coldPreviewEnabled;
let reopening = null;
// What is kept for the next session lies in the work directory this server
// was given, not in the one a second instance is moved to (claimWorkDir):
// that one goes with its process.
const keptHome = path.isAbsolute(workDirName) ? workDirName : path.join(ROOT, workDirName);
const keeper = openingMirror
  ? new ReopenKeeper({ snapshot: () => engine.reopenSnapshot(), work: keptHome }) : null;
let lastReport = openingMirror ? null : await engine.open(sample);
// Last browser-side atomic presentation certificate.  This is diagnostics,
// not authority: the renderer reports it only after every visible page in a
// shipping wave has decoded and the DOM swap has survived two animation
// frames.  Keeping it on /status lets the real Electron UI prove the
// input-generation-to-pixels latency without relying on an external stopwatch.
let lastShipPresentation = null;
let lastAnchorPresentation = null;
// Monotonic identity of the document loaded into this resident process.
// Ordinary source edits stay within an epoch. A new root or a preamble
// reboot advances it before any client is allowed to discard old pixels.
let documentEpoch = 1;
let terminalAnchorLineage = null;
let terminalAnchorEpoch = 0;
let warmProofRequestSeq = 0;
let activeProject = {
  docDir: path.join(ROOT, 'samples'),
  file: sampleFile,
  filePath: path.join(ROOT, 'samples', sampleFile),
  overlayDir: null,
  overlays: new Map(),
  bibliography: describeExternalBibliography(sample, path.join(ROOT, 'samples')),
};
if (lastReport) console.log(
  `[tdom] engine resident (${backend}): ${lastReport.stats.pageCount} pages, ` +
    `${lastReport.stats.blocksTotal} blocks, initial build ${(lastReport.stats.totalUs / 1000).toFixed(0)}ms`
);

// Serialize all engine mutations (compiles can take a while).
let queue = Promise.resolve();
// Engine-queue liveness for the /status pill: how many mutations are
// queued/running right now, and since when. This must be readable WITHOUT
// entering the queue — its whole point is telling a "long compile" apart
// from a dead server while the queue is occupied.
let engineBusy = 0;
let engineBusySince = 0;
const openRequests = new OpenRequestCache(8);
// The viewer's source-mapping snapshot (/dom?srcRev=N) of the revision an
// update just produced. Served from the queue it waited behind the NEXT
// edit, and continuous typing always has one queued: it came back one
// revision newer than the page it was for, which the viewer rejects, so no
// provisional page committed until the typing stopped (tex64-internal #103).
// While a viewer asks for snapshots, each update's is built at the end of
// its own queue turn, before the next edit starts, and served as is.
// Built when the NEXT queued operation starts, the last moment the update's
// state is intact: the keystroke's own reply never waits for it, the next
// edit pays it (as it paid the queued /dom request before). An async
// repagination of the same source marks it dirty: its block spans still
// hold, only the pages a block spans may have moved; it is still served
// while an edit is running or queued (the alternative is the superseded
// snapshot), and rebuilt through the queue otherwise.
let domCache = null; // { srcRev, epoch, dirty, parts }
let firstPaperDom = null;
let documentStartSrcRev = null;
let domInterestUntil = 0;
let lastQueueResult = null;
function cacheDomBeforeNext() {
  // A newly opened viewer may still be connecting as the next edit starts.
  // Share the existing serialization and produce its full body only on demand.
  if (!firstPaperDom && documentStartSrcRev === engine.srcRev && !lastReport?.stats?.closureDeferred) {
    try {
      firstPaperDom = domCache?.epoch === documentEpoch && domCache.srcRev === engine.srcRev && !domCache.dirty
        ? domCache.parts : rememberDom(domPayload());
    } catch (error) {
      console.warn('[tdom] opening source map unavailable:', error?.message ?? error);
    }
  }
  const result = lastQueueResult;
  if (Date.now() > domInterestUntil || !result?.stats || !Number.isSafeInteger(result.srcRev)) return;
  if (result.srcRev !== engine?.srcRev) return;
  if (domCache?.srcRev === engine.srcRev && domCache.epoch === documentEpoch && !domCache.dirty) return;
  // A viewer that was handed this revision's snapshot (with the update, or
  // on request) keeps it and does not ask for the revision again. Built anew
  // here after every exact render that landed between two keystrokes, the
  // snapshot cost the next keystroke 2.8 ms for a request that never came
  // (a 72-page book, a paragraph with formulas). Whoever does ask is served
  // on request, as before.
  if (domCache?.srcRev === engine.srcRev && domCache.epoch === documentEpoch && domServed?.srcRev === engine.srcRev) return;
  try {
    rememberDom(domPayload(result));
  } catch {
    domCache = null;
  }
}

// The snapshot is the whole document (a 389-page book: about 10 MB), and the
// viewer asks for one per keystroke. It is serialized block by block so a
// viewer that holds an earlier revision can be sent only what changed since.
// A revision repaginated in place is serialized again under the same number,
// so a base is named by the stamp of the serialization the viewer received.
const domEarlier = []; // serializations before domCache's, newest last
let domStamp = 0;
let domServed = null; // the serialization last handed to a viewer (kept whatever was made since)
// The text of every source file travels in the snapshot. It was serialized
// again for every file with every keystroke, and the file typed in was sent
// whole (a single-file document of 190 pages: 290,000 characters to the
// viewer with each key). A file whose text is the one serialized before
// keeps that serialization, and a change goes out as the stretch that came
// and went (domDeltaBody; the viewer holds the text before it).
// TDOM_NO_SOURCE_SPLICE=1: every changed file whole, as before.
const NO_SOURCE_SPLICE = !!process.env.TDOM_NO_SOURCE_SPLICE;
const sourceJsonKept = new Map(); // file -> { text, json }
function sourceJson(source) {
  const plain = typeof source?.file === 'string' && typeof source.text === 'string' && Object.keys(source).length === 2;
  const kept = plain ? sourceJsonKept.get(source.file) : null;
  if (kept && kept.text === source.text) return kept.json;
  const json = JSON.stringify(source);
  if (plain) {
    if (sourceJsonKept.size > 2048) sourceJsonKept.clear();
    sourceJsonKept.set(source.file, { text: source.text, json });
  }
  return json;
}
// Nothing of a block is serialized until it is sent: a keystroke's change
// names the blocks that differ by looking at the entries themselves (the same
// object, or the same parts in another place: inspector.js), and the whole
// document as one string is made only for a viewer that holds no earlier one.
function serializeDom(payload) {
  const { blocks = [], sources = [], ...rest } = payload;
  const order = blocks.map((block) => String(block.id));
  const files = sources.map((source) => source.file);
  const tail = JSON.stringify(rest).slice(1); // `"rev":…}`
  const stamp = ++domStamp;
  const lazy = (object, name, make) => Object.defineProperty(object, name, {
    configurable: true,
    get() {
      const value = make();
      Object.defineProperty(object, name, { value, writable: true, configurable: true });
      return value;
    },
  });
  const parts = {
    srcRev: payload.srcRev, epoch: payload.documentEpoch, stamp, order, files, tail,
    // the blocks themselves, in order
    entries: blocks,
    // (the texts themselves, to send a change of one as a splice: domDeltaBody)
    texts: new Map(sources.map((source) => [source.file, Object.keys(source).length === 2 ? source.text : null])),
    sourceOf: new Map(sources.map((source) => [source.file, source])),
  };
  // the whole document as one string, only for a viewer that holds no earlier one
  lazy(parts, 'body', () => `{"domStamp":${stamp},"blocks":[${blocks.map(serializeDomBlock).join(',')}],` +
    `"sources":[${sources.map(sourceJson).join(',')}]${tail.length > 1 ? ',' : ''}${tail}`);
  return parts;
}
function rememberDom(payload) {
  const parts = serializeDom(payload);
  if (domCache && domCache.epoch !== documentEpoch) domEarlier.length = 0;
  else if (domCache?.parts) {
    domEarlier.push(domCache.parts);
    while (domEarlier.length > 4) domEarlier.shift();
  }
  domCache = { srcRev: payload.srcRev, epoch: documentEpoch, dirty: false, parts };
  return parts;
}
// A viewer that stages provisional pages asks /dom for every revision before
// it shows it: one round trip per keystroke, behind whatever else this
// thread is doing (13 ms of a 65 ms keystroke on a 72-page book). While such
// a viewer is listening, the edit's own update carries the change from the
// serialization before it; a viewer holding that one applies it, any other
// asks as before.
function updateDomPush(report, raw) {
  if (Date.now() > domInterestUntil || !sseClients.size || !report?.stats ||
      !Number.isSafeInteger(report.srcRev) || report.srcRev !== engine?.srcRev) return '';
  try {
    // From the serialization a viewer was last given, not the newest one: a
    // repagination since (an exact render landing, the settle pass) makes a
    // newer one that no viewer has seen.
    const base = domServed?.stamp;
    const parts = rememberDom(domPayload(report, raw));
    const delta = domDeltaBody(parts, base);
    if (delta) {
      domInterestUntil = Date.now() + 5_000;
      domServed = parts;
    }
    return delta ?? '';
  } catch {
    return '';
  }
}
const sameList = (a, b) => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};
/** The snapshot as a change from the serialization stamped `base`, or null when that one is not held. */
function domDeltaBody(parts, base) {
  if (!Number.isSafeInteger(base) || base === parts.stamp) return null;
  const earlier = domServed?.stamp === base ? domServed : domEarlier.findLast((item) => item.stamp === base);
  if (!earlier) return null;
  // The list of blocks is the earlier one with a stretch replaced: its first
  // `head` blocks, the blocks named, its last `tail` (a keystroke that adds
  // or removes no block: all of it and nothing named). Blocks are told
  // apart place by place, and their names are not sent again (2,600 names
  // with every keystroke of a 191-page file).
  const n = parts.order.length;
  const m = earlier.order.length;
  let head = 0;
  while (head < n && head < m && parts.order[head] === earlier.order[head]) head++;
  let tail = 0;
  while (tail < n - head && tail < m - head && parts.order[n - 1 - tail] === earlier.order[m - 1 - tail]) tail++;
  const named = parts.order.slice(head, n - tail);
  if (new Set(named).size !== named.length) return null;
  let replaced = null; // the earlier blocks of the stretch, by name
  for (let j = head; j < m - tail; j++) {
    replaced ??= new Map();
    if (replaced.has(earlier.order[j])) return null;
    replaced.set(earlier.order[j], earlier.entries[j]);
  }
  // A block that only stands elsewhere now (another place in the list of
  // blocks, other pages, other offsets in the root file) is sent as that
  // place, not whole. A character typed into a single-file document moves
  // the offsets of every block after it: 394 of 400 blocks, 258 KB with
  // every keystroke, where their places take 16 KB. A keystroke that makes
  // a chapter one page longer moves every block after it to another page:
  // 1.2 MB on a 72-page book.
  // Blocks in a row that moved by the same amount, on the pages they were
  // on, are sent as one run `[from, to, by, places]`: `by` characters further
  // in the root file, `places` further in the list. A character typed in the
  // middle of a 191-page file moved 1,300 blocks: 52 KB of places with every
  // keystroke, now one run.
  const blocks = [];
  const at = [];
  const moved = [];
  const shift = [];
  let run = null;
  // …and blocks in a row that stand `down` lines further in their file, the
  // same otherwise (a line added above them): `[from, to, down]`.
  const lines = [];
  let lineRun = null;
  const entries = parts.entries;
  for (let i = 0; i < n; i++) {
    const now = entries[i];
    const was = i < head ? earlier.entries[i] : i >= n - tail ? earlier.entries[i - n + m] : replaced?.get(parts.order[i]);
    if (was === now) continue;
    if (!domEntriesDifferInPlaceOnly(was, now)) {
      const down = domEntryLinesMovedBy(was, now);
      if (down === null) {
        // (entries not made from one core: by what they say)
        const text = serializeDomBlock(now);
        if (was && serializeDomBlock(was) === text) continue;
        if (!onlyMoved(was, now)) {
          blocks.push(text);
          at.push(i);
          continue;
        }
      } else if (down) {
        if (lineRun && lineRun[1] === i && lineRun[2] === down) lineRun[1] = i + 1;
        else lines.push(lineRun = [i, i + 1, down]);
      }
    }
    const by = was.span && now.span ? now.span.start - was.span.start : 0;
    const places = now.index - was.index;
    const inRun = (was.span == null) === (now.span == null) && Number.isSafeInteger(places) && Number.isSafeInteger(by) &&
      (!now.span || now.span.end - was.span.end === by) && sameList(was.pages ?? [], now.pages ?? []);
    if (!inRun) {
      moved.push(`[${i},${JSON.stringify(now.index)},${JSON.stringify(now.pages)},${JSON.stringify(now.span ?? null)}]`);
      continue;
    }
    if (!by && !places) continue; // (stands where it stood)
    if (run && run[1] === i && run[2] === by && run[3] === places) run[1] = i + 1;
    else shift.push(run = [i, i + 1, by, places]);
  }
  const sources = parts.files.flatMap((file) => {
    const before = earlier.texts.get(file);
    const after = parts.texts.get(file);
    if (typeof before !== 'string' || typeof after !== 'string') {
      const text = sourceJson(parts.sourceOf.get(file));
      return earlier.sourceOf.has(file) && sourceJson(earlier.sourceOf.get(file)) === text ? [] : [text];
    }
    if (before === after) return [];
    if (NO_SOURCE_SPLICE) return [sourceJson(parts.sourceOf.get(file))];
    const [from, gone, came] = textSplice(before, after);
    // (worth it only when the change is a small part of the file)
    if (came.length * 2 + 64 >= after.length) return [sourceJson(parts.sourceOf.get(file))];
    return [`{"file":${JSON.stringify(file)},"splice":[${from},${gone},${JSON.stringify(came)}]}`];
  });
  return `{"domStamp":${parts.stamp},"delta":{"base":${base}},"cut":[${head},${tail},${JSON.stringify(named)}],` +
    `"files":${sameList(earlier.files, parts.files) ? 'null' : JSON.stringify(parts.files)},` +
    `"blocks":[${blocks.join(',')}],"at":${JSON.stringify(at)},"moved":[${moved.join(',')}],"shift":${JSON.stringify(shift)},` +
    `"lines":${JSON.stringify(lines)},"sources":[${sources.join(',')}]${parts.tail.length > 1 ? ',' : ''}${parts.tail}`;
}
/** What an edit became, for a client that asked for no more (`slim`). */
function editAnswer(report) {
  return { srcRev: report?.srcRev ?? null, rev: report?.rev ?? null, slim: true };
}
/** Whether two serializations of one block differ in nothing but its index, its pages and its offsets in the root file. */
function onlyMoved(was, now) {
  if (!was || !now || was.editRegions !== now.editRegions) return false;
  const rest = ({ index: _index, pages: _pages, span: _span, editRegions: _regions, ...other }) => JSON.stringify(other);
  return rest(was) === rest(now);
}

// ---- outer paper -------------------------------------------------------
// A host that keeps only one chapter of a long document live (the other
// chapter files arrive as empty overlays) names the paper of the document's
// last full Build: its sheets before `before + 1` and from `afterFrom` on
// are shown around the live pages, as pictures. They are not this
// document's output and nothing here typesets or verifies them.
// Names this server process in URLs whose content is fixed for its lifetime
// (the same localhost port is reused across restarts).
const BOOT_ID = `${process.pid.toString(36)}${Date.now().toString(36)}`;
let outerPaper = null; // { key, pdf, before, afterFrom, pages, dir }
const outerRenders = new Map(); // sheet -> Promise<svg path>
let outerRendering = 0;
const outerWaiters = [];
// One folder for each Build: the pictures of its sheets, the texts it read.
function paperFolder(pdf) {
  const st = statSync(pdf);
  const paper = `${fnv1a(pdf)}-${Math.round(st.mtimeMs)}-${st.size}`;
  const dir = path.join(engine.workDir, 'outer-paper', paper);
  mkdirSync(dir, { recursive: true });
  return { paper, dir };
}
// The chapters of the book that is open with the files they read, and their
// texts as the Build `pdf` read them (paper-texts.js): `file` to its text,
// null when that is not known.
let bookFiles = null;
function textsOf(pdf) {
  let dir;
  try { dir = paperFolder(pdf).dir; } catch { return async () => null; }
  const texts = path.join(dir, 'texts');
  const kept = keepPaperTexts(texts, pdf, bookFiles?.all() ?? []).then(() => dropOlderPapers(dir)).catch(() => {});
  return async (file) => { await kept; return paperText(texts, file); };
}
function setOuterPaper(spec) {
  outerRenders.clear();
  if (!spec) {
    outerPaper = null;
    return null;
  }
  const pdf = typeof spec.pdfPath === 'string' && path.isAbsolute(spec.pdfPath) ? path.resolve(spec.pdfPath) : null;
  const pages = Number(spec.pages);
  const before = Number(spec.before);
  const afterFrom = Number(spec.afterFrom);
  if (!pdf || !Number.isInteger(pages) || pages < 1 || !Number.isInteger(before) || before < 0 || before > pages ||
      !Number.isInteger(afterFrom) || afterFrom <= before || afterFrom > pages + 1) {
    throw new Error('outer paper requires {pdfPath, pages, before, afterFrom}');
  }
  const { paper, dir } = paperFolder(pdf);
  if (outerPaper?.paper !== paper) void textsOf(pdf);
  // The chapter between them is in the source from this revision on: the host
  // names the paper right after the edit that made the chapter live. That
  // batch may be waiting, or taken up and not yet counted in engine.srcRev.
  const srcRev = Math.max(engine.srcRev, (editStream?.takenAt ?? -1) + 1) + (editStream?.scheduled ? 1 : 0);
  const chapter = typeof spec.chapter === 'string' ? spec.chapter : null;
  outerPaper = { key: `${paper}-${before}-${afterFrom}`, paper, pdf, before, afterFrom, pages, dir, srcRev, chapter,
    counts: countsOf(spec, activeProject.sourceDir) };
  engine.canonical.noteWindow(chapter, srcRev, before);
  return outerPaper;
}
// The chapter's own sheets of it, for what is typed before the chapter is
// laid out (engine/early-block.js). `spec`: { pdfPath, before, afterFrom,
// chapter, counters, chapters: [{ chapter, before, afterFrom, counters }] },
// `counters` what the Build had counted where the chapter begins, [[name, value]].
const countsOf = (spec, dir) => typeof spec?.chapter === 'string' && Array.isArray(spec.counters)
  ? { file: path.resolve(dir, spec.chapter), counters: spec.counters } : null;
function openingBook(spec, stand, file, dir) {
  const from = Number(spec?.before) + 1, to = Number(spec?.afterFrom) - 1;
  if (typeof spec?.pdfPath !== 'string' || !path.isAbsolute(spec.pdfPath) || !(from >= 1 && to >= from)) return null;
  // (the reader may go to another chapter and type there before this one is open)
  const chapters = new Map((Array.isArray(spec.chapters) ? spec.chapters : [])
    .filter((c) => typeof c?.chapter === 'string' && c.chapter !== spec.chapter && c.before >= 0 && c.afterFrom > c.before + 1)
    .map((c) => [path.resolve(dir, c.chapter), { from: c.before + 1, to: c.afterFrom - 1, counts: countsOf(c, dir) }]));
  const pdf = path.resolve(spec.pdfPath);
  const files = bookFiles = new ChapterFiles({ docDir: dir, chapters: [...chapters.keys(), ...(typeof spec.chapter === 'string' ? [path.resolve(dir, spec.chapter)] : [])] });
  return { stand, chapter: typeof spec.chapter === 'string' ? path.resolve(dir, spec.chapter) : null,
    sheets: new EarlyBlocks({ engine, pdf, from, to, work: engine.workDir, file, chapters, files, counts: countsOf(spec, dir), textOf: textsOf(pdf) }) };
}
// The same for a chapter Live moves to: the paper of the last Build is named
// behind the edit that brings its text, and the viewer shows its sheets until
// the chapter's pages are there. And for the chapter the book opened with, as
// long as it is being laid out: the open is done with its first page.
let movedChapter = null;
function chapterMoved(was, paper) {
  const first = !!reopening?.book && !reopening.named && !!paper?.chapter && !!editStream && engine.layoutUnfinished &&
    path.resolve(activeProject.sourceDir, paper.chapter) === reopening.book.chapter;
  if (paper && reopening) reopening.named = true;
  if (paper && was?.key === paper.key && !first) return;
  // (that chapter's own pages have been on screen: the host has no Build's PDF in front any more)
  if (movedChapter?.drawn && reopening) reopening.over = true;
  movedChapter?.close();
  movedChapter = null;
  const stream = editStream;
  if (!first && (!paper?.chapter || !was?.chapter || was.chapter === paper.chapter || !stream)) return;
  const texts = new Map([...stream.files].map(([file, text]) => [file, text.current()]));
  const file = path.resolve(activeProject.sourceDir, paper.chapter);
  if (!bookFiles?.chapters.includes(file)) bookFiles = new ChapterFiles({ docDir: activeProject.sourceDir, chapters: [file] });
  const files = bookFiles, opening = stream.opening === reopening && reopening?.resident ? reopening : null, host = reopening;
  const typed = [];
  let handed = false;
  try {
    const made = statSync(paper.pdf).mtimeMs;
    for (const own of [file, ...files.readBy(file).keys()]) {
      const saved = readFileSync(own, 'utf8'), now = texts.get(own) ?? saved;
      // (a file not saved since the Build is the text its sheets are of; one the editor has nothing unsaved of is as it is saved)
      if (!texts.has(own) || statSync(own).mtimeMs <= made) texts.set(own, saved);
      // (typed in while the book opened with another chapter: the text it had at the open is the one to tell that from)
      const opened = opening?.typed.get(own)?.open;
      if (typeof opened === 'string') {
        texts.set(own, opened);
        handed = true;
      }
      if (now !== texts.get(own)) typed.push([own, now]);
    }
  } catch { return; }
  const asides = handed ? opening.book?.sheets.handOver(file) : null;
  // (the chapter's own text is cut here: the engine takes the edit up when its turn comes)
  const from = paper.before + 1, to = paper.afterFrom - 1, chapters = new Map([[file, { from, to, asides, counts: paper.counts }]]);
  const sheets = new EarlyBlocks({ engine, pdf: paper.pdf, from, to, work: engine.workDir, file, chapters, files, textOf: textsOf(paper.pdf) });
  const moved = movedChapter = new MovedChapter({ sheets, texts,
    publish: (made) => {
      if (movedChapter !== moved) return;
      broadcast({ kind: 'chapter-patch', key: paper.key, ...made });
      host?.show(made);
    } });
  const place = stream.reader ?? engine.reader;
  for (const [own, now] of typed) moved.typed(own, now);
  if (place) void moved.lead(place.file, place.offset).catch(() => { /* the keystroke makes its own way */ });
  if (first) {
    const laid = setInterval(() => {
      if (movedChapter === moved && !moved.closed && engine.layoutUnfinished) return;
      clearInterval(laid);
      if (movedChapter === moved) moved.settle();
    }, 200);
    laid.unref();
  } else if (!stream.scheduled && !engine.updating) moved.settle();
}
// The edit the paper was named behind changed nothing (the host went to
// another chapter and back before its turn): no revision is to come for it.
function noRevisionTaken() {
  if (!outerPaper || editStream?.scheduled || outerPaper.srcRev <= engine.srcRev) return;
  outerPaper.srcRev = engine.srcRev;
  engine.canonical.noteWindow(outerPaper.chapter, engine.srcRev, outerPaper.before);
}
async function outerPageSvg(sheet) {
  const paper = outerPaper;
  // (the chapter's own sheets too: they stand in for its pages until those exist)
  if (!paper || !Number.isInteger(sheet) || sheet < 1 || sheet > paper.pages) return null;
  // (a folder an engine before page-picture.js filled has `${sheet}.svg`, without the sizes)
  const file = path.join(paper.dir, `sheet-${sheet}.svg`);
  if (existsSync(file)) return file;
  let pending = outerRenders.get(sheet);
  if (!pending) {
    pending = (async () => {
      // a reader scrolling through a book asks for many sheets at once
      if (outerRendering >= 2) await new Promise((resolve) => outerWaiters.push(resolve));
      outerRendering++;
      try {
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, await drawPagePicture(sheet, paper.pdf, tmp, (args) => execFileP('pdftocairo', args, { timeout: 30_000 })));
        renameSync(tmp, file);
        return file;
      } finally {
        outerRendering--;
        outerWaiters.shift()?.();
        outerRenders.delete(sheet);
      }
    })();
    outerRenders.set(sheet, pending);
  }
  return pending;
}

function withEngine(fn) {
  engineBusy++;
  if (engineBusy === 1) engineBusySince = Date.now();
  const run = queue.then(async () => {
    cacheDomBeforeNext();
    const result = await fn();
    lastQueueResult = result;
    return result;
  }).catch((error) => {
    // A failed open/reboot must not strand both frames in reset-pending.
    // The reset event lets the child resnapshot the last state it can
    // honestly render; its ready gate still keeps the host's static PDF up
    // when no complete exact page exists.
    if (reopening && pendingDocumentReset?.epoch === reopening.epoch) {
      reopening.failed = true;
      reopening.close();
    }
    completeDocumentReset();
    throw error;
  });
  queue = run.catch(() => {});
  run
    .catch(() => {})
    .finally(() => {
      engineBusy--;
      if (engineBusy === 0) engineBusySince = 0;
    });
  return run;
}

// One /edit: the range against the engine's source (or a stream batch,
// which names its range when its turn comes) and the overlays with it.
async function runEdit(body, receivedAt = performance.now()) {
  const editTrace = process.env.TDOM_TRACE_HTTP ? [['start', receivedAt]] : null;
  editTrace?.push(['body', performance.now()]);
  // a stream batch names its range when its turn comes (seal)
  let { start, end, text } = body;
  if (!body.seal && (typeof start !== 'number' || typeof end !== 'number' || typeof text !== 'string')) {
    return { status: 400, json: { error: 'edit requires {start, end, text}' } };
  }
  let anchorEpoch = null;
  let resetEpoch = null;
  let anchorInputSafe = false;
  let anchorBaseSnapshot = null;
  let anchorBaseCertificate = null;
  let anchorLedger = null;
  let anchorEdit = null;
  let anchorMutation = false;
  let anchorPriorLineage = null;
  let inputUnchanged = false;
  let anchorProofPrefetch = null;
  const anchorDiagnostics = {};
  let anchorAcceptedAt = performance.now();
  let nowEpoch = Date.now();
  let domPush = '';
  // One snapshot of the engine's blocks before the edit and one after,
  // for everything in this request that reads them.
  let domBefore = null;
  let domAfter = null;
  const blocksBefore = () => (domBefore ??= engine.getDOM()).blocks;
  let anchorClientEditAt = canonicalAnchorClientEditTimestamp(
    body.clientEditAtEpochMs,
    nowEpoch
  );
  try {
    const editInQueue = async () => {
      if (body.seal) {
        const sealed = body.seal();
        if (!sealed) {
          inputUnchanged = true;
          noRevisionTaken();
          return lastReport;
        }
        ({ start, end, text } = sealed);
        Object.assign(body, sealed);
        anchorAcceptedAt = performance.now();
        nowEpoch = Date.now();
        anchorClientEditAt = canonicalAnchorClientEditTimestamp(body.clientEditAtEpochMs, nowEpoch);
      }
      // optional optimistic-concurrency guard: a client that states the
      // source revision its offsets were computed against gets a 409
      // instead of a silent mis-application when it fell behind
      // (editor integrations with retries/multiple sources of edits)
      if (typeof body.rev === 'number' && body.rev !== engine.srcRev) {
        const err = new Error('revision mismatch');
        err.status = 409;
        err.srcRev = engine.srcRev;
        throw err;
      }
      const current = engine.getSource();
      const next = current.slice(0, start) + text + current.slice(end);
      const rootChanged = next !== current;
      const childAnchorEdit = ENABLE_CANONICAL_ANCHOR && !rootChanged
        ? childAnchorEditBeforeOverlay(
            activeProject,
            body,
            current,
            rootChanged,
            anchorClientEditAt,
            anchorDiagnostics
          )
        : null;
      anchorEdit = rootChanged ? { start, end, text } : childAnchorEdit;
      editTrace?.push(['childAnchor', performance.now()]);
      if (ENABLE_CANONICAL_ANCHOR && anchorEdit) {
        const certificate = engine.canonical.generationCertificate();
        if (certificate && certificate.rev === engine.srcRev &&
            certificate.inputEpoch === engine.canonical.inputEpoch &&
            engine.canonical.sourceMatches(current, certificate.id)) {
          anchorBaseSnapshot = captureCanonicalAnchorBase({
            blocks: engine.blocks,
            domBlocks: blocksBefore(),
            edit: anchorEdit,
            certificate,
            diagnostics: anchorDiagnostics,
          });
          // The generation is the exact compile of every block right now:
          // remember each block's identity so a later edit in another
          // block can prove it still is what this generation typeset.
          if (anchorBaseSnapshot) {
            anchorLedger = anchorLedgerFor(certificate);
            anchorBaseCertificate = { id: certificate.id, rev: certificate.rev };
          }
        } else if (certificate && terminalAnchorLineage &&
            terminalAnchorLineage.baseGeneration === certificate.id &&
            terminalAnchorLineage.baseRev === certificate.rev &&
            terminalAnchorLineage.lastSrcRev === engine.srcRev &&
            terminalAnchorLineage.ledger instanceof Map) {
          // Another block joins an unbroken anchored lineage on the same
          // base: admissible only while that block is byte-for-byte what
          // the base generation typeset (source, galley and exit state),
          // so its resident witness is the base witness for its lines.
          const joinDiagnostics = {};
          const candidate = captureCanonicalAnchorBase({
            blocks: engine.blocks,
            domBlocks: blocksBefore(),
            edit: anchorEdit,
            certificate,
            diagnostics: joinDiagnostics,
          });
          const block = candidate ? engine.blocks.find((item) => item.id === candidate.blockId) : null;
          if (candidate && ledgerAdmitsBlock(terminalAnchorLineage.ledger, block)) {
            anchorBaseSnapshot = candidate;
            anchorLedger = terminalAnchorLineage.ledger;
            anchorBaseCertificate = { id: certificate.id, rev: certificate.rev };
          } else {
            anchorDiagnostics.reason = candidate ? 'ledger-mismatch' : joinDiagnostics.reason ?? 'canonical-behind';
          }
        } else {
          anchorDiagnostics.reason = 'canonical-behind';
        }
      }
      editTrace?.push(['anchorBase', performance.now()]);
      const overlayDelta = applyProjectOverlays(activeProject, body);
      editTrace?.push(['overlay', performance.now()]);
      // The autosave of this keystroke can reach the engine first, through
      // the watcher, while this request waits behind an earlier edit: an
      // overlay of the bytes the engine already read is no input change
      // (measured: a second 4 s update behind a jump in the 316-page book).
      overlayDelta.changed = overlayDelta.changed.filter((file) => {
        const bytes = activeProject.overlays.get(file);
        if (activeProject.preambleInputs?.holdsOverlay(file, bytes)) return false;
        if (!includeHoldsText(engine.includes, file, bytes)) return true;
        rebindIncludeRead(engine.includes, file,
          path.join(activeProject.overlayDir, path.relative(activeProject.docDir, file)));
        return false;
      });
      const changedInputs = [...overlayDelta.changed, ...overlayDelta.removed];
      const preambleInputs = preambleInputsFor(activeProject);
      const preambleInputChanged = changedInputs.some(file => styleInput(file) || preambleInputs.inputs.has(file));
      if (preambleInputChanged || (rootChanged && start < preambleInputs.bodyStart)) {
        preambleInputs.scan(next, preambleInputChanged);
      }
      if (!rootChanged && !changedInputs.length) {
        // Saving an overlay's bytes leaves every TeX input as it was: no
        // new source revision, anchor epoch or canonical input epoch.
        inputUnchanged = true;
        noRevisionTaken();
        return lastReport;
      }
      anchorMutation = rootChanged || changedInputs.length > 0;
      if (anchorMutation) {
        anchorEpoch = ++terminalAnchorEpoch;
        anchorPriorLineage = terminalAnchorLineage;
        terminalAnchorLineage = null;
      }
      let removalInputMatches = false;
      if (anchorEdit?.inputTransition === 'remove-overlay') {
        try { removalInputMatches = readFileSync(anchorEdit.file, 'utf8') === anchorEdit.inputText; }
        catch { removalInputMatches = false; }
      }
      const childInputMatches = Boolean(anchorEdit?.file) && (
        anchorEdit.inputTransition === 'overlay'
          ? overlayDelta.changed.length === 1 && overlayDelta.removed.length === 0 &&
            path.resolve(overlayDelta.changed[0]) === anchorEdit.file
          : anchorEdit.inputTransition === 'remove-overlay'
            ? overlayDelta.changed.length === 0 && overlayDelta.removed.length === 1 &&
              path.resolve(overlayDelta.removed[0]) === anchorEdit.file && removalInputMatches
            : false
      );
      if (anchorEdit?.inputTransition === 'remove-overlay' && !removalInputMatches) {
        anchorDiagnostics.reason = 'child-removal-effective-input-changed';
      } else if (anchorEdit?.file && !childInputMatches) {
        anchorDiagnostics.reason = 'child-input-apply-mismatch';
      }
      anchorInputSafe = Boolean(anchorEdit) && (
        rootChanged
          ? changedInputs.length === 0 && !anchorEdit.file
          : childInputMatches
      );
      // Start locating the printed expression while TeX updates the
      // block. This names an offset in the last accepted source; it
      // contains no new pixels or speculative revision.
      if (anchorInputSafe && sseClients.size && engine.canonical.generationCertificate()?.rev === engine.srcRev) {
        broadcast({ kind: 'source-edit-location', srcRev: engine.srcRev,
          file: anchorEdit.file ?? activeProject.filePath, offset: anchorEdit.start });
      }
      if (!anchorInputSafe) anchorBaseSnapshot = null;
      if (rootChanged) {
        anchorFocus = { offset: start + text.length, filePath: activeProject.filePath };
      } else if (childInputMatches) {
        anchorFocus = { offset: anchorEdit.start + anchorEdit.text.length, filePath: anchorEdit.file };
      }
      const projectInputChanges = { changed: overlayDelta.changed, removed: overlayDelta.removed };
      // Preserve the verified child-local range through refresh. An
      // overlay-only update otherwise has no edit context for resident
      // admission, even when it changes a single plain paragraph.
      const childEdit = childInputMatches ? {
        file: anchorEdit.file,
        start: anchorEdit.start,
        end: anchorEdit.end,
        replacement: anchorEdit.text,
        before: anchorEdit.before,
        after: anchorEdit.after,
      } : null;
      if (anchorBaseSnapshot) {
        anchorProofPrefetch = prefetchCanonicalAnchorProof(
          anchorBaseSnapshot,
          anchorAcceptedAt + WARM_PROOF_PREFETCH_MS
        );
      }
      ensureProjectOutputDirectories(next);
      const nextBibliography = describeExternalBibliography(
        next,
        activeProject.docDir,
        activeProject.overlayDir,
        activeProject.sourceDir
      );
      const previousBibliography = activeProject.bibliography;
      const bibliographyInputChanged = changedInputs.some((file) => /\.(?:bib|bst|bbx|cbx)$/i.test(file));
      const bibliographyChanged = bibliographyInputChanged ||
        nextBibliography?.signature !== previousBibliography?.signature ||
        nextBibliography?.kind !== previousBibliography?.kind;
      const bibliographyNeedsReboot = bibliographyChanged &&
        (nextBibliography?.kind === 'biblatex' || previousBibliography?.kind === 'biblatex');
      const deferBiblatex = bibliographyNeedsReboot &&
        nextBibliography?.kind === 'biblatex' &&
        previousBibliography?.kind === 'biblatex' &&
        existsSync(path.join(engine.workDir, 'driver.bbl'));
      if (deferBiblatex) {
        // Biber is orders of magnitude slower than a checkpoint edit.
        // Keep the last-good bibliography while the user is typing and
        // run only the latest snapshot after a short idle window.
        const report = rootChanged
          ? await engine.edit(start, end, text, engine.file, projectInputChanges)
          : await engine.refresh(projectInputChanges, childEdit);
        scheduleProjectBibliographyRefresh('unsaved biblatex input', 450);
        return report;
      }
      if (bibliographyNeedsReboot) {
        resetEpoch = beginDocumentReset('edit-bibliography-reboot');
        await engine.canonical.waitForBuildLease();
        await engine.setDocumentContext({
          docDir: activeProject.docDir,
          sourceDir: activeProject.sourceDir,
          overlayDir: activeProject.overlayDir,
          force: true,
        });
        await materializeProjectBibliography(next, activeProject);
        const report = await engine.open(next, activeProject.file, { projectSeeds: false });
        return report;
      }
      if (preambleInputChanged) {
        resetEpoch = beginDocumentReset('edit-preamble-reboot');
        await engine.canonical.waitForBuildLease();
        await engine.setDocumentContext({
          docDir: activeProject.docDir,
          sourceDir: activeProject.sourceDir,
          overlayDir: activeProject.overlayDir,
          force: true,
        });
        await materializeProjectBibliography(next, activeProject);
        const report = await engine.open(next, activeProject.file, { projectSeeds: false, firstPaper: true });
        return report;
      }
      let primaryReport;
      if (rootChanged) primaryReport = await engine.edit(start, end, text, engine.file, projectInputChanges);
      else primaryReport = await engine.refresh(projectInputChanges, childEdit);
      if (!bibliographyChanged) return primaryReport;

      // Keep disjoint project changes cheap: first update the edited
      // chapter against the last-good bibliography, then update only the
      // generated bibliography block. Walking every block between an
      // early chapter and a tail bibliography would turn one child-file
      // keystroke into O(document length) work.
      broadcast({ kind: 'update', report: primaryReport });
      await materializeProjectBibliography(next, activeProject);
      engine.invalidateProjectInputs?.([path.join(engine.workDir, 'driver.bbl')]);
      return engine.refresh({ changed: [path.join(engine.workDir, 'driver.bbl')] });
    };
    editTrace?.push(['prepared', performance.now()]);
    lastReport = await withEngine(async () => {
      editTrace?.push(['queue', performance.now()]);
      const report = await editInQueue();
      editTrace?.push(['engine', performance.now()]);
      // Still this edit's turn of the queue, its state intact: the source
      // map the viewer needs before it shows this revision goes out with
      // the update instead of being asked for afterwards.
      domPush = updateDomPush(report, domAfter = engine.getDOM());
      editTrace?.push(['dom', performance.now()]);
      return report;
    });
  } catch (err) {
    if (err?.status === 409) {
      return { status: 409, json: { error: 'revision mismatch', srcRev: err.srcRev } };
    }
    throw err;
  }
  if (reopening?.resident) reopening.close();
  if (inputUnchanged) return { status: 200, json: body.slim === true ? editAnswer(lastReport) : lastReport };
  // when this keystroke reached the server and left the engine (epoch ms)
  lastReport.timing = {
    clientEditAtEpochMs: Number.isFinite(Number(body.clientEditAtEpochMs)) ? Number(body.clientEditAtEpochMs) : null,
    receivedAtEpochMs: nowEpoch,
    engineDoneAtEpochMs: Date.now(),
    lock: engine.lastLock ?? null,
    walk: engine.lastWalkTrace ?? null,
    coldWalk: engine.coldWalkTrace?.slice(-24) ?? null,
  };
  if (Number(lastAnchorPresentation?.srcRev) !== Number(lastReport.srcRev)) {
    lastAnchorPresentation = null;
  }
  lastReport.previewFallback = dirtyWithoutPatchFallback(lastReport);
  // A budgeted keystroke (docs/10 §10.4a): the edited block keeps its
  // previous galley until the engine's deferred update. Nothing can be
  // planned yet; the context waits for that update of this revision.
  const coldEdit = (lastReport.stats?.coldPending?.length ?? 0) > 0;
  // Why the base capture refused wins over the plan's resulting no-base.
  const baseRefusal = anchorDiagnostics.reason ?? null;
  const anchorPlan = ENABLE_CANONICAL_ANCHOR && !coldEdit && anchorInputSafe && lastReport.rebooted !== true
    ? planTerminalCanonicalAnchor({
        blocks: engine.blocks,
        domBlocks: (domAfter ?? engine.getDOM()).blocks,
        report: lastReport,
        geometry: engine.getGeometry(),
        lineage: anchorPriorLineage,
        edit: anchorEdit,
        baseSnapshot: anchorBaseSnapshot,
        inputEpoch: engine.canonical.inputEpoch,
        acceptedAt: anchorAcceptedAt,
        proofStartedAt: performance.now(),
        clientEditAtEpochMs: anchorClientEditAt,
        paintContext: { fonts: engine.fonts, twinMetrics: engine.twinMetrics },
        diagnostics: anchorDiagnostics,
      })
    : null;
  if (coldEdit && ENABLE_CANONICAL_ANCHOR) {
    lastReport.canonicalAnchorRefused = 'cold-prefix';
    const coldBlockId = lastReport.dirtySourceNodes?.length === 1
      ? String(lastReport.dirtySourceNodes[0]).replace(/^src-/, '')
      : null;
    pendingColdAnchor = anchorMutation && anchorInputSafe && coldBlockId ? {
      srcRev: lastReport.srcRev,
      documentEpoch,
      anchorEpoch,
      anchorEdit,
      anchorBaseSnapshot,
      anchorLedger,
      anchorPriorLineage,
      anchorAcceptedAt,
      anchorClientEditAt,
      anchorProofPrefetch,
      anchorDiagnostics,
    } : null;
    if (anchorMutation) {
      // Keep the lineage alive for the deferred plan and for the next
      // keystroke in this block: either the base captured now or the
      // entry the continued lineage already holds for the block.
      const priorEntry = anchorPriorLineage && anchorPriorLineage.lastSrcRev === lastReport.srcRev - 1
        ? anchorLineageEntry(anchorPriorLineage, coldBlockId)
        : null;
      const pending = anchorInputSafe && coldBlockId &&
        (anchorBaseSnapshot?.blockId === coldBlockId && anchorBaseCertificate || priorEntry?.baseSnapshot)
        ? pendingAnchorLineage({
            blockId: coldBlockId,
            baseSnapshot: anchorBaseSnapshot?.blockId === coldBlockId ? anchorBaseSnapshot : null,
            baseGeneration: anchorBaseCertificate?.id ?? anchorPriorLineage.baseGeneration,
            baseRev: anchorBaseCertificate?.rev ?? anchorPriorLineage.baseRev,
            srcRev: lastReport.srcRev,
            prior: anchorPriorLineage,
            ledger: anchorLedger,
          })
        : null;
      terminalAnchorLineage = pending;
    }
  } else if (!anchorPlan && ENABLE_CANONICAL_ANCHOR && anchorMutation) {
    // Not a state the client acts on: the only record of why this edit
    // waits for the canonical build instead of a certified overlay.
    const planRefusal = anchorDiagnostics.reason;
    lastReport.canonicalAnchorRefused = !anchorEdit ? anchorDiagnostics.reason ?? 'not-plain-text'
      : !anchorInputSafe ? 'input-not-anchorable'
      : lastReport.rebooted === true ? 'rebooted'
      : planRefusal === 'no-base' && baseRefusal ? baseRefusal
      : planRefusal ?? 'unknown';
  }
  if (anchorPlan) {
    anchorPlan.public.acceptedElapsedMs = performance.now() - anchorAcceptedAt;
    // A cumulative lineage: one entry per block edited since the base
    // generation. Only an unbroken chain of anchored edits continues it.
    adoptAnchorPlanLineage(anchorPlan, anchorPriorLineage, anchorLedger);
    lastReport.canonicalAnchor = anchorPlan.public;
  } else if (!coldEdit && (anchorMutation || lastReport.dirtySourceNodes?.length)) {
    // A refused edit (a box shifted by the keystroke, a reflowing line,
    // an edit in an uncovered block, a cold walk elsewhere) leaves every
    // certified overlay as true as it was: each is a proof against the
    // same unchanged base page, and every later plan compares the block
    // against that base again (changedMixedVisualCutLines), never against
    // an intermediate keystroke. Keep the lineage at this revision so the
    // next keystroke can continue it (an undo of the refused change, or a
    // keystroke in another covered block) instead of dropping every
    // overlay to the older base page until the next canonical build. A
    // restore that rebinds the canonical (canonical-current), a reboot,
    // or a new canonical generation retires it as before.
    const refusal = lastReport.canonicalAnchorRefused;
    const prior = anchorPriorLineage;
    const survives = Boolean(prior) && anchorMutation && lastReport.rebooted !== true &&
      refusal !== 'canonical-current' && prior.lastSrcRev === lastReport.srcRev - 1 &&
      engine.canonical.info().id === prior.baseGeneration;
    terminalAnchorLineage = survives ? { ...prior, lastSrcRev: lastReport.srcRev } : null;
    if (survives) lastReport.canonicalAnchorLineageKept = [...(prior.blocks?.keys?.() ?? [prior.blockId])];
  }
  if (anchorDiagnostics.inputTransition || anchorDiagnostics.reason) {
    // Bounded provenance and structural field paths only: enough to
    // diagnose lifecycle/frame refusals without exposing source text,
    // changed values or file names in the report/SSE stream.
    lastReport.canonicalAnchorInputDiagnostic = {
      transition: anchorDiagnostics.inputTransition ?? null,
      readPathRole: anchorDiagnostics.readPathRole ?? null,
      guardReason: anchorDiagnostics.reason ?? null,
      mixedFrameDifference: anchorDiagnostics.mixedFrameDifference ?? null,
      mixedFrameDumped: anchorDiagnostics.mixedFrameDumped ?? false,
      visualCutRefusal: anchorDiagnostics.visualCutRefusal ?? null,
      acceptedSrcRev: lastReport.srcRev,
      inputEpoch: engine.canonical.inputEpoch,
    };
  }
  // one serialization for both consumers: the SSE fanout and the HTTP
  // response used to stringify the full report (all patches) twice
  // (what the server itself adds between the engine and the viewers; the
  // report on the wire was serialized before these three are set)
  lastReport.timing.plannedAtEpochMs = Date.now();
  // (to a stream that takes cuts, each page's list goes as its change from the one before: broadcastAtLists)
  const reportCut = cutAtLists({ report: lastReport });
  let reportJson = reportCut ? null : JSON.stringify(lastReport);
  if (reportJson !== null) lastReport.timing.reportBytes = reportJson.length;
  completeDocumentReset(resetEpoch);
  const eventHead = `{"kind":"update","documentEpoch":${documentEpoch}${domPush ? `,"dom":${domPush}` : ''},"report":`;
  let plainReport = null;
  if (reportCut) {
    // (the pieces are those of `{"report":…}`: its opening and closing go with the event's own)
    const pieces = reportCut.pieces.slice();
    pieces[0] = pieces[0].slice('{"report":'.length);
    pieces[pieces.length - 1] = pieces[pieces.length - 1].slice(0, -1);
    const sent = broadcastAtLists({ pieces, lists: reportCut.lists }, eventHead, '}');
    lastReport.timing.reportBytes = sent.bytes;
    plainReport = sent.plain;
  } else {
    broadcastRaw(`${eventHead}${reportJson}}`);
  }
  lastReport.timing.sentAtEpochMs = Date.now();
  if (editTrace) {
    editTrace.push(['sent', performance.now()]);
    console.log('[http-trace] /edit ' + editTrace.slice(1).map(([name, at], i) => `${name} ${(at - editTrace[i][1]).toFixed(1)}`).join(' ') +
      ` | engine phases ${JSON.stringify(Object.fromEntries(Object.entries(lastReport.stats ?? {}).filter(([k]) => /Us$/.test(k)).map(([k, v]) => [k.slice(0, -2), Math.round(v / 100) / 10])))}`);
  }
  // A client that only wants to know which revision its edit became (a
  // host whose viewers follow the event stream) asks for that alone:
  // the report is every page the edit moved, 60 KB for a keystroke and
  // megabytes for one that reflows a chapter, parsed for one number.
  return {
    status: 200,
    text: body.slim === true ? JSON.stringify(editAnswer(lastReport)) : reportJson ?? plainReport(),
    after: anchorPlan
      ? () => void resolveTerminalCanonicalAnchor(anchorPlan, documentEpoch, anchorEpoch, anchorProofPrefetch)
      : null,
  };
}

// ---- edit stream (docs/13 §13.4) -------------------------------------
// A host sends each keystroke as ranges of its editor's change event, and is
// answered as soon as the ranges are accepted, not when they are typeset.
// Everything accepted while the engine is busy waits as one batch, which
// the engine takes up whole when its turn comes: a burst of keys is one
// update of the latest text, and no key waits for the update before it.
// The stream begins at /open with the text it opened; anything else that
// replaces the source (another /open, an /edit outside the stream) ends it,
// and the host's next request learns so (409) and opens again.

/** One accepted text: the text the engine last took, plus the one span changed since. */
class StreamText {
  constructor(text) {
    this.text = text;
    this.length = text.length;
    // { start, end, window }: text[start, end) is now `window`
    this.pending = null;
    this.added = false;
  }

  apply(start, end, text) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || typeof text !== 'string' ||
        start < 0 || end < start || end > this.length) return false;
    const p = this.pending;
    if (!p) {
      this.pending = { start, end, window: text };
    } else {
      // Widen the span to cover the new range (outside it, the accepted
      // text is the engine's text shifted by the span's change in length),
      // then edit the span itself: no step reads past the span.
      const windowEnd = p.start + p.window.length;
      let { start: from, end: baseEnd, window } = p;
      if (start < from) {
        window = this.text.slice(start, from) + window;
        from = start;
      }
      if (end > windowEnd) {
        window += this.text.slice(baseEnd, baseEnd + end - windowEnd);
        baseEnd += end - windowEnd;
      }
      window = window.slice(0, start - from) + text + window.slice(end - from);
      this.pending = { start: from, end: baseEnd, window };
    }
    this.length += text.length - (end - start);
    return true;
  }

  current() {
    const p = this.pending;
    return p ? this.text.slice(0, p.start) + p.window + this.text.slice(p.end) : this.text;
  }

  /** The whole text, as the range that differs from the accepted one. */
  replace(full) {
    if (typeof full !== 'string') return false;
    const current = this.current();
    let start = 0;
    const shorter = Math.min(current.length, full.length);
    while (start < shorter && current.charCodeAt(start) === full.charCodeAt(start)) start++;
    let end = current.length;
    let fullEnd = full.length;
    while (end > start && fullEnd > start && current.charCodeAt(end - 1) === full.charCodeAt(fullEnd - 1)) {
      end--;
      fullEnd--;
    }
    if (start === end && start === fullEnd) return true;
    return this.apply(start, end, full.slice(start, fullEnd));
  }

  /** The change since the engine last took this text ({start, end, text}), or null. */
  take() {
    const p = this.pending;
    this.pending = null;
    if (!p || this.text.slice(p.start, p.end) === p.window) return null;
    this.text = this.text.slice(0, p.start) + p.window + this.text.slice(p.end);
    return { start: p.start, end: p.end, text: p.window };
  }
}

let editStream = null;
let editStreamCount = 0;

// Where the reader is in a document the host opens, or in the chapter it
// moves Live to (engine reader-first.js). The host goes on naming it while
// that takes (/reader): the caret moves, and the first keys are typed.
let openingReader = null;
function readerPlace(place) {
  return typeof place?.filePath === 'string' && Number(place.offset) >= 0
    ? { file: path.resolve(place.filePath), offset: Number(place.offset) } : null;
}
function moveReader(place) {
  // (a chapter that was left stays left: what moves now is in the next one)
  const to = (was) => (was.gone ? was : place);
  if (openingReader) openingReader = to(openingReader);
  if (editStream?.reader) editStream.reader = to(editStream.reader);
  if (engine.reader) engine.noteReader(to(engine.reader));
}
// Another chapter came to the front while this one is being laid out: the
// walk stops at the next block, and the text that is on its way is next.
function leaveChapter() {
  if (openingReader) openingReader = { ...openingReader, gone: true };
  if (engine.reader) engine.noteReader({ ...engine.reader, gone: true });
}

function openEditStream(source, overlays) {
  const stream = {
    id: `${process.pid}-${++editStreamCount}`,
    seq: 0,
    root: new StreamText(source),
    files: new Map([...overlays].map(([file, text]) => [file, new StreamText(text)])),
    touched: new Set(),
    removed: new Set(),
    // after a rejected request, nothing but a resync applies
    broken: false,
    scheduled: false,
    clientEditAtEpochMs: null,
    reader: null,
  };
  if (reopening?.resident) stream.opening = reopening;
  editStream = stream;
  return stream.id;
}

// One request's ranges, applied to copies first: a request is accepted whole or not at all.
function applyStreamEdits(stream, body) {
  const rootPath = activeProject.filePath;
  const edits = Array.isArray(body.edits) ? body.edits : [];
  const root = new StreamText(stream.root.text);
  root.length = stream.root.length;
  root.pending = stream.root.pending;
  const files = new Map(stream.files);
  const copied = new Set();
  const touched = new Set(stream.touched);
  const removed = new Set(stream.removed);
  const own = (file) => {
    if (copied.has(file)) return files.get(file);
    const was = files.get(file);
    const copy = new StreamText(was.text);
    copy.length = was.length;
    copy.pending = was.pending;
    copy.added = was.added;
    files.set(file, copy);
    copied.add(file);
    return copy;
  };
  for (const edit of edits) {
    const file = typeof edit?.file === 'string' && edit.file ? path.resolve(edit.file) : rootPath;
    if (file === rootPath) {
      if (edit.remove === true) return 'invalid';
      const ok = typeof edit.full === 'string' ? root.replace(edit.full) : root.apply(edit.start, edit.end, edit.text);
      if (!ok) return 'invalid';
      continue;
    }
    if (!activeProject.overlayDir || !isPathInside(activeProject.docDir, file)) return 'invalid';
    if (edit.remove === true) {
      if (files.delete(file)) {
        touched.delete(file);
        removed.add(file);
      }
      continue;
    }
    if (typeof edit.full === 'string') {
      if (files.has(file)) {
        if (!own(file).replace(edit.full)) return 'invalid';
      } else {
        const text = new StreamText(edit.full);
        text.added = true;
        files.set(file, text);
        copied.add(file);
        removed.delete(file);
      }
      touched.add(file);
      continue;
    }
    // a range in a file this stream has no text for: the host has to send it whole first
    if (!files.has(file)) return 'unsynced';
    if (!own(file).apply(edit.start, edit.end, edit.text)) return 'invalid';
    touched.add(file);
  }
  if (body.replaceOverlays === true) {
    const listed = new Set(edits.map((edit) => typeof edit?.file === 'string' && edit.file ? path.resolve(edit.file) : rootPath));
    for (const file of [...files.keys()]) {
      if (listed.has(file)) continue;
      files.delete(file);
      touched.delete(file);
      removed.add(file);
    }
  }
  stream.root = root;
  stream.files = files;
  stream.touched = touched;
  stream.removed = removed;
  return null;
}

// What the engine takes up when the batch's turn comes, or null when the
// stream has ended or nothing changed.
function sealStreamBatch(stream) {
  stream.scheduled = false;
  if (editStream !== stream) return null;
  const root = stream.root.take();
  if (stream.opening) stream.opening.seal(stream.openingSeq ?? stream.seq);
  const overlays = [];
  for (const file of stream.touched) {
    const text = stream.files.get(file);
    if (!text) continue;
    const changed = text.take();
    if (changed || text.added) overlays.push({ filePath: file, text: text.text });
    text.added = false;
  }
  const removeOverlays = [...stream.removed];
  stream.touched.clear();
  stream.removed.clear();
  if (!root && !overlays.length && !removeOverlays.length) return null;
  stream.takenAt = engine.srcRev;
  engine.reader = null;
  engine.noteReader(stream.reader);
  stream.reader = null;
  return {
    start: root?.start ?? 0,
    end: root?.end ?? 0,
    text: root?.text ?? '',
    ...(overlays.length ? { overlays } : {}),
    ...(removeOverlays.length ? { removeOverlays } : {}),
    clientEditAtEpochMs: stream.clientEditAtEpochMs,
  };
}

function scheduleStreamBatch(stream) {
  if (stream.scheduled) return;
  stream.scheduled = true;
  runEdit({ slim: true, seal: () => sealStreamBatch(stream) }).then((out) => {
    if (out.status !== 200) throw new Error(out.json?.error || `edit answered ${out.status}`);
    if (!stream.scheduled && !(outerPaper?.srcRev > engine.srcRev)) movedChapter?.settle();
  }).catch((error) => {
    // The engine's source is no longer known to match the accepted text.
    console.warn('[tdom] edit stream batch failed:', error?.message || error);
    if (editStream === stream) {
      editStream = null;
      if (stream.opening) {
        stream.opening.failed = true;
        stream.opening.abort();
      }
    }
  });
}

function acceptStreamEdit(body, res) {
  const stream = editStream;
  if (!stream || body.stream !== stream.id || body.seq !== stream.seq + 1) {
    if (stream && body.stream === stream.id) stream.broken = true;
    return json(res, { error: 'stale edit stream', reason: 'stale', stream: stream?.id ?? null }, 409);
  }
  stream.seq = body.seq;
  if (stream.broken && body.resync !== true) {
    return json(res, { error: 'edit stream needs a resync', reason: 'resync' }, 409);
  }
  const refused = applyStreamEdits(stream, body);
  if (refused) {
    stream.broken = true;
    return json(res, { error: `edit refused (${refused})`, reason: 'resync' }, 409);
  }
  stream.broken = false;
  if (stream.opening) {
    if (!stream.opening.resident) delete stream.opening;
    else if (body.opening?.stream === stream.opening.stream && Number.isSafeInteger(body.opening.seq)) {
      stream.openingSeq = body.opening.seq;
    } else if (body.resync) stream.openingSeq = stream.opening.through;
  }
  if (Number.isFinite(Number(body.clientEditAtEpochMs))) stream.clientEditAtEpochMs = Number(body.clientEditAtEpochMs);
  if (body.reader) stream.reader = readerPlace(body.reader);
  else if (body.resync !== true) {
    // (typed while the chapter it is in is still being laid out)
    const typed = body.edits?.findLast?.((edit) => Number.isFinite(edit?.start));
    if (typed) moveReader({ file: path.resolve(typed.file ?? activeProject.filePath), offset: typed.start });
  }
  const pending = stream.root.pending || stream.touched.size || stream.removed.size;
  // (the texts of another chapter: the walk of the one it replaces is nobody's)
  if (pending && body.reader && stream.reader && engine.reader && stream.reader.file !== engine.reader.file) leaveChapter();
  // What the host held back while this stream's open took over the last
  // Build has waited through that open already (canonical.openingCatchup).
  // The first request typed after the open ends the run of held ones.
  if (stream.openedOnBuild != null) {
    if (body.heldForOpen !== true) stream.openedOnBuild = null;
    else if (pending) engine.canonical.grantOpeningCatchup(stream.openedOnBuild);
  }
  if (movedChapter && body.resync !== true) {
    for (const file of new Set((body.edits ?? []).map((edit) => (edit?.file ? path.resolve(edit.file) : null)))) {
      const text = file && stream.files.get(file);
      if (text) movedChapter.typed(file, text.current());
    }
  }
  if (pending) scheduleStreamBatch(stream);
  else if (stream.opening?.resident && !stream.scheduled) {
    // Even an empty edit can be the last mirrored edit. Queue its
    // acknowledgement behind the previous edit, without a TeX call.
    const opening = stream.opening, seq = stream.openingSeq ?? stream.seq;
    void withEngine(async () => {
      if (stream !== editStream) return;
      opening.seal(seq);
      opening.close();
    }).catch(() => opening.abort());
  }
  // the first source revision that can hold this request's text: a lower
  // bound (a batch that changes nothing takes no revision)
  return json(res, { ok: true, seq: stream.seq, minSrcRev: engine.srcRev + (stream.scheduled ? 1 : 0) });
}

const bibliographyWatchers = new Map();
let bibliographyRefreshTimer = null;

function closeBibliographyWatchers() {
  clearTimeout(bibliographyRefreshTimer);
  bibliographyRefreshTimer = null;
  for (const watcher of bibliographyWatchers.values()) {
    try { watcher.close(); } catch { /* already closed */ }
  }
  bibliographyWatchers.clear();
}

function watchProjectBibliography(descriptor) {
  const files = new Set(descriptor?.watchFiles ?? []);
  for (const [file, handle] of bibliographyWatchers) {
    if (!files.has(file)) { handle.close(); bibliographyWatchers.delete(file); }
  }
  for (const file of files) {
    try { watchInclude(file, bibliographyWatchers, scheduleProjectBibliographyRefresh); } catch { /* best effort */ }
  }
}

function scheduleProjectBibliographyRefresh(changedFile, delay = 450) {
  clearTimeout(bibliographyRefreshTimer);
  bibliographyRefreshTimer = setTimeout(() => refreshProjectBibliography(changedFile), delay);
}

async function materializeProjectBibliography(source, context) {
  const descriptor = describeExternalBibliography(source, context.docDir, context.overlayDir, context.sourceDir);
  context.bibliography = descriptor;
  watchProjectBibliography(descriptor);
  try {
    const result = await prepareExternalBibliography({
      source,
      descriptor,
      docDir: context.docDir,
      documentFile: context.file,
      workDir: engine.workDir,
      canonicalWorkDir: engine.canonical.workDir,
      overlayDir: context.overlayDir,
    });
    context.bibliographyError = result.warning || null;
  } catch (error) {
    // A broken bibliography does not prevent LaTeX from typesetting the
    // manuscript. Keep watching its inputs before publishing the first page.
    context.bibliographyError = String(error?.message || error);
  }
  return descriptor;
}

function buildLeaseBinding(projectRoot, mainFile) {
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) ||
      typeof mainFile !== 'string' || !mainFile) return null;
  const root = path.resolve(projectRoot);
  const file = path.isAbsolute(mainFile) ? path.resolve(mainFile) : path.resolve(root, mainFile);
  if (!isPathInside(root, file)) return null;
  const bound = root === path.resolve(activeProject.docDir) && file === path.resolve(activeProject.filePath);
  return { root, file, bound };
}

// An overlay is rewritten on every keystroke while a canonical compile, the
// ShippingChain or an isolated rescue may be reading it. An in-place write
// lets such a reader splice the old head onto the new tail ("String contains
// an invalid utf-8 sequence" in the middle of an unedited line). A rename
// swaps the whole file: an open reader keeps the bytes it started with.
function writeOverlayFile(target, text) {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function applyProjectOverlays(context, { overlays = [], removeOverlays = [] } = {}, replace = false) {
  if (!context.overlayDir) return { changed: [], removed: [], saved: [] };
  context.savedOverlays ??= new Map();
  if (replace) {
    rmSync(context.overlayDir, { recursive: true, force: true });
    context.overlays.clear();
    context.savedOverlays.clear();
  }
  mkdirSync(context.overlayDir, { recursive: true });
  const changed = [];
  const removed = [];
  const saved = [];
  let totalBytes = 0;
  for (const item of Array.isArray(overlays) ? overlays : []) {
    const filePath = typeof item?.filePath === 'string' ? path.resolve(item.filePath) : null;
    const text = typeof item?.text === 'string' ? item.text : null;
    if (!filePath || text === null || !isPathInside(context.docDir, filePath)) continue;
    const bytes = Buffer.byteLength(text);
    totalBytes += bytes;
    if (bytes > 8 * 1024 * 1024 || totalBytes > 32 * 1024 * 1024) {
      throw new Error('project overlay exceeds the live-preview text limit');
    }
    if (context.overlays.get(filePath) === text) continue;
    const savedText = context.savedOverlays.get(filePath);
    context.savedOverlays.delete(filePath);
    if (savedText === text) {
      // The file is dirty again with the bytes its saved overlay already
      // holds; the effective input has not changed.
      context.overlays.set(filePath, text);
      continue;
    }
    const rel = path.relative(context.docDir, filePath);
    const target = path.join(context.overlayDir, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeOverlayFile(target, text);
    context.overlays.set(filePath, text);
    changed.push(filePath);
  }
  for (const raw of Array.isArray(removeOverlays) ? removeOverlays : []) {
    const filePath = typeof raw === 'string' ? path.resolve(raw) : null;
    if (!filePath || !isPathInside(context.docDir, filePath) || !context.overlays.has(filePath)) continue;
    const text = context.overlays.get(filePath);
    context.overlays.delete(filePath);
    let diskText = null;
    try { diskText = readFileSync(filePath, 'utf8'); } catch { /* deleted on disk */ }
    if (diskText === text) {
      // The host saved exactly the overlay bytes. Keep the overlay file as the
      // physical input so resident reads, canonical SyncTeX paths and content
      // signatures stay on one path; the effective input is unchanged. A later
      // disk change with other bytes retires it (onExternalChange).
      context.savedOverlays.set(filePath, text);
      watchInclude(filePath, engine.watchers, (changedInput) => engine.onExternalChange?.(changedInput));
      saved.push(filePath);
      continue;
    }
    const target = path.join(context.overlayDir, path.relative(context.docDir, filePath));
    rmSync(target, { force: true });
    removed.push(filePath);
  }
  return { changed, removed, saved };
}

// A disk write is a TeX input change only when no overlay shadows that file.
// A saved overlay stays the input while the disk holds its bytes.
function diskChangeShadowedByOverlay(context, file) {
  if (!file || !context?.overlayDir) return false;
  if (context.overlays.has(file)) return true;
  const saved = context.savedOverlays?.get(file);
  if (saved === undefined) return false;
  try { return readFileSync(file, 'utf8') === saved; } catch { return false; }
}

// Make the disk file the input again after it diverged from its saved overlay.
function retireSavedOverlay(context, file) {
  if (!file || !context?.savedOverlays?.has(file)) return false;
  context.savedOverlays.delete(file);
  rmSync(path.join(context.overlayDir, path.relative(context.docDir, file)), { force: true });
  return true;
}

function isRealPathInside(root, candidate) {
  try { return isPathInside(realpathSync(root), realpathSync(candidate)); } catch { return false; }
}

function ownAutosaveOfEdit(readPath, file, diskBytes, requestedText, clientEditAtEpochMs) {
  let diskMtimeMs;
  try { diskMtimeMs = statSync(file).mtimeMs; } catch { return false; }
  return isOwnAutosavePlainInput({
    readPathIsLogical: readPath === file,
    diskText: diskBytes,
    requestedText,
    diskMtimeMs,
    clientEditAtEpochMs,
  });
}

function childAnchorEditBeforeOverlay(
  context,
  body,
  source,
  rootChanged,
  clientEditAtEpochMs,
  diagnostics = null
) {
  const reject = (reason) => {
    if (diagnostics) diagnostics.reason = reason;
    return null;
  };
  const classified = classifyChildInputMutation({
    rootChanged,
    overlays: body?.overlays,
    removeOverlays: body?.removeOverlays,
  });
  if (!classified.mutation) return reject(classified.reason);
  const mutation = classified.mutation;
  if (diagnostics) diagnostics.inputTransition = mutation.kind;
  const file = path.resolve(mutation.filePath);
  if (!isPathInside(context.docDir, file) || file === path.resolve(context.filePath) ||
      path.extname(file).toLowerCase() !== '.tex') return reject('child-input-path');
  const readProof = singleLiteralChildReadProof({
    source,
    sourceFile: context.filePath,
    targetFile: file,
    trace: engine.shippingIncludeTrace,
    includes: engine.includes,
    inputEpoch: engine.canonical.inputEpoch,
  });
  if (!readProof || readProof.source !== source ||
      readProof.inputEpoch !== engine.canonical.inputEpoch) return reject('child-read-proof');
  const prior = engine.includes.get(file);
  const readPath = typeof prior?.readPath === 'string' ? path.resolve(prior.readPath) : null;
  if (!readPath || typeof prior?.text !== 'string') return reject('child-prior-input');
  const logicalRelative = path.relative(context.docDir, file);
  const expectedOverlay = context.overlayDir
    ? path.resolve(context.overlayDir, logicalRelative)
    : null;
  if (diagnostics) {
    diagnostics.readPathRole = readPath === file
      ? 'logical'
      : readPath === expectedOverlay ? 'overlay' : 'other';
  }
  if (!isRealPathInside(context.docDir, file)) return reject('child-input-realpath');
  const safeReadPath = readPath === file
    ? true
    : Boolean(expectedOverlay && readPath === expectedOverlay &&
      isRealPathInside(context.overlayDir, readPath));
  if (!safeReadPath || !existsSync(readPath)) return reject('child-read-path');
  let diskBytes;
  try { diskBytes = readFileSync(readPath, 'utf8'); } catch { return reject('child-prior-unreadable'); }
  if (mutation.kind === 'remove-overlay') {
    // The app serializes only dirty buffers. If autosave wins the 80ms push
    // race, the new child bytes are on disk and the request removes the old
    // overlay instead of carrying a replacement overlay. Freeze the exact
    // previous overlay/read witness before applyProjectOverlays removes it.
    if (!expectedOverlay || readPath !== expectedOverlay) {
      return reject('child-removal-read-path');
    }
    let nextDiskText;
    let beforeStat;
    let afterStat;
    try {
      beforeStat = statSync(file);
      nextDiskText = readFileSync(file, 'utf8');
      afterStat = statSync(file);
    } catch {
      return reject('child-removal-disk-unreadable');
    }
    if (beforeStat.dev !== afterStat.dev || beforeStat.ino !== afterStat.ino ||
        beforeStat.size !== afterStat.size || beforeStat.mtimeMs !== afterStat.mtimeMs) {
      return reject('child-removal-disk-raced');
    }
    const checked = removedOverlayPlainTextDelta({
      priorText: prior.text,
      activeOverlayText: context.overlays.get(file),
      priorReadText: diskBytes,
      diskText: nextDiskText,
      diskMtimeMs: afterStat.mtimeMs,
      clientEditAtEpochMs,
    });
    if (!checked.delta) return reject(checked.reason);
    return {
      ...checked.delta,
      file,
      before: prior.text,
      after: nextDiskText,
      canonicalInputPath: readPath,
      inputTransition: 'remove-overlay',
      inputText: nextDiskText,
    };
  }
  // Autosave may write this edit's own bytes before the edit reaches the
  // engine; the write must postdate the keystroke. Any other bytes are an
  // unobserved change to the witnessed input.
  if (diskBytes !== prior.text && !ownAutosaveOfEdit(
    readPath,
    file,
    diskBytes,
    mutation.text,
    clientEditAtEpochMs
  )) {
    return reject('child-unobserved-input');
  }
  const delta = singlePlainTextDelta(prior.text, mutation.text);
  return delta
    ? { ...delta, file, before: prior.text, after: mutation.text,
        canonicalInputPath: readPath, inputTransition: 'overlay' }
    : reject('child-not-plain-text');
}

function ensureProjectOutputDirectories(source) {
  // \include{sections/foo} writes sections/foo.aux relative to the TeX
  // output directory. Both the resident driver and sandboxed canonical
  // compiler need that directory even though the source file itself is read
  // from docDir through TEXINPUTS.
  const roots = [engine.workDir, engine.canonical.workDir];
  for (const match of String(source || '').matchAll(/^[^%\n]*\\include\s*\{([^}]+)\}/gm)) {
    const relDir = path.dirname(match[1].trim().replace(/\\/g, '/'));
    if (!relDir || relDir === '.') continue;
    for (const root of roots) {
      const target = path.resolve(root, relDir);
      if (target === root || !target.startsWith(root + path.sep)) continue;
      mkdirSync(target, { recursive: true });
    }
  }
}

function refreshProjectBibliography(changedFile) {
  bibliographyRefreshTimer = null;
  withEngine(async () => {
    const source = engine.getSource();
    const descriptor = describeExternalBibliography(
      source,
      activeProject.docDir,
      activeProject.overlayDir,
      activeProject.sourceDir
    );
    if (descriptor?.kind === 'biblatex') {
      const resetEpoch = beginDocumentReset('bibliography-refresh');
      await engine.setDocumentContext({
        docDir: activeProject.docDir,
        sourceDir: activeProject.sourceDir,
        overlayDir: activeProject.overlayDir,
        force: true,
      });
      ensureProjectOutputDirectories(source);
      await materializeProjectBibliography(source, activeProject);
      await engine.canonical.waitForBuildLease();
      lastReport = await engine.open(source, activeProject.file, { projectSeeds: false });
      completeDocumentReset(resetEpoch);
    } else {
      await materializeProjectBibliography(source, activeProject);
      engine.invalidateProjectInputs?.([path.join(engine.workDir, 'driver.bbl')]);
      lastReport = await engine.refresh({ changed: [path.join(engine.workDir, 'driver.bbl')] });
    }
    completeDocumentReset();
    broadcast({ kind: 'update', report: lastReport });
  }).catch((error) => {
    console.warn(`[tdom] bibliography refresh failed (${changedFile}):`, error?.message || error);
  });
}

const sseClients = new Set();
// (what a viewer past the mark was owed when it was last looked at: event-backlog.js)
const sseBehind = new WeakMap();
function writeEvent(res, jsonStr) {
  try {
    // Looked at before the event is written, so it counts what the client
    // has left untaken, not the event in hand: one event larger than the
    // mark (a reboot's pages of a long document) is no sign of a client
    // that is not reading.
    const state = eventBacklog(sseBehind.get(res) ?? null, {
      waiting: res.writableLength,
      written: res.socket?.bytesWritten ?? 0,
      now: performance.now(),
    });
    if (state.cut) {
      sseClients.delete(res);
      res.destroy();
      return;
    }
    if (state.behind) sseBehind.set(res, state.behind);
    else sseBehind.delete(res);
    res.write(`data: ${jsonStr}\n\n`);
  } catch {
    sseClients.delete(res);
  }
}
function broadcastRaw(jsonStr) {
  for (const res of sseClients) writeEvent(res, jsonStr);
}

// ---- display lists on the event stream -----------------------------------
// An update carries the display list of every page it touched: all the
// commands of the page, of which a keystroke changes a line or two. On a
// dense page that is 200 KB serialized, written, read and parsed with every
// key, and a node built in the viewer for each of its 2,000 commands.
//
// A command is never changed once its list is built (display-list.js keeps
// the commands of an unchanged line from one build to the next), so its JSON
// is kept with it. And a stream that asked for it (`/events?lists=cut`) is
// sent, for a page it was sent before, only the commands between the ones
// that are the same at the start and at the end: `{n, base, of, head, tail,
// mid}` in place of the list, where `base` numbers the list that stream was
// last sent for the page and `n` this one. The first list of a page on a
// stream travels whole (`{n, all}`). Everything is relative to what went
// out on that same stream, in order: there is nothing a viewer could hold
// that the server does not know of. Any other client gets plain lists.
// TDOM_LISTS_WHOLE=1: plain lists for every client, as before.
const LISTS_WHOLE = !!process.env.TDOM_LISTS_WHOLE;
const commandJson = new WeakMap(); // a command -> its JSON
function jsonOfCommand(command) {
  if (command === null || typeof command !== 'object') return JSON.stringify(command) ?? 'null';
  let text = commandJson.get(command);
  if (text === undefined) commandJson.set(command, text = JSON.stringify(command));
  return text;
}
const listNumbers = new WeakMap(); // a list of commands -> the number it travels under
let listCount = 0;
function numberOfList(commands) {
  let n = listNumbers.get(commands);
  if (n === undefined) listNumbers.set(commands, n = ++listCount);
  return n;
}
const listStreams = new WeakMap(); // an event stream that asked for cuts -> Map(page -> the commands last sent on it)
const LIST_SLOT = `\u0001tdom-list-${Math.random().toString(36).slice(2)}-`;
const wholeListJson = (commands) => `[${commands.map(jsonOfCommand).join(',')}]`;
/**
 * The longest run of commands two lists share inside windows [i0, i1) of
 * `old` and [j0, j1) of `now`: { i, j, len }, or null. Each command is
 * looked for at a few places of `old` (a rule repeated down a page is the
 * same command many times).
 */
function sharedRun(old, now, i0, i1, j0, j1) {
  const at = new Map();
  for (let i = i0; i < i1; i++) {
    const key = jsonOfCommand(old[i]);
    const places = at.get(key);
    if (!places) at.set(key, [i]);
    else if (places.length < 4) places.push(i);
  }
  let best = null;
  let previous = new Map();
  for (let j = j0; j < j1; j++) {
    const runs = new Map();
    for (const i of at.get(jsonOfCommand(now[j])) ?? []) {
      const len = (previous.get(i - 1) ?? 0) + 1;
      runs.set(i, len);
      if (!best || len > best.len) best = { i: i - len + 1, j: j - len + 1, len };
    }
    previous = runs;
  }
  return best;
}
/** What stands in place of a page's list on a stream that takes cuts; remembers the list as sent. */
function streamListJson(sent, displayList) {
  const now = displayList.commands;
  const n = numberOfList(now);
  const old = sent.get(displayList.page);
  sent.set(displayList.page, now);
  if (old) {
    const same = (a, b) => a === b || jsonOfCommand(a) === jsonOfCommand(b);
    const most = Math.min(old.length, now.length);
    let head = 0;
    while (head < most && same(old[head], now[head])) head++;
    let tail = 0;
    while (tail < most - head && same(old[old.length - 1 - tail], now[now.length - 1 - tail])) tail++;
    // (worth it when most of the page stays)
    if ((now.length - head - tail) * 2 <= now.length) {
      const mid = [];
      for (let i = head; i < now.length - tail; i++) mid.push(jsonOfCommand(now[i]));
      return `{"n":${n},"base":${numberOfList(old)},"of":${old.length},"head":${head},"tail":${tail},"mid":[${mid.join(',')}]}`;
    }
    // Two places changed, the page between them kept: the first keystroke
    // after an opening re-sets its lines and puts the folio the opening
    // held back at the end of the list (tex64-internal #140: the list went
    // whole). `ops`: a count of commands kept from the list before, a
    // negative count of them dropped, an array of commands put in, in order.
    const run = sharedRun(old, now, head, old.length - tail, head, now.length - tail);
    if (run && (now.length - head - tail - run.len) * 2 <= now.length) {
      const ops = [];
      const keep = (count) => { if (count > 0) ops.push(String(count)); };
      const drop = (count) => { if (count > 0) ops.push(String(-count)); };
      const put = (from, to) => {
        if (to <= from) return;
        const cmds = [];
        for (let k = from; k < to; k++) cmds.push(jsonOfCommand(now[k]));
        ops.push(`[${cmds.join(',')}]`);
      };
      keep(head);
      drop(run.i - head);
      put(head, run.j);
      keep(run.len);
      drop(old.length - tail - run.i - run.len);
      put(run.j + run.len, now.length - tail);
      keep(tail);
      return `{"n":${n},"base":${numberOfList(old)},"of":${old.length},"ops":[${ops.join(',')}]}`;
    }
  }
  return `{"n":${n},"all":${wholeListJson(now)}}`;
}
/**
 * A payload's JSON cut at its display lists: the text around them and the
 * lists, or null when it carries none (or nobody listening takes cuts).
 */
function cutAtLists(payload) {
  if (LISTS_WHOLE) return null;
  let taken = false;
  for (const res of sseClients) if (listStreams.has(res)) { taken = true; break; }
  if (!taken) return null;
  const lists = [];
  const slots = [];
  // (a list's outlines, display-list.js: a stream is sent each outline once)
  const stub = (patches) => patches.map((patch) => {
    const displayList = patch?.type === 'replace-page' ? patch.displayList : null;
    if (!displayList || !Array.isArray(displayList.commands) || !Number.isSafeInteger(displayList.page)) return patch;
    lists.push(displayList);
    const i = lists.length - 1;
    slots.push(`${LIST_SLOT}${i}`);
    const outlines = displayList.outlines ? `${LIST_SLOT}o${i}` : undefined;
    if (outlines) slots.push(outlines);
    return { ...patch, displayList: { ...displayList, commands: `${LIST_SLOT}${i}`, ...(outlines ? { outlines } : {}) } };
  });
  let light = null;
  if (Array.isArray(payload?.patches)) light = { ...payload, patches: stub(payload.patches) };
  else if (Array.isArray(payload?.report?.patches)) light = { ...payload, report: { ...payload.report, patches: stub(payload.report.patches) } };
  if (!light || !lists.length) return null;
  const json = JSON.stringify(light);
  const pieces = [];
  let from = 0;
  for (const name of slots) {
    const slot = JSON.stringify(name);
    const at = json.indexOf(slot, from);
    if (at < 0) return null;
    pieces.push(json.slice(from, at));
    from = at + slot.length;
  }
  pieces.push(json.slice(from));
  return { pieces, lists };
}
// The values for a cut's slots: each list, and its outlines when it has them.
function listSlotValues(lists, listJson, outlinesJson) {
  const values = [];
  for (const displayList of lists) {
    values.push(listJson(displayList));
    if (displayList.outlines) values.push(outlinesJson(displayList));
  }
  return values;
}
// A stream that takes cuts keeps the outlines it was sent (web/app.js
// rememberOutlines): a list names those, and carries the ones it has not.
const outlinesSent = new WeakMap(); // the stream's Map of lists -> Set of outline ids sent on it
function streamOutlinesJson(sent, displayList) {
  let had = outlinesSent.get(sent);
  if (!had) outlinesSent.set(sent, had = new Set());
  const fresh = {};
  for (const [id, d] of Object.entries(displayList.outlines)) {
    if (had.has(id)) continue;
    had.add(id);
    fresh[id] = d;
  }
  return JSON.stringify(fresh);
}
const joinAtLists = (pieces, values) => {
  let text = pieces[0];
  for (let i = 0; i < values.length; i++) text += values[i] + pieces[i + 1];
  return text;
};
/** Sends an event cut by cutAtLists: to each stream its own form of the lists. Returns the event with plain lists (made only if asked for). */
function broadcastAtLists({ pieces, lists }, before = '', after = '') {
  let whole = null;
  const plain = () => (whole ??= joinAtLists(pieces, listSlotValues(lists,
    (displayList) => wholeListJson(displayList.commands), (displayList) => JSON.stringify(displayList.outlines))));
  let bytes = 0;
  for (const res of sseClients) {
    const sent = listStreams.get(res);
    const json = sent ? joinAtLists(pieces, listSlotValues(lists,
      (displayList) => streamListJson(sent, displayList), (displayList) => streamOutlinesJson(sent, displayList))) : plain();
    bytes ||= json.length;
    writeEvent(res, before || after ? `${before}${json}${after}` : json);
  }
  return { plain, bytes };
}
function broadcast(payload) {
  // (the paper kept for the next session follows what the viewers are told)
  if (payload.kind === 'update') keeper?.touch();
  const event = { documentEpoch, ...payload };
  const cut = cutAtLists(event);
  if (cut) broadcastAtLists(cut);
  else broadcastRaw(JSON.stringify(event));
}

let pendingDocumentReset = null;
// The open that made the document the engine has, and the revision it
// publishes: { id, rev }. The exact paper of that revision is the document's
// first, and a host with no paper of the document asks for it by the open's
// name while /open is still unanswered (GET /canonical.pdf?opening=).
let openingPaper = null;

function beginDocumentReset(reason) {
  reopening?.abort();
  reopening = null;
  openingPaper = null;
  documentEpoch += 1;
  firstPaperDom = null;
  documentStartSrcRev = null;
  terminalAnchorLineage = null;
  pendingDocumentReset = { epoch: documentEpoch, reason };
  broadcast({ kind: 'reset-pending', reason });
  return documentEpoch;
}

function ensureDocumentReset(reason) {
  return pendingDocumentReset?.epoch ?? beginDocumentReset(reason);
}

function completeDocumentReset(expectedEpoch = null) {
  if (!pendingDocumentReset) return null;
  if (expectedEpoch !== null && pendingDocumentReset.epoch !== expectedEpoch) return null;
  const { epoch } = pendingDocumentReset;
  pendingDocumentReset = null;
  broadcast({ kind: 'reset', documentEpoch: epoch });
  return epoch;
}

// `open()` is announced explicitly by the HTTP route. Incremental edits can
// decide to reboot only after the engine has inspected the updated source,
// and a foreground failure can trigger the same boot on its retry. In both
// cases this callback runs synchronously before bootRoot tears down old
// pixels; an explicit reset already in flight is deliberately reused.
engine.onDocumentResetPending = ({ reason } = {}) => {
  ensureDocumentReset(reason || 'engine-root-reboot');
};
engine.onDocumentResetComplete = ({ report, error } = {}) => {
  if (error && pendingDocumentReset?.epoch === reopening?.epoch && reopening) {
    reopening.failed = true;
    reopening.abort();
  }
  // Engine-internal reboots (including the delayed structured re-probe) do
  // not necessarily return through an HTTP route that can assign lastReport.
  // Publish the completed report here before reset wakes clients to /doc.
  if (report) lastReport = report;
  completeDocumentReset();
};

engine.onOpeningSettled = () => {
  keeper?.touch();
  broadcast({ kind: 'opening-settled', srcRev: engine.srcRev });
};

// async patches (TikZ renders, late chain discoveries) from the checkpoint engine
engine.onAsyncPatches = (partial) => {
  if (domCache) domCache.dirty = true;
  // (`rev` is the layout revision; its page count and source revision come
  // with it: web/app.js orders patches and reports by it)
  broadcast({
    kind: 'patches', rev: partial.rev, fonts: partial.fonts, patches: partial.patches,
    pageCount: partial.pageCount, srcRev: partial.srcRev,
  });
};
// The index canonical made reached the resident job (engine-v3.js
// #syncResidentIndex): typeset the index block now and publish it.
engine.onResidentInputChange = () => {
  withEngine(async () => {
    if (!engine.refreshResidentInputs) return lastReport;
    lastReport = await engine.refreshResidentInputs();
    broadcast({ kind: 'update', report: lastReport });
    return lastReport;
  }).catch((error) => {
    console.warn('[tdom] resident input refresh failed:', error?.message || error);
  });
};
function preambleInputsFor(context) {
  return context.preambleInputs ??= new PreambleInputs(context, (file, raced = false) => {
    if (activeProject === context) engine.onExternalChange(file, { preamble: true, raced });
  });
}
engine.onExternalChange = (changedInput, origin) => {
  const projectAtEvent = activeProject;
  const changedFile = typeof changedInput === 'string' ? path.resolve(changedInput) : null;
  if (diskChangeShadowedByOverlay(activeProject, changedFile)) return;
  terminalAnchorLineage = null;
  terminalAnchorEpoch++;
  withEngine(async () => {
    // An overlay can land while this refresh waits behind the edit that
    // carries it; the write then no longer changes any TeX input.
    if (projectAtEvent !== activeProject || diskChangeShadowedByOverlay(activeProject, changedFile)) return lastReport;
    const preamble = activeProject.preambleInputs;
    const preambleChanged = preamble?.inputs.has(changedFile);
    if (origin?.preamble && !preambleChanged) return lastReport;
    if (preambleChanged && !origin?.raced && !preamble.diskChanged(changedFile)) return lastReport;
    // A refresh queued ahead of this one may already have read these bytes
    // and invalidated them on canonical.
    if (!preambleChanged && changedFile && inputReadCurrent(engine.includes, engine.resourceReads, changedFile)) return lastReport;
    const retired = retireSavedOverlay(activeProject, changedFile);
    const source = engine.getSource();
    const nextBibliography = describeExternalBibliography(source, activeProject.docDir, activeProject.overlayDir, activeProject.sourceDir);
    const previousBibliography = activeProject.bibliography;
    const bibliographyChanged = nextBibliography?.signature !== previousBibliography?.signature ||
      nextBibliography?.kind !== previousBibliography?.kind;
    if (preambleChanged || (bibliographyChanged &&
        (nextBibliography?.kind === 'biblatex' || previousBibliography?.kind === 'biblatex'))) {
      await engine.canonical.waitForBuildLease();
      const resetEpoch = beginDocumentReset(preambleChanged ? 'project-preamble-change' : 'project-bibliography-change');
      preambleInputsFor(activeProject).scan(source, true);
      await engine.setDocumentContext({
        docDir: activeProject.docDir,
        sourceDir: activeProject.sourceDir,
        overlayDir: activeProject.overlayDir,
        force: true,
      });
      ensureProjectOutputDirectories(source);
      await materializeProjectBibliography(source, activeProject);
      lastReport = await engine.open(source, activeProject.file, { projectSeeds: false, firstPaper: true });
      completeDocumentReset(resetEpoch);
      broadcast({ kind: 'update', report: lastReport });
      return lastReport;
    }
    lastReport = retired
      ? await engine.refresh({ removed: [changedFile] })
      : await engine.refresh({ changed: changedInput ? [changedInput] : [], unknown: !changedInput });
    if (bibliographyChanged) {
      broadcast({ kind: 'update', report: lastReport });
      await materializeProjectBibliography(source, activeProject);
      engine.invalidateProjectInputs?.([path.join(engine.workDir, 'driver.bbl')]);
      lastReport = await engine.refresh({ changed: [path.join(engine.workDir, 'driver.bbl')] });
    }
    completeDocumentReset();
    broadcast({ kind: 'update', report: lastReport });
    return lastReport;
  }).catch((error) => {
    console.warn('[tdom] project input refresh failed:', error?.message || error);
  });
};
// The engine finished the replay a budgeted keystroke deferred and typeset
// its block: a new display revision of the same source revision. Publish it
// like the edit response would have, including the anchor the keystroke
// could not plan at the time (its context waited in pendingColdAnchor).
engine.onDeferredUpdate = (report) => {
  if (domCache) domCache.dirty = true; // a cold resume repaginated this source
  const stash = pendingColdAnchor;
  pendingColdAnchor = null;
  if (pendingDocumentReset || !report) return;
  // A keystroke that entered the chain lock right after the resume already
  // published a newer display revision: this one is stale for every client.
  if (Number(report.rev) <= Number(lastReport?.rev ?? -1)) return;
  lastReport = report;
  if (Number(lastAnchorPresentation?.srcRev) !== Number(report.srcRev)) lastAnchorPresentation = null;
  report.previewFallback = dirtyWithoutPatchFallback(report);
  const usable = ENABLE_CANONICAL_ANCHOR && !!stash && stash.srcRev === report.srcRev &&
    stash.documentEpoch === documentEpoch && stash.anchorEpoch === terminalAnchorEpoch &&
    report.rebooted !== true && !(report.stats?.coldPending?.length);
  // The publication promise to the client starts now, not at the keystroke:
  // proof budgets and the client's publish deadline count from this report.
  const resumeAcceptedAt = performance.now();
  const anchorPlan = usable
    ? planTerminalCanonicalAnchor({
        blocks: engine.blocks,
        domBlocks: engine.getDOM().blocks,
        report,
        geometry: engine.getGeometry(),
        lineage: stash.anchorPriorLineage,
        edit: stash.anchorEdit,
        baseSnapshot: stash.anchorBaseSnapshot,
        inputEpoch: engine.canonical.inputEpoch,
        acceptedAt: resumeAcceptedAt,
        proofStartedAt: resumeAcceptedAt,
        clientEditAtEpochMs: stash.anchorClientEditAt,
        paintContext: { fonts: engine.fonts, twinMetrics: engine.twinMetrics },
        diagnostics: stash.anchorDiagnostics,
      })
    : null;
  if (anchorPlan) {
    anchorPlan.public.acceptedElapsedMs = performance.now() - resumeAcceptedAt;
    anchorPlan.public.coldResumeMs = performance.now() - stash.anchorAcceptedAt;
    adoptAnchorPlanLineage(anchorPlan, stash.anchorPriorLineage, stash.anchorLedger);
    report.canonicalAnchor = anchorPlan.public;
  } else if (ENABLE_CANONICAL_ANCHOR) {
    report.canonicalAnchorRefused = !stash ? 'cold-resume-unanchored'
      : !usable ? 'cold-resume-superseded'
      : stash.anchorDiagnostics?.reason ?? 'unknown';
    // The unproved lineage kept for this revision has no proof to wait for.
    if (usable && terminalAnchorLineage?.coldPending && terminalAnchorLineage.lastSrcRev === report.srcRev) {
      terminalAnchorLineage = null;
    }
  }
  broadcast({ kind: 'update', report });
  if (anchorPlan) void resolveTerminalCanonicalAnchor(anchorPlan, documentEpoch, stash.anchorEpoch, stash.anchorProofPrefetch);
};
// canonical compiles land asynchronously: tell every client so it can
// converge its pages to the exact LuaLaTeX render
// Where the user is editing (last keystroke or caret warm). The proof
// inputs of the NEXT keystroke there depend on the canonical generation
// that lands meanwhile: without a refetch, every keystroke after the first
// spent its proof budget extracting a fresh generation's paint index and
// fell back (tex64-internal #66: PDF_PAINT_INDEX_UNAVAILABLE).
let anchorFocus = null;

// What is typed while a book opens, or while the chapter Live went to is laid
// out, is in the hands of this server before the engine has taken it up: the
// compile of the chapter waits for it where its preamble ends (compile-ahead.js).
engine.canonical.textToCome = (rev) => {
  if (reopening && !reopening.closed && rev <= reopening.rev &&
      [...reopening.typed.values()].some(({ open, now }) => open !== now)) return true;
  return !!editStream && (editStream.scheduled || engine.updating && editStream.takenAt >= rev);
};

engine.canonical.onFailedInputs = (inputs, rev, startedAt) => {
  if (rev === engine.srcRev || (pendingDocumentReset && rev === engine.srcRev + 1)) {
    activeProject.preambleInputs?.acceptFailedInputs(inputs, startedAt);
  }
};
engine.onCanonical = (info) => {
  const paper = engine.canonical.last;
  if (firstPaperDom && !info.error && paper?.id === info.id && paper.rev > firstPaperDom.srcRev) {
    firstPaperDom = null;
  }
  if (info.error && (info.errorRev === engine.srcRev || (pendingDocumentReset && info.errorRev === engine.srcRev + 1))) {
    activeProject.preambleInputs?.noteMissing(info.error);
  }
  if (!info.error && paper && paper.id === info.id && paper.rev === engine.srcRev) {
    activeProject.preambleInputs?.acceptManifest(paper.inputManifest, paper.startedAt, paper.id);
  }
  if (terminalAnchorLineage && info.id !== terminalAnchorLineage.baseGeneration) {
    terminalAnchorLineage = null;
  }
  if (!info.error) keeper?.touch();
  broadcast({ kind: 'canonical', canonical: info, mode: engine.mode });
  if (anchorFocus && !info.error && info.rev === engine.srcRev) {
    try { prefetchWarmAnchorProof(anchorFocus.offset, anchorFocus.filePath); } catch { /* best effort */ }
  }
};
// Incremental authority (TDOM_SHIP=1): one complete replay PDF reached
// normal document end. The client atomically swaps its visible pages and
// lazily renders every offscreen page from that same immutable generation.
engine.onShipRepaginated = (srcRev) => broadcast({ kind: 'ship-repaginated', srcRev });
engine.onShipWave = (info) => {
  broadcast({ kind: 'ship-wave', ...info });
  tellPresenters(info);
};

// A presenter's screen (web/present.js) shows two pages and is told only
// that a complete wave has come: which generation, of which revision, of how
// many pages. It is not a viewer on /events, where every key's display
// lists would be written for it too.
const presentClients = new Set();
// The time a rehearsal spent on each slide (web/present.js), kept under the
// slide's key (present-core.js frameKeys) for the viewer to show on the
// slides. Of the document that is open, kept with its project
// (engine/checkpoint/rehearsal-times.js).
let slideTimings = { epoch: null, file: null, slides: new Map() };
// (the engine's own sample is no project: its times stay in memory)
const rehearsalProject = () => (activeProject.overlayDir ? activeProject.docDir : null);
function currentSlideTimings() {
  if (slideTimings.epoch !== documentEpoch || slideTimings.file !== activeProject.filePath) {
    const project = rehearsalProject();
    slideTimings = { epoch: documentEpoch, file: activeProject.filePath,
      slides: project ? readRehearsalTimes(project, activeProject.filePath) : new Map() };
  }
  return slideTimings;
}
function keepSlideTimings(timings) {
  const project = rehearsalProject();
  if (!project) return;
  try { writeRehearsalTimes(project, timings.file, timings.slides); }
  catch (error) { console.warn(`[tdom] rehearsal times not written: ${error.message}`); }
}
function tellPresenters(wave) {
  if (!presentClients.size || wave.partial || wave.overtaken || !Array.isArray(wave.pages)) return;
  const event = `data: ${JSON.stringify({ kind: 'ship-wave', documentEpoch, gen: wave.gen, srcRev: wave.srcRev,
    pass: wave.pass ?? null, pageCount: wave.pages.length, changedPages: wave.changedPages ?? null })}\n\n`;
  for (const res of presentClients) {
    try { res.write(event); } catch { presentClients.delete(res); }
  }
}

// What is shown has its glyphs as text (page-picture.js). The geometry reader
// gets the outlines the text was made from, where every glyph stands in the
// same place; it needs image viewports and transforms but never pixels.
function paperSvgResponse(svg, url) {
  return url.searchParams.get('geometry') === '1'
    ? String(svg).replace(/((?:xlink:)?href=")data:image\/[a-z0-9.+-]+;base64,[^"]*"/gi, '$1"')
    : shownPicture(String(svg));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.cjs': 'application/javascript',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.pdf': 'application/pdf',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function serveStatic(res, rel) {
  try {
    const file = path.join(ROOT, 'web', path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    const body = readFileSync(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      // app.js/style.css are edited live in development and the embedded
      // origin commonly reuses the same localhost port across app restarts.
      // Heuristic browser caching here silently ran an older direct-edit
      // handler against a newer engine.
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
}

function serveHostMathLive(res, rel) {
  try {
    if (!HOST_WEB_ROOT) throw new Error('host assets unavailable');
    const mathRoot = path.join(HOST_WEB_ROOT, 'mathlive');
    const file = path.resolve(mathRoot, rel);
    if (file !== mathRoot && !file.startsWith(mathRoot + path.sep)) throw new Error('bad host asset path');
    const body = readFileSync(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      // The localhost origin/port is reused across engine and app restarts;
      // these stable URLs therefore are not content-addressed.
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
}

function serveHostWebModule(res, rel) {
  try {
    if (!HOST_WEB_ROOT) throw new Error('host assets unavailable');
    const normalized = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const allowed =
      /^math\/[A-Za-z0-9_./-]+\.js$/.test(normalized) ||
      /^pdfjs\/(?:pdf(?:\.worker)?\.min\.mjs|cmaps\/[\w.-]+\.bcmap|standard_fonts\/[\w.-]+\.(?:pfb|ttf)|wasm\/[\w.-]+\.(?:wasm|js))$/.test(normalized) ||
      normalized === 'app/blocks/math-input-utils.js' ||
      normalized === 'app/math-keyboard-data.js';
    if (!allowed || normalized.split('/').includes('..')) throw new Error('bad host module path');
    const file = path.resolve(HOST_WEB_ROOT, normalized);
    if (!file.startsWith(path.resolve(HOST_WEB_ROOT) + path.sep)) throw new Error('bad host module path');
    const body = readFileSync(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
}

function serveAsset(res, name) {
  try {
    if (!/^[a-z0-9_.-]+$/i.test(name)) throw new Error('bad asset name');
    const file = path.resolve(UPLOADS_DIR, name);
    if (!file.startsWith(UPLOADS_DIR + path.sep)) throw new Error('bad asset path');
    const body = readFileSync(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
}

function json(res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const MAX_BODY = 32 * 1024 * 1024;
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      fn(v);
    };
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        finish(reject, new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => finish(reject, err));
    // an aborted POST fires close without end — without this the promise
    // never settles and the handler (plus its buffers) leaks per abort
    req.on('close', () => finish(reject, new Error('client aborted request')));
  });
}

function geometry() {
  // opaque documents may never have booted the structured layer — take the
  // paper size from the canonical PDF instead
  const g = engine.getGeometry();
  if (g) return g;
  const paper = engine.canonical.info().paper;
  return paper
    ? { paperwidth: paper.w, paperheight: paper.h }
    : { paperwidth: 612, paperheight: 792 };
}

// The block the edit-page report is about: the caret's while it was warmed
// for the current source, else the last keystroke's.
function editPageFocus() {
  const warm = engine.warmInfo;
  if (Number.isInteger(warm?.target) && warm.sourceRev === engine.srcRev) return warm.target;
  return engine.lastWalkTrace?.firstDirty ?? null;
}

function docPayload() {
  return {
    documentEpoch,
    documentStartSrcRev,
    boot: BOOT_ID,
    backend,
    mode: engine.mode,
    modeReasons: engine.modeReasons,
    previewPolicy: engine.previewPolicy,
    previewReasons: engine.previewReasons,
    canonical: engine.canonical.info(),
    opening: !!engine.opening,
    source: engine.getSource(),
    pages: engine.getDisplayLists(),
    ...(engine.layoutUnfinished ? { layoutUnfinished: true } : {}),
    // (the engine revision these lists are of: a viewer that took newer
    // patches meanwhile keeps them, web/app.js resyncPendingLayout)
    layoutRev: engine.rev,
    // (and their source revision: between an update and its report it is
    // not `report`'s, and a viewer does not put these lists under that
    // report's source map, web/app.js adoptResyncDoc)
    layoutSrcRev: engine.srcRev,
    geometry: geometry(),
    fonts: engine.getFontManifest(),
    report: lastReport,
  };
}

// The bytes TeX currently reads for a project file when they are not the
// disk file's: a live overlay, then a saved one. Callers read the disk
// otherwise.
function projectInputOverride(file) {
  const resolved = path.resolve(file);
  return activeProject.overlays.get(resolved) ?? activeProject.savedOverlays?.get(resolved) ?? null;
}

function contextProjectPath(context, file) {
  const resolved = path.resolve(file);
  try {
    const realRoot = realpathSync(context.docDir);
    const realFile = realpathSync(resolved);
    if (isPathInside(realRoot, realFile)) return path.join(context.docDir, path.relative(realRoot, realFile));
  } catch { /* fall back to the path recorded by Build */ }
  return resolved;
}

function contextInputOverride(context, file) {
  const resolved = contextProjectPath(context, file);
  return context.overlays.get(resolved) ?? context.savedOverlays?.get(resolved) ?? null;
}

function canonicalImportLogicalPath(context, file) {
  const resolved = contextProjectPath(context, file);
  if (resolved === path.resolve(context.filePath)) return path.join(engine.canonical.workDir, 'canon.tex');
  const overlay = context.overlayDir && path.join(context.overlayDir, path.relative(context.docDir, resolved));
  return overlay && existsSync(overlay) ? overlay : resolved;
}

function currentCanonicalIdentityMatches(identity) {
  if (!identity || identity.documentEpoch !== documentEpoch || identity.srcRev !== engine.srcRev) return false;
  const current = engine.canonical.compilationIdentity(engine.getSource());
  return identity.inputEpoch === current.inputEpoch && identity.srcHash === current.srcHash;
}

function bibliographySourceLocation(generatedText, generatedLine = null) {
  const lines = String(generatedText || '').split(/\r?\n/);
  const limit = Number.isFinite(generatedLine)
    ? Math.max(1, Math.min(lines.length, Math.floor(generatedLine)))
    : lines.length;
  const prefix = lines.slice(0, limit).join('\n');
  const keys = [
    ...prefix.matchAll(/\\bibitem(?:\[[^\]]*\])?\s*\{([^}]+)\}/g),
    ...prefix.matchAll(/\\entry\s*\{([^}]+)\}/g),
  ];
  const key = keys.at(-1)?.[1]?.trim() || null;
  const files = activeProject.bibliography?.files ?? [];
  for (const file of files) {
    let text;
    try {
      text = projectInputOverride(file) ?? readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (!key) return { file: path.resolve(file), line: 1, column: 1 };
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const entry = new RegExp(`^\\s*@[A-Za-z]+\\s*\\{\\s*${escaped}\\s*,`, 'i');
    const index = String(text).split(/\r?\n/).findIndex((line) => entry.test(line));
    if (index >= 0) return { file: path.resolve(file), line: index + 1, column: 1 };
  }
  return null;
}

// `raw` is the engine's snapshot and may be shared with other readers of the
// same state: it is left as it is.
function domPayload(report = lastReport, raw = engine.getDOM()) {
  const dom = { ...raw };
  dom.documentEpoch = documentEpoch;
  // An unfinished construct advances sourceRev while deliberately keeping
  // the previous block spans. It cannot supply a new editable ink snapshot.
  dom.sourceCurrent = !report?.stats?.closureDeferred;
  const sourceFiles = new Set();
  for (const block of dom.blocks ?? []) {
    if (block.editRegions?.length) for (const file of filesOfRegions(block.editRegions)) sourceFiles.add(file);
  }
  const rootFile = path.resolve(engine.docDir, engine.file);
  dom.sources = dom.sourceCurrent ? [...sourceFiles].flatMap(file => {
    // Root text is never expanded. Included files retain the exact original
    // text read during segmentation, including unsaved overlay contents.
    const absolute = path.resolve(engine.docDir, file);
    const text = absolute === rootFile ? engine.getSource() : engine.includes?.get(absolute)?.text;
    return typeof text === 'string' ? [{ file, text }] : [];
  }) : [];
  const bbl = path.join(engine.workDir, 'driver.bbl');
  let byId = null;
  let blocks = null;
  for (let index = 0; index < (dom.blocks ?? []).length; index++) {
    const item = dom.blocks[index];
    const file = item.source?.file;
    if (typeof file !== 'string' || !file.endsWith('driver.bbl') || path.resolve(file) !== bbl) continue;
    // A .bbl is generated output.  Its rendered prose can be navigated back
    // to the owning .bib entry, but it must never be offered as inline text:
    // replacing a title/author fragment in driver.bbl would be overwritten
    // by the next Biber run and could target the wrong field.
    byId ??= new Map(engine.blocks.map((block) => [block.id, block]));
    blocks ??= dom.blocks.slice();
    const location = bibliographySourceLocation(byId.get(item.id)?.text || '');
    const { editRegions: _regions, ...rest } = item;
    blocks[index] = location ? {
      ...rest,
      source: {
        file: location.file,
        start: { line: location.line, column: location.column },
        end: { line: location.line, column: location.column },
      },
      file: location.file,
      editRegions: [],
    } : { ...rest, editRegions: [] };
  }
  if (blocks) dom.blocks = blocks;
  return dom;
}

function canonicalInputForProjectFile(rawFile) {
  if (typeof rawFile !== 'string' || !rawFile) return null;
  const projectFile = path.isAbsolute(rawFile)
    ? path.resolve(rawFile)
    : path.resolve(activeProject.docDir, rawFile);
  if (projectFile === path.resolve(activeProject.filePath)) {
    return path.join(engine.canonical.workDir, 'canon.tex');
  }
  if (!isPathInside(activeProject.docDir, projectFile)) return null;
  if (activeProject.overlayDir) {
    const overlay = path.join(activeProject.overlayDir, path.relative(activeProject.docDir, projectFile));
    if (existsSync(overlay)) return overlay;
  }
  return projectFile;
}

function activeSourceText(file) {
  const projectFile = path.resolve(file);
  if (projectFile === path.resolve(activeProject.filePath)) return engine.getSource();
  try { return projectInputOverride(projectFile) ?? readFileSync(projectFile, 'utf8'); }
  catch { return null; }
}

function activeSourceLine(file, line) {
  if (!Number.isInteger(line) || line < 1) return '';
  return activeSourceText(file)?.split(/\r\n?|\n/)[line - 1] ?? '';
}

// SyncTeX records glue and boxes, not characters: a click on the first word
// of a source line returns the line above (that word follows the previous
// line's end-of-line space), and a paragraph's first word or a page box can
// return the paragraph's last line or another file. The canonical PDF's word
// boxes name the clicked word and its neighbours; the source line that holds
// them is the answer. Returns null to keep SyncTeX's own location.
const syncWord = (value) => {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
};
const syncSourceWords = (line) => String(line ?? '')
  .replace(/(^|[^\\])%.*$/, '$1')
  .replace(/\\[A-Za-z@]+\*?/g, ' ')
  .split(/[\s{}[\]()~]+/)
  .map(syncWord)
  .filter(Boolean);
async function wordsAtPaperPoint({ renderer, page, x, y, id }) {
  const pages = await renderer.pageTextBoxes(id).catch(() => null);
  const boxes = pages?.[page - 1];
  if (!Array.isArray(boxes) || !boxes.length) return null;
  const hit = boxes.find((box) => x >= box.left - 1 && x <= box.right + 1 && y >= box.top - 1 && y <= box.bottom + 1);
  if (!hit) return null;
  const mid = (box) => (box.top + box.bottom) / 2;
  const height = Math.max(1, hit.bottom - hit.top);
  const line = boxes.filter((box) => Math.abs(mid(box) - mid(hit)) < height / 2).sort((a, b) => a.left - b.left);
  const at = line.indexOf(hit);
  const center = (box) => box ? { x: (box.left + box.right) / 2, y: mid(box) } : null;
  return {
    word: hit.text, prev: line[at - 1]?.text ?? null, next: line[at + 1]?.text ?? null,
    prevPoint: center(line[at - 1]), nextPoint: center(line[at + 1]),
  };
}
// The printed word at a point on the canonical paper (as wordsAtPaperPoint
// finds it), with all the printed words of its page (`boxes`).
async function printedWordAt({ renderer, page, x, y, id }) {
  const boxes = (await renderer.pageTextBoxes(id).catch(() => null))?.[page - 1];
  if (!Array.isArray(boxes)) return null;
  const word = boxes.find((box) => x >= box.left - 1 && x <= box.right + 1 && y >= box.top - 1 && y <= box.bottom + 1);
  return word ? { word, boxes } : null;
}
// How copyConfirms reads the control sequences of a source line, as TeX
// prints them and pdftotext cuts the print into words:
// - 'text': prints its arguments as they stand (\textit{…}, \mbox{…});
// - 'zero': prints nothing that surely ends a word, or a sign within one
//   (\itshape, \relax, \noindent, \hfill, \ldots: `Text\relax joined` prints
//   "Textjoined");
// - 'space': ends the word (\par, \quad, \newline);
// - n: prints nothing of its first n arguments, nor of a [...] before them
//   (or after them, where n is 0) (\label{…}, \rule{…}{…}, \linebreak[2],
//   \parbox{width}{…});
// - 'mark': ends the word and prints something of its own there that the
//   line does not spell (a caption's "Figure 1:", an item's label, a
//   section's number), standing for up to three printed words;
// - 'aside': such a mark, with its argument printed elsewhere (\footnote);
// - 'insert': (\input, the bibliography) any number of printed words, never
//   the clicked one (they have their own files' lines).
// Anything else prints what the line cannot tell: an accent or \ss, \cite,
// \ref, \hspace, \textsuperscript, a macro of the project, math (Astra r19:
// `caf\'e` read as "cafe" hid the line that printed "café").
const syncCopyCommands = new Map([
  ...'text textit textbf textsl textsc texttt textrm textsf textup textmd textnormal emph underline mbox fbox twocolumn'
    .split(' ').map((name) => [name, 'text']),
  ...('noindent centering raggedright raggedleft normalfont itshape bfseries mdseries upshape slshape scshape ' +
    'sffamily rmfamily ttfamily em tiny scriptsize footnotesize small normalsize large Large LARGE huge Huge relax ' +
    'protect allowbreak null strut newblock smallskip medskip bigskip thinspace hfill hfil indent ldots dots ' +
    'textendash textemdash').split(' ').map((name) => [name, 'zero']),
  ...'par newline break quad qquad enspace enskip vfill vfil newpage clearpage cleardoublepage onecolumn'
    .split(' ').map((name) => [name, 'space']),
  ...'linebreak nolinebreak pagebreak nopagebreak'.split(' ').map((name) => [name, 0]),
  ...'label index glossary nocite vspace pagestyle thispagestyle bibliographystyle parbox textcolor colorbox end'
    .split(' ').map((name) => [name, 1]),
  ['rule', 2],
  ...'caption item section subsection subsubsection paragraph subparagraph chapter part'
    .split(' ').map((name) => [name, 'mark']),
  ['footnote', 'aside'],
  ...'input include bibliography'.split(' ').map((name) => [name, 'insert']),
]);
// (environments: what \begin{name} reads after the name, printing none of it)
const syncCopyEnvironments = new Map([
  ...'document center flushleft flushright quote quotation verse itemize enumerate description abstract'
    .split(' ').map((name) => [name, 0]),
  ...'figure figure* table table*'.split(' ').map((name) => [name, 0]),
  ['tabular', 1], ['tabular*', 2], ['tabularx', 2], ['array', 1], ['minipage', 1],
]);
// A source line as copyConfirms reads it, in order: [{ word } | { boundary } |
// { brace: ±1, aside? } | { bracket: ±1 } | { mark: up to how many printed
// words } | { unsure }]. Only a boundary (a space, ~, \par, \quad, the end of
// the line) surely ends a printed word. Where two words meet at a group, a
// command, a dash or `\,`, the print may join them or not, and
// syncContextPlaces tries both (Astra r23: `\emph{Gazette}'s` prints
// "Gazette's", `\textit{half}way` prints "half way"; the brace ended a
// word, so a line printing "Gazette's" stood alone). TeX reads no space
// after a control word, nor at the end of a line ending in one or in a
// comment (`Joined%` and `lines` on the next line print "Joinedlines").
// `\{`, `\}` and the braces of a comment are not groups.
const syncCopyItems = (text) => {
  const all = String(text ?? '');
  const comment = /(^|[^\\])%/.exec(all);
  const line = comment ? all.slice(0, comment.index + comment[1].length) : all;
  const items = [];
  let piece = '';
  // (a word ends here, or may: so may it at a dash in it, `3--5`)
  const flush = () => {
    for (const part of piece.split(/[-‐-―]+/)) {
      const word = syncWord(part);
      if (word) items.push({ word });
    }
    piece = '';
  };
  const boundary = () => { flush(); items.push({ boundary: true }); };
  // (the end of the group at `at`, `{…}` or `[…]` with nested braces, or -1)
  const groupEnd = (at) => {
    const close = line[at] === '[' ? ']' : '}';
    for (let i = at + 1, depth = 0; i < line.length; i += 1) {
      if (line[i] === '\\') { i += 1; continue; }
      if (line[i] === '{') depth += 1;
      else if (line[i] === '}' && depth > 0) depth -= 1;
      else if (line[i] === close && depth === 0) return i + 1;
    }
    return -1;
  };
  const spaces = (at) => { while (at < line.length && /\s/.test(line[at])) at += 1; return at; };
  // (what follows is read on: an unsure item only keeps a match from
  // crossing it, and a line with one is not compared at all)
  const unsure = (at) => { flush(); items.push({ unsure: true }); return at; };
  // (`skipping`: TeX skips spaces here, at the start of a line and after a
  // control word)
  let skipping = true;
  // (past `count` {…} arguments with any […] before them, and after them
  // where `trailing`; unsure where one does not close on the line)
  const skip = (at, count, trailing = false) => {
    for (let i = at; ;) {
      const next = spaces(i);
      if (line[next] === '[' && (count > 0 || trailing) || line[next] === '{' && count > 0) {
        if (line[next] === '{') count -= 1;
        const end = groupEnd(next);
        if (end < 0) return unsure(at);
        i = end;
        skipping = false;
        continue;
      }
      return count > 0 ? unsure(at) : i;
    }
  };
  for (let i = 0; i < line.length;) {
    const c = line[i];
    if (/\s/.test(c)) {
      if (!skipping) boundary();
      skipping = true;
      i += 1;
      continue;
    }
    skipping = false;
    if (c === '$') {
      const close = line.indexOf('$', line[i + 1] === '$' ? i + 2 : i + 1);
      i = unsure(close < 0 ? line.length : close + (line[close + 1] === '$' ? 2 : 1));
      continue;
    }
    if (c === '{' || c === '}' || c === '[' || c === ']') {
      flush();
      items.push(c === '{' || c === '}' ? { brace: c === '{' ? 1 : -1 } : { bracket: c === '[' ? 1 : -1 });
      i += 1;
      continue;
    }
    if (c === '~') { boundary(); i += 1; continue; }
    if (c === '&') { flush(); i += 1; continue; }
    if (c !== '\\') { piece += c; i += 1; continue; }
    const name = /^[A-Za-z@]+\*?/.exec(line.slice(i + 1))?.[0];
    if (!name) {
      const symbol = line[i + 1] ?? '';
      i += 2;
      if (symbol === '\\') {
        boundary();
        if (line[i] === '*') i += 1;
        const at = spaces(i);
        if (line[at] === '[') i = skip(i, 0, true);
      } else if (symbol === '' || /\s/.test(symbol)) {
        boundary();
        skipping = true;
      } else if (',;:!/-%&#_$@{}'.includes(symbol)) flush();
      else i = unsure(i);
      continue;
    }
    i += 1 + name.length;
    skipping = true;
    const bare = name.replace(/\*$/, '');
    const kind = bare === 'begin' ? 'begin' : syncCopyCommands.get(bare);
    if (kind === 'text' || kind === 'zero') flush();
    else if (kind === 'space') boundary();
    else if (typeof kind === 'number') {
      flush();
      i = skip(i, kind, kind === 0);
    } else if (kind === 'mark') {
      boundary();
      items.push({ mark: 3 });
      // (an item's [label] is printed there: read on)
      if (bare !== 'item') i = skip(i, 0, true);
    } else if (kind === 'aside') {
      flush();
      items.push({ mark: 3 });
      const at = spaces(skip(i, 0, true));
      if (line[at] === '{') {
        items.push({ brace: 1, aside: true });
        i = at + 1;
        skipping = false;
      } else i = unsure(i);
    } else if (kind === 'insert') {
      boundary();
      items.push({ mark: Infinity });
      i = skip(i, 1);
    } else if (kind === 'begin') {
      flush();
      const at = spaces(i), end = line[at] === '{' ? groupEnd(at) : -1;
      const more = end < 0 ? undefined : syncCopyEnvironments.get(line.slice(at + 1, end - 1).trim());
      if (more === undefined) i = unsure(i);
      else {
        skipping = false;
        i = skip(end, more, true);
      }
    } else i = unsure(i);
  }
  // (the end of the line is a space, unless a comment or a control word ends it)
  if (comment || skipping) flush();
  else boundary();
  return items;
};
// The words of source lines (`lines`, [{ line, items }] in order, items as
// syncCopyItems reads them) as syncContextPlaces matches them: a run of
// letters other than Japanese is one unit, a Japanese character is one
// (Japanese is set without spaces, also across source lines, so a printed
// word may start or end inside a source word; any other must be whole
// ones). `opens`: the unit starts the first word of its line; `glue`: no
// boundary since the unit before, so the two may print as one word; an
// `aside` unit starts an argument printed elsewhere (a footnote's), `end`
// is the unit after it.
const syncCjk = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]$/u;
const syncUnits = (word) => word.match(/[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]|[^\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]+/gu) ?? [];
function syncCopyStream(lines) {
  const units = [], asides = [];
  let depth = 0, joined = false;
  for (const { line, items } of lines) {
    let first = true;
    for (const item of items) {
      if (item.boundary) joined = false;
      else if (item.brace) {
        depth += item.brace;
        if (item.aside) {
          asides.push({ depth, at: units.length });
          units.push({ aside: true, line });
          joined = false;
        } else if (item.brace < 0 && asides.at(-1)?.depth === depth + 1) {
          units[asides.pop().at].end = units.length;
          joined = false;
        }
      } else if (item.mark || item.unsure) {
        units.push(item.mark ? { mark: item.mark, line } : { unsure: true, line });
        joined = false;
        first = false;
      } else if (item.word) {
        syncUnits(item.word).forEach((unit, index) => units.push({ unit, line, opens: first && !index, glue: joined && !index }));
        joined = true;
        first = false;
      }
    }
  }
  return units;
}
// The places in the source units where the printed words `context`
// (syncWord, the clicked one at `at`) stand in that order: a mark stands for
// as many printed words as it may, glued units for one printed word or
// several, a footnote's text for what is printed around its mark or for
// its own print; nothing matches across an unsure item. For each: the
// source lines of the clicked word, whether it starts its line, and whether
// a mark stands for it.
function syncContextPlaces(units, context, at) {
  // (a run of other letters is one unit, so it matches only whole ones)
  const printed = context.flatMap((word, index) => syncUnits(word).map((unit) => ({ unit, clicked: index === at })));
  const places = [];
  // (from printed unit i at source unit j; `hold`: the source units the
  // clicked word's units went to)
  const match = (i, j, hold) => {
    if (i === printed.length) {
      places.push({ lines: [...new Set(hold.map((k) => units[k].line))], marked: hold.some((k) => units[k].mark),
        opens: !!units[hold[0]]?.opens });
      return;
    }
    const source = units[j];
    if (!source || source.unsure) return;
    if (source.aside) {
      if (source.end !== undefined) match(i, source.end, hold);
      match(i, j + 1, hold);
      return;
    }
    if (source.mark) {
      for (let n = 0; n <= source.mark && i + n <= printed.length; n += 1) {
        const took = printed.slice(i, i + n).some((unit) => unit.clicked) ? [j] : [];
        // (what \input or the bibliography inserts has its own file's lines,
        // never the line of the clicked word)
        if (took.length && source.mark === Infinity) break;
        match(i + n, j + 1, [...hold, ...took]);
      }
      return;
    }
    const { unit: want, clicked } = printed[i];
    let text = '';
    for (let k = j; k < units.length; k += 1) {
      const { unit, glue } = units[k];
      if (unit === undefined || k > j && (!glue || syncCjk.test(unit) || syncCjk.test(want))) break;
      text += unit;
      if (text === want) match(i + 1, k + 1, clicked ? [...hold, ...units.slice(j, k + 1).map((_, n) => j + n)] : hold);
      if (text.length >= want.length || !want.startsWith(text)) break;
    }
  };
  if (printed.length) for (let j = 0; j < units.length; j += 1) match(0, j, []);
  return places;
}
async function refineSyncHitByWords({ renderer, page, id, hit, context, resolveFile, sourceLine = activeSourceLine }) {
  const word = syncWord(context?.word);
  if (!word) return null;
  // Poppler can group both operands with an operator. Removing it joins
  // distinct numbers, so a nearby compact example would outrank the
  // formula SyncTeX found just because the formula has spaces.
  if (/\p{N}\p{Sm}\p{N}/u.test(context.word)) return null;
  const prev = syncWord(context.prev);
  const next = syncWord(context.next);
  const candidates = new Map();
  const add = (file, line, near) => {
    if (!file || !Number.isInteger(line) || line < 1) return;
    const key = `${file}\0${line}`;
    const existing = candidates.get(key);
    if (!existing || near < existing.near) candidates.set(key, { file, line, near });
  };
  for (let delta = -15; delta <= 3; delta += 1) add(hit.file, hit.line + delta, Math.abs(delta));
  // Neighbouring words on the same typeset line are a second opinion on the
  // file when the point itself fell onto a page or column box.
  for (const point of [context.nextPoint, context.prevPoint]) {
    if (!point) continue;
    const other = await renderer.reverseSync({ page, x: point.x, y: point.y, id }).catch(() => null);
    const file = other ? resolveFile(other.file) : null;
    if (file) for (let delta = -2; delta <= 2; delta += 1) add(file, other.line + delta, 20 + Math.abs(delta));
  }
  const score = (text) => scoreReverseText(syncSourceWords(text), { word, prev, next });
  let best = null;
  for (const candidate of candidates.values()) {
    const value = score(sourceLine(candidate.file, candidate.line));
    if (value && (!best || value > best.value || (value === best.value && candidate.near < best.near))) best = { ...candidate, value };
  }
  if (!best || (best.value === 1 && word.length < 4)) return null;
  if (score(sourceLine(hit.file, hit.line)) >= best.value) return null;
  return { file: best.file, line: best.line };
}

// Canonical-only pages may never have had a resident block snapshot. Use
// the existing source segmenter on the compiled text for the fallback span.
function compiledSourceBlock(source, line) {
  const text = source.replace(/\r\n?/g, '\n');
  const store = new SourceStore();
  store.open('source', text);
  const at = store.lineStarts('source')[line - 1];
  if (at == null) return null;
  const { body, literalEnvs } = documentBounds(text);
  const block = segmentBody(text.slice(body.start, body.end), body.start, { literalEnvs }).find(segment =>
    store.position('source', segment.start).line <= line && at < segment.end);
  return block && { start: store.position('source', block.start).line,
    end: store.position('source', block.end - 1).line };
}

async function validatedForwardSyncAll(location, id) {
  const file = canonicalInputForProjectFile(location?.file);
  const line = Number(location?.line);
  if (!file || !Number.isFinite(line)) return null;
  const candidates = await engine.canonical.forwardSyncAll({
    file,
    line,
    column: Number(location?.column) || 1,
    id,
  });
  const plausible = candidates
    .filter((item) => item.box.right - item.box.left > 1 && item.box.bottom - item.box.top > 1)
    .sort((a, b) => {
      const aa = (a.box.right - a.box.left) * (a.box.bottom - a.box.top);
      const ba = (b.box.right - b.box.left) * (b.box.bottom - b.box.top);
      return aa - ba;
    });
  const validated = [];
  for (const candidate of plausible.slice(0, 16)) {
    const reverse = await engine.canonical.reverseSync({
      page: candidate.page,
      x: candidate.x,
      y: candidate.y,
      id,
    });
    if (reverse && path.resolve(reverse.file) === path.resolve(file) && Number(reverse.line) === line) {
      validated.push(candidate);
    }
  }
  return validated.length ? validated : plausible.length ? plausible : candidates;
}

async function rawForwardCandidatesForRange(source, id, deadline, canonicalInputPath = null) {
  const file = typeof canonicalInputPath === 'string'
    ? path.resolve(canonicalInputPath)
    : canonicalInputForProjectFile(source?.file);
  const first = Math.floor(Number(source?.start?.line));
  const last = Math.floor(Number(source?.end?.line));
  if (!file || !Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first) return null;
  const groups = await engine.canonical.forwardSyncRange({
    file,
    firstLine: first,
    lastLine: last,
    firstColumn: 1,
    id,
    deadline,
  });
  return flattenCompleteAnchorCandidateGroups(groups, last - first + 1);
}

async function beforeDeadline(promise, deadline) {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) return null;
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), remaining); }),
  ]).finally(() => clearTimeout(timer));
}

// The base generation's SyncTeX records and paint index depend only on the
// pre-edit witness. Start them alongside the resident edit so its typeset
// time does not consume the fixed proof budget; the proof itself is unchanged.
// One ledger per (generation, source revision) at which that generation was
// the exact compile of the resident: every keystroke at canonical-current
// state would otherwise rebuild it over all blocks.
let anchorLedgerCache = null;
function anchorLedgerFor(certificate) {
  const cached = anchorLedgerCache;
  if (cached && cached.id === certificate.id && cached.rev === certificate.rev &&
      cached.srcRev === engine.srcRev && cached.documentEpoch === documentEpoch) return cached.ledger;
  const ledger = captureCanonicalAnchorLedger(engine.blocks);
  anchorLedgerCache = { id: certificate.id, rev: certificate.rev, srcRev: engine.srcRev, documentEpoch, ledger };
  return ledger;
}

function prefetchCanonicalAnchorProof(base, completionDeadline) {
  const rawCandidates = rawForwardCandidatesForRange(
    base.source,
    base.certificate.id,
    completionDeadline,
    base.canonicalInputPath
  ).catch(() => null);
  // Cache filling runs beside resident typesetting. It never publishes by
  // itself; the resolver still applies its own proof deadline and exact
  // request identity checks.
  const paintPages = rawCandidates.then((list) => list?.length
    ? beforeDeadline(
        engine.canonical.pdfPaintPages(base.certificate.id, [...new Set(list.map((item) => Number(item.page)))]),
        completionDeadline
      ).catch(() => null)
    : null);
  return { base, completionDeadline, rawCandidates, paintPages };
}

// A block's proof inputs (one SyncTeX query per source line, the pages'
// paint indexes) depend only on the canonical generation. Fetch them for the
// block under a warmed caret so the first keystroke's proof reads the
// generation caches instead of spending its budget on CLI calls.
const WARM_PROOF_PREFETCH_MS = 10_000;

function prefetchWarmAnchorProof(offset, filePath, diagnostics = null) {
  const reject = (reason) => {
    if (diagnostics) diagnostics.reason = reason;
    return null;
  };
  if (!ENABLE_CANONICAL_ANCHOR) return reject('anchor-disabled');
  if (!Number.isFinite(offset)) return reject('warm-offset');
  const certificate = engine.canonical.generationCertificate();
  if (!certificate) return reject('canonical-certificate-missing');
  if (certificate.rev !== engine.srcRev) return reject('canonical-revision-mismatch');
  if (certificate.inputEpoch !== engine.canonical.inputEpoch) {
    return reject('canonical-input-epoch-mismatch');
  }
  const file = typeof filePath === 'string' ? path.resolve(activeProject.docDir, filePath) : null;
  const root = !file || file === path.resolve(activeProject.filePath);
  const readPath = root ? null : engine.includes.get(file)?.readPath;
  if (!root && typeof readPath !== 'string') return reject('child-read-path-missing');
  const base = captureCanonicalAnchorBase({
    blocks: engine.blocks,
    domBlocks: engine.getDOM().blocks,
    edit: root
      ? { start: offset, end: offset, text: '' }
      : { start: offset, end: offset, text: '', file, canonicalInputPath: path.resolve(readPath) },
    certificate,
    diagnostics,
  });
  return base
    ? prefetchCanonicalAnchorProof(base, performance.now() + WARM_PROOF_PREFETCH_MS)
    : null;
}

// A budgeted (cold) keystroke returns before its block is typeset. Its anchor
// context waits here for the engine's deferred update of the same source
// revision; a newer keystroke, reset or canonical generation retires it.
let pendingColdAnchor = null;

function anchorLineageEntry(lineage, blockId) {
  if (!lineage || !blockId) return null;
  if (lineage.blocks instanceof Map) return lineage.blocks.get(blockId) ?? null;
  return lineage.blockId === blockId ? lineage : null;
}

/** Record a certified plan as the current lineage (one entry per block edited since the base). */
function adoptAnchorPlanLineage(anchorPlan, anchorPriorLineage, anchorLedger) {
  const prior = anchorPriorLineage &&
    anchorPriorLineage.baseGeneration === anchorPlan.baseGeneration &&
    anchorPriorLineage.baseRev === anchorPlan.baseRev &&
    anchorPriorLineage.lastSrcRev === anchorPlan.srcRev - 1
    ? anchorPriorLineage
    : null;
  const blocks = new Map();
  if (prior?.blocks instanceof Map) {
    for (const [id, entry] of prior.blocks) blocks.set(id, entry);
  } else if (prior) {
    blocks.set(prior.blockId, {
      baseSnapshot: prior.baseSnapshot,
      changedLines: [...(prior.changedLines ?? [])],
      pages: prior.pages ?? null,
      visualCut: Boolean(prior.visualCut),
    });
  }
  // Until this keystroke's proof lands, the block keeps the pages its
  // previous proof certified: that is what the paper still shows.
  const previous = blocks.get(anchorPlan.blockId);
  blocks.set(anchorPlan.blockId, {
    baseSnapshot: anchorPlan.baseSnapshot,
    changedLines: [...anchorPlan.changedLines],
    pages: previous?.pages ?? null,
    visualCut: previous?.pages ? Boolean(previous.visualCut) : Boolean(anchorPlan.visualCut),
  });
  anchorPlan.public.blockIds = [...blocks.keys()];
  terminalAnchorLineage = {
    blockId: anchorPlan.blockId,
    baseGeneration: anchorPlan.baseGeneration,
    baseRev: anchorPlan.baseRev,
    lastSrcRev: anchorPlan.srcRev,
    baseSnapshot: anchorPlan.baseSnapshot,
    changedLines: [...anchorPlan.changedLines],
    ledger: prior?.ledger instanceof Map ? prior.ledger : anchorLedger,
    blocks,
  };
}

/**
 * A cold keystroke has a base (captured now, or carried by the lineage it
 * continues) but no galley to plan against yet. Keep the lineage alive at
 * this source revision with an unproved entry, so the next keystroke in the
 * same block continues it and the deferred plan finds its base.
 */
function pendingAnchorLineage({ blockId, baseSnapshot, baseGeneration, baseRev, srcRev, prior, ledger }) {
  const continues = prior && prior.baseGeneration === baseGeneration && prior.baseRev === baseRev &&
    prior.lastSrcRev === srcRev - 1
    ? prior
    : null;
  const blocks = new Map();
  if (continues?.blocks instanceof Map) {
    for (const [id, entry] of continues.blocks) blocks.set(id, entry);
  } else if (continues) {
    blocks.set(continues.blockId, {
      baseSnapshot: continues.baseSnapshot,
      changedLines: [...(continues.changedLines ?? [])],
      pages: continues.pages ?? null,
      visualCut: Boolean(continues.visualCut),
    });
  }
  const previous = blocks.get(blockId);
  const base = previous?.baseSnapshot ?? baseSnapshot;
  if (!base) return null;
  if (!previous) blocks.set(blockId, { baseSnapshot: base, changedLines: [], pages: null, visualCut: false });
  return {
    blockId,
    baseGeneration,
    baseRev,
    lastSrcRev: srcRev,
    baseSnapshot: base,
    changedLines: [...(previous?.changedLines ?? [])],
    ledger: continues?.ledger instanceof Map ? continues.ledger : ledger,
    blocks,
    coldPending: true,
  };
}

async function resolveTerminalCanonicalAnchor(plan, epoch, anchorEpoch, prefetch = null) {
  const stillCurrent = () => {
    if (documentEpoch !== epoch || terminalAnchorEpoch !== anchorEpoch ||
        engine.srcRev !== plan.srcRev || engine.canonical.inputEpoch !== plan.inputEpoch) return false;
    const currentCanonical = engine.canonical.info();
    const currentCertificate = engine.canonical.generationCertificate(plan.baseGeneration);
    return currentCanonical.id === plan.baseGeneration && currentCanonical.rev === plan.baseRev &&
      currentCertificate?.pdfHash === plan.baseSnapshot.certificate.pdfHash &&
      currentCertificate?.synctexHash === plan.baseSnapshot.certificate.synctexHash;
  };
  if (!stillCurrent()) return;
  // Reuse the immutable background work only inside this edit's post-typeset
  // proof window. If its cache-fill deadline stopped before completing the
  // range, one fresh bounded attempt finishes the missing entries.
  const prefetched = prefetch?.base === plan.baseSnapshot ? prefetch : null;
  const freshCandidates = () => beforeDeadline(
    rawForwardCandidatesForRange(
      plan.source,
      plan.baseGeneration,
      plan.proofDeadline,
      plan.baseSnapshot.canonicalInputPath
    ),
    plan.proofDeadline
  ).catch(() => null);
  let candidates = prefetched
    ? await beforeDeadline(prefetched.rawCandidates, plan.proofDeadline).catch(() => null)
    : await freshCandidates();
  if (prefetched && candidates === null) {
    candidates = await freshCandidates();
  }
  const pages = [...new Set((candidates ?? []).map((candidate) => Number(candidate.page)))];
  let paintPages = candidates?.length && prefetched
    ? await beforeDeadline(prefetched.paintPages, plan.proofDeadline).catch(() => null)
    : null;
  if (candidates?.length && !paintPages) {
    paintPages = await beforeDeadline(
      engine.canonical.pdfPaintPages(plan.baseGeneration, pages),
      plan.proofDeadline
    ).catch(() => null);
  }
  if (!stillCurrent()) return;
  let rejectReason = null;
  if (!candidates?.length) rejectReason = 'NO_SYNC_CANDIDATES';
  else if (!paintPages) rejectReason = 'PDF_PAINT_INDEX_UNAVAILABLE';
  else if (performance.now() >= plan.proofDeadline) rejectReason = 'PROOF_DEADLINE_EXCEEDED';
  const matching = !rejectReason
    ? certifyCanonicalBlock({
        witnesses: plan.baseLineWitnesses,
        candidates,
        paintPages,
      })
    : null;
  if (!rejectReason && !matching) rejectReason = 'AMBIGUOUS_OR_MISMATCHED_ANCHOR';
  if (!rejectReason && performance.now() >= plan.publishDeadline) rejectReason = 'PUBLISH_DEADLINE_EXCEEDED';
  let patch = matching && !rejectReason
    ? buildTerminalCanonicalPatch(plan, matching)
    : null;
  if (!rejectReason && !patch) rejectReason = 'PAINT_NOT_ISOLATED';
  if (patch) {
    // Publish the whole edited set of this lineage in one patch: the pages
    // this proof certified plus those the other blocks already hold, all
    // addressed against the same immutable base generation.
    const lineage = terminalAnchorLineage;
    const entry = lineage?.blocks instanceof Map && lineage.baseGeneration === plan.baseGeneration &&
      lineage.baseRev === plan.baseRev && lineage.lastSrcRev === plan.srcRev
      ? lineage.blocks.get(plan.blockId)
      : null;
    if (entry) {
      entry.pages = structuredClone(patch.pages);
      entry.visualCut = Boolean(patch.visualCut);
      const others = [...lineage.blocks]
        .filter(([id, other]) => id !== plan.blockId && Array.isArray(other.pages) && other.pages.length)
        .map(([id, other]) => ({ blockId: id, pages: other.pages, visualCut: other.visualCut }));
      if (others.length) {
        patch = mergeCumulativeAnchorPatch(patch, others);
        if (!patch) rejectReason = 'CUMULATIVE_PATCH_CONFLICT';
      }
    }
  }
  if (patch) patch.proofMs = performance.now() - plan.acceptedAt;
  broadcast({
    // A distinct event kind is the capability boundary: clients predating
    // the exhaustive raster-ring proof ignore it instead of applying the
    // larger mask through their ordinary canonical-anchor path.
    kind: patch?.visualCut === true ? 'canonical-visual-cut' : 'canonical-anchor',
    patch: patch ?? {
      status: 'fallback',
      blockId: plan.blockId,
      srcRev: plan.srcRev,
      baseGeneration: plan.baseGeneration,
      baseRev: plan.baseRev,
      reason: rejectReason ?? 'CANONICAL_ANCHOR_UNAVAILABLE',
      proofMs: performance.now() - plan.acceptedAt,
    },
  });
}

// TDOM_TRACE_HTTP=1: every request with how long it took, and every stretch
// in which this process's one thread answered nothing (for latency work).
if (process.env.TDOM_TRACE_HTTP) {
  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    if (now - last > 6) console.log(`[http-trace] blocked ${Math.round(now - last - 1)} ms until ${Math.round(now)}`);
    last = now;
  }, 1).unref();
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (process.env.TDOM_TRACE_HTTP) {
    const startedAt = performance.now();
    res.on('finish', () => console.log(
      `[http-trace] ${req.method} ${url.pathname.slice(0, 40)} ${Math.round(startedAt)} +${Math.round(performance.now() - startedAt)} ms`));
  }
  try {
    if (req.method === 'GET' && url.pathname === '/') return serveStatic(res, 'index.html');
    if (req.method === 'GET' && url.pathname.startsWith('/host/web/')) {
      return serveHostWebModule(res, url.pathname.slice('/host/web/'.length));
    }
    if (req.method === 'GET' && url.pathname === '/compare') return serveStatic(res, 'compare.html');
    if (req.method === 'GET' && url.pathname === '/present') return serveStatic(res, 'present.html');
    if (
      req.method === 'GET' &&
      (url.pathname === '/app.js' ||
        url.pathname === '/reset-coordinator.js' ||
        url.pathname === '/opaque-editor-coordinator.js' ||
        url.pathname === '/math-macro-projection.cjs' ||
        url.pathname === '/direct-edit-geometry.js' ||
        url.pathname === '/viewport-math.js' ||
        url.pathname === '/view-anchor.js' ||
        url.pathname === '/slide-steps.js' ||
        url.pathname === '/present-core.js' ||
        url.pathname === '/present.js' ||
        url.pathname === '/present-motion.js' ||
        url.pathname === '/kkbeamer/animation.mjs' ||
        url.pathname === '/kkbeamer/pdf-layers.mjs' ||
        url.pathname === '/source-line-map.js' ||
        url.pathname === '/canonical-anchor-raster.js' ||
        url.pathname === '/style.css' ||
        url.pathname === '/compare.js')
    ) {
      return serveStatic(res, url.pathname.slice(1));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/host/mathlive/')) {
      return serveHostMathLive(res, decodeURIComponent(url.pathname.slice('/host/mathlive/'.length)));
    }
    // vendored Markdown and math for the presenter's notes (present.js noteView)
    if (req.method === 'GET' && url.pathname.startsWith('/notes-vendor/')) {
      return serveStatic(res, url.pathname.slice(1));
    }
    // vendored pdf.js (used by the side-by-side compare page)
    if (req.method === 'GET' && url.pathname.startsWith('/pdfjs/')) {
      return serveStatic(res, url.pathname.slice(1));
    }
    // liveness probe for the status pill: cheap, engine-queue-free, safe to
    // poll every second. A hung/killed server simply stops answering this.
    if (req.method === 'GET' && url.pathname === '/status') {
      res.setHeader('Cache-Control', 'no-store');
      const furniturePending = engine.hfPending;
      return json(res, {
        up: true,
        pid: process.pid,
        boot: BOOT_ID,
        port: PORT,
        ...(openingMirror ? { reopenPreview: 2, reopenState: 2, reopenOutcome: reopening?.outcome } : {}),
        // GET /canonical.pdf?opening=<openRequestId> is answered
        openingPaper: 1,
        busy: engineBusy > 0 || furniturePending,
        queued: engineBusy,
        busyMs: engineBusy > 0 ? Date.now() - engineBusySince : 0,
        mode: engine.mode,
        structuredBootError: engine.structuredBootError ?? null,
        bibliographyError: activeProject.bibliographyError ?? null,
        previewPolicy: engine.previewPolicy,
        rev: engine.rev,
        srcRev: engine.srcRev,
        documentEpoch,
        outer: outerPaper && { key: outerPaper.key, paper: outerPaper.paper, before: outerPaper.before, afterFrom: outerPaper.afterFrom,
          pages: outerPaper.pages, srcRev: outerPaper.srcRev, chapter: outerPaper.chapter },
        unchangedInputEvents: engine.unchangedInputEvents,
        diffStats: engine.diffStats ?? null,
        // preamble edits served without a reboot (tex64-internal #93)
        preamblePatches: engine.preamblePatches ?? 0,
        lastPreamblePatch: engine.lastPreamblePatch ?? null,
        // the last foreground walk, without its per-block rows
        // the last keystroke's phases (engine timer) and its way through the server
        lastEdit: lastReport?.timing ? {
          srcRev: lastReport.srcRev,
          queueMs: lastReport.timing.clientEditAtEpochMs ? lastReport.timing.receivedAtEpochMs - lastReport.timing.clientEditAtEpochMs : null,
          engineMs: lastReport.timing.engineDoneAtEpochMs - lastReport.timing.receivedAtEpochMs,
          // of that: before the engine took the edit (the request queue, the
          // overlay files), and waiting for the chain lock and who held it
          enterMs: lastReport.timing.lock?.entryAtEpochMs
            ? lastReport.timing.lock.entryAtEpochMs - lastReport.timing.receivedAtEpochMs : null,
          lockMs: lastReport.timing.lock?.lockedAtEpochMs
            ? lastReport.timing.lock.lockedAtEpochMs - lastReport.timing.lock.entryAtEpochMs : null,
          heldBy: lastReport.timing.lock?.heldBy ?? null,
          planMs: lastReport.timing.plannedAtEpochMs ? lastReport.timing.plannedAtEpochMs - lastReport.timing.engineDoneAtEpochMs : null,
          sendMs: lastReport.timing.sentAtEpochMs ? lastReport.timing.sentAtEpochMs - lastReport.timing.plannedAtEpochMs : null,
          reportKb: lastReport.timing.reportBytes ? Math.round(lastReport.timing.reportBytes / 1024) : null,
          phases: Object.fromEntries(Object.entries(lastReport.stats ?? {})
            .filter(([key, value]) => /(Ms|Us)$/.test(key) && Number.isFinite(value))
            .map(([key, value]) => (key.endsWith('Us') ? [key.slice(0, -2), Math.round(value / 1000)] : [key.slice(0, -2), Math.round(value)]))),
        } : null,
        lastWalk: engine.lastWalkTrace ? {
          from: engine.lastWalkTrace.from, firstDirty: engine.lastWalkTrace.firstDirty,
          lastDirty: engine.lastWalkTrace.lastDirty, typeset: engine.lastWalkTrace.typeset ?? null,
          stop: engine.lastWalkTrace.stop ?? null, verdict: engine.lastWalkTrace.verdict ?? null,
          ms: engine.lastWalkTrace.ms ?? null,
          skips: (engine.lastWalkTrace.blocks ?? []).filter(([, , f]) => String(f).startsWith('skip>')).map(([k, , f]) => `${k}${f.slice(4)}`),
        } : null,
        progress: engine.progress ?? null,
        // where an edit can resume from, and what the caret pinned
        checkpoints: [...(engine.checkpoints?.keys() ?? [])].sort((x, y) => x - y),
        // the blocks the last edit publishes with its page, and why a walk
        // would start before the edited one (measurement drivers)
        editPage: [...(engine.foregroundRenderIds ?? (Number.isInteger(editPageFocus()) && engine.blocks[editPageFocus()]
          ? new Set([engine.blocks[editPageFocus()].id,
            ...editPageRenderIds(engine.blocks, engine.pages, new Set([engine.blocks[editPageFocus()].id]))]) : []))].map((id) => {
          const idx = engine.blocks.findIndex((b) => b.id === id); const b = engine.blocks[idx];
          return b ? { id, idx, render: !!b.needsRender, rescued: !!b.rescued, galley: !!b.galley,
            stale: !!b.needsRender && (engine.chunkTargetsOf?.(b) ?? []).some((t) => engine.chunks.get(t.key)?.forGalley !== b.galleyHash),
            ckpt: engine.checkpoints.has(idx), held: engine.editHold.includes(idx) || engine.renderHold.has(idx), want: engine.renderWant?.has(id) ?? false,
            chunks: (engine.chunkTargetsOf?.(b) ?? []).map((t) => (engine.chunks.get(t.key) ? (engine.chunks.get(t.key).forGalley === b.galleyHash ? 'fresh' : 'old') : 'none')).join(','), head: String(b.text ?? '').trim().slice(0, 24) } : { id };
        }).sort((x, y) => (x.idx ?? 0) - (y.idx ?? 0)),
        checkpointBudget: engine.maxCheckpoints ?? null,
        // what the budget was measured against: the memory free for this
        // document (boot-root.js), and what one more checkpoint may take (KB)
        memory: { free: engine.memoryFree ?? null, heapKb: checkpointMemoryFloorKb(engine) || null },
        editHold: engine.editHold ?? [],
        // pages the resident layout has right now (async rescues and
        // repaginations move it between edit reports)
        residentPages: engine.pages?.length ?? null,
        opening: !!engine.opening,
        furniture: {
          pending: furniturePending,
        },
        render: {
          queued: [...engine.renderWant.keys()],
          pumping: engine.renderPumping,
          active: [...(engine.rendering ?? [])],
          pids: Object.fromEntries(engine.renderPids ?? []),
          stats: engine.renderStats,
          timings: (engine.renderTimings ?? []).slice(-12),
        },
        rescue: {
          queued: engine.rescueQueue?.size ?? 0,
          pumping: !!engine.rescuePumping,
          disk: engine.isoDiskCache?.stats ?? null,
          realRoot: engine.realRoot?.pid ?? null,
          rootPid: engine.root?.pid ?? null,
          // package-declared breakable boxes sent to the real routine
          // because they did not fit from their entry offset (#88)
          contextRescues: engine.contextRescues ?? 0,
          packageBreakable: engine._packageBreakableRe ? String(engine._packageBreakableRe).split('|').length : 0,
          log: (engine.rescueLog ?? []).slice(-60),
        },
        shipping: engine.shipping?.info?.() ?? null,
        shippingPresentation: lastShipPresentation,
        canonicalAnchorPresentation: lastAnchorPresentation,
        canonicalAnchorInputDiagnostic: lastReport?.canonicalAnchorInputDiagnostic ?? null,
        warm: engine.warmInfo ?? null,
        coldPreviews: engine.coldPreviews ?? 0,
        cold: engine.coldDirty?.size
          ? { pending: [...engine.coldDirty], walk: engine.progress?.phase === 'cold' ? engine.progress : null }
          : null,
        foregroundLeaseMs: engine.foregroundLeaseMs ?? 0,
        authorityDeferred: engine.authorityDeferred ?? false,
        canonical: engine.canonical.info(),
        grid: url.searchParams.has('grid') ? engine.gridInfo?.() ?? null : undefined,
      });
    }
    if (req.method === 'POST' && url.pathname === '/canonical/build-lease/acquire') {
      const body = JSON.parse(await readBody(req));
      const requestId = body?.requestId;
      const binding = buildLeaseBinding(body?.projectRoot, body?.mainFile);
      const ttlMs = body?.ttlMs == null ? undefined : Number(body.ttlMs);
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(requestId) || !binding ||
          ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs < 1_000 || ttlMs > 900_000)) {
        return json(res, { error: 'invalid build lease' }, 400);
      }
      const result = await acquirePreviewBuildLease(engine, {
        requestId, ttlMs, documentReset: () => pendingDocumentReset,
      });
      if (!result.acquired) return json(res, { ok: false, ...result },
        ['lease-busy', 'resident-bootstrap-active'].includes(result.reason) ? 409 : 503);
      const bound = buildLeaseBinding(body.projectRoot, body.mainFile)?.bound === true;
      const identity = bound ? {
        documentEpoch,
        srcRev: engine.srcRev,
        ...engine.canonical.compilationIdentity(engine.getSource()),
      } : null;
      return json(res, {
        ok: true,
        ...result,
        bound,
        reason: bound ? null : 'document-mismatch',
        identity,
      });
    }
    if (req.method === 'POST' && url.pathname === '/canonical/build-lease/release') {
      const body = JSON.parse(await readBody(req));
      if (typeof body?.requestId !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(body.requestId) ||
          typeof body?.token !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.token)) {
        return json(res, { error: 'invalid build lease release' }, 400);
      }
      const result = engine.canonical.releaseBuildLease(body.requestId, body.token);
      return json(res, { ok: result.released, ...result }, result.released ? 200 : 409);
    }
    if (req.method === 'POST' && url.pathname === '/canonical/build-lease/renew') {
      const body = JSON.parse(await readBody(req));
      const ttlMs = body?.ttlMs == null ? undefined : Number(body.ttlMs);
      if (typeof body?.requestId !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(body.requestId) ||
          typeof body?.token !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.token) ||
          ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs < 1_000 || ttlMs > 900_000)) {
        return json(res, { error: 'invalid build lease renewal' }, 400);
      }
      const result = engine.canonical.renewBuildLease(body.requestId, body.token, ttlMs);
      return json(res, { ok: result.renewed, ...result }, result.renewed ? 200 : 409);
    }
    if (req.method === 'POST' && url.pathname === '/canonical/build-import') {
      const body = JSON.parse(await readBody(req));
      const candidate = body?.canonicalBuild;
      if (!candidate || !engine.canonical.ownsBuildLease(candidate.requestId, candidate.token)) {
        return json(res, { ok: false, adopted: false, reason: 'build-lease-mismatch' }, 409);
      }
      if (!currentCanonicalIdentityMatches(body.identity)) {
        return json(res, { ok: false, adopted: false, reason: 'source-identity-changed' }, 409);
      }
      const result = await withEngine(async () => {
        if (!engine.canonical.ownsBuildLease(candidate.requestId, candidate.token) ||
            !currentCanonicalIdentityMatches(body.identity)) {
          return { ok: false, adopted: false, reason: 'source-identity-changed' };
        }
        const source = engine.getSource();
        const rev = engine.srcRev;
        const validation = await validateCanonicalBuildImport({
          candidate,
          projectRoot: activeProject.docDir,
          mainFile: activeProject.file,
          source,
          effectiveProjectInput: (file) => projectInputOverride(file),
        });
        if (!validation.accepted) return { ok: false, adopted: false, reason: validation.reason };
        let prepared = null;
        try {
          prepared = await engine.canonical.prepareBuildGeneration({
            ...validation,
            source,
            rev,
            inputEpoch: engine.canonical.inputEpoch,
            syncInputMap: validation.syncInputMap.map((entry) => ({
              logicalPath: canonicalImportLogicalPath(activeProject, entry.logicalPath),
              recordedPath: entry.recordedPath,
            })),
            inputManifest: (validation.inputManifest ?? []).map((entry) => ({
              logicalPath: contextProjectPath(activeProject, entry.logicalPath),
              sha256: entry.sha256,
            })),
          });
          if (!currentCanonicalIdentityMatches(body.identity) || engine.getSource() !== source || engine.srcRev !== rev) {
            return { ok: false, adopted: false, reason: 'source-identity-changed' };
          }
          // An active document may already have a matching canonical result
          // and therefore no pending job. Create the exact current job while
          // the owner lease still holds every full canonical start.
          engine.canonical.schedule(source, rev);
          const generation = await engine.canonical.commitBuildGeneration(prepared, source, rev);
          prepared = null;
          return {
            ok: true,
            adopted: true,
            id: generation.id,
            rev: generation.rev,
            assumptions: validation.assumptions,
            canonical: engine.canonical.info(),
          };
        } catch (error) {
          return { ok: false, adopted: false, reason: String(error?.message || error) };
        } finally {
          engine.canonical.dropPreparedBuildGeneration(prepared);
        }
      });
      return json(res, result, result.ok ? 200 : 409);
    }
    if (req.method === 'POST' && url.pathname === '/canonical/display-demand') {
      const body = JSON.parse(await readBody(req));
      const validId = id => id == null || typeof id === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(id);
      if (!Number.isSafeInteger(body?.documentEpoch) || !Number.isSafeInteger(body?.srcRev) ||
          body.documentEpoch < 0 || body.srcRev < 0 || !validId(body.demandId) || body.fulfilled != null && typeof body.fulfilled !== 'boolean' ||
          body.residentImpossible != null && typeof body.residentImpossible !== 'boolean' ||
          body.fulfilled === true && !body.demandId) {
        return json(res, { error: 'invalid display demand' }, 400);
      }
      if (pendingDocumentReset || body.documentEpoch !== documentEpoch || body.srcRev !== engine.srcRev) {
        return json(res, { ok: false, stale: true, documentEpoch, srcRev: engine.srcRev }, 409);
      }
      const result = body.fulfilled === true
        ? engine.canonical.fulfillDisplay(body.srcRev, body.documentEpoch, body.demandId)
        : engine.canonical.requestDisplay(body.srcRev, body.documentEpoch, {
            demandId: body.demandId ?? null,
            residentImpossible: body.residentImpossible ?? false,
          });
      // A held ShippingChain replay is the fastest exact answer to a viewer
      // that could not paint the resident pages (tex64-internal #72).
      if (body.fulfilled !== true) engine.noteDisplayDemand?.();
      return json(res, { ok: true, ...result, documentEpoch, srcRev: body.srcRev,
        demandId: body.demandId ?? null, scheduledInMs: engine.canonical.info().scheduledInMs });
    }
    if (req.method === 'POST' && url.pathname === '/ship-presented') {
      const body = JSON.parse(await readBody(req));
      const gen = Number(body.gen);
      const srcRev = Number(body.srcRev);
      const acceptedAt = Number(body.acceptedAt);
      const receivedAt = Number(body.receivedAt);
      const presentedAt = Number(body.presentedAt);
      if (![gen, srcRev, acceptedAt, receivedAt, presentedAt].every(Number.isFinite)) {
        return json(res, { error: 'invalid presentation certificate' }, 400);
      }
      // A late iframe must not overwrite the current generation's proof.
      if (srcRev !== Number(engine.srcRev) || gen !== Number(engine.shipping?.gen)) {
        return json(res, { ok: false, stale: true });
      }
      lastShipPresentation = {
        gen,
        srcRev,
        acceptedAt,
        receivedAt,
        presentedAt,
        engineElapsedMs: Number.isFinite(Number(body.engineElapsedMs))
          ? Number(body.engineElapsedMs)
          : null,
        acceptedToPresentedMs: presentedAt - acceptedAt,
        eventToPresentedMs: presentedAt - receivedAt,
        pages: Array.isArray(body.pages) ? body.pages.map(Number).filter(Number.isInteger) : [],
      };
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/anchor-presented') {
      const body = JSON.parse(await readBody(req));
      const srcRev = Number(body.srcRev);
      const baseGeneration = Number(body.baseGeneration);
      const baseRev = Number(body.baseRev);
      const commitMs = Number(body.commitMs);
      const firstFrameMs = Number(body.firstFrameMs);
      const secondFrameMs = Number(body.secondFrameMs);
      if (![srcRev, baseGeneration, baseRev, commitMs, firstFrameMs, secondFrameMs]
        .every(Number.isFinite) || commitMs < 0 || firstFrameMs < commitMs ||
        secondFrameMs < firstFrameMs || secondFrameMs > 10_000) {
        return json(res, { error: 'invalid canonical anchor presentation certificate' }, 400);
      }
      const currentCanonical = engine.canonical.info();
      if (srcRev !== Number(engine.srcRev) || baseGeneration !== Number(currentCanonical.id) ||
          baseRev !== Number(currentCanonical.rev)) {
        return json(res, { ok: false, stale: true });
      }
      lastAnchorPresentation = {
        srcRev,
        baseGeneration,
        baseRev,
        commitMs,
        firstFrameMs,
        secondFrameMs,
        proofMs: Number.isFinite(Number(body.proofMs)) ? Number(body.proofMs) : null,
        inputToSecondFrameMs: Number.isFinite(Number(body.inputToSecondFrameMs))
          ? Number(body.inputToSecondFrameMs)
          : null,
        pages: Array.isArray(body.pages) ? body.pages.map(Number).filter(Number.isInteger) : [],
        receivedAt: Date.now(),
      };
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/reader') {
      const named = JSON.parse(await readBody(req));
      if (named.leave === true) {
        leaveChapter();
        return json(res, { ok: true });
      }
      const place = readerPlace(named);
      if (!place) return json(res, { error: 'reader requires {filePath, offset}' }, 400);
      moveReader(place);
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/warm') {
      const body = JSON.parse(await readBody(req));
      const offset = Number(body.offset);
      const page = Number(body.page);
      if (!Number.isFinite(offset) && !(Number.isSafeInteger(page) && page > 0)) {
        return json(res, { error: 'warm requires a finite offset or positive page' }, 400);
      }
      const filePath = typeof body.filePath === 'string' ? body.filePath : engine.file;
      const requestedFile = path.resolve(activeProject.docDir, filePath);
      if (Number.isFinite(offset)) {
        anchorFocus = { offset, filePath };
        moveReader({ file: requestedFile, offset });
      }
      const warmProofRequest = ++warmProofRequestSeq;
      const warming = engine.canonical.waitForBuildLease().then(() => {
        if (warmProofRequest !== warmProofRequestSeq) return { status: 'stale' };
        return Number.isFinite(offset)
          ? engine.warmEditOffset(offset, filePath)
          : engine.warmPage(page);
      });
      void warming.then(async (result) => {
        if (warmProofRequest !== warmProofRequestSeq || result?.status !== 'ready' || !Number.isFinite(offset)) return;
        if (engine.warmInfo !== result) return;
        const epoch = documentEpoch;
        const anchorEpoch = terminalAnchorEpoch;
        let prefetch;
        const proofDiagnostics = {};
        try { prefetch = prefetchWarmAnchorProof(offset, filePath, proofDiagnostics); }
        catch { proofDiagnostics.reason = 'prefetch-error'; prefetch = null; }
        if (!prefetch) {
          const unavailable = {
            ...result,
            status: 'proof-unavailable',
            reason: 'anchor-proof-ineligible',
            proofReason: proofDiagnostics.reason ?? 'unknown',
            offset,
            file: requestedFile,
          };
          if (warmProofRequest === warmProofRequestSeq && engine.warmInfo === result) {
            engine.warmInfo = unavailable;
            broadcast({ kind: 'warm', warm: unavailable });
          }
          return;
        }
        const certificate = prefetch.base.certificate;
        const proofing = { ...result, status: 'proofing', offset, file: requestedFile, canonicalId: certificate.id };
        engine.warmInfo = proofing;
        broadcast({ kind: 'warm', warm: proofing });
        const [candidates, paintPages] = await Promise.all([
          prefetch.rawCandidates.catch(() => null),
          prefetch.paintPages.catch(() => null),
        ]);
        if (warmProofRequest !== warmProofRequestSeq || engine.warmInfo !== proofing) return;
        const currentCertificate = engine.canonical.generationCertificate(certificate.id);
        const currentCanonical = engine.canonical.info();
        if (documentEpoch !== epoch || terminalAnchorEpoch !== anchorEpoch ||
            engine.srcRev !== result.sourceRev || engine.canonical.inputEpoch !== certificate.inputEpoch ||
            currentCanonical.id !== certificate.id || currentCanonical.rev !== certificate.rev ||
            currentCertificate?.rev !== certificate.rev || currentCertificate?.pdfHash !== certificate.pdfHash ||
            currentCertificate?.synctexHash !== certificate.synctexHash) {
          const stale = { ...proofing, status: 'proof-unavailable', reason: 'proof-identity-stale' };
          engine.warmInfo = stale;
          broadcast({ kind: 'warm', warm: stale });
          return;
        }
        const completed = {
          ...result,
          ...warmCanonicalProofOutcome(candidates, paintPages),
          offset,
          file: requestedFile,
          canonicalId: certificate.id,
        };
        engine.warmInfo = completed;
        broadcast({ kind: 'warm', warm: completed });
      }, (error) => {
        const failed = { status: 'error', message: error?.message ?? String(error), offset, file: requestedFile };
        if (warmProofRequest === warmProofRequestSeq) {
          engine.warmInfo = failed;
          broadcast({ kind: 'warm', warm: failed });
        }
      });
      return json(res, { scheduled: true, srcRev: engine.srcRev });
    }
    if (req.method === 'POST' && url.pathname === '/reopen' && openingMirror) {
      const body = JSON.parse(await readBody(req));
      const session = reopening;
      if (!session || session.stream !== body.stream) return json(res, { waiting: true });
      const ready = await session.receive(body);
      return json(res, { ready: ready && session === reopening && !session.closed });
    }
    if (req.method === 'GET' && url.pathname === '/doc') {
      if (openingMirror && (pendingDocumentReset || !lastReport || reopening?.failed ||
          reopening?.resident)) {
        return json(res, { opening: reopening?.surface() }, 503);
      }
      if (openingMirror && req.headers['x-tdom-reopen'] === '1') return json(res, { ...docPayload(), guarded: true });
      return json(res, docPayload());
    }
    if (req.method === 'GET' && url.pathname === '/templates') return json(res, listTemplates());
    if (req.method === 'POST' && url.pathname === '/templates') {
      const body = JSON.parse(await readBody(req));
      const saved = saveCustomTemplate(body);
      return json(res, saved, 201);
    }
    if (req.method === 'POST' && url.pathname === '/assets') {
      const body = JSON.parse(await readBody(req));
      const saved = saveUploadedAsset(body);
      return json(res, saved, 201);
    }
    if (req.method === 'GET' && url.pathname === '/texfiles') return json(res, listUploadedTexFiles());
    if (req.method === 'GET' && url.pathname.startsWith('/texfiles/')) {
      return json(res, readUploadedTexFile(decodeURIComponent(url.pathname.slice('/texfiles/'.length))));
    }
    if (req.method === 'POST' && url.pathname === '/texfiles') {
      const body = JSON.parse(await readBody(req));
      const saved = saveUploadedTexFile(body);
      return json(res, saved, 201);
    }
    if (req.method === 'POST' && url.pathname === '/ai-preview') {
      const body = JSON.parse(await readBody(req));
      const preview = await compilePreviewPdf(body.source);
      return json(res, preview, 201);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/ai-preview/')) {
      return serveAiPreview(res, decodeURIComponent(url.pathname.slice('/ai-preview/'.length)));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
      return serveAsset(res, decodeURIComponent(url.pathname.slice('/assets/'.length)));
    }
    if (req.method === 'GET' && url.pathname === '/dom') {
      // Source and block ranges mutate at different points of an async
      // edit. Snapshot them together after the queued mutation completes.
      domInterestUntil = Date.now() + 5_000;
      const wantRev = Number(url.searchParams.get('srcRev'));
      if (url.searchParams.has('printedEpoch') && Number(url.searchParams.get('printedEpoch')) === documentEpoch) {
        const printed = wantRev === firstPaperDom?.srcRev ? firstPaperDom :
          domEarlier.findLast(parts => parts.epoch === documentEpoch && parts.srcRev === wantRev);
        if (printed && wantRev !== engine.srcRev) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(printed.body);
        }
      }
      const baseRev = url.searchParams.has('base') ? Number(url.searchParams.get('base')) : NaN;
      const send = (parts) => {
        const body = domDeltaBody(parts, baseRev) ?? parts.body;
        domServed = parts;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(body);
      };
      if (Number.isSafeInteger(wantRev) && domCache?.srcRev === wantRev && domCache.epoch === documentEpoch &&
          (!domCache.dirty || engineBusy > 0)) {
        return send(domCache.parts);
      }
      const trace = process.env.TDOM_TRACE_HTTP ? [performance.now()] : null;
      const payload = await withEngine(() => { trace?.push(performance.now()); const built = domPayload(); trace?.push(performance.now()); return built; });
      // a revision asked for by number is kept: the next one is sent as a change from it
      if (Number.isSafeInteger(wantRev) && payload.srcRev === wantRev && payload.srcRev === engine.srcRev &&
          payload.documentEpoch === documentEpoch) {
        const parts = rememberDom(payload);
        trace?.push(performance.now());
        send(parts);
        if (trace) {
          trace.push(performance.now());
          console.log(`[http-trace] /dom queue ${(trace[1] - trace[0]).toFixed(1)} payload ${(trace[2] - trace[1]).toFixed(1)} ` +
            `serialize ${(trace[3] - trace[2]).toFixed(1)} delta+send ${(trace[4] - trace[3]).toFixed(1)} ms`);
        }
        return;
      }
      return json(res, payload);
    }
    if (req.method === 'POST' && url.pathname === '/synctex') {
      const body = JSON.parse(await readBody(req));
      const page = Number(body.page), x = Number(body.x), y = Number(body.y);
      const renderer = engine.canonical;
      const mapsDisplayedPaper = Number.isSafeInteger(body.displayedSourceRev);
      const id = body.id != null ? Number(body.id) : mapsDisplayedPaper ? null : renderer.info().id;
      const canonicalSource = path.join(renderer.workDir, 'canon.tex');
      const bibliography = path.join(renderer.workDir, 'canon.bbl');
      const epoch = documentEpoch;
      const root = path.resolve(activeProject.filePath);
      const behind = () => mapsDisplayedPaper &&
        (body.displayedSourceRev !== engine.srcRev || !renderer.sourceMatches(engine.getSource(), id));
      const invalidPaper = () => epoch !== documentEpoch || renderer !== engine.canonical || pendingDocumentReset;
      const unavailable = () => json(res, { reason: 'paper-unavailable' }, 404);
      if (invalidPaper() || body.documentEpoch != null && body.documentEpoch !== epoch ||
          body.boot != null && body.boot !== BOOT_ID) return unavailable();
      if (body.fallback === true && body.documentEpoch === epoch) {
        return json(res, { file: root, line: 1, column: 1 });
      }
      if (!Number.isSafeInteger(id) || id < 1 || !renderer.generationCertificate(id)) return unavailable();

      const resolveFile = (candidate) => {
        let file = path.resolve(candidate);
        if (file === canonicalSource) return root;
        if (activeProject.overlayDir && isPathInside(activeProject.overlayDir, file)) {
          file = path.join(activeProject.docDir, path.relative(activeProject.overlayDir, file));
        }
        return isPathInside(activeProject.docDir, file) ? file : null;
      };
      const inputFile = file => file === root ? canonicalSource : file;
      const point = { renderer, page, x, y, id };
      const translate = (file, line, options, extra) => {
        const current = activeSourceText(file);
        const previous = renderer.syncSource(id, inputFile(file));
        if (current == null || previous == null) return unavailable();
        const location = renderer.mapSyncLocation(id, inputFile(file), current, line, {
          ...options,
          get block() { return compiledSourceBlock(previous, line); },
        });
        if (!location) return unavailable();
        return json(res, { file, ...location, lineText: current.split(/\r\n?|\n/)[location.line - 1],
          ...extra, mappedSourceRev: engine.srcRev });
      };
      const verticalReply = async vertical => {
        const hit = vertical.hit;
        if (invalidPaper()) return unavailable();
        if (!hit) return json(res, { error: 'source location not found', reason: 'unreadable' }, 404);
        const file = resolveFile(hit.file);
        if (!file) return unavailable();
        const anchor = { page, x, y, box: hit.box, direction: 'tate' };
        const extra = { anchor, anchors: [anchor], direction: 'tate', refinedByText: true };
        if (behind()) {
          await renderer.syncSourcesFor(id);
          if (invalidPaper()) return unavailable();
          return translate(file, hit.line, { column: 1, ...hit.context }, extra);
        }
        return json(res, { file, line: hit.line, column: 1, lineText: activeSourceLine(file, hit.line), ...extra });
      };
      const tryRetainedVertical = async () => {
        const vertical = await renderer.verticalSourceAtPoint(point);
        if (invalidPaper()) return unavailable();
        if (vertical?.onInk) return verticalReply(vertical);
        return null;
      };

      let retained = behind();
      if (!retained && (engine.tateExact || engine.blocks.some(block => block.galley?.tdomTate))) {
        const rootSource = engine.getSource();
        const vertical = await renderer.verticalSourceAtPoint({
          ...point, rootSource, tateBody: engine.getGeometry()?.writingDirection === 'tate',
          inputs: [{ file: canonicalSource, source: rootSource },
            ...[...engine.includes].filter(([file]) => isPathInside(activeProject.docDir, file))
              .map(([file, entry]) => ({ file, source: entry.text }))],
        });
        if (invalidPaper()) return unavailable();
        retained = behind();
        if (vertical && !retained) return verticalReply(vertical);
      }
      if (retained) {
        const reply = await tryRetainedVertical();
        if (reply !== null) return reply;
      }

      const outside = () => json(res, { error: 'source location is outside the project' }, 404);
      // (what the copy records at the clicked word, read from its cached
      // sheet before the copy is asked: a click it cannot answer costs no
      // more lookups, Astra r19)
      let copied = null;
      const hit = await renderer.reverseSync({ ...point, beforeCopy: async () => {
        const printed = await printedWordAt(point);
        if (!syncWord(printed?.word.text)) return false;
        const evidence = await renderer.copyLineEvidence({ id, page, word: printed.word, boxes: printed.boxes, click: { x, y } });
        if (!evidence?.typeset || !evidence.before.length || !evidence.after.length || !evidence.words?.length) return false;
        const at = resolveFile(evidence.after[0].file), line = evidence.after[0].line;
        if (!at || at !== root && !/\.tex$/i.test(at)) return false;
        const named = item => !!item && resolveFile(item.file) === at && item.line === line;
        if (!evidence.after.every(named) || named(evidence.pageBreak)) return false;
        copied = { printed, evidence, file: at, line };
        return true;
      } });
      if (invalidPaper()) return unavailable();
      if (!hit) return json(res, { error: 'source location not found' }, 404);
      // (an answer outside the project, where the copy was not asked or
      // answered outside too, is no answer, as before the copy)
      if (!resolveFile(hit.file) && path.resolve(hit.file) !== bibliography) return outside();
      // An answer of the SyncTeX copy without form sheets (canonical.js
      // reverseSync, `viaCopy`) is taken only where the copy shows that a
      // line of a .tex file of the project printed the clicked word where it
      // was clicked; anything else is answered as before the copy was asked
      // (404, #149). Never the bibliography: a .bbl line names its .bib entry
      // only by the \bibitem above it. The copy shows it (canonical.js
      // copyLineEvidence) where
      // - it typesets the word (a form draws its words without a record),
      // - both spaces beside the word have records, in an hbox that holds the
      //   clicked point: the one after names the answer's line, the one before
      //   names it too, or, where the word starts that line in the source, a
      //   line above it in the same file (TeX gives a space the line it reads
      //   it on; before such a word that is the end of the line before),
      // - that line is not the line the page broke at (all the output routine
      //   sets gets that line: a running head or foot, as text or form),
      // - and the printed words around the click stand on that line, at no
      //   place on another line of its source paragraph (from blank line to
      //   blank line, widened to every group, {…} or […], that opens or closes
      //   in it). TeX sets an argument (a caption, a footnote, a \parbox, the
      //   [...] of \twocolumn, both arguments of a macro) when it has read all
      //   of it, and gives every space in it the line it ends on; the words
      //   decide which of its lines printed the word, or no answer. The words
      //   are those TeX set next to the clicked one, as the copy's boxes show
      //   (copyLineEvidence `words`: on its line of its paragraph, column,
      //   \parbox or cell, never across a gutter, another box or a gap wider
      //   than a space): the clicked one and two on each side on its line,
      //   and more, one side then the other, while they stand at more than
      //   one place (from up to two lines above and below, a word hyphenated
      //   at a line's end joined again, at most 40 words; a word that stands
      //   nowhere ends that side). Source words that meet at a
      //   group or a command stand for one printed word or two, as the print
      //   may have them (syncCopyItems). A paragraph with a line the words
      //   cannot be compared with (an accent, \cite, a macro of the project,
      //   math) is no answer, unless that line is the answer's.
      // Astra r11–r24: a letterhead drawn by a form got \newpage, a body line
      // naming it too, or a bibliography entry; a running head typed in
      // \fancyhead got the line breaking the page; a word got another line
      // where the same words were printed (a hyphenated word, the end of a
      // paragraph after \index or \label, another sentence of the same
      // caption, of \twocolumn[...], of the other argument of a macro, a
      // sentence spelling café as caf\'e, or the Gazette's as
      // \emph{Gazette}'s, or words read on across a gutter into the \parbox
      // beside it); a click between two lines got the line above.
      // (source lines as the generation compiled them)
      const compiledLines = new Map();
      const sourceLines = (candidate) => {
        if (!compiledLines.has(candidate)) {
          compiledLines.set(candidate, renderer.syncSource(id, inputFile(candidate))?.split(/\r\n?|\n/));
        }
        return compiledLines.get(candidate);
      };
      const sourceLine = (candidate, line) => sourceLines(candidate)?.[line - 1] ?? '';
      const copyConfirms = (target, text) => {
        const { printed, evidence } = copied;
        const inFile = item => !!item && resolveFile(item.file) === target.file;
        const named = item => inFile(item) && item.line === target.line;
        const sourceAt = line => text[line - 1] ?? '';
        const edge = line => line < 1 || line > text.length || /\\(?:begin|end)\s*\{document\}/.test(sourceAt(line));
        const blank = line => !/\S/.test(sourceAt(line));
        const items = new Map();
        const itemsAt = line => {
          if (!items.has(line)) items.set(line, syncCopyItems(sourceAt(line)));
          return items.get(line);
        };
        let first = target.line, last = target.line;
        for (let guard = 0; ; guard += 1) {
          if (guard > 400) return false;
          while (!edge(first - 1) && !blank(first - 1)) first -= 1;
          while (!edge(last + 1) && !blank(last + 1)) last += 1;
          const depth = { brace: 0, bracket: 0 }, least = { brace: 0, bracket: 0 };
          for (let line = first; line <= last; line += 1) {
            for (const item of itemsAt(line)) {
              for (const kind of ['brace', 'bracket']) {
                if (!item[kind]) continue;
                depth[kind] += item[kind];
                least[kind] = Math.min(least[kind], depth[kind]);
              }
            }
          }
          const up = least.brace < 0 || least.bracket < 0;
          const down = depth.brace > least.brace || depth.bracket > least.bracket;
          if (!up && !down) break;
          if (up && edge(first - 1) || down && edge(last + 1)) return false;
          if (up) first -= 1;
          if (down) last += 1;
        }
        const lines = [];
        for (let line = first; line <= last; line += 1) {
          if (line !== target.line && itemsAt(line).some(item => item.unsure)) return false;
          lines.push({ line, items: itemsAt(line) });
        }
        const units = syncCopyStream(lines);
        // (the printed words TeX set next to the clicked one, from up to two
        // lines above to two below, a word hyphenated at a line's end joined
        // with its rest: row 0 is the clicked word's line)
        const words = [];
        for (const { box, row: place, first, last: end } of evidence.words) {
          const word = syncWord(box.text), last = words.at(-1);
          if (!word) continue;
          if (first && last?.hyphen && last.to === place - 1) {
            Object.assign(last, { word: last.word + word, to: place, hyphen: false, clicked: last.clicked || box === printed.word });
            continue;
          }
          words.push({ word, from: place, to: place, clicked: box === printed.word,
            hyphen: end && /[-\u2010]$/.test(box.text) });
        }
        const at = words.findIndex(item => item.clicked);
        const placesOf = (from, to) => syncContextPlaces(units, words.slice(from, to + 1).map(item => item.word), at - from);
        const settled = found => found.every(place => !place.marked && place.lines.length === 1 && place.lines[0] === target.line);
        // (two words each side on its own line, then more, from the lines
        // around it too)
        let from = at, to = at;
        while (from > 0 && at - from < 2 && words[from - 1].to >= 0) from -= 1;
        while (to < words.length - 1 && to - at < 2 && words[to + 1].from <= 0) to += 1;
        let places = placesOf(from, to);
        for (let side = 0, open = [true, true]; places.length && !settled(places); side = 1 - side) {
          if (!open[0] && !open[1]) return false;
          if (!open[side]) continue;
          const [wider, further] = side ? [from, to + 1] : [from - 1, to];
          const next = wider >= 0 && further < words.length && further - wider < 40 ? placesOf(wider, further) : [];
          if (next.length) [from, to, places] = [wider, further, next];
          else open[side] = false;
        }
        if (!places.length) return false;
        return evidence.before.every(item => named(item) ||
          places.every(place => place.opens) && inFile(item) && item.line < target.line);
      };
      // (checked before anything else is asked, on the one line the records
      // after the word name; the refinement below must keep that line)
      if (hit.viaCopy) {
        if (path.resolve(hit.file) === bibliography || !copied) return outside();
        await renderer.syncSourcesFor(id);
        if (invalidPaper()) return unavailable();
        if (!copyConfirms(copied, sourceLines(copied.file) ?? [])) return outside();
      }
      const anchors = await renderer.forwardSyncAll({ file: hit.file, line: hit.line, column: hit.column, id });
      if (invalidPaper()) return unavailable();
      const distance = ({ box }) => {
        const dx = x < box.left ? box.left - x : x > box.right ? x - box.right : 0;
        const dy = y < box.top ? box.top - y : y > box.bottom ? y - box.bottom : 0;
        return dx * dx + dy * dy;
      };
      const anchor = anchors.filter(item => item.page === page).sort((a, b) => distance(a) - distance(b))[0] ??
        anchors[0] ?? null;
      const file = resolveFile(hit.file);
      if (path.resolve(hit.file) === bibliography) {
        const sources = await renderer.syncSourcesFor(id);
        if (invalidPaper()) return unavailable();
        const text = sources?.get(bibliography);
        const location = text && bibliographySourceLocation(text, hit.line);
        if (location) return json(res, { ...location, anchor, anchors, ...(behind() && { mappedSourceRev: engine.srcRev }) });
      }
      if (!file) return outside();

      const context = await wordsAtPaperPoint(point);
      if (invalidPaper()) return unavailable();
      if (mapsDisplayedPaper) await renderer.syncSourcesFor(id);
      if (invalidPaper()) return unavailable();
      const args = { ...point, hit: { file, line: hit.line }, resolveFile, context,
        ...(mapsDisplayedPaper && { sourceLine }) };
      const refined = await refineSyncHitByWords(args).catch(() => null);
      if (invalidPaper()) return unavailable();
      // (a `viaCopy` answer: the line after the refinement must be the one
      // checked above)
      if (hit.viaCopy && ((refined?.file ?? file) !== copied.file || (refined?.line ?? hit.line) !== copied.line)) {
        return outside();
      }
      if (!behind()) {
        const line = refined?.line ?? hit.line, target = refined?.file ?? file;
        return json(res, { file: target, line, column: refined ? 1 : hit.column,
          lineText: (mapsDisplayedPaper ? sourceLine : activeSourceLine)(target, line),
          anchor, anchors, ...(refined && { refinedByText: true }) });
      }
      if (!retained) {
        const reply = await tryRetainedVertical();
        if (reply !== null) return reply;
      }
      return translate(refined?.file ?? file, refined?.line ?? hit.line, {
        column: refined ? 1 : hit.column, ...context,
      }, { anchor, anchors, ...(refined && { refinedByText: true }) });
    }
    if (req.method === 'POST' && url.pathname === '/synctex/jump') {
      const body = JSON.parse(await readBody(req));
      const epoch = documentEpoch, rev = engine.srcRev;
      const file = canonicalInputForProjectFile(body.file);
      const line = Number(body.line);
      if (!file || !Number.isSafeInteger(line) || line < 1) return json(res, { error: 'invalid source location' }, 400);
      // No answer says why (`reason`), so a host can tell "this line typesets
      // nothing" from "cannot tell":
      //   'pending'      no pass of this source revision yet (ask again)
      //   'failed'       the pass of this source revision failed
      //   'no-ink'       the current pass typeset nothing for this line
      //   'not-an-input' the current pass did not read this file (as it is)
      //   'unreadable'   the file, or the pass's SyncTeX or PDF text, could not be read
      const pending = () => ({ pending: true, reason: 'pending', documentEpoch, srcRev: engine.srcRev });
      if (pendingDocumentReset || engineBusy || Number(body.documentEpoch) !== epoch || Number(body.srcRev) !== rev) {
        return json(res, pending());
      }
      const rootSource = engine.getSource();
      const projectFile = path.resolve(activeProject.docDir, body.file);
      let source = projectFile === path.resolve(activeProject.filePath) ? rootSource : projectInputOverride(projectFile);
      if (source == null) {
        try { source = readFileSync(projectFile, 'utf8'); } catch { return json(res, { found: false, reason: 'unreadable' }); }
      }
      const why = {};
      engine.navigationPending = (engine.navigationPending ?? 0) + 1;
      let hit;
      try {
        hit = await engine.canonical.jumpToSource({ file, line, source, rootSource, rev, why, verticalWriting: engine.tateExact });
      } finally {
        engine.navigationPending--;
      }
      if (documentEpoch !== epoch || engine.srcRev !== rev || engineBusy || pendingDocumentReset) return json(res, pending());
      if (hit) return json(res, { ...hit, documentEpoch: epoch });
      const failed = engine.canonical.info().errorRev === rev;
      // (`pending` keeps its meaning for the viewer: a pass of the root's
      // current text is still to come. A pass behind only on another input
      // is 'pending' by reason, as it is still to come too.)
      const waiting = !failed && !engine.canonical.sourceMatches(rootSource);
      const reason = waiting ? 'pending' : failed ? 'failed'
        : why.reason === 'not-current' ? 'pending' : why.reason ?? 'unreadable';
      return json(res, { pending: waiting, reason, documentEpoch, srcRev: engine.srcRev });
    }
    if (req.method === 'POST' && url.pathname === '/synctex/forward') {
      const body = JSON.parse(await readBody(req));
      const locations = Array.isArray(body.locations) ? body.locations.slice(0, 24) : [];
      const id = body.id == null ? null : Number(body.id);
      const groups = await Promise.all(locations.map((location) => validatedForwardSyncAll(location, id)));
      return json(res, {
        results: groups.flatMap((items, locationIndex) =>
          items.map((item) => ({ ...item, locationIndex })))
      });
    }
    // The root's text with the slide map of that very text: what a viewer
    // needs to move a frame as one exact replacement (web/slide-steps.js
    // moveFrame). Answered only while the exact paper is of the current
    // source and its frames pair with the source's lines.
    if (req.method === 'GET' && url.pathname === '/slides/source') {
      res.setHeader('Cache-Control', 'no-store');
      const rootSource = engine.getSource();
      const slides = engine.canonical.slideMap();
      const current = !pendingDocumentReset && slides?.rev === engine.srcRev && engine.canonical.sourceMatches(rootSource);
      if (!slides || !current || !slides.sourcePaired) {
        return json(res, { reason: !slides ? 'not-slides' : !current ? 'pending' : 'unpaired' }, 409);
      }
      return json(res, { file: activeProject.filePath, text: rootSource, srcRev: engine.srcRev, documentEpoch, slides });
    }
    if (req.method === 'GET' && url.pathname === '/canonical/slides') {
      res.setHeader('Cache-Control', 'no-store');
      const id = url.searchParams.get('c');
      const slides = engine.canonical.slideMap(id ? Number(id) : null);
      // (`file`: the root the frames' lines are lines of, for a viewer that shows a frame's source)
      return json(res, slides ? { ...slides, file: activeProject.filePath } : { frames: [] }, slides ? 200 : 404);
    }
    if (req.method === 'GET' && url.pathname === '/canonical/text') {
      const id = url.searchParams.get('c');
      const pages = await engine.canonical.pageTexts(id ? Number(id) : null);
      if (!pages) return json(res, { pages: [] }, 404);
      return json(res, { pages });
    }
    if (req.method === 'GET' && url.pathname === '/canonical/glyphs') {
      const id = Number(url.searchParams.get('c'));
      const page = Number(url.searchParams.get('page'));
      const glyphs = await engine.canonical.pageEditGlyphs(id, page);
      return json(res, { id, page, glyphs: glyphs ?? [] }, glyphs ? 200 : 404);
    }
    if (req.method === 'POST' && url.pathname === '/canonical/source-boxes') {
      const body = JSON.parse(await readBody(req));
      const epoch = documentEpoch;
      if (Number(body.documentEpoch) !== epoch) return json(res, { boxes: [] }, 404);
      const file = canonicalInputForProjectFile(body.file);
      const id = Number(body.id), page = Number(body.page);
      const boxes = file ? await engine.canonical.sourceEditBoxes({
        file, id, page, startLine: Number(body.startLine), endLine: Number(body.endLine), wholePage: body.wholePage === true,
      }) : null;
      if (documentEpoch !== epoch) return json(res, { boxes: [] }, 404);
      return json(res, { id, page, documentEpoch: epoch, boxes: boxes ?? [] }, boxes ? 200 : 404);
    }
    if (req.method === 'GET' && url.pathname === '/canonical/boxes') {
      const id = url.searchParams.get('c');
      const page = url.searchParams.get('page');
      const pages = await engine.canonical.pageTextBoxes(id ? Number(id) : null, page === null ? null : Number(page));
      if (!pages) return json(res, { pages: [] }, 404);
      return json(res, { pages });
    }
    // canonical exact pages: lazy per-page SVG of the real lualatex PDF.
    // The client pins the compile id via ?c=<id>. The latest few generations
    // remain addressable while a decoded old page is still presented; only a
    // pruned/unknown id returns 404.
    if (req.method === 'GET' && url.pathname.startsWith('/canonical/')) {
      const n = Number(url.pathname.slice('/canonical/'.length).replace(/\.svg$/, ''));
      const id = url.searchParams.get('c');
      const svg = await engine.canonical.pageSVG(n, id).catch(() => null);
      if (!svg) {
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        return res.end('no canonical page');
      }
      const shown = await paperSvgResponse(svg, url);
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml',
        // Compile IDs restart with each local engine process, while the same
        // localhost origin is reused. Disk-caching c=1 could otherwise show
        // another document after a restart.
        'Cache-Control': 'no-store',
      });
      return res.end(shown);
    }
    if (req.method === 'POST' && url.pathname === '/outer') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const was = outerPaper;
        const paper = setOuterPaper(body.clear === true ? null : body);
        chapterMoved(was, paper);
        return json(res, { ok: true, key: paper?.key ?? null });
      } catch (error) {
        return json(res, { error: error.message }, 400);
      }
    }
    if (req.method === 'GET' && url.pathname === '/outer/sides') {
      // (what app.js showBuildFrame may take from beside the text column)
      const paper = outerPaper, geo = engine.geometry;
      if (!paper || !geo || url.searchParams.get('k') !== paper.key) return json(res, { sheets: [] }, 404);
      const margins = [geo.oddsidemargin ?? 0, geo.twoside ? geo.evensidemargin ?? geo.oddsidemargin ?? 0 : geo.oddsidemargin ?? 0];
      const left = 72 + Math.min(...margins), right = 72 + Math.max(...margins) + geo.textwidth;
      const top = 72 + (geo.topmargin ?? 0) + (geo.headheight ?? 0) + (geo.headsep ?? 0);
      paper.around ??= aroundText(paper.pdf, { from: paper.before + 1, to: paper.afterFrom - 1, pages: paper.pages },
        { left, right, top, bottom: top + geo.textheight }).catch(() => ({ sheets: [], over: {}, said: {}, offset: null }));
      // (`stale`: the chapter was saved after that Build)
      let stale = false;
      try { stale = statSync(path.resolve(activeProject.sourceDir, paper.chapter)).mtimeMs > statSync(paper.pdf).mtimeMs; } catch { /* no such chapter here */ }
      return json(res, { ...await paper.around, left, right, stale });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/outer/')) {
      const sheet = Number(url.pathname.slice('/outer/'.length).replace(/\.svg$/, ''));
      const file = [outerPaper?.key, outerPaper?.paper].includes(url.searchParams.get('k')) ? await outerPageSvg(sheet).catch(() => null) : null;
      if (!file) {
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        return res.end('no outer page');
      }
      // the key names the Build paper by its bytes' time and size
      const shown = await shownPicture(readFileSync(file, 'utf8'));
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'private, max-age=86400' });
      return res.end(shown);
    }
    if (req.method === 'GET' && url.pathname === '/ship-source-rows') {
      const chain = engine.shipping, gen = Number(url.searchParams.get('g')), rev = Number(url.searchParams.get('r'));
      const page = Number(url.searchParams.get('page'));
      const current = () => chain && engine.shipping === chain && chain.gen === gen && engine.shipGenRev.get(gen) === rev;
      if (!current() || !Number.isSafeInteger(page) || page < 1) return json(res, { rows: [] }, 404);
      if (chain.editRowGen !== gen) {
        chain.editRowGen = gen;
        chain.editRowPages = new Map();
      }
      const pages = chain.editRowPages;
      if (!pages.has(page)) {
        pages.set(page, chain.editSourceRows(page).catch(() => null));
        if (pages.size > 4) pages.delete(pages.keys().next().value);
      }
      const rows = await pages.get(page);
      return current() && rows ? json(res, { rows }) : json(res, { rows: [] }, 404);
    }
    if (req.method === 'GET' && url.pathname === '/ship-glyphs') {
      const chain = engine.shipping;
      const gen = Number(url.searchParams.get('g')), rev = Number(url.searchParams.get('r'));
      const page = Number(url.searchParams.get('page'));
      if (!chain || engine.shipGenRev.get(gen) !== rev || !Number.isInteger(page) || page < 1)
        return json(res, { glyphs: [] }, 404);
      // (the current generation's page, or one an overtaken replay showed)
      const pdf = chain.pdfOfWavePage(gen, page);
      if (!pdf || !existsSync(pdf)) return json(res, { glyphs: [] }, 404);
      chain.editGlyphCache ??= new Map();
      const key = `${pdf}\n${page}`;
      if (!chain.editGlyphCache.has(key)) {
        chain.editGlyphCache.set(key, engine.canonical.pdfEditGlyphs(readFileSync(pdf), page).catch(() => null));
        while (chain.editGlyphCache.size > 16) chain.editGlyphCache.delete(chain.editGlyphCache.keys().next().value);
      }
      const glyphs = await chain.editGlyphCache.get(key);
      if (engine.shipping !== chain || chain.pdfOfWavePage(gen, page) !== pdf || engine.shipGenRev.get(gen) !== rev || !glyphs) return json(res, { glyphs: [] }, 404);
      return json(res, { glyphs });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/ship/')) {
      const n = Number(url.pathname.slice('/ship/'.length).replace(/\.svg$/, ''));
      const requestedGen = Number(url.searchParams.get('g'));
      const requestedRev = Number(url.searchParams.get('r'));
      const currentGen = Number(engine.shipping?.gen);
      const currentRev = Number(engine.shipGenRev?.get?.(currentGen));
      const generationMatches = Number.isFinite(requestedGen) && requestedGen === currentGen &&
        Number.isFinite(requestedRev) && requestedRev === currentRev;
      // (pages an overtaken replay showed: of its own generation and revision)
      const overtakenPdf = !generationMatches && Number.isFinite(requestedGen) && Number.isFinite(requestedRev) &&
        engine.shipGenRev?.get?.(requestedGen) === requestedRev
        ? engine.shipping?.pdfOfWavePage(requestedGen, n) ?? null
        : null;
      // (of the current generation: the pages a replay showed ahead of its
      // wave come from the PDF they were shown from, #settleCut)
      const svg = engine.shipping && generationMatches
        ? await engine.shipping.pageSVG(n, engine.shipping.pdfOfWavePage(requestedGen, n)).catch(() => null)
        : overtakenPdf ? await engine.shipping.pageSVG(n, overtakenPdf).catch(() => null) : null;
      if (!svg) {
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        return res.end('no shipped page');
      }
      const shown = await paperSvgResponse(svg, url);
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 'no-store',
      });
      return res.end(shown);
    }
    if (req.method === 'GET' && url.pathname === '/chunk-glyphs') {
      const key = url.searchParams.get('key');
      const version = Number(url.searchParams.get('v'));
      const requestedEpoch = url.searchParams.get('e');
      if (requestedEpoch != null && Number(requestedEpoch) !== documentEpoch) return json(res, { glyphs: [] }, 404);
      const chunk = engine.chunks.get(key);
      if (!chunk || chunk.v !== version) return json(res, { glyphs: [] }, 404);
      chunk.editGlyphs ??= (chunk.editCanonicalId != null
        ? engine.canonical.pageEditGlyphs(chunk.editCanonicalId, chunk.editPage)
        : chunk.editPdf ? engine.canonical.pdfEditGlyphs(chunk.editPdf, chunk.editPage) : Promise.resolve(null))
        .catch(() => null);
      const raw = await chunk.editGlyphs;
      if (!raw || engine.chunks.get(key) !== chunk) return json(res, { glyphs: [] }, 404);
      const dx = chunk.editX ?? 0, dy = chunk.editY ?? 0;
      return json(res, { documentEpoch, width: chunk.wBp, height: chunk.hBp, glyphs: raw.map(g => ({ ...g, left: g.left - dx, right: g.right - dx,
        top: g.top - dy, bottom: g.bottom - dy, baseline: g.baseline - dy })) });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/chunk/')) {
      const id = decodeURIComponent(url.pathname.slice('/chunk/'.length)).replace(/\.svg$/, '');
      const requestedVersion = url.searchParams.get('v');
      if (requestedVersion != null && Number(requestedVersion) !== engine.chunks.get(id)?.v) {
        return json(res, { error: 'superseded chunk' }, 404);
      }
      const svg = engine.getChunkSVG ? engine.getChunkSVG(id) : null;
      if (!svg) {
        res.writeHead(404);
        return res.end('unknown chunk');
      }
      // A chunk's pixels change under a stable block id, but never under one
      // version of it: named with this process and this document as well,
      // the picture is the same forever. A page re-staged for a keystroke
      // then takes its unchanged pictures (every code box on it) from the
      // browser instead of asking for each again.
      const requestedDocument = url.searchParams.get('e');
      if (requestedDocument != null && Number(requestedDocument) !== documentEpoch) {
        return json(res, { error: 'superseded chunk' }, 404);
      }
      const immutable = requestedVersion != null && requestedDocument != null && url.searchParams.get('b') === BOOT_ID;
      const shown = await shownPicture(svg);
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml',
        'Cache-Control': immutable ? 'private, max-age=31536000, immutable' : 'no-cache',
      });
      return res.end(shown);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/font/')) {
      const key = decodeURIComponent(url.pathname.slice('/font/'.length));
      const body = engine.getFontFile ? engine.getFontFile(key) : null;
      if (!body) {
        res.writeHead(404);
        return res.end('unknown font');
      }
      const type = key.endsWith('.ttf') ? 'font/ttf' : 'font/otf';
      res.writeHead(200, {
        'Content-Type': type,
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      return res.end(body);
    }
    // fidelity gate feedback: the browser could not LOAD a served font
    // (@font-face failure = silent fallback to a default browser font).
    // Demote the family so affected lines switch to exact preview chunks.
    if (req.method === 'POST' && url.pathname === '/font-fail') {
      const body = JSON.parse(await readBody(req));
      // demotion repaginates the whole document — run it on the engine
      // queue like every other mutation, never between an update's awaits
      const demoted = await withEngine(() =>
        engine.demoteFontFamily ? engine.demoteFontFamily(String(body.family ?? '')) : false
      );
      return json(res, { demoted });
    }
    // the last LANDED canonical compile, byte-identical to what the main
    // preview converged to — never triggers a compile (the compare view's
    // left column auto-refreshes from here on every canonical SSE event)
    if (req.method === 'GET' && url.pathname === '/canonical.pdf') {
      // `opening`: the paper of the document that open is making, and of no
      // other (the one before it, the one after it, a later revision). It is
      // there once every pass of the first exact compile is done, which can
      // be well before the walk is. The answer names the open: a server
      // that does not know the parameter answers with whatever it has.
      // `max`: the most bytes the host takes.
      const opening = url.searchParams.get('opening');
      if (opening !== null) {
        const landed = openingPaper?.id === opening ? engine.canonical.info() : null;
        const body = landed?.id && landed.rev === openingPaper.rev ? engine.canonical.pdfBytes() : null;
        const max = Number(url.searchParams.get('max'));
        const large = body && max > 0 && body.length > max;
        res.writeHead(!body ? 404 : large ? 413 : 200, {
          'Cache-Control': 'no-store',
          ...(body && !large ? { 'Content-Type': 'application/pdf', 'Content-Length': body.length, 'X-Tdom-Opening': opening } : {}),
        });
        return res.end(body && !large ? body : undefined);
      }
      const epoch = url.searchParams.get('documentEpoch');
      if (epoch !== null && Number(epoch) !== documentEpoch) return json(res, { error: 'stale document epoch' }, 409);
      const body = engine.canonical.pdfBytes(url.searchParams.get('c'));
      if (!body) {
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        return res.end('no canonical compile yet');
      }
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Cache-Control': 'no-cache',
      });
      return res.end(body);
    }
    if (req.method === 'GET' && url.pathname === '/pdf') {
      // served by the canonical layer (cached when the source is unchanged);
      // deliberately NOT serialized behind engine edits — a full compile
      // must never block the editing hot path
      const pdf = await engine.exportPDF();
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="tdom-export.pdf"',
      });
      return res.end(pdf);
    }
    if (req.method === 'GET' && url.pathname === '/present/timings') {
      res.setHeader('Cache-Control', 'no-store');
      return json(res, { documentEpoch, slides: [...currentSlideTimings().slides].map(([key, ms]) => ({ key, ms })) });
    }
    if (url.pathname === '/present/timings' && (req.method === 'POST' || req.method === 'DELETE')) {
      const timings = currentSlideTimings();
      if (req.method === 'DELETE') timings.slides.clear();
      else {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (Number(body.documentEpoch) !== documentEpoch) return json(res, { error: 'stale document epoch' }, 409);
        // (a slide rehearsed again takes its new time; the others keep theirs)
        for (const slide of Array.isArray(body.slides) ? body.slides : []) {
          if (typeof slide?.key === 'string' && slide.key && Number.isFinite(slide.ms) && slide.ms >= 0) timings.slides.set(slide.key, Math.round(slide.ms));
        }
      }
      keepSlideTimings(timings);
      broadcast({ kind: 'present-timings' });
      return json(res, { ok: true, slides: timings.slides.size });
    }
    if (req.method === 'GET' && url.pathname === '/present/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`retry: ${EVENT_RETRY_MS}\n:ok\n\n`);
      presentClients.add(res);
      req.on('close', () => presentClients.delete(res));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`retry: ${EVENT_RETRY_MS}\n:ok\n\n`);
      // (a viewer that keeps the lists it is sent takes later ones as cuts: broadcastAtLists)
      if (url.searchParams.get('lists') === 'cut') listStreams.set(res, new Map());
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/edit') {
      const receivedAt = performance.now();
      const body = JSON.parse(await readBody(req));
      if (body.stream !== undefined) return acceptStreamEdit(body, res);
      // An edit outside the stream moves the text the stream's offsets are in.
      editStream = null;
      const out = await runEdit(body, receivedAt);
      if (out.text === undefined) return json(res, out.json, out.status);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(out.text);
      out.after?.();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/open') {
      const raw = await readBody(req);
      let text = sample;
      let filePath = path.join(ROOT, 'samples', sampleFile);
      let projectRoot = null;
      let body = {};
      if (raw) {
        body = JSON.parse(raw);
        if (typeof body.text === 'string') text = body.text;
        else if (typeof body.template === 'string') {
          const t = readTemplate(body.template);
          if (t == null) return json(res, { error: 'unknown template' }, 404);
          text = t;
        }
        if (typeof body.filePath === 'string' && path.isAbsolute(body.filePath)) {
          filePath = path.resolve(body.filePath);
        }
        if (typeof body.projectRoot === 'string' && path.isAbsolute(body.projectRoot)) {
          const candidate = path.resolve(body.projectRoot);
          if (isPathInside(candidate, filePath)) projectRoot = candidate;
        }
      }
      const openRequestId = body.openRequestId == null ? null : body.openRequestId;
      if (openRequestId !== null &&
          (typeof openRequestId !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(openRequestId))) {
        return json(res, { error: 'invalid openRequestId' }, 400);
      }
      const docDir = projectRoot || path.dirname(filePath);
      const context = {
        docDir,
        sourceDir: path.dirname(filePath),
        file: path.relative(docDir, filePath) || path.basename(filePath) || 'main.tex',
        filePath,
        overlayDir: PROJECT_OVERLAY_DIR,
        overlays: new Map(),
        bibliography: null,
      };
      const compactResponse = body.compactResponse === true;
      const identity = openRequestIdentity({
        compactResponse,
        text,
        filePath,
        docDir,
        overlays: body.overlays,
        removeOverlays: body.removeOverlays,
        canonicalBuild: body.canonicalBuild,
      });
      const mirrored = openingMirror && body.reopenState === 2 && compactResponse && projectRoot &&
        typeof body.reopen === 'string' && /^[a-f0-9-]{36}$/i.test(body.reopen);
      let payload, owner;
      try {
        payload = await openRequests.run(openRequestId, identity, () => withEngine(async () => {
          const requestedImport = body.canonicalBuild ?? null;
          if (requestedImport && !engine.canonical.ownsBuildLease(requestedImport.requestId, requestedImport.token)) {
            const error = new Error('canonical Build import does not own the active Build lease');
            error.code = 'BUILD_IMPORT_LEASE_MISMATCH';
            throw error;
          }
          if (!requestedImport) await engine.canonical.waitForBuildLease();
          // (how much memory is free as the document opens: what the mirror
          // of this open may hold is a share of it, reopen-session.js. Asked
          // here, where the opens already take their turn, and not waited
          // for when the system is too busy to say.)
          const openingFree = mirrored ? await availableMemoryOrLast(undefined, 150) : null;
          editStream = null;
          openingReader = readerPlace(body.reader);
          const resetEpoch = beginDocumentReset('open');
          applyProjectOverlays(context, body, true);
          if (mirrored) {
            const previousRoot = engine.checkpoints?.get(0);
            const importLease = requestedImport && engine.canonical.buildLease;
            owner = reopening = new ReopenSession({ base: text, stream: body.reopen, epoch: resetEpoch, rev: engine.srcRev + 1,
              file: filePath, cwd: docDir, work: engine.workDir, kept: keptHome, publish: broadcast,
              overlaid: context.overlays.keys(), free: openingFree,
              book: openingBook(body.book, (request, run) => engine.bookReopen({ ...request, importLease }, previousRoot, run),
                openingReader?.file, context.sourceDir),
              typeset: request => engine.typesetReopen({ ...request, importLease }, previousRoot),
              ahead: request => engine.skimReopen({ ...request, importLease }, previousRoot) });
          }
          await engine.setDocumentContext({
            docDir: context.docDir,
            sourceDir: context.sourceDir,
            overlayDir: context.overlayDir,
            force: true,
          });
          engine.canonical.partOfBook = !!body.book;
          engine.contentsAtOpen = typeof body.book?.pdfPath === 'string' && path.isAbsolute(body.book.pdfPath) ? paperContents(body.book.pdfPath) : null;
          // (its chapter by name: what /outer says after the open is no news)
          if (typeof body.book?.chapter === 'string') engine.canonical.noteWindow(body.book.chapter, engine.srcRev + 1, Number(body.book.before) || 0);
          // another document's Build paper is not this one's; the host names it again
          if (context.filePath !== activeProject.filePath || context.docDir !== activeProject.docDir) {
            setOuterPaper(null);
            closeBibliographyWatchers();
            rmSync(path.join(engine.workDir, 'driver.bbl'), { force: true });
            rmSync(path.join(engine.canonical.workDir, 'canon.bbl'), { force: true });
          }
          activeProject.preambleInputs?.close();
          activeProject = context;
          preambleInputsFor(context).scan(text);
          ensureProjectOutputDirectories(text);
          await materializeProjectBibliography(text, activeProject);
          let preparedImport = null;
          let importStatus = requestedImport ? { requested: true, adopted: false, reason: 'not-prepared' } : null;
          const expectedSrcRev = engine.srcRev + 1;
          // (a Build's paper, or the sheets of the book around a chapter: the host has those)
          if (openRequestId !== null && !requestedImport && !body.book) openingPaper = { id: openRequestId, rev: expectedSrcRev };
          if (requestedImport) {
            const validation = await validateCanonicalBuildImport({
              candidate: requestedImport,
              projectRoot: context.docDir,
              mainFile: context.file,
              source: text,
              effectiveProjectInput: (file) => contextInputOverride(context, file),
            });
            if (validation.accepted) {
              const syncInputMap = validation.syncInputMap.map((entry) => ({
                logicalPath: canonicalImportLogicalPath(context, entry.logicalPath),
                recordedPath: entry.recordedPath,
              }));
              try {
                preparedImport = await engine.canonical.prepareBuildGeneration({
                  ...validation,
                  source: text,
                  rev: expectedSrcRev,
                  inputEpoch: engine.canonical.inputEpoch,
                  syncInputMap,
                });
                importStatus = {
                  requested: true,
                  adopted: false,
                  reason: 'prepared',
                  assumptions: validation.assumptions,
                };
              } catch (error) {
                importStatus = {
                  requested: true,
                  adopted: false,
                  reason: `prepare-failed: ${String(error?.message || error)}`,
                };
              }
            } else {
              importStatus = { requested: true, adopted: false, reason: validation.reason };
            }
          }
          let openCompleted = false;
          try {
            lastReport = await engine.open(text, context.file, {
              canonicalBaseline: !preparedImport, firstPaper: true, buildAux: preparedImport?.seedFiles.aux,
              reader: openingReader,
            });
            openCompleted = true;
            if (preparedImport) {
              if (engine.srcRev !== expectedSrcRev || engine.getSource() !== text ||
                  engine.canonical.inputEpoch !== preparedImport.inputEpoch) {
                throw new Error('Build import source changed during open');
              }
              const adopted = await engine.canonical.commitBuildGeneration(preparedImport, text, expectedSrcRev);
              preparedImport = null;
              importStatus = {
                requested: true,
                adopted: true,
                reason: null,
                id: adopted.id,
                rev: adopted.rev,
                assumptions: importStatus.assumptions,
              };
              lastReport.canonical = engine.canonical.info();
            }
          } catch (error) {
            if (preparedImport && openCompleted) {
              importStatus = { requested: true, adopted: false, reason: String(error?.message || error) };
            } else {
              throw error;
            }
          } finally {
            openingReader = null;
            engine.canonical.dropPreparedBuildGeneration(preparedImport);
          }
          // Keep the previous exact document intact while the new root boots,
          // then capture one complete, already-adoptable response before the
          // next queued open can reset it again.
          completeDocumentReset(resetEpoch);
          documentStartSrcRev = engine.srcRev;
          if (owner && owner === reopening) owner.opened(text);
          // The host needs the stream and adoption result. Its viewer fetches
          // the lists independently from /doc, so avoid building them here.
          const response = compactResponse ? {
            openRequestId,
            documentEpoch,
            documentStartSrcRev,
            boot: BOOT_ID,
            layoutRev: engine.rev,
            layoutSrcRev: engine.srcRev,
            report: { srcRev: lastReport?.srcRev },
          } : docPayload();
          const editStreamId = openEditStream(text, context.overlays);
          if (importStatus?.adopted) editStream.openedOnBuild = importStatus.id;
          return JSON.stringify({ ...response, canonicalBuild: importStatus, editStream: editStreamId });
        }));
      } catch (error) {
        if (error?.code === 'OPEN_REQUEST_ID_CONFLICT') {
          return json(res, { error: error.message }, 409);
        }
        if (owner && owner === reopening) {
          owner.failed = true;
          owner.abort();
        }
        if (error?.code === 'BUILD_IMPORT_LEASE_MISMATCH') {
          return json(res, { error: error.message }, 409);
        }
        throw error;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (err) {
    console.error('[tdom] request error:', err);
    if (!res.headersSent) json(res, { error: String(err?.message || err) }, 500);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[tdom] Fermion TeX Engine (${backend}) listening on http://127.0.0.1:${PORT}`);
  // The first document waits for this library to be checked: checked now, it
  // is ready by then. What goes wrong here is told by the open that needs it.
  void ensureShim(engine.workDir).catch(() => {});
});

// Shutdown: close the engine (kills the resident tree, canonical children,
// isolated compiles), but never hang — a stuck child must not keep the
// process alive, so a watchdog force-exits after a grace period.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  const watchdog = setTimeout(() => {
    console.error(`[tdom] ${signal}: shutdown watchdog fired — forcing exit`);
    process.exit(1);
  }, 5000);
  watchdog.unref?.();
  try {
    // (a paper that settled a moment ago is still kept: closed right after
    // the last key, the document opens next time on what was on screen)
    if (keeper) {
      await Promise.race([keeper.run(), new Promise(resolve => setTimeout(resolve, 1500).unref())]);
      keeper.close();
    }
    closeBibliographyWatchers();
    activeProject.preambleInputs?.close();
    if (engine.close) await engine.close();
  } catch (err) {
    console.error('[tdom] shutdown error:', err);
  }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGHUP', () => shutdown('SIGHUP'));
