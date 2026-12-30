// What the reader waits for runs above the default work of the machine, and
// only while it is waited for (docs/03 §3.2). macOS: elsewhere the engine
// gives no priority. Boots a real lualatex; skipped without one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const names = ['TDOM_TRACE_JOB', 'TDOM_ISO_REAL_FORK', 'TDOM_SHIP', 'TDOM_MAX_CHECKPOINTS'];
const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
// (the trace is what tells a job's priority; it is read when the modules load)
Object.assign(process.env, { TDOM_TRACE_JOB: '1', TDOM_ISO_REAL_FORK: '1', TDOM_SHIP: '0', TDOM_MAX_CHECKPOINTS: '8' });
const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
const { drain } = await import('../tools/harness.mjs');

const available = await run('lualatex', ['--version'], { timeout: 15_000 }).then(() => true, () => false);
const skip = process.platform !== 'darwin' ? 'only macOS has a priority to give' : !available && 'lualatex not installed';

const text = String.raw`\documentclass{article}
\usepackage[textheight=180pt]{geometry}\usepackage{multicol}
\begin{document}
The first paragraph of a short document, long enough to make a line or two of ordinary text.

The second paragraph is the one that is typed in, and it also has a line or two of ordinary text.

\begin{multicols}{2}
${('A paragraph in two narrow columns, set by itself where the page builder has to run. '.repeat(4) + '\n\n').repeat(4)}
\end{multicols}

The last paragraph closes the document.
\end{document}`;

test('a job and a compile the reader waits for are raised, the others and every resting process are not', { skip }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tdom-reader-priority-'));
  const engine = new CheckpointEngine({ workDir: dir });
  const jobs = [], compiles = [];
  const error = console.error, message = engine._onMessage.bind(engine);
  console.error = (...args) => {
    if (args[0] === '[job-gc]') jobs.push(JSON.parse(args[2]));
    else error(...args);
  };
  engine._onMessage = (peer, report) => {
    if (report.kind === 'DONE' && String(report.id).startsWith('iso@')) compiles.push(report.priority);
    return message(peer, report);
  };
  try {
    await engine.open(text);
    await drain(engine);
    // where a thread of these processes rests, and where one that is waited for stands
    const { stdout } = await run('lualatex', ['--luaonly',
      fileURLToPath(new URL('fixtures/forkshim-interactive.lua', import.meta.url)), path.join(dir, 'tdomfork.so')], { cwd: dir, timeout: 15_000 });
    const [rest, waited] = stdout.trim().split(/\s+/).map(Number);
    // (a task the system holds down keeps every thread at its ceiling: tests/forkshim.test.js)
    if (rest !== 31 - os.getPriority()) { t.skip(`the test process is held at priority ${rest}`); return; }
    assert.equal(waited, rest + 6);
    assert.ok(jobs.length > 0 && jobs.every((job) => job.priority === (job.interactive ? waited : rest)), JSON.stringify(jobs.map((job) => [job.interactive, job.priority])));
    assert.ok(compiles.length > 0 && compiles.every((priority) => priority === rest), `the opening's own compiles: ${compiles}`);

    const opened = jobs.length;
    const at = engine.getSource().indexOf('is the one');
    await engine.edit(at, at, 'x');
    const typed = jobs.slice(opened).filter((job) => job.interactive);
    assert.ok(typed.length > 0 && typed.every((job) => job.priority === waited), JSON.stringify(jobs.slice(opened).map((job) => [job.interactive, job.priority])));
    await drain(engine);

    compiles.length = 0;
    const apart = await engine.setApart(1, 'A few words set by themselves.', 20_000);
    assert.ok(apart, 'the paragraph was set apart');
    assert.deepEqual(compiles, [waited], 'what was just typed is waited for');

    // Nothing rests above the others: a checkpoint is a job that has ended.
    const pids = [engine.root?.pid, engine.realRoot?.pid, ...[...engine.checkpoints.values()].map((peer) => peer.pid)].filter(Boolean);
    const { stdout: listed } = await run('ps', ['-o', 'pri=', '-p', pids.join(',')]);
    const resting = listed.trim().split(/\s+/).map(Number);
    assert.ok(resting.length > 1 && resting.every((priority) => priority <= rest), `resting processes: ${resting}`);
  } finally {
    console.error = error;
    await engine.close();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
