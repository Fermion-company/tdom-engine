// LuaTeX writes a form XObject (\saveboxresource, pgf's fadings under
// tcolorbox's `most`) as a sheet that opens with the page's number and closes
// with another. `synctex edit` reads the first sheet with the page's number,
// so every click on that page resolved into the form's source and Jump fell
// back to the paragraph (#149). Reverse sync reads a copy without them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CanonicalRenderer, writeSyncTeXWithoutForms } from '../engine/checkpoint/canonical.js';

const toolsAvailable = await Promise.all(['lualatex', 'pdftops', 'pdftotext', 'pdfinfo', 'synctex'].map(cmd =>
  promisify(execFile)(cmd, [cmd === 'lualatex' ? '--version' : '-v'], { timeout: 15_000 }).then(() => true, () => false)
)).then(results => results.every(Boolean));
const toolsOpts = toolsAvailable ? {} : { skip: 'LuaLaTeX/Poppler/SyncTeX tools not installed' };

const dirFor = (t, prefix) => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const header = ['SyncTeX Version:1', 'Input:1:/p/main.tex', 'Input:2:/p/fadings.code.tex',
  'Magnification:1000', 'Unit:1', 'X Offset:0', 'Y Offset:0', 'Content:'];
const form = (n, rows) => [`{${n}`, '[2,17:0,0:10,10,0', ...rows, ']', '}0'];
const page = (n, rows) => [`{${n}`, '[1,1:0,0:100,100,0', ...rows, ']', `}${n}`];

test('the copy leaves out every form sheet and keeps the rest byte for byte', async (t) => {
  const dir = dirFor(t, 'tdom-form-sheets-');
  // A form sheet long enough to span several 64 KiB inflated chunks.
  const long = Array.from({ length: 6000 }, (_, i) => `h2,${i}:0,0:1,1,0`);
  const kept = [
    ...header,
    ...page(1, ['(1,4:0,100:100,10,2', 'x1,4:50,100', ')']),
    '!120',
    ...page(2, ['(1,13:0,100:100,10,2', ')']),
    'Postamble:', 'Count:9', 'Post scriptum:', '',
  ];
  const whole = [
    ...header,
    ...form(1, ['h2,17:0,0:1,1,0']), ...form(1, long),
    ...page(1, ['(1,4:0,100:100,10,2', 'x1,4:50,100', ')']),
    '!120',
    ...form(2, ['h2,18:0,0:1,1,0']),
    ...page(2, ['(1,13:0,100:100,10,2', ')']),
    'Postamble:', 'Count:9', 'Post scriptum:', '',
  ];
  for (const name of ['canon-1.synctex.gz', 'canon-1.synctex']) {
    const file = path.join(dir, name);
    const text = whole.join('\n');
    writeFileSync(file, name.endsWith('.gz') ? gzipSync(text) : text);
    const target = path.join(dir, `${name}-pages.synctex.gz`);
    assert.equal(await writeSyncTeXWithoutForms(file, target), true, name);
    assert.equal(gunzipSync(readFileSync(target)).toString(), kept.join('\n'), name);
    assert.equal(existsSync(`${target}.part`), false);
  }
});

test('nothing is written when there is no form sheet or the sheets are out of order', async (t) => {
  const dir = dirFor(t, 'tdom-form-sheets-');
  const cases = {
    'no form sheet': [...header, ...page(1, []), ...page(2, []), 'Postamble:', ''],
    'nested sheet': [...header, '{1', ...form(1, []), '}1', ''],
    'close without open': [...header, ...form(1, []), '}1', ''],
    'unclosed sheet': [...header, ...form(1, []), '{1', 'h1,1:0,0:1,1,0'],
  };
  for (const [label, lines] of Object.entries(cases)) {
    const file = path.join(dir, 'canon-2.synctex.gz');
    writeFileSync(file, gzipSync(lines.join('\n')));
    const target = path.join(dir, 'canon-2-pages.synctex.gz');
    assert.equal(await writeSyncTeXWithoutForms(file, target), false, label);
    assert.equal(existsSync(target), false, label);
    assert.equal(existsSync(`${target}.part`), false, label);
  }
});

const DOC = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\begin{document}
Aa100 this source line is long enough to wrap on the paper when it is typeset here.
Aa101 this source line is long enough to wrap on the paper when it is typeset here.
Aa102 this source line is long enough to wrap on the paper when it is typeset here.

Aa110 this source line is long enough to wrap on the paper when it is typeset here.
Aa111 this source line is long enough to wrap on the paper when it is typeset here.
Aa112 this source line is long enough to wrap on the paper when it is typeset here.

\newpage
Aa200 this source line is long enough to wrap on the paper when it is typeset here.
Aa201 this source line is long enough to wrap on the paper when it is typeset here.
Aa202 this source line is long enough to wrap on the paper when it is typeset here.
\end{document}
`;

test('a click on page 1 of a tcolorbox `most` document lands on its own line', toolsOpts, async (t) => {
  const workDir = dirFor(t, 'tdom-form-sheets-canon-');
  const c = new CanonicalRenderer({ workDir, debounceMs: 0 });
  try {
    const generation = await c.ensure(DOC, 1);
    assert.equal(generation.pageCount, 2);
    const synctex = gunzipSync(readFileSync(generation.synctex)).toString();
    assert.match(synctex, /^\{1\n[\s\S]*?^\}0$/m, 'the compile writes form sheets before page 1');
    for (const line of [4, 5, 6, 9, 15]) {
      const [anchor] = await c.forwardSyncAll({ file: path.join(workDir, 'canon.tex'), line, id: generation.id });
      assert.ok(anchor, `line ${line} is on the paper`);
      assert.equal(anchor.page, line < 12 ? 1 : 2);
      const hit = await c.reverseSync({ page: anchor.page, x: anchor.x, y: anchor.y, id: generation.id });
      assert.equal(path.basename(hit?.file ?? ''), 'canon.tex', `line ${line}: ${hit?.file}`);
      assert.equal(hit.line, line);
    }
    const copy = generation.pdf.replace(/\.pdf$/, '-pages.synctex.gz');
    assert.ok(existsSync(copy), 'the copy sits beside the generation');
    c.dispose();
    assert.equal(existsSync(copy), false, 'dispose removes the copy');
  } finally {
    c.dispose();
  }
});

// A form the project defines is where its words are written: the plain
// SyncTeX answer (the form's own file) is kept, and since it is inside the
// project no copy is read or written for it (Astra r10: the copy sent a click
// on the letterhead to the line that only places it).
const LETTERHEAD = String.raw`\newsavebox\SurveyLogo
\setbox\SurveyLogo=\hbox{\sffamily Northbridge\enspace Regional Water Laboratory}
\immediate\saveboxresource\SurveyLogo
\edef\LetterheadObject{\the\lastsavedboxresourceindex}
\newcommand\PrintLetterhead{\useboxresource\LetterheadObject\relax}
`;
const LETTER = String.raw`\documentclass{article}
\input{letterhead}
\begin{document}
\noindent\PrintLetterhead\par
\vspace{1cm}
Samples arrived at the regional laboratory on Monday.
\newpage
\noindent\PrintLetterhead\par
\vspace{1cm}
The team returned to take another sample.
\end{document}
`;

test('a click on a form the project defines lands where the form is written', toolsOpts, async (t) => {
  const docDir = dirFor(t, 'tdom-form-sheets-doc-');
  const workDir = dirFor(t, 'tdom-form-sheets-canon-');
  writeFileSync(path.join(docDir, 'letterhead.tex'), LETTERHEAD);
  writeFileSync(path.join(docDir, 'main.tex'), LETTER);
  const c = new CanonicalRenderer({ workDir, docDir, debounceMs: 0 });
  try {
    const generation = await c.ensure(LETTER, 1);
    assert.equal(generation.pageCount, 2);
    const synctex = gunzipSync(readFileSync(generation.synctex)).toString();
    assert.match(synctex, /^\{1\n[\s\S]*?^\}0$/m, 'the letterhead is written as a form sheet');
    const { stdout } = await promisify(execFile)('pdftotext', ['-f', '1', '-l', '1', '-bbox', generation.pdf, '-']);
    const word = /<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">Northbridge<\/word>/.exec(stdout);
    assert.ok(word, 'the letterhead is printed on page 1');
    const [xMin, yMin, xMax, yMax] = word.slice(1).map(Number);
    const hit = await c.reverseSync({ page: 1, x: (xMin + xMax) / 2, y: (yMin + yMax) / 2, id: generation.id });
    assert.equal(hit?.file, path.join(docDir, 'letterhead.tex'));
    assert.equal(hit.line, 2);
    assert.equal(existsSync(generation.pdf.replace(/\.pdf$/, '-pages.synctex.gz')), false,
      'an answer inside the project reads no copy');
  } finally {
    c.dispose();
  }
});

// The same letterhead as the running head of a tcolorbox `most` document
// (Astra r11). SyncTeX answers a click on its word outside the project, and
// the copy without form sheets answers with the \newpage line, which prints
// nothing there: that answer is not taken, and the click stays unanswered as
// in ca21f57. The copy's answers for the body's words are taken where the
// word is on the line they land on.
const RUNNING = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\input{letterhead}
\usepackage{fancyhdr}
\fancyhf{}
\fancyhead[L]{\PrintLetterhead}
\pagestyle{fancy}
\begin{document}
ProbeFirstA samples arrived at the regional laboratory on Monday.\\
ProbeFirstB inspectors recorded a second reading at the intake.\\
ProbeFirstC the laboratory signed the report before dispatch.
\newpage
ProbeLaterA the team returned to take another sample.
\end{document}
`;

// Astra r12: the running head's letterhead and a body line both name the
// laboratory. Refined by the words alone, the copy's answer for a word of the
// head was that body line. The copy has no record of what the form draws (no
// glyph run ends inside those words; the records around them are the output
// routine's), while each body word has its own line's records beside it.
const REPEATED = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\input{letterhead}
\usepackage{fancyhdr}
\fancyhf{}
\fancyhead[L]{\PrintLetterhead}
\pagestyle{fancy}
\begin{document}
ProbeFirstA samples arrived at the regional laboratory on Monday.\\
ProbeFirstB inspectors recorded a second reading at the intake.\\
Northbridge Regional Water Laboratory signed the report before dispatch.
\newpage
ProbeLaterA the team returned to take another sample.
\end{document}
`;
// The head typed in \fancyhead instead, and the page broken on the line that
// names it too: SyncTeX gives the head's words that line (the output routine
// runs while TeX reads it), so the copy records it at both. Neither is taken
// (on this page that line is no evidence); the other body lines still are.
const TYPED_SAME_LINE = REPEATED.replace('\\PrintLetterhead', 'Northbridge Regional Water Laboratory')
  .replace('dispatch.\n\\newpage', 'dispatch.\\newpage');
const HEAD_WORDS = ['Northbridge', 'Regional', 'Water', 'Laboratory'];
const REPEATED_BODY = [['ProbeFirstA', 9], ['Monday.', 9], ['ProbeFirstB', 10], ['intake.', 10],
  ...HEAD_WORDS.map(word => [word, 11]), ['dispatch.', 11]];

// Astra r13: in a narrow measure, line 6's "calibration" is hyphenated and
// line 7 starts with it whole. The space before the whole word is the end of
// line 6, the one after it is read on line 7: the copy names both beside it.
const SIDEBAR = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\pagestyle{empty}
\begin{document}
\begin{minipage}{145pt}
The manual specifies the calibration interval for each instrument. To check the
calibration interval, consult the service log.
\end{minipage}\par\smallskip
\end{document}
`;
// A word that starts its line with no space after it (before \\): the space
// before it is the end of line 6, which has the same word after "the" too.
const LINE_END = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\pagestyle{empty}
\begin{document}
\noindent
To check the calibration interval for each instrument consult the
calibration.\\
The service log lists every reading.
\end{document}
`;
// The running head typed in \fancyhead, its words on the line that writes an
// index entry and breaks the page (Astra r13), or in a caption that is printed
// on the next page.
const MASTHEAD = String.raw`\fancyhf{}
\fancyhead[L]{Northbridge Regional Water Laboratory}
`;
const INDEXED = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\usepackage{fancyhdr}
\input{masthead}
\pagestyle{fancy}
\usepackage{makeidx}
\makeindex
\begin{document}
\section*{Sample custody}
The regional laboratory received the sealed bottles on Monday.
The intake officer signed the chain of custody.\index{Northbridge Regional Water Laboratory}\newpage
The second shipment arrived the following morning.
\end{document}
`;
const DEFERRED = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\usepackage{fancyhdr}
\input{masthead}
\pagestyle{fancy}
\begin{document}
\section*{List of sampling sites}
The regional laboratory inspected the intake site shown in the following figure.
\begin{figure}[p]\centering
\rule{4cm}{2cm}
\caption{Northbridge Regional Water Laboratory}\end{figure}\clearpage
The sampling team filed the report.
\end{document}
`;
// The letterhead form above a reference list that breaks the page while TeX
// reads the generated bibliography (Astra r13): the copy's answer for the
// head was a line of canon.bbl, and the bibliography branch mapped it to an
// entry without asking the copy.
const READING_TITLES = ['Manual of Catchment Hydrology', 'Sampling Freshwater Sediments', 'Methods for River Surveys',
  'Water Quality in Upland Streams', 'Measuring Dissolved Oxygen', 'Field Notes on Turbidity',
  'Hydrological Reference Stations', 'Guide to Periphyton Monitoring', 'Sampling Suspended Solids',
  'Quality Assurance in Water Testing', 'Measurement of River Discharge', 'Estuarine Sampling Methods',
  'Indicators of Thermal Stress', 'Baseline Groundwater Chemistry', 'Manual of Environmental Isotopes',
  'A Field Guide to Flow Meters'];
const READING_BIB = READING_TITLES.map((title, index) => `@book{reading${index},
 author = {{Field Methods Committee}},
 title = {${title}},
 publisher = {Field Studies Press},
 year = {${2008 + index}}
}
`).join('\n');
const READING = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\usepackage{fancyhdr}
\input{letterhead}
\fancyhf{}
\fancyhead[L]{\PrintLetterhead}
\pagestyle{fancy}
\setlength{\textheight}{28\baselineskip}
\begin{document}
\section*{Monitoring methods}
Further reading on sampling and field measurements is listed below.
\nocite{*}
\bibliographystyle{plain}
\bibliography{reading}
\end{document}
`;

// A word's box and the box printed after it on its line, the first (head) or
// last (body) of the page's boxes with that text.
function wordOnPaper(words, text, which) {
  const named = words.filter(box => box.text === text).sort((a, b) => a.top - b.top);
  const word = which === 'head' ? named[0] : named.at(-1);
  assert.ok(word, `${text} is printed`);
  const mid = box => (box.top + box.bottom) / 2;
  const line = words.filter(box => Math.abs(mid(box) - mid(word)) < (word.bottom - word.top) / 2)
    .sort((a, b) => a.left - b.left);
  return { word, next: line[line.indexOf(word) + 1] ?? null };
}

test('the copy shows where it typeset a word and the lines of the spaces beside it', { ...toolsOpts, timeout: 120_000 }, async (t) => {
  const docDir = dirFor(t, 'tdom-form-sheets-doc-');
  writeFileSync(path.join(docDir, 'letterhead.tex'), LETTERHEAD);
  const lines = items => items?.map(item => `${path.basename(item.file)}:${item.line}`);
  for (const [name, source] of [['repeated', REPEATED], ['sidebar', SIDEBAR]]) {
    writeFileSync(path.join(docDir, 'main.tex'), source);
    const c = new CanonicalRenderer({ workDir: dirFor(t, 'tdom-form-sheets-canon-'), docDir, debounceMs: 0 });
    try {
      const { id } = await c.ensure(source, 1);
      const [words] = await c.pageTextBoxes(id, 1);
      const first = words[0];
      const hit = await c.reverseSync({ page: 1, x: (first.left + first.right) / 2, y: (first.top + first.bottom) / 2, id });
      assert.equal(hit?.viaCopy, true, `${name}: page 1 is answered from the copy`);
      const at = (text, which) => c.copyLineEvidence({ id, page: 1, ...wordOnPaper(words, text, which) });
      if (name === 'repeated') {
        for (const text of HEAD_WORDS) {
          const evidence = await at(text, 'head');
          assert.equal(evidence?.typeset, false, `the head's ${text}`);
          // (the output routine runs on \newpage, line 12)
          assert.deepEqual(lines([evidence.pageBreak]), ['canon.tex:12'], `the head's ${text}`);
        }
        // (none of these starts its source line in the middle of a printed
        // line; a word before \\ has no space after it)
        for (const [text, line] of REPEATED_BODY) {
          const evidence = await at(text, 'body');
          assert.equal(evidence?.typeset, true, text);
          const beside = new Set(lines([...evidence.after, ...evidence.before]));
          assert.deepEqual([...beside], [`canon.tex:${line}`], `${text}: ${JSON.stringify(evidence)}`);
        }
      } else {
        const whole = await at('calibration', 'body');
        assert.equal(whole?.typeset, true);
        assert.deepEqual(lines(whole.before), ['canon.tex:6'], JSON.stringify(whole));
        assert.deepEqual(lines(whole.after), ['canon.tex:7'], JSON.stringify(whole));
        const inside = await at('specifies', 'body');
        assert.deepEqual([...lines(inside.before), ...lines(inside.after)], ['canon.tex:6', 'canon.tex:6'], JSON.stringify(inside));
      }
    } finally {
      c.dispose();
    }
  }
});

async function until(read, description) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await sleep(100);
  }
  assert.fail(description);
}

async function withServer(t, visit) {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  const work = dirFor(t, 'tdom-form-sheets-work-');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), TDOM_WORKDIR: path.join(work, 'work'), TDOM_SAMPLE: 'demo-lua.tex' },
  });
  t.diagnostic('engine pid ' + child.pid);
  let output = '';
  const append = chunk => { output = (output + chunk).slice(-16_384); };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  const stopped = once(child, 'exit');
  const request = async (url, body) => {
    const response = await fetch('http://127.0.0.1:' + port + url, body === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  try {
    await until(() => {
      assert.equal(child.exitCode, null, output);
      return request('/status').catch(() => null);
    }, 'engine did not start');
    return await visit(request);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([stopped, sleep(5000, null, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) {
        process.kill(-child.pid, 'SIGKILL');
        await stopped;
      }
    }
  }
}

test('a click is answered from the copy only where the word printed there is on its line', { ...toolsOpts, timeout: 240_000 }, async (t) => {
  const project = dirFor(t, 'tdom-form-sheets-project-');
  writeFileSync(path.join(project, 'letterhead.tex'), LETTERHEAD);
  const filePath = path.join(project, 'main.tex');
  writeFileSync(filePath, RUNNING);
  await withServer(t, async (request) => {
    const opened = await request('/open', { filePath, projectRoot: project, text: RUNNING });
    assert.equal(opened.status, 200);
    const canonical = await until(async () => {
      const { data } = await request('/status');
      assert.ok(!data.canonical?.error, data.canonical?.error);
      return data.canonical?.id && data.canonical.rev === data.srcRev && !data.busy && data.canonical;
    }, 'main.tex did not compile');
    const { data } = await request('/canonical/boxes?c=' + canonical.id);
    for (const displayed of [true, false]) {
      const click = async (text) => {
        const box = data.pages[0].find(item => item.text === text);
        assert.ok(box, `${text} is printed on page 1`);
        return request('/synctex', { page: 1, x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2,
          id: canonical.id, ...(displayed && { displayedSourceRev: canonical.rev }) });
      };
      for (const word of ['Northbridge', 'Laboratory']) {
        assert.deepEqual(await click(word), { status: 404, data: { error: 'source location is outside the project' } },
          `the letterhead's ${word}`);
      }
      for (const [word, line] of [['ProbeFirstA', 9], ['ProbeFirstB', 10], ['ProbeFirstC', 11]]) {
        const reply = await click(word);
        assert.equal(reply.status, 200, `${word}: ${JSON.stringify(reply.data)}`);
        assert.equal(path.basename(reply.data.file), 'main.tex', word);
        assert.equal(reply.data.line, line, word);
      }
    }
  });
});

test('a word of the running head is not answered with a body line that names it too', { ...toolsOpts, timeout: 240_000 }, async (t) => {
  const project = dirFor(t, 'tdom-form-sheets-project-');
  writeFileSync(path.join(project, 'letterhead.tex'), LETTERHEAD);
  await withServer(t, async (request) => {
    let previous = null;
    for (const [name, text, body] of [
      ['repeated.tex', REPEATED, REPEATED_BODY],
      // (line 11 breaks the page: its body words are not taken either)
      ['typed.tex', TYPED_SAME_LINE, REPEATED_BODY.map(([word, line]) => [word, line === 11 ? null : line])],
    ]) {
      const filePath = path.join(project, name);
      writeFileSync(filePath, text);
      const opened = await request('/open', { filePath, projectRoot: project, text });
      assert.equal(opened.status, 200);
      const canonical = await until(async () => {
        const { data } = await request('/status');
        assert.ok(!data.canonical?.error, data.canonical?.error);
        return data.canonical?.id && data.canonical.id !== previous && data.canonical.rev === data.srcRev &&
          !data.busy && data.canonical;
      }, `${name} did not compile`);
      previous = canonical.id;
      const { data } = await request('/canonical/boxes?c=' + canonical.id);
      for (const displayed of [true, false]) {
        const click = ({ word: box }) => request('/synctex', { page: 1, x: (box.left + box.right) / 2,
          y: (box.top + box.bottom) / 2, id: canonical.id, ...(displayed && { displayedSourceRev: canonical.rev }) });
        for (const word of HEAD_WORDS) {
          assert.deepEqual(await click(wordOnPaper(data.pages[0], word, 'head')),
            { status: 404, data: { error: 'source location is outside the project' } }, `${name}: the head's ${word}`);
        }
        for (const [word, line] of body) {
          const reply = await click(wordOnPaper(data.pages[0], word, 'body'));
          if (line === null) {
            assert.equal(reply.status, 404, `${name}: ${word}: ${JSON.stringify(reply.data)}`);
            continue;
          }
          assert.equal(reply.status, 200, `${name}: ${word}: ${JSON.stringify(reply.data)}`);
          assert.equal(path.basename(reply.data.file), name, word);
          assert.equal(reply.data.line, line, `${name}: ${word}`);
        }
      }
    }
  });
});

// Astra r13: an answer of the copy is taken only where the copy shows its
// line printed the clicked word there, also when it leads into the
// bibliography. Every word on page 1 is clicked: it opens the line (or the
// .bib entry) it comes from, or nothing.
test('an answer of the copy is taken only where the copy shows its line printed the word', { ...toolsOpts, timeout: 300_000 }, async (t) => {
  const project = dirFor(t, 'tdom-form-sheets-project-');
  writeFileSync(path.join(project, 'letterhead.tex'), LETTERHEAD);
  writeFileSync(path.join(project, 'masthead.tex'), MASTHEAD);
  writeFileSync(path.join(project, 'reading.bib'), READING_BIB);
  // [name, source, words of page 1: [text, which, line (null: 404)], head words]
  const documents = [
    ['reading.tex', READING, [['Monitoring', 'body', 10], ['measurements', 'body', 11], ['Catchment', 'body', 'reading0']],
      HEAD_WORDS],
    ['indexed.tex', INDEXED, [['Sample', 'body', 9], ['received', 'body', 10], ['Monday.', 'body', 10]], HEAD_WORDS],
    ['deferred.tex', DEFERRED, [['sites', 'body', 7], ['inspected', 'body', 8], ['figure.', 'body', 8]], HEAD_WORDS],
    // (the whole "calibration" that starts line 7: line 6's is hyphenated)
    ['sidebar.tex', SIDEBAR, [['specifies', 'body', 6], ['calibration', 'body', null], ['consult', 'body', 7],
      ['log.', 'body', 7]], []],
    ['line-end.tex', LINE_END, [['instrument', 'body', 6], ['calibration.', 'body', null], ['reading.', 'body', 8]], []],
  ];
  await withServer(t, async (request) => {
    let previous = null;
    for (const [name, text, expected, head] of documents) {
      const filePath = path.join(project, name);
      writeFileSync(filePath, text);
      const opened = await request('/open', { filePath, projectRoot: project, text });
      assert.equal(opened.status, 200);
      const canonical = await until(async () => {
        const { data } = await request('/status');
        assert.ok(!data.canonical?.error, data.canonical?.error);
        return data.canonical?.id && data.canonical.id !== previous && data.canonical.rev === data.srcRev &&
          !data.busy && data.canonical;
      }, `${name} did not compile`);
      previous = canonical.id;
      const { data } = await request('/canonical/boxes?c=' + canonical.id);
      const words = data.pages[0];
      const sourceLines = text.split('\n');
      const bibLines = READING_BIB.split('\n');
      const entryLine = key => bibLines.findIndex(line => line.startsWith(`@book{${key},`)) + 1;
      for (const displayed of [true, false]) {
        const click = box => request('/synctex', { page: 1, x: (box.left + box.right) / 2,
          y: (box.top + box.bottom) / 2, id: canonical.id, ...(displayed && { displayedSourceRev: canonical.rev }) });
        const where = ({ status, data: reply }) => status === 200 ? `${path.basename(reply.file)}:${reply.line}` : status;
        for (const word of head) {
          assert.equal(where(await click(wordOnPaper(words, word, 'head').word)), 404, `${name}: the head's ${word}`);
        }
        for (const [word, which, line] of expected) {
          const at = where(await click(wordOnPaper(words, word, which).word));
          assert.equal(at, line === null ? 404 : typeof line === 'number' ? `${name}:${line}` : `reading.bib:${entryLine(line)}`,
            `${name}: ${word}`);
        }
        // (the reference list: a word opens the entry of the [k] before it)
        let entry = null;
        for (const box of words) {
          const label = /^\[(\d+)\]$/.exec(box.text);
          if (label) entry = Number(label[1]) - 1;
          const reply = await click(box);
          if (reply.status !== 200) continue;
          const file = path.basename(reply.data.file);
          if (file === 'reading.bib') {
            assert.equal(reply.data.line, entryLine(`reading${entry}`), `${name}: ${box.text} in [${entry + 1}]`);
          } else {
            assert.equal(file, name, `${name}: ${box.text}: ${file}`);
            assert.ok(sourceLines[reply.data.line - 1]?.includes(box.text.replace(/[.,]$/, '')),
              `${name}: ${box.text} opened line ${reply.data.line}: ${sourceLines[reply.data.line - 1]}`);
          }
        }
      }
    }
  });
});
