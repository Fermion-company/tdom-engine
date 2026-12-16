import { replayAhead, restoredJobs } from './reopen-run.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { awaitWaiter, rejectWaiter } from './waiters.js';
import { paragraphEdits, locateParagraph } from './reopen-paragraph.js';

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
async function openingRoot(engine, previous, { signal, current, rev, importLease }) {
  const started = performance.now();
  const live = () => !engine.closed && !signal.aborted && current() &&
    (!engine.canonical.buildLease || engine.canonical.buildLease === importLease);
  let root;
  while (live() && performance.now() - started < 15000) {
    const ck = engine.checkpoints.get(0);
    if (ck && ck !== previous && engine.opening?.rev === rev && engine.geometry) {
      root = ck;
      break;
    }
    await delay(20, null, { signal });
  }
  const owned = () => live() && engine.opening?.rev === rev && engine.checkpoints.get(0) === root;
  if (!root || !owned() || engine.mode !== 'structured' || engine.previewPolicy !== 'structured') return null;
  return { root, owned };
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

// Before a keystroke: a child led in front of the caret's block.
export async function skimReopen(engine, previous, request) {
  const { signal, replay, offset } = request;
  const opening = await openingRoot(engine, previous, request).catch(() => null);
  if (!opening) return null;
  return claimed(engine, () => replayAhead(engine, opening.root, replay, offset, signal, opening.owned));
}

// The paragraphs of one page that were typed in, each typeset twice in the
// state the record leads to: as the paper has it, and as it reads now. The
// first must be the paper's own ink, glyph for glyph, for the second to be
// shown in its place (reopen-outlines.js).
export async function typesetReopen(engine, previous, request) {
  const { signal, page, entry, edits, sheets, size, budget, decline, saved, replay } = request;
  if (!saved || !replay) return decline('state');
  const opening = await openingRoot(engine, previous, request).catch(() => null);
  if (!opening) return decline('checkpoint');
  const { root, owned } = opening;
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
      const blocks = await restoredJobs(engine, root, replay, paragraphs, signal, owned, paragraphJob);
      if (!owned()) return decline('superseded');
      const result = await draw({ blocks, image: entry.image, budget }, signal);
      return owned() && result?.rows || decline(result?.reason ?? 'worker');
    } catch (err) {
      return decline(/^(?:input|prefix|state|incomplete|environment|lineage|boundary|range|job|expired|superseded)$/.test(err.message)
        ? err.message : 'replay');
    }
  });
}
