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
// runs while TeX reads it), so the copy records it at both. Neither is taken;
// the other body lines still are.
const TYPED_SAME_LINE = REPEATED.replace('\\PrintLetterhead', 'Northbridge Regional Water Laboratory')
  .replace('dispatch.\n\\newpage', 'dispatch.\\newpage');
const HEAD_WORDS = ['Northbridge', 'Regional', 'Water', 'Laboratory'];
const REPEATED_BODY = [['ProbeFirstA', 9], ['Monday.', 9], ['ProbeFirstB', 10], ['intake.', 10],
  ...HEAD_WORDS.map(word => [word, 11]), ['dispatch.', 11]];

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

test('the copy records a line only at the words it typeset', toolsOpts, async (t) => {
  const docDir = dirFor(t, 'tdom-form-sheets-doc-');
  const workDir = dirFor(t, 'tdom-form-sheets-canon-');
  writeFileSync(path.join(docDir, 'letterhead.tex'), LETTERHEAD);
  writeFileSync(path.join(docDir, 'main.tex'), REPEATED);
  const c = new CanonicalRenderer({ workDir, docDir, debounceMs: 0 });
  try {
    const generation = await c.ensure(REPEATED, 1);
    const id = generation.id;
    const [words] = await c.pageTextBoxes(id, 1);
    const head = wordOnPaper(words, 'Northbridge', 'head').word;
    const hit = await c.reverseSync({ page: 1, x: (head.left + head.right) / 2, y: (head.top + head.bottom) / 2, id });
    assert.equal(hit?.viaCopy, true, 'page 1 is answered from the copy');
    const linesAt = async (text, which) => (await c.copyLinesAtWords({ id, page: 1, words: [wordOnPaper(words, text, which)] }))?.[0];
    for (const text of HEAD_WORDS) assert.deepEqual(await linesAt(text, 'head'), [], `the head's ${text}`);
    for (const [text, line] of REPEATED_BODY) {
      const lines = await linesAt(text, 'body');
      assert.ok(lines?.some(item => path.basename(item.file) === 'canon.tex' && item.line === line),
        `${text}: ${JSON.stringify(lines)}`);
    }
  } finally {
    c.dispose();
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
      ['typed.tex', TYPED_SAME_LINE, REPEATED_BODY.filter(([word]) => !HEAD_WORDS.includes(word))],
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
          assert.equal(reply.status, 200, `${name}: ${word}: ${JSON.stringify(reply.data)}`);
          assert.equal(path.basename(reply.data.file), name, word);
          assert.equal(reply.data.line, line, `${name}: ${word}`);
        }
      }
    }
  });
});
