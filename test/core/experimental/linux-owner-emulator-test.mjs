import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {observe} from './linux-live-audio-identity.mjs';
import {read,verify} from './linux-owner-record.mjs';
const run=(cmd,...args)=>execFileSync(cmd,args,{encoding:'utf8',timeout:15000,maxBuffer:4*1024*1024}).trim();
const inventory=()=>run('adb','devices').split('\n').filter(x=>/^emulator-/.test(x)).map(x=>x.split(/\s+/));
function device(){
 const rows=inventory();assert.equal(rows.length,1);const [id,state]=rows[0];assert.equal(state,'device');
 const avd=run('adb','-s',id,'emu','avd','name').split(/\r?\n/)[0];
 const boot=run('adb','-s',id,'shell','cat','/proc/sys/kernel/random/boot_id');
 assert.equal(run('adb','-s',id,'shell','getprop','sys.boot_completed'),'1');
 return {id,avd,boot};
}
function observed(token){const d=device();const audio=observe(token);assert.deepEqual(device(),d);return {version:1,token,...audio,device:d};}
if(process.argv[2]==='verify'){const r=read(process.argv[3]);verify(r,observed(r.token));console.log('CROSS_PROCESS_MATCH');process.exit(0);}
throw Error('Usage: linux-owner-emulator-test.mjs verify <owner-record>');
