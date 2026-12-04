import type { TestCase } from '../test-api.ts';
import * as fs from 'node:fs';
export default {id:'audio-loopback',steps:[{order:10,async run(api){
  const {platform,log,say,pass,limit,text,requireOK,run,read_action,count,wait_event,sleep,dateStamp}=api;
  let before=await count('capture_started');await run('app.start');await wait_event('capture_started',before);
  await sleep(800);await run('audio.play');before=await count('stop_requested');const finished=await count('capture_finished');await run('audio.stop');await wait_event('stop_requested',before);await wait_event('capture_finished',finished);
  const wav=await read_action('fixture.wav');fs.writeFileSync(`reports/${platform}/capture.wav`,wav.out);requireOK(wav);
  const audio=await limit(api.audioAnalysisTimeout,['node','--experimental-strip-types','core/audio.ts','check','core/assets/tone.wav',`reports/${platform}/capture.wav`],true);const audio_result=text(audio),audio_ok=audio.code===0;log(audio_result+'\n');
  if(audio_ok){if(audio_result.includes('"status": "PASS_WITH_WARNING"'))say('[PASS+WARNING] Audio loopback (details in run.log)');else pass('Audio loopback');}else{fs.copyFileSync(`reports/${platform}/capture.wav`,`reports/${platform}/capture_failed_${dateStamp()}.wav`);say('[FAIL] Audio loopback (WAV archived for inspection)');}
  const {observeMiniTestLoopback}=await import('../core/session.ts');
  await observeMiniTestLoopback(wav.out,audio_ok?(audio_result.includes('"status": "PASS_WITH_WARNING"')?'PASS_WITH_WARNING':'PASS'):'FAIL');
  if(!audio_ok)return {deferredFailure:'Audio check failed; all available control steps completed'};
}}]} satisfies TestCase;
