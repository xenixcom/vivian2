import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildIdentity, fingerprint, reusable, saveStamp, invalidate } from '../test/build-reuse.mjs';
const digest = data => createHash('sha256').update(data).digest('hex');
test('reuse requires explicit same-job opt-in',()=>{
  assert.equal(buildIdentity({}),null);
  const e={GITHUB_ACTIONS:'true',VIVIAN_BUILD_REUSE:'1',GITHUB_RUN_ID:'1',
    GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:'a01',GITHUB_SHA:'abc',RUNNER_TEMP:'/tmp/one'};
  assert.ok(buildIdentity(e));
  assert.notEqual(buildIdentity(e),buildIdentity({...e,GITHUB_RUN_ATTEMPT:'2'}));
});
test('fingerprint detects edits, untracked sources and deleted inputs',()=>{
  const root=mkdtempSync(join(tmpdir(),'vivian-fingerprint-'));
  try {
    execFileSync('git',['init','-q'],{cwd:root});
    writeFileSync(join(root,'source.ts'),'one');
    execFileSync('git',['add','source.ts'],{cwd:root});
    const a=fingerprint(root,'gradle','job');
    assert.ok(a);
    writeFileSync(join(root,'source.ts'),'two');
    const b=fingerprint(root,'gradle','job');
    assert.notEqual(a,b);
    writeFileSync(join(root,'new.ts'),'new');
    assert.notEqual(b,fingerprint(root,'gradle','job'));
    rmSync(join(root,'source.ts'));
    assert.equal(fingerprint(root,'gradle','job'),null);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
test('reuse requires exact input, APK bytes and independent harness verifier',()=>{
  const root=mkdtempSync(join(tmpdir(),'vivian-stamp-'));
  try {
    const stamp=join(root,'stamp'),apk=join(root,'app.apk');
    writeFileSync(apk,'apk');
    const verify=()=>digest('apk');
    assert.equal(reusable(stamp,'input',apk,verify),false);
    assert.equal(saveStamp(stamp,'input',apk,verify),true);
    assert.equal(reusable(stamp,'input',apk,verify),true);
    assert.equal(reusable(stamp,'changed',apk,verify),false);
    assert.equal(reusable(stamp,'input',apk,()=>{throw Error('bad harness')}),false);
    writeFileSync(apk,'tampered');
    assert.equal(reusable(stamp,'input',apk,verify),false);
    invalidate(stamp);
    assert.equal(reusable(stamp,'input',apk,verify),false);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
