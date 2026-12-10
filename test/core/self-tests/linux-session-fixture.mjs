// Offline Linux lifecycle fixture. No real adb, pactl, emulator or host identity probe.
// The production session, commands, audio manager and owner validation are copied unchanged.
// Only external command responses and the /proc/socket identity observation boundary are simulated.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { Worker, workerData } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const self=fileURLToPath(import.meta.url);
const [mode,...args]=process.argv.slice(2);
const read=()=>JSON.parse(fs.readFileSync('state.json','utf8'));
// The detached mock emulator can publish state while mock adb reads it.
const save=s=>{
  const tmp='state.json.'+process.pid+'.'+randomUUID()+'.tmp';
  try{fs.writeFileSync(tmp,JSON.stringify(s),{flag:'wx',mode:0o600});fs.renameSync(tmp,'state.json');}
  finally{fs.rmSync(tmp,{force:true});}
};
const trace=()=>fs.existsSync('trace.jsonl')?fs.readFileSync('trace.jsonl','utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
const registry=()=>fs.existsSync('.minitools-devices.json')?JSON.parse(fs.readFileSync('.minitools-devices.json','utf8')):[];
const boot='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const differentBoot='bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
const originalRoutes=['fixture-source','fixture-sink'];
const initialControls={mute:true,volume:{'front-left':{value:30000},'front-right':{value:40000}},channel_map:'front-left,front-right'};
const writes=t=>t.filter(x=>x[0]==='pactl'&&/^(load-module|unload-module|set-)/.test(x[1]));
const launches=t=>t.filter(x=>x[0]==='emulator'&&x.includes('-avd'));
const shutdowns=t=>t.filter(x=>x[0]==='adb'&&x.includes('reboot'));
const installs=t=>t.filter(x=>x[0]==='adb'&&x.includes('install'));
const builds=t=>t.filter(x=>x[0]==='gradle');
const clean=()=>{const s=read();assert.equal(s.live,false);assert.deepEqual(s.routes,originalRoutes);assert.equal(s.modules.length,0);assert.equal(s.sinks.length,0);assert.equal(s.sources.length,0);assert.equal(registry().length,0);};
const controlsRestored=s=>{for(const d of [...s.sinks,...s.sources]){assert.equal(d.mute,true);assert.deepEqual(d.volume,initialControls.volume);}};
const cases=['normal','fast-reuse-clear','foreign','stale-boot','partial-write','install-failure','signal','shutdown-timeout','server-replaced','resource-replaced'];

function command(tool,a){
  const s=read(),say=console.log;
  fs.appendFileSync('trace.jsonl',JSON.stringify([tool,...a])+'\n');
  if(tool==='pactl'){
    if(a[0]==='get-default-source'){say(s.routes[0]);return;}
    if(a[0]==='get-default-sink'){say(s.routes[1]);return;}
    if(a[0]==='--format=json'&&a[1]==='list'&&['modules','sinks','sources'].includes(a[2])){say(JSON.stringify(s[a[2]]));return;}
    if(a.join(' ')==='list short modules'){say(s.modules.map(m=>[m.index,m.name,m.argument,'0'].join('\t')).join('\n'));return;}
    if(a[0]==='load-module'){
      assert.equal(s.live,false,'must provision before boot');assert.equal(a[1],'module-null-sink');
      const name=a[2].split('=')[1],id=s.nextId++;
      assert.match(name,/^vivian_[a-f0-9]{32}_(in|out)$/);
      s.modules.push({index:id,name:a[1],argument:a.slice(2).join(' ')});
      s.sinks.push({name,index:100+id,owner_module:id,monitor_source:name+'.monitor',...structuredClone(initialControls)});
      s.sources.push({name:name+'.monitor',index:200+id,owner_module:id,monitor_source:name,...structuredClone(initialControls)});
      save(s);say(id);return;
    }
    if(a[0]==='unload-module'){
      assert.equal(s.live,false,'must confirm shutdown before unload');
      const id=Number(a[1]);assert(s.modules.some(m=>m.index===id));
      for(const d of [...s.sinks,...s.sources].filter(d=>d.owner_module===id)){
        assert.equal(d.mute,true,'restore mute before unload');assert.deepEqual(d.volume,initialControls.volume,'restore volume before unload');
      }
      s.modules=s.modules.filter(m=>m.index!==id);
      s.sinks=s.sinks.filter(d=>d.owner_module!==id);s.sources=s.sources.filter(d=>d.owner_module!==id);save(s);return;
    }
    if(/^set-(source|sink)-(volume|mute)$/.test(a[0])){
      const d=s[a[0].includes('source')?'sources':'sinks'].find(x=>x.index===Number(a[1]));assert(d,'unknown device');
      if(a[0].endsWith('volume')){d.volume['front-left'].value=Number(a[2]);d.volume['front-right'].value=Number(a[3]);}
      else d.mute=a[2]==='1';
      if(s.scenario==='partial-write'&&!s.failedWrite){s.failedWrite=true;save(s);throw Error('injected partial write');}
      save(s);return;
    }
  }
  if(tool==='emulator'){
    if(a.includes('-list-avds')){say('Medium_Phone');return;}
    assert(a.includes('-avd')&&a.includes('-allow-host-audio'));assert.equal(s.live,false);
    assert.equal(s.modules.length,2);assert.equal(process.env.QEMU_AUDIO_DRV,'pa');
    const source=s.sources.find(x=>x.name.endsWith('_in.monitor')),sink=s.sinks.find(x=>x.name.endsWith('_out'));
    assert.equal(process.env.QEMU_PA_SOURCE,source.name);assert.equal(process.env.PULSE_SOURCE,source.name);
    assert.equal(process.env.QEMU_PA_SINK,sink.name);assert.equal(process.env.PULSE_SINK,sink.name);
    s.live=true;save(s);return; // model guest state, not a real retained emulator process
  }
  if(tool==='adb'){
    if(a.length===1&&a[0]==='devices'){say('List of devices attached\n'+(s.live?s.id+'\tdevice':''));return;}
    assert.equal(a[0],'-s');assert.equal(a[1],s.id);assert(s.live,'guest not live');
    const op=a.slice(2).join(' ');
    if(op==='emu avd name'){say('Medium_Phone\nOK');return;}
    if(op==='shell cat /proc/sys/kernel/random/boot_id'){say(s.boot);return;}
    if(op==='shell getprop sys.boot_completed'){say('1');return;}
    if(op==='wait-for-device'||op==='emu avd hostmicon'||op==='shell dumpsys audio'){return;}
    if(op==='shell cmd media_session volume --stream 3 --get'){say('volume is 9 in range [0..15]');return;}
    if(op==='shell reboot -p'){if(s.scenario!=='shutdown-timeout'){s.live=false;save(s);}return;}
    if(op==='install -r core/test-app/android/app/build/outputs/apk/debug/app-debug.apk'){
      if(s.scenario==='install-failure')throw Error('injected install failure');say('Success');return;
    }
    if(['shell pm clear io.labx.minitools.probe','shell pm grant io.labx.minitools.probe android.permission.RECORD_AUDIO','shell am force-stop io.labx.minitools.probe'].includes(op))return;
  }
  if(tool==='gradle'){assert.deepEqual(a,['-p','core/test-app/android',':app:assembleDebug','--console=plain']);return;}
  if(tool==='paplay'){
    const input=s.sinks.find(x=>x.name.endsWith('_in'));
    assert.deepEqual(a,['--device='+input.name,'--volume=65536','core/assets/tone.wav']);
    const active=[s.sources.find(x=>x.name===input.monitor_source),s.sinks.find(x=>x.name.endsWith('_out'))];
    for(const d of active){assert.equal(d.mute,false);assert.deepEqual(Object.values(d.volume).map(x=>x.value),[65536,65536]);}
    return;
  }
  throw Error('unexpected fixture command: '+JSON.stringify([tool,...a]));
}

async function worker(kind,fastArg){
  assert.equal(process.platform,'linux');
  const {loadConfig}=await import(pathToFileURL(path.resolve('core/config.ts')));
  const cfg=loadConfig(),s=await import(pathToFileURL(path.resolve('core/session.ts')));
  s.configure({platform:'android',fast:fastArg==='true',verbose:false,avd:cfg.avd,ios:cfg.ios,gradle:cfg.tools.gradle,androidVolume:cfg.audio.volume.android});
  if(kind==='clear'){const status=await s.manage(['devices','clear','all']);fs.writeFileSync('outcome.json',JSON.stringify({status}));return;}
  let prepared=false,status=0,message='',phase='prepare',failedPhase='',failureLog='';
  assert(s.openSession());
  try{
    await s.prepareSession();prepared=true;
    if(kind!=='fast-reuse-clear'){
      s.markTestsStarted();
      phase='playback';await s.run('audio.play');
    }
    if(kind==='signal'){phase='signal';s.onSignal(130);s.checkSignal();}
    phase='post-playback';
    if(kind==='server-replaced'||kind==='resource-replaced'){
      const state=read();
      if(kind==='server-replaced')state.server.startTicks++;
      else state.sinks[0].index+=999;
      save(state);
    }
  }catch(e){
    status=e instanceof s.Exit?e.code:1;message=String(e);failedPhase=phase;
    // Capture the original simulated failure before cleanup appends its own log.
    try{failureLog=fs.readFileSync('reports/android/run.log','utf8').slice(-8192);}catch{failureLog='[failure log unavailable]';}
  }
  finally{status=await s.cleanup(status);s.closeSessionLog();s.unrefEmulator();}
  const log=fs.readFileSync('reports/android/run.log','utf8');
  fs.writeFileSync('outcome.json',JSON.stringify({prepared,status,message,failedPhase,failureLog,log}));
}

// These logs are generated only by the isolated simulated commands above.
function failureDiagnostic(outcome){
  return '[FIXTURE_FAILURE] '+JSON.stringify({prepared:outcome.prepared,status:outcome.status,phase:outcome.failedPhase||'unknown',message:String(outcome.message||'').slice(0,1024)})+
    '\n[FIXTURE_FAILURE_LOG_TAIL]\n'+String(outcome.failureLog||'').slice(-8192)+
    '\n[FIXTURE_LOG_TAIL]\n'+String(outcome.log||'').slice(-8192);
}
async function scenario(name){
  assert(cases.includes(name));assert.equal(process.platform,'linux');
  const root=process.cwd(),temp=fs.mkdtempSync(path.join(os.tmpdir(),'vivian-linux-session-'));
  process.chdir(temp);
  try{
    // Reserve an ephemeral test port, then close it; no emulator console is created.
    const socket=createServer();await new Promise((resolve,reject)=>{socket.once('error',reject);socket.listen(0,'127.0.0.1',resolve);});
    const id='emulator-'+socket.address().port;await new Promise(resolve=>socket.close(resolve));
    save({scenario:name,live:name==='foreign',id,boot,routes:originalRoutes,server:{pid:123,startTicks:45,socketDev:6,socketIno:7},modules:[],sinks:[],sources:[],nextId:1});
    fs.mkdirSync('core/experimental',{recursive:true});
    for(const file of ['config.ts','commands.ts','session.ts','session-lock.ts','host-audio.ts','linux-host-audio.mjs','linux-audio-resources.mjs','experimental/linux-owner-record.mjs']){
      fs.copyFileSync(path.join(root,'core',file),path.join('core',file));
    }
    // Identity boundary only: production validation and resource attachment still run.
    fs.writeFileSync('core/experimental/linux-live-audio-identity.mjs',
      "import fs from 'node:fs';\nconst read=()=>JSON.parse(fs.readFileSync('state.json','utf8'));\n"+
      "export function serverIdentity(){return {hostBoot:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',server:read().server};}\n"+
      "export function observe(token){const s=read();return {...serverIdentity(),resources:['in','out'].map(k=>{const name='vivian_'+token+'_'+k;const sink=s.sinks.find(x=>x.name===name),source=s.sources.find(x=>x.name===name+'.monitor');return {name,id:sink.owner_module,sinkIndex:sink.index,sourceIndex:source.index};})};}\n");
    fs.mkdirSync('core/assets',{recursive:true});fs.writeFileSync('core/assets/tone.wav','fixture');
    fs.mkdirSync('bin');const bin=path.resolve('bin'),quote=x=>"'"+x.replaceAll("'","'\"'\"'")+"'";
    for(const tool of ['adb','emulator','gradle','pactl','paplay']){
      fs.writeFileSync(path.join(bin,tool),'#!/bin/sh\nexec '+quote(process.execPath)+' '+quote(self)+' command '+quote(tool)+' "$@"\n',{mode:0o755});
    }
    fs.writeFileSync('test.config.json',JSON.stringify({
      platform:'android',tools:{node:process.execPath,adb:path.join(bin,'adb'),emulator:path.join(bin,'emulator'),gradle:path.join(bin,'gradle')},
      polling:{androidDiscovery:{maxAttempts:60,intervalMs:20},androidHostMicSettleMs:1,androidShutdown:{maxAttempts:3,intervalMs:10},emulatorLogIntervalMs:10}
    }));
    const env={...process.env,PATH:bin};
    for(const key of Object.keys(env))if(/^(VIVIAN_|MINITOOLS_|QEMU_|PULSE_)/.test(key))delete env[key];
    const invoke=(kind,fast)=>{
      fs.rmSync('outcome.json',{force:true});
      const r=spawnSync(process.execPath,[...process.execArgv,self,'worker',kind,String(fast)],{env,encoding:'utf8',timeout:25000,maxBuffer:4*1024*1024});
      assert.ifError(r.error);assert.equal(r.status,0,r.stdout+'\n'+r.stderr);
      return JSON.parse(fs.readFileSync('outcome.json','utf8'));
    };
    const fast=['fast-reuse-clear','stale-boot','signal','server-replaced','resource-replaced'].includes(name);
    const first=invoke(name,fast);
    if(name==='foreign'){
      assert.equal(first.prepared,false);assert.equal(first.status,1);assert.match(first.log,/not owned by this toolkit/);
      assert.equal(read().live,true);assert.equal(writes(trace()).length,0);assert.equal(shutdowns(trace()).length,0);assert.equal(registry().length,0);
    }else if(name==='fast-reuse-clear'||name==='stale-boot'){
      assert.equal(first.prepared,true);assert.equal(first.status,0);assert.match(first.log,/\[FAST\] retained/);
      if(name==='fast-reuse-clear')assert.match(first.log,/\[TEST_RESULT\] platform=android status=NOT_TESTED exitCode=0/);
      const before=read(),saved=registry();assert.equal(saved.length,1);assert(saved[0].linux);assert.equal(before.live,true);controlsRestored(before);
      const n=trace().length;
      if(name==='stale-boot'){before.boot=differentBoot;save(before);}
      const second=invoke('reuse',true);
      if(name==='stale-boot'){
        assert.equal(second.prepared,false);assert.equal(second.status,1);assert.match(second.log,/not owned by this toolkit/);
        assert.deepEqual(read(),before);assert.deepEqual(registry(),saved);assert.equal(writes(trace().slice(n)).length,0);assert.equal(shutdowns(trace().slice(n)).length,0);
      }else{
        assert.equal(second.prepared,true);assert.equal(second.status,0);assert.match(second.log,/\[REUSE\] reused/);assert.match(second.log,/\[FAST\] retained/);
        assert.deepEqual(registry(),saved);assert.deepEqual(read(),before);controlsRestored(read());
        assert.equal(launches(trace()).length,1);assert.equal(builds(trace()).length,2);assert.equal(installs(trace()).length,2);
        assert.equal(writes(trace()).filter(x=>x[1]==='load-module').length,2);
        assert.equal(invoke('clear',false).status,0);clean();assert.equal(shutdowns(trace()).length,1);
      }
    }else if(name==='server-replaced'||name==='resource-replaced'){
      assert.equal(first.prepared,true);assert.equal(first.status,1);assert.match(first.log,/preserving unverified device\/resources/);
      assert.match(first.log,/\[CLEANUP\] platform=android status=FAIL/);
      assert.equal(read().live,true);assert.equal(read().modules.length,2);assert.equal(registry().length,1);
      assert.equal(shutdowns(trace()).length,0);assert.equal(writes(trace()).filter(x=>x[1]==='unload-module').length,0);
    }else if(name==='shutdown-timeout'){
      assert.equal(first.prepared,true);assert.equal(first.status,1);assert.match(first.log,/Shutdown not confirmed/);
      assert.match(first.log,/preserving Linux audio resources/);assert.equal(read().live,true);assert.equal(read().modules.length,2);assert.equal(registry().length,1);controlsRestored(read());
      assert.equal(writes(trace()).filter(x=>x[1]==='unload-module').length,0);
    }else{
      assert.equal(first.prepared,name!=='partial-write'&&name!=='install-failure');
      assert.equal(first.status,name==='normal'?0:name==='signal'?130:1);
      assert.match(first.log,/\[CLEANUP\] platform=android status=PASS/);clean();
      if(name==='partial-write'){assert.match(first.message,/partial write/);assert.equal(launches(trace()).length,0);}
      else{assert.equal(launches(trace()).length,1);assert.equal(shutdowns(trace()).length,1);}
      if(name==='install-failure'){
        assert.equal(installs(trace()).length,1);
        assert.equal(first.failedPhase,'prepare');
        const diagnostic=failureDiagnostic(first);
        assert.match(diagnostic,/\[FIXTURE_FAILURE\].*"phase":"prepare"/);
        assert.match(first.failureLog,/injected install failure/);
        assert.match(diagnostic,/injected install failure/);
        assert.match(diagnostic,/\[FIXTURE_FAILURE_LOG_TAIL\]/);
        assert.match(first.log,/\[CLEANUP\] platform=android status=PASS/);
        assert.match(diagnostic,/\[FIXTURE_LOG_TAIL\]/);
      }
    }
    assert(!trace().some(x=>x[0]==='pactl'&&/^set-default/.test(x[1])));
    console.log('PASS '+name);
  }catch(error){
    // Preserve the underlying failure before finally removes this scratch directory.
    // Do not print environment variables, real host logs, or fixture data archives.
    try{
      if(fs.existsSync('outcome.json'))console.error(failureDiagnostic(JSON.parse(fs.readFileSync('outcome.json','utf8'))));
      const emulatorLog='reports/android/emulator.log';
      if(fs.existsSync(emulatorLog))console.error('[FIXTURE_EMULATOR_LOG_TAIL]\n'+fs.readFileSync(emulatorLog,'utf8').slice(-2048));
    }catch{console.error('[FIXTURE_FAILURE] diagnostic unavailable');}
    throw error;
  }finally{process.chdir(root);fs.rmSync(temp,{recursive:true,force:true});}
}

// Exercise the same read/save functions with a genuine concurrent writer.
const publicationState=n=>({n,payload:String(n).padStart(3,'0').repeat(4096)});
function stateWriter(){
  const gate=new Int32Array(workerData);
  save(publicationState(1));Atomics.store(gate,0,1);Atomics.notify(gate,0);
  Atomics.wait(gate,0,1,5000);assert.equal(Atomics.load(gate,0),2,'reader did not acknowledge');
  for(let n=2;n<=128;n++)save(publicationState(n));
  Atomics.store(gate,0,3);Atomics.notify(gate,0);
}
async function statePublication(){
  const root=process.cwd(),temp=fs.mkdtempSync(path.join(os.tmpdir(),'vivian-state-publication-'));
  process.chdir(temp);let writer;
  try{
    save(publicationState(0));
    const gate=new Int32Array(new SharedArrayBuffer(4));
    writer=new Worker(new URL(import.meta.url),{argv:['state-writer'],workerData:gate.buffer});
    const finished=new Promise(resolve=>{writer.once('error',error=>resolve({error}));writer.once('exit',code=>resolve({code}));});
    Atomics.wait(gate,0,0,5000);
    assert.equal(Atomics.load(gate,0),1,'writer did not publish initial state');
    assert.deepEqual(read(),publicationState(1));
    Atomics.store(gate,0,2);Atomics.notify(gate,0);
    const deadline=Date.now()+5000;let reads=0,last=1;
    do{
      const actual=read();
      assert(Number.isInteger(actual.n)&&actual.n>=last&&actual.n<=128);
      assert.deepEqual(actual,publicationState(actual.n));
      last=actual.n;reads++;
      assert(Date.now()<deadline,'concurrent publication did not finish');
    }while(Atomics.load(gate,0)!==3);
    const result=await finished;assert.ifError(result.error);assert.equal(result.code,0);
    assert(reads>0);assert.deepEqual(read(),publicationState(128));
    assert.deepEqual(fs.readdirSync('.'),['state.json']);
    console.log('PASS atomic-state-publication');
  }finally{
    if(writer)await writer.terminate();
    process.chdir(root);fs.rmSync(temp,{recursive:true,force:true});
  }
}

if(mode==='state-writer')stateWriter();
else if(mode==='state-publication')await statePublication();
else if(mode==='command')command(args[0],args.slice(1));
else if(mode==='worker')await worker(args[0],args[1]);
else await scenario(mode);
