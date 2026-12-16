import { randomUUID } from 'node:crypto';
import { awaitWaiter, rejectWaiter } from './waiters.js';
import { digest } from './reopen-state.js';

let ticket = -2;

// STEP advances just this disposable child. No ordinary checkpoint key
// or chain lock is used. The parent is never a target of cancellation.
async function next(engine, peer, fork, payload, restore, signal, remaining) {
  const id = 'reopen-' + randomUUID(), slot = ticket--;
  const galley = 'galley:' + id, continuation = 'opening:' + slot;
  const waiters = engine.waiters, children = engine.renderPids ??= new Map();
  const cancel = () => {
    for (const key of [galley, continuation]) rejectWaiter(waiters, key, new Error('expired'));
  };
  const timeout = Math.min(2500, remaining);
  if (signal.aborted || timeout <= 0) throw new Error('expired');
  children.set(id, 0);
  const result = Promise.all([
    awaitWaiter(waiters, galley, timeout).then(g => {
      if (g.decline) throw new Error(g.decline);
      return g;
    }),
    awaitWaiter(waiters, continuation, timeout),
  ]);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    peer.send((fork ? 'JOB ' : 'STEP ') + id + ' ' + slot + ' ' + payload.length + ' - B 0' + (restore ? ' P' : '') + '\n');
    peer.sendRaw(payload);
    const [g, child] = await result;
    if (fork ? child === peer : child !== peer) throw new Error('lineage');
    if (g.had_error || g.error || signal.aborted) {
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

function prefix(saved, i, text) {
  const { source, job, pre } = saved.jobs[i];
  const b = saved.blocks[i];
  const original = pre.replace('[BLOCK]', () => b.text);
  if (digest(b.text) !== source || digest(original) !== job) throw new Error('input');
  if (text == null) return original;
  if (!pre.includes('[BLOCK]')) throw new Error('state');
  return pre.replace('[BLOCK]', () => text);
}

export async function restoredJobs(engine, root, saved, paragraphs, signal, current, job) {
  const started = performance.now();
  const locate = p => saved.blocks.findIndex(b => b.start <= p.offset && p.offset + p.line.length <= b.end);
  const targets = paragraphs.map(locate);
  const point = saved.points.findLast(p => p.start <= targets[0]);
  if (!point || targets.some(i => i < point.start || i >= point.end)) throw new Error('boundary');
  const first = point.base;
  const indices = [];
  for (let i = 0; i < first; i++) indices.push(i);
  for (let i = point.start; i <= targets.at(-1); i++) indices.push(i);
  let peer = root, cursor = 0;
  const blocks = [];
  try {
    for (const i of indices) {
      if (!current()) throw new Error('superseded');
      let input = prefix(saved, i);
      if (i === point.start) {
        const values = point.delta;
        input = point.seed + ' ' + Buffer.byteLength(values) + '\n' + values + input;
      }
      if (i === targets[cursor]) {
        if (i === point.start) throw new Error('entry');
        const p = paragraphs[cursor++];
        const block = saved.blocks[i];
        if (block.text.trim() !== p.line.trim() || !block.text.includes(p.line)) throw new Error('range');
        const text = block.text.replace(p.line, () => p.now);
        const results = [];
        for (const raw of [input, prefix(saved, i, text)]) {
          if (!current()) throw new Error('superseded');
          const g = await job(engine, peer, Buffer.from(raw), signal);
          if (g?.closure !== 'native' || g.gfx || g.tdomTate || g.tdomOpenEnv || g.tdomGroupDelta ||
              g.floats?.length || !g.items?.length || g.items.some(it => !['box','glue','pen','kern'].includes(it.k))) {
            throw new Error('job');
          }
          results.push(g);
        }
        blocks.push({ p, results });
        if (cursor === targets.length) return blocks;
      }
      peer = await next(engine, peer, peer === root, Buffer.from(input), i === point.start, signal,
        2500 - (performance.now() - started));
    }
    throw new Error('incomplete');
  } finally {
    if (peer !== root) peer.send('DIE\n');
  }
}
