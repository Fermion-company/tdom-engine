import { test } from 'node:test';
import { restoredInkFits } from "../engine/checkpoint/reopen-paragraph.js";
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { decodeState, digest, publishState, readState } from '../engine/checkpoint/reopen-state.js';
import { changedLines } from '../engine/reopen-preview.js';
import { ReopenSession } from '../engine/reopen-session.js';
import { handlePeerMessage } from '../engine/checkpoint/peer-message.js';
import { restoredJobs } from '../engine/checkpoint/reopen-run.js';
import { fulfillWaiter } from '../engine/checkpoint/waiters.js';

const source = '\\begin{document}\n\nHello \\ref{fig:a}.\n\n\\end{document}';
const proof = {source,rootHash:digest(source),pdf:{sha256:digest('pdf')},synctex:{sha256:digest('trace')}};

async function fixture(t) {
  const {realpath} = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'point-')));
  const key = randomBytes(32);
  const file = path.join(root,'sample.tex');
  const input = path.join(root,'input');
  const keyFile = path.join(root,'key');
  const prev = process.env.TDOM_REOPEN_STATE_KEY_FILE;
  t.after(async () => {
    if (prev === undefined) delete process.env.TDOM_REOPEN_STATE_KEY_FILE;
    else process.env.TDOM_REOPEN_STATE_KEY_FILE = prev;
    await rm(root, {recursive:true, force:true});
  });
  process.env.TDOM_REOPEN_STATE_KEY_FILE = keyFile;
  await writeFile(keyFile,key);
  await writeFile(file,source);
  await writeFile(input,'test');
  const data = {schema:1,source:proof.rootHash,pdf:proof.pdf.sha256,trace:proof.synctex.sha256,file,
    inputs:[[input,digest('test')]],jobs:[{}],points:[]};
  return {root,file,input,data,key,read:()=>readState(root,file,proof,new AbortController().signal)};
}

test('a PDF alone, a changed dependency and a moved document give no authority to replay', async t => {
  const f=await fixture(t);
  assert.equal(await f.read(),null);
  await publishState(f.root,f.data,f.key);
  const saved=await f.read();
  assert.equal(saved?.blocks.length,1);
  await writeFile(f.input,'changed');
  assert.equal(await f.read(),null);
  await writeFile(f.input,'test');
  await publishState(f.root,{...f.data,file:'elsewhere'},f.key);
  assert.equal(await f.read(),null);
});

test('authenticate bytes before decoding and bind them to all three inputs', async t => {
  const {root,key,data}=await fixture(t);
  await publishState(root,data,key);
  const bytes=await readFile(path.join(root,'.tex64/cache/reopen-state/v1',proof.rootHash+'.bin'));
  assert.ok(decodeState(bytes,key,proof));
  assert.equal(decodeState(bytes,randomBytes(32),proof),null);
  for(const k of ['pdf','synctex'])assert.equal(decodeState(bytes,key,{...proof,[k]:{sha256:'stale'}}),null);
  assert.equal(decodeState(bytes,key,{...proof,source:source+'x'}),null);
  bytes[34]^=127;
  assert.equal(decodeState(bytes,key,proof),null);
});

test('a redirected state directory is never followed', {skip:process.platform==='win32'}, async t=>{
  const {root,key,data}=await fixture(t);
  await symlink(root,path.join(root,'.tex64'));
  await assert.rejects(publishState(root,data,key));
});

test('local formatting requires a saved prefix. Ref changes and incomplete commands still wait',()=>{
  const edit=(s,saved=true)=>changedLines(source,source.replace('Hello',s),65536,saved);
  assert.equal(edit('\\textbf{new}',false),null);
  assert.equal(edit('\\textbf{new}').length,1);
  assert.equal(edit('\\emph{word}').length,1);
  for(const s of ['\\textbf{','\\label{z}','\\input{z}','\\textbf{\\input{a}}','$a$','x\n\ny'])assert.equal(edit(s),null);
  assert.equal(changedLines(source,source.replace('fig:a','fig:b'),65536,true),null);
});

test('read-only open keeps PDF and an absent point never starts a paragraph job',async()=>{
  let loaded=0;
  const session=new ReopenSession({savedOnly:true,stream:'demo',epoch:2,rev:1,base:source,
    load:async()=>{loaded++;},publish(){}});
  try{
    assert.equal(await session.receive({stream:'demo',seq:0,source,proof}),true);
    assert.equal(session.surface().reset,true);
    assert.equal(await session.receive({stream:'demo',seq:1,source:source+'x'}),true);
    assert.equal(session.outcome.result,'no-state');
    assert.equal(loaded,0);
  }finally{session.abort();}
  assert.equal(session.surface(),null);
});

test('disposable continuations never enter the checkpoint grid, even after cancellation',async()=>{
  const dead=[];
  const root={pid:20},child={pid:21};
  const engine={waiters:new Map(),checkpoints:new Map([[0,root]]),_fulfill:(...a)=>fulfillWaiter(engine.waiters,...a)};
  let command;
  root.send=child.send=line=>{if(line==='DIE\n')dead.push(line);else command=line.split(' ')};
  root.sendRaw=child.sendRaw=()=>{
    const [,id,slot]=command;
    handlePeerMessage(engine,child,{kind:'GALLEY',id,json:{}});
    handlePeerMessage(engine,child,{kind:'CKPT',pid:21,idx:Number(slot)});
  };
  const saved={blocks:['one','two','three'].map((text,i)=>({start:i*10,end:i*10+text.length,text})),
    jobs:['one','two','three'].map(text=>({pre:'[BLOCK]',source:digest(text),job:digest(text)})),
    points:[{start:1,end:3,base:1,seed:'0'.repeat(32),delta:''}]};
  const seen=[];
  await restoredJobs(engine,root,saved,[{line:'three',now:'four',offset:20}],new AbortController().signal,
    ()=>true,async(e,peer,raw)=>{assert.equal(peer,child);seen.push(raw.toString());return {closure:'native',items:[{k:'box'}]};});
  assert.deepEqual(seen,['three','four']);
  assert.equal(engine.waiters.size,0);
  assert.equal(dead.length,1);
  handlePeerMessage(engine,child,{kind:'CKPT',pid:21,idx:Number(command[2])});
  assert.equal(dead.length,2);
  assert.deepEqual([...engine.checkpoints],[[0,root]]);
});

test('allow side bearings in the transparent gutter but no clipped ink', () => {
  const page = {x:0, y:0, first:8, step:10, width:20, height:10};
  const fits = (x,y) => restoredInkFits(page, [{y:8}], [
    { y:8, glyphs:[{x, y:8, d:'M0 -7L5 -7L5 '+y+'Z'}] }
  ]);
  assert.ok(fits(15.03, 1));
  assert.ok(fits(-0.3, 1));
  assert.equal(fits(15.6, 1), false);
  assert.equal(fits(15, 2.01), false);
});
