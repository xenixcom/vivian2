import type { TestCase } from '../test-api.ts';
export default {id:'cpu-load',prepareStandalone:async api=>{if(!api.caseIds.has('audio-loopback')&&api.platform==='android')await api.startCapture();},steps:[
  {order:130,platforms:['android'],async run({run}){await run('fault.cpu');}}
]} satisfies TestCase;
