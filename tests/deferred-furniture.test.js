import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const start = app.indexOf('function stageFurnitureSlot(');
const code = app.slice(start, app.indexOf('\n}', start) + 2);

test('a deferred sheet withdraws old ink now and decodes only the current band on approach', async () => {
  const decoded = [];
  const stage = vm.runInNewContext(`(${code})`, {
    document: { createElement: () => ({
      dataset: {}, remove() { this.removed = true; },
      querySelectorAll() { return [{ decode: () => decoded.push(this.chunk) }]; },
    }) },
    listFamilies: () => ({ text: [], outlined: [] }), injectFonts() {}, svgParts: () => [],
    appendChunkWindow(layer, cmd) { layer.chunk = cmd.chunk; },
  });
  const page = { append() {} };
  const head = paint => stage(page, 'h', { paint, commands: [{ op: 'chunk', chunk: paint }] }, [0, 0, 600, 800]);
  const old = head('old');
  page.canonDeferred = true;
  assert.equal(head('intermediate'), null);
  assert.ok(old.removed);
  assert.equal(head('latest'), null);
  assert.deepEqual(decoded, ['old']);

  page.canonDeferred = false;
  const latest = head('latest');
  assert.equal(head('latest'), latest);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(old.hidden, true);
  assert.equal(latest.hidden, false);
  assert.deepEqual(decoded, ['old', 'latest']);
});
