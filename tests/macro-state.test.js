// tex64-internal #151: what a block does outside the exit state vector (a
// macro it defines globally) and the blocks after it.
//
// A block removed in one edit: the paragraph after it is typeset again in
// the state before the removed block, whichever boundaries are resident, and
// the checkpoint that held the removed block's state is told to die (it was
// the one kept, and the one before the block stayed alive unheld: two
// lualatex processes more with every block added and deleted again).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalLines, markerHits } from './helpers/paper-compare.js';

const opts = { skip: !texReady && 'lualatex not installed' };

const form = String.raw`\documentclass{article}
\newcommand{\attachment}{None}
\newcommand{\includeplot}{\gdef\attachment{Hourly plot}}
\begin{document}
\section*{Field inspection}
Specify the attachment for the archive copy.

\begin{center}
Station record 17
\includeplot
\end{center}

Requested attachment: \attachment.

Forward this form to the survey office.

The office retains the signed original.

Second copy, attachment: \attachment.
\end{document}
`;
const plotBlock = '\\begin{center}\nStation record 17\n\\includeplot\n\\end{center}\n\n';

async function session(t, source) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-macro-state-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  engine.canonical.schedule = () => {};
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  const main = path.join(root, 'main.tex');
  writeFileSync(main, source);
  await engine.open(source, main);
  await drain(engine, 120_000);
  const count = (marker) => markerHits(provisionalLines(engine), marker).length;
  const replace = async (from, to) => {
    const at = engine.getSource().indexOf(from);
    assert.ok(at >= 0, `missing ${JSON.stringify(from)}`);
    await engine.edit(at, at + from.length, to);
  };
  /** The resident boundaries other than `keep`, retired as an idle pass does. */
  const retire = (keep) => {
    for (const [index, peer] of [...engine.checkpoints]) {
      if (keep.includes(index)) continue;
      engine.checkpoints.delete(index);
      peer.send('DIE\n');
    }
  };
  const held = () => new Set([...engine.checkpoints.values()].map((peer) => peer.pid).filter(Boolean));
  const alive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  /** The pids of `seen` that are no checkpoint now and still run after `ms`. */
  const leftBehind = async (seen, ms = 5000) => {
    let left = [];
    for (const until = Date.now() + ms; ;) {
      const now = held();
      left = [...seen].filter((pid) => !now.has(pid) && alive(pid));
      if (!left.length || Date.now() > until) return left;
      await sleep(100);
    }
  };
  return { engine, count, replace, retire, held, leftBehind };
}

for (const [name, keep] of [
  ['every boundary resident', null],
  ['only the first boundary and one after the block resident', [0, 3]],
]) {
  test(`a block removed in one edit leaves nothing typeset in its state (${name})`, opts, async (t) => {
    const s = await session(t, form);
    assert.equal(s.count('attachment:Hourlyplot'), 2);
    if (keep) s.retire(keep);
    const before = s.held();
    await s.replace(plotBlock, '');
    // on the edit itself: the paragraph that followed the block
    assert.equal(s.count('Requestedattachment:None'), 1, 'the paragraph after the removed block');
    assert.equal(s.count('Requestedattachment:Hourlyplot'), 0);
    await drain(s.engine, 120_000);
    assert.equal(s.count('Requestedattachment:None'), 1);
    assert.deepEqual(await s.leftBehind(before), [], 'a checkpoint no longer held is gone');
  });
}

test('a block added and deleted again leaves no lualatex behind', opts, async (t) => {
  const s = await session(t, form);
  const seen = new Set(s.held());
  const added = 'An inserted paragraph of the survey office.\n\n';
  for (let round = 0; round < 3; round++) {
    await s.replace('Forward this form', added + 'Forward this form');
    await drain(s.engine, 120_000);
    for (const pid of s.held()) seen.add(pid);
    await s.replace(added, '');
    await drain(s.engine, 120_000);
    for (const pid of s.held()) seen.add(pid);
    assert.deepEqual(await s.leftBehind(seen), [], `round ${round + 1}`);
  }
});
