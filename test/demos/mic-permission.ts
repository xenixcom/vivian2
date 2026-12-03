import type { TestCase } from '../test-api.ts';
export default {id:'mic-permission',prepareStandalone:async api=>{if(!api.caseIds.has('audio-loopback'))await api.startCapture();},steps:[
  ...[1,2].map(n=>({order:n===1?40:80,async run(api: Parameters<TestCase['steps'][number]['run']>[0]){
    const {platform,run,read_action,text,fail,pass}=api;
    if(n===2 && api.selected==='mic-permission')await api.startCapture();
    await run('permission.revoke');
    if(platform==='android'){let r=await read_action('permission.state');if(r.code || !text(r).includes('android.permission.RECORD_AUDIO: granted=false'))fail('Mic revoke not reflected');}
    await run('permission.grant');
    if(platform==='android'){let r=await read_action('permission.state');if(r.code || !text(r).includes('android.permission.RECORD_AUDIO: granted=true'))fail('Mic grant not reflected');pass(`Mic revoke/grant ${n}`);}
    else pass(`iOS permission commands ${n} (effect not independently verified)`);
  }})),
  {order:95,platforms:['ios'],async run({say,caseIds}){if(!caseIds.has('force-stop'))say('[NOT_TESTED] iOS microphone permission effect');}}
]} satisfies TestCase;
