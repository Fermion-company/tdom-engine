// web/kkbeamer/ is a copy. Its source is viewer/ in kkbeamer, a repository
// that is not public, so this compares the copy with the sums the sync tool
// wrote beside it and needs nothing else. kkbeamer's own check
// (tools/tex64-sync.mjs --check) compares the two repositories.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const DIR = new URL('../web/kkbeamer/', import.meta.url);

test('the copy of the kkbeamer player is what its source made', () => {
  const { sha256 } = JSON.parse(readFileSync(new URL('SOURCE.json', DIR), 'utf8'));
  const copy = Object.fromEntries(readdirSync(DIR)
    .filter((name) => name !== 'SOURCE.json' && !name.startsWith('.'))
    .map((name) => [name, createHash('sha256').update(readFileSync(new URL(name, DIR))).digest('hex')]));
  assert.deepEqual(copy, sha256,
    'web/kkbeamer/ was changed here. Change viewer/ in kkbeamer and run its tools/tex64-sync.mjs.');
});
