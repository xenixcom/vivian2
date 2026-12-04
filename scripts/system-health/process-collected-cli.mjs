import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {diagnose} from './core-hardened.mjs';
import {parseEvents,parseHalDump,parseGuestClock,hostDelta,associate} from './adapter-core.mjs';
import {processCollected,safeSummary} from './diagnostic-processor.mjs';

const BASE='7f5d255d55962643cec6c00bd165ab25a1f45a76';
const REFERENCE='759763e2dbfc66aa157eac5bd26b5ad68d9d961bbd79096bc6fddee9acdde433';
const assert=ok=>{if(!ok)throw Error('DIAGNOSTIC_CONTRACT');};
const sha256=b=>createHash('sha256').update(b).digest('hex');
const deps={sha256,diagnose,parseEvents,parseHalDump,parseGuestClock,hostDelta,associate};
const decoder=new TextDecoder('utf-8',{fatal:true});
function directory(p,parent){assert(fs.lstatSync(p).isDirectory()&&!fs.lstatSync(p).isSymbolicLink()&&path.dirname(fs.realpathSync(p))===fs.realpathSync(parent));return p;}
function read(p,cap){
  const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{const before=fs.fstatSync(fd);assert(before.isFile()&&before.size<=cap);const data=Buffer.alloc(before.size);let pos=0;while(pos<data.length){let n=fs.readSync(fd,data,pos,data.length-pos,pos);assert(n>0);pos+=n;}const after=fs.fstatSync(fd);assert(before.size===after.size&&before.mtimeMs===after.mtimeMs);return data;}finally{fs.closeSync(fd);}
}
function main(){
  const [root,evidence,sessionId,baseSha]=process.argv.slice(2);assert(process.argv.length===6&&baseSha===BASE&&/^\d+-\d+$/.test(sessionId));
  const reference=read(path.join(root,'test/core/assets/tone.wav'),64*1024*1024);assert(sha256(reference)===REFERENCE);
  let previous=null,completed=0;
  for(const round of [1,2]){
    try{
      const folder=directory(path.join(evidence,'round-'+round),evidence),sidecar=directory(path.join(folder,'system-health'),folder);
      const metadata=JSON.parse(decoder.decode(read(path.join(sidecar,'metadata.json'),256*1024)));assert(metadata.round===round&&/^a01-[A-Za-z0-9_-]{1,100}$/.test(metadata.reportName));
      const report=directory(path.join(folder,metadata.reportName),folder);
      const result=processCollected({metadata,raw:read(path.join(sidecar,'hal.log'),2*1024*1024),clockRaw:read(path.join(sidecar,'guest-clock.txt'),256),eventsRaw:read(path.join(report,'events.jsonl'),256*1024),capture:read(path.join(report,'capture.wav'),64*1024*1024),reference,referenceSha:REFERENCE,sessionId,baseSha,previous},deps,b=>decoder.decode(b));
      const data=Buffer.from(JSON.stringify(result));assert(data.length<=2*1024*1024);
      fs.writeFileSync(path.join(sidecar,'diagnosis.json'),data,{flag:'wx',mode:0o600});
      console.log('SYSTEM_HEALTH_ROUND',JSON.stringify(safeSummary(result)));previous=result;completed++;
    }catch{console.log('SYSTEM_HEALTH_ROUND_UNAVAILABLE',round);previous=null;}
  }
  return completed===2?0:1;
}
try{process.exitCode=main();}catch{console.log('SYSTEM_HEALTH_PROCESS_UNAVAILABLE');process.exitCode=1;}
