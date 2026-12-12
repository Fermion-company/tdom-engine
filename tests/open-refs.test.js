import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { CanonicalRenderer } from '../engine/checkpoint/canonical.js';
import { LabelTable } from '../engine/checkpoint/label-table.js';
import { buildJobBlockBody } from '../engine/checkpoint/job-body.js';
import { resolvedInGalley } from '../engine/checkpoint/util/galley.js';

const line = String.raw`\newlabel{eq:a}{{2.1}{7}{}{equation.2.1}{}}`;
const job = (labelTable) => buildJobBlockBody({
  block: { id: 'p', text: String.raw`See \ref{eq:a}.` }, idx: 0, ck: {}, labelTable,
});

test('a numeric hint resolves a forward reference only when the resident confirms it', () => {
  const table = new LabelTable();
  table.beginHints(line);
  const { refSnapshot, body } = job(table);
  assert.equal(table.has('eq:a'), false);
  assert.equal(table.ever.has('eq:a'), false);
  assert.match(body.toString(), /r@eq:a\}\{\{2\.1\}\{1\}\}/);
  const block = { galley: { tdomRefVals: refSnapshot } };
  assert.equal(resolvedInGalley(block, 'eq:a', table), false);
  table.set('eq:a', '2.1');
  table.finishHints(new Map([['eq:a', 1]]));
  assert.equal(resolvedInGalley(block, 'eq:a', table), true);
  table.delete('eq:a');
  assert.equal(job(table).refSnapshot['eq:a'], undefined);
});

test('an absent, moved or multiply defined label rejects the hinted walk and drops its hints', () => {
  for (const [count, value] of [[0, undefined], [1, '9'], [2, '2.1']]) {
    const table = new LabelTable();
    table.beginHints(line);
    job(table);
    if (count) table.set('eq:a', value);
    assert.throws(() => table.finishHints(new Map([['eq:a', count]])), /unconfirmed/);
    assert.equal(job(table).refSnapshot['eq:a'], value);
  }
});

test('duplicate labels, commands and nonnumeric fields are never injected from aux', () => {
  for (const aux of [line + '\n' + line, line.replace('2.1', '\\foo'), line.replace('{7}', '{iv}'), 'other']) {
    const table = new LabelTable();
    table.beginHints(aux);
    assert.equal(job(table).refSnapshot['eq:a'], undefined);
    table.finishHints(new Map());
  }
});

test('an aux label without a literal definition stays with the ordinary walk', () => {
  const table = new LabelTable();
  table.beginHints(line, false, [{ text: String.raw`See \ref{eq:a}.\label{other}` }]);
  assert.equal(job(table).refSnapshot['eq:a'], undefined);
  table.finishHints(new Map());
});

test('a page reference cannot use a label number as its page', () => {
  const labelTable = new LabelTable();
  labelTable.beginHints(line);
  for (const text of [String.raw`Page \pageref{eq:a}.`, String.raw`See \ref{eq:a} on page \pageref{eq:a}.`]) {
    const { refSnapshot } = buildJobBlockBody({ block: { id: 'p', text }, idx: 0, ck: {}, labelTable });
    assert.equal(refSnapshot['eq:a'], undefined);
  }
  labelTable.finishHints(new Map());
});

test('the same preamble can seed a compile but only the same root can hint a JOB', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-open-refs-'));
  const options = { workDir: path.join(dir, 'canonical'), docDir: dir };
  const source = String.raw`\documentclass{article}
\begin{document}
See \ref{topic}.
\section{One}\label{topic}
\end{document}`;
  try {
    const first = new CanonicalRenderer(options);
    try {
      first.restoreProjectSeeds('main.tex', source);
      await first.ensure(source, 1);
    } finally { first.dispose(); }
    for (const text of [source, source.replace('One', 'Two')]) {
      const next = new CanonicalRenderer(options);
      try {
        let hints = null;
        const placed = next.restoreProjectSeeds('main.tex', text, { onSameInputs: (aux) => { hints = aux; } });
        assert.equal(placed, true);
        if (text === source) assert.match(hints, /\\newlabel\{topic\}/);
        else assert.equal(hints, null);
      } finally { next.dispose(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('hyperref uses five fields and checks the destination without replaying the title', () => {
  const labelTable = new LabelTable();
  labelTable.beginHints(line.replace('{}', '{A \\textbf{title}}'), true);
  const { body } = buildJobBlockBody({
    block: { id: 'p', text: String.raw`See \eqref{eq:a}.` }, idx: 0, ck: {}, labelTable, geometry: { hyperref: 1 },
  });
  assert.ok(body.toString().includes('{{2.1}{1}{}{equation.2.1}{}}'));
  assert.doesNotMatch(body.toString(), /title/);
  labelTable.set('eq:a', '2.1');
  assert.throws(() => labelTable.finishHints(new Map([['eq:a', 1]]), new Map([['eq:a', 'other']])), /unconfirmed/);
});

for (const kind of ['input', 'include', 'mismatch', 'Build', 'index']) {
  test(`the opening walk checks a forward reference from ${kind}`, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tdom-open-split-'));
    const workDir = path.join(dir, 'work');
    const file = path.join(dir, 'main.tex');
    const child = path.join(dir, 'part.tex');
    const index = kind === 'index';
    const source = String.raw`\documentclass{article}
${index ? String.raw`\usepackage{makeidx}\makeindex` : ''}
\usepackage{hyperref}
\begin{document}
Marker see \ref{topic} here.

\input{part}

${index ? String.raw`Item\index{item}

\printindex` : ''}
\end{document}`.replace('\\input', kind === 'include' ? '\\include' : '\\input');
    writeFileSync(file, source);
    writeFileSync(child, String.raw`\section{One \textbf{title}}\label{topic}`);
    const options = { docDir: dir, workDir: path.join(workDir, 'canonical') };
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const first = new CanonicalRenderer(options);
    try {
      first.restoreProjectSeeds(file, source);
      await first.ensure(source, 1);
    } finally { first.dispose(); }
    const cache = path.join(options.workDir, 'aux-seeds');
    const saved = path.join(cache, readdirSync(cache)[0]);
    const stored = JSON.parse(readFileSync(saved, 'utf8'));
    assert.ok(stored.refs.inputs.some(([name]) => name.endsWith('part.tex')));
    if (index) assert.ok(stored.refs.inputs.some(([name]) => name.endsWith('canon.ind')));
    if (kind === 'mismatch') {
      stored.seeds.aux = stored.seeds.aux.replace('topic}{{1}', 'topic}{{9}');
      writeFileSync(saved, JSON.stringify(stored));
    }
    const seen = [];
    const finish = LabelTable.prototype.finishHints;
    const checked = t.mock.method(LabelTable.prototype, 'finishHints', function (...args) {
      seen.push(this.used.get('topic')?.value);
      return finish.apply(this, args);
    });
    const engine = new CheckpointEngine({ docDir: dir, workDir });
    try {
      const openOptions = kind === 'Build' ? { canonicalBaseline: false, buildAux: stored.seeds.aux } : {};
      if (kind === 'Build') rmSync(saved);
      await engine.open(source, file, openOptions);
      assert.equal(engine.mode, 'structured');
      assert.deepEqual(seen, [kind === 'mismatch' ? '9' : '1']);
      const error = checked.mock.calls[0].error;
      if (kind === 'mismatch') assert.match(error.message, /unconfirmed opening reference/);
      else assert.equal(error, undefined);
      const marker = engine.blocks.find((block) => block.text.includes('Marker'));
      assert.equal(marker.galley.tdomRefVals.topic, '1');
      assert.equal(engine.labelTable.hints, null);
    } finally { await engine.close(); }
    // The baseline may already have replaced the cache. Check the very
    // same record that supplied this walk, including an overlay change.
    writeFileSync(saved, JSON.stringify(stored));
    const overlayDir = mkdtempSync(path.join(dir, 'overlay-'));
    const changed = kind === 'input' ? path.join(overlayDir, 'part.tex') : child;
    writeFileSync(changed, 'Different.');
    const next = new CanonicalRenderer({ ...options, overlayDir });
    try {
      next.restoreProjectSeeds(file, source, { onSameInputs: () => assert.fail('changed input') });
    } finally { next.dispose(); }
  });
}
