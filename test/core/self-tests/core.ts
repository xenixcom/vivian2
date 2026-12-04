import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaults, config } from '../config.ts';
import { resolve } from '../commands.ts';
import { loadTests, runTests } from '../tests.ts';
import { configure, limit, clearReports } from '../session.ts';
import { VERSION } from '../version.ts';
import { audioChecks } from './audio.ts';
import { runTests as systemHealthFixtures } from './system-health.mjs';
import { runObservationTests } from './system-health-observation.mjs';
import { runMiniTestObservationFixtures, runA01ObservationFixtures } from './system-health-minitest.mjs';
import { pidChecks } from './pid.ts';
import { powerChecks } from './power.ts';
import { integrationResult, aggregate, strictIntegrationResult, requiredCoverage, requiredSystemHealthCore } from './report.ts';
import { sourceIdentityFiles } from '../source-identity.ts';
export type Check = (name:string, fn:()=>unknown|Promise<unknown>)=>Promise<void>;
export async function core(check:Check, root:string){
  const work=mkdtempSync(join(tmpdir(),'minitools-core-'));
  try {
    await check('CLI/config isolation, defaults and invalid inputs',()=>{
      mkdirSync(join(work,'core'));for(const file of ['run.ts','core/source-identity.ts','core/config.ts','core/version.ts','core/session.ts','core/commands.ts','core/tests.ts','core/session-lock.ts','core/host-audio.ts','core/linux-host-audio.mjs','core/linux-audio-resources.mjs','package.json'])cpSync(join(root,file),join(work,file));
      const cli=(...args:string[])=>spawnSync(process.execPath,[...process.execArgv,join(work,'run.ts'),...args],{cwd:work,encoding:'utf8',timeout:config.timeouts.selfTestCLI*1000,env:{...process.env,MINITOOLS_AVD:'',MINITOOLS_IOS:'',MINITOOLS_GRADLE:''}});
      const set=(x:unknown)=>writeFileSync(join(work,'test.config.json'),JSON.stringify(x));
      set({});assert.equal(cli('ver').stdout.trim(),`MiniTools ${VERSION}`);assert.equal(cli('config','check').status,0);assert.deepEqual(JSON.parse(cli('config').stdout),defaults);
      set({gradle:'/custom/gradle',androidVolume:.3,timeouts:{selfTestProbe:25}});const legacy=JSON.parse(cli('config').stdout);assert.equal(legacy.tools.gradle,'/custom/gradle');assert.equal(legacy.audio.volume.android,.3);assert.equal(legacy.timeouts.selfTestProbe,25);
      for(const x of [{unknown:true},{platform:'invalid'},{audio:{volume:{android:1.1}}},{polling:{appEvent:{maxAttempts:0}}},{polling:{appPid:{maxAttempts:0}}},{polling:{appPid:{intervalMs:0}}},{polling:{appPid:{maxAttempts:1.5}}},{timeouts:{audioRoute:-1}},{gradle:'a',tools:{gradle:'b'}}]){set(x);assert.equal(cli('config','check').status,2);}
      writeFileSync(join(work,'test.config.json'),'{');assert.equal(cli('config','check').status,2);assert.equal(cli('ver').status,0);
      set({});assert.equal(cli('unknown').status,2);assert.equal(cli('self','test','--test','anything').status,2);assert.equal(cli('self','test','--tests-dir','tests').status,2);
      mkdirSync(join(work,'tests'));assert.equal(cli('android').status,2);assert(!existsSync(join(work,'reports')));assert(!existsSync(join(work,'.minitools.lock')));
    });
    await check('Self-Test CLI: native host defaults and unsupported targets',()=>{
      // Isolated CLI copy; stop at the dispatch boundary, never enter an integration session.
      const dir=join(work,'core/self-tests');mkdirSync(dir,{recursive:true});
      writeFileSync(join(dir,'runner.ts'),'export async function selfTest(mode,o){console.log(JSON.stringify({mode,platform:o.platform}));return 0;}');
      const preload=join(work,'host.mjs');
      writeFileSync(preload,"Object.defineProperty(process,'platform',{value:process.env.FIXTURE_HOST});");
      const cli=(host:string,...args:string[])=>spawnSync(process.execPath,[...process.execArgv,'--import',preload,join(work,'run.ts'),...args],{cwd:work,encoding:'utf8',timeout:config.timeouts.selfTestCLI*1000,env:{...process.env,FIXTURE_HOST:host}});
      try{
        for(const [host,target] of [['linux','android'],['darwin','both']]){
          for(const mode of ['core','env','all']){
            const result=cli(host,'self','test',...(mode==='all'?[]:[mode]));
            assert.equal(result.status,0,result.stderr);
            assert.deepEqual(JSON.parse(result.stdout),{mode,platform:target});
          }
        }
        for(const mode of ['core','env','all'])for(const target of ['ios','both']){
          const result=cli('linux','self','test',...(mode==='all'?[]:[mode]),target);
          assert.equal(result.status,2);assert.match(result.stderr,/Linux supports only Android sessions/);
        }
        const explicit=cli('darwin','self','test','env','ios');assert.equal(explicit.status,0);assert.equal(JSON.parse(explicit.stdout).platform,'ios');
        assert(!existsSync(join(work,'reports')),'Dispatch fixture launched real tests');
      }finally{rmSync(dir,{recursive:true,force:true});rmSync(preload,{force:true});}
    });
    await check('Linux environment read-only probes and failure boundaries',()=>{
      const result=spawnSync(process.execPath,[...process.execArgv,join(root,'core/self-tests/environment-fixture.mjs')],{cwd:root,encoding:'utf8',timeout:config.timeouts.selfTestHarness*1000});
      assert.equal(result.status,0,`${result.error??''}\n${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout,/^ENVIRONMENT_FIXTURE_PASS$/m);
    });
    await check('Local config: deep merge, validation and environment precedence',()=>{
      const base=join(work,'test.config.json'),local=join(work,'test.config.local.json');
      const cli=(gradle='',...args:string[])=>spawnSync(process.execPath,[...process.execArgv,join(work,'run.ts'),...args],{cwd:work,encoding:'utf8',timeout:config.timeouts.selfTestCLI*1000,env:{...process.env,MINITOOLS_AVD:'',MINITOOLS_IOS:'',MINITOOLS_GRADLE:gradle}});
      const set=(x:unknown)=>writeFileSync(local,JSON.stringify(x));
      try{
        writeFileSync(base,JSON.stringify({tools:{gradle:'shared',adb:'shared-adb'},audio:{volume:{android:.4}},timeouts:{audioRouteQuery:5}}));
        set({tools:{gradle:'local'},audio:{volume:{ios:.2}},timeouts:{audioRouteQuery:0}});
        const result=cli('','config');assert.equal(result.status,0,result.stderr);
        const c=JSON.parse(result.stdout);assert.equal(c.tools.gradle,'local');assert.equal(c.tools.adb,'shared-adb');assert.equal(c.audio.volume.android,.4);assert.equal(c.audio.volume.ios,.2);assert.equal(c.timeouts.audioRouteQuery,0);
        assert.equal(JSON.parse(cli('env','config').stdout).tools.gradle,'env');
        for(const x of [null,[],{unknown:1},{platform:'bad'},{audio:{hostVolumePolicy:'bad'}},{audio:{volume:{ios:2}}},{tools:{gradle:''}},{timeouts:{audioRoute:0}},{gradle:'a',tools:{gradle:'b'}}]){set(x);assert.equal(cli('','config','check').status,2);}
        writeFileSync(local,'{');assert.equal(cli('','config','check').status,2);assert.equal(cli('','ver').status,0);
        set({gradle:'legacy-local'});assert.equal(JSON.parse(cli('','config').stdout).tools.gradle,'legacy-local');
        writeFileSync(base,JSON.stringify({platform:'bad'}));set({platform:'both'});assert.equal(cli('','config','check').status,2);
      }finally{rmSync(local,{force:true});writeFileSync(base,'{}');}
    });
    await check('Clear reports: preserves or recreates tracked marker',()=>{
      const cwd=process.cwd();try{
        process.chdir(work);mkdirSync('reports/nested',{recursive:true});writeFileSync('reports/.gitkeep','');writeFileSync('reports/nested/result.json','{}');writeFileSync('reports/.hidden','test');writeFileSync('reports.zip','archive');
        clearReports();assert(existsSync('reports/.gitkeep'));assert(!existsSync('reports/nested'));assert(!existsSync('reports/.hidden'));assert(existsSync('reports.zip'));
        rmSync('reports',{recursive:true});clearReports();assert(existsSync('reports/.gitkeep'));clearReports();assert(existsSync('reports/.gitkeep'));
      }finally{process.chdir(cwd);}
    });
    await check('Command Matrix: supported pairs, argv, timeouts, unsupported actions',()=>{
      const golden=JSON.parse(readFileSync(join(root,'core/self-tests/fixtures/commands-v1.5.json'),'utf8'));let count=0;for(const [action, platforms] of Object.entries(defaults.timeouts.commands))for(const platform of ['android','ios'] as const){
        const ctx={host:'darwin',platform,emulator:'/path with spaces/emulator',id:'id with spaces',AVD:'AVD test',APP:'app.id',gradle:'/gradle path',appdata:'/data path',volumeIndex:'9'};
        if(!Object.hasOwn(platforms,platform)){assert.throws(()=>resolve(action,ctx),/UNSUPPORTED/);continue;}
        const r=resolve(action,ctx);assert.equal(r.seconds,(config.timeouts.commands[action as keyof typeof defaults.timeouts.commands] as Record<string,number>)[platform]);assert(r.argv.length&&r.argv.every(a=>typeof a==='string'&&!/\$\{/.test(a)));count++;
        const expected=golden[`${platform}:${action}`];assert(expected,`Missing baseline ${platform}:${action}`);assert.equal(expected.seconds,(platforms as Record<string,number>)[platform]);const argv=expected.argv.map((a:string)=>a.replace('$ROOT',process.cwd()).replace(/(^|\/)test-app\//,'$1core/test-app/').replace(/^tone\.wav$/,'core/assets/tone.wav').replace(/^audio-diagnostics\.swift$/,'core/audio-diagnostics.swift'));if(action==='audio.play')argv[2]=Number.isInteger(config.audio.volume.playback)?config.audio.volume.playback.toFixed(1):String(config.audio.volume.playback);assert.deepEqual(r.argv,argv,`${platform}:${action}`);
        if(action==='app.build'&&platform==='android')assert.equal(r.argv[0],ctx.gradle);
        if(action==='audio.play')assert.equal(Number(r.argv[2]),config.audio.volume.playback);
      }assert.equal(count,58);assert.equal(Object.keys(golden).length,count);assert.throws(()=>resolve('invalid',{} as any),/UNSUPPORTED/);
    });
    await check('Command Matrix: Linux host branches and explicit rejection',()=>{
      const ctx={host:'linux',platform:'android',emulator:'/path with spaces/emulator',id:'id with spaces',AVD:'AVD test',APP:'app.id',gradle:'/gradle path',appdata:'/data path',volumeIndex:'9',audioSink:'vivian_test_in'};
      assert.deepEqual(resolve('app.install',ctx),resolve('app.install',{...ctx,host:'darwin'}));
      assert.deepEqual(resolve('platform.boot',ctx).argv,[ctx.emulator,'-avd',ctx.AVD,'-no-snapshot-load','-no-snapshot-save','-no-boot-anim','-allow-host-audio']);
      const original=config.audio.volume.playback;
      try{
        config.audio.volume.playback=1;
        assert.deepEqual(resolve('audio.play',ctx).argv,['paplay','--device=vivian_test_in','--volume=65536','core/assets/tone.wav']);
        assert.throws(()=>resolve('audio.play',{...ctx,audioSink:undefined}),/Linux audio not prepared/);
        assert.throws(()=>resolve('audio.play',{...ctx,audioSink:'bad name'}),/Linux audio not prepared/);
        config.audio.volume.playback=0.5;
        assert.throws(()=>resolve('audio.play',ctx),/unity playback volume/);
      }finally{config.audio.volume.playback=original;}
      assert.throws(()=>resolve('diagnostics.hostAudio',ctx),/UNSUPPORTED/);
      assert.throws(()=>resolve('app.install',{...ctx,platform:'ios'}),/UNSUPPORTED/);
      assert.throws(()=>resolve('app.install',{...ctx,platform:'both'}),/UNSUPPORTED/);
      assert.throws(()=>resolve('app.install',{...ctx,host:'win32'}),/UNSUPPORTED/);
    });
    await check('Demo loader, selection, actual execution ordering and deferred failures',async()=>{
      const plan=await loadTests({testsDir:join(root,'demos')});assert.equal(plan.loaded.length,8);assert.equal((await loadTests({testsDir:join(root,'demos'),test:'audio-loopback'})).selected.length,1);
      await assert.rejects(loadTests({testsDir:join(root,'demos'),test:'not-a-case'}),/Unknown test case/);
      const dir=join(work,'ordered');mkdirSync(dir);writeFileSync(join(dir,'a.ts'),`export default {id:'a',steps:[{order:30,async run(){globalThis.__miniOrder.push(30)}},{order:10,async run(){globalThis.__miniOrder.push(10);return {deferredFailure:'expected failure'}}}]}`);writeFileSync(join(dir,'b.ts'),`export default {id:'b',steps:[{order:20,async run(){globalThis.__miniOrder.push(20)}}]}`);
      const runner=join(work,'deferred.mjs');writeFileSync(runner,`import {loadTests,runTests} from ${JSON.stringify(new URL('../tests.ts',import.meta.url).href)};import {configure} from ${JSON.stringify(new URL('../session.ts',import.meta.url).href)};import assert from 'node:assert/strict';globalThis.__miniOrder=[];configure({platform:'android',fast:false,verbose:false,avd:'test',ios:'test',gradle:'gradle',androidVolume:0.6});try{await runTests(await loadTests({testsDir:${JSON.stringify(dir)}}),{testsDir:${JSON.stringify(dir)}});process.exitCode=99;}catch(e){assert.equal(e.code,1);assert.deepEqual(globalThis.__miniOrder,[10,20,30]);process.exitCode=1;}`);
      const r=spawnSync(process.execPath,[...process.execArgv,runner],{cwd:root,encoding:'utf8',timeout:config.timeouts.selfTestHarness*1000});assert.equal(r.status,1,r.stderr);assert.match(r.stdout,/^\[FAIL\] expected failure$/m);console.log('[EXPECTED_FAILURE] Synthetic runner failure (verified original FAIL path)');
    });
    await check('Public Test Case API: documented customer example loads and selects',async()=>{
      const readme=readFileSync(join(root,'README.md'),'utf8');const example=readme.match(/```ts\r?\n(import type \{ TestCase \} from '\.\.\/test-api\.ts';[\s\S]*?)\r?\n```/);assert(example,'Public example missing');assert(existsSync(join(root,'test-api.ts')));
      const dir=join(work,'customer');mkdirSync(dir);writeFileSync(join(dir,'capture-start.ts'),example[1]);const selection={testsDir:dir,test:'capture-start'},plan=await loadTests(selection);assert.equal(plan.selected.length,1);assert.equal(plan.selected[0].test.id,'capture-start');let starts=0,passes=0;for(const platform of ['android','ios']){const step=plan.selected[0].test.steps[0];assert(!step.platforms);await step.run({platform,startCapture:async()=>{starts++;},pass:()=>{passes++;}} as any);}assert.equal(starts,2);assert.equal(passes,2);
    });
    await check('Invalid, empty, duplicate ID/order and missing directories',async()=>{
      for(const [name,contents,pattern] of [['empty',[],/No test cases/],['invalid',['export default {}'],/Invalid test case/],['id',['export default {id:"a",steps:[{order:1,async run(){}}]}','export default {id:"a",steps:[{order:2,async run(){}}]}'],/Duplicate test case ID/],['order',['export default {id:"a",steps:[{order:1,async run(){}}]}','export default {id:"b",steps:[{order:1,async run(){}}]}'],/Duplicate test step order/]] as const){const dir=join(work,name);mkdirSync(dir);contents.forEach((s,i)=>writeFileSync(join(dir,`${i}.ts`),s));await assert.rejects(loadTests({testsDir:dir}),pattern);}
      await assert.rejects(loadTests({testsDir:join(work,'missing')}));
    });
    await check('Process timeout, successful readback and missing executable',async()=>{
      const r=await limit(5,[process.execPath,'-e','console.log("ready")'],true,true);assert.equal(r.code,0);assert.equal(r.out.toString().trim(),'ready');
      const timeout=await limit(1,[process.execPath,'-e','setInterval(()=>{},1000)'],true,true);assert.equal(timeout.code,142);assert.equal((await limit(1,[join(work,'missing-tool')],true,true)).code,127);
    });
    await check('Self Test report verdicts and missing cleanup',()=>{const clean='[TEST_RESULT] platform=android status=PASS exitCode=0\n[CLEANUP] platform=android status=PASS\n[SESSION_RESULT] platform=android status=PASS exitCode=0\n[SELF_TEST] PASS android\n';assert.equal(integrationResult('android',0,clean).status,'PASS');const warning=integrationResult('android',0,clean+'[PASS+WARNING] Audio loopback\n[NOT_TESTED] missing capability\n');assert.equal(warning.status,'PASS_WITH_WARNING');assert.equal(warning.warnings?.length,1);assert.equal(warning.notTested?.length,1);assert.equal(integrationResult('android',0,'[SELF_TEST] PASS android').status,'FAIL');assert.equal(integrationResult('android',1,clean).status,'FAIL');assert.equal(integrationResult('android',0,clean.replace('[CLEANUP] platform=android status=PASS','[CLEANUP] platform=android status=FAIL')).status,'FAIL');assert.equal(aggregate([warning]),'PASS_WITH_WARNING');assert.equal(aggregate([warning,integrationResult('android',1,clean)]),'FAIL');assert.equal(aggregate([]),'NOT_TESTED');});
    await check('Self-Test required coverage and optional capabilities',()=>{
      const base=(p:string)=>['[PASS] Standalone native test App installed','[PASS] Completed: '+p,'[TEST_RESULT] platform='+p+' status=PASS exitCode=0','[CLEANUP] platform='+p+' status=PASS','[SESSION_RESULT] platform='+p+' status=PASS exitCode=0','[SELF_TEST] PASS '+p];
      const android=['audio-loopback:10','app-switch:20','screen:30','mic-permission:40','force-stop:50','app-switch:60','screen:70','mic-permission:80','force-stop:90','incoming-call:100','incoming-call:110','incoming-call:120','cpu-load:130','wav-crash-recovery:140'];
      const ios=['audio-loopback:10','app-switch:11','incoming-call:12','screen:13','mic-permission:40','force-stop:50','mic-permission:80','force-stop:90','mic-permission:95','force-stop:96','wav-crash-recovery:140'];
      const text=(p:string,steps:string[],notes:string[]=[])=>[...base(p),...steps.map(x=>'[SELF_TEST_STEP] '+x),...notes].join('\n');
      const a=strictIntegrationResult('android',0,text('android',android));
      assert.equal(a.status,'PASS');assert.equal(a.coverage?.requiredSteps.length,12);
      const i=strictIntegrationResult('ios',0,text('ios',ios,['[NOT_TESTED] iOS simulated incoming call: no supported simctl GSM command']));
      assert.equal(i.status,'PASS_WITH_WARNING');assert.equal(i.coverage?.requiredSteps.length,5);assert.equal(i.coverage?.optionalNotTested.length,1);
      for(const bad of [android.slice(1),[...android,android[0]],[...android,'unknown:999']])assert.equal(strictIntegrationResult('android',0,text('android',bad)).status,'FAIL');
      assert.equal(strictIntegrationResult('android',0,text('android',android,['[NOT_TESTED] audio loopback missing'])).status,'FAIL');
      assert.equal(strictIntegrationResult('android',0,text('android',android).replace('[PASS] Standalone native test App installed','')).status,'FAIL');
      assert.equal(strictIntegrationResult('android',1,text('android',android)).status,'FAIL');
      const c=requiredSystemHealthCore.map(name=>({stage:'CORE',name,status:'PASS' as const})),e={stage:'ENVIRONMENT',name:'env',status:'PASS' as const};
      for(const [index,row] of c.entries()){
        assert(!requiredCoverage('core','android',c.filter((_,i)=>i!==index)).requiredChecksPassed);
        assert(!requiredCoverage('core','android',[...c,row]).requiredChecksPassed);
        assert(!requiredCoverage('core','android',c.map((x,i)=>i===index?{...x,status:'PASS_WITH_WARNING'}:x)).requiredChecksPassed);
      }
      assert(requiredCoverage('core','android',c).requiredChecksPassed);
      assert(requiredCoverage('all','both',[...c,e,a,i]).requiredChecksPassed);
      assert(!requiredCoverage('all','both',[...c,e,a]).requiredChecksPassed);
      assert(!requiredCoverage('all','android',[...c,e,integrationResult('android',0,base('android').join('\n'))]).requiredChecksPassed);
      assert(!requiredCoverage('all','android',[...c,{...e,status:'NOT_TESTED'},a]).requiredChecksPassed);
      assert(!requiredCoverage('all','android',[...c,e,{...a,status:'FAIL'}]).requiredChecksPassed);
      assert(!requiredCoverage('env','android',[]).requiredChecksPassed);
    });
    await check('Shared source identity inventory',()=>{
      assert.equal(new Set(sourceIdentityFiles).size,sourceIdentityFiles.length);
      for(const file of sourceIdentityFiles)assert(existsSync(join(root,file)),'Missing identity source '+file);
      for(const file of ['core/experimental/linux-live-audio-identity.mjs','core/experimental/linux-owner-record.mjs','core/system-health/diagnosis.mjs','core/system-health/observation.mjs','core/assets/tone.wav','core/test-app/android/app/src/main/java/io/labx/minitools/probe/MainActivity.java','core/test-app/ios/App/AppDelegate.swift'])
        assert(sourceIdentityFiles.some(x=>x===file),'Missing required fingerprint '+file);
    });
    await pidChecks(check);
    await powerChecks(check);
    await audioChecks(check,root,work);
    await check('System Health: deterministic diagnosis fixtures',()=>{
      const result=systemHealthFixtures();
      assert.equal(result.passed,45);
      assert.equal(new Set(result.tests).size,45);
      return '45 offline fixtures; no device or acceptance-policy changes';
    });
    await check('System Health: observation contract fixtures',()=>{
      const result=runObservationTests();
      assert.equal(result.passed,26);
      assert.equal(new Set(result.tests).size,26);
      return '26 offline fixtures; platform observations and A01/MiniTest event contracts only';
    });
    await check('System Health: MiniTest capture contract fixtures',async()=>{
      const result=await runMiniTestObservationFixtures();
      assert.equal(result.passed,10);
      assert.equal(new Set(result.tests).size,10);
      return '10 offline capture-boundary fixtures; no device or acceptance-policy changes';
    });
    await check('System Health: A01 capture contract fixtures',async()=>{
      const result=await runA01ObservationFixtures();
      assert.equal(result.passed,11);
      assert.equal(new Set(result.tests).size,11);
      return '11 offline A01 capture-boundary fixtures; no acoustic verdict substitution';
    });
  }finally{rmSync(work,{recursive:true,force:true});}
}
