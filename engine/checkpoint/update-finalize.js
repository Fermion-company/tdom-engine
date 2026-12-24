import { performance } from 'node:perf_hooks';
import { reconcile } from './pagebuilder.js';
import { holdLocus, editPageRenderIds, focusRescueIds, pagesDrawing } from './update-helpers.js';
import { buildPagePatches, EAGER_PAGES } from './page-patches.js';
import { buildUpdateResponse } from './update-response.js';
import { physicalReplayReady, residentPaintable } from './ship-pacing.js';
import { instrumentEditRegions } from '../edit-regions.js';
import { furniturePageKey } from './page-metadata.js';
import { displayListBodyChanged } from './display-list.js';
import { anyUnset } from './reader-first.js';

export function finalizeUpdate(engine, {
  text,
  editLabel,
  dirtySource,
  removedBlocks = [],
  typesetResult,
  rebooted,
  diagnostics,
  projectInputChanges = null,
  residentEditCandidate = false,
  advanceSrcRev = true,
  editedBlock = null,
  timer,
  callbacks,
}) {
  const {
    paginateNow, displayList, scheduleHeaders, deferHeaders = scheduleHeaders,
    enforceCheckpointCap, scheduleBackground, noteSpecs = () => {}, noteFurnitureInputs = () => {},
    shipUpdate, deferShipUpdate = shipUpdate, fidelitySummary, pumpOwedPages = () => {},
  } = callbacks;
  const { dirtyBlocks, depDirty, changedLabels, typesetCount, forkMs, fgStop, verdict, cold = null } = typesetResult;
  // pin the edit locus so the next keystroke is fork-once, typeset-once
  engine.editHold = holdLocus(engine, { idx: fgStop, dirtySource, rebooted });

  // ---- pages, display lists, patches ---------------------------------
  const pagesRaw = paginateNow();
  const prevPageCount = engine.pages.length;
  const { pages, reused, rebuilt, furnitureUnchanged } = reconcile(pagesRaw, engine.pages,
    engine.opening ? undefined : (a, b) => furniturePageKey(a) === furniturePageKey(b));
  const noted = noteSpecs(pages, furnitureUnchanged && dirtySource.size <= 1 && !removedBlocks.length && !cold?.pending?.length);
  // Band provenance is checked when its list is built. The source store
  // already holds the edited text, so the old revision cannot attest it.
  if (advanceSrcRev) engine.srcRev++;
  // (since which revision each page's head and foot inputs are what they are
  // now: its display list carries it, engine-v3.js #noteFurnitureInputs)
  noteFurnitureInputs(pages);
  // (the pages the edit is on and those nearest to them now, the others a
  // few at a time afterwards: page-patches.js EAGER_PAGES. A boot delivers
  // every page.)
  const editPages = rebooted ? null : pagesDrawing(pages, dirtySource);
  const { patches, dirtyPages, later } = buildPagePatches(pages, engine.pages, (page) => engine.furnitureSig(page.number, page),
    (page, bodyContext) => displayList(page, bodyContext, pages),
    { limit: rebooted ? Infinity : EAGER_PAGES, edited: editPages?.size ? (page) => editPages.has(page) : null,
      bodyContext: `${engine.srcRev}/${pages.length}`,
      bodyChanged: (page, stamp) => displayListBodyChanged(page, noted?.specs?.[page.number - 1], stamp,
        () => engine.contentsWanted(pages)) });
  // (where the owed pages are counted from: the edit's own page, not a page
  // before it that was built again for another reason)
  if (dirtyPages.length) {
    const own = editPages?.size ? pages.find((page) => editPages.has(page) && dirtyPages.includes(page.number)) : null;
    engine.owedFocus = own?.number ?? dirtyPages[0];
  }
  if (!advanceSrcRev) {
    // A cold resume owes the keystroke its page: when another walk already
    // typeset the block and published the page through the async channel,
    // the identity diff is empty, but the anchor plan reads the block's
    // lines from this report's patches. Re-send those pages as they are.
    const patched = new Set(patches.filter((patch) => patch.type === 'replace-page').map((patch) => patch.page));
    for (const page of pages) {
      if (patched.has(page.number)) continue;
      if (!page.dl?.commands?.some((command) => dirtySource.has(command.src))) continue;
      patches.push({ type: 'replace-page', page: page.number, displayList: page.dl });
      dirtyPages.push(page.number);
    }
  }
  engine.pages = pages;
  engine.layoutUnfinished = anyUnset(engine);
  if (later) pumpOwedPages();
  // the edited pages' own rescues go first (engine #pumpRescues)
  if (!rebooted && dirtySource.size) engine.rescueFocus = focusRescueIds(pages, dirtySource, engine.rescueQueue);
  // A furniture witness can change while the body pages retain their identity.
  const changedFurniture = noted && noted.sig !== engine.hfSig && noted.sig !== engine.hfFailedSig;
  if (rebuilt > 0 || pages.length !== prevPageCount || !engine.hfSig || changedFurniture) {
    if (rebooted || editLabel === 'open') scheduleHeaders();
    else deferHeaders();
  }
  timer.lap('paginate');

  // ---- async work: rebuild remaining checkpoint chain + gfx renders --
  // the boot/edit walk left a checkpoint at every block it typeset —
  // collapse to the grid before scheduling background work (a full boot
  // walk of a large document is the worst offender)
  enforceCheckpointCap();

  engine.rev++;
  if (advanceSrcRev) {
    // Bind shipping and the foreground exact-render cohort to the same source
    // revision. Cold work keeps the shipping priority window; edited blocks
    // and their changed neighbors may supply an earlier complete preview.
    // A keystroke the viewer paints from these resident patches only needs
    // the replay to upgrade its pages later: hold it until typing pauses
    // (tex64-internal #72, ship-pacing.js).
    // A key whose replay started with it (engine.shipEarly) is bound to
    // this revision now, held or not. Whether the viewer could paint this
    // one says how the next key in the same block is expected to be seen
    // (ship-pacing.js keySeenThroughChain).
    const paintable = residentPaintable(engine, pages, patches, projectInputChanges);
    engine.shipUnpaintedBlock = paintable ? null : editedBlock;
    if (paintable && !engine.shipEarly) {
      deferShipUpdate(text, projectInputChanges);
    } else {
      shipUpdate(text, projectInputChanges);
    }
    // converge to exact: the canonical compile of THIS source is scheduled
    // off the hot path; when it lands the client swaps every clean page to
    // LuaLaTeX's own pixels
    engine.canonical.schedule(text, engine.srcRev);
  }
  // A cold resume publishes the typeset of a source revision that already
  // has its shipping generation and canonical compile scheduled.
  scheduleBackground(fgStop, dirtyBlocks, {
    interactive: !rebooted,
    pageRenderIds: rebooted || physicalReplayReady(engine) ? [] : editPageRenderIds(engine.blocks, engine.pages, dirtySource),
  });
  timer.lap('schedule');
  return buildUpdateResponse({
    rev: engine.rev,
    srcRev: engine.srcRev,
    editLabel,
    backendName: engine.backendName,
    mode: engine.mode,
    modeReasons: engine.modeReasons,
    previewPolicy: engine.previewPolicy,
    previewReasons: engine.previewReasons,
    canonical: engine.canonical.info(),
    dirtySource,
    removedBlocks,
    dirtyBlocks,
    depDirty,
    dirtyPages,
    patches,
    timerStats: timer.done(),
    blocks: engine.blocks,
    typesetCount,
    forkMs,
    rebooted,
    checkpoints: engine.checkpoints,
    verdict,
    cold,
    coldWalk: editLabel === 'cold-resume' ? coldWalkReport(engine) : null,
    pendingChain: engine.pendingChain,
    reused,
    rebuilt,
    pages,
    changedLabels,
    verifyState: engine.verifyState,
    fidelity: fidelitySummary(),
    fonts: engine.getFontManifest(),
    diagnostics,
    engineDiagnostics: engine.diagnostics,
    residentEditCandidate,
    layoutUnfinished: engine.layoutUnfinished,
  });
}

/**
 * A certified structural alias gives us safe source/region boundaries, not
 * a trustworthy JS page tree.  When ShippingChain is available, an ordinary
 * body keystroke therefore has no reason to wait for resident state jobs or
 * isolated rescue adoption: neither result is eligible for presentation.
 * Advance the immutable source generation immediately and let the native
 * complete-PDF lane prove the next physical pages.  The resident tree stays
 * last-known-good and is explicitly marked for a deferred rebuild.
 */
export function finalizeShippingExactUpdate(engine, {
  text,
  editLabel,
  dirtySource,
  firstDirty,
  rebooted,
  diagnostics,
  projectInputChanges = null,
  timer,
  callbacks,
}) {
  const { queueChainWork, shipUpdate, scheduleBackground, fidelitySummary } = callbacks;
  if (engine.tateExact) {
    // The resident walker and paginator have no vertical coordinate model.
    // Even a height-only witness can mislabel pages, crops and Jump bands.
    engine.pendingChain = null;
    engine.pages = [];
    engine.layoutUnfinished = false;
    engine._pageRun = null;
    engine.rescueQueue.clear();
    engine.renderWant.clear();
    for (const block of engine.blocks) {
      if (dirtySource.has(block.id)) block.editRegions = instrumentEditRegions(block.text).regions;
    }
  } else {
    queueChainWork('rebuild', Math.max(0, firstDirty), []);
  }
  timer.lap('typeset');
  timer.lap('paginate');

  engine.rev++;
  engine.srcRev++;
  if (engine.tateExact) {
    // Bind the display demand before asking for replay. A synchronous ship
    // refusal releases its lease and wakes this canonical job immediately.
    engine.canonical.schedule(text, engine.srcRev);
    engine.canonical.requestDisplay(engine.srcRev, engine.canonical.displayDemandEpoch ?? 0, {
      demandId: 'vertical-writing', residentImpossible: true,
    });
    shipUpdate(text, projectInputChanges);
    if (!engine.shipping || engine.shipDisabledFor === engine.preHash) engine.canonical.releaseAuthorityDeferral();
  } else {
    shipUpdate(text, projectInputChanges);
    engine.canonical.schedule(text, engine.srcRev);
    scheduleBackground(firstDirty, []);
  }
  timer.lap('schedule');

  const canonical = engine.canonical.info();
  return buildUpdateResponse({
    rev: engine.rev,
    srcRev: engine.srcRev,
    editLabel,
    backendName: engine.backendName,
    mode: engine.mode,
    modeReasons: engine.modeReasons,
    previewPolicy: engine.previewPolicy,
    previewReasons: engine.previewReasons,
    canonical,
    dirtySource,
    dirtyBlocks: [...dirtySource],
    depDirty: [],
    dirtyPages: [],
    patches: [],
    timerStats: timer.done(),
    blocks: engine.blocks,
    typesetCount: 0,
    forkMs: 0,
    rebooted,
    checkpoints: engine.checkpoints,
    verdict: 'shipping-deferred',
    pendingChain: engine.pendingChain,
    reused: engine.pages.length,
    rebuilt: 0,
    pages: engine.pages,
    reportedPageCount: canonical.pageCount || engine.pages.length,
    changedLabels: new Set(),
    verifyState: engine.verifyState,
    fidelity: fidelitySummary(),
    fonts: engine.getFontManifest(),
    diagnostics,
    engineDiagnostics: engine.diagnostics,
  });
}

/** The cold replay's telemetry plus its timeline, in ms since the budgeted stop. */
function coldWalkReport(engine) {
  const walk = engine.coldWalk ?? null;
  const t = engine.coldTrace;
  if (!t?.stopAt) return walk;
  const rel = (v) => (v == null ? null : Math.round(v - t.stopAt));
  return {
    ...(walk ?? {}),
    timeline: {
      gateMs: rel(t.gateAt),
      passLockMs: rel(t.passLockAt),
      walkDoneMs: rel(t.walkDoneAt),
      resumeMs: rel(t.resumeAt),
      publishMs: rel(performance.now()),
    },
  };
}
