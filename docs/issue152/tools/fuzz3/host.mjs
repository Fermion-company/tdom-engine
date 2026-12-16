import crypto from 'node:crypto';
import path from 'node:path';
import {cut,factory,hash,wire,turn,deferred} from './source.mjs';

export function hostCode(read) {
  const service=read('electron/services/tdom-engine.cjs');
  const client=read('Resources/web/app/code-live-preview.js');
  const extra=read('electron/services/tdom-opening-paper.cjs',true);
  const enabled=service.includes('TDOM_REOPEN_PREVIEW: "1"');
  const gate=service.includes('this.openingPreview = status?.')
    ? cut(service,'this.openingPreview = status?.','this.editAgent = createEditAgent').replace('this.','obj.') : '';
  const build=factory('build-cache','INPUT_PROOFS,normalizeSignature,PREVIEW_CACHE_SCHEMA_VERSION',
    cut(read('electron/services/build/preview-cache.cjs'),'const buildCandidate =','\n};',true),'buildCandidate')({
      INPUT_PROOFS:new Set(['build-fls']),normalizeSignature:()=>null,PREVIEW_CACHE_SCHEMA_VERSION:1});
  const present=factory('handoff','',cut(read('Resources/web/app/pdf-live-handoff.js'),
    'const livePaperPresentableFor =','\n};',true),'livePaperPresentableFor')({});
  const make=factory('host-service',
    'path,crypto,Buffer,status,requestJson,os,fs,process,console,setTimeout,clearTimeout',[
      extra ? cut(extra,'const limit =','module.exports') : '',
      cut(service,'const EDIT_ACCEPT_TIMEOUT_MS =','class TdomEngineService'),
      'class Host {',cut(service,'  async checkPageLimit(','  // The chapter of'),
      cut(service,'  rememberOpenedSnapshot(','  consumeFulfilledBuildOpen('),
      cut(service,'  async openDocument(','  async focus(payload'),
      '} const obj=new Host();',gate,
    ].join('\n'),'{obj,proof:typeof openingProof==="function"?openingProof:null}');
  const models=factory('host-renderer',
    'getMonacoApi,getEditorModelPath,navigator,bridge,distributeLive,queueMicrotask,console,showLiveError,sync',[
      `let active=true,synced=new Set(),pendingEdits=new Map(),latestPushVersion=0,lifecycleVersion=1,engineUrl=null,
         liveSessionKey=null,queuedSessionKey='book',liveTarget=null,liveGeneration=0,buildOwnsView=false,
         engineHeldDocument=false,pushFailures=0,startFailures=0,pushRetryAfter=0,windowed=false,publishedFallback=false;
       function onModelDisposed(){} function releaseBuildFor(){return false}
       function onRuntimeError(){} function offerFirstPaper(){}`,
      cut(client,'let modelTexts =','const readEditorText ='),
      cut(client,client.includes('let openingModel =')?'let openingModel =':'let modelsWatched =',
        '// ---- the whole-document compile'),
      'watchModels();'
    ].join('\n'),'{sendPush,cached:m=>modelTexts.get(m)?.text}');
  function connect(w) {
    let uuid=0;
    const log={warn:(...msg)=>w.log('warn',...msg),info:()=>{}};
    function cached() {
      const d=w.doc,source=d.built.root;
      const mismatches=[];
      if(d.disk.root!==source)mismatches.push({role:'project',path:d.name,reason:'input-size-changed'});
      if(w.build==='reject' || d.disk.child!==d.built.child)
        mismatches.push({role:'project',path:'child.tex',reason:'input-content-changed'});
      const record=(path,text)=>({role:'project',path,sha256:hash(text),bytes:Buffer.byteLength(text)});
      return build({entry:{id:'sim'},projectRealPath:'/book',
        manifest:{candidateClass:'reuse-candidate',rootRealPath:'/book',
          provenance:{inputProof:'build-fls',engine:{profile:{effectiveEngine:'lualatex'}}},
          inputs:[record(d.name,source),...(d.child?[record('child.tex',d.built.child)]:[])]},
        artifacts:{pdf:{filePath:'/book/test.pdf',sha256:hash('pdf')},
          synctex:{filePath:'/book/test.gz',sha256:hash('trace')},fls:{},aux:[]},
        inputCheck:{matched:!mismatches.length,checked:d.child?2:1,truncated:false,mismatches}});
    }
    async function requestJson(url,data) {
      const body=wire(data.body);
      if(url.endsWith('/open')) {
        w.request=body;
        w.log('open',body.filePath,!!body.reopen,body.text);
        try {
          const answer=await w.server.run(body);
          w.log('accepted',answer.editStream,answer.canonicalBuild);
          w.adoption=answer.canonicalBuild;
          return answer;
        } catch(e) {
          if(e.message!=='synthetic open failed')w.errors.push(e);
          e.statusCode=500;throw e;
        }
      }
      if(url.endsWith('/reopen')) {
        if(w.lose) {
          w.lose=false;
          w.lost={source:body.source,seq:body.seq};
          w.log('lost',body.seq,body.source);
          throw Error('simulated delivery failure');
        }
        const r=await w.server.http('/reopen',body);
        w.log('mirror',body.seq,r.body);
        return r.body;
      }
      if(url.endsWith('/edit')) {
        const task=deferred();
        w.posts.push({body,...task});
        return task.promise;
      }
      throw Error('Unexpected request '+url);
    }
    const {obj:h,proof}=make({
      ...w.time.bindings,path,Buffer,process:{env:{}},console:log,requestJson,
      crypto:{createHash:crypto.createHash,randomUUID:()=>String(++uuid).padStart(36,'0')},
      status:w.server.openingMirror?{reopenPreview:1}:{},os:{totalmem:()=>w.gib*2**30},
      fs:{statSync:()=>({size:Buffer.byteLength(w.doc.disk.root)}),readFileSync:()=>w.doc.disk.root}});
    Object.assign(h,{
      syncId:0,streamOps:0,pushQueue:Promise.resolve(),url:'mock://local',editAgent:{},state:'ready',
      lifecycleGeneration:1,opened:false,pendingOpenRequest:null,assertLifecycle(){},canonicalBuildKey:()=>null,
      loadBuildCache:async()=>cached(),pageLimit:{check:()=>({limited:false})},isRunning:()=>true,
      start:async()=>{},syncOuterPaper:async()=>{},schedulePageWatch(){},
      async openAfterBuildLease(snap) {
        const canonicalBuild=w.build==='none'?null:{requestId:'proposal',token:'granted'};
        const a=await h.openDocument(snap,{canonicalBuild});
        return {srcRev:a.report.srcRev};
      }
    });
    function restore(order) {
      const d=w.doc;
      const names=order==='many' ? [d.name,'child.tex','part.tex','notes.tex','tail.tex'] :
        order==='root-last' ? ['child.tex',d.name] : order==='root-first' ? [d.name,'child.tex'] : [d.name];
      const tabs=names.map((name,i)=>({
        path:name,getVersionId:()=>d.history.length,getValue:()=>name===d.name?d.current().root:
          order==='many'?String(i)+'あ'.repeat(540000):d.current().child||'beta'
      }));
      const bridge={onOpeningPaper(fn){bridge.notify=fn;return ()=>{bridge.notify=null;};},
        push(body){w.payload=body;return h.push(body,p=>bridge.notify?.(p));}};
      const renderer=mus=>models({
        getMonacoApi:()=>({editor:{getModels:()=>mus,onDidCreateModel(){}}}),getEditorModelPath:m=>m.path,
        navigator:{deviceMemory:w.memory},queueMicrotask,console:log,sync:d.number,
        bridge,distributeLive:()=>{w.launch=true;},showLiveError:msg=>w.log('error-ui',msg)});
      const root=tabs.find(m=>m.path===d.name);
      const api=renderer(tabs);
      // A second instance sees the very same file with no other restored tabs.
      let control;
      const single=order==='root-first'&&proof ? models({
        getMonacoApi:()=>({editor:{getModels:()=>[root],onDidCreateModel(){}}}),getEditorModelPath:m=>m.path,
        navigator:{deviceMemory:w.memory},queueMicrotask,console:log,sync:d.number,
        bridge:{onOpeningPaper:()=>()=>{},async push(b){control=b;return {ok:true};}},
        distributeLive(){},showLiveError(){}}) : null;
      return {
        bytes:()=>tabs.reduce((n,t)=>n+2*(api.cached(t)?.length??0),0),
        async push() {
          const buffers=new Map([[d.name,d.current().root]]);
          if(d.current().child!==d.built.child)buffers.set('child.tex',d.current().child);
          const snapshot={buffers,sessionKey:'book',target:{pdfPath:d.name.replace(/tex$/,'pdf')},
            payload:{workspaceRoot:'/book',rootFile:d.name,buffers:[...buffers].map(([path,text])=>({path,text}))}};
          if(single)await single.sendPush(snapshot,null);
          w.pushPending=true;
          api.sendPush(snapshot,null).catch(e=>w.errors.push(e)).finally(()=>{w.pushPending=false;});
          await turn();
          if(single&&w.server.openingMirror&&w.request&&!w.request.reopen&&buffers.size===1) {
            const snap=h.resolvePushSnapshot(w.payload);
            if(!proof(cached(),snap,w.payload.openingSource)&&proof(cached(),snap,control.openingSource)){
              w.missed=true;
              w.log('restore-miss',{onlyRoot:true,withTabs:false});
            }
          }
        }
      };
    }
    function edit(item) {
      h.edit({sync:w.doc.number+1,edits:[item]}).then(a=>w.log('host-edit',a),e=>w.errors.push(e));
    }
    return {h,restore,edit,present};
  }
  return {enabled,connect};
}
