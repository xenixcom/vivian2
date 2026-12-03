import type { TestCase } from '../test-api.ts';
export default {id:'screen',prepareStandalone:async api=>{if(!api.caseIds.has('audio-loopback')&&api.platform==='android')await api.startCapture();},steps:[
  ...[1,2].map(n=>({order:n===1?30:70,platforms:['android'] as const,async run(api: Parameters<TestCase['steps'][number]['run']>[0]){
    const {run,wait_power,pass}=api;
    await run('screen.off');await wait_power('Asleep');await run('screen.on');await wait_power('Awake');pass(`Screen off/on ${n}`);
  }})),
  {order:13,platforms:['ios'],async run({say,caseIds}){if(!caseIds.has('app-switch'))say('[NOT_TESTED] iOS screen: no simctl readback');}}
]} satisfies TestCase;
