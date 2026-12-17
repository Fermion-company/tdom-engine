import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRehearsalTimes, writeRehearsalTimes } from '../engine/checkpoint/rehearsal-times.js';

test('a rehearsal\'s times are kept with the project, per root file, and read back', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdom-rehearsal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const talk = path.join(dir, 'talk.tex');
  const other = path.join(dir, 'sub', 'other.tex');
  const file = path.join(dir, '.tex64', 'rehearsal.json');
  assert.equal(readRehearsalTimes(dir, talk).size, 0);
  writeRehearsalTimes(dir, talk, new Map([['\\begin{frame}{A}#1', 4057.4], ['\\begin{frame}{B}#1', 2063]]));
  writeRehearsalTimes(dir, other, new Map([['\\begin{frame}{A}#1', 9000]]));
  assert.deepEqual([...readRehearsalTimes(dir, talk)], [['\\begin{frame}{A}#1', 4057], ['\\begin{frame}{B}#1', 2063]]);
  assert.deepEqual([...readRehearsalTimes(dir, other)], [['\\begin{frame}{A}#1', 9000]]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).files), ['talk.tex', 'sub/other.tex']);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['rehearsal.json']);
  // cleared: the entry goes, and the file with the last one
  writeRehearsalTimes(dir, talk, new Map());
  assert.equal(readRehearsalTimes(dir, talk).size, 0);
  assert.equal(readRehearsalTimes(dir, other).size, 1);
  writeRehearsalTimes(dir, other, new Map());
  assert.equal(fs.existsSync(file), false);
});

test('a file of another shape reads as no times and is replaced by the next write', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdom-rehearsal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const talk = path.join(dir, 'talk.tex');
  fs.mkdirSync(path.join(dir, '.tex64'));
  fs.writeFileSync(path.join(dir, '.tex64', 'rehearsal.json'), '{ not json');
  assert.equal(readRehearsalTimes(dir, talk).size, 0);
  writeRehearsalTimes(dir, talk, new Map([['k#1', 1000]]));
  assert.deepEqual([...readRehearsalTimes(dir, talk)], [['k#1', 1000]]);
});
