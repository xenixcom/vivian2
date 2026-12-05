import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { config } from '../config.ts';
import type { Check } from './core.ts';
export async function sessionChecks(check:Check,root:string){
  for(const platform of ['android','ios'])for(const [fast,foreign,scenario] of [[true,false,'normal'],[false,false,'normal'],[false,true,'normal'],[false,false,'stale'],[false,false,'failure'],[false,false,'shutdown-timeout'],[false,false,'shutdown-disconnect'],[true,false,'signal']] as const){
    await check(`Session mock: ${platform} fast=${fast} foreign=${foreign} ${scenario}`,()=>{const r=spawnSync(process.execPath,[...process.execArgv,join(root,'core/self-tests/session-fixture.mjs'),platform,String(fast),String(foreign),scenario],{cwd:root,encoding:'utf8',timeout:config.timeouts.selfTestHarness*1000});assert.equal(r.status,0,`${r.error??''}\n${r.stdout}\n${r.stderr}`);});
  }
  for(const [fast,scenario] of [[false,'ios-owner-ready'],[true,'ios-owner-ready'],[false,'ios-owner-timeout'],[true,'ios-owner-timeout'],[false,'ios-owner-mismatch'],[true,'ios-owner-mismatch'],[false,'ios-owner-build-fail']] as const){
    await check(`iOS ownership readiness: fast=${fast} ${scenario}`,()=>{const r=spawnSync(process.execPath,[...process.execArgv,join(root,'core/self-tests/session-fixture.mjs'),'ios',String(fast),'false',scenario],{cwd:root,encoding:'utf8',timeout:config.timeouts.selfTestHarness*1000});assert.equal(r.status,0,`${r.error??''}\n${r.stdout}\n${r.stderr}`);});
  }
  await check('Management inventory failure: platform context and verified cleanup',()=>{const r=spawnSync(process.execPath,[...process.execArgv,join(root,'core/self-tests/session-fixture.mjs'),'android','false','false','management-inventory-failure'],{cwd:root,encoding:'utf8',timeout:config.timeouts.selfTestHarness*1000});assert.ifError(r.error);assert.equal(r.status,0,`${r.stdout}\n${r.stderr}`);assert.match(r.stdout,/\[FAIL\] inventory platform=ios action=devices\.list: Error: exit=142/);assert.match(r.stdout,/\[SHUTDOWN\] confirmed emulator-/);assert.match(r.stdout,/PASS management inventory failure preserves nonzero exit and verified cleanup/);});
  await check('Android cold boot: configured emulator grace is inherited',()=>{const r=spawnSync(process.execPath,[...process.execArgv,join(root,'core/self-tests/session-fixture.mjs'),'android','false','false','cold'],{cwd:root,encoding:'utf8',timeout:config.timeouts.selfTestHarness*1000});assert.equal(r.status,0,`${r.error??''}\n${r.stdout}\n${r.stderr}`);});
  await check('Polling: actual event readback success and bounded failure',()=>{const r=spawnSync(process.execPath,[...process.execArgv,join(root,'core/self-tests/session-fixture.mjs'),'android','false','false','polling'],{cwd:root,encoding:'utf8',timeout:config.timeouts.selfTestHarness*1000});assert.equal(r.status,0,`${r.error??''}\n${r.stdout}\n${r.stderr}`);});
}
