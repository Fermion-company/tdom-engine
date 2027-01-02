import { randomUUID } from 'node:crypto';
import { awaitWaiter, rejectWaiter } from './waiters.js';
import { digest } from './reopen-state.js';
import { jobBodyOf } from './reopen-record.js';
import { trace } from './reopen-trace.js';
import { freeOrLast } from './available-memory.js';

let ticket = -2;
const STEP_MS = 2500;
// A replay that has not reached its block by now is given up for this text;
// the ordinary open, which typesets the same blocks, is not far behind it.
const REPLAY_MS = Number(process.env.TDOM_REOPEN_REPLAY_MS) > 0 ? Number(process.env.TDOM_REOPEN_REPLAY_MS) : 15000;
// How many children one open may leave parked along the record: as many as
// half of the memory free as it opens carries of this document (`freeBytes`).
// A child comes to own its live heap, which the daemon reports when it forks
// one; the engine's own grid of checkpoints is being made beside them, from
// what is free then too (checkpoint-selection.js), and they are gone when
// the open ends. With 4 GB free that is what an eighth of a 16 GB machine was.
const SHARE = Number(process.env.TDOM_REOPEN_MEMORY_FRACTION) > 0 ? Number(process.env.TDOM_REOPEN_MEMORY_FRACTION) : 1 / 2;
export function parkedLimit(heapKb, freeBytes) {
  const heap = Number(heapKb) * 1024;
  return heap > 0 ? Math.max(2, Math.min(12, Math.floor(freeOrLast(freeBytes) * SHARE / heap))) : 2;
}
// What one parked child takes from the machine (KB): its live heap, or on
// Windows the whole private memory of its parent, which a clone is charged
// the moment it is made (checkpoint-selection.js checkpointMemoryFloorKb).
export const parkedCostKb = peer => Math.max(Number(peer?.gcFloorKb) || 0, Number(peer?.chargeKb) || 0);
// A run leaves a child parked at these distances before its end: a paragraph
// a little above the one typed in is then a short run away, not the whole
// way from the top.
const MARK_BACK = [16, 64, 256, 1024];

// STEP advances just this disposable child. No ordinary checkpoint key
// or chain lock is used. The parent is never a target of cancellation.
async function next(engine, peer, fork, payload, signal, remaining) {
  const id = 'reopen-' + randomUUID(), slot = ticket--;
  const galley = 'galley:' + id, continuation = 'opening:' + slot;
  const waiters = engine.waiters, children = engine.renderPids ??= new Map();
  const cancel = () => {
    for (const key of [galley, continuation]) rejectWaiter(waiters, key, new Error('expired'));
  };
  // A run's time is looked at between steps only: a step that is sent has
  // its own time to answer, and one not sent leaves the peer where it stood.
  if (signal.aborted || !(remaining > 0)) throw Object.assign(new Error('expired'), { unsent: true });
  const timeout = STEP_MS;
  children.set(id, 0);
  const result = Promise.all([
    awaitWaiter(waiters, galley, timeout),
    awaitWaiter(waiters, continuation, timeout),
  ]);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    peer.send((fork ? 'JOB ' : 'STEP ') + id + ' ' + slot + ' ' + payload.length + ' - B 0 S\n');
    peer.sendRaw(payload);
    const [g, child] = await result;
    if (fork ? child === peer : child !== peer) throw new Error('lineage');
    if (g.had_error || g.error || g.closure === 'error' || signal.aborted) {
      child.send('DIE\n');
      throw new Error('prefix');
    }
    return child;
  } catch (err) {
    // A timed out first JOB may have forked but not yet connected.
    // STEP has no new child. Never send a signal to its parent.
    const pid = children.get(id);
    if (fork && !err.tdomInfra && (err.tdomTimeout || signal.aborted)) {
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== peer.pid) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      } else if (!pid) {
        (engine.cancelledJobIds ??= new Set()).add(id);
        setTimeout(() => engine.cancelledJobIds?.delete(id), 30000).unref();
      }
    }
    throw err;
  } finally {
    cancel();
    signal.removeEventListener('abort', cancel);
    children.delete(id);
  }
}

// What the record sent TeX for block `i`, and what it would have sent for
// another text of that block. A body is used only when it is, byte for byte,
// the one the record was made from.
export function recordedBody(saved, i, text = null) {
  const job = saved.jobs[i];
  if (!job) throw new Error('incomplete');
  if (job.raw != null) {
    if (text != null) throw new Error('state');
    if (!job.checked && digest(job.raw) !== job.job) throw new Error('input');
    job.checked = true;
    return job.raw;
  }
  const own = recordedText(saved, i);
  if (!job.checked && (digest(own) !== job.source || digest(jobBodyOf(job.pre, own, job.post)) !== job.job)) {
    throw new Error('input');
  }
  job.checked = true;
  return jobBodyOf(job.pre, text ?? own, job.post);
}

export function recordedText(saved, i) {
  const job = saved.jobs[i];
  const text = job?.raw == null ? saved.files[job?.file]?.text : null;
  if (typeof text !== 'string') throw new Error('state');
  return text.slice(job.start, job.end);
}

// The disposable children of one open: each a descendant of checkpoint zero
// that the record's bodies have advanced to stand in front of one block.
// The first keystroke in a paragraph pays for the blocks between the nearest
// of them and that paragraph; the next ones find a child already there. A
// child is forked from, never moved, once it stands where it was asked for:
// typing returns to where it has been.
export class ReopenReplay {
  // `limit`: a fixed number of children (tests); by default as many as the
  // memory free as the document opened, `free`, carries of it (parkedLimit).
  constructor(saved, limit = null, free = null) {
    this.saved = saved;
    this.free = freeOrLast(free);
    this.fixed = limit == null ? null : Math.max(1, limit);
    this.root = null;
    this.parked = [];
    this.queue = Promise.resolve();
    this.wanted = 0;
    this.clock = 0;
    this.ms = 0;
    this.steps = 0;
  }

  drop() {
    if (this.run) this.run.stop = true;
    for (const entry of this.parked) entry.peer.send('DIE\n');
    this.parked = [];
    this.root = null;
    this.wall = null;
  }

  #release(entry) {
    const i = this.parked.indexOf(entry);
    if (i < 0) return;
    this.parked.splice(i, 1);
    entry.peer.send('DIE\n');
  }

  get limit() {
    if (this.fixed != null) return this.fixed;
    let cost = parkedCostKb(this.root);
    for (const { peer } of this.parked) cost = Math.max(cost, parkedCostKb(peer));
    return parkedLimit(cost, this.free);
  }

  // The least recently used go first.
  #trim(keep) {
    const limit = this.limit;
    while (this.parked.length > limit) {
      let oldest = null;
      for (const entry of this.parked) if (entry !== keep && (!oldest || entry.used < oldest.used)) oldest = entry;
      if (!oldest) return;
      this.#release(oldest);
    }
  }

  // One use of the children at a time: a request waits for the one before
  // it. `ahead`: a run that only goes in front of the typing, and stops
  // where it is when a request waits (`yields`).
  exclusive(fn, ahead = false) {
    if (!ahead) this.wanted++;
    const run = this.queue.then(fn);
    this.queue = run.then(() => {}, () => {});
    return ahead ? run : run.finally(() => { this.wanted--; });
  }

  get yields() {
    return this.wanted > 0;
  }

  // Where the children stand (for tests and traces).
  get places() {
    return this.parked.map(entry => entry.at).sort((a, b) => a - b);
  }

  // A child in front of block `target` (inside `exclusive`). The run that
  // leads one there belongs to the open, not to its caller: a caller that is
  // no longer `current` (a newer keystroke took its place) leaves, and the
  // next one for the same block finds the run where it has got to. It stops
  // when another block is asked for, or the open is no longer `alive`.
  async reach(engine, root, target, signal, current, alive = current) {
    if (this.root !== root) {
      this.drop();
      this.root = root;
    }
    let run = this.run;
    if (run && run.target !== target) {
      run.stop = true;
      await run.done.catch(() => {});
      run = null;
    }
    if (!run) {
      if (this.root !== root) throw new Error('superseded');
      // (a block the record cannot be replayed past: tried once)
      if (this.wall != null && target > this.wall) throw new Error('prefix');
      let from = null;
      for (const entry of this.parked) if (entry.at <= target && (!from || entry.at > from.at)) from = entry;
      if (from) from.used = ++this.clock;
      // (the first block is typeset in the root itself, which nothing advances)
      if ((from?.at ?? 0) === target) return from?.peer ?? root;
      run = this.run = { target, stop: false, watching: new Set() };
      run.done = this.#advance(engine, root, run, from, signal, alive).finally(() => {
        if (this.run === run) this.run = null;
      });
      run.done.catch(() => { /* nobody may be waiting for it any more */ });
    }
    const led = run;
    return new Promise((resolve, reject) => {
      const watch = () => {
        if (current()) return;
        led.watching.delete(watch);
        reject(new Error('superseded'));
      };
      led.watching.add(watch);
      led.done.then(resolve, reject).finally(() => led.watching.delete(watch));
      watch();
    });
  }

  async #advance(engine, root, run, from, signal, alive) {
    const { target } = run;
    const started = performance.now();
    const marks = new Set(MARK_BACK.map(back => target - back).filter(at => at > (from?.at ?? 0)));
    let at = from?.at ?? 0, peer = from?.peer ?? root, own = null;
    try {
      while (at < target) {
        if (run.stop || !alive() || this.root !== root) throw new Error('superseded');
        const body = Buffer.from(recordedBody(this.saved, at));
        // The state a run starts from, and a mark on its way, stay where
        // they are: the run goes on in a fork of them.
        const fork = !own || marks.has(at);
        let child;
        try {
          child = await next(engine, peer, fork, body, signal, REPLAY_MS - (performance.now() - started));
        } catch (err) {
          // A step that did not answer leaves its child in no known state,
          // and one caught inside TeX does not read what it is told. The
          // time running out before a step is sent leaves it parked where
          // it has got to: the next run to this paragraph goes on from there.
          if (!fork && !err.unsent) {
            const pid = own.peer.pid;
            this.#release(own);
            if (err.tdomTimeout && Number.isSafeInteger(pid) && pid > 0 && pid !== root.pid) {
              try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
            }
          }
          if (err.message === 'prefix') this.wall = at;
          throw err;
        }
        // (the children were dropped under it: this one has no place among them)
        if (this.root !== root) {
          if (fork) child.send('DIE\n');
          throw new Error('superseded');
        }
        at++;
        this.steps++;
        if (fork) {
          own = { at, peer: child, used: ++this.clock };
          this.parked.push(own);
          this.#trim(own);
        } else own.at = at;
        peer = child;
        for (const watch of [...run.watching]) watch();
      }
    } finally {
      this.ms += performance.now() - started;
      trace?.('reach', { from: from?.at ?? 0, target, at, ms: Math.round(performance.now() - started), parked: this.places });
    }
    own.used = ++this.clock;
    return peer;
  }
}

const plain = g => g?.closure === 'native' && !g.gfx && !g.tdomTate && !g.tdomOpenEnv && !g.tdomGroupDelta &&
  !g.floats?.length && g.items?.length && g.items.every(it => ['box', 'glue', 'pen', 'kern'].includes(it.k));

// Each paragraph as the record's own text of it and as the text typed since,
// both typeset in the state the record's bodies lead to.
// `current`: the request is still the newest; `alive`: the open still stands
// (a child goes on being led there for the next request).
export async function restoredJobs(engine, root, replay, paragraphs, signal, current, job, alive = current) {
  const { saved } = replay;
  const located = paragraphs.map(p => ({ p, at: saved.jobs.findIndex(j => j && j.raw == null &&
    j.file === (p.file ?? 0) && j.start <= p.offset && p.offset + p.line.length <= j.end) }))
    .sort((a, b) => a.at - b.at);
  if (located.some(({ at }, n) => at < 0 || n && at === located[n - 1].at)) throw new Error('boundary');
  return replay.exclusive(() => restoredBlocks(engine, root, replay, located, signal, current, job, alive));
}

async function restoredBlocks(engine, root, replay, located, signal, current, job, alive) {
  const { saved } = replay;
  const blocks = [];
  for (const { p, at } of located) {
    const peer = await replay.reach(engine, root, at, signal, current, alive);
    const own = recordedText(saved, at);
    if (own.trim() !== p.line.trim() || !own.includes(p.line)) throw new Error('range');
    const results = [];
    for (const raw of [recordedBody(saved, at), recordedBody(saved, at, own.replace(p.line, () => p.now))]) {
      if (!current()) throw new Error('superseded');
      const sent = performance.now();
      const g = await job(engine, peer, Buffer.from(raw), signal);
      trace?.('paragraph', { at, ms: Math.round(performance.now() - sent), plain: plain(g) });
      if (!plain(g)) throw new Error('job');
      // (a paper of another TeX is not this one's to patch)
      if (saved.env?.backend && JSON.stringify(g.backend) !== JSON.stringify(saved.env.backend)) throw new Error('environment');
      results.push(g);
    }
    blocks.push({ p, results });
  }
  return blocks;
}

// Before anything is typed: a child in front of the block the caret is in
// (source offset `offset` of the record's root text), so that the first
// keystroke there finds it. It gives way to any request (`ahead`).
export function replayAhead(engine, root, replay, offset, signal, current, file = 0) {
  const jobs = replay.saved.jobs;
  let target = -1;
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    if (job.raw == null && job.file === file && job.start <= offset) target = i;
  }
  if (target < 1) return Promise.resolve(null);
  return replay.exclusive(() => replay.reach(engine, root, target, signal, () => !replay.yields && current(), current), true)
    .then(() => target);
}
