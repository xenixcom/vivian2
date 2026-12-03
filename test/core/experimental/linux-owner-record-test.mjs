import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {create,read,verify} from './linux-owner-record.mjs';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vivian-owner-'));const file=path.join(dir,'owner.json');
const token='a'.repeat(32), boot='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const record={version:1,token,hostBoot:boot,server:{pid:123,startTicks:45,socketDev:6,socketIno:7},device:{id:'emulator-5554',avd:'Vivian_API33',boot},resources:[{name:'vivian_'+token+'_in',id:1,sinkIndex:2,sourceIndex:3},{name:'vivian_'+token+'_out',id:4,sinkIndex:5,sourceIndex:6}]};
let count=0;const test=(name,fn)=>{fn();count++;console.log('PASS',name);};
try{
 test('atomic create and readback',()=>{create(file,record);assert.deepEqual(read(file),record);});
 test('no overwrite',()=>assert.throws(()=>create(file,record)));
 test('separate process readback',()=>{const r=spawnSync(process.execPath,['--input-type=module','-e','import {read} from '+JSON.stringify(new URL('./linux-owner-record.mjs',import.meta.url).href)+';console.log(JSON.stringify(read(process.argv[1])))',file],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),record);});
 test('matching identity',()=>assert(verify(read(file),record)));
 for(const [name,mutate] of [['host boot',r=>r.hostBoot='bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'],['server restart',r=>r.server.startTicks++],['socket replacement',r=>r.server.socketIno++],['device reboot',r=>r.device.boot='bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'],['module replacement',r=>r.resources[0].id++],['sink replacement',r=>r.resources[0].sinkIndex++],['source replacement',r=>r.resources[0].sourceIndex++],['unknown field',r=>r.extra=true]])test('reject '+name,()=>{const r=structuredClone(record);mutate(r);assert.throws(()=>verify(read(file),r));});
 test('reject symlink',()=>{const f=path.join(dir,'link');fs.symlinkSync(file,f);assert.throws(()=>read(f));});
 test('reject hard link',()=>{const f=path.join(dir,'hard');fs.linkSync(file,f);try{assert.throws(()=>read(file));}finally{fs.unlinkSync(f);}});
 test('reject permissive mode',()=>{fs.chmodSync(file,0o644);try{assert.throws(()=>read(file));}finally{fs.chmodSync(file,0o600);}});
 test('reject malformed JSON',()=>{const f=path.join(dir,'bad');fs.writeFileSync(f,'{',{mode:0o600});assert.throws(()=>read(f));});
 console.log('L06A_RECORD_TESTS',count);
}finally{fs.rmSync(dir,{recursive:true,force:true});}
