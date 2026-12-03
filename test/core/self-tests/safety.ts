import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { HostAudioTransaction, type AudioWrite, type DeviceSnapshot } from '../host-audio.ts';
import { withSessionLock, lockDelegation } from '../session-lock.ts';
import { config } from '../config.ts';
import type { Check } from './core.ts';
function backend(){
  const state:DeviceSnapshot[]=['input','output'].map((direction,i)=>({direction:direction as 'input'|'output',id:i+1,uid:direction,controls:[{kind:'volume',element:0,value:.4+i*.1,writable:true},{kind:'mute',element:0,value:i,writable:true}]}));
  const original=structuredClone(state);let failWrite=false,ignoreWrite=false,writes=0;
  const call=async(args:string[])=>{
    if(args[0]==='snapshot')return JSON.stringify(state);
    assert.equal(args[0],'write');for(const w of JSON.parse(args[1]) as AudioWrite[]){const d=state.find(d=>d.id===w.id&&d.uid===w.uid&&d.direction===w.direction)!;const c=d.controls.find(c=>c.element===w.element&&c.kind===w.kind)!;assert(c.writable);writes++;if(!ignoreWrite)c.value=w.value;if(failWrite){failWrite=false;throw Error('partial write');}}return '';
  };
  return {state,original,call,failNext(){failWrite=true;},ignore(v:boolean){ignoreWrite=v;},get writes(){return writes;}};
}
export async function safetyChecks(check:Check,root:string){
  await check('Host audio: apply, readback, restore exact device controls',async()=>{const b=backend(),t=new HostAudioTransaction(b.call,()=>{});await t.apply(.8,.9,'required');assert.deepEqual(b.state.map(x=>x.controls.map(c=>c.value)),[[.8,0],[.9,0]]);await t.restore();assert.deepEqual(b.state,b.original);});
  await check('Host audio: partial write failure is restored',async()=>{const b=backend(),t=new HostAudioTransaction(b.call,()=>{});b.failNext();await assert.rejects(t.apply(.8,.9,'required'),/partial write/);assert.notDeepEqual(b.state,b.original);await t.restore();assert.deepEqual(b.state,b.original);});
  await check('Host audio: unsupported and observe policies',async()=>{const b=backend();for(const d of b.state)d.controls=[];const notes:string[]=[];const t=new HostAudioTransaction(b.call,s=>notes.push(s));await t.apply(1,1,'supported');assert(notes.some(x=>x.startsWith('[NOT_TESTED]')));assert.equal(b.writes,0);await assert.rejects(t.apply(1,1,'required'),/no readable volume/);const observe=new HostAudioTransaction(async()=>{throw Error('should not call backend');},()=>{});await observe.apply(1,1,'observe');await observe.restore();});
  await check('Host audio: write and restoration readback mismatch',async()=>{const b=backend(),t=new HostAudioTransaction(b.call,()=>{});b.ignore(true);await assert.rejects(t.apply(.8,.9,'required'),/read back/);b.ignore(false);await t.restore();await t.apply(.8,.9,'required');b.ignore(true);await assert.rejects(t.restore(),/restoration readback mismatch/);b.ignore(false);await t.restore();assert.deepEqual(b.state,b.original);});
  await check('Session lock: cross-directory exclusion, inherited descriptor and release',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'minitools-lock-test-')),other=join(dir,'other'),file=join(dir,'lock'),fixture=join(dir,'fixture.mjs');mkdirSync(other);
    writeFileSync(fixture,`import {withSessionLock} from ${JSON.stringify(new URL('../session-lock.ts',import.meta.url).href)};try{await withSessionLock(()=>console.log('ACQUIRED'),process.argv[2]);}catch(e){console.error(e.message);process.exitCode=1;}`);
    const run=(delegated=false)=>{const d=delegated?lockDelegation():undefined;return spawnSync(process.execPath,[...process.execArgv,fixture,file],{cwd:other,encoding:'utf8',timeout:config.timeouts.selfTestHarness*1000,...(d?{env:d.env,stdio:['ignore','pipe','pipe',d.fd]}:{})});};
    try{await withSessionLock(()=>{const busy=run();assert.equal(busy.status,1,busy.stderr);assert.match(busy.stderr,/Another MiniTools session/);const inherited=run(true);assert.equal(inherited.status,0,inherited.stderr);assert.match(inherited.stdout,/ACQUIRED/);assert.equal(run().status,1);},file);assert.equal(run().status,0);}finally{rmSync(dir,{recursive:true,force:true});}
  });
  await check('Session lock: holder crash releases OS lock',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'minitools-lock-crash-')),file=join(dir,'lock'),fixture=join(dir,'fixture.mjs'),ready=join(dir,'ready');
    writeFileSync(fixture,`import {withSessionLock} from ${JSON.stringify(new URL('../session-lock.ts',import.meta.url).href)};import {writeFileSync} from 'node:fs';await withSessionLock(async()=>{if(process.argv[3]){writeFileSync(process.argv[3],'ready');await new Promise(()=>setInterval(()=>{},1000));}},process.argv[2]);`);
    const child=spawn(process.execPath,[...process.execArgv,fixture,file,ready],{stdio:'ignore'});const closed=once(child,'exit');
    try{const end=Date.now()+config.timeouts.selfTestHarness*1000;while(!existsSync(ready)&&child.exitCode===null&&Date.now()<end)await sleep(50);assert(existsSync(ready),'Lock fixture did not acquire lock');await assert.rejects(withSessionLock(()=>{},file),/Another MiniTools session/);child.kill('SIGKILL');await closed;await withSessionLock(()=>{},file);}finally{if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await closed;}rmSync(dir,{recursive:true,force:true});}
  });
}
