// All paths are local. This command only builds and checks images, never touches a device.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const out = join(root,'out');
const bundled = resolve(root,'../../../.scratch/pico2w-usb-check/picotool/picotool.exe');
export const picotool = process.env.PICOTOOL || (existsSync(bundled) ? bundled : 'picotool');
export const sha = b=>createHash('sha256').update(b).digest('hex');
export function exec(bin,args){
  const p=spawnSync(bin,args,{cwd:root,encoding:'utf8',windowsHide:true,timeout:300000});
  if(p.status!==0) throw Error([p.error?.message,p.stdout,p.stderr].filter(Boolean).join('\n'));
  return p.stdout;
}
export const modes={'diag':[], 'watchdog':['watchdog-test'], 'hid':['hid'], 'flash':['hid','flash']};
export function audit(mode,elf,uf){
  assert(Object.hasOwn(modes,mode));
  const origin=mode==='flash'?0x10000000:0x20000000;
  assert.equal(elf.subarray(0,6).toString('hex'),'7f454c460101');
  assert.equal(elf.readUInt16LE(18),40);
  const segments=[];
  const inside=(start,size)=>start>=origin && start+size<=origin+192*1024;
  assert(inside(elf.readUInt32LE(24),1));
  for(let i=0;i<elf.readUInt16LE(44);i++){
    const off=elf.readUInt32LE(28)+i*elf.readUInt16LE(42);
    const [type,pos,va,addr,size,total]=Array.from({length:6},(_,j)=>elf.readUInt32LE(off+j*4));
    if(type!==1)continue;
    assert(inside(va,total)||(va>=0x20030000 && va+total<=0x20082000));
    if(!size)continue;
    assert(inside(addr,size) && size<=total && pos+size<=elf.length);
    segments.push({addr,pos,size});
  }
  assert(segments.length>0);
  const count=uf.length/512;
  const end=Math.max(...segments.map(s=>s.addr+s.size));
  assert.equal(count,Math.ceil((end-origin)/256));
  const raw=Buffer.alloc(count*256);
  for(let i=0;i<count;i++){
    const b=uf.subarray(i*512,(i+1)*512);
    const header=Array.from({length:8},(_,j)=>b.readUInt32LE(4*j));
    assert.deepEqual(header,[0x0a324655,0x9e5d5157,0x2000,origin+i*256,256,i,count,0xe48bff59]);
    assert.equal(b.readUInt32LE(508),0x0ab16f30);
    b.copy(raw,i*256,32,288);
  }
  const expected=Buffer.alloc(raw.length);
  for(const {addr,pos,size} of segments)elf.copy(expected,addr-origin,pos,pos+size);
  assert(raw.equals(expected),'unmapped data or mismatch between ELF and UF2');
  assert.equal(raw.readUInt32LE(0),0x20082000);
  assert(inside(raw.readUInt32LE(4),1) && (raw.readUInt32LE(4)&1)===1);
  assert(raw.subarray(0,4096).includes(Buffer.from('d3deffff','hex')),'missing RP2350 image definition');
  return {raw,meta:{mode,origin:'0x'+origin.toString(16),bytes:raw.length,blocks:count,
    sha256:sha(uf),elfSHA256:sha(elf),rawSHA256:sha(raw)}};
}
export function checked(mode){
  assert(Object.hasOwn(modes,mode));
  const path=join(out,mode);
  const {raw,meta}=audit(mode,readFileSync(path+'.elf'),readFileSync(path+'.uf2'));
  assert.deepEqual(meta,JSON.parse(readFileSync(path+'.json','utf8')));
  return {path:path+'.uf2',raw,meta};
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  mkdirSync(out,{recursive:true});
  const target='thumbv8m.main-none-eabihf';
  for(const mode of process.argv.length>2?process.argv.slice(2):['diag','watchdog','hid','flash']){
    assert(Object.hasOwn(modes,mode));
    const features=modes[mode];
    exec('cargo',['build','--release','--locked','--target',target,'-p','meridian-pico','--no-default-features',
      ...features.flatMap(f=>['--features',f]),'--target-dir',join(root,'target')]);
    const path=join(out,mode);
    copyFileSync(join(root,'target',target,'release','meridian-pico'),path+'.elf');
    exec(picotool,['uf2','convert',path+'.elf',path+'.uf2','--platform','rp2350','--family','rp2350-arm-s']);
    const {meta}=audit(mode,readFileSync(path+'.elf'),readFileSync(path+'.uf2'));
    writeFileSync(path+'.json',JSON.stringify(meta,null,2)+'\n');
    console.log(checked(mode).meta);
  }
}
