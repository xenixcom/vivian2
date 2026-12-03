import {createLinuxAudioResources} from "../linux-audio-resources.mjs";
function fixture(){
 let id=1,loadCount=0,failAt=0,uncertainAt=0,ignoreUnload=false;
 const state={modules:[],sinks:[],sources:[]},writes=[];
 const run=async argv=>{
  const [,cmd,...a]=argv;
  if(cmd==="--format=json")return JSON.stringify(a[1]==="modules"?state.modules.map(({index,...m})=>m):state[a[1]]);
  if(cmd==="list"&&a.join(" ")==="short modules")return state.modules.map(m=>[m.index,m.name,m.argument,"0"].join("\t")).join("\n");
  writes.push(argv);
  if(cmd==="load-module"){
   loadCount++;if(loadCount===failAt)throw Error("load failed");
   const n=a[1].split("=")[1],m=id++,s=100+m,r=200+m;
   state.modules.push({index:m,name:a[0],argument:a.slice(1).join(" ")});
   state.sinks.push({name:n,index:s,owner_module:m,monitor_source:n+".monitor"});
   state.sources.push({name:n+".monitor",index:r,owner_module:m,monitor_source:n});
   if(loadCount===uncertainAt)throw Error("lost response");
   return String(m)+"\n";
  }
  if(cmd==="unload-module"){if(!ignoreUnload){const m=Number(a[0]);state.modules=state.modules.filter(x=>x.index!==m);state.sinks=state.sinks.filter(x=>x.owner_module!==m);state.sources=state.sources.filter(x=>x.owner_module!==m);}return "";}
  throw Error("unexpected command");
 };
 return {run,state,writes,fail:n=>{failAt=n},uncertain:n=>{uncertainAt=n},ignore:v=>{ignoreUnload=v}};
}
async function tests(factory,make){
 const out=[],token="1234567890abcdef1234567890abcdef",name="vivian_"+token+"_in";
 const assert=(v,m)=>{if(!v)throw Error(m)};
 const reject=async(fn,p)=>{try{await fn()}catch(e){assert(p.test(String(e)),String(e));return;}throw Error("expected rejection");};
 const test=async(n,fn)=>{await fn();out.push(n)};
 await test("create retain cleanup; no default route changes",async()=>{const f=make(),a=factory(f.run,token);const c=await a.create();assert(c.input===name+".monitor"&&c.moduleIds.length===2,"config");const n=f.writes.length;await a.retain();assert(f.writes.length===n,"retain mutated");await reject(()=>a.dispose(),/shutdown/);await a.dispose({emulatorStopped:true});assert(f.state.modules.length===0&&f.writes.every(x=>["load-module","unload-module"].includes(x[1])),"cleanup");});
 await test("reject occupied device without writes",async()=>{const f=make();f.state.sinks.push({name});await reject(()=>factory(f.run,token).create(),/occupied/);assert(!f.writes.length,"mutated");});
 await test("rollback first module on second failure",async()=>{const f=make(),a=factory(f.run,token);f.fail(2);await reject(()=>a.create(),/load failed/);assert(!f.state.modules.length,"leaked");});
 await test("uncertain load reports residue without adopting",async()=>{const f=make(),a=factory(f.run,token);f.uncertain(2);await reject(()=>a.create(),/unverified residual/);assert(f.state.modules.length===1&&f.state.modules[0].index===2,"wrong cleanup");});
 await test("refuse replacement identity",async()=>{const f=make(),a=factory(f.run,token);await a.create();f.state.sinks[1].index=999;const n=f.writes.length;await reject(()=>a.dispose({emulatorStopped:true}),/identity/);assert(f.writes.length===n,"replacement touched");});
 await test("unload readback failure can retry",async()=>{const f=make(),a=factory(f.run,token);await a.create();f.ignore(true);await reject(()=>a.dispose({emulatorStopped:true}),/not confirmed/);f.ignore(false);await a.dispose({emulatorStopped:true});assert(!f.state.modules.length,"retry failed");});
 await test("reject inconsistent monitor link",async()=>{const f=make(),a=factory(f.run,token);await a.create();f.state.sources[1].monitor_source="foreign";const n=f.writes.length;await reject(()=>a.dispose({emulatorStopped:true}),/ownership/);assert(f.writes.length===n,"foreign device touched");});
 await test("reattach retained identities without writes; confirmed shutdown cleanup",async()=>{const f=make(),a=factory(f.run,token);const c=await a.create(),saved=await a.retain();const n=f.writes.length,b=factory(f.run,token);const resumed=await b.attach(saved);assert(JSON.stringify(c)===JSON.stringify(resumed),"configuration mismatch");assert(f.writes.length===n,"attach mutated");await reject(()=>b.dispose(),/shutdown/);await b.dispose({emulatorStopped:true});assert(f.state.modules.length===0,"cleanup");});
 await test("reattach rejects replacement identity atomically",async()=>{const f=make(),a=factory(f.run,token);await a.create();const saved=await a.retain(),n=f.writes.length;f.state.sinks[1].index=999;const b=factory(f.run,token);await reject(()=>b.attach(saved),/identity/);assert(b.status().state==="new"&&!b.status().owned.length&&f.writes.length===n,"partial adoption");});
 await test("reattach rejects incomplete, foreign or duplicate records",async()=>{const f=make(),a=factory(f.run,token);await a.create();const saved=await a.retain(),n=f.writes.length,b=factory(f.run,token);await reject(()=>b.attach(saved.slice(0,1)),/Invalid/);await reject(()=>b.attach([{...saved[0],name:"foreign"},saved[1]]),/Invalid/);await reject(()=>b.attach([saved[0],{...saved[1],id:saved[0].id}]),/Invalid/);assert(b.status().state==="new"&&f.writes.length===n,"invalid record mutated");});
 return out;
}
for(const name of await tests(createLinuxAudioResources,fixture))console.log('PASS '+name);
