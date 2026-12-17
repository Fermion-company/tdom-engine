import { test } from 'node:test';
import assert from 'node:assert/strict';
import { knownPrefix, knownJoins, knownBreaks } from '../engine/checkpoint/reopen-context.js';

test('unverified document state, aliases, children and incomplete groups are opaque', () => {
  const safe = '\\begin{document}\n\nPrior.\n\n';
  for (const body of ['\\spaceskip=18bp','\\xspaceskip=1pt','\\baselineskip 15pt','\\parshape=1',
    '\\clubpenalty=9', '\\large','\\unknown','\\input {child}', '\\include\n {child}', '\\input child',
    '\\begin {sloppypar}', '\\begin %\n{quote}', '{', '\\global\\let\\foo\\relax', '\\^^69nput{child}',
    '\\section{\\bad}', '\\begin{equation}\\bad\\end{equation}', '\\begin{verbatim}']) {
    assert.equal(knownPrefix(safe+body),false,body);
  }
  assert.ok(knownPrefix(safe+'% \\input {child}\r\n\\section{Example}\\label{x}\n\n'));
  assert.ok(knownPrefix(safe+'\\begin{verbatim}\n\\bad\n\\end{verbatim}\n\n'));
});
test('the old paragraph must witness spaces, Japanese boundaries and kinsoku', () => {
  for (const [a,b] of [['ABC','A BC'],['ABC','A　BC'],['AB文','A漢B文'],['言葉です。','言葉、です。'],
    ['言葉です。','言葉っです。'],['言葉です。','「言葉です。'],['abc x','abc  x']]) {
    assert.equal(knownJoins(a,b),false,b);
  }
  assert.ok(knownJoins('冒頭 語句です。','冒頭 別の語句です。'));
  const lines = (...x) => x.map(text=>({glyphs:[...text].map(text=>({text}))}));
  assert.equal(knownBreaks(lines('言葉','です。'),lines('言葉','。です')),false);
  assert.ok(knownBreaks(lines('言葉','です。'),lines('日本','語です。')));
});
