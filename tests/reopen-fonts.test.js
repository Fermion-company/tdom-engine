import { test } from 'node:test';
import assert from 'node:assert/strict';
import { primeOpeningFonts } from '../engine/checkpoint/reopen-fonts.js';

function fixture() {
  const cache = new Map();
  const fonts = [{ name:'cmr10' }, { name:'cmsy7' }, { name:'cmmi10' }];
  const calls = [];
  const entry = name => ({ pfb:name + '.pfb' });
  const lookup = (...files) => {
    calls.push(files);
    for (const file of files) cache.set(file, file.endsWith('.vf') ? '' : '/fonts/' + file);
  };
  return {fonts, calls, cache, entry, lookup};
}

test('opening legacy fonts share one lookup, with one entry per twin and no manifest reordering', () => {
  const {fonts, calls, cache, entry, lookup} = fixture();
  const galley = [...fonts, ...fonts, {name:'cmr8', file:'real.otf'}, {name:'other'}];
  primeOpeningFonts(galley, cache, entry, lookup);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 8);
  assert.equal(cache.get('cmr10.vf'), '');
  assert.equal(cache.get('cmsy7.pfb'), '/fonts/cmsy7.pfb');
  assert.equal(cache.get('latinmodern-math.otf'), '/fonts/latinmodern-math.otf');
  assert.equal(cache.get('cmr8.vf'), undefined);
  primeOpeningFonts(galley, cache, entry, lookup);
  assert.equal(calls.length, 1);
});

test('single or nonstandard fonts and unsafe map entries keep their individual lookups', () => {
  const {fonts, calls, cache, entry, lookup} = fixture();
  primeOpeningFonts([fonts[0], {name:'-help'}, {name:'cmsy7',file:'math.otf'}], cache, entry, lookup);
  primeOpeningFonts(fonts, cache, () => ({pfb:'../custom.pfb'}), lookup);
  assert.equal(calls.length, 0);
});

test('a partial batch cannot poison negative lookups or displace a known file', () => {
  const {fonts, cache, entry, lookup} = fixture();
  cache.set('cmr10.pfb', '/known');
  primeOpeningFonts(fonts, cache, entry, (...files) => {
    lookup(...files);
    cache.set('cmsy7.pfb', '');
  });
  assert.deepEqual([...cache], [['cmr10.pfb', '/known']]);
});

test('a bounded batch gives up on a long command line before running it', () => {
  const {fonts, calls, cache, entry, lookup} = fixture();
  primeOpeningFonts(fonts, cache, entry, lookup, 10);
  assert.equal(calls.length, 0);
});
