import { createHash } from 'node:crypto';
import { physicalReplayReady } from './ship-pacing.js';
import { fnv1a } from '../hash.js';
import { segmentBody, documentBounds, diffBlocks } from '../segmenter.js';
import { classifyPreamble, classifyBodyBlock, bodyUsesColumnSwitch, usesVerticalWriting, TATE_PREVIEW_REASON } from './safety.js';
import { classifyStructuralAliases, classifyStructuralAliasesOfBlocks } from './structural-aliases.js';
import { firstDirtyIndex, nextEditHold, editPageRenderIds } from './update-helpers.js';
import { checkpointBudgetFor, checkpointMemoryFloorKb } from './checkpoint-selection.js';
import { preserveCheckpointSuffix } from './checkpoint-preservation.js';
import { sourceClosure } from './closure.js';
import { planPreamblePatch } from './preamble-patch.js';
import { projectPackageText } from './rescue-classifier.js';
import { literalFurnitureBlock } from './header-scheduler.js';
import { kkluaverbLiterals } from './kkluaverb.js';
import { kkluaverbReadsCurrent, probeKKluaverb } from './kkluaverb-probe.js';

const CODE_LITERAL = '\\KKcodeS';

// Asked of every block on every update; the answers belong to the text.
const layoutMemo = new WeakMap();
function blockLayout(block) {
  let kept = layoutMemo.get(block);
  if (!kept || kept.text !== block.text) {
    kept = { text: block.text, columnSwitch: bodyUsesColumnSwitch(block.text), tate: usesVerticalWriting(block.text) };
    layoutMemo.set(block, kept);
  }
  return kept;
}

// What TeX holds of KKluaverb's scanner when the body starts, for the
// preamble of `engine.preGate` (kkluaverb-probe.js): measured once per
// preamble, and again when a file the run read changed (a digest of its
// bytes) or the host reported a change to the project's inputs (engine-v3.js
// clears it). A run the reset overtook is not taken: it is made again.
async function scannerFacts(engine, preamble) {
  for (;;) {
    const gate = engine.preGate;
    if (gate.kkluaverb !== undefined && kkluaverbReadsCurrent(gate.kkluaverbReads)) return gate.kkluaverb;
    const probe = gate.kkluaverbProbe ??= probeKKluaverb(engine, preamble);
    const { facts, reads } = await probe;
    if (engine.closed) return null;
    // (another preamble's gate now: these facts are this update's, not kept)
    if (engine.preGate !== gate) return facts;
    if (gate.kkluaverbProbe !== probe) continue;
    gate.kkluaverbProbe = null;
    gate.kkluaverb = facts;
    gate.kkluaverbReads = reads;
    return facts;
  }
}

export function recordFurniturePreamble(engine, preamble) {
  if (engine.preambleText === preamble) return;
  engine.preambleText = preamble;
  engine.preDigest = createHash('sha256').update(preamble).digest('hex');
}

export async function prepareUpdate(engine, { editLabel, coldIds = null, timer, callbacks }) {
  const { opaqueUpdate, deferClosureUpdate, bootRoot, scheduleStructuredReprobe, expandIncludes, unindexBlock } = callbacks;
  const text = engine.store.get(engine.file);
  const diagnostics = [];
  engine.closureDeferred = null;

  const bounds = documentBounds(text);
  const preamble = text.slice(bounds.preamble.start, bounds.preamble.end);
  engine.literalEnvs = bounds.literalEnvs;
  engine.documentConditionals = bounds.conditionals ?? null;
  const preHash = fnv1a(preamble);
  // (the preamble a header job forked from: a reply made from another one
  // is not published, header-scheduler.js)
  if (!engine.opening) recordFurniturePreamble(engine, preamble);

  // Keep both the old page tree and its block boundaries while the user is
  // in an unambiguously unfinished construct. In particular, an unclosed
  // environment makes the segmenter absorb every following paragraph; if
  // that temporary segmentation were committed, "hold last good" would
  // still make the document tail disappear. The source store advances, but
  // no resident layout identity advances until the closing syntax lands.
  // The lexical gate is not a TeX parser: canonical must still compile the
  // current input, either proving it valid or reporting the actual error.
  if (engine.blocks.length) {
    const preClosure = sourceClosure(preamble, { literalEnvs: bounds.literalEnvs });
    if (!preClosure.closed) {
      timer.lap('closure');
      return { response: deferClosureUpdate(editLabel, timer, { ...preClosure, scope: 'preamble' }) };
    }
  }

  // ---- safety gate, preamble half --------------------------------------
  // Structured is a privilege, not a default: page-mechanism-hostile
  // constructs take the opaque path, where the display is the canonical
  // LuaLaTeX output itself. Memoized per preamble hash — while the user
  // types in the body this costs one hash compare, not a full regex sweep.
  if (engine.preGate?.preHash !== preHash) {
    engine.preGate = { preHash, gate: classifyPreamble(preamble) };
  }
  // ---- segmentation + diff ---------------------------------------------
  // Independent of the resident boot, so it runs even for opaque documents.
  // Besides feeding the body safety gate, these blocks carry direct-edit
  // source spans over the exact canonical pages.  Previously an unsafe
  // preamble returned above this point, leaving opaque
  // papers with zero editable regions despite the UI calling them editable.
  const oldBlocks = engine.blocks;
  const bodyText = text.slice(bounds.body.start, bounds.body.end);
  // KKluaverb reads \KKcodeS ... \KKcodeE as text before TeX reads the
  // line: code a book shows there is not code it runs. The gates judge the
  // source without those literals where the scanner's reading of all of it
  // is certain (kkluaverb.js: one listing with \AddToHookNext{shipout/
  // background} made a 435-page book opaque, tex64-internal #150): the
  // root's body first, as the segmenter's alias events come from it, then
  // with the blocks of the files it includes. What the scanner is when the
  // body starts is measured by a LuaLaTeX run of the preamble, made only for
  // a document with a \KKcodeS in its body or in a file it includes
  // (scannerFacts).
  const rootShowsCode = bodyText.includes(CODE_LITERAL);
  let scanner = rootShowsCode ? await scannerFacts(engine, preamble) : null;
  let rootLiterals = scanner && kkluaverbLiterals(scanner, bodyText, []);
  const rawStructuralGate = classifyStructuralAliases(preamble, rootLiterals ? rootLiterals.root : bodyText);
  let segs = segmentBody(bodyText, bounds.body.start, {
    structuralEvents: rawStructuralGate.segmentEvents,
    literalEnvs: bounds.literalEnvs,
    // (a keystroke scans only around what it changed)
    memo: engine.bodySegmentMemo ??= {},
  });
  segs = expandIncludes(segs, 0, {
    structuralEvents: rawStructuralGate.segmentEvents,
    literalEnvs: bounds.literalEnvs,
  });
  if (!rootShowsCode && segs.some((seg) => seg.text.includes(CODE_LITERAL))) {
    // (a \KKcodeS only in an included file: the root's body has none, so
    // its reading, and the segments made from it, are the same)
    scanner = await scannerFacts(engine, preamble);
    rootLiterals = scanner && kkluaverbLiterals(scanner, bodyText, []);
  }
  const literals = rootLiterals && kkluaverbLiterals(scanner, bodyText,
    segs.map((seg) => ({ text: seg.text, baseDir: seg.resourceBaseDir ?? null })), engine);
  const gateText = (blockText) => (literals ? literals.mask(blockText) : blockText);
  // (an included file made the reading uncertain: the root's body as TeX reads it)
  const rootStructuralGate = rootLiterals && !literals && rootLiterals.root !== bodyText
    ? classifyStructuralAliases(preamble, bodyText)
    : rawStructuralGate;
  // Macro wrappers can hide output-routine environments from both the raw
  // segmenter and block rescue classifier. Analyse the expanded project body
  // before granting structured display; an exact canonical page is the only
  // honest surface when a locally-defined structural alias is actually used.
  const expandedStructuralGate = classifyStructuralAliasesOfBlocks(preamble, segs.map((seg) => gateText(seg.text)));
  const structuralReasons = [
    ...rootStructuralGate.reasons,
    ...expandedStructuralGate.reasons,
  ];
  const shippingExactUses = [
    ...rootStructuralGate.shippingExactUses,
    ...expandedStructuralGate.shippingExactUses,
  ];
  {
    // One verdict per block text, kept while the document's literal
    // environments and conditionals are the same objects (documentBounds
    // hands the same ones out for an unchanged root) and the block is entered
    // with the same carried depth: a keystroke re-read all 3,400 blocks of a
    // book for the one that changed.
    // (also on the first load, where nothing is held back whatever a block
    // says: left to the first keystroke, the verdicts of every block were
    // read then, 2.2 ms of it on a 191-page file)
    const hold = engine.blocks.length > 0;
    const kept = engine.closureMemo?.literalEnvs === bounds.literalEnvs &&
      engine.closureMemo.conditionals === bounds.conditionals ? engine.closureMemo.byText : null;
    const byText = new Map();
    let carried = 0;
    for (const seg of segs) {
      const known = kept?.get(seg.text);
      const closure = known && known.carried === carried ? known.closure : sourceClosure(seg.text, {
        literalEnvs: bounds.literalEnvs, documentConditionals: bounds.conditionals, carried });
      if (closure.closed) byText.set(seg.text, { carried, closure });
      carried = closure.closed ? closure.carry ?? 0 : carried;
      if (!closure.closed && hold) {
        timer.lap('closure');
        // Segment starts and part starts are character offsets. sourceStart
        // is a line/column pair for the editor, including in input files.
        const parts = seg.sourceParts;
        // An unfinished construct at EOF may end in an engine-inserted
        // input-boundary comment. Its source endpoint is the last real part.
        const part = closure.at === seg.text.length ? parts?.at(-1)
          : parts?.find(p => p.at <= closure.at && closure.at < p.to);
        const sourceAt = part ? Math.min(part.end, part.start + closure.at - part.at)
          : parts ? null : seg.start + closure.at;
        return {
          response: deferClosureUpdate(editLabel, timer, {
            ...closure,
            scope: part?.file ?? seg.file ?? engine.file,
            sourceAt,
          }),
        };
      }
    }
    engine.closureMemo = { literalEnvs: bounds.literalEnvs, conditionals: bounds.conditionals, byText };
  }
  const diff = diffBlocks(engine.blocks, segs, () => engine.idSeq++);
  engine.blocks = diff.blocks;
  for (const id of diff.removed) engine.blocksById.delete(id);
  for (const index of diff.bounds.changedNew) {
    const block = engine.blocks[index];
    engine.blocksById.set(block.id, block);
    if (!engine.opening && engine.hfLiteralRoot && !literalFurnitureBlock(block.text)) engine.hfLiteralRoot = false;
  }
  if (preHash !== engine.preHash) engine.hfLiteralRoot = false;
  const wasTate = engine.tateExact;
  const preGate = engine.preGate.gate;
  const sourceTate = preGate.previewReasons.includes(TATE_PREVIEW_REASON) ||
    engine.blocks.some(block => blockLayout(block).tate);
  const setPreviewPolicy = (tate) => {
    engine.tateExact = tate;
    engine.previewPolicy = preGate.previewPolicy;
    const reasons = [...preGate.previewReasons];
    const exact = tate || shippingExactUses.length > 0;
    if (exact) {
      engine.previewPolicy = 'shipping-exact';
      if (tate) reasons.push(TATE_PREVIEW_REASON);
      reasons.push(...shippingExactUses.flatMap(use =>
        use.sinks.map(sink => `certified structural alias: ${use.key} -> ${sink}`)));
    } else if (engine.blocks.some(block => blockLayout(block).columnSwitch)) {
      engine.previewPolicy = 'canonical-anchor';
      reasons.push('body column switch');
    }
    engine.previewReasons = [...new Set(reasons)];
  };
  setPreviewPolicy(sourceTate || (preHash === engine.preHash && engine.geometry?.writingDirection === 'tate'));
  // Block indices and carried cost profiles may have moved. Rebuild the
  // sparse resident skeleton once for this source generation; subsequent
  // JOBs reuse it unless a genuinely hotter block changes the top set.
  engine.checkpointKeepCache = null;
  engine.maxCheckpoints = checkpointBudgetFor(engine.blocks.length, {
    ceiling: engine.checkpointCeiling,
    pageCount: engine.canonicalPageCount,
    heapFloorKb: checkpointMemoryFloorKb(engine),
  });
  for (const id of diff.removed) {
    unindexBlock(id);
    engine.unsafeBodyBlocks.delete(id);
    // a removed block's per-block state must die with it — chunks in
    // particular hold full SVG strings and used to accumulate forever
    engine.poisoned.delete(id);
    engine.fidelityDemoted.delete(id);
    engine.isoForkBroken.delete(id);
    engine.renderWant.delete(id);
    engine.rescueQueue.delete(id);
    for (const key of engine.chunks.keys()) {
      if (key === id || key.startsWith(id + '#') || key.startsWith(id + '@')) {
        engine.chunks.delete(key);
      }
    }
  }
  const dirtySource = new Set(diff.dirty);
  for (const id of diff.removed) engine.coldDirty?.delete(id);
  if (editLabel === 'cold-resume') {
    // The resume re-runs the update for the source as it is now: the blocks
    // a cold stop left un-typeset are its dirty set. An ordinary keystroke
    // elsewhere does not chase them (its own hot path stays hot). A walk
    // that passed over one (a caret warm, typically) already typeset it;
    // it is still re-run here, cheaply, so the keystroke gets its report.
    for (const block of engine.blocks) {
      if (engine.coldDirty?.has(block.id) || coldIds?.has(block.id)) dirtySource.add(block.id);
    }
  }

  if (!engine.preGate.gate.safe) {
    return {
      response: opaqueUpdate(editLabel, timer, engine.preGate.gate.reasons.map((r) => `safety gate: ${r}`)),
    };
  }
  if (structuralReasons.length) {
    return {
      response: opaqueUpdate(
        editLabel,
        timer,
        [...new Set(structuralReasons)].map((r) => `safety gate: ${r}`)
      ),
    };
  }
  if (engine.opaqueStickyPre === preHash) {
    // dynamically demoted on this exact preamble — don't pay a doomed
    // boot per keystroke; a preamble edit (or reopen) retries structured
    return { response: opaqueUpdate(editLabel, timer, engine.modeReasons) };
  }

  // ---- safety gate, body half (incremental) ----------------------------
  // Only blocks whose text changed are re-scanned; the verdict for clean
  // blocks persists. This also closes the old gate's include blindness:
  // \input'ed content arrives here as expanded blocks and is scanned like
  // any other block, where the old whole-body scan saw only the main file.
  // (a block's verdict holds for the reading of KKluaverb's literals it was
  // made with: another reading judges every block again)
  const literalReading = literals?.key ?? null;
  const rejudge = engine.bodyGateReading !== literalReading;
  engine.bodyGateReading = literalReading;
  for (const b of engine.blocks) {
    if (!rejudge && !dirtySource.has(b.id)) continue;
    const why = classifyBodyBlock(gateText(b.text));
    if (why) engine.unsafeBodyBlocks.set(b.id, why);
    else engine.unsafeBodyBlocks.delete(b.id);
  }
  if (engine.unsafeBodyBlocks.size) {
    const reasons = [...new Set(engine.unsafeBodyBlocks.values())].map((r) => `safety gate: ${r}`);
    return { response: opaqueUpdate(editLabel, timer, reasons) };
  }
  timer.lap('segment');

  // ---- structured re-enable + boot -------------------------------------
  if (engine.mode === 'opaque') {
    engine.mode = 'structured';
    engine.modeReasons = [];
    engine.preHash = null; // the resident tree was torn down — force a boot
    engine.canonical.pressure = 'authority'; // provisional carries the display again
    engine.diagnostics.push('safety gate: structured layer re-enabled');
  }

  let rebooted = false;
  // A native-only update skipped resident jobs, so its checkpoint suffix
  // cannot carry state back into structured layout after a direction edit.
  if (wasTate && !engine.tateExact) engine.preHash = null;
  // A preamble edit that only changes the body of a macro or environment
  // the document declares re-runs that declaration in front of the jobs
  // that use it, instead of rebooting the root (tex64-internal #93).
  let patch = null;
  if (preHash !== engine.preHash && engine.preHash != null && engine.root &&
      !engine.geometry?.writingDirection &&
      engine.bootPreamble != null && engine.lastPreamble != null && process.env.TDOM_PREAMBLE_PATCH !== '0') {
    patch = planPreamblePatch({
      bootPreamble: engine.bootPreamble,
      prevPreamble: engine.lastPreamble,
      preamble,
      blockTexts: engine.blocks.map((b) => b.text),
      packageText: projectPackageText(preamble, engine),
    });
    if (!patch.ok) {
      engine.diagnostics.push(`preamble patch refused: ${patch.reason}`);
      patch = null;
    }
  }
  // an earlier galley typeset under another preamble is no stand-in for a
  // block's current one (stream.js exactHistory, tex64-internal #103)
  if (preHash !== engine.preHash) {
    for (const b of engine.blocks) {
      if (!b.exactHistory) continue;
      b.exactHistory = null;
      b.units = null;
    }
  }
  if (patch) {
    engine.preHash = preHash;
    engine.defsPatch = patch.prelude ? patch : null;
    // A changed heading or caption also changes the lists that print it.
    const LIST_SOURCE_RE = /\\(?:part|chapter|(?:sub)*section|paragraph|caption)\*?\s*[[{]/;
    const LIST_RE = /\\(?:tableofcontents|listoffigures|listoftables)(?![A-Za-z])/;
    let lists = false;
    let dirty = 0;
    for (const b of engine.blocks) {
      if (!patch.dirtyRe?.test(b.text)) continue;
      if (LIST_SOURCE_RE.test(b.text)) lists = true;
      dirtySource.add(b.id);
      b.units = null;
      dirty++;
    }
    if (lists) {
      for (const b of engine.blocks) {
        if (LIST_RE.test(b.text) && !dirtySource.has(b.id)) {
          dirtySource.add(b.id);
          dirty++;
        }
      }
    }
    engine.preamblePatches = (engine.preamblePatches ?? 0) + 1;
    engine.lastPreamblePatch = { names: patch.names, dirty, at: Date.now() };
  } else if (preHash !== engine.preHash) {
    if (process.env.TDOM_DEBUG_BOOT) {
      console.error(
        `[tdom-debug] preHash mismatch: have=${engine.preHash} want=${preHash} ` +
          `preambleLen=${preamble.length} bodyStart=${bounds.body.start} edit=${editLabel}`
      );
    }
    // Structure-changing edit: the honest full-rebuild path. A preamble
    // the daemon cannot boot (unknown packages breaking the driver shims,
    // TeX errors before \begin{document} …) is not an error state: the
    // document demotes to opaque and the canonical layer keeps rendering.
    engine.progress = { phase: 'boot' }; // /status: preamble reload running
    try {
      await bootRoot();
      engine.structuredBootError = null;
    } catch (err) {
      engine.structuredBootError = {
        code: err.code === 'TDOM_SHIM_UNAVAILABLE' ? err.code : 'TDOM_STRUCTURED_BOOT_FAILED',
        message: err.message,
        ...(err.code === 'TDOM_SHIM_UNAVAILABLE' ? {
          platform: err.platform, arch: err.arch, sourceHash: err.sourceHash, attempts: err.attempts,
        } : {}),
      };
      engine.opaqueStickyPre = preHash;
      scheduleStructuredReprobe(preHash);
      return { response: opaqueUpdate(editLabel, timer, [`structured boot failed: ${err.message}`]) };
    }
    engine.preHash = preHash;
    setPreviewPolicy(sourceTate || engine.geometry?.writingDirection === 'tate');
    rebooted = true;
    for (const b of engine.blocks) {
      // A preamble edit needs an honest replay from block zero, but it must
      // not erase the last good provisional display while that replay is in
      // flight.  In particular, \title/\author/\date edits reboot the root;
      // \maketitle then takes the asynchronous exact-rescue path.  Clearing
      // its galley here replaced the whole title block with an empty
      // placeholder until the isolated compile landed.  Keep every old
      // galley as the stale-first display and mark every block dirty instead:
      // the foreground walk still re-typesets the complete document against
      // the new preamble, while rescue-only blocks can hold their clean old
      // pixels and swap in the new ones atomically.
      dirtySource.add(b.id);
      b.units = null;
    }
  }
  engine.lastPreamble = preamble;
  timer.lap('boot');

  const firstDirty = firstDirtyIndex(oldBlocks, engine.blocks, dirtySource, diff);
  // Checkpoint-suffix preservation (docs/10 §I2): boundaries outside the
  // edited window survive the edit. Prefix boundaries are exact; suffix
  // boundaries move by the window's index delta and are marked
  // volatile-stale — a job forked from one re-seeds counters/\prevdepth/
  // \if@nobreak from the orchestrator's stateVec (#volatilePrelude). Only
  // boundaries INSIDE the window die. Whether the suffix may be TRUSTED
  // is decided after the foreground walk (verdict): definition edits and
  // untracked-state leaks still kill and rebuild it, off the hot path.
  const preserved = preserveCheckpointSuffix({
    checkpoints: engine.checkpoints,
    renderHold: engine.renderHold,
    editHold: engine.editHold,
    pendingChain: engine.pendingChain,
    bounds: diff.bounds,
    dyingPids: engine.dyingPids,
  });
  engine.checkpoints = preserved.checkpoints;
  engine.renderHold = preserved.renderHold;
  engine.editHold = preserved.editHold;
  // /status diff: how many changed regions a source snapshot had and what
  // that cost in checkpoints (tex64-internal #96)
  if (diff.bounds.regions > 1 || preserved.died) {
    const stats = engine.diffStats ??= { updates: 0, multiRegion: 0, maxRegions: 0, kept: 0, died: 0, last: null };
    stats.updates++;
    if (diff.bounds.regions > 1) stats.multiRegion++;
    stats.maxRegions = Math.max(stats.maxRegions, diff.bounds.regions);
    stats.kept += preserved.kept;
    stats.died += preserved.died;
    stats.last = { regions: diff.bounds.regions, kept: preserved.kept, died: preserved.died, at: Date.now() };
  }

  // Pin before the walk can retire a newly materialized input or capture
  // owner. Finalization cannot recover a checkpoint that has already died.
  const pageRenderIds = physicalReplayReady(engine) ? [] : editPageRenderIds(engine.blocks, engine.pages, dirtySource);
  engine.foregroundRenderIds = rebooted || !dirtySource.size ? null : new Set([...dirtySource, ...pageRenderIds]);
  if (engine.foregroundRenderIds) {
    for (const [index, id] of engine.renderHold) {
      if (!engine.foregroundRenderIds.has(id)) engine.renderHold.delete(index);
    }
  }
  engine.editHold = rebooted ? [] : nextEditHold(firstDirty,
    [...dirtySource, ...pageRenderIds], engine.blocks, engine.editHold);

  return { text, diagnostics, oldBlocks, diff, dirtySource, firstDirty, rebooted };
}
