import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verify, sourceHashes } from './verify_toolchain_selftest.mjs';
import { strictIntegrationResult, requiredCoverage, aggregate, requiredSystemHealthCore } from '../test/core/self-tests/report.ts';
import { VERSION } from '../test/core/version.ts';
import { fileURLToPath } from 'node:url';
const hashes=sourceHashes(fileURLToPath(new URL('../test/',import.meta.url)));
const steps=['audio-loopback:10','app-switch:20','screen:30','mic-permission:40','force-stop:50','app-switch:60','screen:70','mic-permission:80','force-stop:90','incoming-call:100','incoming-call:110','cpu-load:130','incoming-call:120','wav-crash-recovery:140'];
function fixture(warning=false){
  const stdout=[
    ...requiredSystemHealthCore.map(name=>'[SELF_TEST] [CORE] PASS '+name),'[SELF_TEST] [ENVIRONMENT] PASS environment fixture',
    '[PASS] Standalone native test App installed',...steps.map(s=>'[SELF_TEST_STEP] '+s),
    ...(warning?['[NOT_TESTED] Recorder WAV crash recovery (not part of this standalone fixture)']:[]),
    '[SYSTEM_HEALTH] capture=OBSERVED hal=INCOMPLETE',
    '[PASS] Completed: android','[TEST_RESULT] platform=android status=PASS exitCode=0',
    '[CLEANUP] platform=android status=PASS','[SESSION_RESULT] platform=android status=PASS exitCode=0',
    '[SELF_TEST] PASS android','[SELF_TEST] '+(warning?'PASS_WITH_WARNING':'PASS')+' — fixture.json'
  ].join('\n');
  const results=[...requiredSystemHealthCore.map(name=>({stage:'CORE',name,status:'PASS'})),{stage:'ENVIRONMENT',name:'environment fixture',status:'PASS'},strictIntegrationResult('android',0,stdout)];
  const report={schemaVersion:2,version:VERSION,mode:'all',host:'linux',platform:'android',exitCode:0,sha256:hashes,
    config:{platform:'android',fast:false,verbose:false,testsDir:'demos/'},results,
    requiredCoverage:requiredCoverage('all','android',results),status:aggregate(results),
    stages:{core:'PASS',environment:'PASS',integration:results.find(r=>r.stage==='INTEGRATION').status}};
  return {report,stdout};
}
const check=(f,host='linux',target='android',rc=0)=>verify(f.report,f.stdout,host,target,hashes,rc);
test('valid report and actual stdout agree',()=>assert.equal(check(fixture()),'PASS'));
test('known optional coverage remains warning',()=>assert.equal(check(fixture(true)),'PASS_WITH_WARNING'));
for(const [name,change] of [
  ['wrong host',f=>f.report.host='darwin'],['wrong target',f=>f.report.platform='ios'],
  ['wrong source',f=>f.report.sha256={}],['wrong mode',f=>f.report.mode='core'],
  ['required missing',f=>f.report.requiredCoverage.requiredChecksPassed=false],
  ['duplicate integration',f=>f.report.results.push(f.report.results.find(r=>r.stage==='INTEGRATION'))],
  ['cleanup failed',f=>f.stdout=f.stdout.replace('[CLEANUP] platform=android status=PASS','[CLEANUP] platform=android status=FAIL')],
  ['missing demo',f=>f.stdout=f.stdout.replace('[SELF_TEST_STEP] audio-loopback:10','')],
  ['unclassified optional',f=>f.stdout+='\n[NOT_TESTED] unknown'],
  ['forged diagnostic result',f=>f.stdout+='\n[TEST_RESULT] platform=android status=PASS exitCode=0'],
  ['missing actual core',f=>f.stdout=f.stdout.replace('[SELF_TEST] [CORE] PASS '+requiredSystemHealthCore[0],'')],
  ['missing diagnostic check in both report and stdout',f=>{f.report.results.shift();f.stdout=f.stdout.replace('[SELF_TEST] [CORE] PASS '+requiredSystemHealthCore[0]+'\n','');f.report.requiredCoverage=requiredCoverage('all','android',f.report.results);}],
  ['duplicate diagnostic core',f=>{f.report.results.push(f.report.results[0]);f.stdout+='\n[SELF_TEST] [CORE] PASS '+requiredSystemHealthCore[0];}],
  ['fast mode',f=>f.report.config.fast=true],['missing report status',f=>delete f.report.status],
  ['contradictory stage status',f=>f.report.stages.integration='FAIL']
])test(name+' rejected',()=>{const f=fixture();change(f);assert.throws(()=>check(f));});
test('diagnostic summary is separate from original verdict',()=>{
  const f=fixture();
  const changed=f.stdout.replace('[SYSTEM_HEALTH] capture=OBSERVED hal=INCOMPLETE','[SYSTEM_HEALTH] capture=UNAVAILABLE hal=UNAVAILABLE');
  assert.equal(strictIntegrationResult('android',0,changed).status,'PASS');
  assert.deepEqual(strictIntegrationResult('android',0,changed).systemHealth,{capture:'UNAVAILABLE',hal:'UNAVAILABLE',marker:'VALID'});
  assert.throws(()=>check({...f,stdout:changed}));
});
test('missing and duplicate diagnostic summary are explicit',()=>{
  const f=fixture(),line='[SYSTEM_HEALTH] capture=OBSERVED hal=INCOMPLETE';
  assert.equal(strictIntegrationResult('android',0,f.stdout.replace(line,'')).systemHealth.marker,'MISSING');
  assert.equal(strictIntegrationResult('android',0,f.stdout+'\n'+line).systemHealth.marker,'INVALID');
  assert.throws(()=>check({...f,stdout:f.stdout+'\n'+line}));
});
test('nonzero child exit rejected',()=>assert.throws(()=>check(fixture(),'linux','android',1)));
test('every required diagnostic CORE check is independently enforced',()=>{
  for(const name of requiredSystemHealthCore){
    const f=fixture();
    f.report.results=f.report.results.filter(r=>!(r.stage==='CORE'&&r.name===name));
    f.stdout=f.stdout.replace('[SELF_TEST] [CORE] PASS '+name+'\n','');
    f.report.requiredCoverage=requiredCoverage('all','android',f.report.results);
    assert.equal(f.report.requiredCoverage.requiredChecksPassed,false);
    assert.throws(()=>check(f));
  }
});
