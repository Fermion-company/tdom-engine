import { realpathSync } from 'node:fs';
import { totalmem } from 'node:os';
import path from 'node:path';
import { previewBudget, currentPreview, typedOnly } from './reopen-preview.js';
import { readKept, digest } from './checkpoint/reopen-state.js';
import { TOOL } from './checkpoint/reopen-record.js';
import { ReopenReplay } from './checkpoint/reopen-run.js';
import { reopenPaper } from './reopen-paper.js';
import { trace } from './checkpoint/reopen-trace.js';

const budget = previewBudget(totalmem());

// One name for a file however it is spelt: TeX and the record have the
// source's spelling, the editor the volume's (letter case, a link).
const same = file => { try { return realpathSync.native(file); } catch { return file; } };
const both = file => { const real = same(file); return real === file ? [file] : [file, real]; };
// (one group in braces is read, after an option and a folder given apart:
// a line of many such commands is not read again for each of them)
const SOURCE_READS = String.raw`\\(?:input|include|includeonly|subfile|subfileinclude|import|subimport)\b[ \t]*(?:\[[^\]\n]*\][ \t]*)?(?:\{[^{}\n]*\}[ \t]*)?\{(?:[^{}\n]*[/,])?\s*`;

// A mirror of the editor for the duration of one open. It has no handle
// on the engine queue, the edit stream, the lease or the open response.
export class ReopenSession {
  // `overlaid`: the files whose text at the open is not the saved one.
  constructor({ stream, epoch, rev, file, cwd, work, kept = work, publish, base, typeset, ahead, savedOnly = false,
    overlaid = [], load = reopenPaper, read = readKept }) {
    Object.assign(this, { stream, epoch, rev, file, cwd, work, kept, publish, base, typeset, ahead, load, read });
    this.savedOnly = savedOnly;
    this.overlaid = new Set([...overlaid].flatMap(name => both(path.resolve(name))));
    // The files the root reads that the editor holds a text of: path to
    // { open, now }, the text at the open and the text now.
    this.typed = new Map();
    this.controller = new AbortController();
    this.seq = -1;
    this.sealed = 0;
    this.patches = null;
  }

  notify(message) {
    try { this.publish(message); } catch { /* the authoritative queue never depends on a viewer */ }
  }

  sheet() {
    if (this.closed || !this.paper) return null;
    const { epoch, stream, seq, rev, patches } = this;
    const { papers, pageCount } = this.paper;
    return { epoch, stream, seq, rev, guarded: true, budget, patches, pending: this.pending, papers, pageCount, w: papers[0].w, h: papers[0].h };
  }

  // The host keeps its PDF surface and its ordinary viewport. The live
  // iframe only transports the verified rows during its staging phase.
  surface() {
    if (!this.savedOnly || this.closed) return null;
    const { stream, epoch, seq, pending, patches } = this;
    const patch = patches?.[0];
    const size = patch && this.paper?.papers[patch.page - 1];
    // (`pdf`: the paper the rows were made for; the host paints on no other)
    return { stream, epoch, seq, pending, patch, size, budget, reset: patches?.length === 0,
      pdf: this.paper?.saved?.paper.pdf };
  }

  updateViewer() {
    if (this.savedOnly) this.notify({ kind: 'opening-patch', surface: this.surface() });
    else this.notify({ kind: 'reopen', sheet: this.sheet() });
  }

  // The record this engine kept of the document (checkpoint/reopen-state.js),
  // with the paper kept beside it. `proof.pdf` is the hash of the PDF the
  // host has on screen: only that paper's ink is known, so nothing is made
  // for any other (a Build newer or older than the record, another file).
  // The record's text is the paper's; what the editor holds beyond it is
  // what was typed, in the last session after the paper or in this one.
  async prepare(proof) {
    const { signal } = this.controller;
    if (!this.savedOnly) return this.load(this.work, this.file, proof, this.cwd, signal);
    const saved = await this.read(this.kept, this.cwd, this.file, signal);
    if (!saved || signal.aborted || saved.env?.tool !== TOOL || proof?.pdf !== saved.paper.pdf) return null;
    const at = name => path.resolve(this.cwd, name);
    // (a text not saved that TeX read outside the record's files: the
    // record was checked against the saved one, and is not of this open)
    const inputs = saved.inputs ?? [];
    if (inputs.some(([name]) => both(at(name)).some(file => this.overlaid.has(file)))) return null;
    const source = saved.files[0].text;
    const others = saved.files.slice(1).map(f => ({ names: [f.sync, at(f.path)].filter(Boolean), text: f.text }));
    const paper = await this.load(this.work, this.file, { source, rootHash: digest(source), pdf: saved.pdf,
      synctex: saved.synctex, home: saved.dir, sync: saved.paper.sync ?? undefined, others }, this.cwd, signal);
    if (paper) {
      paper.saved = saved;
      paper.replay = new ReopenReplay(saved);
      paper.index = new Map();
      saved.files.forEach((f, i) => {
        for (const file of i ? both(at(f.path)) : this.file ? both(path.resolve(this.file)) : ['']) if (!paper.index.has(file)) paper.index.set(file, i);
      });
      paper.inputs = new Set(inputs.flatMap(([name]) => both(at(name))));
    }
    return paper;
  }

  // The caret stands in a paragraph nothing has been typed in yet: a child
  // is led in front of it (reopen-run.js replayAhead), so that the first
  // keystroke there finds its state made. `caret` is an offset into the
  // editor's text; what was typed since the record lies between the two ends
  // the texts share.
  lead() {
    const paper = this.paper;
    if (this.closed || !paper?.replay || !this.ahead || !Number.isSafeInteger(this.caret)) return;
    // (a file the root reads, not typed in yet, is taken to read as the paper has it)
    const file = this.caretFile ? this.fileOf(this.caretFile) : 0;
    const then = file >= 0 ? paper.textOf?.(file) ?? (file ? null : paper.source) : null;
    const now = file ? this.typed.get(this.caretFile)?.now ?? then : typeof this.source === 'string' ? this.source : then;
    let offset = this.caret;
    this.caret = this.caretFile = null;
    if (typeof then !== 'string') return;
    if (now !== then) {
      const most = Math.min(now.length, then.length);
      let head = 0, tail = 0;
      while (head < most && now.charCodeAt(head) === then.charCodeAt(head)) head++;
      while (tail < most - head && now.charCodeAt(now.length - 1 - tail) === then.charCodeAt(then.length - 1 - tail)) tail++;
      if (offset > head) offset = offset >= now.length - tail ? offset - (now.length - then.length) : head;
    }
    if (!(offset >= 0 && offset <= then.length)) return;
    const { signal } = this.controller;
    Promise.resolve().then(() => this.ahead({ replay: paper.replay, offset, file, signal, rev: this.rev,
      current: () => !this.closed && this.paper === paper })).catch(() => { /* the keystroke makes its own way */ });
  }

  expand(value, base = this.base) {
    if (typeof value === 'string') return value.length * 2 <= budget / 8 ? value : null;
    const { start, end, text } = value ?? {};
    if (typeof base !== 'string' || typeof text !== 'string' || !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) || start < 0 || end < start || end > base.length ||
        text.length * 2 > budget / 8) return null;
    return base.slice(0, start) + text + base.slice(end);
  }

  // The texts the host sent of files other than the root:
  // [{ path, open, text }], `open` with a file's first, `text` whole or as
  // the span of `open` it replaces. False when one cannot be taken.
  take(others) {
    if (others === undefined) return true;
    if (!Array.isArray(others)) return false;
    for (const item of others) {
      const key = typeof item?.path === 'string' && path.isAbsolute(item.path) ? path.resolve(item.path) : null;
      const open = key && (this.typed.get(key)?.open ?? this.expand(item.open, null));
      const now = typeof open === 'string' ? this.expand(item.text, open) : null;
      if (now === null) return false;
      const held = this.typed.get(key);
      if (held) held.now = now;
      else this.typed.set(key, { open, now });
    }
    return true;
  }

  // What the paper is to read, file by file: [{ file, text }] for each
  // whose text is not the paper's. `typed`: with what was typed in this
  // session only (what else differs was typed before it, after the paper
  // was made; those lines stay as the paper has them). Null: no such text.
  // The record's number of the file the editor calls `key`: undefined when
  // the record has no text of it.
  fileOf(key) {
    const index = this.paper?.index;
    return index?.get(key) ?? index?.get(same(key));
  }

  // A file the record does not know, typed in: the document's when a text
  // the editor holds reads it by name (a chapter added after the paper).
  // Nothing made from the record shows what is typed there.
  reads(key) {
    // (a volume may keep the name's letters composed or apart; the text has either)
    const name = path.basename(key).replace(/\.tex$/i, '');
    const stem = [...new Set([name, name.normalize('NFC'), name.normalize('NFD')])]
      .map(form => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const named = new RegExp(SOURCE_READS + '(?:' + stem + ')(?:\\.tex)?\\s*[},]', 'i');
    return [this.source, ...[...this.typed.values()].map(held => held.now)].some(text => typeof text === 'string' && named.test(text));
  }

  wanted(typed) {
    const paper = this.paper, out = [];
    const pick = (file, open, now) => {
      const then = paper.textOf?.(file) ?? (file ? null : paper.source);
      const text = typeof then !== 'string' ? null : typed ? typedOnly(then, typeof open === 'string' ? open : then, now) : now;
      if (text === null) return false;
      if (text !== then) out.push({ file, text });
      return true;
    };
    if (!pick(0, this.base, this.source)) return null;
    for (const [key, held] of this.typed) {
      const { open, now } = held, file = this.fileOf(key);
      // (TeX read it outside the record's files, or the record is older than
      // the line that reads it: nothing made from the record stands once it
      // is typed in; any other file is not the document's)
      if (file === undefined) {
        if (now !== open && (paper.inputs?.has(key) || paper.inputs?.has(same(key)) || (held.ours ||= this.reads(key)))) return null;
      } else if (!file || !pick(file, open, now)) return null;
    }
    return out;
  }

  renew() {
    if (this.closed || this.resident) return false;
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.invalidate(), 120000);
    this.deadline?.unref?.();
    return true;
  }

  async receive({ stream, seq, source, proof, through, keepalive, caret, file, others }) {
    if (keepalive === true) return stream === this.stream && this.renew();
    // (`file`: the file the caret is in, when not the root)
    const caretFile = typeof file === 'string' && path.isAbsolute(file) ? path.resolve(file) : null;
    if (seq === undefined && Number.isSafeInteger(caret)) {
      trace?.('caret', { caret, other: !!caretFile, closed: !!this.closed, paper: !!this.paper });
      if (this.closed || stream !== this.stream) return false;
      this.caret = caret;
      this.caretFile = caretFile;
      this.lead();
      return true;
    }
    if (this.closed || stream !== this.stream || !Number.isSafeInteger(seq) || seq <= this.seq) return false;
    source = this.expand(source);
    trace?.('text', { seq, caret, length: source?.length ?? null, others: others?.length ?? 0, paper: !!this.paper });
    if (source !== null && !this.take(others)) source = null;
    if (source === null) {
      this.invalidate(Number.isSafeInteger(through) && through >= 0 && through < seq ? through : seq);
      return false;
    }
    if (!this.renew()) return false;
    this.onlyNoop = this.seq === 0 && seq === 1 && source === this.source && !others?.length;
    this.seq = seq;
    this.source = source;
    this.patches = null;
    // (the caret that came with the first text: led to once the paper is read)
    if (!this.paper && Number.isSafeInteger(caret)) {
      this.caret = caret;
      this.caretFile = caretFile;
    }
    // (owed from here: a /doc poll while the paper loads must not read this
    // seq as settled without a patch, the host keeps a seq's settled state)
    this.pending = true;
    if (!this.paper) {
      if (proof && !this.savedOnly) proof = { ...proof, source: this.expand(proof.source) };
      const loading = this.loading ??= this.prepare(proof);
      const paper = await loading;
      trace?.('paper', { seq, read: !!paper, closed: !!this.closed });
      if (this.closed) return false;
      if (!paper) {
        if (!this.savedOnly) return false;
        this.outcome = { seq, result: 'no-state' };
        this.pending = false;
        this.updateViewer();
        return true;
      }
      this.paper = paper;
      this.lead();
    }
    if (this.seq !== seq) return false;
    this.pending = true;
    this.paper.seq = seq;
    this.updateViewer();
    if (!this.busy) void this.paint();
    return true;
  }

  async paint() {
    this.busy = true;
    const request = this.sheet();
    const began = performance.now();
    let patches = null;
    let reason;
    try {
      const typeset = this.typeset && (args => this.typeset({ ...args, rev: this.rev,
        decline: why => { reason = why; return null; } }));
      // All that differs from the paper, when one paragraph holds it; else
      // what was typed in this session, on the paper as it is.
      let tried = null;
      if (!this.savedOnly) patches = await this.paper.patchesFor(this.source, request.seq, typeset);
      else for (const typed of [false, true]) {
        const want = this.wanted(typed);
        trace?.('want', { typed, files: want?.map(w => w.file) ?? null });
        if (!want || want.length > 1 || tried && want[0]?.file === tried.file && want[0]?.text === tried.text) continue;
        tried = want[0] ?? {};
        patches = want.length ? await this.paper.patchesFor(want[0].text, request.seq, typeset, want[0].file) : [];
        if (patches || !currentPreview(this, request)) break;
      }
      if (patches && JSON.stringify(patches).length * 2 > budget / 16) {
        patches = null;
        reason = 'budget';
      }
    }
    catch { /* never change the result of /open or /edit */ }
    this.busy = false;
    trace?.('painted', { seq: request.seq, now: this.seq, ms: Math.round(performance.now() - began), rows: patches?.[0]?.rows?.length ?? null, reason });
    if (this.closed) return;
    if (!currentPreview(this, request)) return void this.paint();
    this.pending = false;
    this.outcome = { seq: request.seq, result: patches ? (patches.length ? 'placed' : 'unchanged') : reason ?? 'unsupported' };
    this.targets = patches?.flatMap(p => (p.rows ?? []).map(row => row.source).filter(Boolean));
    this.patches = patches;
    this.updateViewer();
  }

  // Only root ranges from the same certified source can be mapped back
  // to resident block identities. Never export project paths to the view.
  origins(engine) {
    if (engine.srcRev !== this.matchingRev || !this.targets?.length || !engine.blocks) return [];
    const spans = [];
    for (const block of engine.blocks) {
      if (block.file || block.sourceParts) continue;
      for (const target of this.targets) {
        if (target.start >= block.start && target.end <= block.end) spans.push({ ...target, id: block.id });
      }
    }
    return spans;
  }

  invalidate(through = Math.max(0, this.seq)) {
    if (this.closed) return;
    this.through = Math.max(through, this.seq);
    this.resident = this.through > this.sealed;
    // Invalidation is not an edit. A timer, a lost reply or a child
    // update must never ask /doc to wait beyond the real edit stream.
    this.seq = this.through;
    this.pending = false;
    this.patches = null;
    if (this.savedOnly) this.updateViewer();
    else if (this.paper) this.notify({ kind: 'reopen', sheet: { ...this.sheet(), revoked: true } });
    this.release();
  }

  // Each mirrored edit follows the same host sync as one ordered edit.
  // Even an undo back to the open text still has a prefix to retire.
  opened(source) {
    if (this.closed) return;
    clearTimeout(this.deadline);
    if (!this.paper) return this.abort();
    this.through = Math.max(0, this.seq);
    // (what was typed during the open, in the root or in a file it reads,
    // reaches the engine as edits after it: the changes stay until then)
    const same = source === this.source && ![...this.typed.values()].some(({ open, now }) => open !== now);
    if (source === this.source) this.matchingRev = this.rev;
    this.resident = this.through > 0 && !this.onlyNoop || !same;
    if (!this.resident || same) return this.release();
    // Expiry frees Poppler and the source. It cannot authorize old ink.
    this.deadline = setTimeout(() => this.release(), 2500);
    this.deadline?.unref?.();
  }

  seal(seq) {
    if (this.resident) this.sealed = seq;
  }

  close() {
    if (this.failed) {
      if (this.savedOnly) this.invalidate();
      return this.abort();
    }
    if (this.resident && !(this.sealed >= this.through)) return;
    this.resident = false;
    this.release();
  }

  abort() {
    this.resident = false;
    this.release();
  }

  release() {
    if (this.closed && this.waiting === this.resident) return;
    const notify = this.paper || this.waiting;
    this.waiting = this.resident;
    this.closed = true;
    clearTimeout(this.deadline);
    this.controller.abort();
    this.typeset = this.source = this.base = this.initialProof = this.patches = null;
    this.typed.clear();
    if (this.paper) this.paper.close();
    else this.loading?.then(paper => paper?.close()).catch(() => {});
    this.loading = this.paper = null;
    if (notify) this.notify({ kind: 'reopen-end', stream: this.stream, failed: !!this.failed,
      waiting: !!this.waiting, through: this.through ?? 0 });
  }
}
