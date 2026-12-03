import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {randomBytes} from 'node:crypto';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {createLinuxAudio} from '../linux-host-audio.mjs';
import {createLinuxAudioResources} from '../linux-audio-resources.mjs';
import {observe} from './linux-live-audio-identity.mjs';
import {create,read,verify} from './linux-owner-record.mjs';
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
assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_OS,'Linux');
assert.deepEqual(inventory(),[]);
const token=randomBytes(16).toString('hex'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'vivian-a3-')),file=path.join(dir,'owner.json');
const manager=createLinuxAudioResources(async argv=>run(...argv),token);
const routes=()=>[run('pactl','get-default-source'),run('pactl','get-default-sink')];const original=routes();
let child,record,closed=false,audio;
const consoleClosed=id=>new Promise(resolve=>{const s=net.createConnection({host:'127.0.0.1',port:Number(id.split('-')[1])});s.once('connect',()=>{s.destroy();resolve(false)});s.once('error',e=>resolve(e.code==='ECONNREFUSED'));s.setTimeout(1000,()=>{s.destroy();resolve(false)});});
try{
 const res=await manager.create();
 run('pactl','set-default-source',res.input);run('pactl','set-default-sink',res.output);assert.deepEqual(routes(),[res.input,res.output]);
 if(process.argv[2]==='record'){audio=createLinuxAudio(async argv=>run(...argv),res);await audio.apply();}
 const env={...process.env,...res.environment};delete env.PULSE_SERVER;delete env.QEMU_PA_SERVER;
 const fd=fs.openSync(path.join(dir,'emulator.log'),'w',0o600);
 child=spawn(path.join(process.env.ANDROID_HOME,'emulator/emulator'),['-avd','Vivian_API33','-no-snapshot-load','-no-snapshot-save','-no-boot-anim','-allow-host-audio'],{env,stdio:['ignore',fd,fd]});fs.closeSync(fd);
 let spawnError;child.on('error',e=>spawnError=e);
 const deadline=Date.now()+240000;let d;
 while(Date.now()<deadline){if(spawnError)throw spawnError;if(child.exitCode!==null||child.signalCode!==null)throw Error('emulator exited');try{d=device();break;}catch{}await sleep(2000);}
 assert(d,'boot readiness deadline');assert.equal(d.avd,'Vivian_API33');
 record=observed(token);assert.deepEqual(record.resources,await manager.retain());create(file,record);console.log('A3_RECORD_BOUND');
 const check=f=>spawnSync(process.execPath,[new URL(import.meta.url).pathname,'verify',f],{encoding:'utf8',timeout:90000});
 let result=check(file);assert.equal(result.status,0,result.stderr);assert(result.stdout.includes('CROSS_PROCESS_MATCH'));console.log('A3_CROSS_PROCESS_PASS');
 const wrong=structuredClone(record);wrong.device.boot='00000000-0000-0000-0000-000000000000';const bad=path.join(dir,'wrong.json');create(bad,wrong);result=check(bad);assert.equal(result.status,1);console.log('A3_STALE_BOOT_REJECTED');
 let deployFailed=false;
 if(process.argv[2]==='deploy'){
  // Same owner process remains alive while independent Python builds and verifies.
  const result=spawnSync('python3',['scripts/android_linux_persistent_deployment.py'],{env:{...process.env,VIVIAN_LINUX_OWNER_RECORD:file},stdio:'inherit',timeout:900000});
  deployFailed=result.status!==0;
  console.log('L06B_DEPLOYMENT_EXIT',result.status??'unknown');
  verify(record,observed(token));
 }
 let recordFailed=false;
 if(process.argv[2]==='record'){
  const root=path.join(process.env.RUNNER_TEMP,'l06c-evidence');fs.mkdirSync(root,{mode:0o700});
  const base=path.resolve('test/reports/android');fs.mkdirSync(base,{recursive:true});
  const apk=path.resolve('android/app/build/outputs/apk/debug/app-debug.apk');
  const install=run('adb','-s',record.device.id,'install','-r',apk);assert(install.split(/\r?\n/).includes('Success'));
  for(let trial=1;trial<=3;trial++){
   verify(record,observed(token));const folder=path.join(root,'round-'+trial);fs.mkdirSync(folder,{mode:0o700});
   const before=new Set(fs.readdirSync(base));const fd=fs.openSync(path.join(folder,'run.log'),'wx',0o600);
   let result;try{result=spawnSync(process.execPath,['test/core/experimental/linux-repeat-a01.ts'],{env:{...process.env,VIVIAN_LINUX_OWNER_RECORD:file},stdio:['ignore',fd,fd],timeout:180000});}finally{fs.closeSync(fd);}
   const dirs=fs.readdirSync(base).filter(n=>n.startsWith('a01-')&&!before.has(n));
   if(dirs.length===1)fs.renameSync(path.join(base,dirs[0]),path.join(folder,dirs[0]));
   const ok=result.status===0&&dirs.length===1;
   console.log('L06C_ROUND_API',trial,ok?'PASS':'FAIL');recordFailed||=!ok;
   if(ok){
    const capture=path.join(folder,dirs[0],'capture.wav');
    for(let ch=0;ch<2;ch++){
     try{const r=JSON.parse(run(process.execPath,'test/core/audio.ts','compare','test/core/assets/tone.wav',capture,'--channel',String(ch)));
      console.log('L06C_AUDIO',JSON.stringify({trial,ch,status:r.status,measurement:r.measurement}));
      recordFailed||=!['PASS','PASS_WITH_WARNING'].includes(r.status);
     }catch{recordFailed=true;console.log('L06C_AUDIO_ANALYSIS_FAILED',trial,ch);}
    }
   }
   verify(record,observed(token));if(!ok)break;
  }
 }
 verify(record,observed(token));await assert.rejects(manager.dispose({emulatorStopped:false}));console.log('A3_LIVE_DISPOSE_REJECTED');
 // Shutdown only the still-matching device; no forced host termination.
 try{run('adb','-s',record.device.id,'shell','reboot','-p');}catch{console.log('A3_SHUTDOWN_COMMAND_DISCONNECTED');}
 const end=Date.now()+120000;
 while(Date.now()<end){if(inventory().length===0&&(child.exitCode!==null||child.signalCode!==null)&&await consoleClosed(record.device.id)){closed=true;break;}await sleep(1000);}
 assert(closed,'shutdown not confirmed');console.log('A3_SHUTDOWN_CONFIRMED');
 assert.deepEqual(observe(token),{hostBoot:record.hostBoot,server:record.server,resources:record.resources});
 assert.deepEqual(routes(),[res.input,res.output]);
 for(const [i,k] of ['source','sink'].entries()){const devices=JSON.parse(run('pactl','--format=json','list',k+'s'));if(devices.some(x=>x.name===original[i]))run('pactl','set-default-'+k,original[i]);}
 if(audio)await audio.restore();
 await manager.dispose({emulatorStopped:true});assert.deepEqual(routes(),original);assert.throws(()=>observe(token));console.log('A3_RESOURCES_DISPOSED');
 console.log('L06A3_PASS');
 if(process.argv[2]==='record'){console.log(recordFailed?'L06C_FAIL':'L06C_PASS');if(recordFailed)process.exitCode=1;}
 if(process.argv[2]==='deploy'){console.log(deployFailed?'L06B_FAIL':'L06B_PASS');if(deployFailed)process.exitCode=1;}
}catch(e){console.error('A3_FAIL',String(e));console.log('A3_NO_FORCED_TERMINATION_OR_UNVERIFIED_DISPOSAL');if(child)child.unref();process.exitCode=1;}
finally{if(closed)fs.rmSync(dir,{recursive:true,force:true});}
