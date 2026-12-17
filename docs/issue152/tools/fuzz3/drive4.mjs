import {legacyImages} from './exact.mjs';
import {volume,id} from './volume.mjs';
import {monitor,ledger} from './observe.mjs';
import {tree,clock,wire,turn,deferred} from './source.mjs';
import {book,same} from './book.mjs';
import {engineCode} from './engine3.mjs';
import {hostCode} from './host.mjs';
import {viewerCode} from './viewer3.mjs';

const ops=new Set(['write','dense','type','undo','delete','newline','math','foot','child']);
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export async function targets(dirs) {
  const engines=new Map(),hosts=new Map(),trees=new Map();
  for(const [e,h] of [dirs.slice(0,2),dirs.slice(2,4)]) {
    if(!engines.has(e)) {
      const read=tree(e);
      engines.set(e,{server:await engineCode(read,e),viewer:viewerCode(read)});
      trees.set(e,read);
    }
    if(!hosts.has(h)) {
      const read=tree(h);hosts.set(h,hostCode(read));trees.set(h,read);
    }
  }
  return {
    pair(events){
      const [e,h,c,d]=dirs;
      const get=(engine,host)=>({...engines.get(engine),host:hosts.get(host)});
      return [get(e,h),get(events.includes('old-engine')?e:c,events.includes('old-host')?h:d)];
    },
    stamp:()=>dirs.map(d=>trees.get(d).stamp()),
    changed:()=>[...trees.values()].flatMap(t=>t.changed())
  };
}

async function execute(target,events,debug) {
  const at=key=>events.find(e=>e.startsWith(key+':'))?.split(':')[1];
  const log=[],issues={},symptoms=[],samples=[],docs=[],seen=new Set();
  const count=+at('pages'),height=+at('height')||1620;
  const volumeMode=count>0;
  let step=-1;
  const w={doc:volumeMode?volume(count,events):book(at('kind')),height,
    policy:at('policy')||'structured',badId:at('ids')==='miss',complexity:+at('cost')||249,
    layout:{pending:new Set(),wrap:{}},coverage:new Set(),build:at('build')||'accept',memory:+at('memory')||8,gib:+at('ram')||8,
    time:clock(),visible:new Set(height<=820?[1]:[1,2]),posts:[],seals:[],errors:[],pending:[],held:[],
    log:(...args)=>{if(debug)log.push([step,...args]);},
    issue:(code,evidence)=>{const key=code+'@'+step;
      if(seen.has(key))return;
      seen.add(key);
      const item={step,evidence:wire(evidence)};
      issues[code]??=item;
      symptoms.push({code,...item});},
    emit(msg) {
      w.log('sse',msg.kind,msg.sheet?.seq,msg.report?.srcRev);
      if(!w.frame)return;
      if(w.drop===msg.kind || w.drop==='any'){w.drop=null;w.log('dropped',msg.kind);return;}
      (w.hold?w.held:w.pending).push(msg);
    }
  };
  const observer=monitor(w);
  w.server=target.server(w,target.host.enabled);
  w.host=target.host.connect(w);
  let restored=w.host.restore(at('tabs'));
  await turn();
  let painted,high=-1,fast=0,peak={host:0,images:0,paper:0,display:0,reserved:0,parkedInk:0},correct=new Set();
  const records=[],typedPages=new Map();
  let receipt,posted,want,offset,requestNo=0;
  function budget(){
    const host=restored.bytes(),view=w.frame?.view();
    let images=0,paper=0;
    for(const entry of view?.pages.values()??[]) {
      const img=entry.image;
      if(img)images+=4*img.naturalWidth*img.naturalHeight+2*(img.src?.split(',')[1]?.length||0);
    }
    if(w.frame&&(view||w.frame.ctx.resync.backing)){
      const cost=ledger(w.frame),limit=w.gib*2**22;
      peak.display=Math.max(peak.display,cost.total);
      peak.reserved=Math.max(peak.reserved,cost.reserved);
      peak.parkedInk=Math.max(peak.parkedInk,cost.parkedInk);
      if(cost.total>limit){
        w.issue('budget-display',{...cost,limit,gib:w.gib});
        if(cost.parkedInk&&cost.ink>cost.parkedInk&&cost.total-cost.reserved>limit)
          w.coverage.add('over-without-reservation');
      }
    }
    const active=w.server.active(),p=active?.paper??active;
    for(const item of p?.pages?.values()??[])paper+=item.bytes??0;
    for(const [key,used,limit] of [['host',host,w.memory*2**20],['images',images,w.server.budget],['paper',paper,w.server.budget/4]]){
      peak[key]=Math.max(peak[key],used);
      if(used>limit)w.issue('budget-'+key,{used,limit});
    }
  }
  w.checkSeal=()=>{
    if(records.at(-1)?.[0]===w.doc.number&&records.at(-1)[1]===posted)
      w.issue('seal-duplicate',{accepted:posted,actual:w.source});
    if(!same(w.source,receipt))w.issue('seal-content',{actual:w.source,expected:receipt});
    records.push([w.doc.number,posted,w.source]);
  };
  function sample(tag) {
    const d=w.doc,shown=w.frame?.inspect(),pages=shown?.pages??[];
    budget();
    const actual=shown?.activated;
    if(shown&&d.volume)observer.inspect(shown);
    const missing=[...w.visible].filter(n=>actual&&!pages[n-1]?.visible);
    const visible=[...w.visible].filter(n=>!actual||pages[n-1]?.visible);
    samples.push({step,tag,missing,visible});
    if(w.beforeCover){
      const lost=[...w.visible].filter(n=>!w.beforeCover[n-1]?.visible);
      samples.push({step,tag:'cover',missing:lost,visible:[...w.visible].filter(n=>!lost.includes(n))});
      w.beforeCover=null;
    }
    if(shown)w.log(tag,shown);
    if(!actual||shown.epoch!==w.server.epoch()||!w.request)return;
    if(d.volume)return;
    const [first,second]=pages;
    if(w.visible.has(1)&&first.visible){
      // Inspect actual fallback images too. Neither a missing data-reopen
      // tag nor an unrecognised history entry exempts a painted page.
      const background=first.images?.length>0;
      const outlines=first.paths||'';
      if(outlines && (outlines!==first.text || !background))
        w.issue('damaged',{outlines,text:first.text,background});
      // An actual acknowledged Undo is a delivery, even if a later edit
      // was typed while the network was delayed. Only a strictly newer
      // sequence whose source equals Build can explain a bare background.
      const cleared=w.mapSeq.get(+(first.seq??first.heldSeq));
      const undo=cleared>high && d.history[cleared] && same(d.history[cleared],d.built);
      if(painted && !outlines && background && !first.text && !w.failed && !undo &&
          painted!==d.body(d.built))
        w.issue('exposed-build',{painted,now:d.body(d.current()),seq:first.seq,held:first.held});
      if(outlines)painted=outlines;
      else if(first.text || undo) {
        painted=null;
        if(undo)high=cleared;
      }
      if(shown.ready && first.held)w.issue('held-ready',{text:first.text});
      if(outlines&&second.visible&&w.visible.has(2)&&second.text.includes(outlines)&&w.exact==='move')
        w.issue('double-page',{from:outlines,to:second.text});
      if(tag==='final'&&first.held&&outlines&&!w.failed)w.issue('retained-ink',{outlines});
    }

    if(first.seq!=null&&first.visible&&w.visible.has(1)) {
      if(d.columns&&first.x!=null&&first.x<300)w.issue('wrong-column',{page:1,mask:first.x,rootX:320,text:first.text});
      if(first.text&&first.text===d.body(d.current())&&first.text!==d.body(d.built)&&!d.columns&&
          d.current().child===d.built.child&&d.layout(d.current())[1]===d.layout(d.built)[1]&&
          !w.source&&shown.ready&&!correct.has(d.number+'/'+first.seq)){
        correct.add(d.number+'/'+first.seq);fast++;
      }
      if(first.text&&second.visible&&second.seq==null&&second.text.includes(first.text)&&
          w.exact==='move'&&w.visible.has(2))w.issue('double-page',{from:first.text,to:second.text});
      if(w.reacquired&&w.lost&&first.text&&first.text!==d.body(d.current())&&
          w.lost.source===d.current().root&&+first.seq<w.lost.seq) {
        const latest=d.body(d.current());
        w.issue(latest.length<first.text.length?'lost-cancel':'lost-post',
          {seq:first.seq,after:w.lost.seq,text:first.text,want:latest});
      }
    }
    if(w.visible.has(1)&&first.visible) {
      // Infer the source from *painted* letters. Repeated words after an undo
      // are disambiguated by the acknowledged mirror sequence or resident source.
      const temp=first.seq!=null||!!first.paths;
      const value=temp?(first.text || (first.x==null?d.body(d.built):'')):first.text;
      const index=d.history.findLastIndex(s=>temp?d.body(s)===value:d.layout(s,w.exact)[0]===value);
      const observed=temp ? w.mapSeq.get(+(first.seq??first.heldSeq)) : w.mapRev.get(shown.revision);
      const fits=observed!=null&&d.history[observed]&&
        (temp?d.body(d.history[observed])===value:d.layout(d.history[observed],w.exact)[0]===value);
      const version=fits?observed:index;
      if(version>=0){
        const now=d.body(d.history[version]);
        if(high>version&&d.body(d.history[high])!==now)
          w.issue('rollback',{from:d.body(d.history[high]),to:now,high,version});
        high=Math.max(high,version);
      }
    }
  }
  async function pump() {
    await turn();
    await w.time.tick();
    if(w.errors.length)throw w.errors[0];
    if(w.launch&&!w.frame){w.frame=target.viewer(w);w.frame.start();await turn();}
    if(w.frame){
      for(const msg of w.pending.splice(0))w.frame.send(msg);
      if(w.ack){w.frame.acknowledge(w.ack);w.ack=null;}
      await turn();
      if(!w.pauseDoc)await w.frame.read();
    }
    if(w.errors.length)throw w.errors[0];
  }
  async function start(){
    painted=null;high=-1;
    Object.assign(w,{gate:deferred(),openSource:w.doc.current(),request:null,source:null,opening:true,
      failed:false,exact:'',lose:false,lost:null,reconnecting:false,reacquired:false,mapRev:new Map(),mapSeq:new Map()});
    typedPages.clear();
    receipt=w.openSource;posted=0;want=[];offset=w.doc.history.length-1;
    w.mapSeq.set(0,offset);
    await restored.push();
    await pump();
    if(!w.request)throw Error('Renderer failed to send /open');
    if(w.request.text!==w.openSource.root)w.issue('open-content',{actual:w.request.text,expected:w.openSource.root});
    docs.push({open:w.openSource,edits:[]});
  }
  async function deliverEdit() {
    const task=w.posts.shift();
    if(!task)return;
    if(typedPages.has(posted+1))observer.expectTyping(typedPages.get(posted+1));
    const {body}=task,r=w.server.send(body);
    w.log('POST edit',body.edits,r.body);
    if(r.status!==200){
      task.reject(Object.assign(Error('refused'),{statusCode:r.status,response:r.body}));
      if(!w.failed)w.issue('refused-edit',r.body);
    }else{
      posted++;
      docs.at(-1).edits.push(body.edits);
      for(const edit of body.edits) {
        const key=edit.file?'child':'root';
        const a=receipt[key];
        receipt={...receipt,[key]:edit.full??a.slice(0,edit.start)+edit.text+a.slice(edit.end)};
      }
      if(!same(receipt,want[posted-1]))w.issue('edit-order',{posted,receipt,want:want[posted-1]??null});
      task.resolve(r.body);
    }
    await turn();
    if(w.source)w.mapRev.set(w.server.engine.srcRev,offset+posted);
    await pump();
  }
  async function finish(failure=false) {
    if(!w.opening)return;
    w.opening=false;w.failed=!!failure;
    w.gate.resolve(failure);
    await turn();
    if(w.source)w.mapRev.set(w.server.engine.srcRev,offset+posted);
    await pump();
  }
  function checkInput(){
    if(!w.failed){
      if(posted!==want.length||!same(w.source,w.doc.current()))w.issue('edit-loss',{
        accepted:posted,wanted:want.length,source:w.source,expected:w.doc.current(),sealed:w.seals});
      if(w.adoption?.adopted&&(w.build==='reject'||!same(w.openSource,w.doc.built)))w.issue('invalid-build',w.adoption);
    }
    docs.at(-1).source=w.source;
  }
  async function settle(switching=false){
    w.worker?.resolve();w.worker=null;
    await finish();
    sample('finish');
    while(w.posts.length) {
      await deliverEdit();
      sample('batch'+posted);
      if(posted>want.length+1)break;
    }
    checkInput();
    if(switching)return;
    w.pauseDoc=false;w.hold=false;w.pending.push(...w.held.splice(0));
    w.server.engine.coldDirty.clear();
    w.server.broadcast({kind:'opening-settled'});
    await pump();
    // No synthetic reconnect or replacement at the end: a lost handoff is observable.
    for(let i=0;i<8;i++){
      if(w.frame?.decodes.length)await w.frame.decode();
      await pump();
      if(!w.time.pending()&&!w.frame?.reads.length&&!w.frame?.decodes.length)break;
      await w.time.tick(i===0?3000:12000);
      await pump();
    }
    if(w.doc.volume&&w.frame&&w.source&&!w.failed){
      sample('before-canonical');
      observer.canon(false);
    }
    if (w.exact && w.frame && w.source && !w.failed) {
      sample('still-awaiting-exact');
      const rev=w.server.engine.srcRev;
      const images=legacyImages(w);
      const expected=w.doc.layout(w.doc.current(),w.exact);
      w.frame.exactReady(images[0].text,{page:1,rev});
      sample('exact-staged');
      const staged=w.frame.inspect().pages;
      // Keep the observable first-stage error even if a later generation
      // corrects it. Do not replace a failed handoff with a synthetic reset.
      const image=staged[0]?.payload;
      if(!image)w.issue('canonical-stalled',{rev,page:1});
      else observer.check(1,image,{page:1,rev,text:expected[0]});
      const final=staged.map(p=>p.visible?p.text:null);
      if(!eq(expected,final))w.issue('final-display',{final,expected});
      if(image&&staged.every(p=>p.visible)&&!w.frame.view()){
        images[0]=image;
        const result=w.frame.commit(images);
        if(!result.ok)w.issue('canonical-stalled',{rev});
        else {
          const presented=w.frame.inspect().pages;
          for(const [i,text] of expected.entries())observer.check(i+1,presented[i]?.payload,{page:i+1,rev,text});
          w.coverage.add('exact-all');
        }
      }
    }
    sample('final');
    const f=w.frame?.inspect();
    const sheet=w.server.sheet();
    const temp=f?.pages.filter(p=>p.seq!=null).map(p=>({seq:p.seq,text:p.text}))??[];
    if(sheet)w.issue(w.failed?'failed-server':'retained-server',{seq:sheet.seq,patches:sheet.patches});
    if(temp.length||w.frame?.view())w.issue(w.failed?'failed-view':'retained-view',{temp,view:!!w.frame?.view()});
    if(w.server.busy()||w.pushPending||w.posts.length||w.host.h.streamOps||
       (!w.failed&&(!f||f.waiting||w.frame?.view()||f.epoch!==w.server.epoch()))||
       (w.failed&&f?.waiting&&w.frame?.view()))w.issue('stalled',{busy:w.server.busy(),waiting:f?.waiting,
         pending:w.pushPending,posts:w.posts.length,epoch:f?.epoch,expected:w.server.epoch()});
    const final=f?.pages.map(p=>p.visible?p.text:null)??[];
    if(!w.failed&&w.source) {
      const expected=w.doc.layout(w.doc.current(),w.doc.volume?w.layout:w.exact);
      const wrong=expected.length!==final.length||expected.some((text,i)=>text!==final[i]);
      if(wrong)w.issue('final-display',{final,expected});
    }
    return final;
  }
  try {
    for(const event of events) {
      step++;
      const [op,...args]=event.split(':'),arg=args.join(':');
      if(['pages','height','ids','policy','cost','memory','ram'].includes(op))continue;
      if(ops.has(op)) {
        if(w.failed)continue;
        const before=w.doc.current();
        const item=w.doc.edit(op,arg);
        if(!item)continue;
        if(w.doc.volume&&op==='undo')observer.undo(before);
        if(w.doc.volume&&op==='write'&&w.request&&!w.opening)typedPages.set(want.length+1,+args[0]);
        if(w.request) {
          want.push(w.doc.current());
          w.mapSeq.set(want.length,w.doc.history.length-1);
          w.host.edit(item);
          await pump();
          if(w.opening&&w.posts.length)await deliverEdit();
        }
      }else if(op==='save')w.doc.save();
      else if(op==='open')await start();
      else if(!w.request)continue;
      else switch(op) {
        case 'resize':w.frame?.resize(+arg);break;
        case 'wheel':case 'scroll':
          w.scrolled=!w.frame?.view()&&!!w.source&&+arg!==Math.floor((w.frame?.ctx.pagesEl.scrollTop??0)/820)+1;
          w.frame?.scroll(+arg,op);break;
        case 'hold-worker':w.worker??=deferred();break;
        case 'resume-worker':w.worker?.resolve();w.worker=null;break;
        case 'wait':
          for(const n of (arg==='all'?Array.from({length:count},(_,i)=>i+1):[+arg]))w.layout.pending.add(n);
          break;
        case 'paint':
          w.layout.pending.delete(+arg);
          w.server.relayout([+arg]);
          break;
        case 'move':case 'dest':{
          const [from,to,s]=args.map(Number);
          if(from!==to&&w.source){
            w.layout.move={from,to,slot:s*2};
            w.delivery=op;
            w.server.relayout(op==='move'?[from,to]:[to]);
          }
          break;
        }
        case 'wrap':{
          const [page,slot,lines]=args.map(Number);
          w.layout.wrap[id(page,slot*2)]=lines;
          w.server.relayout([page]);
          break;
        }
        case 'canon':observer.canon(arg==='near');break;
        case 'drain':
          if(w.posts.length){await deliverEdit();sample('batch'+posted);}
          while(w.posts.length&&posted<=want.length){await deliverEdit();sample('batch'+posted);}
          break;
        case 'deny':
          w.server.run({...w.request,openRequestId:'bad'+(++requestNo),canonicalBuild:{requestId:'bad',token:'bad'}})
            .then(()=>w.issue('lease-accepted',{}),e=>{if(e.code!=='BUILD_IMPORT_LEASE_MISMATCH')w.errors.push(e);});
          break;
        case 'progress':w.server.engine.coldDirty.add('pending');break;
        case 'warm':w.server.engine.coldDirty.clear();break;
        case 'finish':await finish();break;
        case 'fail':await finish(arg||'direct');break;
        case 'advance':await deliverEdit();break;
        case 'refresh':case 'render':
          if(w.source){
            if(op==='render'){w.exact='';w.server.repaint();}else w.server.refresh();
            w.mapRev.set(w.server.engine.srcRev,offset+posted);
          }
          break;
        case 'exact':if(w.opening)w.exact=arg;break;
        case 'switch':
          if(w.failed)break;
          await settle(true);
          w.doc=book(arg||'single',w.doc.number+1);
          restored=w.host.restore('root');
          await turn();await start();break;
        case 'reconnect':w.reconnecting=true;w.frame?.reconnect();break;
        case 'lose':w.lose=true;break;
        case 'delay':w.hold=true;break;
        case 'drop':w.drop=arg||'any';break;
        case 'release':case 'reverse':
          w.hold=false;
          w.pending.push(...(op==='reverse'?w.held.splice(0).reverse():w.held.splice(0)));break;
        case 'pause':w.pauseDoc=true;break;
        case 'read':w.pauseDoc=false;break;
        case 'request':case 'cancel':
          if(op==='request')w.visible.add(+arg);else w.visible.delete(+arg);
          w.frame?.observe(+arg,op==='request');break;
        case 'decode':await w.frame?.decode(arg);break;
        case 'tick':await w.time.tick(+arg||2500);break;
        default:throw Error('Unknown event '+op);
      }
      if(w.request)await pump();
      sample('event');
      w.scrolled=false;
    }
    step++;
    const final=await settle();
    return {issues,symptoms,coverage:[...w.coverage],docs,records,final,fast,missed:!!w.missed,samples,log,peak,seals:w.seals};
  } finally {w.frame?.dispose();}
}

export async function compare(targets,events,debug=false){
  const [a,b]=targets.pair(events);
  const base=await execute(a,events,debug);
  const test=await execute(b,events,debug);
  const sampleKey=s=>s.step+'/'+s.tag;
  function blanks(left,right) {
    const ref=new Map(right.samples.map(s=>[sampleKey(s),s]));
    for(const s of left.samples) {
      const other=ref.get(sampleKey(s))??(s.tag==='cover'?ref.get(s.step+'/event'):null);
      const n=s.missing.find(n=>other?.visible.includes(n));
      if(n){
        const item={step:s.step,evidence:{page:n,when:s.tag}};
        left.issues.blank??=item;
        if(!left.symptoms.some(x=>x.code==='blank'&&x.step===s.step))left.symptoms.push({code:'blank',...item});
      }
    }
  }
  blanks(test,base);blanks(base,test);
  // Compare every accepted operation, and the source actually consumed at
  // each common batch boundary. Batching of adjacent requests is legal.
  const mismatch=(kind,actual,expected)=>{
    if(test.issues[kind])return;
    const item=test.issues[kind]={step:events.length,evidence:{actual,expected}};
    test.symptoms.push({code:kind,...item});
  };
  if(!eq(base.docs,test.docs)&&!Object.keys(base.issues).some(s=>s.startsWith('edit-'))&&
      !events.some(e=>e.startsWith('fail'))&&!test.issues['edit-loss'])mismatch('stream-diff',test.docs,base.docs);
  const checkpoints=new Map(base.records.map(([d,n,s])=>[d+'/'+n,s]));
  for(const [d,n,s] of test.records){
    const counterpart=checkpoints.get(d+'/'+n);
    if(counterpart&&!same(s,counterpart)&&!base.issues['seal-content'])mismatch('seal-diff',s,counterpart);
  }
  if(!eq(base.final,test.final)&&!base.issues['final-display']&&!test.issues['final-display']&&
      !events.some(e=>e.startsWith('fail')))mismatch('final-display',test.final,base.final);
  const bad=x=>Object.keys(x.issues).length>0;
  const category=bad(base)?bad(test)?'bothFail':'baseOnly':bad(test)?'newOnly':'bothPass';
  const old=new Set(base.symptoms.map(s=>s.code+'@'+s.step));
  const newOnlySymptom=test.symptoms.filter(s=>!old.has(s.code+'@'+s.step));
  return {category,base,test,newOnlySymptom,different:!eq(base,test)};
}
