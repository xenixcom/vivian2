// Development candidate: checkpoint/API evidence is not full A-03 acceptance.
import type { TestAPI, TestCase } from '../test-api.ts';
import { config } from '../core/config.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { readEvents } from './a01.ts';
import { newEvents } from './a02.ts';
import { commandWindow, assessWindowDuration } from '../core/control-window.ts';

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
// Native Android diagnostics are scoped to the observed case, never to all prior logcat history.
function frameRecords(log: string) {
  const records: {raw:string;pid:string;message:string}[]=[];
  for(const raw of log.split(/\r?\n/)) {
    if(!/VIVIAN-Recorder\s*:\s*(?:pipeline_format|writer_end|session_finish|PCM buffer droppedBlocks|session_abort|session_limit)/.test(raw))continue;
    const m=raw.match(/^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+(\d+)\s+\d+\s+[A-Z]\s+VIVIAN-Recorder\s*:\s*(.+)$/);
    check(m,'invalid native diagnostic record');records.push({raw,pid:m[1],message:m[2]});
  }
  return records;
}
// Spec: accepted PCM must remain exact and ordered on the no-conversion path.
// The reference MUST come from an independent, controlled input boundary,
// never from the DUT output, writer counters or a reconstruction of Encoder.
export function verifyKnownAcceptedPCM({beforePause,afterResume,first,final,rate,channels}:{beforePause:Buffer;afterResume:Buffer;first:Buffer;final:Buffer;rate:number;channels:number}) {
  check(Buffer.isBuffer(beforePause)&&Buffer.isBuffer(afterResume)&&beforePause.length>0&&afterResume.length>0,'independent accepted PCM required');
  const align=channels*2;
  check([1,2].includes(channels)&&beforePause.length%align===0&&afterResume.length%align===0,'independent PCM frame alignment');
  check(pcm(first,rate,channels).equals(beforePause),'accepted pre-pause PCM differs');
  check(pcm(final,rate,channels).equals(Buffer.concat([beforePause,afterResume])),'accepted PCM lost, changed, duplicated or fabricated');
  return {referenceFrames:(beforePause.length+afterResume.length)/align,scope:'controlled_no_conversion_input'};
}
// DUT diagnostics are corroboration only. Never infer expected converted frames
// from the implementation's interpolation or rounding algorithm.
export function collectAndroidFrameDiagnostics(before:string,after:string,wav:{pausedFrames:number;finalFrames:number},uri:string) {
  const old=frameRecords(before), current=frameRecords(after);
  check(current.length>=old.length&&old.every((x,i)=>x.raw===current[i].raw),'native diagnostic history replaced or truncated');
  const fresh=current.slice(old.length);
  check(fresh.length===5&&fresh.every(x=>x.pid===fresh[0].pid),'expected exactly one native session with two segments');
  const format=(index:number,phase:string)=>{
    const m=fresh[index].message.match(/^pipeline_format phase=(start|resume) captureRate=(\d+) captureBits=(\d+) captureChannels=(\d+) outputRate=(\d+) outputBits=(\d+) outputChannels=(\d+)$/);
    check(m&&m[1]===phase,'missing native format diagnostic');
    const [rate,bits,channels,outputRate,outputBits,outputChannels]=m.slice(2).map(Number);
    check([rate,bits,channels,outputRate,outputBits,outputChannels].every(x=>Number.isSafeInteger(x)&&x>0),'invalid diagnostic format');
    return {rate,bits,channels,outputRate,outputBits,outputChannels};
  };
  const writer=(index:number)=>{
    const m=fresh[index].message.match(/^writer_end inputFrames=(\d+) outputFrames=(\d+) droppedBlocks=(\d+) sequenceGaps=(\d+)$/);
    check(m,'missing writer diagnostics');
    const [input,output,droppedBlocks,sequenceGaps]=m.slice(1).map(Number);
    check([input,output,droppedBlocks,sequenceGaps].every(x=>Number.isSafeInteger(x)&&x>=0),'invalid writer counts');return {input,output,droppedBlocks,sequenceGaps};
  };
  const a=format(0,'start'),w1=writer(1),b=format(2,'resume'),w2=writer(3);
  const finish=fresh[4].message.match(/^session_finish reason=(\S+) frames=(\d+) bytes=(\d+) uri=(.+)$/);
  check(finish,'missing native finalization diagnostic');
  const issues:string[]=[];
  if([a,b].some(f=>f.outputRate!==44100||f.outputBits!==16||f.outputChannels!==2))issues.push('reported_output_format_mismatch');
  if(!w1.input||!w2.input)issues.push('reported_empty_input_segment');
  if(w1.droppedBlocks||w2.droppedBlocks||w1.sequenceGaps||w2.sequenceGaps)issues.push('reported_drop_or_sequence_gap');
  if(finish[1]!=='stop'||finish[4]!==uri||Number(finish[2])!==wav.finalFrames||Number(finish[3])!==wav.finalFrames*4)issues.push('reported_finalization_mismatch');
  // No rate conversion: frame conservation is from the spec, not a DUT algorithm.
  // This is a consistency observation because the input counts are DUT-reported.
  const noRateConversion=a.rate===44100&&b.rate===44100;
  if(noRateConversion&&(wav.pausedFrames!==w1.input||wav.finalFrames!==w1.input+w2.input))issues.push('reported_same_rate_frame_mismatch');
  return {status:issues.length?'INCONSISTENT':'OBSERVED',source:'DUT_DIAGNOSTICS',acceptance:false,issues,formats:[a,b],writers:[w1,w2],reportedFinalFrames:Number(finish[2]),reportedFinalBytes:Number(finish[3]),rateConversion:noRateConversion?'none':'present',reportedInputDurationMs:1000*(w1.input/a.rate+w2.input/b.rate)};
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
  check(Number.isSafeInteger(frames)&&frames>0&&frames*4+44<=16_000_000,'invalid continuous stimulus duration');
  const wave=Buffer.alloc(frames*4),ramp=stimulusRate/50;
  for(let i=0;i<frames;i++){
    const gain=Math.min(1,i/ramp,(frames-1-i)/ramp);
    const v=Math.round(8192*gain*Math.sin(2*Math.PI*A03_CONTINUOUS_PLAN.frequencyHz*i/stimulusRate));
    wave.writeInt16LE(v,i*4);wave.writeInt16LE(v,i*4+2);
  }
  return a03Wav(wave);
}
export function a03Stimuli() {
  const tone=(hz:number)=>{
    const frames=stimulusRate*2, data=Buffer.alloc(frames*4), ramp=stimulusRate/50;
    for(let i=0;i<frames;i++){
      const gain=Math.min(1,i/ramp,(frames-1-i)/ramp);
      const value=Math.round(8192*gain*Math.sin(2*Math.PI*hz*i/stimulusRate));
      data.writeInt16LE(value,i*4);data.writeInt16LE(value,i*4+2);
    }
    return a03Wav(data);
  };
  return {before:tone(440),paused:tone(1760),after:tone(880)};
}
// Host-clock command brackets, not a measurement of the PCM input boundary.
// Freeze the reference before reading any DUT WAV. Retain the untimed comparison.
type HostInterval = {startMs:number;endMs:number};
type PlaybackInterval = HostInterval & {label:string};
export function a03HostReference(playback:PlaybackInterval[],pause:HostInterval,resume:HostInterval) {
  check(playback.length===3&&playback.map(p=>p.label).join(',')==='before,paused,after','invalid playback timeline');
  const [before,paused,after]=playback;
  const ordered=[before,pause,paused,resume,after].flatMap(p=>[p?.startMs,p?.endMs]);
  check(ordered.every((v,i)=>Number.isFinite(v)&&v>=0&&(i===0||v>=ordered[i-1])),'invalid host control ordering');
  const minMs=pause.startMs-before.endMs+after.startMs-resume.endMs;
  const maxMs=pause.endMs-before.endMs+after.startMs-resume.startMs;
  // Midpoint selected deterministically, independent of observed capture.
  const estimateMs=(minMs+maxMs)/2,frames=Math.round(estimateMs*stimulusRate/1000);
  const stimuli=a03Stimuli(),a=pcm(stimuli.before,stimulusRate,stimulusChannels),b=pcm(stimuli.after,stimulusRate,stimulusChannels);
  check(Number.isSafeInteger(frames)&&frames>=0&&a.length+b.length+frames*4+44<=16_000_000,'host reference exceeds archive limit');
  const reference=a03Wav(Buffer.concat([a,Buffer.alloc(frames*4),b]));
  return {reference,model:{source:'HOST_COMMAND_BRACKETS',acceptance:false,assumption:'playback command intervals bound control timing, not actual captured PCM',minMs,maxMs,estimateMs,frames,uncertaintyMs:maxMs-minMs}};
}
// Continuous-tone control brackets are frozen before any DUT WAV read.
// Playback command coverage is necessary, not proof of sustained SDK audio.
export function a03ContinuousWindow(t:{start:HostInterval;pause:HostInterval;resume:HostInterval;stop:HostInterval;playback:PlaybackInterval[]}) {
  check(t.playback.length===1&&t.playback[0].label==='continuous','invalid continuous playback');
  const values=[t.playback[0].startMs,t.start.startMs,t.start.endMs,t.pause.startMs,t.pause.endMs,t.resume.startMs,t.resume.endMs,t.stop.startMs,t.stop.endMs,t.playback[0].endMs];
  check(values.every((v,i)=>Number.isFinite(v)&&v>=0&&(i===0||v>=values[i-1])),'invalid continuous command ordering');
  const before=commandWindow(t.start,t.pause),after=commandWindow(t.resume,t.stop);
  return {source:'HOST_MONOTONIC_COMMAND_BRACKETS',acceptance:false,assumption:'Conditional on continuous active input; playback commands do not measure actual SDK acoustic onset or accepted PCM.',
    windows:{before,after,joined:{minMs:before.minMs+after.minMs,maxMs:before.maxMs+after.maxMs}}};
}
export function a03WindowAssessment(model:ReturnType<typeof a03ContinuousWindow>,acoustic:Record<string,unknown>) {
  const results:Record<string,unknown>={};
  const durationError='active audio length differs by >5% or 150ms';
  for(const label of ['before','after','joined'] as const)for(const channel of [0,1]){
    const key=`${label}-${channel}`,raw=acoustic[key] as any;
    if(!raw||!['PASS','PASS_WITH_WARNING','FAIL'].includes(raw.status)||!Array.isArray(raw.errors)||!Number.isFinite(raw.recorded?.activeDurationSec)||raw.recorded.activeDurationSec<0){results[key]={status:'UNAVAILABLE',acceptance:false};continue;}
    const timing=assessWindowDuration(raw.recorded.activeDurationSec*1000,model.windows[label]);
    const otherErrors=raw.errors.filter((e:unknown)=>e!==durationError);
    const status=otherErrors.length?'OTHER_ACOUSTIC_FAILURE':timing.relation==='OUTSIDE_ALL'?'OUTSIDE_CONTROL_WINDOW':
      raw.status==='FAIL'&&raw.errors.length===0?'UNAVAILABLE':raw.errors.includes(durationError)?
      (timing.insideCommandWindow?'NOMINAL_REFERENCE_MISMATCH_POSSIBLE':'TIMING_INDETERMINATE'):
      timing.relation==='AMBIGUOUS'?'TIMING_INDETERMINATE':'ORIGINAL_COMPARISON_WITHIN_LIMIT';
    results[key]={status,originalStatus:raw.status,originalErrors:raw.errors,otherErrors,timing,acceptance:false};
  }
  return {model,results,acceptance:false};
}
export function a03AcousticPairs(first:Buffer,final:Buffer) {
  const a=pcm(first,stimulusRate,stimulusChannels), b=pcm(final,stimulusRate,stimulusChannels);
  check(b.length>a.length&&b.subarray(0,a.length).equals(a),'acoustic split requires verified PCM prefix');
  const stimuli=a03Stimuli();
  return {before:{reference:stimuli.before,capture:first},after:{reference:stimuli.after,capture:a03Wav(b.subarray(a.length))},joined:{reference:a03Wav(Buffer.concat([pcm(stimuli.before,stimulusRate,stimulusChannels),pcm(stimuli.after,stimulusRate,stimulusChannels)])),capture:final}};
}
// Reuse the specification's audio.ts; do not derive a numerical oracle from the DUT.
export async function a03CompareAudio(api:TestAPI,report:string,first:Buffer,final:Buffer,timedReference?:Buffer,continuous=false) {
  const results:Record<string,unknown>={};
  const original=a03AcousticPairs(first,final);
  const tone=continuous?a03ContinuousTone(A03_CONTINUOUS_PLAN.recordingMs):a03Stimuli().before;
  const pairs=continuous?{
    before:{reference:tone,capture:first},
    after:{reference:tone,capture:original.after.capture},
    joined:{reference:a03Wav(Buffer.concat([pcm(tone,44100,2),pcm(tone,44100,2)])),capture:final}
  }:{...original,...(timedReference?{timed:{reference:timedReference,capture:final}}:{})};
  for(const [label,pair] of Object.entries(pairs)){
    const ref=`${report}/ref-${label}.wav`, captured=`${report}/segment-${label==='timed'?'joined':label}.wav`;
    writeFileSync(ref,pair.reference);
    if(label!=='timed')writeFileSync(captured,pair.capture);
    for(const channel of [0,1]){
      const name=`${label}-${channel}`;
      const r=await api.limit(api.audioAnalysisTimeout||60,['node','--experimental-strip-types','core/audio.ts','compare',ref,captured,'--channel',String(channel)],true,true);
      if(r.code!==0){results[name]={status:'UNAVAILABLE',exit:r.code,stderr:r.err?.toString()};continue;}
      try{const obj=JSON.parse(r.out.toString());check(['PASS','PASS_WITH_WARNING','FAIL'].includes(obj.status)&&obj.measurement,'invalid audio comparator result');results[name]=obj;}
      catch(e){results[name]={status:'UNAVAILABLE',error:String(e)};}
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
  const nativeLog=async()=>{const r=api.requireOK(await api.read_action('diagnostics.recorderFrames',true));check(!r.err?.length,'native diagnostic stderr');return r.out.toString();};
  let nativeBefore:string|undefined;
  let diagnosticError:string|undefined;
  if(api.platform==='android'){try{nativeBefore=await nativeLog();}catch(e){diagnosticError=String(e);}}
  if(nativeBefore!==undefined)writeFileSync(`${report}/native-before.log`,nativeBefore);
  // Diagnostic experiment only: continuous tone across both ten-second recording windows.
  // All control timings are predeclared; no adjustment based on recorded output.
  const source=a03ContinuousTone(A03_CONTINUOUS_PLAN.playbackMs);
  writeFileSync(`reports/${api.platform}/a03-stimulus-before.wav`,source);
  // Existing archive slot retains the exact single stimulus, including paused interval.
  writeFileSync(`${report}/paused-stimulus.wav`,source);
  const playback:{label:string;startMs:number;endMs:number;startedAt:string}[]=[];
  const startedAt=new Date().toISOString(),startMs=performance.now();
  let done=false,playError:unknown;
  const player=api.run('test.audio.before').then(()=>{done=true;},e=>{done=true;playError=e;}).finally(()=>{
    playback.push({label:'continuous',startMs,endMs:performance.now(),startedAt});
    writeFileSync(`${report}/playback.json`,JSON.stringify(playback));
  });
  const transition=async(action:'start'|'pause'|'resume'|'stop')=>{
    const startMs=performance.now();
    await api.run(action==='stop'?'audio.stop':`test.${action}`);
    await awaitFresh(api,report,baseline,`${action}_resolved`);
    return {startMs,endMs:performance.now()};
  };
  let start:HostInterval,pause:HostInterval,resume:HostInterval,stop:HostInterval;
  try{
    await api.sleep(A03_CONTINUOUS_PLAN.leadMs);
    check(!done,'continuous playback ended before start');
    start=await transition('start');
    await api.sleep(A03_CONTINUOUS_PLAN.recordingMs);
    check(!done,'continuous playback ended before pause');
    pause=await transition('pause');
    await api.sleep(A03_CONTINUOUS_PLAN.pausedMs);
    check(!done,'continuous playback ended before resume');
    resume=await transition('resume');
    await api.sleep(A03_CONTINUOUS_PLAN.recordingMs);
    check(!done,'continuous playback ended before stop');
    stop=await transition('stop');
    await awaitFresh(api,report,baseline,'wav_saved');
    check(!done,'continuous playback ended before stop acknowledgement');
  } finally {await player;}
  if(playError)throw playError;
  const hostTiming={source:'CONTINUOUS_PLAYBACK_COMMAND_BRACKETS',acceptance:false,stimulusHz:A03_CONTINUOUS_PLAN.frequencyHz,stimulusMs:A03_CONTINUOUS_PLAN.playbackMs,plannedRecordingMs:A03_CONTINUOUS_PLAN.recordingMs,plannedPausedMs:A03_CONTINUOUS_PLAN.pausedMs,start:start!,pause:pause!,resume:resume!,stop:stop!,playback};
  writeFileSync(`${report}/host-timing.json`,JSON.stringify(hostTiming));
  let controlWindow:ReturnType<typeof a03ContinuousWindow>|undefined,windowError:string|undefined;
  try{controlWindow=a03ContinuousWindow(hostTiming);}catch(e){windowError=String(e);}
  writeFileSync(`${report}/control-window.json`,JSON.stringify(controlWindow?{model:controlWindow,acceptance:false}:{status:'UNAVAILABLE',error:windowError,acceptance:false}));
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
  let segmentEvidence;
  if(nativeBefore!==undefined){try{const after=await nativeLog();writeFileSync(`${report}/native-after.log`,after);segmentEvidence=collectAndroidFrameDiagnostics(nativeBefore,after,result,fresh.find(e=>e.event==='data')!.value.uri);writeFileSync(`${report}/segment-frames.json`,JSON.stringify(segmentEvidence));}catch(e){diagnosticError=String(e);}}
  const acoustic=await a03CompareAudio(api,report,first,final,undefined,true);
  writeFileSync(`${report}/acoustic.json`,JSON.stringify(acoustic));
  const windowAssessment=controlWindow?a03WindowAssessment(controlWindow,acoustic):{status:'UNAVAILABLE',error:windowError,acceptance:false};
  writeFileSync(`${report}/control-window.json`,JSON.stringify(windowAssessment));
  api.log(`[A-03] acoustic development results: ${JSON.stringify(Object.fromEntries(Object.entries(acoustic).map(([k,v])=>[k,(v as any).status])))}\n`);
  // Do not certify all accepted frames or the absence of post-Resume fake fill
  // using only committed-prefix/size evidence. Keep this development gate closed.
  writeFileSync(`${report}/evidence.json`,JSON.stringify({schema:1,case:'A-03',status:'INCOMPLETE',diagnosticMode:'CONTINUOUS_440HZ',checkpointGate:'PASS',missing:['independent_live_accepted_pcm_reference','live_no_makeup_verification'],diagnosticError,acousticStatuses:Object.fromEntries(Object.entries(acoustic).map(([k,v])=>[k,(v as any).status])),required:['events.jsonl','pause-first.wav','pause-second.wav','capture.wav','playback.json','host-timing.json','control-window.json','paused-stimulus.wav','ref-before.wav','ref-after.wav','ref-joined.wav','segment-before.wav','segment-after.wav','segment-joined.wav','acoustic.json',...(segmentEvidence?['native-before.log','native-after.log','segment-frames.json']:[])],result,segmentEvidence}));
  api.log(`[A-03] checkpoint gate verified: ${JSON.stringify(result)}\n`);
  return {deferredFailure:'A-03: checkpoint gate passed; independent live continuity/no-makeup evidence pending (DUT diagnostics are not acceptance)'};
}}]} satisfies TestCase;
