// CheckpointEngine — the structured/provisional layer plus its exact anchor.
//
// Two truths, strictly ranked:
//
//   1. CANONICAL (canonical.js): a real, plain lualatex compile of the
//      actual source — the ONLY authority on what the final display looks
//      like. It runs asynchronously off the edit path and the client
//      converges every page to it.
//   2. PROVISIONAL (this file + pagebuilder.js): the resident fork-
//      checkpointed lualatex chain that turns a keystroke into display-list
//      patches in milliseconds. It exists for latency, dependency tracking,
//      the inspector and source mapping — never for final correctness.
//
// A safety gate (safety.js) decides whether a document may use the
// structured layer at all; anything page-mechanism-hostile (shipout hooks,
// custom output/geometry changes …), any boot/typeset failure, and any verification
// mismatch demotes to the opaque path: the display becomes the canonical
// LuaLaTeX pages themselves, still editable, still incremental at the
// source level. Unknown constructs are not failures — they are opaque
// nodes rendered from LuaLaTeX's own output.
// Standard class-option and body-switched twocolumn, and classes that are
// two-column at \begin{document} without the option (IEEEtran), are the
// deliberate middle policy: the resident tree executes the real LaTeX column macros
// and measures with their active width, while physical pages remain
// canonical and only SyncTeX-proven plain-text tail lines overlay them.
//
// The provisional machinery: a single resident lualatex process tree holds
// the document. Every block
// boundary is a fork()ed checkpoint: a copy-on-write snapshot of the COMPLETE
// TeX state. An edit preserves exact prefix checkpoints, rekeys reusable
// suffix checkpoints as volatile-stale, and runs only a bounded foreground
// verification walk before deferring wider propagation, so the foreground
// cost of a keystroke is:
//
//   fork + typeset the changed block (+bounded verification blocks)
//   + node-walk galley extraction + JSON over a local socket
//
// — typically single-digit milliseconds. There is no process start, no
// preamble reload, no font reload, no PDF and no external converter on the
// hot path: display lists carry TeX's own glyph positions and the browser
// draws them with the very font files TeX used.
//
// Graphics blocks (pdf literals: TikZ etc.) take an exact-render detour:
// a render child ships the block as a real PDF page which pdftocairo turns
// into an SVG chunk, swapped in asynchronously.

import net from 'node:net';
import { readFileSync, renameSync, rmSync, writeFileSync } from '../fs.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureShim } from './forkshim.js';
import { daemonListenArgs, daemonEndpointLua } from '../proc.js';
import { bootRoot as bootRootHelper } from './boot-root.js';
import { acceptPeer } from './peer-accept.js';
import { handlePeerMessage } from './peer-message.js';
import { closeEngine } from './lifecycle.js';
import { resetOpenState } from './open-state.js';
import { initializeEngineState } from './constructor-state.js';
import { awaitWaiter, fulfillWaiter, rejectWaiter } from './waiters.js';
import { abortBackgroundJob } from './abort-background-job.js';
import { editElsewhereThanWalk, endWalkRetain, walkKillPaysOff } from './walk-preemption.js';
import { Timer } from './timer.js';
import { blockReadsPageState, buildDisplayList, displayListBodyChanged, furnitureChoice } from './display-list.js';
import { queueFurnitureRender } from './furniture-render.js';
import { buildDomSnapshot, buildFidelitySummary } from './inspector.js';
import { computeToc, furnitureGalleyKey, furnitureStateKey, pageSpecs, hfJobBody } from './page-metadata.js';
import { chunkTargets } from './chunk-targets.js';
import { editPageRenderIds, focusRescueIds, hasDefinitionEdit } from './update-helpers.js';
import { paginateNow, rebuildUnits } from './units.js';
import { markShipPaint, placeShipPaint, shipPaintPages, textAsRead } from './ship-paint.js';
import { expandIncludes, includeOnlyFromSource, watchInclude } from './include-expander.js';
import { preambleFromFolder } from './subfile.js';
import { announceIncludeReads, announceResourceReads, inputReadCurrent } from './include-cache.js';
import { needsRescue, projectPackageText } from './rescue-classifier.js';
import { defsMoved, withStateDefs } from './def-watch.js';
import { betweenUpdates, discoverFurnitureReads, mapCurrent, rootKey, scheduleHeaders as scheduleHeadersHelper, usesCustomFurniture,
  wakeFurnitureUpdates } from './header-scheduler.js';
import {
  normalizeGalleyFonts,
  registerFont,
  demoteFontFamily as demoteRegisteredFontFamily,
} from './font-registry.js';
import { applyFidelity, sourceRequiresCanonicalOnly } from './fidelity-gate.js';
import { indexBlock, unindexBlock } from './block-index.js';
import { rescueCacheKey, rescueBaseKey, isoCacheGet, isoCacheSet } from './rescue-cache.js';
import { IsoDiskCache } from './iso-disk-cache.js';
import { brokenBlockGalley as brokenBlockGalleyHelper } from './broken-galley.js';
import { closedPages } from './reader-first.js';
import { heldBeforeName, heldGalley, noteReplay, restoreBaseChunks, reuseReplay, sameVersion } from './name-run.js';
import { sourceClosure } from './closure.js';
import { mayCaptureNativeBlock, mayNeedRender, releaseRenderHold } from './render-hold.js';
import { collectFrozenBlockIds, collectFrozenBlocks } from './frozen-blocks.js';
import { queueIsolatedRender, renderIsolatedBlock } from './isolated-render.js';
import { preemptResidentRenders, queueRender as queueRenderHelper } from './render-pump.js';
import { startResidentRender, supersededLanding } from './resident-render.js';
import { prepareOpeningFonts } from './font-outlines.js';
import { bookReopen, skimReopen, typesetReopen } from './reopen-job.js';
import { reopenSnapshot } from './reopen-record.js';
import { withReplaceablePreviewJob } from './build-lease-preview.js';
import { shippingPriorityQuietMs } from './interactive-priority.js';
import { queueMovedOffsets as queueMovedOffsetsHelper } from './rescue-offsets.js';
import { isPathInside } from '../project-inputs.js';
import { instrumentEditRegions } from '../edit-regions.js';
import { chainWorkDue, scheduleBackground as scheduleBackgroundHelper } from './background-scheduler.js';
import { askFontHome, fontHomeLater, noteFontHomeGalley } from './font-home.js';
import { readAvailableMemoryWithin } from './available-memory.js';
import { typesetBlock as typesetBlockHelper } from './typeset-dispatch.js';
import { rescueBlock as rescueBlockHelper, isoGalley, outdateFailedPictures } from './rescue-block.js';
import { trailingGlueSpec } from './util/galley.js';
import { runChainPass as runChainPassHelper, chainAfterPass as chainAfterPassHelper, runWitnessPass } from './chain-pass.js';
import { runUpdateTypesetPhase } from './update-typeset-phase.js';
import { prepareUpdate, recordFurniturePreamble } from './update-prepare.js';
import { finalizeShippingExactUpdate, finalizeUpdate } from './update-finalize.js';
import { classifyResidentEdit } from './resident-edit-admission.js';
import { source, displayLists, geometry, fontFile, fontManifest, chunkSvg } from './public-accessors.js';
import { buildClosureDeferredResponse } from './update-response.js';
import {
  onCanonicalResult as onCanonicalResultHelper,
  cropCanonicalChunks as cropCanonicalChunksHelper,
  queueCanonicalFurniture, furnitureLanded, recutCanonicalFurniture, pruneFurniture, bandShown, bandKept, entryShown, printReading, startProved,
  readEarlierPaper, keepEarlierPaper,
  bindSettledFurniture, bindingDue, provisionalFolio, bandsApart, furnitureSourceKey,
  pumpCanonicalFurniture, placementVerified,
  verifyAgainstCanonical as verifyAgainstCanonicalHelper,
} from './canonical-arrival.js';
import { asyncRepaginate as asyncRepaginateHelper } from './async-repaginate.js';
import { noteOvertakenPage, noteOwedPages, noteWrittenBlock } from './page-warm-queue.js';
import { notePageArtLanding } from './page-art.js';
import { pageHfSig } from './header-footer.js';
import { buildPagePatches } from './page-patches.js';
import { adoptGalleyBlock, exactFallbackEligible, exitStateVec, galleyIdentityHash } from './galley-adoption.js';
import { cropRenderTargets } from './render-chunks.js';
import {
  checkpointAllocation, checkpointBudgetFor, checkpointKeepSet, checkpointMemoryFloorKb,
  engineCheckpointOptions, gridMissingBoundaries, memoryCheckpointCeiling, nearestCheckpoint, nextTypesetCost,
} from './checkpoint-selection.js';
import { reapDyingPids } from './dying-pids.js';
import {
  checkpointIndicesForPeers,
  enforceCheckpointCap as enforceCheckpointCapHelper,
  retireOffGrid as retireOffGridHelper,
  sharedCheckpointBudget,
  propagationCheckpointHold,
} from './checkpoint-retirement.js';
import {
  bootShipping as bootShippingHelper,
  makeShippingChain,
  queueShipBoot as queueShipBootHelper,
  shippingBaselineInFlight,
  shippingPageCountChanged,
  releaseHeldBaseline,
  requestCanonicalBaseline,
  shipUpdate as shipUpdateHelper,
  plantForReader,
} from './shipping-manager.js';
import { opaqueUpdate as opaqueUpdateHelper } from './opaque-mode.js';
import {
  clearShipPacing,
  physicalReplayReady,
  deferShipUpdate,
  immediateShipUpdate,
  keySeenThroughChain,
  noteDisplayDemand as noteDisplayDemandHelper,
  noteShipActivity,
} from './ship-pacing.js';
import { scheduleStructuredReprobe as scheduleStructuredReprobeHelper } from './structured-reprobe.js';
import { teardownResidentTree } from './teardown-tree.js';
import {
  DRIVER_BOOT_FILE,
  buildDriverBoot,
  buildDriverSource,
  buildStateJobBody,
  buildVolatilePrelude,
} from './tex-templates.js';
import { isoCompile as isoCompileHelper } from './iso-compile.js';
import { coldResumeAhead, rescueWaitMs, waitForRescueChange, wakeRescues } from './rescue-scheduling.js';
import { fnv1a } from '../hash.js';
import { buildJobBlockBody } from './job-body.js';
import { classifyPlainPreviewEdit } from './plain-preview.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));

const BASE_COUNTERS = [
  'part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph',
  'equation', 'figure', 'table', 'footnote',
];
const HEADING_RE = /^\s*\\(chapter|section|subsection|subsubsection|paragraph|subparagraph)\b/;
const JOB_TIMEOUT = Number(process.env.TDOM_JOB_TIMEOUT || 12_000);
const BOOT_TIMEOUT = 60_000;
// The owed display lists (page-patches.js): how many pages one slice builds
// and sends, how long a slice waits while a keystroke is being answered, and
// how long after the last keystroke the slices start. While the typing goes
// on they wait: sent between the keys, twenty-three events of 0.8 MB took
// the viewer longer to read than the engine to make, and the next
// keystroke's own page stood in line behind them (shown after 121 ms where
// 23 is usual). The pages they bring are far from the edit.
const WARM_SNAPSHOT_QUIET_MS = 150;
const NO_FURNITURE = { h: null, f: null, folio: false };
const OPENING_FURNITURE = { choice: NO_FURNITURE, sig: 0 };
// (a sheet whose placement is not verified: nothing of its furniture, whatever is cached)
const UNPLACED_FURNITURE = { choice: NO_FURNITURE, sig: '-|-|' };
// A furniture witness replay whose typeset failed without an edit (a fork
// failure) is tried again this many times, this long apart, then settled.
const WITNESS_RETRIES = 2;
const WITNESS_RETRY_MS = 250;

const OWED_SLICE_PAGES = 4;
const OWED_BUSY_WAIT_MS = 20;
const OWED_QUIET_MS = Number(process.env.TDOM_OWED_QUIET_MS) >= 0 && process.env.TDOM_OWED_QUIET_MS !== ''
  ? Number(process.env.TDOM_OWED_QUIET_MS) : 300;
// Definition-bearing body edits: a macro/environment/length defined (or
// undefined) in a BODY block can change the meaning of every later block in
// ways the exit-state vector cannot see. Such edits forfeit checkpoint-suffix
// preservation and take the conservative path: serial re-typeset of the
// suffix, off the hot path.
const DEF_RE =
  /\\(def|edef|gdef|xdef|newcommand|renewcommand|providecommand|DeclareRobustCommand|DeclareMathOperator|let|futurelet|newenvironment|renewenvironment|newcounter|newtheorem|newlength|newsavebox|setlength|addtolength|makeatletter|catcode|pagestyle|onecolumn|twocolumn)\b/;

export class CheckpointEngine {
  // (the contents files' hash for a list of pages, kept while that list is: contentsWanted)
  #contentsWanted = new WeakMap();

  constructor({ workDir, docDir, overlayDir = null }) {
    initializeEngineState(this, {
      workDir,
      docDir,
      overlayDir,
      baseCounters: BASE_COUNTERS,
      makeShipping: () => this.#makeShipping(),
      onCanonicalResult: (info) => this.#onCanonicalResult(info),
    });
  }

  /** Serialize access to the resident chain (jobBlock/currentJob users). */
  #locked(fn) {
    const run = this.chainLock.then(fn);
    this.chainLock = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  // ------------------------------------------------------------ lifecycle

  get hfPending() {
    // The body may still be establishing the page styles while furniture waits.
    return !this.closed && this.mode === 'structured' && !!(this.opening || this.hfScheduleQueued ||
      this.hfJob || this.hfRendering || this.hfCanonRunning || this.hfCanonRetry ||
      (this.hfWitness && !this.hfWitness.settled) || (this.hfEarlier && !this.hfEarlier.done) ||
      this.hfBindings?.get(this.canonical.last?.id)?.checking || bindingDue(this));
  }

  /** Where the reader is, for the walk that opens the document or moves Live
   * to another chapter (reader-first.js): `offset` in the source file.
   * `gone`: another chapter is in front, and this walk is nobody's. */
  noteReader(place) {
    if (typeof place?.file !== 'string' || !(Number(place.offset) >= 0)) return false;
    this.reader = { file: place.file, offset: Number(place.offset), ...(place.gone ? { gone: true } : {}) };
    return true;
  }

  async open(text, file = 'main.tex', { canonicalBaseline = true, projectSeeds = true, firstPaper = false, buildAux, reader = null } = {}) {
    resetOpenState(this, text, file);
    this.readerHold = this.reader = null;
    this.noteReader(reader);
    // The opening phase belongs to the opened revision (`rev`, reserved
    // below): it ends once that revision's baseline canonical has landed,
    // failed or been superseded by an edit, and the body work is idle
    // (#finishOpening). A later revision's canonical never extends it.
    const opening = this.opening = { rev: this.srcRev + 1 };
    this.openingAuthority = null;
    // The canonical baseline compiles the opened source by itself and needs
    // nothing from the resident tree: start it beside the boot walk instead
    // of after it. On the 316-page book the walk (76 s) and the 3-pass
    // baseline (125 s) ran in series, and no keystroke could be anchored
    // until both had finished. Every open path ends with exactly one srcRev
    // increment and schedule() of this same text; that call finds this job
    // running, or its generation current (#reconcile), and adds no compile.
    // An open that adopts a Build generation right after skips it (and
    // places that Build's aux family instead of the project's last one); a
    // reopen for a changed bibliography or preamble input starts its aux
    // from nothing, as before.
    const source = this.store.get(file);
    const reserved = this.srcRev + 1;
    // The Build has already proved its root and project inputs. Its own
    // aux is available before the generation is committed after the walk.
    const useRefs = process.env.TDOM_OPEN_REFS !== '0';
    if (useRefs && !canonicalBaseline) opening.aux = buildAux;
    this.canonical.restoreProjectSeeds(file, source, {
      place: canonicalBaseline && projectSeeds,
      onSameInputs: useRefs ? (aux) => { opening.aux = aux; } : null,
    });
    // (it starts before the gate has read the source: ship-paint.lua)
    this.canonical.shipPaintWatch = true;
    if (canonicalBaseline && process.env.TDOM_CANON_EARLY_BASELINE !== '0') {
      this.canonical.schedule(source, reserved, { firstPaper });
    }
    try {
      return await this.#update({ editLabel: 'open' });
    } catch (error) {
      // The baseline may still land as `reserved`: never publish another
      // source under that revision.
      if (canonicalBaseline && this.srcRev < reserved) this.srcRev = reserved;
      throw error;
    } finally {
      opening.aux = null;
      void this.#finishOpening(opening);
    }
  }

  #bodyBusy() {
    return this.updating || this.editPending > 0 || this.warming || this.bgActive || this.pendingChain ||
      this.tocOwed || this.coldDirty.size || this.rescuePumping || this.rescueQueue.size || this.renderPumping ||
      this.renderWant.size || this.isoRenderPending?.size || this.owedPaging || this.canonicalBodyWork > 0 ||
      this.shipBooting || this.shipBootTimer || this.shipRetry?.activeAttemptId != null ||
      this.navigationPending > 0 || this.canonical.svgInFlight?.size;
  }

  /** Whether the opened revision's baseline canonical is still to come: it
   * has neither landed nor failed, and no edit has superseded it. Work the
   * canonical renderer has for a later revision (an edit's idle timer, a
   * compile queued behind the baseline) is not the opening's (A1). With
   * canonical scheduling disabled nothing is queued, and nothing is owed. */
  #openingBaselineOwed(opening) {
    if (this.srcRev !== opening.rev) return false;
    const canonical = this.canonical;
    if (canonical.last?.rev === opening.rev) return false;
    return canonical.runningJob?.rev === opening.rev || canonical.pendingJob?.rev === opening.rev;
  }

  /** The work an opening an edit has superseded still waits for: the edit
   * in progress, and what establishes the resident layout (the opening's
   * rescues, a cold keystroke's block, a canonical result being verified).
   * Not the work every keystroke re-arms while the typing goes on (its
   * deferred settle, the shipping chain's boot timer, caret warms, renders,
   * owed lists): in the production server one of them was always pending,
   * and an opening superseded at +1 s lasted until the typing stopped
   * (round 21). */
  #openingWorkBusy() {
    return this.updating || this.editPending > 0 || this.rescuePumping || this.rescueQueue.size > 0 ||
      this.coldDirty.size > 0 || this.canonicalBodyWork > 0 || this.pendingChain?.kind === 'cold';
  }

  async #finishOpening(opening) {
    // Observe the queues without draining or scheduling them. In particular,
    // CanonicalRenderer owns its baseline wakeup and retry policy.
    while (!this.closed && this.opening === opening) {
      const superseded = this.srcRev !== opening.rev;
      // The body scheduler can be in its idle gate before it queues a grid
      // pass. Wait for that task and any successor it scheduled (an unedited
      // opening: c53846b's settle point).
      if (!superseded) {
        const background = this.bgTask;
        await background;
        if (this.closed || this.opening !== opening) return;
        if (this.bgTask !== background) continue;
      }
      if ((superseded ? this.#openingWorkBusy() : this.#bodyBusy()) || this.#openingBaselineOwed(opening)) {
        await new Promise((resolve) => setTimeout(resolve, 25).unref());
        continue;
      }
      const generation = this.canonical.last;
      this.openingAuthority = generation?.rev === this.srcRev ? { id: generation.id, rev: generation.rev } : null;
      this.opening = null;
      if (this.mode === 'structured') this.#deferHeaders({ afterOpening: true });
      this.onOpeningSettled?.();
      return;
    }
  }

  // Resident-only callers can disable canonical scheduling. Their opening
  // ends when the same resident queues drain.
  // `between`: the header job's own steps (its discovery, the witness replay
  // and the runs job), which run in the gaps of a typing that goes on: a
  // keystroke, a pass, a caret warm, a rescue or a canonical result being
  // verified go first, and body work whose gate has passed; body work still
  // waiting for its gate, renders, the shipping chain and a compile do not
  // hold them (round 21: the first map waited for the typing to stop).
  async #waitForFurnitureIdle(wanted, { between = false } = {}) {
    while (!this.closed && wanted()) {
      if (!this.opening && (between ? this.#furnitureMayRun() : !this.#bodyBusy() && !this.canonical.running)) return true;
      await new Promise((resolve) => setTimeout(resolve, 25).unref());
    }
    return false;
  }

  // (of the renders only the current edit's own cohort goes first, its
  // pixels the next thing the page shows: render-pump.js. The others are not
  // waited for: queued ones wait themselves for a pause in the typing,
  // render-pump.js and isolated-render.js renderIdleGate, and a held one
  // spans keystrokes; each held the first map back for seconds)
  #furnitureMayRun() {
    const cohort = this.interactiveRenderCohort;
    return !this.updating && !(this.editPending > 0) && !this.warming && !this.bgActive && !this.rescuePumping &&
      !this.rescueQueue.size && !this.coldDirty.size && !(this.canonicalBodyWork > 0) &&
      !(this.navigationPending > 0) && !chainWorkDue(this) &&
      !(cohort?.rev === this.srcRev && (cohort.queued.size || cohort.active.size));
  }

  /**
   * Retarget every TeX path resolver to the active editor document. A fresh
   * open deliberately forces checkpoint 0 to reboot even when two projects
   * happen to have byte-identical preambles: their local classes, images,
   * aux state and child files are different compilation inputs.
   */
  async setDocumentContext({ docDir, sourceDir = docDir, overlayDir = null, force = false } = {}) {
    const nextDir = path.resolve(docDir || this.workDir);
    const nextSource = path.resolve(sourceDir || nextDir);
    const nextOverlay = overlayDir ? path.resolve(overlayDir) : null;
    if (!force && nextDir === this.docDir && nextSource === this.sourceDir && nextOverlay === this.overlayDir) return false;
    this.bgAbort = true;
    if (this.bgActive && !this.coldWalking) {
      abortBackgroundJob(this, 'background pass pre-empted by a document switch');
    }
    // (the task may be asleep in its idle gate: background-scheduler.js)
    this.bgGateWake?.();
    await this.bgTask.catch(() => {});
    return this.#locked(async () => {
      await this.canonical.resetDocument(nextDir, nextOverlay, nextSource);
      // The replacement shipping chain captures these input roots at
      // construction, just like the canonical renderer above.
      this.docDir = nextDir;
      this.sourceDir = nextSource;
      this.overlayDir = nextOverlay;
      clearTimeout(this.shipBootTimer);
      this.shipBootTimer = null;
      clearShipPacing(this);
      if (this.shipping) {
        await this.shipping.close().catch(() => {});
        this.shipping = this.#makeShipping();
      }
      for (const watcher of this.watchers.values()) {
        try { watcher.close(); } catch { /* already closed */ }
      }
      this.watchers.clear();
      this.includes.clear();
      this.resourceReads.clear();
      this.preHash = null;
      this.preGate = null;
      this.opaqueStickyPre = null;
      // (the chain and the compiles of the document before are gone: its root
      // is started again below, and asks what is free then, boot-root.js.
      // What that document weighed says nothing of this one either: with it
      // kept and nothing read yet, the first budget of every document opened
      // after another was the least grid, for the whole of its boot walk.)
      this.memoryFree = null;
      this.confirmedLiveHeapKb = 0;
      this.cloneChargeKb = 0;
      this.budgetedHeapKb = 0;
      return true;
    });
  }

  async edit(start, end, replacement, file = this.file, projectInputChanges = null) {
    const p1 = this.store.position(file, start);
    const p2 = this.store.position(file, end);
    const editLabel = `${file}:${p1.line}:${p1.column}-${p2.line}:${p2.column}`;
    const before = this.store.get(file);
    const baseSrcRev = this.srcRev;
    if (projectInputChanges && (
      projectInputChanges.unknown === true ||
      (Array.isArray(projectInputChanges.changed) && projectInputChanges.changed.length > 0) ||
      (Array.isArray(projectInputChanges.removed) && projectInputChanges.removed.length > 0)
    )) {
      // A combined root+overlay request advances both input dimensions. If
      // the root later returns to old bytes, its prior canonical generation
      // is reused only when every changed child hashes back to its compiled
      // bytes (canonical content identity); otherwise it stays rejected.
      this.canonical.invalidateInputs(projectInputChanges);
    }
    this.store.applyEdit(file, start, end, replacement);
    const editContext = Object.freeze({
      file,
      start,
      end,
      replacement,
      before,
      after: this.store.get(file),
      baseSrcRev,
    });
    return this.#update({ editLabel, editContext, projectInputChanges });
  }

  /**
   * Materialize and pin the checkpoint immediately before/after the source
   * block under the editor caret. This runs on the same preemptible background
   * chain as other resident maintenance: a real edit kills it immediately,
   * and stale source revisions can never publish state. The endpoint returns
   * its promise to tests, while the app deliberately schedules it fire-and-
   * forget during cursor idle time.
   */
  async warmPage(pageNumber, { again = false, ahead = false } = {}) {
    // (the page the reader is on: its head and foot bands are cut first,
    // canonical-arrival.js bandsWanted; not a page warmed again behind it)
    if (!again) {
      this.viewPage = Number(pageNumber);
      // (and a process of the shipping chain left just before it)
      plantForReader(this);
      // (the reader's page: its drawn head and foot, rendered if they show no band)
      this.#queueFurnitureRender();
    }
    const page = this.pages.find(item => item.number === Number(pageNumber));
    const ids = new Set(page?.draw?.map(draw => draw.u?.blockId));
    const block = this.blocks.find(item => ids.has(item.id));
    if (!block) return { status: 'rejected', reason: 'unknown-page' };
    const result = await this.warmEditOffset(block.start, block.file ?? this.file, { caret: false, block });
    // A later warm overtook it before its pictures were made: warmed again
    // once nothing else runs (page-warm-queue.js)
    if (!this.opening && !ahead && result?.status === 'superseded') {
      noteOvertakenPage(this, Number(pageNumber), (n, options) => this.warmPage(n, { again: true, ...options }));
    }
    return result;
  }

  /** Exact-pixel chunks a block publishes (status reporting). */
  chunkTargetsOf(block) {
    return this.#chunkTargets(block);
  }

  // `caret`: the offset is where the editor's caret is (the host's focus),
  // not the top of a page the viewer is showing (warmPage), which names its
  // `block`: the offset where one starts is also where the one before it ends.
  async warmEditOffset(offset, file = this.file, { caret = true, block: named = null } = {}) {
    // A caret move is the earliest sign of editing: it boots a retired chain.
    if (!this.closed) this.#noteShipActivity();
    if (this.tateExact) return { status: 'rejected', reason: 'exact-page-policy' };
    const sourceFile = path.resolve(this.docDir, file);
    const rootFile = path.resolve(this.docDir, this.file);
    const source = sourceFile === rootFile ? this.getSource() : this.includes.get(sourceFile)?.text;
    if (typeof source !== 'string') return { status: 'rejected', reason: 'unknown-source' };
    const numericOffset = Math.max(0, Math.min(source.length, Math.floor(Number(offset))));
    if (!Number.isFinite(numericOffset) || !this.blocks.length || this.closed) {
      return { status: 'rejected', reason: 'invalid-offset' };
    }
    const request = ++this.warmSeq;
    const sourceRev = this.srcRev;
    const target = named ? this.blocks.indexOf(named) : this.blocks.findIndex((block, index) => {
      if (block.sourceParts) return block.sourceParts.some(part =>
        path.resolve(this.docDir, part.file) === sourceFile && numericOffset >= part.start && numericOffset <= part.end);
      if (path.resolve(this.docDir, block.file ?? this.file) !== sourceFile) return false;
      const start = Number(block.start);
      const end = Number(block.end);
      if (Number.isFinite(start) && Number.isFinite(end) && numericOffset >= start && numericOffset <= end) {
        return true;
      }
      return index === this.blocks.length - 1 && numericOffset >= end;
    });
    if (target < 0) return { status: 'rejected', reason: 'outside-body' };
    if (caret) this.caretWarm = { target, sourceRev };
    else noteWrittenBlock(this);
    if (caret) {
      // (and a process of the shipping chain left just before the caret)
      // (in a file the root reads once, the unit of that read: a key there
      // is replayed from the boundary before it, wherever in the file it is)
      const reads = sourceFile === rootFile ? [] : (this.shippingIncludeTrace ?? [])
        .filter((read) => typeof read?.actualPath === 'string' && path.resolve(read.actualPath) === sourceFile);
      this.shipCaret = sourceFile === rootFile
        ? { offset: numericOffset, srcRev: sourceRev }
        : reads.length === 1 && Number.isInteger(reads[0].rootUnit) ? { unit: reads[0].rootUnit, srcRev: sourceRev } : null;
      plantForReader(this);
    }
    // The caret's own boundaries outlive a later warm for a page the viewer
    // shows. That warm pins the page's first block and its unrendered ones;
    // the caret's pins came after them and fell off the end of the list, the
    // checkpoint in front of the caret's block was retired, and the first
    // keystroke replayed from the top of the page (7 blocks, 0.3 s measured,
    // every time the paper had been scrolled or a canonical had landed after
    // the caret was placed).
    const caretTarget = this.caretWarm?.sourceRev === sourceRev && this.caretWarm.target !== target &&
      this.caretWarm.target < this.blocks.length ? this.caretWarm.target : null;
    const caretPins = caretTarget === null ? [] : [caretTarget, caretTarget + 1];

    // A page is published atomically. Warm its missing exact neighbors too;
    // a fast edited chunk alone cannot replace an otherwise unpaintable page.
    const targetId = this.blocks[target].id;
    // and bring the caret page's queued rescues to the front of the pump
    const physical = physicalReplayReady(this);
    const focus = physical ? new Set(this.rescueQueue.has(targetId) ? [targetId] : [])
      : focusRescueIds(this.pages, new Set([targetId]), this.rescueQueue);
    if (focus.size) {
      this.rescueFocus = focus;
      wakeRescues(this);
    }
    // (the pages an edit of this block will publish together: its own and
    // the ones a straddling block ties to it. A keystroke replays from the
    // checkpoint before the first block there whose exact pixels are stale,
    // so a tied page left out of the warm sent the first keystrokes of a
    // book back to a distant checkpoint: 2.3 s each, measured)
    const pageIds = physical ? new Set([targetId]) : new Set([
      ...this.pages.filter(page => page.draw?.some(draw => draw.u?.blockId === targetId))
        .flatMap(page => page.draw.map(draw => draw.u?.blockId)),
      ...editPageRenderIds(this.blocks, this.pages, new Set([targetId])),
    ]);
    if (physical && caretTarget !== null) pageIds.add(this.blocks[caretTarget].id);
    const missing = this.blocks.map((block, index) => ({ block, index })).filter(({ block }) =>
      pageIds.has(block.id) && block.needsRender && this.#chunkTargets(block).some(chunk =>
        this.chunks.get(chunk.key)?.forGalley !== block.galleyHash));
    // (a caret on this page whose boundaries are gone is walked to as well)
    const caretOwed = caretTarget !== null && pageIds.has(this.blocks[caretTarget].id) &&
      !(this.checkpoints.has(caretTarget) && this.checkpoints.has(caretTarget + 1)) ? [caretTarget] : [];
    const first = Math.min(target, ...caretOwed, ...missing.map(item => item.index));
    const last = Math.max(target, ...caretOwed, ...missing.map(item => item.index));
    this.warmInfo = { status: 'scheduled', sourceRev, target, offset: numericOffset, file: sourceFile };
    // While the typing goes on, a warm that would have to walk waits for it
    // to pause. The host sends a warm after every keystroke; a walk begun
    // between two of them holds the chain lock for the block it is in, and
    // the next keystroke waits for that block (in a book, the heading after
    // the paragraph: 40 to 60 ms of every other keystroke once the settle
    // pass had started moving the blocks behind the caret). The walk is for
    // the pixels around the caret, and the text there is still moving. A
    // lone keystroke (the one before it more than 400 ms back) is not held.
    const walks = caretOwed.length > 0 || !this.checkpoints.has(target) || !this.checkpoints.has(target + 1) ||
      missing.some(item => !this.checkpoints.has(item.index));
    const sinceEdit = Date.now() - (this.lastEditAt ?? 0);
    if (walks && (this.editGapMs ?? Infinity) < 400 && sinceEdit < 400) {
      await new Promise((resolve) => setTimeout(resolve, 400 - sinceEdit));
      if (this.closed || request !== this.warmSeq || sourceRev !== this.srcRev || this.editPending > 0) {
        return { status: 'superseded', sourceRev, target };
      }
      return this.warmEditOffset(offset, file, { caret, block: named });
    }
    // Cursor movement outranks background rescue/settle work, but never an
    // edit. Reuse the established abort path so a deep LuaTeX-ja job cannot
    // hold the foreground lock until its timeout.
    this.bgAbort = true;
    this.warmsWaiting++;
    // A warm walk being superseded stops at its next block boundary instead:
    // its in-flight STEP child is the walk's only continuation, and killing
    // it threw the replay away (viewer page, file focus and caret warms for
    // one region each restarted from the same distant checkpoint).
    if (!this.warming && !this.coldWalking) abortBackgroundJob(this, 'background pass pre-empted by edit-locus warming');
    // (the task may be asleep in its idle gate: background-scheduler.js)
    this.bgGateWake?.();
    await this.bgTask.catch(() => {});
    const startedAt = performance.now();
    const run = this.#locked(async () => {
      // The flag stands until this warm holds the lock, as it does for an
      // edit: the adoption of an isolated result (#asyncRescueOne) walks the
      // chain and is not part of bgTask. Lowered before that walk had seen
      // it, the job killed above counted as a failure of the text: its block
      // was compiled in isolation, the rest of a 19-page chapter followed
      // from that state, every picture of it was drawn again, and this warm
      // waited 27 s for the lock.
      this.warmsWaiting--;
      if (!this.closed && !this.warmsWaiting && !this.editPending) this.bgAbort = false;
      // A keystroke that arrived meanwhile owns the next turn of the lock: it
      // set bgAbort and is waiting for the same task this warm waited for.
      // Walking the whole prefix ahead of it cost it 56 s (measured).
      if (this.closed || request !== this.warmSeq || sourceRev !== this.srcRev || this.editPending > 0) {
        if (!this.bgAbort) this.#kickPendingChain();
        return { status: 'superseded', sourceRev, target };
      }
      this.warmInfo = { status: 'running', sourceRev, target, offset: numericOffset, file: sourceFile };
      // Pin before walking: #jobBlock retires off-grid parents as soon as a
      // successor exists, so a late pin would lose the exact boundary we are
      // warming for the first keystroke.
      // The page's blocks that still lack exact pixels are pinned too: their
      // render runs after the walk has passed them, from the checkpoint in
      // front of each. Left unpinned, a document that affords three
      // checkpoints retired those before the render started, the warm ended
      // "ready" with the headings of the page still unrendered, and the first
      // keystrokes replayed from the start of the book to draw them.
      this.editHold = [...new Set([target, target + 1, ...caretPins, ...missing.map(item => item.index), ...this.editHold])]
        .filter((idx) => idx >= 0 && idx <= this.blocks.length)
        .slice(0, 8 + caretPins.length + Math.min(16, missing.length));
      // A block without its pixels needs the walk only for the checkpoint in
      // front of it: its render starts there. With that checkpoint standing
      // (pinned just above) the render is asked for and nothing is typeset.
      // Typing in a paragraph with a formula, the paragraph is without the
      // pixels of its newest text after every keystroke: the caret's warm
      // walked each time, typeset the paragraph again and the heading after
      // it (50 to 85 ms in a book), and the next keystroke waited for that
      // block to end (22 to 68 ms of every keystroke once the typing had
      // gone on for two seconds).
      const unreached = missing.filter(item => !this.checkpoints.has(item.index));
      if (!unreached.length && !caretOwed.length && this.checkpoints.has(target) && this.checkpoints.has(target + 1)) {
        for (const item of missing) this.#queueRender(item.block.id, { interactiveRev: sourceRev });
        this.#enforceCheckpointCap();
        // (this warm stopped the scheduler on its way in: chain work a
        // keystroke left for later goes back to it, as after a walk)
        this.#kickPendingChain();
        const ready = {
          status: 'ready',
          sourceRev,
          target,
          from: target,
          replayed: 0,
          ms: performance.now() - startedAt,
        };
        this.warmInfo = ready;
        this.#offerSpare(target);
        return ready;
      }
      const from = this.#nearestCheckpoint(first);
      let changed = false;
      const beforeChunksRev = this.chunks.rev;
      this.bgActive = true;
      this.warming = true;
      this.bgWalkTarget = target;
      this.walkRetains = true;
      this.walkRetainedAt = performance.now();
      this.walkRetainedIdx = null;
      let replayed;
      try {
        replayed = await this.#retypesetChain(
          from,
          last,
          (idx, blockChanged) => {
            changed ||= blockChanged;
            const block = this.blocks[idx];
            if (pageIds.has(block.id) && block.needsRender) this.#queueRender(block.id, { interactiveRev: sourceRev });
          },
          () => this.bgAbort || this.editPending > 0 || request !== this.warmSeq || sourceRev !== this.srcRev
        );
      } finally {
        this.bgActive = false;
        this.warming = false;
        this.bgWalkTarget = null;
        endWalkRetain(this);
      }
      // A block the walk typeset for the first time on the resident path only
      // now knows it wants exact pixels: it was not among the pins above, the
      // checkpoint in front of it is gone again, and its render fell to the
      // slow isolated queue. On the 389-page book two such blocks (a
      // paragraph with a footnote, one with a quote) were still unrendered
      // 30 s after the caret arrived, and the first keystroke waited for
      // them (1.0 to 1.3 s). Walk the page once more, with those pinned.
      const stillOwed = () => this.blocks.map((block, index) => ({ block, index })).filter(({ block, index }) =>
        pageIds.has(block.id) && block.needsRender && !this.checkpoints.has(index) &&
        this.#chunkTargets(block).some(chunk => this.chunks.get(chunk.key)?.forGalley !== block.galleyHash))
        .map(item => item.index);
      const late = replayed < 0 || this.bgAbort || request !== this.warmSeq || sourceRev !== this.srcRev ? [] : stillOwed();
      if (late.length) {
        this.editHold = [...new Set([target, target + 1, ...caretPins, ...late, ...this.editHold])].slice(0, 24 + caretPins.length);
        const again = this.#nearestCheckpoint(Math.min(...late));
        this.bgActive = true;
        this.warming = true;
        this.bgWalkTarget = target;
        try {
          const more = await this.#retypesetChain(
            again,
            Math.max(...late),
            (idx, blockChanged) => {
              changed ||= blockChanged;
              const block = this.blocks[idx];
              if (pageIds.has(block.id) && block.needsRender) this.#queueRender(block.id, { interactiveRev: sourceRev });
            },
            () => this.bgAbort || this.editPending > 0 || request !== this.warmSeq || sourceRev !== this.srcRev
          );
          if (more < 0) replayed = more;
        } finally {
          this.bgActive = false;
          this.warming = false;
          this.bgWalkTarget = null;
        }
        for (const index of late) if (!missing.some(item => item.index === index)) missing.push({ block: this.blocks[index], index });
      }
      if (replayed < 0 || this.bgAbort || request !== this.warmSeq || sourceRev !== this.srcRev) {
        // Pin the boundary this walk reached so the warm that superseded it
        // resumes there rather than at the walk's starting checkpoint.
        const reached = from + (replayed < 0 ? -replayed - 1 : replayed);
        if (sourceRev === this.srcRev && this.checkpoints.has(reached)) {
          this.editHold = [...new Set([reached, ...this.editHold])].slice(0, 8);
        }
        this.#kickPendingChain();
        return { status: 'superseded', sourceRev, target };
      }
      // The walk asks for a render as it typesets a block, and it stops in
      // front of the last one it was sent to: that block kept its checkpoint
      // and never got its render (the last block of the caret's pages on the
      // 389-page book, every time; the first keystroke then waited 0.45 s
      // for it). Ask for every page block that is still without its pixels.
      for (let index = 0; index < this.blocks.length; index++) {
        const item = this.blocks[index];
        if (!pageIds.has(item.id) || !item.needsRender || !this.checkpoints.has(index)) continue;
        if (!this.#chunkTargets(item).some(chunk => this.chunks.get(chunk.key)?.forGalley !== item.galleyHash)) continue;
        this.#queueRender(item.id, { interactiveRev: sourceRev });
        if (!missing.some(entry => entry.index === index)) missing.push({ block: item, index });
      }
      // (still pinned while their render is queued; the next edit's own
      // pins replace these)
      const unrendered = missing.map(item => item.index).filter((idx) => {
        const block = this.blocks[idx];
        return block?.needsRender && this.#chunkTargets(block).some(chunk =>
          this.chunks.get(chunk.key)?.forGalley !== block.galleyHash);
      }).slice(0, 16);
      this.editHold = [...new Set([target, target + 1, from + replayed, ...unrendered, ...this.editHold])]
        .slice(0, 8 + unrendered.length);
      this.#enforceCheckpointCap();
      // A cached rescue can replace its PDF chunk without changing any
      // measured boxes or exit state. Its new version must reach page DLs.
      if (changed || this.chunks.rev !== beforeChunksRev) this.#asyncRepaginate();
      this.#kickPendingChain();
      const result = {
        status: this.checkpoints.has(target) && this.checkpoints.has(target + 1) ? 'ready' : 'incomplete',
        sourceRev,
        target,
        from,
        replayed,
        ms: performance.now() - startedAt,
      };
      this.warmInfo = result;
      if (result.status === 'ready') this.#offerSpare(target);
      return result;
    });
    this.bgTask = run.then(() => {}, () => {});
    return run;
  }

  /**
   * A caret warm pre-empts the deferred chain (including a cold walk) and
   * nothing re-arms it until the next edit. The host warms right after a
   * keystroke, so a budgeted keystroke whose block the warm then typeset
   * would never publish: hand whatever is pending back to the scheduler.
   */
  #kickPendingChain() {
    if (this.closed || !(this.pendingChain || this.#witnessOwed())) return;
    this.#scheduleBackground(0, [], { interactive: false, pageRenderIds: [] });
  }

  /**
   * An explicit Build outranks a caret warm walk. Stop the walk at its next
   * block boundary (the boundary it reached is pinned, so the next warm
   * resumes there) and report whether the resident is quiet enough for the
   * Build lease. Never touches an edit, the resident boot or a shipping boot.
   */
  async yieldWarmForBuild({ timeoutMs = 3000 } = {}) {
    if (!this.warming) return { yielded: false, warming: false };
    this.bgAbort = true;
    const task = this.bgTask;
    if (this.buildWarmYield?.task !== task) {
      const warmSeq = this.warmSeq, updateSeq = this.updateSeq;
      const info = this.warmInfo;
      const yielding = { task };
      this.buildWarmYield = yielding;
      void task.catch(() => {}).then(async () => {
        // Allow the acquire handler to install its lease before resuming.
        // This continuation also runs when the HTTP yield timed out.
        await new Promise(resolve => setTimeout(resolve, 0));
        await this.canonical.waitForBuildLease();
        if (this.closed || this.warming || this.updating || this.editPending > 0 ||
            this.warmSeq !== warmSeq || this.updateSeq !== updateSeq) return;
        this.bgAbort = false;
        if (info?.sourceRev === this.srcRev && Number.isFinite(info?.offset)) {
          await this.warmEditOffset(info.offset, info.file);
        } else this.#kickPendingChain();
      }).catch(err => this.diagnostics.push(err.message)).finally(() => {
        if (this.buildWarmYield === yielding) this.buildWarmYield = null;
      });
    }
    let timer;
    const outcome = await Promise.race([
      task.catch(() => {}).then(() => 'done'),
      new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); }),
    ]);
    clearTimeout(timer);
    return { yielded: outcome === 'done', warming: this.warming };
  }

  async close() {
    return closeEngine(this);
  }

  getSource() {
    return source(this.store, this.file);
  }

  getDisplayLists() {
    // (a page whose list is still owed to the viewers gets it here; it stays owed)
    const bodyContext = `${this.closureDeferred?.residentSrcRev ?? this.srcRev}/${this.pages.length}`;
    const contents = () => this.contentsWanted(this.pages);
    for (const page of this.pages) {
      if (!page.dl || (page.dl.hfKey ?? page.dl.hfSig) !== this.furnitureSig(page.number, page) ||
          (page.dl.shipPaint ?? null) !== (page.shipPaint ?? null) ||
          displayListBodyChanged(page, this.currentSpecs?.specs[page.number - 1], bodyContext, contents)) {
        page.dl = this.#displayList(page, bodyContext);
      }
    }
    return displayLists(this.pages);
  }

  getGeometry() {
    return geometry(this.geometry);
  }

  getFontFile(key) {
    return fontFile(this.fontFiles, key);
  }

  getFontManifest() {
    return fontManifest(this.fontFiles);
  }

  getChunkSVG(id) {
    return chunkSvg(this.chunks, id);
  }

  getDOM() {
    const canonicalInfo = this.canonical.info();
    return buildDomSnapshot({
      rev: this.rev,
      srcRev: this.srcRev,
      backendName: this.backendName,
      mode: this.mode,
      modeReasons: this.modeReasons,
      previewPolicy: this.previewPolicy,
      previewReasons: this.previewReasons,
      canonicalInfo,
      pages: this.pages,
      reportedPageCount: this.tateExact ? canonicalInfo.pageCount : undefined,
      checkpoints: this.checkpoints,
      blocks: this.closureDeferred ? [] : this.blocks,
      chunkTargets: (b) => this.#chunkTargets(b),
      file: this.file,
      position: (file, offset) => this.store.position(file, offset),
      lineStarts: (file) => this.store.lineStarts(file),
      memo: (this.domMemo ??= {}),
      labelTable: this.labelTable,
      preambleEditRegions: this.closureDeferred ? [] : this.preambleEditRegions,
    });
  }

  async exportPDF() {
    // The canonical layer IS the honest full path (plain lualatex to its
    // aux fixpoint); when its last compile already matches the current
    // source this returns the exact bytes the preview converged to.
    // NB: srcRev, not rev — canonical revisions live on the source axis
    // (async repaints advance this.rev without changing the source)
    const res = await this.canonical.ensure(this.getSource(), this.srcRev);
    return readFileSync(res.pdf);
  }

  // ---------------------------------------------------------- root/daemon

  async #ensureShim() {
    await ensureShim(this.workDir);
  }

  async #ensureServer() {
    if (this.server) return;
    this.server = net.createServer((sock) => this.#accept(sock));
    await new Promise((resolve) => this.server.listen(...daemonListenArgs(), resolve));
    this.port = daemonEndpointLua(this.server);
  }

  #accept(sock) {
    acceptPeer(this, sock);
  }

  #await(key, timeout = JOB_TIMEOUT) {
    return awaitWaiter(this.waiters, key, timeout);
  }

  _fulfill(key, value) {
    fulfillWaiter(this.waiters, key, value);
  }

  _reject(key, err) {
    rejectWaiter(this.waiters, key, err);
  }

  // message dispatch from Peer
  _onMessage(peer, msg) {
    handlePeerMessage(this, peer, msg);
  }

  typesetReopen(request, previousRoot) {
    return typesetReopen(this, previousRoot, request);
  }

  skimReopen(request, previousRoot) {
    return skimReopen(this, previousRoot, request);
  }

  /** The text the blocks of a file (its whole path) were cut from. */
  sourceText(file) {
    return file === path.resolve(this.docDir, this.file) ? this.getSource() : this.includes.get(file)?.text;
  }

  bookReopen(request, previousRoot, run) {
    return bookReopen(this, previousRoot, request, run);
  }

  /** A text in the place of block `idx`, set by itself from the resident roots
   * beside whatever walk runs (../early-block.js): a compile as a rescue's is,
   * of which the engine keeps nothing. Null when it cannot be made so. */
  setApart(idx, text, timeout) {
    // (at the head of a page of its own, which has room for all of it: a box that may break stays whole)
    const block = { ...this.blocks[idx], id: `apart-${this.nApart = (this.nApart ?? 0) + 1}`, text, galley: null,
      pageOffset: 0, pageRooms: null, pageShort: null, pageTop: false };
    const aside = Object.create(this, Object.fromEntries(Object.entries({
      isoFailCache: new Map(), isoForkBroken: new Set(), isoModeOf: new Map(), isoPageCache: null, diagnostics: [],
    }).map(([name, value]) => [name, { value, writable: true }])));
    return isoCompileHelper(aside, {
      block,
      idx,
      why: 'set apart',
      rescueCacheKey: () => block.id,
      needsRescue: (blockText, structuralSinks) => this.#needsRescue(blockText, structuralSinks),
      awaitRender: (key, most) => this.#await(key, Math.min(most, timeout)),
      isoCompileCold: () => Promise.resolve(null),
      noCold: true,
      unbroken: true,
      interactive: true, // (what was just typed, shown before the chapter stands)
    });
  }

  /** What a save keeps for the next session, or null while work is owed (reopen-record.js). */
  reopenSnapshot() {
    return reopenSnapshot(this, !!this.#bodyBusy());
  }

  async #bootRoot() {
    await bootRootHelper(this, {
      ensureShim: () => this.#ensureShim(),
      ensureServer: () => this.#ensureServer(),
      driverSource: (preamble) => this.#driverSource(preamble),
      awaitReady: (key, timeout) => this.#await(key, timeout),
      reject: (key, err) => this._reject(key, err),
      baseCounters: BASE_COUNTERS,
      bootTimeout: BOOT_TIMEOUT,
    });
  }

  #driverSource(preamble) {
    // Preamble fields such as \title/\author are printed later by
    // \maketitle.  Give them a disjoint id range and keep their real root
    // offsets so the glyphs emitted by that later block remain editable.
    const edit = instrumentEditRegions(preamble, { baseId: 1_000_000 });
    this.preambleEditRegions = edit.regions;
    // (the paths travel in a Lua file beside the driver, not in TeX source)
    writeFileSync(path.join(this.workDir, DRIVER_BOOT_FILE), buildDriverBoot({
      daemonPath: path.join(DIR, 'daemon.lua'),
      port: this.port,
      workDir: this.workDir,
      counters: this.counters,
      watch: this.defWatch ?? [],
      maybe: this.defMaybe ?? [],
    }));
    return buildDriverSource({
      preamble: preambleFromFolder(edit.text, this.store.get(this.file), this),
      daemonPath: path.join(DIR, 'daemon.lua'),
      port: this.port,
      workDir: this.workDir,
      counters: this.counters,
      realRoot: this.isoRealFork,
      labelTable: this.labelTable,
      hrefTable: this.hrefTable,
      geometry: this.geometry,
    });
  }

  // ------------------------------------------------------------- typeset

  /**
   * The caret stands in block `target`: the checkpoint in front of it makes
   * the spare continuation of the first keystroke now, with the fonts the
   * block's last job had to load (daemon.lua SPARE).
   */
  #offerSpare(target) {
    const ck = this.checkpoints.get(target);
    const block = this.blocks[target];
    if (!ck || !block || ck.vstale) return;
    const fonts = Buffer.from(block.galley?.fontList ?? '', 'utf8');
    ck.send(`SPARE ${target + 1} ${fonts.length}\n`);
    if (fonts.length) ck.sendRaw(fonts);
  }

  async #jobBlock(idx, override = null, replayToken = null) {
    const block = this.blocks[idx];
    const jobStarted = performance.now();
    const ck = this.checkpoints.get(idx);
    if (!ck) throw new Error(`no checkpoint at ${idx} for block ${block.id}`);
    this.jobInput = ck;
    await this.#reapDying(); // bound the live-fork set before minting ckpt idx+1
    // an edit that arrived meanwhile found no job to kill (#update): do not
    // start one it would wait for
    if (this.bgAbort && this.bgActive) {
      this.jobInput = null;
      const err = new Error('background pass aborted (edit waiting)');
      err.tdomAborted = true;
      throw err;
    }
    const { body, jobId, refSnapshot, prelude: jobPrelude, suffix: jobSuffix } = buildJobBlockBody({
      block,
      idx,
      blocks: this.blocks,
      ck,
      override,
      labelTable: this.labelTable,
      hrefTable: this.hrefTable,
      geometry: this.geometry,
      volatilePrelude: (i) => this.#volatilePrelude(i),
      defsPrelude: this.#defsPreludeFor(block),
    });
    // (what the next session replays to typeset what is typed while it opens)
    this.reopenRecord?.note(block, override ? override.text ?? null : block.text, jobPrelude, jobSuffix, body);
    const galleyKey = 'galley:' + jobId;
    const ckptKey = 'ckpt:' + (idx + 1);
    const galleyP = this.#await(galleyKey);
    const ckptP = this.#await(ckptKey);
    // mark both consumed so a late sibling rejection never surfaces as an
    // unhandled rejection after Promise.all already bailed on the first one
    galleyP.catch(() => {});
    ckptP.catch(() => {});
    this.currentJob = { galleyKey, ckptKey, parent: ck, ckptIdx: idx + 1, startedAt: performance.now() };
    let advance = false;
    let early = null;
    try {
      // An exact-render JOB already owns the exact TeX node list that the
      // asynchronous preview needs.  Retain it in the post-block checkpoint
      // instead of asking a later RENDER child to typeset the same source a
      // second time.  Capture only hot/small-document work; a long cold boot
      // is served by canonical pixels and must not retain a node list in
      // every checkpoint.
      const capture =
        !override &&
        ((mayCaptureNativeBlock(block) &&
          (!!block.galley || this.blocks.length <= Number(process.env.TDOM_RENDER_HOT_MAX || 64))) ||
          this.#checkpointKeepSet().has(idx + 1))
          ? `c${++this.captureSeq}`
          : '-';
      // Every JOB the edit waits for runs at the foreground QoS, including the
      // @state continuation of a rescued block and a block with no galley yet
      // (docs/03 §3.2).
      const interactive = this.updating && !this.bgActive || this.warming;
      const previous = this.blocks[idx - 1];
      // A background walk keeps one boundary per walkRetainMs of replay
      // (docs/10 §10.4a): an edit that kills its step then loses at most that
      // much, and the next walk starts there.
      if (replayToken && !override && this.bgActive && this.walkRetains &&
          performance.now() - (this.walkRetainedAt ?? 0) > this.walkRetainMs && !this.editHold.includes(idx)) {
        this.editHold = [idx, ...this.editHold.filter((k) => k !== this.walkRetainedIdx)].slice(0, 8);
        this.walkRetainedIdx = idx;
        this.walkRetainedAt = performance.now();
      }
      advance = !!replayToken && ck.replayToken === replayToken && !override &&
        !this.#checkpointKeepSet().has(idx) && !this.editHold.includes(idx) && !this.renderHold.has(idx) &&
        !this.renderWant.has(previous?.id) &&
        !this.rendering?.has(previous?.id + ':' + previous?.galleyHash);
      if (advance) {
        // Only this walk's unretained continuation is consumed. Frozen
        // document/edit/render owners always fork as before.
        this.checkpoints.delete(idx);
        this.currentJob.pid = ck.pid;
      }
      const calibrate = !override && this.calibrateInitialHeap && idx === this.blocks.length - 1;
      // the largest live heap measured in this root (reset with the root: a
      // galley kept from an older root does not carry its floor over)
      const liveFloor = this.confirmedLiveHeapKb || 0;
      const sentAt = process.env.TDOM_TRACE_JOB ? performance.timeOrigin + performance.now() : 0;
      // K: the job of the block a keystroke changed. Its checkpoint keeps a
      // spare continuation ready for the next keystroke (daemon.lua SPARE).
      const keystroke = !advance && !override && this.updating && !this.bgActive && !this.warming &&
        !!this.keystrokeSource?.has(block.id);
      // Once the header job has traced this root, every continuation uses
      // that coverage, including cold replays and convergence probes.
      // A rescued block's continuation only seeds its counters and labels.
      // That synthetic source cannot attest to the real block's furniture.
      // (An earlier version of the block typed again is its real source:
      // #heldBeforeName.)
      const watchFurniture = !this.opening && (!override || override.text != null) && !this.hfLiteralRoot &&
        this.hfWatchVersion;
      const watchNames = this.hfWatchNames;
      const trackFolio = !this.opening;
      // R: the job reports what TeX made of its lines as it read them
      // (ship-paint.js; only for a text the gate read paint at shipout in)
      const watchRead = (!override || override.text != null) &&
        !!this.shipPaintAt?.has(override?.text ?? block.text);
      const flags = (keystroke ? 'K' : '') + (trackFolio ? 'F' : '') + (watchFurniture ? `W${watchFurniture}` : '') +
        (watchRead ? 'R' : '');
      ck.send(`${advance ? 'STEP' : 'JOB'} ${jobId} ${idx + 1} ${body.length} ${capture} ${calibrate ? 'C' : interactive ? 'F' : 'B'} ${liveFloor}${flags ? ' ' + flags : ''}\n`);
      ck.sendRaw(body);
      // The block this edit changed ships its exact RENDER beside its JOB,
      // forked from the same entry state with the JOB's own prelude (label
      // definitions, \lastskip primer), instead of after the update ends
      // (docs/10 §10.4c): the pump then only crops that PDF. An edited block
      // is always a fork JOB (a walk consumes only clean blocks before the
      // first dirty one), so its input stays alive for the RENDER. One per
      // update, only the first keystroke after a pause with none waiting
      // behind it, and never for a block the pump can CAPTURE from this
      // JOB's node list.
      // A block the page can lay out from an earlier painted galley
      // (tex64-internal #103) sends it on every keystroke instead, one at a
      // time: the next keystroke does not kill it, and the pixels it lands
      // for this galley are shown until the block's newer text has its own
      // (holdExactGalley, #landHeldRender). Continuous typing keeps the
      // client's one request in flight, about a second apart on the 316-page
      // book: every edit looked like one after a pause, its RENDER was killed
      // by the next, and a box typed into got no exact pixels until the
      // typing stopped. (A block the pump can CAPTURE keeps the cheaper
      // CAPTURE; the pump holds that one the same way, render-pump.js.)
      const pause = (this.editGapMs ?? 0) > 400 && !(this.keystrokePending > 0);
      const holdable = this.#holdableRender(block);
      const hold = holdable && !this.heldRenders?.has(block.id);
      // TDOM_TRACE_RENDER=1: whether the edited block's exact RENDER left with its JOB, and why not
      if (process.env.TDOM_TRACE_RENDER && block.sourceChanged && block.needsRender && this.updating) {
        console.error('[early-render]', block.id, JSON.stringify({
          override: !!override, advance, capture: capture !== '-', mayCapture: mayCaptureNativeBlock(block),
          vstale: !!ck.vstale, bgActive: !!this.bgActive, already: this.earlyRenderUpdate === this.updateSeq,
          holdable, heldInFlight: !!this.heldRenders?.has(block.id), pause, gap: this.editGapMs,
        }));
      }
      if (!override && !advance && !(capture !== '-' && mayCaptureNativeBlock(block)) &&
          block.sourceChanged && block.needsRender && !ck.vstale &&
          this.updating && !this.bgActive && this.coldPreviewEarlyRender && this.earlyRenderUpdate !== this.updateSeq &&
          (hold || (!holdable && pause))) {
        try {
          early = startResidentRender(this, {
            block,
            ck,
            checkpointIndex: idx,
            body: Buffer.from(jobPrelude + block.text, 'utf8'),
            awaitRender: (key, timeout) => this.#await(key, timeout),
          });
          this.earlyRenderUpdate = this.updateSeq;
          if (hold) this.#holdRender(block.id, early);
          const unused = early;
          setTimeout(() => unused.discard(), 30_000).unref?.();
        } catch (err) {
          // an optimisation that failed (job dir): the pump renders as before
          this.diagnostics.push(`early render ${block.id}: ${err?.message ?? err}`);
          early = null;
        }
      }
      const [galley, nextCheckpoint] = await Promise.all([galleyP, ckptP]);
      if (galley.tdomRead) {
        if (watchRead) {
          const text = override?.text ?? block.text;
          galley.tdomReadAs = textAsRead(text, jobPrelude, galley.tdomRead,
            { at: this.shipPaintAt?.get(text), names: this.shipPaintNames });
        }
        delete galley.tdomRead;
      }
      if (watchFurniture && Number(galley.furniture?.watch) === watchFurniture) {
        galley.furniture.covered = watchNames;
      }
      if (watchFurniture) {
        for (const event of galley.events ?? []) {
          if (event.k === 'hfstate' && Number(event.watch) === watchFurniture) event.covered = watchNames;
        }
      }
      nextCheckpoint.replayToken = replayToken;
      if (replayToken && this.bgActive && this.walkRetains) {
        // Exclude recorder time from the replay retention interval.
        this.walkRetainedAt += galley.furnitureMs ?? 0;
      }
      this.confirmedLiveHeapKb = Math.max(this.confirmedLiveHeapKb || 0, nextCheckpoint.gcFloorKb || 0);
      // (Windows: every clone is charged its parent's whole private memory)
      this.cloneChargeKb = Math.max(this.cloneChargeKb || 0, nextCheckpoint.chargeKb || 0);
      // the live heap is first known here, during the boot walk, and it
      // grows with the document: keep the checkpoint budget inside memory
      if (this.#memoryFloorKb() > (this.budgetedHeapKb || 0) * 1.1) {
        this.budgetedHeapKb = this.#memoryFloorKb();
        const bounded = checkpointBudgetFor(this.blocks.length, {
          ceiling: this.checkpointCeiling,
          pageCount: this.canonicalPageCount,
          heapFloorKb: this.#memoryFloorKb(),
          freeBytes: this.memoryFree,
        });
        if (bounded < this.maxCheckpoints) {
          this.maxCheckpoints = bounded;
          this.checkpointKeepCache = null;
        }
      }
      if (process.env.TDOM_TRACE_JOB) {
        console.error('[job-gc]', jobId, JSON.stringify({ interactive, gcMs: nextCheckpoint.gcMs, ...galley.tm, sentAt,
          bothAt: performance.timeOrigin + performance.now(), step: advance, bodyBytes: body.length }));
      }
      // a keystroke waiting on this background step waited for its collect
      // too (report timing: lock.gcWaitedMs)
      if (!interactive) this.bgGcMsTotal = (this.bgGcMsTotal ?? 0) + (nextCheckpoint.gcMs ?? 0);
      const jobOverhead = (nextCheckpoint.gcMs ?? 0) + (galley.furnitureMs ?? 0);
      block.typesetCleanupMs = (block.typesetCleanupMs ?? 0) + jobOverhead;
      if (!override && block.nativeClosureRequired !== false && galley.closure === 'error') {
        const bad = this.checkpoints.get(idx + 1);
        if (bad) {
          try { bad.send('DIE\n'); } catch { /* peer gone */ }
          if (bad.pid) this.dyingPids.add(bad.pid);
          this.checkpoints.delete(idx + 1);
        }
        const err = new Error(
          `LuaLaTeX reported an error while typesetting ${block.id}` +
            (galley.closure_error ? `: ${galley.closure_error}` : '')
        );
        if (process.env.TDOM_TRACE_ERRORS) console.error(`[tdom-error] ${err.message}`);
        err.tdomClosure = true;
        throw err;
      }
      if (refSnapshot) {
        galley.tdomRefVals = refSnapshot;
        // Source scanning covers the wider citation/reference families
        // (natbib's \citep/\citet, biblatex's \autocite, cleveref, …)
        // whose package macros do not necessarily pass through the driver's
        // narrow \cite/\ref wrappers. Index those dependencies exactly like
        // daemon-reported ones so a later \bibitem/\label can re-typeset an
        // earlier consumer in the same incremental pass.
        galley.refs = [...new Set([...(galley.refs ?? []), ...Object.keys(refSnapshot)])];
      }
      // (what this version of the block takes to typeset: name-run.js)
      if (!override) galley.tdomJobMs = performance.now() - jobStarted - jobOverhead;
      this.#recordTypesetCost(block, performance.now() - jobStarted - jobOverhead);
      if (calibrate) this.calibrateInitialHeap = false;
      if (!advance) this.#retireOffGrid(idx);
      this.#enforceCheckpointCap(idx + 1);
      // the pump takes it only for this galley (render-pump.js)
      if (early) galley.tdomEarlyRender = early;
      // the pump's own RENDER of this galley uses the same label definitions
      if (!override) galley.tdomRenderPrelude = jobPrelude;
      return galley;
    } catch (err) {
      early?.discard();
      // A stuck fork child (e.g. a TeX infinite loop in this block) never
      // reads DIE from its socket — kill it hard or it spins at full CPU
      // forever. The pid arrived with the FORKED announcement. Guard > 0:
      // kill(-1) would signal every process the user owns.
      const pid = this.currentJob?.pid;
      if (pid && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
        // never leave the killed child selectable as a boundary (its CKPT
        // may have been registered before the galley failed)
        for (const [index, peer] of [...this.checkpoints]) {
          if (peer?.pid === pid && !(advance && index === idx)) {
            this.checkpoints.delete(index);
            this.dyingPids?.add(pid);
          }
        }
      }
      if (err?.tdomTimeout || err?.tdomInfra) {
        // forensics: a wedge here is an infrastructure event, not a content
        // one — record what was known so field incidents are attributable
        this.diagnostics.push(
          `galley ${jobId} ${err.tdomInfra ? 'fork-failed' : 'timed out'} at ckpt ${idx}` +
            (pid && pid > 0 ? ` (killed child ${pid})` : ' (no child ever announced)')
        );
        // a timeout with NO child announcement means the fork never happened
        // (or was swallowed): infrastructure, not this block's content
        if (err.tdomTimeout && !(pid && pid > 0)) err.tdomNoChild = true;
      }
      // STEP consumes its input process in place.  If this particular run
      // failed, the normal content-failure ladder may still need that exact
      // boundary for an @state continuation.  Mark only this consumptive
      // failure; #typesetBlock rebuilds the input from an older live TeX
      // checkpoint before attempting any fallback and never trusts the
      // failed continuation as an input state.
      if (advance) err.tdomConsumedReplayInput = idx;
      this._reject(galleyKey, err);
      this._reject(ckptKey, err);
      throw err;
    } finally {
      this.currentJob = null;
      this.jobInput = null;
    }
  }

  async #typesetBlock(idx, replayToken = null) {
    const block = this.blocks[idx];
    const started = performance.now();
    block.typesetCleanupMs = 0;
    // typeset-dispatch replaces block.closure with the new lexical result
    // before running the native job.  Capture the previous native proof now:
    // a deferred/frozen/rescued block can need its input again for the state
    // fallback, so its continuation must be forked rather than consumed.
    const priorNativeSuccess = block.closure?.closed === true && block.closure?.native === true;
    const replayMayConsume = !!replayToken && priorNativeSuccess && !!block.galley &&
      !block.rescued && !this.poisoned.has(block.id) &&
      !block.galley.tdomDeferred && !block.galley.tdomFrozen &&
      !block.galley.tdomPendingPaint && !block.galley.tdomStale;
    let killed = false;
    // (nothing of the block is kept for a fallback: no walk has set it yet)
    const left = block.galley?.tdomUnset ? block.galley : null;
    if (left) block.galley = null;
    // (pinned through the in-chain JOB and every fallback after it:
    // #enforceCheckpointCap)
    const outerTypesetAt = this.typesetAt;
    this.typesetAt = idx;
    try {
      return await typesetBlockHelper(this, idx, {
        needsRescue: (text, structuralSinks) => this.#needsRescue(text, structuralSinks),
        rescueBlock: (blockIdx, why) => this.#rescueBlock(blockIdx, why),
        brokenBlockGalley: (blockIdx) => this.#brokenBlockGalley(blockIdx),
        deferredBlockGalley: (blockIdx) => this.#brokenBlockGalley(blockIdx, false, true),
        jobBlock: async (blockIdx) => {
          await this.#restoreInput(blockIdx);
          return this.#jobBlock(blockIdx, null, replayMayConsume ? replayToken : null);
        },
        restoreReplayInput: (blockIdx, failure) => this.#restoreReplayInput(blockIdx, failure),
        rescueCacheKey: (targetBlock, blockIdx) => this.#rescueCacheKey(targetBlock, blockIdx),
        pumpRescues: () => this.#pumpRescues(),
        sourceClosure,
        sourceRequiresCanonicalOnly,
      });
    } catch (err) {
      // a background walk an edit killed mid-block (#update): its partial
      // time is no sample of the block's cost (the minimum is kept)
      killed = this.bgAbort && this.bgActive;
      if (left) block.galley ??= left;
      throw err;
    } finally {
      this.typesetAt = outerTypesetAt;
      // Session-high-water cost is intentional: a later rescue-cache hit
      // must not make the scheduler forget the expensive cold replay that a
      // distant edit would pay again after checkpoint retirement.
      if (!killed) this.#recordTypesetCost(block, performance.now() - started - block.typesetCleanupMs);
    }
  }

  /** Recreate the input boundary consumed by one failed STEP.  A live
   * checkpoint at or before idx is a real TeX snapshot from the current
   * source generation.  Replaying forward with ordinary JOB forks restores
   * the same contract the failure fallback had before STEP existed. */
  async #restoreReplayInput(idx, failure) {
    if (failure?.tdomConsumedReplayInput !== idx || this.checkpoints.has(idx)) return;
    if (failure.tdomReplayRecoveryAttempted) {
      throw new Error(`replay input recovery repeated at ${idx}`);
    }
    failure.tdomReplayRecoveryAttempted = true;
    await this.#replayInput(idx, 'consumed by a failed STEP');
  }

  /** The input boundary of a block whose own JOB, or the @state continuation
   * of its fallback (#brokenBlockGalley, a stale-first rescue), is about to
   * run, retired after the walk passed it. The walk's own boundaries are
   * pinned (#enforceCheckpointCap typesetAt/walkAt), but a peer can still
   * die under it; without the boundary the fallback of a block typed into
   * mid-command threw, and the update rebooted the whole document
   * (tdom-engine #18). Rebuild it the way a walk reaches any boundary: from
   * a live checkpoint before it, replaying the invariant prefix with
   * ordinary JOB forks. */
  async #restoreInput(idx) {
    if (this.checkpoints.has(idx)) return;
    // (who took it, for a field report: checkpoint-retirement.js, peer-accept.js)
    const by = this.retiredInputs?.get(idx);
    await this.#replayInput(idx, by
      ? `retired (${by.why}, pid ${by.pid}, ${Date.now() - by.at} ms ago)`
      : 'retired');
  }

  /** The nearest checkpoint at or before idx whose lineage is the current
   * source's. A suffix peer re-keyed across an edit (vstale) predates it,
   * and while the edit's verdict on the suffix is open a definition that
   * peer carries can be stale where the replayed prefix never shows it. */
  #nearestTrustedCheckpoint(idx) {
    let best = null;
    for (const [k, peer] of this.checkpoints) {
      if (k <= idx && !peer.vstale && (best === null || k > best)) best = k;
    }
    return best;
  }

  async #replayInput(idx, why) {
    // A recovery that fails (a boundary lost again while replaying toward
    // another one, no trusted checkpoint left, a prefix that does not
    // reproduce) is a fault in the resident tree, never the content of the
    // block that asked: tdomInfra takes it past that block's freeze ladder
    // to the full rebuild (#oweRecoveryRebuild outside an update).
    const fault = (message) => Object.assign(new Error(message), { tdomInfra: true, tdomInputRecovery: true });
    if (this.inputReplayAt != null) {
      throw fault(`input ${idx} lost while replaying toward input ${this.inputReplayAt}`);
    }
    const from = this.#nearestTrustedCheckpoint(idx);
    if (from === null) {
      const err = fault(`no recovery checkpoint at or before ${idx}`);
      if (this.bgActive || !this.updating) this.#oweRecoveryRebuild(err);
      throw err;
    }
    this.inputReplays = (this.inputReplays ?? 0) + 1;
    this.diagnostics.push(`${this.blocks[idx]?.id}: input checkpoint ${idx} ${why} — replaying it from checkpoint ${from}`);
    this.inputReplayAt = idx;
    try {
      await this.#replayPrefix(from, idx);
    } catch (err) {
      // (a keystroke pre-empting a background replay stays an abort)
      if (this.bgAbort && this.bgActive) throw err;
      err.tdomInfra = true;
      err.tdomInputRecovery = true;
      if (this.bgActive || !this.updating) this.#oweRecoveryRebuild(err);
      throw err;
    } finally {
      this.inputReplayAt = null;
    }
  }

  async #replayPrefix(from, idx) {
    for (let j = from; j < idx; j++) {
      const block = this.blocks[j];
      if (!block.galley || block.galleyHash == null || block.stateVec == null) {
        throw new Error(`replay input recovery lacks a prior witness at ${j}`);
      }
      const witness = (galley) => JSON.stringify({
        labels: galley.labels ?? [],
        refs: galley.refs ?? [],
        toclines: galley.toclines ?? [],
      });
      const before = { hash: block.galleyHash, state: block.stateVec, metadata: witness(block.galley) };
      // No replay token here: recovery must retain every current input until
      // its successor exists, including inputs needed by native-error,
      // isolated-rescue, and broken-galley state continuations.
      const galley = await this.#typesetBlock(j, null);
      // Recovery is only valid for an invariant prefix, checked before the
      // galley is adopted: a changed galley, exit vector, or dependency
      // witness belongs to the ordinary update accounting, so the recovery
      // fails (the full-rebuild safety net) rather than silently adopting
      // it. An identical galley needs no adoption: the block's stands.
      // (its fonts as adoption keys them: the hash is over stable keys)
      this.#normalizeGalleyFonts(galley);
      if (galleyIdentityHash(block, galley) !== before.hash ||
          exitStateVec(galley, this.counters) !== before.state || witness(galley) !== before.metadata ||
          defsMoved(block.defSig, galley.defs)) {
        throw new Error(`replay input recovery diverged at ${j} for ${block.id}`);
      }
      // (a node list the replay kept for a block that wants no exact pixels,
      // released as adoption does)
      if (galley.capture && !block.needsRender) this.checkpoints.get(j + 1)?.send(`DROP_CAPTURE ${block.id} ${galley.capture}\n`);
    }
    if (!this.checkpoints.has(idx)) {
      throw new Error(`failed to restore checkpoint ${idx}`);
    }
  }

  /** A recovery that failed outside an update (a chain pass, a rescue
   * landing) has no update-level safety net around it, and those passes end
   * on any typeset error as if a keystroke had pre-empted them: the full
   * rebuild it promises is owed to the next update
   * (update-typeset-phase.js), and one is started now so that it does not
   * wait for a key. */
  #oweRecoveryRebuild(err) {
    if (this.recoveryRebuildOwed || this.closed) return;
    this.recoveryRebuildOwed = err;
    this.diagnostics.push(`input recovery failed outside an update (${err.message}) — full rebuild owed`);
    const timer = setTimeout(() => {
      if (this.closed || this.recoveryRebuildOwed !== err) return;
      this.#update({ editLabel: 'recovery-rebuild', projectInputChanges: { changed: [], removed: [], unknown: false } })
        .catch((e) => this.diagnostics.push(`recovery rebuild failed: ${e?.message ?? e}`));
    }, 0);
    timer.unref?.();
  }

  /** Freeze a doubly-failed block: last good galley when one exists, an
   * empty galley carrying the previous block's exit state otherwise.
   *
   * Determinism scope (docs/10): a frozen block's exit state is HISTORY-
   * DEPENDENT by design — the pixel freeze keeps the pre-breakage exit so
   * downstream numbering stays stable (no churn while the user is mid-edit),
   * while a fresh boot on the same broken source has no history and passes
   * the entry state through. Real LuaLaTeX produces NO output for such a
   * source (emergency stop), so there is no ground truth to converge on;
   * the incremental==scratch equation only applies to compilable sources.
   * tdomFrozen marks both shapes so referees (fuzz) can scope the equation. */
  async #brokenBlockGalley(idx, frozen = true, deferred = false) {
    await this.#restoreInput(idx);
    const held = await this.#heldBeforeName(idx, deferred);
    if (held) return held;
    return brokenBlockGalleyHelper(this, idx, frozen, deferred, {
      jobBlock: (i, override) => this.#jobBlock(i, override),
      stateJobBody: (iso) => this.#stateJobBody(iso),
    });
  }

  /** A command name typed into the block that took the `\end` after it
   * (name-run.js, tex64-internal #131): the version from before the name,
   * typed again as its own job from the block's input, so that the blocks
   * after it are typeset in the state TeX made for it. Null when there is
   * none, or when the job does not give that version back: the block then
   * keeps its last galley as any failed block does. Typed again once while
   * the letters fail: the same job from the same input puts back the
   * checkpoint the last one left (name-run.js reuseReplay). */
  async #heldBeforeName(idx, deferred) {
    const base = heldBeforeName(this, idx);
    if (!base) return null;
    const block = this.blocks[idx];
    const override = { id: block.id + '@base', text: base.text, refs: base.galley.refs ?? [] };
    const input = this.checkpoints.get(idx);
    // (the job as #jobBlock sends it: its body and the furniture it watches)
    const key = `${!this.opening && !this.hfLiteralRoot && this.hfWatchVersion}\n` + buildJobBlockBody({
      block,
      idx,
      blocks: this.blocks,
      ck: input,
      override,
      labelTable: this.labelTable,
      hrefTable: this.hrefTable,
      geometry: this.geometry,
      volatilePrelude: (i) => this.#volatilePrelude(i),
      defsPrelude: this.#defsPreludeFor(block),
    }).body.toString('utf8');
    // (what the watched names hold after it is what the job from this
    // input reports, not what the remembered galley was typeset with)
    if (reuseReplay(this, idx, base, input, key)) {
      restoreBaseChunks(this, base);
      return withStateDefs(heldGalley(base, deferred), base.replay);
    }
    let galley;
    try {
      galley = await this.#jobBlock(idx, override);
    } catch (err) {
      if (err?.tdomAborted || (this.bgAbort && this.bgActive) || err?.tdomInfra) throw err;
      this.diagnostics.push(`${block.id}: the version before the command name failed (${err?.message ?? err})`);
      return null;
    }
    this.nameReplays = (this.nameReplays ?? 0) + 1;
    // (its fonts as adoption keys them: the hash is over stable keys)
    this.#normalizeGalleyFonts(galley);
    if (!sameVersion(this, block, base, galley)) {
      this.diagnostics.push(`${block.id}: the version before the command name came out otherwise — keeping the last galley`);
      return null;
    }
    noteReplay(this, idx, base, input, key, galley.defs);
    restoreBaseChunks(this, base);
    return withStateDefs(heldGalley(base, deferred), galley);
  }

  #needsRescue(text, structuralSinks = []) {
    const result = needsRescue(text, {
      preHash: this.preHash,
      breakableFor: this._breakableFor,
      breakableRe: this._breakableRe,
      packageBreakableRe: this._packageBreakableRe,
      source: () => this.store.get(this.file) ?? '',
      packageText: (preamble) => projectPackageText(preamble, this),
      structuralSinks,
      tocRealPage: this._tocRealPage === true,
      sideways: this._sideways ?? null,
    });
    this._tocRealPage = result.tocRealPage === true;
    this._sideways = result.sideways;
    if (result.breakableFor !== this._breakableFor) this._breakableFor = result.breakableFor;
    if (result.breakableRe !== this._breakableRe) this._breakableRe = result.breakableRe;
    if (result.packageBreakableRe !== this._packageBreakableRe) this._packageBreakableRe = result.packageBreakableRe;
    return result.needs;
  }

  /**
   * Isolated rescue: compile ONLY this block in a standalone lualatex with
   * the document's real preamble, the entry counter/label/layout state, and
   * the REAL \textheight (a dormant absorb keeps material on one galley, so
   * column balancing sees true page geometry). The run reports exit
   * counters, labels, per-line galley dims and ships the galley as a PDF —
   * the preview chunk is therefore print-identical. A no-op state job then
   * creates the next checkpoint so the resident chain continues with the
   * exact exit state.
   */
  #rescueCacheKey(block, idx) {
    return rescueCacheKey(block, idx, {
      blocks: this.blocks,
      labelTable: this.labelTable,
      preHash: this.#rescuePre(block),
      tocHash: this.tocHash,
    });
  }

  /**
   * Blocks whose display cannot currently be exact-verified: hard freezes
   * (#brokenBlockGalley marked the galley) plus blocks whose last exact
   * compile failed FOR THEIR CURRENT INPUTS (isoFailCache hit on the live
   * rescue key). Derived, not sticky — a block that froze because a
   * transient input (mid-breakage page offset, a moved label) poisoned its
   * compile un-freezes by itself when the input reverts, because the key
   * reverts with it. Referees (tools/fuzz.mjs) use this to scope the
   * incremental==scratch equation to compilable states.
   */
  frozenBlockIds() {
    return collectFrozenBlockIds(this.blocks, this.isoFailCache, (block, idx) => this.#rescueCacheKey(block, idx));
  }

  /** Frozen blocks with their reasons — referees distinguish broken-TeX
   * freezes (no ground truth, equation must be skipped) from the known
   * structural discard class (splitting env needing the real output
   * routine; deterministic on both engines, so the equation still holds
   * and the comparison itself referees them). */
  frozenBlocks() {
    return collectFrozenBlocks(this.blocks, this.isoFailCache, (block, idx) => this.#rescueCacheKey(block, idx));
  }

  #isoDiskCache() {
    if (this.isoDiskCache === null && this.workDir) {
      try { this.isoDiskCache = new IsoDiskCache(this.workDir); } catch { this.isoDiskCache = false; }
    }
    return this.isoDiskCache || null;
  }

  #isoCacheGet(key) {
    const hit = isoCacheGet(this.isoCache, key);
    if (hit !== undefined) return hit;
    // A result from an earlier session with the same inputs: adopt it inline
    // (the boot walk in particular) instead of queueing a cold compile.
    const stored = this.#isoDiskCache()?.get(key);
    if (stored !== undefined) isoCacheSet(this.isoCache, key, stored);
    return stored;
  }

  #isoCacheSet(key, iso, baseKey = null) {
    isoCacheSet(this.isoCache, key, iso);
    this.#isoDiskCache()?.set(key, iso, baseKey);
  }

  #releaseColdPreviewHold(peer, blockId) {
    const owners = this.coldPreviewHolds?.get(peer);
    if (!owners?.delete(blockId) || owners.size) return;
    this.coldPreviewHolds.delete(peer);
  }

  // checkpoints a cold preview forked, kept until its exact pixels land
  #coldPreviewHeld() {
    return this.coldPreviewHolds?.size
      ? checkpointIndicesForPeers(this.checkpoints, [...this.coldPreviewHolds.keys()]) : [];
  }

  /**
   * Cold preview (docs/10 §10.4b): the one edited block, typeset natively in
   * a fork of the checkpoint the walk starts from, with the entry state of
   * its (unchanged) predecessor re-seeded exactly as for a vstale lineage
   * (#volatilePrelude): one block's typeset instead of the replay of every
   * clean block in between. The child reports its galley and is not kept:
   * nobody waits for its checkpoint slot (-1), so it is told to DIE.
   * The peer stays resident (coldPreviewHolds) until the preview's exact
   * RENDER from it is done, a walk replaces the preview, or 30 s pass.
   * Returns { galley: Promise, cancel, release } or null.
   */
  #coldPreview(idx, fromIdx) {
    if (!this.coldPreviewEnabled || this.mode !== 'structured' || this.previewPolicy !== 'structured') return null;
    const block = this.blocks[idx];
    const ck = this.checkpoints.get(fromIdx);
    // the gates typeset-dispatch applies before an in-chain JOB
    if (!block || !ck || !(fromIdx < idx) || this.poisoned.get(block.id) === fnv1a(block.text) ||
        (this.chainTimeouts ?? 0) > 0) return null;
    if (this.#needsRescue(block.text, block.structuralSinks)) return this.#coldRescuePreview(idx);
    const { body, jobId: blockJobId, refSnapshot, prelude: jobPrelude } = buildJobBlockBody({
      block,
      idx,
      blocks: this.blocks,
      ck: { vstale: true },
      override: null,
      labelTable: this.labelTable,
      hrefTable: this.hrefTable,
      geometry: this.geometry,
      volatilePrelude: (i) => this.#volatilePrelude(i),
      defsPrelude: this.#defsPreludeFor(block),
    });
    // After a heading the true lineage also carries \@afterheading's
    // \everypar (the first paragraph's indent); the prelude only restores
    // the flag
    const prevVec = JSON.parse(this.blocks[idx - 1]?.stateVec ?? '[]');
    const afterHeading = prevVec.length >= 2 && prevVec[prevVec.length - 2] === 1
      ? '\\makeatletter\\@afterheading\\makeatother\n' : '';
    const prelude = jobPrelude + afterHeading;
    const text = body.toString('utf8').slice(jobPrelude.length);
    const payload = Buffer.from(prelude + text, 'utf8');
    const jobId = `${blockJobId}~cold${++this.coldPreviewSeq}`;
    // before the walk's first JOB, whose off-grid retirement could take it
    const owners = this.coldPreviewHolds.get(ck) ?? new Set();
    owners.add(block.id);
    this.coldPreviewHolds.set(ck, owners);
    let early = null;
    const release = () => this.#releaseColdPreviewHold(ck, block.id);
    setTimeout(() => {
      release();
      early?.discard();
    }, 30_000).unref?.();
    const key = 'galley:' + jobId;
    const galleyP = this.#await(key, this.coldPreviewTimeoutMs);
    // FORKED fills the pid: a child that dies without a galley fails fast,
    // and an unused one is killed
    this.renderPids ??= new Map();
    this.renderPids.set(jobId, 0);
    let gone = false;
    const poll = setInterval(() => {
      const pid = this.renderPids.get(jobId);
      if (!(pid > 0)) return;
      try { process.kill(pid, 0); } catch {
        gone = true;
        this._reject(key, new Error(`cold preview child of ${block.id} exited`));
      }
    }, 200);
    let settled = false;
    let reported = false;
    const galley = galleyP.then((g) => {
      reported = true;
      if (g.closure === 'error') {
        release();
        return null;
      }
      if (refSnapshot) {
        g.tdomRefVals = refSnapshot;
        g.refs = [...new Set([...(g.refs ?? []), ...Object.keys(refSnapshot)])];
      }
      if (g.tdomRead) {
        // (read from an older checkpoint: ship-paint.js addsShipPaint)
        g.tdomReadAs = textAsRead(block.text, prelude, g.tdomRead, null, true);
        delete g.tdomRead;
      }
      // its exact render forks the same peer with the same prelude
      g.tdomColdPreview = { peer: ck, prelude, text: block.text, early };
      return g;
    }).finally(() => {
      settled = true;
      clearInterval(poll);
      // no galley (its wait timed out, the walk gave up on it): the child
      // may still be spinning, and nobody would kill it later (#104)
      if (!reported && !gone) {
        const pid = this.renderPids.get(jobId);
        if (pid > 0) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
        } else {
          this.cancelledJobIds ??= new Set();
          this.cancelledJobIds.add(jobId); // killed when FORKED arrives
          setTimeout(() => this.cancelledJobIds?.delete(jobId), 30_000).unref?.();
        }
      }
      this.renderPids.delete(jobId);
    });
    const cancel = () => {
      release();
      early?.discard();
      if (settled) return; // the child reported and is on its way to DIE
      const pid = this.renderPids.get(jobId);
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      } else {
        this.cancelledJobIds ??= new Set();
        this.cancelledJobIds.add(jobId); // killed when FORKED arrives
        setTimeout(() => this.cancelledJobIds?.delete(jobId), 30_000).unref?.();
      }
      this._reject(key, new Error('cold preview unused'));
    };
    ck.send(`JOB ${jobId} -1 ${payload.length} - F 0${this.shipPaintAt?.has(block.text) ? ' R' : ''}\n`);
    ck.sendRaw(payload);
    // The first keystroke after a pause also sends the exact RENDER the pump
    // would send once the preview is adopted (same peer, prelude and text),
    // now: the pump then only crops its PDF. In a burst the pump's own quiet
    // gate decides, so a render is not started and killed per keystroke.
    if (block.needsRender && this.coldPreviewEarlyRender && (this.editGapMs ?? 0) > 400) {
      early = startResidentRender(this, {
        block,
        ck,
        checkpointIndex: fromIdx,
        body: Buffer.from(prelude + block.text, 'utf8'),
        awaitRender: (key, timeout) => this.#await(key, timeout),
      });
    }
    return { galley, cancel, release };
  }

  /**
   * Cold preview of a block that needs an isolated compile (a breakable box,
   * a multicols; tex64-internal #103). After an edit upstream the chain up
   * to such a block is cold, and the block's own rescue waits for the resume
   * walk to reach it: on the 316-page book, typing in a box two dozen
   * chapters below an earlier edit showed nothing until the typing stopped
   * (9.7 s after the last key). Compile it now instead, off the chain lock,
   * with the entry state the walk would re-seed (the stale predecessor's
   * exit vector, as for any cold preview). Its cache key is the rescue's
   * own, so the resume walk that reaches the block with the same entry
   * reuses the result instead of compiling again.
   *
   * One compile per block at a time: a keystroke during the compile does not
   * start another; the one in flight is shown when it lands (the page keeps
   * the block's previous pixels until then, like a stale-first rescue) and a
   * compile of the text typed meanwhile follows at once. The walk never
   * waits for it (noWait): a fork-real compile of a box takes about a
   * second, longer than the keystroke should be held.
   */
  #coldRescuePreview(idx) {
    const block = this.blocks[idx];
    // the fork runners only: a cold compile (5+ s) is never a preview
    if (!this.realRoot?.pid || this.isoForkBroken.has(block.id)) return null;
    this.coldRescuePreviews ??= new Map();
    const flight = this.coldRescuePreviews.get(block.id);
    if (flight) {
      flight.again = true;
      return null;
    }
    const run = this.#startColdRescueCompile(block, idx);
    if (!run) return null;
    return {
      galley: run.galley,
      noWait: true,
      // not adopted by the walk: it lands through #adoptLateColdPreview
      cancel: () => {
        if (run.unused) return;
        run.unused = true;
        if (run.done && run.result) this.#adoptLateColdPreview(block.id, run, run.result);
      },
      release: () => {},
    };
  }

  /**
   * `pump`: the exact rescue's own compile (#asyncRescueOne), run as the
   * block's flight. Its result is the exact one while the text stands; typed
   * over while it ran, it is shown like a preview's and the text typed
   * meanwhile is compiled next.
   */
  #startColdRescueCompile(block, idx, pump = false) {
    // the fork runners only (a follow-up compile checks again)
    if (!this.realRoot?.pid || this.isoForkBroken.has(block.id)) return null;
    const key = this.#rescueCacheKey(block, idx);
    if (this.isoFailCache.has(key)) return null;
    const baseKey = rescueBaseKey(block, idx, { blocks: this.blocks, preHash: this.#rescuePre(block), tocHash: this.tocHash });
    const text = block.text;
    const seq = ++this.coldPreviewSeq;
    // the galley it may replace: the one on the block now (a stale-first copy
    // of it counts as it: tdomKeptOf), or a preview adopted since
    const run = { seq, key, text, base: block.galley?.tdomKeptOf ?? block.galley, unused: false, again: false, galley: null, pump };
    (this.coldRescuePreviews ??= new Map()).set(block.id, run);
    const cached = this.#isoCacheGet(key);
    const compiled = cached != null ? Promise.resolve(cached)
      // (the pump compiles as it always did, inside the preview job it holds)
      : (pump ? this.#isoCompile(block, idx, 'async exact rescue', false, { expectKey: key, interactive: true })
        : withReplaceablePreviewJob(this, 'cold-rescue-preview',
          () => this.#isoCompile(block, idx, 'cold preview', false, { noCold: true, expectKey: key, interactive: true })))
        .then((iso) => {
          if (iso) this.#isoCacheSet(key, iso, baseKey);
          return iso;
        });
    run.galley = compiled.then((iso) => {
      if (!iso) return null;
      const galley = isoGalley(iso);
      galley.tdomColdPreview = { iso: true, text, seq };
      return galley;
    }).catch((err) => {
      this.diagnostics.push(`cold preview of ${block.id}: ${err?.message ?? err}`);
      return null;
    });
    void run.galley.then((galley) => {
      run.done = true;
      run.result = galley;
      if (this.coldRescuePreviews.get(block.id) === run) this.coldRescuePreviews.delete(block.id);
      // the pump adopts its own compile while the text it compiled stands
      if (run.pump && this.blocks.find((b) => b.id === block.id)?.text !== text) run.unused = run.again = true;
      if (galley && run.unused) this.#adoptLateColdPreview(block.id, run, galley);
      else if (run.again) this.#followColdRescuePreview(block.id, text);
    }).catch((err) => this.diagnostics.push(`cold preview of ${block.id}: ${err?.message ?? err}`));
    return run;
  }

  /**
   * A rescued block edited on a warm chain keeps its previous galley
   * (stale-first, rescue-block.js); its isolated preview is compiled beside
   * the walk and shown when it lands, like a cold one (#adoptLateColdPreview).
   */
  #warmRescuePreview(idx) {
    const block = this.blocks[idx];
    if (!block || !this.coldPreviewEnabled || this.mode !== 'structured' || this.previewPolicy !== 'structured') return;
    // Only for the block a keystroke's own walk is typing into (its galley
    // predates its text), within a burst: after a lone edit the pump
    // compiles the same inputs at once, and a settle or resume walk passing
    // a rescued block is no reason to compile ahead of the pump.
    if (!block.sourceChanged || !this.updating || this.bgActive || (this.chainTimeouts ?? 0) > 0 ||
        this.poisoned.get(block.id) === fnv1a(block.text)) return;
    // (editGapMs is this keystroke's own: the time since the one before)
    if (!(this.keystrokePending > 0) && !((this.editGapMs ?? Infinity) < 1500)) return;
    this.coldRescuePreviews ??= new Map();
    const flight = this.coldRescuePreviews.get(block.id);
    if (flight) {
      flight.again = true;
      return;
    }
    const run = this.#startColdRescueCompile(block, idx);
    if (run) run.unused = true;
  }

  /** A rescue preview the walk did not wait for: show it once it lands. */
  #adoptLateColdPreview(blockId, run, galley) {
    void this.#locked(async () => {
      if (this.closed || this.mode !== 'structured') return;
      const block = this.blocks.find((b) => b.id === blockId);
      // the block's own walk typeset it (coldDirty cleared), or a newer
      // preview of it is already on the page
      this.coldPreviewAdopted ??= new Map();
      // (a block whose galley predates its text: a cold stop, or a warm
      // stale-first rescue still waiting for its exact compile)
      const wasCold = !!block && this.coldDirty.has(blockId);
      if (!block || !(wasCold || block.sourceChanged) || block.galley === galley ||
          (this.coldPreviewAdopted.get(blockId) ?? 0) >= run.seq ||
          (block.galley?.tdomColdPreview?.seq ?? 0) >= run.seq) return;
      // never over a galley newer than the one the compile started from (an
      // exact rescue of later text that landed meanwhile)
      // (the same galley kept stale-first is a copy of it: tdomKeptOf); never
      // over a frozen or deferred block's held output either
      const current = block.galley;
      if ((current?.tdomKeptOf ?? current) !== run.base && !current?.tdomColdPreview?.iso) return;
      if (current?.tdomFrozen || current?.tdomDeferred) return;
      // Downstream blocks were typeset against the old exit state: keep it
      // (as the walk does for a preview it adopts, update-typeset-phase.js).
      const exitState = block.stateVec;
      const exitDefs = block.defSig;
      this.#adoptGalley(block, galley);
      block.stateVec = exitState;
      block.defSig = exitDefs;
      this.coldPreviewAdopted.set(blockId, run.seq);
      // still owes its own typeset in its own lineage (docs/10 §10.4a), or
      // its exact rescue (queued); a preview of text typed over since is
      // older than the block's text
      if (wasCold) this.coldDirty.add(blockId);
      if (run.text !== block.text) block.sourceChanged = true;
      this.coldPreviews = (this.coldPreviews ?? 0) + 1;
      this.#asyncRepaginate();
    }).catch((err) => this.diagnostics.push(`cold preview of ${blockId}: ${err?.message ?? err}`)).finally(() => {
      try {
        if (run.again) this.#followColdRescuePreview(blockId, run.text);
      } catch (err) {
        this.diagnostics.push(`cold preview of ${blockId}: ${err?.message ?? err}`);
      }
    });
  }

  /** Text typed during a rescue preview's compile: compile it next. */
  #followColdRescuePreview(blockId, compiledText) {
    if (this.closed || this.mode !== 'structured' || this.coldRescuePreviews?.has(blockId) ||
        !this.coldPreviewEnabled || this.previewPolicy !== 'structured' || (this.chainTimeouts ?? 0) > 0) return;
    const idx = this.blocks.findIndex((b) => b.id === blockId);
    const block = this.blocks[idx];
    // (a long table kept split while it is typed into is compiled in
    // isolation by its text's mark, not by its environment: typeset-dispatch.js)
    if (!block || block.text === compiledText || !(this.coldDirty.has(blockId) || block.sourceChanged) ||
        this.poisoned.get(block.id) === fnv1a(block.text) ||
        !(this.#needsRescue(block.text, block.structuralSinks) || block.contextRescue === fnv1a(block.text))) return;
    const run = this.#startColdRescueCompile(block, idx);
    if (run) run.unused = true;
  }

  /**
   * First-ever rescue during a boot walk: compile it on the walk while the
   * walk's rescue budget (TDOM_BOOT_RESCUE_MS of compile time, default 45 s)
   * lasts and both fork peers are up, so /open publishes measured pages
   * instead of placeholders, any one of which holds every page (pagebuilder
   * buildPages). A cold compile (5+ s per block) is never paid here. The
   * result is cached like an async rescue's; the boot walk runs before
   * pagination (page offset 0), and the moved-offset pass re-rescues the
   * block at its real offset, exactly as for a result adopted from disk.
   */
  async #bootIsoCompile(idx, cacheKey) {
    if (!(this.bootRescueBudgetMs > 0) || !this.realRoot?.pid || !this.checkpoints.get(0)) return null;
    // Pages measured here are never shown under this policy (a deck's slides
    // are the canonical ones): waiting for them only holds back /open.
    if (this.previewPolicy === 'shipping-exact') return null;
    // the walk holds the chain lock: never behind another isolated compile
    // (a preview or an async rescue; #isoCompile runs one at a time)
    if ((this.isoQueued ?? 0) > 0) return null;
    const block = this.blocks[idx];
    const started = performance.now();
    let outcome = 'boot-failed';
    try {
      const iso = await this.#isoCompile(block, idx, 'boot rescue', false, { expectKey: cacheKey });
      if (!iso) {
        outcome = 'boot-skipped'; // its inputs moved while it waited: the async pump takes it
        return null;
      }
      this.#isoCacheSet(cacheKey, iso, rescueBaseKey(block, idx, { blocks: this.blocks, preHash: this.#rescuePre(block), tocHash: this.tocHash }));
      outcome = 'boot';
      return iso;
    } finally {
      const compileMs = performance.now() - started;
      this.bootRescueBudgetMs -= compileMs;
      this.rescueLog.push({
        id: block.id, cached: false, mode: this.isoModeOf.get(block.id) ?? null,
        compileMs: Math.round(compileMs), totalMs: Math.round(compileMs), outcome, at: Date.now(), queued: this.rescueQueue.size,
      });
      if (this.rescueLog.length > 200) this.rescueLog.splice(0, this.rescueLog.length - 200);
    }
  }

  /**
   * First-ever rescue of a block with no galley (a boot walk): a stored
   * result for the same text, entry state and preamble, compiled at some
   * page offset, is adopted inline as if it were this walk's own compile.
   * Referenced labels must still hold the values it was compiled with; the
   * moved-offset pass re-rescues it if the offset it lands on differs.
   */
  #isoBaseGet(block, idx) {
    const disk = this.#isoDiskCache();
    if (!disk) return undefined;
    const baseKey = rescueBaseKey(block, idx, { blocks: this.blocks, preHash: this.#rescuePre(block), tocHash: this.tocHash });
    const found = disk.getBase(baseKey);
    if (process.env.TDOM_TRACE_ISO_CACHE) {
      console.error('[iso-cache] lookup', block.id, 'idx', idx, 'base', baseKey, 'prev', this.blocks[idx - 1]?.id,
        'state', this.blocks[idx - 1]?.stateVec, 'pre', this.preHash, 'hit', !!found);
    }
    if (!found) return undefined;
    const { key, iso } = found;
    for (const [label, value] of Object.entries(iso.refVals ?? {})) {
      if (this.labelTable.has(label) && this.labelTable.get(label) !== value) return undefined;
    }
    isoCacheSet(this.isoCache, key, iso);
    return iso;
  }

  async #rescueBlock(idx, why) {
    this.rescuingIdx = idx; // report timing only
    try {
      return await rescueBlockHelper(this, idx, why, {
        rescueCacheKey: (block, blockIdx) => this.#rescueCacheKey(block, blockIdx),
        isoCacheGet: (cacheKey) => this.#isoCacheGet(cacheKey),
        isoBaseGet: (targetBlock, blockIdx) => this.#isoBaseGet(targetBlock, blockIdx),
        bootIsoCompile: (blockIdx, cacheKey) => this.#bootIsoCompile(blockIdx, cacheKey),
        jobBlock: async (blockIdx, override) => {
          await this.#restoreInput(blockIdx);
          return this.#jobBlock(blockIdx, override);
        },
        stateJobBody: (iso) => this.#stateJobBody(iso),
        pumpRescues: () => this.#pumpRescues(),
        brokenBlockGalley: (blockIdx, frozen) => this.#brokenBlockGalley(blockIdx, frozen),
        previewRescue: (blockIdx) => this.#warmRescuePreview(blockIdx),
      });
    } finally {
      this.rescuingIdx = null;
    }
  }

  /**
   * Volatile-state normalization for jobs forked from a vstale checkpoint
   * (a lineage that predates an upstream edit): re-seed counters,
   * \prevdepth and \if@nobreak from the orchestrator's authoritative exit
   * vector of the previous block. Identical machinery to the rescue
   * continuations (#stateJobBody); \lastskip is covered by the primer,
   * labels by the per-job defs. Natural fresh lineages never pass through
   * here — the hot path stays byte-identical to a continuous run.
   */
  /** The changed preamble declarations this block uses (preamble-patch.js). */
  #defsPreludeFor(block) {
    return this.defsPatch?.touches(block.text) ? this.defsPatch.prelude : '';
  }

  /** The preamble identity of a rescue key: the booted root plus a patch the block uses. */
  #rescuePre(block) {
    return this.defsPatch?.touches(block.text) ? `${this.bootPreHash}:${this.defsPatch.sig}` : this.bootPreHash ?? this.preHash;
  }

  #volatilePrelude(idx) {
    return buildVolatilePrelude({
      stateVecJson: this.blocks[idx - 1]?.stateVec,
      counters: this.counters,
      hyperref: this.geometry?.hyperref === 1,
    });
  }

  #stateJobBody(iso) {
    return buildStateJobBody({
      iso,
      counters: this.counters,
      hyperref: this.geometry?.hyperref === 1,
    });
  }

  /**
   * Compile one block in isolation and return the rescue result without
   * adopting it. Differential suite / measurement entry point: the same
   * block compiled cold and in a fork child (absorb or real-output root)
   * must agree on state, items, chunks and pixels.
   */
  async compileIsolatedBlock(idx, { forceCold = false, why = 'differential' } = {}) {
    const block = this.blocks[idx];
    if (!block) throw new Error(`no block at ${idx}`);
    const iso = await this.#isoCompile(block, idx, why, forceCold);
    return { runner: this.isoModeOf.get(block.id) ?? null, iso };
  }

  /**
   * One isolated compile at a time. The async pump, the boot walk and a
   * cold rescue preview (#103) share it: two compiles of one block's text
   * would share its job directory (iso-context.js), and a fork whose PDF
   * strays to the root's work dir is claimed on the assumption that nothing
   * else ships there (iso-runner.js).
   */
  #isoCompile(block, idx, why, forceCold = false, options = {}) {
    this.isoQueued = (this.isoQueued ?? 0) + 1;
    const run = (this.isoSerial ?? Promise.resolve()).then(async () => {
      try {
        return await this.#isoCompileNow(block, idx, why, forceCold, options);
      } finally {
        this.isoQueued--; // before the caller resumes: a boot walk's next rescue sees it free
      }
    });
    this.isoSerial = run.catch(() => {});
    return run;
  }

  // `interactive`: the compile of the block that is being typed in (#startColdRescueCompile)
  async #isoCompileNow(block, idx, why, forceCold = false, { noCold = false, expectKey = null, interactive = false } = {}) {
    if (expectKey != null) {
      // The caller keyed its result when it queued the compile; the inputs
      // are read now, after the serial wait (a preview, a Build lease), in
      // which a walk may have moved the block's entry state or page offset.
      // A result compiled from other inputs must never be stored under that
      // key (memory and disk): give up, the caller queues the current key.
      const at = this.blocks.findIndex((b) => b.id === block.id);
      if (at < 0 || this.#rescueCacheKey(this.blocks[at], at) !== expectKey) return null;
      block = this.blocks[at];
      idx = at;
    }
    // a preview runs on the fork runners or not at all (a block the fork
    // broke on, or a root rebooted, while it waited)
    if (noCold && (this.isoForkBroken.has(block.id) || !this.realRoot?.pid)) return null;
    // a preview that fails is no verdict on the fork runner: its compile
    // does not fall back to cold, so it must not strand the block on cold
    // rescues for the session either
    const forkBroken = this.isoForkBroken.has(block.id);
    try {
      return await this.#isoCompileHelperCall(block, idx, why, forceCold, noCold, expectKey, interactive);
    } finally {
      if (noCold && !forkBroken) this.isoForkBroken.delete(block.id);
    }
  }

  #isoCompileHelperCall(block, idx, why, forceCold, noCold, expectKey, interactive = false) {
    return isoCompileHelper(this, {
      block,
      idx,
      why,
      forceCold,
      rescueCacheKey: (targetBlock, blockIdx) => this.#rescueCacheKey(targetBlock, blockIdx),
      needsRescue: (blockText, structuralSinks) => this.#needsRescue(blockText, structuralSinks),
      awaitRender: (key, timeout) => this.#await(key, timeout),
      // a preview never falls back to a cold compile (5+ s): it has none.
      // The cold retry reads the inputs again, after the fork's second:
      // it checks the key again too.
      isoCompileCold: () => (noCold ? Promise.resolve(null) : this.#isoCompileNow(block, idx, why, true, { expectKey })),
      noCold,
      interactive,
    });
  }

  // Sparse checkpoints: retain both sides of measured expensive blocks,
  // then fill the remaining budget at weighted document quantiles. Edits
  // resume from the nearest kept snapshot without replaying an unrelated
  // giant TikZ/user-macro block merely because it fell between grid points.
  #recordTypesetCost(block, elapsedMs) {
    if (!block || !Number.isFinite(elapsedMs)) return;
    const previous = Number(block.typesetCostMs) || 0;
    // Warming reopens cached font faces from an older snapshot: neither a
    // slow nor a fast sample from it should move the coverage plan of
    // unchanged source.
    if (this.warming && previous) return;
    // The skeleton uses the intrinsic cost: the minimum sample (docs/03).
    // A later slower sample (fork stall, swap) is noise and changes
    // nothing; a cheaper one refines the estimate.
    const next = nextTypesetCost(previous, elapsedMs);
    if (next == null) return;
    block.typesetCostMs = next;
    // Avoid an O(blocks log blocks) sort after every cheap JOB in a long
    // boot: refresh on the first samples in strides, and when a block the
    // plan treats as hot turns out materially cheaper (1.5x hysteresis).
    if (!previous) this.checkpointCostSamples = (this.checkpointCostSamples ?? 0) + 1;
    const stride = Math.max(1, Math.ceil(this.blocks.length / this.maxCheckpoints));
    const wasHot = previous >= this.checkpointHotFloorMs;
    if (!this.checkpointKeepCache || (wasHot && next < previous / 1.5) ||
        (!previous && this.checkpointCostSamples % stride === 0)) {
      this.#checkpointKeepSet(true);
    }
  }

  /**
   * Diagnostic view of the checkpoint grid: the boundaries the keep set
   * wants, the ones that actually hold a resident continuation, and the
   * blocks whose measured cost shapes the partition (docs/03).
   */
  gridInfo({ top = 12 } = {}) {
    const keep = [...this.#checkpointKeepSet()].sort((a, b) => a - b);
    const checkpoints = [...this.checkpoints.keys()].sort((a, b) => a - b);
    const topCosts = this.blocks
      .map((block, idx) => ({
        idx,
        id: block.id,
        ms: Math.round(Number(block.typesetCostMs) || 0),
        file: block.file ?? null,
        head: String(block.text ?? '').slice(0, 72),
      }))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, top);
    return {
      maxCheckpoints: this.maxCheckpoints,
      ceiling: this.checkpointCeiling,
      blocks: this.blocks.length,
      checkpoints,
      keep,
      unheld: keep.filter((idx) => idx > 0 && idx < this.blocks.length && !this.checkpoints.has(idx)),
      missing: this.gridMissing(),
      fill: {
        materialized: this.gridFill.materialized,
        ms: this.gridFill.ms,
        passes: this.gridFill.passes,
        stalled: this.gridFill.stalled,
        given: [...this.gridFill.given],
        last: this.gridFill.last,
      },
      topCosts,
    };
  }

  #checkpointKeepSet(refresh = false) {
    if (!refresh && this.checkpointKeepCache) return this.checkpointKeepCache;
    this.checkpointKeepCache = checkpointKeepSet(this.blocks, this.maxCheckpoints);
    // a new plan: the grid pass may try its boundaries again
    if (this.gridFill) {
      this.gridFill.given.clear();
      this.gridFill.stalled = false;
    }
    const hotCount = Math.max(1, Math.ceil(Math.max(0, this.maxCheckpoints - 2) / 2));
    const topCosts = this.blocks
      .map((block) => Math.max(0.1, Number(block.typesetCostMs) || 1))
      .sort((a, b) => b - a)
      .slice(0, hotCount);
    this.checkpointHotFloorMs = Math.max(0.1, topCosts.at(-1) ?? 1);
    return this.checkpointKeepCache;
  }

  /**
   * Hard cap on live checkpoints. `#retireOffGrid` only retires the single
   * index a JOB just processed, so passes that resume mid-document
   * (rescue pump, settle, chain, backward-ref) leave an orphan checkpoint
   * at every STOP point that no later JOB retires — the live set creeps far
   * past maxCheckpoints (observed: 25 live at budget 8, monotonic climb as
   * the boot rescue pump churns 55 blocks). Each checkpoint is a resident
   * lualatex holding its accumulated dormant page, so this is real memory.
   *
   * Collapse to the measured-cost skeleton: keep checkpoint 0, the selected
   * hot/coverage boundaries and the edit-locus / render pins; DIE the rest.
   * Idempotent — safe to call after any checkpoint-creating pass.
   */
  #enforceCheckpointCap(continuation = null) {
    // A render hold keeps a checkpoint warm for a block that may want exact
    // pixels later. Where memory sets the budget that is a fork the document
    // cannot afford to keep for nothing: a book that affords three
    // checkpoints sat on nine more after its boot, each holding a block no
    // render was queued for. Keep only the ones a render is waiting on.
    if (this.renderHold.size && this.#memoryBound()) {
      for (const [idx, id] of [...this.renderHold]) {
        const block = this.blocks[idx];
        const wanted = this.renderWant.has(id) || this.foregroundRenderIds?.has(id) ||
          this.rendering?.has(id + ':' + block?.galleyHash);
        if (!wanted) this.renderHold.delete(idx);
      }
    }
    const active = [...this.checkpoints].filter(([, peer]) => peer === this.jobInput).map(([index]) => index);
    const activeRender = checkpointIndicesForPeers(
      this.checkpoints,
      [...(this.activeResidentRenderCheckpoints?.values() ?? [])].map(owner => owner.peer)
    );
    const budget = sharedCheckpointBudget({
      maxCheckpoints: this.maxCheckpoints,
      checkpoints: this.checkpoints,
      ...engineCheckpointOptions(this),
      shippingRootOnly: this.shipping?.rootOnly,
      currentJob: this.currentJob,
      activeResidentRenders: this.activeResidentRenderCheckpoints,
    });
    enforceCheckpointCapHelper({
      checkpoints: this.checkpoints,
      keep: this.#checkpointKeepSet(),
      editHold: [0, ...this.editHold, ...active, ...(continuation === null ? [] : [continuation])],
      coveragePins: this.editHold,
      renderHold: this.renderHold,
      activeHold: [...activeRender, ...this.#coldPreviewHeld(), ...propagationCheckpointHold(this.pendingChain),
        ...(Number.isInteger(this.rescueCursor) ? [this.rescueCursor] : []),
        // the input of the block being typeset (its fallbacks fork from it
        // after its JOB ends) and the boundary the foreground walk stands on
        // while it waits for a cold preview: a render landing or a smaller
        // budget runs this cap between those jobs (tdom-engine #18)
        ...[this.typesetAt, this.walkAt].filter(Number.isInteger)],
      maxPeers: budget.residentLimit,
      dyingPids: this.dyingPids,
      retired: this.retiredInputs,
    });
    // CKPT acceptance can temporarily put the resident map one peer over
    // its settled coverage. Reclaim that coverage before Shipping observes
    // the shared allowance, or every foreground JOB would discard its local
    // frontier during the few microtasks before this cap runs.
    this.shipping?.trimCheckpoints?.();
  }

  #retireOffGrid(idx) {
    retireOffGridHelper({
      idx,
      keep: this.#checkpointKeepSet(),
      checkpoints: this.checkpoints,
      editHold: [...this.editHold, ...this.#coldPreviewHeld(), ...propagationCheckpointHold(this.pendingChain)],
      renderHold: this.renderHold,
      block: this.foregroundRenderIds && !this.foregroundRenderIds.has(this.blocks[idx]?.id)
        ? null : this.blocks[idx],
      dyingPids: this.dyingPids,
      retired: this.retiredInputs,
    });
  }

  /**
   * Live-fork backpressure: a boot/rebuild walk mints one checkpoint per
   * block and retires off-grid ones with DIE — but a DIE'd child exits
   * asynchronously, and on a slow box creation outruns the exits (observed:
   * 100+ live lualatex during a boot; on Linux each holds the FULL dirtied
   * preamble heap, ~470MB, which OOM-kills a 16GB CI runner). Before
   * forking the next job, wait for the dying set to shrink; stragglers get
   * SIGKILL after a grace period (they are retired snapshots — no state is
   * lost).
   */
  async #reapDying(maxDying = 8) {
    this.dyingPids ??= new Set();
    await reapDyingPids(this.dyingPids, maxDying);
  }

  #mayNeedRender(block) {
    return mayNeedRender(block);
  }

  /**
   * A caret warm pins the checkpoints of the page's unrendered blocks past
   * the usual eight (warmEditOffset). Each is let go once its block has its
   * exact pixels, so the extra forks live for the seconds the renders take.
   */
  #releaseWarmPins() {
    if (this.editHold.length <= 8) return;
    const waiting = (idx) => {
      const block = this.blocks[idx];
      return !!block?.needsRender && this.#chunkTargets(block).some(chunk =>
        this.chunks.get(chunk.key)?.forGalley !== block.galleyHash);
    };
    const kept = this.editHold.filter((idx, position) => position < 8 || waiting(idx));
    if (kept.length === this.editHold.length) return;
    this.editHold = kept;
    this.#enforceCheckpointCap();
  }

  /** A held checkpoint has served its render (or the hold went stale):
   * resume normal measured-skeleton retirement. */
  #releaseRenderHold(idx) {
    this.#releaseWarmPins();
    if (!releaseRenderHold(this.renderHold, idx)) return;
    this.#enforceCheckpointCap();
  }

  #nearestCheckpoint(idx) {
    return nearestCheckpoint(this.checkpoints, idx);
  }

  /**
   * Retypeset blocks from `from` at least through `target`, then keep going
   * until a re-typeset block reproduces its previous galley AND exit state
   * (counters + prevdepth + \if@nobreak) exactly. Cross-block layout state
   * makes downstream galleys stale after ANY upstream re-typeset — the same
   * self-verifying convergence as the main edit path, factored out so the
   * toc and backward-reference passes cannot cut the chain short.
   * Returns the number of blocks typeset; reports (idx, changed) per block.
   * `shouldAbort` lets background callers yield to an incoming edit.
   */
  async #retypesetChain(from, target, onBlock, shouldAbort = null) {
    let n = 0;
    const replayToken = {};
    for (let j = from; j < this.blocks.length; j++) {
      if (shouldAbort?.()) return -(n + 1); // strictly negative: aborted
      const block = this.blocks[j];
      // a cold preview is no witness of the block's own typeset (docs/10 §10.4b)
      const before = { hash: block.galley?.tdomColdPreview ? null : block.galleyHash, state: block.stateVec, defs: block.defSig };
      // (a failed input recovery is not an early stop: it owes the rebuild)
      const g = await this.#typesetBlock(j, j < target ? replayToken : null).catch((err) => {
        if (err?.tdomInputRecovery) throw err;
        return null;
      });
      if (!g) break;
      this.#adoptGalley(block, g);
      n++;
      // (a watched name that holds something else after the block is read
      // by the blocks after it, as a moved counter is: def-watch.js)
      const changed = block.galleyHash !== before.hash || block.stateVec !== before.state ||
        defsMoved(before.defs, block.defSig);
      onBlock?.(j, changed);
      if (j >= target && !changed) break;
    }
    return n;
  }

  /** Keep the label/ref indexes in sync with one block's galley change. */
  #indexBlock(blockId, labels, refs) {
    indexBlock(blockId, labels, refs, {
      blockLabelIdx: this.blockLabelIdx,
      labelCount: this.labelCount,
      vanishedLabels: this.vanishedLabels,
      blockRefIdx: this.blockRefIdx,
      refIndex: this.refIndex,
    });
  }

  #unindexBlock(blockId) {
    unindexBlock(blockId, {
      blockLabelIdx: this.blockLabelIdx,
      labelCount: this.labelCount,
      vanishedLabels: this.vanishedLabels,
      blockRefIdx: this.blockRefIdx,
      refIndex: this.refIndex,
    });
  }

  /** A held RENDER (#103): one per block, spared by the next keystroke. */
  #holdRender(blockId, early) {
    early.held = true;
    this.heldRenders ??= new Map();
    this.heldRenders.set(blockId, early);
    this.heldRenderIds ??= new Map();
    this.heldRenderIds.set(early.requestId, blockId);
    const settled = () => {
      if (this.heldRenders?.get(blockId) === early) this.heldRenders.delete(blockId);
      this.heldRenderIds?.delete(early.requestId);
    };
    early.done.then(settled, settled);
  }

  /** Whether a block's early RENDER can be held (#103): one whose page can
   * lay it out from an earlier painted galley meanwhile. */
  #holdableRender(block) {
    return exactFallbackEligible(block.galley) && !!block.needsRender && !block.fidelity?.canonicalOnly;
  }

  /**
   * A held RENDER whose galley a newer keystroke has replaced (#103): crop
   * its PDF for that galley's hash once it lands, while the block's newer
   * galleys have no pixels of their own, so the page lays the block out from
   * it (stream.js). The next update's pagination picks the chunk up; with
   * none waiting, a repagination publishes it.
   */
  #landHeldRender(blockId, galley, hash, early) {
    early.used = true; // the pump never crops it for a later galley
    void early.done.then(async () => {
      // still wanted: the block holds this galley, its own pixels are not
      // in, and no newer held galley has painted (checked again after the
      // crop, which awaits pdftocairo while the pump may land the current)
      const wanted = () => !this.closed && this.mode === 'structured' &&
        supersededLanding(this.blocks.find((b) => b.id === blockId), this.chunks, hash) === 'held';
      if (!wanted()) return;
      const staged = new Map([[blockId, this.chunks.get(blockId)]]);
      await cropRenderTargets({
        jobdir: early.jobdir, pdf: early.pdf, prefix: 'chunk', forGalley: hash, chunks: staged,
        targets: [{ key: blockId, page: 1, w: galley.w, h: galley.h + galley.d }],
        anchor: { key: blockId, galley },
      });
      if (!wanted()) return;
      const landed = staged.get(blockId);
      landed.v = Math.max(landed.v, (this.chunks.get(blockId)?.v ?? 0) + 1);
      this.chunks.set(blockId, landed);
      // a waiting keystroke paginates with it anyway; otherwise publish now,
      // or right after the update that holds the chain (its display list may
      // already name the chunk version this replaced)
      if (!(this.editPending > 0)) {
        void this.#locked(async () => this.#asyncRepaginate())
          .catch((err) => this.diagnostics.push(`held render ${blockId}: ${err?.message ?? err}`));
      }
    }).catch(() => {}).finally(() => {
      rmSync(early.jobdir, { recursive: true, force: true });
    });
  }

  #normalizeGalleyFonts(galley) {
    if (this.opening && this.coldPreviewEnabled && process.env.TDOM_REOPEN_PREVIEW === '1' && galley.fonts) {
      prepareOpeningFonts(Object.values(galley.fonts), this.memoryFree);
    }
    normalizeGalleyFonts(galley, {
      registerFont: (key, meta) => this.#registerFont(key, meta),
      diagnostics: this.diagnostics,
    });
  }

  #adoptGalley(block, galley) {
    noteFontHomeGalley(this, galley);
    if (!this.opening && furnitureGalleyKey(block.galley) !== furnitureGalleyKey(galley)) {
      this.furnitureStateEpoch = (this.furnitureStateEpoch ?? 0) + 1;
    }
    this.coldDirty?.delete(block.id);
    // a replaced preview's early RENDER (if the pump never took it) is moot
    const replacedEarly = block.galley?.tdomColdPreview?.early;
    if (replacedEarly && replacedEarly !== galley.tdomColdPreview?.early) replacedEarly.discard();
    const replacedEarlyRender = block.galley?.tdomEarlyRender;
    if (replacedEarlyRender && replacedEarlyRender !== galley.tdomEarlyRender) {
      // a held RENDER still paints the galley it was sent for (#103), when
      // that galley joins the block's history behind an earlier painted one
      // (holdExactGalley) and has no pixels of its own yet
      const joins = exactFallbackEligible(block.galley) && block.exactHistory?.size > 0 &&
        this.chunks.get(block.id)?.forGalley !== block.galleyHash;
      if (joins && replacedEarlyRender.held && !replacedEarlyRender.used && !replacedEarlyRender.discarded) {
        this.#landHeldRender(block.id, block.galley, block.galleyHash, replacedEarlyRender);
      } else replacedEarlyRender.discard();
    }
    if (!galley.tdomColdPreview && this.coldPreviewHolds?.size) {
      // a walk replaced the block's preview: its checkpoint has no RENDER left
      for (const peer of [...this.coldPreviewHolds.keys()]) this.#releaseColdPreviewHold(peer, block.id);
    }
    this.#normalizeGalleyFonts(galley);
    // A cold preview (docs/10 §10.4b) leaves the label index to the walk
    // that typesets the block in its own lineage: a label it renamed must
    // vanish there, where the reference pass can still follow it.
    if (!galley.tdomColdPreview) {
      this.#indexBlock(
        block.id,
        (galley.labels ?? []).map((l) => l.k),
        galley.refs ?? []
      );
    }
    adoptGalleyBlock(block, galley, {
      counters: this.counters,
      chunks: this.chunks,
      headingRe: HEADING_RE,
      applyFidelity: (b, g) => this.#applyFidelity(b, g),
    });
    // (outside a keystroke: a walk that passes many blocks. What the snapshot
    // keeps per block is read again once the walk has gone quiet, so the next
    // keystroke does not pay for it: #warmSnapshotSoon)
    if (this.bgActive || !this.updating) this.#warmSnapshotSoon();
    // A conservative source scan can request capture for a construct whose
    // harvested nodes ultimately need no exact pixels.  Release that retained
    // list immediately instead of keeping it until checkpoint retirement.
    if (galley.capture && !block.needsRender) {
      const idx = this.blocks.indexOf(block);
      this.checkpoints.get(idx + 1)?.send(`DROP_CAPTURE ${block.id} ${galley.capture}\n`);
      delete galley.capture;
    }
  }

  #applyFidelity(block, galley) {
    applyFidelity(block, galley, {
      fonts: this.fonts,
      fidelityDemoted: this.fidelityDemoted,
    });
  }

  #registerFont(key, meta) {
    registerFont(key, meta, {
      fonts: this.fonts,
      fontFiles: this.fontFiles,
      demotedFamilies: this.demotedFamilies,
    });
  }

  /**
   * The browser reported it cannot load a served font family (@font-face
   * failure). Everything drawn with it would silently fall back to a
   * default browser font — exactly the display this engine exists to
   * prevent. Demote the family to tier 'none': lines using it become
   * exact-preview-required with no glyph bridge.
   */
  demoteFontFamily(familyKey) {
    const touched = demoteRegisteredFontFamily(familyKey, {
      demotedFamilies: this.demotedFamilies,
      fonts: this.fonts,
    });
    if (!touched) return false;
    this.diagnostics.push(`fidelity gate: font ${familyKey} failed in the browser — demoted to exact preview`);
    this.fidelityEpoch++;
    for (const block of this.blocks) {
      // an earlier galley's fidelity predates the demotion (#103)
      block.exactHistory = null;
      if (block.galley) this.#applyFidelity(block, block.galley);
    }
    this.#asyncRepaginate();
    return true;
  }

  // ------------------------------------------------------------- update

  async #update(args) {
    let documentResetPending = false;
    const announceDocumentReset = (event) => {
      if (documentResetPending) return;
      documentResetPending = true;
      this.onDocumentResetPending?.(event);
    };
    if (!args.coldResume) {
      this.#noteShipActivity();
      // the first keystroke after a pause (a jump elsewhere) sends its cold
      // preview's RENDER at once (#coldPreview)
      this.editGapMs = Date.now() - (this.lastEditAt ?? 0);
      this.lastEditAt = Date.now(); // pauses the idle-gated isolated renders
      const foregroundLeaseMs = shippingPriorityQuietMs(this, 0);
      this.foregroundLeaseMs = foregroundLeaseMs;
      this.authorityDeferred = foregroundLeaseMs > 0
        ? this.canonical.deferAuthority(foregroundLeaseMs)
        : false;
    }
    // Stop the in-flight background chain rebuild BEFORE taking the chain
    // lock (it holds the lock while running; aborting it first avoids a
    // lock-order deadlock). With stale-first rescues the background task
    // never blocks on an isolated compile, so this wait is milliseconds —
    // EXCEPT in a deep-lineage luatexja wall, where the current in-chain
    // job can spin to its 12s timeout (and its rescue's state jobs after
    // it: up to ~36s before the loop re-checks the flag). The flag alone
    // is not an abort there: kill the in-flight background job outright
    // (#typesetBlock sees bgAbort and neither poisons the block nor runs
    // its follow-up jobs — the next rebuild simply retries it).
    // A caret warm and a cold walk (docs/10 §10.4a) consume their own
    // continuations with STEP: killing the in-flight child throws the
    // replay away, and the consumed boundary is then rebuilt with JOB forks
    // from an older checkpoint before this edit can run (measured: a
    // keystroke waiting 25 s behind the host's own warm on the 316-page
    // fixture). Let such a walk stop at its next block boundary instead,
    // unless it is heading for another file's blocks (below).
    // what this update found holding the chain (report timing only)
    const entry = {
      label: args.editLabel ?? null,
      entryAtEpochMs: Date.now(),
      heldBy: this.updating ? 'update' : this.warming ? 'warm' : this.coldWalking
        ? (this.pendingChain?.kind ?? 'walk') : this.bgActive ? (this.pendingChain?.kind ?? 'chain') : null,
      job: this.currentJob
        ? { idx: this.currentJob.ckptIdx - 1, ms: Math.round(performance.now() - this.currentJob.startedAt) } : null,
      rescuing: this.rescuingIdx ?? null,
    };
    const gcBefore = this.bgGcMsTotal ?? 0;
    this.editPending++;
    // a keystroke (or an input change), not the engine's own cold resume:
    // walks stop for it at their next boundary (update-typeset-phase.js)
    const keystroke = !args.coldResume;
    if (keystroke) this.#keystrokeWaiting(+1);
    let lockHeld = false;
    if (this.coldWalking || this.warming) {
      this.bgAbort = true;
      // The first keystroke after a pause (a jump elsewhere) ends the step of
      // a caret warm, and of a cold or grid walk heading for another file's
      // blocks, now instead of after a heavy block (measured 1.2-2.6 s on the
      // 316-page fixture): it gains nothing from them. Only that walk's
      // replay since its last retained boundary is lost, so only when the
      // step's remaining time outweighs it; the edit's own region is served
      // by its own walk and cold preview, and a cold or grid walk replays on a
      // later idle gate. Within a burst every walk stops at its boundary and
      // pins it, so each keystroke still leaves progress behind (killing
      // there starved warms and far resumes alike), and a cold walk toward
      // this edit's own file always does (§10.4a).
      const job = this.currentJob;
      const jobIdx = job ? job.ckptIdx - 1 : -1;
      if (!args.coldResume && (this.editGapMs ?? 0) > 400 && job?.startedAt != null &&
          (this.warming || editElsewhereThanWalk({
            blocks: this.blocks,
            target: this.bgWalkTarget,
            rootFile: this.file,
            editContext: args.editContext,
            projectInputChanges: args.projectInputChanges,
          })) &&
          walkKillPaysOff({
            blocks: this.blocks,
            jobIdx,
            jobElapsedMs: performance.now() - job.startedAt,
            retainedIdx: this.#nearestCheckpoint(jobIdx),
            warm: this.warming,
          })) {
        abortBackgroundJob(this, 'background walk pre-empted by an edit');
      }
    } else abortBackgroundJob(this);
    // (the task may be asleep in its idle gate: background-scheduler.js)
    this.bgGateWake?.();
    await this.bgTask.catch(() => {});
    try {
      const report = await this.#locked(async () => {
        lockHeld = true;
        this.editPending--;
        if (keystroke) this.#keystrokeWaiting(-1);
        this.lastLock = { ...entry, lockedAtEpochMs: Date.now(), gcWaitedMs: Math.round((this.bgGcMsTotal ?? 0) - gcBefore) };
        // serialize async header-job arrivals against updates: an hf apply
        // between an update's prevHashes capture and its patch computation
        // would mark unrelated pages dirty
        this.updating = true;
        this.sourceUpdating = keystroke;
        this.bgAbort = false;
        this.updateSeq++;
        // A table of contents queued while the typing paused goes back to
        // being owed: pending in front of the paragraph typed in, it sent
        // every keystroke until it finished back to verifying the paragraph
        // after it first (update-typeset-phase.js deferToc).
        if (keystroke && this.pendingChain?.tocOnly) {
          this.pendingChain = null;
          this.tocOwed = true;
        }
        try {
          preemptResidentRenders(this);
          return await this.#updateInner({ ...args, announceDocumentReset });
        } finally {
          this.updating = false;
          this.sourceUpdating = false;
          releaseHeldBaseline(this);
          this.foregroundRenderIds = null;
          this.progress = null; // /status liveness marker
          wakeRescues(this);
          wakeFurnitureUpdates(this);
        }
      });
      if (documentResetPending) this.onDocumentResetComplete?.({ report });
      return report;
    } catch (error) {
      if (documentResetPending) this.onDocumentResetComplete?.({ error });
      throw error;
    } finally {
      if (!lockHeld) {
        this.editPending--;
        if (keystroke) this.#keystrokeWaiting(-1);
        releaseHeldBaseline(this);
      }
    }
  }

  // While a keystroke waits for the chain lock, a marker in the work
  // directory tells the daemon's background JOBs to leave their checkpoint
  // collect to a later step (daemon.lua checkpoint_gc): a collect costs
  // 0.8-2.5 s on a 316-page lineage, and the keystroke waited for all of it
  // (tex64-internal #84).
  #keystrokeWaiting(delta) {
    const before = this.keystrokePending;
    this.keystrokePending = Math.max(0, before + delta);
    if ((before > 0) === (this.keystrokePending > 0) || !this.workDir) return;
    const marker = path.join(this.workDir, 'keystroke-waiting');
    try {
      if (this.keystrokePending > 0) writeFileSync(marker, '');
      else rmSync(marker, { force: true });
    } catch { /* timing only: the collect runs as before */ }
  }

  async #updateInner({
    editLabel,
    editContext = null,
    projectInputChanges = null,
    retry = false,
    coldResume = false,
    coldIds = null,
    chainCarry = null,
    announceDocumentReset,
  }) {
    const t = new Timer();
    const residentSrcRev = this.closureDeferred?.residentSrcRev ?? this.srcRev;
    // (the first change of the source: what each page's head and foot are
    // made from before it, the baseline of #noteFurnitureInputs)
    if (editLabel !== 'open' && !coldResume && this.mode === 'structured' && this.pages.length && !this.hfInputs) {
      const { specs, keys, lps } = this.#furnitureInputKeys(this.pages);
      this.hfInputs = new Map(keys.map((key, i) => [i + 1, { key, lp: lps[i], since: 0, lpSince: 0 }]));
      this.hfInputsSpecs = specs;
    }
    const prepared = await prepareUpdate(this, {
      editLabel,
      editContext,
      coldIds,
      timer: t,
      defRe: DEF_RE,
      callbacks: {
        deferClosureUpdate: (label, timer, closure) => {
          this.rev++;
          this.srcRev++;
          // An unfinished construct advances the input, while the page-state
          // readers still belong to the last successful resident layout.
          this.closureDeferred = { ...closure, residentSrcRev };
          this.canonical.schedule(this.store.get(this.file), this.srcRev, {
            fallbackReason: `closure-deferred:${closure.scope}:${closure.reason}`,
          });
          return buildClosureDeferredResponse({
            rev: this.rev,
            srcRev: this.srcRev,
            editLabel: label,
            backendName: this.backendName,
            mode: this.mode,
            modeReasons: this.modeReasons,
            previewPolicy: this.previewPolicy,
            previewReasons: this.previewReasons,
            canonical: this.canonical.info(),
            fonts: this.getFontManifest(),
            blocks: this.blocks,
            pages: this.pages,
            checkpoints: this.checkpoints,
            timerStats: timer.done(),
            closure,
            diagnostics: this.diagnostics,
          });
        },
        opaqueUpdate: (label, timer, reasons) => {
          if (this.mode !== 'opaque' && this.previewPolicy === 'structured') {
            announceDocumentReset?.({
              reason: 'engine-opaque-transition',
              editLabel: label,
            });
          }
          return this.#opaqueUpdate(label, timer, reasons, projectInputChanges);
        },
        // A root boot tears down the currently visible resident tree before
        // the replacement can produce its first honest page. Tell the host
        // synchronously at that exact boundary. This covers both ordinary
        // preamble edits and the one-shot full-rebuild retry after a
        // foreground typeset failure; predicting only from the HTTP edit
        // range misses the latter.
        bootRoot: () => {
          // In opaque mode the resident tree is not the presented surface:
          // the browser keeps the last exact canonical generation (and its
          // retained source snapshot) interactive while this root reboots.
          // Hiding that surface would prevent the user from editing a second
          // location during an ordinary title/preamble compile. Structured
          // mode still needs the host reset gate because its resident DOM is
          // the visible surface being destroyed here.
          if (this.mode !== 'opaque' && this.previewPolicy === 'structured') {
            announceDocumentReset?.({
              reason: retry ? 'engine-retry-reboot' : 'engine-preamble-reboot',
              editLabel,
            });
          }
          return this.#bootRoot();
        },
        // (a boot that turned the canonical surface into the resident one)
        announceReset: (reason) => announceDocumentReset?.({ reason, editLabel }),
        scheduleStructuredReprobe: (preHash) => this.#scheduleStructuredReprobe(preHash),
        expandIncludes: (segs, depth, options) => this.#expandIncludes(segs, depth, options),
        unindexBlock: (id) => this.#unindexBlock(id),
      },
    });
    if (prepared.response) return prepared.response;
    const { text, diagnostics, oldBlocks, diff, dirtySource, firstDirty, rebooted } = prepared;
    // (an owed witness replay's frontier is an index: the blocks from the
    // first one this edit changed may have moved, and are replayed again)
    const witness = this.hfWitness;
    if (witness && !witness.settled && Number.isInteger(firstDirty) && firstDirty >= 0) {
      witness.from = Math.min(witness.from, firstDirty);
    }
    // Every cold block was re-typeset by a walk that passed over it (or a
    // keystroke landed there first): nothing is left for this resume except
    // the settle/rebuild it carried, which the document still owes.
    if (coldResume && !dirtySource.size) {
      if (chainCarry?.kind) {
        this.#queueChainWork(chainCarry.kind, chainCarry.from, chainCarry.labels, chainCarry.queuedAt, chainCarry.through);
        this.#kickPendingChain();
      }
      return null;
    }
    // A key the viewer will see through the chain: its replay starts now,
    // beside the resident's setting of the block (ship-pacing.js
    // keySeenThroughChain). The update binds it to its revision when it is
    // done (finalizeUpdate -> #shipNow with the same text).
    if (editContext && !coldResume && !retry && !rebooted && this.mode === 'structured') {
      const keyBlock = diff && !diff.added?.length && !diff.removed?.length && dirtySource.size === 1
        ? [...dirtySource][0] : null;
      if (keySeenThroughChain(this, keyBlock, projectInputChanges)) this.#shipNow(text, projectInputChanges, true);
    }
    const plainPreviewAdmission = classifyPlainPreviewEdit(this, {
      text, editContext, oldBlocks, dirtySource, rebooted,
    });
    const residentAdmission = this.previewPolicy === 'shipping-exact'
      ? classifyResidentEdit(this, {
          text,
          editContext,
          oldBlocks,
          dirtySource,
          rebooted,
        })
      : Object.freeze({ kind: 'exact-only', reason: 'existing-policy-path' });

    // Hidden output-routine regions keep their incremental source identity,
    // but only a complete native replay may promote physical pages.  On an
    // established document, do not synchronously walk/rescue an atomic
    // region merely to produce JS pages the renderer is forbidden to show.
    // Other shipping-exact policies still build resident witnesses at open
    // and when ShippingChain is disabled. Tate cannot supply those witnesses.
    if (this.tateExact || (this.previewPolicy === 'shipping-exact' && this.shipping && editLabel !== 'open' &&
        !rebooted && residentAdmission.kind !== 'probe')) {
      return finalizeShippingExactUpdate(this, {
        text,
        editLabel,
        dirtySource,
        firstDirty,
        rebooted,
        diagnostics,
        projectInputChanges,
        timer: t,
        callbacks: {
          queueChainWork: (kind, from, labels) => this.#queueChainWork(kind, from, labels),
          shipUpdate: (sourceText, changes) => this.#shipNow(sourceText, changes),
          scheduleBackground: (from, dirtyBlocks) => this.#scheduleBackground(from, dirtyBlocks),
          fidelitySummary: () => this.#fidelitySummary(),
        },
      });
    }

    // ---- foreground typeset: resume from the nearest kept snapshot -----
    // Any failure in the typeset phase (dead checkpoint, TeX emergency
    // stop, protocol timeout) triggers ONE full rebuild retry; if that
    // also fails the error surfaces to the client while the last good
    // pages keep being served.
    // A boot (or reboot) walk may compile first-ever rescues inline
    // (#bootIsoCompile) for this much compile time in total.
    // (and the walk to the reader's page: the rescues wait for the rest of
    // the chapter, coldResumeAhead)
    this.bootRescueBudgetMs = rebooted || editLabel === 'open' || (this.reader && !coldResume) ? this.bootRescueMs : 0;
    // the blocks an edit of the document changed (their jobs are marked K: #jobBlock)
    this.keystrokeSource = rebooted || editLabel === 'open' ? null : dirtySource;
    try {
      await runUpdateTypesetPhase(this, {
        oldBlocks,
        diff,
        dirtySource,
        firstDirty,
        timer: t,
        defRe: DEF_RE,
        plainPreviewAdmission,
        // A boot, reboot or retry fills every galley from block zero: that
        // walk has no prefix to defer.
        coldBudgetMs: rebooted || retry || editLabel === 'open' ? 0 : this.coldPrefixBudgetMs,
        coldResume,
        deferToc: !rebooted && !retry && editLabel !== 'open',
        callbacks: {
          nearestCheckpoint: (idx) => this.#nearestCheckpoint(idx),
          typesetBlock: (idx, replayToken) => this.#typesetBlock(idx, replayToken),
          adoptGalley: (block, galley) => this.#adoptGalley(block, galley),
          retireOffGrid: (idx) => this.#retireOffGrid(idx),
          queueChainWork: (kind, from, labels) => this.#queueChainWork(kind, from, labels),
          retypesetChain: (from, target, onBlock, shouldAbort) =>
            this.#retypesetChain(from, target, onBlock, shouldAbort),
          paginateNow: () => this.#paginateNow(),
          computeToc: (pages) => this.#computeToc(pages),
          queueMovedOffsets: () => this.#queueMovedOffsets(),
          // the cold resume walks to a boundary the chain pass reached
          coldPreview: editLabel === 'cold-resume' ? null : (idx, fromIdx) => this.#coldPreview(idx, fromIdx),
        },
      });
    } catch (err) {
      this.bootRescueBudgetMs = 0;
      if (this.labelTable.hints) this.labelTable.discardHints();
      if (this.closed) throw err; // shutting down — no rebuild, no opaque demotion
      if (!retry) {
        this.diagnostics.push('typeset phase failed (' + err.message + ') — full rebuild');
        this.preHash = null; // force a root reboot on the retry pass
        for (const peer of this.peers) peer.send('DIE\n');
        this.checkpoints.clear();
        this.pendingChain = null; // the reboot walk re-typesets everything
        this.editHold = [];
        // direct inner call: we already hold the chain lock (re-entering
        // #update would deadlock on it)
        return this.#updateInner({
          editLabel,
          editContext,
          projectInputChanges,
          retry: true,
          coldResume,
          coldIds,
          chainCarry,
          announceDocumentReset,
        });
      }
      // even the full rebuild failed: demote to opaque instead of erroring —
      // the canonical layer keeps the document visible and editable
      this.opaqueStickyPre = this.preHash;
      return this.#opaqueUpdate(
        editLabel,
        t,
        [`structured typeset failed: ${err.message}`],
        projectInputChanges
      );
    } finally {
      // (a walk that ended by throwing stands on no boundary any more)
      this.walkAt = null;
    }
    this.bootRescueBudgetMs = 0;
    // The settle/rebuild a cold walk carried through its resume is queued
    // again behind this update's own verdict (docs/10 §10.6 merging).
    if (chainCarry?.kind) this.#queueChainWork(chainCarry.kind, chainCarry.from, chainCarry.labels, chainCarry.queuedAt, chainCarry.through);
    // the one block this update changed in place, if that is all it did
    // (ship-pacing.js deferShipUpdate)
    const editedInPlace = !rebooted && !coldResume && diff && !diff.added?.length && !diff.removed?.length &&
      dirtySource.size === 1 ? [...dirtySource][0] : null;
    return finalizeUpdate(this, {
      text,
      editLabel,
      dirtySource,
      removedBlocks: diff?.removed ?? [],
      typesetResult: this._typesetResult,
      rebooted,
      diagnostics,
      projectInputChanges,
      residentEditCandidate: residentAdmission.kind === 'probe',
      advanceSrcRev: !coldResume,
      editedBlock: editedInPlace,
      timer: t,
      callbacks: {
        noteSpecs: (pages, sameLayout) => this.#noteSpecs(pages, sameLayout),
        noteFurnitureInputs: (pages) => this.#noteFurnitureInputs(pages, {
          definitions: rebooted || (!!diff?.bounds && hasDefinitionEdit(oldBlocks, this.blocks, diff.bounds, DEF_RE)),
          dirty: rebooted ? null : dirtySource,
        }),
        paginateNow: () => this.#paginateNow(),
        displayList: (page, bodyContext, pages) => this.#displayList(page, bodyContext, pages),
        scheduleHeaders: () => this.#scheduleHeaders(),
        deferHeaders: () => this.#deferHeaders(),
        enforceCheckpointCap: () => this.#enforceCheckpointCap(),
        scheduleBackground: (fgStop, dirtyBlocks, options) => this.#scheduleBackground(fgStop, dirtyBlocks, options),
        shipUpdate: (sourceText, changes) => this.#shipNow(sourceText, changes),
        deferShipUpdate: (sourceText, changes) => this.#shipLater(sourceText, changes, editedInPlace),
        fidelitySummary: () => this.#fidelitySummary(),
        pumpOwedPages: () => this.#pumpOwedPages(),
      },
    });
  }

  /** Inspector counters for the visual fidelity gate. */
  #fidelitySummary() {
    return buildFidelitySummary({
      blocks: this.blocks,
      fidelityDemoted: this.fidelityDemoted,
      demotedFamilies: this.demotedFamilies,
      renderWant: this.renderWant,
    });
  }

  // ------------------------------------------------- opaque document mode
  //
  // The document-granularity exact fallback: no structured typesetting, no
  // JS page assembly — the display is the canonical LuaLaTeX pages, edits
  // keep applying to the source and each one schedules a fresh canonical
  // compile. Coarse-grained but unbreakable: anything lualatex compiles
  // renders, and anything it rejects reports its real TeX error while the
  // last good pages stay up.

  // ------------------------------------------- shipping chain (phase 1)

  #makeShipping() {
    return makeShippingChain(this, () => this.#queueShipBoot());
  }

  /**
   * Boot (or reboot) the incremental authority with the engine's own seeds:
   * label values + their provisional page numbers, and the computed
   * toc/lof/lot. Off the hot path; edits during the boot are caught by the
   * source comparison at the end.
   */
  async #bootShipping() {
    const { enabled, rootOnly } = checkpointAllocation(engineCheckpointOptions(this));
    if (!enabled) return;
    return bootShippingHelper(this, {
      rootOnly,
      makeShipping: () => this.#makeShipping(),
      paginateNow: () => this.#paginateNow(),
      computeToc: (pages) => this.#computeToc(pages),
      shipUpdate: (text, changes) => this.#shipUpdate(text, changes),
    });
  }

  /** True while memory, not the document, bounds the checkpoint budget (a
   * preamble holding a gigabyte live where a few GB are free). */
  #memoryBound() {
    // (the live heap alone, on every platform: the Windows clone charge only
    // lowers the checkpoint budget. Counting it here kept the shipping chain
    // from ever starting under a ceiling of 64 on a 16 GB machine.)
    return memoryCheckpointCeiling(this.confirmedLiveHeapKb, { freeBytes: this.memoryFree }) < this.checkpointCeiling;
  }

  /**
   * More memory may be free than when this root started: a document opened
   * while another program was busy would otherwise keep the least for as long
   * as it stays open. What is free now is free beside this document's own
   * processes, so it is only ever taken when it is more: the number never
   * falls while the document stays open, and nothing is stopped and started
   * again by it. The grid follows at the next compile. A chain that was not
   * allowed and so never started is started now; one that stands (started
   * before the document's weight was known, say) keeps the shape it started
   * with until it is started again.
   */
  async raiseMemoryFree() {
    if (this.memoryAsking || this.closed) return;
    this.memoryAsking = true;
    const boots = this.rootBoots;
    try {
      const free = await readAvailableMemoryWithin(2000, this.memoryRead ?? undefined);
      if (this.closed || this.rootBoots !== boots) return; // (another root: it asked for itself)
      if (free == null || free <= (this.memoryFree ?? -1)) return;
      const allowed = checkpointAllocation(engineCheckpointOptions(this)).enabled;
      this.memoryFree = free;
      // (not one that was stopped for being idle: the next key starts that
      // one; and not one that stands or is being started)
      if (!allowed && this.shipping && !this.shipIdleRetired && this.shipBootedFor === null && !this.shipBooting) {
        this.#queueShipBoot();
      }
    } finally {
      this.memoryAsking = false;
    }
  }

  /** What one more checkpoint may cost: the live Lua heap a fork comes to
   * own, or on Windows the private memory every clone is charged at once. */
  #memoryFloorKb() {
    return checkpointMemoryFloorKb(this);
  }

  #queueShipBoot() {
    if (!checkpointAllocation(engineCheckpointOptions(this)).enabled) return;
    queueShipBootHelper(this, () => this.#bootShipping());
  }

  /** Hot-path hook: cheap (a unit diff + one socket line). */
  #shipUpdate(text, projectInputChanges = null, early = false) {
    clearTimeout(this.shipPlantTimer); // a key: the replay for the reader's page waits for quiet again
    this.shipPlantTimer = null;
    shipUpdateHelper(this, text, projectInputChanges, () => this.#queueShipBoot(), early);
  }

  // tex64-internal #72: see ship-pacing.js. A keystroke the viewer cannot
  // paint from resident pages reaches the chain now; a paintable one waits
  // for typing to pause.
  // `early`: with the key, before this update has set its block
  // (shipping-manager.js shipUpdate).
  #shipNow(text, projectInputChanges = null, early = false) {
    immediateShipUpdate(this, text, projectInputChanges, (t, c) => this.#shipUpdate(t, c, early && t === text));
  }

  #shipLater(text, projectInputChanges = null, editedBlock = null) {
    deferShipUpdate(this, text, projectInputChanges, (t, c) => this.#shipUpdate(t, c), editedBlock);
  }

  /** The viewer asked for canonical pixels of the current revision. */
  noteDisplayDemand() {
    return noteDisplayDemandHelper(this, (t, c) => this.#shipUpdate(t, c));
  }

  #noteShipActivity() {
    noteShipActivity(this, {
      retire: () => this.#retireShipping(),
      reboot: () => this.#queueShipBoot(),
    });
  }

  /** Free an idle chain's process tree; the next caret move or edit boots it. */
  async #retireShipping() {
    const previous = this.shipping;
    if (!previous) return;
    clearTimeout(this.shipBootTimer);
    this.shipBootTimer = null;
    this.shipping = this.#makeShipping();
    this.shipBootedFor = null;
    this.shipDesiredCanonicalId = null;
    this.shipDesiredCanonicalHash = null;
    await previous.close().catch(() => {});
  }

  #opaqueUpdate(editLabel, t, reasons, projectInputChanges = null) {
    return opaqueUpdateHelper(this, editLabel, t, reasons, {
      teardownTree: () => this.#teardownTree(),
      shipUpdate: (text) => this.#shipUpdate(text, projectInputChanges),
    });
  }

  /**
   * Transient boot failures (system pressure, teardown races, a workdir in a
   * bad moment) must not pin the document in opaque until the user happens
   * to edit the preamble. One automatic re-probe per failed preamble: after
   * a quiet delay, drop the sticky pin and re-run the update. Boot succeeds
   * → the structured layer comes back on its own; fails again → the pin
   * returns and stays (a genuinely unbootable preamble keeps its honest
   * opaque fallback without a retry storm).
   */
  #scheduleStructuredReprobe(preHash) {
    scheduleStructuredReprobeHelper(this, preHash, (args) => this.#update(args));
  }

  /** Free the resident process tree (opaque mode needs none of it). */
  #teardownTree() {
    teardownResidentTree(this);
  }

  // ------------------------------------- canonical arrival + verification

  /**
   * The exact paper's own account of the pages painted at shipout
   * (ship-paint.lua) against the pages the blocks account for. Paint on
   * another page was added where no call of a block accounts for it (a
   * class, an \everypar, a file the next run reads): nothing places it, and
   * every page waits for its exact paper until an exact paper of the current
   * source shows none there. Returns whether that changed. Only for a source
   * the gate read such a call in (the opened source's compile keeps the
   * account whatever the gate says), and never inside an update: its blocks
   * are the new source's while the revision is still the paper's. Nor while
   * an update is put off (an unfinished construct): the paper is the typed
   * source's, the blocks and pages the one before it. `placed`: where the
   * blocks put such paint on `pages` (placeShipPaint).
   */
  #settleShipPaintStray(pages, placed = placeShipPaint(pages, this.blocks, this)) {
    const last = this.canonical?.last;
    const paint = last?.shipPaint;
    if (!paint || this.updating || this.closureDeferred || this.mode !== 'structured' || last.rev !== this.srcRev ||
        last.pageCount !== pages.length) return false;
    const accounted = shipPaintPages(pages, placed);
    if (!this.shipPaintUsed && !this.shipPaintStray && accounted.size === 0) return false;
    const stray = paint.pages.filter((n) => !accounted.has(n));
    if ((stray.length > 0) === !!this.shipPaintStray) return false;
    this.shipPaintStray = stray.length > 0;
    this.diagnostics.push(stray.length
      ? `paint added at shipout on page ${stray.join(', ')} is not placed by a block: every page waits for its exact paper`
      : 'paint added at shipout is placed by its blocks again');
    return true;
  }

  #onCanonicalResult(info) {
    const opening = this.opening;
    if (!info.error && !this.closed && this.canonical?.last?.shipPaint) {
      // (an update in flight ends first: the account is compared with the
      // pages of the source it was made from, or not at all)
      const settle = () => {
        if (!this.closed && this.#settleShipPaintStray(this.pages)) this.#asyncRepaginate();
      };
      if (!this.updating) settle();
      else void this.#locked(async () => settle());
    }
    const body = onCanonicalResultHelper(this, info, {
      verifyAgainstCanonical: (canonicalInfo) => this.#verifyAgainstCanonical(canonicalInfo),
      cropCanonicalChunks: (canonicalInfo) => this.#cropCanonicalChunks(canonicalInfo),
      teardownTree: () => this.#teardownTree(),
    });
    if (body) {
      this.canonicalBodyWork = (this.canonicalBodyWork ?? 0) + 1;
      void body.finally(() => {
        this.canonicalBodyWork--;
        if (!info.error && !this.closed && this.srcRev === info.rev && this.mode === 'structured') {
          noteOwedPages(this, (n, options) => this.warmPage(n, { again: true, ...options }));
        }
        if (!opening && !this.opening && !this.closed && this.srcRev === info.rev) {
          void this.#waitForFurnitureIdle(() => !this.opening && this.srcRev === info.rev).then((idle) => {
            if (idle) this.#scheduleHeaders();
          });
        }
      });
    }
    // (a compile has ended: the moment to ask whether more memory is free now)
    void this.raiseMemoryFree().catch(() => {});
    if (!info?.error && info.rev === this.srcRev && this.mode === 'structured') {
      const prior = this.maxCheckpoints;
      this.canonicalPageCount = Math.max(1, Math.floor(Number(info.pageCount) || 1));
      this.maxCheckpoints = checkpointBudgetFor(this.blocks.length, {
        ceiling: this.checkpointCeiling,
        pageCount: this.canonicalPageCount,
        heapFloorKb: this.#memoryFloorKb(),
        freeBytes: this.memoryFree,
      });
      if (this.maxCheckpoints !== prior) {
        this.checkpointKeepCache = null;
        if (this.maxCheckpoints < prior) this.#enforceCheckpointCap();
        else void this.maintainGrid();
      }
    }
    if (!info?.error) this.#syncResidentIndex();
    // (the paper of a revision the typing has passed: its runs are read
    // against it once the header map is of the layout, #scheduleHeaders)
    if (!info?.error && info.rev !== this.srcRev && this.mode === 'structured') this.#deferHeaders();
    // Canonical convergence supplies the exact checkpoint authority whenever
    // the current lineage cannot represent the source (initial boot,
    // structural edit, divergence, or failed chain). A healthy plain-edit
    // lineage already started from a production aux fixpoint and has replayed
    // the same TeX route; replacing it after every canonical arrival creates
    // a needless availability gap during continuous typing. A lineage whose
    // replay wrote other outputs than its certified run (shipOutputsMoved)
    // cannot represent the source either: each later replay is refused for
    // the same difference until the chain starts from the outputs of now.
    if (!info?.error && info.rev === this.srcRev) {
      const source = this.store.get(this.file);
      const generation = this.canonical.sourceMatches(source) ? this.canonical.last : null;
      // A baseline still being built settles and replays forward; a ready
      // chain can replay forward unless its fixed page sequence changed.
      const needsBaseline = !shippingBaselineInFlight(this) && (
        this.shipBootedFor === null || shippingPageCountChanged(this.shipping, generation) ||
        !this.shipping?.info?.().baselineReady ||
        this.shipStale || this.shipOutputsMoved || !!this.shipping?.err ||
        (this.shipping?.source !== source && !this.shipping?.replayableFrom?.(source)));
      if (needsBaseline && generation?.id === info.id) {
        requestCanonicalBaseline(this, generation, () => this.#queueShipBoot());
      }
    }
  }

  // The resident job is `driver`: give its \printindex the index canonical's
  // makeindex produced. The index block's resource signature (see
  // decorateExternalResources) then dirties it on the next update. A
  // generation without an index (a Build import carries only the aux family)
  // leaves the last one in place; nothing reads it once \printindex is gone.
  #syncResidentIndex() {
    const next = this.canonical.last?.seedFiles?.ind;
    if (typeof next !== 'string') return;
    const target = path.join(this.workDir, 'driver.ind');
    let current = null;
    try { current = readFileSync(target, 'utf8'); } catch { /* no index yet */ }
    if (next === current) return;
    try {
      const staged = `${target}.${process.pid}.tmp`;
      writeFileSync(staged, next, 'utf8');
      renameSync(staged, target);
    } catch { return; /* the resident keeps its last index; canonical still shows the right one */ }
    // Typeset the index now, as a changed project input, instead of on the
    // next keystroke: until it is in, the resident paper is pages shorter
    // than canonical and the first edits after opening a book could not be
    // shown (and the keystroke itself paid for the index).
    if (this.blocks.some((block) => /\\printindex\b/.test(block.text))) {
      setTimeout(() => { if (!this.closed) this.onResidentInputChange?.(target); }, 0);
    }
  }

  async #cropCanonicalChunks(info) {
    return cropCanonicalChunksHelper(this, info, {
      asyncRepaginate: () => this.#asyncRepaginate(),
    });
  }

  /** The page specs of `pages` (the header job's input) and their
   * signature, the layout the header map must be of (header-scheduler.js,
   * canonical-arrival.js runsCurrent). */
  #noteSpecs(pages, sameLayout = false) {
    if (this.opening) return null;
    const noted = this.currentSpecs;
    const epoch = this.furnitureStateEpoch ?? 0;
    const style = this.initialStyle;
    const pre = this.preDigest;
    const recordsFurniture = !!this.hfWatchVersion && !this.hfLiteralRoot;
    const print = printReading(this);
    if (noted?.epoch === epoch && noted.style === style && noted.pre === pre && noted.recordsFurniture === recordsFurniture &&
        noted.print === print &&
        ((noted.pages === pages && noted.blocks === this.blocks) ||
          (sameLayout && noted.pages === this.pages && noted.blocks.length === this.blocks.length &&
            noted.blocks.at(-1)?.id === this.blocks.at(-1)?.id))) {
      noted.pages = pages;
      noted.blocks = this.blocks;
      return noted;
    }
    const specs = pageSpecs(pages, this.blocks, style, { furniture: recordsFurniture, startProved: (tpl) => startProved(print, tpl) });
    const sig = fnv1a(JSON.stringify(specs.map(({ state, ...spec }) => state ? { ...spec, state: furnitureStateKey(state) } : spec)));
    this.currentSpecs = { pages, blocks: this.blocks, specs, sig, epoch, style, pre, recordsFurniture, print };
    // (the reading the layout is noted under while the map is of it: #firstFurnitureMap)
    if (mapCurrent(this, this.currentSpecs)) this.hfMapPrint = print ?? null;
    return this.currentSpecs;
  }

  /** When page `n`'s display list is built again: what it draws of its
   * head and of its foot (display-list.js furnitureChoice): the version of
   * the band, or the slot's entry while it is shown (header-footer.js
   * pageHfSig), and whether it draws the provisional folio (docs/10
   * §10.7a). */
  furnitureSig(n, page = this.pages[n - 1]) {
    // (unstamped: the choice's own signature, as the list keeps it)
    const { sig } = this.#validatedFurniture(n, page);
    const stamp = this.#furnitureStamp(n);
    return stamp ? `${sig}${stamp}` : sig;
  }

  /** The source revision since which what page `n`'s head and foot print
   * is unchanged, as a display-list stamp ('' while nothing has changed
   * since the source the engine began comparing with: #noteFurnitureInputs). */
  #furnitureStamp(n) {
    const since = this.#furnitureSince(n);
    return since ? `@${since}` : '';
  }

  // (a page count that changes changes LastPage on every page: a change only
  // where the head or foot prints it)
  #furnitureSince(n) {
    const inputs = this.hfInputs?.get(n);
    if (!inputs) return 0;
    return inputs.lpSince > inputs.since && this.#readsLastPage(n) ? inputs.lpSince : inputs.since;
  }

  /** What each page's head and foot are made from, as far as the layout
   * tells it: its style, folio and format, marks, float state, the chain of
   * body furniture definitions and LastPage (page-metadata.js pageSpecs).
   * What the body's definitions do to the controls a head reads is not in
   * it: an edit that defines something counts for every page from its own
   * (#noteFurnitureInputs). */
  #furnitureInputKeys(pages) {
    const noted = this.currentSpecs;
    const specs = noted?.pages === pages ? noted.specs : pageSpecs(pages, this.blocks, this.initialStyle, { furniture: false });
    return { specs, keys: specs.map((s) => (s ? [s.style, s.fmt, s.folio, s.lmark, s.rmark, s.fl, s.flCarry ?? '',
      s.tplBody ?? '', s.ctr ?? ''].join('\u0001') : '')), lps: specs.map((s) => s?.lp ?? '') };
  }

  /** Whether page `n`'s head or foot prints LastPage (daemon.lua
   * tdom_hf_read 2), as the runs job traced it: while that is not known,
   * it may. */
  #readsLastPage(n) {
    const entry = this.opening ? null : this.hf?.get(n);
    return !entry || !Number.isInteger(entry.hr) || !Number.isInteger(entry.fr) || !!((entry.hr | entry.fr) & 2);
  }

  /** B1: an exact page of an earlier source that the viewer keeps for its
   * unchanged body still prints the head and foot of that source. From the
   * first source change on, each page carries the revision since which its
   * furniture inputs are what they are now (`hfInputs`, display-list.js
   * hfSince): a page whose inputs changed after the source of the exact page
   * on screen has that page's slots withdrawn, or the page itself when the
   * list it was mounted with did not describe them (web/app.js
   * furnitureHolds). Nothing is noted while an unedited document opens.
   * `definitions`: the edit defined something (DEF_RE), from the first page
   * of the blocks it changed (`dirty`) on. */
  #noteFurnitureInputs(pages, { definitions = false, dirty = null } = {}) {
    const inputs = this.hfInputs;
    if (!inputs) return;
    const noted = this.currentSpecs;
    if (!definitions && noted?.pages === pages && this.hfInputsSpecs === noted.specs) return;
    const { specs, keys, lps } = this.#furnitureInputKeys(pages);
    this.hfInputsSpecs = specs;
    const rev = this.srcRev;
    let from = Infinity;
    if (definitions) {
      from = pages.find((page) => page.draw?.some((entry) => dirty?.has(entry.u?.blockId)))?.number ?? 1;
    }
    for (const [i, key] of keys.entries()) {
      const n = i + 1, lp = lps[i];
      const was = inputs.get(n);
      const changed = !was || was.key !== key || n >= from;
      inputs.set(n, { key, lp, since: changed ? rev : was.since, lpSince: changed || was.lp !== lp ? rev : was.lpSince });
    }
    for (const n of inputs.keys()) if (n > keys.length) inputs.delete(n);
  }

  #validatedFurniture(n, page) {
    if (this.opening) return OPENING_FURNITURE;
    const noted = this.currentSpecs;
    const previous = this.furnitureChoices;
    const chunks = this.chunks;
    const spec = noted?.pages[n - 1] === page ? noted.specs[n - 1] : null;
    const sameInputs = previous && previous.noted === noted && previous.chunks === chunks &&
      previous.chunkRev === chunks.furnitureRev && previous.hf === this.hf &&
      previous.failed === this.hfFailedSig && previous.geometry === this.geometry &&
      previous.root === this.rootBoots && previous.pre === this.preDigest;
    let current = previous;
    if (!sameInputs || previous.rev !== this.srcRev) {
      const source = furnitureSourceKey(this);
      const pages = sameInputs && previous.source === source ? previous.pages : new WeakMap();
      current = this.furnitureChoices = { noted, chunks, chunkRev: chunks.furnitureRev, hf: this.hf,
        failed: this.hfFailedSig, geometry: this.geometry, root: this.rootBoots, pre: this.preDigest,
        rev: this.srcRev, source, pages };
    }
    // The placement veto comes before any cached choice and is never cached
    // itself: a sheet whose body placement is unverified (a picture it still
    // owes, a binding that has not checked it) draws no head, foot or folio,
    // whatever the spec it shares with an earlier, verified state (M1).
    if (!placementVerified(this, page)) return this.#unplacedFurniture(n, page);
    const key = spec ?? page;
    if (key && current.pages.has(key)) return current.pages.get(key);
    const result = this.#furnitureResult(n, furnitureChoice(n, this.geometry, this.#furnitureView(page)));
    if (key) current.pages.set(key, result);
    return result;
  }

  /** A choice with what its page's list is rebuilt by (furnitureSig): each
   * slot's band and whether it is a kept one (its slot stays unknown to the
   * viewer, #displayList), or its entry's signature, and the folio. */
  #furnitureResult(n, choice) {
    const slot = (which) => {
      const c = choice[which];
      return c?.band ? `b${c.band.v}${c.kept ? 'k' : ''}` : c?.entry ? `e${pageHfSig(this.hf, n, which)}` : '-';
    };
    return { choice, sig: `${slot('h')}|${slot('f')}|${choice.folio ? `#${choice.folio}` : ''}` };
  }

  /** The furniture of a sheet whose placement is not verified: none, but
   * for the bands nothing can prove that the sheet keeps (canonical-arrival.js
   * bandKept), while it owes a picture of a source that has been edited: the
   * sheet being typed on owes one after every keystroke, and its head went
   * with it. An opening nobody has edited stays under its authority. */
  #unplacedFurniture(n, page) {
    if (!page || this.openingAuthority?.rev === this.srcRev) return UNPLACED_FURNITURE;
    const choice = furnitureChoice(n, this.geometry, { ...this.#furnitureView(page),
      hfEntryShown: () => false, hfBandShown: () => false, hfProvisional: () => false });
    return choice.h || choice.f ? this.#furnitureResult(n, choice) : UNPLACED_FURNITURE;
  }

  /** The furniture predicates a page's display list is built with
   * (canonical-arrival.js, docs/10 §10.7a F4). */
  #furnitureView(page) {
    return {
      chunks: this.chunks,
      hf: this.hf,
      // (the specs the pages being built were noted with: finalize-update,
      // async-repaginate)
      hfEntryShown: (which) => entryShown(this, page, which),
      // (a band the current check proves: canonical-arrival.js bandShown. A
      // band a slot of runs had shown was kept after its check failed while
      // text was typed, and showed a head of the source before it: Astra
      // audits 1–5, tex64-internal #139. Such a slot shows its runs)
      hfBandShown: (meta, which) => bandShown(this, page, meta, which),
      // (a slot nothing can prove keeps the band its sheet last had:
      // display-list.js furnitureChoice)
      hfBandKept: (meta) => bandKept(this, page, meta),
      hfBandsApart: (head, foot) => bandsApart(this, head, foot),
      hfProvisional: () => provisionalFolio(this, page),
    };
  }

  #canonicalFurnitureHelpers() {
    return {
      asyncRepaginate: () => this.#asyncRepaginate(),
      waitForIdle: (wanted) => this.#waitForFurnitureIdle(wanted),
      // (the bands of an earlier paper: canonical-arrival.js keepEarlierPaper)
      waitBetween: (wanted) => this.#waitForFurnitureIdle(wanted, { between: true }),
    };
  }

  /** The current source's furniture for the pages near the reader that show
   * none (furniture-render.js). */
  #queueFurnitureRender() {
    if (!this.opening) {
      queueFurnitureRender(this, { ...this.#canonicalFurnitureHelpers(), awaitRender: (key, timeout) => this.#await(key, timeout) });
    }
  }

  async #verifyAgainstCanonical(info) {
    return verifyAgainstCanonicalHelper(this, info, {
      applyFidelity: (block, galley) => this.#applyFidelity(block, galley),
      asyncRepaginate: () => this.#asyncRepaginate(),
    });
  }

  // ------------------------------------------ async exact-rescue pipeline
  //
  // Stale-first rescues land here: the isolated lualatex compile runs OFF
  // the chain lock (concurrently with edits), and only the cheap adoption
  // step — retypeset from the nearest checkpoint with the now-cached iso
  // result, repaginate, patch over SSE — takes the lock. Superseded work
  // (the block's inputs changed while compiling) is dropped; the newer
  // queue entry carries the fresh inputs.

  #pumpRescues() {
    if (this.closed || this.rescuePumping) return;
    this.rescuePumping = true;
    (async () => {
      try {
        while (!this.closed && this.rescueQueue.size) {
          // The edited / caret page's own rescues first (rescueFocus): until
          // they land, that page carries a page-wide pending-exact marker and
          // nothing the user types there can be painted, while the backlog
          // behind them only fixes pages nobody is looking at. They skip the
          // typing quiet window too: the isolated compile runs off the lock,
          // and the adopt walk still yields to every keystroke at a block
          // boundary (an aborted focus rescue is picked again at once).
          let bid;
          for (;;) {
            if (this.closed || !this.rescueQueue.size) return;
            bid = [...this.rescueFocus].find((id) => this.rescueQueue.has(id)) ??
              this.#nextRescueInOrder();
            // a pending keystroke and a cold resume that outranks this
            // adoption (coldResumeAhead) go first, then the typing quiet window
            const waitMs = rescueWaitMs(this, bid);
            if (!waitMs) break;
            await waitForRescueChange(this, waitMs);
          }
          await withReplaceablePreviewJob(this, 'async-rescue', async () => {
            // Keep the latest-wins entry while the Build gate is closed. A
            // newer edit may replace its cache key before this job starts.
            if (!this.rescueQueue.has(bid)) return;
            const key = this.rescueQueue.get(bid);
            this.rescueQueue.delete(bid);
            try {
              await this.#asyncRescueOne(bid, key);
            } catch (err) {
              // the exact compile failed for the block's CURRENT inputs — the
              // stale pixels the foreground kept are a freeze for as long as
              // those inputs persist. No sticky mark here: frozenBlockIds()
              // derives the state from isoFailCache, so a block that was only
              // collateral (a sane text re-rescued at a mid-breakage page
              // offset) un-freezes by itself when its inputs revert.
              this.diagnostics.push(`async rescue ${bid}: ${err?.message ?? err}`);
              // pictures of an earlier text that nothing will now replace
              // wait for the exact paper (rescue-block.js)
              await this.#locked(async () => {
                if (outdateFailedPictures(this.blocks.find((b) => b.id === bid), this.chunks, err?.message)) this.#asyncRepaginate();
              }).catch((e) => this.diagnostics.push(`async rescue ${bid}: ${e?.message ?? e}`));
            }
          });
          // One turn of the event loop per entry. A re-keyed or pre-empted
          // entry goes back on the queue and its retry may need no wait, but
          // the work it waits for runs on timers and sockets: retried inside
          // the same microtask drain, the pump held the engine at 100% CPU
          // and that work never ran (tex64-internal #121).
          await new Promise((resolve) => setImmediate(resolve));
        }
      } finally {
        this.rescuePumping = false;
        if (Number.isInteger(this.rescueCursor)) {
          this.rescueCursor = null;
          if (!this.closed) this.#enforceCheckpointCap();
        }
      }
    })();
  }

  /** The queued rescue to adopt next: the first one at or after the boundary
   * the last adoption left (rescueCursor), in document order, so one pass
   * over the document adopts the backlog. Re-queued entries (an offset that
   * moved) sit at the end of the queue and would send the walk back. */
  #nextRescueInOrder() {
    const first = this.rescueQueue.keys().next().value;
    if (this.rescueQueue.size < 2) return first;
    const from = Number.isInteger(this.rescueCursor) ? this.rescueCursor : 0;
    let ahead = null;
    let aheadIdx = Infinity;
    let lowest = null;
    let lowestIdx = Infinity;
    for (let i = 0; i < this.blocks.length; i++) {
      const id = this.blocks[i].id;
      if (!this.rescueQueue.has(id)) continue;
      if (i < lowestIdx) { lowest = id; lowestIdx = i; }
      if (i >= from && i < aheadIdx) { ahead = id; aheadIdx = i; break; }
    }
    return ahead ?? lowest ?? first;
  }

  async #asyncRescueOne(bid, key) {
    if (this.closed || this.mode !== 'structured') return;
    let idx = this.blocks.findIndex((b) => b.id === bid);
    if (idx < 0) return;
    let block = this.blocks[idx];
    // Superseded = the key's inputs moved since queueing. An EDIT re-queues
    // the block itself (its fresh entry carries the fresh key), but inputs
    // also move without any edit — the first stale-first adoption of an
    // in-chain block flips it to rescued, which materializes pageOffset on
    // the next repagination. Dropping here would strand the block on its
    // stale pixels forever; re-queue with the current key instead.
    const nowKey = this.#rescueCacheKey(block, idx);
    if (nowKey !== key) {
      this.rescueQueue.set(bid, nowKey);
      return;
    }
    const rescueStartedAt = performance.now();
    let rescueCompileMs = 0;
    let rescueCached = true;
    // a tabularray table split in isolation that fits again (rescue-offsets.js):
    // the walk below typesets it in the chain, as TeX's own box; there is
    // nothing to compile or adopt in isolation (tex64-internal #148, Astra 22)
    const owesNative = (b) => b.contextNativeOwed != null && b.contextNativeOwed === fnv1a(b.text);
    // a cold preview compiling these very inputs caches its result: wait for
    // it instead of paying the same compile twice
    let previewing = this.coldRescuePreviews?.get(bid);
    // The compile of a block that was typed into runs as that block's flight
    // (#startColdRescueCompile): keys typed while it runs are compiled next,
    // and a result they overtook is shown instead of dropped. Dropped, the
    // first letters typed after a pause into a table TeX takes 1.3 s to set
    // came a whole compile later than they had to (tex64-internal #148).
    let ownFlight = false;
    if (!previewing && block.sourceChanged && block.galley?.state && !owesNative(block) &&
        this.coldPreviewEnabled && this.previewPolicy === 'structured' && this.#isoCacheGet(key) === undefined) {
      previewing = this.#startColdRescueCompile(block, idx, true);
      ownFlight = !!previewing;
    }
    if (previewing?.key === key) await previewing.galley;
    if (ownFlight && this.#isoCacheGet(key) !== undefined) {
      rescueCached = false;
      rescueCompileMs = performance.now() - rescueStartedAt;
    }
    if (!owesNative(block) && this.#isoCacheGet(key) === undefined) {
      rescueCached = false;
      // the disk index of the inputs the key names (read before the compile
      // waits for its turn, like the key itself)
      const baseKeyNow = rescueBaseKey(block, idx, { blocks: this.blocks, preHash: this.#rescuePre(block), tocHash: this.tocHash });
      const iso = await this.#isoCompile(block, idx, 'async exact rescue', false, { expectKey: key });
      if (!iso) {
        // its inputs moved while it waited for its turn: queue the current key
        const at = this.blocks.findIndex((b) => b.id === bid);
        if (at >= 0) this.rescueQueue.set(bid, this.#rescueCacheKey(this.blocks[at], at));
        return;
      }
      rescueCompileMs = performance.now() - rescueStartedAt;
      const baseKey = baseKeyNow;
      if (process.env.TDOM_TRACE_ISO_CACHE) {
        console.error('[iso-cache] set', bid, 'idx', idx, 'base', baseKey, 'key', key, 'prev', this.blocks[idx - 1]?.id,
          'state', this.blocks[idx - 1]?.stateVec, 'pre', this.preHash);
      }
      this.#isoCacheSet(key, iso, baseKey);
    }
    // a grid pass holding the lock yields at its next block boundary
    this.rescueAdoptWaiting++;
    let waiting = true;
    const stopWaiting = () => {
      if (waiting) this.rescueAdoptWaiting--;
      waiting = false;
    };
    const lockAskedAt = performance.now();
    const timing = { lockMs: 0, walkMs: 0, walked: null, from: null, at: null };
    const outcome = await this.#locked(async () => {
      stopWaiting();
      timing.lockMs = Math.round(performance.now() - lockAskedAt);
      if (this.mode !== 'structured') return 'done';
      idx = this.blocks.findIndex((b) => b.id === bid);
      if (idx < 0) return 'done';
      block = this.blocks[idx];
      const lockedKey = this.#rescueCacheKey(block, idx);
      if (lockedKey !== key) {
        // same re-queue rationale as the pre-compile check above: inputs
        // moved without an edit — retry with the fresh key
        this.rescueQueue.set(bid, lockedKey);
        return 'done';
      }
      const before = block.galleyHash + '|' + block.stateVec;
      const beforeChunksRev = this.chunks.rev;
      const native = owesNative(block);
      if (!native && this.#adoptRescueInPlace(block, key)) {
        timing.inPlace = true;
        timing.adopted = 1;
        for (const l of block.galley?.labels ?? []) {
          if (l.v !== undefined) {
            this.labelTable.set(l.k, l.v);
            if (l.h != null) this.hrefTable.set(l.k, l.h);
          }
        }
        this.#asyncRepaginate();
        this.#queueMovedOffsets();
        return 'done';
      }
      // cache hit inside → the exact galley adopts in milliseconds; the
      // chain continues to convergence exactly like a foreground edit,
      // but YIELDS to an incoming edit and re-queues so the propagation
      // resumes afterwards. bgActive lets the edit KILL the in-flight
      // job instead of waiting out a deep-lineage spin (#update).
      this.bgActive = true;
      let n;
      const walkFrom = this.#nearestCheckpoint(idx);
      // Queued rescues further on whose result is already compiled (a
      // reopened document finds them on disk) ride this walk: it typesets
      // every block up to the last of them and each adopts its result as the
      // walk reaches it. One at a time, each paid its own replay from the
      // nearest checkpoint: reopening the 72-page book adopted 23 stored
      // results in 60 s, of which the same 253 blocks were replayed twice
      // (8.7 s each) and another 170-180 twice more.
      const riders = [];
      if (this.rescueQueue.size) {
        const at = new Map(this.blocks.map((item, index) => [item.id, index]));
        for (const [otherId, otherKey] of this.rescueQueue) {
          const index = at.get(otherId);
          if (!(index > idx) || this.#rescueCacheKey(this.blocks[index], index) !== otherKey) continue;
          if (this.#isoCacheGet(otherKey) === undefined) continue;
          riders.push({ id: otherId, key: otherKey, index });
        }
      }
      const walkTo = riders.reduce((last, rider) => Math.max(last, rider.index), idx);
      const walkStartedAt = performance.now();
      timing.from = walkFrom;
      timing.at = idx;
      timing.riders = riders.length;
      try {
        n = await this.#retypesetChain(
          walkFrom,
          walkTo,
          (index, changed) => {
            const successor = this.blocks[index];
            if (changed && successor.needsRender) this.#queueRender(successor.id);
          },
          // yield to a keystroke waiting for the lock and to a cold resume
          // that outranks this adoption, by the rule the pump waits on
          // (coldResumeAhead; the queue entry retries after them)
          () => this.bgAbort || this.editPending > 0 || coldResumeAhead(this, bid)
        );
      } catch (err) {
        if (this.bgAbort) return 'aborted';
        throw err;
      } finally {
        this.bgActive = false;
        timing.walkMs = Math.round(performance.now() - walkStartedAt);
        timing.walked = n ?? null;
      }
      // retypesetChain swallows a killed job into an early break — treat
      // any abort-flagged pass as pre-empted so the queue entry retries
      if (n < 0 || this.bgAbort) {
        // Past the block its result is in: the retry finds the exit it was
        // compiled for, adopts it in place and walks no further. The blocks
        // from here on still follow from the old exit (an equation typed in
        // two columns left every number after them one short).
        const reached = walkFrom + (n < 0 ? -n - 1 : n);
        if (reached > idx && reached < this.blocks.length) this.#queueChainWork('settle', reached, []);
        return 'aborted';
      }
      if (native) block.contextNativeOwed = null;
      const adopted = [block];
      for (const rider of riders) {
        const other = this.blocks[rider.index];
        // adopted by the walk: the block now carries the result its queue
        // entry asked for (a kept, stale copy means the walk met other inputs)
        if (other?.id !== rider.id || this.rescueQueue.get(rider.id) !== rider.key ||
            !other.galley || other.galley.tdomStale || this.#rescueCacheKey(other, rider.index) !== rider.key) continue;
        this.rescueQueue.delete(rider.id);
        adopted.push(other);
      }
      timing.adopted = adopted.length;
      for (const item of adopted) {
        for (const l of item.galley?.labels ?? []) {
          if (l.v !== undefined) {
            this.labelTable.set(l.k, l.v);
            if (l.h != null) this.hrefTable.set(l.k, l.h);
          }
        }
      }
      // Re-adopting identical geometry still registers a new chunk version.
      // Publishing only layout changes leaves the page requesting a retired
      // SVG/glyph version, so an atomic viewer waits for it indefinitely.
      if (before !== block.galleyHash + '|' + block.stateVec || this.chunks.rev !== beforeChunksRev || adopted.length > 1) {
        this.#asyncRepaginate();
      }
      this.#queueMovedOffsets();
      // The boot backlog is adopted in document order. Keep the boundary
      // just behind this block while more wait: the next adoption resumes
      // from here instead of replaying from the grid. With the grid a heavy
      // document affords (three checkpoints for a book on 16 GB) each of 77
      // adoptions replayed about a thousand blocks, half an hour in all.
      // (the walk verifies a block or two past the adopted one: the boundary
      // it stopped at is the newest checkpoint just behind them)
      let frontier = null;
      if (this.rescueQueue.size) {
        for (let k = walkTo + 4; k > walkTo; k--) if (this.checkpoints.has(k)) { frontier = k; break; }
      }
      this.rescueCursor = frontier;
      // the resume walk left checkpoints at the blocks it re-typeset — collapse
      // back to the grid so the boot rescue storm can't creep the live set
      this.#enforceCheckpointCap();
      return 'done';
    }).finally(stopWaiting);
    this.rescueLog.push({
      id: bid,
      cached: rescueCached,
      mode: rescueCached ? null : this.isoModeOf.get(bid) ?? null,
      compileMs: Math.round(rescueCompileMs),
      totalMs: Math.round(performance.now() - rescueStartedAt),
      outcome,
      at: Date.now(),
      queued: this.rescueQueue.size,
      // where the time of an adoption goes: waiting for the chain lock, then
      // the walk from the nearest checkpoint to the block and on to convergence
      ...timing,
    });
    if (this.rescueLog.length > 200) this.rescueLog.splice(0, this.rescueLog.length - 200);
    if (outcome === 'aborted') {
      // resume after the edit that pre-empted us (waiting OUTSIDE the lock
      // — the edit needs it); the queue entry revalidates on retry
      if (this.closed) return;
      this.rescueQueue.set(bid, key);
      while (!this.closed && this.bgAbort) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (this.closed) this.rescueQueue.delete(bid);
    }
  }

  /**
   * A rescue result that leaves the block's exit exactly as the chain already
   * has it (same state vector, same labels, same trailing glue) replaces the
   * block's galley where it stands: everything after the block was typeset
   * from that exit, so no checkpoint moves and nothing is replayed. A code
   * box that breaks at another height on its page is the usual case. Paid
   * through the walk, each such result replayed from the nearest checkpoint:
   * reopening the 389-page book spent 487 s of its 737 s in eight walks of
   * up to 3,383 blocks, most of them for boxes whose exit had not moved.
   */
  #adoptRescueInPlace(block, key) {
    const held = block.galley;
    const iso = this.#isoCacheGet(key);
    if (!iso || !held?.state || !block.stateVec) return false;
    if (held.tdomFrozen || held.tdomDeferred || held.tdomColdPreview || held.tdomPendingPaint) return false;
    if (this.coldDirty?.has(block.id) || this.poisoned.has(block.id)) return false;
    if (exitStateVec(iso, this.counters) !== block.stateVec) return false;
    const labelKey = (labels) => JSON.stringify((labels ?? []).map((l) => [l.k, l.v ?? null, l.h ?? null]));
    if (labelKey(iso.labels) !== labelKey(held.labels)) return false;
    let widthSp = 0;
    try { widthSp = JSON.parse(block.stateVec).at(-1) ?? 0; } catch { widthSp = 0; }
    if (JSON.stringify(trailingGlueSpec(iso, widthSp)) !== JSON.stringify(trailingGlueSpec(held, widthSp))) return false;
    const exit = block.stateVec;
    const exitDefs = block.defSig;
    this.#adoptGalley(block, isoGalley(iso));
    block.stateVec = exit;
    block.defSig = exitDefs;
    return true;
  }

  /**
   * Async page-context fixpoint: after an exact rescue lands (or a
   * foreground update repaginated with stale galleys), page offsets of
   * splitting environments may have moved — queue their re-rescues. The
   * same offset-independence shortcuts as the foreground pass apply.
   */
  #queueMovedOffsets() {
    queueMovedOffsetsHelper(this, {
      paginateNow: () => this.#paginateNow(),
      rescueCacheKey: (block, idx) => this.#rescueCacheKey(block, idx),
      pumpRescues: () => this.#pumpRescues(),
    });
  }

  /**
   * Merge deferred chain work (docs/10). 'settle' re-typesets forward until
   * the moving exit state converges (trusting the same verification the
   * foreground uses); 'rebuild' distrusts the suffix entirely (definition
   * edits, untracked-state leaks) and never converges early. rebuild
   * subsumes settle; merged requests keep every unfinished frontier.
   */
  #queueChainWork(kind, from, labels, queuedAt = Date.now(), through = from) {
    through = Math.max(from, through);
    let cur = this.pendingChain;
    // Grid materialization is the lowest priority: any other chain work
    // replaces it (the scheduler re-queues it once the queue drains).
    if (cur?.kind === 'grid') cur = null;
    if (kind === 'grid') {
      if (!cur) this.pendingChain = { kind: 'grid', from: 0, phase: 'blocks', labels: new Set(), budget: 16 };
      return;
    }
    if (cur) cur.queuedAt = Math.min(cur.queuedAt ?? queuedAt, queuedAt);
    if (kind === 'cold') {
      // The cold walk outranks deferred chain work: its resume update
      // re-queues whatever settle/rebuild was pending (carry).
      if (cur?.kind === 'cold') {
        cur.phase = 'blocks';
        for (const id of this.coldDirty) cur.coldIds.add(id);
        return;
      }
      this.pendingChain = {
        kind: 'cold',
        from,
        queuedAt: cur?.queuedAt ?? queuedAt,
        phase: 'blocks',
        labels: new Set(),
        coldIds: new Set(this.coldDirty),
        carry: cur ? { kind: cur.kind, from: cur.from, through: cur.through ?? cur.from, labels: new Set(cur.labels), queuedAt: cur.queuedAt } : null,
      };
      return;
    }
    if (!cur) {
      this.pendingChain = { kind, from, through, phase: 'blocks', labels: new Set(labels), queuedAt };
      return;
    }
    if (cur.kind === 'cold') {
      const carry = cur.carry;
      cur.carry = carry
        ? {
            kind: carry.kind === 'rebuild' || kind === 'rebuild' ? 'rebuild' : 'settle',
            from: Math.min(carry.from, from),
            through: Math.max(carry.from, carry.through ?? carry.from, through),
            labels: new Set([...carry.labels, ...(labels ?? [])]),
            queuedAt: Math.min(carry.queuedAt ?? queuedAt, queuedAt),
          }
        : { kind, from, through, labels: new Set(labels), queuedAt };
      return;
    }
    cur.kind = cur.kind === 'rebuild' || kind === 'rebuild' ? 'rebuild' : 'settle';
    delete cur.plainBlockId;
    delete cur.tocOnly; // (it carries other work now)
    // A clean island before another pending frontier cannot prove that
    // later propagation finished. Keep both ends when merging requests.
    cur.through = Math.max(cur.from, cur.through ?? cur.from, through);
    cur.from = Math.min(cur.from, from);
    cur.phase = 'blocks';
    for (const k of labels ?? []) cur.labels.add(k);
  }

  /** The furniture witness replay owed for root `ck` and watch `version`
   * (chain-pass.js runWitnessPass): its own owner and frontier, never body
   * work in pendingChain. A replay owed for another root or watch is
   * superseded by it. */
  #queueFurnitureWitness(ck, version, { eager = false } = {}) {
    const owed = this.hfWitness;
    if (owed && !owed.settled && owed.ck === ck && owed.version === version) {
      owed.eager ||= eager;
      return owed;
    }
    if (owed) this.#settleWitness(owed, 'superseded');
    // (`eager`: owed for the first header map of the root, background-scheduler.js witnessNow)
    const witness = { ck, version, from: 0, failures: 0, queuedAt: Date.now(), retryAt: null, settled: null, eager };
    witness.done = new Promise((resolve) => { witness.resolve = resolve; });
    this.hfWitness = witness;
    return witness;
  }

  /** No header map of the current root has landed: no head or foot of its
   * runs is shown yet. Or the layout has been noted under a reading (F8) the
   * map was not made with and is no longer the map's: the leading sheets of
   * the templates just proved show no runs until the map of that layout
   * lands, and an earlier paper is read while the typing goes on
   * (canonical-arrival.js readEarlierPaper). */
  #firstFurnitureMap() {
    if (!this.hfIdentity || this.hfIdentity.root !== rootKey(this)) return true;
    const noted = this.currentSpecs;
    return !!noted && (noted.print ?? null) !== (this.hfMapPrint ?? null) && !mapCurrent(this, noted);
  }

  #witnessCurrent(witness) {
    return !!witness && this.hfWitness === witness && !witness.settled && !this.closed && !this.opening &&
      this.mode === 'structured' && this.checkpoints.get(0) === witness.ck && this.hfWatchVersion === witness.version;
  }

  /** The replay that is owed and may run now (background-scheduler.js). */
  #witnessOwed() {
    const witness = this.hfWitness;
    if (!witness || witness.settled) return null;
    if (!this.#witnessCurrent(witness)) {
      this.#settleWitness(witness, 'superseded');
      return null;
    }
    return witness.retryAt === null ? witness : null;
  }

  /** The end of a replay: 'done', 'failed' (its retries spent), 'superseded'
   * (another root or watch, a new document, close). The header job waiting
   * for it goes on; slots on pages the replay did not reach stay unattested
   * (their galleys carry no state of this watch: page-metadata.js pageSpecs). */
  #settleWitness(witness, outcome) {
    if (witness.settled) return;
    witness.settled = outcome;
    clearTimeout(witness.retryTimer);
    if (this.hfWitness === witness) this.hfWitness = null;
    witness.resolve?.(outcome);
  }

  async #runWitness(bodyDue = () => false) {
    const witness = this.#witnessOwed();
    if (!witness) return null;
    const outcome = await runWitnessPass(this, witness, {
      bodyDue,
      nearestCheckpoint: (idx) => this.#nearestCheckpoint(idx),
      typesetBlock: (idx, replayToken) => this.#typesetBlock(idx, replayToken),
      adoptGalley: (block, galley) => this.#adoptGalley(block, galley),
      queueRender: (blockId, options) => this.#queueRender(blockId, options),
      asyncRepaginate: () => this.#asyncRepaginate(),
      enforceCheckpointCap: () => this.#enforceCheckpointCap(),
      queueChainWork: (kind, from, labels) => this.#queueChainWork(kind, from, labels),
      current: () => this.#witnessCurrent(witness),
    });
    if (outcome === 'done') this.#settleWitness(witness, 'done');
    else if (outcome === 'stale') this.#settleWitness(witness, 'superseded');
    else if (outcome === 'failed') {
      // A failed typeset is not a pre-empted one: nothing else would run the
      // replay again before the next edit (B2). Try it again a bounded number
      // of times, then settle it.
      witness.failures++;
      this.diagnostics.push(`furniture witness replay failed at block ${witness.from} (${witness.lastError})` +
        (witness.failures > WITNESS_RETRIES ? ' — settled without it' : ' — retrying'));
      if (witness.failures > WITNESS_RETRIES) this.#settleWitness(witness, 'failed');
      else {
        witness.retryAt = Date.now() + WITNESS_RETRY_MS;
        witness.retryTimer = setTimeout(() => {
          witness.retryAt = null;
          if (this.#witnessCurrent(witness)) this.#scheduleBackground(0, []);
        }, WITNESS_RETRY_MS);
        witness.retryTimer.unref?.();
      }
    }
    return outcome;
  }

  /**
   * The cold walk reached the input boundary of the first block a budgeted
   * keystroke left un-typeset: run the update for the current source again,
   * off the hot path. It publishes a display revision for the same source
   * revision (no new canonical or shipping generation) through
   * onDeferredUpdate; null when a keystroke got there first.
   */
  async #coldResume(work) {
    if (this.closed) return;
    if (this.coldTrace) this.coldTrace.resumeAt = performance.now();
    const report = await this.#update({
      editLabel: 'cold-resume',
      coldResume: true,
      coldIds: work.coldIds ?? null,
      chainCarry: work.carry ?? null,
    });
    this.coldWalk = null;
    this.coldTrace = null;
    if (report && !this.closed) this.onDeferredUpdate?.(report);
  }

  /**
   * Keep-set boundaries without a resident continuation, in document order
   * (docs/03). Root and the end of the document never count.
   */
  gridMissing() {
    if (this.closed || this.tateExact || !this.blocks.length) return [];
    return gridMissingBoundaries(this.blocks, this.#checkpointKeepSet(), this.checkpoints, this.maxCheckpoints);
  }

  /**
   * Queue the grid materialization pass behind any pending chain work and
   * wake the scheduler. The host calls this after a Build; tests and the
   * scheduler use it directly. Resolves when the background task settles.
   */
  maintainGrid() {
    if (this.closed || !this.gridMissing().length) return Promise.resolve(false);
    this.#queueChainWork('grid', 0, []);
    this.#kickPendingChain();
    return this.bgTask.then(() => true, () => false);
  }

  /** Ask for the fonts of the chapter in front ahead of the next one now, if
   * it has settled, with `freeBytes` of memory free (font-home.js; the tests
   * wait neither for the timer nor for the system to say how much is). */
  fontHomeNow(freeBytes = this.fontHomeFree?.()) {
    return askFontHome(this, freeBytes);
  }

  #scheduleBackground(fromIdx, dirtyBlocks, options) {
    // (once the chapter in front has settled: the fonts it loaded, ahead of the next one)
    fontHomeLater(this);
    scheduleBackgroundHelper(this, dirtyBlocks, {
      locked: (fn) => this.#locked(fn),
      runChainPass: () => this.#runChainPass(),
      chunkTargets: (block) => this.#chunkTargets(block),
      queueRender: (id, renderOptions) => this.#queueRender(id, renderOptions),
      enforceCheckpointCap: () => this.#enforceCheckpointCap(),
      coldResume: (work) => this.#coldResume(work),
      gridWanted: () =>
        process.env.TDOM_GRID_FILL !== '0' && !this.closed && !this.gridFill.stalled &&
        this.gridMissing().length > 0,
      witnessOwed: () => this.#witnessOwed(),
      runWitness: (bodyDue) => this.#runWitness(bodyDue),
      queueOwedToc: () => {
        const consumer = this.blocks.findIndex((block) => block.consumesToc);
        if (consumer < 0) this.tocOwed = false;
        else {
          this.#queueChainWork('settle', consumer, []);
          // (only the table of contents: a keystroke hands it back, #update)
          if (this.pendingChain && !this.pendingChain.carry) this.pendingChain.tocOnly = true;
        }
      },
      queueGrid: () => {
        if (process.env.TDOM_GRID_FILL === '0') return false;
        if (this.shipBooting || this.warming || this.updating || this.pendingChain) return false;
        if (this.gridFill.stalled || !this.gridMissing().length) return false;
        this.#queueChainWork('grid', 0, []);
        return true;
      },
    }, options);
  }

  async #runChainPass() {
    return runChainPassHelper(this, {
      nearestCheckpoint: (idx) => this.#nearestCheckpoint(idx),
      typesetBlock: (idx, replayToken) => this.#typesetBlock(idx, replayToken),
      adoptGalley: (block, galley) => this.#adoptGalley(block, galley),
      queueRender: (blockId, options) => this.#queueRender(blockId, options),
      asyncRepaginate: () => this.#asyncRepaginate(),
      chainAfterPass: (work) => this.#chainAfterPass(work),
      enforceCheckpointCap: () => this.#enforceCheckpointCap(),
      retypesetChain: (from, target, onBlock, shouldAbort) =>
        this.#retypesetChain(from, target, onBlock, shouldAbort),
      pinBoundary: (idx) => {
        if (!this.checkpoints.has(idx)) return;
        this.editHold = [...new Set([idx, ...this.editHold])].slice(0, 8);
      },
      gridMissing: () => this.gridMissing(),
    });
  }

  async #chainAfterPass(work) {
    return chainAfterPassHelper(this, work, {
      nearestCheckpoint: (idx) => this.#nearestCheckpoint(idx),
      retypesetChain: (from, target, onBlock, shouldAbort) =>
        this.#retypesetChain(from, target, onBlock, shouldAbort),
      paginateNow: () => this.#paginateNow(),
      computeToc: (pages) => this.#computeToc(pages),
      queueMovedOffsets: () => this.#queueMovedOffsets(),
      asyncRepaginate: () => this.#asyncRepaginate(),
    });
  }

  /**
   * Chunk pages the RENDER protocol ships for one block: page 1 = the
   * galley (needed when ANY line requires exact pixels), 2..1+F = float
   * boxes in order, 2+F..1+F+N = footnote insert bodies in order — the
   * same page map the daemon's tdom_ship/tdom_ship_floats produce.
   * Rescued blocks carry their own print-identical chunks and never
   * appear here (needsRender is false).
   */
  #chunkTargets(block) {
    return chunkTargets(block);
  }

  #queueRender(blockId, options) {
    queueRenderHelper(this, blockId, {
      awaitRender: (key, timeout) => this.#await(key, timeout),
      renderIsolated: (block, idx) => this.#renderIsolated(block, idx),
      // a held render (#103) can land while an update holds the chain:
      // publish after it instead of paginating beside it
      asyncRepaginate: () => {
        if (!this.updating) return this.#asyncRepaginate();
        if (this.editPending > 0) return undefined; // the waiting keystroke paginates with it
        void this.#locked(async () => this.#asyncRepaginate())
          .catch((err) => this.diagnostics.push(`render repagination: ${err?.message ?? err}`));
        return undefined;
      },
      holdable: (block) => this.#holdableRender(block),
      chunkTargets: (block) => this.#chunkTargets(block),
      releaseRenderHold: (idx) => this.#releaseRenderHold(idx),
    }, options);
  }

  /**
   * Exact render via a standalone lualatex run — used when the resident
   * tree cannot ship pages (hyperref opened the PDF at boot). Slower
   * (full preamble per render) but pixel-exact all the same.
   */
  async #renderIsolated(block, idx) {
    return queueIsolatedRender(this, block, idx, (b, i) =>
      renderIsolatedBlock(this, {
        block: b,
        idx: i,
        chunkTargets: (targetBlock) => this.#chunkTargets(targetBlock),
        asyncRepaginate: () => this.#asyncRepaginate(),
      })
    );
  }

  // The source snapshot keeps an entry per block for as long as the block's
  // galley, fidelity and place are what they were (inspector.js). A walk that
  // typesets blocks again without changing them (after opening, after a
  // keystroke) hands each a new galley and fidelity object: the first
  // snapshot after it reads every such block again (1.7 µs each: 4.5 ms on a
  // 191-page file), and that snapshot was the first keystroke's, taken
  // before the engine even started on it. Read here instead, once no galley
  // has been adopted for a moment and no update runs.
  #warmSnapshotSoon() {
    clearTimeout(this.warmSnapshotTimer);
    this.warmSnapshotTimer = setTimeout(() => {
      this.warmSnapshotTimer = null;
      if (this.closed || this.mode !== 'structured') return;
      if (this.updating) return this.#warmSnapshotSoon();
      try { this.getDOM(); } catch { /* the keystroke's own snapshot reports whatever is wrong */ }
    }, WARM_SNAPSHOT_QUIET_MS);
    this.warmSnapshotTimer.unref?.();
  }

  // The display lists an update left owed (page-patches.js EAGER_PAGES):
  // built a few pages at a time, nearest the last edit first, and sent
  // through the async channel like any repaint. A keystroke goes first:
  // while an update runs, the next slice waits.
  #pumpOwedPages() {
    if (this.owedPagesTimer) return;
    this.owedPaging = true;
    // (not before the typing has paused: OWED_QUIET_MS)
    const quietIn = () => Math.max(0, OWED_QUIET_MS - (Date.now() - (this.lastEditAt ?? 0)));
    this.owedPagesTimer = setTimeout(() => {
      this.owedPagesTimer = null;
      if (this.closed || this.mode !== 'structured') {
        this.owedPaging = false;
        wakeFurnitureUpdates(this);
        return;
      }
      if (this.updating || quietIn() > 0) return this.#pumpOwedPages();
      const { patches, later } = buildPagePatches(this.pages, this.pages, (page) => this.furnitureSig(page.number, page),
        (page, bodyContext) => this.#displayList(page, bodyContext), { limit: OWED_SLICE_PAGES, focus: this.owedFocus ?? null,
          bodyChanged: (page, stamp) => displayListBodyChanged(page, this.currentSpecs?.specs[page.number - 1], stamp,
            () => this.contentsWanted(this.pages)),
          owedToo: true, bodyContext: `${this.closureDeferred?.residentSrcRev ?? this.srcRev}/${this.pages.length}` });
      if (patches.length && this.onAsyncPatches) {
        this.rev++;
        this.onAsyncPatches({ rev: this.rev, pageCount: this.pages.length, srcRev: this.srcRev, fonts: this.getFontManifest(), patches });
      }
      this.owedPaging = later > 0;
      if (later > 0) this.#pumpOwedPages();
      else wakeFurnitureUpdates(this);
    }, Math.max(this.updating ? OWED_BUSY_WAIT_MS : 0, quietIn()));
    this.owedPagesTimer.unref?.();
  }

  #asyncRepaginate() {
    if (this.tateExact) return;
    return asyncRepaginateHelper(this, {
      noteSpecs: (pages, sameLayout) => this.#noteSpecs(pages, sameLayout),
      noteFurnitureInputs: (pages) => this.#noteFurnitureInputs(pages),
      scheduleHeaders: () => this.#scheduleHeaders(),
      pumpOwedPages: () => this.#pumpOwedPages(),
      paginateNow: () => this.#paginateNow(),
      displayList: (page, bodyContext, pages) => this.#displayList(page, bodyContext, pages),
      computeToc: (pages) => this.#computeToc(pages),
      queueChainWork: (kind, from, labels) => this.#queueChainWork(kind, from, labels),
      scheduleBackground: (fromIdx, dirtyBlocks) => this.#scheduleBackground(fromIdx, dirtyBlocks),
    });
  }

  // --------------------------------------------------------------- units

  #paginateNow() {
    const { pages: built, pageRun } = paginateNow({
      blocks: this.blocks,
      geometry: this.geometry,
      chunks: this.chunks,
      fidelityEpoch: this.fidelityEpoch,
      pageRun: this._pageRun,
    });
    this._pageRun = pageRun;
    const pages = closedPages(this, built);
    // the pages that may carry paint a block adds at shipout wait for their
    // exact paper (ship-paint.js)
    if (this.shipPaintUsed || this.shipPaintStray || this.shipPaintMarked) {
      const placed = placeShipPaint(pages, this.blocks, this);
      this.#settleShipPaintStray(pages, placed);
      this.shipPaintMarked = markShipPaint(pages, placed, this.blocks, this, !!this.shipPaintStray);
    }
    if (this.canonical) this.canonical.shipPaintWatch = !!this.shipPaintMarked || !!this.shipPaintUsed;
    return pages;
  }

  #rebuildUnits() {
    rebuildUnits(this.blocks, this.chunks, this.fidelityEpoch);
  }

  // ----------------------------------------------------- toc / includes

  /**
   * Regenerate the contents files (toc / lof / lot) from the toclines the
   * daemon captured off \addcontentsline — the entries are TeX's own,
   * already expanded with the class's real numbering; the orchestrator
   * substitutes only the page number, which it owns (it builds the pages).
   */
  #computeToc(pages) {
    return computeToc(pages, this.blocks, this.initialStyle);
  }

  // ------------------------------------------------- page-style layer
  //
  // Headers, footers and folios are TeX-typeset, never invented: the daemon
  // captures \pagestyle/\thispagestyle/\pagenumbering/\markboth/\markright
  // as block-anchored events; after pagination the orchestrator reconstructs
  // each page's exact state (folio value + format, style, marks) and a
  // header job typesets the real \@oddhead/\@oddfoot boxes for every page.

  #hfJobBody(specs, options) {
    return hfJobBody(specs, options);
  }

  #deferHeaders({ afterOpening = false } = {}) {
    if (this.opening || this.hfScheduleQueued) return;
    const task = this.hfScheduleQueued = {};
    setImmediate(async () => {
      const wanted = () => this.hfScheduleQueued === task && !this.opening && this.mode === 'structured';
      const current = afterOpening
        ? await this.#waitForFurnitureIdle(wanted, { between: true })
        : await betweenUpdates(this, wanted);
      if (this.hfScheduleQueued !== task) return;
      this.hfScheduleQueued = null;
      if (!current) return;
      if (afterOpening) {
        recordFurniturePreamble(this, this.lastPreamble ?? '');
        for (const block of this.blocks) {
          if (this.chunks.get(block.id)?.farInk) notePageArtLanding(this, block.id);
        }
      }
      this.#scheduleHeaders();
    });
  }

  #scheduleHeaders() {
    if (this.opening || this.closed || this.mode !== 'structured') return;
    const helpers = this.#canonicalFurnitureHelpers();
    const failed = (err) => this.diagnostics.push('canonical furniture crop failed: ' + (err?.message ?? err));
    // (the page set changed: the bands of pages gone are let go; an undo back
    // to a bound generation's source has them cut again, and a page count
    // that grew back lets its generation go on: canonical-arrival.js)
    // (a generation that landed before the layout of its source settled is
    // bound once that layout agrees with it, and cut: rule 2)
    const noteSpecs = (pages) => this.#noteSpecs(pages);
    const binding = { noteSpecs, ...helpers, asyncRepaginate: () => {
      this.furnitureChoices = null;
      this.#asyncRepaginate();
    } };
    readEarlierPaper(this, binding.asyncRepaginate);
    void keepEarlierPaper(this, binding)?.catch(failed);
    if (!this.updating && !this.#bodyBusy() && !this.canonical.running) {
      const noted = noteSpecs(this.pages);
      pruneFurniture(this);
      recutCanonicalFurniture(this, helpers).catch(failed);
      // Correspondence needs the header map to recognize drawing pages.
      // The first map lands after witness replay, so bind that layout once.
      if (mapCurrent(this, noted) && bindSettledFurniture(this, binding)) {
        queueCanonicalFurniture(this, this.canonical.info(), helpers).catch(failed);
      }
      if (this.hfCanon && !this.hfCanonRunning && this.hfWakeCount !== this.pages.length) {
        this.hfWakeCount = this.pages.length;
        setImmediate(() => pumpCanonicalFurniture(this, helpers).catch(failed));
      }
      this.#queueFurnitureRender();
    }
    scheduleHeadersHelper(this, {
      noteSpecs,
      waitForIdle: (wanted) => this.#waitForFurnitureIdle(wanted, { between: true }),
      // (no map of this root yet: nothing shows its heads and feet, and the
      // job does not wait for the typing's quiet, header-scheduler.js)
      firstMap: () => this.#firstFurnitureMap(),
      prepare: async () => {
        const ck = this.checkpoints.get(0);
        let refresh = false;
        if (ck && this.hfDiscoveredRoot !== ck && usesCustomFurniture(this)) {
          const wanted = () => !this.opening && this.checkpoints.get(0) === ck;
          const discovered = await withReplaceablePreviewJob(this, 'header-discovery', async () => {
            if (!(await this.#waitForFurnitureIdle(wanted, { between: true }))) return;
            return discoverFurnitureReads(this, {
              hfJobBody,
              awaitGalley: (key, timeout) => this.#await(key, timeout),
            });
          });
          if (this.closed || !wanted()) return;
          this.hfDiscoveredRoot = ck;
          refresh = discovered && !this.hfLiteralRoot;
        }
        if (refresh || (ck && this.hfFolioRoot !== ck && (this.geometry?.twoside ||
            this.blocks.some((block) => /\\(?:setcounter|addtocounter)\s*\{page\}/.test(block.text))))) {
          const replayed = await this.#replayFurnitureWitness(ck);
          if (replayed !== 'superseded' && this.checkpoints.get(0) === ck) this.hfFolioRoot = ck;
        }
      },
      hfJobBody: (specs, options) => this.#hfJobBody(specs, options),
      awaitGalley: (key, timeout) => this.#await(key, timeout),
      registerFont: (key, meta) => this.#registerFont(key, meta),
      asyncRepaginate: () => this.#asyncRepaginate(),
      refreshWatch: () => {
        const version = this.hfWatchVersion;
        void this.#replayFurnitureWitness(this.checkpoints.get(0), version)
          .catch((err) => this.diagnostics.push(err.message));
      },
      // (a header map that lands: the bands' fingerprints and the decisions of
      // rule 3; and the latest generation's bands are cut for the pages that
      // draw, as v0.1.32 did)
      landed: (noted, made) => {
        // (the reading its layout was noted under: #firstFurnitureMap)
        this.hfMapPrint = noted.print ?? null;
        furnitureLanded(this, noted, made);
        bindSettledFurniture(this, binding);
        readEarlierPaper(this, binding.asyncRepaginate);
        void keepEarlierPaper(this, binding)?.catch(failed);
        queueCanonicalFurniture(this, this.canonical.info(), helpers).catch(failed);
        // (a page whose drawn head or foot shows no band: the current
        // source's furniture, rendered: furniture-render.js)
        this.#queueFurnitureRender();
      },
    });
  }

  /** Replay the established body for root `ck` and watch `version` and wait
   * until the replay is settled: 'done', 'failed' or 'superseded'. */
  async #replayFurnitureWitness(ck, version = this.hfWatchVersion) {
    const wanted = () => !this.closed && !this.opening && this.checkpoints.get(0) === ck &&
      this.hfWatchVersion === version && this.mode === 'structured';
    if (!ck || !(await this.#waitForFurnitureIdle(wanted, { between: true })) || !wanted()) return 'superseded';
    const witness = this.#queueFurnitureWitness(ck, version, { eager: this.#firstFurnitureMap() });
    if (!this.bgActive) this.#scheduleBackground(0, []);
    while (!witness.settled) {
      // (a replay whose root or watch went is settled by whoever sees it first)
      await Promise.race([witness.done, new Promise((resolve) => setTimeout(resolve, 250).unref?.())]);
      if (!witness.settled && !this.#witnessCurrent(witness)) this.#settleWitness(witness, 'superseded');
    }
    return witness.settled;
  }

  #expandIncludes(segs, depth, options = {}) {
    const source = this.store.get(this.file) ?? '';
    if (depth === 0) this.shippingIncludeTrace = [];
    return expandIncludes(segs, depth, {
      source,
      file: this.file,
      sourceDir: this.sourceDir,
      structuralEvents: options.structuralEvents,
      literalEnvs: options.literalEnvs,
      docDir: this.docDir,
      overlayDir: this.overlayDir,
      workDir: this.workDir,
      includes: this.includes,
      resources: this.resourceReads,
      includeTrace: this.shippingIncludeTrace,
      diagnostics: this.diagnostics,
      includeOnly: includeOnlyFromSource(source),
      watchInclude: (full) => this.#watchInclude(full),
    });
  }

  #watchInclude(full) {
    // Overlay writes are explicit API mutations. Watching our own temp files
    // would enqueue a second refresh for every keystroke in a child buffer.
    if (this.overlayDir && isPathInside(this.overlayDir, full)) return;
    if (path.resolve(full) === path.join(this.workDir, 'driver.bbl')) return;
    watchInclude(full, this.watchers, (changed) => {
      // Touches, sync clients and indexers raise events without changing a
      // byte. Refreshing anyway advances srcRev and restarts canonical: on
      // the 316-page book 33 such events after /open held the first
      // canonical back for 305 s.
      if (inputReadCurrent(this.includes, this.resourceReads, changed)) {
        this.unchangedInputEvents++;
        return;
      }
      this.onExternalChange?.(changed);
    });
  }

  async refresh(inputChanges = {}, childEdit = null) {
    const changed = Array.isArray(inputChanges)
      ? inputChanges
      : Array.isArray(inputChanges.changed) ? inputChanges.changed : [];
    const removed = Array.isArray(inputChanges?.removed) ? inputChanges.removed : [];
    const projectInputChanges = {
      changed: [...changed],
      removed: [...removed],
      unknown: inputChanges?.unknown === true || (!changed.length && !removed.length),
    };
    announceIncludeReads(this.includes, [...changed, ...removed]);
    announceResourceReads(this.resourceReads, [...changed, ...removed]);
    this.canonical.invalidateInputs(projectInputChanges);
    const editContext = childEdit && Object.freeze({ ...childEdit, baseSrcRev: this.srcRev });
    return this.#update({ editLabel: 'external-include', editContext, projectInputChanges });
  }

  /** Re-read what only the resident job reads (driver.ind): the source and
   * the project's files are unchanged, so canonical is left alone — telling
   * it otherwise made it compile again, deliver the same index and ask for
   * this refresh once more. */
  async refreshResidentInputs() {
    return this.#update({
      editLabel: 'resident-input',
      projectInputChanges: { changed: [], removed: [], unknown: false },
    });
  }

  invalidateProjectInputs(paths = []) {
    const changed = new Set(paths.map((file) => path.resolve(file)));
    for (const [identity, cached] of this.includes) {
      if (changed.has(path.resolve(identity)) || (cached?.readPath && changed.has(path.resolve(cached.readPath)))) {
        this.includes.delete(identity);
      }
    }
    for (const file of changed) this.resourceReads.delete(file);
    this.canonical.invalidateInputs({ changed: [...changed] });
  }

  /** What the contents files should hold for `pages` (their hash): what a
   * page that prints one of them shows (display-list.js bodyPageState). */
  contentsWanted(pages) {
    let hash = this.#contentsWanted.get(pages);
    if (hash === undefined) {
      hash = this.#computeToc(pages).hash;
      this.#contentsWanted.set(pages, hash);
    }
    return hash;
  }

  #displayList(page, bodyContext, pages = this.pages) {
    const blocks = this.blocksById;
    const noted = this.currentSpecs;
    const { choice, sig } = this.#validatedFurniture(page.number, page);
    // (the slots this list does not describe: web/app.js furnitureHolds)
    const unknown = (which) => this.opening || !choice[which] || choice[which].kept || choice[which].entry?.[`${which}g`] ? which : '';
    return buildDisplayList(page, {
      geometry: this.geometry,
      chunks: this.chunks,
      opening: !!this.opening,
      furniture: choice,
      hfSig: sig,
      hfSince: this.#furnitureSince(page.number),
      hfUnknown: unknown('h') + unknown('f'),
      fonts: this.fonts,
      twinMetrics: this.twinMetrics,
      // (the body's identity, display-list.js bodySignature)
      galleyOf: (id) => blocks.get(id)?.galleyHash,
      readsPageState: (id) => blockReadsPageState(blocks.get(id), this.lastPreamble ?? ''),
      pageSpec: noted?.pages[page.number - 1] === page ? noted.specs[page.number - 1] : null,
      bodyContext,
      contents: () => this.contentsWanted(pages),
    });
  }
}
