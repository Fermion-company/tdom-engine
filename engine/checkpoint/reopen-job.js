import { restoredJobs } from './reopen-run.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { awaitWaiter, rejectWaiter } from './waiters.js';
import { paragraphEdits, locateParagraph, paragraphRisk } from './reopen-paragraph.js';

function jobBody(p, text) {
  const sp = n => Math.round(n * 65781.76) + 'sp';
  return Buffer.from(['\\hsize=' + sp(p.width) + '\\linewidth=\\hsize\\parindent=' + sp(p.indent) +
    '\\relax', text].join('\n'));
}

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

export async function typesetReopen(engine, previous, request) {
  const { signal, current, rev, page, entry, edits, sheets, size, budget, decline, saved } = request;
  const started = performance.now();
  const live = () => !engine.closed && !signal.aborted && current() &&
    (!engine.canonical.buildLease || engine.canonical.buildLease === request.importLease);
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
  if (!root || !owned() || engine.mode !== 'structured' || engine.previewPolicy !== 'structured') return decline('checkpoint');
  const group = paragraphEdits(edits, sheets, page, budget);
  if (!group) return decline('paragraph');
  const paragraphs = [];
  for (const edit of group) {
    const reason = !saved && paragraphRisk(edit);
    if (reason) return decline(reason);
    const p = locateParagraph(edit, sheets, page, entry.tsv, engine.geometry, size, !!saved);
    if (!p) return decline('location');
    paragraphs.push(p);
  }
  // A deferred import holds its own lease until /open returns. Waiting
  // for it would make the preview wait for the full document. The server
  // passes only the exact lease it verified for this reset.
  const claim = { kind: 'reopen', startedAt: Date.now() };
  engine.buildLeasePreviewJobs.add(claim);
  try {
    if (saved) {
      try {
        const blocks = await restoredJobs(engine, root, saved, paragraphs, signal, owned, paragraphJob);
        if (!owned()) return decline('superseded');
        const result = await draw({ blocks, image: entry.image, budget }, signal);
        return owned() && result?.rows || decline(result?.reason ?? 'worker');
      } catch (err) {
        return decline(/^(?:seed|readback|input|prefix|state|entry|lineage|boundary|range|job|expired|superseded)$/.test(err.message)
          ? err.message : 'replay');
      }
    }
    const blocks = [];
    let remaining = budget / 8;
    for (const p of paragraphs) {
      const results = [];
      for (const text of [p.line, p.now]) {
        if (!owned()) return decline('superseded');
        const g = await paragraphJob(engine, root, jobBody(p, text), signal);
        if (!g || g.closure !== 'native' || g.gfx || g.tdomTate || g.tdomOpenEnv || g.tdomGroupDelta ||
            g.floats?.length || !g.items?.length || g.items.some(item => !['box','glue','kern','pen'].includes(item.k))) {
          return decline('job');
        }
        remaining -= JSON.stringify(g).length * 2;
        if (remaining < 0) return decline('budget');
        results.push(g);
      }
      blocks.push({p, results});
    }
    if (!owned()) return decline('superseded');
    const result = await draw({ blocks, image: entry.image, budget }, signal);
    if (!owned()) return decline('superseded');
    return result?.rows ?? decline(result?.reason ?? 'worker');
  } finally {
    engine.buildLeasePreviewJobs.delete(claim);
  }
}
