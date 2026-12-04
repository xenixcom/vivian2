// Pure diagnostic processor; separate from original verdict.
function processCollected({metadata,raw,clockRaw,eventsRaw,capture,reference,sessionId,baseSha,referenceSha,previous=null},deps,decode){
  const {sha256,diagnose,parseEvents,parseHalDump,parseGuestClock,hostDelta,associate}=deps;
  const m=metadata,check=(ok)=>{if(!ok)throw Error("DIAGNOSTIC_INPUT_BINDING");};
  check(m?.schema===1&&[1,2].includes(m.round)&&/^a01-[A-Za-z0-9_-]{1,100}$/.test(m.reportName)&&/^\d+-\d+$/.test(sessionId)&&/^[a-f0-9]{40}$/.test(baseSha));
  check(/^emulator-\d+$/.test(m.owner?.serial)&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(m.owner?.boot)&&/^[a-f0-9]{64}$/.test(m.owner?.fingerprint)&&/^[a-f0-9]{32}$/.test(m.owner?.token));
  check(["PASS_OR_WARNING","FAIL_OR_NOT_TESTED"].includes(m.originalAcousticGate)&&m.originalTestResult===null);
  for(const [b,hash,cap] of [[raw,m.rawLogSha256,2*1024*1024],[clockRaw,m.clockSha256,256],[eventsRaw,m.eventsSha256,256*1024],[capture,m.captureSha256,64*1024*1024],[reference,referenceSha,64*1024*1024]])check(b instanceof Uint8Array&&b.length<=cap&&sha256(b)===hash);
  const scope={sessionId,captureId:m.reportName,bootId:m.owner.boot,sourceSha:baseSha};
  const e=(kind,id,bytes,sha256)=>({kind,id,bytes,sha256,scope,status:"OBSERVED",source:"owned-diagnostic-collection"});
  // Internal placeholder only: exact original acoustic status was not observed by the bridge.
  const pcm=diagnose({scope,originalTestResult:"NOT_TESTED",expectedQuantumFrames:672,evidence:{capture:e("CAPTURE_PCM","capture",capture,m.captureSha256),reference:e("REFERENCE_PCM","reference",reference,referenceSha)}});
  delete pcm.originalTestResult;
  let window=null,clock=null,log={status:"UNAVAILABLE",events:[],issues:["DECODE_OR_PARSE_FAILED"]},pressure={status:"UNAVAILABLE"};const errors=[];
  try{window=parseEvents(decode(eventsRaw));}catch{errors.push("APP_WINDOW_UNAVAILABLE");}
  try{clock=parseGuestClock({...m.clock,text:decode(clockRaw)});}catch{errors.push("CLOCK_UNAVAILABLE");}
  try{log=parseHalDump({...m.log,text:decode(raw)});}catch{errors.push("HAL_UNAVAILABLE");}
  try{pressure=hostDelta(m.beforeHost,m.afterHost);}catch{errors.push("PRESSURE_UNAVAILABLE");}
  const samePrevious=previous?.scope?.sessionId===sessionId&&previous?.scope?.sourceSha===baseSha&&previous?.ownerFingerprint===m.owner.fingerprint&&previous?.round===m.round-1;
  const prior=samePrevious?previous.association.events.map(x=>x.key):[];
  const association=associate(window,log,clock,prior);
  const findings=[...pcm.findings];
  if(log.events.length)findings.push({code:"HAL_SILENCE_INSERTION_REPORTED",layer:"GUEST_AUDIO",confidence:"OBSERVED",count:log.events.length,evidenceIds:["hal"]});
  if(association.candidateKeys.length)findings.push({code:"HAL_EVENT_NEAR_APP_WINDOW",layer:"GUEST_AUDIO",confidence:"SUSPECTED",count:association.candidateKeys.length,evidenceIds:["hal","events","guest-clock"]});
  if(pressure.status==="OBSERVED")findings.push({code:"TRIAL_RESOURCE_COUNTERS_OBSERVED",layer:"UNKNOWN",confidence:"OBSERVED",evidenceIds:["metadata"]});
  return {schemaVersion:1,scope,round:m.round,ownerFingerprint:m.owner.fingerprint,originalAcousticGate:m.originalAcousticGate,originalTestResult:null,originalStatusMeaning:m.originalStatusMeaning,collectorElapsedMs:m.collectorElapsedMs,window,clock,frameClock:"UNAVAILABLE",observationCoverage:{...pcm.coverage,hal:log.status,appWindow:window?"OBSERVED":"UNAVAILABLE",guestClock:clock?"OBSERVED":"UNAVAILABLE",pressure:pressure.status},log:{...log,events:undefined},association,pressure,pcm,findings,diagnosticErrors:errors,unknownReasons:[...new Set([...pcm.unknownReasons,"FRAME_CLOCK_UNAVAILABLE","HAL_COVERAGE_NOT_PROVEN","UPSTREAM_ROOT_CAUSE_NOT_ESTABLISHED"])],evidenceHashes:{capture:m.captureSha256,reference:referenceSha,events:m.eventsSha256,hal:m.rawLogSha256,clock:m.clockSha256}};
}

function safeSummary(d){
  return {round:[1,2].includes(d?.round)?d.round:0,pcmObserved:d?.observationCoverage?.capture==="OBSERVED",halCoverage:["INCOMPLETE","UNAVAILABLE"].includes(d?.observationCoverage?.hal)?d.observationCoverage.hal:"UNAVAILABLE",halEvents:Math.min(256,d?.association?.events?.length||0),candidateEvents:Math.min(256,d?.association?.candidateKeys?.length||0),frameClock:"UNAVAILABLE"};
}

function runProcessorTests(deps){
  const {sha256,utf8,makeTone}=deps,base=1700000000000,scope={sessionId:"1-1",baseSha:"a".repeat(40)},owner={serial:"emulator-5554",boot:"11111111-2222-4333-8444-555555555555",token:"a".repeat(32),fingerprint:"b".repeat(64)},reference=makeTone(),capture=makeTone(44100,2,[{start:8820,frames:672}]),clockRaw=utf8("1700000004.000\n"),raw=utf8("1700000000.500 291 6819 W android.hardware.audio@7.1-impl.ranchu: TinyalsaSource::read:143 pcm_read was late delivering frames, inserting 15238 us of silence\n");
  const ev=(event,at,value)=>JSON.stringify({event,at:base+at,value}),eventsRaw=utf8([ev("ready",0),ev("command",100,"start"),ev("start_resolved",200,{state:{state:"recording"}}),ev("command",3300,"stop"),ev("stop_invoked",3310),ev("stop_returned",3500),ev("stop_resolved",3550,{state:{state:"idle"}}),ev("wav_saved",3600)].join("\n")+"\n");
  const metadata={schema:1,round:1,reportName:"a01-abc",owner,originalAcousticGate:"FAIL_OR_NOT_TESTED",originalTestResult:null,originalStatusMeaning:"EXACT_ACOUSTIC_STATUS_NOT_COLLECTED",clock:{status:"OK",wallBefore:base+3990,wallAfter:base+4010,monoBefore:10,monoAfter:30},log:{status:"OK"},captureSha256:sha256(capture),eventsSha256:sha256(eventsRaw),rawLogSha256:sha256(raw),clockSha256:sha256(clockRaw)};
  const input={metadata,raw,clockRaw,eventsRaw,capture,reference,referenceSha:sha256(reference),...scope},decode=b=>String.fromCharCode(...b),run=(patch={})=>processCollected({...input,...patch},deps,decode),tests=[],check=(name,fn)=>{if(!fn())throw Error("TEST_FAIL:"+name);tests.push(name);},has=(d,code,confidence)=>d.findings.some(x=>x.code===code&&x.confidence===confidence),bad=fn=>{try{fn();return false;}catch{return true;}};
  check("combined PCM and HAL direct evidence",()=>has(run(),"PCM_GAP_OBSERVED","OBSERVED")&&has(run(),"HAL_SILENCE_INSERTION_REPORTED","OBSERVED"));
  check("coarse overlap suspected only",()=>has(run(),"HAL_EVENT_NEAR_APP_WINDOW","SUSPECTED")&&!has(run(),"HAL_PCM_GAP_CORRELATION","CORROBORATED"));
  check("original gate preserved exact status unknown",()=>run().originalAcousticGate==="FAIL_OR_NOT_TESTED"&&run().originalTestResult===null&&!("originalTestResult" in run().pcm));
  check("capture tamper rejected",()=>bad(()=>run({capture:reference})));
  check("raw log tamper rejected",()=>bad(()=>run({raw:utf8("different")})));
  check("reference hash mismatch rejected",()=>bad(()=>run({referenceSha:"0".repeat(64)})));
  check("foreign previous round not deduped",()=>run({metadata:{...metadata,round:2},previous:{...run(),ownerFingerprint:"c".repeat(64)}}).association.candidateKeys.length===1);
  check("same owner previous event excluded",()=>run({metadata:{...metadata,round:2},previous:run()}).association.candidateKeys.length===0);
  check("public summary does not expose private data",()=>!JSON.stringify(safeSummary(run())).includes(owner.boot)&&!JSON.stringify(safeSummary(run())).includes("Tinyalsa"));
  check("bounded dump incomplete",()=>run().observationCoverage.hal==="INCOMPLETE");
  check("no decision or causal claim",()=>run().frameClock==="UNAVAILABLE"&&run().unknownReasons.includes("UPSTREAM_ROOT_CAUSE_NOT_ESTABLISHED")&&!["decision","action","retry"].some(k=>k in run()));
  return {passed:tests.length,tests};
}
export {processCollected,safeSummary,runProcessorTests};
