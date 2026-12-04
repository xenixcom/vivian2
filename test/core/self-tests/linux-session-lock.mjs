import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,existsSync,rmSync,symlinkSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {withSessionLock,lockDelegation} from '../session-lock.ts';
const dir=mkdtempSync(join(tmpdir(),'vivian-linux-lock-'));
const file=join(dir,'lock'),fixture=join(dir,'child.mjs'),ready=join(dir,'ready');
mkdirSync(join(dir,'other'));
writeFileSync(fixture,`import {withSessionLock} from ${JSON.stringify(new URL('../session-lock.ts',import.meta.url).href)};import {writeFileSync} from 'node:fs';try{await withSessionLock(async()=>{console.log('ACQUIRED');if(process.argv[3]){writeFileSync(process.argv[3],'ready');await new Promise(()=>setInterval(()=>{},1000));}},process.argv[2]);}catch(e){console.error(e.message);process.exitCode=1;}`);
const run=(delegated=false)=>{const d=delegated?lockDelegation():undefined;return spawnSync(process.execPath,[...process.execArgv,fixture,file],{cwd:join(dir,'other'),encoding:'utf8',timeout:15000,...(d?{env:d.env,stdio:['ignore','pipe','pipe',d.fd]}:{})});};
let child;
try{
 await withSessionLock(()=>{assert.match(run().stderr,/Another MiniTools session/);const inherited=run(true);assert.equal(inherited.status,0,inherited.stderr);assert.match(inherited.stdout,/ACQUIRED/);assert.equal(run().status,1);},file);
 assert.equal(run().status,0);console.log('PASS cross-directory exclusion and delegated fd release');
 child=spawn(process.execPath,[...process.execArgv,fixture,file,ready],{stdio:'ignore'});
 const closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
 for(let i=0;i<100&&!existsSync(ready)&&child.exitCode===null;i++)await sleep(50);
 assert(existsSync(ready),'holder did not acquire lock');
 await assert.rejects(withSessionLock(()=>{},file),/Another MiniTools session/);
 child.kill('SIGKILL');await closed;await withSessionLock(()=>{},file);
 console.log('PASS crash releases lock');
 const link=join(dir,'symlink');symlinkSync(file,link);
 await assert.rejects(withSessionLock(()=>{},link));
 console.log('PASS symlink refused');
}finally{if(child&&child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');rmSync(dir,{recursive:true,force:true});}
