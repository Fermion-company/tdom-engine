import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { instrumentEditRegions } from '../edit-regions.js';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
// A record is replayed only by the engine that made it: another daemon may
// read a body another way.
export const TOOL = digest(['daemon.lua', 'job-body.js', '../edit-regions.js']
  .map(name => digest(readFileSync(new URL(name, import.meta.url)))).join(' '));

// What TeX was last sent for each block, by the block's identity (an index
// moves with every edit before it). Replayed in document order from
// checkpoint zero, the bodies bring a fresh root to the state the resident
// typeset each block in: the next session reads the record and typesets what
// is typed while the document is still opening (tex64-internal #152).
export class ReopenRecord {
  #sent = new Map();

  // `text`: the source the body was made of, null when it has none of its
  // own (the continuation of a block typeset elsewhere). `prelude`, `suffix`:
  // what the engine put around that source (job-body.js).
  note(block, text, prelude, suffix, body) {
    this.#sent.set(block.id, { text, prelude, suffix, body });
  }

  clear() {
    this.#sent.clear();
  }

  // The document's blocks in order, each with what replays it, up to the
  // first one this engine did not typeset as it stands (a block held from a
  // cache, one whose earlier version stands in for a command being typed).
  // `fileOf(block)`: the index of the block's file, or -1 when its text is
  // not a range of one file.
  entries(blocks, fileOf) {
    const live = new Map();
    const entries = [];
    let complete = true;
    for (const block of blocks) {
      const sent = this.#sent.get(block.id);
      if (sent) live.set(block.id, sent);
      if (!complete) continue;
      if (!sent || sent.text != null && sent.text !== block.text) {
        complete = false;
        continue;
      }
      const job = digest(sent.body);
      const file = sent.text == null ? -1 : fileOf(block);
      entries.push(file < 0
        ? { job, raw: sent.body.toString('utf8') }
        : { job, file, start: block.start, end: block.end, source: digest(block.text), pre: sent.prelude,
          ...(sent.suffix ? { post: sent.suffix } : {}) });
    }
    // (blocks that are gone leave no body behind)
    this.#sent = live;
    return entries;
  }
}

// The body the engine sends for `text` between `prelude` and `suffix`, as
// job-body.js makes it.
export function jobBodyOf(prelude, text, suffix = '') {
  return prelude + instrumentEditRegions(text).text + suffix;
}

// What a save takes from the engine, in one turn of the loop: the record and
// the paths of the paper it replays. Null while the engine owes any work, or
// its exact paper is not this revision's: a record of a text the paper does
// not show could not be checked against it.
export function reopenSnapshot(engine, busy) {
  const record = engine.reopenRecord;
  const canonical = engine.canonical;
  if (!record || engine.closed || engine.opening || busy || engine.mode !== 'structured' ||
      engine.previewPolicy !== 'structured' || canonical.running || canonical.pendingJob || !engine.blocks?.length) return null;
  const source = engine.getSource();
  const paper = canonical.last;
  // (the source map is kept under the name of a compressed one)
  if (!paper || paper.rev !== engine.srcRev || !/\.gz$/i.test(paper.synctex ?? '') || !paper.inputManifest ||
      paper.retired || !canonical.sourceMatches(source, paper.id)) return null;
  const files = [{ path: engine.file, text: source }];
  const index = new Map([[null, 0]]);
  const fileOf = block => {
    if (block.sourceParts || !Number.isSafeInteger(block.start) || !Number.isSafeInteger(block.end)) return -1;
    const name = block.file ?? null;
    let i = index.get(name);
    if (i === undefined) {
      const logical = path.resolve(engine.docDir, name);
      const text = engine.includes.get(logical)?.text;
      // (`sync`: the name the paper's source map has for it, when not its own:
      // a text not saved yet is read from the engine's copy)
      const sync = paper.syncInputAliases?.get(logical);
      i = typeof text === 'string' ? files.push({ path: name, text, ...(typeof sync === 'string' ? { sync } : {}) }) - 1 : -1;
      index.set(name, i);
    }
    return i >= 0 && files[i].text.slice(block.start, block.end) === block.text ? i : -1;
  };
  const jobs = record.entries(engine.blocks, fileOf);
  if (!jobs.length) return null;
  const own = new Set(files.map(f => path.resolve(engine.docDir, f.path)));
  const inputs = [];
  for (const [logical, sha256] of paper.inputManifest) {
    const rel = path.relative(engine.docDir, logical);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || own.has(logical)) continue;
    let stats;
    try { stats = statSync(logical); } catch { return null; }
    inputs.push([rel.split(path.sep).join('/'), sha256, stats.size, stats.mtimeMs]);
  }
  let file;
  try { file = realpathSync(path.resolve(engine.docDir, engine.file)); } catch { return null; }
  const env = { tool: TOOL, backend: engine.blocks.find(block => block.galley?.backend)?.galley.backend ?? null };
  return {
    identity: `${paper.pdfHash}:${paper.rootDigest}:${jobs.length}`,
    paper: { pdf: paper.pdf, synctex: paper.synctex },
    record: {
      file, files, jobs, inputs, env,
      blocks: engine.blocks.length,
      paper: {
        pdf: paper.pdfHash, synctex: paper.synctexHash, pages: paper.pageCount,
        // (the names the paper's source map calls the root and its directory
        // by; a Build's, taken in as it was, has the project's own)
        sync: paper.importedBuildProfile ? null
          : { cwd: canonical.workDir, file: path.join(canonical.workDir, 'canon.tex') },
      },
    },
  };
}
