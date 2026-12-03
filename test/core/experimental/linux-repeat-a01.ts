// L06-C isolated adapter: reuse unchanged A-01 and existing command resolver.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {loadConfig,tool} from '../config.ts';
import {resolve} from '../commands.ts';
import {createLinuxAudio} from '../linux-host-audio.mjs';
import {read} from './linux-owner-record.mjs';
import type {TestAPI} from '../../test-api.ts';
process.env.VIVIAN_TEST_TARGET='1';
assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_OS,'Linux');
process.chdir(new URL('../../',import.meta.url).pathname);
const file=process.env.VIVIAN_LINUX_OWNER_RECORD!;const owner=read(file);
const cfg=loadConfig();
assert([cfg.audio.volume.hostInput,cfg.audio.volume.hostOutput,cfg.audio.volume.playback].every(v=>v===1));
const ctx={platform:'android',id:owner.device.id,AVD:owner.device.avd,APP:'io.labx.vivian',emulator:'',gradle:cfg.tools.gradle,appdata:'',volumeIndex:''};
const log=(s:string)=>process.stdout.write(s);
function exec(argv:string[],seconds=30){
 const r=spawnSync(tool(argv[0]),argv.slice(1),{encoding:'buffer',timeout:seconds*1000,maxBuffer:16*1024*1024});
 if(r.error)throw r.error;
 return {code:r.status??1,out:r.stdout??Buffer.alloc(0),err:r.stderr??Buffer.alloc(0)};
}
function requireOK<T extends {code:number}>(r:T):T{if(r.code!==0)throw Error('command exit='+r.code);return r;}
const pulse=createLinuxAudio(async argv=>requireOK(exec(argv,15)).out.toString(),{input:owner.resources[0].name+'.monitor',output:owner.resources[1].name,moduleIds:owner.resources.map(x=>x.id)});
function read_action(name:string,_quiet=false){
 const a=resolve(name,ctx);
 return Promise.resolve(exec(name==='audio.play'?pulse.playbackCommand('core/assets/tone.wav'):a.argv,a.seconds||120));
}
async function run(name:string){requireOK(await read_action(name));}
function verifyOwner(){requireOK(exec([process.execPath,'core/experimental/linux-owner-emulator-test.mjs','verify',file],90));}
const adb=(...args:string[])=>requireOK(exec(['adb','-s',ctx.id,...args],120)).out.toString().trim();
const pid=async()=>{const r=await read_action('fault.pid');if(r.code===0&&/^[1-9]\d*$/.test(r.out.toString().trim())&&!r.err.length)return true;if(r.code===1&&!r.out.length&&!r.err.length)return false;throw Error('invalid PID response');};
async function wait_pid(wanted:string){for(let i=0;i<cfg.polling.appPid.maxAttempts;i++){if(await pid()===(wanted==='running'))return;await sleep(cfg.polling.appPid.intervalMs);}throw Error('PID deadline');}
const api={platform:'android',selected:'A-01',caseIds:new Set(['A-01']),log,pass:(s:string)=>log('[PASS] '+s+'\n'),fail:(s:string)=>{throw Error(s);},run,read_action,requireOK,wait_pid,sleep} as unknown as TestAPI;
const volume=async()=>{const r=requireOK(await read_action('diagnostics.mediaVolume'));const m=r.out.toString().match(/volume is\s+(\d+)\s+in range\s+\[(\d+)\.\.(\d+)\]/i);assert(m);return m.slice(1).map(Number);};
verifyOwner();await run('platform.hostmic');await sleep(cfg.polling.androidHostMicSettleMs);
const [cur,min,max]=await volume();assert(max>min&&cur>=min&&cur<=max);const target=Math.round(min+(max-min)*cfg.audio.volume.android);ctx.volumeIndex=String(target);if(cur!==target)await run('audio.mediaVolume.set');assert.deepEqual(await volume(),[target,min,max]);
await run('fault.stop');await wait_pid('stopped');
adb('shell','run-as',ctx.APP,'rm','-rf','files/vivian-test');await run('permission.grant');
fs.mkdirSync('reports/android',{recursive:true});
const {default:test}=await import('../../tests/a01.ts');
try{for(const step of test.steps)await step.run(api);verifyOwner();log('L06C_A01_PASS\n');}
finally{verifyOwner();await run('fault.stop');await wait_pid('stopped');verifyOwner();}
