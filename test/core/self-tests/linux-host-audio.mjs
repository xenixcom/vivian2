import {createLinuxAudio} from "../linux-host-audio.mjs";
function fixture(){
 const mk=(name,index,owner_module,values,mute)=>({name,index,owner_module,channel_map:"front-left,front-right",volume:{"front-left":{value:values[0]},"front-right":{value:values[1]}},mute});
 const src={...mk("viv_in.monitor",11,1,[30000,40000],true),monitor_source:"viv_in"}, dst=mk("viv_out",12,2,[50000,60000],false), ins={...mk("viv_in",10,1,[65536,65536],false),monitor_source:"viv_in.monitor"};
 const state={modules:[{index:1,name:"module-null-sink",argument:"sink_name=viv_in format=s16le rate=44100 channels=2"},{index:2,name:"module-null-sink",argument:"sink_name=viv_out format=s16le rate=44100 channels=2"}],sinks:[ins,dst],sources:[src]};
 const orig=JSON.stringify(state);let fail=false,ignore=false;const writes=[];
 const run=async argv=>{const [,cmd,...args]=argv;if(cmd==="--format=json")return JSON.stringify(args[1]==="modules"?state.modules.map(({index,...m})=>m):state[args[1]]);if(cmd==="list"&&args.join(" ")==="short modules")return state.modules.map(m=>[m.index,m.name,m.argument,"0"].join("\t")).join("\n");writes.push(argv);const d=(cmd.includes("source")?state.sources:state.sinks).find(d=>String(d.index)===args[0]);if(!d)throw Error("unknown device");if(!ignore){if(cmd.endsWith("volume")){d.volume["front-left"].value=Number(args[1]);d.volume["front-right"].value=Number(args[2]);}else d.mute=args[1]==="1";}if(fail){fail=false;throw Error("partial write");}return "";};
 return {state,orig,writes,run,fail:()=>{fail=true},ignore:v=>{ignore=v}};
}
async function tests(factory,make,check){
 const out=[];const makeAdapter=f=>factory(f.run,{input:"viv_in.monitor",output:"viv_out",moduleIds:[1,2]});
 const rejects=async(fn,pattern)=>{try{await fn()}catch(e){check(pattern.test(String(e)),"unexpected error "+e);return}throw Error("expected rejection")};
 const test=async(name,fn)=>{await fn();out.push(name)};
 await test("probe is read-only",async()=>{const f=make();check((await makeAdapter(f).probe()).length===2&&f.writes.length===0,"probe mutated")});
 await test("apply/restore asymmetric volume and mute",async()=>{const f=make(),a=makeAdapter(f);await a.apply();await a.restore();check(JSON.stringify(f.state)===f.orig,"restore mismatch")});
 await test("partial write rollback",async()=>{const f=make(),a=makeAdapter(f);f.fail();await rejects(()=>a.apply(),/partial write/);await a.restore();check(JSON.stringify(f.state)===f.orig,"rollback mismatch")});
 await test("reject wrong module before mutation",async()=>{const f=make();f.state.sources[0].owner_module=2;await rejects(()=>makeAdapter(f).apply(),/ownership/);check(!f.writes.length,"unexpected writes")});
 await test("reject replacement on restore",async()=>{const f=make(),a=makeAdapter(f);await a.apply();f.state.sources[0].index=99;const n=f.writes.length;await rejects(()=>a.restore(),/identity/);check(f.writes.length===n,"replacement mutated")});
 await test("apply readback mismatch",async()=>{const f=make(),a=makeAdapter(f);f.ignore(true);await rejects(()=>a.apply(),/readback/);f.ignore(false);await a.restore();check(JSON.stringify(f.state)===f.orig,"restore mismatch")});
 await test("restore readback mismatch and retry",async()=>{const f=make(),a=makeAdapter(f);await a.apply();f.ignore(true);await rejects(()=>a.restore(),/readback/);f.ignore(false);await a.restore();check(JSON.stringify(f.state)===f.orig,"retry mismatch")});
 await test("playback argv and validation",async()=>{const a=makeAdapter(make());check(JSON.stringify(a.playbackCommand("path with spaces.wav"))===JSON.stringify(["paplay","--device=viv_in","--volume=65536","path with spaces.wav"]),"argv mismatch");await rejects(()=>a.playbackCommand("--help"),/Invalid/);await rejects(()=>a.apply({inputRaw:65537}),/Invalid/)});
 await test("reject inconsistent module argument",async()=>{const f=make();f.state.modules[0].argument="sink_name=foreign";await rejects(()=>makeAdapter(f).apply(),/module unavailable/);check(!f.writes.length,"unexpected writes")});
 return out;
}
const assert=(v,m)=>{if(!v)throw Error(m)};
const passed=await tests(createLinuxAudio,fixture,assert);
for(const name of passed)console.log('PASS '+name);
