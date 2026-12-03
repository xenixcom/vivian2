import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import FFT from 'fft.js';

type Wav = {buf: Buffer; format: number; channels: number; rate: number; bits: number; offset: number; frames: number};
type Features = ReturnType<typeof features>;
const HOP_SEC = .02, FFT_SIZE = 2048, BANDS = 24;
function loadWav(buf: Buffer): Wav {
  if (buf.toString('ascii',0,4)!=='RIFF' || buf.toString('ascii',8,12)!=='WAVE') throw Error('Not RIFF/WAVE');
  let at=12, fmt: Omit<Wav,'buf'|'offset'|'frames'>|undefined, data=-1, length=0;
  while(at+8<=buf.length){
    const id=buf.toString('ascii',at,at+4), n=buf.readUInt32LE(at+4), pos=at+8;
    if(pos+n>buf.length)throw Error('Truncated WAV chunk '+id);
    if(id==='fmt '&&n>=16) fmt={format:buf.readUInt16LE(pos),channels:buf.readUInt16LE(pos+2),rate:buf.readUInt32LE(pos+4),bits:buf.readUInt16LE(pos+14)};
    if(id==='data'&&data<0){data=pos;length=n;}
    at=pos+n+(n&1);
  }
  if(!fmt||data<0)throw Error('WAV fmt/data missing');
  if(!((fmt.format===1&&fmt.bits===16)||(fmt.format===3&&fmt.bits===32))) throw Error(`Unsupported WAV format=${fmt.format}, bits=${fmt.bits}`);
  if(fmt.channels<1||fmt.channels>8||fmt.rate<8000||fmt.rate>192000)throw Error('Invalid WAV format');
  const bytes=fmt.channels*fmt.bits/8;
  return {buf,...fmt,offset:data,frames:Math.floor(length/bytes)};
}
function pcm(w:Wav,i:number,ch:number):number{
  if(i<0||i>=w.frames)return 0;
  const at=w.offset+(i*w.channels+ch)*w.bits/8;
  return w.format===1?w.buf.readInt16LE(at)/32768:w.buf.readFloatLE(at);
}
function envelope(w:Wav,ch:number){
  const hop=Math.max(1,Math.round(w.rate*HOP_SEC)), result:number[]=[], peaks:number[]=[];
  for(let start=0;start<w.frames;start+=hop){
    let sum=0,peak=0,stop=Math.min(start+hop,w.frames);
    for(let i=start;i<stop;i++){const v=pcm(w,i,ch);sum+=v*v;peak=Math.max(peak,Math.abs(v));}
    result.push(Math.sqrt(sum/(stop-start)));peaks.push(peak);
  }
  return {rms:result,peaks};
}
// Ignore leading/trailing near-silence and isolated startup clicks; keep internal gaps.
function contentSpan(env:number[]){
  const max=env.reduce((m,v)=>Math.max(m,v),0), threshold=Math.max(.004,max*.12);
  const live=env.map(v=>v>=threshold), runs:{start:number;end:number}[]=[];
  for(let i=0;i<live.length;){if(!live[i]){i++;continue;}let j=i+1;while(j<live.length&&live[j])j++;
    if(j-i>=3)runs.push({start:i,end:j});i=j;
  }
  if(!runs.length)throw Error('No sustained audio content');
  return {start:runs[0].start,end:runs[runs.length-1].end,threshold};
}
function spectral(w:Wav,ch:number,centerSec:number){
  const fft=new FFT(FFT_SIZE), input=new Array<number>(FFT_SIZE).fill(0), out=fft.createComplexArray();
  const rate=w.rate, center=Math.round(centerSec*rate), binSize=rate/FFT_SIZE;
  for(let i=0;i<FFT_SIZE;i++){
    const frame=center-Math.floor(FFT_SIZE/2)+i;
    input[i]=pcm(w,frame,ch)*(.5-.5*Math.cos(2*Math.PI*i/(FFT_SIZE-1)));
  }
  fft.realTransform(out,input);
  const bands=new Array<number>(BANDS).fill(0);
  const low=60,high=Math.min(12000,rate/2),logRange=Math.log(high/low);
  for(let k=1;k<FFT_SIZE/2;k++){
    const hz=k*binSize;if(hz<low||hz>=high)continue;
    const band=Math.min(BANDS-1,Math.floor(BANDS*Math.log(hz/low)/logRange));
    const re=out[2*k],im=out[2*k+1]; bands[band]+=re*re+im*im;
  }
  const sum=bands.reduce((a,b)=>a+b,0);
  return bands.map(v=>sum>0?Math.sqrt(v/sum):0);
}
function cosine(a:number[],b:number[]){
  let dot=0,aa=0,bb=0;
  for(let i=0;i<a.length;i++){dot+=a[i]*b[i];aa+=a[i]*a[i];bb+=b[i]*b[i];}
  return aa>0&&bb>0?dot/Math.sqrt(aa*bb):0;
}
function at(a:number[],position:number){
  const x=Math.max(0,Math.min(a.length-1,position)),i=Math.floor(x);
  return a[i]*(1-(x-i))+(a[Math.min(a.length-1,i+1)]||0)*(x-i);
}
function toneHz(w:Wav,ch:number,startSec:number,durationSec:number){
  // Median across short windows avoids mislabeling one lost block as pitch shift.
  const estimates:number[]=[];
  for(let k=0;k<7;k++){
    const start=Math.round((startSec+.05+(durationSec-.32)*k/6)*w.rate);
    const end=Math.min(w.frames,start+Math.round(.24*w.rate));
    let n=0,first=-1,last=-1;
    for(let i=start+1;i<end;i++){
      const a=pcm(w,i-1,ch),b=pcm(w,i,ch);
      if(a<0&&b>=0&&a!==b){const cross=i-1-a/(b-a);if(first<0)first=cross;last=cross;n++;}
    }
    if(n>=10)estimates.push((n-1)*w.rate/(last-first));
  }
  estimates.sort((a,b)=>a-b);
  return estimates.length?estimates[Math.floor(estimates.length/2)]:null;
}
function features(w:Wav,ch=0){
  if(ch<0||ch>=w.channels)throw Error('Channel out of range');
  const env=envelope(w,ch),span=contentSpan(env.rms),n=span.end-span.start;
  const rms=Math.sqrt(env.rms.slice(span.start,span.end).reduce((s,v)=>s+v*v,0)/n);
  const peak=env.peaks.slice(span.start,span.end).reduce((m,v)=>Math.max(m,v),0);
  const frequencyHz=toneHz(w,ch,span.start*HOP_SEC,n*HOP_SEC);
  return {fileDurationSec:w.frames/w.rate,activeDurationSec:n*HOP_SEC,sampleRate:w.rate,channels:w.channels,bits:w.bits,
    channel:ch,rms,peak,frequencyHz,windowStartSec:span.start*HOP_SEC,
    envelope:env.rms.slice(span.start,span.end),totalWindows:n};
}
// Count only unusually sharp changes relative to the reference signal itself.
function maxSampleJump(w:Wav,ch:number,startSec:number,durationSec:number){
  const from=Math.max(1,Math.floor(startSec*w.rate)),end=Math.min(w.frames,Math.ceil((startSec+durationSec)*w.rate));
  let max=0;for(let i=from;i<end;i++)max=Math.max(max,Math.abs(pcm(w,i,ch)-pcm(w,i-1,ch)));
  return max;
}
function jumpCount(w:Wav,ch:number,startSec:number,durationSec:number,threshold:number){
  const from=Math.max(1,Math.floor(startSec*w.rate)),end=Math.min(w.frames,Math.ceil((startSec+durationSec)*w.rate));
  let count=0;for(let i=from;i<end;i++)if(Math.abs(pcm(w,i,ch)-pcm(w,i-1,ch))>threshold)count++;
  return count;
}
function compare(a:Wav,b:Wav,ch:number){
  const ach=Math.min(ch,a.channels-1),bch=Math.min(ch,b.channels-1);
  const ref=features(a,ach),rec=features(b,bch);
  const N=Math.max(80,Math.min(400,ref.envelope.length)),meanA=ref.envelope.reduce((s,v)=>s+v,0)/ref.envelope.length,meanB=rec.envelope.reduce((s,v)=>s+v,0)/rec.envelope.length;
  let timeError=0,missing=0,spectralSum=0,validSpectra=0;
  for(let i=0;i<N;i++){
    const fraction=(i+.5)/N, j=fraction*(ref.envelope.length-1),k=fraction*(rec.envelope.length-1);
    const ra=at(ref.envelope,j)/meanA,rb=at(rec.envelope,k)/meanB;
    timeError+=Math.min(1,Math.abs(ra-rb));
    if(ra>.4&&rb<ra*.2)missing++;
    const rCenter=ref.windowStartSec+fraction*ref.activeDurationSec;
    const cCenter=rec.windowStartSec+fraction*rec.activeDurationSec;
    if(i%Math.max(1,Math.floor(N/20))===0 && ra>.15&&rb>.15){
      spectralSum+=cosine(spectral(a,ach,rCenter),spectral(b,bch,cCenter));validSpectra++;
    }
  }
  const timeSimilarity=Math.max(0,1-timeError/N);
  const frequencySimilarity=validSpectra?spectralSum/validSpectra:0;
  const missingRatio=missing/N;
  const attenuationDb=20*Math.log10(ref.rms/rec.rms);
  const peakDifferenceDb=20*Math.log10(rec.peak/ref.peak);
  const lengthDifferenceSec=rec.activeDurationSec-ref.activeDurationSec;
  const jumpThreshold=Math.max(.06,3*maxSampleJump(a,ach,ref.windowStartSec,ref.activeDurationSec));
  const localDiscontinuities=jumpCount(b,bch,rec.windowStartSec,rec.activeDurationSec,jumpThreshold);
  const errors:string[]=[],warnings:string[]=[];
  if(localDiscontinuities)warnings.push(`possible PCM discontinuities: ${localDiscontinuities} abrupt transitions`);
  if(Math.abs(lengthDifferenceSec)>Math.max(.15,ref.activeDurationSec*.05)) errors.push('active audio length differs by >5% or 150ms');
  if(timeSimilarity<.90)errors.push('time-envelope similarity below 0.90');
  if(frequencySimilarity<.93)errors.push('frequency-spectrum similarity below 0.93');
  if(missingRatio>.10)errors.push('more than 10% suspected content dropout');
  else if(missingRatio>0)warnings.push('possible short local dropout');
  if(Math.abs(attenuationDb)>3)errors.push('attenuation/amplification exceeds 3 dB');
  else if(Math.abs(attenuationDb)>1)warnings.push('attenuation/amplification exceeds 1 dB');
  if(Math.abs(peakDifferenceDb)>3)errors.push('peak change exceeds 3 dB');
  if(rec.peak>.99&&ref.peak<.95)errors.push('unexpected clipping');
  // A steady reference tone gets a separate pitch check; this does not replace spectrum similarity.
  if(ref.frequencyHz!==null&&rec.frequencyHz!==null&&
     Math.abs(rec.frequencyHz-ref.frequencyHz)>8)warnings.push('zero-crossing frequency estimate differs by >8 Hz (diagnostic)');
  const status=errors.length?'FAIL':warnings.length?'PASS_WITH_WARNING':'PASS';
  return {status,errors,warnings,reference:{...ref,envelope:undefined},recorded:{...rec,envelope:undefined},measurement:{
    timeSimilarity,frequencySimilarity,activeLengthDifferenceSec:lengthDifferenceSec,
    missingContentRatio:missingRatio,localDiscontinuities,attenuationDb,peakDifferenceDb,
    // These are deliberately NOT sample-by-sample correlation or residual SNR.
    frequencyDeltaHz:ref.frequencyHz!==null&&rec.frequencyHz!==null?rec.frequencyHz-ref.frequencyHz:null
  },note:'Whole active-content feature comparison. File duration includes asynchronous start/stop padding. PASS_WITH_WARNING is a successful loopback with a quality warning.'};
}
function argOptions(tokens:string[]){
  const options:Record<string,string>={};
  for(let i=0;i<tokens.length;i++)if(tokens[i].startsWith('--'))options[tokens[i].slice(2)]=tokens[++i]||'';
  return options;
}
const [action,first,second,...rest]=process.argv.slice(2);
try{
  if(action==='inspect'&&first){
    const file=loadWav(await readFile(first)),ch=Number(argOptions([second,...rest].filter(Boolean) as string[]).channel||0);
    const f=features(file,ch);console.log(JSON.stringify({file:resolve(first),...f,envelope:undefined},null,2));
  }else if((action==='compare'||action==='check')&&first&&second){
    const ch=Number(argOptions(rest).channel||0);
    const result=compare(loadWav(await readFile(first)),loadWav(await readFile(second)),ch);
    console.log(JSON.stringify(result,null,2));
    if(action==='check'&&result.status==='FAIL')process.exitCode=1;
  }else{console.error('Usage: audio.ts inspect file.wav | compare raw.wav captured.wav | check raw.wav captured.wav');process.exitCode=2;}
}catch(e){console.error('Audio error:',e instanceof Error?e.message:String(e));process.exitCode=1;}
