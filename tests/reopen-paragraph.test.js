import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedLines, indexSheets } from '../engine/reopen-preview.js';
import { paragraphEdits, locateParagraph, verifyParagraph, verifyChange, composePage } from '../engine/checkpoint/reopen-paragraph.js';

const sp = bp => Math.round(bp * 65781.76);
const geo = { paperwidth: 600, paperheight: 800, textwidth: 460, textheight: 680,
  oddsidemargin: -2, topmargin: -12, headheight: 0, headsep: 0, baselineskip: 15 };
const box = { w: 600, h: 800 };
const line = (y, t, x = 70) => '4\n5\t1\t0\t0\t0\t0\t' + x + '\t' + (y - 8) + '\t10\t11\t100\t' + t;
const tsv = [line(100, 'AB', 80), line(115, 'CD'), line(130, 'E1')].join('\n');
const base = 'AB CD E\\ref{item}';
const document = '\\begin{document}\n\n' + base + '\n\nNext.\n\\end{document}';
function locate({ before = document, text = 'AB CD XE\\ref{item}', words = tsv, shape = geo, page = 1 } = {}) {
  const [edit] = changedLines(before, before.replace(base, text), 100000);
  const index = new Int32Array(10);
  index.y = new Float32Array(10);
  index.frames = new Int32Array(60);
  indexSheets('{1\nx1,3:' + sp(90) + ',' + sp(100) + '\n' +
    [100,115,130].map(y => (y === 130 ? '{' + page + '\n' : '') +
      '(1,4:' + sp(70) + ',' + sp(y) + ':' + sp(460) + ',300000,120000').join('\n'), 1, index, 0, index.y);
  return locateParagraph(edit, index, 1, words, shape, box);
}
function rows(text = ['AB','CD','E1']) {
  return text.map((s,i) => ({ y: 100 + 15*i, glyphs: [...s].map((c,j) => ({
    x: (i ? 70 : 80) + j*5, y: 100 + 15*i, d: 'M 0 0 L 5 -8 Z', text: c, size: 10, font: 'f' })) }));
}
const svg = (ink = rows()) => '<svg><defs><g id="glyph-1"><path d="M 0 0 L 5 -8 Z"/></g></defs>' +
  ink.flatMap(r => r.glyphs.map(g => '<use xlink:href="#glyph-1" x="'+g.x+'" y="'+g.y+'"/>')).join('') + '</svg>';

test('SyncTeX and the printed words recover indentation, actual width and literal reference values', () => {
  const p = locate();
  assert.ok(Math.abs(p.width - 460) < .001);
  assert.ok(Math.abs(p.indent - 10) < .001);
  assert.equal(p.before, 'ABCDE1');
  assert.equal(p.after, 'ABCDXE1');
  assert.equal(p.bottom, 740);
  assert.equal(p.prefix, 4);
});
test('an ambiguous or split paragraph has no usable rectangle', () => {
  for (const opts of [{ page: 2 }, { words: tsv + '\n' + line(115, 'CD') },
    { words: tsv.replace('CD','ZZ') }, { shape: { ...geo, textwidth: 450 } },
    { shape: { ...geo, paperheight: 810 } }, { before: document.replace('Next.', base) },
    { words: tsv.replace('E1','EZ') }, {before:document.replace(base,'\\begin{quote}\n\n'+base)}]) {
    assert.equal(locate(opts), null, JSON.stringify(opts));
  }
});
test('the entire original paragraph must match before the changed one can be shown', () => {
  assert.ok(verifyParagraph(locate(),rows(),svg()));
  for (const mutate of [
    v=>v[0].glyphs[1].x+=0.6, v=>v[1].glyphs[0].y+=1, v=>v.pop(),
    v=>v[1].glyphs[0].d='M 0 0 L 6 -8 Z', v=>v[0].glyphs[0].text='Z',
  ]) {
    const a=rows();mutate(a);
    assert.equal(verifyParagraph(locate(),a,svg()),false);
  }
});
test('no early reflow or change of face on the untouched lines', () => {
  const edited = () => rows(['AB','CD','XE1']);
  assert.ok(verifyChange(locate(),rows(),edited()));
  for (const mutate of [v=>v[0].glyphs[1].x+=0.6, v=>v[0].glyphs[0].font='f2',
    v=>v[2].glyphs[0].size+=2, v=>v[2].glyphs[0].text='Y',v=>v[1].glyphs[1].y+=1]) {
    const a=edited();mutate(a);
    assert.equal(verifyChange(locate(),rows(),a),false);
  }
});
test('height changes move only ink below the patch inside the body', () => {
  const p = locate();
  for (const [after,delta] of [[rows(['AB','CD','XE','1']),15],[rows(['AB','CDE1']),-15]]) {
    const row = composePage([{p,old:rows(),after}])[0];
    assert.equal(row.delta,delta);
    assert.equal(row.bottom,740);
    assert.ok(row.y<100 && row.y+row.height>130);
    assert.equal(row.glyphs.length,after.flatMap(r=>r.glyphs).length);
    assert.equal(row.paths.length,1);
  }
  assert.equal(composePage([{p,old:rows(),after:rows()},{p,old:rows(),after:rows()}]), null);
});

test('two edits in one multiline paragraph use one complete JOB pair', () => {
  const before = '\\begin{document}\r\n\r\nalpha\r\nbeta\r\n\r\nnext\r\n\\end{document}';
  const now = before.replace('alpha', 'alphaX').replace('beta','Ybeta');
  const edits = changedLines(before, now, 100000);
  const index = {3:1,4:1};
  const [block, extra] = paragraphEdits(edits, index, 1, 100000);
  assert.equal(extra, undefined);
  assert.equal(block.line, 'alpha\r\nbeta');
  assert.equal(block.now, 'alphaX\r\nYbeta');
  assert.equal(block.start, 5);
  assert.equal(block.last, 4);
  assert.equal(paragraphEdits(edits, {3:1,4:2}, 1, 100000), null);
  assert.equal(paragraphEdits(edits, index, 1, 1024), null);
});
