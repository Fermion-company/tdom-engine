// Which chapter of a long book a file belongs to, and the text before it
// (engine/chapter-files.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChapterFiles } from '../engine/chapter-files.js';

test('a file belongs to the chapter that reads it, behind all the chapter has before it', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-files-'));
  const at = (name) => path.join(root, name), write = (name, text) => writeFileSync(at(name), text);
  try {
    mkdirSync(at('ch/fig'), { recursive: true });
    write('ch/one.tex', 'One. % \\input{ch/no}\n\\input{ch/a}\nAfter a.\n{\\input{\\subfix{fig/p.tikz}}}\nEnd \\verb|\\input|.\n');
    write('ch/a.tex', 'A.\n\\input{ch/b.tex}\nA ends. \\input{ch/one}\n');
    write('ch/b.tex', 'B.\n');
    write('ch/no.tex', 'No.\n');
    write('ch/fig/p.tikz', 'P.\n');
    write('ch/two.tex', '\\subfile{gone}\\input{\\name}Two.\n');
    const files = new ChapterFiles({ docDir: root, chapters: [at('ch/one.tex'), at('ch/two.tex')] });
    assert.deepEqual(files.all().map((file) => path.relative(root, file)),
      ['ch/one.tex', 'ch/two.tex', 'ch/a.tex', 'ch/b.tex', 'ch/fig/p.tikz']);
    assert.equal(files.chapterOf(at('ch/b.tex')), at('ch/one.tex'));
    assert.equal(files.chapterOf(at('ch/two.tex')), at('ch/two.tex'));
    assert.equal(files.chapterOf(at('ch/no.tex')), null, 'read in a comment');
    assert.equal(files.above(at('ch/b.tex'), 'B'), 'One. \nA.\nB');
    assert.equal(files.above(at('ch/one.tex'), 'One.\n\\input{ch/b}\nX'), 'One.\nB.\n\nX');
    write('ch/two.tex', 'Two.\n\\input{ch/no}\n');
    assert.equal(files.chapterOf(at('ch/no.tex')), at('ch/two.tex'), 'read from now on');
    assert.equal(new ChapterFiles({ docDir: root, chapters: [at('gone.tex')] }).chapterOf(at('ch/b.tex')), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
