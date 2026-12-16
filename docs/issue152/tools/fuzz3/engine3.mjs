import {galley,resident} from './volume.mjs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {cut,declarations,factory,wire,hash} from './source.mjs';
import {lists,same} from './book.mjs';

// Adapted from the review's open and lane fixtures. The server entry point,
// process launchers, file I/O, network and compiler are never imported.
export async function engineCode(read,dir) {
  const server=read('server.js');
  const early=server.includes('function queuedOpen(');
  const mirror=server.includes('const openingMirror =');
  const routes=early||mirror;
  const inputs=read('engine/project-inputs.js');
  const cache=read('engine/open-request-cache.js');
  let preview={}, paper, session;
  if(routes) {
    for(const f of ['engine/reopen-preview.js','engine/text-splice.js','engine/segmenter.js',
      'engine/hash.js','engine/checkpoint/closure.js','engine/edit-regions.js','web/math-macro-projection.cjs'])read(f);
    preview=await import(pathToFileURL(path.join(dir,'engine/reopen-preview.js')));
    const src=read('engine/reopen-paper.js');
    paper=factory('paper','changedLines,matchRows,indexSheets,budget,run,unlink,pdfPageSvgArgs',
      declarations(src,'ReopenPaper'),'ReopenPaper');
    if(mirror) session=factory('session','currentPreview,reopenPaper,AbortController,budget,setTimeout,clearTimeout',
      declarations(read('engine/reopen-session.js'),'ReopenSession'),'ReopenSession');
  }
  const section=(a,b)=>cut(server,a,b);
  const open=section('const compactResponse = body.compactResponse', "      } catch (error) {\n        if (error?.code === 'OPEN_REQUEST_ID_CONFLICT')");
  const getDoc=section("if (req.method === 'GET' && url.pathname === '/doc')",
    "if (req.method === 'GET' && url.pathname === '/templates')");
  const extras=early ? ['queuedOpen','openingSheet','previewStream','finishReopen','afterReopen'] : [];
  const start=mirror ? section('const openingMirror =','let reopening =') : 'const openingMirror=false;';
  const close=mirror ? section(server.includes('if (reopening?.resident && reopening.sealed') ?
    'if (reopening?.resident && reopening.sealed' : 'if (reopening?.resident) reopening.close();','if (inputUnchanged) return') : '';
  const post=mirror ? section("if (req.method === 'POST' && url.pathname === '/reopen'",
    "if (req.method === 'GET' && url.pathname === '/reopen-page')") : '';
  const page=routes ? section("if (req.method === 'GET' && url.pathname === '/reopen-page')",
    "if (req.method === 'GET' && url.pathname === '/doc')") : '';
  const make=factory('server-routes',
    'engine,emit,apply,changes,docPayload,validateCanonicalBuildImport,process,path,createHash,Buffer,console,'+
    'setTimeout,clearTimeout,setImmediate,clearImmediate,ReopenSession,currentPreview,reopenPaper',[
    cut(inputs,'const inside =','\n};',true),declarations(inputs,'isPathInside'),
    cache.replace(/^import .*$/gm,'').replace(/^export /gm,''),
    declarations(server,'withEngine','beginDocumentReset','ensureDocumentReset','completeDocumentReset',
      'StreamText','openEditStream','applyStreamEdits','acceptStreamEdit','sealStreamBatch','scheduleStreamBatch',...extras),
    start,
    `const BOOT_ID='mock',openRequests=new OpenRequestCache();
    let queue=Promise.resolve(),lastQueueResult,engineBusy=0,engineBusySince=0,editStream=null,editStreamCount=0;
    let lastReport=null,firstPaperDom,terminalAnchorLineage,documentStartSrcRev,documentEpoch=7,
        pendingDocumentReset=null,reopening=null,activeProject={};
    const broadcast=m=>emit({documentEpoch,...m});
    const json=(_,body,status=200)=>({body,status});
    const readBody=async req=>JSON.stringify(req.body);
    function cacheDomBeforeNext(){}
    function setOuterPaper(){}
    function closeBibliographyWatchers(){}
    function rmSync(){}
    function preambleInputsFor(){return {scan(){}}}
    function ensureProjectOutputDirectories(){}
    async function materializeProjectBibliography(){}
    async function rememberPaper(){}
    function applyProjectOverlays(ctx,b){for(const o of b.overlays??[])ctx.overlays.set(o.filePath,o.text)}
    `,
    section('engine.onDocumentResetPending =','engine.onOpeningSettled ='),
    `async function runEdit(body) {
      let result;
      await withEngine(async()=>{
        const sealed=body.seal();
        if(sealed)lastReport=result=apply(sealed);
      });
      ${close}
      if(result)broadcast({kind:'update',report:changes(result)});
      return {status:200};
    }
    async function run(body) {
      const {openRequestId,projectRoot,text,filePath}=body,docDir=projectRoot||path.dirname(filePath);
      const context={file:path.basename(filePath),docDir,filePath,sourceDir:docDir,overlays:new Map(),overlayDir:'mock'};
      ${open}
      } catch(error){throw error;}
      return JSON.parse(payload);
    }
    async function route(url,req,res=null) { ${post} ${page} ${getDoc}
      throw Error('Unexpected route '+url.pathname);
    }`
  ].join('\n'),`({run,route,openingMirror,send:b=>acceptStreamEdit(b,null),epoch:()=>documentEpoch,
    active:()=>reopening,busy:()=>engineBusy,stream:()=>editStream,
    sheet:()=>${early?'reopening && openingSheet()':'reopening?.sheet()'},broadcast})`);

  return function connect(w,enabled) {
    const budget=routes ? preview.previewBudget(w.gib*2**30) : w.gib*2**22;
    const run=async name=>{
      if(name==='pdftocairo')return {stdout:Buffer.from('simulated image')};
      if(name==='pdftotext')return {stdout:w.doc.rows};
      throw Error('Unexpected image operation');
    };
    const Paper=routes&&paper({...preview,budget,unlink:async()=>{},run,pdfPageSvgArgs:()=>[]});
    async function load(work,file,proof) {
      const d=w.doc,source=d.built.root;
      if(file!==d.file || w.build==='reject')return null;
      if(mirror && (proof?.source!==source || proof.rootHash!==hash(source)))return null;
      if(early && !preview.changedLines(source,proof,budget/4))return null;
      const index=new Int32Array(source.split('\n').length+1);
      index.y=new Float32Array(index.length);
      preview.indexSheets(d.trace,1,index,0,index.y);
      const size={w:600,h:800};
      const p=new Paper({source,file,pdf:'in-memory',...size,papers:Array(d.count??2).fill(size),pageCount:d.count??2,
        sheets:index,signal:new AbortController().signal,render:run});
      if(early)p.sheets=index;
      w.log('paper',d.name);
      return p;
    }
    const engine={
      workDir:'mock',rev:2,srcRev:1,coldDirty:new Set(),coldPreviewEnabled:true,
      canonical:{workDir:'mock',inputEpoch:1,ownsBuildLease:(id,t)=>id==='proposal'&&t==='granted',
        async waitForBuildLease(){},async prepareBuildGeneration(){return {inputEpoch:1,seedFiles:{}};},
        async commitBuildGeneration(_,text,rev){w.log('adopt',rev);return {id:rev,rev};},
        info:()=>({id:engine.srcRev}),dropPreparedBuildGeneration(){}},
      // Synthetic one-line galley. Keep the fixture's original identity and
      // position checks; provide paths for the real viewer's new paint gate.
      get blocks(){
        return w.doc.volume&&w.source?w.doc.blocks(w.source).map(b=>w.badId?{...b,id:'other'+b.id}:b):[];
      },
      async typesetReopen({entry,edits}) {
        if(w.doc.volume){
          if(w.worker)await w.worker.promise;
          return galley(edits,w.complexity);
        }
        const rows=preview.matchRows(entry.tsv,edits);
        if(!rows)return null;
        return rows.map(row=>({...row,delta:0,bottom:780,paths:['M 0 0 L 1 1 Z'],
          glyphs:[...row.text].map((_,i)=>[0,row.x+i*row.width/row.text.length,row.y+row.height*.75])}));
      },
      async setDocumentContext(){},
      getSource:()=>w.source?.root,
      async open(text) {
        const child=w.request.overlays?.find(o=>o.filePath==='/book/child.tex')?.text??w.doc.disk.child;
        w.log('start',text);
        const fail=await w.gate.promise;
        if(fail) {
          if(fail==='inner'){
            this.onDocumentResetPending({reason:'engine-preamble-reboot'});
            this.onDocumentResetComplete({error:new Error('synthetic')});
          }
          throw Error('synthetic open failed');
        }
        w.source={root:text,child};
        return next();
      }
    };
    const next=()=>({rev:++engine.rev,srcRev:++engine.srcRev});
    const previous=new WeakMap();
    const pages=source=>w.doc.volume?resident(w.doc,source,w.layout):lists(w.doc,source,w.exact);
    const count=()=>w.doc.count??2;
    function apply({start,end,text,overlays=[]}) {
      const old=w.source, child=overlays.find(o=>o.filePath==='/book/child.tex');
      w.source={root:old.root.slice(0,start)+text+old.root.slice(end),child:child?.text??old.child};
      w.checkSeal();
      w.seals.push([start,end,text,child?.text??null]);
      w.log('seal',w.seals.at(-1),w.source);
      if(start<0||end<start||end>old.root.length)w.issue('edit-range',{start,end});
      const result=next();
      previous.set(result,pages(old));
      return result;
    }
    function changes(r) {
      const before=previous.get(r);
      const changed=pages(w.source).filter((dl,i)=>JSON.stringify(dl)!==JSON.stringify(before?.[i]));
      return {...r,stats:{pageCount:count()},...(w.doc.volume?{dirtySourceNodes:changed.map(dl=>'src-p'+dl.page+'b0')}:{}),patches:changed.map(displayList=>({type:'replace-page',displayList}))};
    }
    function docPayload() {
      if(!w.source)throw Error('No resident snapshot for '+w.doc.name);
      const {rev,srcRev}=engine;
      return {documentEpoch:api.epoch(),boot:'mock',source:w.source.root,geometry:{paperwidth:600,paperheight:800},
        report:{rev,srcRev},layoutRev:rev,layoutSrcRev:srcRev,previewPolicy:w.policy,pages:pages(w.source)};
    }
    const api=make({
      ...w.time.bindings,path,createHash,Buffer,engine,emit:m=>w.emit(wire(m)),apply,changes,docPayload,
      process:{pid:10,env:enabled?{TDOM_REOPEN_PREVIEW:'1'}:{}},
      currentPreview:preview.currentPreview,reopenPaper:load,
      ReopenSession:session&&session({...w.time.bindings,...preview,budget,AbortController,reopenPaper:load}),
      validateCanonicalBuildImport:async({source})=>({accepted:w.build!=='reject'&&same(w.doc.built,w.openSource)&&
        source===w.doc.built.root,syncInputMap:[],reason:'input-mismatch'}),
      console:{warn:(...args)=>{w.log('warning',...args);if(!/synthetic open failed|does not own the active Build lease/.test(String(args)))w.errors.push(Error(String(args)));}}
    });
    const http=(url,body,headers={})=>api.route(new URL(url,'http://mock'),{
      method:body?'POST':'GET',body,headers:Object.fromEntries(Object.entries(headers).map(([k,v])=>[k.toLowerCase(),v]))});
    return {...api,http,engine,budget,early,
      relayout(numbers){
        if(!w.source)return;
        const patches=pages(w.source).filter(dl=>numbers.includes(dl.page)).map(displayList=>({type:'replace-page',displayList}));
        api.broadcast({kind:'patches',rev:++engine.rev,srcRev:engine.srcRev,pageCount:count(),patches});
      },
      refresh(){api.broadcast({kind:'update',report:{...next(),stats:{pageCount:count()},patches:[]}});},
      repaint(){api.broadcast({kind:'update',report:changes(next())});}};
  };
}
