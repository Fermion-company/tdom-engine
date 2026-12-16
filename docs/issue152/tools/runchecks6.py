from parity import *
os.chdir(R)
def single(root,side,cmd,paired=None,expected=0):
    name=root
    while True:
        if not (R/'guard'/(name+'.json')).exists():
            check_power()
            rc=trial(name,side,cmd,paired)
            if rc==30:check_power()
            if rc==31 and paired and key(state())!=paired:return None
            if rc==1 and expected!=1:raise SystemExit('failure '+name)
        g=get(name)
        if g.get('rc')==expected and not g.get('sleep') and 'change' not in g and valid(g['after']) and key(g['before'])==key(g['after']) and (not paired or paired==key(g['before'])) and g['load1']<8:
            return name
        if g.get('rc') is not None and g.get('rc')!=expected:raise SystemExit('unexpected result '+name)
        name+='r'
def checks(id):
    hot=single('hot-B'+id,'B',['bash','-c','cd "$TDOM_ENGINE_DIR" && node --test tests/hot-path.test.js'])
    assert 'pass 83' in (R/'guard'/(hot+'.log')).read_text()
    progress(hot+' は83件通過。続いて同一条件でfarmを比較。')
    cmd=['bash','-c','cd "$TDOM_ENGINE_DIR" && npm run farm']
    while True:
        a=single('farm-A'+id,'A',cmd,expected=1)
        b=single('farm-B'+id,'B',cmd,key(get(a)['before']),1)
        if b:break
        id+='x'
    farm(a,b)
    progress(a+' と '+b+' は時間以外の出力が一致。')
def prepare(n):
    name=single('prep'+n,'A',['node','prep.mjs','new','b'+n])
    for k in ('pdf','synctex.gz'):assert (R/('projects/b'+n)/('main.'+k)).is_file()
    output=capture('pdfinfo',str(R/('projects/b'+n)/'main.pdf'))
    assert int(re.search('^Pages:\\s*(\\d+)',output,re.M)[1])==int(n)
    progress(name+' のPDFページ数とSyncTeXを確認。')
if __name__=='__main__':
    if not own():acquire()
    check_power()
    if sys.argv[1]=='prep':
        for n in sys.argv[2:]:prepare(n)
    else:checks(sys.argv[1])
