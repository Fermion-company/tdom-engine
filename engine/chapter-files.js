// The files the chapters of a long book read themselves (a section in a file
// of its own, a picture), for what is typed in one before its chapter is laid
// out (early-block.js): whose sheets it is on, and what the text before it
// counts. \input, \include and \subfile, as include-expander.js takes them up,
// \subfix around the name as well.
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { stripTexComments } from './checkpoint/def-watch.js';
import { resolveProjectInput } from './project-inputs.js';

const READS = /\\(?:input|include|subfile)\s*\{\s*(?:\\subfix\s*\{([^{}\\#]+)\}\s*|([^{}\\#]+))\}/g;
const DEEPEST = 4;

export class ChapterFiles {
  // `docDir`: the root's folder; `chapters`: their files.
  constructor({ docDir, sourceDir = docDir, chapters }) {
    Object.assign(this, { docDir, sourceDir, chapters: [...new Set(chapters.map((file) => path.resolve(file)))] });
    this.known = new Map();
    this.owners = new Map();
  }

  // A file's text on disk, kept while the file is the same.
  read(file) {
    let stamp;
    try { const st = statSync(file); stamp = `${st.mtimeMs}:${st.size}`; } catch { return null; }
    const known = this.known.get(file);
    if (known?.stamp === stamp) return known;
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { return null; }
    const made = { stamp, text };
    this.known.set(file, made);
    return made;
  }

  // `text` of `file` with the files it reads in their places; `into(file, at)`
  // is told where each begins.
  flat(file, text, into = () => {}, open = [file]) {
    if (!/\\(?:input|include|subfile)\b/.test(text)) return text;
    let out = '', from = 0;
    const plain = stripTexComments(text);
    for (const m of plain.matchAll(READS)) {
      const at = this.resolved(m[1] ?? m[2], file);
      if (!at || open.includes(at) || open.length > DEEPEST) continue;
      const read = this.read(at);
      if (!read) continue;
      out += plain.slice(from, m.index);
      const start = out.length;
      into(at, start);
      out += this.flat(at, read.text, (inner, place) => into(inner, start + place), [...open, at]);
      from = m.index + m[0].length;
    }
    return out + plain.slice(from);
  }

  resolved(name, file) {
    return resolveProjectInput(name, { docDir: this.docDir, sourceDir: this.sourceDir, baseDir: path.dirname(file), extensions: ['.tex'] })?.actualPath ?? null;
  }

  /** The files `chapter` reads, each with the chapter's text up to it. */
  readBy(chapter) {
    const found = new Map(), own = this.read(chapter);
    if (!own) return found;
    const flat = this.flat(chapter, own.text, (file, at) => { if (!found.has(file)) found.set(file, at); });
    for (const [file, at] of found) found.set(file, flat.slice(0, at));
    return found;
  }

  /** The chapter `file` is, or is read by; null when none is. */
  chapterOf(file) {
    const real = path.resolve(file);
    if (this.chapters.includes(real)) return real;
    // (asked with every keystroke in it)
    const known = this.owners.get(real) ?? this.chapters.find((chapter) => this.readBy(chapter).has(real)) ?? null;
    if (known) this.owners.set(real, known);
    return known;
  }

  /** The chapter's text up to where `above`, the first of `file`'s own, ends. */
  above(file, above) {
    const real = path.resolve(file), chapter = this.chapterOf(real);
    return `${chapter && chapter !== real ? this.readBy(chapter).get(real) : ''}${this.flat(real, above)}`;
  }

  /** All of them, the chapters first. */
  all() {
    return [...new Set([...this.chapters, ...this.chapters.flatMap((chapter) => [...this.readBy(chapter).keys()])])];
  }
}
