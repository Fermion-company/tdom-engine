import { carriedConditionals } from './closure.js';
import { performance } from 'node:perf_hooks';
import { fnv1a } from '../hash.js';
import { stripComments } from './safety.js';
import { noteAcceptedVersion } from './name-run.js';
import { keepsContextSplit } from './rescue-offsets.js';

// Float environments by name, for a block whose galley has not shown its
// floats yet (holdsFloats below).
const FLOAT_ENV_RE = /\\begin\s*\{(?:figure|table|algorithm)\*?\}/;

/**
 * Rescue-aware typeset: the in-chain fork path for normal blocks, the
 * isolated exact-render path for blocks the dormant page cannot represent
 * (output-routine environments) or that failed/hung in-chain. The premise:
 * anything real lualatex compiles must render — worst case through a real
 * lualatex run whose pixels ARE the print output.
 */
export async function typesetBlock(engine, idx, callbacks) {
  const {
    needsRescue,
    rescueBlock,
    brokenBlockGalley,
    deferredBlockGalley,
    jobBlock,
    rescueCacheKey,
    pumpRescues,
    sourceClosure,
    sourceRequiresCanonicalOnly,
    restoreReplayInput,
  } = callbacks;
  const block = engine.blocks[idx];
  const sig = fnv1a(block.text);
  const TRACE = process.env.TDOM_TRACE_JOB
    ? (label, t0) => console.error(`[job] ${block.id} ${label} ${(performance.now() - t0).toFixed(0)}ms`)
    : null;
  const T0 = performance.now();
  // Block-granular last resort: a block that fails BOTH the chain and the
  // isolated rescue (mid-typing broken TeX — an unfinished \frac, a bare
  // trailing backslash …) must never take the whole document down. It
  // freezes at its last good galley (or renders empty when it never had
  // one), the chain continues with a consistent state, and the block
  // heals automatically on the next edit that changes its text. The
  // canonical layer keeps showing LuaLaTeX's own error-recovery output.
  // The abort flag is a BACKGROUND yield signal (the next edit sets it to
  // pre-empt chain/rescue passes). A foreground update must never see it:
  // a second #update pre-arms the flag before taking the chain lock, and an
  // aborted foreground walk used to escalate into a full reboot retry that
  // failed the same way and pinned the document in opaque (reprobe racing a
  // keystroke, or two concurrent edit() calls in an editor embedding).
  const aborted = () => engine.bgAbort && engine.bgActive;
  const isInfra = (e) => e?.tdomInfra === true;
  const isTimeoutErr = (e) => e?.tdomTimeout === true;
  const closureOptions = { literalEnvs: engine.literalEnvs, documentConditionals: engine.documentConditionals };
  // conditionals of the document an earlier block left open, once per block list
  if (engine.conditionalCarry?.blocks !== engine.blocks || engine.conditionalCarry.rev !== engine.srcRev) {
    engine.conditionalCarry = { blocks: engine.blocks, rev: engine.srcRev,
      carried: carriedConditionals(engine.blocks, closureOptions) };
  }
  const lexical = sourceClosure(block.text, { ...closureOptions, carried: engine.conditionalCarry.carried[idx] ?? 0 });
  block.nativeClosureRequired = !sourceRequiresCanonicalOnly(block.text);
  block.closure = { ...lexical, native: false };
  if (!lexical.closed) {
    engine.diagnostics.push(`${block.id}: source incomplete (${lexical.reason}) — holding last good output`);
    return deferredBlockGalley(idx);
  }
  // Freeze vs escalate: the freeze ladder exists to contain CONTENT failures
  // (mid-typing broken TeX) to one block. An explicit fork failure — or a
  // timeout where no child was ever announced — is INFRASTRUCTURE: nothing
  // in the resident tree is serving, and freezing would mask it per block
  // while every later edit of the block pays the same silent double timeout
  // (observed live: \maketitle-block edits stuck at canonical latency for a
  // whole session). Those escalate instead: the update-level safety net in
  // #updateInner tears the tree down, reboots the root, and retries once.
  // A timeout whose child DID announce stays on the freeze ladder — that
  // pattern is also what a genuine TeX infinite loop in the user's text
  // produces, and rebooting cannot fix content.
  const rescueSafely = async (why, inChainSilent = false, inChainTimedOut = false) => {
    try {
      return await rescueBlock(idx, why);
    } catch (err) {
      if (aborted()) throw err; // an edit is waiting — no freeze jobs now
      if (isInfra(err) || (isTimeoutErr(err) && (inChainSilent || err.tdomNoChild === true))) {
        engine.poisoned.delete(block.id);
        engine.diagnostics.push(
          `${block.id}: rescue got no answer (${err.message}) — escalating to a full rebuild`
        );
        throw err;
      }
      engine.diagnostics.push(`${block.id}: rescue failed (${err.message}) — freezing the block`);
      // (a block that went straight to its rescue, an output-routine
      // environment, has had one unanswered job, not two: it freezes)
      if (isTimeoutErr(err) && inChainTimedOut) {
        // A timeout-shaped double failure (in-chain AND rescue unanswered)
        // marks the PARENT lineage as suspect — a wedged checkpoint would
        // otherwise eat every future edit of this region the same silent
        // way (observed live: the block froze and every keystroke re-paid
        // the double timeout for the rest of the session). Retire it and
        // escalate: the freeze would continue from that lineage, and a state
        // continuation nothing answers is the resident tree's fault, not the
        // block's. The update-level full rebuild replaces the tree; a freeze
        // that rebuilt the input from an older snapshot (#brokenBlockGalley)
        // would only feed the same wedge again.
        const ck = engine.checkpoints.get(idx);
        if (ck) {
          try { ck.send('DIE\n'); } catch { /* peer gone */ }
          if (ck.pid) {
            engine.dyingPids ??= new Set();
            engine.dyingPids.add(ck.pid);
          }
          engine.checkpoints.delete(idx);
          engine.diagnostics.push(`${block.id}: retired checkpoint ${idx} after unanswered jobs — escalating to a full rebuild`);
          throw err;
        }
      }
      return brokenBlockGalley(idx);
    }
  };
  if (aborted()) throw new Error('background pass aborted (edit waiting)');
  if (needsRescue(block.text, block.structuralSinks)) {
    const g = await rescueSafely('output-routine environment needs a real page');
    TRACE?.('rescue(env)', T0);
    return g;
  }
  // A long table split for its place on the page and typed into keeps that
  // split (rescue-offsets.js keepsContextSplit): its last split stays on the
  // paper while the new text is compiled in isolation, as for a longtable.
  // Set in the chain first, the table of every keystroke was one box taller
  // than the page until its isolated compile came: the page after it showed
  // the whole table again from its head, running past the foot, the document
  // was a page longer, and the walk held the lock for as long as TeX took to
  // set the table (1.2 s for 48 rows; tex64-internal #148).
  if (block.contextSplit) {
    block.contextSplit = false;
    if (block.contextRescue == null && keepsContextSplit(engine, idx)) block.contextRescue = sig;
  }
  // a package-declared breakable box that did not fit from its entry
  // offset (queueMovedOffsets): the real run splits it
  if (block.contextRescue === sig) {
    const g = await rescueSafely('breakable box splits at its page offset');
    TRACE?.('rescue(context)', T0);
    return g;
  }
  // The isolated rescue places floats through the real output routine of
  // its own run, so its galley has none: a figure that failed in-chain once
  // (a timeout on a busy machine) vanished from the resident pages for the
  // rest of the session and everything after it moved up. Such a block tries
  // the chain again and, failing, keeps its last good galley. A block holds
  // floats when its galley carries one: every float the driver captures at
  // \@xfloat (figure*, \newfloat, newfloat, the float option of tcolorbox
  // and listings) counts, not only the environments a name list knew
  // (tex64-internal #126, audit). The names stay for a block that has no
  // galley yet, or whose galley was made before the float was typed.
  const holdsFloats = (block.galley?.floats?.length ?? 0) > 0 || FLOAT_ENV_RE.test(stripComments(block.text));
  if (engine.poisoned.get(block.id) === sig && !holdsFloats) {
    return rescueSafely('previous in-chain failure');
  }
  // Established deep-lineage wall: don't even attempt the doomed in-chain
  // job (each attempt hangs to the timeout). A probe block every 25
  // still tries, so the chain recovers automatically if the wall lifts.
  if ((engine.chainTimeouts ?? 0) >= 3 && !block.galley && idx % 25 !== 0) {
    engine.poisoned.set(block.id, sig);
    if (!holdsFloats) {
      engine.rescueQueue.set(block.id, rescueCacheKey(block, idx));
      pumpRescues();
    }
    return brokenBlockGalley(idx);
  }
  try {
    const galley = await jobBlock(idx);
    block.closure = { closed: true, reason: null, at: block.text.length, native: true };
    // (a version that left a group open while a command name was typed:
    // name-run.js)
    noteAcceptedVersion(engine, block, galley);
    engine.chainTimeouts = 0;
    TRACE?.('in-chain', T0);
    return galley;
  } catch (err) {
    // an edit is waiting on this background pass: fail the block WITHOUT
    // poisoning it (its job may have been killed mid-flight, not broken)
    // and without paying for rescue/state follow-up jobs — the next
    // rebuild retries from scratch
    if (aborted()) throw err;
    // A STEP continuation has no parent snapshot at this boundary. Restore
    // it from an older live checkpoint before any content fallback tries an
    // @state JOB. The failed continuation itself has already been retired.
    if (err?.tdomConsumedReplayInput != null) {
      await restoreReplayInput(idx, err);
    }
    if (err?.tdomClosure === true) {
      block.closure = { closed: false, reason: 'native-error', at: block.text.length, native: true };
      engine.poisoned.delete(block.id);
      engine.diagnostics.push(`${block.id}: LuaLaTeX rejected the transient source — holding last good output`);
      return deferredBlockGalley(idx);
    }
    if (isInfra(err)) {
      // the daemon reported the fork failure outright — the rescue fork
      // would hit the same exhausted system; escalate to the full rebuild
      engine.diagnostics.push(`${block.id}: in-chain fork failed — escalating to a full rebuild`);
      throw err;
    }
    engine.poisoned.set(block.id, sig);
    const isTimeout = isTimeoutErr(err) || /timeout/.test(err.message);
    engine.chainTimeouts = isTimeout ? (engine.chainTimeouts ?? 0) + 1 : 0;
    if (holdsFloats) {
      engine.diagnostics.push(
        `${block.id}: in-chain typeset failed (${err.message}) — holding its last good output (the isolated rescue has no floats)`
      );
      return brokenBlockGalley(idx);
    }
    engine.diagnostics.push(
      `${block.id}: in-chain typeset failed (${err.message}) — isolated exact-render rescue`
    );
    // Deep-lineage wall (long luatexja documents): past ~25 pages of
    // cumulative CJK content in one fork lineage, every in-chain job
    // spins in luahbtex until the timeout. Once that pattern is
    // established, stop paying a timeout plus a synchronous isolated
    // compile PER BLOCK: freeze the block empty, queue its exact rescue
    // on the async pump (fresh processes typeset it at normal speed off
    // the hot path) and let the canonical layer own the pixels until the
    // provisional tail self-repairs in the background.
    if (isTimeout && engine.chainTimeouts >= 3 && !block.galley) {
      engine.diagnostics.push(
        `${block.id}: consecutive in-chain timeouts — deferring the tail to the async rescue pump`
      );
      engine.rescueQueue.set(block.id, rescueCacheKey(block, idx));
      pumpRescues();
      return brokenBlockGalley(idx);
    }
    return rescueSafely(err.message, err.tdomNoChild === true, isTimeout);
  }
}
