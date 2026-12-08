// tex64-internal #151: what a block does outside the exit state vector (a
// macro it defines globally, a conditional it sets) and the blocks after it.
//
// A block removed in one edit: the paragraph after it is typeset again in
// the state before the removed block, whichever boundaries are resident, and
// the checkpoint that held the removed block's state is told to die (it was
// the one kept, and the one before the block stayed alive unheld: two
// lualatex processes more with every block added and deleted again).
//
// A name the document's own definitions assign (def-watch.js): a block after
// which it holds something else leaves every block after it to be typeset
// again, also one far below that no walk of the edit reaches, and also when
// the block's own galley and exit state did not move. A work name of one
// definition is no such name: text typed into the argument it holds moves
// nothing after the block, until a block of the body names it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalLines, markerHits } from './helpers/paper-compare.js';

const opts = { skip: !texReady && 'lualatex not installed' };

const notes = Array.from({ length: 14 }, (_, k) => `Note ${k + 1}: the register was read twice and both values were entered.`).join('\n\n');
const form = String.raw`\documentclass{article}
\newcommand{\attachment}{None}
\newcommand{\includeplot}{\gdef\attachment{Hourly plot}}
\begin{document}
\section*{Field inspection}
Specify the attachment for the archive copy.

\begin{center}
Station record 17
\includeplot
\end{center}

Requested attachment: \attachment.

Forward this form to the survey office.

NOTES

Second copy, attachment: \attachment.
\end{document}
`.replace('NOTES', notes);
const plotBlock = '\\begin{center}\nStation record 17\n\\includeplot\n\\end{center}\n\n';

async function session(t, source) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-macro-state-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  engine.canonical.schedule = () => {};
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  const main = path.join(root, 'main.tex');
  writeFileSync(main, source);
  await engine.open(source, main);
  await drain(engine, 120_000);
  const count = (marker) => markerHits(provisionalLines(engine), marker).length;
  const replace = async (from, to) => {
    const at = engine.getSource().indexOf(from);
    assert.ok(at >= 0, `missing ${JSON.stringify(from)}`);
    await engine.edit(at, at + from.length, to);
  };
  /** The resident boundaries other than `keep`, retired as an idle pass does. */
  const retire = (keep) => {
    for (const index of keep) assert.ok(engine.checkpoints.has(index), `boundary ${index} is not resident: ${[...engine.checkpoints.keys()]}`);
    for (const [index, peer] of [...engine.checkpoints]) {
      if (keep.includes(index)) continue;
      engine.checkpoints.delete(index);
      peer.send('DIE\n');
    }
  };
  const held = () => new Set([...engine.checkpoints.values()].map((peer) => peer.pid).filter(Boolean));
  const alive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  /** The pids of `seen` that are no checkpoint now and still run after `ms`. */
  const leftBehind = async (seen, ms = 5000) => {
    let left = [];
    for (const until = Date.now() + ms; ;) {
      const now = held();
      left = [...seen].filter((pid) => !now.has(pid) && alive(pid));
      if (!left.length || Date.now() > until) return left;
      await sleep(100);
    }
  };
  return { engine, count, replace, retire, held, leftBehind };
}

for (const [name, keep] of [
  ['the boundaries the open left resident', null],
  ['only the first boundary and the one right after the block resident', [0, 2]],
  ['only the first boundary and a later one resident', [0, 3]],
]) {
  test(`a block removed in one edit leaves nothing typeset in its state (${name})`, opts, async (t) => {
    const s = await session(t, form);
    assert.equal(s.count('attachment:Hourlyplot'), 2);
    if (keep) s.retire(keep);
    const before = s.held();
    await s.replace(plotBlock, '');
    // on the edit itself: the paragraph that followed the block
    assert.equal(s.count('Requestedattachment:None'), 1, 'the paragraph after the removed block');
    assert.equal(s.count('Requestedattachment:Hourlyplot'), 0);
    await drain(s.engine, 120_000);
    assert.equal(s.count('Requestedattachment:None'), 1);
    assert.deepEqual(await s.leftBehind(before), [], 'a checkpoint no longer held is gone');
  });
}

test('a block added and deleted again leaves no lualatex behind', opts, async (t) => {
  const s = await session(t, form);
  const seen = new Set(s.held());
  const added = 'An inserted paragraph of the survey office.\n\n';
  for (let round = 0; round < 3; round++) {
    await s.replace('Forward this form', added + 'Forward this form');
    await drain(s.engine, 120_000);
    for (const pid of s.held()) seen.add(pid);
    await s.replace(added, '');
    await drain(s.engine, 120_000);
    for (const pid of s.held()) seen.add(pid);
    assert.deepEqual(await s.leftBehind(seen), [], `round ${round + 1}`);
  }
});

test('a block removed in one edit: a paragraph far below reads the state without it', opts, async (t) => {
  const s = await session(t, form);
  assert.deepEqual(s.engine.defWatch, ['attachment']);
  assert.equal(s.count('Secondcopy,attachment:Hourlyplot'), 1);
  await s.replace(plotBlock, '');
  assert.equal(s.count('Requestedattachment:None'), 1);
  await drain(s.engine, 120_000);
  assert.equal(s.count('Secondcopy,attachment:None'), 1);
  assert.equal(s.count('attachment:Hourlyplot'), 0);
});

test('a command that assigns a watched name, removed from its block: the blocks after it are typeset again', opts, async (t) => {
  const s = await session(t, form);
  await s.replace('\\includeplot\n', '');
  // (the block's own galley and exit state are the same: the walk goes on)
  assert.equal(s.count('Requestedattachment:None'), 1);
  await drain(s.engine, 120_000);
  assert.equal(s.count('Secondcopy,attachment:None'), 1);
  assert.equal(s.count('attachment:Hourlyplot'), 0);
  // and typed back
  await s.replace('Station record 17\n', 'Station record 17\n\\includeplot\n');
  await drain(s.engine, 120_000);
  assert.equal(s.count('attachment:Hourlyplot'), 2);
  assert.equal(s.count('attachment:None'), 0);
});

test('text typed into a block that assigns the same value moves nothing after it', opts, async (t) => {
  const s = await session(t, form);
  assert.ok(s.engine.blocks.every((block) => typeof block.defSig === 'string'), 'every block reports the watched names');
  for (const [from, to] of [['record 17', 'record 18'], ['survey office.', 'survey office today.']]) {
    await s.replace(from, to);
    // (clean, or the verification of a plain paragraph left to the settle pass)
    assert.ok(['clean', 'verify'].includes(s.engine.lastWalkTrace.verdict), JSON.stringify(s.engine.lastWalkTrace));
    assert.notEqual(s.engine.pendingChain?.kind, 'rebuild');
    await drain(s.engine, 120_000);
  }
  assert.equal(s.count('attachment:Hourlyplot'), 2);
});

test('a paragraph edited and the block after it removed in one edit: the next paragraph is typeset again', opts, async (t) => {
  const s = await session(t, form);
  // (one changed region: the paragraph keeps its galley and exit state, the
  // removed block stood between it and the paragraph that follows)
  await s.replace('archive copy.\n\n' + plotBlock, 'archive copy.\\relax\n\n');
  assert.equal(s.count('Requestedattachment:None'), 1);
  assert.equal(s.count('Requestedattachment:Hourlyplot'), 0);
  await drain(s.engine, 120_000);
  assert.equal(s.count('Secondcopy,attachment:None'), 1);
  assert.equal(s.count('attachment:Hourlyplot'), 0);
});

test('a block that fails: the blocks after it follow the chain, and follow it back when it is mended', opts, async (t) => {
  const s = await session(t, form);
  // (a failed block's text does not run in the chain: an @state job stands
  // for it, and the watched name holds what it held before the block)
  await s.replace('Station record 17\n', 'Station record 17 \\sqrt{2}\n');
  await drain(s.engine, 120_000);
  const failed = s.engine.blocks.find((block) => block.text.includes('\\sqrt{2}'));
  assert.ok(failed.galley.tdomFrozen || failed.galley.tdomDeferred || failed.rescued, 'the block did not typeset in the chain');
  // a paragraph typed into meanwhile is typeset in that state ...
  await s.replace('Second copy, attachment', 'Second archive copy, attachment');
  await drain(s.engine, 120_000);
  assert.equal(s.count('Secondarchivecopy,attachment:None'), 1);
  assert.equal(s.count('Requestedattachment:None'), 1, 'the paragraphs after the failed block agree with each other');
  // ... and in the block's own once it typesets again
  await s.replace('Station record 17 \\sqrt{2}\n', 'Station record 17\n');
  await drain(s.engine, 120_000);
  assert.equal(s.count('Secondarchivecopy,attachment:Hourlyplot'), 1);
  assert.equal(s.count('Requestedattachment:Hourlyplot'), 1);
  assert.equal(s.count('attachment:None'), 0);
});

test('a register set for good and a font let to a watched name reach the blocks after them', opts, async (t) => {
  const source = String.raw`\documentclass{article}
\newcount\recordtally
\newcommand{\firstshift}{\global\recordtally=1\relax}
\newcommand{\secondshift}{\global\recordtally=2\relax}
\font\recordroman=cmr10
\font\recorditalic=cmti10
\let\recordfont\recordroman
\newcommand{\uprightrecords}{\global\let\recordfont\recordroman}
\newcommand{\slantedrecords}{\global\let\recordfont\recorditalic}
\begin{document}
Opening remarks of the survey office. \firstshift

Records of the station follow. \uprightrecords

NOTES

Shift number \the\recordtally.

{\recordfont Station ledger entry}
\end{document}
`.replace('NOTES', notes);
  const s = await session(t, source);
  assert.deepEqual(s.engine.defWatch, ['recordfont', 'recordtally']);
  const ledger = () => s.engine.blocks.find((block) => block.text.includes('Station ledger entry'));
  const fontsOf = (block) => JSON.stringify(block.galley.fonts);
  assert.equal(s.count('Shiftnumber1'), 1);
  assert.match(fontsOf(ledger()), /cmr10/);
  await s.replace('office. \\firstshift', 'office. \\secondshift');
  await drain(s.engine, 120_000);
  assert.equal(s.count('Shiftnumber2'), 1);
  assert.equal(s.count('Shiftnumber1'), 0);
  await s.replace('follow. \\uprightrecords', 'follow. \\slantedrecords');
  await drain(s.engine, 120_000);
  assert.match(fontsOf(ledger()), /cmti10/);
  assert.doesNotMatch(fontsOf(ledger()), /cmr10/);
});

test('a conditional set by its own name in a block reaches the blocks after it', opts, async (t) => {
  const source = String.raw`\documentclass{article}
\newif\ifdraftmode
\begin{document}
Opening remarks of the survey office.

NOTES

Status of this copy: \ifdraftmode Draft\else Final\fi.
\end{document}
`.replace('NOTES', notes);
  const s = await session(t, source);
  assert.deepEqual(s.engine.defWatch, ['ifdraftmode']);
  assert.equal(s.count('copy:Final'), 1);
  await s.replace('survey office.\n', 'survey office.\n\\draftmodetrue\n');
  await drain(s.engine, 120_000);
  assert.equal(s.count('copy:Draft'), 1);
  assert.equal(s.count('copy:Final'), 0);
  await s.replace('\\draftmodetrue\n', '');
  await drain(s.engine, 120_000);
  assert.equal(s.count('copy:Final'), 1);
});

test('a document whose definitions assign nothing reports no digest', opts, async (t) => {
  const s = await session(t, form.replace('\\gdef\\attachment{Hourly plot}', 'Plot attached.'));
  assert.deepEqual(s.engine.defWatch, []);
  assert.equal(s.engine.defsReported, false);
  assert.ok(s.engine.blocks.every((block) => block.defSig == null));
  assert.ok(s.engine.blocks.every((block) => !('defs' in block.galley)));
});

const ledger = String.raw`\documentclass{article}
\newcommand{\formatline}[1]{\def\workbuffer{#1}\textbf{\workbuffer}}
\newcommand{\currenttitle}{}
\newcommand{\recordtitle}[1]{\renewcommand{\currenttitle}{#1}\emph{\currenttitle}}
\newcommand{\attachment}{None}
\newcommand{\includeplot}{\gdef\attachment{Hourly plot}}
\begin{document}
Opening remarks of the survey office. \formatline{Station ledger} \recordtitle{Hourly readings}

NOTES

Requested attachment: \attachment.

Closing remarks of the survey office.
\end{document}
`.replace('NOTES', notes);

test('text typed into the argument a work name holds moves nothing after the block', opts, async (t) => {
  const s = await session(t, ledger);
  // (\workbuffer and \currenttitle are set before they are read, every time)
  assert.deepEqual(s.engine.defWatch, ['attachment']);
  assert.deepEqual(s.engine.defMaybe, ['workbuffer']);
  assert.ok(s.engine.blocks.every((block) => typeof block.defSig === 'string'), 'every block reports the watched names');
  const boots = s.engine.rootBoots;
  assert.equal(s.engine.defsReported, true, 'the root said so when it connected');
  for (const [from, to] of [['Station ledger', 'Station register'], ['Hourly readings', 'Daily readings']]) {
    await s.replace(from, to);
    assert.ok(['clean', 'verify'].includes(s.engine.lastWalkTrace.verdict), JSON.stringify(s.engine.lastWalkTrace));
    assert.notEqual(s.engine.pendingChain?.kind, 'rebuild');
    await drain(s.engine, 120_000);
  }
  assert.equal(s.count('Stationregister'), 1);
  assert.equal(s.count('Stationledger'), 0);
  assert.equal(s.count('Dailyreadings'), 1);
  assert.equal(s.count('Hourlyreadings'), 0);
  assert.equal(s.engine.rootBoots, boots);
});

test('a work name a block of the body comes to name is watched from then on', opts, async (t) => {
  const s = await session(t, ledger);
  const boots = s.engine.rootBoots;
  // (the paragraph reads what the call in the first one left)
  await s.replace('Closing remarks', 'Held: \\workbuffer. Closing remarks');
  await drain(s.engine, 120_000);
  assert.equal(s.engine.rootBoots, boots + 1, 'the root is booted again, to report the name');
  assert.deepEqual(s.engine.defWatch, ['attachment', 'workbuffer']);
  assert.deepEqual(s.engine.defMaybe, []);
  assert.equal(s.count('Held:Stationledger.'), 1);
  await s.replace('Station ledger', 'Station register');
  await drain(s.engine, 120_000);
  assert.equal(s.count('Held:Stationregister.'), 1);
  assert.equal(s.count('Held:Stationledger.'), 0);
  assert.equal(s.engine.rootBoots, boots + 1);
});

test('a work name that means something at \\begin{document} is watched by the daemon', opts, async (t) => {
  const source = String.raw`\documentclass{article}
\newcommand{\tightlines}{\setlength{\parindent}{0pt}\hspace*{\parindent}}
\begin{document}
Opening remarks of the survey office.

NOTES

Closing remarks of the survey office, long enough to fill more than a single line of the page so that the first line of the paragraph is told apart from the ones that follow it.
\end{document}
`.replace('NOTES', notes);
  const s = await session(t, source);
  // (a parameter of the format: every block after a call reads it)
  assert.deepEqual(s.engine.defWatch, []);
  assert.deepEqual(s.engine.defMaybe, ['parindent']);
  assert.equal(s.engine.defsReported, true, 'the root said so when it connected');
  assert.ok(s.engine.blocks.every((block) => typeof block.defSig === 'string'), 'the daemon reports the name');
  const closing = () => s.engine.blocks.find((block) => block.text.includes('Closing remarks'));
  const before = closing().galleyHash;
  await s.replace('survey office.\n', 'survey office.\\tightlines\n');
  await drain(s.engine, 120_000);
  assert.notEqual(closing().galleyHash, before, 'the paragraph far below is typeset without its indent');
  await s.replace('office.\\tightlines', 'office.');
  await drain(s.engine, 120_000);
  assert.equal(closing().galleyHash, before);
  assert.equal(s.engine.rootBoots, 1);
});

test('a work name read through \\csname, or by a file a block reads, is watched', opts, async (t) => {
  const s = await session(t, ledger);
  const boots = s.engine.rootBoots;
  await s.replace('Closing remarks', 'Held: \\csname workbuffer\\endcsname. Closing remarks');
  await drain(s.engine, 120_000);
  assert.equal(s.engine.rootBoots, boots + 1);
  assert.deepEqual(s.engine.defWatch, ['attachment', 'workbuffer']);
  assert.equal(s.count('Held:Stationledger.'), 1);
  await s.replace('Station ledger', 'Station register');
  await drain(s.engine, 120_000);
  assert.equal(s.count('Held:Stationregister.'), 1);
  // a file read inside a block: its text is not the block's, so every work name counts as read
  writeFileSync(path.join(path.dirname(s.engine.file), 'title.tex'), 'Title: \\currenttitle.\n');
  await s.replace('Requested attachment', '{\\input{title.tex}} Requested attachment');
  await drain(s.engine, 120_000);
  assert.equal(s.engine.rootBoots, boots + 2);
  assert.deepEqual(s.engine.defWatch, ['attachment', 'currenttitle', 'workbuffer']);
  assert.equal(s.count('Title:Hourlyreadings.'), 1);
  await s.replace('Hourly readings', 'Daily readings');
  await drain(s.engine, 120_000);
  assert.equal(s.count('Title:Dailyreadings.'), 1);
  assert.equal(s.count('Title:Hourlyreadings.'), 0);
});
