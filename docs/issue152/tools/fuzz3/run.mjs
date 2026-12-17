import {parseArgs} from 'node:util';
import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve,join,dirname,relative} from 'node:path';
import assert from 'node:assert/strict';
import {targets,compare} from './drive4.mjs';
import {generate,modes} from './gen.mjs';
import {reducer,witnesses,selectExamples,sensitivity} from './runner-tools.mjs';

const home=dirname(fileURLToPath(import.meta.url));
const {values,positionals}=parseArgs({allowPositionals:true,options:{
  count:{type:'string',default:'128'},seed:{type:'string',default:'64'},start:{type:'string',default:'0'},
  mode:{type:'string',default:'mix'},out:{type:'string'},check:{type:'string'},trace:{type:'boolean'},
  case:{type:'string'},'no-shrink':{type:'boolean'}
}});
const n=Number(values.count),seed=Number(values.seed),start=Number(values.start),mode=values.mode;
const names=['baseOnly','newOnly','bothFail','bothPass'];
const num=x=>Number.isSafeInteger(x)&&x>=0;
const inc=(map,key)=>map[key]=(map[key]??0)+1;
function directories(defaults) {
  const paths=positionals.length?positionals:defaults;
  assert.equal(paths?.length,4,'node run.mjs BASE_ENGINE BASE_HOST ENGINE HOST [--seed 64 --count 128 --out trial]');
  return paths.map(p=>resolve(p));
}
function overview({category,different,base,test,newOnlySymptom}) {
  const part=({issues,docs,final,seals,fast,missed,peak,coverage,log})=>
    ({issues,docs,seals,final,fast,missed,peak,coverage,...(values.trace?{log}:{})});
  return {category,different,newOnlySymptom,base:part(base),test:part(test)};
}
export async function replay(events,goal,local,inj=false) {
  const dirs=directories(local?.map(p=>resolve(home,p)));
  const all=await targets(dirs);
  const r=await compare(inj?sensitivity(all):all,events,values.trace);
  const reproduced=witnesses(r).has(goal);
  console.log(JSON.stringify({events,goal,injection:inj,reproduced,...overview(r)},null,2));
  if(r.newOnlySymptom.length)process.exitCode=1;
  if(all.changed().length)process.exitCode=2;
}
async function main() {
  assert.ok(modes.includes(mode),'--mode '+modes.join('|'));
  const dirs=directories(),raw=await targets(dirs);
  const fault=mode==='fault',all=fault?sensitivity(raw):raw;
  assert.ok(num(n)&&n>0&&num(seed)&&seed<=0xffffffff&&num(start)&&num(start+n));
  if(values.case!==undefined){
    assert.ok(num(+values.case));
    const events=generate(seed,Number(values.case),mode);
    const r=await compare(all,events,values.trace);
    console.log(JSON.stringify({events,injection:fault,...overview(r)},null,2));return;
  }
  const name=values.out??('run-'+Date.now());
  assert.match(name,/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
  const out=join(home,name);
  assert.ok(!existsSync(out),'Choose an unused --out name inside fuzz3/');
  mkdirSync(out);
  function write(file,data){writeFileSync(join(out,file),data,{flag:'wx'});}
  const local=dirs.map(d=>relative(home,d));
  const defaults=local.every(p=>/^\.\.\/\.\.\/(?:mv\/wt\/new-(?:engine|host)|reopen-rev3-(?:engine|host))$/.test(p))?local:undefined;
  const summary={mode,seed,start,count:n,injection:fault,baseOnly:0,newOnly:0,bothFail:0,bothPass:0,different:0,
    newOnlySymptom:0,bothFailWithNew:0,symptomSteps:0,types:{},newOnlyTypes:{},witnesses:{},coverage:{},
    fastSequences:0,fastFrames:0,restoreMiss:0,combinations:{},events:{},examples:{}};
  const candidates=new Map(),rows=[];
  const time=performance.now();
  for(let index=start;index<start+n;index++){
    const events=generate(seed,index,mode);
    try{
      const r=await compare(all,events);
      const row={index,events,category:r.category,base:r.base.issues,test:r.test.issues,
        newOnlySymptom:r.newOnlySymptom,fast:r.test.fast,missed:r.test.missed,
        coverage:r.test.coverage,peak:r.test.peak};
      if(r.category==='bothFail'){
        row.baseSteps=r.base.symptoms;
        row.testSteps=r.test.symptoms;
      }
      summary[r.category]++;
      if(r.different)summary.different++;
      if(r.test.fast){summary.fastSequences++;summary.fastFrames+=r.test.fast;}
      if(r.test.missed)summary.restoreMiss++;
      const mix=events.find(e=>['old-engine','old-host'].includes(e))||'pair';
      const stats=summary.combinations[mix]??=Object.fromEntries(names.map(k=>[k,0]));
      stats[r.category]++;
      for(const ev of events)inc(summary.events,ev);
      for(const key of r.test.coverage)inc(summary.coverage,key);
      if(r.newOnlySymptom.length){
        summary.newOnlySymptom++;
        summary.symptomSteps+=r.newOnlySymptom.length;
        if(r.category==='bothFail')summary.bothFailWithNew++;
        for(const code of new Set(r.newOnlySymptom.map(s=>s.code))){
          inc(summary.types,code);
          if(r.category==='newOnly')inc(summary.newOnlyTypes,code);
        }
        for(const key of witnesses(r)){
          inc(summary.witnesses,key);
          const score=events.length+(r.category==='bothFail'?100:0);
          if(!candidates.has(key)||score<candidates.get(key).score)candidates.set(key,{score,index,events});
        }
      }
      rows.push(JSON.stringify(row));
    }catch(e){console.error({index,events});throw e;}
  }
  const walked=performance.now()-time;
  summary.msPerSequence=+(walked/n).toFixed(4);
  const shrink=reducer(all);
  if(!values['no-shrink'])for(const [goal,{index,events}] of selectExamples(candidates,fault)){
    const min=await shrink.reduce(events,goal);
    const r=await compare(all,min);
    assert.ok(witnesses(r).has(goal),'Unstable reduction '+goal);
    const file='case-'+goal+'.mjs';
    summary.examples[goal]={index,original:events.length,reduced:min.length,file,category:r.category,
      symptoms:r.newOnlySymptom};
    write(file,'// '+mode+' seed '+seed+' index '+index+' | '+(fault?'injected decoder error':'unmodified target')+
      '\nimport {replay} from "../run.mjs";\nawait replay('+JSON.stringify(min)+','+JSON.stringify(goal)+','+
      JSON.stringify(defaults)+','+fault+');\n');
  }
  summary.shrinkChecks=shrink.cache.size;
  summary.seconds=+((performance.now()-time)/1000).toFixed(3);
  summary.msIncludingShrink=+(summary.seconds*1000/n).toFixed(4);
  summary.changedDuringRun=all.changed();
  write('cases.jsonl',rows.join('\n')+'\n');
  write('inputs.json',JSON.stringify(all.stamp(),null,2)+'\n');
  write('summary.json',JSON.stringify(summary,null,2)+'\n');
  const {events,examples,...compact}=summary;
  console.log(name,JSON.stringify(compact));
  if(summary.changedDuringRun.length)process.exitCode=2;
  if(values.check){
    assert.equal(values.check,'same');
    assert.equal(summary.different+summary.newOnly+summary.baseOnly+summary.newOnlySymptom,0);
  }
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main();
