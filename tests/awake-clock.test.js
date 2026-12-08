// The awake clock (engine/checkpoint/awake-clock.js) and the canonical compile
// cost taken on it: a stretch the process was suspended for is not counted.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAwakeClock } from '../engine/checkpoint/awake-clock.js';

const ENGINE = fileURLToPath(new URL('../engine/checkpoint/', import.meta.url));
const posix = process.platform === 'win32' ? { skip: 'needs SIGSTOP' } : {};
const lualatex = await promisify(execFile)('lualatex', ['--version'], { timeout: 15_000 }).then(
  () => true,
  () => false
);

// A clock on a hand-moved wall time whose beat the test fires itself.
function handClock() {
  const wall = { t: 10_000 };
  let beat = null;
  const clock = createAwakeClock({
    now: () => wall.t,
    every: (fn) => {
      beat = fn;
      return null;
    },
  });
  // Runs for `ms`, the beat arriving on time.
  const run = (ms) => {
    for (let left = ms; left > 0; left -= 1000) {
      wall.t += Math.min(1000, left);
      if (left >= 1000) beat();
    }
  };
  return { wall, clock, beat: () => beat(), run };
}

test('a stretch the process was suspended for is left out', () => {
  const { wall, clock, beat, run } = handClock();
  const start = clock.now();
  run(3000);
  assert.equal(clock.now() - start, 3000);
  // Suspended for 75 s: the next beat arrives that late.
  wall.t += 1000 + 75_000;
  beat();
  assert.equal(clock.now() - start, 4000);
  run(2000);
  assert.equal(clock.now() - start, 6000);
});

test('a read that runs before the late beat leaves the stretch out, and it is counted once', () => {
  const { wall, clock, beat, run } = handClock();
  const start = clock.now();
  run(2000);
  wall.t += 400 + 3_600_000; // 0.4 s into the beat, then an hour asleep
  const beforeBeat = clock.now() - start;
  assert.ok(beforeBeat >= 2400 && beforeBeat <= 3000, `got ${beforeBeat}`);
  beat();
  const afterBeat = clock.now() - start;
  assert.ok(afterBeat >= beforeBeat && afterBeat <= 3000, `got ${afterBeat} after ${beforeBeat}`);
  run(1000);
  assert.equal(clock.now() - start, afterBeat + 1000);
});

test('a beat held up by load is running time', () => {
  const { wall, clock, beat } = handClock();
  const start = clock.now();
  wall.t += 1000 + 4000; // four seconds late
  beat();
  assert.equal(clock.now() - start, 5000);
});

async function stopFor(child, ms) {
  process.kill(-child.pid, 'SIGSTOP');
  await new Promise((resolve) => setTimeout(resolve, ms));
  process.kill(-child.pid, 'SIGCONT');
}

async function linesOf(child, onLine) {
  let buffered = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    for (let at; (at = buffered.indexOf('\n')) >= 0; buffered = buffered.slice(at + 1)) onLine(buffered.slice(0, at));
  });
  const [code] = await once(child, 'exit');
  return code;
}

test('a stopped process does not count the stop', { ...posix, timeout: 30_000 }, async () => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createAwakeClock } from ${JSON.stringify(path.join(ENGINE, 'awake-clock.js'))};
    const clock = createAwakeClock({ beatMs: 50, gapMs: 300 });
    const awake0 = clock.now(), wall0 = performance.now();
    console.log('running');
    setTimeout(() => {
      console.log(JSON.stringify({ awake: clock.now() - awake0, wall: performance.now() - wall0 }));
    }, 600);
  `], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let result = null;
  const done = linesOf(child, (line) => {
    if (line === 'running') stopFor(child, 2000);
    else result = JSON.parse(line);
  });
  assert.equal(await done, 0);
  assert.ok(result.wall >= 2000, `the stop is in the wall time (${result.wall} ms)`);
  assert.ok(result.awake <= result.wall - 1500, `and not in the awake time (${result.awake} of ${result.wall} ms)`);
});

// The process is stopped for longer than the compile takes, as a laptop closed
// in the middle of one. Counted in, the stop was a cost the next compile's
// cooldown waited out twice over.
test('a canonical compile the process was suspended in costs what it ran for', {
  ...posix,
  ...(lualatex ? {} : { skip: 'lualatex not installed' }),
  timeout: 90_000,
}, async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tdom-awake-cost-'));
  const stopMs = 8000;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { CanonicalRenderer } from ${JSON.stringify(path.join(ENGINE, 'canonical.js'))};
    const renderer = new CanonicalRenderer({ workDir: ${JSON.stringify(workDir)}, debounceMs: 0 });
    const source = [
      '\\\\documentclass{article}',
      '\\\\directlua{local until_time=os.clock()+1.5; while os.clock()<until_time do end}',
      '\\\\begin{document}',
      'Suspended in the middle.',
      '\\\\end{document}',
      '',
    ].join('\\n');
    const wall0 = performance.now();
    console.log('compiling');
    const generation = await renderer.ensure(source, 1);
    console.log(JSON.stringify({ ms: generation.ms, wall: performance.now() - wall0 }));
    await renderer.dispose();
    process.exit(0);
  `], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let result = null;
  try {
    const done = linesOf(child, (line) => {
      if (line === 'compiling') setTimeout(() => stopFor(child, stopMs), 300);
      else if (line.startsWith('{')) result = JSON.parse(line);
    });
    assert.equal(await done, 0);
    assert.ok(result.wall >= stopMs, `the compile spanned the stop (${result.wall} ms)`);
    assert.ok(result.ms > 0 && result.ms <= result.wall - (stopMs - 1500),
      `its cost leaves the stop out (${result.ms} of ${result.wall} ms)`);
  } finally {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
    rmSync(workDir, { recursive: true, force: true });
  }
});
