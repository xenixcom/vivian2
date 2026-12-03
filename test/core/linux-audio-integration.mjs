import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {randomBytes} from 'node:crypto';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLinuxAudioResources} from './linux-audio-resources.mjs';
import {createLinuxAudio} from './linux-host-audio.mjs';
const exec=promisify(execFile);
const run=async ([cmd,...args])=>(await exec(cmd,args,{timeout:15000,maxBuffer:4*1024*1024})).stdout;
const routes=async()=>[await run(['pactl','get-default-source']),await run(['pactl','get-default-sink'])];
const original=await routes();
const diagnostics=async label=>{
 console.log('AUDIO_INVENTORY',label,JSON.stringify({routes:await routes()}));
 for(const kind of ['modules','sinks','sources']){
  const raw=await run(['pactl','--format=json','list',kind]);
  console.log('AUDIO_JSON',label,kind,raw.trim());
 }
};
await diagnostics('before');
const tracedRun=async argv=>{
 const result=await run(argv);
 if(argv[1]==='load-module'||argv[1]==='unload-module'){
  console.log('RESOURCE_COMMAND',JSON.stringify(argv),JSON.stringify(result));
  await diagnostics('after-'+argv[1]);
 }
 return result;
};
const manager=createLinuxAudioResources(tracedRun,randomBytes(16).toString('hex'));
const dir=await mkdtemp(join(tmpdir(),'vivian-linux-audio-'));
let adapter,rec,recEnded,primary,cleanup=[];
const delay=ms=>new Promise(r=>setTimeout(r,ms));
try{
 const c=await manager.create();
 console.log('RESOURCE_CREATED',JSON.stringify(c));
 adapter=createLinuxAudio(run,c);
 const before=await adapter.probe();
 console.log('SNAPSHOT',JSON.stringify(before));
 await adapter.apply({inputRaw:32768,outputRaw:49152});
 await adapter.restore();
 assert.deepEqual(await adapter.probe(),before);
 console.log('TRANSACTION_RESTORE_PASS');
 await adapter.apply();
 await manager.retain();
 const rate=44100,frames=rate*2;
 const wav=Buffer.alloc(44+frames*4);
 wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(2,22);wav.writeUInt32LE(rate,24);wav.writeUInt32LE(rate*4,28);wav.writeUInt16LE(4,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(frames*4,40);
 for(let i=0;i<frames;i++)for(const [ch,hz] of [[0,733],[1,1237]])wav.writeInt16LE(Math.round(10000*Math.sin(2*Math.PI*hz*i/rate)),44+i*4+ch*2);
 const file=join(dir,'tone.wav');await writeFile(file,wav);
 const outcomes=[];
 for(let trial=1;trial<=3;trial++){
 const chunks=[];let err='',bytes=0;
 const started=performance.now();
 rec=spawn('parec',['--device='+c.input,'--raw','--format=s16le','--rate=44100','--channels=2'],{stdio:['ignore','pipe','pipe']});
 const ended=recEnded=new Promise(resolve=>{rec.once('error',e=>resolve({error:String(e)}));rec.once('close',(code,signal)=>resolve({code,signal}));});
 rec.stdout.on('data',x=>{chunks.push(x);bytes+=x.length;});rec.stderr.on('data',x=>err+=x);
 const deadline=performance.now()+8000;
 while(bytes<17640&&performance.now()<deadline&&rec.exitCode===null)await delay(25);
 assert(bytes>=17640,'recording readiness deadline: no 100ms of PCM');
 const readyMs=performance.now()-started,preBytes=bytes;
 console.log('CAPTURE_READY',JSON.stringify({trial,readyMs,preBytes,pid:rec.pid}));
 console.log('SOURCE_OUTPUTS', (await run(['pactl','--format=json','list','source-outputs'])).trim());
 const playStart=performance.now();
 await run(adapter.playbackCommand(file));
 const playMs=performance.now()-playStart,afterPlayBytes=bytes;
 await delay(2500);
 console.log('CAPTURE_TIMING',JSON.stringify({trial,readyMs,playMs,preBytes,afterPlayBytes,finalBytes:bytes,totalMs:performance.now()-started}));
 rec.kill('SIGTERM');const result=await ended;rec=undefined;recEnded=undefined;
 assert(!result.error,result.error);
 assert(result.signal==='SIGTERM'||result.code===0,err);
 const pcm=Buffer.concat(chunks);const count=Math.floor(pcm.length/4);assert(count>=rate,'insufficient capture');
 const windows=[],details=[];
 for(let start=0;start+4410<=count;start+=4410){
  const row=[];
  for(let ch=0;ch<2;ch++){
   const amps=[733,1237].map(hz=>{let a=0,b=0;for(let i=0;i<4410;i++){const x=pcm.readInt16LE((start+i)*4+ch*2);const t=2*Math.PI*hz*i/rate;a+=x*Math.cos(t);b+=x*Math.sin(t);}return 2*Math.hypot(a,b)/4410;});
   row.push(amps);
  }
  const match=row[0][0]>5000&&row[1][1]>5000&&row[0][0]>10*row[0][1]&&row[1][1]>10*row[1][0];
  if(match)windows.push(row);
  details.push({start,amps:row.map(ch=>ch.map(x=>Math.round(x*100)/100)),match});
 }
 const outcome={trial,frames:count,matchingWindows:windows.length,pass:windows.length>=10};
 outcomes.push(outcome);
 console.log('STEREO_WINDOWS',JSON.stringify({trial,details}));
 console.log('HOST_STEREO_RESULT',JSON.stringify(outcome));
 }
 console.log('REPEAT_SUMMARY',JSON.stringify(outcomes));
 assert(outcomes.every(x=>x.pass),'insufficient stereo tone windows in one or more trials');
 await adapter.restore();
 assert.deepEqual(await adapter.probe(),before);
 console.log('FINAL_RESTORE_PASS');
}catch(e){primary=e;console.error(e);try{await diagnostics('failure');}catch(d){console.error('DIAGNOSTIC_FAIL',d);}}
finally{
 if(rec){rec.kill('SIGTERM');if(recEnded)await recEnded;}
 if(adapter)try{await adapter.restore();}catch(e){cleanup.push(String(e));}
 try{await manager.dispose({emulatorStopped:true});}catch(e){cleanup.push(String(e));}
 try{assert.deepEqual(await routes(),original);}catch(e){cleanup.push(String(e));}
 await rm(dir,{recursive:true,force:true});
}
if(primary||cleanup.length){console.error('L02C_FAIL',primary,cleanup);process.exitCode=1;}else console.log('L02C_PASS');
