import {test} from 'node:test';
import assert from 'node:assert/strict';
import {referencePlan, recoverNumbers, listingInput} from '../engine/checkpoint/reopen-references.js';
import {paragraphRisk} from '../engine/checkpoint/reopen-paragraph.js';

const ref = '\\ref{sec:1}', eq = '\\eqref{sec:1}';
const recover = (line, printed, now = 'A'+line, ranges = [[0,0]]) =>
  recoverNumbers(referencePlan({line, now, ranges}), printed);

test('only printed numeric references become literal paragraph text', () => {
  const old = 'AA '+ref+' / '+eq+' B';
  const r = recover(old, 'AA2.1-4/(2.1-4)B');
  assert.equal(r.line, 'AA 2.1-4 / (2.1-4) B');
  assert.equal(r.now, 'AAA 2.1-4 / (2.1-4) B');
  assert.equal(recover(old, 'AA2.1-4/(2.1-5)B'), null);
  assert.equal(recover(old, 'AX2.1-4/(2.1-4)B'), null);
  assert.equal(recover(old, 'AA2.1-4/(2.1-4)Z'), null);
  assert.equal(recover('AA'+ref+'/'+ref,'AA1/2'), null);
  assert.equal(recover('AA'+ref+'1','AA11'), null);
  assert.equal(recover('AA'+ref+ref,'AA112'), null);
  for (const v of ['a','1b','??','(1)','-2','1.','１','1..2','1--2','1/2','1\\relax','1{2}','']) {
    assert.equal(recover('AB'+ref+'Z','AB'+v+'Z'),null,v);
  }
  for (const v of ['1','(a)','((3))','(3.)']) assert.equal(recover('AB'+eq,'AB'+v),null);
});

test('no reference substitution across an edit, even if the labels still match', () => {
  const line='AA'+ref+'BB'+eq+'CC';
  for (const now of ['AA'+eq+'BB'+ref+'CC',line+ref,line.replace(eq,''),line.replace(ref,eq),
    line.replace('sec:1','sec:2'),line.replace('sec:1','sec :1')]) {
    assert.equal(referencePlan({line,now,ranges:[[0,0]]}),null);
  }
  for(const ranges of [[[2,3]],[[5,5]],[[0,1],[line.length-3,line.length]],[[0,line.length]]]) {
    assert.equal(referencePlan({line,now:'A'+line,ranges}),null);
  }
  assert.ok(referencePlan({line,now:'AAA'+line.slice(2),ranges:[[2,2]]}));
});

test('other commands, arguments and unchecked document contexts are declined', () => {
  for (const bad of ['pageref{x}','cite{x}','autoref{x}','cref{x}','nameref{x}','hyperref{x}',
    'ref*{x}','ref[a]{x}','eqref*{x}','ref{x y}','ref {x}','ref{a\\b}','ref{}','ref{x%}']) {
    const line='AA\\'+bad;
    assert.ok(paragraphRisk({line,now:'A'+line,before:'\\begin{document}\n',offset:17,ranges:[[0,0]]}));
  }
  for(const setting of ['\\input {file}', '\\large', '\\input{file}', '\\unknown', '\\spaceskip=2em']) {
    const before='\\begin{document}\n'+setting+'\n\n';
    assert.ok(paragraphRisk({line:'AA'+ref,now:'AAA'+ref,before,offset:before.length,ranges:[[0,0]]}));
  }
});

test('only closed literal listings with a known setup can be submitted for scanner proof', () => {
  const pre='\\documentclass{book}\n\\usepackage{KKluaverb}\n\\begin{document}\n';
  const payload='\\KKcodeS\n\\large\n\\KKcodeE\n';
  assert.equal(listingInput(pre+payload),payload);
  for(const s of [pre+payload+'\\foo',pre+'\\KKvScanOff\n'+payload,pre+payload+'\\large',
    pre+payload+'\\input {x}',pre+payload+'\\KKcodeS',pre+payload.replace('\\large','x\\KKcodeE'),
    pre.replace('KKluaverb','other')+payload,pre.replace('\\begin','\\KKvScanOff\n\\begin')+payload]) {
    assert.equal(listingInput(s),null);
  }
});
