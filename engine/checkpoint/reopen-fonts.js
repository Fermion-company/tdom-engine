import { mapLegacyFont } from './mathmap.js';
import { freeOrLast } from './available-memory.js';

// Keep even a single synchronous lookup below the Windows command-line
// ceiling. With little memory free (`free`, bytes: under 1.5 GB) give the
// argument list less space.
export const argumentLimit = free => Math.min(24000, Math.floor(freeOrLast(free) / 2 ** 16));

// The first formula can otherwise block the opening mirror for an entire
// process launch per font. Only batch the same names the registry would
// look up. The normal path still selects and reads each face in order.
export function primeOpeningFonts(fonts, cache, entry, lookup, limit = argumentLimit(null)) {
  const pending = new Map();
  for (const {name, file} of fonts) {
    if (file || !/^cm[a-z]+[0-9]{1,3}$/.test(name) || cache.has(name + '.vf')) continue;
    const legacy = mapLegacyFont(name);
    if (legacy) pending.set(name, legacy.twin);
  }
  if (pending.size < 2) return;
  const wanted = new Set();
  for (const [name, twin] of pending) {
    const mapped = entry(name);
    if (!mapped?.pfb) return;
    for (const file of [name + '.vf', mapped.pfb, mapped.enc, twin]) {
      if (!file || cache.has(file) || wanted.has(file)) continue;
      limit -= file.length + 3;
      if (limit < 0 || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(file)) return;
      wanted.add(file);
    }
  }
  // A missing VF is normal. If the command failed to return any required
  // file, let the ordinary per-font lookup retry the whole group.
  let complete = false;
  try {
    lookup(...wanted);
    complete = [...wanted].every(file => cache.has(file) && (file.endsWith('.vf') || cache.get(file)));
  } catch { /* the ordinary path remains authoritative */ }
  if (!complete) for (const file of wanted) cache.delete(file);
}
