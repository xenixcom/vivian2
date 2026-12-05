import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newEvents, verifyCancel } from '../tests/a02.ts';
import { resolve } from '../core/commands.ts';
const e = (event, value) => ({ event, at: 1, value });
const state = state => ({ state });
const valid = () => [e('command','start'),e('start_resolved',{state:state('recording')}),e('command','cancel'),e('cancel_before',{state:state('recording'),recordingMs:3100,cache:{present:true,files:[{name:'a.wav',type:'file',size:4096}]}}),e('cancel_resolved',{returnedVoid:true,state:state('idle'),cache:{present:true,files:[]}}),e('cancel_observed',{observedMs:1100,state:state('idle'),cache:{present:false,files:[]}})];
test('positive Cancel and prior A01 isolation',()=>{const prior=[e('data',{})];assert.doesNotThrow(()=>verifyCancel(newEvents(prior,[...prior,...valid()])));});
for(const [name,mutate] of [
 ['data',a=>a.push(e('data',{}))],['late data',a=>a.push(e('wav_saved',{}))],['error',a=>a.push(e('command_error',{}))],
 ['no active file',a=>a[3].value.cache.files=[]],['header only',a=>a[3].value.cache.files[0].size=44],
 ['short recording',a=>a[3].value.recordingMs=2999],['retained file',a=>a[4].value.cache.files=[{name:'a.wav'}]],
 ['nonidle',a=>a[4].value.state=state('recording')],['bad return',a=>a[4].value.returnedVoid=false],
 ['missing cache readback',a=>delete a[5].value.cache],['short observation',a=>a[5].value.observedMs=999],
 ['duplicate observation',a=>a.push(a[5])],['wrong order',a=>[a[3],a[4]]=[a[4],a[3]]],
 ['missing observation',a=>a.pop()],['stale command',a=>a.unshift(e('command','start'))]
])test(`reject ${name}`,()=>{const a=valid();mutate(a);assert.throws(()=>verifyCancel(a),/A-02:/);});
test('reject replaced or truncated stream',()=>{assert.throws(()=>newEvents([e('ready',1)],[e('ready',2),...valid()]),/replaced/);assert.throws(()=>newEvents(valid(),[]),/truncated/);});
test('Cancel mapping product-only and original stop unchanged',()=>{
 const old=process.env.VIVIAN_TEST_TARGET;
 try{const c={host:'linux',platform:'android',emulator:'emulator',id:'emulator-5554',AVD:'test',APP:'io.labx.vivian',gradle:'gradle',appdata:'/fixture'};
 process.env.VIVIAN_TEST_TARGET='1';
 assert.deepEqual(resolve('test.cancel',c).argv,['adb','-s','emulator-5554','shell','run-as','io.labx.vivian','touch','files/vivian-test/cancel.request']);
 assert.deepEqual(resolve('test.cancel',{...c,host:'darwin',platform:'ios'}).argv,['touch','/fixture/Documents/vivian-test/cancel.request']);
 assert.deepEqual(resolve('audio.stop',c).argv,['adb','-s','emulator-5554','shell','run-as','io.labx.vivian','touch','files/vivian-test/stop.request']);
 assert.throws(()=>resolve('test.cancel',{...c,APP:'io.labx.minitools.probe'}),/UNSUPPORTED/);
 delete process.env.VIVIAN_TEST_TARGET;assert.throws(()=>resolve('test.cancel',c),/UNSUPPORTED/);
 }finally{if(old===undefined)delete process.env.VIVIAN_TEST_TARGET;else process.env.VIVIAN_TEST_TARGET=old;}
});
