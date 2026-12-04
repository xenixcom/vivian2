// Shared read-only observation normalization. No test verdict or handling policy.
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

function parseA01Events(text){
  if(typeof text!=="string"||text.length>256*1024||!text.endsWith("\n"))throw Error("EVENTS_INCOMPLETE");
  const rows=text.trimEnd().split("\n").map(l=>JSON.parse(l));
  if(!rows.length||rows.some((r,i)=>!r||typeof r.event!=="string"||!Number.isSafeInteger(r.at)||r.at<1e12||r.at>=1e13||(i>0&&r.at<rows[i-1].at)))throw Error("EVENTS_INVALID_OR_CLOCK_JUMP");
  const one=(name,match=()=>true)=>{let hits=rows.filter(r=>r.event===name&&match(r));if(hits.length!==1)throw Error("EVENT_COUNT");return hits[0];};
  const ready=one("ready"),start=one("command",r=>r.value==="start"),started=one("start_resolved"),stop=one("command",r=>r.value==="stop"),invoked=one("stop_invoked"),returned=one("stop_returned"),resolved=one("stop_resolved"),saved=one("wav_saved");
  if(!(ready.at<=start.at&&start.at<=started.at&&started.at<=stop.at&&stop.at<=invoked.at&&invoked.at<=returned.at&&returned.at<=resolved.at&&invoked.at<=saved.at)||started.value?.state?.state!=="recording"||resolved.value?.state?.state!=="idle")throw Error("EVENT_ORDER");
  if(rows.some(r=>["error","command_error","entry_error","evidence_error"].includes(r.event)))throw Error("EVENT_ERROR");
  return {clock:"app_wall",outerStartMs:start.at,outerEndMs:resolved.at,innerStartMs:started.at,innerEndMs:invoked.at,readyMs:ready.at,savedMs:saved.at,frameClock:"UNAVAILABLE"};
}

function parseMiniTestEvents(text,platform){
  if(!["android","ios"].includes(platform)||typeof text!=="string"||text.length>256*1024||!text.endsWith("\n"))throw Error("FIXTURE_EVENTS_INCOMPLETE");
  const rows=text.trimEnd().split(/\r?\n/).map(line=>{
    const m=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z\t(.+)$/.exec(line);
    if(!m)throw Error("FIXTURE_EVENT_FORMAT");
    const date=Date.parse(m[1]+(m[2]?"."+m[2].slice(0,3):"")+"Z");
    if(!Number.isSafeInteger(date)||date<1e12||date>=1e13||new Date(date).toISOString().slice(0,19)!==m[1])throw Error("FIXTURE_EVENT_DATE");
    return {at:date,precisionMs:m[2]?Math.max(1,10**(3-m[2].length)):1000,message:m[3]};
  });
  if(rows.some((r,i)=>i>0&&r.at<rows[i-1].at))throw Error("FIXTURE_CLOCK_JUMP");
  const one=rx=>{const hits=rows.filter(r=>rx.test(r.message));if(hits.length!==1)throw Error("FIXTURE_EVENT_COUNT");return hits[0];};
  const started=one(/^capture_started(?: |$)/),stop=one(/^stop_requested(?: |$)/),finished=one(/^capture_finished(?: |$)/);
  if(started.at>stop.at||stop.at>finished.at||rows.some(r=>/^capture_(?:read_)?error(?: |$)/.test(r.message)))throw Error("FIXTURE_EVENT_SEQUENCE");
  return {clock:"fixture_wall",innerStartMs:started.at,innerEndMs:stop.at,outerEndMs:finished.at,savedMs:finished.at,precisionMs:Math.max(started.precisionMs,stop.precisionMs,finished.precisionMs),frameClock:"UNAVAILABLE"};
}

function associateMiniTest(window,log,clock,priorKeys=[]){
  const bounded=window&&window.clock==="fixture_wall"&&window.precisionMs<=10;
  const result=associate(bounded?{...window,innerStartMs:window.innerStartMs+window.precisionMs,innerEndMs:window.innerEndMs-window.precisionMs}:null,log,clock,priorKeys);
  return {...result,basis:result.candidateKeys.length?"FIXTURE_WALL_INTERVAL_OVERLAP_UNCALIBRATED":"NO_CURRENT_ASSOCIATION"};
}

function platformCapabilities(host,platform){
  if(host==="linux"&&platform==="android")return {pcm:"SUPPORTED",hal:"LINUX_ANDROID_VALIDATED_ADAPTER",hostPressure:"LINUX_PROC",frameClock:"UNAVAILABLE"};
  if(host==="darwin"&&platform==="android")return {pcm:"SUPPORTED",hal:"UNVERIFIED_ADAPTER",hostPressure:"UNAVAILABLE",frameClock:"UNAVAILABLE"};
  if(host==="darwin"&&platform==="ios")return {pcm:"SUPPORTED",hal:"UNAVAILABLE",hostPressure:"UNAVAILABLE",frameClock:"UNAVAILABLE"};
  throw Error("UNSUPPORTED_PLATFORM");
}

export {parseA01Events,parseGuestClock,parseHalDump,hostDelta,associate,parseMiniTestEvents,associateMiniTest,platformCapabilities};
