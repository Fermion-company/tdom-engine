// The words of a PDF whose metadata pdftotext may not print (engine/pdf-boxes.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxesOf, boxesOfTable } from '../engine/pdf-boxes.js';
import { pageWords } from '../engine/early-ink.js';
import { parsePdfTextBoxes } from '../engine/checkpoint/canonical.js';

const table = ['level\tpage_num\tpar_num\tblock_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
  '1\t1\t0\t0\t0\t0\t0.000000\t0.000000\t612.000000\t792.000000\t-1\t###PAGE###',
  '4\t1\t0\t0\t0\t0\t133.768000\t118.504371\t8.076911\t20.457681\t-1\t###LINE###',
  '5\t1\t0\t0\t0\t0\t133.77\t118.50\t8.08\t20.46\t100\ta<b&c',
  '1\t2\t0\t0\t0\t0\t0.000000\t0.000000\t612.000000\t792.000000\t-1\t###PAGE###',
  '1\t3\t0\t0\t0\t0\t0.000000\t0.000000\t612.000000\t792.000000\t-1\t###PAGE###',
  '5\t3\t0\t0\t0\t0\t10.00\t20.00\t5.00\t6.00\t100\t\u5b57', ''].join('\n');

test('the table says the same as the boxes, a page without a word as well', () => {
  assert.deepEqual(pageWords(boxesOfTable(table)), [[{ text: 'a&lt;b&amp;c', x: 133.77, y: 118.5, r: 141.85, b: 138.96 }], [],
    [{ text: '\u5b57', x: 10, y: 20, r: 15, b: 26 }]]);
  assert.deepEqual(parsePdfTextBoxes(boxesOfTable(table)).map((page) => page.map((w) => w.text)), [['a<b&c'], [], ['\u5b57']]);
  assert.equal(boxesOfTable(''), '');
});

test('an abort is met with the table, once; what was given up is not asked again', async () => {
  const asked = [], run = async (args) => {
    asked.push(args.find((a) => /^-[bt]/.test(a)));
    if (asked.at(-1) !== '-tsv') throw Object.assign(new Error('abort'), { signal: 'SIGABRT' });
    return table;
  };
  const late = async (args) => { asked.push(args[0]); throw Object.assign(new Error('late'), { killed: true }); };
  await assert.rejects(boxesOf(late, 'a.pdf'), /late/);
  assert.deepEqual(asked.splice(0), ['-bbox']);
  assert.equal(pageWords(await boxesOf(run, 'a.pdf', { layout: true, range: ['-f', '1'] })).length, 3);
  assert.equal(pageWords(await boxesOf(run, 'a.pdf')).length, 3);
  assert.deepEqual(asked, ['-bbox-layout', '-tsv', '-tsv']);
});
