import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { config, tool } from '../config.ts';
import type { Check } from './core.ts';
// Deterministic PCM16 fixtures, generated locally rather than shipping large binaries.
function wav(f:(i:number)=>number){const rate=48000,n=rate*3,b=Buffer.alloc(44+n*2);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*2,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(n*2,40);for(let i=0;i<n;i++)b.writeInt16LE(Math.round(32767*f(i)),44+i*2);return b;}
export async function audioChecks(check:Check,root:string,work:string){
  const tone=(i:number)=>.4*Math.sin(2*Math.PI*440*i/48000), ref=join(work,'reference.wav');writeFileSync(ref,wav(tone));
  const execute=(file:string)=>spawnSync(tool('node'),['--experimental-strip-types',join(root,'core/audio.ts'),'check',ref,file],{encoding:'utf8',timeout:config.timeouts.selfTestAudio*1000});
  const fixtures=[['identical',tone,'PASS',0],['small attenuation',(i:number)=>.95*tone(i),'PASS',0],['gain warning',(i:number)=>.8*tone(i),'PASS_WITH_WARNING',0],['single PCM discontinuity',(i:number)=>i===48000?.3:tone(i),'PASS_WITH_WARNING',0],['strong attenuation',(i:number)=>.4*tone(i),'FAIL',1],['dropout',(i:number)=>i>48000&&i<96000?0:tone(i),'FAIL',1],['different spectrum',(i:number)=>.4*Math.sin(2*Math.PI*2000*i/48000),'FAIL',1],['silence',()=>0,null,1]] as const;
  let dependencyAvailable=true;
  await check('Audio: fft.js dependency',()=>{try{createRequire(join(root,'package.json')).resolve('fft.js');}catch(e){dependencyAvailable=false;throw Error('fft.js unavailable; run npm install before validating audio');}});
  if(!dependencyAvailable){for(const [name] of fixtures)await check(`Audio: ${name}`,()=>({status:'NOT_TESTED',detail:'fft.js unavailable'}));await check('Audio: malformed and missing WAV',()=>({status:'NOT_TESTED',detail:'fft.js unavailable'}));return;}
  for(const [name,fn,expected,code] of fixtures)await check(`Audio: ${name}`,()=>{const file=join(work,name+'.wav');writeFileSync(file,wav(fn));const r=execute(file);assert.equal(r.status,code,r.stderr);if(expected){assert(r.stdout.trim(),r.stderr);const result=JSON.parse(r.stdout);assert.equal(result.status,expected);if(name==='single PCM discontinuity')assert(result.measurement.localDiscontinuities>0);if(name==='dropout')assert(result.measurement.missingContentRatio>.10);if(name==='different spectrum')assert(result.measurement.frequencySimilarity<.93);}else assert.match(r.stderr,/No sustained audio content/);});
  await check('Audio: malformed and missing WAV',()=>{const bad=join(work,'bad.wav');writeFileSync(bad,'invalid');for(const [file,pattern] of [[bad,/Not RIFF\/WAVE/],[join(work,'missing.wav'),/ENOENT/]] as const){const r=execute(file);assert.equal(r.status,1);assert.match(r.stderr,pattern);}});
}
