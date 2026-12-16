from pathlib import Path
import json,sys
path=Path('takes/marks.json')
data=json.loads(path.read_text())
data.update(json.loads(sys.stdin.read()))
path.write_text(json.dumps(data,ensure_ascii=False,indent=1))
