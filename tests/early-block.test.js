// What is typed in a chapter of a long book before the chapter is laid out
// (docs/10 §10.4v): the one block is set by itself, as the Build's paper has
// it and as it is now, and is shown there only where the first is that ink.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { ChapterFiles } from '../engine/chapter-files.js';
import { aroundText, EarlyBlocks, likelyPage, MovedChapter, sheetPicture, sincePaper, touched } from '../engine/early-block.js';
import { inkUntil, pageWords } from '../engine/early-ink.js';
import { boxesOf } from '../engine/pdf-boxes.js';
import { texReady } from './helpers/paper-compare.js';

const needsTeX = { skip: !texReady && 'lualatex not installed' };

const NOUNS = 'river mountain letter garden window station harbour violin orchard lantern bridge market winter engine paper forest island mirror compass blanket'.split(' ');
const para = (tag, n) => `${tag} begins here. ${Array.from({ length: 45 }, (_, i) => `${NOUNS[(i * 7 + n * 3 + i * i * n) % NOUNS.length]}${i % 9 === 8 ? '.' : ''}`).join(' ')}.`;
const chapter = (name, count) => `\\section{Chapter ${name}}\n\n${Array.from({ length: count }, (_, i) => para(`${name}${i + 1}`, i + name.charCodeAt(0))).join('\n\n')}\n`;
const doc = (body) => `\\documentclass{article}\n\\begin{document}\n${body}\\end{document}\n`;
const again = 'Exactly the same words stand twice in this chapter of the book.';
const two = `${chapter('B', 6)}\n${again}\n\n${chapter('C', 6)}\n${again}\n\n${chapter('D', 3)}`;

let root, pdf, sheets;
// The Build has three chapters; the engine is opened on the second alone.
function build() {
  if (pdf) return;
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'tdom-early-')));
  writeFileSync(path.join(root, 'book.tex'), doc(`${chapter('A', 14)}\\clearpage\n${two}\\clearpage\n${chapter('E', 5)}`));
  execFileSync('lualatex', ['-interaction=batchmode', 'book.tex'], { cwd: root, stdio: 'ignore' });
  pdf = path.join(root, 'book.pdf');
  const pages = pageWords(execFileSync('pdftotext', ['-bbox', pdf, '-'], { encoding: 'utf8' }));
  sheets = { pages, from: pages.findIndex((page) => page.some((w) => w.text === 'B1')) + 1, to: pages.findIndex((page) => page.some((w) => w.text === 'E1')) };
}
test.after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

async function withChapter(run, { text = doc(two), saved = 0 } = {}) {
  build();
  const file = path.join(root, 'main.tex');
  writeFileSync(file, text);
  const at = Date.now() / 1000 + saved;
  utimesSync(file, at, at);
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  engine.canonical.schedule = () => {};
  const early = new EarlyBlocks({ engine, pdf, from: sheets.from, to: sheets.to, work: engine.workDir });
  try {
    await engine.open(text, 'main.tex');
    const type = (after, add) => {
      const i = text.indexOf(after) + after.length;
      return text.slice(0, i) + add + text.slice(i);
    };
    let why = null;
    return await run({ engine, early, file, text, type, why: () => why,
      patch: (now, from = text) => early.patchFor(file, from, now, { why: (r) => { why = r; } }) });
  } finally {
    early.close();
    await engine.close();
  }
}
// a row has the line a word stands in, and not the one above it
const hasLine = (row, at) => {
  const middle = (at.y + at.b) / 2;
  assert.ok(row.y < middle && row.y + row.height > middle && row.y > middle - 12, `${row.y}..${row.y + row.height}, the line at ${middle}`);
};
const placeOf = (word) => {
  const k = sheets.pages.findIndex((page) => page.some((w) => w.text === word));
  return { sheet: k + 1, ...sheets.pages[k].find((w) => w.text === word) };
};

test('typed words stand on the Build\'s sheet where their paragraph is', needsTeX, async () => {
  await withChapter(async ({ patch, type }) => {
    const at = placeOf('B3');
    const made = await patch(type('B3 begins', ' xi'));
    assert.equal(made?.page, at.sheet);
    const [row] = made.rows;
    hasLine(row, at);
    assert.match(row.image.svg, /<svg/);
    // one more line in the paragraph: what stands below moves by a line
    const long = await patch(type('B3 begins', ' with a good many more words than the line it stands in has any room for at all'));
    assert.equal(long.page, at.sheet);
    assert.ok(Math.abs(long.rows[0].delta - 12) < 0.6, `${long.rows[0].delta}`);
    assert.ok(long.rows[0].cut > long.rows[0].y + long.rows[0].height, 'the lines below go with it');
  });
});

test('the same text set twice at the same time is there both times', needsTeX, async () => {
  await withChapter(async ({ engine }) => {
    const idx = engine.blocks.findIndex((b) => b.text.includes('B3 begins'));
    const both = await Promise.all([0, 1].map(() => engine.setApart(idx, engine.blocks[idx].text, 8000)));
    assert.deepEqual(both.map(Boolean), [true, true]);
  });
});

test('nothing is shown where the sheet has other ink, or the same paragraph twice', needsTeX, async () => {
  await withChapter(async ({ patch, type, why }) => {
    // (with a heading of an unknown number beside it, those tell nothing)
    assert.equal(await patch(type(again.slice(0, 20), 'xx')), null);
    assert.equal(why(), 'twice');
    // (set by itself a heading counts from one: the Build's has another number)
    assert.equal(await patch(type('\\section{Chapter C', ' now')), null);
    assert.equal(why(), 'ink');
  });
});

test('a paragraph saved after the Build is placed by the paragraphs around it', needsTeX, async () => {
  const text = doc(two).replace('C5 begins here.', 'C5 begins here, which the Build does not have.');
  for (const saved of [60, -86400]) {
    await withChapter(async ({ patch, type }) => {
      const made = await patch(type('which the Build', ' typed now'));
      if (saved < 0) return assert.equal(made, null, 'a file older than the Build has its text');
      const at = placeOf('C5');
      assert.equal(made?.page, at.sheet);
      const [row] = made.rows;
      hasLine(row, at);
    }, { text, saved });
  }
});

test('a paragraph saved after the Build that breaks across two sheets is placed by both', needsTeX, async () => {
  build();
  const own = para('C2', 1 + 'C'.charCodeAt(0)), text = doc(two).replace(own, own.replace('begins here', 'starts here, as the Build does not have it'));
  const at = placeOf('C2'), next = placeOf('C3');
  assert.equal(next.sheet, at.sheet + 1, 'it breaks');
  await withChapter(async ({ patch, type }) => {
    const first = await patch(type('C2 starts', ' now'));
    assert.equal(first?.page, at.sheet);
    hasLine(first.rows[0], at);
    assert.equal(first.rows[0].delta, 0);
    assert.ok(first.rows[0].y + first.rows[0].height >= Math.max(...sheets.pages[at.sheet - 1].filter((w) => w.b < 700).map((w) => w.b)) - 3, 'to the foot of the sheet');
    // (its last words, which stand on the next sheet)
    const end = text.indexOf('\n\nC3 begins');
    const last = await patch(`${text.slice(0, end - 1)} and more of it.${text.slice(end)}`);
    assert.equal(last?.page, next.sheet);
    const [row] = last.rows, top = Math.min(...sheets.pages[next.sheet - 1].map((w) => w.y));
    assert.ok(row.y < top + 3 && row.y > top - 14, `from the first line of the sheet (${row.y}, ${top})`);
    assert.ok(row.y + row.height <= next.y + 3 && row.y + row.height > next.y - 14, `to the paragraph after it (${row.y + row.height}, ${next.y})`);
  }, { text, saved: 60 });
});

test('a list that breaks across two sheets is shown on the first as well, its items stretched apart there', needsTeX, async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tdom-early-list-')));
  const words = (n) => Array.from({ length: 34 }, (_, i) => NOUNS[(i * 7 + n * 3 + i * i * n) % NOUNS.length]).join(' ');
  const items = Array.from({ length: 9 }, (_, i) => `\\item I${i + 1} stands here ${words(i + 1)}.`).join('\n');
  const text = `\\documentclass{article}\n\\flushbottom\n\\begin{document}\n${chapter('L', 14)}\n\\vspace{30pt}\n\\begin{itemize}\\interlinepenalty10000 \\itemsep=4pt plus 30pt\n${items}\n\\end{itemize}\n\\clearpage\n${chapter('M', 4)}\\end{document}\n`;
  const file = path.join(dir, 'main.tex'), out = path.join(dir, 'main.pdf');
  let engine, early;
  try {
    writeFileSync(file, text);
    execFileSync('lualatex', ['-interaction=batchmode', 'main.tex'], { cwd: dir, stdio: 'ignore' });
    const pages = pageWords(execFileSync('pdftotext', ['-bbox', out, '-'], { encoding: 'utf8' }));
    const at = (n) => { const k = pages.findIndex((page) => page.some((w) => w.text === `I${n}`)); return { sheet: k + 1, ...pages[k].find((w) => w.text === `I${n}`) }; };
    const all = Array.from({ length: 9 }, (_, i) => at(i + 1)), first = all.filter((x) => x.sheet === all[0].sheet);
    assert.ok(first.length >= 2 && first.length < 5, `most of it is on the second sheet (${first.length} on the first)`);
    assert.ok(first[1].y - first[0].y > all[8].y - all[7].y + 3, `and the first is stretched (${all.map((x) => `${x.sheet}:${Math.round(x.y)}`).join(' ')})`);
    engine = new CheckpointEngine({ workDir: path.join(dir, 'work'), docDir: dir });
    engine.canonical.schedule = () => {};
    early = new EarlyBlocks({ engine, pdf: out, from: 1, to: pages.length, work: engine.workDir });
    await engine.open(text, 'main.tex');
    for (const [i, item] of all.entries()) {
      let why = null;
      const made = await early.patchFor(file, text, text.replace(`I${i + 1} stands`, `I${i + 1} xi stands`), { why: (r) => { why = r; } });
      assert.equal(made?.page, item.sheet, `item ${i + 1}: ${why}`);
      hasLine(made.rows[0], item);
    }
  } finally {
    early?.close();
    await engine?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a line typed past the foot of a sheet is shown at the head of the next', needsTeX, async () => {
  build();
  const at = placeOf('C2'), next = placeOf('C3');
  await withChapter(async ({ patch, text }) => {
    const end = text.indexOf('\n\nC3 begins'), top = Math.min(...sheets.pages[next.sheet - 1].map((w) => w.y));
    // (the words may break the lines before them in other places: those stand on the sheet before)
    for (const [add, least] of [[' And more of it.', top - 14], ['\n\nAnd one more.', top]]) {
      const made = await patch(`${text.slice(0, end)}${add}${text.slice(end)}`);
      assert.equal(made?.page, next.sheet, add);
      const [row] = made.rows;
      assert.ok(row.y > least && row.y < next.y + 6 && row.foot > top + 3, `${row.y}..${row.foot}, the first line at ${top}, the next paragraph at ${next.y}`);
    }
    assert.equal((await patch(text.replace('C2 begins', 'C2 now begins')))?.page, at.sheet);
  });
});

test('a paragraph put between two others after the Build stands between them', needsTeX, async () => {
  const text = doc(two).replace('C5 begins here.', 'Put here after the Build.\n\nC5 begins here.');
  await withChapter(async ({ patch, type }) => {
    const made = await patch(type('Put here after', ' typed now'));
    const at = placeOf('C5');
    assert.equal(made?.page, at.sheet);
    const [row] = made.rows;
    // (the line is new to the page: it opens above the ink of C5, a little under its word's box, and C5 goes down by it)
    assert.ok(row.y > at.y - 14 && row.y <= at.y + 3, `opens at ${row.y}, C5 at ${at.y}`);
    assert.ok(row.height < 2, `nothing of the page gives way (${row.height})`);
    assert.ok(row.delta > 8 && row.delta < 20, `what follows moves by a line (${row.delta})`);
  }, { text, saved: 60 });
});

test('a place changed since the Build is told between the blocks both texts have', () => {
  const engine = { getSource: () => doc('x') };
  const built = 'A.\n\nB one.\n\nC.\n\nD.\n\nC.\n\n\\section{E}\n\nF.\n';
  const at = (now, word) => {
    const i = now.indexOf(word), made = sincePaper(engine, built, now, i, i + word.length);
    return made && [made.was.trim(), made.now.trim()];
  };
  assert.deepEqual(at(built.replace('D.', 'D more.'), 'more'), ['C.\n\nD.\n\nC.', 'C.\n\nD more.\n\nC.'], 'one that stands twice is no place to go by');
  // the paragraph beside it was typed in as well
  assert.deepEqual(at(built.replace('B one.', 'B two.').replace('D.', 'D new.'), 'new'), ['B one.\n\nC.\n\nD.\n\nC.', 'B two.\n\nC.\n\nD new.\n\nC.']);
  // a paragraph the Build does not have
  assert.deepEqual(at(built.replace('A.', 'A.\n\nNew.'), 'New'), ['A.', 'A.\n\nNew.']);
  assert.deepEqual(at(built.replace('\n\nF.', '\n\nNew.\n\nF.'), 'New'), ['F.', 'New.\n\nF.']);
  assert.deepEqual(at(built.replace('A.', 'A too.'), 'too'), ['A.', 'A too.']);
  assert.equal(at('X.\n\nY.\n\nZ.\n\nV.\n\nW.\n\nQ.\n\nR now.\n', 'now'), null, 'nothing alike near enough');
});

test('a paragraph typed in again after a save is told from the one the Build has', needsTeX, async () => {
  // two paragraphs beside each other were changed since: nothing around either stands on the sheet as it is
  const text = doc(two).replace('C4 begins here.', 'C4 has other words.').replace('C5 begins here.', 'C5 has others.');
  await withChapter(async ({ engine, file, type }) => {
    const early = new EarlyBlocks({ engine, pdf, from: sheets.from, to: sheets.to, work: engine.workDir, textOf: async () => doc(two) });
    try {
      const at = placeOf('C4');
      await early.lead(file, text, text.indexOf('C5 has') + 3);
      const made = await early.patchFor(file, text, type('C5 has', ' many'));
      assert.equal(made?.page, at.sheet);
      hasLine(made.rows[0], at);
    } finally { early.close(); }
  }, { text, saved: 60 });
});

test('a chapter the book is not opening with is set from the same roots', needsTeX, async () => {
  await withChapter(async ({ engine, type }) => {
    // the engine has a chapter of its own; `two.tex` is another file of the same book
    const file = path.join(root, 'two.tex'), text = `% a chapter\n${two}`;
    const book = new EarlyBlocks({ engine, pdf, from: 1, to: 1, work: engine.workDir,
      chapters: new Map([[file, { from: sheets.from, to: sheets.to }]]) });
    try {
      assert.equal(book.of(path.join(root, 'main.tex'), 'x'), book);
      const early = book.of(file, text), at = placeOf('B3'), end = text.indexOf('B3 begins') + 9;
      assert.equal(book.of(file, text), early);
      const made = await early.patchFor(file, text, `${text.slice(0, end)} xi${text.slice(end)}`);
      assert.equal(made?.page, at.sheet);
      hasLine(made.rows[0], at);
      // (Live goes there: what was set for it goes on, past the opening)
      assert.equal(book.handOver(file).get(file), early);
      book.close();
      assert.ok(!early.closed && early.made.size);
      early.close();
      assert.equal(book.handOver(file), null);
    } finally { book.close(); }
  }, { text: doc(chapter('Z', 3)) });
});

test('a file a chapter reads is shown on that chapter\'s sheets', needsTeX, async () => {
  await withChapter(async ({ engine }) => {
    const part = path.join(root, 'parts', 'second.tex'), text = chapter('C', 6);
    const file = path.join(root, 'three.tex');
    mkdirSync(path.dirname(part), { recursive: true });
    writeFileSync(part, text);
    writeFileSync(file, `${chapter('B', 6)}\n${again}\n\n\\input{parts/second}\n${again}\n\n${chapter('D', 3)}`);
    const files = new ChapterFiles({ docDir: root, chapters: [path.join(root, 'main.tex'), file] });
    const at = placeOf('C5'), end = text.indexOf('C5 begins') + 9, now = `${text.slice(0, end)} xi${text.slice(end)}`;
    const counts = { file, counters: [['section', 1]] };
    const others = new Map([[file, { from: sheets.from, to: sheets.to, counts }]]);
    // the book opens with another chapter; then with this one, whose engine need not have come to the file
    for (const options of [{ from: 1, to: 1, chapters: others }, { from: sheets.from, to: sheets.to, counts }]) {
      const book = new EarlyBlocks({ engine, pdf, work: engine.workDir, files, ...options });
      try {
        const early = book.of(part, text), made = await early.patchFor(part, text, now);
        assert.notEqual(early, book);
        assert.equal(made?.page, at.sheet);
        hasLine(made.rows[0], at);
        // (the second section of the chapter: the number comes from the text before the file)
        const heading = await early.patchFor(part, text, text.replace('Chapter C}', 'Chapter C so}'));
        assert.equal(heading?.page, placeOf('C1').sheet);
      } finally { book.close(); }
    }
  }, { text: doc(chapter('Z', 3)) });
});

test('the blocks of an edit are the same whether the engine has the text before it or after it', needsTeX, async () => {
  await withChapter(async ({ engine, file, text, type }) => {
    const now = type('C4 begins', ' so');
    const was = touched(engine, file, text, now);
    assert.match(was.was, /^C4 begins here/);
    assert.match(was.now, /^C4 begins so here/);
    assert.match(was.around.was, /^C3[^]*C4[^]*C5/);
    const i = text.indexOf('C4 begins') + 9;
    await engine.edit(i, i, ' so');
    const { idx, was: before, now: after } = touched(engine, file, text, now);
    assert.deepEqual([idx, before.trim(), after.trim()], [was.idx, was.was.trim(), was.now.trim()]);
    assert.equal(touched(engine, file, now, now), null);
    assert.equal(touched(engine, path.join(root, 'other.tex'), text, now), null);
  });
});

test('ink two pixels away is other ink, the weight of a stroke is not', () => {
  const pic = (paint) => {
    const p = { w: 60, h: 40, px: new Uint8Array(60 * 40 * 3).fill(255) };
    for (const [x, y, v] of paint) for (let k = 0; k < 3; k++) p.px[(y * p.w + x) * 3 + k] = v;
    return p;
  };
  const stroke = (x0, v) => Array.from({ length: 20 }, (_, i) => [[x0, 10 + i, v], [x0 + 1, 10 + i, v]]).flat();
  const span = { top: 0, foot: 40, from: 0, to: 60, dx: 0, dy: 0 };
  assert.equal(inkUntil(pic(stroke(30, 0)), pic(stroke(30, 60)), span), 40);
  assert.ok(inkUntil(pic(stroke(30, 0)), pic(stroke(33, 0)), span) < 12);
  assert.ok(inkUntil(pic(stroke(30, 0)), pic([]), span) < 12);
});

test('a chapter moved to shows the last text typed, once its blocks are known, and one file only', async () => {
  const text = 'One.\n\nTwo words.\n\nThree.\n', shown = [], calls = [];
  const engine = { docDir: '/book', file: 'main.tex', blocks: [], sourceText: () => text };
  const cut = () => [[0, 5], [6, 17], [18, 25]].map(([start, end]) => ({ start, end, file: 'two.tex', text: text.slice(start, end) }));
  const open = () => {
    const moved = new MovedChapter({ texts: new Map([['/book/two.tex', text], ['/book/one.tex', 'x']]), publish: (made) => shown.push(made),
      sheets: { engine, of() { return this; }, words: async () => [], lead: async () => {}, close() { calls.push('closed'); },
        patchFor: async (file, before, now) => { calls.push(now); return { page: 3, rows: [{}], size: {} }; } } });
    return moved;
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const moved = open(), typed = text.replace('Two', 'Two more');
  moved.typed('/book/two.tex', text);
  moved.typed('/book/two.tex', text.replace('Two', 'Two m'));
  await wait(80);
  assert.deepEqual([calls, shown], [[], []], 'the chapter\'s blocks are not cut yet');
  moved.typed('/book/two.tex', typed);
  engine.blocks = cut();
  await wait(120);
  assert.deepEqual([calls, shown.length], [[typed], 1]);
  moved.typed('/book/two.tex', text);
  await wait(60);
  assert.deepEqual(shown.at(-1), { page: null, rows: [], size: null }, 'undone: the sheet as it was');
  // the engine was in the middle of something else: asked once more
  const { patchFor } = moved.sheets;
  let tries = 0;
  moved.sheets.patchFor = async (file, before, now, { why }) => (tries++ ? { page: 3, rows: [{}], size: {} } : why('before'));
  moved.typed('/book/two.tex', typed);
  await wait(600);
  assert.deepEqual([tries, shown.at(-1).page], [2, 3]);
  moved.sheets.patchFor = patchFor;
  moved.typed('/book/one.tex', 'xy');
  assert.deepEqual(calls, [typed, 'closed']);
  moved.typed('/book/two.tex', typed);
  await wait(60);
  assert.equal(calls.length, 2);
});

test('tabs beside the text are those of every sheet, a note in the margin is not', needsTeX, async () => {
  build();
  const tabs = String.raw`\AddToHook{shipout/foreground}{\put(20,-300){ONE}\put(20,-400){TWO}\ifodd\value{page}\put(580,-300){ONE}\fi}`;
  writeFileSync(path.join(root, 'tabs.tex'), String.raw`\documentclass{article}${tabs}\begin{document}` +
    ['a', 'b', String.raw`c\marginpar{Aside}`, 'd', 'e', String.raw`f\marginpar{Aside}`, 'g'].map((word) => `Sheet ${word}.`).join('\\clearpage ') + '\\end{document}\n');
  execFileSync('lualatex', ['-interaction=batchmode', 'tabs.tex'], { cwd: root, stdio: 'ignore' });
  const column = { left: 130, right: 480, top: 100, bottom: 660 };
  const around = (from, to, at = column) => aroundText(path.join(root, 'tabs.pdf'), { from, to, pages: 7 }, at);
  const { said, ...rest } = await around(2, 5);
  assert.deepEqual(rest, { sheets: [2, 4, 5], over: {}, offset: 0 });
  assert.deepEqual(Object.keys(said), ['2', '3', '4', '5']);
  assert.equal(said[4].f, '4');
  assert.deepEqual((await around(1, 7)).sheets, [1, 2, 4, 5, 7]);
  assert.deepEqual((await aroundText(pdf, { from: 1, to: 1, pages: sheets.pages.length }, column)).sheets, [1], 'nothing there');
  // the one line of a sheet, where the text is said to end in the middle of it
  const [line] = pageWords(execFileSync('pdftotext', ['-bbox', '-f', '2', '-l', '2', path.join(root, 'tabs.pdf'), '-'], { encoding: 'utf8' }))[0]
    .filter((w) => w.text === 'Sheet');
  const { over } = await around(2, 2, { ...column, bottom: (line.y + line.b) / 2 });
  assert.equal(over[2].length, 2, 'both its words');
  const [x, y, w, h] = over[2][0];
  assert.ok(x < line.x && y < line.y && x + w > line.r && y + h > line.b);
});

test('the sheets around the caret are drawn before TeX has set anything, and once', needsTeX, async () => {
  build();
  const text = doc(two), offset = text.indexOf('C4 begins') + 40, k = likelyPage(text, offset, sheets.pages.slice(sheets.from - 1, sheets.to));
  assert.ok(sheets.pages[sheets.from - 1 + k].some((w) => w.text === 'C4'), 'the sheet with that paragraph');
  assert.equal(likelyPage('\\\\ % nothing here is on a sheet', 3, sheets.pages), -1);
  const of = { engine: null, pdf, from: sheets.from, to: sheets.to, work: root }, early = new EarlyBlocks(of), next = new EarlyBlocks(of), at = statSync(pdf);
  try {
    await early.drawAhead(text, offset);
    const pic = await early.page(sheets.from + k);
    assert.equal(await sheetPicture(pdf, sheets.from + k), pic, 'not drawn again');
    // (the chapter's next holder goes on with them)
    early.close();
    assert.equal(await next.page(sheets.from + k), pic);
    // (another Build at the same place is another paper)
    utimesSync(pdf, at.atimeMs / 1000 - 5, at.mtimeMs / 1000 - 5);
    assert.notEqual(await next.page(sheets.from + k), pic);
  } finally {
    utimesSync(pdf, at.atimeMs / 1000, at.mtimeMs / 1000);
    early.close();
    next.close();
  }
});

test('a block that prints numbers of its chapter has those of its place in the book', needsTeX, async () => {
  const noted = String.raw`\section{Heads}

F1 begins here with a note\footnote{The first note.} and goes on for a while so that the line is broken once more, as lines are.

\subsection{Rivers}

F2 begins here with a note\footnote{The second note.} and goes on for a while so that the line is broken once more, as lines are.

F6 is a paragraph of its own with a note\footnote{The third note.} in it, and no heading over it.

F3 stands before a sum.
\begin{equation}a+b=c\end{equation}

\subsection{Bridges}

\begin{thm}F4 is said here of every bridge over a river of the book, and it is not proved anywhere in it.\end{thm}

F5 stands before two more.
\begin{align}a&=b\\c&=d\notag\\e&=f\end{align}
`;
  const book = (body) => String.raw`\documentclass{article}\usepackage{amsmath}\newtheorem{thm}{Theorem}[section]\numberwithin{equation}{section}
\begin{document}` + `\n${body}\\end{document}\n`;
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tdom-early-n-')));
  const first = String.raw`\section{One}A word\footnote{Note.}\section{Two}\begin{equation}z=1\end{equation}` + '\n\\clearpage\n';
  writeFileSync(path.join(dir, 'book.tex'), book(`${first}${noted}`));
  execFileSync('lualatex', ['-interaction=batchmode', 'book.tex'], { cwd: dir, stdio: 'ignore' });
  const text = book(chapter('Z', 2)), file = path.join(dir, 'noted.tex');
  writeFileSync(path.join(dir, 'main.tex'), text);
  const engine = new CheckpointEngine({ workDir: path.join(dir, 'work'), docDir: dir });
  engine.canonical.schedule = () => {};
  const early = (counts) => new EarlyBlocks({ engine, pdf: path.join(dir, 'book.pdf'), from: 1, to: 1, work: engine.workDir,
    chapters: new Map([[file, { from: 2, to: 2, counts }]]) });
  const type = (after) => noted.replace(after, `${after} xi`);
  try {
    await engine.open(text, 'main.tex');
    const told = early({ file, counters: [['section', 2], ['footnote', 1], ['equation', 1]] }), untold = early(null);
    for (const after of ['Rivers', 'F2 begins', 'F6 is', 'F3 stands', 'F4 is', 'F5 stands']) {
      let why = null;
      const made = await told.of(file, noted).patchFor(file, noted, type(after), { why: (r) => { why = r; } });
      assert.equal(made?.page, 2, `${after}: ${why}`);
      assert.ok(made.rows.length, after);
      // (the line typed in has the number, or the number is lines below it)
      const other = await untold.of(file, noted).patchFor(file, noted, type(after));
      if (!/^F[35]/.test(after)) assert.equal(other, null, `${after}: other numbers are not the sheet's`);
    }
    told.close();
    untold.close();
  } finally {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The chapter `own` of a Build that has `before` in front of it, its engine
// opened on another: `patch(after, add)` types `add` behind `after`.
async function chapterOf({ preamble, before = 'Before it.', own, counters = [] }, run) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tdom-early-c-')));
  const book = (body) => `\\documentclass{article}\n${preamble}\n\\begin{document}\n${body}\n\\end{document}\n`;
  writeFileSync(path.join(dir, 'book.tex'), book(`${before}\n\\clearpage\n${own}`));
  for (let k = 0; k < 2; k++) execFileSync('lualatex', ['-interaction=batchmode', 'book.tex'], { cwd: dir, stdio: 'ignore' });
  const pdf = path.join(dir, 'book.pdf'), file = path.join(dir, 'own.tex'), text = book(chapter('Z', 2));
  // (hyperref's empty fields: tests/pdf-boxes.test.js)
  const pages = pageWords(await boxesOf(async (args) => execFileSync('pdftotext', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }), pdf));
  writeFileSync(path.join(dir, 'main.tex'), text);
  // (a box that breaks is set by the real output routine)
  const real = process.env.TDOM_ISO_REAL_FORK;
  process.env.TDOM_ISO_REAL_FORK = '1';
  const engine = new CheckpointEngine({ workDir: path.join(dir, 'work'), docDir: dir });
  if (real === undefined) delete process.env.TDOM_ISO_REAL_FORK;
  else process.env.TDOM_ISO_REAL_FORK = real;
  engine.canonical.schedule = () => {};
  const early = new EarlyBlocks({ engine, pdf, from: 1, to: 1, work: engine.workDir,
    chapters: new Map([[file, { from: 2, to: pages.length, counts: { file, counters } }]]) });
  try {
    await engine.open(text, 'main.tex');
    let why = null;
    await run({ pages, why: () => why,
      sheetOf: (word) => pages.findIndex((page) => page.some((w) => w.text === word)) + 1,
      patch: (after, add = ' xi') => {
        assert.equal(own.split(after).length, 2, `${after} is there once`);
        return early.of(file, own).patchFor(file, own, own.replace(after, `${after}${add}`), { why: (r) => { why = r; } });
      } });
  } finally {
    early.close();
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const line = (page, word) => page.find((w) => w.text === word);

test('what a block names of the book has the numbers the Build gave it', needsTeX, async () => {
  await chapterOf({
    preamble: String.raw`\usepackage{hyperref}
\newenvironment{sheet}[1]{\begin{center}\refstepcounter{table}Table \thetable: #1\par}{\end{center}}`,
    before: String.raw`\section{One}\section{Two}\label{far}\begin{sheet}{First}\end{sheet}`,
    own: String.raw`N1 names section~\ref{far} on page~\pageref{far} of this book and the work~\cite{ho} in one line.

N2 stands between them.

\begin{sheet}{N3 is the title of a table}\label{tab:own}a b c\end{sheet}

\begin{thebibliography}{9}\bibitem{no} One. \bibitem{ho} Another.\end{thebibliography}`,
  }, async ({ patch, why }) => {
    for (const after of ['N1 names', 'N3 is']) assert.equal((await patch(after))?.page, 2, `${after}: ${why()}`);
  });
});

test('the same paragraph twice is told by those beside it', needsTeX, async () => {
  const own = `W1 is over the first.\n\n${again}\n\nW2 is under it.\n\n${NOUNS.join(' ')}\n\nW3 is over the second.\n\n${again}\n\nW4 is under that.\n`;
  await chapterOf({ preamble: '', own }, async ({ patch, why, pages }) => {
    for (const [over, nth] of [['W1 is over the first.', 0], ['W3 is over the second.', 1]]) {
      const made = await patch(`${over}\n\nExactly the`);
      assert.equal(made?.page, 2, `${over} ${why()}`);
      hasLine(made.rows[0], pages[1].filter((w) => w.text === 'Exactly')[nth]);
    }
  });
});

test('a block longer than a page is set in one piece, a box in it that may break as well', needsTeX, async () => {
  const items = (tag, n) => Array.from({ length: n }, (_, i) => `\\item ${tag}${i + 1} is said here of the ${NOUNS[(i * 7) % NOUNS.length]} ${i}.`).join('\n');
  await chapterOf({
    preamble: '\\usepackage[most]{tcolorbox}\\newtcolorbox{side}{breakable,enhanced,frame hidden,colback=white,boxrule=0pt,borderline west={1pt}{0pt}{blue}}',
    own: `\\begin{itemize}\n${items('P', 50)}\n\\end{itemize}\n\n\\begin{itemize}\n${items('Q', 20)}\n\\begin{side}Q0 is in a box.\\end{side}\n${items('R', 30)}\n\\end{itemize}\n`,
  }, async ({ patch, why, pages, sheetOf }) => {
    assert.ok(pages.length >= 4);
    for (const word of ['P2', 'P48', 'Q3', 'Q0', 'R28']) {
      const made = await patch(`${word} is`);
      assert.equal(made?.page, sheetOf(word), `${word}: ${why()}`);
      hasLine(made.rows[0], line(pages[made.page - 1], word));
    }
  });
});

test('a box with a line at its side is shown on both sheets it breaks across', needsTeX, async () => {
  const words = Array.from({ length: 160 }, (_, i) => `${NOUNS[(i * 7 + i * i) % NOUNS.length]}${i % 20 === 10 ? ` S${(i - 10) / 20 + 1} so` : ''}`).join(' ');
  await chapterOf({
    preamble: '\\usepackage[most]{tcolorbox}\\newtcolorbox{side}{breakable,enhanced,frame hidden,colback=white,boxrule=0pt,borderline west={1pt}{0pt}{blue}}',
    own: `\\vspace*{470pt}\nBefore the box.\n\n\\begin{side}${words}\\end{side}\n\nAfter it.\n`,
  }, async ({ patch, why, sheetOf }) => {
    const all = Array.from({ length: 8 }, (_, i) => `S${i + 1}`);
    assert.deepEqual([...new Set(all.map(sheetOf))], [2, 3], 'it breaks');
    for (const word of all) {
      const made = await patch(`${word} so`);
      assert.equal(made?.page, sheetOf(word), `${word}: ${why()}`);
    }
  });
});

test('the one line a sheet has of a block, and what stands above a block\'s own top', needsTeX, async () => {
  await chapterOf({
    preamble: '\\usepackage{listings}\\lstset{basicstyle=\\ttfamily}\\clubpenalty=0 \\widowpenalty=0 ',
    own: `\\vspace*{480pt}\nBefore it.\n\nL1 is the only line of it on this sheet:\\\\\n\\begin{minipage}{\\linewidth}\\begin{lstlisting}\n${Array.from({ length: 14 }, (_, i) => `row ${i} of it`).join('\n')}\n\\end{lstlisting}\\end{minipage}\n\nBetween them.\\vskip 320pt\n\n\\noindent\\smash{\\raise 300pt\\hbox{H1 stands high up}}low down.\n\nAnd after it.\n`,
  }, async ({ patch, why, sheetOf, pages }) => {
    assert.deepEqual(['L1', 'H1'].map(sheetOf), [2, 3]);
    for (const [word, after] of [['L1', 'L1 is'], ['H1', 'H1 stands']]) {
      const made = await patch(after);
      assert.equal(made?.page, sheetOf(word), `${word}: ${why()}`);
      hasLine(made.rows[0], line(pages[made.page - 1], word));
    }
  });
});
