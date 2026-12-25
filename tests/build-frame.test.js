// A provisional page of a book's chapter has the head, the foot and the thumb
// tabs of its own sheet in the last Build (web/app.js showBuildFrame) until
// the exact page brings them. The viewer's own code runs here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const fn = (name) => {
  const start = app.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  return app.slice(start, app.indexOf('\n}\n', start) + 3);
};
const CODE = `${['askBuildSides', 'buildFrameOf', 'showBuildFrame', 'dressBuildFrame', 'awaitsBuildFrame', 'listFurniture', 'furnitureSlotOf',
  'furnitureBandOf', 'intersectPaperRects', 'subtractBodyInk', 'furnitureClipPath', 'commandDrawsInk'].map(fn).join('\n')}
const furnitureLists = new WeakMap(); function chunkInkOpenings() { return [{}]; }
let buildSides = null;
Object.assign(this, { showBuildFrame, awaitsBuildFrame });`;
const geometry = { paperwidth: 595, paperheight: 842, topmargin: 0, headheight: 12, headsep: 18, textheight: 640, footskip: 30 };

function viewer({ sides = { sheets: [] }, outer = {}, refused = 0 } = {}) {
  const asked = [];
  const context = {
    geometry, performance, pageDivs: new Map(), asked,
    outerPaper: { key: 'k-20-40', before: 20, afterFrom: 40, srcRev: 2, ...outer },
    outerImageKey: (paper) => paper.key, outerPicture: (sheet, key) => `/outer/${sheet}.svg?k=${key}`,
    fetch: async (url) => {
      asked.push(url);
      return refused-- > 0 ? { ok: false, json: async () => ({ error: 'opening' }) } : { ok: true, json: async () => sides };
    },
    setTimeout: (fn) => { setImmediate(fn); },
    document: { createElement: () => ({ dataset: {}, style: {}, complete: false, naturalWidth: 0, parentNode: null,
      remove() { this.parentNode.children = this.parentNode.children.filter((c) => c !== this); this.parentNode = null; } }) },
  };
  vm.runInNewContext(CODE, context);
  const page = (n, dl) => {
    const classes = new Set();
    const div = { provisionalDl: dl, dataset: { page: String(n) }, children: [], classes,
      classList: { contains: (c) => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
      append(img) { img.parentNode = this; this.children.push(img); } };
    context.pageDivs.set(n, div);
    context.showBuildFrame(div);
    return div;
  };
  return Object.assign(context, { page });
}
const loaded = (div) => {
  Object.assign(div.buildFrame, { complete: true, naturalWidth: 595 });
  div.buildFrame.onload();
};
const settled = () => new Promise((resolve) => { setImmediate(resolve); });

const body = { op: 'glyphs', x: 72, y: 200, size: 10, text: 'body', src: 'b1' };
const HEAD = `${102 / 842 * 100}%`, FOOT = `${742 / 842 * 100}%`; // where the text starts and ends

test('the head and the foot are those of its sheet in the Build, once the picture is there', async () => {
  const v = viewer(), div = v.page(3, { commands: [body] });
  assert.equal(div.buildFrame, undefined, 'not before it is known what its sheet has there');
  assert.equal(v.awaitsBuildFrame(div), true);
  await settled();
  assert.equal(div.buildFrame.src, '/outer/23.svg?k=k-20-40');
  assert.ok(div.buildFrame.style.clipPath.includes(HEAD) && div.buildFrame.style.clipPath.includes(FOOT));
  assert.equal(div.classes.size, 0, 'its own folio stays until then');
  assert.equal(v.awaitsBuildFrame(div), true);
  loaded(div);
  assert.deepEqual([...div.classes], ['frame-slot-h', 'frame-slot-f']);
  assert.equal(v.awaitsBuildFrame(div), false);
});

test('not when the page has another head since that Build, nor on a page the Build does not have', async () => {
  const v = viewer();
  v.page(1, { commands: [body] });
  await settled();
  assert.equal(v.page(3, { commands: [body], hfSince: 3 }).buildFrame, undefined);
  assert.equal(v.page(20, { commands: [body] }).buildFrame, undefined, 'the chapter has grown by a page');
  assert.equal(viewer({ outer: { afterFrom: 0, before: 0 } }).page(1, { commands: [body] }).buildFrame, undefined);
  const div = v.page(4, { commands: [body] });
  loaded(div);
  const later = (dl) => {
    div.provisionalDl = { ...dl, hfSince: 5 };
    v.showBuildFrame(div);
    return [...div.classes];
  };
  const number = { op: 'folio', x: 297, y: 772, size: 10, text: '4', w: 5 };
  // what it has now is not known while its head and foot are set: the Build's stay, over a number of its own
  assert.deepEqual(later({ commands: [body, number], hfUnknown: 'hf' }), ['frame-slot-h', 'frame-slot-f']);
  const head = { op: 'glyphs', x: 72, y: 80, size: 10, text: 'Title', src: '_hf' };
  assert.deepEqual(later({ commands: [body, head, number], hfUnknown: 'hf' }), ['frame-slot-f'], 'its own head, though not all of it');
  assert.deepEqual(later({ commands: [body] }), [], 'and its own is shown again');
  assert.equal(div.children.length, 0);
});

test('a line of the Build that reaches into its foot is not shown there', async () => {
  const v = viewer({ sides: { sheets: [], over: { 23: [[72, 736, 100, 9]] } } });
  const three = v.page(3, { commands: [body] }), four = v.page(4, { commands: [body] });
  await settled();
  const under = `${745 / 842 * 100}%`;
  assert.ok(three.buildFrame.style.clipPath.includes(under));
  assert.ok(!four.buildFrame.style.clipPath.includes(under));
});

test('what stands beside the text is shown on the sheets where it is not of the text', async () => {
  const v = viewer({ sides: { sheets: [23], left: 60, right: 530 } });
  const three = v.page(3, { commands: [body] }), four = v.page(4, { commands: [body], hfSince: 9 });
  await settled();
  assert.deepEqual([...v.asked], ['/outer/sides?k=k-20-40'], 'asked for once');
  assert.ok(three.buildFrame.style.clipPath.includes(`${58 / 595 * 100}%`) && three.buildFrame.style.clipPath.includes(`${532 / 595 * 100}%`));
  assert.equal(four.buildFrame, undefined, 'a note stands there');
});

test('a chapter saved after the Build: its sheet\'s head goes only where the page has other words', async () => {
  const said = Object.fromEntries([23, 24, 25, 26].map((sheet) => [sheet, { h: `2 Old title ${sheet}`, f: `- ${sheet} -` }]));
  const v = viewer({ sides: { sheets: [], said, stale: true } });
  const run = (text, y, op = 'glyphs') => ({ op, x: 72, y, size: 10, text, src: '_hf' });
  const same = v.page(3, { commands: [body, run('Old title', 80), run('23', 80)] });
  const other = v.page(4, { commands: [body, run('New title', 80), run('24', 80)] });
  const drawn = v.page(5, { commands: [body, run('25', 770, 'folio')] });
  const gone = v.page(6, { commands: [body], hfSince: 3 });
  await settled();
  for (const div of [same, other, drawn]) loaded(div);
  assert.deepEqual([...same.classes], ['frame-slot-h', 'frame-slot-f']);
  assert.deepEqual([...other.classes], ['frame-slot-f'], 'its own head stays');
  assert.deepEqual([...drawn.classes], ['frame-slot-h', 'frame-slot-f'], 'its class draws them at shipout, all but the number');
  assert.equal(gone.buildFrame, undefined, 'its head was taken away since');
});

test('a page that prints another number than the sheet takes nothing from it', async () => {
  const v = viewer({ sides: { sheets: [22, 23, 24, 25], left: 60, right: 530, offset: -4 } });
  const page = (n, text, rest = {}) => v.page(n, { commands: [body, { op: 'folio', x: 297, y: 772, size: 10, text }], ...rest });
  // (what the engine counts, not what is printed, stands there while the head and foot are set)
  const same = page(2, '18'), other = page(3, '18'), yet = page(4, '4', { hfUnknown: 'hf' }), none = v.page(5, { commands: [body] });
  await settled();
  assert.ok(same.buildFrame);
  assert.equal(other.buildFrame, undefined);
  assert.ok(yet.buildFrame);
  assert.ok(none.buildFrame);
});

test('what is asked while the document still opens is asked again', async () => {
  const v = viewer({ sides: { sheets: [23], left: 60, right: 530 }, refused: 2 }), div = v.page(3, { commands: [body] });
  for (let i = 0; i < 8; i++) await settled();
  assert.equal(v.asked.length, 3);
  assert.ok(div.buildFrame?.style.clipPath.includes(`${58 / 595 * 100}%`), 'the paper beside its text too');
});
