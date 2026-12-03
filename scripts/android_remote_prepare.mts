// Vivian remote-session adapter. Uses MiniTools preparation and ownership unchanged.
// No test case is executed; cleanup retains the owned emulator and restores host audio.
process.env.VIVIAN_TEST_TARGET = '1';
const { loadConfig } = await import('../test/core/config.ts');
const { withSessionLock } = await import('../test/core/session-lock.ts');
const { Exit, log, checkSignal, cleanup, registerSignals, openSession,
  closeSessionLog, unrefEmulator, prepareSession, configure } =
  await import('../test/core/session.ts');
const raw = loadConfig();
configure({platform:'android', fast:true, verbose:true, avd:raw.avd,
  ios:raw.ios, gradle:raw.tools.gradle, androidVolume:raw.audio.volume.android});
registerSignals();
process.exitCode = await withSessionLock(async () => {
  if (!openSession()) return 1;
  let status = 0;
  try {
    await prepareSession();
    checkSignal();
  } catch (e) {
    status = e instanceof Exit ? e.code : 1;
    if (!(e instanceof Exit)) log(String(e) + '\n');
  } finally {
    try { status = await cleanup(status); }
    finally { closeSessionLog(); unrefEmulator(); }
  }
  return status;
});
