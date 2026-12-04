// Synthetic native ESM integration. No emulator, no external services.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {runTests as coreTests} from './core-hardened.mjs';
import * as adapter from './adapter-core.mjs';
import * as core from './core-hardened.mjs';
import {runProcessorTests} from './diagnostic-processor.mjs';
const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(here,'../..');
const sha=b=>createHash('sha256').update(b).digest('hex');
const baseSha='7f5d255d55962643cec6c00bd165ab25a1f45a76';
const expectedRef='759763e2dbfc66aa157eac5bd26b5ad68d9d961bbd79096bc6fddee9acdde433';
assert.equal(coreTests().passed,45);
assert.equal((await adapter.runTests()).passed,35);
// Processor uses makeTone internally in fixture helpers, which the public core module does not export.
function makeTone(rate=44100,ch=2,gaps=[],format=1){
  assert.equal(format,1);
  const frames=rate,align=2*ch,b=Buffer.alloc(44+frames*align);
  b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(ch,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*align,28);b.writeUInt16LE(align,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(b.length-44,40);
  for(let i=0;i<frames;i++)for(let c=0;c<ch;c++){const g=gaps.find(x=>i>=x.start&&i<x.start+x.frames&&(x.channel===undefined||x.channel===c));b.writeInt16LE(g?(g.value??0):Math.round(8000*Math.sin(2*Math.PI*440*i/rate)),44+i*align+c*2);}
  return b;
}
assert.equal(runProcessorTests({...core,...adapter,makeTone}).passed,11);
console.log('SYSTEM_HEALTH_CORE_FIXTURES PASS 45 35 11');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'system-health-'));
try{
  const reference=fs.readFileSync(path.join(root,'test/core/assets/tone.wav'));assert.equal(sha(reference),expectedRef);
  fs.mkdirSync(path.join(temp,'test/core/assets'),{recursive:true});fs.writeFileSync(path.join(temp,'test/core/assets/tone.wav'),reference);
  const evidence=path.join(temp,'evidence');fs.mkdirSync(evidence);
  const owner={serial:'emulator-5554',boot:'11111111-2222-4333-8444-555555555555',token:'a'.repeat(32),fingerprint:'b'.repeat(64)};
  const t=1700000000000,raw=Buffer.from('1700000000.500 291 6819 W android.hardware.audio@7.1-impl.ranchu: TinyalsaSource::read:143 pcm_read was late delivering frames, inserting 15238 us of silence\n');
  for(const round of [1,2]){
    const rd=path.join(evidence,'round-'+round),reportName='a01-fixture'+round,report=path.join(rd,reportName),side=path.join(rd,'system-health');
    fs.mkdirSync(report,{recursive:true});fs.mkdirSync(side);
    const capture=makeTone(44100,2,[{start:8820,frames:672}]),ev=(event,at,value)=>JSON.stringify({event,at:t+at,value});
    const events=Buffer.from([ev('ready',0),ev('command',100,'start'),ev('start_resolved',200,{state:{state:'recording'}}),ev('command',3300,'stop'),ev('stop_invoked',3310),ev('stop_returned',3500),ev('stop_resolved',3550,{state:{state:'idle'}}),ev('wav_saved',3600)].join('\n')+'\n');
    const clock=Buffer.from('1700000004.000\n');
    const metadata={schema:1,round,reportName,owner,originalAcousticGate:'FAIL_OR_NOT_TESTED',originalTestResult:null,originalStatusMeaning:'EXACT_ACOUSTIC_STATUS_NOT_COLLECTED',clock:{status:'OK',wallBefore:t+3990,wallAfter:t+4010,monoBefore:10,monoAfter:30},log:{status:'OK'},captureSha256:sha(capture),eventsSha256:sha(events),rawLogSha256:sha(raw),clockSha256:sha(clock)};
    for(const [p,b] of [[path.join(report,'capture.wav'),capture],[path.join(report,'events.jsonl'),events],[path.join(side,'hal.log'),raw],[path.join(side,'guest-clock.txt'),clock],[path.join(side,'metadata.json'),Buffer.from(JSON.stringify(metadata))]])fs.writeFileSync(p,b);
  }
  const run=()=>spawnSync(process.execPath,[path.join(here,'process-collected-cli.mjs'),temp,evidence,'1-1',baseSha],{encoding:'utf8',timeout:60000,maxBuffer:16384});
  const first=run();assert.equal(first.status,0);assert(!first.stdout.includes(owner.boot)&&!first.stdout.includes('TinyalsaSource'));
  for(const round of [1,2]){
    const p=path.join(evidence,'round-'+round,'system-health','diagnosis.json'),d=JSON.parse(fs.readFileSync(p,'utf8'));
    assert.equal(d.originalTestResult,null);assert.equal(d.frameClock,'UNAVAILABLE');assert.equal(d.observationCoverage.hal,'INCOMPLETE');assert(d.findings.some(f=>f.code==='PCM_GAP_OBSERVED'));assert(d.findings.some(f=>f.code==='HAL_SILENCE_INSERTION_REPORTED'));assert.equal(d.association.candidateKeys.length,round===1?1:0);assert.equal(fs.statSync(p).mode&0o777,0o600);
  }
  assert.equal(run().status,1,'must refuse overwrite');
  // Re-run after removing only synthetic outputs, with a tampered input.
  for(const round of [1,2])fs.unlinkSync(path.join(evidence,'round-'+round,'system-health','diagnosis.json'));
  fs.appendFileSync(path.join(evidence,'round-1','system-health','hal.log'),'tampered');
  assert.equal(run().status,1);assert(!fs.existsSync(path.join(evidence,'round-1','system-health','diagnosis.json')));
  console.log('SYSTEM_HEALTH_NATIVE_ESM PASS');
}finally{fs.rmSync(temp,{recursive:true,force:true});}
