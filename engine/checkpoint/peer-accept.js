import { rmSync } from 'node:fs';
import path from 'node:path';
import { Peer } from './peer.js';

export function acceptPeer(engine, sock) {
  const peer = new Peer(sock, engine);
  engine.peers.add(peer);
  sock.on('close', () => {
    engine.peers.delete(peer);
    if (peer.pid) engine.dyingPids?.delete(peer.pid);
    // The process wrote the body it was typesetting to a file of its own
    // (daemon.lua tdom_body_input) and removes it once TeX has read it to
    // the end. One that ended mid-body (killed for a newer edit, retired)
    // leaves it: it is gone now, and so is the only reader of that file.
    if (peer.pid && engine.workDir) {
      try { rmSync(path.join(engine.workDir, `tdom-body-${peer.pid}.tex`), { force: true }); } catch { /* not ours to keep */ }
    }
    for (const [idx, p] of engine.checkpoints) {
      if (p !== peer) continue;
      engine.retiredInputs?.set(idx, { why: 'peer exited', pid: peer.pid, at: Date.now() });
      engine.checkpoints.delete(idx);
    }
    if (engine.realRoot === peer) engine.realRoot = null; // splitting rescues go cold again
    // fail fast: if the process carrying the in-flight job dies (TeX
    // emergency stop on a broken block, missing file, ...), reject its
    // waiters immediately instead of running out the 30s timeout
    const job = engine.currentJob;
    if (job && (peer === job.parent || (job.pid && peer.pid === job.pid))) {
      const err = new Error('typesetting process died (TeX error in this block?)');
      engine._reject(job.galleyKey, err);
      engine._reject(job.ckptKey, err);
    }
  });
}
