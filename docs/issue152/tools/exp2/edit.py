from pathlib import Path
D=Path(__file__).resolve().parent
E=D.parent.parent/'reopen-engine'
H=D.parent.parent/'reopen-host'
def change(p,old,new):
 p=E/p
 s=p.read_text()
 assert old in s,old
 p.write_text(s.replace(old,new,1))
change('engine/reopen-preview.js','export function changedLines(before, after, limit)', 'export function changedLines(before, after, limit, saved = false)')
change('engine/reopen-preview.js','special.test(insert) || special.test(line.slice(start, start + n)) ||', '(saved ? !localEdit(line, now, start, start + n) : special.test(insert) || special.test(line.slice(start, start + n))) ||')
change('engine/reopen-preview.js','export function changedLines',r'''// Preserve every label token. A complete local decoration is allowed
// only in the new text, after the authenticated prefix is available.
function localEdit(line, now, start, end) {
  const ref = /\\(?:eqref|ref)\{[a-zA-Z0-9:._-]+\}/g;
  const before = [...line.matchAll(ref)], after = [...now.matchAll(ref)];
  if (before.length !== after.length || before.some((m, i) =>
    m[0] !== after[i][0] || start < m.index + m[0].length && end > m.index)) return false;
  const visible = now.replace(ref, '').replace(/\\(?:textbf|emph)\{([^{}\\$%&#^_~]+)\}/g, '$1');
  return !special.test(line.replace(ref, '')) && !special.test(visible) && !/[\u0000-\u001f]/.test(now);
}

export function changedLines''')
change('engine/reopen-paper.js','const changes = changedLines(this.source, text, budget / 4);','const changes = changedLines(this.source, text, budget / 4, !!this.saved);')
change('engine/reopen-paper.js','const patches = [];','if (this.saved && byPage.size !== 1) return null;\n    const patches = [];')
change('engine/reopen-paper.js','typeset({ page, size:', 'typeset({ page, saved: this.saved, size:')
change('engine/checkpoint/reopen-paragraph.js','export function locateParagraph(edit, index, page, tsv, geo, size)', 'export function locateParagraph(edit, index, page, tsv, geo, size, restored = false)')
change('engine/checkpoint/reopen-paragraph.js','if (paragraphRisk({ ...edit, now }) ||','if ((!restored && paragraphRisk({ ...edit, now })) ||')
change('engine/checkpoint/reopen-paragraph.js','if (compact(line) !== before) return null;', 'if (!restored && compact(line) !== before) return null;')
change('engine/checkpoint/reopen-paragraph.js','return { line, now, before, after, bodyStart,', 'return { line, now, before, after, offset, restored, bodyStart,')
change('engine/checkpoint/reopen-job.js',"import { randomUUID }","import { restoredJobs } from './reopen-run.js';\nimport { randomUUID }")
change('engine/checkpoint/reopen-job.js','const { signal, current, rev, page, entry, edits, sheets, size, budget, decline }','const { signal, current, rev, page, entry, edits, sheets, size, budget, decline, saved }')
change('engine/checkpoint/reopen-job.js','const reason = paragraphRisk(edit);','const reason = !saved && paragraphRisk(edit);')
change('engine/checkpoint/reopen-job.js','entry.tsv, engine.geometry, size);','entry.tsv, engine.geometry, size, !!saved);')
change('engine/checkpoint/reopen-job.js','    const blocks = [];','''    if (saved) {
      try {
        const blocks = await restoredJobs(engine, root, saved, paragraphs, signal, owned, paragraphJob);
        if (!owned()) return decline('superseded');
        const result = await draw({ blocks, image: entry.image, budget }, signal);
        return owned() && result?.rows || decline(result?.reason ?? 'worker');
      } catch (err) {
        return decline(/^(?:seed|readback|input|prefix|state|entry|lineage|boundary|range|job|expired|superseded)$/.test(err.message)
          ? err.message : 'replay');
      }
    }
    const blocks = [];''')
change('engine/checkpoint/reopen-outlines.js','import { runOutlinePieces }', 'import { lineFidelity, runOutlinePieces }')
change('engine/checkpoint/reopen-outlines.js','    const glyphs = [];','    if (p.restored && lineFidelity(unit.ln, fonts, galley.backend).exact) return null;\n    const glyphs = [];')
change('engine/checkpoint/reopen-outlines.js','    if (!verifyChange(p, old, after))', '''    if (p.restored) {
      if (!after?.length || after.some((r,k) => Math.abs(r.y - p.first - p.step * k) > 0.49 ||
          r.glyphs.some(g => Math.abs(g.y - r.y) > 0.49 || g.x < p.x - 0.49 || g.x > p.x + p.width))) {
        return {reason:'extent'};
      }
      p.after = after.flatMap(r => r.glyphs.map(g => g.text)).join('');
    } else if (!verifyChange(p, old, after))''')
