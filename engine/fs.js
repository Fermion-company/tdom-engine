// node:fs. On Windows, removing or renaming a file fails while any process
// still has it open, and a TeX process the engine has just ended keeps its
// files for a few more milliseconds: there these calls wait that out
// (bounded) instead of failing. Elsewhere they are node:fs's own.
import * as fs from 'node:fs';

export * from 'node:fs';

const WINDOWS = process.platform === 'win32';
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const LIMIT_MS = 2000;
const cell = new Int32Array(new SharedArrayBuffer(4));

function patient(name) {
  const call = fs[name];
  return (...args) => {
    for (let waited = 0, step = 2; ; waited += step, step = Math.min(step * 2, 50)) {
      try {
        return call(...args);
      } catch (err) {
        if (!BUSY.has(err?.code)) throw err;
        if (waited >= LIMIT_MS) {
          console.error(`[tdom-fs] ${name} ${args[0]}: still ${err.code} after ${waited} ms`);
          throw err;
        }
        Atomics.wait(cell, 0, 0, step);
      }
    }
  };
}

export const rmSync = WINDOWS ? patient('rmSync') : fs.rmSync;
export const unlinkSync = WINDOWS ? patient('unlinkSync') : fs.unlinkSync;
export const renameSync = WINDOWS ? patient('renameSync') : fs.renameSync;
export const rmdirSync = WINDOWS ? patient('rmdirSync') : fs.rmdirSync;
