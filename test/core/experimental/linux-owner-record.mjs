// L06-A candidate: record only; caller must hold session lock.
// Does not adopt devices, mutate PulseAudio, or authorize shutdown.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
const keys=(o,k)=>{assert(o && typeof o==='object' && !Array.isArray(o));assert.deepEqual(Object.keys(o).sort(),k.slice().sort());};
const hex=(v,n)=>typeof v==='string' && v.length===n && /^[a-f0-9]+$/.test(v);
const uuid=v=>typeof v==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
export function validate(r){
 keys(r,['version','token','hostBoot','server','device','resources']);
 assert.equal(r.version,1);assert(hex(r.token,32));assert(uuid(r.hostBoot));
 keys(r.server,['pid','startTicks','socketDev','socketIno']);
 for(const k of ['pid','startTicks','socketDev','socketIno'])assert(Number.isSafeInteger(r.server[k])&&r.server[k]>0);
 keys(r.device,['id','avd','boot']);
 assert(/^emulator-\d+$/.test(r.device.id));assert(typeof r.device.avd==='string' && /^[\w.-]+$/.test(r.device.avd));assert(uuid(r.device.boot));
 assert(Array.isArray(r.resources)&&r.resources.length===2);
 for(let i=0;i<2;i++){const x=r.resources[i];keys(x,['name','id','sinkIndex','sourceIndex']);assert.equal(x.name,'vivian_'+r.token+(i?'_out':'_in'));for(const k of ['id','sinkIndex','sourceIndex'])assert(Number.isSafeInteger(x[k])&&x[k]>=0);}
 for(const k of ['id','sinkIndex','sourceIndex'])assert.notEqual(r.resources[0][k],r.resources[1][k]);
 return r;
}
function directory(file){const d=path.dirname(path.resolve(file));const s=fs.lstatSync(d);assert(s.isDirectory()&&s.uid===process.getuid()&&(s.mode&0o077)===0,'unsafe registry directory');return d;}
export function read(file){
 directory(file);const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{const s=fs.fstatSync(fd),n=fs.lstatSync(file);assert(s.isFile()&&s.uid===process.getuid()&&s.nlink===1&&(s.mode&0o077)===0&&s.dev===n.dev&&s.ino===n.ino&&s.size<=16384,'unsafe record');return validate(JSON.parse(fs.readFileSync(fd,'utf8')));}finally{fs.closeSync(fd);}
}
export function create(file,record){
 validate(record);const d=directory(file),tmp=path.join(d,'.owner-'+randomUUID());let fd;
 try{fd=fs.openSync(tmp,'wx',0o600);fs.writeFileSync(fd,JSON.stringify(record)+'\n');fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
 // Atomic no-replace publication; never overwrite a previous owner.
 fs.linkSync(tmp,file);fs.unlinkSync(tmp);const dir=fs.openSync(d,'r');try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}
 assert.deepEqual(read(file),record);
 }finally{if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
}
export function verify(record,observed){validate(record);validate(observed);assert.deepEqual(observed,record,'ownership identity mismatch');return true;}
