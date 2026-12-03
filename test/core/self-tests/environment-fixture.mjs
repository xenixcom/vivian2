// Synthetic environment: real probe implementation, fake external commands.
// All writes are restricted to a temporary directory; no real SDK/audio/device tools run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:net';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
const self=fileURLToPath(import.meta.url),[mode,...args]=process.argv.slice(2);
if(mode==='command'){
  const [tool,...a]=args,scenario=process.env.FIXTURE_SCENARIO;
  fs.appendFileSync('trace.jsonl',JSON.stringify([tool,...a])+'\n');
  const say=x=>console.log(x);
  if(tool==='node'&&a[0]==='--version')say('v24.0.0');
  else if(tool==='node'&&a[0]==='--experimental-strip-types'&&a[1]==='-e'){}
  else if(tool==='node'&&a[0]==='--input-type=module'){
    assert(a[2].includes('serverIdentity'));assert(process.env.PULSE_SERVER.startsWith('unix:'));
    if(scenario==='identity')process.exitCode=1;
    else say(JSON.stringify({hostBoot:'test',server:{pid:123}}));
  }
  else if(tool==='flock'&&a[0]==='--version')say('flock fixture');
  else if(tool==='pactl'&&a[0]==='get-default-source')say('source');
  else if(tool==='pactl'&&a[0]==='get-default-sink')say('sink');
  else if(tool==='pactl'&&a.join(' ')==='--format=json list sources')say(JSON.stringify([{name:scenario==='route'?'foreign':'source'}]));
  else if(tool==='pactl'&&a.join(' ')==='--format=json list sinks')say(JSON.stringify([{name:'sink'}]));
  else if(tool==='adb'&&a[0]==='version')say('Android Debug Bridge fixture');
  else if(tool==='emulator'&&a[0]==='-list-avds')say(scenario==='avd'?'Other':'Medium_Phone');
  else if(tool==='emulator'&&a[0]==='-accel-check')say('accel:\n'+(scenario==='accel'?'1':'0')+'\nfixture\naccel');
  else if(tool==='java'&&a[0]==='-version')say('java fixture');
  else throw Error('Unexpected or mutating command '+JSON.stringify([tool,...a]));
}else if(mode==='worker'){
  const [root,scenario]=args;
  Object.defineProperty(process,'platform',{value:'linux'});
  const {loadConfig}=await import(pathToFileURL(path.join(root,'core/config.ts')));
  const {environment}=await import(pathToFileURL(path.join(root,'core/self-tests/environment.ts')));
  const cfg=loadConfig(),results=[];
  const check=async(name,fn)=>{try{await fn();results.push({name,status:'PASS'});}catch(e){results.push({name,status:'FAIL',detail:String(e)});}};
  await environment(check,root,{platform:scenario==='unsupported'?'ios':'android',avd:cfg.avd,ios:cfg.ios,gradle:cfg.tools.gradle,fast:false,verbose:false,androidVolume:cfg.audio.volume.android});
  console.log(JSON.stringify(results));
}else{
  const root=process.cwd(),temp=fs.mkdtempSync(path.join(os.tmpdir(),'vivian-env-fixture-'));
  const server=createServer(),socket=path.join(temp,'pulse.sock');
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});
    const bin=path.join(temp,'bin'),sdk=path.join(temp,'sdk'),java=path.join(temp,'jdk');
    fs.mkdirSync(bin);fs.mkdirSync(path.join(sdk,'platforms/android-35'),{recursive:true});fs.writeFileSync(path.join(sdk,'platforms/android-35/android.jar'),'fixture');
    fs.mkdirSync(path.join(java,'bin'),{recursive:true});
    const q=x=>"'"+x.replaceAll("'","'\"'\"'")+"'";
    for(const tool of ['node','flock','pactl','paplay','adb','emulator','gradle','java']){
      const file=tool==='java'?path.join(java,'bin/java'):path.join(bin,tool);
      fs.writeFileSync(file,'#!/bin/sh\nexec '+q(process.execPath)+' '+q(self)+' command '+q(tool)+' "$@"\n',{mode:0o755});
    }
    const env={...process.env,PATH:bin,ANDROID_HOME:sdk,ANDROID_SDK_ROOT:sdk,JAVA_HOME:java,PULSE_SERVER:'unix:'+socket,MINITOOLS_AVD:'',MINITOOLS_IOS:'',MINITOOLS_GRADLE:''};
    for(const key of ['NODE_OPTIONS','MINITOOLS_LOCK_PARENT'])delete env[key];
    for(const [scenario,expected] of [
      ['normal',[]],['unsupported',['Supported host and target']],
      ['identity',['Linux PulseAudio tools, local server and routes (read-only)']],
      ['route',['Linux PulseAudio tools, local server and routes (read-only)']],
      ['missing-socket',['Linux PulseAudio tools, local server and routes (read-only)']],
      ['non-unity',['Linux audio configuration and session lock']],
      ['avd',['Android SDK, Gradle and configured AVD']],
      ['sdk',['Android SDK, Gradle and configured AVD']],
      ['accel',['Android SDK, Gradle and configured AVD']]
    ]){
      const config={tools:{node:path.join(bin,'node'),adb:path.join(bin,'adb'),emulator:path.join(bin,'emulator'),gradle:path.join(bin,'gradle')},...(scenario==='non-unity'?{audio:{volume:{playback:.5}}}:{})};
      fs.writeFileSync(path.join(temp,'test.config.json'),JSON.stringify(config));
      fs.rmSync(path.join(temp,'trace.jsonl'),{force:true});
      const jar=path.join(sdk,'platforms/android-35/android.jar');
      if(scenario==='sdk')fs.rmSync(jar);else fs.writeFileSync(jar,'fixture');
      const r=spawnSync(process.execPath,[...process.execArgv,self,'worker',root,scenario],{cwd:temp,encoding:'utf8',timeout:10000,env:{...env,FIXTURE_SCENARIO:scenario,...(scenario==='missing-socket'?{PULSE_SERVER:'unix:'+path.join(temp,'missing.sock')}:{})}});
      assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
      const results=JSON.parse(r.stdout),fail=results.filter(x=>x.status==='FAIL').map(x=>x.name);
      assert.deepEqual(fail,expected,scenario+' '+JSON.stringify(results));
      assert.equal(results.length,scenario==='unsupported'?1:6);
      const trace=path.join(temp,'trace.jsonl');
      if(scenario==='unsupported')assert(!fs.existsSync(trace));
      else if(scenario==='missing-socket')assert(!fs.readFileSync(trace,'utf8').includes('"pactl"'));
    }
    console.log('ENVIRONMENT_FIXTURE_PASS');
  }finally{if(server.listening)await new Promise(resolve=>server.close(resolve));fs.rmSync(temp,{recursive:true,force:true});}
}
