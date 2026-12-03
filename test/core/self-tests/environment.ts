import assert from 'node:assert/strict';
import { accessSync, constants, existsSync, mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { delimiter, join, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { config, tool } from '../config.ts';
import type { Options } from '../session.ts';
import type { Check } from './core.ts';
function executable(name:string){const paths=name.includes('/')?[name]:(process.env.PATH||'').split(delimiter).map(p=>join(p||'.',name));return paths.find(p=>{try{accessSync(p,constants.X_OK);return statSync(p).isFile();}catch{return false;}});}
function command(name:string,args:string[],seconds=config.timeouts.selfTestProbe,env=process.env){const r=spawnSync(name,args,{encoding:'utf8',timeout:seconds*1000,env});assert.equal(r.status,0,`${name}: ${r.error??''} ${r.stderr}`);return r.stdout;}
export async function environment(check:Check,root:string,o:Options){
  const linux=process.platform==='linux',darwin=process.platform==='darwin';
  await check('Supported host and target',()=>{
    assert(linux||darwin,'Requires macOS or Linux');
    assert(['android','ios','both'].includes(o.platform),'Invalid target');
    assert(!linux||o.platform==='android','Linux supports only Android sessions');
  });
  if((!linux&&!darwin)||(linux&&o.platform!=='android'))return;
  await check('Node and fft.js dependency',()=>{assert(executable(tool('node')),'Configured Node not found');command(tool('node'),['--version']);command(tool('node'),['--experimental-strip-types','-e','process.exit(0)']);createRequire(join(root,'package.json')).resolve('fft.js');});
  await check('Fixture files and report directory write access',()=>{for(const p of ['core/assets/tone.wav','core/audio.ts','core/test-app',...(darwin?['core/audio-diagnostics.swift']:[])])assert(existsSync(join(root,p)),`Missing ${p}`);const parent=existsSync(join(root,'reports'))?join(root,'reports'):root;const d=mkdtempSync(join(parent,'.self-env-'));rmSync(d,{recursive:true});});
  if(linux){
    await check('Linux audio configuration and session lock',()=>{
      assert([config.audio.volume.hostInput,config.audio.volume.hostOutput,config.audio.volume.playback].every(v=>v===1),'Linux requires unity host and playback volumes');
      assert(executable('flock'),'flock missing');command('flock',['--version']);
    });
    await check('Linux PulseAudio tools, local server and routes (read-only)',()=>{
      assert(executable('pactl'),'pactl missing');assert(executable('paplay'),'paplay missing');
      // Require a pre-existing local socket. Do not let a probe start an audio daemon.
      const socket=(process.env.PULSE_SERVER||join(process.env.XDG_RUNTIME_DIR||'/run/user/'+process.getuid?.(),'pulse/native')).replace(/^unix:/,'');
      assert(isAbsolute(socket),'Local PulseAudio socket required');
      const stat=statSync(socket);assert(stat.isSocket()&&stat.uid===process.getuid?.(),'Existing user-owned PulseAudio socket required');
      const local={...process.env,PULSE_SERVER:'unix:'+socket,LC_ALL:'C'};
      const identity=JSON.parse(command(tool('node'),['--input-type=module','-e',
        'import {serverIdentity} from '+JSON.stringify(new URL('../experimental/linux-live-audio-identity.mjs',import.meta.url).href)+';console.log(JSON.stringify(serverIdentity()));'
      ],config.timeouts.selfTestProbe,local));
      assert(identity.server?.pid>0&&identity.hostBoot,'Unverified local PulseAudio identity');
      for(const kind of ['source','sink']){
        const name=command('pactl',['get-default-'+kind],config.timeouts.selfTestProbe,local).trim();
        const devices=JSON.parse(command('pactl',['--format=json','list',kind+'s'],config.timeouts.selfTestProbe,local));
        assert(name&&Array.isArray(devices)&&devices.some(d=>d.name===name),'Missing default '+kind);
      }
      return 'Local server identity and default routes verified; no audio writes';
    });
  }else{
  await check('Host audio devices and route query (read-only)',()=>{const p=tool('SwitchAudioSource');assert(executable(p),'SwitchAudioSource missing');assert(executable(tool('afplay')),'afplay missing');for(const [kind,device] of [['input',config.audio.inputDevice],['output',config.audio.outputDevice]]){const available=command(p,['-a','-t',kind]).split(/\r?\n/).map(s=>s.trim());assert(available.includes(device),`${kind} device unavailable: ${device}`);assert(command(p,['-c','-t',kind]).trim(),`No current ${kind} device`);}});
  await check('Host audio diagnostics tool (read-only)',()=>{assert(executable(tool('xcrun')),'xcrun missing');const out=command(tool('xcrun'),['swift','core/audio-diagnostics.swift'],config.timeouts.commands['diagnostics.hostAudio'].ios);assert(out.includes('[HOST_AUDIO] input')&&out.includes('[HOST_AUDIO] output'),'No diagnostic data');return out.trim();});
  }
  if(o.platform!=='ios')await check('Android SDK, Gradle and configured AVD',()=>{assert(executable(tool('adb')),'adb missing');command(tool('adb'),['version']);const sdk=process.env.ANDROID_HOME||process.env.ANDROID_SDK_ROOT||join(process.env.HOME||'',linux?'Android/Sdk':'Library/Android/sdk');const emulator=config.tools.emulator==='auto'?(executable(join(sdk,'emulator/emulator'))||executable('emulator')):executable(tool('emulator'));assert(emulator,'emulator missing');assert(command(emulator,['-list-avds']).split(/\r?\n/).includes(o.avd),`AVD not found: ${o.avd}`);const gradle=executable(o.gradle)||['../android/gradlew'].map(executable).find(Boolean);assert(gradle,'Gradle missing');assert(existsSync(join(root,'core/test-app/android')),'Android fixture missing');
    if(linux){
      const source=readFileSync(join(root,'core/test-app/android/app/build.gradle'),'utf8');
      const compileSdk=source.match(/\bcompileSdk\s+(\d+)\b/)?.[1];
      assert(compileSdk,'Cannot identify fixture compileSdk');
      assert(existsSync(join(sdk,'platforms','android-'+compileSdk,'android.jar')),'Fixture Android SDK missing: '+compileSdk);
      const java=process.env.JAVA_HOME?join(process.env.JAVA_HOME,'bin/java'):'java';
      assert(executable(java),'Java missing');command(java,['-version']);
      const accel=command(emulator,['-accel-check']);
      assert(/^accel:\r?\n0(?:\r?\n|$)/m.test(accel),'Android emulator acceleration unavailable: '+accel.trim());
    }
  });
  if(o.platform!=='android')await check('Xcode and configured iOS Simulator',()=>{assert(executable(tool('xcodebuild')),'xcodebuild missing');command(tool('xcodebuild'),['-version']);const data=JSON.parse(command(tool('xcrun'),['simctl','list','devices','available','-j']));const devices=Object.values(data.devices).flat() as {name:string;isAvailable?:boolean}[];assert(devices.some(d=>d.name===o.ios&&d.isAvailable!==false),`Simulator not found: ${o.ios}`);assert(existsSync(join(root,'core/test-app/ios')),'iOS fixture missing');});
}
