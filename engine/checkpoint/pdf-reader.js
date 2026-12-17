// The engine's side of its PDF desk (pdf-desk.js): requests go to a thread
// that does nothing else, so that parsing a file and building its fonts
// never stands between a keystroke and its answer.
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PdfDesk } from './pdf-desk.js';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../web/pdfjs');

/** The pdf.js build a reader uses: the host's (TDOM_PDFJS_PATH), else the
 * one the viewer ships. */
export function pdfjsBuild() {
  const configured = String(process.env.TDOM_PDFJS_PATH ?? '').trim();
  const worker = configured && path.isAbsolute(configured)
    ? path.join(path.dirname(configured), path.basename(configured).includes('.min.')
      ? 'pdf.worker.min.mjs'
      : 'pdf.worker.mjs')
    : path.join(WEB, 'pdf.worker.min.mjs');
  return {
    specifier: configured
      ? (path.isAbsolute(configured) ? pathToFileURL(configured).href : configured)
      : pathToFileURL(path.join(WEB, 'pdf.min.mjs')).href,
    workerSrc: pathToFileURL(worker).href,
  };
}

export class PdfReader {
  constructor(options) {
    this.options = options;
    this.worker = null;
    this.desk = null; // set once the thread turned out not to be usable
    this.waiting = new Map(); // id -> { op, args, resolve, reject }
    this.sequence = 0;
    this.closed = false;
  }

  /** One request of the desk; resolves with its answer, rejects as the
   * desk's own work rejects. */
  ask(op, args = {}) {
    if (this.closed) return Promise.reject(new Error('pdf reader closed'));
    if (this.desk) return this.desk.handle(op, args);
    const worker = this.#thread();
    if (!worker) return this.#here().handle(op, args);
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      this.waiting.set(id, { op, args, resolve, reject });
      // (an answer that is waited for keeps the process; an idle thread does not)
      worker.ref();
      worker.postMessage({ id, op, args });
    });
  }

  /** Have the thread up, and pdf.js loaded on it, before the first file is
   * to be read: the first replay's pages are shown once its PDF is read. */
  start() {
    if (!this.closed && !this.desk) this.#thread();
  }

  #thread() {
    if (this.worker) return this.worker;
    // (TDOM_PDF_THREAD=0: read on this thread, as before the reader had one)
    if (process.env.TDOM_PDF_THREAD === '0') return null;
    let worker;
    try {
      worker = new Worker(new URL('./pdf-thread.js', import.meta.url), { workerData: this.options });
    } catch {
      return null;
    }
    worker.unref();
    worker.on('message', ({ id, value, error, unavailable }) => {
      if (unavailable) { this.#readHere(worker); return; }
      const asked = this.waiting.get(id);
      if (!asked) return;
      this.waiting.delete(id);
      if (!this.waiting.size) worker.unref();
      if (error === undefined) asked.resolve(value);
      else asked.reject(new Error(error));
    });
    worker.on('error', () => this.#readHere(worker));
    worker.on('exit', () => this.#readHere(worker));
    this.worker = worker;
    return worker;
  }

  #here() {
    return this.desk ??= new PdfDesk(this.options);
  }

  /** The thread could not be used or is gone: what was asked of it, and
   * everything asked from here on, is read on this thread. */
  #readHere(worker) {
    if (this.worker !== worker) return;
    this.worker = null;
    void worker.terminate().catch(() => {});
    const asked = [...this.waiting.values()];
    this.waiting.clear();
    if (this.closed) {
      for (const { reject } of asked) reject(new Error('pdf reader closed'));
      return;
    }
    const desk = this.#here();
    for (const { op, args, resolve, reject } of asked) desk.handle(op, args).then(resolve, reject);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const worker = this.worker;
    this.worker = null;
    for (const { reject } of this.waiting.values()) reject(new Error('pdf reader closed'));
    this.waiting.clear();
    await worker?.terminate().catch(() => {});
    await this.desk?.close();
  }
}
