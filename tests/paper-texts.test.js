import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { dropOlderPapers, keepPaperTexts, paperText } from '../engine/paper-texts.js';

test('a chapter\'s text is kept as the Build read it, and only while that is known', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-texts-'));
  try {
    const at = (name, text, age) => {
      const file = path.join(root, name);
      writeFileSync(file, text);
      const when = Date.now() / 1000 - age;
      utimesSync(file, when, when);
      return file;
    };
    const pdf = at('book.pdf', '%PDF', 60), dir = path.join(root, 'papers', 'abc-1-4');
    const one = at('one.tex', 'as built', 120), two = at('two.tex', 'saved since', 10), none = path.join(root, 'none.tex');
    await keepPaperTexts(path.join(dir, 'texts'), pdf, [one, two, none, one]);
    const text = (file) => paperText(path.join(dir, 'texts'), file);
    assert.deepEqual([await text(one), await text(two), await text(none)], ['as built', null, null]);
    // typed in and saved: what the Build read stays
    at('one.tex', 'typed', 0);
    await keepPaperTexts(path.join(dir, 'texts'), pdf, [one, two]);
    assert.equal(await text(one), 'as built');
    // the next Build has a folder of its own, and leaves other books' alone
    for (const name of ['abc-2-4', 'def-1-9']) mkdirSync(path.join(root, 'papers', name));
    await dropOlderPapers(path.join(root, 'papers', 'abc-2-4'));
    assert.deepEqual(readdirSync(path.join(root, 'papers')).sort(), ['abc-2-4', 'def-1-9']);
    // the file was typed in before that Build was seen: what the Build before it read is the nearest known
    const later = (name, file) => paperText(path.join(root, 'papers', name, 'texts'), file);
    assert.deepEqual([await later('abc-2-4', one), await later('abc-2-4', two)], ['as built', null]);
    // … also behind a second such Build, until one is seen whose own text is known
    mkdirSync(path.join(root, 'papers', 'abc-3-4'));
    await dropOlderPapers(path.join(root, 'papers', 'abc-3-4'));
    assert.equal(await later('abc-3-4', one), 'as built');
    at('one.tex', 'built again', 120);
    await keepPaperTexts(path.join(root, 'papers', 'abc-3-4', 'texts'), pdf, [one]);
    assert.equal(await later('abc-3-4', one), 'built again');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
