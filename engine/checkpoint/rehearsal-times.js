// The time a rehearsal spent on each slide, kept with the project
// (docs/03, 「beamer」): <project>/.tex64/rehearsal.json, beside the host's
// own per-project files. One file for the project, an entry per root file
// (a project may hold more than one talk), a time per slide name
// (web/present-core.js frameKeys).
//
// A file that is missing, unreadable or of another shape reads as no times:
// a rehearsal's times are a convenience, never a reason to fail an open.
import fs from 'node:fs';
import path from 'node:path';

const RELATIVE = path.join('.tex64', 'rehearsal.json');
const VERSION = 1;

const entryName = (docDir, filePath) => path.relative(docDir, filePath).split(path.sep).join('/');

function readAll(docDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(docDir, RELATIVE), 'utf8'));
    return data?.version === VERSION && data.files && typeof data.files === 'object' ? data : null;
  } catch {
    return null;
  }
}

/** Map(slide name -> ms) of the root file `filePath` in the project `docDir`. */
export function readRehearsalTimes(docDir, filePath) {
  const slides = readAll(docDir)?.files[entryName(docDir, filePath)]?.slides;
  const times = new Map();
  if (slides && typeof slides === 'object') {
    for (const [key, ms] of Object.entries(slides)) {
      if (key && Number.isFinite(ms) && ms >= 0) times.set(key, Math.round(ms));
    }
  }
  return times;
}

/**
 * Writes the root file's times, leaving the other root files' as they are.
 * An empty map takes the entry out, and the file with the last entry.
 * Written beside the file and renamed over it, so a reader never sees half.
 */
export function writeRehearsalTimes(docDir, filePath, times) {
  const file = path.join(docDir, RELATIVE);
  const data = readAll(docDir) ?? { version: VERSION, files: {} };
  const name = entryName(docDir, filePath);
  if (times.size) data.files[name] = { slides: Object.fromEntries(times) };
  else delete data.files[name];
  if (!Object.keys(data.files).length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const partial = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(partial, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(partial, file);
}
