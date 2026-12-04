// Deterministic observation contract fixtures; no devices or system changes.
import {parseGuestClock,parseHalDump,parseMiniTestEvents,associateMiniTest,platformCapabilities} from '../system-health/observation.mjs';
function runObservationTests(){
  const tests=[],check=(name,fn)=>{if(!fn())throw Error("TEST_FAIL:"+name);tests.push(name);};
  const base=1700000000000,fmt=(at,msg)=>new Date(base+at).toISOString()+"\t"+msg+"\n",events=fmt(0,"created pid=1")+fmt(100,"capture_started rate=48000")+fmt(3000,"stop_requested")+fmt(3100,"capture_finished bytes=100"),win=parseMiniTestEvents(events,"android");
  const hal=(offset=500)=>`${((base+offset)/1000).toFixed(3)} 291 6819 W android.hardware.audio@7.1-impl.ranchu: TinyalsaSource::read:143 pcm_read was late delivering frames, inserting 15238 us of silence\n`,log=parseHalDump({status:"OK",text:hal()}),clock=parseGuestClock({status:"OK",text:"1700000004.000\n",wallBefore:base+3990,wallAfter:base+4010,monoBefore:10,monoAfter:30});
  const bad=fn=>{try{fn();return false;}catch{return true;}};
  check("Android fixture interval",()=>win.innerStartMs===base+100&&win.innerEndMs===base+3000&&win.frameClock==="UNAVAILABLE");
  check("iOS coarse timestamps",()=>parseMiniTestEvents(events.replace(/\.\d{3}Z/g,"Z"),"ios").precisionMs===1000);
  check("Android nanosecond timestamp",()=>parseMiniTestEvents(events.replace(".100Z",".100123456Z"),"android").innerStartMs===base+100);
  check("truncated events",()=>bad(()=>parseMiniTestEvents(events.slice(0,-1),"android")));
  check("duplicate capture rejected",()=>bad(()=>parseMiniTestEvents(events+fmt(3200,"capture_started rate=48000"),"android")));
  check("clock jump rejected",()=>bad(()=>parseMiniTestEvents(events.replace(new Date(base+3000).toISOString(),new Date(base+50).toISOString()),"android")));
  check("invalid date rejected",()=>bad(()=>parseMiniTestEvents(events.replace("2023-11-14","2023-02-30"),"android")));
  check("capture error rejected",()=>bad(()=>parseMiniTestEvents(events+fmt(3200,"capture_read_error code=-1"),"android")));
  check("HAL bounded coverage and event",()=>log.status==="INCOMPLETE"&&log.events[0].durationUs===15238);
  check("valid clock bracket",()=>clock.rttMs===20&&clock.frameClock==="UNAVAILABLE");
  check("coarse association suspected",()=>associateMiniTest(win,log,clock).level==="SUSPECTED"&&associateMiniTest(win,log,clock).exactFrameCorrelation==="UNAVAILABLE");
  check("old event excluded",()=>associateMiniTest(win,log,clock,[log.events[0].key]).candidateKeys.length===0);
  check("boundary event excluded",()=>associateMiniTest(win,parseHalDump({status:"OK",text:hal(100)}),clock).candidateKeys.length===0);
  check("coarse iOS clock not associated",()=>associateMiniTest({...win,precisionMs:1000},log,clock).level==="UNKNOWN");
  check("missing clock unknown",()=>associateMiniTest(win,log,null).level==="UNKNOWN");
  check("unsupported platform explicit",()=>platformCapabilities("darwin","ios").hal==="UNAVAILABLE"&&platformCapabilities("darwin","android").hal==="UNVERIFIED_ADAPTER"&&bad(()=>platformCapabilities("linux","ios")));
  return {passed:tests.length,tests};
}
export {runObservationTests};
