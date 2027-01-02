import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { previewBudget, currentPreview, typedOnly } from './reopen-preview.js';
import { readKept, digest } from './checkpoint/reopen-state.js';
import { TOOL } from './checkpoint/reopen-record.js';
import { ReopenReplay } from './checkpoint/reopen-run.js';
import { reopenPaper } from './reopen-paper.js';
import { trace } from './checkpoint/reopen-trace.js';
import { freeOrLast } from './checkpoint/available-memory.js';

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
  // `book`: { sheets, stand } when the host shows a book's last Build and one
  // chapter of it opens (early-block.js); the record is of another document then.
  // `free`: the memory free as the document opens (bytes). What this open
  // holds, and the children it leaves parked, are given their share of that
  // (reopen-preview.js previewBudget, reopen-run.js parkedLimit); where
  // nobody says, what the system last said.
  constructor({ stream, epoch, rev, file, cwd, work, kept = work, publish, base, typeset, ahead, book = null,
    overlaid = [], load = reopenPaper, read = readKept, free = null }) {
    Object.assign(this, { stream, epoch, rev, file, cwd, work, kept, publish, base, typeset, ahead, book, load, read });
    this.free = freeOrLast(free);
    this.budget = previewBudget(this.free);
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

  // The host keeps its PDF surface and its ordinary viewport. The live
  // iframe only transports the verified rows during its staging phase.
  surface() {
    if (this.moved) return { ...this.moved, stream: this.stream, epoch: this.epoch, pending: false, budget: this.budget, pdf: this.pdf };
    if (this.closed) return null;
    const { stream, epoch, seq, pending, patches, budget } = this;
    const patch = patches?.[0];
    const size = patch && this.paper?.papers[patch.page - 1];
    // (`pdf`: the paper the rows were made for; the host paints on no other)
    return { stream, epoch, seq, pending, patch, size, budget, reset: patches?.length === 0, made: this.made,
      pdf: this.paper?.saved?.paper.pdf };
  }

  // What was typed in the chapter Live goes to first, when its book opened
  // with another (server.js chapterMoved): that text is an edit behind the
  // open, and the host has the Build's PDF on screen until the chapter's own
  // pages are (`over`), also when nothing was typed before the open was done.
  // `page` is a sheet of the same PDF; no rows: it is as it was.
  show({ page, rows, size }) {
    if (!this.pdf || !(this.resident || this.closed) || this.failed || this.over) return;
    const seq = this.shown = Math.max(0, this.seq, this.shown ?? 0) + 1;
    trace?.('show', { seq, page, rows: rows.length });
    this.moved = rows.length ? { seq, patch: { page, rows }, size, reset: false } : { seq, reset: true };
    this.updateViewer();
  }

  updateViewer() {
    this.notify({ kind: 'opening-patch', surface: this.surface() });
  }

  // The record this engine kept of the document (checkpoint/reopen-state.js),
  // with the paper kept beside it. `proof.pdf` is the hash of the PDF the
  // host has on screen: only that paper's ink is known, so nothing is made
  // for any other (a Build newer or older than the record, another file).
  // The record's text is the paper's; what the editor holds beyond it is
  // what was typed, in the last session after the paper or in this one.
  async prepare(proof) {
    const { signal } = this.controller;
    if (this.book) return proof?.pdf ? this.book.sheets.open(proof.pdf, this.book.stand) : null;
    const saved = await this.read(this.kept, this.cwd, this.file, signal, this.free);
    if (!saved || signal.aborted || saved.env?.tool !== TOOL || proof?.pdf !== saved.paper.pdf) return null;
    const at = name => path.resolve(this.cwd, name);
    // (a text not saved that TeX read outside the record's files: the
    // record was checked against the saved one, and is not of this open)
    const inputs = saved.inputs ?? [];
    if (inputs.some(([name]) => both(at(name)).some(file => this.overlaid.has(file)))) return null;
    const source = saved.files[0].text;
    const others = saved.files.slice(1).map(f => ({ names: [f.sync, at(f.path)].filter(Boolean), text: f.text }));
    const paper = await this.load(this.work, this.file, { source, rootHash: digest(source), pdf: saved.pdf,
      synctex: saved.synctex, home: saved.dir, sync: saved.paper.sync ?? undefined, others }, this.cwd, signal, undefined, this.budget);
    if (paper) {
      paper.saved = saved;
      paper.replay = new ReopenReplay(saved, null, this.free);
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
    if (this.book && paper && !this.closed) {
      const { caret, caretFile } = this;
      this.caret = this.caretFile = null;
      const text = caretFile && (this.typed.get(caretFile)?.open ?? this.saved(caretFile));
      if (Number.isSafeInteger(caret) && typeof text === 'string') {
        void paper.lead(this.request(() => this.paper === paper), caretFile, text, caret).catch(() => { /* the keystroke makes its own way */ });
      }
      return;
    }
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

  // A file's text as it is saved: what the engine opens it with when the editor holds none.
  saved(file) {
    try { return readFileSync(file, 'utf8'); } catch { return null; }
  }

  request(current) {
    return { signal: this.controller.signal, rev: this.rev, current: () => !this.closed && current() };
  }

  expand(value, base = this.base) {
    if (typeof value === 'string') return value.length * 2 <= this.budget / 8 ? value : null;
    const { start, end, text } = value ?? {};
    if (typeof base !== 'string' || typeof text !== 'string' || !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) || start < 0 || end < start || end > base.length ||
        text.length * 2 > this.budget / 8) return null;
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
      const loading = this.loading ??= this.prepare(proof);
      const paper = await loading;
      trace?.('paper', { seq, read: !!paper, closed: !!this.closed });
      if (this.closed) return false;
      if (!paper) {
        this.outcome = { seq, result: 'no-state' };
        this.pending = false;
        this.updateViewer();
        return true;
      }
      this.paper = paper;
      if (this.book) this.pdf = paper.saved.paper.pdf;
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
    const { epoch, stream, seq } = this;
    const request = { epoch, stream, seq };
    const began = performance.now();
    let patches = null;
    let reason;
    try {
      const typeset = this.typeset && (args => this.typeset({ ...args, rev: this.rev,
        decline: why => { reason = why; return null; } }));
      // All that differs from the paper, when one paragraph holds it; else
      // what was typed in this session, on the paper as it is.
      let tried = null;
      if (this.book) {
        const changed = this.source === this.base ? [] : [{ file: this.file, open: this.base, now: this.source }];
        for (const [file, { open, now }] of this.typed) if (open !== now) changed.push({ file, open, now });
        // (each takes half a second and more: one is shown when it is made, though more was typed)
        ({ patches = null, reason } = await this.paper.rows(this.request(() => true), changed));
      } else for (const typed of [false, true]) {
        const want = this.wanted(typed);
        trace?.('want', { typed, files: want?.map(w => w.file) ?? null });
        if (!want || want.length > 1 || tried && want[0]?.file === tried.file && want[0]?.text === tried.text) continue;
        tried = want[0] ?? {};
        patches = want.length ? await this.paper.patchesFor(want[0].text, request.seq, typeset, want[0].file) : [];
        if (patches || !currentPreview(this, request)) break;
      }
      if (patches && JSON.stringify(patches).length * 2 > this.budget / 16) {
        patches = null;
        reason = 'budget';
      }
    }
    catch { /* never change the result of /open or /edit */ }
    this.busy = false;
    trace?.('painted', { seq: request.seq, now: this.seq, ms: Math.round(performance.now() - began), rows: patches?.[0]?.rows?.length ?? null, reason });
    if (this.closed) return;
    if (!currentPreview(this, request)) {
      if (this.book && patches) {
        this.patches = patches;
        this.made = (this.made ?? 0) + 1;
        this.updateViewer();
        this.patches = null;
      }
      return void this.paint();
    }
    this.pending = false;
    this.made = (this.made ?? 0) + 1;
    this.outcome = { seq: request.seq, result: patches ? (patches.length ? 'placed' : 'unchanged') : reason ?? 'unsupported' };
    this.patches = patches;
    this.updateViewer();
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
    this.updateViewer();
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
      this.invalidate();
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
    if (!this.resident) this.moved = null;
    clearTimeout(this.deadline);
    this.controller.abort();
    this.typeset = this.source = this.base = this.initialProof = this.patches = null;
    this.book?.sheets.close();
    this.typed.clear();
    if (this.paper) this.paper.close();
    else this.loading?.then(paper => paper?.close()).catch(() => {});
    this.loading = this.paper = null;
    if (notify) this.notify({ kind: 'reopen-end', stream: this.stream, failed: !!this.failed,
      waiting: !!this.waiting, through: this.through ?? 0 });
  }
}
