exec(open(__file__.replace('harden.py','edit.py')).read().split("change('engine/")[0])
p='engine/checkpoint/reopen-paragraph.js'
change(p,'export function verifyChange(p, old, after) {',"""// A restored prefix can load faces absent from the old paragraph.
// A canvas band, unlike an SVG overflow area, clips the actual ink.
export function restoredInkFits(p, old, after) {
  if (!after?.length || !old?.length) return false;
  const boxes = new Map();
  const dy = after.at(-1).y - old.at(-1).y;
  return after.every((row, n) => row.glyphs.length &&
    near(row.y, p.first + n * p.step) && row.glyphs.every(g => {
      const box = inkBox(g.d, boxes);
      return box && near(g.y, row.y) && inside(p, g.x, g.y, box, dy);
    }));
}

export function verifyChange(p, old, after) {""")
p=E/'engine/checkpoint/reopen-outlines.js'
s=p.read_text().replace("import { verifyParagraph, verifyChange,","import { verifyParagraph, verifyChange, restoredInkFits,")
s=s[:s.index("      if (!after?.length")]+"      if (!restoredInkFits(p, old, after)) return { reason: 'extent' };\n"+s[s.index("      p.after ="):]
p.write_text(s)
p=E/'engine/checkpoint/reopen-run.js'
s=p.read_text().replace("    return child;\n  } finally", """    return child;
  } catch (err) {
    // A timed out first JOB may have forked but not yet connected.
    // STEP has no new child. Never send a signal to its parent.
    const pid = children.get(id);
    if (fork && !err.tdomInfra && (err.tdomTimeout || signal.aborted)) {
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== peer.pid) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      } else if (!pid) {
        (engine.cancelledJobIds ??= new Set()).add(id);
        setTimeout(() => engine.cancelledJobIds?.delete(id), 30000).unref();
      }
    }
    throw err;
  } finally""")
s=s.replace('blocks.push({p,results});','blocks.push({ p, results });')
p.write_text(s)
p=Z=Path(__file__).resolve().parent/'project.mjs'
s=p.read_text().replace('verifyParagraph,flowRisk','verifyParagraph,restoredInkFits,flowRisk')
s=s.replace(" const fail=flowRisk"," if(!restoredInkFits(p,previous,after))return 'clipped'\n const fail=flowRisk")
p.with_name('verified.mjs').write_text(s.replace("D+'/patches.jsonl'","D+'/verified.jsonl'"))
