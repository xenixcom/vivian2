#!/usr/bin/env node
import { config, loadConfig } from './core/config.ts';
import { withSessionLock } from './core/session-lock.ts';
import { VERSION } from './core/version.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Exit, log, checkSignal, limit, cleanup, registerSignals, openSession, closeSessionLog, unrefEmulator, prepareSession, configure, manage, markTestsStarted, type Options } from './core/session.ts';
import { loadTests, logTestIdentity, runTests, type TestSelection } from './core/tests.ts';

const script = fileURLToPath(import.meta.url);
process.chdir(dirname(script));
const nodeArgs = [...process.execArgv, script];
const HELP = `Usage: node run.ts [android|ios|both] [options]
       node run.ts self test [core|env] [android|ios|both] [options]
       node run.ts ver
       node run.ts config [check]
       node run.ts clear [reports|all]
       node run.ts devices [clear <name|ID|all>]
Options:
  --fast          Retain toolkit-started simulators for reuse
  --verbose       Show commands and stdout/stderr as they run
  --avd <name>     Android AVD name
  --ios <name>     iOS Simulator name
  --tests-dir <dir>  Scan test cases in this directory
  --test <id>       Run only the named customer test case
  self test         Core + environment + built-in demos (macOS both; Linux android by default)
  self test core    Offline core checks
  self test env     Read-only environment checks
  clear          Remove build/temp/fixture data (keep reports/dependencies/devices)
  clear reports  Remove test reports, preserve reports/.gitkeep
  clear all      Both cleanups, then shut down toolkit-started simulators
  devices        List running simulators and ownership
  devices clear <name|ID>  Shut down specified simulator; ambiguous names require ID
  devices clear all        Shut down toolkit-started simulators only
  --help, -h         Show help
Defaults: test.config.json; CLI > environment > test.config.local.json > test.config.json > defaults.`;
function parse(args: string[]) {
  const selfTest=args[0]==='self';
  if(selfTest){if(args[1]!=='test')throw Error('Usage: node run.ts self test [core|env] [android|ios|both] [options]');args=args.slice(2);}
  const raw=loadConfig();
  const o:Options={platform:selfTest?(process.platform==='linux'?'android':'both'):raw.platform,fast:raw.fast,verbose:raw.verbose,avd:raw.avd,ios:raw.ios,gradle:raw.tools.gradle,androidVolume:raw.audio.volume.android};
  const selection:TestSelection={testsDir:selfTest?'demos/':raw.testsDir};
  let operation:string[]=[];let explicit=false, testOption=false;
  for(let i=0;i<args.length;i++){
    const a=args[i];
    if(['android','ios','both'].includes(a)){if(explicit)throw Error('Duplicate platform');o.platform=a;explicit=true;}
    else if(a==='--fast')o.fast=true;
    else if(a==='--verbose')o.verbose=true;
    else if(a==='--avd'||a==='--ios'){const v=args[++i];if(!v||v.startsWith('-'))throw Error(`Missing name for ${a}`);if(a==='--avd')o.avd=v;else o.ios=v;}
    else if(a==='--tests-dir'||a==='--test'){const v=args[++i];if(!v||v.startsWith('-'))throw Error(`Missing value for ${a}`);if(a==='--tests-dir')selection.testsDir=v;else selection.test=v;testOption=true;}
    else if(a==='clear'||a==='devices'){
      if(operation.length)throw Error('Only one management operation allowed');operation=[a];
      if(a==='clear' && ['reports','all'].includes(args[i+1]))operation.push(args[++i]);
      if(a==='devices' && args[i+1]==='clear'){operation.push(args[++i]);const v=args[++i];if(!v||v.startsWith('-'))throw Error('Missing simulator name or ID');operation.push(v);}
    }else throw Error(`Unknown argument: ${a}`);
  }
  if(selfTest&&(operation.length||testOption))throw Error('self test does not accept management or test selection options');
  if(operation.length && explicit)throw Error('Management commands do not accept a test platform');
  if(operation.length&&testOption)throw Error('Management commands do not accept test selection options');
  return {o,operation,selection,selfTest};
}
function logScriptIdentity(){
  log(`[VERSION] ${VERSION}\n`);
  for(const name of ['run.ts','core/config.ts','core/version.ts','core/session.ts','core/tests.ts','core/commands.ts','core/audio.ts','core/host-audio.ts','core/linux-host-audio.mjs','core/linux-audio-resources.mjs','core/session-lock.ts','core/session-lock.swift','test-api.ts','test.config.json','core/audio-diagnostics.swift','core/test-app/ios/App/AppDelegate.swift']){
    try {log(`[SHA256] ${name} ${createHash('sha256').update(readFileSync(name)).digest('hex')}\n`);}
    catch(e){log(`[SHA256] ${name} unavailable: ${String(e)}\n`);}
  }
}
async function entry(){
  let args=process.argv.slice(2);if(args.some(a=>['--help','-h'].includes(a))){console.log(HELP);return 0;}
  if(args.length===1&&args[0]==='ver'){console.log(`MiniTools ${VERSION}`);return 0;}
  if(args[0]==='config'){
    if(args.length>2||(args.length===2&&args[1]!=='check')){console.error('Usage: node run.ts config [check]');return 2;}
    try{loadConfig();console.log(args[1]==='check'?'[PASS] config valid':JSON.stringify(config,null,2));return 0;}catch(e){console.error(String(e));return 2;}
  }
  let selfMode:'all'|'core'|'env'|'integration'='all';
  if(args[0]==='self'&&args[1]==='test'&&['core','env','__integration'].includes(args[2])){selfMode=(args[2]==='__integration'?'integration':args[2]) as typeof selfMode;args=[...args.slice(0,2),...args.slice(3)];}
  let parsed:ReturnType<typeof parse>;try{parsed=parse(args);}catch(e){console.error(String(e)+'\n'+HELP);return 2;}
  const {o,operation,selection,selfTest}=parsed;
  if(process.platform==='linux'&&!operation.length&&o.platform!=='android'){console.error('Linux supports only Android sessions');return 2;}
  if(selfTest&&selfMode!=='integration'){const {selfTest:execute}=await import('./core/self-tests/runner.ts');return execute(selfMode,o,dirname(script),script);}
  configure(o);registerSignals();
  if(operation.length)return operation[0]==='devices'&&operation.length===1?manage(operation):withSessionLock(()=>manage(operation));
  if(o.platform==='both')return withSessionLock(async()=>{if(selfTest){try{await loadTests(selection);}catch(e){console.error(String(e));return 2;}}let status=0;for(const p of ['android','ios']){const flags=['--avd',o.avd,'--ios',o.ios,...(o.fast?['--fast']:[]),...(o.verbose?['--verbose']:[]),...(selfTest?[]:['--tests-dir',selection.testsDir,...(selection.test===undefined?[]:['--test',selection.test])])];const r=await limit(config.timeouts.childSession,[process.execPath,...nodeArgs,...(selfTest?['self','test','__integration']:[]),p,...flags],false,false,undefined,false,true);if(r.code)status=1;checkSignal();}if(selfTest)console.log(`[SELF_TEST] ${status===0?'PASS':'FAIL'} both`);return status;});
  let plan:Awaited<ReturnType<typeof loadTests>>;try{plan=await loadTests(selection);}catch(e){console.error(String(e));return 2;}
  return withSessionLock(async()=>{
  if(!openSession())return 1;
  let status=0;try{logScriptIdentity();if(selfTest)log('[SELF_TEST] built-in demos\n');log(`[OPTIONS] ${JSON.stringify({...o,...selection})}\n`);log(`[CONFIG] ${JSON.stringify({...config,platform:o.platform,fast:o.fast,verbose:o.verbose,avd:o.avd,ios:o.ios,testsDir:selection.testsDir})}\n`);logTestIdentity(plan);await prepareSession();markTestsStarted();await runTests(plan,selection);checkSignal();}catch(e){status=e instanceof Exit?e.code:1;if(!(e instanceof Exit))log(String(e)+'\n');}finally{status=await cleanup(status);closeSessionLog();}
  unrefEmulator();if(selfTest)console.log(`[SELF_TEST] ${status===0?'PASS':'FAIL'} ${o.platform}`);return status;
  });
}
try{process.exitCode=await entry();}catch(e){process.exitCode=e instanceof Exit?e.code:1;if(!(e instanceof Exit))console.error(e);}
