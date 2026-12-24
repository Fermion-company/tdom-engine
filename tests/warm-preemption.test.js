// The preparation of a place (warmEditOffset) stops the background work that
// holds the chain. The work is stopped, not failed: it goes on afterwards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { texReady } from './helpers/paper-compare.js';

const opts = { skip: texReady ? false : 'lualatex not available', timeout: 240_000 };
const SLOW = String.raw`\count255=0 \loop\advance\count255 by 1 \ifnum\count255<2000000 \repeat`;
const TEXT = `\\documentclass{article}\n\\usepackage{multicol}\n\\begin{document}\nStart.\n\n\\begin{multicols}{2}\nCOLUMNS text in two columns.\n\\end{multicols}\n\n${
  Array.from({ length: 24 }, (_, i) => `Paragraph${i} ${SLOW}.`).join('\n\n')}\n\nThe last equation: \\begin{equation}z=1\\end{equation}\n\\end{document}\n`;

// Runs `interrupt` while the result of the columns, one equation longer now,
// is being carried through the document: every block after them starts from a
// moved counter.
async function interrupted(interrupt) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-warm-preempt-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  try {
    await e.open(TEXT);
    await drain(e);
    const at = e.blocks.findIndex((block) => block.text.includes('COLUMNS'));
    const id = e.blocks[at].id;
    const end = e.getSource().indexOf('\n\\end{multicols}');
    await e.edit(end, end, '\n\\begin{equation}y=1\\end{equation}');
    const walking = () => e.bgActive && !e.warming && !e.coldWalking && e.currentJob?.ckptIdx > at + 4 ? e.currentJob.ckptIdx - 1 : 0;
    let stoppedAt = 0;
    for (let i = 0; i < 20_000 && !(stoppedAt = walking()); i++) await sleep(2);
    assert.ok(stoppedAt && stoppedAt < e.blocks.length - 8, `the walk of the adoption is under way (${stoppedAt})`);
    await interrupt(e, at, stoppedAt);
    await drain(e);
    assert.deepEqual(e.diagnostics.filter((line) => /in-chain typeset failed/.test(line)), [], 'no stopped job is a failure of the text');
    assert.equal(e.poisoned.size, 0);
    const log = e.rescueLog.filter((entry) => entry.id === id).map((entry) => entry.outcome);
    assert.ok(log.includes('aborted') && log.at(-1) === 'done', `the adoption was taken up again (${log.join(', ')})`);
    const numbers = e.blocks.slice(at).map((block) => block.galley.state.equation);
    assert.deepEqual(numbers, numbers.map((_, i) => (i < numbers.length - 1 ? 1 : 2)), 'every block counts the new equation');
  } finally {
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('a warm stops the adoption of an isolated result, which goes on after it', opts, () =>
  interrupted(async (e, at, stoppedAt) => {
    const galleys = e.blocks.map((block) => block.galley);
    const warm = await e.warmEditOffset(e.blocks[at + 1].start);
    assert.equal(warm.status, 'ready');
    const wentOn = e.blocks.slice(stoppedAt + 2).filter((block, i) => block.galley !== galleys[stoppedAt + 2 + i]).length;
    assert.equal(wentOn, 0, 'the warm waited for no block behind the one that was stopped');
    assert.equal(e.warmsWaiting, 0);
  }));

test('a keystroke that stops an adoption leaves no block on the old numbers', opts, () =>
  interrupted(async (e) => {
    const start = e.getSource().indexOf('Start.');
    await e.edit(start, start, 'K');
  }));
