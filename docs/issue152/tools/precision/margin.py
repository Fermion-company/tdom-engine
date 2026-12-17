from pathlib import Path
E=Path('../reopen-engine')
p=E/'tests/reopen-paragraph.test.js'
s=p.read_text()
s=s.replace("  after.at(-1).glyphs[0].d = 'M 0 5 L 5 -8 Z';", """  const last = after[1].glyphs.at(-1);
  last.x = p.x + p.width - 4.97;
  assert.ok(verifyChange(p, rows(), after));
  last.x += 0.5;
  assert.equal(verifyChange(p, rows(), after), false);
  last.x -= 0.5;
  after.at(-1).glyphs[0].d = 'M 0 5 L 5 -8 Z';""")
p.write_text(s)
p=E/'engine/checkpoint/reopen-paragraph.js'
s=p.read_text().replace('box, delta = 0) {','box, delta = 0, tolerance = 0.001) {').replace('p.x - 0.001 && x + box.right <= p.x + p.width + 0.001','p.x - tolerance && x + box.right <= p.x + p.width + tolerance').replace('      const box = inkBox(g.d, boxes);','''      // New paths are not clipped to the eraser. Allow ordinary lateral
      // side bearings within the same tolerance as the Build word check.
      const box = inkBox(g.d, boxes);''').replace('inside(p, g.x, g.y, box, delta)','inside(p, g.x, g.y, box, delta, 0.49)')
p.write_text(s)
