// The steps of a beamer frame as one slide (web/slide-steps.js): the plan only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../web/slide-steps.js', import.meta.url), 'utf8'), context);
const { plan } = context.TdomSlideSteps;
const MAP = { pages: 5, frames: [{ index: 1, from: 1, to: 1, steps: 1 }, { index: 2, from: 2, to: 4, steps: 3 }, { index: 3, from: 5, to: 5, steps: 1 }] };
const row = (steps, page) => ({ ...steps.get(page) });

test('a frame shows its last step and keeps the others, in order, after it', () => {
  const steps = plan(MAP, 5, new Map());
  assert.deepEqual(row(steps, 4), { frame: 2, step: 3, steps: 3, shown: true, order: 4 });
  assert.deepEqual([2, 3].map((page) => [steps.get(page).shown, steps.get(page).order]), [[false, 5], [false, 5]]);
  assert.ok(steps.get(1).order < steps.get(4).order && steps.get(3).order < steps.get(5).order);
});

test('the step picked for a frame is the one shown; a pick the frame does not have is not', () => {
  assert.equal(plan(MAP, 5, new Map([[2, 1]])).get(2).shown, true);
  assert.equal(plan(MAP, 5, new Map([[2, 1]])).get(4).shown, false);
  assert.equal(plan(MAP, 5, new Map([[2, 7]])).get(4).shown, true);
});

test('a map of a paper with another number of pages groups nothing', () => {
  assert.equal(plan(MAP, 6, new Map()), null);
  assert.equal(plan(null, 5, new Map()), null);
  assert.equal(plan({ pages: 5, frames: [MAP.frames[1]] }, 5, new Map()), null);
});
