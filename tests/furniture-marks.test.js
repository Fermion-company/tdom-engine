// tex64-internal #138: a body that redefines \rightmark (or \leftmark)
// changes what a running head prints from that page on. The head job sets
// both from the page's marks, so its head showed the mark instead of what
// the page prints. From the page the definition reaches, the job reads them
// as it reads a raw mark: the slot is not established, the provisional paper
// shows no head there until the exact page gives one (page-metadata.js
// pageSpecs `mdef`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageSpecs, hfJobBody } from '../engine/checkpoint/page-metadata.js';

const blocks = [
  { id: 'b1', text: 'Opening text.' },
  { id: 'b2', text: String.raw`\renewcommand{\rightmark}{Appendix} % \def\leftmark{commented}` },
  { id: 'b3', text: 'Later text.' },
];
const pages = [
  { number: 1, draw: [{ u: { blockId: 'b1' } }], evs: [] },
  { number: 2, draw: [{ u: { blockId: 'b2' } }, { u: { blockId: 'b3' } }], evs: [] },
  { number: 3, draw: [{ u: { blockId: 'b3' } }], evs: [] },
];

test('a body definition of \\rightmark reaches the pages from its own on', () => {
  const specs = pageSpecs(pages, blocks, 'fancy');
  assert.deepEqual(specs.map((s) => s.mdef ?? ''), ['', 'r', 'r']);
  // (a template of its own: its heads are measured apart from the others')
  assert.notEqual(specs[0].tpl, specs[2].tpl);
  const unchanged = pageSpecs(pages, blocks.map((b) => ({ ...b, text: b.text.replace('\\renewcommand', '% \\renewcommand') })), 'fancy');
  assert.deepEqual(unchanged.map((s) => s.mdef ?? ''), ['', '', '']);
});

test('the head job reads a redefined mark as unestablished and the others from the page', () => {
  const specs = pageSpecs(pages, blocks, 'fancy');
  const body = hfJobBody(specs);
  const rightmarks = [...body.matchAll(/\\def\\rightmark\{(.*?)\}\n/g)].map((m) => m[1]);
  assert.ok(rightmarks.some((v) => v === '\\directlua{tdom_hf_read(32)}'), 'pages 2 and 3');
  assert.ok(rightmarks.some((v) => !v.includes('tdom_hf_read(32)')), 'page 1 from its mark');
  assert.ok(!body.includes('\\def\\leftmark{\\directlua{tdom_hf_read(32)}}'), '\\leftmark was not redefined');
});
