// Invoked by MiniTools only for the explicit Vivian test target.
import { spawn, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { buildIdentity, fingerprint, reusable, saveStamp, invalidate } from './build-reuse.mjs';
import { fileURLToPath } from 'node:url';
const platform = process.argv[2];
const gradle = process.argv[3];
if (!['android', 'ios'].includes(platform)) throw Error('Invalid platform');
const root = fileURLToPath(new URL('../', import.meta.url));
const test = fileURLToPath(new URL('./', import.meta.url));
let child;
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGALRM']) process.on(signal, () => {
  interrupted = true;
  if (child?.pid) {
    const pid = child.pid;
    try { process.kill(-pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') console.error(error); }
    setTimeout(() => { if (child?.pid === pid) { try { process.kill(-pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') console.error(error); } } }, 5000).unref();
  }
});
async function run(command, args, cwd = root) {
  if (interrupted) throw Error('Build interrupted');
  await new Promise((resolve, reject) => {
    child = spawn(command, args, { cwd, stdio: 'inherit', detached: true });
    child.once('error', reject);
    child.once('close', (code, signal) => { child = undefined; if (code === 0 && !interrupted) resolve(); else reject(Error(`${command}: ${code ?? signal}`)); });
  });
}
const identity = platform === 'android' ? buildIdentity(process.env) : null;
const stamp = identity ? join(process.env.RUNNER_TEMP,'vivian-android-build.json') : null;
const apk = join(root,'android/app/build/outputs/apk/debug/app-debug.apk');
const verify = path => {
  const output = execFileSync('python3',[join(root,'scripts/android_a01_diagnostics.py'),'verify-apk',path],
    {cwd:root,encoding:'utf8',timeout:30000});
  const match = output.match(/harness_present=true sha256=([a-f0-9]{64})/);
  if (!match) throw Error('APK harness verification missing');
  return match[1];
};
const before = fingerprint(root,gradle,identity);
if (stamp && reusable(stamp,before,apk,verify)) {
  console.log('[VIVIAN_BUILD] reuse=verified');
  process.exit(0);
}
if (stamp) invalidate(stamp);
await run('npx', ['--no-install', 'tsc', '-p', 'test/tsconfig.app.json']);
await run('npm', ['run', 'build', '--', '--mode', 'test']);
await run('npx', ['--no-install', 'cap', 'sync', platform]);
if (platform === 'android') {
  // Gradle wrapper/configured path is resolved relative to MiniTools' working directory.
  await run(gradle, ['-p', `${root}android`, ':app:assembleDebug', '--console=plain'], test);
} else {
  await run('xcodebuild', ['-project', 'ios/App/App.xcodeproj', '-scheme', 'App', '-configuration', 'Debug', '-sdk', 'iphonesimulator', '-derivedDataPath', 'ios/build', 'CODE_SIGNING_ALLOWED=NO', 'build']);
}

if (stamp && !interrupted) {
  const after = fingerprint(root,gradle,identity);
  if (before && before === after && saveStamp(stamp,after,apk,verify)) {
    console.log('[VIVIAN_BUILD] reuse=seeded');
  } else {
    console.log('[VIVIAN_BUILD] reuse=not_seeded');
  }
}
