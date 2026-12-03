import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {createLinuxAudioResources} from '../linux-audio-resources.mjs';
import {observe,serverIdentity} from './linux-live-audio-identity.mjs';
const token=randomBytes(16).toString('hex');
const run=async argv=>execFileSync(argv[0],argv.slice(1),{encoding:'utf8',timeout:10000,maxBuffer:4*1024*1024});
const manager=createLinuxAudioResources(run,token);
const routes=async()=>[await run(['pactl','get-default-source']),await run(['pactl','get-default-sink'])];
const original=await routes(), server=serverIdentity();
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vivian-live-'));
let count=0,created=false;
function pass(name){count++;console.log('PASS',name);}
try{
 await manager.create();created=true;
 const live=observe(token);assert.deepEqual(live.resources,await manager.retain());pass('real resource identity');
 const file=path.join(dir,'live.json');fs.writeFileSync(file,JSON.stringify(live),{mode:0o600,flag:'wx'});
 const uri=new URL('./linux-live-audio-identity.mjs',import.meta.url).href;
 const child=(tok)=>spawnSync(process.execPath,['--input-type=module','-e','import assert from "node:assert/strict";import fs from "node:fs";import {observe} from '+JSON.stringify(uri)+';assert.deepEqual(observe(process.argv[1]),JSON.parse(fs.readFileSync(process.argv[2],"utf8")));',tok,file],{encoding:'utf8',timeout:60000});
 let r=child(token);assert.equal(r.status,0,r.stderr);pass('separate process verifies real resources');
 r=child(randomBytes(16).toString('hex'));assert.equal(r.status,1);pass('reject unknown token');
 const wrong=structuredClone(live);wrong.server.startTicks++;fs.writeFileSync(file,JSON.stringify(wrong));r=child(token);assert.equal(r.status,1);pass('reject mismatched stored server identity');
 fs.writeFileSync(file,JSON.stringify(live));assert.equal(child(token).status,0);pass('original identity still valid');
 await assert.rejects(manager.dispose({emulatorStopped:false}));pass('reject unconfirmed shutdown');
 assert.deepEqual(observe(token),live);
 // This isolated workflow never launches an emulator; verify empty inventory and no emulator binary process.
 const adb=(await run(['adb','devices'])).split('\n');assert(!adb.some(x=>/^emulator-/.test(x)));
 assert.deepEqual(serverIdentity(),server);
 await manager.dispose({emulatorStopped:true});created=false;
 assert.throws(()=>observe(token));pass('disposed resources cannot be observed');
 assert.deepEqual(await routes(),original);pass('original routes restored');
 console.log('L06A2_LIVE_AUDIO_TESTS',count);
}finally{
 // Do not assert shutdown or dispose on an uncertain failure. Disposable CI host only.
 if(created)console.log('RESOURCES_PRESERVED_FOR_RUNNER_TEARDOWN');
 fs.rmSync(dir,{recursive:true,force:true});
}
