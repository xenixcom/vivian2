// A-03 (§15.1): Pause excludes PCM time, accepted audio continues, no pause makeup.
import type { TestAPI, TestCase } from '../test-api.ts';
import { config } from '../core/config.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { readEvents } from './a01.ts';
import { newEvents } from './a02.ts';

type Event = Awaited<ReturnType<typeof readEvents>>['events'][number];
const errors = new Set(['error','command_error','entry_error','evidence_error']);
function check(ok: unknown, detail: string): asserts ok { if (!ok) throw Error(`A-03: ${detail}`); }
function pcm(wav: Buffer, rate: number, channels: number) {
  check(Buffer.isBuffer(wav) && wav.length > 44, 'nonempty WAV required');
  check(wav.toString('ascii',0,4)==='RIFF' && wav.toString('ascii',8,16)==='WAVEfmt ' && wav.toString('ascii',36,40)==='data', 'unexpected WAV layout');
  check(Number.isSafeInteger(rate) && rate > 0 && [1,2].includes(channels), 'invalid target format');
  const align=channels*2;
  check(wav.readUInt32LE(16)===16 && wav.readUInt16LE(20)===1 && wav.readUInt16LE(34)===16 && wav.readUInt32LE(24)===rate && wav.readUInt16LE(22)===channels && wav.readUInt16LE(32)===align && wav.readUInt32LE(28)===rate*align,'PCM16 format mismatch');
  check(wav.readUInt32LE(4)===wav.length-8 && wav.readUInt32LE(40)===wav.length-44 && (wav.length-44)%align===0,'invalid checkpoint lengths');
  return wav.subarray(44);
}
export function verifyPausedOutput({first,second,final,pausedMs,rate,channels,data}:{first:Buffer;second:Buffer;final:Buffer;pausedMs:number;rate:number;channels:number;data:any}) {
  check(Number.isFinite(pausedMs) && pausedMs>=2000,'pause observation shorter than 2s');
  const a=pcm(first,rate,channels), b=pcm(second,rate,channels), c=pcm(final,rate,channels);
  check(first.equals(second),'paused WAV changed');
  check(c.length>b.length,'no new PCM after Resume');
  check(c.subarray(0,a.length).equals(a),'previously committed PCM changed');
  const frames=c.length/(channels*2),duration=Math.floor(frames*1000/rate);
  check(data && data.size===final.length && data.sampleRate===rate && data.channelCount===channels && data.sampleSize===16 && data.duration===duration,'data metadata mismatch');
  return {pausedFrames:a.length/(channels*2),resumedAdditionalFrames:(c.length-a.length)/(channels*2),finalFrames:frames,duration};
}
export function verifyPauseEvents(events: Event[], first: Buffer, second: Buffer, final: Buffer) {
  check(!events.some(e=>errors.has(e.event)), 'error event');
  const one=(name:string)=>{const found=events.filter(e=>e.event===name);check(found.length===1,`expected one ${name}`);return found[0];};
  const commands=events.filter(e=>e.event==='command');
  check(JSON.stringify(commands.map(e=>e.value))==='["start","pause","resume","stop"]','unexpected command sequence');
  const start=one('start_resolved'),pause=one('pause_resolved'),before=one('resume_before'),resume=one('resume_resolved'),stop=one('stop_resolved'),data=one('data'),saved=one('wav_saved');
  const ordered=[commands[0],start,commands[1],pause,commands[2],before,resume,commands[3]];
  check(ordered.every((e,i)=>i===0||events.indexOf(e)>events.indexOf(ordered[i-1])) && [stop,data,saved].every(e=>events.indexOf(e)>events.indexOf(commands[3])) && events.indexOf(saved)>events.indexOf(data),'invalid event order');
  check(start.value?.state?.state==='recording' && pause.value?.state?.state==='paused' && pause.value?.returnedVoid===true && before.value?.state?.state==='paused' && resume.value?.state?.state==='recording' && resume.value?.returnedVoid===true && stop.value?.state?.state==='idle' && stop.value?.returnedVoid===true,'state or return mismatch');
  const a=pause.value?.snapshot,b=before.value?.snapshot;
  check(typeof a?.name==='string' && a.name.endsWith('.wav') && !a.name.includes('/') && a.name===b?.name && a.size===first.length && b.size===second.length,'snapshot identity or size mismatch');
  const uri=data.value?.uri;
  check(typeof uri==='string' && uri.endsWith('/'+a.name) && saved.value?.uri===uri && saved.value?.size===final.length,'delivered file identity mismatch');
  const q=start.value?.options?.input?.quality,r=resume.value?.options?.input?.quality;
  check(q?.sampleRate===44100 && q.channelCount===2 && r?.sampleRate===q.sampleRate && r?.channelCount===q.channelCount,'medium output format changed');
  return verifyPausedOutput({first,second,final,pausedMs:before.value.observedMs,rate:q.sampleRate,channels:q.channelCount,data:data.value});
}

// Public, deterministic diagnostic stimuli; not replacements for the private formal fixtures.
const stimulusRate=44100, stimulusChannels=2;
// Twenty seconds of nominal recorded audio, with a separate five-second pause.
export const A03_CONTINUOUS_PLAN=Object.freeze({recordingMs:10_000,pausedMs:5000,playbackMs:32_000,leadMs:1000,frequencyHz:440});
export function a03Wav(data:Buffer) {
  check(data.length>0&&data.length%4===0,'invalid stimulus PCM');
  const h=Buffer.alloc(44);h.write('RIFF',0);h.writeUInt32LE(data.length+36,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);h.writeUInt16LE(stimulusChannels,22);h.writeUInt32LE(stimulusRate,24);h.writeUInt32LE(stimulusRate*4,28);h.writeUInt16LE(4,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(data.length,40);return Buffer.concat([h,data]);
}
// Fixed source/reference duration, independent of all DUT output and timings.
export function a03ContinuousTone(durationMs:number) {
  const frames=stimulusRate*durationMs/1000;
  check(Number.isSafeInteger(frames)&&frames>0,'invalid continuous stimulus duration');
  const wave=Buffer.alloc(frames*4),ramp=stimulusRate/50;
  for(let i=0;i<frames;i++){
    const gain=Math.min(1,i/ramp,(frames-1-i)/ramp);
    const v=Math.round(8192*gain*Math.sin(2*Math.PI*A03_CONTINUOUS_PLAN.frequencyHz*i/stimulusRate));
    wave.writeInt16LE(v,i*4);wave.writeInt16LE(v,i*4+2);
  }
  return a03Wav(wave);
}

/** Existing relative acoustic comparator; no exact external PCM identity or timing compensation. */
export async function a03CompareAudio(api:TestAPI,report:string,first:Buffer,final:Buffer,prepareMs=0) {
  const a=pcm(first,stimulusRate,stimulusChannels), b=pcm(final,stimulusRate,stimulusChannels);
  check(b.length>a.length&&b.subarray(0,a.length).equals(a),'acoustic split requires verified PCM prefix');
  const tone=a03ContinuousTone(A03_CONTINUOUS_PLAN.recordingMs);
  // Fixed, predeclared preparation interval; never locate or trim observed silence.
  // Original checkpoint and final WAV remain untouched and are verified first.
  const preparationBytes=stimulusRate*prepareMs/1000*stimulusChannels*2;
  check(Number.isSafeInteger(preparationBytes)&&preparationBytes>=0&&preparationBytes<a.length,'invalid preparation interval');
  const pairs={
    before:{reference:tone,capture:prepareMs?a03Wav(a.subarray(preparationBytes)):first},
    after:{reference:tone,capture:a03Wav(b.subarray(a.length))},
    joined:{reference:a03Wav(Buffer.concat([pcm(tone,44100,2),pcm(tone,44100,2)])),capture:prepareMs?a03Wav(b.subarray(preparationBytes)):final}
  };
  const results:Record<string,{status:string;[key:string]:unknown}>={};
  for(const [label,pair] of Object.entries(pairs)){
    const ref=`${report}/ref-${label}.wav`, captured=`${report}/segment-${label}.wav`;
    writeFileSync(ref,pair.reference);
    writeFileSync(captured,pair.capture);
    for(const channel of [0,1]){
      const name=`${label}-${channel}`;
      const r=await api.limit(api.audioAnalysisTimeout||60,['node','--experimental-strip-types','core/audio.ts','compare',ref,captured,'--channel',String(channel)],true,true);
      if(r.code!==0){results[name]={status:'NOT_TESTED',exit:r.code,stderr:r.err?.toString()};continue;}
      try{
        const obj=JSON.parse(r.out.toString());
        check(['PASS','PASS_WITH_WARNING','FAIL'].includes(obj.status)&&obj.measurement,'invalid audio comparator result');
        results[name]=obj;
      }catch(e){results[name]={status:'NOT_TESTED',error:String(e)};}
    }
  }
  return results;
}
async function awaitFresh(api:TestAPI,report:string,baseline:Event[],name:string) {
  for(let i=0;i<config.polling.appEvent.maxAttempts;i++) {
    const r=await readEvents(api,report);
    if(r.failure==='invalid_output') api.fail('A-03: invalid event output');
    if(!r.failure&&!r.exitCode){const fresh=newEvents(baseline,r.events);if(fresh.some(e=>errors.has(e.event)))api.fail('A-03: error event');if(fresh.some(e=>e.event===name))return r.events;}
    if(i+1<config.polling.appEvent.maxAttempts)await api.sleep(config.polling.appEvent.intervalMs);
  }
  return api.fail(`A-03: no ${name} event`);
}
export default {id:'A-03',steps:[{order:30,async run(api){
  if(process.env.VIVIAN_TEST_TARGET!=='1')api.fail('Use ./run test to select Vivian');
  const report=mkdtempSync(`reports/${api.platform}/a03-`);
  api.log(`[A-03] evidence: ${report}\n`);
  let baseline:Event[];
  if(api.caseIds.has('A-01')||api.caseIds.has('A-02')) {
    const r=await readEvents(api,report);
    if(r.failure||r.exitCode||!r.events.some(e=>e.event===(api.caseIds.has('A-02')?'cancel_observed':'stop_resolved')))api.fail('A-03: prior case evidence missing');
    baseline=r.events;
  } else {await api.run('app.start');if(api.platform==='android')await api.wait_pid('running');baseline=await awaitFresh(api,report,[],'ready');}

  // iOS initial route preparation is outside the 10/5/10 observation interval.
  const prepareMs=api.platform==='ios'?5000:0;
  const plan=prepareMs?{...A03_CONTINUOUS_PLAN,playbackMs:40_000,prepareMs}:A03_CONTINUOUS_PLAN;
  const source=a03ContinuousTone(plan.playbackMs);
  writeFileSync(`reports/${api.platform}/a03-stimulus-before.wav`,source);
  writeFileSync(`${report}/stimulus.wav`,source);
  // iOS follows the proven A-01 order: activate recording before host playback.
  // Keep the accepted Android playback lead and operation order unchanged.
  if(api.platform==='ios'){await api.run('test.start');await awaitFresh(api,report,baseline,'start_resolved');}
  let done=false,playError:unknown;
  const player=api.run('test.audio.before').then(()=>{done=true;},e=>{done=true;playError=e;});
  try{
    if(api.platform!=='ios'){
      await api.sleep(plan.leadMs);
      check(!done,'continuous playback ended before start');
      await api.run('test.start');await awaitFresh(api,report,baseline,'start_resolved');
    }
    if(prepareMs) await api.sleep(prepareMs);
    await api.sleep(plan.recordingMs);
    check(!done,'continuous playback ended before pause');
    await api.run('test.pause');await awaitFresh(api,report,baseline,'pause_resolved');
    await api.sleep(plan.pausedMs);
    check(!done,'continuous playback ended before resume');
    await api.run('test.resume');await awaitFresh(api,report,baseline,'resume_resolved');
    await api.sleep(plan.recordingMs);
    check(!done,'continuous playback ended before stop');
    await api.run('audio.stop');await awaitFresh(api,report,baseline,'stop_resolved');
    await awaitFresh(api,report,baseline,'wav_saved');
    check(!done,'continuous playback ended before stop acknowledgement');
  }finally{await player;}
  if(playError)throw playError;
  // Preserve each successful read before another command can fail.
  const first=api.requireOK(await api.read_action('fixture.pauseFirst')).out;
  writeFileSync(`${report}/pause-first.wav`,first);
  const second=api.requireOK(await api.read_action('fixture.pauseSecond')).out;
  writeFileSync(`${report}/pause-second.wav`,second);
  const final=api.requireOK(await api.read_action('fixture.wav')).out;
  writeFileSync(`${report}/capture.wav`,final);
  const r=await readEvents(api,report);if(r.failure||r.exitCode)api.fail('A-03: final event read failed');
  const fresh=newEvents(baseline,r.events);
  const result=verifyPauseEvents(fresh,first,second,final);

  const acoustic=await a03CompareAudio(api,report,first,final,prepareMs);
  writeFileSync(`${report}/acoustic.json`,JSON.stringify(acoustic));
  const statuses=Object.fromEntries(Object.entries(acoustic).map(([k,v])=>[k,v.status]));
  // A full paused interval in the raw output cannot be excused by trimming silent edges.
  // This is a check of this particular stimulus plan, not an extra Q-03 tolerance.
  // If the test ran too long, the duration alone does not diagnose a product defect.
  const rawDurationBelowNominalTotal=result.duration<prepareMs+2*plan.recordingMs+plan.pausedMs;
  const status=Object.values(statuses).includes('FAIL')?'FAIL':
    Object.keys(statuses).length!==6||Object.values(statuses).includes('NOT_TESTED')||!rawDurationBelowNominalTotal?'NOT_TESTED':
    Object.values(statuses).includes('PASS_WITH_WARNING')?'PASS_WITH_WARNING':'PASS';
  // The independently controlled module tests cover exact admitted PCM, not OS loopback.
  const required=['events.jsonl','pause-first.wav','pause-second.wav','capture.wav','stimulus.wav','ref-before.wav','ref-after.wav','ref-joined.wav','segment-before.wav','segment-after.wav','segment-joined.wav','acoustic.json'];
  writeFileSync(`${report}/evidence.json`,JSON.stringify({schema:1,case:'A-03',status:status==='NOT_TESTED'?'INCOMPLETE':status,
    verdict:status,checkpointGate:'PASS',result,plan,rawDurationBelowNominalTotal,acousticStatuses:statuses,required}));
  if(status==='FAIL')api.fail('A-03: relative acoustic comparison failed');
  if(status==='NOT_TESTED'){api.say('[NOT_TESTED] A-03: acoustic or pause-exclusion evidence insufficient');api.fail('A-03: test did not establish all required evidence');}
  if(status==='PASS_WITH_WARNING')api.say('[PASS+WARNING] A-03: checkpoint, continuation and pause exclusion verified; acoustic warning');
  else api.pass('A-03: checkpoint, continuation and pause exclusion verified');
}}]} satisfies TestCase;
