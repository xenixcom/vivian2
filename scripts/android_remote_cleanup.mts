// Read-only inventory probes followed by unchanged MiniTools management under its lock.
import { loadConfig } from '../test/core/config.ts';
import { resolve } from '../test/core/commands.ts';
import { configure, limit, manage, registerSignals } from '../test/core/session.ts';
import { withSessionLock } from '../test/core/session-lock.ts';
const raw = loadConfig();
// Hosted macOS CoreSimulator startup can exceed the default 15s. Scoped to
// this cleanup process only; preserve full inventory and actual exit status.
raw.timeouts.commands['devices.list'].ios = Math.max(60, raw.timeouts.commands['devices.list'].ios);
console.log('[CLEANUP] ios_inventory_timeout_s=' + raw.timeouts.commands['devices.list'].ios);
configure({platform:'android', fast:false, verbose:false, avd:raw.avd,
  ios:raw.ios, gradle:raw.tools.gradle, androidVolume:raw.audio.volume.android});
registerSignals();
process.exitCode = await withSessionLock(async () => {
  for (const platform of ['android', 'ios']) {
    const start = performance.now();
    let exit = 'exception';
    try {
      const command = resolve('devices.list', {platform, emulator:'', id:'',
        AVD:raw.avd, APP:'io.labx.vivian', gradle:raw.tools.gradle, appdata:''});
      const result = await limit(command.seconds, command.argv, true, true);
      exit = String(result.code);
    } catch {
      // No raw command output or exception text in public logs.
    }
    console.log('[CLEANUP_PROBE] platform=' + platform + ' exit=' + exit
      + ' elapsed_ms=' + Math.round(performance.now()-start));
  }
  const status = await manage(['devices','clear','all']);
  console.log('[CLEANUP_MANAGE] exit=' + status);
  return status;
});
