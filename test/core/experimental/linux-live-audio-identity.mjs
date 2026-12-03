// L06-A2: read-only local PulseAudio identity probe; no adoption or mutation.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
const run=(...args)=>execFileSync('pactl',args,{encoding:'utf8',timeout:10000,maxBuffer:4*1024*1024,env:{...process.env,LC_ALL:'C'}}).trim();
export function serverIdentity(){
 const info=run('info');
 const server=info.match(/^Server String: (.+)$/m)?.[1];
 assert(server,'missing server string');
 const socket=server.replace(/^unix:/,'');assert(socket.startsWith('/'),'local socket required');
 const before=fs.statSync(socket);assert(before.isSocket()&&before.uid===process.getuid(),'unexpected socket');
 // /proc/net/unix identifies the listening socket; filesystem inode is distinct.
 const rows=fs.readFileSync('/proc/net/unix','utf8').split('\n').map(l=>l.trim().split(/\s+/)).filter(x=>x[7]===socket&&x[3]==='00010000'&&x[4]==='0001'&&x[5]==='01');
 assert.equal(rows.length,1,'ambiguous listener');
 const target='socket:['+rows[0][6]+']';
 const owners=[];
 for(const p of fs.readdirSync('/proc').filter(x=>/^\d+$/.test(x))){
  try{
   if(fs.statSync('/proc/'+p).uid!==process.getuid())continue;
   if(fs.readFileSync('/proc/'+p+'/comm','utf8').trim()!=='pulseaudio')continue;
   const dir='/proc/'+p+'/fd';
   if(fs.readdirSync(dir).some(f=>{try{return fs.readlinkSync(dir+'/'+f)===target;}catch{return false;}}))owners.push(Number(p));
  }catch(e){if(!['ENOENT','EACCES','EPERM','ESRCH'].includes(e.code))throw e;}
 }
 assert.equal(owners.length,1,'cannot verify unique PulseAudio listener process');
 const pid=owners[0],stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');
 const startTicks=Number(stat.slice(stat.lastIndexOf(')')+2).split(/\s+/)[19]);
 const after=fs.statSync(socket);assert.equal(before.dev,after.dev);assert.equal(before.ino,after.ino);
 for(const x of [pid,startTicks,after.dev,after.ino])assert(Number.isSafeInteger(x)&&x>0);
 return {hostBoot:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),server:{pid,startTicks,socketDev:after.dev,socketIno:after.ino}};
}
export function observe(token){
 assert(/^[a-f0-9]{32}$/.test(token));
 const first=serverIdentity();
 const list=k=>JSON.parse(run('--format=json','list',k));
 const modules=list('modules'),sinks=list('sinks'),sources=list('sources');
 const short=run('list','short','modules').split('\n').filter(Boolean).map(l=>l.split('\t'));
 const one=(a,fn)=>{const b=a.filter(fn);assert.equal(b.length,1,'missing or ambiguous resource');return b[0];};
 const resources=['in','out'].map(k=>{
  const name='vivian_'+token+'_'+k,args='sink_name='+name+' format=s16le rate=44100 channels=2';
  const m=one(short,x=>x[1]==='module-null-sink'&&x[2]===args),id=Number(m[0]);
  const jm=one(modules,x=>x.name==='module-null-sink'&&x.argument===args);
  // pactl JSON module entries may omit index; short inventory supplies numeric identity.
  // Preserve independent sink/source owner_module checks below.
  console.log('MODULE_SCHEMA',JSON.stringify({keys:Object.keys(jm).sort(),indexPresent:Object.hasOwn(jm,'index'),indexType:typeof jm.index}));
  assert.equal(short.filter(x=>Number(x[0])===id).length,1,'duplicate short module index');
  if(Object.hasOwn(jm,'index'))assert.equal(jm.index,id,'JSON module index mismatch');
  const s=one(sinks,x=>x.name===name),r=one(sources,x=>x.name===name+'.monitor');
  assert.equal(s.owner_module,id);assert.equal(r.owner_module,id);assert.equal(s.monitor_source,r.name);assert.equal(r.monitor_source,s.name);
  for(const n of [id,s.index,r.index])assert(Number.isSafeInteger(n)&&n>=0);
  return {name,id,sinkIndex:s.index,sourceIndex:r.index};
 });
 assert.deepEqual(serverIdentity(),first,'server changed during observation');
 return {...first,resources};
}
