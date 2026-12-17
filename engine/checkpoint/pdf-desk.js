// What the engine reads out of finished PDFs with pdf.js: the page count and
// the papers of a replay's file, the painted text of a canonical page, the
// glyph boxes a click is resolved against, the sizes a page's picture needs
// to be drawn as text (page-picture.js). pdf.js parses a file and builds
// its fonts in long uninterrupted stretches (100-250 ms for a book), so the
// desk does not sit on the thread that answers keystrokes: pdf-reader.js
// runs it on a thread of its own and falls back to this thread only where
// such a thread cannot be had.
import { readFileSync, statSync } from 'node:fs';
import { buildPdfPaintPage } from './canonical-paint-index.js';
import { pdfEditGlyphs, pdfGlyphPlaces } from './pdf-edit-geometry.js';
import { rememberSizes, sizedAsSeen, sizedPicture, textPicture } from './glyph-fonts.js';

/** Displayed box of every page, as the canonical renderer reports it:
 * width/height after /Rotate, in bp. */
async function pdfPapers(document) {
  const papers = [];
  for (let index = 1; index <= document.numPages; index++) {
    const page = await document.getPage(index);
    const [x1, y1, x2, y2] = page.view;
    const rotation = ((Math.round(Number(page.rotate) || 0) % 360) + 360) % 360;
    const quarterTurn = rotation === 90 || rotation === 270;
    const w = Math.abs(x2 - x1);
    const h = Math.abs(y2 - y1);
    papers.push({ w: quarterTurn ? h : w, h: quarterTurn ? w : h, rotation });
  }
  return papers;
}

export class PdfDesk {
  /** `specifier`: the pdf.js build to import; `workerSrc`: its worker file,
   * for a build that does not find it by itself. */
  constructor({ specifier, workerSrc = null }) {
    this.specifier = specifier;
    this.workerSrc = workerSrc;
    this.module = null;
    this.kept = new Map(); // key -> promise of an open document (null: unreadable)
    this.glyphSizes = new Map(); // outline -> the size it was seen at (glyph-fonts.js rememberSizes)
    this.drawn = null; // { key, document, readers }: the file pages are being drawn from
  }

  /** The pdf.js module. Rejects where the build cannot be imported: the
   * reader then reads on its own thread, where the import is the one the
   * engine always made. */
  load() {
    this.module ??= (async () => {
      const module = await import(this.specifier);
      if (typeof module?.getDocument !== 'function') throw new Error('pdf.js unavailable');
      if (this.workerSrc && module.GlobalWorkerOptions) module.GlobalWorkerOptions.workerSrc = this.workerSrc;
      return module;
    })();
    return this.module;
  }

  async #open(bytes, options = null) {
    const pdfjs = await this.load();
    return pdfjs.getDocument({
      data: new Uint8Array(bytes),
      disableWorker: true,
      stopAtErrors: true,
      isEvalSupported: false,
      ...options,
    }).promise;
  }

  /** `read` with the file whose pages are being drawn, kept open until
   * another one is drawn from: a reader scrolls through a book page by page.
   * Its images are left out (none is larger than one pixel): a photograph is
   * not decoded to learn where the text stands. */
  async #drawnFrom(file, read) {
    const { size, mtimeMs } = statSync(file);
    const key = `${file}|${size}|${mtimeMs}`;
    const release = (entry) => {
      if (entry && entry !== this.drawn && !entry.readers) void entry.document.then((document) => document.destroy()).catch(() => {});
    };
    if (this.drawn?.key !== key) {
      const before = this.drawn;
      this.drawn = { key, readers: 0, document: this.#open(readFileSync(file), { stopAtErrors: false, maxImageSize: 1, verbosity: 0 }) };
      release(before);
    }
    const entry = this.drawn;
    entry.readers++;
    try {
      return await read(await entry.document);
    } finally {
      entry.readers--;
      release(entry);
    }
  }

  #keep(key, file) {
    let document = this.kept.get(key);
    if (!document) {
      document = (async () => this.#open(readFileSync(file)))().catch(() => null);
      this.kept.set(key, document);
    }
    return document;
  }

  async #page(document, number) {
    const pdfjs = await this.load();
    if (!pdfjs.OPS || !pdfjs.Util) throw new Error('pdf.js paint index API unavailable');
    return { pdfjs, page: await document.getPage(number) };
  }

  async handle(op, args) {
    if (op === 'count') {
      // (a file that is not a whole PDF yet does not open: no count)
      const document = await this.#open(readFileSync(args.file));
      try {
        return { pages: document.numPages, papers: args.papers ? await pdfPapers(document) : null };
      } finally {
        await document.destroy().catch(() => {});
      }
    }
    if (op === 'open') return !!(await this.#keep(args.key, args.file));
    if (op === 'drop') {
      const document = this.kept.get(args.key);
      this.kept.delete(args.key);
      await Promise.resolve(document).then((opened) => opened?.destroy?.()).catch(() => {});
      return true;
    }
    if (op === 'paint') {
      const document = await this.#keep(args.key, args.file);
      if (!document) return null;
      const { pdfjs, page } = await this.#page(document, args.page);
      const [textContent, operatorList] = await Promise.all([
        page.getTextContent({ disableNormalization: true }),
        page.getOperatorList(),
      ]);
      const result = buildPdfPaintPage({
        pageNumber: args.page,
        textContent,
        operatorList,
        viewport: page.getViewport({ scale: 1 }),
        OPS: pdfjs.OPS,
        Util: pdfjs.Util,
      });
      page.cleanup?.();
      return result;
    }
    if (op === 'glyphs' || op === 'glyphsOf') {
      const document = op === 'glyphs' ? await this.#keep(args.key, args.file) : await this.#open(args.bytes);
      if (!document) return null;
      try {
        const { pdfjs, page } = await this.#page(document, args.page);
        return pdfEditGlyphs({ operatorList: await page.getOperatorList(), viewport: page.getViewport({ scale: 1 }),
          commonObjs: page.commonObjs, OPS: pdfjs.OPS, Util: pdfjs.Util });
      } finally {
        if (op === 'glyphsOf') await document.destroy().catch(() => {});
      }
    }
    if (op === 'places') {
      return this.#drawnFrom(args.file, async (document) => {
        const { pdfjs, page } = await this.#page(document, args.page);
        const places = pdfGlyphPlaces({ operatorList: await page.getOperatorList(), viewport: page.getViewport({ scale: 1 }),
          commonObjs: page.commonObjs, OPS: pdfjs.OPS, Util: pdfjs.Util });
        page.cleanup();
        return places;
      });
    }
    if (op === 'sized') {
      const svg = readFileSync(args.file, 'utf8');
      if (!args.places) return sizedAsSeen(svg, this.glyphSizes);
      const sized = sizedPicture(svg, args.places);
      rememberSizes(sized, this.glyphSizes);
      return sized;
    }
    if (op === 'text') return textPicture(args.svg);
    throw new Error(`pdf desk: unknown request ${op}`);
  }

  async close() {
    const kept = [...this.kept.values(), this.drawn?.document];
    this.kept.clear();
    this.drawn = null;
    await Promise.all(kept.map((document) =>
      Promise.resolve(document).then((opened) => opened?.destroy?.()).catch(() => {})));
  }
}
