import { withStateDefs } from './def-watch.js';
import { splitForRoomsRejected } from './iso-result.js';
import { compileOffset, compileRooms, compileShort, opensOnFreshPage, sameShort } from './util/galley.js';

// Whether a galley is split for the place its block now asks for: the offset,
// rooms, page top and shortfall its isolated compile is given (iso-context.js,
// rescue-cache.js) are the ones the galley was compiled with. A galley that is
// not split stands anywhere.
function splitForHere(block, g) {
  if (!g.tdomSplit) return true;
  if (Math.abs(compileOffset(block) - (g.tdomPageOff ?? 0)) > 0.001) return false;
  const want = compileRooms(block);
  const have = g.tdomPageRooms ?? [];
  for (let i = 0; i < Math.max(want.length, have.length); i++) {
    if (Math.abs((want[i] ?? 0) - (have[i] ?? 0)) > 0.001) return false;
  }
  const top = block.pageTop === true && compileOffset(block) === 0 && !opensOnFreshPage(block);
  return top === !!g.tdomPageTop && sameShort(compileShort(block), g.tdomPageShort ?? null);
}

export async function rescueBlock(engine, idx, why, callbacks) {
  const {
    rescueCacheKey, isoCacheGet, isoBaseGet, bootIsoCompile, jobBlock, stateJobBody, pumpRescues, brokenBlockGalley,
    previewRescue = null,
  } = callbacks;
  const block = engine.blocks[idx];
  const cacheKey = rescueCacheKey(block, idx);
  let iso = isoCacheGet(cacheKey);
  // A previous session's result for this block (docs/08 §8.5): adopt it now
  // rather than holding an empty placeholder until a cold compile lands.
  if (!iso && !block.galley?.state) iso = isoBaseGet?.(block, idx) ?? null;
  if (!iso) {
    if (block.galley?.state) {
      // STALE-FIRST: an isolated compile takes seconds and must never sit
      // on the editing hot path. Keep the previous galley on screen (the
      // provisional layer is allowed to be temporarily stale — canonical
      // guarantees the final pixels), seed the continuation checkpoint
      // from the stale exit state so the chain stays consistent, and let
      // the exact compile land asynchronously.
      const stateJob = await jobBlock(idx, {
        id: block.id + '@state',
        body: stateJobBody({ state: block.galley.state, labels: block.galley.labels ?? [] }),
      });
      engine.rescueQueue.set(block.id, cacheKey);
      pumpRescues();
      // The pump waits for a pause in the typing and drops a result whose
      // text has moved on: typed continuously, a multicols showed nothing
      // new until the typing stopped. An isolated preview of this text runs
      // now (one at a time) and is shown when it lands (tex64-internal #103).
      try {
        previewRescue?.(idx);
      } catch (err) {
        engine.diagnostics?.push(`rescue preview of ${block.id}: ${err?.message ?? err}`);
      }
      const kept = { ...block.galley, tdomStale: true };
      // the galley this copy stands for (a late preview compares by it)
      kept.tdomKeptOf = block.galley.tdomKeptOf ?? block.galley;
      delete kept.tdomColdPreview; // the held copy is no longer a preview (docs/10 §10.4b)
      delete kept.tdomEarlyRender; // nor rendered for its text
      delete kept.tdomRenderPrelude;
      return withStateDefs(kept, stateJob);
    }
    // A boot walk with the fork runners up compiles a first-ever rescue
    // right here, within its compile-time budget (bootIsoCompile returns
    // null past it). A placeholder has no measured box, so every assembled
    // page holds until it lands (pagebuilder buildPages): on the 316-page
    // book the 31 multicols kept the whole paper unpaintable for ~4 min
    // after /open, while their fork-real compiles take ~1 s each here.
    if (!block.galley && bootIsoCompile) {
      try {
        iso = await bootIsoCompile(idx, cacheKey);
      } catch (err) {
        engine.diagnostics.push(`${block.id}: boot rescue failed (${err?.message ?? err}) — async rescue`);
        iso = null;
      }
    }
  }
  if (!iso) {
    // first-ever rescue (nothing older to display) outside a boot walk, or
    // past its budget: do NOT pay the compile on the walk — hold an empty
    // placeholder with entry-passthrough state and land the exact galley
    // through the async pump, exactly like a stale-first landing. Fork isos
    // arrive in ~1-3s; the walk stays bounded.
    engine.rescueQueue.set(block.id, cacheKey);
    pumpRescues();
    return brokenBlockGalley(idx, false);
  }
  // continuation checkpoint carrying the isolated run's exact exit state
  const stateJob = await jobBlock(idx, { id: block.id + '@state', body: stateJobBody(iso) });
  return withStateDefs(isoGalley(iso), stateJob);
}

/** The galley an isolated compile result adopts as (its chunks included). */
export function isoGalley(iso) {
  return {
    items: iso.items,
    floats: iso.floats ?? [],
    w: iso.w,
    h: iso.h,
    d: iso.d,
    gfx: true,
    state: iso.state,
    labels: iso.labels,
    toclines: iso.toclines,
    events: iso.events ?? [],
    refs: iso.refs ?? [],
    fonts: {},
    tdomRefVals: iso.refVals ?? {},
    tdomPageOff: iso.compiledOff ?? 0,
    tdomPageRooms: iso.compiledRooms ?? [],
    tdomSplit: !!iso.compiledSplit,
    tdomPageTop: !!iso.compiledTop,
    tdomPageShort: iso.compiledShort ?? null,
    tdomIsoChunks: iso.chunks,
  };
}

/**
 * The exact compile of a block's current text failed because its split did
 * not fit the rooms the page gives it (iso-result.js; `failure` is the pump's
 * error message), and the pictures it shows were made from an earlier text:
 * a stale-first copy keeps them (tdomPaintSourceHash), and nothing replaces
 * them before the exact paper. Their chunks no longer stand for the galley,
 * so every line drawn from them is stale (stream.js) and its page waits for
 * the exact paper instead of showing the old text as the current one (a
 * multicols figure* caption edited while its re-split was rejected kept its
 * old caption: tex64-internal #147). So do pictures of the same text split
 * for another place than the one the failed compile was for (another page
 * offset, other rooms, the top of the page or not, another longtable
 * shortfall: rescue-offsets.js re-splits for these): their breaks are not the
 * page's. A multicols opened below a [!t] figure kept the split compiled at
 * page offset 0 when its split at 334.75bp was rejected, and drew it as the
 * current one, its first lines 10bp low and its columns broken where LaTeX
 * does not break them (external-tight of #147's audit). Pictures of the same
 * text split for this place stay, and so do the last good pictures of a
 * broken text (a freeze: LuaLaTeX makes no paper of it, docs/10). Returns
 * whether a chunk changed.
 */
export function outdateFailedPictures(block, chunks, failure) {
  if (!splitForRoomsRejected(failure)) return false;
  const g = block?.galley;
  if (!g?.gfx || g.tdomPaintSourceHash == null) return false;
  if (g.tdomPaintSourceHash === block.hash && splitForHere(block, g)) return false;
  const keys = new Set([block.id]);
  for (const it of g.items ?? []) if (it.chunk) keys.add(it.chunk);
  for (const f of g.floats ?? []) keys.add(`${block.id}#${f.n}`);
  let changed = false;
  for (const key of keys) {
    const c = chunks.get(key);
    if (!c || c.forGalley !== block.galleyHash) continue;
    // a new record (chunks.set bumps the units' chunk revision), the same
    // version: the picture is not fetched again
    chunks.set(key, { ...c, forGalley: `${c.forGalley}:failed` });
    changed = true;
  }
  return changed;
}
