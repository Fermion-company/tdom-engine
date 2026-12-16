import {targets,compare} from './drive4.mjs';
import fixtures from './legacy.json' with {type:'json'};
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
const dirs=process.argv.slice(2).map(p=>resolve(p));
assert.equal(dirs.length,4);
const all=await targets(dirs);
assert.equal(fixtures.length,35);
let failed=0;
for(const {file,events} of fixtures){
  const r=await compare(all,events);
  console.log(file,r.category,JSON.stringify(r.newOnlySymptom));
  if(r.category!=='bothPass')failed++;
}
assert.deepEqual(all.changed(),[]);
console.log('bothPass',fixtures.length-failed,'/',fixtures.length);
if(failed)process.exitCode=1;
