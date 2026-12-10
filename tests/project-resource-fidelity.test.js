import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandIncludes, includeOnlyFromSource } from '../engine/checkpoint/include-expander.js';
import { applyFidelity } from '../engine/checkpoint/fidelity-gate.js';
import { segmentBody } from '../engine/segmenter.js';
import { describeExternalBibliography, prepareExternalBibliography } from '../engine/project-bibliography.js';
import { originalSearchInput, resolveProjectInput, withProjectInputs } from '../engine/project-inputs.js';
import { buildJobBlockBody } from '../engine/checkpoint/job-body.js';
import { chunkTargets } from '../engine/checkpoint/chunk-targets.js';

const bibtexAvailable = await promisify(execFile)('bibtex', ['--version'], { timeout: 15_000 }).then(
  () => true,
  () => false
);

test('standalone include inherits nested image fidelity and watches both files', () => {
  const docDir = mkdtempSync(path.join(tmpdir(), 'tdom-project-assets-'));
  const sections = path.join(docDir, 'sections');
  const figures = path.join(docDir, 'figures');
  mkdirSync(sections);
  mkdirSync(figures);
  const child = path.join(sections, 'intro.tex');
  const image = path.join(figures, 'sample.png');
  writeFileSync(child, String.raw`\section{Intro}
\includegraphics{../figures/sample.png}
`);
  writeFileSync(image, 'fake-png-for-resource-discovery');
  const watched = new Set();
  try {
    const segs = expandIncludes(segmentBody('\\include{sections/intro}\n', 0), 0, {
      docDir,
      workDir: docDir,
      includes: new Map(),
      diagnostics: [],
      watchInclude: (full) => watched.add(full),
    });
    assert.equal(segs.length, 1, 'include boundaries stay attached to real chapter content');
    assert.equal(segs[0].includeStart, true);
    assert.equal(segs[0].includeEnd, true);
    assert.doesNotMatch(segs[0].text, /\\clearpage/);
    assert.equal(segs[0].externalGraphics, true, 'nested image marks only the owning chapter block exact');
    assert.equal(segs[0].file, child, 'expanded chapter keeps its real source identity');
    assert.deepEqual(segs[0].sourceStart, { line: 1, column: 1 });
    assert.deepEqual(segs[0].sourceEnd, { line: 3, column: 1 });
    assert.ok(watched.has(child), 'included TeX source is watched');
    assert.ok(watched.has(image), 'nested image asset is watched');

    const block = { id: 'b1', text: segs[0].text, externalGraphics: segs[0].externalGraphics };
    applyFidelity(block, { items: [] }, { fonts: new Map(), fidelityDemoted: new Map() });
    assert.equal(block.fidelity.level, 'exact-preview-required');
    assert.equal(block.needsRender, true);
  } finally {
    rmSync(docDir, { recursive: true, force: true });
  }
});

test('a file read by a chapter is traced under the chapter: one level down, in the chapter\'s unit of the root', () => {
  const docDir = mkdtempSync(path.join(tmpdir(), 'tdom-nested-trace-'));
  mkdirSync(path.join(docDir, 'chapters'));
  const file = (name) => path.join(docDir, 'chapters', `${name}.tex`);
  writeFileSync(file('one'), 'One.\n');
  writeFileSync(file('two'), '\\chapter{Two}\n\nText.\n\n\\input{chapters/two-a}\n\nMore.\n\n\\input{chapters/two-b}\n');
  writeFileSync(file('two-a'), 'Section A.\n\n\\input{chapters/two-a-i}\n');
  writeFileSync(file('two-a-i'), 'Deeper.\n');
  writeFileSync(file('two-b'), 'Section B.\n');
  writeFileSync(file('three'), 'Three.\n\n\\input{chapters/three-a}\n');
  writeFileSync(file('three-a'), 'Section of three.\n');
  try {
    for (const command of ['include', 'input']) {
      const includeTrace = [];
      expandIncludes(segmentBody(`Before.\n\n\\${command}{chapters/one}\n\n\\${command}{chapters/two}\n\n\\${command}{chapters/three}\n`, 0), 0, {
        docDir, workDir: docDir, file: 'main.tex', includes: new Map(), diagnostics: [], watchInclude: () => {}, includeTrace,
        source: `Before.\n\n\\${command}{chapters/one}\n\n\\${command}{chapters/two}\n\n\\${command}{chapters/three}\n`,
      });
      const read = (name) => {
        const reads = includeTrace.filter((entry) => entry.actualPath === file(name));
        assert.equal(reads.length, 1, `${name} is read once (${command})`);
        return [reads[0].command, reads[0].depth, reads[0].rootUnit, reads[0].parentFile];
      };
      const main = path.join(docDir, 'main.tex');
      assert.deepEqual(read('two'), [command, 0, 3, main]);
      assert.deepEqual(read('two-a'), ['input', 1, 3, file('two')], `a section of the chapter (${command})`);
      assert.deepEqual(read('two-a-i'), ['input', 2, 3, file('two-a')], `and a file that section reads (${command})`);
      assert.deepEqual(read('two-b'), ['input', 1, 3, file('two')]);
      assert.deepEqual(read('three-a'), ['input', 1, 4, file('three')]);
    }
  } finally {
    rmSync(docDir, { recursive: true, force: true });
  }
});

test('a cached chapter follows a replaced image on the root graphics search path', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-chapter-graphic-'));
  const child = path.join(dir, 'one.tex'), figures = path.join(dir, 'figures'), image = path.join(figures, 'plot.png');
  mkdirSync(figures);
  writeFileSync(child, String.raw`A figure \includegraphics{plot.png}.`);
  const context = { source: String.raw`\graphicspath{{figures/}}`, file: 'main.tex', docDir: dir,
    workDir: dir, includes: new Map(), resources: new Map(), diagnostics: [], watchInclude() {} };
  const expand = () => expandIncludes(segmentBody('\\include{one}\n', 0), 0, context)[0];
  try {
    writeFileSync(image, 'first');
    const initial = expand();
    writeFileSync(image, 'a different plot');
    const updated = expand();
    assert.notEqual(initial.hash, updated.hash);
    assert.deepEqual(initial.sourceStart, updated.sourceStart);
    assert.equal(expand().hash, updated.hash);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source-level graphics force their owning floats onto exact TeX chunks', () => {
  const block = {
    id: 'b1',
    text: String.raw`\begin{figure}\includegraphics{plot.pdf}\end{figure}`,
    externalGraphics: true,
  };
  const galley = {
    w: 300,
    h: 10,
    d: 0,
    items: [],
    floats: [{ n: 7, w: 200, h: 120, d: 0, items: [], gfx: false }],
  };
  block.galley = galley;
  applyFidelity(block, galley, { fonts: new Map(), fidelityDemoted: new Map() });
  assert.deepEqual(block.fidelity.floats.get(7), { exact: true, noBridge: true });
  assert.ok(chunkTargets(block).some((target) => target.key === 'b1#7'));
});

test('a changed source block drops citation dependencies removed from its stale galley', () => {
  const block = {
    id: 'b1',
    text: String.raw`Now cite \cite{new}.`,
    sourceChanged: true,
    galley: { refs: ['cite:old'] },
  };
  const result = buildJobBlockBody({
    block,
    idx: 0,
    blocks: [block],
    ck: { vstale: false },
    override: null,
    labelTable: new Map([['cite:old', '1'], ['cite:new', '2']]),
    hrefTable: new Map(),
    geometry: {},
    volatilePrelude: () => '',
  });
  assert.deepEqual(Object.keys(result.refSnapshot), ['cite:new']);
});

test('unsaved project overlays shadow child TeX and bibliography without copying the project', () => {
  const docDir = mkdtempSync(path.join(tmpdir(), 'tdom-project-overlay-'));
  const overlayDir = mkdtempSync(path.join(tmpdir(), 'tdom-overlay-bytes-'));
  mkdirSync(path.join(docDir, 'sections'));
  mkdirSync(path.join(overlayDir, 'sections'));
  writeFileSync(path.join(docDir, 'sections', 'intro.tex'), String.raw`Saved text \cite{saved}.`);
  writeFileSync(path.join(overlayDir, 'sections', 'intro.tex'), String.raw`Unsaved text \cite{draft}.`);
  writeFileSync(path.join(docDir, 'refs.bib'), '@book{saved,title={Saved}}');
  writeFileSync(path.join(overlayDir, 'refs.bib'), '@book{draft,title={Draft}}');
  const source = String.raw`\documentclass{article}
\begin{document}
\include{sections/intro}
\bibliographystyle{plain}
\bibliography{refs}
\end{document}`;
  try {
    const child = resolveProjectInput('sections/intro', { docDir, overlayDir, extensions: ['.tex'] });
    assert.equal(child?.actualPath, path.join(docDir, 'sections', 'intro.tex'));
    assert.equal(child?.readPath, path.join(overlayDir, 'sections', 'intro.tex'));
    assert.equal(child?.overlay, true);
    const descriptor = describeExternalBibliography(source, docDir, overlayDir);
    assert.deepEqual(descriptor?.citations, ['draft'], 'citation scan consumes the unsaved child');
    assert.deepEqual(descriptor?.files, [path.join(docDir, 'refs.bib')], 'source identity stays in the real project');
    const env = withProjectInputs({ TEXINPUTS: 'system' }, { docDir, overlayDir });
    assert.ok(env.TEXINPUTS.startsWith(`${overlayDir}${path.delimiter}${docDir}${path.delimiter}`));
    assert.equal(existsSync(path.join(overlayDir, 'main.tex')), false, 'unchanged project files are never mirrored');
  } finally {
    rmSync(docDir, { recursive: true, force: true });
    rmSync(overlayDir, { recursive: true, force: true });
  }
});

test('a nested manuscript selects its own inputs ahead of a workspace overlay', () => {
  const docDir = mkdtempSync(path.join(tmpdir(), 'tdom-nested-manuscript-'));
  const sourceDir = path.join(docDir, 'chapters');
  const overlayDir = path.join(docDir, 'overlay');
  const context = { docDir, sourceDir, overlayDir };
  try {
    mkdirSync(sourceDir);
    mkdirSync(path.join(overlayDir, 'chapters'), { recursive: true });
    const local = path.join(sourceDir, 'format.sty');
    const draft = path.join(overlayDir, 'format.sty');
    writeFileSync(draft, 'outer draft');
    const missing = [];
    assert.equal(resolveProjectInput('format.sty', { ...context, onMissing: f => missing.push(f) }).readPath, draft);
    assert.deepEqual(missing, [local]);
    writeFileSync(local, 'local saved');
    assert.equal(resolveProjectInput('format.sty', context).readPath, local);
    const localDraft = path.join(overlayDir, 'chapters', 'format.sty');
    writeFileSync(localDraft, 'local draft');
    assert.equal(resolveProjectInput('format.sty', context).readPath, localDraft);
    const search = withProjectInputs({}, { ...context, recursive: true });
    assert.deepEqual(search.TEXINPUTS.split(path.delimiter).slice(0, 4),
      [path.dirname(localDraft), sourceDir, overlayDir, docDir]);
  } finally {
    rmSync(docDir, { recursive: true, force: true });
  }
});

test('external BibTeX materializes the cited entries for resident and canonical TeX', {
  skip: bibtexAvailable ? false : 'bibtex not installed',
}, async () => {
  const docDir = mkdtempSync(path.join(tmpdir(), 'tdom-external-bib-'));
  const workDir = path.join(docDir, 'work');
  const canonicalWorkDir = path.join(docDir, 'canonical');
  const source = String.raw`\documentclass{article}
\begin{document}
See \cite{knuth1984}.
\bibliographystyle{plain}
\bibliography{refs}
\end{document}`;
  writeFileSync(path.join(docDir, 'refs.bib'), String.raw`@book{knuth1984,
  title={The TeXbook},
  author={Knuth, Donald E.},
  year={1984},
  publisher={Addison-Wesley}
}`);
  try {
    const descriptor = describeExternalBibliography(source, docDir);
    assert.deepEqual(descriptor?.citations, ['knuth1984']);
    const result = await prepareExternalBibliography({
      source,
      descriptor,
      docDir,
      documentFile: 'main.tex',
      workDir,
      canonicalWorkDir,
    });
    assert.equal(result.prepared, true);
    for (const file of [path.join(workDir, 'driver.bbl'), path.join(canonicalWorkDir, 'canon.bbl')]) {
      const bbl = readFileSync(file, 'utf8');
      assert.match(bbl, /\\bibitem\{knuth1984\}/);
      assert.match(bbl, /The TeXbook/);
    }
  } finally {
    rmSync(docDir, { recursive: true, force: true });
  }
});

test('a regenerated bibliography replaces driver.bbl and canon.bbl by rename, not in place', {
  skip: bibtexAvailable ? false : 'bibtex not installed',
}, async () => {
  const docDir = mkdtempSync(path.join(tmpdir(), 'tdom-bib-rename-'));
  const workDir = path.join(docDir, 'work');
  const canonicalWorkDir = path.join(docDir, 'canonical');
  const sourceFor = (key) => String.raw`\documentclass{article}
\begin{document}
See \cite{${key}}.
\bibliographystyle{plain}
\bibliography{refs}
\end{document}`;
  writeFileSync(path.join(docDir, 'refs.bib'), String.raw`@book{knuth1984,
  title={The TeXbook},
  author={Knuth, Donald E.},
  year={1984},
  publisher={Addison-Wesley}
}
@book{lamport1994,
  title={LaTeX: A Document Preparation System},
  author={Lamport, Leslie},
  year={1994},
  publisher={Addison-Wesley}
}`);
  const prepare = (key) => {
    const source = sourceFor(key);
    return prepareExternalBibliography({
      source,
      descriptor: describeExternalBibliography(source, docDir),
      docDir,
      documentFile: 'main.tex',
      workDir,
      canonicalWorkDir,
    });
  };
  const files = [path.join(workDir, 'driver.bbl'), path.join(canonicalWorkDir, 'canon.bbl')];
  const fds = [];
  try {
    assert.equal((await prepare('knuth1984')).prepared, true);
    // A reader that opened the old file (the canonical compile, the resident
    // driver) must keep reading the old bytes while the new list is written.
    for (const file of files) fds.push(openSync(file, 'r'));
    assert.equal((await prepare('lamport1994')).prepared, true);
    for (const [i, file] of files.entries()) {
      assert.match(readFileSync(fds[i], 'utf8'), /\\bibitem\{knuth1984\}/, `${path.basename(file)} was rewritten in place`);
      const now = readFileSync(file, 'utf8');
      assert.match(now, /\\bibitem\{lamport1994\}/);
      assert.doesNotMatch(now, /knuth1984/);
    }
    for (const dir of [workDir, canonicalWorkDir]) {
      assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'no temp file is left behind');
    }
  } finally {
    for (const fd of fds) closeSync(fd);
    rmSync(docDir, { recursive: true, force: true });
  }
});

test('includeonly excludes unselected chapters from the provisional source DOM', () => {
  const docDir = mkdtempSync(path.join(tmpdir(), 'tdom-include-only-'));
  try {
    writeFileSync(path.join(docDir, 'one.tex'), 'One.\n');
    writeFileSync(path.join(docDir, 'two.tex'), 'Two.\n');
    const includeOnly = includeOnlyFromSource(String.raw`\includeonly{one.tex}`);
    const segs = expandIncludes(segmentBody('\\include{one}\n\\include{two}\n', 0), 0, {
      docDir,
      workDir: docDir,
      includes: new Map(),
      includeOnly,
      diagnostics: [],
      watchInclude: () => {},
    });
    assert.equal(segs.length, 1);
    assert.equal(segs[0].file, path.join(docDir, 'one.tex'));
  } finally {
    rmSync(docDir, { recursive: true, force: true });
  }
});

test('Kpathsea reads a nested project with literal search separators and preserves its source identity', async t => {
  const base = mkdtempSync(path.join(tmpdir(), 'tdom-literal-paths-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const docDir = path.join(base, '修士;論文');
  const sourceDir = path.join(docDir, '本文 {最終,予備}');
  const overlayDir = path.join(base, '未保存;原稿');
  mkdirSync(sourceDir, { recursive: true });
  const draftDir = path.join(overlayDir, path.basename(sourceDir));
  mkdirSync(draftDir, { recursive: true });
  const name = 'tdom-local.tex';
  writeFileSync(path.join(docDir, name), 'outer');
  writeFileSync(path.join(sourceDir, name), 'local');
  const env = withProjectInputs(process.env, { docDir, sourceDir, overlayDir, recursive: true });
  const lookup = async () => {
    const { stdout } = await promisify(execFile)('kpsewhich', [name], { env, cwd: base });
    return path.resolve(base, stdout.trim());
  };
  let found;
  try { found = await lookup(); } catch (e) {
    if (e.code === 'ENOENT') return t.skip('kpsewhich not installed');
    throw e;
  }
  assert.equal(originalSearchInput(found), path.join(sourceDir, name));
  assert.equal(readFileSync(found, 'utf8'), 'local');
  writeFileSync(path.join(draftDir, name), 'draft');
  found = await lookup();
  assert.equal(originalSearchInput(found), path.join(draftDir, name));
  assert.equal(readFileSync(found, 'utf8'), 'draft');
});
