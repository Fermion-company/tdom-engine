// Feed identical walks to both harnesses on the same fixed target pair.
// Alternate the order per chunk; include VM creation, observation, comparison.
// No process startup, output, examples or reduction in either measurement.
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import * as v2 from './v2/drive4.mjs';
import * as v3 from './drive4.mjs';
import {generate} from './gen.mjs';
const dirs=process.argv.slice(2).map(p=>resolve(p));
assert.equal(dirs.length,4);
const versions=[v2,v3],load=[await v2.targets(dirs),await v3.targets(dirs)];
const seed=7316431,count=512,chunk=32;
const modes=['normal','switch','long'];
for(let i=0;i<16;i++)for(const version of [0,1])
  await versions[version].compare(load[version],generate(64,i,'normal'));
const summary={seed,countPerMode:count,total:count*modes.length,oldSymptoms:{},lost:[],modes:{}};
let old=0,now=0;
for(const mode of modes){
  const ms=[0,0];
  for(let start=0;start<count;start+=chunk){
    const events=Array.from({length:chunk},(_,i)=>generate(seed,start+i,mode));
    const results=[[],[]];
    for(const j of (start/chunk%2?[1,0]:[0,1])){
      const begin=performance.now();
      for(const e of events)results[j].push(await versions[j].compare(load[j],e));
      ms[j]+=performance.now()-begin;
    }
    for(let i=0;i<chunk;i++)for(const side of ['base','test']){
      for(const code of Object.keys(results[0][i][side].issues)){
        summary.oldSymptoms[code]=(summary.oldSymptoms[code]??0)+1;
        if(!results[1][i][side].issues[code])summary.lost.push({mode,index:start+i,side,code});
      }
    }
  }
  summary.modes[mode]={v2:ms[0]/count,v3:ms[1]/count,ratio:ms[1]/ms[0]};
  old+=ms[0];now+=ms[1];
}
for(const x of load)assert.deepEqual(x.changed(),[]);
console.log(JSON.stringify({...summary,v2:old/summary.total,v3:now/summary.total,ratio:now/old},null,2));
