import path from 'node:path';
import { fnv1a } from '../hash.js';
import { documentBounds } from '../segmenter.js';
import { preambleFromFolder } from './subfile.js';
import { buildIsoCompileSource } from './tex-templates.js';
import { wrapfigStateOfVec } from './wrapfig-state.js';
import { trailingGlueSpec, compileOffset, compileRooms, compileShort, opensOnFreshPage } from './util/galley.js';

export function prepareIsoCompileJob({
  block,
  idx,
  forceCold,
  checkpoints,
  realRoot = null,
  isoForkBroken,
  blocks,
  counters,
  text,
  docDir,
  sourceDir,
  workDir,
  labelTable,
  hrefTable = null,
  geometry,
  needsRescue,
  breakableRe,
  packageBreakableRe = () => null,
  defsPrelude = '',
  wholeStrut = false,
  unbroken = false,
}) {
  // Fork mode: rescue in a child forked from a resident root — the
  // preamble (the 10-15s / 300-500MB part of a cold iso on package-heavy
  // documents) is already loaded and COW-shared. Cold mode remains the
  // fallback when no resident root exists (opaque mode, boot failure) or
  // infra fails before the fork happens.
  const includesPdf = /\\includepdf\b/.test(block.text);
  needsRescue(block.text, block.structuralSinks); // populate _breakableRe for this preamble
  const aliasSplitMode = (block.structuralSinks ?? []).some((sink) =>
    ['multicols', 'multicols*', 'paracol', 'longtable', 'longtblr', 'longtabs', 'landscape', 'mdframed', 'framed', 'shaded', 'tcolorbox'].includes(sink)
  );
  const splitMode =
    !includesPdf &&
    (aliasSplitMode || /\\begin\{(mdframed|framed|shaded|longtable|longtblr|longtabs|multicols\*?)\}|\\begin\{tcolorbox\}\[[^\]]*breakable/.test(
      block.text
    ) ||
      (breakableRe()?.test(block.text) ?? false) ||
      (packageBreakableRe()?.test(block.text) ?? false));
  // Page-EMITTING blocks (\includepdf: whole foreign pages) keep the REAL
  // output routine so every page ships and becomes a per-page chunk. The
  // dormant absorb would hand their zero-dimension page paintings back to
  // the galley as invisible material (pdfpages draws via a 0pt picture
  // box). SPLITTING environments (mdframed / framed / breakable
  // tcolorbox / multicols / longtable) also keep the real routine: their
  // page-splitting machinery only runs inside \output, so under the
  // dormant absorb a box that must break never makes progress (runaway →
  // discard → failed compile). With the real routine the box splits
  // exactly as in print: full pages ship as per-page chunks (page 1
  // cropped below the entry strut), and the final partial page stays on
  // the galley for the normal remainder harvest. A box that FITS never
  // fires the routine, so its galley is byte-identical to the absorb path.
  const realOutput = includesPdf || splitMode;
  // Runner kinds:
  //   fork-absorb — child of checkpoint 0 (dormant regime), iso absorb
  //                 routine; galley-material rescues.
  //   fork-real   — child of the real-output root (a pre-dormant sibling
  //                 of checkpoint 0, daemon.lua tdom_real_root): LaTeX's
  //                 real \output and \vsize, preamble COW-shared. Only
  //                 exists under TDOM_ISO_REAL_FORK.
  //   cold        — standalone lualatex (no resident root, opaque mode,
  //                 fork infrastructure failure, or a block whose fork
  //                 child already died once: isoForkBroken).
  // Real-output work from checkpoint 0 itself is never attempted: its
  // inherited dormant page state breaks the real routine under luatexja,
  // and tcolorbox can wait forever without an artifact or DISCARD signal.
  const forkAllowed = !forceCold && !process.env.TDOM_ISO_COLD && !isoForkBroken.has(block.id);
  const forkPeer = !forkAllowed ? null : realOutput ? realRoot ?? null : checkpoints.get(0) ?? null;
  const runner = forkPeer ? (realOutput ? 'fork-real' : 'fork-absorb') : 'cold';
  // ck0 keeps its historical meaning downstream: "this compile runs in a
  // fork child" (artifact names, cold retry on a dead fork)
  const ck0 = forkPeer;
  // label values as injected into THIS run — recorded on the result so
  // resolvedInGalley can compare exactly (see #jobBlock's refSnapshot)
  const labelSnap = new Map(labelTable);
  const entry = {};
  const prevVec = idx > 0 ? JSON.parse(blocks[idx - 1].stateVec ?? '[]') : [];
  counters.forEach((c, i) => {
    entry[c] = prevVec[i] ?? 0;
  });
  const hasColumnState = prevVec.length >= counters.length + 5;
  if (hasColumnState) {
    entry['tdom@twocolumn'] = prevVec[counters.length];
    entry['tdom@columnwidth'] = prevVec[counters.length + 1];
  }
  Object.assign(entry, wrapfigStateOfVec(prevVec, counters));
  // vector tail: [...counters, twocolumn, columnwidth, pd, nobreak, lastskip]
  const prevPd = idx > 0 && prevVec.length >= 3 ? prevVec[prevVec.length - 3] : -65536000;
  const prevNobreak = idx > 0 && prevVec.length >= 2 ? prevVec[prevVec.length - 2] === 1 : false;
  const bounds = documentBounds(text);
  const jobdir = path.join(workDir, `rescue-${block.id}-${fnv1a(block.text)}`);
  // page-context strut: reproduce the block's true on-page start position
  // so splitting environments (mdframed & co.) measure the same
  // \pagegoal-\pagetotal as in print. The iso page's own \topskip already
  // contributed, so the strut is the entry \pagetotal minus that.
  // 0.25bp quantum (≈0.09mm — invisible): keys, struts and the
  // moved-offset comparison all use the same grid, so float-noise drifts
  // can never force a recompile, and both engines compile identical
  // galleys for offsets inside one quantum (condition D stays exact)
  const entryOff = compileOffset(block);
  const topskipW =
    typeof geometry?.topskip === 'object'
      ? geometry.topskip.w ?? 0
      : geometry?.topskip ?? 0;
  // clamp inside the page: an offset captured mid-breakage can exceed
  // \textheight, which would start the box below the page and spin the
  // dormant absorb (runaway → discard → failed compile)
  const maxStrut = Math.max(0, (geometry?.textheight ?? Infinity) - 1);
  // A longtable whose foot took room off the page for the moment
  // (pagebuilder.js blockShort) left \@colroom and \vsize short, and the
  // text after it is broken for that until \LT@start and then an output
  // routine (a \marginpar's or a float's, in whatever macro) gives the room
  // back. As part of the strut it was material, which nothing gives back:
  // the part of the paragraph after the margin note went to a page of its
  // own (tex64-internal #147, Astra 21). A real-output run starts with the
  // same \@colroom and \vsize instead (tex-templates.js short), and its
  // strut is the material alone. (A run that ships a page keeps it only if
  // a routine gave the room back on that page, and tells the builder so:
  // iso-compile.js, iso-result.js.)
  const short = compileShort(block);
  const seeded = !!(realOutput && short && !wholeStrut);
  const shortfall = seeded ? short[0] - short[1] : 0;
  const strut = Math.min(Math.max(0, entryOff - shortfall - topskipW), maxStrut);
  const rooms = compileRooms(block);
  // (only where the page put it: rescue-offsets.js sets pageTop. A block
  // whose position no pagination has measured yet — the first walk of an
  // open — is compiled with the box, which serves any offset below the top
  // while it fits; set as the top of a page, it lacked the glue it opens
  // with lower down, and kept that galley there: tex64-internal #148, Astra 14)
  const pageTop = splitMode && block.pageTop === true && entryOff === 0 && !opensOnFreshPage(block);
  const prevLsSp = idx > 0 ? prevVec[prevVec.length - 1] ?? 0 : 0;
  const prevLastskip =
    idx > 0 ? trailingGlueSpec(blocks[idx - 1].galley, prevLsSp) : trailingGlueSpec(null, 0);
  const isoTex = buildIsoCompileSource({
    ck0,
    preamble: preambleFromFolder(text.slice(bounds.preamble.start, bounds.preamble.end), text, { docDir, sourceDir }),
    labelTable,
    hrefTable,
    entry,
    counters,
    geometry,
    blockText: block.text,
    prevPd,
    prevNobreak,
    prevLastskip,
    realOutput,
    strut,
    pageTop,
    rooms,
    short: seeded ? short : null,
    runner,
    defsPrelude,
    unbroken,
  });
  return {
    ck0,
    runner,
    labelSnap,
    jobdir,
    pdf: path.join(jobdir, ck0 ? 'driver.pdf' : 'iso.pdf'),
    statePath: path.join(jobdir, 'state.json'),
    splitMode,
    pageTop,
    strut,
    entryOff,
    rooms,
    short,
    seeded,
    isoTex,
  };
}
