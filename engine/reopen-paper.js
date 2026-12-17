import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, realpath, unlink } from 'node:fs/promises';
import { totalmem } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import { execFile } from './proc.js';
import { isPathInside } from './project-inputs.js';
import { parsePdfPageGeometries } from './checkpoint/canonical.js';
import { pdfPageSvgArgs } from './checkpoint/util/svg.js';
import { changedLines, indexSheets, previewBudget } from './reopen-preview.js';
import { trace } from './checkpoint/reopen-trace.js';

const budget = previewBudget(totalmem());
const execute = promisify(execFile);
const run = (command, args, options) => execute('nice', ['-n', '10', command, ...args], options);
const sha = data => createHash('sha256').update(data).digest('hex');

// The host has checked the Build manifest. Bind the bytes actually read by
// Poppler to that same proof, even if a new Build replaces the cache.
async function snapshot(root, artifact, target, signal) {
  const file = artifact.filePath;
  if (!isPathInside(root, file) || !(await lstat(file)).isFile() ||
      !isPathInside(await realpath(root), await realpath(file))) throw new Error('unavailable artifact');
  const hash = createHash('sha256');
  const input = createReadStream(file);
  input.on('data', chunk => hash.update(chunk));
  await pipeline(input, createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal });
  if (hash.digest('hex') !== artifact.sha256) throw new Error('changed artifact');
}

// Keep an index, never a whole decompressed SyncTeX file. Relative input
// names are reported from the Build cwd, not the root file's directory.
// `file`: the name the map has for the file, or the names it may have.
export async function readSheets(input, file, source, cwd = path.dirname([].concat(file)[0]), select = null) {
  let lines = 2;
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lines++;
  const index = select ? { length: lines, select, x: {}, y: {} } : new Int32Array(lines);
  if (!select) index.y = new Float32Array(lines);
  index.frames = select ? {} : new Int32Array(lines * 6);
  const normal = name => path.resolve(cwd, name).replace(/^[a-z]:/, drive => drive.toUpperCase());
  const names = new Set([].concat(file).map(normal));
  let post = false;
  let tag, carry = '', sheet = 0, header = '', paged = false;
  const reader = createGunzip();
  reader.setEncoding('utf8');
  if (typeof input.pipe === 'function') input.on('error', error => reader.destroy(error)).pipe(reader);
  else reader.end(input);
  async function* chunks() {
    yield* reader;
    yield '\n';
  }
  try {
    for await (const chunk of chunks()) {
      const block = carry + chunk;
      const end = block.lastIndexOf('\n') + 1;
      carry = block.slice(end);
      if (carry.length > budget / 64) return null;
      const rows = block.slice(0, end);
      // (the header ends where the first sheet opens, whichever file's it is)
      if (!paged) {
        header += rows;
        if (header.length > budget / 32) return null;
        paged = /^\{\d+\r?$/m.test(rows);
      }
      for (const m of rows.matchAll(/^Input:(\d+):(.+)$/gm)) {
        if (!names.has(normal(m[2]))) continue;
        if (tag && tag !== +m[1]) return null;
        tag = +m[1];
      }
      // A file the root reads is named where it is first read, sheets into
      // the map: the sheet it is on is counted from the start.
      if (tag) sheet = indexSheets(rows, tag, index, sheet, index.y);
      else for (const m of rows.matchAll(/^\{(\d+)\r?$/gm)) sheet = +m[1];
      const after = post ? 0 : rows.indexOf('Post scriptum:');
      if (after >= 0) {
        if (rows.slice(post ? 0 : after + 'Post scriptum:'.length).trim()) return null;
        post = true;
      }
    }
    if (!tag || !/^Magnification:1000\r?$/m.test(header) || !/^Unit:1\r?$/m.test(header) ||
        !/^X Offset:0\r?$/m.test(header) || !/^Y Offset:0\r?$/m.test(header)) return null;
    return index;
  } finally {
    input.destroy?.();
  }
}

// `proof.home`: where the paper's files are kept when not in the project
// (the engine's own copy). `proof.sync`: the names its source map calls the
// root file and the compile's directory by, when not the project's.
export async function reopenPaper(work, file, proof, cwd, signal, render = run) {
  const source = proof?.source;
  if (typeof source !== 'string' || sha(source) !== proof.rootHash ||
      !/\.tex$/i.test(file) || !isPathInside(cwd, file)) return null;
  const pdf = path.join(work, 'reopen-' + randomUUID() + '.pdf');
  const trace = pdf + '.synctex.gz';
  const home = proof.home ?? cwd;
  const syncFile = proof.sync?.file ?? file, syncDir = proof.sync?.cwd ?? cwd;
  let keepTrace = false;
  try {
    await snapshot(home, proof.pdf, pdf, signal);
    await snapshot(home, proof.synctex, trace, signal);
    const limit = Math.max(1, Math.floor(budget / 8192));
    const { stdout } = await render('pdfinfo', ['-f', '1', '-l', String(limit), pdf],
      { signal, timeout: 5000, maxBuffer: Math.floor(budget / 16) });
    const pageCount = Number(/^Pages:\s*(\d+)/m.exec(stdout)?.[1]);
    if (!(pageCount >= 1 && pageCount <= limit)) throw new Error('invalid page count');
    const papers = parsePdfPageGeometries(stdout, pageCount);
    if (papers.length !== pageCount || papers.some(p => !p || p.rotation || !(p.w > 0 && p.h > 0))) {
      throw new Error('unsupported geometry');
    }
    // An oversized index falls back to a streaming lookup for just the
    // edited lines. The read-only trace stays bound to this Build.
    let lines = 2;
    for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lines++;
    // (`proof.others`: the files the root reads, [{ names, text }] from the
    // second on; their lines are looked up in the same map when typed in)
    const others = Array.isArray(proof.others) && proof.others.length ? proof.others : null;
    const read = (names, text, select) => readSheets(createReadStream(trace, { signal }), names, text, syncDir, select);
    const large = lines * 36 > budget / 8;
    const sheets = large ? null : await read(syncFile, source);
    if (!large && !sheets || signal.aborted) throw new Error('unavailable source map');
    const paper = new ReopenPaper({ source, pdf, papers, pageCount, sheets, signal, render });
    if (large || others) {
      keepTrace = true;
      paper.trace = trace;
      if (large) paper.lookup = select => read(syncFile, source, select);
      paper.others = others;
      paper.read = read;
    }
    return paper;
  } catch {
    await unlink(pdf).catch(() => {});
    return null;
  } finally { if (!keepTrace) await unlink(trace).catch(() => {}); }
}

export class ReopenPaper {
  constructor({ source, pdf, papers, pageCount, sheets, signal, render = run }) {
    Object.assign(this, { source, pdf, papers, pageCount, sheets, signal, render });
    this.pages = new Map();
    this.pending = new Map();
    this.queue = Promise.resolve();
    this.closed = false;
  }

  close() {
    this.closed = true;
    this.replay?.drop();
    this.pages.clear();
    this.sheets = null;
    this.source = '';
    this.lookup = null;
    if (this.trace) void unlink(this.trace).catch(() => {});
    if (this.pdf) void this.queue.then(() => unlink(this.pdf)).catch(() => {});
  }

  // Evict only completed images. Queue requests separately so a change
  // in the viewport cannot evict still-pending visible pages.
  page(n) {
    if (this.closed || !Number.isSafeInteger(n) || n < 1 || n > this.pageCount) return null;
    if (this.pages.has(n)) return this.pages.get(n);
    if (this.pending.has(n)) return this.pending.get(n);
    if (this.pending.size >= Math.max(2, Math.floor(budget / 2 ** 22))) return null;
    const task = this.queue.then(async () => {
      if (this.closed) return null;
      const options = { maxBuffer: Math.floor(budget / 16), timeout: 5000, signal: this.signal };
      const { stdout: image } = await this.render('pdftocairo', pdfPageSvgArgs(n, this.pdf, '-'), { ...options, encoding: 'buffer' });
      if (this.closed) return null;
      const { stdout: tsv } = await this.render('pdftotext', ['-tsv', '-f', String(n), '-l', String(n), this.pdf, '-'], options);
      const bytes = image.length * 3 + tsv.length * 2;
      if (this.closed || bytes > budget / 8) return null;
      const entry = { image: image.toString('base64'), tsv, bytes };
      let total = bytes;
      for (const old of this.pages.values()) total += old.bytes;
      for (const [page, old] of this.pages) {
        if (total <= budget / 4) break;
        this.pages.delete(page);
        total -= old.bytes;
      }
      this.pages.set(n, entry);
      return entry;
    }).catch(() => null).finally(() => this.pending.delete(n));
    this.queue = task.then(() => {});
    this.pending.set(n, task);
    return task;
  }

  // The text the paper shows of file `file` (0: the root; from 1: the files
  // the root reads, as the record lists them).
  textOf(file) {
    return file ? this.others?.[file - 1]?.text ?? null : this.source;
  }

  // Line to page and baseline for one file. A file the root reads is
  // indexed when it is first typed in.
  sheetsFor(file, numbers) {
    if (!file) return this.sheets ?? this.lookup(numbers);
    const other = this.others?.[file - 1];
    if (!other || !this.read) return null;
    return other.sheets ??= this.read(other.names, other.text).catch(() => null);
  }

  async patchesFor(text, seq, typeset, file = 0) {
    if (this.closed || this.seq !== seq) return null;
    const then = this.textOf(file);
    if (typeof then !== 'string') return null;
    const changes = changedLines(then, text, budget / 4, !!this.saved, file > 0);
    trace?.('lines', { file, changed: changes?.length ?? null });
    if (!changes) return null;
    if (!changes.length) return [];
    if (!typeset) return null;
    if (file) for (const edit of changes) edit.file = file;
    const sheets = await this.sheetsFor(file, new Set(changes.map(edit => edit.number)));
    trace?.('sheets', { file, read: !!sheets, page: sheets?.[changes[0].number] ?? null, y: sheets?.y?.[changes[0].number] ?? null });
    if (!sheets || this.closed || this.seq !== seq) return null;
    const byPage = new Map();
    for (const edit of changes) {
      const n = sheets[edit.number];
      edit.baseline = sheets.y[edit.number];
      edit.anchorX = sheets.x?.[edit.number];
      if (!(n > 0 && n <= this.pageCount && edit.baseline > 0)) return null;
      if (!byPage.has(n)) byPage.set(n, []);
      byPage.get(n).push(edit);
    }
    if (this.saved && byPage.size !== 1) return null;
    const patches = [];
    let remaining = Math.floor(budget / 16) - 4;
    for (const [page, edits] of [...byPage].sort(([a], [b]) => a - b)) {
      const entry = await this.page(page);
      if (!entry || this.seq !== seq || this.closed) return null;
      const rows = await typeset({ page, saved: this.saved, replay: this.replay, size: this.papers[page - 1], entry, edits, sheets, budget,
        signal: this.signal, current: () => !this.closed && this.seq === seq });
      if (this.closed || this.seq !== seq) return null;
      if (!rows) return null;
      // An upstream line break invalidates every downstream Build anchor.
      if (patches.length + 1 < byPage.size && rows.some(row => row.delta)) return null;
      const patch = { page, rows };
      remaining -= JSON.stringify(patch).length * 2 + (patches.length ? 2 : 0);
      if (remaining < 0) return null;
      patches.push(patch);
    }
    return patches;
  }
}
