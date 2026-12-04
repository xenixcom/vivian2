// H2b1: pure injected-IO adapter prototype, not live runner integration.
function parseEvents(text){
  if(typeof text!=="string"||text.length>256*1024||!text.endsWith("\n"))throw Error("EVENTS_INCOMPLETE");
  const rows=text.trimEnd().split("\n").map(l=>JSON.parse(l));
  if(!rows.length||rows.some((r,i)=>!r||typeof r.event!=="string"||!Number.isSafeInteger(r.at)||r.at<1e12||r.at>=1e13||(i>0&&r.at<rows[i-1].at)))throw Error("EVENTS_INVALID_OR_CLOCK_JUMP");
  const one=(name,match=()=>true)=>{let hits=rows.filter(r=>r.event===name&&match(r));if(hits.length!==1)throw Error("EVENT_COUNT");return hits[0];};
  const ready=one("ready"),start=one("command",r=>r.value==="start"),started=one("start_resolved"),stop=one("command",r=>r.value==="stop"),invoked=one("stop_invoked"),returned=one("stop_returned"),resolved=one("stop_resolved"),saved=one("wav_saved");
  if(!(ready.at<=start.at&&start.at<=started.at&&started.at<=stop.at&&stop.at<=invoked.at&&invoked.at<=returned.at&&returned.at<=resolved.at&&invoked.at<=saved.at)||started.value?.state?.state!=="recording"||resolved.value?.state?.state!=="idle")throw Error("EVENT_ORDER");
  if(rows.some(r=>["error","command_error","entry_error","evidence_error"].includes(r.event)))throw Error("EVENT_ERROR");
  return {clock:"app_wall",outerStartMs:start.at,outerEndMs:resolved.at,innerStartMs:started.at,innerEndMs:invoked.at,readyMs:ready.at,savedMs:saved.at,frameClock:"UNAVAILABLE"};
}

function identityOK(x){
  return !!x&&typeof x.serial==="string"&&/^emulator-\d+$/.test(x.serial)&&typeof x.boot==="string"&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x.boot)&&typeof x.token==="string"&&/^[a-f0-9]{32}$/.test(x.token)&&typeof x.fingerprint==="string"&&/^[a-f0-9]{64}$/.test(x.fingerprint);
}

function sameIdentity(a,b){return identityOK(a)&&identityOK(b)&&["serial","boot","token","fingerprint"].every(k=>a[k]===b[k]);}

function parseGuestClock(result){
  if(!result||result.status!=="OK"||typeof result.text!=="string"||!Number.isFinite(result.wallBefore)||!Number.isFinite(result.wallAfter)||!Number.isFinite(result.monoBefore)||!Number.isFinite(result.monoAfter))return null;
  const m=/^(\d{10})\.(\d{3,9})\s*$/.exec(result.text);
  if(!m)return null;
  const epoch=Number(m[1])*1000+Number("0."+m[2])*1000,rtt=result.monoAfter-result.monoBefore,wallDelta=result.wallAfter-result.wallBefore;
  if(rtt<0||rtt>1000||wallDelta<0||Math.abs(wallDelta-rtt)>20)return null;
  return {epochMs:epoch,hostWallMidMs:(result.wallBefore+result.wallAfter)/2,rttMs:rtt,offsetLowerMs:epoch-result.wallAfter,offsetUpperMs:epoch-result.wallBefore,uncertaintyMs:rtt/2,scope:"POST_ROUND_ONLY",frameClock:"UNAVAILABLE"};
}

function parseHalDump(result){
  if(!result||!["OK","TRUNCATED"].includes(result.status)||typeof result.text!=="string"||result.text.length>2*1024*1024)return {status:"UNAVAILABLE",events:[],earliestMs:null,latestMs:null,issues:["LOG_UNAVAILABLE"]};
  const lines=result.text.split(/\r?\n/),events=[],seen=new Set(),issues=[];let earliest=null,latest=null;
  if(result.status!=="OK"||!result.text.endsWith("\n"))issues.push("PARTIAL_DUMP");
  for(let i=0;i<lines.length;i++){
    const line=lines[i];if(!line.trim()||/^--------- beginning of /.test(line))continue;
    if(line.length>4096){issues.push("OVERSIZE_LINE");continue;}
    const stamp=/^\s*(\d{10,11}\.\d{3,9})\s+/.exec(line);
    if(stamp){const t=Number(stamp[1])*1000;earliest=earliest===null?t:Math.min(earliest,t);latest=latest===null?t:Math.max(latest,t);}
    if(/dropped|chatty|log buffer.*overrun/i.test(line))issues.push("POSSIBLE_LOG_LOSS");
    if(!/TinyalsaSource|pcm_read was late delivering frames/.test(line))continue;
    const m=/^\s*(\d{10,11}\.\d{3,9})\s+(\d+)\s+(\d+)\s+W\s+android\.hardware\.audio@[\d.]+-impl\.ranchu:\s+TinyalsaSource::read:\d+ pcm_read was late delivering frames, inserting ([1-9]\d{0,6}) us of silence\s*$/.exec(line);
    if(!m){issues.push("RELATED_LINE_UNPARSED");continue;}
    const key=[m[1],m[2],m[3],m[4]].join(":");if(seen.has(key)){issues.push("DUPLICATE_LINE");continue;}seen.add(key);
    events.push({key,line:i+1,epochMs:Number(m[1])*1000,durationUs:Number(m[4])});if(events.length>=256){issues.push("EVENT_LIMIT");break;}
  }
  // A bounded log dump is never proof of complete HAL coverage.
  return {status:"INCOMPLETE",events,earliestMs:earliest,latestMs:latest,issues:[...new Set(["BOUNDED_RING_BUFFER",...issues])]};
}

function hostDelta(a,b){
  if(!a||!b||typeof a.boot!=="string"||a.boot!==b.boot||!Number.isFinite(a.monoMs)||!Number.isFinite(b.monoMs)||b.monoMs<=a.monoMs)return {status:"UNAVAILABLE"};
  const counters={};for(const k of ["cpuTotalTicks","cpuIdleTicks","cpuPressureUs","memoryPressureUs"]){const x=a[k],y=b[k];if(Number.isSafeInteger(x)&&Number.isSafeInteger(y)&&x>=0&&y>=x)counters[k]=y-x;}
  if(counters.cpuIdleTicks>counters.cpuTotalTicks)delete counters.cpuIdleTicks;
  return {status:Object.keys(counters).length?"OBSERVED":"UNAVAILABLE",windowMs:b.monoMs-a.monoMs,counters,scope:"WHOLE_TRIAL",causality:"NOT_ESTABLISHED"};
}

function associate(window,log,clock,priorKeys=[]){
  const old=new Set(priorKeys),observed=log.events.map(e=>({...e,previouslyObserved:old.has(e.key)}));
  const compatible=window&&clock&&Math.max(window.outerEndMs,window.savedMs)<=clock.epochMs+clock.uncertaintyMs;
  const candidates=compatible?observed.filter(e=>!e.previouslyObserved&&e.epochMs>=window.innerStartMs&&e.epochMs<=window.innerEndMs):[];
  // Post-round guest date does not prove WebView/guest wall continuity throughout capture.
  return {events:observed,candidateKeys:candidates.map(e=>e.key),level:candidates.length?"SUSPECTED":"UNKNOWN",basis:candidates.length?"APP_WALL_INTERVAL_OVERLAP_UNCALIBRATED":"NO_CURRENT_ASSOCIATION",exactFrameCorrelation:"UNAVAILABLE",clockContinuity:"UNVERIFIED",halCoverage:log.status};
}

async function collectRound(io,{round,original,reportName,expectedOwner,beforeHost,priorKeys=[]}){
  const started=io.mono(),base={schemaVersion:1,round,originalTestResult:original,reportName,observationStatus:"UNAVAILABLE",frameClock:"UNAVAILABLE",diagnosticErrors:[]};
  const fail=code=>({...base,diagnosticErrors:[code],collectorElapsedMs:Math.max(0,io.mono()-started)});
  try{
    if(!Number.isInteger(round)||round<1||round>2||!["PASS","PASS_WITH_WARNING","FAIL","NOT_TESTED"].includes(original)||!/^a01-[A-Za-z0-9_-]{1,100}$/.test(reportName||"")||!identityOK(expectedOwner))return fail("INVALID_REQUEST");
    if(!sameIdentity(expectedOwner,await io.owner()))return fail("OWNER_UNVERIFIED");
    let window=null;try{window=parseEvents(await io.events(reportName));}catch{base.diagnosticErrors.push("APP_WINDOW_UNAVAILABLE");}
    const guard=async()=>sameIdentity(expectedOwner,await io.owner());
    if(!await guard())return fail("OWNER_CHANGED_BEFORE_CLOCK");
    const clockResult=await io.guest(expectedOwner.serial,["shell","date","+%s.%N"],{timeoutMs:5000,maxBytes:256});
    if(!await guard())return fail("OWNER_CHANGED_AFTER_CLOCK");
    const clock=parseGuestClock(clockResult);
    if(!await guard())return fail("OWNER_CHANGED_BEFORE_LOG");
    const raw=await io.guest(expectedOwner.serial,["logcat","-b","main","-b","system","-d","-v","epoch","-t","4000"],{timeoutMs:10000,maxBytes:2*1024*1024});
    if(!await guard())return fail("OWNER_CHANGED_AFTER_LOG");
    const log=parseHalDump(raw),association=associate(window,log,clock,priorKeys);
    let pressure={status:"UNAVAILABLE"};try{pressure=hostDelta(beforeHost,await io.host());}catch{base.diagnosticErrors.push("HOST_COUNTERS_UNAVAILABLE");}
    const findings=[];if(log.events.length)findings.push({code:"HAL_SILENCE_INSERTION_REPORTED",layer:"GUEST_AUDIO",confidence:"OBSERVED",count:log.events.length});if(association.candidateKeys.length)findings.push({code:"HAL_EVENT_NEAR_APP_WINDOW",layer:"GUEST_AUDIO",confidence:"SUSPECTED",count:association.candidateKeys.length});if(pressure.status==="OBSERVED")findings.push({code:"TRIAL_RESOURCE_COUNTERS_OBSERVED",layer:"UNKNOWN",confidence:"OBSERVED"});
    const result={...base,observationStatus:log.status==="UNAVAILABLE"?"INCOMPLETE":"OBSERVED",owner:expectedOwner,window,clock,log:{...log,events:undefined},association,pressure,findings,unknownReasons:["FRAME_CLOCK_UNAVAILABLE","HAL_COVERAGE_NOT_PROVEN","UPSTREAM_ROOT_CAUSE_NOT_ESTABLISHED"],collectorElapsedMs:Math.max(0,io.mono()-started)};
    // Never expose raw through public summary; persistence is injected private storage only.
    await io.savePrivate(reportName,result,typeof raw?.text==="string"&&raw.text.length<=2*1024*1024?raw.text:"");
    return result;
  }catch{return fail("COLLECTOR_OR_PRIVATE_STORE_FAILED");}
}

function publicSummary(result){
  return {round:[1,2].includes(result?.round)?result.round:0,status:["OBSERVED","INCOMPLETE","UNAVAILABLE"].includes(result?.observationStatus)?result.observationStatus:"UNAVAILABLE",halEvents:Math.min(256,result?.association?.events?.length||0),candidateEvents:Math.min(256,result?.association?.candidateKeys?.length||0),frameClock:"UNAVAILABLE"};
}

async function wrapTrial(originalTrial,observe,number){
  // Original failure/throw and exact return value are preserved, regardless of diagnostic failure.
  const result=await originalTrial(number);
  try{await observe(number,result);}catch{}
  return result;
}

async function runTests(){
  const id={serial:"emulator-5554",boot:"11111111-2222-4333-8444-555555555555",token:"a".repeat(32),fingerprint:"b".repeat(64)},base=1700000000000,tests=[],check=async(name,fn)=>{if(!await fn())throw Error("TEST_FAIL:"+name);tests.push(name);};
  const ev=(event,at,value)=>JSON.stringify({event,at:base+at,value}),events=[ev("ready",0),ev("command",100,"start"),ev("start_resolved",200,{state:{state:"recording"}}),ev("command",3300,"stop"),ev("stop_invoked",3310),ev("stop_returned",3500),ev("stop_resolved",3550,{state:{state:"idle"}}),ev("wav_saved",3600)].join("\n")+"\n";
  const hal=(offset=500,tid=6819)=>`${((base+offset)/1000).toFixed(3)} 291 ${tid} W android.hardware.audio@7.1-impl.ranchu: TinyalsaSource::read:143 pcm_read was late delivering frames, inserting 15238 us of silence\n`;
  const raw={status:"OK",text:hal()},clk={status:"OK",text:"1700000004.000\n",wallBefore:base+3990,wallAfter:base+4010,monoBefore:10,monoAfter:30};
  const h1={boot:"host",monoMs:10,cpuTotalTicks:100,cpuIdleTicks:50,cpuPressureUs:100,memoryPressureUs:20},h2={boot:"host",monoMs:100,cpuTotalTicks:200,cpuIdleTicks:60,cpuPressureUs:150,memoryPressureUs:30};
  const setup=(patch={})=>{let calls=[],saved=[],t=0;const io={mono:()=>++t,owner:async()=>id,events:async()=>events,guest:async(serial,args,limit)=>{calls.push({serial,args,limit});return args[0]==="shell"?clk:raw;},host:async()=>h2,savePrivate:async(...args)=>saved.push(args),...patch};return {io,calls,saved};};
  const go=(s,patch={})=>collectRound(s.io,{round:1,original:"FAIL",reportName:"a01-abc",expectedOwner:id,beforeHost:h1,...patch});
  await check("valid event window",()=>parseEvents(events).innerStartMs===base+200);
  await check("truncated event JSONL rejected",()=>{try{parseEvents(events.slice(0,-1));return false;}catch{return true;}});
  await check("clock jump rejected",()=>{try{parseEvents(events.replace(String(base+3310),String(base+10)));return false;}catch{return true;}});
  await check("duplicate start rejected",()=>{try{parseEvents(events+ev("command",3700,"start")+"\n");return false;}catch{return true;}});
  await check("async WAV saved before stop resolved accepted",()=>{let rows=events.trim().split("\n").map(JSON.parse);let saved=rows.pop();saved.at=base+3520;rows.splice(rows.length-1,0,saved);return parseEvents(rows.map(x=>JSON.stringify(x)).join("\n")+"\n").savedMs===base+3520;});
  await check("future app window not associated",()=>associate({...parseEvents(events),savedMs:base+5000},parseHalDump(raw),parseGuestClock(clk)).candidateKeys.length===0);
  await check("valid guest clock bracket",()=>parseGuestClock(clk).rttMs===20);
  await check("guest date unsupported",()=>parseGuestClock({...clk,text:"1700000004.%N\n"})===null);
  await check("wall discontinuity bracket",()=>parseGuestClock({...clk,wallAfter:base+5000})===null);
  await check("long guest RTT rejected",()=>parseGuestClock({...clk,monoAfter:2000})===null);
  await check("HAL parser exact tag duration",()=>parseHalDump(raw).events[0].durationUs===15238);
  await check("bounded dump never full coverage",()=>parseHalDump(raw).status==="INCOMPLETE");
  await check("related malformed log recognized",()=>parseHalDump({...raw,text:hal()+"TinyalsaSource truncated\n"}).issues.includes("RELATED_LINE_UNPARSED"));
  await check("duplicate log records deduped",()=>parseHalDump({...raw,text:hal()+hal()}).events.length===1);
  await check("log truncation explicit",()=>parseHalDump({...raw,status:"TRUNCATED"}).issues.includes("PARTIAL_DUMP"));
  await check("log byte cap",()=>parseHalDump({status:"OK",text:"x".repeat(2*1024*1024+1)}).status==="UNAVAILABLE");
  await check("successful owned collection",async()=>{let s=setup(),d=await go(s);return d.observationStatus==="OBSERVED"&&s.calls.length===2&&s.saved.length===1&&d.findings.some(x=>x.code==="HAL_EVENT_NEAR_APP_WINDOW"&&x.confidence==="SUSPECTED")&&d.originalTestResult==="FAIL";});
  await check("all commands explicit serial/time/size",async()=>{let s=setup();await go(s);return s.calls.every(x=>x.serial===id.serial&&x.limit.timeoutMs<=10000&&x.limit.maxBytes<=2*1024*1024);});
  await check("foreign owner no guest command",async()=>{let s=setup({owner:async()=>({...id,boot:"00000000-0000-0000-0000-000000000000"})});return (await go(s)).observationStatus==="UNAVAILABLE"&&s.calls.length===0;});
  await check("boot changes after clock skips log",async()=>{let n=0,s=setup({owner:async()=>++n<=2?id:{...id,boot:"00000000-0000-0000-0000-000000000000"}});return (await go(s)).diagnosticErrors[0]==="OWNER_CHANGED_AFTER_CLOCK"&&s.calls.length===1&&s.saved.length===0;});
  await check("owner changes after log discards evidence",async()=>{let n=0,s=setup({owner:async()=>++n<=4?id:{...id,fingerprint:"c".repeat(64)}});return (await go(s)).diagnosticErrors[0]==="OWNER_CHANGED_AFTER_LOG"&&s.saved.length===0;});
  await check("invalid report name skips probe",async()=>{let s=setup();return (await go(s,{reportName:"../secret"})).observationStatus==="UNAVAILABLE"&&!s.calls.length;});
  await check("prior round duplicate excluded",async()=>{let s=setup(),d=await go(s,{priorKeys:[parseHalDump(raw).events[0].key]});return d.association.candidateKeys.length===0&&d.association.events[0].previouslyObserved;});
  await check("out of recording interval excluded",async()=>{let s=setup({guest:async(_serial,args)=>args[0]==="shell"?clk:{status:"OK",text:hal(50)}});return (await go(s)).association.candidateKeys.length===0;});
  await check("missing clock never associates",async()=>{let s=setup({guest:async(_serial,args)=>args[0]==="shell"?{status:"ERROR"}:raw});let d=await go(s);return !d.association.candidateKeys.length&&d.findings.some(x=>x.code==="HAL_SILENCE_INSERTION_REPORTED");});
  await check("missing app events never associates",async()=>{let s=setup({events:async()=>""});let d=await go(s);return !d.association.candidateKeys.length&&d.diagnosticErrors.includes("APP_WINDOW_UNAVAILABLE");});
  await check("host whole-trial counters",()=>hostDelta(h1,h2).counters.cpuPressureUs===50&&hostDelta(h1,h2).scope==="WHOLE_TRIAL");
  await check("foreign host boot rejected",()=>hostDelta(h1,{...h2,boot:"other"}).status==="UNAVAILABLE");
  await check("counter reset not negative",()=>!("cpuPressureUs" in hostDelta(h1,{...h2,cpuPressureUs:1}).counters));
  await check("private save failure stays diagnostic",async()=>{let s=setup({savePrivate:async()=>{throw Error("private");}});return (await go(s)).observationStatus==="UNAVAILABLE";});
  await check("public summary excludes raw and owner",async()=>{let s=setup(),d=await go(s);let out=JSON.stringify(publicSummary(d));return !out.includes(id.boot)&&!out.includes(id.token)&&!out.includes("Tinyalsa")&&Object.keys(publicSummary(d)).length===5;});
  await check("no exact frame or CPU root cause claims",async()=>{let d=await go(setup());return d.frameClock==="UNAVAILABLE"&&d.association.exactFrameCorrelation==="UNAVAILABLE"&&d.unknownReasons.includes("UPSTREAM_ROOT_CAUSE_NOT_ESTABLISHED");});
  await check("original return identity preserved",async()=>{let original={status:1};return await wrapTrial(async()=>original,async()=>{throw Error("diagnostic");},1)===original;});
  await check("original exception preserved and observer not called",async()=>{let called=false,e=Error("original");try{await wrapTrial(async()=>{throw e;},async()=>{called=true;},1);return false;}catch(x){return x===e&&!called;}});
  await check("original sequence preserved",async()=>{let order=[];for(let i=1;i<=2;i++)await wrapTrial(async n=>{order.push("trial"+n);return n;},async n=>{order.push("observe"+n);},i);return order.join(",")==="trial1,observe1,trial2,observe2";});
  return {passed:tests.length,tests};
}
export {parseEvents,parseHalDump,parseGuestClock,hostDelta,associate,collectRound,publicSummary,wrapTrial,runTests};
