// CI evidence verification only; reuse the existing MiniTest verdict contract.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sourceIdentityFiles } from '../test/core/source-identity.ts';
import { strictIntegrationResult, requiredCoverage, aggregate } from '../test/core/self-tests/report.ts';
import { VERSION } from '../test/core/version.ts';

export function sourceHashes(root) {
  const files=[...sourceIdentityFiles,'core/experimental/linux-owner-record-test.mjs'];
  for(const dir of ['core/self-tests','core/self-tests/fixtures','demos'])
    for(const entry of fs.readdirSync(path.join(root,dir),{withFileTypes:true}))
      if(entry.isFile())files.push(dir+'/'+entry.name);
  return Object.fromEntries(files.sort().map(name=>[name,createHash('sha256').update(fs.readFileSync(path.join(root,name))).digest('hex')]));
}
export function verify(report,stdout,host,target,hashes,childExit){
  assert(['linux','darwin'].includes(host));
  assert(target==='android'||(host==='darwin'&&target==='ios'));
  assert.equal(childExit,0);
  assert.equal(report.schemaVersion,2);
  assert.equal(report.version,VERSION);
  assert.equal(report.mode,'all');
  assert.equal(report.host,host);
  assert.equal(report.platform,target);
  assert.equal(report.exitCode,0);
  assert.equal(report.config.platform,target);
  assert.equal(report.config.fast,false);
  assert.equal(report.config.verbose,false);
  assert.equal(report.config.testsDir,'demos/');
  assert.deepEqual(report.sha256,hashes);
  const rows=report.results;
  assert(Array.isArray(rows)&&rows.length>0);
  assert(rows.every(r=>['CORE','ENVIRONMENT','INTEGRATION'].includes(r.stage)));
  const stages=['CORE','ENVIRONMENT'];
  for(const stage of stages){
    const matches=rows.filter(r=>r.stage===stage);
    assert(matches.length>0&&matches.every(r=>r.status==='PASS'));
    assert.equal(report.stages[stage.toLowerCase()],'PASS');
    assert.equal(new Set(matches.map(r=>r.name)).size,matches.length);
  }
  const integrations=rows.filter(r=>r.stage==='INTEGRATION');
  assert.equal(integrations.length,1);
  const actual=strictIntegrationResult(target,childExit,stdout);
  assert(['PASS','PASS_WITH_WARNING'].includes(actual.status));
  assert.deepEqual(integrations[0],actual);
  assert.equal(report.stages.integration,actual.status);
  const required=requiredCoverage('all',target,rows);
  assert.equal(required.requiredChecksPassed,true);
  assert.deepEqual(report.requiredCoverage,required);
  assert.equal(report.status,aggregate(rows));
  assert(['PASS','PASS_WITH_WARNING'].includes(report.status));
  // Compare every declared CORE/ENV outcome with its actual emitted line.
  const lines=stdout.split(/\r?\n/);
  for(const stage of stages){
    const expected=rows.filter(r=>r.stage===stage).map(r=>'[SELF_TEST] ['+stage+'] PASS '+r.name).sort();
    const observed=lines.filter(l=>l.startsWith('[SELF_TEST] ['+stage+'] ')).sort();
    assert.deepEqual(observed,expected);
  }
  const footer=lines.filter(l=>/^\[SELF_TEST\] (PASS|PASS_WITH_WARNING|FAIL|NOT_TESTED) — /.test(l));
  assert.equal(footer.length,1);
  assert(footer[0].startsWith('[SELF_TEST] '+report.status+' — '));
  return report.status;
}

function main(){
  try{
    const [host,target,folder,rc]=process.argv.slice(2);
    assert.equal(process.argv.length,6);
    assert.equal(host,process.platform);
    const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../test');
    const report=JSON.parse(fs.readFileSync(path.join(folder,'report.json'),'utf8'));
    const stdout=fs.readFileSync(path.join(folder,'cli.log'),'utf8');
    const status=verify(report,stdout,host,target,sourceHashes(root),Number(rc));
    console.log('SELFTEST_VERIFIED '+status);
    return 0;
  }catch{console.log('SELFTEST_VERIFIED FAIL');return 1;}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=main();
