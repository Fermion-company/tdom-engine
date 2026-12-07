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
// (the server takes a word only with a space recorded on each side: not a
// line's first word after \\, nor its last before \\ or \newpage)
const REPEATED_TAKEN = [['samples', 9], ['arrived', 9], ['inspectors', 10], ['reading', 10],
  ...HEAD_WORDS.slice(1).map(word => [word, 11]), ['signed', 11]];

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
      // (clicked at the middle of the word, or at `click`)
      const at = (text, which, click) => {
        const printed = wordOnPaper(words, text, which), { word } = printed;
        return c.copyLineEvidence({ id, page: 1, ...printed,
          click: click ?? { x: (word.left + word.right) / 2, y: (word.top + word.bottom) / 2 } });
      };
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
        // Only records in an hbox that holds the clicked point count: clicked
        // a line above the word, the word's own line shows nothing (Astra r16).
        const { word } = wordOnPaper(words, 'reading', 'body');
        const above = await at('reading', 'body', { x: (word.left + word.right) / 2, y: word.top - (word.bottom - word.top) });
        assert.deepEqual(above, { ...above, typeset: false, before: [], after: [] }, JSON.stringify(above));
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
      // (words with a space on each side: a line's first word follows \\ or
      // starts the paragraph, with nothing before it)
      for (const [word, line] of [['samples', 9], ['inspectors', 10], ['signed', 11]]) {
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
      ['repeated.tex', REPEATED, REPEATED_TAKEN],
      // (line 11 breaks the page: its body words are not taken either)
      ['typed.tex', TYPED_SAME_LINE, REPEATED_TAKEN.map(([word, line]) => [word, line === 11 ? null : line])],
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

// Astra r16. A caption is set when TeX reads its closing brace, and every
// space in it gets that line: both "station recorded the" spaces name line 8.
const CAPTION = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\pagestyle{empty}
\begin{document}
\begin{figure}[ht]
\centering\rule{6cm}{1cm}
\caption{The upstream station recorded the first peak.
The downstream station recorded the second peak.}
\end{figure}
The graph summarizes the June survey.
\end{document}
`;
// The paragraph's last word alone on line 9, after \index: no space after it,
// and the one before it is the end of line 8, which ends with the same word.
const INDEX_END = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\pagestyle{empty}
\usepackage{makeidx}
\makeindex
\begin{document}
\section*{Gauge service}
Check the gauge pressure. Note the gauge\index{gauge service}
pressure.

The annual inspection is due in December.
\end{document}
`;
// Line 7 printed close under line 6: the top of its ink is below line 6's
// words but inside their padded boxes.
const FIELD_CARD = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\pagestyle{empty}
\begin{document}
\section*{Field card}
\noindent Standard operating procedure\\[-2pt]
\textcolor{blue}{Field sampling instructions}\par
Record the site number before opening the sample bottle.
\end{document}
`;
// A bibliography preamble (no entry key above it in canon.bbl) before the
// entries of two .bib files.
const BIB_LIBRARY = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\pagestyle{empty}
\begin{document}
\section*{Methods}
The instruments and sampling procedures are described below.
\nocite{*}
\bibliographystyle{plain}
\bibliography{methods,library}
\end{document}
`;
const METHODS_BIB = `@book{field,
  author = {Morgan, James},
  title = {Field Methods in Hydrology},
  publisher = {Field Studies Press},
  year = {2023}
}
`;
const LIBRARY_BIB = `@book{review,
  author = {Brown, Holly},
  title = {Stream Ecology},
  publisher = {Field Studies Press},
  year = {2023}
}

@preamble{ "\\noindent All references use the revised field nomenclature.\\par" }
`;
// Astra r19. The [...] of \twocolumn is set when TeX reads its `]`, so every
// space in it names line 10, and lines 4 and 10 both print "The upstream
// station recorded the".
const FRONT_MATTER = String.raw`\documentclass[twocolumn]{article}
\usepackage[most]{tcolorbox}
\begin{document}
\twocolumn[\noindent The upstream station recorded the first peak.
Both survey teams were on site before noon.
The field crew checked the calibration at the bridge.
They repeated the measurement after the storm.
All times were recorded in the field log.
The second wave arrived shortly before sunset.
The upstream station recorded the second peak.]
\noindent\textbf{Methods.} Discharge was measured from the footbridge.
\end{document}
`;
// Both arguments of a macro are read before either is set: every space names
// line 10, the end of the second.
const PAIRED = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\newcommand{\surveyreadings}[2]{\noindent #1\par\noindent #2\par}
\begin{document}
\surveyreadings{The upstream station recorded the first peak.
Both observers signed the morning register.}
{The evening crew repeated the measurements before the gate closed.
The samples remained at the site until the van arrived.
The team returned to the bridge before dusk.
The upstream station recorded the second peak.}
\end{document}
`;
// Line 4 spells café with an accent command, line 10 in Unicode: both print
// "The café staff recorded the".
const WITNESS = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\begin{document}
\noindent\textit{The caf\'e staff recorded the first incident.
A delivery driver had left the side door open.
Two witnesses saw the crate fall from the trolley.
The manager took their statements that morning.
The damaged goods were removed before lunch.
Later that afternoon a second delivery arrived.
The café staff recorded the second incident.}
\end{document}
`;
// A \label inside line 5's sentence, and a macro of the project in line 6's.
const LABELS = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\pagestyle{empty}
\begin{document}
\noindent\textit{The upstream station\label{first-reading} recorded the first peak.\\
The fitted curves agreed within the sampling error.\\
The upstream station recorded the second peak.}

Both results are reported in the table.
\end{document}
`;
const SITE_MACRO = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\newcommand{\site}{upstream}
\pagestyle{empty}
\begin{document}
\noindent\emph{The \site{} station recorded the first peak.\\
The discharge remained steady through the evening.\\
Both gauges were checked before the next reading.\\
The upstream station recorded the second peak.}

The measurements are archived in the field log.
\end{document}
`;
// (Astra r23: `\emph{Gazette}'s` and `Gazette's` print the same word)
const NEWSROOM = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\begin{document}
\noindent\parbox{\linewidth}{The \emph{Gazette}'s editors reported the first closure.
A water main had burst near the north entrance.
The field crew checked the pressure at the bridge.
The road was clear again by Tuesday morning.
Residents collected drinking water from the town hall.
Another pipe failed on the west side that evening.
The Gazette's editors reported the second closure.}
\end{document}
`;
// (a word spelled across a group or a command in one line and plainly in
// the line that closes the argument; then the same as paragraphs)
const SEAMS = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\pagestyle{empty}
\begin{document}
\noindent\parbox{\linewidth}{The \emph{Gazette}'s editors reported the first closure.
A water main had burst near the north entrance.
The Gazette's editors reported the second closure.}

\noindent\parbox{\linewidth}{A \textbf{pre}fix marked the first sample.
The field crew checked the pressure at the bridge.
A prefix marked the second sample.}

\noindent\parbox{\linewidth}{Some {\itshape Gazette}s covered the first storm.
The road was clear again by Tuesday morning.
Some Gazettes covered the second storm.}

\noindent\parbox{\linewidth}{The \mbox{in}side wall held the first gauge.
Residents collected drinking water from the town hall.
The inside wall held the second gauge.}

\noindent\parbox{\linewidth}{The Text\relax joined form was the first draft.
Another pipe failed on the west side that evening.
The Textjoined form was the second draft.}

\noindent\parbox{\linewidth}{The Joined%
lines form was the first draft.
A water main had burst near the north entrance.
The Joinedlines form was the second draft.}

\noindent\parbox{\linewidth}{The word\ldots next phrase was the first cue.
The field crew checked the pressure at the bridge.
The word…next phrase was the second cue.}

\noindent\parbox{\linewidth}{The word(s) column was the first field.
The road was clear again by Tuesday morning.
The words column was the second field.}

\noindent\parbox{\linewidth}{The shelf{}ful of files was the first batch.
Residents collected drinking water from the town hall.
The shelfful of files was the second batch.}

\noindent\parbox{\linewidth}{The \textcolor{red}{Red}dish tint was the first sign.
Another pipe failed on the west side that evening.
The Reddish tint was the second sign.}

\noindent The \emph{Gazette}'s editors reported the first closure.
The Gazette's editors reported the second closure.

\noindent The Text\relax joined form was the first draft.
The Textjoined form was the second draft.

\noindent The Joined%
lines form was the first draft.
The Joinedlines form was the second draft.
\end{document}
`;
// (Astra r24: "editors" in the \parbox on the left is printed on the
// baseline of "reported" in the one on the right, across a gutter)
const PRESS_COLUMNS = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\begin{document}
\noindent\parbox{\linewidth}{\parbox[t]{.42\linewidth}{The Gazette's editors\\
The field correspondent}\hfill
\parbox[t]{.54\linewidth}{reported the first closure.\\
confirmed the water main had burst.}\par
A water main had burst near the north entrance.
The field crew checked the pressure at the bridge.
The road was clear again by Tuesday morning.
Residents collected drinking water from the town hall.
Another pipe failed on the west side that evening.
The Gazette's editors reported the second closure.}
\end{document}
`;
// (two cells of a table row)
const MINUTES = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\begin{document}
\noindent\parbox{\linewidth}{\begin{tabular}{@{}ll@{}}The Gazette's editors &
reported the first closure.\\
Evening staff & confirmed the opening.\end{tabular}\par
A water main had burst near the north entrance.
The field crew checked the pressure at the bridge.
The road was clear again by Tuesday morning.
Residents collected drinking water from the town hall.
Another pipe failed on the west side that evening.
The Gazette's editors reported the second closure.}
\end{document}
`;
// (the left column is an argument, the right column starts beside its first
// line)
const TWO_COLUMN = String.raw`\documentclass[twocolumn]{article}
\usepackage[most]{tcolorbox}
\begin{document}
\textrm{The Gazette's editors\\
Amber lanterns flickered beside quiet harbours.\\
Copper kettles rattled on iron stoves.\\
Seven gulls circled above wooden piers.\\
Morning fog lifted from muddy lanes.\\
Distant bells announced noon prayers.\\
The Gazette's editors reported the second closure.}

\newpage

reported the first closure.\\
confirmed water mains had burst.\\
Volunteers carried bottled supplies.\\
Engineers inspected cracked valves.\\
Crews replaced rusty fittings.
\end{document}
`;
// (justified lines stretched in narrow minipages side by side; a phrase that
// repeats takes words across the stretched spaces)
const LOOSE = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\sloppy
\begin{document}
\begin{minipage}[t]{4.6cm}
Hydrographers recalibrated instrumentation thoroughly whenever
the station gauge drifted, notwithstanding considerable
inconvenience. Afterwards the station gauge recorded
extraordinarily consistent measurements throughout
springtime; nevertheless the station gauge drifted
again during unprecedented thunderstorms overnight.

Administrators acknowledged
the station gauge drifted
unexpectedly; correspondingly,
maintenance schedules lengthened considerably.
\end{minipage}\hfill
\begin{minipage}[t]{4.6cm}
Superintendents documented every miscalibration
the station gauge drifted, whereupon
technicians reinstalled replacement
transducers before sunrise.
\end{minipage}
\end{document}
`;
const times = (n, line) => Array(n).fill(line);
// [name, source, the line of each word printed on page 1 (null: none, no
// answer may be given), [index, text] of words that are taken, Astra's
// clicks [x, y, line (null: none)]]
const PRINTED = [
  ['front-matter.tex', FRONT_MATTER, [...times(7, 4), ...times(8, 5), ...times(9, 6), ...times(7, 7), ...times(8, 8),
    ...times(7, 9), ...times(7, 10), ...times(8, 11), null],
    [[47, 'upstream'], [54, 'Discharge']], [[151.561643, 127.6566355, 4]]],
  ['paired.tex', PAIRED, [...times(7, 5), ...times(7, 6), ...times(10, 7), ...times(11, 8), ...times(8, 9),
    ...times(7, 10), null], [], []],
  ['witness.tex', WITNESS, [...times(7, 4), ...times(9, 5), ...times(9, 6), ...times(7, 7), ...times(7, 8),
    ...times(7, 9), ...times(7, 10), null], [], [[185.9074765, 130.605598, 4]]],
  ['labels.tex', LABELS, [...times(7, 5), ...times(8, 6), ...times(7, 7), ...times(7, 9)],
    [[16, 'upstream'], [23, 'results']], []],
  ['site-macro.tex', SITE_MACRO, [...times(7, 6), ...times(7, 7), ...times(8, 8), ...times(7, 9), ...times(8, 11)],
    [[30, 'measurements']], []],
  ['newsroom.tex', NEWSROOM, [...times(7, 4), ...times(9, 5), ...times(9, 6), ...times(8, 7), ...times(8, 8),
    ...times(9, 9), ...times(7, 10), null], [[51, 'Gazette’s'], [55, 'second']], [[212.618946, 127.7656355, 4]]],
  // (`Joined%` and `lines`: the word printed from both lines opens neither)
  ['seams.tex', SEAMS, [...times(7, 5), ...times(9, 6), ...times(7, 7), ...times(6, 9), ...times(9, 10),
    ...times(6, 11), ...times(6, 13), ...times(8, 14), ...times(6, 15), ...times(7, 17), ...times(8, 18),
    ...times(7, 19), ...times(7, 21), ...times(9, 22), ...times(7, 23), 25, null, ...times(5, 26), ...times(9, 27),
    ...times(7, 28), ...times(7, 30), ...times(9, 31), ...times(7, 32), ...times(7, 34), ...times(8, 35),
    ...times(7, 36), ...times(8, 38), ...times(8, 39), ...times(8, 40), ...times(7, 42), ...times(9, 43),
    ...times(7, 44), ...times(7, 46), ...times(7, 47), ...times(7, 49), ...times(7, 50), 52, null, ...times(5, 53),
    ...times(7, 54)], [[227, 'reported'], [241, 'was'], [255, 'was']], []],
  ['press-columns.tex', PRESS_COLUMNS, [...times(3, 4), ...times(4, 6), ...times(3, 5), ...times(6, 7), ...times(9, 8),
    ...times(9, 9), ...times(8, 10), ...times(8, 11), ...times(9, 12), ...times(7, 13), null],
    [[61, 'editors'], [65, 'closure.']], [[212.786679, 127.66, 4]]],
  ['two-column.tex', TWO_COLUMN, [...times(3, 4), ...times(6, 5), ...times(6, 6), ...times(6, 7), ...times(6, 8),
    ...times(5, 9), ...times(7, 10), ...times(4, 14), ...times(5, 15), ...times(4, 16), ...times(4, 17),
    ...times(4, 18), null], [[34, 'editors'], [40, 'the'], [44, 'water']], []],
  ['loose.tex', LOOSE, [...times(5, 6), ...times(6, 7), ...times(6, 8), ...times(4, 9), ...times(7, 10),
    ...times(6, 11), ...times(2, 13), ...times(4, 14), ...times(3, 15), ...times(5, 16), ...times(4, 19),
    ...times(7, 20), ...times(3, 21), ...times(4, 22), null],
    [[25, 'station'], [38, 'gauge'], [56, 'drifted,']], []],
  ['caption.tex', CAPTION, [null, null, ...times(7, 7), ...times(7, 8), ...times(6, 10)],
    [[10, 'downstream'], [17, 'graph']], [[289.185184, 170.8966355, 7]]],
  ['index-end.tex', INDEX_END, [7, 7, ...times(7, 8), 9, ...times(7, 11)],
    [[4, 'gauge'], [12, 'inspection']], [[340.433004, 152.4776355, 9]]],
  ['field-card.tex', FIELD_CARD, [5, 5, 6, 6, 6, 7, 7, 7, ...times(9, 8)],
    [[3, 'operating'], [10, 'site']],
    [[154.125, 159.875, 7], [185.625, 160.125, 7], [202.125, 160.375, 7], [236.125, 160.375, 7]]],
  // (the copy's answer is never taken into the bibliography)
  ['bib-library.tex', BIB_LIBRARY, [5, ...times(8, 6), ...times(28, null)],
    [[2, 'instruments']], [[183.2524325, 164.3816355, null]]],
];

// Astra r24: the words checked against the source are those TeX set beside
// the clicked one in its line's box: not across the gutter into the \parbox
// beside it, nor into the next cell of a table row, nor into another column;
// on to the next lines of the same box, and across a line's stretched spaces.
test('the copy shows which printed words TeX set next to a word', { ...toolsOpts, timeout: 240_000 }, async (t) => {
  const docDir = dirFor(t, 'tdom-form-sheets-doc-');
  const cases = [
    [PRESS_COLUMNS, 'editors', 'head', 'The Gazette’s editors | The field correspondent'],
    [PRESS_COLUMNS, 'reported', 'head', 'reported the first closure. | confirmed the water main had burst.'],
    [PRESS_COLUMNS, 'editors', 'body', 'pressure at the bridge. The road was clear again by Tuesday morning. ' +
      'Residents | collected drinking water from the town hall. Another pipe failed on the west | side that evening. ' +
      'The Gazette’s editors reported the second closure.'],
    [MINUTES, 'editors', 'head', 'The Gazette’s editors'],
    [MINUTES, 'reported', 'head', 'reported the first closure. | Evening staff'],
    [TWO_COLUMN, 'editors', 'head', 'The Gazette’s editors | Amber lanterns flickered beside quiet harbours. | ' +
      'Copper kettles rattled on iron stoves.'],
    [TWO_COLUMN, 'reported', 'head', 'reported the first closure. | confirmed water mains had burst. | ' +
      'Volunteers carried bottled supplies.'],
    [LOOSE, 'acknowledged', 'head', 'precedented thunderstorms | overnight. | Administrators acknowledged | ' +
      'the station gauge drifted un- | expectedly; correspondingly,'],
  ];
  for (const source of new Set(cases.map(([text]) => text))) {
    writeFileSync(path.join(docDir, 'main.tex'), source);
    const c = new CanonicalRenderer({ workDir: dirFor(t, 'tdom-form-sheets-canon-'), docDir, debounceMs: 0 });
    try {
      const { id } = await c.ensure(source, 1);
      const [words] = await c.pageTextBoxes(id, 1);
      for (const [text, clicked, which, expected] of cases.filter(([named]) => named === source)) {
        const { word } = wordOnPaper(words, clicked, which);
        const evidence = await c.copyLineEvidence({ id, page: 1, word, boxes: words,
          click: { x: (word.left + word.right) / 2, y: (word.top + word.bottom) / 2 } });
        assert.ok(evidence?.words, `${clicked}: ${JSON.stringify(evidence)}`);
        const rows = [];
        for (const { box, row } of evidence.words) (rows[row + 2] ??= []).push(box.text);
        assert.equal(rows.filter(Boolean).map(row => row.join(' ')).join(' | '), expected, `${clicked} (${which})`);
      }
    } finally {
      c.dispose();
    }
  }
});

// Astra r13, r16, r19, r23, r24: an answer of the copy is taken only where the
// copy shows a line of a .tex file of the project printed the clicked word
// there, with a space recorded on each side in an hbox that holds the click,
// and the words around it stand on that line and on no other line of its
// paragraph (with every [...] and {...} that opens or closes in it), all of
// whose lines can be compared with the printed words (words that meet at a
// group or a command, `\emph{Gazette}'s`, as one printed word or two). Every
// word on page 1
// is clicked: it opens the line it comes from, or nothing.
test('an answer of the copy is taken only where the copy shows its line printed the word', { ...toolsOpts, timeout: 480_000 }, async (t) => {
  const project = dirFor(t, 'tdom-form-sheets-project-');
  writeFileSync(path.join(project, 'letterhead.tex'), LETTERHEAD);
  writeFileSync(path.join(project, 'masthead.tex'), MASTHEAD);
  writeFileSync(path.join(project, 'reading.bib'), READING_BIB);
  writeFileSync(path.join(project, 'methods.bib'), METHODS_BIB);
  writeFileSync(path.join(project, 'library.bib'), LIBRARY_BIB);
  // [name, source, words of page 1: [text, which, line (null: 404)], head words]
  const documents = [
    ['reading.tex', READING, [['reading', 'body', 11], ['measurements', 'body', 11], ['Catchment', 'body', null]],
      HEAD_WORDS],
    ['indexed.tex', INDEXED, [['regional', 'body', 10], ['received', 'body', 10], ['Monday.', 'body', 10]], HEAD_WORDS],
    ['deferred.tex', DEFERRED, [['regional', 'body', 8], ['inspected', 'body', 8], ['figure.', 'body', 8]], HEAD_WORDS],
    // (the whole "calibration" that starts line 7: line 6's is hyphenated)
    ['sidebar.tex', SIDEBAR, [['manual', 'body', 6], ['calibration', 'body', null], ['service', 'body', 7]], []],
    ['line-end.tex', LINE_END, [['instrument', 'body', 6], ['calibration.', 'body', null], ['service', 'body', 8]], []],
    ...PRINTED.map(([name, source]) => [name, source, [], []]),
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
      const printed = PRINTED.find(([named]) => named === name);
      if (printed) assert.deepEqual(words.length, printed[2].length, `${name}: ${words.map(box => box.text).join(' ')}`);
      for (const displayed of [true, false]) {
        const at = (x, y) => request('/synctex', { page: 1, x, y, id: canonical.id,
          ...(displayed && { displayedSourceRev: canonical.rev }) });
        const click = box => at((box.left + box.right) / 2, (box.top + box.bottom) / 2);
        const where = ({ status, data: reply }) => status === 200 ? `${path.basename(reply.file)}:${reply.line}` : status;
        for (const word of head) {
          assert.equal(where(await click(wordOnPaper(words, word, 'head').word)), 404, `${name}: the head's ${word}`);
        }
        for (const [word, which, line] of expected) {
          assert.equal(where(await click(wordOnPaper(words, word, which).word)), line === null ? 404 : `${name}:${line}`,
            `${name}: ${word}`);
        }
        for (const [index, box] of words.entries()) {
          const reply = await click(box);
          if (printed) {
            const line = printed[2][index];
            assert.ok(reply.status === 404 || line !== null && where(reply) === `${name}:${line}`,
              `${name}: ${box.text} (#${index}, line ${line}) opened ${where(reply)}`);
            continue;
          }
          if (reply.status !== 200) continue;
          assert.equal(path.basename(reply.data.file), name, `${name}: ${box.text}: ${reply.data.file}`);
          assert.ok(sourceLines[reply.data.line - 1]?.includes(box.text.replace(/[.,]$/, '')),
            `${name}: ${box.text} opened line ${reply.data.line}: ${sourceLines[reply.data.line - 1]}`);
        }
        if (!printed) continue;
        const [, , lines, taken, points] = printed;
        for (const [index, text] of taken) {
          assert.equal(words[index].text, text, name);
          assert.equal(where(await click(words[index])), `${name}:${lines[index]}`, `${name}: ${text}`);
        }
        for (const [x, y, line] of points) {
          const reply = await at(x, y);
          assert.ok(reply.status === 404 || line !== null && where(reply) === `${name}:${line}`,
            `${name}: (${x}, ${y}) opened ${where(reply)}`);
        }
        // (anywhere on a word's printed box: its line, a word's whose box
        // holds the point too, or no answer)
        if (name !== 'field-card.tex') continue;
        for (const box of words) {
          for (let y = box.top; y <= box.bottom; y += 0.5) {
            const x = (box.left + box.right) / 2;
            const reply = await at(x, y);
            const held = words.flatMap((other, index) => other.left <= x && x <= other.right &&
              other.top <= y && y <= other.bottom && lines[index] !== null ? [`${name}:${lines[index]}`] : []);
            assert.ok(reply.status === 404 || held.includes(where(reply)), `${name}: ${box.text} at y ${y} opened ${where(reply)}`);
          }
        }
      }
    }
  });
});
