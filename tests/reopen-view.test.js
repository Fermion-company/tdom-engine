import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

function viewer() {
  let observer, decoding;
  const element = tag => ({ tag, attrs: {}, children: [],
    setAttribute(k, v) { this.attrs[k] = v; },
    append(node) { this.children.push(node); },
  });
  const page = { dataset: { page: '2' }, classList: { remove() {}, add() {} }, querySelector: () => page.svg,
    append(svg) { page.svg = svg; svg.replaceWith = next => page.append(next); svg.remove = () => { page.svg = null; }; } };
  const window = {};
  vm.runInNewContext(readFileSync(new URL('../web/reopen.js', import.meta.url), 'utf8'), {
    window, URLSearchParams, document: { createElementNS: (_, tag) => element(tag) },
    IntersectionObserver: class { constructor(callback) { observer = callback; } observe() {} disconnect() {} },
    Image: class { decode() { return new Promise(resolve => { decoding = resolve; }); } },
    fetch: async () => ({ ok: true, json: async () => ({ image: 'fake' }) }),
  });
  const sheet = (seq, text) => ({ stream: 'a', epoch: 2, rev: 5, pageCount: 3, seq, w: 100, h: 200,
    patches: text == null ? [] : [{ page: 2, rows: [{ x: 5, y: 12, width: 40, height: 9, text,
      bottom: 180, delta: 0, paths: ['M 0 0 L 1 1 Z'], glyphs: [...text].map((_, i) => [0, 5 + i, 18]) }] }] });
  const v = new window.TdomReopenView(sheet(0), () => page, () => {});
  const visible = on => observer([{ target: page, isIntersecting: on }]);
  return { v, page, sheet, visible, async decode() { await new Promise(resolve => setImmediate(resolve)); decoding(); await Promise.resolve(); } };
}

test('loading a background cannot bring back a superseded keystroke', async () => {
  const { v, page, sheet, visible, decode } = viewer();
  visible(true);
  v.update(sheet(1, '一'));
  v.update(sheet(2, '一二'));
  assert.ok(!page.svg);
  await decode();
  assert.equal(page.svg.children.at(-1).textContent, '一二');
  const latest = page.svg;
  v.update(sheet(1, '一'));
  v.update({ ...sheet(3, 'old'), epoch: 1 });
  v.update({ ...sheet(4, 'other'), stream: 'b' });
  assert.equal(page.svg, latest);
  v.update(sheet(3, '一'));
  assert.equal(page.svg.children.length, 4);
  assert.equal(page.svg.children.at(-1).textContent, '一');
  v.update(sheet(4));
  assert.equal(page.svg.children.length, 1);
  visible(false);
  assert.equal(page.dataset.reopen, undefined);
  assert.equal(page.svg.children.length, 1);
  visible(true);
  assert.equal(page.dataset.reopen, '4');
});

test('completion while the sheet decodes leaves the resident page alone', async () => {
  const { v, page, sheet, visible, decode } = viewer();
  visible(true);
  v.update(sheet(1, 'new'));
  await new Promise(resolve => setImmediate(resolve));
  v.close();
  await decode();
  assert.ok(!page.svg);
});

test('unsupported input removes already visible ink and no older response can revive it', async () => {
  const { v, page, sheet, visible, decode } = viewer();
  visible(true);
  v.update(sheet(1, 'first'));
  await decode();
  assert.ok(page.svg);
  v.update({ ...sheet(2), patches: null });
  assert.equal(page.dataset.reopen, undefined);
  assert.deepEqual(page.svg.children.map(el => el.tag), ['image']);
  v.update(sheet(1, 'stale'));
  assert.deepEqual(page.svg.children.map(el => el.tag), ['image']);
  v.update(sheet(3, 'new'));
  assert.equal(page.svg.children.at(-1).textContent, 'new');
  v.close();
  assert.ok(!page.svg);
});

test('a stale source revision, duplicate page or out-of-page mask cannot paint', async () => {
  const { v, page, sheet, visible, decode } = viewer();
  visible(true);
  v.update(sheet(1, 'first'));
  await decode();
  v.update({ ...sheet(2, 'wrong'), rev: 6 });
  assert.equal(page.svg.children.at(-1).textContent, 'first');
  const duplicate = sheet(3, 'duplicate');
  duplicate.patches.push(...duplicate.patches);
  v.update(duplicate);
  assert.deepEqual(page.svg.children.map(c => c.tag), ['image']);
  assert.equal(page.dataset.reopen, undefined);
  const outside = sheet(4, 'outside');
  outside.patches[0].rows[0].x = 90;
  v.update(outside);
  assert.deepEqual(page.svg.children.map(c => c.tag), ['image']);
  assert.equal(page.dataset.reopen, undefined);
});

test('a reconnect revokes the old row even if its completed sheet is sent again', async () => {
  const { v, page, sheet, visible, decode } = viewer();
  visible(true);
  v.update(sheet(1, 'X'));
  await decode();
  v.revoke();
  v.update(sheet(1, 'X'));
  assert.equal(page.dataset.reopen, undefined);
  assert.deepEqual(page.svg.children.map(el => el.tag), ['image']);
  v.update(sheet(2, 'Y'));
  assert.equal(page.svg.children.at(-1).textContent, 'Y');
});

test('expiration revokes ink without advancing the source sequence', async () => {
  const { v, page, sheet, visible, decode } = viewer();
  visible(true);
  v.update(sheet(1, 'X'));
  await decode();
  v.update({ ...sheet(1), patches: null, revoked: true });
  v.update(sheet(1, 'X'));
  assert.equal(v.sheet.seq, 1);
  assert.equal(page.dataset.reopen, undefined);
  assert.equal(page.svg.children.length, 1);
});

test('switching documents surrenders the decoded backing without keeping its ink or owner', async () => {
  const { v, page, sheet, visible, decode } = viewer();
  visible(true);
  v.update(sheet(1, 'old'));
  await decode();
  v.close(true);
  assert.equal(page.reopenView, undefined);
  assert.equal(page.dataset.reopen, undefined);
  assert.deepEqual(page.svg.children.map(c => c.tag), ['image']);
  assert.equal(page.openingPaper, undefined);
  v.update(sheet(2, 'late'));
  assert.deepEqual(page.svg.children.map(c => c.tag), ['image']);
});

test('a cancelled decode can supply a clean page when the viewport returns', async () => {
  const { v, page, sheet, visible, decode } = viewer();
  visible(true);
  v.update(sheet(1, 'old'));
  await new Promise(resolve => setImmediate(resolve));
  visible(false);
  await decode();
  assert.equal(page.dataset.reopen, undefined);
  v.update({ ...sheet(2), patches: null });
  visible(true);
  assert.deepEqual(page.svg.children.map(c => c.tag), ['image']);
  assert.equal(page.dataset.reopen, undefined);
  v.update(sheet(3, 'current'));
  assert.equal(page.svg.children.at(-1).textContent, 'current');
});

test('do not reveal a viewport until its leading and trailing pages agree with observation', () => {
  const { v, page } = viewer();
  const shell = top => ({ getBoundingClientRect: () => ({ top, bottom: top + 200 }) });
  const pages = new Map([[1, shell(-190)], [2, page], [3, shell(230)]]);
  const covered = bottom => v.constructor.covers([[2, page]], { top: 0, bottom }, pages);
  assert.equal(covered(220), false);
  pages.set(1, shell(-210));
  assert.equal(covered(240), false);
  assert.equal(covered(220), true);
});

test('a hidden page hands its verified background to the resident while the final image is pending', async () => {
  const { v, page, sheet, visible, decode } = viewer();
  visible(true);
  v.update(sheet(1, 'X'));
  await decode();
  v.update({ ...sheet(2), patches: null });
  visible(false);
  const backing = v.take(true);
  assert.equal(backing.get(2), page.svg);
  assert.deepEqual(backing.get(2).children.map(n => n.tag), ['image']);
  v.close();
  assert.equal(page.svg, null);
  assert.equal(page.reopenView, undefined);
});

test('a paragraph without real paths never paints text, even after a decode', async () => {
  const { v, page, sheet, visible, decode } = viewer();
  visible(true);
  const incoming = sheet(1, 'unsupported');
  delete incoming.patches[0].rows[0].paths;
  v.update(incoming);
  await decode();
  assert.equal(page.dataset.reopen, undefined);
});

test('a taller paragraph clips the shifted image at the body edge', async () => {
  const { v, page, sheet, visible, decode } = viewer();
  visible(true);
  const incoming = sheet(1, 'ink');
  incoming.patches[0].rows[0].delta = 10;
  v.update(incoming);
  await decode();
  const el = tag => page.svg.children.find(e => e.tag === tag);
  assert.equal(el('svg').attrs.y, '31');
  assert.equal(el('svg').attrs.height, '149');
  assert.equal(el('svg').children[0].attrs.y, '10');
  assert.equal(el('text'), undefined);
  assert.equal(page.svg.children.filter(e => e.tag === 'path').length, 3);
});

test('a paragraph that exceeds the remaining budget still leaves clean paper', async () => {
  const {v, page, sheet, visible, decode} = viewer();
  visible(true);
  v.update(sheet(1, 'A'));
  await decode();
  v.limit = v.used() + 5;
  v.update(sheet(2, 'B'));
  assert.equal(page.dataset.reopen, undefined);
  assert.deepEqual(page.svg.children.map(c => c.tag), ['image']);
});
