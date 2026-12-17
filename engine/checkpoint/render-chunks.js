import { execFile } from '../proc.js';
import { promisify } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { cropSvg } from './util/svg.js';
import { drawPagePicture } from './page-picture.js';
import { farInkOf, readQueries } from './page-art.js';

const execFileP = promisify(execFile);

// `anchor`: { key, galley } names the target that shows the block's own
// lines (its main page) and the galley it was rendered for.
export async function cropRenderTargets({ jobdir, pdf, targets, chunks, forGalley, prefix, anchor = null }) {
  const paddingPath = path.join(jobdir, 'render-padding.txt');
  const padding = existsSync(paddingPath) ? Number(readFileSync(paddingPath, 'utf8')) : 0;
  if (!Number.isFinite(padding) || padding < 0) throw new Error('invalid render padding');
  let editPdf;
  for (const tgt of targets) {
    const svgPath = path.join(jobdir, `${prefix}-${tgt.page}.svg`);
    const raw = await drawPagePicture(tgt.page, pdf, svgPath, (args) => execFileP('pdftocairo', args, { timeout: 30_000 }));
    const width = tgt.w + 2 * padding;
    // The block's galley (page 1): ink far outside its tight page, or a
    // position on the page read by its pictures (in this RENDER, or in the
    // JOB whose nodes a CAPTURE shipped: the galley's `posq`), is art drawn
    // against `current page`, which here is that tight page (page-art.js)
    const queried = tgt.page === 1 ? readQueries(jobdir) : [];
    if (tgt.page === 1 && !queried.length && anchor?.galley?.posq) queried.push('(job)');
    const farInk = tgt.page === 1 ? farInkOf(raw, width, tgt.h, queried) : null;
    const svg = cropSvg(raw, width, tgt.h);
    const prev = chunks.get(tgt.key);
    chunks.set(tgt.key, {
      svg,
      wBp: width,
      logicalWBp: tgt.w,
      xBp: -padding,
      hBp: tgt.h,
      v: (prev?.v ?? 0) + 1,
      forGalley,
      editPdf: editPdf ??= readFileSync(pdf),
      editPage: tgt.page,
      ...(farInk ? { farInk } : {}),
    });
  }
}
