import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { open, mkdir, rename, realpath, unlink, lstat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { totalmem } from 'node:os';
import path from 'node:path';
import { documentBounds, segmentBody } from '../segmenter.js';
import { previewBudget } from '../reopen-preview.js';

const limit = Math.floor(previewBudget(totalmem()) / 8);
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const seal = (key, data) => createHmac('sha256', key).update('reopen-state-v1\0').update(data).digest();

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

async function cacheFile(root, hash, create) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('state id');
  let dir = await realpath(root);
  for (const name of ['.tex64', 'cache', 'reopen-state', 'v1']) {
    dir = path.join(dir, name);
    if (create) await mkdir(dir, { mode: 0o700 }).catch(err => { if (err.code !== 'EEXIST') throw err; });
    if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) throw new Error('state root');
  }
  return path.join(dir, hash + '.bin');
}

// Only the offline collector has a publisher. A project cannot ask the
// server to sign a file. Authenticate the exact bytes before parsing them.
export async function publishState(root, record, key) {
  const data = Buffer.from(JSON.stringify(record));
  if (key.length !== 32 || data.length + 32 > limit) throw new Error('state budget');
  const file = await cacheFile(root, record.source, true);
  const tmp = file + '.' + randomUUID();
  const fd = await open(tmp, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(Buffer.concat([seal(key, data), data]));
      await fd.sync();
    } finally { await fd.close(); }
    await rename(tmp, file);
  } finally { await unlink(tmp).catch(() => {}); }
}

export function decodeState(bytes, key, proof) {
  if (bytes.length <= 32 || bytes.length > limit || key.length !== 32) return null;
  const data = bytes.subarray(32);
  if (!timingSafeEqual(bytes.subarray(0, 32), seal(key, data))) return null;
  const state = JSON.parse(data);
  if (state.schema !== 1 || state.source !== proof.rootHash || state.source !== digest(proof.source) ||
      state.pdf !== proof.pdf.sha256 || state.trace !== proof.synctex.sha256) return null;
  return state;
}

export async function fileDigest(file, signal) {
  const h = createHash('sha256');
  for await (const bytes of createReadStream(file, { signal })) h.update(bytes);
  return h.digest('hex');
}

export async function readState(root, file, proof, signal) {
  const keyFile = process.env.TDOM_REOPEN_STATE_KEY_FILE;
  if (!keyFile || !proof || !path.isAbsolute(keyFile)) return null;
  try {
    const location = await cacheFile(root, proof.rootHash, false);
    const key = await boundedRead(keyFile, 32);
    const saved = decodeState(await boundedRead(location, limit), key, proof);
    if (!saved || saved.file !== await realpath(file) || !saved.inputs?.length) return null;
    for (const [input, hash] of saved.inputs) {
      if (signal.aborted || await fileDigest(input, signal) !== hash) return null;
    }
    const { body, literalEnvs } = documentBounds(proof.source);
    saved.blocks = segmentBody(proof.source.slice(body.start, body.end), body.start, { literalEnvs });
    if (saved.blocks.length !== saved.jobs.length) return null;
    return saved;
  } catch { return null; }
}
