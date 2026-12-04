// Offline fixtures only. No device, host audio, or external services.
import {sha256,parseWav,scanPcm,diagnose} from '../system-health/diagnosis.mjs';
const utf8 = s => new TextEncoder().encode(s);

function makeTone(rate=44100,ch=2,gaps=[],format=1){
  let frames=rate,bits=format===3?32:16,align=ch*bits/8,b=new Uint8Array(44+frames*align),d=new DataView(b.buffer),str=(p,s)=>{for(let i=0;i<s.length;i++)b[p+i]=s.charCodeAt(i);};str(0,"RIFF");d.setUint32(4,b.length-8,true);str(8,"WAVEfmt ");d.setUint32(16,16,true);d.setUint16(20,format,true);d.setUint16(22,ch,true);d.setUint32(24,rate,true);d.setUint32(28,rate*align,true);d.setUint16(32,align,true);d.setUint16(34,bits,true);str(36,"data");d.setUint32(40,b.length-44,true);for(let i=0;i<frames;i++)for(let c=0;c<ch;c++){const g=gaps.find(x=>i>=x.start&&i<x.start+x.frames&&(x.channel===undefined||x.channel===c)),v=g?(g.value??0):Math.round(8000*Math.sin(2*Math.PI*440*i/rate)),p=44+i*align+c*bits/8;if(format===3)d.setFloat32(p,v/32768,true);else d.setInt16(p,v,true);}return b;
}

function runTests(){
  const scope={sessionId:"s",captureId:"c",bootId:"b",sourceSha:"a".repeat(40)},base=1700000000000,tests=[],check=(name,fn)=>{if(!fn())throw Error("TEST_FAIL:"+name);tests.push(name);},g={start:8820,frames:672},tone=makeTone(),gap=makeTone(44100,2,[g]);
  const ev=(kind,bytes,id=kind,s=scope,status="OBSERVED")=>({kind,bytes,id,scope:s,status,source:"synthetic-fixture",sha256:sha256(bytes)}),json=(kind,o)=>ev(kind,utf8(JSON.stringify(o))),line=(offset=205,dur=15238,tid=6819)=>`${((base+offset)/1000).toFixed(3)} 291 ${tid} W android.hardware.audio@7.1-impl.ranchu: TinyalsaSource::read:143 pcm_read was late delivering frames, inserting ${dur} us of silence`,clock=(kind="CAPTURE_CLOCK",patch={})=>json(kind,{domain:"guest_epoch",origin:"FRAME_CLOCK_CALIBRATION",continuous:true,anchors:[{frame:0,epochMs:base,uncertaintyMs:2},{frame:44100,epochMs:base+1000,uncertaintyMs:2}],...patch}),hal=(s=line())=>ev("HAL_LOG",utf8(s)),win=(patch={})=>json("HAL_WINDOW",{domain:"guest_epoch",fromMs:base-20,toMs:base+1020,complete:true,...patch});
  const evidence={capture:ev("CAPTURE_PCM",gap),reference:ev("REFERENCE_PCM",tone),hal:hal(),clock:clock(),halWindow:win()},run=(patch={},other={})=>diagnose({scope,originalTestResult:"FAIL",expectedQuantumFrames:672,evidence:{...evidence,...patch},...other}),has=(d,c,conf)=>d.findings.some(x=>x.code===c&&(!conf||x.confidence===conf)),bad=fn=>{try{fn();return false;}catch{return true;}};
  check("SHA256 empty",()=>sha256(new Uint8Array())==="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  check("SHA256 abc",()=>sha256(utf8("abc"))==="ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  check("SHA256 multiblock",()=>sha256(utf8("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))==="248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
  check("PCM16 mono/stereo all rates",()=>[16000,44100,48000].every(rate=>[1,2].every(ch=>{let n=Math.round(rate*.015238),s=scanPcm(makeTone(rate,ch,[{start:Math.round(rate*.2),frames:n}]));return s.rows.length===ch&&s.rows.every(r=>r.runs.some(x=>x.internal&&Math.abs(x.frames-n)<=2));})));
  check("Float32 mono/stereo all rates",()=>[16000,44100,48000].every(rate=>[1,2].every(ch=>{let n=Math.round(rate*.015238),s=scanPcm(makeTone(rate,ch,[{start:Math.round(rate*.2),frames:n}],3));return s.format===3&&s.rows.length===ch&&s.rows.every(r=>r.runs.some(x=>x.internal&&Math.abs(x.frames-n)<=2));})));
  check("Float32 NaN rejected",()=>{let b=makeTone(16000,1,[],3);new DataView(b.buffer).setFloat32(44,NaN,true);return bad(()=>scanPcm(b));});
  check("Float32 out of range rejected",()=>{let b=makeTone(16000,1,[],3);new DataView(b.buffer).setFloat32(44,1.5,true);return bad(()=>scanPcm(b));});
  check("truncated WAV rejected",()=>bad(()=>parseWav(tone.slice(0,-1))));
  check("trailing partial chunk rejected",()=>{let b=new Uint8Array(tone.length+1);b.set(tone);new DataView(b.buffer).setUint32(4,b.length-8,true);return bad(()=>parseWav(b));});
  check("invalid block alignment rejected",()=>{let b=tone.slice();new DataView(b.buffer).setUint16(32,1,true);return bad(()=>parseWav(b));});
  check("clean tone",()=>scanPcm(tone).rows.every(r=>r.continuousReference&&r.runs.length===0));
  check("natural reference silence not gap attribution",()=>!has(run({reference:ev("REFERENCE_PCM",gap)}),"PCM_GAP_OBSERVED")&&!has(run({reference:ev("REFERENCE_PCM",gap)}),"HAL_PCM_GAP_CORRELATION"));
  check("missing reference no strong attribution",()=>!has(run({reference:null}),"BLOCK_SILENCE_SIGNATURE"));
  check("leading/trailing boundary excluded",()=>scanPcm(makeTone(44100,2,[{start:0,frames:4410},{start:39690,frames:4410}])).rows.every(r=>r.runs.every(x=>!x.internal)));
  check("all zero explicit no sustained signal",()=>has(run({capture:ev("CAPTURE_PCM",makeTone(44100,2,[{start:0,frames:44100}]))}),"NO_SUSTAINED_SIGNAL_OBSERVED"));
  check("near zero no exact HAL match",()=>!has(run({capture:ev("CAPTURE_PCM",makeTone(44100,2,[{...g,value:1}]))}),"HAL_PCM_GAP_CORRELATION"));
  check("asymmetric channels",()=>scanPcm(makeTone(44100,2,[{...g,channel:0}])).rows[1].runs.length===0);
  check("positive same-scope match",()=>has(run(),"HAL_PCM_GAP_CORRELATION","CORROBORATED")&&run().observations.halMatches.length===1);
  check("two block match",()=>has(run({capture:ev("CAPTURE_PCM",makeTone(44100,2,[{...g,frames:1344}])),hal:hal(line(205)+"\n"+line(220,15238,6820))}),"HAL_PCM_GAP_CORRELATION"));
  check("wrong duration",()=>!has(run({hal:hal(line(205,30000))}),"HAL_PCM_GAP_CORRELATION"));
  check("wrong time",()=>!has(run({hal:hal(line(500))}),"HAL_PCM_GAP_CORRELATION"));
  check("foreign boot",()=>run({hal:ev("HAL_LOG",utf8(line()),"HAL_LOG",{...scope,bootId:"other"})}).coverage.hal==="INVALID");
  check("bad hash",()=>run({capture:{...evidence.capture,sha256:"0".repeat(64)}}).coverage.capture==="INVALID");
  check("duplicate evidence ID",()=>run({reference:{...evidence.reference,id:evidence.capture.id}}).coverage.capture==="INVALID");
  check("missing anchor",()=>!has(run({clock:null}),"HAL_PCM_GAP_CORRELATION"));
  check("clock discontinuity",()=>!has(run({clock:clock("CAPTURE_CLOCK",{continuous:false})}),"HAL_PCM_GAP_CORRELATION"));
  check("clock drift",()=>!has(run({clock:clock("CAPTURE_CLOCK",{anchors:[{frame:0,epochMs:base,uncertaintyMs:1},{frame:44100,epochMs:base+1100,uncertaintyMs:1}]})}),"HAL_PCM_GAP_CORRELATION"));
  check("uncertainty too large",()=>!has(run({clock:clock("CAPTURE_CLOCK",{anchors:[{frame:0,epochMs:base,uncertaintyMs:11},{frame:44100,epochMs:base+1000,uncertaintyMs:11}]})}),"HAL_PCM_GAP_CORRELATION"));
  check("missing coverage window",()=>!has(run({halWindow:null}),"HAL_PCM_GAP_CORRELATION"));
  check("partial coverage window",()=>!has(run({halWindow:win({fromMs:base+100})}),"HAL_PCM_GAP_CORRELATION"));
  check("event outside capture",()=>!has(run({hal:hal(line(1500))}),"HAL_PCM_GAP_CORRELATION")&&has(run({hal:hal(line(1500))}),"HAL_SILENCE_INSERTION_REPORTED"));
  check("duplicate normalized HAL line conservative",()=>run({hal:hal(line()+"\n"+line())}).coverage.hal==="INCOMPLETE"&&!has(run({hal:hal(line()+"\n"+line())}),"HAL_PCM_GAP_CORRELATION"));
  check("malformed related log conservative",()=>run({hal:hal(line()+"\nTinyalsaSource::read: truncated")}).coverage.hal==="INCOMPLETE");
  check("ambiguous distinct events",()=>!has(run({hal:hal(line(204)+"\n"+line(206,15238,6820))}),"HAL_PCM_GAP_CORRELATION"));
  check("unrelated log ignored",()=>!has(run({hal:hal("1700000000.205 291 1 W unrelated: benign")}),"HAL_SILENCE_INSERTION_REPORTED"));
  check("incomplete evidence",()=>!has(run({hal:{...evidence.hal,status:"INCOMPLETE"}}),"HAL_PCM_GAP_CORRELATION"));
  check("host guest overlap",()=>has(run({host:ev("HOST_PCM",gap),hostClock:clock("HOST_CLOCK")}),"HOST_GUEST_LOW_SIGNAL_OVERLAP"));
  check("host clean no overlap",()=>!has(run({host:ev("HOST_PCM",tone),hostClock:clock("HOST_CLOCK")}),"HOST_GUEST_LOW_SIGNAL_OVERLAP"));
  check("host absent clock no overlap",()=>!has(run({host:ev("HOST_PCM",gap)}),"HOST_GUEST_LOW_SIGNAL_OVERLAP"));
  check("pressure alone no root cause",()=>{let d=run({capture:ev("CAPTURE_PCM",tone),hal:null,pressure:json("SCHEDULER_PRESSURE",{domain:"guest_epoch",fromMs:base,toMs:base+1000,stallMs:200})});return has(d,"SCHEDULING_PRESSURE_OBSERVED")&&!has(d,"HAL_PCM_GAP_CORRELATION")&&d.unknownReasons.includes("UPSTREAM_ROOT_CAUSE_NOT_ESTABLISHED");});
  check("invalid pressure",()=>run({pressure:json("SCHEDULER_PRESSURE",{domain:"guest_epoch",fromMs:base,toMs:base+1000,stallMs:1001})}).coverage.pressure==="INVALID");
  check("signature alone suspected",()=>has(run({hal:null,clock:null,halWindow:null}),"BLOCK_SILENCE_SIGNATURE","SUSPECTED"));
  check("original failure unchanged",()=>run().originalTestResult==="FAIL"&&run({}, {originalTestResult:"PASS_WITH_WARNING"}).originalTestResult==="PASS_WITH_WARNING");
  check("unavailable not healthy",()=>{let d=run({capture:null,hal:null,clock:null});return d.coverage.capture==="UNAVAILABLE"&&d.unknownReasons.includes("CAPTURE_UNAVAILABLE");});
  check("deterministic no policy",()=>JSON.stringify(run())===JSON.stringify(run())&&["decision","action","retry","exitCode"].every(k=>!(k in run())));
  return {passed:tests.length,tests};
}
export {makeTone,runTests};
