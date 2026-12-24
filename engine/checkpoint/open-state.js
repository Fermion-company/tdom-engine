import { clearShipPacing } from './ship-pacing.js';
import { makeChunkMap } from './constructor-state.js';
import { LabelTable } from './label-table.js';
import { releaseFurniture } from './canonical-arrival.js';
import { forgetVersion } from './name-run.js';

export function resetOpenState(engine, text, file) {
  engine.shipDocumentEpoch = (engine.shipDocumentEpoch ?? 0) + 1;
  // (a body sent for another document replays nothing of this one)
  engine.reopenRecord?.clear();
  if (engine.shipRetry) {
    Object.assign(engine.shipRetry, {
      state: 'idle',
      activeAttemptId: null,
      activeChainId: null,
      consecutiveFailures: 0,
      lastOutcome: 'document-reset',
      lastFailureClass: null,
      lastFailureFingerprint: null,
      cooldownUntil: 0,
      lastCertifiedSnapshot: null,
      desiredSnapshot: null,
      recoveryReason: 'document-reset',
    });
  }
  clearShipPacing(engine);
  engine.shipBootTries = 0;
  engine.shipBootedFor = null;
  engine.shipDesiredCanonicalId = null;
  engine.shipDesiredCanonicalHash = null;
  engine.shipStale = false;
  engine.shipOutputsMoved = false;
  engine.shipDisabledFor = null;
  engine.file = file;
  engine.store.open(file, text);
  engine.blocks = [];
  engine.blocksById = new Map();
  engine.canonicalPageCount = null;
  engine.checkpointKeepCache = null;
  engine.checkpointHotFloorMs = 1;
  engine.labelTable = new LabelTable();
  engine.hrefTable = new Map();
  engine.blockLabelIdx = new Map();
  engine.blockRefIdx = new Map();
  engine.labelCount = new Map();
  engine.refIndex = new Map();
  engine.vanishedLabels = new Set();
  engine._pageRun = null;
  engine.pages = [];
  engine.layoutUnfinished = false;
  // a fresh document gets a fresh chance at the structured layer
  engine.mode = 'structured';
  engine.modeReasons = [];
  engine.structuredBootError = null;
  engine.previewPolicy = 'structured';
  engine.previewReasons = [];
  engine.bootTwoColumn = false; // (the previous document's boot)
  engine.tateExact = false;
  // An opaque predecessor left the canonical at display pressure; the new
  // document's gate sets it again if it is opaque too.
  engine.canonical.pressure = 'authority';
  engine.opaqueStickyPre = null;
  engine.verifyState = null;
  engine.pendingChain = null;
  engine.editHold = [];
  // per-document caches and verdicts: the old reset kept all of these, so
  // every /open stacked the previous document's SVG chunks, poison marks
  // and file watchers into the process for its whole lifetime
  engine.chunks = makeChunkMap();
  forgetVersion(engine); // (name-run.js)
  engine.hfBandTop = 0; // (no band in the new map: canonical-arrival.js pruneFurniture)
  engine.unsafeBodyBlocks = new Map();
  engine.preGate = null;
  engine.poisoned = new Map();
  engine.fidelityDemoted = new Map();
  engine.isoCache = new Map();
  engine.isoFailCache = new Map();
  engine.isoForkBroken = new Set();
  engine.renderWant = new Map();
  engine.renderStats = { captureHits: 0, captureMisses: 0, retypesets: 0 };
  engine.renderHold = new Map();
  engine.coldPreviewHolds = new Map();
  engine.coldDirty = new Set(); // a cold keystroke of the previous document never resumes here
  // the previous document's rescue previews and held renders (#103)
  engine.coldRescuePreviews = new Map();
  engine.coldPreviewAdopted = new Map();
  engine.heldRenders = new Map();
  engine.heldRenderIds = new Map();
  engine.heldFocus = null;
  // the previous document's isolated compiles do not hold this one's up
  engine.isoSerial = null;
  engine.coldTrace = null;
  engine.rescueQueue = new Map();
  engine.rescueFocus = new Set();
  engine.tocHash = null;
  engine.tocOwed = false;
  engine.hf = new Map();
  engine.hfSig = null;
  engine.shipPaintNames = null;
  engine.shipPaintUsed = false;
  engine.shipPaintAt = null;
  engine.shipPaintDefs = null;
  engine.shipPaintStray = false;
  engine.shipPaintMarked = false;
  // (what each page's head and foot were made from, from the first source change on: engine-v3.js #noteFurnitureInputs)
  engine.hfInputs = null;
  engine.hfInputsSpecs = null;
  // A header job in flight (waiting for a Build lease, typically) is not
  // abandoned: it plans for this document when it runs, and only its owner
  // clears its state (header-scheduler.js). Two jobs used to run at once.
  engine.hfQueued = !!engine.hfJob;
  engine.hfScheduleQueued = null;
  releaseFurniture(engine);
  engine.diagnostics.length = 0;
  engine.includes.clear();
  engine.resourceReads.clear();
  engine.shippingIncludeTrace = [];
  engine.shipPendingInputChanges = null;
  engine.shipGenSnapshot?.clear();
  engine.shipDesiredInputSnapshot = null;
  for (const w of engine.watchers.values()) {
    try {
      w.close();
    } catch {
      /* already closed */
    }
  }
  engine.watchers.clear();
}
