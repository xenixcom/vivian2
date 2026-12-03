// Host audio changes are transactional: snapshot both directions before writing,
// verify the final combined state, then restore those exact device controls.
export type Direction = 'input'|'output';
export type Control = {kind:'volume'|'mute';element:number;value:number;writable:boolean};
export type DeviceIdentity = {direction:Direction;id:number;uid:string};
export type DeviceSnapshot = DeviceIdentity & {controls:Control[]};
export type AudioWrite = DeviceIdentity & Pick<Control,'kind'|'element'|'value'>;
type Backend = (args:string[])=>Promise<string>;
const equal=(a:number,b:number,kind:Control['kind'])=>Math.abs(a-b)<=(kind==='volume'?0.0001:0);
const identity=(d:DeviceSnapshot):DeviceIdentity=>({direction:d.direction,id:d.id,uid:d.uid});
const sameDevice=(a:DeviceIdentity,b:DeviceIdentity)=>a.direction===b.direction&&a.id===b.id&&a.uid===b.uid;
const find=(d:DeviceSnapshot,c:Control)=>d.controls.find(x=>x.kind===c.kind&&x.element===c.element);
function parse(raw:string):DeviceSnapshot[]{
  const data=JSON.parse(raw);
  if(!Array.isArray(data)||data.length!==2||!['input','output'].every(k=>data.filter(d=>d?.direction===k).length===1))throw Error('Invalid CoreAudio device snapshot');
  for(const d of data){
    if(!Number.isInteger(d.id)||d.id<=0||typeof d.uid!=='string'||!d.uid||!Array.isArray(d.controls))throw Error('Invalid CoreAudio device identity');
    const keys=new Set<string>();
    for(const c of d.controls){
      if(!['volume','mute'].includes(c.kind)||!Number.isInteger(c.element)||c.element<0||typeof c.writable!=='boolean'||!Number.isFinite(c.value)||c.value<0||c.value>1||(c.kind==='mute'&&!Number.isInteger(c.value)))throw Error('Invalid CoreAudio control');
      const key=`${c.kind}:${c.element}`;if(keys.has(key))throw Error('Duplicate CoreAudio control');keys.add(key);
    }
  }
  return data;
}
export class HostAudioTransaction {
  private before?:DeviceSnapshot[];
  private dirty=false;
  private call:Backend;
  private say:(line:string)=>void;
  constructor(call:Backend,say:(line:string)=>void){this.call=call;this.say=say;}
  private async snapshot(devices?:DeviceSnapshot[]){
    const result=parse(await this.call(['snapshot',...(devices?[JSON.stringify(devices.map(identity))]:[])]));
    if(devices&&devices.some(d=>!result.some(x=>sameDevice(x,d))))throw Error('CoreAudio device identity changed');
    return result;
  }
  private async write(writes:AudioWrite[]){if(writes.length)await this.call(['write',JSON.stringify(writes)]);}
  private record(d:DeviceSnapshot,c:Control,target:number){return {...identity(d),kind:c.kind,element:c.element,value:target};}
  private unsupported(message:string,policy:string){if(policy==='required')throw Error(message);this.say(`[NOT_TESTED] ${message}`);}
  async apply(input:number,output:number,policy:string){
    if(policy==='observe'){this.say('[NOT_TESTED] Host volume/mute enforcement disabled by audio.hostVolumePolicy=observe');return;}
    const before=await this.snapshot();this.before=before;
    const writes:AudioWrite[]=[];
    for(const d of before){
      const target=d.direction==='input'?input:output;
      for(const kind of ['volume','mute'] as const){
        const controls=d.controls.filter(c=>c.kind===kind).sort((a,b)=>a.element-b.element);
        const desired=kind==='volume'?target:0;
        if(!controls.length){this.unsupported(`Host ${d.direction}: no readable ${kind} property`,policy==='required'&&kind==='mute'?'supported':policy);continue;}
        // Writing master controls may also change channel controls. Verify the
        // whole state after both directions have been written (including linked devices).
        if(controls.some(c=>!equal(c.value,desired,kind)))for(const c of controls)if(c.writable)writes.push(this.record(d,c,desired));
      }
    }
    this.say(`[HOST_AUDIO] before=${JSON.stringify(before)} targets=${JSON.stringify({input,output,mute:0,policy})}`);
    // A write may partly succeed before the subprocess returns an error.
    if(writes.length){this.dirty=true;await this.write(writes);}
    const after=await this.snapshot(before);
    for(const d of before){
      const actual=after.find(a=>sameDevice(a,d))!;
      for(const c of d.controls){
        const a=find(actual,c),desired=c.kind==='mute'?0:d.direction==='input'?input:output;
        if(!a)throw Error(`Host ${d.direction} ${c.kind} element ${c.element}: readback unavailable`);
        if(!equal(a.value,desired,c.kind)){
          if(d.controls.some(x=>x.kind===c.kind&&x.writable))throw Error(`Host ${d.direction} ${c.kind} element ${c.element}: requested ${desired}, read back ${a.value}`);
          this.unsupported(`Host ${d.direction} ${c.kind} element ${c.element}: read-only value ${a.value}, requested ${desired}`,policy);
        }
      }
    }
    this.say(`[HOST_AUDIO] confirmed=${JSON.stringify(after)}`);
  }
  async restore(){
    if(!this.before||!this.dirty)return;
    const before=this.before;
    // Snapshot the recorded device IDs/UIDs, not whatever happens to be the default route now.
    // If readback is temporarily unavailable still attempt restoration of all recorded writable values.
    let current:DeviceSnapshot[]|undefined;
    try{current=await this.snapshot(before);}catch(e){this.say(`[HOST_AUDIO] pre-restore readback unavailable: ${String(e)}`);}
    const changed=!current||before.some(d=>{const a=current!.find(x=>sameDevice(x,d))!;return d.controls.some(c=>{const x=find(a,c);return !x||!equal(x.value,c.value,c.kind);});});
    let writeError:unknown;
    if(changed){
      const writes=before.flatMap(d=>[...d.controls].sort((a,b)=>a.element-b.element).filter(c=>c.writable).map(c=>this.record(d,c,c.value)));
      try{await this.write(writes);}catch(e){writeError=e;}
    }
    const restored=await this.snapshot(before);
    for(const d of before){const a=restored.find(x=>sameDevice(x,d))!;for(const c of d.controls){const x=find(a,c);if(!x||!equal(x.value,c.value,c.kind))throw Error(`Host ${d.direction} ${c.kind} element ${c.element}: restoration readback mismatch`);}}
    if(writeError)throw writeError;
    this.dirty=false;this.say('[HOST_AUDIO] original volume/mute controls restored and verified');
  }
}
