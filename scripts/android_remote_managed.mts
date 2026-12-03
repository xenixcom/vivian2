// Independent diagnostics: hold MiniTools ownership and host audio transaction
// for the lifetime of the Python mailbox agent. No A01 verdict is produced.
import { spawn } from 'node:child_process';

const credentials = Object.fromEntries(
  ['GH_TOKEN','GITHUB_TOKEN','GITHUB_PAT','GH_ENTERPRISE_TOKEN']
    .filter(k => process.env[k] !== undefined).map(k => [k,process.env[k]!])
);
for (const key of Object.keys(credentials)) delete process.env[key];
process.env.VIVIAN_TEST_TARGET = '1';
const { loadConfig } = await import('../test/core/config.ts');
const { withSessionLock } = await import('../test/core/session-lock.ts');
const { Exit, log, checkSignal, cleanup, registerSignals, openSession,
  closeSessionLog, unrefEmulator, prepareSession, configure, read_action } =
  await import('../test/core/session.ts');
const raw = loadConfig();
configure({platform:'android', fast:true, verbose:false, avd:raw.avd,
  ios:raw.ios, gradle:raw.tools.gradle, androidVolume:raw.audio.volume.android});
registerSignals();
process.exitCode = await withSessionLock(async () => {
  if (!openSession()) return 1;
  let status = 1;
  let prepared = false;
  try {
    await prepareSession();
    prepared = true;
    checkSignal();
    const child = spawn('python3', ['../scripts/android_remote_session.py'], {
      cwd: process.cwd(), stdio:['ignore','inherit','inherit'],
      env:{...process.env,...credentials,VIVIAN_REMOTE_MANAGED_AUDIO:'1'}
    });
    const forward = () => { child.kill('SIGTERM'); };
    process.on('SIGINT',forward);
    process.on('SIGTERM',forward);
    try {
      status = await new Promise<number>((resolve,reject) => {
        child.once('error',reject);
        child.once('close',(code)=>resolve(code ?? 1));
      });
    } finally {
      process.off('SIGINT',forward);
      process.off('SIGTERM',forward);
    }
    checkSignal();
  } catch (e) {
    status = e instanceof Exit ? e.code : 1;
    if (!(e instanceof Exit)) log('Managed audio session failed\n');
  } finally {
    try {
      if (prepared) {
        try { if ((await read_action('fault.stop',true)).code) status=1; }
        catch { status=1; }
      }
      status = await cleanup(status);
    } finally { closeSessionLog(); unrefEmulator(); }
  }
  return status;
});
