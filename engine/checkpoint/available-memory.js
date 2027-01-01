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

/** How much memory is free at this moment (bytes). Where the system does
 * not say, what Node calls free: on macOS that is far less than there is,
 * and whoever asks takes less. */
export async function availableMemory() {
  try {
    if (process.platform === 'darwin') {
      const bytes = availableFromVmStat(await new Promise((resolve, reject) => {
        execFile('/usr/bin/vm_stat', [], { timeout: 2000 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
      }));
      if (bytes != null) return bytes;
    } else if (process.platform === 'linux') {
      const kib = /^MemAvailable:\s+(\d+)/m.exec(await readFile('/proc/meminfo', 'utf8'))?.[1];
      if (kib) return Number(kib) * 1024;
    }
  } catch { /* what Node says, below */ }
  return freemem();
}
