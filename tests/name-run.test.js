// tex64-internal #131: a command name typed letter by letter passes through
// a shorter command LuaLaTeX accepts (`\include` on the way to
// `\includegraphics`) that takes the `\end` after it as its argument and
// leaves the box open. The letters after it fail; the failing block holds the
// version from before the name, typed again as its own job (name-run.js),
// not that one, and the blocks after it come back at once instead of when
// the whole command is typed. Nothing else is replaced: a command that opens
// a group on purpose, a block that was not edited, and every version
// LuaLaTeX accepts (Astra audit 15). The version is typed again once while
// the letters fail, only when its own job is quick, and the blocks after it
// are typeset again when the block accepts a version of its own (Astra
// audit 20), or stops being that block: deleted, merged, split, moved,
// replaced (Astra audit 23).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import {
  NAME_REPLAY_MS, forgetVersion, heldBeforeName, loseHeld, nameSite, noteAcceptedVersion, noteReplay, parksReplay,
  releasesHeld, restoreBaseChunks, reuseReplay,
} from '../engine/checkpoint/name-run.js';
import { keptGalley } from '../engine/checkpoint/broken-galley.js';
import { preserveCheckpointSuffix } from '../engine/checkpoint/checkpoint-preservation.js';
import { diffBlocks } from '../engine/segmenter.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalLines, markerHits } from './helpers/paper-compare.js';

test('texts that differ only by the control word at one place', () => {
  const pre = '\\begin{figure}\n\\centering\n';
  const post = '\n\\end{figure}';
  const differ = (a, b) => nameSite(a, b) !== null;
  assert.deepEqual(nameSite(pre + post, pre + '\\include' + post),
    { at: pre.length, endA: pre.length, endB: pre.length + 8 });
  assert.equal(differ(pre + post, pre + '\\' + post), true);
  assert.equal(differ(pre + post, pre + '\\inc' + post), true);
  assert.equal(differ(pre + '\\in' + post, pre + '\\include' + post), true);
  assert.equal(differ(pre + '\\include' + post, pre + '\\includeg' + post), true);
  assert.equal(differ(pre + '\\includeg' + post, pre + '\\in' + post), true);
  // a name typed before another one
  assert.equal(differ('A \\end{x}', 'A \\foo\\end{x}'), true);
  // the same text is no name typed (Astra audit 15, finding 3)
  assert.equal(nameSite(pre + post, pre + post), null);
  // anything past the name: a brace, a space, a second change
  assert.equal(differ(pre + post, pre + '\\include{' + post), false);
  assert.equal(differ(pre + post, pre + '\\include ' + post), false);
  assert.equal(differ(pre + '\\in' + post, pre + '\\include' + post + 'x'), false);
  assert.equal(differ('abc', 'abd'), false);
  // letters after `\\` are text, not a name
  assert.equal(differ('a\\\\ b', 'a\\\\xy b'), false);
  // letters after a name typed into the text that follows it change that text
  assert.equal(differ('A foo', 'A \\foo'), false);
});

// The bookkeeping alone, on galleys as the dispatcher sees them.
test('a failing block holds the balanced version only while the name is typed', () => {
  const pre = '\\begin{figure}\n\\centering\n';
  const post = '\n\\end{figure}';
  const chunks = new Map([['b2', { svg: 'A', v: 3, forGalley: 'hA' }]]);
  const block = { id: 'b2', text: pre + post, galley: null, galleyHash: 'hA', sourceChanged: true };
  const engine = { blocks: [block], chunks, groupBase: null };
  const version = (text, delta, env = null) => {
    block.text = text;
    const g = { state: { page: 1 }, labels: [], tdomGroupDelta: delta, tdomOpenEnv: env, tdomJobMs: 2 };
    noteAcceptedVersion(engine, block, g);
    return g;
  };
  block.galley = version(pre + post, 0);
  assert.equal(block.galley.tdomSourceText, pre + post);
  // `\in` fails: the block holds a copy of it
  const a = block.galley;
  block.galley = { ...a, tdomDeferred: true, tdomKeptOf: a };
  // `\include` is accepted, takes the `\end` and leaves the float open
  const p = version(pre + '\\include' + post, 1, 'figure');
  assert.equal(engine.groupBase?.galley, a);
  assert.equal(engine.groupBase?.over, p);
  block.galley = p;
  chunks.set('b2', { svg: 'P', v: 4, forGalley: 'hP' });
  block.galleyHash = 'hP';
  block.text = pre + '\\includeg' + post;
  assert.equal(heldBeforeName(engine, 0)?.galley, a);
  restoreBaseChunks(engine, engine.groupBase);
  assert.deepEqual(chunks.get('b2'), { svg: 'A', v: 5, forGalley: 'hA' });
  // the next failing letter, holding the balanced version: typed again too
  block.galley = { ...a, tdomDeferred: true, tdomKeptOf: a };
  block.text = pre + '\\includegr' + post;
  assert.equal(heldBeforeName(engine, 0)?.galley, a);
  // the accepted text itself failing (a timeout): kept as it is
  block.text = pre + '\\include' + post;
  assert.equal(heldBeforeName(engine, 0), null);
  // past the name (a brace typed): what the block keeps is not changed
  block.text = pre + '\\includegraphics{' + post;
  assert.equal(heldBeforeName(engine, 0), null);
  // a balanced version accepted again forgets it
  version(pre + '\\includegraphics{x}' + post, 0);
  assert.equal(engine.groupBase, null);
  // and so does an edit of another block (the blocks after it, typeset
  // again unedited, do not)
  block.galley = version(pre + post, 0);
  block.galley = version(pre + '\\include' + post, 1, 'figure');
  assert.ok(engine.groupBase);
  noteAcceptedVersion(engine, { id: 'b3', text: 'PARA-B', sourceChanged: false }, { tdomGroupDelta: 0 });
  assert.ok(engine.groupBase);
  noteAcceptedVersion(engine, { id: 'b1', text: 'PARA-A', sourceChanged: true }, { tdomGroupDelta: 0 });
  assert.equal(engine.groupBase, null);
});

test('only a name that took the `\\end` of the environment it left open is remembered', () => {
  const engine = { blocks: [], chunks: new Map(), groupBase: null };
  const accept = (was, text, galley, sourceChanged = true) => {
    const block = { id: 'b3', text, galley: { state: {}, labels: [], tdomGroupDelta: 0, tdomSourceText: was, tdomJobMs: 2 },
      galleyHash: 'h0', sourceChanged };
    engine.blocks = [block];
    noteAcceptedVersion(engine, block, { state: {}, labels: [], ...galley });
    return engine.groupBase;
  };
  const pre = '\\begin{center}\nCENTERED\n';
  const post = '\n\\end{center}';
  assert.ok(accept(pre + post, pre + '\\include' + post, { tdomGroupDelta: 1, tdomOpenEnv: 'center' }));
  engine.groupBase = null;
  // a command that opens a group on purpose: no environment of the block
  // left open (Astra audit 15, finding 2: `\answerline` shortened to `\answer`)
  assert.equal(accept('\\answerline The upper layer.', '\\answer The upper layer.', { tdomGroupDelta: 1 }), null);
  // an environment left open, but no `\end` of it after the name
  assert.equal(accept('A\n\\begin{center} text', 'A\\foo\n\\begin{center} text',
    { tdomGroupDelta: 1, tdomOpenEnv: 'center' }), null);
  // the `\end` after the name is another environment's
  assert.equal(accept(pre + post, pre + '\\include' + post, { tdomGroupDelta: 1, tdomOpenEnv: 'minipage' }), null);
  // a block typed again unedited, whose state an edit before it changed
  // (Astra audit 15, finding 3)
  assert.equal(accept(pre + post, pre + post, { tdomGroupDelta: 1, tdomOpenEnv: 'center' }, false), null);
  // a block that opened the box before the edit too
  const block = { id: 'b3', text: '\\bmp\nMINIA text \\emph.', galleyHash: 'h0', sourceChanged: true,
    galley: { state: {}, labels: [], tdomGroupDelta: 1, tdomSourceText: '\\bmp\nMINIA text.', tdomJobMs: 2 } };
  engine.blocks = [block];
  noteAcceptedVersion(engine, block, { state: {}, labels: [], tdomGroupDelta: 1, tdomOpenEnv: 'minipage' });
  assert.equal(engine.groupBase, null);
  // a version whose own job took longer than a letter may (Astra audit 20,
  // finding 2: a plot of 72 points drawn again on each letter)
  const slow = { id: 'b3', text: pre + '\\include' + post, galleyHash: 'h0', sourceChanged: true,
    galley: { state: {}, labels: [], tdomGroupDelta: 0, tdomSourceText: pre + post, tdomJobMs: NAME_REPLAY_MS + 1 } };
  engine.blocks = [slow];
  noteAcceptedVersion(engine, slow, { state: {}, labels: [], tdomGroupDelta: 1, tdomOpenEnv: 'center' });
  assert.equal(engine.groupBase, null);
  slow.galley.tdomJobMs = undefined;
  noteAcceptedVersion(engine, slow, { state: {}, labels: [], tdomGroupDelta: 1, tdomOpenEnv: 'center' });
  assert.equal(engine.groupBase, null);
});

// The checkpoint the job typing the version again left after the block: put
// back for the next failing letter (same input, same job), ended otherwise.
test('the version is typed again once while the letters fail', () => {
  const peer = (pid) => ({ pid, sent: [], sock: { destroyed: false }, send(line) { this.sent.push(line); } });
  const input = peer(1);
  const base = { blockId: 'b2', replay: null };
  const engine = { checkpoints: new Map([[1, input]]), groupBase: base, dyingPids: new Set() };
  const typed = (pid) => {
    const output = peer(pid);
    engine.checkpoints.set(2, output);
    noteReplay(engine, 1, base, input, 'job');
    assert.equal(base.replay.output, output);
    return output;
  };
  // the next letter's job replaces it at its boundary, fails, and is ended
  const output = typed(2);
  assert.equal(parksReplay(engine, output), true);
  engine.checkpoints.delete(2);
  assert.equal(reuseReplay(engine, 1, base, input, 'job'), true);
  assert.equal(engine.checkpoints.get(2), output);
  // no job of the block ran (its source is not complete): still in place
  assert.equal(reuseReplay(engine, 1, base, input, 'job'), true);
  assert.deepEqual(output.sent, []);
  // ended by the chain (the checkpoint cap): typed again
  engine.checkpoints.delete(2);
  assert.equal(reuseReplay(engine, 1, base, input, 'job'), false);
  assert.equal(base.replay, null);
  // another job (a label value moved) or another input: typed again, and
  // the one kept aside is ended
  for (const [pid, from, key] of [[3, input, 'job with another label'], [4, peer(9), 'job']]) {
    const kept = typed(pid);
    parksReplay(engine, kept);
    engine.checkpoints.delete(2);
    assert.equal(reuseReplay(engine, 1, base, from, key), false);
    assert.deepEqual(kept.sent, ['DIE\n']);
    assert.ok(engine.dyingPids.has(pid));
  }
  // a document opened: the one kept aside goes too
  const last = typed(5);
  parksReplay(engine, last);
  engine.checkpoints.delete(2);
  forgetVersion(engine);
  assert.equal(engine.groupBase, null);
  assert.deepEqual(last.sent, ['DIE\n']);
  // only a checkpoint of the remembered version is kept aside
  assert.equal(parksReplay(engine, input), false);
  // the block holds the version until it accepts one of its own
  assert.equal(releasesHeld({ tdomNameReplayed: true }, { tdomNameReplayed: true, tdomStale: true }), false);
  assert.equal(releasesHeld({ tdomNameReplayed: true }, {}), true);
  assert.equal(releasesHeld({}, {}), false);
  // a copy kept for a failure of another kind does not hold it any more
  assert.equal(releasesHeld({ tdomNameReplayed: true }, keptGalley({ tdomNameReplayed: true, items: [] })), true);
});

// Astra audit 23: a block that holds the version and is not the same block
// between the same two boundaries any more loses it, with the checkpoint its
// job left after it; the walk starts at the boundary before its place.
test('a block that held the version and is no longer the same block loses it', () => {
  const peer = (pid) => ({ pid, sent: [], sock: { destroyed: false }, send(line) { this.sent.push(line); } });
  const seg = (text) => ({ start: 0, end: text.length, text, hash: 'h:' + text });
  const texts = ['intro', 'HELD', 'office', 'request', 'footer'];
  const setup = () => {
    const oldBlocks = texts.map((text, k) => ({ id: 'b' + k, text, hash: 'h:' + text, galley: { items: [] } }));
    oldBlocks[1].galley.tdomNameReplayed = true;
    const peers = texts.map((_, k) => peer(10 + k)).concat(peer(15));
    const replay = { input: peers[1], key: 'job', output: peers[2], parked: false };
    const engine = {
      blocks: oldBlocks, checkpoints: new Map(peers.map((p, k) => [k, p])), dyingPids: new Set(),
      groupBase: { blockId: 'b1', replay }, idSeq: 100,
    };
    return { engine, oldBlocks, peers };
  };
  const apply = (newTexts, rebooted = false) => {
    const s = setup();
    const diff = diffBlocks(s.oldBlocks, newTexts.map(seg), () => s.engine.idSeq++);
    s.engine.blocks = diff.blocks;
    const from = loseHeld(s.engine, s.oldBlocks, diff, rebooted);
    const kept = preserveCheckpointSuffix({ checkpoints: s.engine.checkpoints, renderHold: new Map(), editHold: [],
      pendingChain: null, bounds: diff.bounds, dyingPids: s.engine.dyingPids });
    return { ...s, from, at: kept.checkpoints };
  };
  // typed into (another letter of the name), or a block elsewhere edited:
  // the same block between the same boundaries
  for (const texts2 of [['intro', 'HELD2', 'office', 'request', 'footer'], ['intro', 'HELD', 'office', 'request', 'footer, revised']]) {
    const r = apply(texts2);
    assert.equal(r.from, null);
    assert.equal(r.engine.groupBase.blockId, 'b1');
    assert.deepEqual(r.peers[2].sent, []);
  }
  // deleted: the boundary before it holds the input of the deleted block,
  // not the checkpoint its job left (it held the version's state)
  let r = apply(['intro', 'office', 'request', 'footer']);
  assert.equal(r.from, 1);
  assert.equal(r.engine.groupBase, null);
  assert.deepEqual(r.peers[2].sent, ['DIE\n']);
  assert.ok(r.engine.dyingPids.has(12));
  assert.equal(r.at.get(1), r.peers[1]);
  // merged with the block before or after it, split, moved, the source replaced
  for (const [texts2, from] of [
    [['intro HELD', 'office', 'request', 'footer'], 0],
    [['intro', 'HELD office', 'request', 'footer'], 1],
    [['intro', 'HE', 'LD', 'office', 'request', 'footer'], 1],
    [['intro', 'office', 'request', 'HELD', 'footer'], 1],
    [['pasted', 'text', 'over', 'all', 'of', 'it'], 0],
  ]) {
    r = apply(texts2);
    assert.equal(r.from, from, JSON.stringify(texts2));
    assert.equal(r.engine.groupBase, null, JSON.stringify(texts2));
    assert.deepEqual(r.peers[2].sent, ['DIE\n'], JSON.stringify(texts2));
    assert.ok(![...r.at.values()].includes(r.peers[2]), JSON.stringify(texts2));
  }
  // a reboot forgets it (the tree goes with it)
  r = apply(texts, true);
  assert.equal(r.engine.groupBase, null);
});

const filler = String.raw`\newcount\k
\newcommand\filler[2]{\k=0 \loop\advance\k by 1 #1\the\k\ The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes. \ifnum\k<#2 \repeat}`;
const doc = (box) => String.raw`\documentclass{article}
\usepackage{graphicx}
` + filler + String.raw`
\begin{document}
\section{One}
PARA-A \filler{a}{6}

` + box + String.raw`

PARA-B \filler{b}{30}

PARA-C \filler{c}{30} ENDMARK
\end{document}
`;

/** An engine on `source` (a chapter it inputs when `chapter` is given),
 * with edits by replacement and a look at the provisional text. */
async function session(t, source, markers, chapter = null) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-name-run-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  engine.canonical.schedule = () => {};
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  const main = path.join(root, 'main.tex');
  const child = path.join(root, 'chapter.tex');
  writeFileSync(main, source);
  if (chapter != null) writeFileSync(child, chapter);
  await engine.open(source, main);
  await drain(engine, 120_000);
  let live = chapter ?? source;
  const states = [];
  const look = (step) => {
    const pages = provisionalLines(engine);
    const s = { step, pages: pages.length, base: engine.groupBase?.blockId ?? null,
      ...Object.fromEntries(markers.map((m) => [m, markerHits(pages, m).map((h) => h.page).join(',')])) };
    states.push(s);
    return s;
  };
  look('open');
  /** Replaces `from` (after `after`, in the body) by `to`, at once or one
   * letter at a time. */
  const edit = async (from, to, { after = '', letters = false, settle = false, step = to } = {}) => {
    const body = chapter == null ? live.indexOf('\\begin{document}') : 0;
    // (from null: the whole source, a select-all replace)
    const whole = from === null;
    const found = whole ? 0 : live.indexOf(after + from, body);
    assert.ok(found >= 0, `missing ${after + from}`);
    const at = found + after.length;
    const length = whole ? live.length : from.length;
    const one = async (start, end, text) => {
      const before = live;
      live = live.slice(0, start) + text + live.slice(end);
      if (chapter == null) {
        await engine.edit(start, end, text);
      } else {
        writeFileSync(child, live);
        await engine.refresh([child], { file: child, start, end, replacement: text, before, after: live });
      }
    };
    if (letters && !whole && to.startsWith(from)) {
      let k = at + from.length;
      for (const ch of to.slice(from.length)) {
        await one(k, k, ch);
        k++;
        look(step + ':' + ch);
      }
    } else {
      await one(at, at + length, to);
      look(step);
    }
    if (settle) {
      await drain(engine, 120_000);
      look(step + ' (settled)');
    }
  };
  return { engine, states, edit, look };
}

// Every key after `\include` until the closing brace: the paper as it was
// before the name, not one page (the figure) or four (the center).
for (const [name, box, anchor] of [
  ['a figure', '\\begin{figure}[htbp]\n\\centering\n\n\\end{figure}', '\\centering\n'],
  ['a center environment', '\\begin{center}\nCENTERED\n\n\\end{center}', 'CENTERED\n'],
]) {
  test(`typing \\includegraphics into ${name} keeps the blocks after it in place`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const s = await session(t, doc(box), ['PARA-B', 'PARA-C', 'ENDMARK']);
    await s.edit('', '\\includegraphics[width=4cm]{example-image}', { after: anchor, letters: true, step: 'typed' });
    await drain(s.engine, 120_000);
    s.look('settled');
    const [before] = s.states;
    assert.equal(before.pages, 3, JSON.stringify(before));
    const typed = (st) => st.step.slice('typed:'.length);
    let sofar = '';
    const held = [];
    for (const st of s.states.slice(1, -1)) {
      sofar += typed(st);
      if (sofar.startsWith('\\includeg') && !sofar.endsWith('}')) held.push({ ...st, sofar });
    }
    assert.ok(held.length > 30, JSON.stringify(s.states));
    const wrong = held.filter((st) => st.pages !== 3 || st['PARA-B'] !== before['PARA-B'] ||
      st['PARA-C'] !== before['PARA-C'] || st.ENDMARK !== before.ENDMARK);
    assert.deepEqual(wrong, [], JSON.stringify(s.states));
    const last = s.states.at(-1);
    assert.equal(last.pages, 3, JSON.stringify(s.states));
    assert.equal(last.ENDMARK, '3', JSON.stringify(s.states));
    // typed again once for the failing letters of the name (Astra audit 20)
    assert.equal(s.engine.nameReplays, 1, JSON.stringify(s.states));
  });
}

// Astra audit 15, finding 1: the block records a decision in a macro
// (\gdef) that a later block prints. Held through the failed letter, the
// version before the name is typed again, so the later block reads the
// decision TeX recorded (a @state job carried only counters and labels, and
// the block after it read DRAFT, also once the name was deleted).
const signoff = String.raw`\documentclass{article}
\usepackage{graphicx}
\newcommand{\decision}{DRAFT}
\newcommand{\recorddecision}[1]{\gdef\decision{#1}#1}
\begin{document}
Inspection report.

\begin{center}
Status: \recorddecision{APPROVED}

\end{center}

Sign off as \decision.

For the regional office.
\end{document}
`;
for (const where of ['the document', 'an included chapter']) {
  test(`a decision recorded in the block before the name reaches the block after it (${where})`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const parts = signoff.match(/([\s\S]*?\\begin\{document\}\n)([\s\S]*)\\end\{document\}/);
    const s = where === 'the document'
      ? await session(t, signoff, ['asAPPROVED', 'asDRAFT'])
      : await session(t, parts[1] + '\\input{chapter}\n\\end{document}\n', ['asAPPROVED', 'asDRAFT'], parts[2]);
    await s.edit('', '\\include', { after: 'APPROVED}\n', settle: true });
    await s.edit('\\include', '\\includeg', { settle: true });
    assert.ok(s.states.some((st) => st.base), JSON.stringify(s.states));
    await s.edit('\\includeg', '', { settle: true, step: 'deleted' });
    await s.edit('office.', 'office, revised.', { settle: true });
    const wrong = s.states.filter((st) => st.asAPPROVED === '' || st.asDRAFT !== '');
    assert.deepEqual(wrong, [], JSON.stringify(s.states));
  });
}

// Astra audit 15, finding 2: `\answer` opens a group on purpose (no
// environment's `\end` taken); `\answerkey` reads past the block, so each
// letter of it fails in the resident block. The block keeps `\answer`.
test('a command shortened to one that opens a group on purpose is kept while the next letters fail', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const source = String.raw`\documentclass{article}
\newcommand{\answerline}{\textit{Student response:}\space}
\newcommand{\answer}{\begingroup\let\finishanswer\endgroup\textbf{Model answer:}\space}
\newcommand{\finishanswer}{}
\long\def\answerkey#1\finishanswer{\answer#1\finishanswer}
\begin{document}
\section*{Field methods}
\begingroup\small Compare the two soil samples.

\answerline The upper layer contains leaf litter.

The deeper layer contains clay.\finishanswer\endgroup

End of the worksheet.
\end{document}
`;
  const s = await session(t, source, ['Modelanswer', 'Studentresponse']);
  await s.edit('\\answerline', '\\answer', { settle: true });
  await s.edit('\\answer', '\\answerkey', { letters: true, settle: true });
  await s.edit('worksheet.', 'worksheet, revised.', { settle: true });
  await s.edit('\\answerkey', '\\answer', { settle: true });
  await s.edit('\\answer ', '\\answerkey ', { settle: true });
  const wrong = s.states.slice(1).filter((st) => st.base || st.Modelanswer === '' || st.Studentresponse !== '');
  assert.deepEqual(wrong, [], JSON.stringify(s.states));
});

// Astra audit 15, finding 3: the first edit makes the unchanged decision
// paragraph close a group; it is not remembered, and the signature command
// typed into it later (which fails in the block) keeps its approved version.
test('a block whose state an earlier edit changed is not remembered', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const source = String.raw`\documentclass{article}
\newcommand{\statusword}{Unreviewed}
\newcommand{\finishreview}{}
\newcommand{\review}{\textbf{Reviewed.}\space\begingroup\renewcommand{\statusword}{Approved}\let\finishreview\endgroup}
\newcommand{\signline}{Signature:\space}
\newcommand{\finishform}{}
\long\def\signature#1\finishform{\signline#1}
\begin{document}
\section*{Inspection record}
Site identification and authorisation.

\relax Inspection date: 6 December.

Decision: \statusword.\finishreview\quad\signline Field supervisor.

Return the original to the archives.\finishform
\end{document}
`;
  const s = await session(t, source, ['Decision:Approved', 'Decision:Unreviewed']);
  await s.edit('\\relax ', '\\review ', { settle: true });
  await s.edit('\\signline', '\\signature', { settle: true });
  await s.edit('archives.', 'office.', { settle: true });
  const wrong = s.states.slice(1).filter((st) => st.base || st['Decision:Approved'] === '' || st['Decision:Unreviewed'] !== '');
  assert.deepEqual(wrong, [], JSON.stringify(s.states));
});

// Astra audit 20, finding 1: the version the block accepts at the end
// records something else (a macro, a conditional) than the held one did, and
// its boxes and exit state are the same: the later block that prints it is
// typeset again on that key, not left with the held version's word.
const attachment = String.raw`\documentclass{article}
\newcommand{\attachment}{None}
\newcommand{\includeplot}{\gdef\attachment{Hourly plot}}
\newcommand{\includephoto}{\gdef\attachment{Site photograph}}
\begin{document}
\section*{Field inspection}
Specify the attachment for the archive copy.

\begin{center}
Station record 17
\includeplot
\end{center}

Requested attachment: \attachment.

Forward this form to the survey office.
\end{document}
`;
const filed = String.raw`\documentclass{article}
\newif\ifphotofiled
\newcommand{\includephoto}{\global\photofiledtrue}
\begin{document}
\section*{Station record}
The regional office retains the original images.

\begin{center}
Site photograph

\end{center}

Photographic evidence: \ifphotofiled Filed\else Missing\fi.

Archive the station record.
\end{document}
`;
const outstanding = String.raw`\documentclass{article}
\usepackage{graphicx}
\newcommand{\evidencestatus}{Complete}
\newcommand{\missingphoto}{\gdef\evidencestatus{Photo outstanding}}
\begin{document}
\section*{Field inspection}
The archive contains the originals.

\begin{center}
Survey photograph
\missingphoto
\end{center}

Evidence status: \evidencestatus.

Return the signed report to the office.
\end{document}
`;
for (const [name, source, right, wrong, steps] of [
  ['a name shortened and typed again', attachment, 'attachment:Sitephotograph', 'attachment:Hourlyplot', async (s) => {
    for (const name of ['\\includeplot', '\\includeplo', '\\includepl', '\\includep']) {
      await s.edit(name, name.slice(0, -1), { after: '17\n' });
    }
    await s.edit('\\include', '\\includephoto', { letters: true, step: 'typed' });
  }],
  ['a name pasted into an empty line', filed, 'evidence:Filed', 'evidence:Missing', async (s) => {
    await s.edit('', '\\include', { after: 'Site photograph\n', settle: true });
    await s.edit('\\include', '\\includephoto', { letters: true, step: 'typed' });
  }],
  ['a failing name deleted', outstanding, 'status:Complete', 'status:Photooutstanding', async (s) => {
    await s.edit('\\missingphoto', '\\include', { settle: true });
    await s.edit('\\include', '\\includeg', { settle: true });
    await s.edit('\\includeg', '', { step: 'deleted' });
  }],
]) {
  test(`the block after a held version reads what the accepted one records (${name})`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const s = await session(t, source, [right, wrong]);
    await steps(s);
    // (on the key that ends it, before any pass after it)
    const done = s.states.at(-1);
    await drain(s.engine, 120_000);
    s.look('settled');
    await s.edit('.\n\\end{document}', ', revised.\n\\end{document}', { settle: true, step: 'footer' });
    assert.ok(s.states.some((st) => st.base), JSON.stringify(s.states));
    const after = [done, ...s.states.slice(-3)].filter((st) => st[right] === '' || st[wrong] !== '');
    assert.deepEqual(after, [], JSON.stringify(s.states));
  });
}

// Astra audit 23: the block holding the version (\includeplot's, which
// records "Hourly plot") stops being that block. Nothing typeset in that
// version's state stays: the paragraph after it reads what the source
// records, as LuaLaTeX prints it ("None", or the photograph of the source
// pasted over it), when the edit settled and after an edit further down.
const heldBlock = '\\begin{center}\nStation record 17\n\\includep\n\\end{center}';
const attachmentForm = attachment.replace('\n\nRequested', '\n\nThe office retains the signed original.\n\nRequested');
for (const [name, right, wrong, steps] of [
  ['deleted with its environment', 'attachment:None', 'attachment:Hourlyplot', async (s) => {
    await s.edit(heldBlock + '\n\n', '', { settle: true, step: 'removed' });
  }],
  ['merged with the block before it', 'attachment:None', 'attachment:Hourlyplot', async (s) => {
    await s.edit('copy.\n\n\\begin{center}', 'copy.\n\\begin{center}', { settle: true, step: 'merged' });
  }],
  ['merged with the block after it', 'attachment:None', 'attachment:Hourlyplot', async (s) => {
    await s.edit('\\end{center}\n\nThe office', '\\end{center}\nThe office', { settle: true, step: 'merged' });
  }],
  ['split in two', 'attachment:None', 'attachment:Hourlyplot', async (s) => {
    await s.edit('17\n\\includep', '17\n\\end{center}\n\n\\begin{center}\n\\includep', { settle: true, step: 'split' });
  }],
  ['cut and pasted at the end', 'attachment:None', 'attachment:Hourlyplot', async (s) => {
    await s.edit(heldBlock + '\n\n', '', { settle: true, step: 'cut' });
    await s.edit('survey office.\n', 'survey office.\n\n' + heldBlock + '\n', { settle: true, step: 'pasted' });
  }],
  ['left without its environment', 'attachment:None', 'attachment:Hourlyplot', async (s) => {
    await s.edit(heldBlock, 'Station record 17\n\\includep', { settle: true, step: 'unwrapped' });
  }],
  ['replaced with the whole source', 'attachment:Sitephotograph', 'attachment:Hourlyplot', async (s) => {
    await s.edit(null, attachmentForm.replace('\\includeplot\n', '\\includephoto\n').replace('record 17', 'record 18'),
      { settle: true, step: 'replaced' });
  }],
]) {
  test(`a block holding the version and ${name} leaves nothing typeset in its state`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const s = await session(t, attachmentForm, [right, wrong]);
    // (remembered however long its job took on a busy machine: NAME_REPLAY_MS
    // is the test above)
    s.engine.nameReplayMs = 1000;
    for (const name of ['\\includeplot', '\\includeplo', '\\includepl', '\\includep']) {
      await s.edit(name, name.slice(0, -1), { after: '17\n' });
    }
    await s.edit('\\include', '\\includep', { after: '17\n', settle: true, step: 'held' });
    // (the version is held: the paragraph reads what \includeplot records)
    assert.equal(s.states.at(-1)[wrong], '1', JSON.stringify(s.states));
    assert.ok(s.states.at(-1).base, JSON.stringify(s.states));
    const from = s.states.length;
    await steps(s);
    await s.edit('survey office.', 'survey office, revised.', { settle: true, step: 'footer' });
    const settled = s.states.slice(from).filter((st) => st.step.endsWith('(settled)'));
    assert.ok(settled.length >= 2, JSON.stringify(s.states));
    const off = settled.filter((st) => st[right] === '' || st[wrong] !== '');
    assert.deepEqual(off, [], JSON.stringify(s.states));
  });
}

// Astra audit 20, finding 2: a version whose own job draws 72 points is not
// typed again on each failing letter; the block fails as any other does.
test('a version that takes long to typeset is not typed again for the letters', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const source = String.raw`\documentclass{article}
\usepackage{tikz}
\newcommand{\includeplot}{%
  \begin{tikzpicture}[x=0.11cm,y=0.65cm]
    \draw[->] (0,0) -- (75,0) node[right]{Hour};
    \draw[->] (0,0) -- (0,4.5) node[above]{Water level (m)};
    \foreach \hour in {1,...,72}{
      \fill[blue] (\hour,{2.3+sin(30*\hour)+0.2*cos(15*\hour)}) circle[radius=1pt];
    }
  \end{tikzpicture}}
\begin{document}
\section*{River survey}
The figure combines the hourly trace and the station photograph.

\begin{center}
Photograph
\includeplot
\end{center}

The water level was measured hourly over three days. ENDMARK
\end{document}
`;
  const s = await session(t, source, ['ENDMARK']);
  for (const name of ['\\includeplot', '\\includeplo', '\\includepl', '\\includep']) {
    await s.edit(name, name.slice(0, -1), { after: 'Photograph\n' });
  }
  await s.edit('\\include', '\\includegraphics', { letters: true, step: 'typed' });
  await s.edit('\\includegraphics', '\\includegraphics[width=4cm]{example-image}', { settle: true });
  assert.deepEqual(s.states.filter((st) => st.base), [], JSON.stringify(s.states));
  assert.equal(s.engine.nameReplays ?? 0, 0);
  assert.equal(s.states.at(-1).ENDMARK, '1', JSON.stringify(s.states));
});

// A block that opens a box on purpose (a macro's minipage, closed by a later
// block's macro): every version of it ends inside the box, none is balanced,
// so nothing is remembered and each failing version keeps the last one
// LuaLaTeX accepted, as before. (What is typed into such a box shows once
// the block that closes it is typeset again, as in v0.1.32: open-box-closure.)
test('a command typed into a block that opens a box on purpose is left as it was', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const source = String.raw`\documentclass{article}
\newcommand{\startnote}{\noindent\begin{minipage}{.6\linewidth}}
\newcommand{\stopnote}{\end{minipage}\par}
\begin{document}
PARA-A Introduction to the field guide.

\startnote
WEST. Observations from the west transect.

NOTES. Both crews followed the same protocol.
\stopnote

PARA-C End of the field guide. ENDMARK
\end{document}
`;
  const markers = ['WEST', 'NOTES', 'ENDMARK'];
  const s = await session(t, source, markers);
  await s.edit('', ' \\textbf{TYPED}', { after: 'west transect.', letters: true });
  await drain(s.engine, 120_000);
  s.look('settled');
  const changed = s.states.filter((st) => st.base || markers.some((m) => st[m] !== '1'));
  assert.deepEqual(changed, [], JSON.stringify(s.states));
});
