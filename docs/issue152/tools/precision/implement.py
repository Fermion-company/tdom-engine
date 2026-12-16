from pathlib import Path
E=Path('../reopen-engine')
P=Path('precision')
t=E/'tests/reopen-paragraph.test.js'
s=t.read_text()
if 'flowRisk' not in s:t.write_text(s.replace('verifyChange, composePage','verifyChange, flowRisk, composePage')+(P/'test.add').read_text())
d=E/'engine/checkpoint'
f=d/'reopen-paragraph.js'
s=f.read_text()
assert 'flowRisk' not in s
s=s.replace('  return { line, now, refs, before, after, prefix:', '''  const bodyHeight = Math.max(...printed[0].map(w => w.height));
  let bodyStart = y;
  for (const row of rows) {
    for (const w of row) {
      if (w.y >= top && w.height <= bodyHeight + 0.49) bodyStart = Math.min(bodyStart, w.y);
    }
  }
  return { line, now, refs, before, after, bodyStart, prefix:''')
s=s.replace('export function composePage', (P/'flow.add').read_text()+'export function composePage')
f.write_text(s)
f=d/'reopen-outlines.js'
s=f.read_text().replace('verifyChange, composePage','verifyChange, flowRisk, composePage').replace('    checked.push({p, old, after});', '''    const reason = flowRisk(p, old, after, svg);
    if (reason) return { reason };
    checked.push({p, old, after});''')
f.write_text(s)
