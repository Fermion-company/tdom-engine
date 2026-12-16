# The re-recorded B takes against REPORT-display.md 1.2, 1.3 and 1.5: white
# intervals (demo/states.py, unchanged), the first visible edit (the first
# raw frame whose third-paragraph crop changes once the host has painted the
# patch: reproduces every manual mark of the previous B takes), the folio
# in every raw frame, and the heading shift (demo/registration.py).
# usage: python check_takes.py [--old] 1 3 6 9   (--old: the previous takes in demo/, read only)
import sys, os, json
from pathlib import Path
OLD = '--old' in sys.argv
D = Path(__file__).resolve().parent.parent / 'demo' if OLD else Path(__file__).resolve().parent
sys.path.insert(0, str(D.parent / 'demo'))
os.chdir(D)
from scan import scan
from states import analyze
from registration import run as align
from view import take
from PIL import Image
import numpy as np
PREV = {1: (2195.36, 2), 3: (2407.68, 0), 6: (2329.76, 0), 9: (1746.73, 2)}
BOX = (2960, 179, 3030, 240)          # the folio, +-8 logical px around both papers' place
out = {}
for s in map(int, [a for a in sys.argv[1:] if a != '--old']):
    tag = f'{s}-B'
    d, j = take(tag)
    if not (d / 'signals.json').exists(): scan(tag)
    st = json.loads((d / 'states.json').read_text()) if (d / 'states.json').exists() else analyze(tag, review=False)
    sig = json.loads((d / 'signals.json').read_text())
    ev = sorted(j['events'], key=lambda x: x['ms'])
    inputs = [e for e in ev if 'targetMs' in e]
    prev, k = PREV[s]
    t = inputs[k]['ms']
    patch = next((e for e in ev if e['event'] == 'patch' and e['ms'] > t and e.get('bands')), None)
    first = next((r for r in sig if patch and r['at'] >= patch['ms'] - 20 and r.get('diff', 0) > 90), None)
    delay = round(first['at'] - t, 2) if first else None
    # folio
    sync = next(e['ms'] for e in ev if e['event'] == 'syncTeX')
    rows = []
    for r in sorted(j['frames'], key=lambda q: q['epoch']):
        at = r['epoch'] - j['openEpochMs']
        if at > j['cut']: continue
        a = np.asarray(Image.open(d / 'raw' / r['file']).convert('L').crop(BOX))
        rows.append((round(at, 2), r['file'], int((a < 160).sum())))
    start = next(i for i, (at, f, n) in enumerate(rows) if at > sync + 500 and n > 0)
    ref = rows[start][2]
    missing = [x for x in rows[start:] if x[2] < ref * 0.5]
    blanks = [b for b in st['blank']]
    shift = align(tag)
    res = dict(take=d.name, handoff=j['handoff'], cut=j['cut'], inputMs=t, patchDomMs=patch and patch['ms'],
               firstVisible=first and first['file'], firstVisibleMs=first and first['at'], delayMs=delay,
               delayLimitMs=round(prev * 1.1, 1), delayPass=delay is not None and delay <= prev * 1.1,
               folioRef=ref, folioFrom=rows[start][0], folioFrames=len(rows) - start, folioMissing=missing,
               blank=[dict(start=b['start'], end=b.get('end'), duration=b.get('duration')) for b in blanks],
               blankPass=all((b.get('duration') or 1e9) <= 100 for b in blanks), heading=shift)
    out[tag] = res
    if not OLD: (d / 'check.json').write_text(json.dumps(res, indent=1, ensure_ascii=False))
    print(tag, d.name, 'handoff', j['handoff'], '| first visible', res['firstVisible'], delay, 'ms (limit', res['delayLimitMs'], ')',
          '| folio frames', res['folioFrames'], 'missing', len(missing), '| blanks', res['blank'], '| heading', shift[2])
json.dump(out, open(Path(__file__).resolve().parent / ('check-takes-old.json' if OLD else 'check-takes.json'), 'w'), indent=1, ensure_ascii=False)
