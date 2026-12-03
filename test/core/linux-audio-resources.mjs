// L02b experimental resource manager. Caller supplies bounded argv executor, unique token, session lock and verified shutdown.
// Caller must verify persisted host/server/emulator identity before attach; resource identities are independently checked here.
export function createLinuxAudioResources(run,token){
  if(typeof token!=="string"||! /^[a-f0-9]{32}$/.test(token))throw Error("Expected unique 128-bit session token");
  const names=["vivian_"+token+"_in","vivian_"+token+"_out"];
  const args=name=>`sink_name=${name} format=s16le rate=44100 channels=2`;
  const call=(...argv)=>run(["pactl",...argv]);
  const list=async kind=>{const v=JSON.parse(await call("--format=json","list",kind));if(!Array.isArray(v))throw Error("Invalid inventory: "+kind);return v;};
  const inventory=async()=>{
    const json=await list("modules");
    const modules=(await call("list","short","modules")).trim().split(/\r?\n/).filter(Boolean).map(line=>{
      const [id,name,argument=""]=line.split("\t");
      if(!/^\d+$/.test(id)||!name)throw Error("Invalid short module inventory");
      return {index:Number(id),name,argument};
    });
    if(new Set(modules.map(m=>m.index)).size!==modules.length)throw Error("Duplicate module ID");
    return {modules,json,sinks:await list("sinks"),sources:await list("sources")};
  };
  const matching=(inv,name)=>inv.modules.filter(m=>m.name==="module-null-sink"&&m.argument===args(name));
  const occupied=(inv,name)=>inv.sinks.some(s=>s.name===name)||inv.sources.some(s=>s.name===name+".monitor")||matching(inv,name).length>0;
  const verify=(inv,name,id)=>{
    if(!Number.isSafeInteger(id)||id<0)throw Error("Invalid module ID");
    const m=matching(inv,name),s=inv.sinks.filter(x=>x.name===name),r=inv.sources.filter(x=>x.name===name+".monitor");
    if(m.length!==1||inv.json.filter(x=>x.name==="module-null-sink"&&x.argument===args(name)).length!==1||m[0].index!==id||s.length!==1||r.length!==1||s[0].owner_module!==id||r[0].owner_module!==id||r[0].monitor_source!==s[0].name||s[0].monitor_source!==r[0].name||!Number.isSafeInteger(s[0].index)||!Number.isSafeInteger(r[0].index))throw Error("Resource ownership mismatch: "+name);
    return {name,id,sinkIndex:s[0].index,sourceIndex:r[0].index};
  };
  const same=(a,b)=>a.name===b.name&&a.id===b.id&&a.sinkIndex===b.sinkIndex&&a.sourceIndex===b.sourceIndex;
  let owned=[],state="new";
  const configuration=()=>({input:names[0]+".monitor",output:names[1],moduleIds:owned.map(x=>x.id),environment:{QEMU_AUDIO_DRV:"pa",QEMU_PA_SOURCE:names[0]+".monitor",QEMU_PA_SINK:names[1],PULSE_SOURCE:names[0]+".monitor",PULSE_SINK:names[1]}});
  const inspect=async()=>{const inv=await inventory();return owned.map(x=>{const y=verify(inv,x.name,x.id);if(!same(x,y))throw Error("Resource identity changed: "+x.name);return y;});};
  const cleanup=async()=>{
    // Caller must hold the session lock and confirm emulator shutdown.
    for(const x of [...owned].reverse()){
      const inv=await inventory();
      const y=verify(inv,x.name,x.id);
      if(!same(x,y))throw Error("Resource identity changed: "+x.name);
      await call("unload-module",String(x.id));
      const after=await inventory();
      if(occupied(after,x.name)||after.modules.some(m=>m.index===x.id))throw Error("Resource removal not confirmed: "+x.name);
      owned=owned.filter(o=>o!==x);
    }
  };
  return {
    async create(){
      if(state!=="new")throw Error("Resource manager already used");
      const inv=await inventory();
      if(names.some(n=>occupied(inv,n)))throw Error("Dedicated name already occupied");
      state="creating";
      try{
        for(const name of names){
          if(occupied(await inventory(),name))throw Error("Dedicated name already occupied");
          const raw=(await call("load-module","module-null-sink",...args(name).split(" "))).trim();
          if(!/^\d+$/.test(raw))throw Error("Module creation outcome uncertain: "+name);
          const id=Number(raw);
          const item=verify(await inventory(),name,id);
          owned.push(item);
        }
        state="active";
        return configuration();
      }catch(e){
        state="failed";
        // An uncertain load is never adopted by name; report possible residue.
        try{await cleanup();}catch(c){throw Error("Provision failed: "+e+"; rollback failed: "+c);}
        const residual=[];
        const after=await inventory();for(const n of names)if(occupied(after,n))residual.push(n);
        throw Error("Provision failed: "+e+(residual.length?"; unverified residual: "+residual.join(","):""));
      }
    },
    // No module creation or control writes. Publish ownership only after every saved identity matches.
    async attach(records){
      if(state!=="new")throw Error("Resource manager already used");
      if(!Array.isArray(records)||records.length!==2||records.some((x,i)=>!x||x.name!==names[i]||![x.id,x.sinkIndex,x.sourceIndex].every(v=>Number.isSafeInteger(v)&&v>=0))||["id","sinkIndex","sourceIndex"].some(k=>records[0][k]===records[1][k]))throw Error("Invalid retained resource identities");
      const inv=await inventory();
      const verified=records.map(x=>{const y=verify(inv,x.name,x.id);if(!same(x,y))throw Error("Resource identity changed: "+x.name);return y;});
      owned=verified;state="active";
      return configuration();
    },
    async retain(){if(state!=="active")throw Error("No active resources");return await inspect();},
    async dispose({emulatorStopped=false}={}){
      if(emulatorStopped!==true)throw Error("Confirmed emulator shutdown required");
      if(state==="new"||state==="creating")throw Error("Invalid cleanup state");
      await cleanup();state="closed";
    },
    status(){return {state,owned:owned.map(x=>({...x}))};}
  };
}
