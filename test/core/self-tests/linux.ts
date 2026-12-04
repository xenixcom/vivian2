import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { config } from '../config.ts';
import type { Check } from './core.ts';

// The existing standalone fixtures remain the source of assertions.
// Count and identify every completed case; an empty or partial suite must fail.
function completedCases(result: {status:number|null;signal:string|null;stdout:string;stderr:string;error?:Error}, expected:number, footer?:string):string[] {
  assert.ifError(result.error);
  assert.equal(result.signal,null,'Fixture terminated by signal');
  assert.equal(result.status,0,result.stderr || 'Fixture failed');
  const lines=result.stdout.split(/\r?\n/);
  const names=lines.filter(line=>line.startsWith('PASS ')).map(line=>line.slice(5).trim());
  assert.equal(names.length,expected,'Incomplete fixture coverage');
  assert(names.every(Boolean) && new Set(names).size===expected,'Empty or duplicate fixture case');
  if(footer)assert.equal(lines.filter(line=>line===footer).length,1,'Missing or duplicate completion marker');
  return names;
}
export async function linuxChecks(check:Check,root:string){
  await check('Linux fixture result validation',()=>{
    const good={status:0,signal:null,stdout:'PASS one\nPASS two\nDONE 2\n',stderr:''};
    assert.deepEqual(completedCases(good,2,'DONE 2'),['one','two']);
    for(const result of [
      {...good,status:1},{...good,status:null,signal:'SIGTERM'},{...good,error:Error('timeout')},
      {...good,stdout:'PASS one\nDONE 2\n'},{...good,stdout:'PASS one\nPASS one\nDONE 2\n'},
      {...good,stdout:'PASS one\nPASS \nDONE 2\n'},{...good,stdout:'PASS one\nPASS two\n'},
      {...good,stdout:good.stdout+'DONE 2\n'}
    ])assert.throws(()=>completedCases(result,2,'DONE 2'));
  });
  const suites=[
    {name:'Linux Audio Adapter',file:'core/self-tests/linux-host-audio.mjs',count:9},
    {name:'Linux Audio Resources',file:'core/self-tests/linux-audio-resources.mjs',count:10},
    {name:'Linux Ownership Record',file:'core/experimental/linux-owner-record-test.mjs',count:16,footer:'L06A_RECORD_TESTS 16'},
    // flock is the actual Linux OS primitive; the existing generic lock checks
    // exercise the native Darwin implementation on macOS.
    ...(process.platform==='linux'?[{name:'Linux Session Lock',file:'core/self-tests/linux-session-lock.mjs',count:3}]:[])
  ];
  for(const suite of suites)await check(suite.name,()=>{
    const result=spawnSync(process.execPath,[...process.execArgv,join(root,suite.file)],{
      cwd:root,encoding:'utf8',timeout:config.timeouts.selfTestHarness*1000
    });
    const cases=completedCases(result,suite.count,'footer' in suite?suite.footer:undefined);
    return cases.length+'/'+suite.count+' PASS: '+cases.join('; ');
  });
  if(process.platform==='linux')await check('Linux fixture atomic state publication',()=>{
    const result=spawnSync(process.execPath,[...process.execArgv,join(root,'core/self-tests/linux-session-fixture.mjs'),'state-publication'],{
      cwd:root,encoding:'utf8',timeout:config.timeouts.selfTestHarness*1000
    });
    assert.deepEqual(completedCases(result,1),['atomic-state-publication']);
  });
  if(process.platform==='linux')for(const scenario of [
    'normal','fast-reuse-clear','foreign','stale-boot','partial-write',
    'install-failure','signal','shutdown-timeout','server-replaced','resource-replaced'
  ])await check('Linux Session lifecycle: '+scenario,()=>{
    const result=spawnSync(process.execPath,[...process.execArgv,join(root,'core/self-tests/linux-session-fixture.mjs'),scenario],{
      cwd:root,encoding:'utf8',timeout:config.timeouts.selfTestHarness*1000,maxBuffer:4*1024*1024
    });
    assert.deepEqual(completedCases(result,1),[scenario]);
  });
}
