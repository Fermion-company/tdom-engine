// ShippingChain pacing (tex64-internal #72).
//
// The chain is the fast exact lane: a keystroke the resident layer cannot
// paint is SEEN through its replay. A keystroke the viewer paints from the
// resident pages needs the replay only to upgrade those pages to exact
// pixels afterwards. Treating both alike had two costs:
//   - while typing, every keystroke replayed the document tail next to the
//     resident job (memoir, 27 pages: app CPU 11.5% without the chain,
//     34.9% with it, for the same keystrokes);
//   - a document left open without editing kept the chain's root and page
//     checkpoints (230-300 MB) for as long as it stayed open.
// A paintable keystroke now holds its replay until typing pauses and the
// chain catches up once. A document that nobody edits retires its chain
// after a quiet period and boots it again on the next caret move or edit.
// Documents whose keystrokes depend on the chain (non-structured policy,
// resident/canonical page-count mismatch, a viewer demanding canonical) are
// never deferred and never retired.

// web/app.js asks for canonical pixels instead of painting these commands
// (stageProvisionalPage). Keep the two gates identical.
const paintBlocked = (cmd) => cmd.op === 'canon' || cmd.op === 'pending-exact' ||
  (cmd.op === 'glyphs' && cmd.math) || (cmd.op === 'chunk' && cmd.st);

export const displayListPaintable = (list) => !(list?.commands ?? []).some(paintBlocked);

const DEFAULT_CATCHUP_MS = 900;
const DEFAULT_IDLE_MS = 120_000;
// After a viewer asked for canonical pixels, the next keystrokes of the
// same passage most likely need the chain too.
const DEPENDENT_HOLD_MS = 15_000;

const envMs = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

export const shipCatchupMs = () => envMs('TDOM_SHIP_CATCHUP_MS', DEFAULT_CATCHUP_MS);

/**
 * How long a paintable keystroke's replay is held: as long as the replay
 * itself is expected to take before its pages are shown (what the last one
 * took from the process it left before the edit, where the next one
 * starts), at most the catch-up period. A replay the next key cuts off
 * is wasted work of at most its own length; one that takes a tenth of a
 * second (it ends where it meets the displayed run, shipping.js) no longer
 * waits nine tenths for typing to pause. Reading on to the end of the
 * document, the long part, waits behind it (ShippingChain#readOnWhenQuiet).
 */
export function shipHoldMs(engine) {
  const catchup = shipCatchupMs();
  const shown = engine.shipping?.shownEstimateMs?.();
  return Number.isFinite(shown) && shown >= 0 ? Math.min(catchup, shown) : catchup;
}
export const shipIdleMs = () => envMs('TDOM_SHIP_IDLE_MS', DEFAULT_IDLE_MS);

function hasInputChanges(changes) {
  return !!changes && (changes.unknown || changes.changed?.length || changes.removed?.length);
}

function singleChapterEdit(engine, changes) {
  return engine.shipping?.rootOnly && changes?.changed?.length === 1 &&
    !changes.unknown && !changes.removed?.length;
}

function chainReady(engine) {
  const ship = engine.shipping;
  return !!ship && !engine.shipBooting && engine.shipBootedFor === engine.preHash &&
    !engine.shipStale && !ship.err && !!ship.info?.().baselineReady &&
    engine.shipHeldBaseline?.chain !== ship; // (finished, not settled: shipping-manager.js releaseHeldBaseline)
}

// These surfaces paint a complete physical PDF. Its neighboring paragraphs
// need no individual pictures before the edited paragraph can be shown.
export function physicalReplayReady(engine) {
  return (engine.previewPolicy === 'canonical-anchor' || engine.previewPolicy === 'shipping-exact') &&
    chainReady(engine);
}

/** Keystrokes of this document are painted from resident pages. */
export function residentSufficient(engine, pageCount = engine.pages?.length) {
  return engine.mode === 'structured' && engine.previewPolicy === 'structured' &&
    Number.isInteger(engine.canonicalPageCount) && engine.canonicalPageCount === pageCount &&
    Date.now() >= (engine.shipDependentUntil ?? 0);
}

/**
 * The viewer can paint this keystroke from its resident patches alone:
 * the same gate web/app.js applies before it asks for canonical pixels.
 */
export function residentPaintable(engine, pages, patches, projectInputChanges) {
  if (!shipCatchupMs()) return false;
  // From the root every key rereads the whole chapter. Leave the mirror
  // alone while the resident can show the burst. At flush, resume checks
  // all dependency hashes against the original snapshot, including any
  // other file edited since the first key.
  if (hasInputChanges(projectInputChanges) && !singleChapterEdit(engine, projectInputChanges)) return false;
  if (!chainReady(engine) || !residentSufficient(engine, pages.length)) return false;
  return patches.every((patch) => patch.type !== 'replace-page' || displayListPaintable(patch.displayList));
}

/**
 * This key will be seen through the chain whatever the resident layer makes
 * of it, as far as can be said before the resident has set its block: the
 * document's keys depend on the chain (residentSufficient), or the last key
 * in the same block could not be painted from resident pages. The replay of
 * such a key starts with the key, beside the resident's own setting of the
 * block, not after it: a cell of a three-page tabularray table takes the
 * resident 330 ms to set, and the replay waited for that before it began.
 * A key this says yes to and the resident then paints costs one replay that
 * was not held.
 */
export function keySeenThroughChain(engine, editedBlock, projectInputChanges) {
  if (hasInputChanges(projectInputChanges) || !chainReady(engine)) return false;
  return !shipCatchupMs() || !residentSufficient(engine) ||
    (editedBlock != null && engine.shipUnpaintedBlock === editedBlock);
}

// While the canonical compile of the held revision runs, the catch-up waits
// for it and looks again this often.
const CANONICAL_WAIT_MS = 2000;
// Only documents whose canonical compile takes this long: on a short one
// the replay is the faster way to exact pages, and each run is small.
const DEFAULT_YIELD_MIN_MS = 20_000;
export const shipYieldMinMs = () => envMs('TDOM_SHIP_YIELD_MIN_MS', DEFAULT_YIELD_MIN_MS);

/** A long canonical compile is running or queued (it covers the newest source). */
function canonicalBusy(engine) {
  const info = engine.canonical?.info?.();
  // The root-only replay is the only work pulling the chapter forward
  // while the compile is merely queued for the end of the idle period.
  return !!(engine.shipping?.rootOnly ? info?.compiling : info?.inFlight) && Number(info.ms) >= shipYieldMinMs();
}

export function flushDeferredShipUpdate(engine, run, { yieldToCanonical = false } = {}) {
  clearTimeout(engine.shipDeferTimer);
  engine.shipDeferTimer = null;
  const pending = engine.shipDeferred;
  engine.shipDeferred = null;
  // shipUpdate binds the replay to the engine's CURRENT srcRev. A held text
  // is only ever replayed on its own (catch-up, display demand) while it is
  // still the newest source; immediateShipUpdate supersedes it in the same
  // tick otherwise.
  if (!pending || pending.srcRev !== engine.srcRev) return false;
  // An update can already be replacing the include cache for the next
  // revision. Let that update supply its own inputs.
  if (engine.updating && singleChapterEdit(engine, pending.projectInputChanges)) return false;
  // tex64-internal #92: the catch-up only upgrades pages the viewer already
  // painted, and the canonical compile of the same source will do that too.
  // On a long document, replaying it beside that compile ran two
  // complete-document TeX runs at once (1.4-2.0 GB each on the 316-page
  // book, in half the samples of a busy ten-minute session; swap +1.35 GB,
  // keystrokes shown after 1.2 s instead of 0.43 s). There the replay now
  // follows the compile.
  if (yieldToCanonical && canonicalBusy(engine)) {
    engine.shipDeferred = pending;
    engine.shipDeferTimer = setTimeout(() => flushDeferredShipUpdate(engine, run, { yieldToCanonical }), CANONICAL_WAIT_MS);
    engine.shipDeferTimer.unref?.();
    return false;
  }
  run(pending.text, pending.projectInputChanges);
  return true;
}

/**
 * A keystroke that must reach the chain now. A held edit elsewhere in the
 * document is replayed first: the chain resumes one changed unit at a time,
 * and skipping it would force a full reboot.
 */
export function immediateShipUpdate(engine, text, projectInputChanges, run) {
  const pending = engine.shipDeferred;
  clearTimeout(engine.shipDeferTimer);
  engine.shipDeferTimer = null;
  engine.shipDeferred = null;
  // The held replay is preempted by the next line within this tick, so the
  // current srcRev it is bound to never reaches the renderer.
  if (pending && !engine.shipping?.replayableFrom?.(text)) {
    run(pending.text, pending.projectInputChanges);
  }
  // A blocked patch can be on a different page from the typed line.
  // Return the resident patches before copying the chapter mirror, even
  // when the replay needs to start on the very next turn.
  if (singleChapterEdit(engine, projectInputChanges) && chainReady(engine)) {
    engine.shipDeferred = { text, projectInputChanges, srcRev: engine.srcRev };
    engine.shipDeferTimer = setTimeout(() => flushDeferredShipUpdate(engine, run), 0);
    engine.shipDeferTimer.unref?.();
    return;
  }
  run(text, projectInputChanges);
}

// TDOM_SHIP_CHECK_EVERY_KEY=1: ask the chain on every held keystroke, as before.
const CHECK_EVERY_KEY = !!process.env.TDOM_SHIP_CHECK_EVERY_KEY;

/**
 * Hold a paintable keystroke's replay until typing pauses.
 *
 * `editedBlock` is the id of the one block this keystroke changed in place
 * (no block added, removed, split or merged), or null. The chain replays one
 * changed unit, so a second held keystroke may wait only while the source
 * still differs from the chain's in one unit. Asking the chain cuts the
 * whole root source into units again (replayableFrom: 2.5 ms on a 30-page
 * file, and more with every page), on every keystroke of a one-file
 * document. A keystroke in the block the held keystroke changed, with no
 * revision between the two, leaves the same blocks unchanged as before, so
 * the question is not asked. Nothing rests on that: when the held text is
 * replayed, resume() cuts and compares the units itself and asks for a
 * reboot if more than one differs, which is what asking here would have
 * led to as well.
 */
export function deferShipUpdate(engine, text, projectInputChanges, run, editedBlock = null) {
  const held = engine.shipDeferred;
  const sameBlock = !CHECK_EVERY_KEY && !!held && editedBlock != null && held.block === editedBlock &&
    held.srcRev === engine.srcRev - 1;
  if (held && !sameBlock && !engine.shipping?.replayableFrom?.(text)) {
    immediateShipUpdate(engine, text, projectInputChanges, run);
    return;
  }
  engine.shipDeferred = { text, projectInputChanges, srcRev: engine.srcRev, block: editedBlock };
  engine.shipping?.noteKey?.();
  clearTimeout(engine.shipDeferTimer);
  engine.shipDeferTimer = setTimeout(() => flushDeferredShipUpdate(engine, run, { yieldToCanonical: true }), shipHoldMs(engine));
  engine.shipDeferTimer.unref?.();
}

/** A viewer asked for canonical pixels: the chain is the faster answer. */
export function noteDisplayDemand(engine, run) {
  engine.shipDependentUntil = Date.now() + DEPENDENT_HOLD_MS;
  return flushDeferredShipUpdate(engine, run);
}

/**
 * An edit, a caret move or an open. Re-arms the quiet-period retirement and
 * boots a retired chain again.
 */
export function noteShipActivity(engine, { retire, reboot }) {
  engine.shipActivityAt = Date.now();
  clearTimeout(engine.shipIdleTimer);
  engine.shipIdleTimer = null;
  if (engine.shipIdleRetired) {
    engine.shipIdleRetired = false;
    reboot();
  }
  armShipRetirement(engine, retire);
}

function armShipRetirement(engine, retire) {
  const idleMs = shipIdleMs();
  if (!idleMs || engine.closed) return;
  engine.shipIdleTimer = setTimeout(() => {
    engine.shipIdleTimer = null;
    if (engine.closed) return;
    // A booting chain, a held replay or a document that currently needs the
    // chain is looked at again after another quiet period.
    if (engine.shipDeferred || !chainReady(engine) || !residentSufficient(engine)) {
      armShipRetirement(engine, retire);
      return;
    }
    engine.shipIdleRetired = true;
    engine.diagnostics.push(`shipping: retired after ${Math.round((Date.now() - engine.shipActivityAt) / 1000)} s without editing`);
    void retire();
  }, idleMs);
  engine.shipIdleTimer.unref?.();
}

export function clearShipPacing(engine) {
  clearTimeout(engine.shipDeferTimer);
  clearTimeout(engine.shipIdleTimer);
  engine.shipDeferTimer = null;
  engine.shipIdleTimer = null;
  engine.shipDeferred = null;
  engine.shipIdleRetired = false;
  engine.shipDependentUntil = 0;
}
