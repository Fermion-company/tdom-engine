// tex64-internal #139: a head or foot nothing can prove. A slot that draws
// (one picture in the head that paints the running head, its rules and the
// folio: the entry's `hg`) has no runs to stand in for its band, and a band
// is shown only while F4 proves it for the source the engine holds. Typed
// into, such a sheet showed neither head nor folio from the first keystroke
// until the next exact PDF: 110 s after the last key on a 30-page booklet
// whose compile takes 35 s, and never while the typing went on.
//
// The rule tried here (the owner's decision, to be measured before it is
// taken): such a slot keeps the band its sheet last had from an exact page
// of this document until the next exact page replaces it. What it shows is
// the head of the source that band was cut from, so an edit that changes the
// head shows the old one for that long. It never shows a band where the band
// is known not to be the sheet's, and a slot whose runs are shown keeps its
// runs: the heads of text and rules are decided as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { furnitureChoice, hfBandChunkKey, hfRenderChunkKey } from '../engine/checkpoint/display-list.js';
import { bandKept, bandShown, cutWanted, geometryKey, keepEarlierPaper } from '../engine/checkpoint/canonical-arrival.js';
import { rootKey } from '../engine/checkpoint/header-scheduler.js';

const geo = { oddsidemargin: 0, topmargin: 0, headheight: 12, headsep: 25, textheight: 600, textwidth: 400, footskip: 30,
  paperwidth: 600, paperheight: 800 };
const run = (t) => ({ t, f: 'F', s: 10, x: 0, dy: 0, w: 10 });
const box = (...texts) => [{ k: 'box', h: 8, d: 2, runs: texts.map(run) }];
const band = (v, rec = {}) => ({ wBp: 600, hBp: 100, v, canonicalId: 1, rec });
const bandsOf = (n, key = hfBandChunkKey, v = 20) => new Map(['h', 'f'].map((which, i) => [key(n, which), band(v + i)]));
// what page 1 draws: `@k` marks a band kept without proof
const chosen = ({ hf, chunks = new Map(), proved = false, kept = true, entry = true, provisional = true }, n = 1) => {
  const choice = furnitureChoice(n, geo, { chunks, hf, hfBandShown: () => proved, hfBandKept: () => kept,
    hfEntryShown: (which) => (typeof entry === 'function' ? entry(which) : entry), hfProvisional: () => provisional });
  const slot = (c) => (c?.band ? `band${c.band.v}${c.kept ? '@k' : ''}` : c?.entry ? 'entry' : null);
  return { h: slot(choice.h), f: slot(choice.f), folio: choice.folio };
};

test('a head that draws keeps its sheet\'s last band, and the empty foot under it keeps the band the head\'s picture painted into', () => {
  const picture = new Map([[1, { h: [], f: [], hg: 1 }]]);
  const bands = bandsOf(1);
  assert.deepEqual(chosen({ hf: picture, chunks: bands }), { h: 'band20@k', f: 'band21@k', folio: false });
  assert.deepEqual(chosen({ hf: picture, chunks: bands, proved: true }), { h: 'band20', f: 'band21', folio: false },
    'a band F4 proves is drawn as proved');
  assert.deepEqual(chosen({ hf: picture, chunks: bands, kept: false }), { h: 'entry', f: 'entry', folio: false },
    'a band that may not stay: nothing, as before');
  assert.deepEqual(chosen({ hf: picture }), { h: 'entry', f: 'entry', folio: false }, 'no band to keep: nothing, as before');
  // (fancyhdr's \footrule of no height is all an empty foot holds)
  const noRule = [{ k: 'box', h: 3.6, d: 0, runs: [{ rule: true, x: 0, dy: -3.6, w: 317.5, h: 0 }] }];
  assert.deepEqual(chosen({ hf: new Map([[1, { h: [], f: noRule, hg: 1 }]]), chunks: bands }), { h: 'band20@k', f: 'band21@k', folio: false });
  const ruled = [{ k: 'box', h: 3.6, d: 0, runs: [{ rule: true, x: 0, dy: -3.6, w: 317.5, h: 0.4 }] }];
  assert.deepEqual(chosen({ hf: new Map([[1, { h: [], f: ruled, hg: 1 }]]), chunks: bands }), { h: 'band20@k', f: 'entry', folio: false },
    'a foot with a rule of its own keeps its runs');
  const footDraws = new Map([[1, { h: [], f: [], fg: 1 }]]);
  assert.deepEqual(chosen({ hf: footDraws, chunks: bands }), { h: 'band20@k', f: 'band21@k', folio: false },
    'the same the other way round');
});

test('a sheet no entry describes yet keeps the bands of the last exact page it had', () => {
  assert.deepEqual(chosen({ hf: new Map(), chunks: bandsOf(1) }), { h: 'band20@k', f: 'band21@k', folio: false });
  assert.deepEqual(chosen({ hf: new Map(), chunks: bandsOf(1), kept: false }), { h: null, f: null, folio: true },
    'without one: the provisional folio, as before');
});

test('a slot of text and rules is never given a kept band: its runs, or the provisional presentation, as before', () => {
  const text = new Map([[1, { h: box('Head'), f: box('Sheet 1') }]]);
  const bands = bandsOf(1);
  assert.deepEqual(chosen({ hf: text, chunks: bands }), { h: 'entry', f: 'entry', folio: false });
  assert.deepEqual(chosen({ hf: text, chunks: bands, entry: false }), { h: null, f: null, folio: true },
    'runs that are not the page\'s now: the band still goes with the first keystroke (Astra audits 1-5)');
  assert.deepEqual(chosen({ hf: text, chunks: bands, entry: false, provisional: false }), { h: null, f: null, folio: false });
  const emptyBoth = new Map([[1, { h: [], f: [] }]]);
  assert.deepEqual(chosen({ hf: emptyBoth, chunks: bands }), { h: 'entry', f: 'entry', folio: false },
    'neither slot draws: an empty entry takes no band');
});

test('beside a head that draws, a foot of runs keeps its runs', () => {
  const mixed = new Map([[1, { h: [], f: box('Sheet 1'), hg: 1 }]]);
  const bands = bandsOf(1);
  assert.deepEqual(chosen({ hf: mixed, chunks: bands }), { h: 'band20@k', f: 'entry', folio: false });
  assert.deepEqual(chosen({ hf: mixed, chunks: bands, entry: (which) => which === 'h' }), { h: 'band20@k', f: null, folio: true },
    'its runs hidden: the provisional folio, not the band');
});

test('of the two bands a sheet holds, the furniture render\'s (of the later source) is the one kept', () => {
  const picture = new Map([[1, { h: [], f: [], hg: 1 }]]);
  const chunks = new Map([...bandsOf(1), ...bandsOf(1, hfRenderChunkKey, 40)]);
  assert.deepEqual(chosen({ hf: picture, chunks }), { h: 'band40@k', f: 'band41@k', folio: false });
});

// bandKept: the conditions a kept band stays under.
function engineWith(spec = {}, more = {}) {
  const pages = [{ number: 1, draw: [] }, { number: 2, draw: [] }];
  const specOf = (n) => ({ page: n, folio: n, fmt: 'arabic', style: 'fancy', lmark: '', rmark: '', fl: '', ...(n === 2 ? spec : {}) });
  const engine = {
    opening: null, closed: false, mode: 'structured', previewPolicy: 'structured', tateExact: false, updating: false,
    srcRev: 9, pages, file: 'main.tex', rootBoots: 1, preDigest: 'p', geometry: geo, hfPaperAfter: 1,
    currentSpecs: { pages, specs: pages.map((page) => specOf(page.number)), sig: 'layout' },
    hf: new Map(), chunks: new Map(), getSource: () => 'the source now',
    canonical: { compilationIdentity: () => ({ srcHash: 'now' }) },
    ...more,
  };
  return engine;
}
const recOf = (engine, n = 2, more = {}) => ({
  gen: { id: 4, rev: 5, root: rootKey(engine), srcLength: 3, srcHash: 'then' }, n, geometry: geometryKey(engine.geometry),
  spec: { page: n, folio: n, fmt: 'arabic', style: 'fancy', lmark: 'Old title', rmark: '', fl: '' }, ...more,
});

test('a band stays on its own sheet while the sheet is still one that has it', () => {
  const engine = engineWith({ lmark: 'New title' });
  const page = engine.pages[1];
  const rec = recOf(engine);
  assert.equal(bandShown(engine, page, { rec }, 'h'), false, 'F4 does not prove it for this source');
  assert.equal(bandKept(engine, page, { rec }), true, 'another mark: the old head stays until the next exact page');
  assert.equal(bandKept(engine, engine.pages[0], { rec }), false, 'never on another sheet');
  assert.equal(bandKept(engineWith({ style: 'empty' }), page, { rec }), false);
});

test('a band does not stay where it is known not to be the sheet\'s', () => {
  const kept = (spec, more, recMore) => {
    const engine = engineWith(spec, more);
    return bandKept(engine, engine.pages[1], { rec: recOf(engineWith(), 2, recMore) });
  };
  assert.equal(kept(), true);
  assert.equal(kept({ style: 'empty' }), false, 'the sheet\'s style draws nothing now');
  assert.equal(kept({ fl: 'p' }), false, 'the sheet is a float page now');
  assert.equal(kept({ style: 'plain' }), false, 'another page style');
  assert.equal(kept({ folio: 7 }), false, 'another folio');
  assert.equal(kept({ fmt: 'roman' }), false, 'another number format');
  assert.equal(kept({}, { geometry: { ...geo, paperheight: 700 } }), false, 'another geometry');
  assert.equal(kept({}, { rootBoots: 2 }), false, 'another root');
  assert.equal(kept({}, { hfPaperAfter: 5 }), false, 'a paper from before the preamble the document has now');
  assert.equal(kept({ fl: 't' }), true, 'a float that landed on it does not take the band away');
});

test('a furniture render\'s band stays under the same conditions', () => {
  const engine = engineWith({ lmark: 'New title' });
  const rec = { render: true, n: 2, geometry: geometryKey(geo), root: rootKey(engine), gen: { render: true, rev: 6, root: rootKey(engine) },
    spec: { page: 2, folio: 2, fmt: 'arabic', style: 'fancy', lmark: 'Old title', rmark: '', fl: '' } };
  assert.equal(bandKept(engine, engine.pages[1], { rec }), true);
  assert.equal(bandKept(engineWith({}, { rootBoots: 2 }), engine.pages[1], { rec }), false);
});

// keepEarlierPaper: the first exact paper of a document typed in before it landed.
function typedPast(more = {}, info = {}) {
  const engine = engineWith({}, more);
  const pumped = [];
  engine.canonical = {
    ...engine.canonical,
    info: () => ({ id: 3, rev: 2, pageCount: 2, papers: [1, 2, 3].map(() => ({ w: geo.paperwidth, h: geo.paperheight })), ...info }),
    inputEpoch: 1, generationCertificate: () => ({ inputEpoch: 1 }),
    buildLease: null, pageSVG: async (n) => { pumped.push(n); return null; },
  };
  engine.chunks.furnitureGenerations = new Map();
  return { engine, pumped };
}
const helpers = { asyncRepaginate: () => {}, waitForIdle: async () => true, waitBetween: async () => true };

test('the paper of a revision the typing has passed is taken for the sheets nothing describes, while no generation is bound', async () => {
  const { engine, pumped } = typedPast();
  await keepEarlierPaper(engine, helpers);
  assert.equal(engine.hfCanon?.id, 3);
  assert.equal(engine.hfCanon.loose, true);
  assert.deepEqual([...engine.hfCanon.binding.pages.keys()], [1, 2]);
  assert.deepEqual(pumped.sort(), [1, 2], 'its pages are asked for: no entry describes the sheets yet');
  const rec = engine.hfCanon.binding.pages.get(2);
  assert.equal(cutWanted(engine, rec, engine.pages[1]), true);
  assert.equal(bandShown(engine, engine.pages[1], { rec }, 'h'), false, 'nothing proves it');
  assert.equal(bandKept(engine, engine.pages[1], { rec }), true);
  engine.hf = new Map([[2, { h: box('Head'), f: box('2') }]]);
  assert.equal(cutWanted(engine, rec, engine.pages[1]), false, 'runs describe the sheet: its band is not cut');
  engine.hf = new Map([[2, { h: [], f: [], hg: 1 }]]);
  assert.equal(cutWanted(engine, rec, engine.pages[1]), true, 'a head that draws: it is');
});

test('it is not taken where it is not this document\'s last exact paper', async () => {
  const taken = async (more, info) => {
    const { engine } = typedPast(more, info);
    await keepEarlierPaper(engine, helpers);
    return !!engine.hfCanon;
  };
  assert.equal(await taken(), true);
  assert.equal(await taken({}, { rev: 9 }), false, 'the source the engine holds: it binds (F3)');
  assert.equal(await taken({ hfPaperAfter: 2 }), false, 'a paper from before this opening, preamble or root');
  assert.equal(await taken({}, { pageCount: 3 }), false, 'another page count');
  assert.equal(await taken({}, { papers: [1, 2].map(() => ({ w: geo.paperwidth, h: 700 })) }), false, 'another paper size');
  assert.equal(await taken({}, { error: 'failed' }), false);
  assert.equal(await taken({ hfBindings: new Map([[1, {}]]) }), false, 'a generation is bound: its bands are the last proved ones');
  assert.equal(await taken({ opening: { rev: 9 } }), false);
  assert.equal(await taken({ updating: true }), false);
  assert.equal(await taken({ previewPolicy: 'canonical' }), false);
  const stale = typedPast();
  stale.engine.canonical.generationCertificate = () => ({ inputEpoch: 0 });
  await keepEarlierPaper(stale.engine, helpers);
  assert.equal(stale.engine.hfCanon ?? null, null, 'a project input changed since it was compiled');
});
