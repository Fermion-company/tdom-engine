// A sheet whose list does not describe its head or foot yet (display-list.js
// hfUnknown) shows them from the exact page it last had, until the list or
// the revision's own exact page brings them (web/app.js
// showRetainedFurniture). The reopened book's folio went for half a minute
// after the switch to the live paper. The viewer's own code runs here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const fn = (name) => {
  const start = app.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  const end = app.indexOf('\n}\n', start);
  return app.slice(start, end + 3);
};
const CODE = ['retainedFurnitureRects', 'showRetainedFurniture', 'awaitsRetainedFurniture', 'listFurniture', 'furnitureSlotOf', 'furnitureBandOf',
  'intersectPaperRects', 'subtractBodyInk', 'furnitureClipPath', 'commandDrawsInk'].map(fn).join('\n') +
  '\nconst furnitureLists = new WeakMap(); function chunkInkOpenings() { return [{}]; } function awaitsBuildFrame() { return false; }' +
  '\nthis.showRetainedFurniture = showRetainedFurniture; this.awaitsRetainedFurniture = awaitsRetainedFurniture;';

const geometry = { paperwidth: 595, paperheight: 842, topmargin: 0, headheight: 12, headsep: 18, textheight: 640, footskip: 30 };

function viewer() {
  const context = { geometry, canonical: { rev: 1 } };
  vm.runInNewContext(CODE, context);
  return context;
}

function page({ dl, rev = 1, img = true, final = false, paper = [595, 842], pending = null }) {
  const classes = new Set(final ? ['is-final'] : []);
  const style = new Map();
  return {
    provisionalDl: dl,
    dataset: img ? { canonPresentedRev: String(rev), canonPaperW: String(paper[0]), canonPaperH: String(paper[1]) }
      : pending ? { canonPending: pending } : {},
    classList: {
      contains: (name) => classes.has(name),
      toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); return on; },
    },
    style: { setProperty: (k, v) => style.set(k, v), removeProperty: (k) => style.delete(k) },
    querySelector: (selector) => (selector === ':scope > img.canon' && img ? {} : null),
    classes, styles: style,
  };
}

const body = { op: 'glyphs', x: 72, y: 200, size: 10, text: 'body', src: 'b1' };
const folio = { op: 'glyphs', x: 290, y: 800, size: 10, text: '91', src: '_hf', hfSlot: 'f' };

test('the head and foot the list does not describe come from the exact page the sheet last had', () => {
  const { showRetainedFurniture } = viewer();
  const div = page({ dl: { commands: [body], hfUnknown: 'hf' } });
  showRetainedFurniture(div);
  assert.ok(div.classes.has('retained-slots'));
  const clip = div.styles.get('--retained-slot-clip');
  assert.match(clip, /^polygon\(evenodd,/);
  // the head band ends where the body starts (72 + 12 + 18 = 102), the foot band starts where it ends (742)
  assert.ok(clip.includes(`${102 / 842 * 100}%`) && clip.includes(`${742 / 842 * 100}%`), clip);
});

test('a slot the list draws, or one it describes, is its own', () => {
  const { showRetainedFurniture } = viewer();
  const div = page({ dl: { commands: [body, folio], hfUnknown: 'hf' } });
  showRetainedFurniture(div);
  const clip = div.styles.get('--retained-slot-clip');
  assert.ok(clip.includes(`${102 / 842 * 100}%`) && !clip.includes(`${742 / 842 * 100}%`), 'only the head');
  const known = page({ dl: { commands: [body] } });
  showRetainedFurniture(known);
  assert.equal(known.classes.has('retained-slots'), false);
  assert.equal(known.styles.has('--retained-slot-clip'), false);
});

test('not over the exact page itself, nor from paper the engine says is out of date or of another size', () => {
  const { showRetainedFurniture } = viewer();
  const dl = { commands: [body], hfUnknown: 'hf' };
  for (const div of [page({ dl, final: true }), page({ dl, img: false }), page({ dl: { ...dl, hfSince: 3 }, rev: 2 }),
    page({ dl, paper: [612, 792] })]) {
    showRetainedFurniture(div);
    assert.equal(div.classes.has('retained-slots'), false);
  }
  const div = page({ dl: { ...dl, hfSince: 2 }, rev: 2 });
  showRetainedFurniture(div);
  assert.ok(div.classes.has('retained-slots'), 'what they are made from has not changed since that page');
});

test('body ink that reaches into a band is not covered by the old page', () => {
  const { showRetainedFurniture } = viewer();
  const div = page({ dl: { commands: [body], hfUnknown: 'f', bodyOverhang: [[100, 740, 50, 12]] } });
  showRetainedFurniture(div);
  const clip = div.styles.get('--retained-slot-clip');
  // the foot band is cut around the overhang: its left and right of it, and below it
  assert.ok(clip.includes(`${100 / 595 * 100}%`) && clip.includes(`${150 / 595 * 100}%`) && clip.includes(`${752 / 842 * 100}%`), clip);
});

test('the switch to the live paper waits for the exact page that is to show them while it decodes', () => {
  const { awaitsRetainedFurniture } = viewer();
  const dl = { commands: [body], hfUnknown: 'hf' };
  assert.equal(awaitsRetainedFurniture(page({ dl, img: false, pending: '/canonical/2.svg?c=1' })), true);
  assert.equal(awaitsRetainedFurniture(page({ dl, img: false })), false, 'no page on its way: nothing to wait for');
  assert.equal(awaitsRetainedFurniture(page({ dl })), false, 'already up');
  assert.equal(awaitsRetainedFurniture(page({ dl: { commands: [body] }, img: false, pending: '/canonical/2.svg?c=1' })), false,
    'the list describes its head and foot');
});
