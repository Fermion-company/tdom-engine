import { fnv1a } from '../hash.js';
import { trailingGlueSpec, compileOffset, compileRooms, compileShort } from './util/galley.js';

/**
 * The glue the isolated compile re-creates before the block (iso-context.js
 * prevLastskip): its width is in the previous block's exit state, but its
 * stretch/shrink and their orders come from that block's galley and change
 * an \addvspace merge without moving the state vector.
 */
function trailingGlueKey(blocks, idx) {
  if (idx <= 0) return '';
  const prev = blocks[idx - 1];
  let widthSp = 0;
  try { const vec = JSON.parse(prev?.stateVec ?? '[]'); widthSp = vec.at?.(-1) ?? 0; } catch { widthSp = 0; }
  const g = trailingGlueSpec(prev?.galley, widthSp);
  return `${g.widthSp}/${g.stretchSp}/${g.shrinkSp}/${g.stretchOrder}/${g.shrinkOrder}`;
}

// An index block's text never changes while its index does: the block hash
// carries the .ind's signature (include-expander.js), so a result compiled
// with yesterday's index is not found for today's.
const readsIndex = (block) => (/\\printindex\b/.test(block.text) ? [block.hash ?? ''] : []);
// A contents list set through the real routine reads driver.toc, which the
// engine rewrites as headings and page numbers move (tocHash).
const readsToc = (block, tocHash) =>
  (/\\(?:tableofcontents|listoffigures|listoftables)\b/.test(block.text) ? [`toc:${tocHash ?? ''}`] : []);

// The files a \subfile's chapter names are found from its folder.
const readsFolder = (block) => (block.importDir ? [`folder:${block.importDir}`] : []);

/**
 * The rescue cache key carries every input the isolated compile depends
 * on: the block text, the previous block's exit state, the preamble, the
 * CURRENT values of every label the block referenced in its last compile
 * (when a referenced label moves, the key misses and the block re-rescues
 * with fresh seeds), and the block's on-page start offset (splitting
 * environments — mdframed, breakable tcolorbox — break by page position).
 */
export function rescueCacheKey(block, idx, { blocks, labelTable, preHash, tocHash = null }) {
  const refVals = (block.galley?.refs ?? []).map(
    (k) => k + '=' + (labelTable.get(k) ?? '')
  );
  // same 0.25bp quantum as the iso strut — see #isoCompile
  const pageOff = compileOffset(block);
  // (the rooms of the pages it continues on, when floats take some of them)
  const rooms = compileRooms(block);
  // (and how much of that offset a longtable took off the page for the
  // moment: pagebuilder.js blockShort)
  const short = compileShort(block);
  // (a split block the page starts is set without the strut's box:
  // iso-context.js pageTop, rescue-offsets.js)
  return fnv1a(
    JSON.stringify([block.text, blocks[idx - 1]?.stateVec ?? '', preHash, refVals, pageOff, trailingGlueKey(blocks, idx), ...readsIndex(block), ...readsToc(block, tocHash), ...readsFolder(block), ...(rooms.some((room) => room !== 0) ? [rooms] : []), ...(block.pageTop ? ['top'] : []), ...(short ? [{ short }] : [])])
  );
}

/**
 * The offset-free part of the rescue key. A boot walk computes keys before
 * any pagination (offset 0, no galley yet), so a result stored under its
 * real page offset can only be found by this base; the moved-offset pass
 * then re-rescues the block if the offset it lands on differs.
 */
export function rescueBaseKey(block, idx, { blocks, preHash, tocHash = null }) {
  return fnv1a(JSON.stringify([block.text, blocks[idx - 1]?.stateVec ?? '', preHash, trailingGlueKey(blocks, idx), ...readsIndex(block), ...readsToc(block, tocHash), ...readsFolder(block)]));
}

export function isoCacheGet(isoCache, key) {
  const hit = isoCache.get(key);
  if (hit !== undefined) {
    isoCache.delete(key);
    isoCache.set(key, hit); // refresh recency
  }
  return hit;
}

/** LRU-bounded iso result cache: each entry carries the block's chunk
 * SVGs (MBs on package-heavy docs), so an unbounded map grows into the
 * gigabytes across offset-keyed re-rescues — enough to OOM a 7GB CI
 * runner during a boot drain. Evictions only cost a re-fork (~2-5s). */
export function isoCacheSet(isoCache, key, iso) {
  isoCache.set(key, iso);
  const cap = Math.max(8, Number(process.env.TDOM_ISO_CACHE || 48));
  while (isoCache.size > cap) {
    isoCache.delete(isoCache.keys().next().value);
  }
}
