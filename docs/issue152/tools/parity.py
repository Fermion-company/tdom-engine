from matrix import *
def farm(a,b):
 meta=[]
 for label in (a,b):
    info=get(label)
    assert info['rc']==1 and not info['sleep'] and key(info['before'])==key(info['after']) and valid(info['before']) and valid(info['after']) and 'change' not in info
    log=(R/'guard'/(label+'.log')).read_text()
    norm=re.sub(r'\b\d+(?:\.\d+)?s\b', 'TIME',log)
    assert 'identical 10, known-diverged 0, unexpected 5; line match 466/471' in norm
    (R/'guard'/(label+'.normalized')).write_text(norm)
    meta.append((key(info['before']),norm))
 assert meta[0]==meta[1], 'check conditions or results'
 print(a,b,'all results identical excluding elapsed time, expected baseline failures')
if __name__=='__main__':farm(*sys.argv[1:])
