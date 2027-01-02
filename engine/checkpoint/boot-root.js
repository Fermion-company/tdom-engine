import { spawn } from '../proc.js';
import { writeFileSync, existsSync, rmSync } from '../fs.js';
import path from 'node:path';
import { documentBounds } from '../segmenter.js';
import { fnv1a } from '../hash.js';
import { scanCounterDefs, texErrorFrom } from './util/tex.js';
import { namedIn, scanDefNames, workNameTest } from './def-watch.js';
import { projectPackageText } from './rescue-classifier.js';
import { blockInputs } from './include-expander.js';
import { withProjectInputs } from '../project-inputs.js';
import { readAvailableMemoryWithin } from './available-memory.js';

/** Resolves once a killed root has ended, and its memory is the system's
 * again; no later than half a second after it was asked. */
function ended(root) {
  if (!root || typeof root.once !== 'function' || root.exitCode != null || root.signalCode != null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 500);
    root.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function bootRoot(
  engine,
  { ensureShim, ensureServer, driverSource, awaitReady, reject, baseCounters, bootTimeout }
) {
  await ensureShim();
  await ensureServer();
  // closeEngine may have run while this boot awaited the shim or the socket
  // server: a root spawned now would be reachable by no kill (a caret move's
  // boot racing the close left a resident lualatex pinning the host process)
  if (engine.closed) {
    const err = new Error('engine closed');
    err.tdomInfra = true;
    throw err;
  }
  // tear down any previous tree — DIE for the well-behaved residents plus
  // SIGKILL by pid, because a child stuck in a TeX loop never reads DIE
  for (const peer of engine.peers) {
    peer.send('DIE\n');
    if (peer.pid) {
      try { process.kill(peer.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
  engine.checkpoints.clear();
  engine.realRoot = null;
  engine.confirmedLiveHeapKb = 0;
  engine.cloneChargeKb = 0;
  engine.budgetedHeapKb = 0;
  engine.calibrateInitialHeap = true;
  const replaced = engine.root;
  if (engine.root) {
    try { engine.root.kill('SIGKILL'); } catch { /* gone */ }
    engine.root = null;
  }
  engine.fonts.clear();

  const text = engine.store.get(engine.file);
  const bounds = documentBounds(text);
  const preamble = text.slice(bounds.preamble.start, bounds.preamble.end);
  engine.counters = [...baseCounters, ...scanCounterDefs(preamble)];
  // the names every job of this root reports a digest of (def-watch.js).
  // A work name of one definition is among them when the body may read it:
  // then a block reads what another block's call of that definition left.
  const defNames = scanDefNames(preamble + '\n' + projectPackageText(preamble, engine));
  const work = [...defNames.scratch, ...defNames.own];
  // (the blocks hold the body with its included files; what a block reads
  // some other way is read too, and counts as naming them all when it cannot be)
  const blocks = engine.blocks ?? [];
  const named = namedIn(work, blocks.map((block) => block.text), defNames.dynamic, blocks.map((block) => blockInputs(block, engine)));
  engine.defWatch = [...defNames.watch, ...named].sort();
  // (watched by the daemon when they are defined at \begin{document})
  engine.defMaybe = defNames.scratch.filter((name) => !named.has(name));
  // (a block that comes to read one needs a root that reports it)
  engine.defWorkTest = workNameTest(work.filter((name) => !named.has(name)), defNames.dynamic);
  // as a preamble edit must leave them (preamble-patch.js)
  engine.defNames = defNames;
  // whether this root's jobs report a digest: its HELLO says (peer-message.js)
  engine.defsReported = false;
  // the declarations every checkpoint of this root holds (preamble-patch.js)
  engine.bootPreamble = preamble;
  engine.bootPreHash = fnv1a(preamble);
  engine.defsPatch = null;
  // \pagestyle set in the preamble runs before the driver shims exist —
  // scan for it; otherwise book-family classes default to 'headings'
  const psMatch = preamble.match(/^[^%\n]*\\pagestyle\s*\{(\w+)\}/m);
  engine.initialStyle = psMatch
    ? psMatch[1]
    : /\\documentclass[^{]*\{[^}]*(book|report)[^}]*\}/.test(preamble)
      ? 'headings'
      : 'plain';
  engine.hf = new Map();
  engine.hfSig = null;
  engine.hfWatchContents = undefined;
  engine.hfWatchVersion = null;
  engine.hfWatchFolio = false;
  engine.hfLiteralRoot = false;
  if (engine.canonical) engine.canonical.furnitureWatch = '';
  // (a header job forks this root's checkpoint 0: what it made from another
  // root is not published, header-scheduler.js)
  engine.rootBoots = (engine.rootBoots ?? 0) + 1;
  // How much memory is free as this root starts: its checkpoints and the
  // shipping chain are given that for as long as it stands
  // (checkpoint-selection.js memoryCheckpointCeiling). Asked once the root
  // this one replaces has ended (what that tree held is free for this one),
  // while this one is started: it holds nothing yet, and does not wait to
  // be started for the answer. Where the system gives none, the least, until
  // a compile has ended (EngineV3#raiseMemoryFree).
  // A root started again while its document stays open keeps what the one
  // before had when that is more: the document's shipping chain and its
  // compiles still stand then, and with those counted as taken a change of
  // the preamble left the same document less, or its chain not allowed and
  // never stopped. Another document starts from what is free
  // (EngineV3#setDocumentContext).
  const boots = engine.rootBoots;
  const reading = ended(replaced)
    .then(() => readAvailableMemoryWithin(2000, engine.memoryRead ?? undefined))
    .then((free) => {
      if (engine.closed || engine.rootBoots !== boots) return; // (another root: it asks for itself)
      const held = engine.memoryFree;
      engine.memoryFree = free == null ? held : held == null ? free : Math.max(held, free);
    });
  // (the revisions after this one are typeset from this root: a canonical
  // paper of an earlier one is not of it, canonical-arrival.js readEarlierPaper)
  engine.hfPaperAfter = engine.srcRev;
  writeFileSync(path.join(engine.workDir, 'driver.tex'), driverSource(preamble));

  // The aux family is a BYPRODUCT of the previous process tree, not state:
  // everything persistent lives in the orchestrator (labelTable, hrefTable,
  // #computeToc regenerates driver.toc after the first pagination). A tree
  // that died mid-write (SIGKILL, crash, power) leaves truncated/NUL-ridden
  // files behind, and \begin{document} reading them kills the boot ("Text
  // line contains an invalid character") — demoting a perfectly good
  // document to opaque. Boot from a clean slate, always.
  for (const ext of ['aux', 'toc', 'lof', 'lot', 'loa', 'lol', 'idx', 'out', 'nav', 'snm', 'vrb']) {
    rmSync(path.join(engine.workDir, `driver.${ext}`), { force: true });
  }
  // (tocHash is what the tree read from driver.toc: gone with it. Kept, the
  // first pagination of the new tree found the same contents "unchanged",
  // wrote nothing and left every contents list empty: tex64-internal #138)
  engine.tocHash = null;
  // (a chapter of a book: the table the Build printed, until the pages here
  // say otherwise. Empty at first, a table of four pages put every page after
  // it four too early while the chapter opened.)
  if (engine.contentsAtOpen && Object.keys(engine.contentsAtOpen).length) {
    for (const [ext, text] of Object.entries(engine.contentsAtOpen)) writeFileSync(path.join(engine.workDir, `driver.${ext}`), text);
    engine.tocHash = `build-${fnv1a(JSON.stringify(engine.contentsAtOpen))}`;
  }
  rmSync(path.join(engine.workDir, 'driver.pdf'), { force: true });
  const ckptReady = awaitReady('ckpt:0', bootTimeout);
  const geoReady = awaitReady('geo', bootTimeout);
  engine.root = spawn(
    'lualatex',
    ['--shell-escape', '-interaction=nonstopmode', 'driver.tex'],
    {
      cwd: engine.workDir,
      // own process group: every checkpoint/render/iso fork inherits it, so
      // closeEngine can SIGKILL the WHOLE resident tree with one group kill
      // — connected peers already self-exit on socket EOF, but forks that
      // never connected (fork raced a kill, a wedged child) used to survive
      // and keep the root's stdout pipe open, pinning the host process alive
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: withProjectInputs(process.env, engine),
    }
  );
  let rootLog = '';
  const appendLog = (d) => {
    rootLog += d;
    if (rootLog.length > 65536) rootLog = rootLog.slice(-32768);
  };
  engine.root.stdout.on('data', appendLog);
  engine.root.stderr.on('data', appendLog); // uncapped before: any chatty preamble grew this string for the root's whole life
  const rootRef = engine.root;
  engine.root.on('exit', () => {
    if (engine.root !== rootRef) return; // a superseded root dying is expected
    engine.rootLog = rootLog;
    // a dead root can never announce ckpt:0 — fail the boot immediately
    // (a broken preamble in nonstopmode still prompts on missing files
    // and emergency-stops on EOF)
    const err = new Error('lualatex exited during preamble: ' + texErrorFrom(rootLog));
    reject('ckpt:0', err);
    reject('geo', err);
    engine.checkpoints.clear();
  });
  engine.rootLogRef = () => rootLog;

  // the real-output root says HELLO on its own socket before checkpoint 0
  // does; give a slow connect a moment so the first splitting rescue of
  // the boot walk already finds it (a missing root only means cold)
  const realRootReady = engine.isoRealFork ? awaitReady('realroot', bootTimeout).catch(() => null) : null;
  // (the answer is there before this root's first checkpoint is counted)
  await Promise.all([
    Promise.all([ckptReady, geoReady]).catch((err) => {
      throw new Error(`preamble build failed — ${texErrorFrom(rootLog) || err.message}`);
    }),
    reading,
  ]);
  if (realRootReady && !engine.realRoot) {
    await Promise.race([realRootReady, new Promise((r) => setTimeout(r, 2000))]);
  }
  // Kept as diagnostic metadata: daemon forks now own private PDF bytes,
  // so preamble-created objects no longer disable resident exact rendering.
  engine.pdfOpenedAtRoot = existsSync(path.join(engine.workDir, 'driver.pdf'));
}
