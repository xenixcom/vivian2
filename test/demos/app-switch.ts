import type { TestCase } from '../test-api.ts';
export default {id:'app-switch',prepareStandalone:async api=>{if(!api.caseIds.has('audio-loopback')&&api.platform==='android')await api.startCapture();},steps:[
  ...[1,2].map(n=>({order:n===1?20:60,platforms:['android'] as const,async run(api: Parameters<TestCase['steps'][number]['run']>[0]){
    const {count,run,wait_event,pass}=api;let before:number;
    before=await count('background_stop');await run(n===1?'lifecycle.home':'lifecycle.settings');await wait_event('background_stop',before);before=await count('foreground_resume');await run('app.start');await wait_event('foreground_resume',before);pass(`App switch ${n} (${n===1?'Home':'Settings'} -> MiniTest)`);
  }})),
  {order:11,platforms:['ios'],async run({say}){say('[NOT_TESTED] iOS Home/screen/app switching: no simctl readback');}}
]} satisfies TestCase;
