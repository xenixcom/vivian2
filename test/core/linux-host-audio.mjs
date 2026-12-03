// L02a isolated candidate; not wired into MiniTools. run(argv) returns stdout or rejects on failure.
// Raw PulseAudio volume is not assumed equivalent to CoreAudio normalized gain.
export function createLinuxAudio(run,{input,output,moduleIds}){
  // Dedicated, pre-provisioned null sinks only. No global default-route mutation.
  if(!/^[A-Za-z0-9_.-]+\.monitor$/.test(input)||!/^[A-Za-z0-9_.-]+$/.test(output)||input===output+".monitor")throw Error("Invalid dedicated audio names");
  if(!Array.isArray(moduleIds)||moduleIds.length!==2||new Set(moduleIds).size!==2||moduleIds.some(x=>!Number.isSafeInteger(x)||x<0))throw Error("Two distinct owned module IDs required");
  const call=(...argv)=>run(["pactl",...argv]);
  const list=async kind=>{const value=JSON.parse(await call("--format=json","list",kind));if(!Array.isArray(value))throw Error("Invalid PulseAudio inventory");return value;};
  const read=async()=>{
    const json=await list("modules");
    const modules=(await call("list","short","modules")).trim().split(/\r?\n/).filter(Boolean).map(line=>{
      const [id,name,argument=""]=line.split("\t");
      if(!/^\d+$/.test(id)||!name)throw Error("Invalid short module inventory");
      return {index:Number(id),name,argument};
    });
    if(new Set(modules.map(m=>m.index)).size!==modules.length)throw Error("Duplicate module ID");
    const sinks=await list("sinks"), sources=await list("sources");
    const one=(items,name)=>{const found=items.filter(x=>x.name===name);if(found.length!==1)throw Error("Missing or ambiguous dedicated device: "+name);return found[0];};
    const src=one(sources,input), dst=one(sinks,output), inputSink=one(sinks,input.slice(0,-8));
    if(src.owner_module!==inputSink.owner_module||src.monitor_source!==inputSink.name||inputSink.monitor_source!==src.name||!moduleIds.includes(src.owner_module)||!moduleIds.includes(dst.owner_module)||src.owner_module===dst.owner_module)throw Error("PulseAudio ownership mismatch");
    for(const d of [inputSink,dst]){
      const argument="sink_name="+d.name+" format=s16le rate=44100 channels=2";
      if(modules.filter(m=>m.index===d.owner_module&&m.name==="module-null-sink"&&m.argument===argument).length!==1||json.filter(m=>m.name==="module-null-sink"&&m.argument===argument).length!==1)throw Error("Owned null sink module unavailable");
    }
    const snap=(kind,d)=>{
      const channels=typeof d.channel_map==="string"?d.channel_map.split(",").map(x=>x.trim()):d.channel_map;
      if(!Number.isSafeInteger(d.index)||d.index<0||typeof d.mute!=="boolean"||!Array.isArray(channels)||!channels.length||new Set(channels).size!==channels.length||!d.volume||Object.keys(d.volume).length!==channels.length)throw Error("Invalid PulseAudio device controls");
      const volumes=channels.map(c=>d.volume[c]?.value);
      if(volumes.some(v=>!Number.isSafeInteger(v)||v<0||v>2147483647))throw Error("Invalid PulseAudio raw volume");
      return {kind,name:d.name,index:d.index,module:d.owner_module,channels,volumes,mute:d.mute};
    };
    return [snap("source",src),snap("sink",dst)];
  };
  const same=(a,b)=>a.kind===b.kind&&a.name===b.name&&a.index===b.index&&a.module===b.module&&JSON.stringify(a.channels)===JSON.stringify(b.channels);
  const controls=(a,b)=>a.mute===b.mute&&JSON.stringify(a.volumes)===JSON.stringify(b.volumes);
  const verifyIdentity=(before,current)=>{if(before.length!==current.length||before.some((d,i)=>!same(d,current[i])))throw Error("PulseAudio device identity changed");};
  let before,dirty=false;
  const write=async(d,target)=>{
    if(JSON.stringify(d.volumes)!==JSON.stringify(target.volumes))await call("set-"+d.kind+"-volume",String(d.index),...target.volumes.map(String));
    if(d.mute!==target.mute)await call("set-"+d.kind+"-mute",String(d.index),target.mute?"1":"0");
  };
  return {
    probe:read,
    async apply({inputRaw=65536,outputRaw=65536}={}){
      if(before)throw Error("Audio transaction already active");
      for(const v of [inputRaw,outputRaw])if(!Number.isSafeInteger(v)||v<0||v>65536)throw Error("Invalid requested PulseAudio raw volume");
      before=await read();const desired=before.map((d,i)=>({...d,volumes:d.volumes.map(()=>i===0?inputRaw:outputRaw),mute:false}));
      // Mark before writes: a command may change state and then fail.
      dirty=true;
      for(let i=0;i<desired.length;i++){const current=await read();verifyIdentity(before,current);await write(current[i],desired[i]);}
      const after=await read();verifyIdentity(before,after);
      if(after.some((d,i)=>!controls(d,desired[i])))throw Error("PulseAudio apply readback mismatch");
      return after;
    },
    async restore(){
      if(!before||!dirty)return;
      const initial=await read();verifyIdentity(before,initial);
      // Revalidate identity ahead of each write. Never write to a replacement device.
      for(let i=0;i<before.length;i++){const current=await read();verifyIdentity(before,current);await write(current[i],before[i]);}
      const after=await read();verifyIdentity(before,after);
      if(after.some((d,i)=>!controls(d,before[i])))throw Error("PulseAudio restore readback mismatch");
      before=undefined;dirty=false;
    },
    playbackCommand(file,rawVolume=65536){
      if(typeof file!=="string"||!file||file.startsWith("-")||file.includes("\0")||!Number.isSafeInteger(rawVolume)||rawVolume<0||rawVolume>65536)throw Error("Invalid playback request");
      return ["paplay","--device="+input.slice(0,-8),"--volume="+rawVolume,file];
    }
  };
}
