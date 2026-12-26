// The text of each chapter as the last Build of a book read it, kept beside
// the pictures of that Build's sheets. A paragraph typed in again after the
// Build is told from the one its sheet has (early-block.js sincePaper), in
// this session or in a later one. A file saved after the Build is not kept:
// what the Build read of it is not known any more.
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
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

export const paperText = (dir, file) => readFile(path.join(dir, nameOf(file)), 'utf8').catch(() => null);

/** Drops the folders of `paper`'s own PDF an earlier Build left beside it. */
export async function dropOlderPapers(dir) {
  const name = path.basename(dir), pdf = name.slice(0, name.indexOf('-') + 1);
  for (const other of await readdir(path.dirname(dir))) {
    if (pdf && other !== name && other.startsWith(pdf)) await rm(path.join(path.dirname(dir), other), { recursive: true, force: true });
  }
}
