// Host-monotonic command brackets, not a PCM clock or a proof of acoustic onset.
export type CommandBracket = {startMs:number;endMs:number};
export type DurationWindow = {minMs:number;maxMs:number};
export function commandWindow(open:CommandBracket,close:CommandBracket):DurationWindow {
  const values=[open.startMs,open.endMs,close.startMs,close.endMs];
  if(!values.every((v,i)=>Number.isFinite(v)&&v>=0&&(i===0||v>=values[i-1])))throw Error('Invalid command brackets');
  const minMs=close.startMs-open.endMs,maxMs=close.endMs-open.startMs;
  if(!(minMs>0)||!Number.isFinite(maxMs))throw Error('Unresolved recording window');
  return {minMs,maxMs};
}
export function assessWindowDuration(observedMs:number,window:DurationWindow) {
  const {minMs,maxMs}=window;
  if(!Number.isFinite(observedMs)||observedMs<0||!Number.isFinite(minMs)||!Number.isFinite(maxMs)||minMs<=0||maxMs<minMs)throw Error('Invalid duration evidence');
  // Q-03 stays unchanged for EACH possible reference duration. The union and
  // intersection are monotone because t +/- max(150,.05*t) are increasing.
  const tolerance=(t:number)=>Math.max(150,t*.05);
  const possible={minMs:Math.max(0,minMs-tolerance(minMs)),maxMs:maxMs+tolerance(maxMs)};
  const guaranteed={minMs:Math.max(0,maxMs-tolerance(maxMs)),maxMs:minMs+tolerance(minMs)};
  const relation=observedMs<possible.minMs||observedMs>possible.maxMs?'OUTSIDE_ALL':
    observedMs>=guaranteed.minMs&&observedMs<=guaranteed.maxMs?'WITHIN_ALL':'AMBIGUOUS';
  return {observedMs,window,possible,guaranteed:guaranteed.minMs<=guaranteed.maxMs?guaranteed:null,relation,
    insideCommandWindow:observedMs>=minMs&&observedMs<=maxMs,acceptance:false};
}
