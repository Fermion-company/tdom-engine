import { createHash, randomUUID } from 'node:crypto';
import { open, mkdir, rename, realpath, rm, lstat, stat, copyFile, readdir } from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { previewBudget } from '../reopen-preview.js';
import { availableMemoryOrLast } from './available-memory.js';

const pack = promisify(gzip), unpack = promisify(gunzip);
// The most a kept record may take, packed: a part of what one open may hold
// (reopen-preview.js), by the memory free when it is kept or read (`free`,
// bytes; asked of the system when whoever calls has not).
const stateLimit = async free => Math.floor(previewBudget(free ?? await availableMemoryOrLast()) / 8);
export const SCHEMA = 2;
// Root files whose last paper is kept: the oldest go first.
const KEPT_MAX = 24;
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function boundedRead(file, max) {
  if (!(await lstat(file)).isFile()) throw new Error('state file');
  const fd = await open(file, 'r');
  try {
    const { size } = await fd.stat();
    if (!size || size > max) throw new Error('state size');
    const bytes = Buffer.alloc(size);
    if ((await fd.read(bytes, 0, size, 0)).bytesRead !== size) throw new Error('short read');
    return bytes;
  } finally { await fd.close(); }
}

// The engine's own work directory holds what it keeps between sessions (the
// app's persists, as for the aux seeds): never the project, whose files can
// come from another machine and are not to be replayed as TeX on trust.
export async function stateHome(work, create = false) {
  let dir = await realpath(work);
  for (const name of ['reopen-state', 'v' + SCHEMA]) {
    dir = path.join(dir, name);
    if (create) await mkdir(dir, { mode: 0o700 }).catch(err => { if (err.code !== 'EEXIST') throw err; });
    if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) throw new Error('state home');
  }
  return dir;
}

// One place per root file.
export const stateSlot = file => digest(file);

export async function fileDigest(file, signal) {
  const h = createHash('sha256');
  for await (const bytes of createReadStream(file, { signal })) h.update(bytes);
  return h.digest('hex');
}

async function writeDurably(file, bytes) {
  const fd = await open(file, 'wx', 0o600);
  try {
    await fd.writeFile(bytes);
    await fd.sync();
  } finally { await fd.close(); }
}

// The paper and the record that replays it are replaced together: a reader
// binds the paper's bytes to the record's hashes, and takes neither when the
// two are of different saves.
//   record: { file, files, jobs, inputs, env, paper: { pdf, synctex, pages, sync } }
//   paper:  { pdf, synctex } paths of the bytes `record.paper` names
export async function keepState(work, record, paper, free = null) {
  const saved = Date.now();
  const data = await pack(Buffer.from(JSON.stringify({ ...record, schema: SCHEMA, saved })));
  if (data.length > await stateLimit(free)) throw new Error('state budget');
  const home = await stateHome(work, true);
  const name = stateSlot(record.file);
  const target = path.join(home, name);
  const staged = path.join(home, name + '.' + randomUUID() + '.new');
  await mkdir(staged, { mode: 0o700 });
  try {
    await Promise.all([
      copyFile(paper.pdf, path.join(staged, 'paper.pdf'), constants.COPYFILE_FICLONE),
      copyFile(paper.synctex, path.join(staged, 'paper.synctex.gz'), constants.COPYFILE_FICLONE),
      writeDurably(path.join(staged, 'state.bin'), data),
      // (what the host reads to show the paper before the engine is up, and
      // to read its source map: `sync.file` is the name the map has for the
      // root file, null when it has the file's own)
      writeDurably(path.join(staged, 'paper.json'), JSON.stringify({
        schema: SCHEMA, saved, file: record.file, source: digest(record.files[0].text),
        pdf: record.paper.pdf, pages: record.paper.pages, sync: record.paper.sync ?? null,
      })),
    ]);
    const retired = path.join(home, name + '.' + randomUUID() + '.old');
    const had = await rename(target, retired).then(() => true, err => {
      if (err.code !== 'ENOENT') throw err;
      return false;
    });
    await rename(staged, target);
    if (had) await rm(retired, { recursive: true, force: true });
  } finally {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
  }
  await prune(home, name).catch(() => {});
  return target;
}

// What an interrupted save left behind, and the papers of the files opened
// longest ago.
async function prune(home, keep) {
  const kept = [];
  for (const entry of await readdir(home)) {
    const file = path.join(home, entry);
    const { mtimeMs } = await stat(file).catch(() => ({ mtimeMs: NaN }));
    if (/^[0-9a-f]{64}\.[0-9a-f-]{36}\.(?:new|old)$/.test(entry)) {
      if (Date.now() - mtimeMs > 600000) await rm(file, { recursive: true, force: true }).catch(() => {});
    } else if (/^[0-9a-f]{64}$/.test(entry) && entry !== keep) kept.push([mtimeMs, file]);
  }
  kept.sort((a, b) => b[0] - a[0]);
  for (const [, file] of kept.slice(KEPT_MAX - 1)) await rm(file, { recursive: true, force: true }).catch(() => {});
}

export async function decodeState(bytes, free = null) {
  const limit = await stateLimit(free);
  if (!bytes.length || bytes.length > limit) return null;
  const state = JSON.parse(await unpack(bytes, { maxOutputLength: limit * 16 }));
  return state.schema === SCHEMA ? state : null;
}

// An input the record names is the one TeX read when its size and time are
// the recorded ones, or its bytes hash to the recorded hash.
async function inputUnchanged(root, [name, hash, size, mtimeMs], signal) {
  const file = path.resolve(root, name);
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const now = await stat(file).catch(() => null);
  if (!now?.isFile() || now.size !== size) return false;
  return now.mtimeMs === mtimeMs || await fileDigest(file, signal) === hash;
}

// The record kept for the root `file` of the project at `root`, with the
// paper it replays: null unless every input that is not the document's own
// text still holds the bytes TeX read. (A text that changed since the save
// stays: its changes are what was typed.)
export async function readKept(work, root, file, signal, free = null) {
  try {
    const real = await realpath(file);
    const dir = path.join(await stateHome(work), stateSlot(real));
    if (!(await lstat(dir)).isDirectory()) return null;
    free ??= await availableMemoryOrLast();
    const saved = await decodeState(await boundedRead(path.join(dir, 'state.bin'), await stateLimit(free)), free);
    if (!saved || saved.file !== real || !Array.isArray(saved.jobs) || !saved.jobs.length ||
        !Array.isArray(saved.files) || typeof saved.files[0]?.text !== 'string' || !Array.isArray(saved.inputs) ||
        !/^[0-9a-f]{64}$/.test(saved.paper?.pdf ?? '') || !/^[0-9a-f]{64}$/.test(saved.paper?.synctex ?? '')) return null;
    const base = await realpath(root);
    for (const input of saved.inputs) {
      if (signal?.aborted || !await inputUnchanged(base, input, signal)) return null;
    }
    saved.dir = dir;
    saved.pdf = { filePath: path.join(dir, 'paper.pdf'), sha256: saved.paper.pdf };
    saved.synctex = { filePath: path.join(dir, 'paper.synctex.gz'), sha256: saved.paper.synctex };
    return saved;
  } catch { return null; }
}
