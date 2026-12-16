import { keepState } from './checkpoint/reopen-state.js';

const QUIET_MS = Number(process.env.TDOM_REOPEN_KEEP_QUIET_MS) >= 0 && process.env.TDOM_REOPEN_KEEP_QUIET_MS !== ''
  ? Number(process.env.TDOM_REOPEN_KEEP_QUIET_MS) : 2000;

// Keeps, for the next session, the paper the engine last made and the record
// that replays it (checkpoint/reopen-record.js). It only reads the engine,
// and only once nothing is owed: a save never waits in front of a keystroke.
export class ReopenKeeper {
  constructor({ snapshot, work, quietMs = QUIET_MS, save = keepState }) {
    Object.assign(this, { snapshot, work, quietMs, save });
    this.kept = null;
    this.tries = 0;
  }

  // Something changed, or settled: look again once it has been quiet.
  touch() {
    this.tries = 0;
    this.#arm(this.quietMs);
  }

  #arm(ms) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), ms);
    this.timer.unref?.();
  }

  async run() {
    if (this.closed) return false;
    if (this.saving) {
      this.again = true;
      return false;
    }
    let taken;
    try { taken = this.snapshot(); } catch { taken = null; }
    if (!taken) {
      // (still busy: a walk, a compile; it tells nobody when it ends)
      if (++this.tries <= 6) this.#arm(this.quietMs * 2 ** this.tries);
      return false;
    }
    if (taken.identity === this.kept) return false;
    this.saving = true;
    try {
      await this.save(this.work, taken.record, taken.paper);
      this.kept = taken.identity;
      return true;
    } catch {
      // nothing kept: the next session opens as one without a record does
      return false;
    } finally {
      this.saving = false;
      if (this.again) {
        this.again = false;
        this.touch();
      }
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
