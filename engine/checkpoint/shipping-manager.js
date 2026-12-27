import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { ShippingChain, readsNoFile } from './shipping.js';
import { auxLabelValues, auxWithIncluded, shippingLabelSeed } from './shipping-seeds.js';
import { uniformCanonicalGeometry } from './canonical-arrival.js';
import { engineCheckpointOptions } from './checkpoint-selection.js';
import { sharedCheckpointBudget } from './checkpoint-retirement.js';

const RETRY_LIMIT = 3;
const TRANSIENT_CODES = new Set(['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE', 'ETIMEDOUT', 'ECONNRESET']);
const digest = (value) => createHash('sha256').update(String(value)).digest('hex');
const digestBytes = (value) => createHash('sha256').update(value).digest('hex');

export function usefulShippingCutoffMs(canonicalMs) {
  const measured = Number(canonicalMs);
  if (!Number.isFinite(measured) || measured <= 0) return 700;
  // A late replay is useful only while it still leaves a meaningful lead
  // over the last full compile. Bound the extra CPU even on very slow docs.
  return Math.max(700, Math.min(3000, measured - 500));
}

function relativeProjectPath(root, candidate) {
  if (!root || !candidate) return null;
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function insideReal(root, candidate) {
  try {
    return relativeProjectPath(realpathSync(root), realpathSync(candidate)) !== null;
  } catch {
    return false;
  }
}

function overlayFiles(overlayDir, dir = overlayDir, out = []) {
  if (!overlayDir || !dir) return out;
  let names;
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const full = path.join(dir, name);
    let stat;
    try { stat = lstatSync(full); } catch { continue; }
    if (stat.isDirectory()) overlayFiles(overlayDir, full, out);
    else if (stat.isFile()) out.push(full);
  }
  return out;
}

function includeSnapshot(engine) {
  const reached = new Set((engine.shippingIncludeTrace ?? [])
    .map((read) => typeof read?.actualPath === 'string' ? path.resolve(read.actualPath) : null)
    .filter(Boolean));
  return [...(engine.includes ?? new Map())]
    .filter(([name]) => reached.has(path.resolve(name)))
    .map(([name, value]) => [name, value?.mtime ?? null, digest(value?.text ?? '')])
    .sort(([a], [b]) => String(a).localeCompare(String(b)));
}

// A reader inside a line of other text. The trace holds the readers that are
// a paragraph of their own (the engine expands those); this one TeX follows
// alone, and a file it names by absolute path is read where it is, not from
// the chain's mirror of the project. The file's bytes are this revision's
// input all the same.
const embeddedNames = new Map(); // a file of the document -> { text, names }: scanned when its text changes
const embeddedFiles = new Map(); // a named file -> { mtimeMs, size, entry }

function embeddedFile(file) {
  try {
    const stat = statSync(file);
    const held = embeddedFiles.get(file);
    if (held && held.mtimeMs === stat.mtimeMs && held.size === stat.size) return held.entry;
    const bytes = readFileSync(file);
    const entry = Object.freeze({ hash: digestBytes(bytes), reads: !readsNoFile(bytes.toString('utf8')), real: realpathSync(file) });
    if (embeddedFiles.size > 256) embeddedFiles.clear();
    embeddedFiles.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, entry });
    return entry;
  } catch {
    return Object.freeze({ hash: null, reads: true, real: null });
  }
}

/** The files `text` (of the document's file `parent`) reads by absolute path from inside a line: [{ parent, file, hash, reads, real }]. */
function embeddedInputs(parent, text, trace) {
  let held = embeddedNames.get(parent);
  if (held?.text !== text) {
    // LaTeX reads a name ending in .tex as it stands; any other is looked up.
    const names = text.includes('\\input')
      ? [...text.matchAll(/\\input\s*\{([^{}\\#%]+)\}/g)].map((match) => match[1].trim())
        .filter((name) => path.isAbsolute(name) && name.endsWith('.tex'))
      : [];
    if (embeddedNames.size > 4096) embeddedNames.clear();
    embeddedNames.set(parent, held = { text, names });
  }
  if (!held.names.length) return [];
  const traced = new Set(trace.filter((read) => typeof read?.parentFile === 'string' && path.resolve(read.parentFile) === parent)
    .map((read) => path.resolve(read.actualPath)));
  return held.names.map((name) => path.resolve(name)).filter((file) => !traced.has(file))
    .map((file) => Object.freeze({ parent, file, ...embeddedFile(file) }));
}

/** Immutable identity for the exact input universe available to this engine. */
export function shippingInputSnapshot(engine, sourceRevision = engine.srcRev) {
  const source = engine.store.get(engine.file);
  const sourceHash = digest(source);
  const dependencyHash = digest(JSON.stringify(includeSnapshot(engine)));
  const executionProfileHash = digest(JSON.stringify({
    file: engine.file,
    docDir: engine.docDir,
    overlayDir: engine.overlayDir,
    workDir: engine.workDir,
    preHash: engine.preHash,
    path: process.env.PATH ?? '',
    texInputs: process.env.TEXINPUTS ?? '',
    luaInputs: process.env.LUAINPUTS ?? '',
    privatePdf: process.env.TDOM_SHIP_PRIVATE_PDF ?? '1',
  }));
  const identity = {
    sessionId: engine.shipSessionId,
    documentEpoch: engine.shipDocumentEpoch,
    sourceRevision,
    sourceHash,
    preHash: engine.preHash,
    dependencyHash,
    executionProfileHash,
    canonicalSeedId: engine.shipDesiredCanonicalId ?? null,
    canonicalSeedHash: engine.shipDesiredCanonicalHash ?? null,
  };
  return {
    ...identity,
    snapshotId: digest(JSON.stringify(identity)),
  };
}

/** Exact bytes and static read evidence used by one shipping revision. */
export function shippingInputState(engine, projectInputChanges = null, sourceRevision = engine.srcRev) {
  const dependencies = [];
  const embedded = [];
  const trace = Array.isArray(engine.shippingIncludeTrace) ? engine.shippingIncludeTrace : [];
  const reached = new Set(trace
    .map((read) => typeof read?.actualPath === 'string' ? path.resolve(read.actualPath) : null)
    .filter(Boolean));
  for (const [actualName, value] of engine.includes ?? []) {
    const actualPath = path.resolve(actualName);
    // includes is a cross-update cache. Only inputs reached by the current
    // expansion belong to this revision; otherwise old bytes can shadow a
    // now-unreferenced on-disk file in the private shipping mirror.
    if (!reached.has(actualPath)) continue;
    const projectPath = relativeProjectPath(engine.docDir, actualPath);
    const readPath = path.resolve(value?.readPath ?? actualPath);
    const overlayPath = relativeProjectPath(engine.overlayDir, readPath);
    const readPathSafe = projectPath !== null && (
      overlayPath !== null
        ? overlayPath === projectPath && insideReal(engine.overlayDir, readPath)
        : readPath === actualPath && insideReal(engine.docDir, actualPath)
    );
    const bytes = Buffer.from(String(value?.text ?? ''), 'utf8');
    embedded.push(...embeddedInputs(actualPath, String(value?.text ?? ''), trace));
    dependencies.push(Object.freeze({
      actualPath,
      projectPath,
      readPath,
      readPathSafe,
      bytes,
      hash: digestBytes(bytes),
      reads: trace.filter((read) => typeof read?.actualPath === 'string' &&
          path.resolve(read.actualPath) === actualPath)
        .map((read) => Object.freeze({ ...read })),
    }));
  }
  dependencies.sort((a, b) => String(a.projectPath).localeCompare(String(b.projectPath)));
  embedded.sort((a, b) => `${a.parent}\n${a.file}`.localeCompare(`${b.parent}\n${b.file}`));

  const mirror = new Map();
  for (const full of overlayFiles(engine.overlayDir)) {
    const projectPath = relativeProjectPath(engine.overlayDir, full);
    if (!projectPath || !insideReal(engine.overlayDir, full)) continue;
    try { mirror.set(projectPath, readFileSync(full)); } catch { /* a later mutation will refresh */ }
  }
  for (const dependency of dependencies) {
    if (dependency.readPathSafe && dependency.projectPath) mirror.set(dependency.projectPath, dependency.bytes);
  }

  const normalizeChanges = (items) => (Array.isArray(items) ? items : []).map((item) => {
    const raw = String(item);
    const absolute = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(engine.docDir, raw);
    return { raw: absolute, projectPath: relativeProjectPath(engine.docDir, absolute) };
  });
  const changes = projectInputChanges === null ? null : Object.freeze({
    changed: normalizeChanges(projectInputChanges.changed),
    removed: normalizeChanges(projectInputChanges.removed),
    unknown: projectInputChanges.unknown === true,
  });
  return Object.freeze({
    source: engine.store.get(engine.file),
    sourceFile: path.resolve(engine.docDir, engine.file),
    docDir: path.resolve(engine.docDir),
    identity: shippingInputSnapshot(engine, sourceRevision),
    dependencies: Object.freeze(dependencies),
    embedded: Object.freeze(embedded),
    mirrorEntries: Object.freeze([...mirror].map(([projectPath, bytes]) =>
      Object.freeze({ projectPath, bytes: Buffer.from(bytes), hash: digestBytes(bytes) }))),
    changes,
  });
}

function retryState(engine) {
  return engine.shipRetry;
}

function failureFingerprint(failureClass, snapshot) {
  const transient = failureClass === 'transient-resource';
  const scope = transient
    ? `${snapshot.documentEpoch}:${snapshot.executionProfileHash}`
    : snapshot.snapshotId;
  return `${failureClass}:${scope}`;
}

export function beginShippingAttempt(engine, chain, snapshot) {
  const retry = retryState(engine);
  const attempt = Object.freeze({
    bootAttemptId: retry.nextAttemptId++,
    chainId: chain.chainId,
    ...snapshot,
  });
  chain.bootAttempt = { ...attempt, settled: false };
  chain.retryState = retry;
  retry.state = 'booting';
  retry.activeAttemptId = attempt.bootAttemptId;
  retry.activeChainId = attempt.chainId;
  retry.desiredSnapshot = snapshot.snapshotId;
  retry.lastOutcome = 'boot-started';
  retry.recoveryReason = 'baseline-attempt-started';
  return attempt;
}

function snapshotsMatch(a, b) {
  return a.sessionId === b.sessionId &&
    a.documentEpoch === b.documentEpoch &&
    a.sourceRevision === b.sourceRevision &&
    a.sourceHash === b.sourceHash &&
    a.preHash === b.preHash &&
    a.dependencyHash === b.dependencyHash &&
    a.executionProfileHash === b.executionProfileHash &&
    a.canonicalSeedId === b.canonicalSeedId &&
    a.canonicalSeedHash === b.canonicalSeedHash &&
    a.snapshotId === b.snapshotId;
}

// A behind baseline is never published for the new revision. If one
// included file changed during boot, pass the pending edit to resume(),
// which checks its actual bytes, read path and checkpoint before replay.
function canCatchUpBaseline(current, attempt, pending) {
  if (current.sessionId !== attempt.sessionId || current.documentEpoch !== attempt.documentEpoch ||
      current.preHash !== attempt.preHash || current.executionProfileHash !== attempt.executionProfileHash) return false;
  if (current.dependencyHash === attempt.dependencyHash) return true;
  const changes = pending?.projectInputChanges;
  return current.sourceRevision > attempt.sourceRevision && current.sourceHash === attempt.sourceHash &&
    changes?.unknown === false && changes.changed?.length === 1 && !changes.removed?.length;
}

// A replay certifies a fixed physical page sequence until a new baseline opens.
export function shippingPageCountChanged(chain, generation) {
  const before = chain?.baselinePages;
  const after = generation?.pageCount;
  return Number.isSafeInteger(before) && before > 0 &&
    Number.isSafeInteger(after) && after > 0 && before !== after;
}

// Both a newly arrived PDF and a baseline finishing after an undo may
// discover the exact seeds for the current physical page sequence.
export function requestCanonicalBaseline(engine, generation, queueShipBoot) {
  if (!engine.shipping || engine.shipIdleRetired || !generation?.seedFiles ||
      generation !== engine.canonical.last || generation.rev !== engine.srcRev ||
      generation.inputEpoch !== engine.canonical.inputEpoch || generation.id === engine.shipDesiredCanonicalId) {
    return false;
  }
  engine.shipDesiredCanonicalId = generation.id;
  engine.shipDesiredCanonicalHash = generation.pdfHash ?? null;
  engine.shipBootedFor = null;
  queueShipBoot();
  return true;
}

// A complete replay wrote outputs the certified run did not (a heading or a
// labelled object on another page): every later replay of this chain is
// refused against the same outputs. The converged compile of the source
// that moved them is the chain's next baseline, arrived or still to come
// (EngineV3#onCanonical).
function rebaseOnMovedOutputs(engine, queueShipBoot) {
  const authority = engine.canonical?.last;
  return !!authority && authority.rev === engine.srcRev &&
    engine.canonical.sourceMatches(engine.store.get(engine.file)) &&
    requestCanonicalBaseline(engine, authority, queueShipBoot);
}

function restoreCurrentPagination(engine, chain, queueShipBoot) {
  const authority = engine.canonical?.last;
  return shippingPageCountChanged(chain, authority) && authority.rev === engine.srcRev &&
    engine.canonical.sourceMatches(engine.store.get(engine.file)) &&
    requestCanonicalBaseline(engine, authority, queueShipBoot);
}

/** A gen-0 baseline of the current chain is still being built or validated. */
export function shippingBaselineInFlight(engine) {
  const retry = engine.shipRetry;
  return !!engine.shipping && !engine.shipStale && !engine.shipping.err &&
    engine.shipBootedFor === engine.preHash &&
    retry?.activeAttemptId != null && retry.activeChainId === engine.shipping.chainId &&
    (!engine.shipping.info?.().baselineReady || engine.shipHeldBaseline?.chain === engine.shipping);
}

/**
 * Settle a finished baseline, or leave it for the end of the update in
 * flight. From the key until its update ends, the store (or the include
 * cache) holds the typed text and engine.srcRev is still the revision before
 * it. Settled in between, the baseline was replayed to the typed text under
 * the old revision: its wave came in after the update had made the text the
 * next revision and was dropped as an old one, and asking again with the same
 * text answered 'unchanged', so nothing but the next compile brought the
 * exact pages (5-9 s instead of 0.2 s). For a key in an included file the
 * chain, whose evidence of the change comes with the end of the update, was
 * thrown away. Until it is settled the baseline counts as in flight: the
 * update leaves its text and its evidence for it (shipUpdate).
 */
export function releaseHeldBaseline(engine) {
  const held = engine.shipHeldBaseline;
  if (!held) return;
  if (!engine.closed && held.chain === engine.shipping && (engine.sourceUpdating || engine.keystrokePending > 0)) return;
  engine.shipHeldBaseline = null;
  if (!engine.closed) held.settle();
}

function clearActive(retry, attempt) {
  if (retry.activeAttemptId !== attempt.bootAttemptId || retry.activeChainId !== attempt.chainId) return false;
  retry.activeAttemptId = null;
  retry.activeChainId = null;
  return true;
}

function recordFailure(engine, attempt, failureClass, error = null) {
  const retry = retryState(engine);
  const fingerprint = failureFingerprint(failureClass, attempt);
  retry.consecutiveFailures = retry.lastFailureFingerprint === fingerprint
    ? retry.consecutiveFailures + 1
    : 1;
  retry.lastFailureClass = failureClass;
  retry.lastFailureFingerprint = fingerprint;
  retry.lastOutcome = 'failed';
  retry.recoveryReason = `baseline-failed-${failureClass}`;
  retry.state = retry.consecutiveFailures >= RETRY_LIMIT ? 'blocked-same-input' : 'idle';
  if (failureClass === 'transient-resource') {
    const backoff = [800, 2_000, 5_000][Math.min(2, retry.consecutiveFailures - 1)];
    retry.cooldownUntil = Date.now() + backoff;
    retry.state = 'cooldown';
  } else {
    retry.cooldownUntil = 0;
  }
  clearActive(retry, attempt);
  engine.shipBootTries = retry.consecutiveFailures;
  engine.diagnostics.push(
    `shipping baseline failed (${failureClass}, ${retry.consecutiveFailures}/${RETRY_LIMIT})` +
    (error ? `: ${error}` : '')
  );
}

function neutralAttempt(engine, attempt, reason) {
  const retry = retryState(engine);
  if (!clearActive(retry, attempt)) return;
  retry.state = 'idle';
  retry.lastOutcome = reason;
  retry.recoveryReason = reason;
  engine.shipBootTries = retry.consecutiveFailures;
}

/** Settle one gen-0 outcome exactly once, with no await inside the CAS. */
export function settleShippingBaseline(engine, chain, event, queueShipBoot = () => {}, catchUp = () => {}) {
  const attempt = chain.bootAttempt;
  if (!attempt || event.bootAttemptId !== attempt.bootAttemptId || event.chainId !== attempt.chainId) {
    engine.diagnostics.push('shipping: baseline callback identity mismatch');
    return { outcome: 'identity-mismatch' };
  }
  if (attempt.settled) {
    engine.diagnostics.push(`shipping: baseline callback duplicate (${attempt.bootAttemptId})`);
    return { outcome: 'duplicate' };
  }
  attempt.settled = true;

  const retry = retryState(engine);
  const isActive = retry.activeAttemptId === attempt.bootAttemptId &&
    retry.activeChainId === attempt.chainId;
  const current = shippingInputSnapshot(engine);
  const eventMatchesAttempt = snapshotsMatch(event, attempt) && event.baselineGeneration === 0;
  const currentMatchesAttempt = snapshotsMatch(current, attempt);
  const currentChain = chain === engine.shipping;

  if (!isActive || !currentChain || !eventMatchesAttempt) {
    engine.diagnostics.push(`shipping: stale baseline outcome ignored (${attempt.bootAttemptId})`);
    return { outcome: 'stale' };
  }

  if (event.outcome === 'CERTIFIED' && event.pdfCertificateId && currentMatchesAttempt && !engine.shipStale) {
    clearActive(retry, attempt);
    retry.state = 'ready';
    retry.consecutiveFailures = 0;
    retry.lastOutcome = 'certified-current';
    retry.lastFailureClass = null;
    retry.lastFailureFingerprint = null;
    retry.cooldownUntil = 0;
    retry.lastCertifiedSnapshot = attempt.snapshotId;
    retry.desiredSnapshot = attempt.snapshotId;
    retry.recoveryReason = 'baseline-certified-current-reset';
    engine.shipBootTries = 0;
    engine.diagnostics.push(`shipping: baseline certified current (${attempt.bootAttemptId})`);
    return { outcome: 'certified-current' };
  }

  if (event.outcome === 'CERTIFIED' && event.pdfCertificateId && currentChain && !engine.shipStale &&
      !currentMatchesAttempt && canCatchUpBaseline(current, attempt, engine.shipPendingInputChanges)) {
    // Edits landed while the baseline was being built. Its pages are exact
    // for the source it booted with; replay forward like any keystroke
    // instead of discarding it (under continuous typing every baseline used
    // to be superseded and the chain never became usable).
    clearActive(retry, attempt);
    retry.state = 'ready';
    retry.consecutiveFailures = 0;
    retry.lastOutcome = 'certified-behind';
    retry.lastFailureClass = null;
    retry.lastFailureFingerprint = null;
    retry.cooldownUntil = 0;
    retry.lastCertifiedSnapshot = attempt.snapshotId;
    retry.recoveryReason = 'baseline-certified-replay-forward';
    engine.shipBootTries = 0;
    engine.diagnostics.push(`shipping: baseline certified behind the source (${attempt.bootAttemptId}) — replaying forward`);
    catchUp();
    return { outcome: 'certified-behind' };
  }

  if (event.outcome === 'CERTIFIED' && (!currentMatchesAttempt || !currentChain)) {
    neutralAttempt(engine, attempt, 'baseline-certified-superseded-neutral');
    queueShipBoot();
    return { outcome: 'certified-superseded' };
  }

  if (event.outcome === 'CERTIFIED' && engine.shipStale) {
    recordFailure(engine, attempt, 'label-divergence');
    queueShipBoot();
    return { outcome: 'failed-label-divergence' };
  }

  if (!currentMatchesAttempt) {
    neutralAttempt(engine, attempt, 'baseline-attempt-superseded-neutral');
    queueShipBoot();
    return { outcome: 'superseded' };
  }

  recordFailure(engine, attempt, event.failureClass ?? 'baseline-failure', event.error ?? null);
  return { outcome: 'failed' };
}

function classifyBootError(error) {
  return TRANSIENT_CODES.has(error?.code) ? 'transient-resource' : 'boot-exception';
}

export function shippingBootDelay(engine) {
  const retry = retryState(engine);
  const current = shippingInputSnapshot(engine);
  retry.desiredSnapshot = current.snapshotId;
  const currentFingerprint = retry.lastFailureClass
    ? failureFingerprint(retry.lastFailureClass, current)
    : null;
  if (retry.consecutiveFailures >= RETRY_LIMIT &&
      currentFingerprint === retry.lastFailureFingerprint &&
      retry.lastFailureClass !== 'transient-resource') {
    retry.state = 'blocked-same-input';
    retry.recoveryReason = 'boot-blocked-same-input-fingerprint';
    return null;
  }
  const remaining = retry.cooldownUntil - Date.now();
  if (retry.lastFailureClass === 'transient-resource' && remaining > 0) {
    retry.state = 'cooldown';
    retry.recoveryReason = 'boot-transient-cooldown';
    return Math.max(800, remaining);
  }
  if (retry.consecutiveFailures >= RETRY_LIMIT && currentFingerprint !== retry.lastFailureFingerprint) {
    retry.state = 'half-open';
    retry.recoveryReason = 'boot-half-open-input-changed';
  }
  return 800;
}

const READER_QUIET_MS = 600;

/**
 * Where the next key is expected is known between keystrokes: the caret
 * the editor reported (warmEditOffset), or else the page in sight
 * (warmPage). Once nothing has been typed for a moment and no compile of
 * the document is under way, the chain leaves a process just before that
 * place (ShippingChain plantBeforeOffset / plantBeforeRootUnit /
 * plantBefore), so the first key typed there replays from that page.
 */
export function plantForReader(engine) {
  clearTimeout(engine.shipPlantTimer);
  engine.shipPlantTimer = null;
  const chain = engine.shipping;
  if (!chain?.plantBefore || engine.closed || !(engine.shipCaret || Number.isInteger(engine.viewPage))) return;
  engine.shipPlantTimer = setTimeout(() => {
    engine.shipPlantTimer = null;
    if (engine.closed || engine.shipping !== chain || engine.updating || engine.shipStale || engine.shipDeferred) return;
    if (engine.canonical?.running || engine.canonical?.pendingJob) return;
    const caret = engine.shipCaret;
    if (caret && caret.srcRev === engine.srcRev && chain.source === engine.getSource()) {
      if (caret.unit) chain.plantBeforeRootUnit(caret.unit);
      else chain.plantBeforeOffset(caret.offset);
    } else {
      chain.plantBefore(engine.viewPage);
    }
  }, READER_QUIET_MS);
  engine.shipPlantTimer.unref?.();
}

export function makeShippingChain(engine, queueShipBoot) {
  const chain = new ShippingChain({
    workDir: path.join(engine.workDir, 'ship'),
    sourceDir: engine.sourceDir,
    docDir: engine.docDir,
    overlayDir: engine.overlayDir,
    checkpointBudget: () => sharedCheckpointBudget({
      maxCheckpoints: engine.maxCheckpoints,
      checkpoints: engine.checkpoints,
      ...engineCheckpointOptions(engine),
      currentJob: engine.currentJob,
      activeResidentRenders: engine.activeResidentRenderCheckpoints,
    }).shippingLimit,
    waveCutoffMs: () => usefulShippingCutoffMs(engine.canonical?.typesetEstimateMs?.() ?? engine.canonical?.info?.().ms),
    pageGeometry: () => !uniformCanonicalGeometry(engine.canonical?.info?.()),
    readerPage: () => (Number.isInteger(engine.viewPage) ? engine.viewPage : null),
  });
  chain.onCertified = () => plantForReader(engine);
  // A replay started with its key (shipUpdate, early) may report before the
  // update that makes the key a revision has finished: what it reports is
  // handed on when that revision exists.
  const heldForItsRevision = (gen, deliver) => {
    const early = engine.shipEarly;
    if (!early || early.chain !== chain || early.gen !== gen ||
        engine.shipGenRev.get(gen) !== engine.srcRev + 1) return false;
    early.held.push(deliver);
    return true;
  };
  chain.onWave = (wave) => {
    if (heldForItsRevision(wave.gen, () => chain.onWave(wave))) return;
    if (engine.shipStale || chain !== engine.shipping ||
        engine.shipGenSnapshot.get(wave.gen) !== wave.snapshotId ||
        engine.shipDesiredInputSnapshot !== wave.snapshotId ||
        engine.shipGenRev.get(wave.gen) !== engine.srcRev) return;
    // The renderer's atomic batch gate needs the complete immutable-wave
    // envelope.  Dropping deadlineAt used to turn setTimeout(NaN) into an
    // immediate cancellation even though the native PDF had certified in
    // time, making the UI wait for the seven-second canonical audit.
    engine.shipOutputsMoved = false; // (the text is one the chain's outputs stand for again)
    engine.onShipWave?.({ ...wave, srcRev: engine.shipGenRev.get(wave.gen) ?? 0 });
  };
  // The pages around the reader, shown ahead of the wave of their
  // generation (ShippingChain #settleCut): the paper of this text on those
  // pages alone. The wave, or the compile, brings the others.
  chain.onCutWave = (wave) => {
    if (heldForItsRevision(wave.gen, () => chain.onCutWave(wave))) return;
    if (engine.shipStale || chain !== engine.shipping ||
        engine.shipGenSnapshot.get(wave.gen) !== wave.snapshotId ||
        engine.shipDesiredInputSnapshot !== wave.snapshotId ||
        engine.shipGenRev.get(wave.gen) !== engine.srcRev) return;
    engine.onShipWave?.({ ...wave, srcRev: engine.srcRev, partial: true });
  };
  // A replay a newer key overtook shows the paper of the text it read: of
  // the revision it was started for, which the viewer may have passed
  // (web/app.js `ship-wave` decides what an older paper may still replace).
  chain.onOvertakenWave = (wave) => {
    const rev = engine.shipGenRev.get(wave.gen);
    if (engine.shipStale || chain !== engine.shipping || rev === undefined || rev > engine.srcRev ||
        engine.shipGenSnapshot.get(wave.gen) !== wave.snapshotId) return;
    engine.onShipWave?.({ ...wave, srcRev: rev, overtaken: true });
  };
  chain.onLabel = ({ key, val }) => {
    const written = engine.shipAuxLabelValues?.get(key);
    if (written?.length > 1) {
      // A label the production aux defines several times (beamer overlays,
      // \againframe) is reported once per definition. Any value that
      // production also wrote is expected; comparing each report with one
      // seed made the reseed oscillate between them (#76).
      if (!written.includes(String(val)) && !engine.shipStale) {
        engine.shipStale = true;
        engine.diagnostics.push(`shipping: label ${key} left its written values (${val}) — reseeding`);
        queueShipBoot();
      }
      return;
    }
    const known = engine.labelTable.get(key);
    const seeded = engine.shipLabelOverrides.get(key) ?? known;
    if (seeded !== undefined && String(seeded) !== String(val)) {
      // backward effect: a label value the seeds promised has moved —
      // EARLIER pages may print stale numbers. Record the SHIP-observed
      // truth and reboot with corrected seeds (bounded: a divergence the
      // reseed cannot absorb must not loop). Until then the cold
      // canonical owns the display truth. The stale run keeps harvesting:
      // every later divergence lands in the overrides too, so one reboot
      // converges instead of relearning one label per boot.
      engine.shipLabelOverrides.set(key, val);
      if (!engine.shipStale) {
        engine.shipStale = true;
        engine.diagnostics.push(`shipping: label ${key} diverged (${seeded} -> ${val}) — reseeding`);
        queueShipBoot();
      }
    } else if (seeded === undefined) {
      engine.shipLabelOverrides.set(key, val);
    }
  };
  chain.onWaveOutcome = (event) => {
    const { gen, outcome, reason, pagination } = event;
    if (heldForItsRevision(gen, () => chain.onWaveOutcome(event))) return;
    if (chain !== engine.shipping || engine.shipGenRev.get(gen) !== engine.srcRev) return;
    if (outcome === 'overdue') {
      // (the replay goes on, and its wave is shown if it comes first)
      engine.canonical?.releaseAuthorityDeferral?.();
      return;
    }
    if (outcome !== 'rejected') return;
    const repaginated = reason === 'page-count-changed' && !engine.shipStale &&
      chain.acceptedSnapshotId && chain.acceptedSnapshotId === engine.shipDesiredInputSnapshot &&
      engine.shipGenSnapshot.get(gen) === chain.acceptedSnapshotId;
    const outputsMoved = reason === 'output-manifest-changed' && !engine.shipStale &&
      chain.acceptedSnapshotId && chain.acceptedSnapshotId === engine.shipDesiredInputSnapshot &&
      engine.shipGenSnapshot.get(gen) === chain.acceptedSnapshotId;
    if (repaginated) engine.canonical?.noteRepagination?.(engine.srcRev, pagination);
    if (outputsMoved) {
      engine.shipOutputsMoved = true;
      engine.canonical?.noteOutputsMoved?.(engine.srcRev, event.outputs ?? null);
    }
    engine.canonical?.releaseAuthorityDeferral?.();
    if (repaginated && restoreCurrentPagination(engine, chain, queueShipBoot)) return;
    if (outputsMoved && rebaseOnMovedOutputs(engine, queueShipBoot)) return;
    if ((repaginated || outputsMoved) &&
        (engine.previewPolicy === 'canonical-anchor' || engine.previewPolicy === 'shipping-exact')) {
      engine.onShipRepaginated?.(engine.srcRev);
    }
  };
  // (page numbers a replay moved and the chain took for its own: the next
  // compile of that revision starts from them)
  chain.onRebased = ({ gen, outputs }) => {
    const rev = engine.shipGenRev.get(gen);
    if (chain === engine.shipping && rev !== undefined) engine.canonical?.noteOutputsMoved?.(rev, outputs, false);
  };
  // (the pages that read the contents files are still being set again:
  // the compile of this text is no longer left for later)
  chain.onContentsOverdue = () => {
    if (chain !== engine.shipping) return;
    engine.canonical?.noteOutputsMoved?.(engine.srcRev, null);
    engine.canonical?.releaseAuthorityDeferral?.();
  };
  chain.retryState = engine.shipRetry;
  chain.onBaselineOutcome = (event) => {
    const settle = () => settleShippingBaseline(engine, chain, event, queueShipBoot, () => {
      const pending = engine.shipPendingInputChanges;
      engine.shipPendingInputChanges = null;
      if (restoreCurrentPagination(engine, chain, queueShipBoot)) return;
      shipUpdate(engine, engine.store.get(engine.file), pending?.projectInputChanges ?? null, queueShipBoot);
    });
    engine.shipHeldBaseline = { chain, settle };
    releaseHeldBaseline(engine);
  };
  return chain;
}

export async function bootShipping(engine, { rootOnly = false, makeShipping, paginateNow, computeToc, shipUpdate }) {
  if (!engine.shipping || engine.mode !== 'structured' || engine.shipBooting || engine.closed) return;
  engine.shipBooting = true;
  // shipUpdate only populates this while shipBooting is true. Reset it
  // before the first await so a mutation arriving during close/open cannot
  // be erased by the boot that it supersedes.
  engine.shipPendingInputChanges = null;
  let begun = null;
  try {
    const text = engine.store.get(engine.file);
    const sourceGeneration = engine.canonical.sourceMatches(text)
      ? engine.canonical.last
      : null;
    const canonicalGeneration = sourceGeneration &&
      (!Number.isInteger(engine.canonical.inputEpoch) ||
        sourceGeneration.inputEpoch === engine.canonical.inputEpoch)
      ? sourceGeneration
      : null;
    // Never certify a fast lineage from the resident paginator's inferred
    // TOC/labels.  Those are useful for provisional layout, but they are not
    // the production aux fixpoint: an untouched prefix page can otherwise
    // retain stale page numbers forever.  The cold canonical remains visible
    // until one converged generation supplies the exact aux family.
    if (!canonicalGeneration?.seedFiles) {
      const retry = retryState(engine);
      retry.state = 'waiting-canonical';
      retry.lastOutcome = 'waiting-canonical-seed';
      retry.recoveryReason = 'canonical-seed-required';
      engine.shipBootedFor = null;
      return;
    }
    engine.shipDesiredCanonicalId = canonicalGeneration.id;
    engine.shipDesiredCanonicalHash = canonicalGeneration.pdfHash ?? null;
    // Capture every source-dependent boot input in one synchronous epoch.
    // close() and open() are both await boundaries; consulting the live
    // engine after either one could pair old root bytes with new child bytes,
    // revision, preamble hash, or canonical seeds.
    const inputState = shippingInputState(engine, null);
    const snapshot = inputState.identity;
    const prov = paginateNow();
    const labelSeed = shippingLabelSeed(
      engine.pages,
      engine.blockLabelIdx,
      engine.labelTable,
      engine.shipLabelOverrides
    );
    const toc = computeToc(prov);
    const seedFiles = canonicalGeneration.seedFiles;
    const includedAux = canonicalGeneration.includedAux;
    engine.shipAuxLabelValues = auxLabelValues(
      auxWithIncluded(seedFiles.aux, (name) => includedAux?.[name] ?? null));
    engine.shipDesiredInputSnapshot = snapshot.snapshotId;
    if (engine.shipBootedFor !== null || engine.shipping.rootPeer || engine.shipping.disposed) {
      // a previous run exists: replace the whole instance (its net server
      // and process tree die with it). Detach it synchronously so a delayed
      // callback cannot publish or settle as current during the close await.
      const previous = engine.shipping;
      engine.shipping = makeShipping();
      await previous.close().catch(() => {});
      // engine.close() during that wait closed the chain made above, which
      // has started nothing yet: the boot ends with the engine
      if (engine.closed) return;
    }
    engine.shipStale = false;
    engine.shipOutputsMoved = false;
    engine.shipGenRev.clear();
    engine.shipGenSnapshot?.clear();
    engine.shipGenRev.set(0, snapshot.sourceRevision);
    engine.shipGenSnapshot?.set(0, snapshot.snapshotId);
    const chain = engine.shipping;
    const attempt = beginShippingAttempt(engine, chain, snapshot);
    begun = { chain, attempt };
    await engine.shipping.open(inputState.source, {
      rootOnly,
      labelSeed,
      contents: toc.contents,
      seedFiles,
      includedAux,
      baselineIdentity: attempt,
      inputState,
    });
    engine.shipBootedFor = snapshot.preHash;
  } catch (err) {
    if (err?.shippingClosed) {
      // Closed while it opened (the engine's close, a retire, a teardown or
      // a document reset), so it started nothing: not a failed baseline. Let
      // the attempt go so the boot timer does not wait on it.
      if (begun && !begun.chain.bootAttempt?.settled) {
        begun.chain.bootAttempt.settled = true;
        neutralAttempt(engine, begun.attempt, 'baseline-attempt-chain-closed');
      }
      engine.shipBootedFor = null;
      return;
    }
    engine.diagnostics.push('shipping boot failed: ' + err.message);
    const chain = engine.shipping;
    const attempt = chain?.bootAttempt;
    if (attempt && !attempt.settled) {
      settleShippingBaseline(engine, chain, {
        ...attempt,
        chainId: chain.chainId,
        baselineGeneration: 0,
        outcome: 'FAILED',
        failureClass: classifyBootError(err),
        error: err.message,
      }, () => {});
    }
    engine.shipBootedFor = null;
  } finally {
    engine.shipBooting = false;
    const pending = engine.shipPendingInputChanges;
    engine.shipPendingInputChanges = null;
    if (pending && !engine.closed) shipUpdate(pending.text, pending.projectInputChanges);
    // The grid pass (docs/03) waits out the bootstrap; wake it now.
    void engine.maintainGrid?.();
  }
}

export function queueShipBoot(engine, bootShipping) {
  if (!engine.shipping) return;
  // On first open the native paper may be waiting only for the converged
  // aux files. Once those exact seeds arrive, wake the scheduled boot now.
  const seed = engine.canonical?.last;
  const firstSeed = !engine.shipping.rootPeer && !engine.shipRetry.lastCertifiedSnapshot;
  const repaginated = engine.shipping.done && shippingPageCountChanged(engine.shipping, seed);
  const wakeNow = engine.previewPolicy !== 'structured' && !engine.shipBooting && (firstSeed || repaginated) &&
    !engine.shipRetry.lastFailureClass && seed?.seedFiles && seed.id === engine.shipDesiredCanonicalId &&
    seed.rev === engine.srcRev && seed.inputEpoch === engine.canonical.inputEpoch &&
    engine.canonical.sourceMatches(engine.store.get(engine.file));
  if (engine.shipBootTimer && !wakeNow) return;
  const initialDelay = shippingBootDelay(engine);
  if (initialDelay === null) return;
  const arm = (delay = 800) => {
    engine.shipBootTimer = setTimeout(() => {
      engine.shipBootTimer = null;
      // a stale-but-running run is a TRUTH HARVESTER: every divergent
      // label it reports lands in shipLabelOverrides, so ONE reboot with
      // the complete truth converges. Killing it at the first divergence
      // would relearn one label per boot and exhaust the budget.
      if (engine.shipping && !engine.shipping.done && engine.shipping.rootPeer?.alive && !engine.shipping.err) {
        arm();
        return;
      }
      if (engine.shipRetry?.activeAttemptId !== null) {
        arm(50); // gen-0 PDF validation callback has not settled yet
        return;
      }
      const nextDelay = shippingBootDelay(engine);
      if (nextDelay === null) return;
      if (nextDelay > 800) {
        arm(nextDelay);
        return;
      }
      bootShipping().catch(() => {});
    }, delay);
    engine.shipBootTimer.unref?.();
  };
  if (wakeNow) clearTimeout(engine.shipBootTimer);
  arm(wakeNow ? 0 : initialDelay);
}

/**
 * Hot-path hook: cheap (a unit diff + one socket line).
 *
 * `early`: called with the key, before the update that makes this text a
 * source revision has set its block (engine-v3.js #updateInner). Only a
 * plain replay is started then; it is bound to the revision the update is
 * about to become, and what it reports before that revision exists is held
 * (heldForItsRevision) until the update calls here again with the same text.
 */
export function shipUpdate(engine, text, projectInputChanges, queueShipBoot, early = false) {
  const started = engine.shipEarly;
  engine.shipEarly = null;
  if (!engine.shipping || engine.mode !== 'structured') return;
  if (early && (engine.shipBooting || shippingBaselineInFlight(engine) || engine.shipDisabledFor === engine.preHash ||
      engine.shipBootedFor !== engine.preHash || engine.shipStale || engine.shipping.err)) return;
  // Booting, or the gen-0 baseline is still being built: hold the newest
  // input. The baseline's settlement replays forward to it; asking for a
  // reboot here would discard the baseline as soon as it certifies.
  if (engine.shipBooting || shippingBaselineInFlight(engine)) {
    // Root bytes alone cannot detect an included-file edit. Preserve the
    // latest explicit input evidence until this boot has installed its own
    // immutable mirror, then converge or replace it.
    const inputState = shippingInputState(engine, projectInputChanges);
    engine.shipDesiredInputSnapshot = inputState.identity.snapshotId;
    engine.shipPendingInputChanges = { text, projectInputChanges };
    engine.canonical?.releaseAuthorityDeferral?.();
    return;
  }
  if (
    engine.shipping.err?.message?.startsWith('pdf-opened-at-root') &&
    engine.shipBootedFor === engine.preHash &&
    engine.shipDisabledFor !== engine.preHash
  ) {
    // hyperref-class document: the per-page lazy-open scheme cannot work;
    // the cold canonical owns the display. Disabled PER PREAMBLE — a
    // preamble edit (or another document) gets a fresh chance.
    engine.shipDisabledFor = engine.preHash;
    engine.diagnostics.push('shipping disabled for this preamble: ' + engine.shipping.err.message);
  }
  if (engine.shipDisabledFor === engine.preHash) return;
  if (engine.shipBootedFor !== engine.preHash || engine.shipStale || engine.shipping.err) {
    queueShipBoot();
    engine.canonical?.releaseAuthorityDeferral?.();
    return;
  }
  // (with the key: the input of the revision this update is about to become)
  const inputState = shippingInputState(engine, projectInputChanges, engine.srcRev + (early ? 1 : 0));
  // This is the newest requested input universe even when it cannot use the
  // current lineage. It prevents a delayed prior wave from publishing while
  // the conservative canonical/baseline path takes over.
  engine.shipDesiredInputSnapshot = inputState.identity.snapshotId;
  // (the replay of this very text is already running: started with its key)
  const running = !early && !!started && started.chain === engine.shipping && started.gen === engine.shipping.gen &&
    started.text === text && started.snapshotId === inputState.identity.snapshotId;
  const r = running ? { mode: 'resumed' } : engine.shipping.resume(text, inputState);
  if (early) {
    if (r.mode !== 'resumed') return; // the update asks again and acts on the answer
    engine.shipGenRev.set(engine.shipping.gen, engine.srcRev + 1);
    engine.shipGenSnapshot?.set(engine.shipping.gen, inputState.identity.snapshotId);
    engine.shipEarly = {
      chain: engine.shipping, gen: engine.shipping.gen, text, snapshotId: inputState.identity.snapshotId, held: [],
    };
    return;
  }
  if (r.mode === 'resumed') {
    engine.shipGenRev.set(engine.shipping.gen, engine.srcRev);
    engine.shipGenSnapshot?.set(engine.shipping.gen, inputState.identity.snapshotId);
    if (running) for (const deliver of started.held) deliver();
  } else if (r.mode === 'unchanged') {
    engine.shipGenRev.set(engine.shipping.gen, engine.srcRev);
    engine.shipGenSnapshot?.set(engine.shipping.gen, inputState.identity.snapshotId);
    engine.canonical?.releaseAuthorityDeferral?.();
  } else if (r.mode === 'reboot-needed') {
    engine.diagnostics.push(`shipping: replay needs a new baseline (${r.reason ?? 'no checkpoint before the edit'})`);
    queueShipBoot();
    engine.canonical?.releaseAuthorityDeferral?.();
  }
}
