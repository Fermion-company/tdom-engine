import { totalmem } from 'node:os';
import { previewBudget, currentPreview } from './reopen-preview.js';
import { reopenPaper } from './reopen-paper.js';

const budget = previewBudget(totalmem());

// A mirror of the editor for the duration of one open. It has no handle
// on the engine queue, the edit stream, the lease or the open response.
export class ReopenSession {
  constructor({ stream, epoch, rev, file, cwd, work, publish, load = reopenPaper }) {
    Object.assign(this, { stream, epoch, rev, file, cwd, work, publish, load });
    this.controller = new AbortController();
    this.seq = -1;
    this.patches = null;
  }

  notify(message) {
    try { this.publish(message); } catch { /* the authoritative queue never depends on a viewer */ }
  }

  sheet() {
    if (this.closed || !this.paper) return null;
    const { epoch, stream, seq, rev, patches } = this;
    const { papers, pageCount } = this.paper;
    return { epoch, stream, seq, rev, budget, patches, pending: this.pending, papers, pageCount, w: papers[0].w, h: papers[0].h };
  }

  async receive({ stream, seq, source, proof }) {
    if (this.closed || stream !== this.stream || !Number.isSafeInteger(seq) || seq <= this.seq) return false;
    if (typeof source !== 'string' || source.length * 2 > budget / 8) {
      this.invalidate();
      return false;
    }
    this.seq = seq;
    this.source = source;
    this.patches = null;
    if (!this.paper) {
      const loading = this.loading ??= this.load(this.work, this.file, proof, this.cwd, this.controller.signal);
      const paper = await loading;
      if (!paper || this.closed) return false;
      this.paper = paper;
    }
    if (this.seq !== seq) return false;
    this.pending = true;
    this.paper.seq = seq;
    this.notify({ kind: 'reopen', sheet: this.sheet() });
    if (!this.busy) void this.paint();
    return true;
  }

  async paint() {
    this.busy = true;
    const request = this.sheet();
    let patches = null;
    try { patches = await this.paper.patchesFor(this.source, request.seq); }
    catch { /* never change the result of /open or /edit */ }
    this.busy = false;
    if (this.closed) return;
    if (!currentPreview(this, request)) return void this.paint();
    this.pending = false;
    this.patches = patches;
    this.notify({ kind: 'reopen', sheet: this.sheet() });
  }

  invalidate() {
    if (this.closed) return;
    this.seq++;
    this.pending = false;
    this.patches = null;
    if (this.paper) this.notify({ kind: 'reopen', sheet: this.sheet() });
    this.close();
  }

  // The host's real edits are still queued behind /open. Give their
  // first batch one handoff, never extend it for background cold work.
  opened(source) {
    if (!this.paper || this.source === source) return this.close();
    this.resident = true;
    this.deadline = setTimeout(() => this.close(), 2500);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.resident = false;
    clearTimeout(this.deadline);
    this.controller.abort();
    this.source = this.patches = null;
    if (this.paper) {
      this.paper.close();
      this.notify({ kind: 'reopen-end', stream: this.stream });
    } else this.loading?.then(paper => paper?.close()).catch(() => {});
    this.loading = this.paper = null;
  }
}
