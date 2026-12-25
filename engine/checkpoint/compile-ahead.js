// A canonical compile whose preamble is read before the text to compile is
// settled (docs/10 §10.7b).
//
// One chapter of a long book takes a compile as long for its preamble as for
// its pages (10 s and 16 s), and an edit in a chapter changes neither the
// root nor anything the preamble reads. The run started here stops where the
// preamble ends (compile-gate.lua) and goes on when the renderer says so,
// with the text of that moment: nothing the body reads is open yet. It is the
// next compile, begun early, never one more beside it.

export class CompileAhead {
  /** `text`: canon.tex as this run reads it. `run`: its execFile promise,
   * with the child. `kill`: ends the child (the renderer's, by group). */
  constructor({ text, run, kill, inputEpoch, furnitureWatch, now }) {
    Object.assign(this, { text, run, kill, inputEpoch, furnitureWatch, now });
    this.startedAt = Date.now();
    this.awakeAtStart = now();
    this.child = run.child;
    this.state = 'preamble'; // -> 'gate' -> 'body', or 'ended'
    this.ms = null; // what the preamble took
    this.arrival = new Promise((resolve) => {
      let said = '';
      const listen = (data) => {
        said = (said + data).slice(-64);
        if (!/^TDOMGATE\r?$/m.test(said)) return;
        this.child.stdout.off('data', listen);
        this.state = 'gate';
        this.ms = this.now() - this.awakeAtStart;
        resolve(true);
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

  /** Reads on. The result is the run's own. */
  go() {
    this.state = 'body';
    this.child.stdin.write('go\n');
    return this.run;
  }

  async stop() {
    if (this.state !== 'ended') this.kill(this.child);
    await this.arrival;
    await this.run.catch(() => { /* killed */ });
  }
}
