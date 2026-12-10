import { config, tool } from './config.ts';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname, delimiter, isAbsolute, join } from 'node:path';
import { constants } from 'node:os';
import { createConnection } from 'node:net';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolve, type Context } from './commands.ts';
import { lockDelegation } from './session-lock.ts';
import { HostAudioTransaction } from './host-audio.ts';
import { createLinuxAudio } from './linux-host-audio.mjs';
import { createLinuxAudioResources } from './linux-audio-resources.mjs';

export type Options = {platform:string;fast:boolean;verbose:boolean;avd:string;ios:string;gradle:string;androidVolume:number};
export let platform = 'both';
let options:Options;
let sessionPrepared=false;
let testsStarted=false;
export function markTestsStarted(){testsStarted=true;}
export function configure(o:Options){options=o;platform=o.platform;ctx.platform=platform;ctx.AVD=o.avd;}
const signalCode = (signal: NodeJS.Signals | null) => signal ? 128 + (constants.signals[signal] || 0) : 1;
export class Exit extends Error { code: number; constructor(code: number) { super(`exit=${code}`); this.code = code; } }
let active: ChildProcess | undefined;
let interrupted = 0;
let cleaning = false;
let install_pid: ChildProcess | undefined;
let emulator_pid: ChildProcess | undefined;
let logFd: number | undefined;
export const log = (s: string | Buffer) => logFd === undefined ? process.stdout.write(s) : fs.writeSync(logFd, s);
export const say = (s: string) => { if(/^\[(?:PASS\+WARNING|NOT_TESTED)\]/.test(s))testWarning=true;log(s + '\n'); if (logFd !== undefined) process.stdout.write(s + '\n'); };
export const pass = (s: string) => say(`[PASS] ${s}`);
export const fail = (s: string): never => { say(`[FAIL] ${s}`); throw new Exit(1); };
export function checkSignal() { if (interrupted && !cleaning) throw new Exit(interrupted); }
export function onSignal(code: number) { if (cleaning) return; interrupted = code; active?.kill('SIGTERM'); install_pid?.kill('SIGTERM'); }
export function registerSignals() {
  process.on('SIGINT', () => onSignal(130));
  process.on('SIGTERM', () => onSignal(143));
}
function executable(p: string) { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } }
function which(p: string): string | undefined { p=tool(p); if (p.includes('/')) return executable(p) ? p : undefined; return (process.env.PATH || '').split(delimiter).map(d => join(d || '.', p)).find(executable); }
const seconds = () => Math.floor(process.uptime());
const quote = (s: string) => s === '' ? "''" : s.replace(/[^a-zA-Z0-9_@%+=:,./-]/g, c => '\\' + c);
const trace = (argv: string[]) => { const line='+ '+argv.map(quote).join(' ')+' \n'; if(logFd!==undefined)log(line);if(options?.verbose)process.stdout.write(line); };
type Result = { code: number; out: Buffer; err?: Buffer };
function launch(argv: string[], timeout: number, capture = false, quiet = false, output?: number, tracked = true, binary = false, delegate = false) {
  argv=[tool(argv[0]),...argv.slice(1)];
  trace(argv);
  const record=logFd!==undefined;
  const delegation=delegate?lockDelegation():undefined;
  const child = spawn(argv[0], argv.slice(1), {stdio: ['ignore', output !== undefined ? output : (capture || record) ? 'pipe' : 'inherit', (record || quiet) ? 'pipe' : 'inherit',...(delegation?[delegation.fd]:[])],...(delegation?{env:delegation.env}:{})});
  if (tracked) active = child;
  const chunks: Buffer[] = [], errors:Buffer[]=[];
  child.stdout?.on('data', (b: Buffer) => {
    if(capture)chunks.push(b);
    const data=binary?Buffer.from(`[STDOUT BASE64] ${b.toString('base64')}\n`):b;
    if(record)log(data);
    if(options?.verbose || !record&&!capture){
      if(!process.stdout.write(data)){
        child.stdout!.pause();
        process.stdout.once('drain',()=>child.stdout!.resume());
      }
    }
  });
  child.stderr?.on('data',(b:Buffer)=>{if(capture)errors.push(b);if(record)log(b);if(options?.verbose||!record&&!quiet){if(!process.stderr.write(b)){child.stderr!.pause();process.stderr.once('drain',()=>child.stderr!.resume());}}});
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeout) timer = setTimeout(() => child.kill('SIGALRM'), timeout * 1000);
  const done = new Promise<Result>(resolve => {
    let errorCode = 0;
    child.on('error', e => { errorCode = (e as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 126; if(record||!quiet)log(`${e.message}\n`);if(record&&options?.verbose)process.stderr.write(`${e.message}\n`); });
    child.on('close', (code, signal) => { if (timer) clearTimeout(timer); if (active === child) active = undefined; resolve({code: errorCode || (code ?? signalCode(signal)), out: Buffer.concat(chunks),err:Buffer.concat(errors)}); });
  });
  return {child, done};
}
export async function limit(timeout: number, argv: string[], capture = false, quiet = false, output?: number, binary=false, delegate=false) { checkSignal(); const r = await launch(argv, timeout, capture, quiet, output,true,binary,delegate).done; checkSignal(); return r; }
export const text = (r: Result) => r.out.toString().replace(/\n+$/, '');
export function requireOK(r: Result) { if (r.code) throw new Exit(r.code); return r; }
async function cmd(timeout: number, argv: string[]) { const r = await limit(timeout, argv); if (r.code) { say(`[FAIL] exit=${r.code}: ${argv.join(' ')}`); throw new Exit(r.code); } }
const ctx: Context = {host:process.platform,platform, APP: process.env.VIVIAN_TEST_TARGET === '1' ? 'io.labx.vivian' : 'io.labx.minitools.probe', AVD: process.env.MINITOOLS_AVD || 'Medium_Phone', id: '', emulator: '', gradle: '', appdata: ''};
const route = (kind:string) => kind==='input'?config.audio.inputDevice:config.audio.outputDevice;
const action = (name: string) => resolve(name,ctx);
export async function run(name: string) { const a = action(name); await cmd(a.seconds, a.argv); }
export async function read_action(name: string, quiet = false) { const a = action(name); return limit(a.seconds, a.argv, true, quiet,undefined,['fixture.wav','fixture.pauseFirst','fixture.pauseSecond'].includes(name)); }
async function host_load() { const r = await limit(config.timeouts.hostLoad, ['ps','-A','-o','%cpu=,comm='], true); let s=0,n=0; for (const line of text(r).split('\n')) { const fields=line.trim().split(/\s+/); if (/CoreSimulator|launchd_sim|installd|SpringBoard|simulatord/.test(fields[1] || '')) {s+=Number(fields[0]);n++;} } return `simulatorHostCPU=${s.toFixed(0)}% processes=${n}`; }
async function ios_install_ready() { const start=seconds(); let good=0; while(seconds()-start<config.timeouts.iosAppServiceReady) { const t=seconds(); const r=await read_action('platform.appservice',true); log(`[READY] listapps exit=${r.code} latency=${seconds()-t}s ${await host_load()}\n`); good=r.code===0 && seconds()-t<=config.timeouts.iosAppServiceLatency ? good+1 : 0; if(good>=config.polling.iosAppService.consecutiveSuccesses)return; await sleep(config.polling.iosAppService.intervalMs); } fail('iOS app service never became consistently responsive (see run.log)'); }
async function ios_install() { const a=action('app.install'); const start=seconds(); const p=launch(a.argv,a.seconds,false,false,undefined,false); install_pid=p.child; let finished=false; p.done.then(()=>{finished=true;}); while(!finished) { await sleep(config.polling.iosInstall.intervalMs); checkSignal(); if(finished)break; if((seconds()-start)%config.polling.iosInstall.logIntervalSeconds===0)log(`[INSTALL] elapsed=${seconds()-start}s ${await host_load()}\n`); if(seconds()-start>a.seconds+config.timeouts.iosInstallGrace){p.child.kill();break;} } const r=await p.done; install_pid=undefined; if(r.code){say(`[FAIL] install exit=${r.code}`);throw new Exit(r.code);} }
let reusedDevice=false;
let original_in='',original_out='',owned=false,call_active=false;
let hostAudio:HostAudioTransaction|undefined;
let linuxAudio:ReturnType<typeof createLinuxAudio>|undefined;
let linuxResources:ReturnType<typeof createLinuxAudioResources>|undefined;
let linuxEnv:Record<string,string>|undefined;
let linuxRoutes:string[]|undefined;
let linuxExperimentRoutes:string[]|undefined;
let linuxShutdownConfirmed=true;
let linuxResourceToken:string|undefined;
let linuxServer:Pick<LinuxOwner,'hostBoot'|'server'>|undefined;
let linuxLogFile:string|undefined;
async function confirmLinuxServer(){
  if(linuxServer){const {serverIdentity}=await import('./experimental/linux-live-audio-identity.mjs');assert.deepEqual(serverIdentity(),linuxServer,'Linux audio server changed');}
}
async function pulseRun(argv:string[]){
  // Use the existing tracked, bounded executor, including cleanup mode.
  const r=await limit(15,argv,true,true);
  if(r.code)throw Error('PulseAudio command failed: '+argv.join(' ')+' exit='+r.code+' '+r.err?.toString());
  return r.out.toString();
}
const readLinuxRoutes=async()=>[await pulseRun(['pactl','get-default-source']),await pulseRun(['pactl','get-default-sink'])];
let testWarning=false;
export function warn(s:string){testWarning=true;say(`[PASS+WARNING] ${s}`);}
export function notTested(s:string){testWarning=true;say(`[NOT_TESTED] ${s}`);}
export async function cleanup(status: number) {
  cleaning=true;install_pid?.kill();
  const testStatus=!testsStarted?'NOT_TESTED':status?'FAIL':testWarning?'PASS_WITH_WARNING':'PASS';
  say(`[TEST_RESULT] platform=${platform} status=${testStatus} exitCode=${status}`);
  let cleanupFailed=false;
  const cleanupError=(message:string)=>{cleanupFailed=true;say(`[FAIL] Cleanup: ${message}`);};
  let linuxSafe=true,linuxRetained=false;
  if(linuxServer)try{await confirmLinuxServer();if(ownerRecord?.linux)assert.deepEqual(await currentOwner(ownerRecord),ownerRecord,'Linux owner no longer verified');}catch(e){linuxSafe=false;cleanupError(String(e)+'; preserving unverified device/resources');}
  let callClean=true;
  if(linuxSafe && platform==='android' && call_active && ctx.id){try{callClean=(await read_action('telephony.cancel',true)).code===0;}catch{callClean=false;}if(!callClean)cleanupError('Cannot confirm call cancellation');}
  if(owned&&linuxSafe){
    let retain=options.fast && !!ownerRecord && !interrupted && callClean;
    if(retain && testsStarted){
      try{const r=await read_action('fault.stop',true);if(r.code && platform==='android')retain=false;
        if(r.code && platform==='ios' && !/not running|no such process/i.test(r.err?.toString()||''))retain=false;
      }catch{retain=false;}
    }
    if(retain&&linuxServer){
      if(!sessionPrepared||!ownerRecord?.linux)retain=false;
      else try{await confirmLinuxServer();await linuxAudio?.restore();await linuxResources?.retain();assert.deepEqual(await currentOwner(ownerRecord),ownerRecord,'Linux owner no longer verified');linuxRetained=true;}catch(e){retain=false;cleanupError(String(e));}
    }
    if(retain){say(`[FAST] retained ${platform} ${ctx.id}`);}
    else if(platform==='android'&&!ctx.id){
      if(emulator_pid && emulator_pid.exitCode===null && emulator_pid.signalCode===null)cleanupError('Shutdown not attempted: emulator ID unknown; no forced termination');
    }else{try{if(ownerRecord?.linux)assert.deepEqual(await currentOwner(ownerRecord),ownerRecord,'Linux owner no longer verified');await gracefulShutdown({platform:platform as Device['platform'],id:ctx.id,name:ownerRecord?.name || (platform==='android'?ctx.AVD:options.ios),state:''},platform==='android'?emulator_pid:undefined);linuxShutdownConfirmed=true;if(ownerRecord&&!ownerRecord.linux)forget(ownerRecord);}catch(e){cleanupError(`${String(e)}; no forced termination`);}}
  }
  try{stopEmulatorLog();}catch(e){cleanupError(String(e));}
  // Restore the exact device controls captured before any writes, before restoring routes.
  try{await hostAudio?.restore();}catch(e){cleanupError(`Host audio controls: ${String(e)}`);}
  if(linuxResources&&linuxSafe&&!linuxRetained){
    try{await confirmLinuxServer();}catch(e){linuxSafe=false;cleanupError(String(e));}
    if(linuxSafe)try{await linuxAudio?.restore();}catch(e){cleanupError('Linux audio controls: '+String(e));}
    try{
      if(!linuxSafe)throw Error('Linux audio identity unconfirmed; preserving resources');
      if(!linuxShutdownConfirmed)throw Error('Emulator shutdown unconfirmed; preserving Linux audio resources');
      if(linuxExperimentRoutes){
        const current=(await readLinuxRoutes()).map(x=>x.trim());
        const original=linuxRoutes?.map(x=>x.trim());
        const allowed=[new Set([linuxExperimentRoutes[0],original?.[0]]),new Set([linuxExperimentRoutes[1],original?.[1],linuxExperimentRoutes[0].slice(0,-8)])];
        if(current.some((x,i)=>!allowed[i].has(x)))throw Error('S3 external default route changed; refusing overwrite or disposal');
        // auto_null may have disappeared; restore surviving original devices before disposal.
        const kinds=['source','sink'];
        for(let i=0;i<2;i++){
          if(!original?.[i]||current[i]===original[i])continue;
          const devices=JSON.parse(await pulseRun(['pactl','--format=json','list',kinds[i]+'s']));
          if(devices.some((d:{name:string})=>d.name===original[i])){
            await pulseRun(['pactl','set-default-'+kinds[i],original[i]]);
            if((await pulseRun(['pactl','get-default-'+kinds[i]])).trim()!==original[i])throw Error('S3 original route readback mismatch');
          }
        }
      }
      await confirmLinuxServer();
      await linuxResources.dispose({emulatorStopped:true});
      if(linuxRoutes&&JSON.stringify(await readLinuxRoutes())!==JSON.stringify(linuxRoutes))throw Error('Linux default route restore mismatch');
      if(ownerRecord?.linux)forget(ownerRecord);
      say('[HOST_AUDIO] Linux resources released and routes verified');
    }catch(e){cleanupError(String(e));}
  }
  for(const [kind,original] of [['output',original_out],['input',original_in]]){
    if(!original)continue;
    try{
      const current=text(requireOK(await limit(config.timeouts.audioRouteQuery,['SwitchAudioSource','-c','-t',kind],true,true)));
      if(current===original)continue;
      if(current!==route(kind))throw Error(`Host ${kind} route changed externally; refusing to overwrite ${current}`);
      requireOK(await limit(config.timeouts.audioRoute,['SwitchAudioSource','-t',kind,'-s',original]));
      if(text(requireOK(await limit(config.timeouts.audioRouteQuery,['SwitchAudioSource','-c','-t',kind],true,true)))!==original)throw Error(`Host ${kind} route restore readback mismatch`);
    }catch(e){cleanupError(String(e));}
  }
  if(cleanupFailed&&!status)status=1;
  if(interrupted)status=interrupted;
  const sessionStatus=status?'FAIL':testStatus;
  say(`[CLEANUP] platform=${platform} status=${cleanupFailed?'FAIL':'PASS'}`);
  say(`[SESSION_RESULT] platform=${platform} status=${sessionStatus} exitCode=${status}`);
  return status;
}

export function setCallActive(value: boolean) { call_active = value; }
let healthSessionId='';
export function openSession(): boolean {
  healthSessionId=randomUUID();
  fs.mkdirSync(`reports/${platform}`,{recursive:true});logFd=fs.openSync(`reports/${platform}/run.log`,'w');return true;
}
export function closeSessionLog() { fs.closeSync(logFd!);logFd=undefined; }
export function unrefEmulator() { emulator_pid?.unref(); }

// Standardize only the Android guest media stream, not microphone or host gain.
async function standardizeAndroidVolume(){
  const readVolume=async()=>{
    const r=await read_action('diagnostics.mediaVolume',true);
    const m=text(r).match(/volume is\s+(\d+)\s+in range\s+\[(\d+)\.\.(\d+)\]/i);
    if(r.code || !m)fail('Cannot read Android media volume/range');
    const [current,min,max]=m!.slice(1).map(Number);
    if(max<=min || current<min || current>max)fail('Invalid Android media volume range');
    return {current,min,max};
  };
  const before=await readVolume();
  const target=Math.round(before.min+(before.max-before.min)*options.androidVolume);
  log(`[AUDIO_VOLUME] android before=${before.current} range=${before.min}..${before.max} target=${target} requested=${options.androidVolume}\n`);
  if(before.current!==target){ctx.volumeIndex=String(target);await run('audio.mediaVolume.set');}
  const after=await readVolume();
  if(after.current!==target || after.min!==before.min || after.max!==before.max)fail('Android media volume readback mismatch');
  log(`[AUDIO_VOLUME] android confirmed=${after.current} normalized=${(after.current-after.min)/(after.max-after.min)}\n`);
}

// Observations only. Unsupported/failed diagnostic readbacks do not change test verdicts.
async function audioDiagnostics(){
  if(process.platform==='linux'){
    log('[AUDIO_DIAGNOSTICS] Linux '+JSON.stringify(await linuxAudio?.probe())+'\n');
    for(const name of ['diagnostics.mediaVolume','diagnostics.audioState']){
      const r=await read_action(name,true);log('[AUDIO_DIAGNOSTICS] '+name+' exit='+r.code+'\n');
    }
    log('[AUDIO_DIAGNOSTICS] playback argv='+JSON.stringify(action('audio.play').argv)+'\n');
    return;
  }
  if(platform==='ios'){log(`[AUDIO_VOLUME] iOS output informational only (read-only): requested=${config.audio.volume.ios}\n`);notTested('iOS output volume enforcement: not supported; diagnostic readback only');}
  log('[AUDIO_DIAGNOSTICS] current settings, not factory defaults; Android media volume standardized separately; iOS output read-only; host controls verified separately\n');
  log(`[AUDIO_DIAGNOSTICS] original input=${original_in} output=${original_out}; requested input=${route('input')} output=${route('output')}\n`);
  for(const kind of ['input','output']){
    const r=await limit(config.timeouts.audioRoute,['SwitchAudioSource','-c','-t',kind],true,true);
    log(`[AUDIO_DIAGNOSTICS] host ${kind}=${r.code?'unavailable':text(r)} exit=${r.code}\n`);
  }
  for(const name of ['diagnostics.hostAudio',...(platform==='android'?['diagnostics.mediaVolume','diagnostics.audioState']:[])]){
    const r=await read_action(name,true);
    log(`[AUDIO_DIAGNOSTICS] ${name} exit=${r.code}${r.code?' (unavailable)':''}\n`);
  }
  log(`[AUDIO_DIAGNOSTICS] playback argv=${JSON.stringify(action('audio.play').argv)}\n`);
  if(platform==='ios')log('[AUDIO_DIAGNOSTICS] guest volume/gain/route reported by fixture in capture_started event readback; not a factory default\n');
}

export async function prepareSession(){
  const linux=process.platform==='linux';
  if(!linux&&process.platform!=='darwin')fail('Unsupported host');
  if(linux&&platform!=='android')fail('Linux supports only Android sessions');
  if(!linux&&!which('SwitchAudioSource'))fail('Install switchaudio-osx');
  if(!which('node'))fail('Node.js required');if(!fs.existsSync('core/assets/tone.wav'))fail('Missing core/assets/tone.wav');
  if(linux){
    if(!which('pactl')||!which('paplay'))fail('PulseAudio tools missing');
    if([config.audio.volume.hostInput,config.audio.volume.hostOutput,config.audio.volume.playback].some(v=>v!==1))fail('Linux currently requires unity host and playback volumes');
    if(!which('adb'))fail('adb missing');
    const live=await inventory('android');
    let resources:Awaited<ReturnType<ReturnType<typeof createLinuxAudioResources>['create']>>;
    if(live.length){
      if(live.length!==1||live[0].name!==ctx.AVD||live[0].state!=='device')fail('Linux requires one verified toolkit-owned emulator');
      if(process.env.VIVIAN_EXPERIMENT_PA_ROUTES==='1')fail('Default route experiment cannot reuse a retained emulator');
      const record=await currentOwner(live[0]);
      if(!record?.linux||!record.linuxRoutes)fail('Existing Linux emulator not owned by this toolkit; not taking ownership');
      const saved=record.linux;
      const manager=createLinuxAudioResources(pulseRun,saved.token);
      resources=await manager.attach(saved.resources);
      assert.deepEqual(await currentOwner(live[0]),record,'Linux owner changed during attachment');
      linuxResources=manager;linuxResourceToken=saved.token;linuxServer={hostBoot:saved.hostBoot,server:saved.server};linuxRoutes=record.linuxRoutes;
      ctx.id=record.id;ownerRecord=record;owned=true;reusedDevice=true;linuxShutdownConfirmed=false;
      startEmulatorLog(record.logFile,true);say(`[REUSE] reused android ${ctx.id}`);
    }else{
      if(owners().some(o=>o.linux))fail('Retained Linux ownership record without live emulator; inspect before creating resources');
      if(options.fast&&process.env.VIVIAN_EXPERIMENT_PA_ROUTES==='1')fail('Default route experiment does not support --fast');
      if(options.fast){const {serverIdentity}=await import('./experimental/linux-live-audio-identity.mjs');linuxServer=serverIdentity();}
      linuxRoutes=await readLinuxRoutes();
      linuxResourceToken=randomUUID().replace(/-/g,'');
      linuxResources=createLinuxAudioResources(pulseRun,linuxResourceToken);
      resources=await linuxResources.create();
    }
    await confirmLinuxServer();
    linuxEnv=resources.environment;
    // S3 experiment only: select explicit defaults on disposable CI host.
    if(!reusedDevice&&process.env.VIVIAN_EXPERIMENT_PA_ROUTES==='1'){
      if(process.env.GITHUB_ACTIONS!=='true'||process.env.RUNNER_OS!=='Linux')fail('S3 route experiment requires Linux CI');
      linuxExperimentRoutes=[resources.input,resources.output];
      await pulseRun(['pactl','set-default-source',resources.input]);
      await pulseRun(['pactl','set-default-sink',resources.output]);
      const actual=(await readLinuxRoutes()).map(x=>x.trim());
      if(JSON.stringify(actual)!==JSON.stringify(linuxExperimentRoutes))fail('S3 default route readback mismatch');
      log('[S3] explicit default routes verified\n');
    }
    linuxAudio=createLinuxAudio(pulseRun,resources);
    ctx.audioSink=resources.input.slice(0,-8);
    if(config.audio.hostVolumePolicy==='observe')notTested('Linux host volume enforcement disabled by observe policy');
    else await linuxAudio.apply();
    log('[HOST_AUDIO] Linux '+JSON.stringify(await linuxAudio.probe())+'\n');
  }else{
  original_in=text(requireOK(await limit(config.timeouts.audioRouteQuery,['SwitchAudioSource','-c','-t','input'],true))); original_out=text(requireOK(await limit(config.timeouts.audioRouteQuery,['SwitchAudioSource','-c','-t','output'],true)));
  await cmd(config.timeouts.audioRoute,['SwitchAudioSource','-t','input','-s',route('input')]);await cmd(config.timeouts.audioRoute,['SwitchAudioSource','-t','output','-s',route('output')]);
  for(const kind of ['input','output'])if(text(requireOK(await limit(config.timeouts.audioRouteQuery,['SwitchAudioSource','-c','-t',kind],true,true)))!==route(kind))fail(`Host ${kind} route readback mismatch`);
  // Snapshot after route selection; never modify the pre-session device if it is not the target.
  hostAudio=new HostAudioTransaction(async(args)=>{const a=action('diagnostics.hostAudio');const r=await limit(a.seconds,[...a.argv,...args],true,true);if(r.code)throw Error(`CoreAudio ${args[0]} exit=${r.code}: ${r.err?.toString()||text(r)}`);return text(r);},say);
  await hostAudio.apply(config.audio.volume.hostInput,config.audio.volume.hostOutput,config.audio.hostVolumePolicy);
  }
  if(platform==='android'){
    if(!which('adb'))fail('adb missing');
    ctx.emulator=join(process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || (linux?`${process.env.HOME}/Android/Sdk`:`${process.env.HOME}/Library/Android/sdk`),'emulator/emulator');
    if(config.tools.emulator!=='auto')ctx.emulator=which('emulator') || fail('Configured Android emulator missing');
    else if(!executable(ctx.emulator))ctx.emulator=which('emulator') || fail('Android emulator missing');
    const avds=await read_action('platform.avds');if(avds.code || !text(avds).split('\n').includes(ctx.AVD))fail(`AVD ${ctx.AVD} not found`);
    const devices=await read_action('platform.devices');
    if(!linux){const match=await reuseDevice('android',ctx.AVD);if(match){ctx.id=match.id;owned=true;ownerRecord=match;reusedDevice=true;startEmulatorLog(match.logFile,true);say(`[REUSE] reused android ${ctx.id}`);log(`[SHUTDOWN_GRACE] retained boot setting=${match.emulatorGraceSeconds??'unknown'}s configured=${config.android.emulatorWaitTimeBeforeKill}s (applies to new boots only)\n`);}}
    if(!ctx.id){
      if(linux&&devices.code)fail('Cannot confirm Android device inventory');
      if(!devices.code && /^emulator-/m.test(text(devices)))fail('An emulator is already running; not taking ownership');
      let a=action('platform.boot');
      // S5: isolate the successful Echo launch argument set on disposable Linux CI.
      if(linux&&process.env.VIVIAN_EXPERIMENT_ECHO_BOOT==='1'){
        if(process.env.GITHUB_ACTIONS!=='true'||process.env.RUNNER_OS!=='Linux')fail('S5 requires Linux CI');
        a={...a,argv:[a.argv[0],'-avd',ctx.AVD,...(process.env.VIVIAN_EXPERIMENT_NO_WINDOW==='1'?['-no-window']:[]),'-no-snapshot-load','-no-snapshot-save',...(process.env.VIVIAN_EXPERIMENT_AUTO_GPU==='1'?[]:['-gpu','swiftshader_indirect']),'-no-boot-anim','-allow-host-audio']};
      }
      trace(a.argv);log(`[SHUTDOWN_GRACE] ANDROID_EMULATOR_WAIT_TIME_BEFORE_KILL=${config.android.emulatorWaitTimeBeforeKill}\n`);
      const path=options.fast?`.minitools-runtime/emulator-${randomUUID()}.log`:'reports/android/emulator.log';
      if(linux)linuxLogFile=path;
      fs.mkdirSync(dirname(path),{recursive:true});const fd=fs.openSync(path,'w');
      // Emulator is not subject to the command-matrix timeout in the original script.
      if(linux)linuxShutdownConfirmed=false;
      emulator_pid=spawn(a.argv[0],a.argv.slice(1),{stdio:['ignore',fd,fd],detached:true,env:{...process.env,...linuxEnv,ANDROID_EMULATOR_WAIT_TIME_BEFORE_KILL:String(config.android.emulatorWaitTimeBeforeKill)}});emulator_pid.on('error',e=>log(e.message+'\n'));fs.closeSync(fd);owned=true;startEmulatorLog(path,false);
      for(let i=0;i<config.polling.androidDiscovery.maxAttempts;i++){const r=requireOK(await read_action('platform.devices'));const candidate=text(r).match(/^emulator-[0-9]+[\t ]+device/m)?.[0].split(/\s+/)[0];if(candidate){ctx.id=candidate;if(text(await read_action('platform.name',true)).split('\n')[0].replace(/\r/g,'')===ctx.AVD)break;ctx.id='';}await sleep(config.polling.androidDiscovery.intervalMs);}
      if(ctx.id&&!(linux&&options.fast))await registerOwner('android',ctx.AVD,path);
    }
    if(!ctx.id)fail('Emulator did not connect (see emulator.log)');await run('platform.wait');
    for(let i=0;i<config.polling.androidReady.maxAttempts;i++){if(text(await read_action('platform.ready',true)).replace(/\r/g,'')==='1')break;await sleep(config.polling.androidReady.intervalMs);}
    if(text(await read_action('platform.ready')).replace(/\r/g,'')!=='1')fail('Android boot timeout');
    if(text(await read_action('platform.name')).split('\n')[0].replace(/\r/g,'')!==ctx.AVD)fail('Wrong emulator AVD');
    if(linux&&options.fast&&!ownerRecord)await registerOwner('android',ctx.AVD,linuxLogFile);
    await run('platform.hostmic');await sleep(config.polling.androidHostMicSettleMs);pass(`Android ready: ${ctx.id}`);ctx.gradle=options.gradle;
    if(!which(ctx.gradle))for(const candidate of ['../android/gradlew']){if(executable(candidate)){ctx.gradle=candidate;break;}}
    if(!which(ctx.gradle))fail('Set MINITOOLS_GRADLE=/path/to/gradlew');
    await run('app.build');await run('app.install');
    if(options.fast&&process.env.VIVIAN_TEST_TARGET==='1'){
      // Keep product data during incremental development; reset only the test harness.
      await run('fault.stop');await run('fixture.clear');
    }else await run('app.clear');
    await run('permission.grant');
  }else{
    if(!which('xcrun'))fail('Xcode command-line tools missing');
    const IOS=options.ios;
    {const match=await reuseDevice('ios',IOS);if(match){ctx.id=match.id;owned=true;ownerRecord=match;reusedDevice=true;say(`[REUSE] reused ios ${ctx.id}`);}}
    if(!ctx.id){
      const listing=text(requireOK(await read_action('platform.devices')));
      const candidates=listing.split('\n').map(line=>line.trim()).filter(line=>line.startsWith(IOS+' (') && /^\s*\([0-9A-Fa-f-]{36}\) \(Shutdown\)/.test(line.slice(IOS.length)));
      if(!candidates.length)fail(`iOS '${IOS}' unavailable, ambiguous or already booted`);
      ctx.id=candidates[0].slice(IOS.length).match(/\(([0-9A-Fa-f-]{36})\)/)![1];
      owned=true;await run('platform.boot');
    }
    await run('platform.ready');pass(`iOS booted: ${ctx.id}`);
    await run('app.build');await ios_install_ready();
    // A booted simulator may not yet be ready for ownership-marker commands.
    if(!ownerRecord)await registerOwner('ios',IOS);
    await ios_install();await run('permission.grant');
    ctx.appdata=text(requireOK(await read_action('app.container')));
    if(process.env.VIVIAN_TEST_TARGET === '1') {
      // Terminate only the installed product on the toolkit-owned simulator before clearing stale test evidence.
      const stopped=await read_action('fault.stop',true);
      if(stopped.code&&!/not running|no such process|found nothing to terminate/i.test(`${stopped.err?.toString()||''} ${text(stopped)}`))throw Error(`Cannot stop Vivian: ${stopped.err?.toString()}`);
      if(!isAbsolute(ctx.appdata)||!fs.existsSync(ctx.appdata))throw Error('Invalid Vivian data container');
      const documents=join(ctx.appdata,'Documents');
      if(fs.existsSync(documents)&&fs.lstatSync(documents).isSymbolicLink())throw Error('Refusing symlinked Documents');
      fs.rmSync(join(documents,'vivian-test'),{recursive:true,force:true});
    }else{if(options.fast||reusedDevice)fs.rmSync(`${ctx.appdata}/Documents/minitest`,{recursive:true,force:true});fs.mkdirSync(`${ctx.appdata}/Documents/minitest`,{recursive:true});fs.writeFileSync(`${ctx.appdata}/Documents/minitest/events.txt`,'');}
  }
  pass(process.env.VIVIAN_TEST_TARGET === '1' ? 'Vivian test build installed' : 'Standalone native test App installed');
  if(platform==='android')await standardizeAndroidVolume();
  await audioDiagnostics();
  sessionPrepared=true;
}

// Persistent ownership is repo-scoped and validated against the current boot instance.
type Device = {platform:'android'|'ios';id:string;name:string;state:string};
type LinuxOwner = ReturnType<typeof import('./experimental/linux-live-audio-identity.mjs').observe> & {version:1;token:string;device:{id:string;avd:string;boot:string}};
type Owner = Device & {token:string;logFile?:string;emulatorGraceSeconds?:number;linux?:LinuxOwner;linuxRoutes?:string[]};
const registry='.minitools-devices.json';
let ownerRecord:Owner|undefined;
function owners():Owner[]{
  try{const data=JSON.parse(fs.readFileSync(registry,'utf8'));if(!Array.isArray(data))throw Error('Invalid ownership registry');return data.filter(x=>x&&['android','ios'].includes(x.platform)&&typeof x.id==='string'&&typeof x.token==='string'&&typeof x.name==='string');}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return [];throw e;}
}
function saveOwners(items:Owner[]){const tmp=registry+'.tmp';fs.writeFileSync(tmp,JSON.stringify(items,null,2)+'\n',{mode:0o600});fs.renameSync(tmp,registry);}
function forget(d:Device){saveOwners(owners().filter(x=>x.platform!==d.platform||x.id!==d.id));}
function deviceContext(d:Device):Context{return {...ctx,platform:d.platform,id:d.id,AVD:d.name};}
async function deviceCommand(d:Device,name:string,overrides:Partial<Context>={}){const a=resolve(name,{...deviceContext(d),...overrides});return limit(a.seconds,a.argv,true,true);}
async function inventory(only?:string):Promise<Device[]>{
  const list:Device[]=[];
  if((!only||only==='android')&&which('adb')){
    const a=resolve('devices.list',{...ctx,platform:'android'});const r=requireOK(await limit(a.seconds,a.argv,true,true));
    for(const line of text(r).split('\n')){const m=line.match(/^(emulator-\d+)\s+(\S+)/);if(!m)continue;
      const d:Device={platform:'android',id:m[1],name:'(unknown)',state:m[2]};
      if(d.state==='device'){const n=await deviceCommand(d,'platform.name');if(!n.code)d.name=text(n).split('\n')[0].replace(/\r/g,'');}list.push(d);
    }
  }else if(only==='android')throw Error('adb missing');

  if((!only||only==='ios')&&which('xcrun')){
    const a=resolve('devices.list',{...ctx,platform:'ios'});const r=requireOK(await limit(a.seconds,a.argv,true,true));
    const data=JSON.parse(text(r));for(const group of Object.values(data.devices) as any[][])for(const v of group){if(v.state!=='Shutdown')list.push({platform:'ios',id:v.udid,name:v.name,state:v.state});}
  }else if(only==='ios')throw Error('xcrun missing');

  return list;
}
async function bootToken(d:Device){const r=await deviceCommand(d,'devices.bootid');return r.code?'':text(r).trim();}
async function currentOwner(d:Device):Promise<Owner|undefined>{
  const matches=owners().filter(x=>x.platform===d.platform&&x.id===d.id&&x.name===d.name);
  if(matches.length!==1)return;
  const candidate=matches[0];const token=await bootToken(d);if(!token||token!==candidate.token)return;
  if(process.platform==='linux'){
    if(d.platform!=='android'||d.state!=='device'||!candidate.linux||!Array.isArray(candidate.linuxRoutes)||candidate.linuxRoutes.length!==2||candidate.linuxRoutes.some(x=>typeof x!=='string'||!x.trim())||!candidate.logFile||!/^\.minitools-runtime\/emulator-[a-f0-9-]{36}\.log$/.test(candidate.logFile))return;
    try{
      const {observe}=await import('./experimental/linux-live-audio-identity.mjs');
      const {validate,verify}=await import('./experimental/linux-owner-record.mjs');
      const saved=validate(candidate.linux);
      verify(saved,{version:1,token:saved.token,...observe(saved.token),device:{id:d.id,avd:d.name,boot:token}});
      if(await bootToken(d)!==token)return;
    }catch(e){log(`[OWNERSHIP] ${String(e)}\n`);return;}
  }
  return candidate;
}
// Diagnostic-only ownership check. Nonfast Linux uses the process started by this
// session plus the registered boot token; retained sessions require the full verifier.
async function diagnosticOwner(){
  checkSignal();
  const record=ownerRecord;
  if(!owned||!record||record.id!==ctx.id||record.platform!==platform)return null;
  const matches=owners().filter(x=>x.platform===record.platform&&x.id===record.id&&x.name===record.name);
  if(matches.length!==1||JSON.stringify(matches[0])!==JSON.stringify(record))return null;
  if(process.platform==='linux'&&!record.linux){
    if(options.fast||reusedDevice||!emulator_pid?.pid||emulator_pid.exitCode!==null||emulator_pid.signalCode!==null)return null;
    try{process.kill(emulator_pid.pid,0);}catch{return null;}
    if(await bootToken(record)!==record.token)return null;
  }else{
    const live=await currentOwner(record);
    if(!live||JSON.stringify(live)!==JSON.stringify(record))return null;
  }
  checkSignal();
  return {platform:record.platform,id:record.id,boot:record.token,fingerprint:createHash('sha256').update(JSON.stringify(record)).digest('hex'),binding:record.platform==='android'?'GUEST_BOOT_ID':'SIMULATOR_OWNER_MARKER'};
}
export async function observeMiniTestLoopback(capture:Buffer,originalTestResult:'PASS'|'PASS_WITH_WARNING'|'FAIL'){
  if(ctx.APP!=='io.labx.minitools.probe')return;
  try{
    checkSignal();
    const {observeNativeMiniTest}=await import('./system-health/minitest-native.mjs');
    const summary=await observeNativeMiniTest({host:process.platform,platform,sessionId:healthSessionId,capture,originalTestResult,owner:diagnosticOwner,eventsArgv:action('fixture.events').argv.map((x,i)=>i===0?tool(x):x),adb:tool('adb'),checkSignal});
    say('[SYSTEM_HEALTH] capture='+summary.status+' hal='+summary.halCoverage);
  }catch{
    checkSignal();
    say('[SYSTEM_HEALTH] capture=UNAVAILABLE hal=UNAVAILABLE');
  }
}
export async function observeA01Capture(report:string,capture:Buffer,originalApiStatus:'PASS'|'FAIL'){
  if(ctx.APP!=='io.labx.vivian')return;
  try{
    checkSignal();
    const {observeNativeA01}=await import('./system-health/minitest-native.mjs');
    const summary=await observeNativeA01({host:process.platform,platform,sessionId:healthSessionId,report,capture,originalApiStatus,owner:diagnosticOwner,adb:tool('adb'),checkSignal});
    say('[A01_SYSTEM_HEALTH] capture='+summary.status+' hal='+summary.halCoverage);
  }catch{
    checkSignal();
    say('[A01_SYSTEM_HEALTH] capture=UNAVAILABLE hal=UNAVAILABLE');
  }
}
async function recordOwner(p:'android'|'ios',name:string,logFile?:string){
  const d:Device={platform:p,id:ctx.id,name,state:p==='android'?'device':'Booted'};
  if(p==='ios'){const token=randomUUID();requireOK(await deviceCommand(d,'devices.mark',{appdata:token}));if(await bootToken(d)!==token)throw Error('Unable to verify iOS boot ownership marker');}
  const token=await bootToken(d);if(!token)throw Error(`Unable to verify ownership of ${d.id}`);
  const entry:Owner={...d,token,logFile,...(p==='android'?{emulatorGraceSeconds:config.android.emulatorWaitTimeBeforeKill}:{})};
  if(process.platform==='linux'&&options.fast){
    if(!linuxResourceToken||!linuxServer||!linuxResources||!linuxRoutes)throw Error('Linux resources not prepared');
    await confirmLinuxServer();
    const {observe}=await import('./experimental/linux-live-audio-identity.mjs');
    const {validate}=await import('./experimental/linux-owner-record.mjs');
    const identity=observe(linuxResourceToken);
    assert.deepEqual({hostBoot:identity.hostBoot,server:identity.server},linuxServer);
    assert.deepEqual(identity.resources,await linuxResources.retain());
    if(await bootToken(d)!==token)throw Error('Linux emulator boot changed during registration');
    entry.linux=validate({version:1,token:linuxResourceToken,...identity,device:{id:d.id,avd:d.name,boot:token}});
    entry.linuxRoutes=linuxRoutes;
  }
  saveOwners([...owners().filter(x=>x.platform!==p||x.id!==d.id),entry]);ownerRecord=entry;
}
async function registerOwner(p:'android'|'ios',name:string,logFile?:string){
  try{await recordOwner(p,name,logFile);}catch(e){checkSignal();if(options.fast)throw e;log(`[OWNERSHIP WARNING] ${String(e)}\n`);}
}
async function reuseDevice(p:'android'|'ios',name:string){
  const matches=(await inventory(p)).filter(d=>d.name===name);
  if(matches.length>1)fail(`Multiple ${p} simulators named '${name}'; choose a unique configured name`);
  if(!matches.length)return;
  const d=matches[0];const record=await currentOwner(d);if(!record)fail(`Existing simulator ${d.id} not owned by this toolkit; not taking ownership`);
  return record;
}
// ADB disconnect alone does not prove the emulator has exited.
function consoleClosed(id:string):Promise<boolean>{
  const match=/^emulator-(\d+)$/.exec(id);if(!match)return Promise.resolve(false);
  return new Promise(resolve=>{const socket=createConnection({host:'127.0.0.1',port:Number(match[1])});
    const finish=(closed:boolean)=>{socket.destroy();resolve(closed);};
    socket.once('connect',()=>finish(false));socket.once('error',e=>finish((e as NodeJS.ErrnoException).code==='ECONNREFUSED'));socket.setTimeout(config.timeouts.consoleSocketMs,()=>finish(false));});
}
async function isGone(d:Device,child?:ChildProcess){
  if((await inventory(d.platform)).some(x=>x.id===d.id))return false;
  if(d.platform==='android')return (!child || child.exitCode!==null || child.signalCode!==null) && await consoleClosed(d.id);
  return true;
}
async function waitGone(d:Device,child?:ChildProcess){const poll=d.platform==='android'?config.polling.androidShutdown:config.polling.shutdown;for(let i=0;i<poll.maxAttempts;i++){if(await isGone(d,child))return;await sleep(poll.intervalMs);}throw Error(`Shutdown not confirmed: ${d.id}`);}
async function gracefulShutdown(d:Device,child?:ChildProcess){
  if(await isGone(d,child))return;
  const r=await deviceCommand(d,'platform.shutdown');
  // A guest poweroff may disconnect ADB before its response arrives.
  if(r.code)say(`[SHUTDOWN] command exit=${r.code}; checking actual state: ${d.id}`);
  await waitGone(d,child);
  say(`[SHUTDOWN] confirmed ${d.id}`);
}
async function shutdownDevice(d:Device,ownedOnly:boolean){
  const live=(await inventory(d.platform)).find(x=>x.id===d.id);if(!live)return;
  const record=await currentOwner(live);if(ownedOnly&&!record){say(`[SKIP] ${live.id}: ownership not verified`);return;}
  if(process.platform==='linux'){
    if(!record?.linux)throw Error('Linux device ownership not verified');
    const saved=record.linux;
    const manager=createLinuxAudioResources(pulseRun,saved.token);
    await manager.attach(saved.resources);
    assert.deepEqual(await currentOwner(live),record,'Linux owner changed during attachment');
    await gracefulShutdown(live);
    const {serverIdentity}=await import('./experimental/linux-live-audio-identity.mjs');
    assert.deepEqual(serverIdentity(),{hostBoot:saved.hostBoot,server:saved.server},'Linux audio server changed');
    await manager.dispose({emulatorStopped:true});
    if(JSON.stringify(await readLinuxRoutes())!==JSON.stringify(record.linuxRoutes))throw Error('Linux default route restore mismatch');
  }else await gracefulShutdown(live);
  forget(live);say(`[PASS] shut down ${live.name} (${live.id})`);
}
let emulatorLogTimer:ReturnType<typeof setInterval>|undefined;
let drainEmulatorLog:(()=>void)|undefined;
function startEmulatorLog(path:string|undefined,reuse:boolean){
  if(!path||!fs.existsSync(path))return;
  // Retained emulator stdout/stderr must remain connected to a file, not to a dead Node process.
  let offset=reuse?fs.statSync(path).size:0;
  if(path!=='reports/android/emulator.log')fs.writeFileSync('reports/android/emulator.log','');
  drainEmulatorLog=()=>{try{const end=fs.statSync(path).size;if(end<=offset)return;const fd=fs.openSync(path,'r');try{while(offset<end){const b=Buffer.alloc(Math.min(65536,end-offset));const n=fs.readSync(fd,b,0,b.length,offset);if(!n)break;offset+=n;const bytes=b.subarray(0,n);log(bytes);if(path!=='reports/android/emulator.log')fs.appendFileSync('reports/android/emulator.log',bytes);if(options.verbose)process.stdout.write(bytes);}}finally{fs.closeSync(fd);}}catch(e){log(`[EMULATOR LOG] ${String(e)}\n`);}};
  emulatorLogTimer=setInterval(drainEmulatorLog,config.polling.emulatorLogIntervalMs);emulatorLogTimer.unref();
}
function stopEmulatorLog(){if(emulatorLogTimer)clearInterval(emulatorLogTimer);drainEmulatorLog?.();drainEmulatorLog=undefined;}
async function clearFixture(d:Device){
  if(d.platform==='android'){
    if(d.state!=='device')throw Error(`Device not ready: ${d.id}`);
    const installed=await deviceCommand(d,'fixture.exists');if(installed.code){if(!text(installed)&&!installed.err?.length)return;throw Error(`Cannot check fixture on ${d.id}`);}if(!text(installed).startsWith('package:'))return;
    requireOK(await deviceCommand(d,'fault.stop'));requireOK(await deviceCommand(d,'fixture.clear'));
  }else{
    if(d.state!=='Booted')throw Error(`Device not ready: ${d.id}`);
    const r=await deviceCommand(d,'app.container');if(r.code){if(/not installed|no such file|could not find|not found/i.test(r.err?.toString()||''))return;throw Error(`Cannot locate fixture on ${d.id}: ${r.err?.toString()}`);}
    const root=text(r).trim();if(!isAbsolute(root)||!fs.existsSync(root))throw Error(`Invalid app data container on ${d.id}`);
    const stopped=await deviceCommand(d,'fault.stop');if(stopped.code&&!/not running|no such process/i.test(stopped.err?.toString()||''))throw Error(`Cannot stop fixture on ${d.id}`);
    const documents=join(root,'Documents');if(fs.existsSync(documents)&&fs.lstatSync(documents).isSymbolicLink())throw Error('Refusing symlinked Documents');
    fs.rmSync(join(documents,'minitest'),{recursive:true,force:true});
  }
  say(`[PASS] fixture data cleared: ${d.id}`);
}
export function clearReports(){
  fs.mkdirSync('reports',{recursive:true});
  for(const name of fs.readdirSync('reports'))if(name!=='.gitkeep')fs.rmSync(`reports/${name}`,{recursive:true,force:true});
  const marker='reports/.gitkeep';
  if(!fs.existsSync(marker))fs.writeFileSync(marker,'',{flag:'wx'});
}
export async function manage(op:string[]){
  if(process.platform!=='darwin' && !(op[0]==='clear'&&op[1]==='reports') && !(process.platform==='linux'&&op[0]==='devices')){say('[FAIL] Unsupported management operation on this host');return 1;}
  let status=0;
  const attempt=async(fn:()=>Promise<void>|void,context?:string)=>{try{checkSignal();await fn();}catch(e){say(`[FAIL] ${context?context+': ':''}${String(e)}`);status=1;}};
  const scan=async()=>{const devices:Device[]=[];for(const p of (process.platform==='linux'?['android']:['android','ios']))await attempt(async()=>{devices.push(...await inventory(p));},`inventory platform=${p} action=devices.list`);return devices;};
  const clearTemp=async(devices:Device[])=>{
    const liveFiles=new Set(owners().filter(o=>devices.some(d=>d.platform===o.platform&&d.id===o.id)).map(o=>o.logFile));
    if(fs.existsSync('.minitools-runtime'))for(const file of fs.readdirSync('.minitools-runtime')){const path=`.minitools-runtime/${file}`;if(!liveFiles.has(path))await attempt(()=>fs.rmSync(path,{recursive:true,force:true}));}
  };
  try{
    if(op[0]==='devices'){
      const devices=await scan();
      if(op.length===1){for(const d of devices){const owner=await currentOwner(d);say(`${d.platform}\t${d.name}\t${d.id}\t${d.state}\t${owner?'工具啟動':'原本既有（或無法驗證所有權）'}`);}if(!devices.length&&!status)say('No running simulators');}
      else if(op[2]==='all'){for(const d of devices)await attempt(async()=>{if(await currentOwner(d))await shutdownDevice(d,true);else if(owners().some(o=>o.platform===d.platform&&o.id===d.id))say(`[SKIP] ${d.id}: current boot ownership not verified`);});}
      else{if(status)throw Error('Incomplete device inventory; refusing ambiguous shutdown');const byId=devices.filter(d=>d.id===op[2]);const matches=byId.length?byId:devices.filter(d=>d.name===op[2]);if(matches.length!==1){for(const d of matches)say(`${d.platform}\t${d.name}\t${d.id}`);throw Error(matches.length?'Ambiguous simulator name; specify ID':'Running simulator not found');}await shutdownDevice(matches[0],false);}
    }else{
      if(op[1]!=='reports'){
        for(const path of ['core/test-app/android/app/build','core/test-app/android/build','core/test-app/android/.gradle','core/test-app/ios/build',registry+'.tmp'])await attempt(()=>fs.rmSync(path,{recursive:true,force:true}));
        const devices=await scan();
        const completeScan=status===0;
        for(const d of devices)await attempt(()=>clearFixture(d));
        // Do not remove runtime logs if device enumeration failed.
        if(completeScan)await attempt(()=>clearTemp(devices));
        say(`[CLEAR] ${status?'Some cleanup steps failed':'Build and temporary data removed'}; fixture data on running simulators only (offline devices not booted).`);
      }
      if(op[1]==='reports'||op[1]==='all'){await attempt(()=>{clearReports();say('[CLEAR] reports');});}
      if(op[1]==='all'){const devices=await scan();for(const d of devices)await attempt(async()=>{if(await currentOwner(d))await shutdownDevice(d,true);else if(owners().some(o=>o.platform===d.platform&&o.id===d.id))say(`[SKIP] ${d.id}: current boot ownership not verified`);});const remaining=await scan();if(status===0)await attempt(()=>clearTemp(remaining));}
    }
  }catch(e){say(`[FAIL] ${String(e)}`);status=1;}
  return interrupted||status;
}
