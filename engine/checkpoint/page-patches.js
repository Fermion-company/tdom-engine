// One update builds at most this many display lists; the pages after that
// are owed (engine-v3.js #pumpOwedPages builds and sends them a few at a
// time). A keystroke that makes a paragraph a line longer moves a line
// across every page break after it: in the middle of a 191-page single flow
// the keystroke built 96 display lists (150 ms on the thread that answers
// keystrokes) and sent them as one 18 MB event, which is over what an event
// stream may hold back for one client: the server dropped the viewer's
// stream, and until it had connected again, three seconds later, no
// keystroke was shown (20 of a run of 70).
// TDOM_EAGER_PAGES=<n>: another number (0: every page at once, as before).
const EAGER = process.env.TDOM_EAGER_PAGES;
export const EAGER_PAGES = EAGER !== undefined && EAGER !== '' && Number(EAGER) >= 0
  ? (Number(EAGER) === 0 ? Infinity : Math.floor(Number(EAGER))) : 4;

// What the viewers show of a page: the hash of the list they were last sent
// for its number. Kept on a page whose own list is not built yet (`owed`).
const shownOf = (page) => (page.owed && page.owed.number === page.number ? page.owed.hash : page.dl?.hash);
// … and what that list draws of the page's head, foot and folio
// (engine-v3.js furnitureSlots), when it is known.
const shownSlotsOf = (page) => (page.owed && page.owed.number === page.number ? page.owed.slots : page.dl?.hfSlots) ?? null;

/**
 * What of the head, foot and folio the viewers show (`shown`) a page no
 * longer has (`now`, engine-v3.js furnitureSlots): 'h' and 'f' for a slot that
 * drew something and now draws something else or nothing, '#' for a
 * provisional folio that the page now numbers otherwise or not at all, with
 * nothing in its foot. A foot that now draws (its band or entry) brings its
 * own folio with the page's list.
 */
function withdrawnSlots(shown, now) {
  if (!shown || !now) return '';
  let gone = '';
  for (const which of ['h', 'f']) if (shown[which] && shown[which] !== '-' && shown[which] !== now[which]) gone += which;
  if (shown.folio && shown.folio !== now.folio && now.f === '-') gone += '#';
  return gone;
}

// A viewer that loads or reloads the document takes every page's current
// list (engine-v3.js getDisplayLists, server.js docPayload), owed or not:
// from then on it shows that list, and the viewers that did not take it the
// one they were last sent. An owed page keeps both (`owed.also`: hash ->
// slots, the lists handed out besides `owed.hash`), and its head, foot and
// folio are taken from each, its own list sent over each. With only the list
// sent before the snapshot named, a snapshot taken as sheet 10's band came
// back kept the old head on sheets 9–12 through three keys, until the pump
// (Astra round 9: 2.39 s after the last key).
const ALSO_KEPT = 8;

/** Note that `page.dl` was handed out whole (a snapshot of the document). */
export function noteListHandedOut(page) {
  const owed = page.owed;
  if (!owed || owed.number !== page.number || !page.dl || page.dl.hash === owed.hash) return;
  const also = (owed.also ??= new Map());
  also.delete(page.dl.hash);
  also.set(page.dl.hash, page.dl.hfSlots ?? null);
  while (also.size > ALSO_KEPT) also.delete(also.keys().next().value);
}

/** Whether any page's display list is still to be built and sent. */
export function pagesOwed(pages) {
  for (const page of pages) if (page.owed && page.owed.number === page.number) return true;
  return false;
}

// `hfSig`: the header/footer signature a page's display list must have been
// built with to be kept, as a function of the page (header-footer.js
// pageHfSig) or one value for every page.
/**
 * The display lists of the pages that need one, and the patches for those
 * that differ from what the viewers show. With `limit`, only the `limit`
 * pages nearest to page `focus` are built now; the others stay owed. Pages
 * already owed are left to the pump unless `owedToo` (the pump's own call):
 * a keystroke that follows one which moved every page builds its own page,
 * not three more of the pages still on their way.
 *
 * With `slotsOf` (engine-v3.js furnitureSlots), an owed page whose head,
 * foot or folio on screen is no longer the page's gets them taken away now
 * (`withdraw-furniture`: the slots, and the hash of the list they are taken
 * from; web/app.js withdrawFurniturePatches), not with its list after the
 * typing pauses: the bands of an exact PDF of the source before the key went
 * from the edited sheet, and stayed on the eight sheets after the first four
 * until the pump (Astra round 8: a head of the source before, 306 to 681 ms).
 */
export function buildPagePatches(pages, prevPages, hfSig, displayList,
  { limit = Infinity, focus = null, owedToo = false, bodyContext, bodyChanged, slotsOf = null } = {}) {
  const owed = (page) => !!page.owed && page.owed.number === page.number;
  const prevHashes = new Map(prevPages.map((p) => [p.number, shownOf(p)]));
  const prevSlots = slotsOf ? new Map(prevPages.map((p) => [p.number, shownSlotsOf(p)])) : null;
  // (the lists a snapshot handed out besides: noteListHandedOut)
  const prevAlso = new Map(prevPages.map((p) => [p.number, owed(p) ? p.owed.also ?? null : null]));
  const patches = [];
  const dirtyPages = [];
  const sigOf = typeof hfSig === 'function' ? hfSig : () => hfSig;
  const stale = (page) => !page.dl || (page.dl.hfKey ?? page.dl.hfSig) !== sigOf(page) ||
    (bodyContext !== undefined && page.dl.bodyContext !== undefined &&
      (bodyChanged ? bodyChanged(page, bodyContext) : page.dl.bodyContext !== bodyContext));
  // (a page copied to another number carries no claim about that number)
  for (const page of pages) if (page.owed && page.owed.number !== page.number) delete page.owed;
  let later = null;
  if (Number.isFinite(limit)) {
    const need = pages.filter((page) => stale(page) || owed(page));
    const fresh = owedToo ? need : need.filter((page) => !owed(page));
    if (need.length > limit || fresh.length < need.length) {
      const center = Number.isFinite(focus) ? focus : (fresh[0] ?? need[0])?.number;
      const now = new Set([...fresh]
        .sort((a, b) => Math.abs(a.number - center) - Math.abs(b.number - center) || a.number - b.number)
        .slice(0, Math.max(0, limit)));
      // (a shrink sends the surviving tail whatever happens: below)
      if (pages.length < prevPages.length) now.add(pages.at(-1));
      later = new Set(need.filter((page) => !now.has(page)));
    }
  }
  for (const page of pages) {
    if (later?.has(page)) {
      if (!owed(page)) {
        page.owed = { number: page.number, hash: prevHashes.get(page.number) ?? null };
        if (prevSlots) page.owed.slots = prevSlots.get(page.number) ?? null;
        const also = prevAlso.get(page.number);
        if (also?.size) page.owed.also = new Map(also);
      }
      let now;
      // (what is taken from the list `hash`, drawing `shown`: the list the
      // viewers that held it show now, or null)
      const withdraw = (hash, shown) => {
        const showing = !!shown && (shown.h !== '-' || shown.f !== '-' || !!shown.folio);
        if (!slotsOf || !showing || hash == null) return null;
        now ??= slotsOf(page);
        const gone = withdrawnSlots(shown, now);
        if (!gone) return null;
        patches.push({ type: 'withdraw-furniture', page: page.number, slots: gone, shown: hash,
          ...(now.since ? { since: now.since } : {}) });
        // (that list without those slots)
        return { hash: `${hash}~${gone}`, slots: { h: gone.includes('h') ? '-' : shown.h, f: gone.includes('f') ? '-' : shown.f,
          folio: gone.includes('#') ? '' : shown.folio } };
      };
      const taken = withdraw(page.owed.hash, page.owed.slots);
      if (taken) Object.assign(page.owed, taken);
      for (const [hash, shown] of [...(page.owed.also ?? [])]) {
        const left = withdraw(hash, shown);
        if (!left) continue;
        page.owed.also.delete(hash);
        page.owed.also.set(left.hash, left.slots);
      }
      continue;
    }
    if (stale(page)) page.dl = displayList(page, bodyContext);
    const shown = owed(page) ? page.owed.hash : prevHashes.get(page.number);
    const also = owed(page) ? page.owed.also : prevAlso.get(page.number);
    delete page.owed;
    if (page.dl.hash !== shown || (also && [...also.keys()].some((hash) => hash !== page.dl.hash))) {
      dirtyPages.push(page.number);
      patches.push({ type: 'replace-page', page: page.number, displayList: page.dl });
    }
  }
  if (pages.length < prevPages.length) {
    // A shrink needs a drawable surviving tail, even when its ink did not
    // change. A count alone cannot replace the viewer's last good pages.
    const tail = pages.at(-1);
    if (tail && !dirtyPages.includes(tail.number)) {
      dirtyPages.push(tail.number);
      patches.push({ type: 'replace-page', page: tail.number, displayList: tail.dl });
    }
    patches.push({ type: 'remove-pages', from: pages.length + 1 });
  }
  return { patches, dirtyPages, later: later?.size ?? 0 };
}
