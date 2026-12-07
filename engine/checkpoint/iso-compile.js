import { importPathTeX } from './subfile.js';
import { copyFileSync, mkdirSync, writeFileSync, existsSync, rmSync } from '../fs.js';
import path from 'node:path';
import { prepareIsoCompileJob } from './iso-context.js';
import { readIsoCompileResult } from './iso-result.js';
import { runColdIsoCompile, runForkIsoCompile } from './iso-runner.js';

export async function isoCompile(
  engine,
  { block, idx, why, forceCold, rescueCacheKey, needsRescue, awaitRender, isoCompileCold, noCold = false }
) {
  // doomed-compile memo: the rescue key carries every input the compile
  // depends on, so a failure repeats deterministically — rethrow instead
  // of paying the full preamble load per chain pass over a broken block
  const negKey = rescueCacheKey(block, idx);
  const neg = engine.isoFailCache.get(negKey);
  if (neg) throw new Error(neg);
  const text = engine.store.get(engine.file);
  const { ck0, runner, labelSnap, jobdir, pdf, statePath, splitMode, pageTop, strut, entryOff, rooms, isoTex } =
    prepareIsoCompileJob({
      block,
      idx,
      forceCold,
      checkpoints: engine.checkpoints,
      realRoot: engine.realRoot,
      isoForkBroken: engine.isoForkBroken,
      blocks: engine.blocks,
      counters: engine.counters,
      text,
      workDir: engine.workDir,
      labelTable: engine.labelTable,
      hrefTable: engine.hrefTable,
      geometry: engine.geometry,
      needsRescue,
      breakableRe: () => engine._breakableRe,
      packageBreakableRe: () => engine._packageBreakableRe,
      defsPrelude: (engine.defsPatch?.touches(block.text) ? engine.defsPatch.prelude : '') +
        (block.importDir ? importPathTeX(block.importDir) : ''),
    });
  // a preview (noCold) never pays a cold compile: no fork runner now, none
  if (noCold && !ck0) return null;
  engine.isoModeOf?.set(block.id, runner);
  mkdirSync(jobdir, { recursive: true });
  rmSync(pdf, { force: true });
  rmSync(statePath, { force: true });
  writeFileSync(path.join(jobdir, 'iso.tex'), isoTex);
  // \printindex reads \jobname.ind beside the job: the index canonical made
  // (engine-v3.js #syncResidentIndex), under both names an isolated run has.
  // … and a contents list reads \jobname.toc (lof, lot) the same way.
  if (/\\(?:tableofcontents|listoffigures|listoftables)\b/.test(block.text)) {
    for (const ext of ['toc', 'lof', 'lot']) {
      const list = path.join(engine.workDir, `driver.${ext}`);
      for (const name of [`iso.${ext}`, `driver.${ext}`]) {
        try {
          if (existsSync(list)) copyFileSync(list, path.join(jobdir, name));
          else rmSync(path.join(jobdir, name), { force: true });
        } catch { /* printed without it, as on a first run */ }
      }
    }
  }
  if (/\\printindex\b/.test(block.text)) {
    const index = path.join(engine.workDir, 'driver.ind');
    for (const name of ['iso.ind', 'driver.ind']) {
      try {
        if (existsSync(index)) copyFileSync(index, path.join(jobdir, name));
        else rmSync(path.join(jobdir, name), { force: true });
      } catch { /* the block prints without an index, as on a first run */ }
    }
  }
  if (ck0) {
    const forked = await runForkIsoCompile(engine, {
      ck0,
      block,
      jobdir,
      pdf,
      isoTex,
      awaitRender,
    });
    if (!forked) {
      rmSync(jobdir, { recursive: true, force: true }); // the retry (if any) makes its own
      return isoCompileCold();
    }
  } else {
    await runColdIsoCompile(engine, jobdir);
  }
  if (ck0 && (!existsSync(pdf) || !existsSync(statePath))) {
    // the FORK died without producing the artifacts. Some environments
    // (tcolorbox-class) are incompatible with the fork's inherited
    // dormant state in ways a cold compile is not — remember that for
    // this block and retry cold, whose verdict is final.
    engine.isoForkBroken.add(block.id);
    engine.diagnostics?.push(`${runner} rescue of ${block.id} left no artifacts — retrying cold`);
    rmSync(jobdir, { recursive: true, force: true }); // the retry (if any) makes its own
    return isoCompileCold();
  }
  if (!existsSync(pdf) || !existsSync(statePath)) {
    const msg = `isolated rescue failed for ${block.id} (${why})`;
    if (engine.isoFailCache.size > 200) engine.isoFailCache.clear();
    engine.isoFailCache.set(negKey, msg);
    // readIsoCompileResult cleans the job dir on the paths it owns — this
    // throw path used to leak the dir (tex + partial artifacts) per failure
    if (!process.env.TDOM_ISO_KEEP) rmSync(jobdir, { recursive: true, force: true });
    throw new Error(msg);
  }
  return readIsoCompileResult(engine, {
    block,
    jobdir,
    pdf,
    statePath,
    ck0,
    why,
    negKey,
    splitMode,
    pageTop,
    strut,
    entryOff,
    rooms,
    labelSnap,
    isoCompileCold,
  }).catch((err) => {
    // A fork can leave a PDF with an EOF marker but invalid shared-backend
    // objects. Treat conversion rejection like its missing-artifact case;
    // no chunks have been adopted until readIsoCompileResult returns.
    if (!ck0 || err?.code !== 1 || !String(err?.cmd ?? '').startsWith('pdftocairo ')) throw err;
    engine.isoForkBroken.add(block.id);
    engine.diagnostics?.push(`${runner} rescue of ${block.id} produced an unreadable PDF — retrying cold`);
    if (!process.env.TDOM_ISO_KEEP) rmSync(jobdir, { recursive: true, force: true });
    return isoCompileCold();
  });
}
