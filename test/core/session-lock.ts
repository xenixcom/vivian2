import { openSync, closeSync, fstatSync, lstatSync, constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config, tool } from './config.ts';
const path = `/tmp/recorder-minitools-${process.getuid?.() ?? 'user'}.lock`;
const helper = fileURLToPath(new URL('./session-lock.swift',import.meta.url));
let held: number | undefined;
const parentKey = 'MINITOOLS_LOCK_PARENT';
export function lockDelegation(){
  if(held===undefined)throw Error('Session lock is not held');
  return {fd:held,env:{...process.env,[parentKey]:String(process.pid)}};
}
function verify(fd:number,file:string){
  const stat=fstatSync(fd), name=lstatSync(file);
  if(!stat.isFile()||stat.uid!==process.getuid?.()||stat.nlink!==1||stat.dev!==name.dev||stat.ino!==name.ino||(stat.mode&0o077)!==0)throw Error(`Unsafe session lock file: ${file}`);
}
export async function withSessionLock<T>(fn:()=>Promise<T>|T,file=path):Promise<T>{
  if(held!==undefined)return fn();
  const delegated=process.env[parentKey]!==undefined;
  if(delegated&&process.env[parentKey]!==String(process.ppid))throw Error('Invalid session lock delegation');
  const fd=delegated?3:openSync(file,constants.O_RDWR|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
  try{
    verify(fd,file);
    const argv=process.platform==='darwin'?[tool('xcrun'),'swift',helper]:process.platform==='linux'?['flock','-n','-E','73','3']:['swift',helper];
    const result=spawnSync(argv[0],argv.slice(1),{stdio:['ignore','pipe','pipe',fd],timeout:config.timeouts.sessionLock*1000,encoding:'utf8'});
    if(result.status===73)throw Error('Another MiniTools session is active (shared host audio lock)');
    if(result.status!==0)throw Error(`Cannot acquire session lock: ${result.error??result.stderr??result.status}`);
    verify(fd,file);held=fd;
    // Do not propagate the delegation marker to unrelated subprocesses.
    delete process.env[parentKey];
    return await fn();
  }finally{held=undefined;closeSync(fd);}
}
