export type Status='PASS'|'PASS_WITH_WARNING'|'FAIL'|'NOT_TESTED';
export type Result={stage:string;name:string;status:Status;detail?:string;exitCode?:number;warnings?:string[];notTested?:string[];testStatus?:Status;cleanupStatus?:'PASS'|'FAIL';sessionStatus?:Status};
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
