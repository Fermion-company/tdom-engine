import {classList,stylesheet} from './css.mjs';
import {viewport,canonical} from './surface.mjs';
import vm from 'node:vm';
import {declarations,cut,deferred,factory,turn,wire} from './source.mjs';

function element(localName) {
  return {localName,attrs:{},children:[],
    setAttribute(k,v){this.attrs[k]=v;if(k==='data-reopen')this.paintSequence=v;},
    removeAttribute(k){delete this.attrs[k];},
    get firstElementChild(){return this.children[0];},
    get isConnected(){return !!this.host?.nodes.includes(this);},
    replaceChildren(...nodes){this.children=nodes;},
    append(...nodes){this.children.push(...nodes);},
    remove(){if(this.host)this.host.nodes=this.host.nodes.filter(n=>n!==this);},
    replaceWith(next){next.host=this.host;this.host.nodes[this.host.nodes.indexOf(this)]=next;}};
}

export function viewerCode(read) {
  const app=read('web/app.js'), displayed=stylesheet(read);
  const helper=read('tests/helpers/provisional-viewer.js');
  // Use the version's own commit and event harness. Surface exceptions normally
  // swallowed for malformed SSE, so a missing VM binding cannot score as a bug.
  const scripts=new Map();
  const instrumented=app.replace(/} catch \{\s*\/\* ignore malformed events \*\//,
    '} catch(e) { reportHarnessError(e);');
  const eventViewer=factory('viewer-helper','app,vm,setTimeout,clearTimeout',
    cut(helper,'const span =','// The embed Jump').replaceAll('export function ','function ')
      .replaceAll('export const ','const '),'eventViewer')({
        app:instrumented,
        vm:{createContext:vm.createContext,runInContext(code,v){
          if(!scripts.has(code))scripts.set(code,new vm.Script(code,{filename:'viewer-transactions'}));
          scripts.get(code).runInContext(v);
        }}
      });
  const code=new vm.Script([
    read('web/reset-coordinator.js'),read('web/reopen.js',true),
    'documentReset = new window.TdomDocumentResetCoordinator({hostRequired:true});',
    cut(app,'function holdBootEvent','// ---------------------------------------------------------------- pages'),
    cut(app,'const streamLists = new Map();','\nopenEventStream();').replace(
      /} catch \{\s*if \(docResync.boot\) docResync.boot.invalid = true;/,
      '} catch(e){ reportHarnessError(e); if (docResync.boot) docResync.boot.invalid = true;'),
    cut(app,'const previewReady = (required','const presentationPending = (required'),
    declarations(app,'activePaperGeometry','prepareOpaqueShell','syncCanonical','updateCanonState',
      'retainCanonicalFallbackMarker','emptyStructuredCanonicalFallback'),
    'this.ready=previewReady;this.resync=docResync;openEventStream();'
  ].join('\n'),{filename:'viewer-boot'});
  return function create(w) {
    const v=eventViewer([]),shell=v.ensureShell,render=v.renderPage;
    const reads=[],decodes=[],mutations=new Set();
    const body=v.document.body;
    Object.assign(body,{classList:classList('is-embed'),localName:'body'});
    let previous, activated=false;
    const view=()=>v.resync.reopen;
    function observe(n,on) {
      const target=v.pageDivs.get(n);
      if(target&&view()?.observer?.fn)view().observer.fn([{target,isIntersecting:on}]);
    }
    function checkObserver(){
      if(previous!==view()){
        previous=view();
        if(previous)for(const n of w.visible)observe(n,true);
      }
    }
    const port=viewport(v,w,view,observe);
    const flush=()=>{
      port.sync();
      for(const observer of mutations)observer.fn();
      const active=view();
      if(active)for(const [p,e] of active.pages){
        if(p.openingPaper&&e.image)p.openingPaper.pixels=e.image.naturalWidth*e.image.naturalHeight;
      }
    };
    const commit=canonical(v,w,element);
    Object.assign(v,{
      ...w.time.bindings,reportHarnessError:e=>w.errors.push(e),AbortController,URLSearchParams,
      presentedShippingPageState:()=>null,presentedPageState:p=>{
        const image=p.querySelector('img.canon');
        return image?{id:Number(image.src.split('=')[1]),rev:image.payload.rev,image,src:image.src,snapshot:{srcRev:image.payload.rev,documentEpoch:v.documentReset.adoptedEpoch}}:null;
      },shipWaveBatch:null,serverBootId:null,bootComplete:false,navigator:{deviceMemory:w.memory},
      window:{parent:{postMessage(m){
        if(m.action==='reset-pending') {
          w.ack=m.documentEpoch;
          if(activated)w.beforeCover=inspect().pages;
        }
      }}},embedActivationId:'live',embeddedViewport(){},cancelDirectOpenings(){},
      cancelObsoleteOpaqueBatches(){},deferredDirectPresentationCommits:new Set(),directEditRevisits:[],
      shipGlyphCache:new Map(),statusEl:{},editor:{},outerBeforeEl:{},outerAfterEl:{},syncEditorHighlight(){},
      shippingPresentationBlocked:()=>false,canonicalAnchorForPage:()=>null,noteCanonicalGeneration(){},retireStaleFurniturePaper(){},
      keptGeneration:()=>null,canonicalShowsList:()=>false,updateOwedFurnitureClip:()=>false,
      queueCanonicalImageSwap:p=>p.querySelector('img.canon'),
      getOpaqueCanonicalBatch:()=>null,
      MutationObserver:class {constructor(fn){this.fn=fn;}observe(){mutations.add(this);}disconnect(){mutations.delete(this);}},
      renderInspector(){},rememberOutlines(){},
      EventSource:class {constructor(){v.stream=this;}close(){}},
      IntersectionObserver:class {constructor(fn){this.fn=fn;}observe(){} unobserve(){} disconnect(){}},
      Image:class {
        decode() {
          const job=deferred();
          decodes.push({...job,img:this});
          return job.promise;
        }
      },
      async fetch(url,opts={}) {
        if(url==='/doc'){
          const job=deferred();
          const reply=await w.server.http(url,null,opts.headers);
          reads.push({job,opts,reply:wire(reply)});
          return job.promise;
        }
        if(!url.startsWith('/reopen-page?'))throw Error('Bad fetch '+url);
        const r=await w.server.http(url);
        w.log('page',url,r.status);
        return {ok:r.status===200,json:async()=>wire(r.body)};
      },
      ensureShell(n){
        const page=shell(n);
        if(page.nodes)return page;
        page.nodes=[];page.style={};page.classList=classList('page','awaiting-canonical');
        page.localName='div';
        page.getBoundingClientRect=()=>{
          const top=(n-1)*820-v.pagesEl.scrollTop;
          return {top,bottom:top+800,left:0,width:600,height:800};
        };
        page.append=(...nodes)=>{for(const node of nodes){node.host=page;page.nodes.push(node);}};
        page.querySelector=sel=>sel==='img.canon'?page.nodes.find(n=>n.localName==='img'):
          sel.includes('path[data-char]')?page.openingCover?.children.find(n=>n.localName==='path'):
          sel.includes('svg')?page.nodes.find(n=>n.localName==='svg'&&
          (!sel.includes('[data-reopen]')||n.attrs['data-reopen']!=null)):null;
        return page;
      },
      renderPage(dl){
        render(dl);
        v.pageDirtyRev.set(dl.page,v.appliedSrcRev);
        const stage=v.provisionalStages.get(dl.page);
        stage.documentEpoch=stage.snapshot.documentEpoch=v.documentReset.adoptedEpoch;
        const svg=element('svg');
        for(const cmd of dl.commands)if(cmd.text)svg.append({textContent:cmd.text,cmd});
        if(stage.ready&&v.pageDivs.get(dl.page)?.openingSpacing?.wait(dl))stage.ready=false;
        stage.staging={firstElementChild:svg,childNodes:[svg]};
      },
    });
    v.document.createElementNS=(_,tag)=>element(tag);
    v.pagesEl.append=()=>{};
    code.runInContext(v);
    v.stream.onopen();
    function inspect() {
      flush();
      const required=[...v.pageDivs].filter(([n])=>w.visible.has(n));
      const ready=v.ready(required);
      if(ready)view()?.protectScroll?.(v.pagesEl);
      if(ready&&w.host.present({ready,painted:true},null))activated=true;
      const pages=Array.from({length:Math.max(w.doc.count??2,...v.pageDivs.keys())},(_,i)=>{
        const p=v.pageDivs.get(i+1);
        const nodes=p?.nodes??[];
        const layers=nodes.filter(e=>displayed(body,p,e));
        const exact=layers.find(e=>e.payload&&e.complete&&e.naturalWidth>0);
        const visibleSvg=layers.filter(e=>e.localName==='svg');
        const svg=visibleSvg.find(e=>e.attrs['data-reopen']!=null);
        const cover=visibleSvg.find(e=>e.attrs['data-opening-hold']!=null);
        const rect=svg?.children.find(c=>c.localName==='rect');
        const images=[],lines=[];
        let text='',paths='';
        for(const node of visibleSvg)for(const c of node.children){
          if(c.localName==='path'&&c.attrs.d)paths+=c.attrs['data-char']??'';
          if(c.localName==='image'&&c.attrs.href)images.push(c.attrs.href);
          if(c.cmd?.op==='glyphs'&&c.cmd.line!=null)
            lines.push({block:c.cmd.src,line:c.cmd.line,text:c.textContent,y:c.cmd.y});
          text+=c.textContent??'';
        }
        const payload=exact?.payload??visibleSvg.find(s=>s.payload)?.payload;
        if(payload)text=payload.text;
        const visible=!!(payload||images.length||paths||visibleSvg.some(s=>s.children.some(c=>c.cmd&&c.textContent)));
        const held=!!cover;
        return {visible,text,paths,images,held,heldSeq:cover?.paintSequence,seq:svg?.attrs['data-reopen'],
          x:rect?+rect.attrs.x:undefined,lines,payload,cssHidden:!visible&&nodes.some(e=>
            e.localName==='svg'&&e.children.length&&!layers.includes(e)),awaiting:!!p?.classList.contains('awaiting-canonical')};
      });
      return {activated,ready,pages,epoch:v.documentReset.adoptedEpoch,
        opaque:body.classList.contains('is-opaque-document'),top:v.pagesEl.scrollTop,
        waiting:!!(v.resync.boot||v.resync.request||v.documentReset.pending||v.resync.owed),
        revision:v.appliedSrcRev};
    }
    return {view,observe,inspect,reads,decodes,ctx:v,...port,commit,
      exactReady(text,meta={rev:w.server.engine.srcRev,page:1}){
        const stage=v.provisionalStages.get(1);
        if(!stage?.dl.commands.some(c=>c.op==='canon'))return;
        stage.staging.firstElementChild.payload={...meta,text};
        stage.ready=true;
        v.tryCommitProvisionalStages();
      },
      start(){void v.boot();},
      send(msg){v.stream.onmessage({data:JSON.stringify(msg)});},
      acknowledge(epoch){
        activated=false;
        v.documentReset.acknowledge(epoch);v.maybeAdoptCompletedReset(epoch);
      },
      reconnect(){v.stream.onopen();},
      async read(){
        while(reads.length) {
          const {job,opts,reply:{body,status}}=reads.shift();
          if(opts.signal?.aborted){job.reject(Error('aborted'));continue;}
          w.log('doc',status,body.reopen?.seq??body.report?.srcRev,!!body.reopen);
          if(w.lost&&w.reconnecting&&body.reopen&&body.reopen.seq<w.lost.seq)w.reacquired=true;
          if(body.handoff&&view()&&v.canCarryOpeningRows){
            const carry=v.canCarryOpeningRows(body,view().sheet);
            w.carry=carry;
            w.log('carry',carry,body.handoff);
          }
          job.resolve({ok:status===200,status,json:async()=>body});
          await turn();
          checkObserver();
          await turn();
        }
      },
      async decode(how){
        const n=decodes.length;
        const group=how==='last'?decodes.splice(-1):decodes.splice(0);
        for(const job of group) {
          job.img.naturalWidth=how==='large'?1800:600;
          job.img.naturalHeight=how==='large'?2400:800;
          if(how==='fail')job.reject(Error('image failed'));else job.resolve();
        }
        if(n)await turn();
      },
      dispose(){v.teardown();}
    };
  };
}
