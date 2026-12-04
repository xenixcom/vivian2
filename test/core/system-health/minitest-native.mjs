// Bounded read-only MiniTest transport. Raw diagnostic bytes never go to stdout or run.log.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {collectMiniTest} from './minitest.mjs';
import {sha256,diagnose} from './diagnosis.mjs';
import {parseMiniTestEvents,parseGuestClock,parseHalDump,associateMiniTest,platformCapabilities} from './observation.mjs';
const deps={sha256,diagnose,parseMiniTestEvents,parseGuestClock,parseHalDump,associateMiniTest,platformCapabilities};
const decoder=new TextDecoder('utf-8',{fatal:true});
function bounded(argv,cap,timeout,checkSignal){
  checkSignal();
  const wallBefore=Date.now(),monoBefore=performance.now();
  const r=spawnSync(argv[0],argv.slice(1),{stdio:['ignore','pipe','ignore'],timeout,maxBuffer:cap,killSignal:'SIGKILL'});
  const wallAfter=Date.now(),monoAfter=performance.now();
  checkSignal();
  const bytes=Buffer.isBuffer(r.stdout)?r.stdout.subarray(0,cap):Buffer.alloc(0);
  const status=r.error?.code==='ENOBUFS'?'TRUNCATED':r.error?.code==='ETIMEDOUT'?'TIMEOUT':r.status===0&&!r.error?'OK':'ERROR';
  return {status,bytes,wallBefore,wallAfter,monoBefore,monoAfter};
}
function readRegular(p,cap){
  const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{const a=fs.fstatSync(fd);if(!a.isFile()||a.size>cap)throw Error('FILE_INVALID');const b=Buffer.alloc(a.size);let offset=0;while(offset<b.length){const n=fs.readSync(fd,b,offset,b.length-offset,offset);if(n<=0)throw Error('FILE_SHORT');offset+=n;}const z=fs.fstatSync(fd);if(a.size!==z.size||a.mtimeMs!==z.mtimeMs)throw Error('FILE_CHANGED');return b;}finally{fs.closeSync(fd);}
}
function persist(platform,sessionId,result,files){
  const parent=path.resolve('reports',platform),reports=path.resolve('reports');
  for(const p of [reports,parent])if(!fs.lstatSync(p).isDirectory()||fs.lstatSync(p).isSymbolicLink()||fs.realpathSync(p)!==p)throw Error('REPORT_PATH');
  const dir=path.join(parent,'system-health-'+sessionId);
  const data=Buffer.from(JSON.stringify(result));if(data.length>2*1024*1024)throw Error('DIAGNOSIS_SIZE');
  fs.mkdirSync(dir,{mode:0o700});
  for(const [name,bytes] of Object.entries(files))fs.writeFileSync(path.join(dir,name),bytes,{flag:'wx',mode:0o600});
  // Write diagnosis last. Partial sidecars are never marked complete.
  fs.writeFileSync(path.join(dir,'diagnosis.json'),data,{flag:'wx',mode:0o600});
}
export async function observeNativeMiniTest({host,platform,sessionId,capture,originalTestResult,owner,eventsArgv,adb,checkSignal}){
  const git=bounded(['git','rev-parse','HEAD'],128,5000,checkSignal);
  const sourceSha=git.bytes.toString('ascii').trim();
  if(git.status!=='OK'||!/^[a-f0-9]{40}$/.test(sourceSha)||(process.env.GITHUB_SHA&&sourceSha!==process.env.GITHUB_SHA)||bounded(['git','diff','--quiet','HEAD','--'],128,5000,checkSignal).status!=='OK')throw Error('SOURCE_UNAVAILABLE');
  const reference=readRegular('core/assets/tone.wav',64*1024*1024);
  const io={owner,events:()=>bounded(eventsArgv,256*1024,5000,checkSignal),clock:o=>bounded([adb,'-s',o.id,'shell','date','+%s.%N'],256,5000,checkSignal),hal:o=>bounded([adb,'-s',o.id,'logcat','-b','main','-b','system','-d','-v','epoch','-t','4000'],2*1024*1024,10000,checkSignal),decode:b=>decoder.decode(b),persist:(id,d,files)=>persist(platform,id,d,files)};
  return collectMiniTest({host,platform,sessionId,captureId:randomUUID(),sourceSha,capture,reference,originalTestResult},io,deps);
}
