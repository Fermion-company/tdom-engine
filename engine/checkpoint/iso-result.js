import { readFileSync, rmSync } from '../fs.js';
import { cropSvg, cropSvgAt } from './util/svg.js';
import { renderIsoPages } from './iso-pages.js';
import { IsoPageCache } from './iso-page-cache.js';
import { inkBounds } from './page-art.js';

// A split the rooms did not take (below). LuaLaTeX's own paper exists then,
// unlike a broken text's: rescue-block.js outdateFailedPictures reads it.
const NOT_SPLIT_FOR_ROOMS = 'was not split for its rooms';
export const splitForRoomsRejected = (message) => typeof message === 'string' && message.includes(NOT_SPLIT_FOR_ROOMS);

export async function readIsoCompileResult(
  engine,
  { block, jobdir, pdf, statePath, ck0, why, negKey, splitMode, pageTop = false, strut, entryOff, rooms = [], short = null, seeded = false, labelSnap, isoCompileCold }
) {
  const st = JSON.parse(readFileSync(statePath, 'utf8'));
  if ((st.discarded ?? 0) > 0) {
    // the dormant absorb hit its runaway cap and THREW MATERIAL AWAY —
    // the galley would be silently empty/partial (found via stress
    // seed-21 burst 2: boxedtheorem/mdframed blocks stranded empty after
    // a broken window). In FORK mode this is the expected signal that
    // the env truly has to SPLIT at this offset: retry cold, where the
    // real output routine splits exactly as in print. In cold mode it is
    // final — fail; stale-first keeps the last good pixels, and once the
    // inputs return to sane values the rescue key changes back and the
    // cached good result re-adopts.
    if (!process.env.TDOM_ISO_KEEP) rmSync(jobdir, { recursive: true, force: true });
    if (ck0) return isoCompileCold();
    const msg = `isolated rescue discarded runaway material for ${block.id} (${why})`;
    if (engine.isoFailCache.size > 200) engine.isoFailCache.clear();
    engine.isoFailCache.set(negKey, msg);
    throw new Error(msg);
  }
  const ships = st.ships ?? 0;
  const geo = engine.geometry ?? {};
  // A split for the rooms floats leave (tex64-internal #129) is cut to those
  // rooms below. It is cut only when the run was what it was asked to be:
  // every room read (st.roomerrors: a TeX error while the program read one,
  // tex-templates.js rooms, left that page as tall as \textheight), no
  // continuation page broken for more than the room it is cut to (st.goals),
  // and no remainder taller than the room of the page it is left on (a page
  // broken too tall leaves the material of the next one unbroken: its
  // natural height may only exceed the room by what the glue's shrink
  // takes). Otherwise the cut would drop the material below it, or the
  // remainder would be broken by the provisional builder where LaTeX did
  // not; the result is a failed compile instead, and the block keeps what it
  // showed until the exact paper comes. A TeX error in the block's own text
  // (a stray `&`) is not one of these: LaTeX recovers from it in print too,
  // and the pages it broke are checked like any other (Astra audit of #129:
  // rejecting every errored run lost the box's last page).
  if (splitMode && rooms.some((r) => r > 0)) {
    const roomErrors = st.roomerrors ?? 0;
    const textheight = geo.textheight ?? st.h;
    const roomOf = (k) => textheight - Math.max(0, rooms[k - 2] ?? 0);
    let tall = roomErrors > 0 ? `${roomErrors} TeX error(s) reading its rooms` : null;
    for (let k = 2; k <= ships && tall == null; k++) {
      const goal = st.goals?.[k - 1] ?? 0;
      if (goal > roomOf(k) + 0.5) tall = `page ${k} broken for ${goal.toFixed(2)}bp, room ${roomOf(k).toFixed(2)}bp`;
    }
    const SHRINK_SLACK = 6;
    if (tall == null && ships >= 1 && (st.h ?? 0) > roomOf(ships + 1) + SHRINK_SLACK) {
      tall = `${(st.h ?? 0).toFixed(2)}bp left on page ${ships + 1}, room ${roomOf(ships + 1).toFixed(2)}bp`;
    }
    if (tall) {
      if (!process.env.TDOM_ISO_KEEP) rmSync(jobdir, { recursive: true, force: true });
      const msg = `isolated rescue of ${block.id} ${NOT_SPLIT_FOR_ROOMS} (${tall})`;
      if (engine.isoFailCache.size > 200) engine.isoFailCache.clear();
      engine.isoFailCache.set(negKey, msg);
      throw new Error(msg);
    }
  }
  const pageCache = process.env.TDOM_ISO_PAGE_CACHE === '0' ? null : (engine.isoPageCache ??= new IsoPageCache());
  // (the floats the run left in LaTeX's lists ship after the remainder, a
  // page each: tex-templates.js tdom_iso_keepfloat)
  const isoFloats = Array.isArray(st.floats) ? st.floats : [];
  const svgPaths = await renderIsoPages(jobdir, pdf, ships + 1 + isoFloats.length, undefined, pageCache);
  const chunks = [];
  const items = [];
  // fires absorbed BEFORE the first ship are real page breaks whose
  // material (pre-body machinery) left with page 1 — e.g. the \clearpage
  // opening a landscape env. Without them the first chunk page glues
  // itself to the preceding text and overfills.
  if (ships > 0) {
    for (let k = 0; k < (st.preabsorbs ?? 0); k++) items.push({ k: 'eject', v: -10000 });
  }
  // real shipped pages (material taller than the page inside an
  // output-hijack env): one full-textheight chunk per page + a forced
  // break — the preview page sequence mirrors print exactly
  const longtable = splitMode && (/\\begin\{longtable\}/.test(block.text) ||
    (block.structuralSinks ?? []).includes('longtable'));
  // Where TeX itself chose the break of the first page, that page of the
  // document may have a better one above the block (pagebuilder.js #lostBreak).
  // Not at the top of a page, where nothing is above it, and not for a
  // longtable, whose own routine decides there.
  const natural = (k) => (k === 1 && splitMode && !longtable && strut > 0.26 && st.nat ? { nat: st.nat } : null);
  for (let k = 1; k <= ships; k++) {
    const svg = readFileSync(svgPaths[k - 1], 'utf8');
    // A BLANK shipped page is a break, not content: with the real output
    // routine in place (\includepdf), the leading \clearpage ships the
    // near-empty current page — in the full document that position is
    // occupied by the PRECEDING blocks' material, so representing it as a
    // chunk would mint a phantom page. Keep the break, drop the box.
    const blank = !/<(path|image|text)\b/.test(svg);
    // page-style events the shipped page carried (read off the page box in
    // the shipout hook): they belong to this page
    for (const it of st.shipitems?.[k - 1] ?? []) items.push(it);
    if (blank) {
      // A split box that starts on the next page leaves its lead (the glue
      // and kerns before its break, tex-templates.js tdom_iso_lead) on the
      // entry page: in print it stands between the text above and that
      // page's bottom floats (tex64-internal #147). Only below the top of
      // the page: a block compiled at the top whose first page is blank
      // breaks by itself (\clearpage & co), and a leading eject is what
      // keeps it from being compiled again at every offset the text above
      // gives it (rescue-offsets.js); glue there falls at the page top.
      if (splitMode && k === 1 && strut > 0.26) for (const it of st.lead ?? []) items.push(it);
      items.push({ k: 'eject', v: -10000, ...natural(k) });
      continue;
    }
    // real pages ship at the print origin (tex-templates.js): the text
    // block sits at 1in + \oddsidemargin. Crop the paper's full width so
    // material outside the measure (a hanging section number) survives;
    // the chunk is drawn from the paper's left edge (xBp = -margin).
    const margin = Number.isFinite(st.ml) ? st.ml : 72 + (geo.oddsidemargin ?? 0);
    const paper = st.pw > 0 ? st.pw : geo.paperwidth > 0 ? geo.paperwidth : null;
    const x0 = paper ? 0 : margin;
    const y0 = 72 + (geo.topmargin ?? 0) + (geo.headheight ?? 0) + (geo.headsep ?? 0);
    const w = geo.textwidth ?? st.w;
    const cw = paper ?? w;
    const xBp = paper ? -margin : 0;
    const key = `${block.id}@p${k}`;
    if (splitMode) {
      // a split box's shipped page is a REGULAR document page: page 1
      // carries the entry strut (the block starts mid-page — crop below
      // it and let the pagebuilder place the partial box at the block's
      // offset), later pages span the full text height. No full flag —
      // the preview stamps its normal page furniture. The strut sits under
      // the \topskip glue of the empty \hbox that opens the iso page, so
      // the block's material starts at strut + \topskip: cropping at the
      // strut alone left that glue on top of the part, 10pt too tall to
      // fit where the pagebuilder places it (tex64-internal #88).
      // The part fills its page exactly at the compiled offset, which is
      // the entry offset rounded to the 0.25bp quantum; placed at the real
      // offset it can overshoot by up to half a quantum and be pushed to
      // the next page whole. One quantum off its height (0.09mm of an open
      // bottom edge) keeps it on the page it was split for.
      // A later page the provisional builder gives less room (floats at its
      // top or bottom: rooms, pagebuilder.js continuationRooms) was split
      // for that room, and its column is that much shorter (tex64-internal #129).
      const topskipW = typeof geo.topskip === 'object' ? geo.topskip?.w ?? 0 : geo.topskip ?? 0;
      const cut = k === 1 && strut > 0.01 ? strut + topskipW : 0;
      const room = k > 1 ? Math.max(0, rooms[k - 2] ?? 0) : 0;
      const h = (geo.textheight ?? st.h) - cut - (cut > 0 ? 0.25 : 0) - room;
      chunks.push({ key, svg: cropSvgAt(svg, x0, y0 + cut, cw, h), wBp: cw, logicalWBp: w, xBp, hBp: h,
        editPage: k, editX: x0, editY: y0 + cut });
      // A run started short by a longtable's foot (iso-context.js) whose
      // first page a routine gave the room back before it went out
      // (iso-compile.js): that page was broken as LaTeX breaks it, and its
      // part, cut down to the foot of the column like any first part, is
      // given the whole column (the room the foot took is in it, and any a
      // later foot took again is blank below the text or the foot itself).
      if (k === 1 && seeded && st.p1restore === 1) {
        items.push({ k: 'vsize', dc: 0, dv: 0 }, { k: 'sout' });
      }
      items.push({ k: 'box', h, d: 0, chunk: key, coff: 0 });
      // (a longtable breaks its pages with its own output routine: pagebuilder.js ltEject)
      items.push(longtable ? { k: 'eject', v: -10000, lt: 1 } : { k: 'eject', v: -10000, ...natural(k) });
      continue;
    }
    const h = geo.textheight ?? st.h;
    chunks.push({ key, svg: cropSvgAt(svg, x0, y0, cw, h), wBp: cw, logicalWBp: w, xBp, hBp: h,
      editPage: k, editX: x0, editY: y0 });
    // full: a REAL shipped page — it owns its page style (pdfpages sets
    // \thispagestyle{empty}), so the preview must not stamp a folio on it
    items.push({ k: 'box', h, d: 0, chunk: key, coff: 0, full: 1 });
    items.push({ k: 'eject', v: -10000 });
  }
  // The floats the run left in LaTeX's lists (multicol's figure*): before
  // they vanished with the run (tex64-internal #147). Each is drawn from
  // its own page. One left on \@deferlist is anchored where the remainder
  // starts, as a deferred float: multicol's \end@dblfloat puts it there
  // with no output routine and no anchor penalty, and the next page's
  // \@startcolumn places it (pagebuilder.js). One the remainder's page took
  // for its top or foot (\@toplist, \@botlist) goes there as it is
  // (`force`), anchored after the remainder's first box: the room the
  // block had on that page (pagebuilder.js roomAt, continuationRooms) is
  // read before it, as the run gave it that room itself.
  const floats = [];
  const forced = [];
  for (let i = 0; i < isoFloats.length; i++) {
    const f = isoFloats[i];
    const key = `${block.id}#${f.n}`;
    const padl = f.padl > 0 ? f.padl : 0;
    const padr = f.padr > 0 ? f.padr : 0;
    chunks.push({
      key,
      svg: cropSvg(readFileSync(svgPaths[ships + 1 + i], 'utf8'), padl + f.w + padr, f.h + f.d),
      wBp: padl + f.w + padr,
      logicalWBp: f.w,
      xBp: -padl,
      hBp: f.h + f.d,
      editPage: ships + 2 + i,
    });
    const force = f.kind === 't' || f.kind === 'b' ? f.kind : null;
    floats.push({
      n: f.n, placement: f.pl, type: f.ty, w: f.w, h: f.h, d: f.d, gfx: true,
      items: [{ k: 'box', h: f.h, d: f.d, w: f.w, runs: [] }],
      ...(force ? { force } : { defer: 1 }),
    });
    if (force) forced.push({ k: 'fm', n: f.n });
    else items.push({ k: 'fm', n: f.n });
  }
  // remainder galley = the LAST pdf page (our manual shipout); its items
  // carry chunk-local offsets so page breaks inside it clip correctly
  const svgPath = svgPaths[ships];
  const remainderKey = block.id;
  if ((st.h ?? 0) + (st.d ?? 0) > 0.01) {
    // the remainder ships padded by the paper's side margins (padl/padr,
    // tex-templates.js), so overhanging material is not cut at the measure
    const padl = st.padl > 0 ? st.padl : 0;
    const padr = st.padr > 0 ? st.padr : 0;
    // and by a paper's height below (padb): the picture keeps the ink that
    // hangs below its last box, as far as it goes (belowBp). A wrapfigure's
    // photo is set in its paragraph's first line with no depth and lowered
    // from it: everything of it below the paragraph's last line was cut off.
    const boxH = st.h + st.d;
    const svg = readFileSync(svgPath, 'utf8');
    const ink = st.padb > 0 ? inkBounds(svg, { images: true }) : null;
    const belowBp = ink ? Math.min(st.padb, Math.max(0, Math.ceil((ink.y1 - boxH) * 100) / 100)) : 0;
    const start = chunks.length;
    chunks.push({
      key: remainderKey,
      svg: cropSvg(svg, padl + st.w + padr, boxH + belowBp),
      wBp: padl + st.w + padr,
      logicalWBp: st.w,
      xBp: -padl,
      hBp: boxH,
      editPage: ships + 1,
    });
    let coff = 0;
    // (where the picture's boxes start and end in it: display-list.js shows
    // what hangs below them only where all of them stand in one window)
    let span = null;
    for (const it of st.items ?? []) {
      if (it.k === 'box') {
        items.push({ ...it, chunk: remainderKey, coff });
        span = [span?.[0] ?? coff, coff + (it.h ?? 0) + (it.d ?? 0)];
        coff += (it.h ?? 0) + (it.d ?? 0);
        items.push(...forced.splice(0));
      } else {
        items.push(it);
        if (it.k === 'glue' || it.k === 'kern') coff += it.a ?? 0;
      }
    }
    if (belowBp > 0 && span) Object.assign(chunks[start], { belowBp, boxSpanBp: span });
  }
  items.push(...forced);
  // the \vsize and \@colroom a longtable leaves the page it ends on with
  // (tex-templates.js ltend): the page builder breaks the rest of that page
  // for them (pagebuilder.js 'vsize'). A pair of zeros is a measurement too:
  // every longtable's \LT@start sets \@colroom to \@colht, so a table with no
  // foot gives back the room an earlier table's foot took on the page
  // (tex64-internal #147, Astra 14). No ltend (no longtable, or a page
  // shipped after it) is no item.
  // A third value tells what the text after the table in the same block did
  // to \vsize: 1, a \marginpar's \@specialoutput gave it \@colroom again
  // (the builder takes both, in order); -1, it changed in a way the run
  // cannot tell, so this layout is not used and the block waits for the
  // exact paper (Astra 17).
  // Both go where they happened, when the run could mark the places
  // (ltpos, soutpos): the lines between the table and the \marginpar are
  // broken for the shorter \vsize, the ones after it for \@colroom. At the
  // block's end, the lines after the margin note were broken for the
  // shorter one too, and the last of them went to a page of their own
  // (Astra 21).
  if (Array.isArray(st.ltend) && st.ltend.length >= 2 && st.ltend.every(Number.isFinite)) {
    if (st.ltend[2] === -1) {
      if (!process.env.TDOM_ISO_KEEP) rmSync(jobdir, { recursive: true, force: true });
      const msg = `isolated rescue of ${block.id}: \\vsize after its longtable is not known`;
      if (engine.isoFailCache.size > 200) engine.isoFailCache.clear();
      engine.isoFailCache.set(negKey, msg);
      throw new Error(msg);
    }
    const vsize = { k: 'vsize', dc: st.ltend[0], dv: st.ltend[1] };
    const n = st.ltpos > 0 ? st.ltpos : 0;
    const ltAt = n ? items.findIndex((it) => it.k === 'ltpos' && it.n === n) : -1;
    const soutAt = ltAt >= 0 && st.ltend[2] === 1
      ? items.findIndex((it, i) => i > ltAt && it.k === 'soutpos' && it.n === n) : -1;
    if (ltAt >= 0 && (st.ltend[2] !== 1 || soutAt >= 0)) {
      if (soutAt >= 0) items[soutAt] = { k: 'sout' };
      items[ltAt] = vsize;
    } else {
      items.push(vsize);
      if (st.ltend[2] === 1) items.push({ k: 'sout' });
    }
  }
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].k === 'ltpos' || items[i].k === 'soutpos') items.splice(i, 1);
  }
  // Read once after every page has been rendered, before the job directory
  // is retired. All chunk records share the immutable PDF buffer.
  if (chunks.length) {
    const editPdf = readFileSync(pdf);
    for (const chunk of chunks) chunk.editPdf = editPdf;
  }
  if (!process.env.TDOM_ISO_KEEP) rmSync(jobdir, { recursive: true, force: true });
  else console.error('ISO_KEEP', block.id, jobdir);
  // a success supersedes any earlier failure recorded for the same inputs
  // (retry ladders, transient infra) — stale entries would keep
  // frozenBlockIds reporting a healed block forever
  engine.isoFailCache.delete(negKey);
  // trailing skip for the NEXT block's \addvspace merge: last glue item, sp
  const compiledOff = entryOff;
  const state = { ...(st.state ?? {}) };
  let trailLs = 0;
  for (const it of items) {
    if (it.k === 'glue' || it.k === 'kern') trailLs = it.a ?? 0;
    else if (it.k === 'box') trailLs = 0;
  }
  state['tdom@ls'] = Math.round(trailLs * 65781.76);
  return {
    w: Math.max(st.w ?? 0, ships ? (geo.textwidth ?? 0) : 0),
    h: st.h,
    d: st.d,
    items,
    labels: (st.labels ?? []).map(([k, v, h]) => (h != null ? { k, v, h } : { k, v })),
    toclines: (st.toclines ?? []).map(([e, l, t, a]) => (a ? { e, l, t, a } : { e, l, t })),
    events: (st.events ?? []).map(([k, a, b]) => ({ k, a, b })),
    refs: st.refs ?? [],
    refVals: Object.fromEntries((st.refs ?? []).map((k) => [k, labelSnap.get(k)])),
    compiledOff,
    compiledRooms: rooms,
    // (whether it was split, and set as the top of its page without the
    // strut's box: rescue-offsets.js compiles it again where that changes)
    compiledSplit: !!splitMode,
    compiledTop: !!pageTop,
    compiledShort: short,
    state,
    chunks,
    floats,
  };
}
