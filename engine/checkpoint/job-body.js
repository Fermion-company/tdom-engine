import { subfileOpenTeX, subfileCloseTeX } from './subfile.js';
import { labelDefBody, startsAddvspace } from './util/tex.js';
import { trailingGlueSpec } from './util/galley.js';
import { instrumentEditRegions } from '../edit-regions.js';

export function buildLastskipPrimer(block, idx, blocks) {
  if (idx <= 0 || !startsAddvspace(block.text)) return '';
  const pv = JSON.parse(blocks[idx - 1].stateVec ?? '[]');
  const ls = pv.at(-1) ?? 0;
  if (!ls) return '';
  const g = trailingGlueSpec(blocks[idx - 1].galley, ls);
  return `\\directlua{tdom_prime_lastskip(${g.widthSp},${g.stretchSp},${g.shrinkSp},` +
    `${g.stretchOrder},${g.shrinkOrder})}`;
}

const SP_PER_BP = 65781.76;

/** The room the page builder gave each part of the block's tabularray long
 * tables (rescue-offsets.js), for the job to break them there. */
export function tableRoomsTeX(block) {
  if (!block.tableRooms?.length) return '';
  const sp = (bp) => Math.round(bp * SP_PER_BP);
  const rooms = block.tableRooms.map((r) => `{${r.n},${r.s},${sp(r.room)},${r.top ? 1 : 0},${sp(r.shrink)}}`);
  return `\\directlua{tdom_table_rooms({${rooms.join(',')}})}`;
}

export function buildJobBlockBody({
  block,
  idx,
  blocks,
  ck,
  override,
  labelTable,
  hrefTable,
  geometry,
  volatilePrelude,
  defsPrelude = '',
}) {
  let body;
  let jobId;
  let refSnapshot = null;
  let prelude = '';
  // (override.text: another version of the block, typeset as its own job
  // would be, with the refs its galley read: name-run.js)
  const text = override?.text ?? block.text;
  if (override && override.text == null) {
    // raw job (rescue continuation): caller supplies the exact body
    body = Buffer.from(override.body, 'utf8');
    jobId = override.id;
  } else {
    // Labels are defined in descendant lineages only; when resuming from an
    // ancestor snapshot, forward-referenced values must be injected so this
    // block sees the document-wide truth. A freshly EDITED block has no
    // galley yet (diffBlocks re-minted it), so its refs must come from the
    // new text itself — otherwise editing any \ref-bearing paragraph froze
    // its references at '??' until some label happened to move (found by
    // the Phase-0 fuzzer, corpus/06 seed 7).
    // A stale-first block carries its previous galley while new source is
    // being typeset. Literal refs removed by the edit must not survive just
    // because they existed in that old galley; clean blocks still seed from
    // the harvested list so macro-generated references remain supported.
    const refKeys = new Set(override ? (override.refs ?? []) : block.sourceChanged ? [] : (block.galley?.refs ?? []));
    const REF_USE_RE = /\\(?:ref|eqref|pageref|vref|vpageref|autoref|nameref|cref|Cref)\*?\s*\{([^}]+)\}/g;
    // A single r@ definition serves every use of a key in the JOB.
    // A numeric hint cannot also supply a page, title or cleveref record.
    let numeric;
    for (const m of text.matchAll(REF_USE_RE)) {
      for (const k of m[1].split(',')) {
        const key = k.trim();
        refKeys.add(key);
        if (labelTable.hints && !override) {
          numeric ??= new Map();
          numeric.set(key, numeric.get(key) !== false && (m[0] === `\\ref{${key}}` || m[0] === `\\eqref{${key}}`));
        }
      }
    }
    const CITE_USE_RE = /\\[a-zA-Z]*[cC]ite[a-zA-Z]*\*?\s*(?:\[[^\]]*\]\s*)*\{([^}]+)\}/g;
    for (const m of text.matchAll(CITE_USE_RE)) {
      for (const k of m[1].split(',')) refKeys.add('cite:' + k.trim());
    }
    // record the exact values injected below: resolvedInGalley compares
    // them against the live table instead of guessing from rendered text
    refSnapshot = {};
    const defs = [];
    for (const key of refKeys) {
      const live = labelTable.get(key);
      const hint = live === undefined && numeric?.get(key) ? labelTable.hintForJob(key) : null;
      const val = hint?.value ?? live;
      refSnapshot[key] = val;
      const cs = key.startsWith('cite:') ? `b@${key.slice(5)}` : `r@${key}`;
      if (val === undefined) {
        // vanished label: neutralize stale definitions in this lineage.
        // Only one the engine has held: a key it never held is defined, if
        // at all, by the document's own means (label-table.js), and stays.
        if (labelTable.ever?.has(key) ?? true) {
          defs.push(`\\global\\expandafter\\let\\csname ${cs}\\endcsname\\relax`);
        }
      } else if (key.startsWith('cite:')) {
        defs.push(`\\global\\@namedef{${cs}}{${val}}`);
      } else {
        const href = hint?.href ?? hrefTable?.get(key);
        defs.push(`\\global\\@namedef{${cs}}${labelDefBody(key, val, geometry?.hyperref === 1, href)}`);
      }
    }
    // \lastskip primer: this block is typeset on a freshly-seeded page, so
    // \lastskip is 0 — but in a continuous run the previous block's trailing
    // \addvspace would still be present, and this block's leading \addvspace
    // MAXes against it. Re-establish \lastskip from the previous block's
    // exit tdom@ls (sp) so the merge is exact; the daemon marks the primer
    // and drops it from the harvest (it is already in the previous galley).
    const primer = buildLastskipPrimer(override ? { text } : block, idx, blocks);
    const volatilePre = ck.vstale && idx > 0 ? volatilePrelude(idx) : '';
    // changed preamble declarations first: the checkpoint may predate them
    prelude =
      defsPrelude + volatilePre + tableRoomsTeX(block) + (defs.length ? `\\makeatletter ${defs.join(' ')}\\makeatother\n` : '') + primer;
    const edit = instrumentEditRegions(text);
    // Metadata stays on the source block; only the transient resident job
    // receives the zero-width attribute wrappers.
    if (!override) block.editRegions = edit.regions;
    // Never invent source tokens here. The lexical closure gate runs before
    // this function and LuaLaTeX itself certifies the resulting JOB.
    body = Buffer.from(prelude + edit.text, 'utf8');
    jobId = override?.id ?? block.id;
  }
  // A \subfile chapter's group and paths belong to every job of its first
  // and last block, the state continuation of a rescued block included: a
  // group opened by one and never closed (or the reverse) would unbalance
  // the whole lineage.
  const open = subfileOpenTeX(block);
  const close = subfileCloseTeX(block);
  if (open || close) body = Buffer.concat([Buffer.from(open, 'utf8'), body, Buffer.from(close, 'utf8')]);
  return { body, jobId, refSnapshot, prelude: open + prelude, suffix: close };
}
