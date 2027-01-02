import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { freemem } from 'node:os';

// The memory the system can hand out now without pushing anything to swap:
// the pages nothing uses and the file cache. Linux and Windows report that.
// macOS reports as free only the pages nothing has touched (0.1 GB of 16),
// and its own share of "free" memory (kern.memorystatus_level) also counts
// what idle programs hold and it would have to compress or swap: on a 16 GB
// machine with 7.5 GB in swap it said 10 GB where 3.3 GB were free. So there
// the pages are added up, as Activity Monitor does: the free ones, the file
// cache and what programs have marked as purgeable. (The pages read ahead of
// a file, "speculative", are among the file-backed: active + inactive +
// speculative is anonymous + file-backed.)
const PAGES = ['Pages free', 'Pages purgeable', 'File-backed pages'];

/** That sum from what `vm_stat` prints (bytes), or null where a count is missing. */
export function availableFromVmStat(text) {
  const size = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const counts = PAGES.map((name) => Number(new RegExp(`^"?${name}"?:\\s+(\\d+)`, 'm').exec(text)?.[1]));
  return size > 0 && counts.every(Number.isFinite) ? counts.reduce((sum, count) => sum + count, 0) * size : null;
}

/** What is taken to be free where the system has never said (bytes). */
const UNREAD = 2 ** 30;
let last = null;

/** How much memory is free at this moment (bytes), or null where the system
 * does not say: macOS when `vm_stat` gives no answer. What Node calls free
 * there is far less than there is (tens of MB), and is not taken for it. */
export async function readAvailableMemory() {
  let bytes = null;
  try {
    if (process.platform === 'darwin') {
      bytes = availableFromVmStat(await new Promise((resolve, reject) => {
        execFile('/usr/bin/vm_stat', [], { timeout: 2000 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
      }));
    } else if (process.platform === 'linux') {
      const kib = /^MemAvailable:\s+(\d+)/m.exec(await readFile('/proc/meminfo', 'utf8'))?.[1];
      if (kib) bytes = Number(kib) * 1024;
    }
  } catch { /* not said */ }
  // (Linux without that line, Windows: what Node calls free can be handed out)
  if (bytes == null && process.platform !== 'darwin') bytes = freemem();
  if (bytes != null) last = bytes;
  return bytes;
}

/** How much memory is free at this moment (bytes). Where the system does
 * not say, what Node calls free: on macOS that is far less than there is,
 * and whoever asks takes less. */
export async function availableMemory() {
  return await readAvailableMemory() ?? freemem();
}

/** The memory free at this moment, for what is decided for one moment and
 * not held to (what one open may take). Where the system does not say now,
 * what it last said; before it has ever said, a gigabyte. `withinMs`: an
 * answer that takes longer (a busy machine) is not waited for. */
export async function availableMemoryOrLast(read = readAvailableMemory, withinMs = null) {
  let bytes = null, timer = null;
  try {
    bytes = await (withinMs == null ? read() : Promise.race([
      read(),
      new Promise((resolve) => { timer = setTimeout(resolve, withinMs, null); }),
    ]));
  } catch { /* not said */ }
  clearTimeout(timer);
  return freeOrLast(bytes);
}

/** The memory free at this moment, for what is held to for a long time: null
 * where the system does not say, or has not said within `withinMs` (a busy
 * machine), and never what was free some other time. Whoever asks takes the
 * least then. */
export async function readAvailableMemoryWithin(withinMs, read = readAvailableMemory) {
  let timer = null;
  try {
    const bytes = await Promise.race([
      Promise.resolve().then(read),
      new Promise((resolve) => { timer = setTimeout(resolve, withinMs, null); }),
    ]);
    return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** `bytes` when it is an amount of memory; else what the system last said, or a gigabyte. */
export function freeOrLast(bytes) {
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : last ?? UNREAD;
}
