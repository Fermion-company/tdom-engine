import { parsePlacement } from './pagebuilder.js';
import { exactFallbackCompatible } from './galley-adoption.js';

/**
 * galley items -> the page builder's input stream. The items ARE the real
 * main vertical list (boxes, glue with full specs, penalties, inserts,
 * float anchors, eject markers) — this function only reshapes them into
 * stream entries and attaches drawing/chunk metadata. Entry objects are
 * cached per block (unitsSig), so page identity survives unrelated edits.
 */
export function buildStream(block, chunks) {
  // Fidelity display policy (best available first):
  //   fresh chunk > STALE chunk (the previous edit's TeX pixels — old but
  //   clean) > glyph bridge (only where every glyph is at least mappable)
  //   > blank (no-bridge lines, canonical-only blocks).
  // A fast-but-wrong display is never an option; a ~100ms-old exact one is.
  const bc = chunks.get(block.id);
  // A block whose current galley is still being rendered is laid out from
  // the newest earlier galley whose pixels have landed (galley-adoption
  // holdExactGalley): lines, pixels and fidelity of one generation, a
  // keystroke behind the text, instead of a page held until the typing
  // stops (#103).
  if (bc?.forGalley === block.galleyHash && block.exactHistory) block.exactHistory = null; // its own pixels are in
  const candidate = block.needsRender && !block.rescued && bc && bc.forGalley !== block.galleyHash
    ? block.exactHistory?.get(bc.forGalley) : null;
  const held = candidate && exactFallbackCompatible(candidate.galley, block.galley) ? candidate : null;
  const galley = held?.galley ?? block.galley;
  const galleyHash = held ? bc.forGalley : block.galleyHash;
  const fid = held ? held.fidelity : block.fidelity;
  const blockExact = !!((held ? galley.gfx : block.gfx) || fid?.blockExact);
  const items = galley?.items ?? [];
  const floats = galley?.floats ?? [];
  const bcFresh = !!bc && bc.forGalley === galleyHash;
  const canonicalOnly = !!fid?.canonicalOnly;

  const stream = [];
  if (galley?.tdomPendingPaint) {
    // No measured box exists for a first rescue/deferred block. This is a
    // zero-layout readiness marker, not a fabricated box or page break.
    // (a block no walk has reached holds no page before its own: 'unset',
    // reader-first.js closedPages)
    stream.push({ t: galley.tdomUnset ? 'unset' : 'pending-exact', bid: block.id });
  }
  let li = 0;
  let yOff = 0;
  let insOrdinal = 0;

  const makeFloat = (n) => {
    const f = floats.find((x) => x.n === n);
    if (!f) return null;
    const chunkKey = block.id + '#' + f.n;
    const fc = chunks.get(chunkKey);
    const ffid = fid?.floats?.get(f.n);
    // (a float only the exact paper draws right: its lines are canonical-only
    // bands, daemon.lua tdom_float `wait`)
    const wait = !!f.wait;
    const wantExact = !canonicalOnly && !wait && !!(f.gfx || ffid?.exact);
    const chunkRef =
      wantExact && fc
        ? { key: chunkKey, w: f.w, stale: fc.forGalley === block.galleyHash ? undefined : 1 }
        : null;
    const suppress = canonicalOnly || wait || (wantExact && !fc && !!ffid?.noBridge);
    const units = miniUnits(
      f.items, block.id, chunkRef, suppress, galley?.backend,
      suppress || (wantExact && !fc && !!f.gfx)
    );
    if (wait) for (const u of units) u.cn = 1;
    // A picture made on an odd page (a fixed-turn sidewaysfigure, a float an
    // isolated compile left: its pages set \evensidemargin to the odd one)
    // stands at \oddsidemargin; display-list.js waits for the exact paper
    // on an even page of a twoside document instead of drawing it there.
    if (f.side || f.defer || f.force) for (const u of units) u.oddSide = 1;
    return {
      id: chunkKey,
      n: f.n,
      place: parsePlacement(f.placement),
      type: f.type,
      w: f.w,
      h: f.h ?? 0,
      d: f.d ?? 0,
      gfx: f.gfx,
      // (an isolated compile's float left on \@deferlist, or on the top or
      // foot of its last page: iso-result.js)
      ...(f.defer ? { defer: 1 } : {}),
      ...(f.force ? { force: f.force } : {}),
      blockId: block.id,
      units,
    };
  };

  for (let ii = 0; ii < items.length; ii++) {
    const it = items[ii];
    if (it.k === 'glue') {
      stream.push({ t: 'glue', a: it.a ?? 0, st: it.st ?? 0, sto: it.sto ?? 0, sh: it.sh ?? 0, sho: it.sho ?? 0, sub: it.sub ?? 0 });
      yOff += it.a ?? 0;
    } else if (it.k === 'kern') {
      stream.push({ t: 'kern', a: it.a ?? 0 });
      yOff += it.a ?? 0;
    } else if (it.k === 'pen') {
      stream.push({ t: 'pen', v: it.v ?? 0 });
    } else if (it.k === 'ins') {
      // footnote bodies get their own chunk pages (RENDER pages after the
      // floats) when the fidelity gate flags them
      const k = insOrdinal++;
      const ifid = fid?.ins?.get(k);
      const chunkKey = `${block.id}@fn${k}`;
      const ic = chunks.get(chunkKey);
      const wantExact = !canonicalOnly && !!ifid?.exact;
      const chunkRef =
        wantExact && ic
          ? { key: chunkKey, w: ic.logicalWBp ?? ic.wBp, stale: ic.forGalley === block.galleyHash ? undefined : 1 }
          : null;
      const suppress = canonicalOnly || (wantExact && !ic && !!ifid?.noBridge);
      stream.push({
        t: 'ins',
        h: it.h ?? it.hc ?? 0,
        d: it.d ?? 0,
        hc: it.hc ?? it.h ?? 0,
        units: miniUnits(it.items, block.id, chunkRef, suppress, galley?.backend, suppress, k),
      });
    } else if (it.k === 'fm') {
      const f = makeFloat(it.n);
      if (f) stream.push({ t: 'fm', f, vmode: true });
    } else if (it.k === 'eject') {
      const e = { t: 'eject', v: it.v ?? -10000 };
      if (it.lt) e.lt = 1;
      // (a break TeX chose in the block's isolated compile: pagebuilder.js #lostBreak)
      if (it.nat) Object.assign(e, { nat: it.nat, bid: block.id });
      stream.push(e);
    } else if (it.k === 'fb') {
      // placeins' \FloatBarrier (pagebuilder.js #floatBarrier)
      stream.push({ t: 'fb', below: it.below ? 1 : 0, above: it.above ? 1 : 0 });
    } else if (it.k === 'sf') {
      // \suppressfloats ('t', 'b' or '' for all)
      stream.push({ t: 'sf', a: it.a ?? '' });
    } else if (it.k === 'enlarge') {
      // \enlargethispage marker: grows the CURRENT page's goal in the page
      // builder at exactly this stream position
      stream.push({ t: 'enlarge', a: it.a ?? 0, star: it.star ?? 0 });
    } else if (it.k === 'vsize') {
      // the \vsize and \@colroom a longtable leaves its last page with
      // (iso-result.js): the page builder breaks the rest of it for them
      stream.push({ t: 'vsize', dc: it.dc ?? 0, dv: it.dv ?? 0 });
    } else if (it.k === 'sout') {
      // LaTeX's \@specialoutput ran here for a \marginpar (daemon.lua
      // tdom_absorb_output): \vsize is \@colroom again from this point
      stream.push({ t: 'sout' });
    } else if (it.k === 'tb') {
      // a part of a tabularray long table: the builder notes its room here
      stream.push({ t: 'tb', bid: block.id, n: it.n, s: it.s });
    } else if (it.k === 'ev') {
      // page-style event marker: invisible, but its page decides when the
      // event (pagenumbering/style/marks) takes effect. The payload kind
      // rides along so the page builder can act on folio-coupled events
      // (\pagenumbering resets, \cleardoublepage blank pages).
      const ev = block.galley?.events?.[it.n ?? 0];
      stream.push({ t: 'ev', bid: block.id, i: it.n ?? 0, k: ev?.k, a: ev?.a });
    } else if (it.k === 'tl') {
      // tocline marker: page-anchors the contents entry it points at
      stream.push({ t: 'tl', bid: block.id, i: it.n ?? 0 });
    } else if (it.k === 'box') {
      // fidelity verdict for THIS line: exact-required lines map into the
      // block chunk (fresh, or stale until the new one lands ~100ms later);
      // safe lines stay pure glyphs even after the chunk becomes fresh. This
      // is the miniature-compile boundary: a nearby display formula must not
      // delay or later replace prose/font-style runs from the same block.
      // Rescued per-item chunks still take precedence.
      const flags = fid?.itemFlags?.[ii] ?? 0;
      const wantExact =
        !canonicalOnly && (blockExact || (flags & 1) !== 0);
      const hasRuns = (it.runs ?? []).some((run) => run.rule || !!run.t);
      const useCurrentSafeLine =
        !!bc && !bcFresh && (fid?.exactLines ?? 0) > 0 &&
        ((flags & 3) === 0 || (flags & 4) !== 0) && hasRuns;
      let gfxChunk = null;
      if (it.chunk) {
        const ic = chunks.get(it.chunk);
        gfxChunk = { blockId: it.chunk, yOff: it.coff ?? 0, w: ic?.logicalWBp ?? ic?.wBp ?? galley.w };
        if (it.full) gfxChunk.full = 1; // real shipped page: owns folio/hf
        // a picture of an earlier text the exact compile could not replace
        // (rescue-block.js outdateFailedPictures)
        if (ic && ic.forGalley !== galleyHash) gfxChunk.stale = 1;
      } else if (wantExact && bc && !useCurrentSafeLine) {
        // held: an earlier generation's lines and pixels (display only: its
        // glyph geometry is not the current source's, #103)
        gfxChunk = { blockId: block.id, yOff, w: galley.w, stale: bcFresh ? undefined : 1, held: held ? 1 : undefined };
      }
      // no exact pixels yet: mappable glyphs may bridge the render latency;
      // unmappable ones (and verification-demoted blocks) show nothing
      // rather than something wrong
      const lineNoBridge =
        canonicalOnly || ((flags & 2) !== 0 && !useCurrentSafeLine) ||
        (blockExact && !!fid?.noBridge && !useCurrentSafeLine);
      const suppress = !gfxChunk && (canonicalOnly || (wantExact && lineNoBridge));
      const unit = {
        blockId: block.id,
        li: li++,
        h: it.h ?? 0,
        d: it.d ?? 0,
        // canonical-only band: the blank keeps the layout, the canonical
        // page shows through — the display list advertises the band (op
        // 'canon') so referees count real-PDF lines there as covered
        cn: !gfxChunk && canonicalOnly ? 1 : undefined,
        ln: {
          descent: it.d ?? 0,
          boxH: it.h ?? 0,
          runs: suppress ? [] : (it.runs ?? []),
          // Even when fidelity forbids painting a glyph bridge, the real run
          // extents remain useful as transparent source-line hit geometry.
          editRuns: it.runs ?? [],
          // An empty run list is not proof that the printed line is empty.
          // Keep the missing exact-paint requirement after suppressing its
          // browser glyphs, including graphics with only partial text runs.
          pendingExact: !gfxChunk && (suppress || blockExact) ? 1 : undefined,
          gfxChunk,
          backend: galley?.backend ?? null,
        },
      };
      // The first part of a split box ends a page in the run that split it,
      // at the offset it was split for (pagebuilder.js splitOff)
      if (it.chunk && !it.full && items[ii + 1]?.k === 'eject' && it.chunk === `${block.id}@p1`) {
        unit.splitOff = galley.tdomPageOff ?? 0;
      }
      stream.push({ t: 'box', u: unit });
      yOff += (it.h ?? 0) + (it.d ?? 0);
      if (it.fm) {
        for (const n of it.fm) {
          const f = makeFloat(n);
          if (f) stream.push({ t: 'fm', f, vmode: false });
        }
      }
    }
  }
  // tag the block's first stream node: the page builder records \pagetotal
  // at block entry there (page-context-sensitive rescues need it)
  if (stream[0]) {
    stream[0].first = true;
    stream[0].bid = block.id;
  }
  // \include wraps its input in \clearpage.  Pagebuilder eject markers are
  // the exact semantic unit here: putting literal \clearpage in a rescued
  // child block also captures the page preceding the chapter and duplicates
  // it as an isolated chunk.
  if (block.includeStart) {
    stream.unshift({ t: 'eject', v: -10000 }, { t: 'eject', v: -10001 });
  }
  if (block.includeEnd) {
    stream.push({ t: 'eject', v: -10000 }, { t: 'eject', v: -10001 });
  }
  return stream;
}

/** Convert a captured mini-galley (float body, footnote text) to draw
 * units. `suppress` blanks the glyph runs when the fidelity gate forbids a
 * glyph bridge and no exact chunk has landed yet. `pendingExact` also
 * covers graphics whose harvested text runs represent only part of the ink. */
export function miniUnits(items, blockId, chunkRef, suppress = false, backend = null, pendingExact = suppress, bodyInsert) {
  const units = [];
  let y = 0;
  for (const it of items ?? []) {
    if (it.k === 'glue' || it.k === 'kern') {
      y += it.a ?? 0;
      continue;
    }
    if (it.k !== 'box') continue;
    units.push({
      blockId,
      bodyLine: units.length,
      bodyInsert,
      h: it.h ?? 0,
      d: it.d ?? 0,
      yRel: y + (it.h ?? 0), // baseline relative to the mini-galley top
      ln: {
        descent: it.d ?? 0,
        boxH: it.h ?? 0,
        runs: suppress && !chunkRef ? [] : (it.runs ?? []),
        editRuns: it.runs ?? [],
        pendingExact: !chunkRef && pendingExact ? 1 : undefined,
        backend,
        gfxChunk: chunkRef
          ? { blockId: chunkRef.key, yOff: y, w: chunkRef.w, stale: chunkRef.stale }
          : null,
      },
    });
    y += (it.h ?? 0) + (it.d ?? 0);
  }
  return units;
}
