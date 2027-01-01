import path from 'node:path';
import { availableMemory } from './available-memory.js';
import { anyUnset, unset } from './reader-first.js';

// The fonts of the chapter before, loaded ahead of the next one (docs/10
// §10.4x).
//
// A chapter Live moves to is typeset again from the boundary in front of the
// first block that changed: in a book of chapter files, the root's own lines
// in front of the chapter. The state there holds none of the fonts the
// chapter before had to load (its blocks loaded them, and they went with
// them), so every move loaded them again: 0.9 of the 1.0 s the first page of
// a 14-page chapter took, 0.94 of the 1.34 s going back to one of two pages.
//
// The first job of a move is a keystroke's, and a keystroke's job goes to the
// spare continuation its checkpoint keeps (daemon.lua SPARE). So once a
// chapter is laid out, the checkpoint the move began at is told the fonts its
// blocks had to load (FONTS), and its spare loads them while it waits. The
// next chapter starts in that spare, with the fonts there. Nothing stands in
// for a checkpoint and none is added: the spare is the one process that
// holds fonts ahead, and it ends with its checkpoint or when another
// checkpoint is asked. A font is a resource: a block is set the same whether
// its fonts were loaded a moment earlier or in its middle, and what a block
// records names its fonts by what they are, not by TeX's number.

/** How long the engine has had nothing in front before the fonts are asked for (ms). */
const IDLE_MS = 1500;
/** How often that is looked at again after an update, while it has. */
const LOOKS = 40;
/** And how often while only the compile of its paper is waited for. */
const WAITS = 400;
/** The share of the memory free when they are asked for that the fonts held
 * ahead may take. Of what is free then, not of what the machine has: a
 * machine with much memory and little of it free has little to give, and
 * one with much free gives more than a small one. A quarter, as for the
 * run that reads a preamble ahead (compile-ahead.js): of the 2.0-2.7 GB a
 * 16 GB machine had free while a long book was worked on, an eighth held
 * 14 to 18 of a chapter's 36 fonts, and a key typed after the move was no
 * sooner for them (0.27 s, 0.30 s without); a quarter held 33 to 36 (0.18 s). */
const SHARE = 1 / 4;
/** The spare counts Lua's heap, and its process grows by more: a font is in
 * TeX's own tables too, and what Lua puts into pages the spare shares with
 * its checkpoint makes them the spare's own. Measured with `footprint`, the
 * memory only the spare holds was 2.0 to 2.8 times what the heap had grown
 * by (430-550 MB for 192 MB, 610-700 MB for 299 MB). */
const PER_HEAP_KB = 3;
/** How many fonts are asked for at most. */
const MOST_LINES = 256;

const shareNow = () => Number(process.env.TDOM_FONT_HOME_SHARE ?? SHARE);

/** How far Lua's heap may grow in the spare that loads the fonts ahead, for
 * its process to stay within that share of `freeBytes`, the memory free now
 * (KB). The spare stops loading where the heap has grown that much, and
 * holds what it has: with little free it holds a few fonts, with none,
 * none. */
export function fontHomeLimitKb(freeBytes) {
  const share = shareNow();
  return share > 0 && freeBytes > 0 ? Math.floor((Number(freeBytes) * share) / PER_HEAP_KB / 1024) : 0;
}

/**
 * root: the root these belong to. start: the block the last move began at
 * (the boundary before it is where the next one will). file: the chapter in
 * front. moves: walks that went to another chapter. lines: the fonts known,
 * those of the chapter in front first. refused: lines TeX does not find again
 * by name, or could not load. sent: what the spare of `sent.peer` (the
 * checkpoint before block `sent.at`) was asked for; rode: a walk has begun
 * there since. told: what the first job of the walk in front said of the
 * spare it ran in, with the lines that spare was asked for. asked, used:
 * spares asked, and walks that began in one that had loaded some. again:
 * fonts a block loaded again though its state held them. last: what the
 * last such spare said (lines read of those asked, fonts, KB).
 */
function stateOf(engine) {
  const root = engine.checkpoints.get(0) ?? null;
  if (engine.fontHome?.root !== root) {
    clearTimeout(engine.fontHome?.timer);
    engine.fontHome = { root, start: null, file: null, moves: 0, lines: [], refused: new Set(), sent: null, told: null,
      timer: null, asked: 0, used: 0, again: 0, last: null };
  }
  return engine.fontHome;
}

const fileOf = (engine, part, block) => path.resolve(engine.docDir ?? '', part?.file ?? block?.file ?? engine.file ?? '');
const filesOf = (engine, block) => (block?.sourceParts ?? [null]).map((part) => fileOf(engine, part, block));
const trace = (...words) => { if (process.env.TDOM_TRACE_JOB) console.error('[font-home]', ...words); };

/**
 * A walk begins at the boundary before block `from`. `readerAt`: the block
 * of the place the host named for a walk that lays out the reader's page
 * first (-1: none). When that place is in another chapter file than the one
 * in front was, Live has moved: the next move will begin where this one
 * does. A document opened as one chapter of a long book is one Live will
 * move in: the first move will begin where the open does. (Any other
 * document being opened is no move, and a document Live never moves in is
 * asked for nothing.)
 */
export function noteFontHome(engine, from, readerAt = -1) {
  const place = engine.reader;
  const blocks = engine.blocks;
  if (!place || place.gone || !(readerAt >= 0) || !unset(blocks[readerAt])) return;
  // (the first job of such a walk is a keystroke's: it takes the spare of the checkpoint it begins at)
  const sent = engine.fontHome?.sent;
  if (sent && sent.peer === engine.checkpoints.get(from)) sent.rode = true;
  const file = path.resolve(engine.docDir ?? '', place.file ?? engine.file ?? '');
  const head = blocks.findIndex((block) => filesOf(engine, block).includes(file));
  if (head < 0 || from > head) return;
  const home = stateOf(engine);
  const moved = home.file != null && home.file !== file;
  // One chapter of a long book is in front, the host said at the open
  // (server.js /open, `book`): Live will move from it, and the first move
  // begins where the walk that opens the document does.
  const opened = home.file == null && home.start == null && !!engine.canonical?.partOfBook;
  home.file = file;
  if (moved) home.moves++;
  if (moved || opened) home.start = from;
  trace('walk from', from, 'reader at', readerAt, 'head', head, moved ? 'moved' : opened ? 'opened in a book' : 'first', sent?.rode ? 'in the spare asked' : '');
}

/** A galley is the block's now. One whose job ran in the spare that held
 * fonts ahead says how many of the lines asked for the spare had read; one
 * whose job loaded a font again that its state held ahead names it: TeX
 * does not find that one by its name and size (a package defined it
 * itself), and loading it ahead only costs. */
export function noteFontHomeGalley(engine, galley) {
  const home = engine.fontHome;
  if (!home || !galley) return;
  if (typeof galley.fontAgain === 'string') {
    for (const line of galley.fontAgain.split('\n')) {
      if (!line || home.refused.has(line)) continue;
      home.refused.add(line);
      home.again++;
    }
  }
  const told = galley.spare?.home;
  if (!told || !home.sent) return;
  home.told = { told, lines: home.sent.lines };
  home.sent = null;
}

/** The font lines the blocks from `from` on had to load ("<size in sp>
 * <name>", daemon.lua font_specs_since), in the order they did. */
export function fontLinesFrom(blocks, from) {
  const lines = [];
  const seen = new Set();
  for (let k = Math.max(0, from); k < blocks.length; k++) {
    const list = blocks[k]?.galley?.fontList ?? blocks[k]?.galley?.fontHome;
    if (typeof list !== 'string') continue;
    for (const line of list.split('\n')) {
      if (!line || seen.has(line)) continue;
      seen.add(line);
      lines.push(line);
    }
  }
  return lines;
}

/** The compile of the chapter's paper is due (canonical.js: `timer` is armed
 * until it begins), has its preamble read ahead of that (`ahead`), runs
 * (`running`) or is being taken in. */
function compiling(engine) {
  const canon = engine.canonical;
  return !!(canon?.running || canon?.timer || canon?.ahead?.state === 'preamble') || engine.canonicalBodyWork > 0;
}

/** The chapter in front is laid out and drawn, nobody is typing, and its
 * paper is not being compiled. The spare takes a CPU for about a second to
 * load its fonts; on a machine whose CPUs were all taken, that second was
 * the compile's (the paper of a key came 0.8 s later, measured). What else
 * goes on behind the chapter (it is laid out again, pages are drawn ahead)
 * lasts for half a minute in a long chapter and is not waited for. A reader
 * who moves on first finds no fonts ahead, as before. */
function settled(engine) {
  return !engine.closed && !engine.updating && !engine.warming && !engine.opening &&
    !(engine.editPending > 0) && !(engine.keystrokePending > 0) && !anyUnset(engine) &&
    !engine.renderWant?.size && !(engine.renderBusy?.size > 0) && !compiling(engine) &&
    Date.now() - (engine.lastEditAt ?? 0) >= (engine.fontHomeIdleMs ?? IDLE_MS);
}

/** After every update: look again once the chapter in front has settled.
 * The looks are counted (a chapter that does not settle is left until its
 * next update); those that find only the compile in the way are counted
 * apart, for a compile ends, and a long one outlasts the others. */
export function fontHomeLater(engine) {
  const home = engine.fontHome;
  if (!home) return;
  clearTimeout(home.timer);
  home.timer = null;
  if (engine.closed || home.root !== (engine.checkpoints.get(0) ?? null) || !(shareNow() > 0)) return;
  let looks = 0;
  let waits = 0;
  const again = () => {
    if (compiling(engine) ? ++waits < WAITS : ++looks < LOOKS) arm();
  };
  const look = () => {
    home.timer = null;
    if (engine.closed || engine.fontHome !== home) return;
    if (!settled(engine)) return again();
    // (a document Live has not moved in is asked for nothing: what its
    // chapter loaded is kept for the first move, and the system is not asked)
    if (home.start == null) return void askFontHome(engine);
    // How much memory is free is asked of the system now, and the fonts
    // when it has answered, a few ms later. What began meanwhile (a page to
    // draw, the compile, a key) need not end in an update that looks again:
    // this look is taken up as one that found the chapter unsettled. An
    // update that ended meanwhile has armed its own.
    Promise.resolve().then(engine.fontHomeFree ?? availableMemory).then((free) => {
      if (engine.closed || engine.fontHome !== home || home.timer) return;
      if (settled(engine)) askFontHome(engine, free);
      else again();
    }).catch((error) => trace('not asked:', error?.message ?? error));
  };
  const arm = () => {
    home.timer = setTimeout(look, engine.fontHomeIdleMs ?? IDLE_MS);
    home.timer.unref?.();
  };
  arm();
}

/** Stop looking (the engine closes; the spare ends with its checkpoint). */
export function fontHomeStop(engine) {
  clearTimeout(engine.fontHome?.timer);
  if (engine.fontHome) engine.fontHome.timer = null;
}

/** What the first job of the walk in front found in the spare it ran in. */
function learn(home) {
  const rode = home.told;
  home.told = null;
  if (!rode || !(rode.told.lines > 0)) return [];
  const { told } = rode;
  const loaded = rode.lines.slice(0, told.lines);
  // (the line TeX stumbled on is not asked for again)
  if (told.failed > 0) home.refused.add(loaded[told.failed - 1]);
  home.used++;
  home.last = { lines: told.lines, of: rode.lines.length, fonts: told.fonts ?? 0, kb: told.kb ?? 0 };
  return loaded;
}

/**
 * Tell the checkpoint the next move will begin at the fonts to load ahead.
 * `freeBytes`: the memory free at this moment (available-memory.js); the
 * spare is given its share of that. What a spare holds it keeps until the
 * next move or the document's end, whatever becomes of the memory: it is
 * asleep, and the system may put its pages away.
 * Returns whether the checkpoint was told.
 */
export function askFontHome(engine, freeBytes) {
  const home = engine.fontHome;
  if (!home || !settled(engine) || home !== stateOf(engine)) return false;
  // (what the chapter in front loaded is kept from the first one on: the
  // chapter Live moves to first is left by the time anything is asked)
  const fresh = fontLinesFrom(engine.blocks, home.start ?? 0);
  const loaded = learn(home);
  const next = [...new Set([...fresh, ...loaded, ...home.lines])].filter((line) => !home.refused.has(line)).slice(0, MOST_LINES);
  // (The same fonts in another order are the same fonts: what is laid out
  // again behind the chapter lists them in its own. They stay in the order
  // they were asked for in, and the spare that has loaded them stays.)
  const known = new Set(home.lines);
  if (next.length !== home.lines.length || next.some((line) => !known.has(line))) home.lines = next;
  const list = home.lines.join('\n');
  const limit = fontHomeLimitKb(freeBytes);
  const ck = home.start == null ? null : engine.checkpoints.get(home.start);
  if (home.sent && home.sent.peer !== ck) {
    // (one process holds fonts ahead: the spare of the checkpoint asked before ends)
    if (engine.checkpoints.get(home.sent.at) === home.sent.peer) home.sent.peer.send(`FONTS ${home.sent.at + 1} 0 0\n`);
    home.sent = null;
  }
  // (a walk began in its spare and no galley said so: asked again, and the
  // checkpoint whose spare still stands with this list does nothing)
  if (home.sent?.rode) home.sent = null;
  if (!(limit > 0) || !ck || ck.vstale) return false;
  if (!list || (home.sent?.peer === ck && home.sent.list === list)) return false;
  const body = Buffer.from(list, 'utf8');
  ck.send(`FONTS ${home.start + 1} ${body.length} ${limit}\n`);
  ck.sendRaw(body);
  home.sent = { peer: ck, at: home.start, lines: home.lines, list };
  home.asked++;
  trace('asked the checkpoint before', home.start, 'for', home.lines.length, 'fonts, limit', limit, 'KB;',
    home.last ? `the spare before had ${home.last.lines} of ${home.last.of} (${home.last.fonts} fonts, ${home.last.kb} KB); loaded again ${home.again}` : 'none before');
  return true;
}
