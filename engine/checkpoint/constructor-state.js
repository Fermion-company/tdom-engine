import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { SourceStore } from '../source-store.js';
import { CanonicalRenderer } from './canonical.js';
import { LabelTable } from './label-table.js';
import { ReopenRecord } from './reopen-record.js';

/** Chunk store with a write generation: every set/delete bumps `.rev`, so
 * rebuildUnits can skip its per-block signature sweep when nothing about
 * the chunk world changed since the block's last rebuild. */
export function makeChunkMap() {
  const m = new Map();
  m.rev = 0;
  m.furnitureRev = 0;
  m.furnitureGenerations = new Map();
  m.furnitureRenderRevs = new Map();
  const set = m.set.bind(m);
  const del = m.delete.bind(m);
  const indexFurniture = (chunk, delta) => {
    const gen = chunk?.rec?.gen;
    if (!gen) return;
    const index = gen.render ? m.furnitureRenderRevs : m.furnitureGenerations;
    const key = gen.render ? gen.rev : gen;
    const count = (index.get(key) ?? 0) + delta;
    if (count) index.set(key, count);
    else index.delete(key);
    m.furnitureRev++;
  };
  m.set = (k, v) => {
    m.rev++;
    indexFurniture(m.get(k), -1);
    indexFurniture(v, 1);
    return set(k, v);
  };
  m.delete = (k) => {
    indexFurniture(m.get(k), -1);
    const had = del(k);
    if (had) m.rev++;
    return had;
  };
  // A band chunk moved to another binding of its generation keeps its place
  // in the index (set to rec directly, its old generation stayed counted
  // and the new one went below zero: tex64-internal #138)
  m.rebindFurniture = (chunk, rec) => {
    indexFurniture(chunk, -1);
    chunk.rec = rec;
    indexFurniture(chunk, 1);
  };
  return m;
}

export function initializeEngineState(
  engine,
  { workDir, docDir, overlayDir, baseCounters, makeShipping, onCanonicalResult }
) {
  engine.workDir = path.resolve(workDir);
  engine.docDir = docDir ? path.resolve(docDir) : engine.workDir;
  engine.overlayDir = overlayDir ? path.resolve(overlayDir) : null;
  mkdirSync(engine.workDir, { recursive: true });
  engine.store = new SourceStore();
  engine.file = 'main.tex';
  engine.blocks = [];
  engine.blocksById = new Map();
  engine.idSeq = 1;
  engine.rev = 0; // patch-stream ordering (advances on async repaints too)
  engine.srcRev = 0; // SOURCE revisions only — what canonical compiles chase

  engine.server = null;
  engine.port = 0;
  engine.root = null; // ChildProcess of the root lualatex
  engine.checkpoints = new Map(); // idx -> Peer (state after blocks[0..idx-1])
  engine.peers = new Set();
  engine.waiters = new Map(); // key -> {resolve, reject, timer}

  engine.geometry = null;
  engine.counters = [...baseCounters];
  engine.preHash = null;
  engine.preambleEditRegions = [];
  engine.labelTable = new LabelTable(); // key -> value (for reboot injection)
  engine.hrefTable = new Map(); // key -> hyperref anchor (\@currentHref at \label)
  // incremental label/ref bookkeeping — the hot path must never scan
  // every block × every label (O(L×B) melts on long documents)
  engine.blockLabelIdx = new Map(); // blockId -> [label keys its galley defines]
  engine.blockRefIdx = new Map(); // blockId -> [label keys its galley references]
  engine.labelCount = new Map(); // label key -> number of defining blocks
  engine.refIndex = new Map(); // label key -> Set<blockId> of referencing blocks
  engine.vanishedLabels = new Set(); // keys whose defining count dropped to 0
  engine.fonts = new Map(); // fid -> {file,name,size,fmt, family, remap}
  engine.fontFiles = new Map(); // familyKey -> absolute path, or { collection, face } for one face of a .ttc
  engine.pages = [];
  // whether `pages` leaves out blocks no walk had typeset (reader-first.js). Kept with
  // the pages: the walk that typesets the last of them has not laid them out yet.
  engine.layoutUnfinished = false;
  engine.chunks = makeChunkMap(); // chunkKey -> {svg, wBp, hBp, v} exact renders
  engine.isoCache = new Map(); // rescue key -> isolated compile result
  engine.isoDiskCache = null; // IsoDiskCache under workDir, created lazily (docs/08 §8.5)
  engine.isoFailCache = new Map(); // rescue key -> error message (doomed compiles: same inputs fail the same way — don't pay the preamble again on every chain pass over a frozen block)
  engine.isoForkBroken = new Set(); // block ids whose iso fork children die (tcolorbox-class fork/dormant incompatibility) — go straight to cold
  engine.dyingPids = new Set(); // DIE'd checkpoint pids not yet exited — #reapDying backpressure
  engine.cancelledJobIds = new Set(); // jobs aborted before their FORKED pid announcement
  engine.poisoned = new Map(); // block.id -> fnv1a(text) that failed in-chain
  engine.retiredInputs = new Map(); // boundary -> { why, pid, at } of its last retirement (#restoreInput)
  engine.hf = new Map(); // page number -> {h: items, f: items} TeX-typeset header/footer
  engine.hfSig = null; // page-spec signature of the layout the hf map was built for (engine-v3.js #noteSpecs)
  // paint blocks add at shipout (ship-paint.js): the document's names that
  // may reach such a call, whether the body uses one, and whether the exact
  // paper showed such paint on a page no block accounts for
  engine.shipPaintNames = null;
  engine.shipPaintUsed = false;
  engine.shipPaintAt = null;
  engine.shipPaintDefs = null;
  engine.shipPaintStray = false;
  engine.shipPaintMarked = false;
  engine.hfJob = null; // the header job in flight, its owner (header-scheduler.js)
  engine.hfWitness = null; // the furniture witness replay owed (chain-pass.js runWitnessPass)
  engine.hfCanon = null; // the canonical generation whose bands are being cut (canonical-arrival.js)
  engine.hfQueued = false; // the layout changed meanwhile: plan again when it lands
  engine.initialStyle = 'plain'; // \pagestyle in effect at \begin{document}
  engine.bgAbort = false;
  engine.bgActive = false; // a background pass holds the chain lock right now
  engine.bgTask = Promise.resolve();
  engine.onAsyncPatches = null; // callback(report-ish) for gfx swaps
  engine.onExternalChange = null; // callback when an \input file changes
  engine.unchangedInputEvents = 0; // watcher events dropped: the bytes were already read
  engine.backendName = 'checkpoint';
  engine.diagnostics = [];
  engine.tocHash = null;
  engine.contentsAtOpen = null; // the last Build's contents files, for a chapter of a book (server.js, boot-root.js)
  engine.tocOwed = false; // an edit left the table of contents for the settle pass (update-typeset-phase.js)
  engine.includes = new Map(); // path -> {mtime, readPath, text, announcedText} (include-cache.js)
  engine.resourceReads = new Map(); // read path -> {mtime, size, hash, announcedHash} (include-cache.js)
  engine.watchers = new Map(); // path -> {close()} re-arming watch handle (include-expander.js)
  // Resident-fork budget. Every checkpoint is a live lualatex process
  // (~100-300MB unique RSS on package-heavy preambles), so N engines on a
  // big document multiply into real RAM: 64 forks × 2 audit engines ×
  // stress preamble ≈ machine death by OOM kill wave (observed: macOS
  // took down the server AND the editor session). Audit tools run with a
  // reduced budget via this env; the measured-cost skeleton avoids
  // replaying the most expensive skipped blocks.
  // TDOM_MAX_CHECKPOINTS is the ceiling. The first source generation uses
  // the block count; canonical then supplies an exact page-count bound.
  engine.checkpointCeiling = Math.max(4, Number(process.env.TDOM_MAX_CHECKPOINTS || 64));
  engine.maxCheckpoints = engine.checkpointCeiling;
  engine.canonicalPageCount = null;
  engine.checkpointKeepCache = null;
  engine.checkpointHotFloorMs = 1;
  engine.confirmedLiveHeapKb = 0;
  // the memory free when the root started (bytes; boot-root.js), null while the system has not said
  engine.memoryFree = null;
  // how that is asked, when not of the system (tests): () => bytes | null
  engine.memoryRead = null;
  engine.cloneChargeKb = 0;
  engine.budgetedHeapKb = 0;
  engine.calibrateInitialHeap = false;

  // canonical layer: the exact-output authority (see file header)
  engine.canonical = new CanonicalRenderer({
    workDir: path.join(engine.workDir, 'canonical'),
    docDir: engine.docDir,
    overlayDir: engine.overlayDir,
    residentDisplayState: (rev) => {
      const cohort = engine.interactiveRenderCohort;
      if (engine.mode !== 'structured' || engine.srcRev !== rev || cohort?.rev !== rev ||
          cohort.unavailable) return null;
      return { pending: cohort.queued.size > 0 || cohort.active.size > 0, settledAt: cohort.settledAt };
    },
  });
  engine.canonical.onResult = onCanonicalResult;
  engine.onCanonical = null; // callback(info) for the server's SSE fanout

  // shipping chain: the INCREMENTAL authority (goal "invisible canonical",
  // phase 1). Feature-flagged while the ja long-document numbers are
  // gathered; the cold canonical stays as the demand-paced final audit.
  engine.onShipPage = null; // legacy callback retained for embedders
  engine.onShipWave = null; // callback({pages, gen, srcRev}) after end/closure
  engine.shipGenRev = new Map(); // wave generation -> srcRev it converges to
  engine.shipGenSnapshot = new Map(); // wave generation -> immutable input snapshot
  engine.shipDesiredInputSnapshot = null;
  // a replay started with its key, before the update that makes the key a
  // revision has finished: { chain, gen, text, snapshotId, held } (shipping-manager.js shipUpdate)
  engine.shipEarly = null;
  // the block whose last key the viewer could not paint from resident pages
  // (ship-pacing.js keySeenThroughChain)
  engine.shipUnpaintedBlock = null;
  engine.shippingIncludeTrace = []; // static read order for certified literal child replay
  engine.shipPendingInputChanges = null;
  // a finished baseline waiting for the update in flight to end:
  // { chain, settle } (shipping-manager.js releaseHeldBaseline)
  engine.shipHeldBaseline = null;
  engine.sourceUpdating = false; // the update in flight changes the source (not a cold resume)
  engine.shipBootedFor = null; // preamble hash the chain booted with
  // A replay lineage is authoritative only when it starts from the aux
  // family of a converged production compile.  Provisional TOC/label seeds
  // can make untouched prefix pages wrong even when the resumed tail is
  // perfectly valid (the 21-page stress document exposed exactly this).
  engine.shipDesiredCanonicalId = null;
  engine.shipDesiredCanonicalHash = null;
  engine.shipStale = false; // a label diverged from its seed: cold owns truth
  engine.shipOutputsMoved = false; // a replay wrote other outputs than the certified run: the next canonical re-bases the chain
  engine.shipBooting = false;
  engine.shipBootTimer = null;
  engine.shipLabelOverrides = new Map(); // ship-observed truth for reseeding
  // Boot attempts are not failures.  The retry state is settled only by a
  // terminal baseline outcome so normal rebaselines never exhaust a global
  // budget and superseded work stays neutral.
  engine.shipSessionId = randomUUID();
  engine.shipDocumentEpoch = 0;
  engine.shipRetry = {
    state: 'idle',
    nextAttemptId: 1,
    activeAttemptId: null,
    activeChainId: null,
    consecutiveFailures: 0,
    lastOutcome: 'none',
    lastFailureClass: null,
    lastFailureFingerprint: null,
    cooldownUntil: 0,
    lastCertifiedSnapshot: null,
    desiredSnapshot: null,
    recoveryReason: null,
  };
  engine.shipBootTries = 0; // compatibility alias: attributable failures only
  engine.shipping = process.env.TDOM_SHIP === '1' ? makeShipping() : null;
  engine.mode = 'structured'; // 'structured' | 'opaque'
  engine.modeReasons = [];
  engine.structuredBootError = null;
  engine.previewPolicy = 'structured'; // 'structured' | 'canonical-anchor' | 'shipping-exact'
  engine.previewReasons = [];
  engine.bootTwoColumn = false; // \if@twocolumn at \begin{document}, from the last boot
  engine.opaqueStickyPre = null; // preamble hash a dynamic demotion sticks to
  engine.verifyState = null; // last exactness-verification outcome
  // safety-gate memos: the preamble verdict is keyed by preamble hash, the
  // body verdict lives per block and is re-scanned only when a block's
  // text changes (the old design ran a whole-document regex sweep per
  // keystroke)
  engine.preGate = null; // {preHash, gate}
  engine.unsafeBodyBlocks = new Map(); // block.id -> unsafe-body reason

  // stale-first rescue machinery: exact isolated compiles are queued and
  // run OFF the editing hot path; the chain lock serializes everything
  // that touches the resident checkpoint chain (updates, background chain
  // rebuild, async rescue adoption)
  engine.chainLock = Promise.resolve();
  engine.rescueQueue = new Map(); // block.id -> cacheKey at queue time
  engine.rescueFocus = new Set(); // queued rescues on the edited / caret page, served first
  // compile time a boot walk may spend on first-ever rescues inline (#bootIsoCompile), and what is left of it
  engine.bootRescueMs = Math.max(0, Number(process.env.TDOM_BOOT_RESCUE_MS ?? 45_000) || 0);
  engine.bootRescueBudgetMs = 0;
  engine.rescueAdoptWaiting = 0; // rescue adoptions queued on the chain lock (a grid pass yields to them)
  engine.coldPreviewEnabled = process.env.TDOM_COLD_PREVIEW !== '0'; // docs/10 §10.4b
  // What each block's last job sent TeX, for the next session to replay
  // (reopen-record.js): only for a host that shows what is typed while a
  // document opens.
  engine.reopenRecord = process.env.TDOM_REOPEN_PREVIEW === '1' ? new ReopenRecord() : null;
  // start a preview when the replay estimate (sum of intrinsic block costs,
  // about half the measured replay) exceeds this
  engine.coldPreviewFromMs = Math.max(0, Number(process.env.TDOM_COLD_PREVIEW_FROM_MS ?? 500) || 0);
  // a budget stop waits this long for a preview still typesetting
  engine.coldPreviewWaitMs = Math.max(0, Number(process.env.TDOM_COLD_PREVIEW_WAIT_MS ?? 1000) || 0);
  engine.coldPreviewTimeoutMs = 15_000;
  // the first keystroke after a pause sends its preview's RENDER beside the JOB
  engine.coldPreviewEarlyRender = process.env.TDOM_COLD_PREVIEW_EARLY_RENDER !== '0';
  engine.updateSeq = 0; // one per #update that took the lock
  engine.earlyRenderUpdate = null; // the update whose edited block sent its early RENDER (docs/10 §10.4c)
  engine.editGapMs = null; // time since the edit before the current one
  engine.coldPreviewSeq = 0;
  engine.coldPreviewHolds = new Map(); // peer a preview forked -> Set of block ids, kept for their RENDER
  engine.coldPreviewActive = null; // the current foreground walk's preview (cancelled if the walk throws)
  engine.coldPreviews = 0; // cold keystrokes shown through a preview (/status)
  engine.rescuePumping = false;
  engine.isoChildren = new Set(); // in-flight isolated lualatex processes

  // visual fidelity gate state (fidelity.js): verification demotions are
  // sticky per (block, text) — a region caught diverging never uses the
  // glyph layer again until its source changes
  engine.fidelityDemoted = new Map(); // block.id -> {hash, level:'exact'|'canonical'}
  engine.demotedFamilies = new Set(); // font family keys the browser failed to load
  engine.fidelityEpoch = 0; // bumped when font tiers change (busts unit sigs)
  // high-fidelity chunk queue: latest-wins per block, LIFO across blocks
  // (the block just edited gets its exact pixels first), small
  // concurrency so an edit burst never forks a render storm
  engine.renderWant = new Map(); // block.id -> queue marker
  engine.interactiveRenderCohort = null; // only the current edit's resident-capable exact work
  engine.renderPumping = 0;
  engine.renderTask = Promise.resolve();
  // Aggregate pump promises may themselves wait for a Build lease. Track
  // only jobs that already passed the gate when deciding whether acquire is
  // still settling finite work.
  engine.buildLeasePreviewJobs = new Set();
  engine.renderSeq = 0; // unique protocol ids keep render forks distinct from foreground JOBs
  engine.activeResidentRenderCheckpoints = new Map(); // request id -> {peer, index} RENDER/CAPTURE owner
  engine.cancelledRenderIds = new Set(); // late FORKED replies are killed after edit preemption
  engine.captureSeq = 0; // monotonic generation token for retained JOB node lists
  engine.renderStats = { captureHits: 0, captureMisses: 0, retypesets: 0 };
  // Per-rescue timeline for /status (block, fork/cold, compile and adopt
  // time): the boot drain of a long document is invisible otherwise.
  engine.rescueLog = [];
  engine.isoModeOf = new Map(); // block.id -> 'fork-absorb' | 'fork-real' | 'cold' of the last isolated compile
  // real-output rescue root (daemon.lua tdom_real_root): a pre-dormant
  // sibling of checkpoint 0 that forks splitting/page-emitting rescues
  // under LaTeX's real \output. Opt-in until the cold-vs-fork-real
  // differential suite and the RSS measurement make it the default.
  engine.isoRealFork = !!process.env.TDOM_ISO_REAL_FORK && process.env.TDOM_ISO_REAL_FORK !== '0';
  engine.realRoot = null; // its Peer once it says HELLO realroot
  engine.renderHold = new Map(); // ckpt idx kept alive for a pending render -> block.id
  engine.foregroundRenderIds = null;
  // Edit-locus pinning: the checkpoints at (and right after) the block the
  // user is typing in are exempt from grid retirement, so a keystroke burst
  // is always "fork once + typeset one block", never a grid replay.
  engine.editHold = []; // boundary indices (most recent loci, capped)
  // Cursor-locus warming materializes the two checkpoints surrounding the
  // block the user is about to edit. A small measured skeleton stays within
  // the memory budget, while navigation idle time pays any sparse replay
  // before the first keystroke instead of after it.
  engine.warmSeq = 0;
  engine.warmsWaiting = 0;
  engine.warmInfo = null;
  // Deferred chain work (the ONLY background chain activity): 'rebuild'
  // re-typesets the suffix serially (definition edits, untracked-state
  // leaks). Idle-gated, preemptible, resumable — see #runChainPass.
  engine.pendingChain = null; // {kind:'rebuild', from, phase:'blocks'|'after', labels:Set}
  // Cold-prefix budget (docs/10 §10.4a): a keystroke whose nearest resident
  // checkpoint is far away replays clean blocks for at most this long on the
  // hot path. Past it the walk stops at a completed block boundary, the
  // un-typeset edited blocks are remembered here, and the idle-gated chain
  // pass finishes the replay and re-runs the update off the hot path.
  engine.coldPrefixBudgetMs = Math.max(0, Number(process.env.TDOM_COLD_PREFIX_MS ?? 1500) || 0);
  engine.coldDirty = new Set(); // block ids whose galley predates their source text
  engine.coldWalking = false; // a cold chain pass is replaying with STEP right now
  engine.bgWalkTarget = null; // block a caret warm, cold walk or grid walk is heading for
  engine.keystrokePending = 0; // edits (not cold resumes) waiting for the chain lock
  // a background walk retains (editHold) one boundary per this much replay
  engine.walkRetainMs = Math.max(0, Number(process.env.TDOM_WALK_RETAIN_MS ?? 400) || 0);
  engine.walkRetains = false; // the running caret warm or cold walk keeps boundaries
  engine.walkRetainedAt = 0;
  engine.walkRetainedIdx = null;
  engine.coldWalk = null; // telemetry of the last cold replay (from/target/walked/ms/perBlockMs)
  engine.coldTrace = null; // timestamps of the current cold keystroke's deferred path
  // Grid materialization (docs/03): the keep set is computed from measured
  // block costs, but a boot walk only retains the boundaries the partial
  // costs asked for at the time. The lowest-priority chain pass replays
  // from the nearest resident boundary to each keep boundary that has no
  // continuation, so caret warms and cold keystrokes pay one segment at most.
  engine.gridFill = { materialized: 0, ms: 0, passes: 0, last: null, given: new Set(), stalled: false };
  // Edits waiting for the chain lock. A caret warm or a deferred chain pass
  // must not start (or clear the abort flag) while one is pending: the
  // walk would take the lock first and the keystroke would wait it out.
  engine.editPending = 0;
  engine.onDeferredUpdate = null; // callback(report) when a cold resume publishes
}
