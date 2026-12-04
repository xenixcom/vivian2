export type Status='PASS'|'PASS_WITH_WARNING'|'FAIL'|'NOT_TESTED';
export type SystemHealthCoverage={capture:'OBSERVED'|'INCOMPLETE'|'UNAVAILABLE';hal:'INCOMPLETE'|'UNAVAILABLE';marker:'VALID'|'MISSING'|'INVALID'};
export type Result={systemHealth?:SystemHealthCoverage;stage:string;name:string;status:Status;detail?:string;exitCode?:number;warnings?:string[];notTested?:string[];testStatus?:Status;cleanupStatus?:'PASS'|'FAIL';sessionStatus?:Status;coverage?:{requiredSteps:string[];completedSteps:string[];optionalNotTested:string[];missingRequired:string[]}};
export function aggregate(results:Result[]):Status {
  if(results.some(r=>r.status==='FAIL'))return 'FAIL';
  if(!results.length||results.every(r=>r.status==='NOT_TESTED'))return 'NOT_TESTED';
  return results.some(r=>r.status!=='PASS')?'PASS_WITH_WARNING':'PASS';
}
// A successful child exit alone is not sufficient: require the explicit completion and cleanup markers.
export function integrationResult(platform:string,exitCode:number,stdout:string):Result {
  const lines=stdout.split(/\r?\n/),warnings=lines.filter(l=>/^\[PASS\+WARNING\]/.test(l)),notTested=lines.filter(l=>/^\[NOT_TESTED\]/.test(l));
  const marker=(kind:string,pattern:RegExp)=>{const matches=lines.filter(l=>l.startsWith(`[${kind}] platform=${platform} status=`));return matches.length===1?matches[0].match(pattern):null;};
  const test=marker('TEST_RESULT',/status=(PASS|PASS_WITH_WARNING|FAIL|NOT_TESTED) exitCode=(\d+)$/);
  const cleanup=marker('CLEANUP',/status=(PASS|FAIL)$/);
  const session=marker('SESSION_RESULT',/status=(PASS|PASS_WITH_WARNING|FAIL|NOT_TESTED) exitCode=(\d+)$/);
  const ok=exitCode===0&&cleanup?.[1]==='PASS'&&test!==null&&['PASS','PASS_WITH_WARNING'].includes(test[1])&&Number(test[2])===0&&session?.[1]===test[1]&&Number(session[2])===0&&lines.includes(`[SELF_TEST] PASS ${platform}`);
  return {stage:'INTEGRATION',name:platform,status:!ok?'FAIL':test?.[1]==='PASS_WITH_WARNING'||warnings.length||notTested.length?'PASS_WITH_WARNING':'PASS',exitCode,warnings,notTested,testStatus:test?.[1] as Status|undefined,cleanupStatus:cleanup?.[1] as 'PASS'|'FAIL'|undefined,sessionStatus:session?.[1] as Status|undefined,detail:cleanup?.[0]||'Cleanup completion not observed'};
}

// Existing built-in demo contract, independent of the discovered file/step list.
// Optional capability-reporting steps are not functional tests.
const requiredSteps:Record<string,string[]>={
  android:['audio-loopback:10','app-switch:20','screen:30','mic-permission:40','force-stop:50','app-switch:60','screen:70','mic-permission:80','force-stop:90','incoming-call:100','incoming-call:110','cpu-load:130'],
  ios:['audio-loopback:10','mic-permission:40','force-stop:50','mic-permission:80','force-stop:90']
};
const optionalSteps:Record<string,string[]>={
  android:['incoming-call:120','wav-crash-recovery:140'],
  ios:['app-switch:11','incoming-call:12','screen:13','mic-permission:95','force-stop:96','wav-crash-recovery:140']
};
function optionalNote(platform:string,line:string){
  if(line==='[NOT_TESTED] Recorder WAV crash recovery (not part of this standalone fixture)')return true;
  if(line==='[NOT_TESTED] Host volume/mute enforcement disabled by audio.hostVolumePolicy=observe'||
     /^\[NOT_TESTED\] Host (input|output): no readable (volume|mute) property$/.test(line)||
     /^\[NOT_TESTED\] Host (input|output) (volume|mute) element \d+: read-only value .+, requested .+$/.test(line))return true;
  if(platform==='android')return line==='[NOT_TESTED] Recorder interruption handling (standalone fixture only)'||line==='[NOT_TESTED] Linux host volume enforcement disabled by observe policy';
  return [
    '[NOT_TESTED] iOS Home/screen/app switching: no simctl readback',
    '[NOT_TESTED] iOS screen: no simctl readback',
    '[NOT_TESTED] iOS simulated incoming call: no supported simctl GSM command',
    '[NOT_TESTED] iOS microphone permission effect; process PID effect',
    '[NOT_TESTED] iOS microphone permission effect',
    '[NOT_TESTED] iOS process PID effect',
    '[NOT_TESTED] iOS output volume enforcement: not supported; diagnostic readback only'
  ].includes(line);
}
export function systemHealthCoverage(stdout:string):SystemHealthCoverage{
  const lines=stdout.split(/\r?\n/).filter(l=>l.startsWith('[SYSTEM_HEALTH]'));
  const unavailable={capture:'UNAVAILABLE',hal:'UNAVAILABLE'} as const;
  if(!lines.length)return {...unavailable,marker:'MISSING'};
  if(lines.length!==1)return {...unavailable,marker:'INVALID'};
  const m=lines[0].match(/^\[SYSTEM_HEALTH\] capture=(OBSERVED|INCOMPLETE|UNAVAILABLE) hal=(INCOMPLETE|UNAVAILABLE)$/);
  if(!m||(m[1]==='UNAVAILABLE'&&m[2]!=='UNAVAILABLE'))return {...unavailable,marker:'INVALID'};
  return {capture:m[1] as SystemHealthCoverage['capture'],hal:m[2] as SystemHealthCoverage['hal'],marker:'VALID'};
}
export function strictIntegrationResult(platform:string,exitCode:number,stdout:string):Result{
  const result=integrationResult(platform,exitCode,stdout);
  const lines=stdout.split(/\r?\n/);
  const required=requiredSteps[platform]||[],optional=optionalSteps[platform]||[];
  const completed=lines.filter(l=>l.startsWith('[SELF_TEST_STEP] ')).map(l=>l.slice('[SELF_TEST_STEP] '.length));
  const expected=[...required,...optional];
  const missing:string[]=[];
  if(!required.length)missing.push('Unsupported integration target: '+platform);
  for(const name of expected)if(completed.filter(x=>x===name).length!==1)missing.push('Missing or duplicate demo step: '+name);
  for(const name of completed)if(!expected.includes(name))missing.push('Unexpected demo step: '+name);
  for(const marker of ['[PASS] Standalone native test App installed','[PASS] Completed: '+platform,'[SELF_TEST] PASS '+platform])
    if(lines.filter(l=>l===marker).length!==1)missing.push('Missing or duplicate completion: '+marker);
  const notes=result.notTested||[],optionalNotTested=notes.filter(l=>optionalNote(platform,l));
  for(const note of notes)if(!optionalNote(platform,note))missing.push('Unclassified missing capability: '+note);
  return {...result,systemHealth:systemHealthCoverage(stdout),status:missing.length?'FAIL':result.status,coverage:{requiredSteps:required,completedSteps:completed,optionalNotTested,missingRequired:missing},detail:missing.length?missing.join('; '):result.detail};
}
export const requiredSystemHealthCore = ['System Health: deterministic diagnosis fixtures','System Health: observation contract fixtures','System Health: MiniTest capture contract fixtures','System Health: A01 capture contract fixtures'] as const;
export function requiredCoverage(mode:'all'|'core'|'env',platform:string,results:Result[]){
  const stages=mode==='all'?['CORE','ENVIRONMENT','INTEGRATION']:mode==='core'?['CORE']:['ENVIRONMENT'];
  const targets=platform==='both'?['android','ios']:[platform];
  const missingRequired:string[]=[];
  for(const stage of stages){
    const rows=results.filter(r=>r.stage===stage);
    if(!rows.length)missingRequired.push('Missing stage: '+stage);
    if(stage==='CORE')for(const name of requiredSystemHealthCore){
      const matches=rows.filter(r=>r.name===name);
      if(matches.length!==1||matches[0].status!=='PASS')missingRequired.push('Missing, duplicate or failed diagnostic CORE check: '+name);
    }
    if(stage==='INTEGRATION')for(const target of targets){
      const matches=rows.filter(r=>r.name===target);
      if(matches.length!==1)missingRequired.push('Missing or duplicate integration: '+target);
      else if(!matches[0].coverage)missingRequired.push('Missing integration coverage: '+target);
    }
    for(const r of rows){
      if(r.status==='NOT_TESTED')missingRequired.push(stage+': '+r.name+' not tested');
      if(r.coverage)missingRequired.push(...r.coverage.missingRequired);
    }
  }
  const optionalNotTested=results.flatMap(r=>r.coverage?.optionalNotTested||[]);
  const requiredChecksPassed=!missingRequired.length&&!results.some(r=>r.status==='FAIL'||r.status==='NOT_TESTED');
  return {requestedStages:stages,requestedTargets:targets,missingRequired,optionalNotTested,requiredChecksPassed};
}
