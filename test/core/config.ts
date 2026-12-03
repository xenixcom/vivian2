import { readFileSync } from 'node:fs';
export const defaults = {
  "platform": "both",
  "fast": false,
  "verbose": false,
  "avd": "Medium_Phone",
  "ios": "iPhone 17",
  "testsDir": "tests/",
  "audio": {
    "inputDevice": "BlackHole 2ch",
    "outputDevice": "BlackHole 2ch",
    "volume": {
      "android": 0.6,
      "ios": 0.6,
      "hostInput": 1.0,
      "hostOutput": 1.0,
      "playback": 1.0
    },
    "hostVolumePolicy": "supported"
  },
  "tools": {
    "node": "node",
    "gradle": "gradle",
    "adb": "adb",
    "emulator": "auto",
    "xcrun": "xcrun",
    "xcodebuild": "xcodebuild",
    "switchAudioSource": "SwitchAudioSource",
    "afplay": "afplay",
    "ps": "ps",
    "cat": "cat",
    "touch": "touch"
  },
  "timeouts": {
    "commands": {
      "diagnostics.hostAudio": {
        "android": 30,
        "ios": 30
      },
      "diagnostics.mediaVolume": {
        "android": 15
      },
      "audio.mediaVolume.set": {
        "android": 15
      },
      "diagnostics.audioState": {
        "android": 15
      },
      "devices.list": {
        "android": 15,
        "ios": 15
      },
      "devices.bootid": {
        "android": 15,
        "ios": 15
      },
      "devices.mark": {
        "ios": 15
      },
      "fixture.exists": {
        "android": 15
      },
      "fixture.clear": {
        "android": 15
      },
      "platform.avds": {
        "android": 15
      },
      "platform.devices": {
        "android": 15,
        "ios": 15
      },
      "platform.wait": {
        "android": 240
      },
      "platform.boot": {
        "android": 15,
        "ios": 60
      },
      "platform.name": {
        "android": 15
      },
      "platform.ready": {
        "android": 15,
        "ios": 240
      },
      "platform.hostmic": {
        "android": 15
      },
      "platform.shutdown": {
        "android": 20,
        "ios": 30
      },
      "platform.appservice": {
        "ios": 12
      },
      "app.build": {
        "android": 300,
        "ios": 300
      },
      "app.install": {
        "android": 120,
        "ios": 120
      },
      "app.clear": {
        "android": 15
      },
      "app.start": {
        "android": 30,
        "ios": 30
      },
      "app.container": {
        "ios": 15
      },
      "audio.play": {
        "android": 120,
        "ios": 120
      },
      "audio.stop": {
        "android": 30,
        "ios": 15
      },
      "lifecycle.home": {
        "android": 20
      },
      "lifecycle.settings": {
        "android": 20
      },
      "screen.off": {
        "android": 15
      },
      "screen.on": {
        "android": 15
      },
      "screen.state": {
        "android": 15
      },
      "telephony.call": {
        "android": 20
      },
      "telephony.cancel": {
        "android": 20
      },
      "telephony.state": {
        "android": 15
      },
      "permission.revoke": {
        "android": 15,
        "ios": 15
      },
      "permission.grant": {
        "android": 15,
        "ios": 15
      },
      "permission.state": {
        "android": 15
      },
      "fault.stop": {
        "android": 15,
        "ios": 15
      },
      "fault.pid": {
        "android": 15
      },
      "fault.cpu": {
        "android": 15
      },
      "fixture.events": {
        "android": 15,
        "ios": 15
      },
      "fixture.wav": {
        "android": 15,
        "ios": 15
      }
    },
    "audioRoute": 10,
    "audioRouteQuery": 0,
    "hostLoad": 0,
    "audioAnalysis": 0,
    "childSession": 0,
    "iosAppServiceReady": 120,
    "iosAppServiceLatency": 8,
    "iosInstallGrace": 5,
    "consoleSocketMs": 1000,
    "selfTestCLI": 10,
    "selfTestProbe": 15,
    "selfTestAudio": 15,
    "selfTestHarness": 30,
    "sessionLock": 30
  },
  "polling": {
    "appPid": {
      "maxAttempts": 20,
      "intervalMs": 250
    },
    "appEvent": {
      "maxAttempts": 80,
      "intervalMs": 250
    },
    "screenState": {
      "maxAttempts": 32,
      "intervalMs": 250
    },
    "callState": {
      "maxAttempts": 30,
      "intervalMs": 300
    },
    "androidDiscovery": {
      "maxAttempts": 120,
      "intervalMs": 2000
    },
    "androidReady": {
      "maxAttempts": 90,
      "intervalMs": 2000
    },
    "androidHostMicSettleMs": 3000,
    "iosAppService": {
      "consecutiveSuccesses": 2,
      "intervalMs": 3000
    },
    "iosInstall": {
      "intervalMs": 1000,
      "logIntervalSeconds": 5
    },
    "shutdown": {
      "maxAttempts": 60,
      "intervalMs": 1000
    },
    "emulatorLogIntervalMs": 250,
    "androidShutdown": {
      "maxAttempts": 180,
      "intervalMs": 1000
    }
  },
  "android": {
    "emulatorWaitTimeBeforeKill": 120
  }
};
export type Config = typeof defaults;
export let config: Config = structuredClone(defaults);
function merge(base: any, value: any, path: string, schema: any=base): any {
  if(value===undefined)return structuredClone(base);
  if(typeof base==='object'){
    if(!value||typeof value!=='object'||Array.isArray(value))throw Error(`Invalid ${path}: expected object`);
    for(const key of Object.keys(value))if(!Object.hasOwn(base,key))throw Error(`Unknown config key: ${path}.${key}`);
    return Object.fromEntries(Object.keys(base).map(k=>[k,merge(base[k],value[k],`${path}.${k}`,schema[k])]));
  }
  if(typeof value!==typeof base)throw Error(`Invalid ${path}: expected ${typeof base}`);
  if(typeof base==='string'&&!value.trim())throw Error(`Invalid ${path}: empty string`);
  if(typeof base==='number'){
    const volume=path.includes('.volume.');
    const allowZero=schema===0||volume;
    if(!Number.isFinite(value)||value<(allowZero?0:1)||(volume?value>1:(!Number.isSafeInteger(value)||value>2147483)))throw Error(`Invalid ${path}: out of range`);
  }
  return value;
}
function readConfigFile(path:string, optional=false){
  let source:string;
  try{source=readFileSync(path,'utf8');}catch(e){if(optional&&(e as NodeJS.ErrnoException).code==='ENOENT')return {};throw e;}
  let raw:any;
  try{raw=JSON.parse(source);}catch(e){throw Error(`Invalid ${path}: ${String(e)}`);}
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error(`Invalid ${path}`);
  // Compatibility with v1.5 flat keys; conflicting definitions are rejected.
  if(Object.hasOwn(raw,'gradle')){raw.tools??={};if(Object.hasOwn(raw.tools,'gradle')&&raw.tools.gradle!==raw.gradle)throw Error('Conflicting gradle settings');raw.tools.gradle=raw.gradle;delete raw.gradle;}
  if(Object.hasOwn(raw,'androidVolume')){raw.audio??={};raw.audio.volume??={};if(Object.hasOwn(raw.audio.volume,'android')&&raw.audio.volume.android!==raw.androidVolume)throw Error('Conflicting androidVolume settings');raw.audio.volume.android=raw.androidVolume;delete raw.androidVolume;}
  return raw;
}
function validateEnums(value:Config){
  if(!['android','ios','both'].includes(value.platform))throw Error('Invalid platform');
  if(!['supported','required','observe'].includes(value.audio.hostVolumePolicy))throw Error('Invalid audio.hostVolumePolicy');
}
export function loadConfig(){
  const shared=merge(defaults,readConfigFile('test.config.json'),'config') as Config;
  validateEnums(shared);
  const local=merge(shared,readConfigFile('test.config.local.json',true),'local config',defaults) as Config;
  validateEnums(local);
  config=local;
  config.avd=process.env.MINITOOLS_AVD||config.avd;
  config.ios=process.env.MINITOOLS_IOS||config.ios;
  config.tools.gradle=process.env.MINITOOLS_GRADLE||config.tools.gradle;
  return config;
}
export function tool(name:string):string {
  const key=name==='SwitchAudioSource'?'switchAudioSource':name;
  if(key==='emulator')return config.tools.emulator==='auto'?name:config.tools.emulator;
  return Object.hasOwn(config.tools,key)?config.tools[key as keyof Config['tools']]:name;
}
export function commandTimeout(action:string,platform:'android'|'ios'):number {
  const entry=config.timeouts.commands[action as keyof Config['timeouts']['commands']] as Partial<Record<'android'|'ios',number>>|undefined;
  const value=entry?.[platform];if(value===undefined)throw Error(`Missing timeout: ${platform}:${action}`);return value;
}
