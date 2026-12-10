import { mkdirSync, writeFileSync, renameSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { withSessionLock } from '../session-lock.ts';
import { VERSION } from '../version.ts';
import { sourceIdentityFiles } from '../source-identity.ts';
import { config } from '../config.ts';
import { configure, registerSignals, limit, checkSignal, Exit, type Options } from '../session.ts';
import { core, type Check } from './core.ts';
import { safetyChecks } from './safety.ts';
import { sessionChecks } from './session.ts';
import { environment } from './environment.ts';
import { linuxChecks } from './linux.ts';
import { aggregate, strictIntegrationResult, requiredCoverage, type Result } from './report.ts';
export async function selfTest(mode:'all'|'core'|'env',o:Options,root:string,script:string){
  const results:Result[]=[],startedAt=new Date().toISOString();let exitCode=0;
  const reportDir=join(root,'reports','self-test'), reportPath=join(reportDir,`${startedAt.replace(/[:.]/g,'-')}-${randomUUID()}.json`);
  mkdirSync(reportDir,{recursive:true});
  const add=(r:Result)=>{results.push(r);console.log(`[SELF_TEST] [${r.stage}] ${r.status} ${r.name}${r.status==='FAIL'&&r.detail?' — '+r.detail:''}`);};
  const checks=(stage:string):Check=>async(name,fn)=>{checkSignal();console.log(`[SELF_TEST] [${stage}] START ${name}`);try{const detail=await fn();if(detail&&typeof detail==='object'&&'status' in detail&&detail.status==='NOT_TESTED')add({stage,name,status:'NOT_TESTED',detail:'detail' in detail?String(detail.detail):undefined});else add({stage,name,status:'PASS',...(typeof detail==='string'?{detail}:{})});}catch(e){add({stage,name,status:'FAIL',detail:e instanceof Error?e.message:String(e)});}checkSignal();};
  const flags=['--avd',o.avd,'--ios',o.ios,...(o.fast?['--fast']:[]),...(o.verbose?['--verbose']:[])];
  configure(o);registerSignals();
  try{
    if(mode!=='env'){await core(checks('CORE'),root);await sessionChecks(checks('CORE'),root);await safetyChecks(checks('CORE'),root);await linuxChecks(checks('CORE'),root);configure(o);}
    if(mode!=='core')await environment(checks('ENVIRONMENT'),root,o);
    if(mode==='all'&&results.some(r=>r.status==='FAIL'||r.status==='NOT_TESTED')){for(const p of o.platform==='both'?['android','ios']:[o.platform])add({stage:'INTEGRATION',name:p,status:'NOT_TESTED',detail:'Core or environment preflight failed'});}
    else if(mode==='all')await withSessionLock(async()=>{for(const p of o.platform==='both'?['android','ios']:[o.platform]){
      if(results.some(r=>r.status==='FAIL'&&r.stage!=='INTEGRATION')){add({stage:'INTEGRATION',name:p,status:'NOT_TESTED',detail:'Core or environment preflight failed'});continue;}
      const r=await limit(config.timeouts.childSession,[process.execPath,...process.execArgv,script,'self','test','__integration',p,...flags],true,true,undefined,false,true);
      const stdout=r.out.toString(),stderr=r.err?.toString()||'';if(!o.verbose){process.stdout.write(stdout);process.stderr.write(stderr);}
      add(strictIntegrationResult(p,r.code,stdout));
    }});
  }catch(e){exitCode=e instanceof Exit?e.code:1;add({stage:'SELF_TEST',name:'execution',status:'FAIL',detail:String(e)});}
  if(mode==='all')for(const p of o.platform==='both'?['android','ios']:[o.platform])if(!results.some(r=>r.stage==='INTEGRATION'&&r.name===p))add({stage:'INTEGRATION',name:p,status:'NOT_TESTED',detail:'Integration did not complete'});
  const coverage=requiredCoverage(mode,o.platform,results);
  const status=coverage.requiredChecksPassed?aggregate(results):'FAIL';
  if((status==='FAIL'||status==='NOT_TESTED')&&!exitCode)exitCode=1;
  const notTested=results.flatMap(r=>[...(r.notTested||[]),...(r.status==='NOT_TESTED'?[r.name+': '+r.detail]:[])]);
  const stageStatus=(stage:string)=>aggregate(results.filter(x=>x.stage===stage));
  const counts=Object.fromEntries((['PASS','PASS_WITH_WARNING','FAIL','NOT_TESTED'] as const).map(s=>[s,results.filter(r=>r.status===s).length]));
  const files:string[]=[...sourceIdentityFiles,'core/experimental/linux-owner-record-test.mjs'];
  for(const dir of ['core/self-tests','core/self-tests/fixtures','demos'])for(const entry of readdirSync(join(root,dir),{withFileTypes:true}))if(entry.isFile())files.push(`${dir}/${entry.name}`);
  const sha256=Object.fromEntries(files.sort().map(name=>[name,createHash('sha256').update(readFileSync(join(root,name))).digest('hex')]));
  const summary={schemaVersion:2,version:VERSION,mode,platform:o.platform,host:process.platform,requiredCoverage:coverage,startedAt,finishedAt:new Date().toISOString(),status,exitCode,stages:{core:stageStatus('CORE'),environment:stageStatus('ENVIRONMENT'),integration:stageStatus('INTEGRATION')},counts,summary:{checks:counts,coverage:{notTested:notTested.length,allRequestedChecksExecuted:!notTested.length&&!results.some(r=>r.stage==='SELF_TEST'),fullSuitePassed:mode==='all'&&o.platform==='both'&&status==='PASS'&&!notTested.length}},allRequestedChecksExecuted:!notTested.length&&!results.some(r=>r.stage==='SELF_TEST'),fullSuitePassed:mode==='all'&&o.platform==='both'&&status==='PASS'&&!notTested.length,notTested,sha256,config:{...config,platform:o.platform,fast:o.fast,verbose:o.verbose,avd:o.avd,ios:o.ios,testsDir:'demos/'},results};
  mkdirSync(reportDir,{recursive:true});
  writeFileSync(reportPath+'.tmp',JSON.stringify(summary,null,2)+'\n');renameSync(reportPath+'.tmp',reportPath);console.log(`[SELF_TEST] ${status} — ${reportPath}`);return exitCode;
}
