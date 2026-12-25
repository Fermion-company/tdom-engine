import { replayAhead, restoredJobs } from './reopen-run.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { awaitWaiter, rejectWaiter } from './waiters.js';
import { paragraphEdits, locateParagraph } from './reopen-paragraph.js';
import { trace } from './reopen-trace.js';

// A detached JOB never consumes checkpoint zero, gets no continuation and
// cannot preempt the walk. The only shared state is the daemon reply table.
export async function paragraphJob(engine, root, body, signal) {
  const id = 'reopen-' + randomUUID(), key = 'galley:' + id;
  const pending = awaitWaiter(engine.waiters, key, 2500);
  const pids = engine.renderPids ??= new Map();
  pids.set(id, 0);
  const cancel = () => rejectWaiter(engine.waiters, key, new Error('expired opening'));
  signal.addEventListener('abort', cancel, { once: true });
  try {
    root.send('JOB ' + id + ' -1 ' + body.length + ' - B 0 O\n');
    root.sendRaw(body);
    return await pending;
  } catch (error) {
    // A peer can disappear between sending the header and the body.
    if (engine.waiters.has(key)) {
      rejectWaiter(engine.waiters, key, error);
      await pending.catch(() => {});
    }
    const pid = pids.get(id);
    if (pid > 0) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ }
    } else if (!error.tdomInfra) {
      (engine.cancelledJobIds ??= new Set()).add(id);
      setTimeout(() => engine.cancelledJobIds?.delete(id), 30000).unref();
    }
    return null;
  } finally {
    pids.delete(id);
    signal.removeEventListener('abort', cancel);
  }
}

// The font registry and outline caches live only as long as this proof.
// Parsing a large CJK font must not stall the resident's socket reader.
async function draw(workerData, signal) {
  if (signal.aborted) return null;
  const worker = new Worker(new URL('./reopen-outlines.js', import.meta.url), { workerData });
  let stop, timeout;
  try {
    return await new Promise(resolve => {
      stop = () => resolve(null);
      worker.once('message', resolve);
      worker.once('error', stop);
      worker.once('exit', stop);
      signal.addEventListener('abort', stop, { once: true });
      timeout = setTimeout(stop, 3000);
    });
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', stop);
    await worker.terminate();
  }
}

// The checkpoint the opening document's blocks are typeset from, once the
// new root stands. Everything made for the open is made while `owned()`:
// this open, this root.
async function openingRoot(engine, previous, { signal, current, rev, importLease, within = 15000 }) {
  const started = performance.now();
  const live = () => !engine.closed && !signal.aborted && current() &&
    (!engine.canonical.buildLease || engine.canonical.buildLease === importLease);
  let root;
  while (live() && performance.now() - started < within) {
    const ck = engine.checkpoints.get(0);
    if (ck && ck !== previous && engine.opening?.rev === rev && engine.geometry) {
      root = ck;
      break;
    }
    await delay(20, null, { signal });
  }
  const owned = () => live() && engine.opening?.rev === rev && engine.checkpoints.get(0) === root;
  if (!root || !owned() || engine.mode !== 'structured' || engine.previewPolicy !== 'structured') return null;
  // (the open still stands, whoever asked: what is made for it is of use to the next request)
  const stands = () => !engine.closed && !signal.aborted && engine.opening?.rev === rev && engine.checkpoints.get(0) === root &&
    (!engine.canonical.buildLease || engine.canonical.buildLease === importLease);
  return { root, owned, stands };
}

// A deferred import holds its own lease until /open returns. Waiting
// for it would make the preview wait for the full document. The server
// passes only the exact lease it verified for this reset.
async function claimed(engine, run) {
  const claim = { kind: 'reopen', startedAt: Date.now() };
  engine.buildLeasePreviewJobs.add(claim);
  try {
    return await run();
  } finally {
    engine.buildLeasePreviewJobs.delete(claim);
  }
}

// How long a book's root may take to stand, and after it the root its boxes
// that break are set from (iso-context.js fork-real).
const BOOK_ROOT_MS = 60000;
const REAL_ROOT_MS = 2000;

// Work of a book's own (../early-block.js) from the roots of the document
// being opened: `run` gets whether they are this open's still. Null without them.
export async function bookReopen(engine, previous, request, run) {
  const opening = await openingRoot(engine, previous, { within: BOOK_ROOT_MS, ...request }).catch(() => null);
  if (!opening) return null;
  const until = performance.now() + REAL_ROOT_MS;
  while (process.env.TDOM_ISO_REAL_FORK === '1' && !engine.realRoot && opening.stands() && performance.now() < until) await delay(20);
  return opening.stands() ? claimed(engine, () => run(opening.owned)) : null;
}

// Before a keystroke: a child led in front of the caret's block.
export async function skimReopen(engine, previous, request) {
  const { signal, replay, offset } = request;
  const asked = performance.now();
  const opening = await openingRoot(engine, previous, request).catch(() => null);
  trace?.('ahead', { offset, root: !!opening, waited: Math.round(performance.now() - asked) });
  if (!opening) return null;
  return claimed(engine, () => replayAhead(engine, opening.root, replay, offset, signal, opening.stands, request.file ?? 0));
}

// The paragraphs of one page that were typed in, each typeset twice in the
// state the record leads to: as the paper has it, and as it reads now. The
// first must be the paper's own ink, glyph for glyph, for the second to be
// shown in its place (reopen-outlines.js).
export async function typesetReopen(engine, previous, request) {
  const { signal, page, entry, edits, sheets, size, budget, decline, saved, replay } = request;
  if (!saved || !replay) return decline('state');
  const asked = performance.now();
  const opening = await openingRoot(engine, previous, request).catch(() => null);
  trace?.('typeset', { page, edits: edits.length, root: !!opening, waited: Math.round(performance.now() - asked) });
  if (!opening) return decline('checkpoint');
  const { root, owned, stands } = opening;
  const group = paragraphEdits(edits, sheets, page, budget);
  if (!group) return decline('paragraph');
  const paragraphs = [];
  for (const edit of group) {
    const p = locateParagraph(edit, sheets, page, entry.tsv, engine.geometry, size, true);
    if (!p) return decline('location');
    paragraphs.push(p);
  }
  return claimed(engine, async () => {
    try {
      const began = performance.now();
      const blocks = await restoredJobs(engine, root, replay, paragraphs, signal, owned, paragraphJob, stands);
      if (!owned()) return decline('superseded');
      const made = performance.now();
      const result = await draw({ blocks, image: entry.image, budget }, signal);
      trace?.('drawn', { jobs: Math.round(made - began), draw: Math.round(performance.now() - made), rows: result?.rows?.length ?? null, reason: result?.reason });
      return owned() && result?.rows || decline(result?.reason ?? 'worker');
    } catch (err) {
      trace?.('failed', { message: err.message });
      return decline(/^(?:input|prefix|state|incomplete|environment|lineage|boundary|range|job|expired|superseded)$/.test(err.message)
        ? err.message : 'replay');
    }
  });
}
