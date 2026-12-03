// Same-job opt-in cache; never used for normal local builds or iOS.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, rmSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export function buildIdentity(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.VIVIAN_BUILD_REUSE !== '1' ||
      !env.GITHUB_RUN_ID || !env.GITHUB_RUN_ATTEMPT || !env.GITHUB_JOB ||
      !env.RUNNER_TEMP || !env.GITHUB_SHA) return null;
  return JSON.stringify([env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, env.GITHUB_JOB,
    env.GITHUB_SHA, env.RUNNER_TEMP, env.RUNNER_OS, env.RUNNER_ARCH,
    env.JAVA_HOME, env.ANDROID_HOME, env.ANDROID_SDK_ROOT, process.version]);
}
export function fingerprint(root, gradle, identity) {
  if (!identity) return null;
  try {
    const names = execFileSync('git', ['ls-files','-z','--cached','--others','--exclude-standard'],
      {cwd:root,maxBuffer:16*1024*1024}).toString('utf8').split('\0').filter(Boolean);
    const digest = createHash('sha256');
    digest.update(JSON.stringify([identity, gradle]));
    // Include all tracked and non-ignored files, not only today's source layout.
    for (const name of [...new Set(names)].sort()) {
      const file = join(root,name);
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      digest.update(JSON.stringify([name,stat.mode,hash(readFileSync(file))]));
    }
    return digest.digest('hex');
  } catch { return null; }
}
export function reusable(stamp, input, apk, verify) {
  if (!input) return false;
  try {
    const saved = JSON.parse(readFileSync(stamp,'utf8'));
    return saved.input === input && saved.apk === hash(readFileSync(apk)) &&
      verify(apk) === saved.apk;
  } catch { return false; }
}
export function saveStamp(stamp,input,apk,verify) {
  if (!input) return false;
  const digest = hash(readFileSync(apk));
  if (verify(apk) !== digest) throw Error('APK verification mismatch');
  const tmp = stamp + '.tmp';
  writeFileSync(tmp,JSON.stringify({input,apk:digest}),{mode:0o600});
  renameSync(tmp,stamp);
  return true;
}
export function invalidate(stamp) { rmSync(stamp,{force:true}); }
