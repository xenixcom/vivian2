import type { TestCase } from '../test-api.ts';
import * as fs from 'node:fs';
export default {id:'incoming-call',steps:[
  ...[1,2].map(n=>({order:n===1?100:110,platforms:['android'] as const,async run(api: Parameters<TestCase['steps'][number]['run']>[0]){
    const {run,count,wait_event,setCallActive,wait_call_state,sleep,log,events,pass}=api;let before:number;
    await run('fault.stop');before=await count('capture_started');await run('app.start');await wait_event('capture_started',before);const before_bg=await count('background_stop'),before_finish=await count('capture_finished');setCallActive(true);await run('telephony.call');await wait_call_state(1);await sleep(2000);await run('telephony.cancel');await wait_call_state(0);setCallActive(false);log(`[CALL] cycle=${n} background_events=${await count('background_stop')-before_bg} finished_events=${await count('capture_finished')-before_finish}\n`);const e=await events();fs.writeFileSync(`reports/android/call-events-${n}.log`,e?e.split('\n').slice(-25).join('\n')+'\n':'');pass(`Incoming call ring/cancel ${n} (system RINGING -> IDLE; App effects in run.log)`);
  }})),
  {order:120,platforms:['android'],async run({say}){say('[NOT_TESTED] Recorder interruption handling (standalone fixture only)');}},
  {order:12,platforms:['ios'],async run({say}){say('[NOT_TESTED] iOS simulated incoming call: no supported simctl GSM command');}}
]} satisfies TestCase;
