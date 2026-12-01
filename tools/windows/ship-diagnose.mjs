// One-off: why does the shipping baseline of tests/shipping.test.js's paced
// document not become ready on Windows?
import { CheckpointEngine } from '../../engine/checkpoint/engine-v3.js';
import { readdirSync, statSync, existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.TDOM_SHIP = '1';
const docDir = process.argv[3] ? path.resolve(process.argv[3]) : fileURLToPath(new URL('../../samples', import.meta.url));
const work = path.resolve(process.argv[2]);
rmSync(work, { recursive: true, force: true });
const DOC = ['\\documentclass{article}', '\\begin{document}',
  ...Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1} carries ordinary prose that the resident layer paints on its own, ` +
    'so a keystroke here needs the replay only to upgrade the page to exact pixels. It is long enough to wrap over several lines of the text block.\n'),
  '\\end{document}', ''].join('\n');
const SOURCE = process.argv[4] ? readFileSync(process.argv[4], 'utf8') : DOC;
const eng = new CheckpointEngine({ workDir: work, docDir });
console.log('docDir', docDir, 'workDir', work);
await eng.open(SOURCE);
const t0 = Date.now();
let last = '';
while (Date.now() - t0 < 90_000) {
  const line = JSON.stringify({ retry: eng.shipRetry?.state, booting: !!eng.shipBooting, canonPages: eng.canonicalPageCount, pages: eng.pages.length,
    info: eng.shipping?.info?.() && (({ gen, pages, done, error, baselineReady, rejectReason, checkpointCount }) => ({ gen, pages, done, error, baselineReady, rejectReason, checkpointCount }))(eng.shipping.info()) });
  if (line !== last) { console.log(`${Date.now() - t0} ms ${line}`); last = line; }
  if (eng.shipRetry?.state === 'ready' && !eng.shipBooting && eng.canonicalPageCount === eng.pages.length) break;
  if (eng.shipping?.done && !eng.shipBooting && Date.now() - t0 > 20_000) break;
  await new Promise((r) => setTimeout(r, 100));
}
console.log('shipRetry', JSON.stringify(eng.shipRetry));
console.log('canonical', JSON.stringify(eng.canonical.info()));
console.log('diagnostics', JSON.stringify(eng.diagnostics?.slice(-20)));
console.log('root log tail:\n' + String(eng.shipping?.rootLog?.() ?? '').slice(-1500));
const walk = (dir, rel = '') => {
  for (const e of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
    if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}${e.name}/`);
    else console.log(`  ${rel}${e.name} ${statSync(path.join(dir, e.name)).size}`);
  }
};
walk(path.join(work, 'ship'));
const log = path.join(work, 'ship', 'driver-ship.log');
if (existsSync(log)) console.log('driver-ship.log tail:\n' + readFileSync(log, 'latin1').slice(-2500));
await eng.close();
process.exit(0);
