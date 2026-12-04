// Pure capture-boundary contract; I/O and ownership are injected by the live session.
function validOwner(o){
  const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  return !!o&&["android","ios"].includes(o.platform)&&typeof o.id==="string"&&(o.platform==="android"?/^emulator-\d+$/.test(o.id):uuid.test(o.id))&&typeof o.boot==="string"&&uuid.test(o.boot)&&/^[a-f0-9]{64}$/.test(o.fingerprint)&&o.binding===(o.platform==="android"?"GUEST_BOOT_ID":"SIMULATOR_OWNER_MARKER");
}

function sameOwner(a,b){return validOwner(a)&&validOwner(b)&&["platform","id","boot","fingerprint","binding"].every(k=>a[k]===b[k]);}

async function collectCapture(input,io,deps,kind){
  const isA01=kind==='A01';
  const {sha256,diagnose,parseMiniTestEvents,parseGuestClock,parseHalDump,associateMiniTest,platformCapabilities}=deps;
  const {host,platform,sessionId,captureId,sourceSha,capture,reference}=input;
  const originalTestResult=isA01?'NOT_TESTED':input.originalTestResult;
  const capabilities=platformCapabilities(host,platform),uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if(!uuid.test(sessionId)||!(isA01?/^a01-[A-Za-z0-9_-]{1,100}$/.test(captureId):uuid.test(captureId))||!/^[a-f0-9]{40}$/.test(sourceSha)||!(isA01?["PASS","FAIL"].includes(input.originalApiStatus):["PASS","PASS_WITH_WARNING","FAIL"].includes(originalTestResult))||!(capture instanceof Uint8Array)||!(reference instanceof Uint8Array)||capture.length>64*1024*1024||reference.length>64*1024*1024)throw Error("CAPTURE_INPUT");
  const owner=await io.owner();if(!validOwner(owner)||owner.platform!==platform)throw Error("OWNER_UNAVAILABLE");
  const guard=async()=>{if(!sameOwner(owner,await io.owner()))throw Error("OWNER_CHANGED");};
  const empty=()=>new Uint8Array(0);
  const read=async(fn,cap)=>{await guard();let r=await fn();await guard();if(!(r?.bytes instanceof Uint8Array)||r.bytes.length>cap)return {status:"ERROR",bytes:empty()};return r;};
  const events=await read(()=>io.events(owner),256*1024);
  let window=null;try{if(events.status==="OK")window=isA01?deps.parseA01Events(io.decode(events.bytes)):parseMiniTestEvents(io.decode(events.bytes),platform);}catch{}
  let clock=null,log={status:"UNAVAILABLE",events:[],issues:["PLATFORM_OR_SOURCE_UNAVAILABLE"]},raw=empty(),clockBytes=empty();
  if(platform==="android"){
    const c=await read(()=>io.clock(owner),256);clockBytes=c.bytes;try{clock=parseGuestClock({...c,text:io.decode(c.bytes)});}catch{}
    const l=await read(()=>io.hal(owner),2*1024*1024);raw=l.bytes;try{log=parseHalDump({status:l.status,text:io.decode(l.bytes)});}catch{}
  }
  await guard();
  const scope={sessionId,captureId,bootId:owner.boot,sourceSha};
  const ev=(kind,id,bytes)=>({kind,id,bytes,scope,status:"OBSERVED",source:isA01?"owned-a01-capture":"owned-minitest-capture",sha256:sha256(bytes)});
  const pcm=diagnose({scope,originalTestResult,evidence:{capture:ev("CAPTURE_PCM","capture",capture),reference:ev("REFERENCE_PCM","reference",reference)}});
  if(isA01)delete pcm.originalTestResult; // Acoustic verdict is external to this caller.
  const association=isA01?deps.associate(window,log,clock):associateMiniTest(window,log,clock),findings=[...pcm.findings];
  if(log.events.length)findings.push({code:"HAL_SILENCE_INSERTION_REPORTED",layer:"GUEST_AUDIO",confidence:"OBSERVED",count:log.events.length,evidenceIds:["hal"]});
  if(association.candidateKeys.length)findings.push({code:isA01?"HAL_EVENT_NEAR_APP_WINDOW":"HAL_EVENT_NEAR_FIXTURE_WINDOW",layer:"GUEST_AUDIO",confidence:"SUSPECTED",count:association.candidateKeys.length,evidenceIds:["hal","events","clock"]});
  const evidence={"capture.wav":capture,[isA01?"events.jsonl":"events.txt"]:events.bytes,"hal.log":raw,"guest-clock.txt":clockBytes};
  const files=Object.fromEntries(Object.entries(evidence).map(([name,bytes])=>[name,{bytes:bytes.length,sha256:sha256(bytes)}]));
  const result={schemaVersion:1,kind:isA01?"A01_SYSTEM_HEALTH":"MINITEST_SYSTEM_HEALTH",scope,host,platform,ownerBinding:owner.binding,ownerFingerprint:owner.fingerprint,...(isA01?{originalApiStatus:input.originalApiStatus,originalAcousticStatus:null,originalStatusMeaning:"ACOUSTIC_GATE_EXTERNAL"}:{originalTestResult}),capabilities,coverage:{capture:pcm.coverage.capture,reference:pcm.coverage.reference,events:window?"OBSERVED":"UNAVAILABLE",hal:log.status,clock:clock?"OBSERVED":"UNAVAILABLE",hostPressure:"UNAVAILABLE",frameClock:"UNAVAILABLE"},window,clock,hal:{status:log.status,issues:log.issues},association,pcm,findings,files,referenceSha256:sha256(reference),unknownReasons:[...new Set([...pcm.unknownReasons,"FRAME_CLOCK_UNAVAILABLE","HAL_COVERAGE_NOT_PROVEN","UPSTREAM_ROOT_CAUSE_NOT_ESTABLISHED"])]};
  await guard();await io.persist(sessionId,result,evidence);
  return {status:pcm.coverage.capture==="OBSERVED"?"OBSERVED":"INCOMPLETE",halCoverage:log.status};
}
function collectMiniTest(input,io,deps){return collectCapture(input,io,deps,"MINITEST");}
function collectA01(input,io,deps){return collectCapture(input,io,deps,"A01");}
export {collectMiniTest,collectA01,validOwner,sameOwner};
