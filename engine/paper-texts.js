// The text of each chapter as the last Build of a book read it, kept beside
// the pictures of that Build's sheets. A paragraph typed in again after the
// Build is told from the one its sheet has (early-block.js sincePaper), in
// this session or in a later one. A file saved after the Build is not kept:
// what the Build read of it is not known any more. What an earlier Build read
// of it is then the nearest there is (a Build in a terminal, an edit in
// another editor, and the book opened after both): most of its paragraphs are
// those of this Build, and one that is not is not found in its ink.
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fnv1a } from './hash.js';

const nameOf = (file) => `${fnv1a(path.resolve(file))}.tex`;

/** Keeps in `dir` what of `files` is as old as `pdf`; those kept before stay as they are. */
export async function keepPaperTexts(dir, pdf, files) {
  const made = (await stat(pdf)).mtimeMs;
  await mkdir(dir, { recursive: true });
  const kept = new Set(await readdir(dir));
  await Promise.all([...new Set(files)].filter((file) => !kept.has(nameOf(file))).map(async (file) => {
    try {
      const text = await readFile(file, 'utf8');
      // (asked after the read: a save in between is seen)
      if ((await stat(file)).mtimeMs > made) return;
      const to = path.join(dir, nameOf(file)), partial = `${to}.${process.pid}.tmp`;
      await writeFile(partial, text);
      await rename(partial, to);
    } catch { /* no such file, or no room: its paragraphs are placed by those around them */ }
  }));
}

/** The text of `file` this Build read, or the last one known before it; null when there is neither. */
export const paperText = (dir, file) => readFile(path.join(dir, nameOf(file)), 'utf8')
  .catch(() => readFile(path.join(dir, OLDER + nameOf(file)), 'utf8')).catch(() => null);

const OLDER = 'older-';

/** Drops the folders of `paper`'s own PDF an earlier Build left beside it,
 * but for the texts of files this Build's own are not known of. */
export async function dropOlderPapers(dir) {
  const name = path.basename(dir), pdf = name.slice(0, name.indexOf('-') + 1), texts = path.join(dir, 'texts');
  const others = pdf ? (await readdir(path.dirname(dir))).filter((other) => other !== name && other.startsWith(pdf)) : [];
  // (the latest Build first: its text is the one that stays)
  const made = await Promise.all(others.map((other) => stat(path.join(path.dirname(dir), other)).then((s) => s.mtimeMs, () => 0)));
  for (const other of others.map((o, k) => [o, made[k]]).sort((a, b) => b[1] - a[1]).map(([o]) => path.join(path.dirname(dir), o))) {
    const kept = new Set(await readdir(texts).catch(() => []));
    const left = (await readdir(path.join(other, 'texts')).catch(() => [])).filter((text) => text.endsWith('.tex'));
    // (a text that Build read itself before one it had from the Build before it)
    for (const text of left.sort((a, b) => a.startsWith(OLDER) - b.startsWith(OLDER))) {
      const own = text.replace(OLDER, '');
      if (kept.has(own) || kept.has(OLDER + own)) continue;
      kept.add(OLDER + own);
      await mkdir(texts, { recursive: true });
      await copyFile(path.join(other, 'texts', text), path.join(texts, OLDER + own)).catch(() => {});
    }
    await rm(other, { recursive: true, force: true });
  }
}

/**
 * The contents files (.toc, .lof, .lot) the Build `pdf` left beside it, for
 * the chapter that prints them: as it opens, its table is as long as in the
 * book, not empty until its headings are laid out (boot-root.js). A file a
 * Build is writing now, or a broken one, is left out: { ext: text }.
 */
export function paperContents(pdf) {
  const found = {};
  for (const ext of ['toc', 'lof', 'lot']) {
    let text;
    try { text = readFileSync(pdf.replace(/\.pdf$/i, `.${ext}`), 'utf8'); } catch { continue; }
    const whole = text.endsWith('\n') && !/[\0-\x08\x0b-\x1f\ufffd]/.test(text) &&
      text.split('\n').every((line) => !line.trim() || /^\s*\\/.test(line) && balanced(line));
    if (whole) found[ext] = text;
  }
  return found;
}

function balanced(line) {
  let depth = 0;
  for (let i = 0; i < line.length && depth >= 0; i++) {
    if (line[i] === '\\') i++;
    else if (line[i] === '{') depth++;
    else if (line[i] === '}') depth--;
  }
  return depth === 0;
}
