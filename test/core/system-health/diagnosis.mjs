// System Health: pure evidence diagnosis; independent from original audio gate.
// Exact-frame correlation requires independently validated clock calibration and coverage.
import { createHash } from 'node:crypto';
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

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

export {sha256,parseWav,scanPcm,diagnose};
