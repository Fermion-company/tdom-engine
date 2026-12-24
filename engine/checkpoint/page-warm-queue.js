// Pages the viewer asked to have warmed whose warm another warm overtook
// (docs/10 §10.4r).
//
// A long document's boot renders no block's exact picture (background-
// scheduler.js: canonical paints the pages). A page of such pictures the
// viewer has to show provisionally (after an edit, or a page staged at the
// boot) owes their ink until its blocks are rendered, and only a warm of the
// page renders them: the viewer sends POST /warm {page} for the page it
// shows that owes ink (web/app.js scheduleViewportWarm). Each warm overtakes
// the one before it (engine-v3.js warmEditOffset, `warmSeq`), so a reader
// who scrolls on within a second or two leaves the page behind unwarmed,
// and the viewer asks for it again only when it is scrolled to again. On the
// 30-page booklet the app's probe looked at pages 29-31 and 25-28 half a
// second each, 8 s and 45 s after typing a lesson: page 26's Data box was
// never rendered, and the page kept an older paper both times (tex64-internal
// #121, round 10).
//
// Such a page is kept here (the newest few) and warmed again once nothing
// else runs: no update, no walk, no edit or warm for QUIET_MS. A page that
// no longer owes ink is dropped; each page is tried a few times per source
// revision. Every turn waits on a timer.
//
// The same turns draw what canonical could not give (noteOwedPages). Its
// paper shows every page, but only a block it can prove line by line gets
// its picture from there (canonical-arrival.js cropCanonicalChunks): boxes
// and listings mostly do not. The first keystroke on a page nobody had
// scrolled to then waited for every one of them (24 boxes, 8.7 s, on a
// 19-page chapter where a page already drawn takes 0.2 s).
const MAX_PAGES = 8;
// how far from the reader's page the pictures are drawn ahead of need
const AHEAD_PAGES = 20;
// how long a warm that waits for its turn holds them back
const WARM_WAIT_MS = 10_000;
const QUIET_MS = 600;
const MAX_TRIES = 3;

/** Whether page `number` still has a block whose exact picture is missing or stale. */
export function pageOwesExact(engine, number) {
  const page = engine.pages?.find((p) => p.number === number);
  if (!page) return false;
  const ids = new Set((page.draw ?? []).map((d) => d.u?.blockId));
  return engine.blocks.some((block) => ids.has(block.id) && block.needsRender &&
    engine.chunkTargetsOf(block).some((t) => engine.chunks.get(t.key)?.forGalley !== block.galleyHash));
}

/** Canonical paper of the current source is in, and the pictures it proves
 * are cut: the pages around the reader that still owe one are warmed too
 * (`warm(number)`), each block's picture tried once. The boundaries of the
 * block being written in stay pinned through it (caretWarm: the host names
 * the caret when it moves, a keystroke names its block). */
export function noteOwedPages(engine, warm) {
  if (engine.closed) return;
  noteWrittenBlock(engine);
  const known = engine.owedAhead?.chunks === engine.chunks ? engine.owedAhead.tried : new Map();
  engine.owedAhead = { srcRev: engine.srcRev, chunks: engine.chunks, tried: known };
  arm(engine, warm, QUIET_MS);
}

/** The caret's block is the one last typed in, until the host names another
 * place in this version of the text: a warm for a page keeps its boundaries. */
export function noteWrittenBlock(engine) {
  if (engine.caretWarm?.sourceRev === engine.srcRev) return;
  const target = engine.blocks.findIndex((block) => block.id === engine.heldFocus);
  if (target >= 0) engine.caretWarm = { target, sourceRev: engine.srcRev };
}

/** The next page to draw ahead of need. From the reader's on, then those
 * before it from the first: a walk goes forward only. */
function nextOwedPage(engine) {
  const ahead = engine.owedAhead;
  if (!ahead || ahead.srcRev !== engine.srcRev || ahead.chunks !== engine.chunks) return null;
  const owed = new Map();
  for (const block of engine.blocks) {
    if (block.needsRender && ahead.tried.get(block.id) !== block.galleyHash &&
        engine.chunkTargetsOf(block).some((t) => engine.chunks.get(t.key)?.forGalley !== block.galleyHash)) {
      owed.set(block.id, block.galleyHash);
    }
  }
  if (!owed.size) return null;
  const draws = (page, id) => page.draw?.some((d) => d.u?.blockId === id);
  const caret = caretBlock(engine)?.id;
  const reader = (caret && engine.pages.find((page) => draws(page, caret))?.number) ?? engine.viewPage ?? 1;
  const near = engine.pages.filter((page) => Math.abs(page.number - reader) <= AHEAD_PAGES &&
    page.draw?.some((d) => owed.has(d.u?.blockId)));
  const page = near.find((p) => p.number >= reader) ?? near[0];
  if (!page) return null;
  return { number: page.number, owed: [...owed].filter(([id]) => draws(page, id)) };
}

function caretBlock(engine) {
  return engine.caretWarm?.sourceRev === engine.srcRev ? engine.blocks[engine.caretWarm.target] : null;
}

/** A warm of page `number` was overtaken: warm it again later (`warm(number)`). */
export function noteOvertakenPage(engine, number, warm) {
  if (engine.closed || !Number.isSafeInteger(number)) return;
  const queue = (engine.overtakenPages ??= new Map());
  // (the chunk map is the document's: a page of the document before an open is not warmed)
  const entry = queue.get(number)?.chunks === engine.chunks ? queue.get(number) : { tries: 0, srcRev: engine.srcRev, chunks: engine.chunks };
  if (entry.srcRev !== engine.srcRev) {
    entry.tries = 0;
    entry.srcRev = engine.srcRev;
  }
  queue.delete(number);
  queue.set(number, entry); // the newest last
  while (queue.size > MAX_PAGES) queue.delete(queue.keys().next().value);
  arm(engine, warm, QUIET_MS);
}

function arm(engine, warm, ms) {
  if (engine.overtakenTimer || engine.closed) return;
  engine.overtakenTimer = setTimeout(() => {
    engine.overtakenTimer = null;
    drain(engine, warm).catch((err) => engine.diagnostics?.push(`page warm: ${err?.message ?? err}`));
  }, ms);
  engine.overtakenTimer.unref?.();
}

async function drain(engine, warm) {
  const queue = (engine.overtakenPages ??= new Map());
  if (!(queue.size || engine.owedAhead) || engine.closed || engine.mode !== 'structured') return;
  // quiet: measured from the last edit and from the last warm anyone started
  const seen = (engine.overtakenSeen ??= { seq: engine.warmSeq, at: Date.now() });
  if (seen.seq !== engine.warmSeq) {
    seen.seq = engine.warmSeq;
    seen.at = Date.now();
  }
  const since = Date.now() - Math.max(engine.lastEditAt ?? 0, seen.at);
  if (engine.updating || engine.warming || engine.editPending > 0 || since < QUIET_MS) {
    arm(engine, warm, Math.max(50, QUIET_MS - since));
    return;
  }
  // (a warm that waits for the chain, the caret's after a keystroke, is not overtaken)
  if (engine.warmInfo?.status === 'scheduled' && engine.warmInfo.sourceRev === engine.srcRev && since < WARM_WAIT_MS) {
    arm(engine, warm, QUIET_MS);
    return;
  }
  if (!queue.size) {
    // (a compile, or work on the text itself, goes first)
    if (engine.canonical?.running || engine.canonicalBodyWork > 0 || engine.coldDirty?.size ||
        engine.rescuePumping || engine.rescueQueue?.size) {
      arm(engine, warm, QUIET_MS);
      return;
    }
    const ahead = engine.owedAhead;
    const page = nextOwedPage(engine);
    if (page) {
      for (const [id, hash] of page.owed) ahead.tried.set(id, hash);
      const result = await warm(page.number, { ahead: true }).catch(() => null);
      // (an edit or the reader went first: the next paper asks for it again)
      if (result?.status === 'superseded') for (const [id] of page.owed) ahead.tried.delete(id);
    } else {
      if (ahead.srcRev !== engine.srcRev) return;
      ahead.srcRev = null;
      // where the next keystroke replays from, if the walks took it
      const caret = caretBlock(engine), at = engine.caretWarm?.target;
      if (!caret || (engine.checkpoints.has(at) && engine.checkpoints.has(at + 1))) return;
      await engine.warmEditOffset(caret.start, caret.file ?? engine.file, { caret: false, block: caret }).catch(() => null);
    }
    seen.seq = engine.warmSeq;
    seen.at = Date.now();
    arm(engine, warm, QUIET_MS);
    return;
  }
  const [number, entry] = [...queue].at(-1);
  queue.delete(number);
  if (entry.srcRev !== engine.srcRev) {
    // (an edit since: the page is the new source's, tried afresh)
    entry.tries = 0;
    entry.srcRev = engine.srcRev;
  }
  if (entry.chunks === engine.chunks && entry.tries < MAX_TRIES && pageOwesExact(engine, number)) {
    entry.tries++;
    engine.overtakenStats ??= { warms: 0 };
    engine.overtakenStats.warms++;
    const result = await warm(number).catch(() => null);
    seen.seq = engine.warmSeq;
    seen.at = Date.now();
    // (overtaken again: warmPage noted it again, with its tries)
    if (result?.status === 'superseded' && queue.has(number)) queue.get(number).tries = Math.max(queue.get(number).tries, entry.tries);
  }
  if (queue.size || engine.owedAhead?.srcRev === engine.srcRev) arm(engine, warm, QUIET_MS);
}
