// tabularray breaks a long table by what \pagegoal says the page has left. On
// the engine's dormant page that was no limit, so a long table was one box
// however far past the foot of its page it ran, unless it could be split in an
// isolated compile: only for tabularray's own environments, and only after a
// body that provably sets nothing the table reads. A book with its own long
// environments whose rows use the book's own commands had neither: every table
// that crosses a page went to the next page whole and the chapter came out a
// page longer than print. The page builder now tells TeX the room each part of
// the table has, and TeX breaks it in the chain (daemon.lua tdom_table_open).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { owedTableRooms } from '../engine/checkpoint/rescue-offsets.js';
import { tableRoomsTeX } from '../engine/checkpoint/job-body.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalLines, exactLines, paperDifferences, dumpLines, markerHits } from './helpers/paper-compare.js';

const needsTeX = { skip: !texReady && 'lualatex not installed' };

// (the rows read a command and a length the body sets: no isolated compile)
const doc = (body, pre = '') => String.raw`\documentclass{article}
\usepackage{tabularray}
\NewTblrEnviron{keytable}
\SetTblrInner[keytable]{colspec={lX},rowsep=\keysep}
\SetTblrOuter[keytable]{long,label=none,entry=none,presep=9pt,postsep=9pt}
\newlength\keysep
${pre}\newcount\k
\newcommand\filler[2]{\k=0 \loop\advance\k by 1 #1\the\k\ The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes. \ifnum\k<#2 \repeat}
\begin{document}
\newcommand\unit[1]{#1cm}
\setlength\keysep{6pt}
${body}
\end{document}
`;
const table = (tag, n) => `\\begin{keytable}{}\n${Array.from({ length: n }, (_, i) => `${tag}K${i + 1}X & \\unit{${tag}V${i + 1}X}\\\\`).join('\n')}\n\\end{keytable}`;
const cells = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}K${i + 1}X`);

async function stages(list, markers, look = () => {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-table-rooms-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  let source = list[0][1];
  try {
    await engine.open(source);
    await drain(engine, 120_000);
    for (const [name, next] of list) {
      if (next !== source) {
        let l = 0;
        while (l < source.length && source[l] === next[l]) l++;
        let r = 0;
        while (r < Math.min(source.length, next.length) - l && source.at(-1 - r) === next.at(-1 - r)) r++;
        await engine.edit(l, source.length - r, next.slice(l, next.length - r));
        source = next;
        look(`${name}, before it settles`, engine);
        await drain(engine, 120_000);
      }
      const exact = exactLines(path.join(root, `exact-${name}`), source);
      const pages = provisionalLines(engine);
      for (const m of markers) assert.ok(markerHits(exact, m).length > 0, `${name}: LuaLaTeX prints ${m}`);
      assert.equal(pages.length, exact.length, `${name}: pages\n${dumpLines(pages)}`);
      assert.deepEqual(paperDifferences(pages, exact, markers), [], `${name}\n${dumpLines(pages)}`);
      assert.ok(engine.blocks.every((b) => !b.rescued), `${name}: set by TeX in the chain`);
      look(name, engine, exact);
    }
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
}
const parts = (engine) => engine.blocks.flatMap((b) => (b.galley?.items ?? []).filter((it) => it.k === 'tb').map((it) => `${it.n}:${it.s}`));

test('a document\'s own long table is broken where LuaLaTeX breaks it, and again when the text above it moves it', needsTeX, async () => {
  const at = (n) => doc(`\\section{Keys}\nPARA-A \\filler{a}{${n}} AEND\n\n${table('A', 4)}\nPARA-B \\filler{b}{8} BEND\n\nPARA-C \\filler{c}{20} ENDMARK`);
  const seen = {};
  await stages([['open', at(25)], ['later', at(24)], ['pushed', at(27)], ['fits', at(10)], ['back', at(25)]],
    ['AEND', ...cells('A', 4), 'PARA-B', 'BEND', 'PARA-C', 'ENDMARK'],
    (name, engine, exact) => { if (exact) seen[name] = `${parts(engine)} ${cells('A', 4).map((m) => markerHits(exact, m)[0].page)}`; });
  assert.deepEqual(seen, {
    open: '1:0,1:1 1,2,2,2', later: '1:0,1:1 1,1,2,2', pushed: '1:0,1:1 2,2,2,2', fits: '1:0 1,1,1,1', back: '1:0,1:1 1,2,2,2',
  });
});

test('a long table over three pages, and a second one in the same block, are broken where LuaLaTeX breaks them', needsTeX, async () => {
  await stages([['open', doc(`PARA-A \\filler{a}{9} AEND\n\n${table('A', 60)}\nPARA-B between.\n${table('B', 24)}\nPARA-C \\filler{c}{6} ENDMARK`)]],
    ['AEND', ...cells('A', 60), 'PARA-B', ...cells('B', 24), 'PARA-C', 'ENDMARK']);
});

test('a long table that opens its page, or follows a heading that leaves it no room, is where LuaLaTeX sets it', needsTeX, async () => {
  await stages([
    ['top', doc(`PARA-A \\filler{a}{4} AEND\n\n\\clearpage\n${table('A', 30)}\n\nPARA-C \\filler{c}{6} ENDMARK`)],
    ['heading', doc(`PARA-A \\filler{a}{26} AEND\n\n\\section{Keys of the site}\n${table('A', 30)}\n\nPARA-C \\filler{c}{6} ENDMARK`)],
  ], ['AEND', ...cells('A', 30), 'PARA-C', 'ENDMARK']);
});

test('a long table beside a footnote and below a float on its next page has the room LuaLaTeX gives it', needsTeX, async () => {
  const figure = '\\begin{figure}[t]\n\\centering\\rule{5cm}{3cm}\n\\caption{FIGK1}\n\\end{figure}';
  await stages([['open', doc(`PARA-A \\filler{a}{8} AEND\\footnote{NOTEK1 at the foot.}\n\nPARA-B \\filler{b}{12} BEND\n\n${figure}\n\n${table('A', 40)}\n\nPARA-C \\filler{c}{6} ENDMARK`)]],
    ['AEND', 'BEND', ...cells('A', 40), 'PARA-C', 'ENDMARK']);
});

test('a long table keeps its break while it is typed into', needsTeX, async () => {
  const at = (word) => doc(`PARA-A \\filler{a}{25} AEND\n\n${table('A', 6).replace('AK3X', `AK3X ${word}`)}\n\nPARA-C \\filler{c}{20} ENDMARK`);
  let sheets = 0;
  await stages([['open', at('')], ['one', at('t')], ['two', at('typed')]], ['AEND', ...cells('A', 6), 'PARA-C', 'ENDMARK'], (name, engine) => {
    sheets ||= engine.pages.length;
    assert.equal(engine.pages.length, sheets, `${name}: no page more`);
    assert.deepEqual(parts(engine), ['1:0', '1:1'], name);
  });
});

test('a long table is set again only when its page has another number of rows for it', () => {
  const block = (...items) => ({ galley: { items: items.map((it) => ({ k: 'tb', n: 1, ...it })) } });
  const at = (...rooms) => new Map(rooms.map((room, s) => [`1:${s}`, { room, top: false, shrink: 0 }]));
  const whole = block({ s: 0, lo: 120 });
  assert.equal(owedTableRooms(whole, at(120.5)), null, 'one part, and it fits');
  assert.deepEqual(owedTableRooms(whole, at(100)), [{ n: 1, s: 0, room: 100, top: false, shrink: 0 }]);
  const split = block({ s: 0, r: 100, lo: 90, hi: 114 }, { s: 1, lo: 30 });
  assert.equal(owedTableRooms(split, at(113, 500)), null, 'the same row ends the page');
  assert.equal(owedTableRooms(split, at(114, 500))?.length, 2);
  assert.equal(owedTableRooms(split, at(89, 500))?.length, 2);
  assert.equal(owedTableRooms(block({ s: 0, r: 40, hi: 40 }), at(40.004)), null, 'set for that very room');
  assert.ok(owedTableRooms(whole, new Map([['1:0', { room: 500, top: true, shrink: 0 }]])), 'it opens its page now');
  assert.equal(owedTableRooms({ galley: { ...whole.galley, tdomStale: true } }, at(100)), null, 'the walk brings its own galley');
  assert.equal(tableRoomsTeX({}), '');
  assert.equal(tableRoomsTeX({ tableRooms: [{ n: 1, s: 0, room: 2, top: true, shrink: 0.5 }] }),
    '\\directlua{tdom_table_rooms({{1,0,131564,1,32891}})}');
});
