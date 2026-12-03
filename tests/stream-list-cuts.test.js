// A page's display list travels on a stream that takes cuts as its change
// from the list sent before (server.js streamListJson, web/app.js
// resolveStreamLists). tex64-internal #140: the first keystroke after an
// opening re-sets lines in the middle of a page and adds the folio the
// opening held back at its end; a change at one place only could not say
// that, and the whole list went. Both ends of the transaction run here, the
// server's and the viewer's own code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SERVER = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const APP = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const serverPart = SERVER.slice(SERVER.indexOf('const commandJson = new WeakMap();'), SERVER.indexOf('/**\n * A payload'));
const { streamListJson } = Function(`${serverPart}; return { streamListJson };`)();
const outlines = APP.slice(APP.indexOf('const outlinePaths = new Map();'), APP.indexOf('\n}\n', APP.indexOf('function rememberOutlines(')) + 3);
const appPart = APP.slice(APP.indexOf('const streamLists = new Map();'), APP.indexOf('\n}\n', APP.indexOf('function resolveStreamLists(')) + 3);

function stream() {
  const sent = new Map();
  const { resolveStreamLists } = Function(`${outlines}\n${appPart}; return { resolveStreamLists };`)();
  return (page, commands) => {
    const text = streamListJson(sent, { page, commands });
    const dl = { page, commands: JSON.parse(text) };
    const form = Array.isArray(dl.commands.all) ? 'all' : dl.commands.ops ? 'ops' : 'cut';
    assert.equal(resolveStreamLists({ kind: 'patches', patches: [{ type: 'replace-page', displayList: dl }] }), true);
    assert.deepEqual(dl.commands, JSON.parse(JSON.stringify(commands)), 'put together, the list is the one sent');
    return { form, commands: dl.commands, bytes: text.length };
  };
}

const line = (k, text = `line ${k}`) => ({ op: 'glyphs', src: 'b1', x: 10, y: 100 + 12 * k, text });

test('a list changed in the middle and at its end travels as its two changes', () => {
  const send = stream();
  const first = Array.from({ length: 200 }, (_, k) => line(k));
  const sent = send(1, first);
  assert.equal(sent.form, 'all', 'the first list of a page travels whole');
  // a paragraph re-set in the middle, the folio added at the end
  const next = first.map((c, k) => (k >= 80 && k < 84 ? line(k, `edited ${k}`) : { ...c }));
  next.push({ op: 'folio', src: '_hf', x: 300, y: 760, text: '1' });
  const got = send(1, next);
  assert.equal(got.form, 'ops');
  const kept = got.commands.filter((c) => sent.commands.includes(c)).length;
  assert.equal(kept, 196, 'every unchanged command is the one held');
  assert.ok(got.bytes < JSON.stringify(next).length / 10, `${got.bytes} bytes`);
});

test('one changed place still travels as head, tail and middle; a list with nothing in common whole', () => {
  const send = stream();
  const first = Array.from({ length: 50 }, (_, k) => line(k));
  send(2, first);
  const one = first.map((c, k) => (k === 20 ? line(k, 'changed') : { ...c }));
  assert.equal(send(2, one).form, 'cut');
  const other = Array.from({ length: 50 }, (_, k) => line(k, `other ${k}`));
  assert.equal(send(2, other).form, 'all');
  // changes at the start and at the end of the page around a kept middle
  const ends = other.map((c, k) => (k < 3 || k > 46 ? line(k, `ends ${k}`) : { ...c }));
  assert.equal(send(2, ends).form, 'ops', 'its two ends changed: the middle is kept');
  const twice = ends.map((c, k) => (k === 10 || k === 40 ? line(k, `twice ${k}`) : { ...c }));
  twice.splice(25, 0, line(99, 'inserted'));
  const got = send(2, twice);
  assert.ok(['cut', 'ops'].includes(got.form), got.form);
});

test('a change put on a list the viewer does not hold is refused', () => {
  const { resolveStreamLists } = Function(`${outlines}\n${appPart}; return { resolveStreamLists };`)();
  const forged = { kind: 'patches', patches: [{ type: 'replace-page', displayList: { page: 3, commands: { n: 2, base: 1, of: 4, ops: [2, -1, [{ op: 'glyphs' }], 1] } } }] };
  assert.equal(resolveStreamLists(forged), false);
});
