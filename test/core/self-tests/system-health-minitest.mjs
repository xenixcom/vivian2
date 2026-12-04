import {collectMiniTest,collectA01} from '../system-health/minitest.mjs';
import {sha256,diagnose} from '../system-health/diagnosis.mjs';
import {parseA01Events,associate,parseMiniTestEvents,parseGuestClock,parseHalDump,associateMiniTest,platformCapabilities} from '../system-health/observation.mjs';
import {makeTone} from './system-health.mjs';
async function runMiniTestFixtures(deps){
  const {makeTone,utf8}=deps,base=1700000000000,tests=[],owner={platform:"android",id:"emulator-5554",boot:"11111111-2222-4333-8444-555555555555",fingerprint:"b".repeat(64),binding:"GUEST_BOOT_ID"};
  const input={host:"linux",platform:"android",sessionId:"11111111-1111-4111-8111-111111111111",captureId:"22222222-2222-4222-8222-222222222222",sourceSha:"a".repeat(40),capture:makeTone(48000,1,[{start:9600,frames:720}]),reference:makeTone(48000,1),originalTestResult:"FAIL"};
  const line=(at,msg)=>new Date(base+at).toISOString()+"\t"+msg+"\n";
  const eventBytes=utf8(line(100,"capture_started rate=48000")+line(3000,"stop_requested")+line(3100,"capture_finished bytes=100"));
  const raw=utf8("1700000000.500 291 6819 W android.hardware.audio@7.1-impl.ranchu: TinyalsaSource::read:143 pcm_read was late delivering frames, inserting 15000 us of silence\n");
  const setup=(patch={})=>{const saved=[],calls=[];const io={owner:async()=>owner,events:async()=>({status:"OK",bytes:eventBytes}),clock:async()=>{calls.push("clock");return {status:"OK",bytes:utf8("1700000004.000\n"),wallBefore:base+3990,wallAfter:base+4010,monoBefore:10,monoAfter:30};},hal:async()=>{calls.push("hal");return {status:"OK",bytes:raw};},decode:b=>String.fromCharCode(...b),persist:async(...x)=>saved.push(x),...patch};return {io,saved,calls};};
  const go=(s,p={})=>collectMiniTest({...input,...p},s.io,deps),check=async(name,fn)=>{if(!await fn())throw Error("TEST_FAIL:"+name);tests.push(name);},bad=async fn=>{try{await fn();return false;}catch{return true;}};
  await check("combined evidence preserves original FAIL",async()=>{let s=setup();await go(s);let d=s.saved[0][1];return d.findings.some(x=>x.code==="PCM_GAP_OBSERVED")&&d.findings.some(x=>x.code==="HAL_EVENT_NEAR_FIXTURE_WINDOW"&&x.confidence==="SUSPECTED")&&d.originalTestResult==="FAIL";});
  await check("no frame or root cause assertion",async()=>{let s=setup();await go(s);let d=s.saved[0][1];return d.coverage.frameClock==="UNAVAILABLE"&&d.unknownReasons.includes("UPSTREAM_ROOT_CAUSE_NOT_ESTABLISHED")&&!d.findings.some(x=>x.confidence==="CORROBORATED");});
  await check("foreign owner no collection",async()=>{let s=setup({owner:async()=>null});return await bad(()=>go(s))&&!s.calls.length&&!s.saved.length;});
  await check("owner change rejected",async()=>{let n=0,s=setup({owner:async()=>++n>=8?{...owner,boot:"33333333-3333-4333-8333-333333333333"}:owner});return await bad(()=>go(s))&&!s.saved.length;});
  await check("missing event window unknown",async()=>{let s=setup({events:async()=>({status:"ERROR",bytes:new Uint8Array(0)})});await go(s);return s.saved[0][1].association.level==="UNKNOWN"&&s.saved[0][1].coverage.events==="UNAVAILABLE";});
  await check("missing HAL not healthy",async()=>{let s=setup({hal:async()=>({status:"ERROR",bytes:new Uint8Array(0)})});await go(s);return s.saved[0][1].coverage.hal==="UNAVAILABLE";});
  await check("iOS no Android commands",async()=>{let s=setup({owner:async()=>({...owner,platform:"ios",id:owner.boot,binding:"SIMULATOR_OWNER_MARKER"})});await go(s,{host:"darwin",platform:"ios"});return !s.calls.length&&s.saved[0][1].ownerBinding==="SIMULATOR_OWNER_MARKER"&&s.saved[0][1].coverage.hal==="UNAVAILABLE";});
  await check("sidecar byte integrity",async()=>{let s=setup();await go(s);let [,d,files]=s.saved[0];return Object.entries(files).every(([k,b])=>d.files[k].sha256===deps.sha256(b)&&d.files[k].bytes===b.length);});
  await check("storage failure explicit",async()=>bad(()=>go(setup({persist:async()=>{throw Error("private");}}))));
  await check("bounded result and redacted summary",async()=>{let s=setup({hal:async()=>({status:"OK",bytes:new Uint8Array(2*1024*1024+1)})});let d=await go(s);return d.halCoverage==="UNAVAILABLE"&&Object.keys(d).length===2&&!JSON.stringify(d).includes(owner.boot);});
  return {passed:tests.length,tests};
}
export const runMiniTestObservationFixtures=()=>runMiniTestFixtures({sha256,diagnose,parseMiniTestEvents,parseGuestClock,parseHalDump,associateMiniTest,platformCapabilities,makeTone,utf8:s=>new TextEncoder().encode(s)});

async function runA01Fixtures(deps){
  const {makeTone,utf8}=deps,base=1700000000000,tests=[];
  const owner={platform:"android",id:"emulator-5554",boot:"11111111-2222-4333-8444-555555555555",fingerprint:"b".repeat(64),binding:"GUEST_BOOT_ID"};
  const input={host:"linux",platform:"android",sessionId:"11111111-1111-4111-8111-111111111111",captureId:"a01-Abc123",sourceSha:"a".repeat(40),capture:makeTone(44100,2,[{start:8820,frames:672}]),reference:makeTone(),originalApiStatus:"PASS"};
  const rows=[["ready",0],["command",100,"start"],["start_resolved",200,{state:{state:"recording"}}],["command",900,"stop"],["stop_invoked",910],["stop_returned",1000],["stop_resolved",1100,{state:{state:"idle"}}],["wav_saved",1200]];
  const events=utf8(rows.map(([event,at,value])=>JSON.stringify({event,at:base+at,value})).join("\n")+"\n");
  const raw=utf8("1700000000.500 291 6819 W android.hardware.audio@7.1-impl.ranchu: TinyalsaSource::read:143 pcm_read was late delivering frames, inserting 15238 us of silence\n");
  const setup=(patch={})=>{const saved=[],calls=[];const io={owner:async()=>owner,events:async()=>({status:"OK",bytes:events}),clock:async()=>{calls.push("clock");return {status:"OK",bytes:utf8("1700000002.000\n"),wallBefore:base+1990,wallAfter:base+2010,monoBefore:10,monoAfter:30};},hal:async()=>{calls.push("hal");return {status:"OK",bytes:raw};},decode:b=>String.fromCharCode(...b),persist:async(...x)=>saved.push(x),...patch};return {io,saved,calls};};
  const go=(s,p={})=>collectA01({...input,...p},s.io,deps),check=async(name,fn)=>{if(!await fn())throw Error("TEST_FAIL:"+name);tests.push(name);},bad=async fn=>{try{await fn();return false;}catch{return true;}};
  await check("A01 API PASS not acoustic verdict",async()=>{let s=setup();await go(s);let d=s.saved[0][1];return d.kind==="A01_SYSTEM_HEALTH"&&d.originalApiStatus==="PASS"&&d.originalAcousticStatus===null&&!("originalTestResult" in d)&&!("originalTestResult" in d.pcm);});
  await check("A01 API FAIL preserved with saved capture",async()=>{let s=setup();await go(s,{originalApiStatus:"FAIL"});return s.saved[0][1].originalApiStatus==="FAIL"&&s.saved[0][1].coverage.capture==="OBSERVED";});
  await check("A01 shared PCM and HAL evidence",async()=>{let s=setup();await go(s);let d=s.saved[0][1];return d.findings.some(x=>x.code==="PCM_GAP_OBSERVED")&&d.findings.some(x=>x.code==="HAL_SILENCE_INSERTION_REPORTED"&&x.confidence==="OBSERVED")&&d.findings.some(x=>x.code==="HAL_EVENT_NEAR_APP_WINDOW"&&x.confidence==="SUSPECTED")&&!d.findings.some(x=>x.confidence==="CORROBORATED");});
  await check("A01 original report and JSONL hash binding",async()=>{let s=setup();await go(s);let [,d,f]=s.saved[0];return d.scope.captureId===input.captureId&&d.scope.sourceSha===input.sourceSha&&Object.keys(f).length===4&&!f["events.txt"]&&f["events.jsonl"]===events&&Object.entries(f).every(([k,b])=>d.files[k].sha256===deps.sha256(b)&&d.files[k].bytes===b.length);});
  await check("A01 invalid report name or status rejected",async()=>await bad(()=>go(setup(),{captureId:"../a01-other"}))&&await bad(()=>go(setup(),{originalApiStatus:"PASS_WITH_WARNING"})));
  await check("A01 foreign owner rejected before probes",async()=>{let s=setup({owner:async()=>null});return await bad(()=>go(s))&&!s.calls.length&&!s.saved.length;});
  await check("A01 changed owner prevents persistence",async()=>{let n=0,s=setup({owner:async()=>++n>=8?{...owner,boot:"33333333-3333-4333-8333-333333333333"}:owner});return await bad(()=>go(s))&&!s.saved.length;});
  await check("A01 missing HAL and invalid event window explicit",async()=>{let s=setup({hal:async()=>({status:"ERROR",bytes:new Uint8Array()}),events:async()=>({status:"OK",bytes:utf8("{}\n")})});await go(s);let d=s.saved[0][1];return d.coverage.events==="UNAVAILABLE"&&d.coverage.hal==="UNAVAILABLE"&&d.association.level==="UNKNOWN";});
  await check("A01 iOS does not probe Android",async()=>{let s=setup({owner:async()=>({...owner,platform:"ios",id:owner.boot,binding:"SIMULATOR_OWNER_MARKER"})});await go(s,{host:"darwin",platform:"ios"});return !s.calls.length&&s.saved[0][1].ownerBinding==="SIMULATOR_OWNER_MARKER"&&s.saved[0][1].coverage.hal==="UNAVAILABLE";});
  await check("A01 diagnostic storage failure explicit",async()=>bad(()=>go(setup({persist:async()=>{throw Error("private");}}))));
  await check("A01 no fabricated frame clock or causal policy",async()=>{let s=setup();let summary=await go(s);let d=s.saved[0][1];return d.coverage.frameClock==="UNAVAILABLE"&&d.coverage.hostPressure==="UNAVAILABLE"&&d.unknownReasons.includes("UPSTREAM_ROOT_CAUSE_NOT_ESTABLISHED")&&Object.keys(summary).length===2&&!JSON.stringify(summary).includes(owner.boot);});
  return {passed:tests.length,tests};
}
export const runA01ObservationFixtures=()=>runA01Fixtures({sha256,diagnose,parseA01Events,associate,parseGuestClock,parseHalDump,platformCapabilities,makeTone,utf8:s=>new TextEncoder().encode(s)});
