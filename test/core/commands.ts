import { config, commandTimeout } from './config.ts';
// Action × platform command matrix with host-specific entries where required. No host shell or eval.
export type Context = { host: string; platform: string; audioSink?: string; emulator: string; id: string; AVD: string; APP: string; gradle: string; appdata: string; volumeIndex?: string };
type Command = {argv: string[]; seconds: number};
type CommandTemplate = {argv:string[]};
type Platform = 'android' | 'ios';
type Host = 'darwin' | 'linux';
type PlatformCommand = CommandTemplate | Partial<Record<Host, CommandTemplate>>;

// Action first, platform second. Each argv entry remains a separate argument.
// Placeholders are substituted once, without shell expansion or eval.
const commands: Record<string, Partial<Record<Platform, PlatformCommand>>> = {
  "diagnostics.hostAudio": {
    android: {darwin: {argv: ["xcrun", "swift", "core/audio-diagnostics.swift"]}},
    ios: {argv: ["xcrun", "swift", "core/audio-diagnostics.swift"]},
  },
  "diagnostics.mediaVolume": {
    android: {argv: ["adb", "-s", "${id}", "shell", "cmd", "media_session", "volume", "--stream", "3", "--get"]},
  },
  "audio.mediaVolume.set": {
    android: {argv: ["adb", "-s", "${id}", "shell", "cmd", "media_session", "volume", "--stream", "3", "--set", "${volumeIndex}"]},
  },
  "diagnostics.audioState": {
    android: {argv: ["adb", "-s", "${id}", "shell", "dumpsys", "audio"]},
  },
  "devices.list": {
    android: {argv: ["adb", "devices"]},
    ios: {argv: ["xcrun", "simctl", "list", "devices", "-j"]},
  },
  "devices.bootid": {
    android: {argv: ["adb", "-s", "${id}", "shell", "cat", "/proc/sys/kernel/random/boot_id"]},
    ios: {argv: ["xcrun", "simctl", "spawn", "${id}", "launchctl", "getenv", "MINITOOLS_OWNER"]},
  },
  "devices.mark": {
    ios: {argv: ["xcrun", "simctl", "spawn", "${id}", "launchctl", "setenv", "MINITOOLS_OWNER", "${appdata}"]},
  },
  "fixture.exists": {
    android: {argv: ["adb", "-s", "${id}", "shell", "pm", "path", "${APP}"]},
  },
  "fixture.clear": {
    android: {argv: ["adb", "-s", "${id}", "shell", "run-as", "${APP}", "rm", "-rf", "files/minitest"]},
  },
  "platform.avds": {
    android: {argv: ["${emulator}", "-list-avds"]},
  },
  "platform.devices": {
    android: {argv: ["adb", "devices"]},
    ios: {argv: ["xcrun", "simctl", "list", "devices", "available"]},
  },
  "platform.wait": {
    android: {argv: ["adb", "-s", "${id}", "wait-for-device"]},
  },
  "platform.boot": {
    android: {
      darwin: {argv: ["${emulator}", "-avd", "${AVD}", "-no-window", "-no-boot-anim", "-no-snapshot-load", "-no-snapshot-save", "-allow-host-audio"]},
      linux: {argv: ["${emulator}", "-avd", "${AVD}", "-no-snapshot-load", "-no-snapshot-save", "-no-boot-anim", "-allow-host-audio"]},
    },
    ios: {argv: ["xcrun", "simctl", "boot", "${id}"]},
  },
  "platform.name": {
    android: {argv: ["adb", "-s", "${id}", "emu", "avd", "name"]},
  },
  "platform.ready": {
    android: {argv: ["adb", "-s", "${id}", "shell", "getprop", "sys.boot_completed"]},
    ios: {argv: ["xcrun", "simctl", "bootstatus", "${id}", "-b"]},
  },
  "platform.hostmic": {
    android: {argv: ["adb", "-s", "${id}", "emu", "avd", "hostmicon"]},
  },
  "platform.shutdown": {
    android: {argv: ["adb", "-s", "${id}", "shell", "reboot", "-p"]},
    ios: {argv: ["xcrun", "simctl", "shutdown", "${id}"]},
  },
  "platform.appservice": {
    ios: {argv: ["xcrun", "simctl", "listapps", "${id}"]},
  },
  "app.build": {
    android: {argv: ["${gradle}", "-p", "core/test-app/android", ":app:assembleDebug", "--console=plain"]},
    ios: {argv: ["xcodebuild", "-project", "core/test-app/ios/MiniTestApp.xcodeproj", "-scheme", "MiniTestApp", "-configuration", "Debug", "-sdk", "iphonesimulator", "-derivedDataPath", "${PWD}/core/test-app/ios/build", "CODE_SIGNING_ALLOWED=NO", "build"]},
  },
  "app.install": {
    android: {argv: ["adb", "-s", "${id}", "install", "-r", "core/test-app/android/app/build/outputs/apk/debug/app-debug.apk"]},
    ios: {argv: ["xcrun", "simctl", "install", "${id}", "${PWD}/core/test-app/ios/build/Build/Products/Debug-iphonesimulator/MiniTestApp.app"]},
  },
  "app.clear": {
    android: {argv: ["adb", "-s", "${id}", "shell", "pm", "clear", "${APP}"]},
  },
  "app.start": {
    android: {argv: ["adb", "-s", "${id}", "shell", "am", "start", "-W", "-n", "${APP}/.MainActivity"]},
    ios: {argv: ["xcrun", "simctl", "launch", "${id}", "${APP}"]},
  },
  "app.container": {
    ios: {argv: ["xcrun", "simctl", "get_app_container", "${id}", "${APP}", "data"]},
  },
  "audio.play": {
    android: {
      darwin: {argv: ["afplay", "-v", "${playbackVolume}", "core/assets/tone.wav"]},
      linux: {argv: ["paplay", "--device=${audioSink}", "--volume=65536", "core/assets/tone.wav"]},
    },
    ios: {argv: ["afplay", "-v", "${playbackVolume}", "core/assets/tone.wav"]},
  },
  "audio.stop": {
    android: {argv: ["adb", "-s", "${id}", "shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "minitest://stop", "-n", "${APP}/.MainActivity"]},
    ios: {argv: ["touch", "${appdata}/Documents/minitest/stop.request"]},
  },
  "lifecycle.home": {
    android: {argv: ["adb", "-s", "${id}", "shell", "am", "start", "-W", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.HOME"]},
  },
  "lifecycle.settings": {
    android: {argv: ["adb", "-s", "${id}", "shell", "am", "start", "-W", "-a", "android.settings.SETTINGS"]},
  },
  "screen.off": {
    android: {argv: ["adb", "-s", "${id}", "shell", "input", "keyevent", "223"]},
  },
  "screen.on": {
    android: {argv: ["adb", "-s", "${id}", "shell", "input", "keyevent", "224"]},
  },
  "screen.state": {
    android: {argv: ["adb", "-s", "${id}", "shell", "dumpsys", "power"]},
  },
  "telephony.call": {
    android: {argv: ["adb", "-s", "${id}", "emu", "gsm", "call", "5550100"]},
  },
  "telephony.cancel": {
    android: {argv: ["adb", "-s", "${id}", "emu", "gsm", "cancel", "5550100"]},
  },
  "telephony.state": {
    android: {argv: ["adb", "-s", "${id}", "shell", "dumpsys", "telephony.registry"]},
  },
  "permission.revoke": {
    android: {argv: ["adb", "-s", "${id}", "shell", "pm", "revoke", "${APP}", "android.permission.RECORD_AUDIO"]},
    ios: {argv: ["xcrun", "simctl", "privacy", "${id}", "revoke", "microphone", "${APP}"]},
  },
  "permission.grant": {
    android: {argv: ["adb", "-s", "${id}", "shell", "pm", "grant", "${APP}", "android.permission.RECORD_AUDIO"]},
    ios: {argv: ["xcrun", "simctl", "privacy", "${id}", "grant", "microphone", "${APP}"]},
  },
  "permission.state": {
    android: {argv: ["adb", "-s", "${id}", "shell", "dumpsys", "package", "${APP}"]},
  },
  "fault.stop": {
    android: {argv: ["adb", "-s", "${id}", "shell", "am", "force-stop", "${APP}"]},
    ios: {argv: ["xcrun", "simctl", "terminate", "${id}", "${APP}"]},
  },
  "fault.pid": {
    android: {argv: ["adb", "-s", "${id}", "shell", "pidof", "-s", "${APP}"]},
  },
  "fault.cpu": {
    android: {argv: ["adb", "-s", "${id}", "shell", "sh", "-c", "end=$(( $(date +%s) + 2 )); while [ $(date +%s) -lt \"$end\" ]; do :; done"]},
  },
  "fixture.events": {
    android: {argv: ["adb", "-s", "${id}", "exec-out", "run-as", "${APP}", "cat", "files/minitest/events.txt"]},
    ios: {argv: ["cat", "${appdata}/Documents/minitest/events.txt"]},
  },
  "fixture.wav": {
    android: {argv: ["adb", "-s", "${id}", "exec-out", "run-as", "${APP}", "cat", "files/minitest/capture.wav"]},
    ios: {argv: ["cat", "${appdata}/Documents/minitest/capture.wav"]},
  },
};

export function resolve(action: string, {host, platform, emulator, id, AVD, APP, gradle, appdata, volumeIndex, audioSink}: Context): Command {
  if ((host !== 'darwin' && host !== 'linux') || (platform !== 'android' && platform !== 'ios') || (host === 'linux' && platform !== 'android')) {
    throw new Error(`[UNSUPPORTED] ${host}:${platform}:${action}`);
  }
  const PWD = process.cwd();
  // Vivian integration: override only product-target actions; original fixture matrix remains intact.
  if (process.env.VIVIAN_TEST_TARGET === '1' && APP === 'io.labx.vivian' && (platform === 'android' || platform === 'ios')) {
    const android = platform === 'android';
    // A03 uses only fixed, case-owned stimuli via the existing playback route.
    const a03Stimulus = /^(test\.audio\.)(before|paused|after)$/.exec(action);
    if (a03Stimulus) {
      const playback = resolve('audio.play', {host, platform, emulator, id, AVD, APP, gradle, appdata, volumeIndex, audioSink});
      return {...playback, argv:[...playback.argv.slice(0,-1), `reports/${platform}/a03-stimulus-${a03Stimulus[2]}.wav`]};
    }
    const request = (name:string) => android
      ? ['adb','-s',id,'shell','run-as',APP,'touch',`files/vivian-test/${name}.request`]
      : ['touch',`${appdata}/Documents/vivian-test/${name}.request`];
    const evidence = (name:string) => android
      ? ['adb','-s',id,'exec-out','run-as',APP,'cat',`files/vivian-test/${name}`]
      : ['cat',`${appdata}/Documents/vivian-test/${name}`];
    const overrides: Record<string,string[]> = {
      'app.build': ['node', 'build-vivian.mjs', platform, gradle],
      'app.install': android
        ? ['adb','-s',id,'install','-r','../android/app/build/outputs/apk/debug/app-debug.apk']
        : ['xcrun','simctl','install',id,`${PWD}/../ios/build/Build/Products/Debug-iphonesimulator/App.app`],
      'test.start': request('start'),
      'test.cancel': request('cancel'),
      'test.pause': request('pause'),
      'test.resume': request('resume'),
      'audio.stop': request('stop'),
      'fixture.events': evidence('events.txt'),
      'fixture.wav': evidence('capture.wav'),
      'fixture.pauseFirst': evidence('pause-first.wav'),
      'fixture.pauseSecond': evidence('pause-second.wav'),
      ...(android ? {'diagnostics.recorderFrames': ['adb','-s',id,'logcat','-d','-v','threadtime','-s','VIVIAN-Recorder:I','*:S']} : {}),
    };
    if (Object.hasOwn(overrides, action)) return {argv:overrides[action], seconds:commandTimeout(['test.start','test.cancel','test.pause','test.resume'].includes(action)?'audio.stop':['fixture.pauseFirst','fixture.pauseSecond'].includes(action)?'fixture.wav':action==='diagnostics.recorderFrames'?'diagnostics.audioState':action,platform)};
  }

  const entry = Object.hasOwn(commands, action) ? commands[action][platform] : undefined;
  const command = entry && ('argv' in entry ? entry : entry[host]);
  if (!command) throw new Error(`[UNSUPPORTED] ${host}:${platform}:${action}`);
  if (host === 'linux' && action === 'audio.play') {
    if (!audioSink || !/^[A-Za-z0-9_.-]+$/.test(audioSink)) throw Error('Linux audio not prepared');
    if (config.audio.volume.playback !== 1) throw Error('Linux requires unity playback volume');
  }
  const values = {emulator, id, AVD, APP, gradle, appdata, PWD, volumeIndex, audioSink, playbackVolume: Number.isInteger(config.audio.volume.playback) ? config.audio.volume.playback.toFixed(1) : String(config.audio.volume.playback)};
  return {
    argv: command.argv.map(arg => arg.replace(/\$\{(emulator|id|AVD|APP|gradle|appdata|PWD|volumeIndex|audioSink|playbackVolume)\}/g,
      (_, key: keyof typeof values) => String(values[key]))),
    seconds: commandTimeout(action, platform as Platform)
  };
}
