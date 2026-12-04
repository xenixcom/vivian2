import { config } from './config.ts';
import * as fs from 'node:fs';
import { resolve as pathResolve, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { platform, log, say, pass, fail, limit, text, requireOK, run, read_action, setCallActive, observeA01Capture, Exit } from './session.ts';

async function events(){return text(await read_action('fixture.events',true));}
async function count(name:string){return (await events()).split('\n').filter(l=>l.includes(name)).length;}
async function wait_event(name:string,old:number){for(let i=0;i<config.polling.appEvent.maxAttempts;i++){if(await count(name)>old)return;await sleep(config.polling.appEvent.intervalMs);}log((await events()).split('\n').slice(-20).join('\n')+'\n');fail(`No new App event: ${name}`);}
type PowerResult = Awaited<ReturnType<typeof read_action>>;
function power_ready(expected: string, r: PowerResult): boolean {
  if (r.code) return false;
  const state = text(r);
  const wakefulness = [...state.matchAll(/^\s*mWakefulness=([^\s]+)[ \t]*\r?$/gmi)];
  const changing = [...state.matchAll(/^\s*mWakefulnessChanging=([^\s]+)[ \t]*\r?$/gmi)];
  return wakefulness.length === 1 && changing.length === 1 &&
    wakefulness[0][1].toLowerCase() === expected.toLowerCase() && changing[0][1] === 'false';
}
export async function poll_power(
  expected: string,
  probe: () => Promise<PowerResult>,
  delay: (ms: number) => Promise<void>,
  options: {maxAttempts: number; intervalMs: number},
  observe?: (ready: boolean, attempt: number, result: PowerResult) => void
): Promise<boolean> {
  for (let i = 0; i < options.maxAttempts; i++) {
    const r = await probe();
    const ready = power_ready(expected, r);
    observe?.(ready, i + 1, r);
    if (ready) return true;
    if (i + 1 < options.maxAttempts) await delay(options.intervalMs);
  }
  return false;
}
async function wait_power(expected: string) {
  const options = config.polling.screenState;
  const ready = await poll_power(expected, () => read_action('screen.state'), sleep, options, (ok, attempt, r) => {
    const state = text(r).split('\n').filter(line => /^\s*mWakefulness(?:Changing)?=/.test(line)).map(line => line.trim()).join(' ');
    log(`[${ok ? 'READY' : 'WAIT'}] Power expected=${expected} ${state} exit=${r.code} attempt=${attempt}/${options.maxAttempts}\n`);
  });
  if (!ready) fail(`Screen did not reach ${expected}`);
}
async function wait_call_state(wanted:number){let state='';for(let i=0;i<config.polling.callState.maxAttempts;i++){state=text(await read_action('telephony.state',true));if(new RegExp(`mCallState=${wanted}([^0-9]|$)`).test(state))return;await sleep(config.polling.callState.intervalMs);}const lines=state.split('\n').filter(l=>/mCallState/i.test(l));if(lines.length)log(lines.join('\n')+'\n');fail(`Telephony did not report mCallState=${wanted}`);}
type PidResult = Awaited<ReturnType<typeof read_action>>;
type PidState = 'running' | 'stopped';
export function classify_pid(r: PidResult): PidState {
  const out = r.out.toString().trim();
  const err = r.err?.toString() ?? '';
  if (!err && r.code === 0 && /^[1-9]\d*$/.test(out) && Number.isSafeInteger(Number(out))) return 'running';
  // Only the expected no-match response, not an arbitrary nonzero exit.
  if (!err && r.code === 1 && r.out.length === 0) return 'stopped';
  throw Error(`PID query failed: exit=${r.code}, stdout=${JSON.stringify(out)}, stderr=${JSON.stringify(err)}`);
}
export async function poll_pid(
  expected: PidState,
  probe: () => Promise<PidResult>,
  delay: (ms: number) => Promise<void>,
  options: { maxAttempts: number; intervalMs: number },
  observe?: (state: PidState, attempt: number, result: PidResult) => void
): Promise<boolean> {
  for (let i = 0; i < options.maxAttempts; i++) {
    const result = await probe();
    const state = classify_pid(result);
    observe?.(state, i + 1, result);
    if (state === expected) return true;
    if (i + 1 < options.maxAttempts) await delay(options.intervalMs);
  }
  return false;
}
async function wait_pid(expected: PidState): Promise<void> {
  if (platform !== 'android') fail('PID verification unsupported on this platform');
  const options = config.polling.appPid;
  let ready: boolean;
  try {
    ready = await poll_pid(expected, () => read_action('fault.pid', true), sleep, options, (state, attempt, r) => {
      const pid = state === 'running' ? ` pid=${text(r).trim()}` : '';
      log(`[${state === expected ? 'READY' : 'WAIT'}] App PID expected=${expected} observed=${state}${pid} attempt=${attempt}/${options.maxAttempts}\n`);
    });
  } catch (e) {
    if (e instanceof Exit) throw e;
    fail(String(e));
  }
  if (!ready) fail(expected === 'running' ? 'App PID missing before stop' : 'App PID remains after stop');
}
function dateStamp(){const d=new Date();const p=(n:number)=>String(n).padStart(2,'0');return `${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;}

export type TestSelection = { testsDir: string; test?: string };
const helpers={log,say,pass,fail,limit,text,requireOK,run,read_action,setCallActive,observeA01Capture,events,count,wait_event,wait_power,wait_call_state,wait_pid,dateStamp,sleep};
export type TestAPI = typeof helpers & {platform:string; selected?:string; caseIds:ReadonlySet<string>; audioAnalysisTimeout:number; startCapture:()=>Promise<void>};
export type TestStep = {order:number; platforms?:readonly ('android'|'ios')[]; run:(api:TestAPI)=>Promise<void|{deferredFailure:string}>};
export type TestCase = {id:string; steps:TestStep[]; prepareStandalone?:(api:TestAPI)=>Promise<void>};
type Loaded = {file:string; sha256:string; test:TestCase};
type TestPlan = {loaded:Loaded[]; selected:Loaded[]};
export async function loadTests(selection:TestSelection):Promise<TestPlan> {
  const dir=pathResolve(selection.testsDir);
  const files=fs.readdirSync(dir,{withFileTypes:true}).filter(f=>f.isFile()&&f.name.endsWith('.ts')&&!f.name.endsWith('.d.ts')).map(f=>f.name).sort();
  if(!files.length)throw Error(`No test cases in ${dir}`);
  const loaded:Loaded[]=[];const ids=new Set<string>();
  for(const name of files){
    const file=join(dir,name), sha256=createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const test=(await import(pathToFileURL(file).href)).default as TestCase;
    if(!test || typeof test.id!=='string'||!test.id.trim()||!Array.isArray(test.steps)||!test.steps.length||test.steps.some(s=>!s||!Number.isSafeInteger(s.order)||typeof s.run!=='function'||(s.platforms!==undefined&&(!Array.isArray(s.platforms)||!s.platforms.length||s.platforms.some(p=>p!=='android'&&p!=='ios'))))||(test.prepareStandalone!==undefined&&typeof test.prepareStandalone!=='function'))throw Error(`Invalid test case: ${file}`);
    if(ids.has(test.id))throw Error(`Duplicate test case ID: ${test.id}`);ids.add(test.id);
    loaded.push({file,sha256,test});
  }
  const selected=selection.test===undefined?loaded:loaded.filter(x=>x.test.id===selection.test);
  if(!selected.length)throw Error(`Unknown test case: ${selection.test}`);
  for(const p of ['android','ios']){
    const orders=new Set<number>();
    for(const {test} of selected)for(const step of test.steps){if(step.platforms&&!step.platforms.some(v=>v===p))continue;if(orders.has(step.order))throw Error(`Duplicate test step order ${step.order} on ${p}`);orders.add(step.order);}
  }
  return {loaded,selected};
}
export async function runTests(plan:TestPlan,selection:TestSelection,onStep?: (id:string,order:number)=>void){
  const loaded=plan.selected;
  const api:TestAPI={...helpers,platform,audioAnalysisTimeout:config.timeouts.audioAnalysis,selected:selection.test,caseIds:new Set(loaded.map(x=>x.test.id)),async startCapture(){const before=await count('capture_started');await run('app.start');await wait_event('capture_started',before);}};
  const deferred:string[]=[];
  const steps=loaded.flatMap(({test})=>{
    const supported=test.steps.filter(s=>!s.platforms||s.platforms.some(p=>p===platform));
    if(!supported.length){if(selection.test!==undefined)say(`[NOT_TESTED] ${test.id}: unsupported on ${platform}`);return [];}
    return supported.map(step=>({step,test}));
  }).sort((a,b)=>a.step.order-b.step.order);
  const prepared=new Set<string>();
  // Each case owns its optional prerequisites; the runner does not know case IDs.
  for(const {step,test} of steps){
    if(!prepared.has(test.id)){await test.prepareStandalone?.(api);prepared.add(test.id);}
    const result=await step.run(api);if(result)deferred.push(result.deferredFailure);else onStep?.(test.id,step.order);
  }
  if(deferred.length)fail(deferred.join('; '));pass(`Completed: ${platform}`);
}
export function logTestIdentity(plan:TestPlan){for(const item of plan.loaded){const {file,sha256,test}=item;log(`[SHA256] ${relative(process.cwd(),file)} ${sha256}\n[TEST_CASE] ${test.id} selected=${plan.selected.includes(item)}\n`);}}
