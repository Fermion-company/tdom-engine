import { parksReplay } from './name-run.js';

export function handlePeerMessage(engine, peer, msg) {
  switch (msg.kind) {
    case 'HELLO':
      peer.role = msg.role;
      peer.pid = msg.pid;
      peer.idxAnnounced = msg.idx;
      if (msg.role === 'ckpt' && msg.idx === 0) {
        // whether this root's jobs report what the watched names hold (def-watch.js)
        if (msg.watch !== undefined) engine.defsReported = msg.watch !== '-';
        engine.checkpoints.set(0, peer);
        engine.shipping?.trimCheckpoints?.();
        engine._fulfill('ckpt:0', peer);
      } else if (msg.role === 'realroot') {
        // the pre-dormant real-output rescue root (one per resident tree)
        engine.realRoot = peer;
        engine._fulfill('realroot', peer);
      }
      break;
    case 'GEO':
      engine.geometry = msg.json;
      // (the page style TeX left in effect at \begin{document}, when the
      // driver could read it: boot-root.js reads the source for a \pagestyle)
      if (typeof msg.json?.pagestyle === 'string' && /^[\w@*-]+$/.test(msg.json.pagestyle)) {
        engine.initialStyle = msg.json.pagestyle;
      }
      engine._fulfill('geo', msg.json);
      break;
    case 'TWIN':
      engine.twinMetrics = msg.json; // unicode -> [height, depth] bp at 10pt
      break;
    case 'GALLEY':
      engine._fulfill('galley:' + msg.id, msg.json);
      break;
    case 'CKPT':
      if (msg.idx < -1) {
        const key = 'opening:' + msg.idx;
        if (peer.pid === msg.pid && msg.pid > 0 && engine.waiters.has(key)) {
          // (what the child holds live: how many of them the open may park, reopen-run.js)
          if (Number.isFinite(msg.gcFloorKb) && msg.gcFloorKb > 0) peer.gcFloorKb = msg.gcFloorKb;
          if (msg.chargeKb > 0) peer.chargeKb = msg.chargeKb;
          engine._fulfill(key, peer);
        } else peer.send('DIE\n');
        break;
      }
      // accept only ANNOUNCED checkpoints someone is waiting for: a late
      // CKPT from a timed-out lineage (the SIGKILL lost the race) would
      // otherwise overwrite the slot with a peer whose TeX state predates
      // the rescue/retry that replaced it, and future jobs would fork
      // from the wrong state
      if (engine.waiters.has('ckpt:' + msg.idx)) {
        peer.gcFloorKb = Number.isFinite(msg.gcFloorKb) ? msg.gcFloorKb : 0;
        peer.gcMs = Number.isFinite(msg.gcMs) ? Math.max(0, msg.gcMs) : 0;
        peer.chargeKb = msg.chargeKb > 0 ? msg.chargeKb : 0;
        // A preserved suffix can already occupy this boundary.  The new
        // child is the checkpoint produced by re-typesetting the edited
        // block, so it replaces that suffix snapshot.  Retire the old peer
        // explicitly before overwriting the Map entry; otherwise every
        // keystroke leaks one resident lualatex process even though the
        // advertised checkpoint count stays constant.
        // (The one after a block that holds a version from before a
        // command name is kept aside for the next letter: name-run.js.)
        const replaced = engine.checkpoints.get(msg.idx);
        if (replaced && replaced !== peer && !parksReplay(engine, replaced)) {
          replaced.send('DIE\n');
          if (replaced.pid) {
            engine.dyingPids ??= new Set();
            engine.dyingPids.add(replaced.pid);
          }
        }
        engine.checkpoints.set(msg.idx, peer);
        engine._fulfill('ckpt:' + msg.idx, peer);
      } else {
        peer.send('DIE\n');
        if (peer.pid) {
          engine.dyingPids ??= new Set();
          engine.dyingPids.add(peer.pid);
        }
      }
      break;
    case 'DONE':
      engine._fulfill('render:' + msg.id, true);
      break;
    case 'FORKED':
      // pid must be a real child: a bogus non-positive pid stored here would
      // reach process.kill() on timeout, and kill(-1) signals EVERYTHING
      // the user owns
      if (!Number.isFinite(msg.pid) || msg.pid <= 0) break;
      if (engine.cancelledJobIds?.delete(msg.id)) {
        try { process.kill(msg.pid, 'SIGKILL'); } catch { /* already gone */ }
        break;
      }
      if (engine.currentJob && engine.currentJob.galleyKey === 'galley:' + msg.id) {
        engine.currentJob.pid = msg.pid;
      }
      // render children announce the same way — remember the pid so a
      // timed-out render (deep-lineage luahbtex spin) can be SIGKILLed
      // instead of burning a core forever
      if (engine.cancelledRenderIds?.delete(msg.id)) {
        try { process.kill(msg.pid, 'SIGKILL'); } catch { /* already gone */ }
        break;
      }
      if (engine.renderPids?.has(msg.id)) engine.renderPids.set(msg.id, msg.pid);
      break;
    case 'FORKFAIL': {
      // the daemon's fork() failed (EAGAIN/ENOMEM — the system is out of
      // processes or memory): nothing will ever answer this job. Fail the
      // waiters NOW instead of letting them burn the full job timeout.
      const err = new Error(`daemon fork failed for ${msg.id} (process/memory pressure)`);
      err.tdomInfra = true;
      engine.diagnostics.push(`daemon fork failed for ${msg.id} (pid ${peer.pid})`);
      engine._reject('galley:' + msg.id, err);
      engine._reject('render:' + msg.id, err);
      break;
    }
    case 'CAPTUREMISS': {
      // A post-block checkpoint can survive a source edit while its retained
      // list belongs to an older generation. This is a normal race, not an
      // engine failure: reject only this attempt so resident-render can use
      // the original pre-block RENDER fallback.
      const err = new Error(`captured node list unavailable for ${msg.id}`);
      err.tdomCaptureMiss = true;
      engine._reject('render:' + msg.id, err);
      break;
    }
  }
}
