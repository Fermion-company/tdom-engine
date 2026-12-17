// Only explicitly selected declarations and route bodies are evaluated.
import {readFileSync, existsSync} from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {createHash} from 'node:crypto';

export const hash = data => createHash('sha256').update(data).digest('hex');
export const turn = () => new Promise(done => setImmediate(done));
export const wire = value => JSON.parse(JSON.stringify(value));
export function tree(dir) {
  const files = new Map();
  function read(name, optional=false) {
    if (!files.has(name)) {
      const file = path.resolve(dir, name);
      files.set(name, optional && !existsSync(file) ? '' : readFileSync(file,'utf8'));
    }
    return files.get(name);
  }
  read.stamp = () => Object.fromEntries([...files].map(([name,src])=>[name,hash(src)]));
  read.changed = () => Object.keys(read.stamp()).filter(name => {
    const file = path.resolve(dir,name);
    return (existsSync(file) ? readFileSync(file,'utf8') : '') !== files.get(name);
  });
  return read;
}
export function cut(src, first, last, inclusive=false) {
  const i = src.indexOf(first), j = src.indexOf(last, i + first.length);
  if (i<0 || j<0) throw Error('Cannot extract '+first+' ... '+last);
  return src.slice(i, j+(inclusive ? last.length : 0));
}
export function declarations(src,...names) {
  return names.map(name=>{
    const m = new RegExp('^(?:export )?(?:async )?(?:function|class) '+name+'\\b[\\s\\S]*?^\\}$','m').exec(src);
    if (!m) throw Error('Missing declaration '+name);
    return m[0].replace(/^export /,'');
  }).join('\n');
}
export function factory(name, keys, code, result) {
  // One compiled factory, fresh lexical state for each run. No require, fetch or process.
  return vm.runInNewContext('"use strict";(({'+keys+'})=>{\n'+code+'\nreturn ('+result+');\n})',
    {}, {filename:name,codeGeneration:{strings:false,wasm:false}});
}
export function deferred() {
  let resolve, reject;
  const promise = new Promise((ok,no)=>{resolve=ok;reject=no;});
  return {promise,resolve,reject};
}
export function clock() {
  let now = 0, id = 0;
  const jobs = new Map();
  function schedule(fn, ms=0) {jobs.set(++id,{at:now+ms,fn});return id;}
  const cancel = key => jobs.delete(key);
  return {
    bindings:{setTimeout:schedule,clearTimeout:cancel,setImmediate:fn=>schedule(fn),clearImmediate:cancel,
      performance:{now:()=>now}},
    pending:()=>jobs.size,
    async tick(ms=0) {
      const end = now+ms;
      for(let n=0;n<512;n++) {
        const next = [...jobs].filter(([,job])=>job.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];
        if(!next){now=end;return;}
        const [key,job]=next;
        jobs.delete(key);
        now=job.at;
        job.fn();
        await turn();
      }
      throw Error('Timer loop at '+now);
    }
  };
}
