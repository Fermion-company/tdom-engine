// A canonical compile whose preamble is read before the text to compile is
// settled (docs/10 §10.7b).
//
// One chapter of a long book takes a compile as long for its preamble as for
// its pages (10 s and 16 s), and an edit in a chapter changes neither the
// root nor anything the preamble reads. The run started here stops where the
// preamble ends (compile-gate.lua) and goes on when the renderer says so,
// with the text of that moment: nothing the body reads is open yet. It is the
// next compile, begun early: after the one before it, or beside that one's
// first pass, whose second then finds its preamble read.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readAvailableMemory } from './available-memory.js';

/** What a run may have open for writing when its preamble ends and still go
 * on under another name: it does not come back to these by name. (SyncTeX does,
 * once: a run that ends renames BUSY to DONE, whosever file BUSY is by then.) */
const BUSY = 'canon.synctex(busy)', DONE = 'canon.synctex.gz';
const BY_HANDLE = new Set(['canon.log', 'canon.fls', 'canon.idx', 'canon.glo', 'canon.pdf', BUSY]);
/** The most a run begun beside another may take of the memory that is free
 * as this one's preamble ends (available-memory.js: what can be handed out
 * without pushing anything to swap, not what idle programs could be made to
 * give up): all of it. One is begun when what this run holds by then, its
 * preamble read, is free once more. Where the system does not say how much
 * is free, none is begun. */
const SHARE = 1;

export class CompileAhead {
  /** `text`: canon.tex as this run reads it. `run`: its execFile promise,
   * with the child. `kill`: ends the child (the renderer's, by group). `dir`:
   * where it writes. `writes`: the files it opens there before its preamble
   * ends, when another run of the text has told. */
  constructor({ text, run, kill, inputEpoch, furnitureWatch, now, dir, writes = null, free = readAvailableMemory }) {
    Object.assign(this, { text, run, kill, inputEpoch, furnitureWatch, now, dir, writes });
    this.startedAt = Date.now();
    this.awakeAtStart = now();
    this.child = run.child;
    this.state = 'preamble'; // -> 'gate' -> 'body', or 'ended'
    this.ms = null; // what the preamble took
    this.spare = false; // whether there is memory for another like it
    this.held = false; // stopped while the paper of the run beside it is taken up
    this.arrival = new Promise((resolve) => {
      let said = '';
      const listen = (data) => {
        said = (said + data).slice(-64);
        if (!/^TDOMGATE\r?$/m.test(said)) return;
        this.child.stdout.off('data', listen);
        this.state = 'gate';
        this.ms = this.now() - this.awakeAtStart;
        this.writes ??= this.#opened();
        // (what this run holds now, its preamble read, is what another like it will take)
        const holds = new Promise((done) => {
          execFile('ps', ['-o', 'rss=', '-p', String(this.child.pid)], (_error, out) => done(Number(String(out).trim()) * 1024));
        });
        void Promise.all([holds, Promise.resolve().then(free).catch(() => null)]).then(([held, bytes]) => {
          this.spare = held > 0 && typeof bytes === 'number' && held < SHARE * bytes;
          resolve(this.state !== 'ended');
        });
      };
      this.child.stdout.on('data', listen);
      this.child.stdin.on('error', () => { /* it ended before the word came */ });
      const ended = () => {
        this.state = 'ended';
        resolve(false);
      };
      run.then(ended, ended);
    });
  }

  #opened() {
    try {
      return readdirSync(this.dir).filter((name) => name.startsWith('canon.') && !/^canon\.(?:tex|furniture-watch)$|\.(?:pass|ahead)$/.test(name) &&
        statSync(path.join(this.dir, name)).mtimeMs >= this.startedAt);
    } catch { return null; }
  }

  /** Gives the names of the files this run has open to one of the same text
   * that `begin` starts beside it. Null when it cannot; else what gives them
   * back, to be waited for when this run is over: called with whether the
   * other is needed now. A chapter of a few pages is set before that one's
   * preamble is read: it is then held where it is, until the paper of this run
   * is taken up (the renderer's #releaseAhead). It reads on for the next edit. */
  makeWay(begin) {
    const { writes } = this, at = (name, end = '') => path.join(this.dir, name + end);
    if (!writes?.includes('canon.log') || !writes.every((name) => BY_HANDLE.has(name))) return null;
    const moved = [];
    const back = (busy) => {
      for (const name of moved.splice(0)) try { renameSync(at(name, '.pass'), at(name === BUSY ? busy : name)); } catch { /* it was gone */ }
    };
    try {
      for (const name of writes) {
        renameSync(at(name), at(name, '.pass'));
        moved.push(name);
      }
      rmSync(at(DONE), { force: true });
    } catch { /* (nothing begins) */ }
    const other = moved.length === writes.length ? begin() : null;
    if (!other) {
      back(BUSY);
      return null;
    }
    // where the other's file of this name is, once it has opened it
    const its = (name) => [name, ...(name === BUSY ? [DONE] : [])].map((now) => at(now)).find((now) => existsSync(now));
    return async (needed) => {
      // (until it has opened its own: it would take these for them)
      const opening = () => other.state === 'preamble' && !other.stopping && !writes.every(its);
      if (!needed && opening()) await other.hold();
      while (opening() && !other.held) await delay(10);
      if (other.stopping) await other.arrival;
      else if (other.state !== 'ended') {
        for (const name of writes) {
          const now = its(name);
          if (now) renameSync(now, at(name, '.ahead'));
          // (one that is there was left by an engine that ended while such a
          // run was held: takeNames would put it over the file of this one)
          else rmSync(at(name, '.ahead'), { force: true });
        }
        other.aside = writes;
      }
      back(DONE);
    };
  }

  /** It opens no file more until the renderer lets it go on. Where nothing
   * stops a process (Windows has no such signal), it is ended. */
  async hold() {
    try { this.child.kill('SIGSTOP'); } catch { return this.stop(); }
    this.held = true;
    // (it is not there yet when the signal is sent)
    for (let tries = 0; tries < 50 && this.state !== 'ended'; tries++) {
      const state = await new Promise((resolve) => {
        execFile('ps', ['-o', 'state=', '-p', String(this.child.pid)], (_error, out) => resolve(String(out).trim()));
      });
      if (!state || state.startsWith('T')) return;
    }
  }

  /** The names the files of this run have when it is the only one. (Those it
   * was held before are its own already.) */
  takeNames() {
    for (const name of this.aside ?? []) try { renameSync(path.join(this.dir, `${name}.ahead`), path.join(this.dir, name)); } catch { /* it was gone */ }
    this.aside = null;
  }

  /** Reads on. The result is the run's own. */
  go() {
    this.state = 'body';
    this.child.stdin.write('go\n');
    return this.run;
  }

  async stop() {
    this.stopping = true;
    if (this.state !== 'ended') this.kill(this.child);
    await this.arrival;
    await this.run.catch(() => { /* killed */ });
    for (const name of this.aside ?? []) rmSync(path.join(this.dir, `${name}.ahead`), { force: true });
  }
}
