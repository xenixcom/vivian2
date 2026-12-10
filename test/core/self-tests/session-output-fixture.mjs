import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';

const sizes=[416348,416348,797372];
const payload=size=>Buffer.from(Array.from({length:size},(_,i)=>i%251));
const diagnostic='d'.repeat(240000)+'\n';
if(process.argv[2]==='--child'){
  const session=await import('../session.ts');
  const verbose=process.argv[4]==='true';
  process.chdir(process.argv[3]);
  // Initialize the pipe-backed Node streams before exercising the session.
  void process.stdout; void process.stderr;
  session.configure({platform:'android',fast:false,verbose,avd:'mock',ios:'mock',gradle:'mock',androidVolume:0.6});
  assert(session.openSession());
  try{
    for(const size of sizes){
      const code=`const a=Buffer.alloc(${size});for(let i=0;i<a.length;i++)a[i]=i%251;process.stdout.write(a);process.stderr.write('d'.repeat(240000)+'\\n');`;
      const r=session.requireOK(await session.limit(10,[process.execPath,'-e',code],true,false,undefined,true));
      assert.deepEqual(r.out,payload(size));assert.equal(r.err.toString(),diagnostic);
    }
    const rejected=await session.limit(10,[process.execPath,'-e','process.stdout.write("failure-payload");process.exitCode=7'],true,false,undefined,true);
    assert.equal(rejected.code,7);assert.equal(rejected.out.toString(),'failure-payload');assert.throws(()=>session.requireOK(rejected),e=>e.code===7);
    process.env.VIVIAN_TEST_TARGET='1';
    session.say('[NOT_TESTED] optional environment observation');
    session.markTestsStarted();
    session.say('[NOT_TESTED] A-03: missing product evidence');
    assert.equal(await session.cleanup(0),1);
    session.say('SESSION_OUTPUT_FIXTURE_PASS');
  }finally{session.closeSessionLog();}
}else{
  for(const verbose of [true,false]){
    const dir=mkdtempSync(join(tmpdir(),'vivian-session-output-'));
    const out=[],err=[];
    const child=spawn(process.execPath,[...process.execArgv,fileURLToPath(import.meta.url),'--child',dir,String(verbose)],{stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',b=>out.push(b));child.stderr.on('data',b=>err.push(b));
    child.stdout.pause();child.stderr.pause();
    const closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
    const deadline=setTimeout(()=>child.kill('SIGKILL'),30000);
    try{
      // Deliberately withhold both pipe readers, then drain both concurrently.
      await sleep(500);child.stdout.resume();child.stderr.resume();
      const status=await closed;
      const stdout=Buffer.concat(out).toString(),stderr=Buffer.concat(err).toString();
      assert.deepEqual(status,{code:0,signal:null},stderr.slice(-2000));
      assert.match(stdout,/SESSION_OUTPUT_FIXTURE_PASS/);
      const decode=s=>s.split('\n').filter(l=>l.startsWith('[STDOUT BASE64] ')).map(l=>Buffer.from(l.slice(16),'base64'));
      const expected=Buffer.concat([...sizes.map(payload),Buffer.from('failure-payload')]);
      const log=readFileSync(join(dir,'reports/android/run.log'),'utf8');
      assert.deepEqual(Buffer.concat(decode(log)),expected);
      assert.match(log,/\[DIAGNOSTIC\] NOT_TESTED: optional environment observation/);
      assert.match(log,/\[TEST_RESULT\] platform=android status=NOT_TESTED exitCode=1/);
      assert.match(log,/\[CLEANUP\] platform=android status=PASS/);
      assert.match(log,/\[SESSION_RESULT\] platform=android status=NOT_TESTED exitCode=1/);
      assert.equal(log.split(diagnostic).length-1,3);
      if(verbose){assert.deepEqual(Buffer.concat(decode(stdout)),expected);assert.equal(stderr.split(diagnostic).length-1,3);}
      else{assert.equal(decode(stdout).length,0);assert(!stderr.includes(diagnostic));}
      console.log(`SESSION_OUTPUT_BACKPRESSURE_PASS verbose=${verbose}`);
    }finally{clearTimeout(deadline);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await closed;}rmSync(dir,{recursive:true,force:true});}
  }
}
