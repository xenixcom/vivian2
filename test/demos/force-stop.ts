import type { TestCase } from '../test-api.ts';
export default {id:'force-stop',steps:[
  ...[1,2].map(n=>({order:n===1?50:90,async run(api: Parameters<TestCase['steps'][number]['run']>[0]){
    const {platform,run,wait_pid,count,wait_event,sleep,pass}=api;
    await run('app.start');
    if(platform==='android')await wait_pid('running');else await sleep(1000);
    await run('fault.stop');
    if(platform==='android')await wait_pid('stopped');
    const before=await count('capture_started');await run('app.start');await wait_event('capture_started',before);
    if(platform==='android')pass(`Force-stop/relaunch ${n}`);else pass(`iOS terminate/relaunch ${n} (PID not independently verified)`);
  }})),
  {order:96,platforms:['ios'],async run({say,caseIds}){if(caseIds.has('mic-permission'))say('[NOT_TESTED] iOS microphone permission effect; process PID effect');else say('[NOT_TESTED] iOS process PID effect');}}
]} satisfies TestCase;
