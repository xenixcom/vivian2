import {test} from 'node:test';
import assert from 'node:assert/strict';
import {verifyPausedOutput} from '../tests/a03.ts';
function wav(samples, rate=44100, channels=2){const d=Buffer.alloc(44+samples.length*2);d.write('RIFF',0);d.writeUInt32LE(d.length-8,4);d.write('WAVEfmt ',8);d.writeUInt32LE(16,16);d.writeUInt16LE(1,20);d.writeUInt16LE(channels,22);d.writeUInt32LE(rate,24);d.writeUInt32LE(rate*channels*2,28);d.writeUInt16LE(channels*2,32);d.writeUInt16LE(16,34);d.write('data',36);d.writeUInt32LE(d.length-44,40);samples.forEach((s,i)=>d.writeInt16LE(s,44+i*2));return d;}
const valid=()=>{const first=wav([1,-2,3,-4]);const final=wav([1,-2,3,-4,5,-6]);return {first,second:Buffer.from(first),final,pausedMs:2000,rate:44100,channels:2,data:{size:final.length,sampleRate:44100,channelCount:2,sampleSize:16,duration:0}}};
test('unchanged checkpoint and exact committed PCM prefix',()=>assert.deepEqual(verifyPausedOutput(valid()),{pausedFrames:2,resumedAdditionalFrames:1,finalFrames:3,duration:0}));
for(const [label,mutate] of [
 ['short pause',x=>x.pausedMs=1999],['missing pause time',x=>x.pausedMs=NaN],['empty checkpoint',x=>x.first=wav([])],['growing paused file',x=>x.second=wav([1,-2,3,-4,0,0])],['same-size changed PCM',x=>x.second[44]^=1],['stale header',x=>x.second.writeUInt32LE(0,40)],['changed prefix',x=>x.final[44]^=1],['no resumed frames',x=>x.final=Buffer.from(x.first)],['changed output rate',x=>x.final=wav([1,-2,3,-4,5,-6],48000)],['duration counts wall time',x=>x.data.duration=2000],['wrong channel metadata',x=>x.data.channelCount=1],['wrong data size',x=>x.data.size++],['truncated frame',x=>x.final=x.final.subarray(0,x.final.length-1)]
])test(`reject ${label}`,()=>{const x=valid();mutate(x);assert.throws(()=>verifyPausedOutput(x));});
import {verifyPauseEvents} from '../tests/a03.ts';
import {resolve} from '../core/commands.ts';
const e=(event,value)=>({event,at:1,value});
const state=state=>({state});
function eventsFixture(){const x=valid(),q={input:{quality:{sampleRate:44100,channelCount:2}}},snapshot={name:'same.wav',size:x.first.length},uri='file:///cache/recorder/same.wav';return {...x,events:[e('command','start'),e('start_resolved',{state:state('recording'),options:q}),e('command','pause'),e('pause_resolved',{state:state('paused'),returnedVoid:true,snapshot}),e('command','resume'),e('resume_before',{state:state('paused'),observedMs:2000,snapshot:{...snapshot}}),e('resume_resolved',{state:state('recording'),returnedVoid:true,options:structuredClone(q)}),e('command','stop'),e('data',{...x.data,uri}),e('stop_resolved',{state:state('idle'),returnedVoid:true}),e('wav_saved',{uri,size:x.final.length})]};}
const verify=x=>verifyPauseEvents(x.events,x.first,x.second,x.final);
test('positive event and checkpoint gate',()=>assert.equal(verify(eventsFixture()).finalFrames,3));
for(const [label,mutate] of [
 ['error',x=>x.events.push(e('error',{}))],['extra data',x=>x.events.push(x.events[8])],['premature data',x=>x.events.splice(3,0,x.events.splice(8,1)[0])],['changed command',x=>x.events[4].value='start'],['short pause',x=>x.events[5].value.observedMs=1999],['wrong pause state',x=>x.events[3].value.state=state('recording')],['resume return value',x=>x.events[6].value.returnedVoid=false],['changed identity',x=>x.events[5].value.snapshot.name='other.wav'],['wrong snapshot bytes',x=>x.events[5].value.snapshot.size++],['different delivered file',x=>x.events[8].value.uri='file:///cache/other.wav'],['resume format change',x=>x.events[6].value.options.input.quality.sampleRate=48000],['missing saved event',x=>x.events.pop()]
])test(`reject event ${label}`,()=>{const x=eventsFixture();mutate(x);assert.throws(()=>verify(x),/A-03:/);});
test('product mappings only; original A01/A02 mappings unchanged',()=>{const old=process.env.VIVIAN_TEST_TARGET;const c={host:'linux',platform:'android',emulator:'emulator',id:'emulator-5554',AVD:'test',APP:'io.labx.vivian',gradle:'gradle',appdata:'/fixture'};try{process.env.VIVIAN_TEST_TARGET='1';for(const op of ['pause','resume']){assert.deepEqual(resolve(`test.${op}`,c).argv,['adb','-s','emulator-5554','shell','run-as','io.labx.vivian','touch',`files/vivian-test/${op}.request`]);assert.deepEqual(resolve(`test.${op}`,{...c,host:'darwin',platform:'ios'}).argv,['touch',`/fixture/Documents/vivian-test/${op}.request`]);}assert.deepEqual(resolve('fixture.pauseFirst',c).argv,['adb','-s','emulator-5554','exec-out','run-as','io.labx.vivian','cat','files/vivian-test/pause-first.wav']);assert.deepEqual(resolve('fixture.pauseSecond',{...c,host:'darwin',platform:'ios'}).argv,['cat','/fixture/Documents/vivian-test/pause-second.wav']);assert.deepEqual(resolve('audio.stop',c).argv,['adb','-s','emulator-5554','shell','run-as','io.labx.vivian','touch','files/vivian-test/stop.request']);assert.deepEqual(resolve('test.cancel',c).argv,['adb','-s','emulator-5554','shell','run-as','io.labx.vivian','touch','files/vivian-test/cancel.request']);for(const action of ['test.pause','test.resume','fixture.pauseFirst','fixture.pauseSecond']){assert.throws(()=>resolve(action,{...c,APP:'io.labx.minitools.probe'}),/UNSUPPORTED/);}delete process.env.VIVIAN_TEST_TARGET;assert.throws(()=>resolve('test.pause',c),/UNSUPPORTED/);}finally{if(old===undefined)delete process.env.VIVIAN_TEST_TARGET;else process.env.VIVIAN_TEST_TARGET=old;}});

import {verifyKnownAcceptedPCM,collectAndroidFrameDiagnostics} from '../tests/a03.ts';
const reference=()=>({beforePause:Buffer.from([1,0,2,0,3,0,4,0]),afterResume:Buffer.from([5,0,6,0]),first:wav([1,2,3,4]),final:wav([1,2,3,4,5,6]),rate:44100,channels:2});
test('independent known input exact no-conversion continuation',()=>assert.equal(verifyKnownAcceptedPCM(reference()).referenceFrames,3));
for(const [label,mutate] of [
 ['missing independent input',x=>x.afterResume=Buffer.alloc(0)],['lost accepted sample',x=>x.final=wav([1,2,3,4])],['fabricated silence of same length',x=>x.final=wav([1,2,3,4,0,0])],['same-length substituted content',x=>x.final=wav([1,2,3,4,9,9])],['duplicate accepted PCM',x=>x.final=wav([1,2,3,4,5,6,5,6])],['wrong order',x=>x.final=wav([1,2,3,4,6,5])],['fake paused frames',x=>x.final=wav([1,2,3,4,0,0,5,6])],['prior committed content changed',x=>x.first=wav([1,2,3,8])]
])test(`independent reference rejects ${label}`,()=>{const x=reference();mutate(x);assert.throws(()=>verifyKnownAcceptedPCM(x),/A-03:/);});
const record=(message,pid=1234)=>`12-06 10:00:01.123 ${pid} 1235 I VIVIAN-Recorder: ${message}`;
const format=(phase,rate)=>record(`pipeline_format phase=${phase} captureRate=${rate} captureBits=32 captureChannels=2 outputRate=44100 outputBits=16 outputChannels=2`);
const writer=(input,output)=>record(`writer_end inputFrames=${input} outputFrames=${output} droppedBlocks=0 sequenceGaps=0`);
const uri='file:///cache/recorder/a.wav';
const diag=()=>({before:format('start',44100)+'\n'+writer(99,99)+'\n',lines:[format('start',44100),writer(1301,1301),format('resume',22050),writer(777,1301),record(`session_finish reason=stop frames=2855 bytes=11420 uri=${uri}`)],wav:{pausedFrames:1301,finalFrames:2855}});
const verifyFrames=x=>collectAndroidFrameDiagnostics(x.before,x.before+x.lines.join('\n'),x.wav,uri);
test('converted frame count is observation, never an implementation-derived expected value',()=>{const r=verifyFrames(diag());assert.equal(r.status,'OBSERVED');assert.equal(r.acceptance,false);assert.equal(r.rateConversion,'present');assert.equal('expectedFinalFrames' in r,false);});
test('self-consistent DUT logs with fabricated frames cannot grant acceptance',()=>{const x=diag();x.wav.finalFrames+=88200;x.lines[4]=record(`session_finish reason=stop frames=${x.wav.finalFrames} bytes=${x.wav.finalFrames*4} uri=${uri}`);assert.equal(verifyFrames(x).acceptance,false);});
test('same rate mismatched reported count is diagnostic inconsistency',()=>{const x=diag();x.lines[2]=format('resume',44100);assert.ok(verifyFrames(x).issues.includes('reported_same_rate_frame_mismatch'));});
for(const [label,mutate,issue] of [
 ['drop',x=>x.lines[1]=x.lines[1].replace('droppedBlocks=0','droppedBlocks=1'),'reported_drop_or_sequence_gap'],['sequence gap',x=>x.lines[3]=x.lines[3].replace('sequenceGaps=0','sequenceGaps=1'),'reported_drop_or_sequence_gap'],['format changed',x=>x.lines[2]=x.lines[2].replace('outputRate=44100','outputRate=48000'),'reported_output_format_mismatch'],['empty reported input',x=>x.lines[1]=writer(0,0),'reported_empty_input_segment'],['wrong uri',x=>x.lines[4]=x.lines[4].replace('a.wav','b.wav'),'reported_finalization_mismatch'],['capture failure',x=>x.lines[4]=x.lines[4].replace('reason=stop','reason=capture_error'),'reported_finalization_mismatch']
])test(`report diagnostic ${label} without acceptance`,()=>{const x=diag();mutate(x);const r=verifyFrames(x);assert.ok(r.issues.includes(issue));assert.equal(r.acceptance,false);});
for(const [label,mutate] of [['extra segment',x=>x.lines.splice(2,0,writer(1,1))],['mixed pid',x=>x.lines[3]=x.lines[3].replace('1234 1235','9999 1235')],['wrong order',x=>[x.lines[1],x.lines[2]]=[x.lines[2],x.lines[1]]]])test(`reject unscoped diagnostic ${label}`,()=>{const x=diag();mutate(x);assert.throws(()=>verifyFrames(x),/A-03:/);});
test('reject native truncated history',()=>{const x=diag();assert.throws(()=>collectAndroidFrameDiagnostics(x.before,x.lines.join('\n'),x.wav,uri),/history replaced or truncated/);});
test('native logcat action product Android only',()=>{const old=process.env.VIVIAN_TEST_TARGET,c={host:'linux',platform:'android',emulator:'emulator',id:'emulator-5554',AVD:'test',APP:'io.labx.vivian',gradle:'gradle',appdata:'/fixture'};try{process.env.VIVIAN_TEST_TARGET='1';assert.deepEqual(resolve('diagnostics.recorderFrames',c).argv,['adb','-s','emulator-5554','logcat','-d','-v','threadtime','-s','VIVIAN-Recorder:I','*:S']);assert.throws(()=>resolve('diagnostics.recorderFrames',{...c,APP:'io.labx.minitools.probe'}),/UNSUPPORTED/);assert.throws(()=>resolve('diagnostics.recorderFrames',{...c,host:'darwin',platform:'ios'}),/UNSUPPORTED/);}finally{if(old===undefined)delete process.env.VIVIAN_TEST_TARGET;else process.env.VIVIAN_TEST_TARGET=old;}});

// Real specification comparator, with independently generated test inputs; no emulator.
import {a03Wav,a03Stimuli,a03AcousticPairs,a03CompareAudio} from '../tests/a03.ts';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
const stimuli=a03Stimuli(), bytes=w=>w.subarray(44), concatWav=(...a)=>a03Wav(Buffer.concat(a.map(bytes)));
test('deterministic independent stimulus identities and exact lengths',()=>{
 for(const [name,w] of Object.entries(stimuli)){assert.equal(w.length,44+44100*2*4,name);assert.deepEqual(w,a03Stimuli()[name]);}
 assert.notDeepEqual(stimuli.before,stimuli.paused);assert.notDeepEqual(stimuli.before,stimuli.after);assert.notDeepEqual(stimuli.paused,stimuli.after);
});
test('acoustic split preserves actual PCM not resynthesized output',()=>{
 const final=concatWav(stimuli.before,stimuli.after),p=a03AcousticPairs(stimuli.before,final);
 assert.deepEqual(p.before.capture,stimuli.before);assert.deepEqual(p.after.capture,stimuli.after);assert.deepEqual(p.joined.capture,final);assert.deepEqual(p.joined.reference,final);
 assert.throws(()=>a03AcousticPairs(stimuli.before,concatWav(stimuli.paused,stimuli.after)),/prefix/);
});
test('stimulus playback inherits owned sink, volume and timeout; rejects arbitrary action',()=>{
 const old=process.env.VIVIAN_TEST_TARGET;process.env.VIVIAN_TEST_TARGET='1';
 try {const c={host:'linux',platform:'android',emulator:'emulator',id:'emulator-5554',AVD:'test',APP:'io.labx.vivian',gradle:'gradle',appdata:'/fixture',audioSink:'owned_sink'};
  for(const name of ['before','paused','after']){const standard=resolve('audio.play',c),a=resolve(`test.audio.${name}`,c);assert.deepEqual(a.argv,[...standard.argv.slice(0,-1),`reports/android/a03-stimulus-${name}.wav`]);assert.equal(a.seconds,standard.seconds);}
  assert.throws(()=>resolve('test.audio.paused',{...c,audioSink:undefined}),/audio not prepared/);
  assert.throws(()=>resolve('test.audio.other',c),/UNSUPPORTED/);assert.throws(()=>resolve('test.audio.before',{...c,APP:'io.labx.minitools.probe'}),/UNSUPPORTED/);
 }finally{if(old===undefined)delete process.env.VIVIAN_TEST_TARGET;else process.env.VIVIAN_TEST_TARGET=old;}
});
async function acoustic(final){const dir=mkdtempSync(join(tmpdir(),'a03-compare-'));try{
 const result=await a03CompareAudio({audioAnalysisTimeout:60,async limit(timeout,argv){const p=spawnSync(argv[0],argv.slice(1),{cwd:new URL('../',import.meta.url),timeout:timeout*1000});return {code:p.status??1,out:p.stdout??Buffer.alloc(0),err:p.stderr??Buffer.alloc(0)};}},dir,stimuli.before,final);
 return result;
 }finally{rmSync(dir,{recursive:true,force:true});}}
test('existing audio.ts accepts known correct before/after/joined on both channels',async()=>{const a=await acoustic(concatWav(stimuli.before,stimuli.after));assert.equal(Object.keys(a).length,6);for(const [k,v] of Object.entries(a))assert.ok(['PASS','PASS_WITH_WARNING'].includes(v.status),`${k}: ${JSON.stringify(v)}`);});
test('existing audio.ts rejects fake paused audio in final output',async()=>{const a=await acoustic(concatWav(stimuli.before,stimuli.paused,stimuli.after));assert.equal(a['joined-0'].status,'FAIL');assert.equal(a['joined-1'].status,'FAIL');});
test('existing audio.ts rejects fake zero-filled pause between live segments',async()=>{const zero=a03Wav(Buffer.alloc(44100*2*4));const a=await acoustic(concatWav(stimuli.before,zero,stimuli.after));assert.equal(a['joined-0'].status,'FAIL');assert.equal(a['joined-1'].status,'FAIL');});
test('existing audio.ts rejects wrong resumed content',async()=>{const a=await acoustic(concatWav(stimuli.before,stimuli.paused));assert.equal(a['after-0'].status,'FAIL');assert.equal(a['after-1'].status,'FAIL');});

import {a03HostReference} from '../tests/a03.ts';
const hostTimeline=()=>({playback:[{label:'before',startMs:0,endMs:2000},{label:'paused',startMs:2200,endMs:4200},{label:'after',startMs:4400,endMs:6400}],pause:{startMs:2100,endMs:2150},resume:{startMs:4250,endMs:4300}});
const timedRef=(t=hostTimeline())=>a03HostReference(t.playback,t.pause,t.resume);
test('host reference uses independent command brackets, not DUT samples',()=>{
 const {reference,model}=timedRef();assert.equal(model.minMs,200);assert.equal(model.maxMs,300);assert.equal(model.estimateMs,250);assert.equal(model.frames,11025);assert.equal(model.acceptance,false);
 assert.deepEqual(reference,concatWav(stimuli.before,a03Wav(Buffer.alloc(11025*4)),stimuli.after));
});
for(const [name,mutate] of [['overlap',t=>t.pause.startMs=1999],['nonfinite',t=>t.resume.endMs=NaN],['wrong label',t=>t.playback[1].label='after'],['reversed interval',t=>t.resume.endMs=4249]])test(`reject invalid host timeline ${name}`,()=>{const t=hostTimeline();mutate(t);assert.throws(()=>timedRef(t),/A-03:/);});
async function compareTimed(final){const dir=mkdtempSync(join(tmpdir(),'a03-timing-'));try{
 const reference=timedRef().reference;const result=await a03CompareAudio({audioAnalysisTimeout:60,async limit(timeout,argv){const p=spawnSync(argv[0],argv.slice(1),{cwd:new URL('../',import.meta.url),timeout:timeout*1000});return {code:p.status??1,out:p.stdout??Buffer.alloc(0),err:p.stderr??Buffer.alloc(0)};}},dir,stimuli.before,final,reference);
 assert.deepEqual(readFileSync(join(dir,'ref-timed.wav')),reference);return result;
 }finally{rmSync(dir,{recursive:true,force:true});}}
test('actual comparator distinguishes predeclared control gap from zero-gap reference',async()=>{const a=await compareTimed(timedRef().reference);for(const c of [0,1]){assert.ok(['PASS','PASS_WITH_WARNING'].includes(a[`timed-${c}`].status));assert.equal(a[`joined-${c}`].status,'FAIL');}});
test('timed comparison still rejects two seconds of fake zero fill',async()=>{const a=await compareTimed(concatWav(stimuli.before,a03Wav(Buffer.alloc((11025+88200)*4)),stimuli.after));for(const c of [0,1])assert.equal(a[`timed-${c}`].status,'FAIL');});
test('timed comparison still rejects recording the paused stimulus',async()=>{const a=await compareTimed(concatWav(stimuli.before,stimuli.paused,a03Wav(Buffer.alloc(11025*4)),stimuli.after));for(const c of [0,1])assert.equal(a[`timed-${c}`].status,'FAIL');});

// Exercise the actual case entry with deterministic API responses, not a duplicate save implementation.
import a03Case from '../tests/a03.ts';
import {mkdirSync, readdirSync, existsSync} from 'node:fs';
import {requireOK as requireSessionOK} from '../core/session.ts';
const reads=['fixture.pauseFirst','fixture.pauseSecond','fixture.wav'];
const names=['pause-first.wav','pause-second.wav','capture.wav'];
async function exerciseEvidenceReads(failedIndex,throwRead=false){
 const dir=mkdtempSync(join(tmpdir(),'a03-evidence-')),cwd=process.cwd(),old=process.env.VIVIAN_TEST_TARGET;
 const x=eventsFixture(),buffers=[x.first,x.second,x.final],events=[e('ready')],seen=[],sleeps=[];
 let release;const playback=new Promise(resolve=>{release=resolve;});
 const result=(code=0,out=Buffer.alloc(0))=>({code,out,err:Buffer.alloc(0)});
 try{
  process.chdir(dir);process.env.VIVIAN_TEST_TARGET='1';mkdirSync('reports/android',{recursive:true});
  const api={platform:'android',caseIds:new Set(),audioAnalysisTimeout:60,log(){},wait_pid:async()=>{},sleep:async(ms)=>{sleeps.push(ms);},fail(message){throw Error(message);},requireOK:requireSessionOK,
   async run(action){
    if(action==='app.start')return;
    if(action==='test.audio.before')return playback;
    if(action==='test.start')events.push(...x.events.slice(0,2));
    else if(action==='test.pause')events.push(...x.events.slice(2,4));
    else if(action==='test.resume')events.push(...x.events.slice(4,7));
    else if(action==='audio.stop'){events.push(...x.events.slice(7));setImmediate(release);}
    else throw Error('unexpected action '+action);
   },
   async read_action(action){
    if(action==='fixture.events')return result(0,Buffer.from(events.map(event=>JSON.stringify(event)).join('\n')+'\n'));
    if(action==='diagnostics.recorderFrames')return result();
    const i=reads.indexOf(action);assert.equal(i,seen.length);seen.push(action);
    const reportDir=readdirSync('reports/android').find(n=>n.startsWith('a03-')&&!n.endsWith('.wav'));
    const frozen=JSON.parse(readFileSync(join('reports/android',reportDir,'control-window.json'),'utf8'));assert.equal(frozen.acceptance,false);assert.equal('results' in frozen,false);
    if(i===failedIndex){if(throwRead)throw Error('injected read rejection');return result(7,Buffer.from('partial bytes'));}
    return result(0,buffers[i]);
   },
   // The comparator is not under test here. Its unavailable status must not become acceptance.
   async limit(){return result(19);}
  };
  const call=a03Case.steps[0].run(api);
  if(failedIndex===-1){const status=await call;assert.match(status.deferredFailure,/independent live continuity\/no-makeup evidence pending/);}
  else await assert.rejects(call,throwRead?/injected read rejection/:error=>error.code===7);
  const dirs=readdirSync('reports/android',{withFileTypes:true}).filter(d=>d.isDirectory()&&d.name.startsWith('a03-'));assert.equal(dirs.length,1);
  const report=join('reports/android',dirs[0].name),saved=failedIndex===-1?3:failedIndex;
  assert.deepEqual(seen,reads.slice(0,failedIndex===-1?3:failedIndex+1));
  for(let i=0;i<3;i++){const file=join(report,names[i]);assert.equal(existsSync(file),i<saved,names[i]);if(i<saved)assert.deepEqual(readFileSync(file),buffers[i]);}
  assert.deepEqual(sleeps,[1000,10000,5000,10000]);
  const timing=JSON.parse(readFileSync(join(report,'host-timing.json'),'utf8'));
  assert.equal(timing.plannedRecordingMs,10000);assert.equal(timing.plannedPausedMs,5000);assert.equal(timing.stimulusMs,32000);
  assert.equal(readFileSync(join(report,'paused-stimulus.wav')).length,44+32000*176.4);
  const evidence=join(report,'evidence.json');
  assert.equal(existsSync(evidence),failedIndex===-1);
  if(failedIndex===-1){const obj=JSON.parse(readFileSync(evidence,'utf8'));assert.equal(obj.status,'INCOMPLETE');assert.equal(obj.checkpointGate,'PASS');assert(Object.values(obj.acousticStatuses).every(s=>s==='UNAVAILABLE'));assert(obj.required.includes('control-window.json'));assert.equal(JSON.parse(readFileSync(join(report,'control-window.json'),'utf8')).acceptance,false);}
 }finally{process.chdir(cwd);if(old===undefined)delete process.env.VIVIAN_TEST_TARGET;else process.env.VIVIAN_TEST_TARGET=old;rmSync(dir,{recursive:true,force:true});}
}
test('A03 evidence: first read failure preserves no fabricated file',()=>exerciseEvidenceReads(0));
test('A03 evidence: second read failure preserves first exact WAV',()=>exerciseEvidenceReads(1));
test('A03 evidence: final read failure preserves both exact paused WAVs',()=>exerciseEvidenceReads(2));
test('A03 evidence: final read rejection preserves both exact paused WAVs',()=>exerciseEvidenceReads(2,true));
test('A03 evidence: all reads saved, original acceptance stays incomplete',()=>exerciseEvidenceReads(-1));

// Independent host bounds: Q-03 is evaluated over possible references, not a DUT-derived midpoint.
import {commandWindow,assessWindowDuration} from '../core/control-window.ts';
import {a03ContinuousWindow,a03WindowAssessment} from '../tests/a03.ts';
const continuousTimeline=()=>({start:{startMs:1000,endMs:1350},pause:{startMs:3350,endMs:3650},resume:{startMs:5850,endMs:6150},stop:{startMs:8150,endMs:8500},playback:[{label:'continuous',startMs:0,endMs:12000}]});
const continuousModel=()=>a03ContinuousWindow(continuousTimeline());
const lengthError='active audio length differs by >5% or 150ms';
const acousticResult=(ms,errors=[lengthError])=>({status:errors.length?'FAIL':'PASS',errors,recorded:{activeDurationSec:ms/1000}});
test('continuous host windows derive independent ranges and exclude paused wall time',()=>{const m=continuousModel();assert.deepEqual(m.windows,{before:{minMs:2000,maxMs:2650},after:{minMs:2000,maxMs:2650},joined:{minMs:4000,maxMs:5300}});assert.equal(m.acceptance,false);});
test('Q03 interval broad enough for timing uncertainty cannot grant pass',()=>{const r=assessWindowDuration(2260,continuousModel().windows.before);assert.equal(r.relation,'AMBIGUOUS');assert.equal(r.insideCommandWindow,true);assert.equal(r.guaranteed,null);assert.equal(r.acceptance,false);});
test('Q03 narrow window uses unchanged 150ms floor',()=>{assert.equal(assessWindowDuration(2150,{minMs:2000,maxMs:2000}).relation,'WITHIN_ALL');assert.equal(assessWindowDuration(2151,{minMs:2000,maxMs:2000}).relation,'OUTSIDE_ALL');});
test('Q03 long window uses unchanged five percent',()=>{assert.equal(assessWindowDuration(6300,{minMs:6000,maxMs:6000}).relation,'WITHIN_ALL');assert.equal(assessWindowDuration(6301,{minMs:6000,maxMs:6000}).relation,'OUTSIDE_ALL');});
for(const [label,mutate] of [['playback ends early',t=>t.playback[0].endMs=8000],['wrong label',t=>t.playback[0].label='after'],['nonfinite clock',t=>t.resume.endMs=NaN],['overlap',t=>t.resume.startMs=3500],['unresolved recording interval',t=>t.pause.startMs=t.start.endMs]])test(`reject invalid continuous timing: ${label}`,()=>{const t=continuousTimeline();mutate(t);assert.throws(()=>a03ContinuousWindow(t));});
test('invalid observed duration and invalid windows rejected',()=>{for(const n of [NaN,Infinity,-1])assert.throws(()=>assessWindowDuration(n,{minMs:2000,maxMs:2650}));assert.throws(()=>commandWindow({startMs:0,endMs:2},{startMs:1,endMs:3}));assert.throws(()=>assessWindowDuration(2000,{minMs:2650,maxMs:2000}));});
test('nominal duration failure compatible with host window remains diagnostic only',()=>{const raw={'before-0':acousticResult(2260)};const old=structuredClone(raw);const r=a03WindowAssessment(continuousModel(),raw);assert.equal(r.results['before-0'].status,'NOMINAL_REFERENCE_MISMATCH_POSSIBLE');assert.equal(r.results['before-0'].originalStatus,'FAIL');assert.equal(r.results['before-0'].acceptance,false);assert.deepEqual(raw,old);});
for(const [label,ms] of [['missing content',1200],['extra paused PCM',7000]])test(`timing cannot excuse ${label}`,()=>{const r=a03WindowAssessment(continuousModel(),{'joined-0':acousticResult(ms)});assert.equal(r.results['joined-0'].status,'OUTSIDE_CONTROL_WINDOW');});
test('other acoustic errors are not suppressed by host timing',()=>{const r=a03WindowAssessment(continuousModel(),{'after-0':acousticResult(2240,[lengthError,'frequency-spectrum similarity below 0.93'])});assert.equal(r.results['after-0'].status,'OTHER_ACOUSTIC_FAILURE');assert.deepEqual(r.results['after-0'].otherErrors,['frequency-spectrum similarity below 0.93']);});
test('missing or nonfinite comparator data cannot become timing success',()=>{const r=a03WindowAssessment(continuousModel(),{'before-0':acousticResult(NaN)});assert(Object.values(r.results).every(x=>x.status==='UNAVAILABLE'&&x.acceptance===false));});

// Extended continuous diagnostic; keep the original short independent PCM tests.
import {A03_CONTINUOUS_PLAN,a03ContinuousTone} from '../tests/a03.ts';
test('extended diagnostic has fixed 10/5/10 second plan and 32 second source',()=>{
 assert.deepEqual(A03_CONTINUOUS_PLAN,{recordingMs:10000,pausedMs:5000,playbackMs:32000,leadMs:1000,frequencyHz:440});
 const source=a03ContinuousTone(A03_CONTINUOUS_PLAN.playbackMs);assert.equal(source.length,5644844);
 const tone=a03ContinuousTone(A03_CONTINUOUS_PLAN.recordingMs);assert.equal(tone.length,1764044);
 assert.throws(()=>a03ContinuousTone(120000));
});
async function extendedCompare(first,final){const dir=mkdtempSync(join(tmpdir(),'a03-extended-'));try{
 const result=await a03CompareAudio({audioAnalysisTimeout:60,async limit(timeout,argv){const p=spawnSync(argv[0],argv.slice(1),{cwd:new URL('../',import.meta.url),timeout:timeout*1000});return {code:p.status??1,out:p.stdout??Buffer.alloc(0),err:p.stderr??Buffer.alloc(0)};}},dir,first,final,undefined,true);
 assert.equal(readFileSync(join(dir,'ref-before.wav')).length,1764044);assert.equal(readFileSync(join(dir,'ref-after.wav')).length,1764044);assert.equal(readFileSync(join(dir,'ref-joined.wav')).length,3528044);
 return result;
 }finally{rmSync(dir,{recursive:true,force:true});}}
test('actual comparator accepts correct extended continuous reference',async()=>{const tone=a03ContinuousTone(10000),final=concatWav(tone,tone),r=await extendedCompare(tone,final);assert.equal(Object.keys(r).length,6);for(const v of Object.values(r))assert.ok(['PASS','PASS_WITH_WARNING'].includes(v.status),JSON.stringify(v));});
test('actual comparator rejects a two-second loss from ten-second segment',async()=>{const tone=a03ContinuousTone(10000),short=a03ContinuousTone(8000),r=await extendedCompare(short,concatWav(short,tone));for(const c of [0,1]){assert.equal(r[`before-${c}`].status,'FAIL');assert.ok(r[`before-${c}`].errors.includes('active audio length differs by >5% or 150ms'));assert.equal(r[`joined-${c}`].status,'FAIL');}});
test('extended length tolerance does not waive independent no-makeup gate',()=>{const tone=a03ContinuousTone(10000),before=bytes(tone),after=Buffer.from(before),final=a03Wav(Buffer.concat([before,Buffer.alloc(220500*4),after]));assert.throws(()=>verifyKnownAcceptedPCM({beforePause:before,afterResume:after,first:tone,final,rate:44100,channels:2}),/A-03:/);});
