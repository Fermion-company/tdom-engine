// What was typed while a document reopened onto its last Build does not wait
// out the idle window and cost cooldown of a compile that never ran here
// (tex64-internal #152). No TeX process is started by this file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CanonicalRenderer } from '../engine/checkpoint/canonical.js';

function reopened(t, options = {}) {
  t.mock.method(CanonicalRenderer.prototype, 'prepareSyncTeXHelper', async () => false);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tdom-opening-catchup-'));
  const c = new CanonicalRenderer({ workDir, ...options });
  t.after(() => {
    c.dispose();
    rmSync(workDir, { recursive: true, force: true });
  });
  // commitBuildGeneration: the Build's duration becomes the last cost, and
  // the adoption its end time.
  c.last = { id: 7, rev: 1, ms: 11_727, inputEpoch: c.inputEpoch, importedBuildProfile: { runner: 'latexmk' } };
  c.lastEndAt = Date.now();
  return c;
}

test('an edit typed after the open keeps the ordinary idle window and cooldown', (t) => {
  const c = reopened(t);
  t.mock.timers.setTime(100_160);
  c.schedule('typed after the open', 2);
  assert.equal(c.openingCatchup, null);
  assert.equal(c.delayFor(), 2 * 11_727 - 160, 'the cost cooldown of the adopted Build');
});

test('what was held for the open starts within the allowance of its first reservation, once', (t) => {
  const c = reopened(t);
  assert.equal(c.grantOpeningCatchup(7), true);
  assert.equal(c.pendingJob, null, 'the grant reserves nothing by itself');
  assert.equal(c.timer, null);
  t.mock.timers.setTime(100_160);
  c.schedule('held edit', 2);
  assert.equal(c.delayFor(), 5000);
  assert.equal(c.timerDueAt, 105_160);

  // Later edits join the same pending job; the allowance is not restarted.
  t.mock.timers.setTime(103_000);
  c.schedule('held edit and one more', 3);
  assert.equal(c.delayFor(), 2160);
  assert.equal(c.timerDueAt, 105_160);
  t.mock.timers.setTime(106_000);
  assert.equal(c.delayFor(), 0, 'never negative, never later than the ordinary schedule');
});

test('the allowance never delays a start the ordinary schedule would make sooner', (t) => {
  const c = reopened(t, { idleMs: 1000, maxStaleMs: 2000 });
  c.last.ms = 100;
  c.lastEndAt = 90_000;
  c.grantOpeningCatchup(7);
  c.schedule('held edit', 2);
  assert.equal(c.delayFor(), 1000);
});

test('the allowance is tied to the adopted Build generation and to its inputs', (t) => {
  const c = reopened(t);
  assert.equal(c.grantOpeningCatchup(6), false, 'another generation');
  c.last.importedBuildProfile = null;
  assert.equal(c.grantOpeningCatchup(7), false, 'a generation this process compiled');
  c.last.importedBuildProfile = { runner: 'latexmk' };

  assert.equal(c.grantOpeningCatchup(7), true);
  c.inputEpoch += 1; // a project input changed: the Build is no longer the paper of these inputs
  c.schedule('held edit', 2);
  assert.equal(c.openingCatchup, null);
  assert.equal(c.delayFor(), 2 * 11_727);
});

test('a viewer that asks for the paper of what was held does not wait longer than one that does not', (t) => {
  const c = reopened(t);
  c.grantOpeningCatchup(7);
  c.schedule('held edit', 2);
  assert.equal(c.delayFor(), 5000);
  assert.equal(c.requestDisplay(2, 0, { demandId: 'viewer', residentImpossible: false }).accepted, true);
  assert.equal(c.delayFor(), 5000);
  assert.equal(c.timerDueAt, 105_000);
  c.openingCatchup = null;
  assert.equal(c.delayFor(), 11_727 * c.displayCooldownFactor, 'without the allowance: the display cooldown');
});

test('a fallback and an opaque document keep their own cadence', (t) => {
  const c = reopened(t);
  c.grantOpeningCatchup(7);
  c.schedule('held edit', 2, { fallbackReason: 'closure-deferred:test' });
  assert.equal(c.delayFor(), 11_727 * c.displayCooldownFactor, 'the display cooldown is not this allowance');
});

test('edits that cancel out leave nothing to catch up', (t) => {
  const c = reopened(t);
  c.last.srcHash = c.compilationIdentity('the Build source').srcHash;
  c.grantOpeningCatchup(7);
  c.schedule('held edit', 2);
  assert.equal(c.openingCatchup.since, 100_000);
  // The Build's own text again: the generation is rebound, nothing compiles.
  c.schedule('the Build source', 3);
  assert.equal(c.pendingJob, null);
  assert.equal(c.timer, null);
  assert.equal(c.openingCatchup, null);
  t.mock.timers.setTime(100_500);
  c.schedule('typed after that', 4);
  assert.equal(c.delayFor(), 2 * 11_727 - 500, 'a later edit has the ordinary schedule');
});

test('a newer generation ends the allowance', (t) => {
  const c = reopened(t);
  c.grantOpeningCatchup(7);
  c.schedule('held edit', 2);
  c.last = { ...c.last, id: 8, importedBuildProfile: null };
  c.schedule('another edit', 3);
  assert.equal(c.openingCatchup, null);
  assert.equal(c.delayFor(), 2 * 11_727);
});

test('the allowance is spent when the job leaves the queue and is not granted again for that Build', (t) => {
  const c = reopened(t);
  c.grantOpeningCatchup(7);
  c.schedule('held edit', 2);
  // Stand in for a compile: by the time the job is due its source is the
  // current generation's (an export compiled it), so no TeX process starts.
  c.last.srcHash = c.compilationIdentity('held edit').srcHash;
  t.mock.timers.tick(5000);
  assert.equal(c.pendingJob, null, 'the job was taken at the allowance, not at the cooldown');
  assert.equal(c.running, null);
  assert.equal(c.openingCatchup, null);
  assert.equal(c.grantOpeningCatchup(7), false, 'once per adopted generation');
  t.mock.timers.setTime(106_000);
  c.schedule('typed later', 3);
  assert.equal(c.delayFor(), c.maxStaleMs, 'the ordinary schedule again');
});

test('a reset and a disposal drop the allowance', (t) => {
  const c = reopened(t);
  c.grantOpeningCatchup(7);
  c.dispose();
  assert.equal(c.openingCatchup, null);
  assert.equal(c.grantOpeningCatchup(7), false);
});
