// H1b isolated offline candidate. No test verdict or decision policy changes.
function sha256(b){
  if(!(b instanceof Uint8Array))throw Error("HASH_BYTES");
  const K=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  const h=new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]),w=new Uint32Array(64),n=Math.ceil((b.length+9)/64)*64,p=new Uint8Array(n);p.set(b);p[b.length]=128;let d=new DataView(p.buffer);d.setUint32(n-8,Math.floor(b.length/0x20000000));d.setUint32(n-4,(b.length*8)>>>0);
  const rr=(v,k)=>(v>>>k)|(v<<(32-k));
  for(let pos=0;pos<n;pos+=64){for(let i=0;i<16;i++)w[i]=d.getUint32(pos+4*i);for(let i=16;i<64;i++){let a=w[i-15],c=w[i-2];w[i]=w[i-16]+(rr(a,7)^rr(a,18)^(a>>>3))+w[i-7]+(rr(c,17)^rr(c,19)^(c>>>10));}let [a,c,e,f,g,j,k,l]=h;for(let i=0;i<64;i++){let t1=(l+(rr(g,6)^rr(g,11)^rr(g,25))+((g&j)^(~g&k))+K[i]+w[i])>>>0,t2=((rr(a,2)^rr(a,13)^rr(a,22))+((a&c)^(a&e)^(c&e)))>>>0;l=k;k=j;j=g;g=(f+t1)>>>0;f=e;e=c;c=a;a=(t1+t2)>>>0;}[a,c,e,f,g,j,k,l].forEach((v,i)=>h[i]=(h[i]+v)>>>0);}
  return [...h].map(v=>v.toString(16).padStart(8,"0")).join("");
}

function utf8(s){if(typeof s!=="string")throw Error("TEXT_TYPE");let a=[];for(const c of s){let v=c.codePointAt(0);if(v>=0xd800&&v<=0xdfff)v=0xfffd;if(v<128)a.push(v);else if(v<2048)a.push(192|(v>>6),128|(v&63));else if(v<65536)a.push(224|(v>>12),128|((v>>6)&63),128|(v&63));else a.push(240|(v>>18),128|((v>>12)&63),128|((v>>6)&63),128|(v&63));}return Uint8Array.from(a);}

function parseWav(b){
  if(!(b instanceof Uint8Array)||b.length<44||b.length>64*1024*1024)throw Error("WAV_SIZE");const d=new DataView(b.buffer,b.byteOffset,b.byteLength),str=(p,n)=>String.fromCharCode(...b.subarray(p,p+n));
  if(str(0,4)!=="RIFF"||str(8,4)!=="WAVE"||d.getUint32(4,true)+8!==b.length)throw Error("WAV_RIFF");
  let fmt,offset,length,p=12;
  while(p<b.length){if(p+8>b.length)throw Error("WAV_TRAILING");const id=str(p,4),n=d.getUint32(p+4,true),end=p+8+n+(n&1);if(end>b.length)throw Error("WAV_TRUNCATED");
    if(id==="fmt "){if(fmt||n<16)throw Error("WAV_FMT");fmt={format:d.getUint16(p+8,true),channels:d.getUint16(p+10,true),rate:d.getUint32(p+12,true),byteRate:d.getUint32(p+16,true),align:d.getUint16(p+20,true),bits:d.getUint16(p+22,true)};}
    if(id==="data"){if(offset!==undefined)throw Error("WAV_DUP_DATA");offset=p+8;length=n;}p=end;}
  if(!fmt||offset===undefined||!((fmt.format===1&&fmt.bits===16)||(fmt.format===3&&fmt.bits===32))||fmt.channels<1||fmt.channels>8||fmt.rate<8000||fmt.rate>192000||fmt.align!==fmt.channels*fmt.bits/8||fmt.byteRate!==fmt.rate*fmt.align||length%fmt.align||!length)throw Error("WAV_UNSUPPORTED_OR_INVALID");
  const frames=length/fmt.align;if(frames/fmt.rate>600)throw Error("WAV_DURATION_LIMIT");
  return {...fmt,frames,sample:(i,ch)=>{let pos=offset+i*fmt.align+ch*fmt.bits/8;let v=fmt.format===1?d.getInt16(pos,true)/32768:d.getFloat32(pos,true);if(!Number.isFinite(v)||Math.abs(v)>1)throw Error("WAV_NONFINITE_OR_RANGE");return v;}};
}

function scanPcm(bytes){
  const w=parseWav(bytes),hop=Math.round(w.rate*.02),guard=hop,min=Math.ceil(w.rate*.002),limit=2/32768,rows=[];let totalRuns=0;
  for(let ch=0;ch<w.channels;ch++){let env=[];for(let i=0;i<w.frames;i+=hop){let sum=0,end=Math.min(w.frames,i+hop);for(let j=i;j<end;j++){let v=w.sample(j,ch);sum+=v*v;}env.push(Math.sqrt(sum/(end-i)));}let max=env.reduce((m,v)=>Math.max(m,v),0),threshold=Math.max(.004,max*.12),live=[];
    for(let i=0;i<env.length;){if(env[i]<threshold){i++;continue;}let j=i+1;while(j<env.length&&env[j]>=threshold)j++;if(j-i>=3)live.push([i,j]);i=j;}
    const active=live.length?{startFrame:live[0][0]*hop,endFrame:Math.min(w.frames,live.at(-1)[1]*hop)}:null,runs=[];
    for(let i=0;i<w.frames;){if(Math.abs(w.sample(i,ch))>limit){i++;continue;}let j=i+1,z=w.sample(i,ch)===0?1:0;while(j<w.frames&&Math.abs(w.sample(j,ch))<=limit){if(w.sample(j,ch)===0)z++;j++;}if(j-i>=min){if(++totalRuns>2048)throw Error("PCM_RUN_LIMIT");runs.push({channel:ch,startFrame:i,endFrame:j,frames:j-i,exactZeroFrames:z,kind:z===j-i?"EXACT_ZERO":"NEAR_ZERO",internal:!!active&&i>=active.startFrame+guard&&j<=active.endFrame-guard});}i=j;}
    rows.push({channel:ch,active,allLow:max<=limit,continuousReference:env.length>=3&&env.every(v=>v>=threshold)&&runs.length===0,runs});}
  return {rate:w.rate,channels:w.channels,format:w.format,bits:w.bits,frames:w.frames,rows};
}

function scopeOK(s){return !!s&&["sessionId","captureId","bootId"].every(k=>typeof s[k]==="string"&&/^[A-Za-z0-9_.:-]{1,128}$/.test(s[k]))&&typeof s.sourceSha==="string"&&/^[a-f0-9]{40}$/.test(s.sourceSha);}

function sameScope(a,b){return scopeOK(a)&&scopeOK(b)&&["sessionId","captureId","bootId","sourceSha"].every(k=>a[k]===b[k]);}

function verifyEvidence(e,scope,kind,max){
  if(!e)return {status:"UNAVAILABLE"};
  if(!sameScope(e.scope,scope)||e.kind!==kind||typeof e.id!=="string"||!/^[A-Za-z0-9_.:-]{1,128}$/.test(e.id)||!["OBSERVED","INCOMPLETE","UNAVAILABLE","INVALID"].includes(e.status))return {status:"INVALID",reason:"EVIDENCE_BINDING"};
  if(e.status!=="OBSERVED"&&e.status!=="INCOMPLETE")return {status:e.status};
  if(!(e.bytes instanceof Uint8Array)||e.bytes.length>max||typeof e.sha256!=="string"||!/^[a-f0-9]{64}$/.test(e.sha256)||sha256(e.bytes)!==e.sha256)return {status:"INVALID",reason:"EVIDENCE_HASH"};
  if(typeof e.source!=="string"||!e.source.length||e.source.length>128)return {status:"INVALID",reason:"EVIDENCE_PROVENANCE"};
  return {status:e.status,record:{id:e.id,kind,source:e.source,sha256:e.sha256,bytes:e.bytes.length},bytes:e.bytes};
}

function decodeAscii(b){let out="";for(let i=0;i<b.length;i+=8192){let a=b.subarray(i,i+8192);if(a.some(v=>v>127))throw Error("NON_ASCII_NORMALIZED_INPUT");out+=String.fromCharCode(...a);}return out;}

function parseJson(b){return JSON.parse(decodeAscii(b));}

function parseHal(bytes){
  const text=decodeAscii(bytes),events=[],seen=new Set();let incomplete=false;
  for(const [i,line] of text.split(/\r?\n/).entries()){if(line.length>4096){incomplete=true;continue;}if(!/TinyalsaSource|pcm_read was late delivering frames/.test(line))continue;
    const m=/^(\d{9,11}\.\d{3,6})\s+(\d+)\s+(\d+)\s+W\s+android\.hardware\.audio@[\d.]+-impl\.ranchu:\s+TinyalsaSource::read:\d+ pcm_read was late delivering frames, inserting ([1-9]\d{0,6}) us of silence\s*$/.exec(line);
    if(!m){incomplete=true;continue;}const key=[m[1],m[2],m[3],m[4]].join(":");if(seen.has(key)){incomplete=true;continue;}seen.add(key);events.push({line:i+1,epochMs:Number(m[1])*1000,durationUs:Number(m[4]),key});if(events.length>256)throw Error("HAL_EVENT_LIMIT");}
  return {events,incomplete};
}

function clockMap(e,scan){
  const a=parseJson(e.bytes);if(a.domain!=="guest_epoch"||a.origin!=="FRAME_CLOCK_CALIBRATION"||a.continuous!==true||!Array.isArray(a.anchors)||a.anchors.length!==2)throw Error("CLOCK_FORMAT");
  const [x,y]=a.anchors,valid=z=>z&&Number.isInteger(z.frame)&&Number.isFinite(z.epochMs)&&z.epochMs>=1e12&&z.epochMs<1e13&&Number.isFinite(z.uncertaintyMs)&&z.uncertaintyMs>=0&&z.uncertaintyMs<=10;
  if(!valid(x)||!valid(y)||x.frame!==0||y.frame!==scan.frames||y.epochMs<=x.epochMs)throw Error("CLOCK_ANCHORS");
  const nominal=scan.frames*1000/scan.rate,actual=y.epochMs-x.epochMs,unc=Math.max(x.uncertaintyMs,y.uncertaintyMs)+Math.abs(actual-nominal);
  if(Math.abs(actual-nominal)>x.uncertaintyMs+y.uncertaintyMs+2||unc>10)throw Error("CLOCK_DRIFT_OR_UNCERTAINTY");
  return {start:x.epochMs,end:y.epochMs,unc,at:f=>x.epochMs+f/scan.frames*actual};
}

function mergeGaps(scan,id){
  const groups=new Map();for(const row of scan.rows)for(const r of row.runs.filter(x=>x.internal)){const key=`${r.startFrame}:${r.endFrame}:${r.kind}`;if(!groups.has(key))groups.set(key,{...r,id:`${id}:gap:${key}`,channels:[]});groups.get(key).channels.push(r.channel);}return [...groups.values()].sort((a,b)=>a.startFrame-b.startFrame||a.endFrame-b.endFrame||a.id.localeCompare(b.id));
}

function correlate(gaps,events,map,rate){
  if(gaps.length>256||events.length>256)return {matches:[],reason:"CORRELATION_LIMIT"};
  const candidates=[];
  for(const g of gaps.filter(x=>x.kind==="EXACT_ZERO")){const start=map.at(g.startFrame),end=map.at(g.endFrame),eligible=events.filter(e=>e.epochMs>=start-map.unc&&e.epochMs<=end+map.unc);
    for(let i=0;i<eligible.length;i++){let sum=0;for(let j=i;j<eligible.length;j++){const e=eligible[j],segStart=start+sum/1000;sum+=e.durationUs;const segEnd=start+sum/1000;if(e.epochMs<segStart-map.unc||e.epochMs>segEnd+map.unc)break;let frames=sum*rate/1e6;if(Math.abs(frames-g.frames)<=1)candidates.push({gapId:g.id,eventIds:eligible.slice(i,j+1).map(e=>e.id)});if(frames>g.frames+1)break;}}}
  if(candidates.length>4096)return {matches:[],reason:"CANDIDATE_LIMIT"};
  const counts=new Map();for(const c of candidates)for(const k of [c.gapId,...c.eventIds])counts.set(k,(counts.get(k)||0)+1);
  const matches=candidates.filter(c=>[c.gapId,...c.eventIds].every(k=>counts.get(k)===1));return {matches,reason:matches.length?"UNIQUE_MATCH":candidates.length?"AMBIGUOUS_MATCH":"NO_MATCH"};
}

function diagnose(input){
  const {scope,originalTestResult,evidence={},expectedQuantumFrames=null}=input;if(!scopeOK(scope)||!["PASS","PASS_WITH_WARNING","FAIL","NOT_TESTED"].includes(originalTestResult))throw Error("INPUT_SCOPE_OR_STATUS");
  const spec={capture:["CAPTURE_PCM",64*1024*1024],reference:["REFERENCE_PCM",64*1024*1024],hal:["HAL_LOG",2*1024*1024],clock:["CAPTURE_CLOCK",16384],halWindow:["HAL_WINDOW",16384],host:["HOST_PCM",64*1024*1024],hostClock:["HOST_CLOCK",16384],pressure:["SCHEDULER_PRESSURE",16384]},v={},coverage={},records=[],findings=[],unknown=[];
  for(const [k,[kind,max]] of Object.entries(spec)){v[k]=verifyEvidence(evidence[k],scope,kind,max);coverage[k]=v[k].status;if(v[k].record)records.push(v[k].record);if(v[k].reason)unknown.push(`${k}:${v[k].reason}`);}
  const duplicates=new Set(records.filter((r,i)=>records.findIndex(x=>x.id===r.id)!==i).map(r=>r.id));if(duplicates.size)for(const k of Object.keys(v))if(duplicates.has(v[k].record?.id)){v[k]={status:"INVALID"};coverage[k]="INVALID";unknown.push(`${k}:DUPLICATE_EVIDENCE_ID`);}
  const read=(k,fn)=>{if(v[k].status!=="OBSERVED")return null;try{return fn(v[k]);}catch(e){coverage[k]="INVALID";unknown.push(`${k}:${e.message}`);return null;}};
  const add=(code,layer,confidence,evidenceIds,limitations=[])=>findings.push({code,layer,confidence,evidenceIds,limitations});
  const pcm=read("capture",e=>scanPcm(e.bytes)),ref=read("reference",e=>scanPcm(e.bytes)),host=read("host",e=>scanPcm(e.bytes));
  const active=!!ref&&ref.rows.every(x=>x.continuousReference);const gaps=pcm?mergeGaps(pcm,v.capture.record.id):[];
  if(pcm&&pcm.rows.some(r=>!r.active))add("NO_SUSTAINED_SIGNAL_OBSERVED","UNKNOWN","OBSERVED",[v.capture.record.id],["No sustained active span; cannot locate internal gaps or infer fault source"]);
  if(gaps.length)add(active?"PCM_GAP_OBSERVED":"PCM_LOW_SIGNAL_OBSERVED","UNKNOWN","OBSERVED",[v.capture.record.id,...(active?[v.reference.record.id]:[])],["Reference activity is whole-file feature, not sample-aligned"]);
  const quantum=Number.isInteger(expectedQuantumFrames)&&expectedQuantumFrames>0?expectedQuantumFrames:null;
  const signature=active&&quantum?gaps.filter(g=>g.kind==="EXACT_ZERO"&&g.frames>=quantum-1&&Math.abs(g.frames-Math.round(g.frames/quantum)*quantum)<=1):[];
  if(signature.length)add("BLOCK_SILENCE_SIGNATURE","GUEST_AUDIO","SUSPECTED",[v.capture.record.id,v.reference.record.id],["Caller-supplied historical quantum; not source proof"]);
  const map=pcm?read("clock",e=>clockMap(e,pcm)):null,hostMap=host?read("hostClock",e=>clockMap(e,host)):null;
  const parsed=read("hal",e=>parseHal(e.bytes));if(parsed?.incomplete){coverage.hal="INCOMPLETE";unknown.push("HAL_LOG_AMBIGUOUS_OR_TRUNCATED");}
  const win=read("halWindow",e=>{const z=parseJson(e.bytes);if(z.domain!=="guest_epoch"||z.complete!==true||!Number.isFinite(z.fromMs)||!Number.isFinite(z.toMs)||z.fromMs>=z.toMs||z.toMs-z.fromMs>900000)throw Error("HAL_WINDOW");return z;});
  let events=[];if(parsed){events=parsed.events.map(e=>({...e,id:`${v.hal.record.id}:line:${e.line}`})).sort((a,b)=>a.epochMs-b.epochMs||a.line-b.line);if(events.length)add("HAL_SILENCE_INSERTION_REPORTED","GUEST_AUDIO","OBSERVED",[v.hal.record.id],["Reported system event; capture association requires clock and coverage"]);}
  const full=!!map&&!!win&&coverage.hal==="OBSERVED"&&win.fromMs<=map.start-map.unc&&win.toMs>=map.end+map.unc;
  let matches=[];if(active&&full){const corr=correlate(gaps,events.filter(e=>e.epochMs>=map.start-map.unc&&e.epochMs<=map.end+map.unc&&e.epochMs>=win.fromMs&&e.epochMs<=win.toMs),map,pcm.rate);matches=corr.matches;if(!matches.length)unknown.push(corr.reason);for(const m of matches)add("HAL_PCM_GAP_CORRELATION","GUEST_AUDIO","CORROBORATED",[v.capture.record.id,v.reference.record.id,v.hal.record.id,v.clock.record.id,v.halWindow.record.id],["Unique matched event duration and time; upstream CPU causality not established"]);}else unknown.push("CLOCK_OR_COVERAGE_UNAVAILABLE");
  let hostMatches=[];if(active&&map&&hostMap&&host){const hg=mergeGaps(host,v.host.record.id);for(const g of gaps){const gs=map.at(g.startFrame),ge=map.at(g.endFrame);for(const h of hg){let hs=hostMap.at(h.startFrame),he=hostMap.at(h.endFrame);if(Math.min(ge,he)-Math.max(gs,hs)>map.unc+hostMap.unc)hostMatches.push({guestGap:g.id,hostGap:h.id});}}if(hostMatches.length)add("HOST_GUEST_LOW_SIGNAL_OVERLAP","HOST_AUDIO","OBSERVED",[v.capture.record.id,v.host.record.id,v.clock.record.id,v.hostClock.record.id],["Time-overlapping observations, not exclusive upstream causation"]);}
  const pressure=read("pressure",e=>{let z=parseJson(e.bytes);if(z.domain!=="guest_epoch"||!Number.isFinite(z.fromMs)||!Number.isFinite(z.toMs)||z.toMs<=z.fromMs||!Number.isFinite(z.stallMs)||z.stallMs<0||z.stallMs>z.toMs-z.fromMs)throw Error("PRESSURE_RANGE");return z;});
  if(pressure)add("SCHEDULING_PRESSURE_OBSERVED","UNKNOWN","OBSERVED",[v.pressure.record.id],["Pressure is not causal attribution"]);
  if(!pcm)unknown.push("CAPTURE_UNAVAILABLE");if(!active)unknown.push("CONTINUOUS_REFERENCE_NOT_ESTABLISHED");unknown.push("UPSTREAM_ROOT_CAUSE_NOT_ESTABLISHED");
  return {schemaVersion:1,scope:{...scope},originalTestResult,coverage,evidence:records.filter(r=>!duplicates.has(r.id)),observations:{pcm,reference:ref,host,halEvents:events,halMatches:matches,hostMatches,signature:signature.map(g=>g.id)},findings,unknownReasons:[...new Set(unknown)]};
}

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
export {sha256,utf8,parseWav,scanPcm,diagnose,runTests};
