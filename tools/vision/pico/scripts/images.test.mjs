import test from 'node:test';
import assert from 'node:assert/strict';
import { audit } from './images.mjs';
import { plan, validate, stagedPrefix } from './board.mjs';
function image(origin) {
  const elf=Buffer.alloc(512),uf=Buffer.alloc(512);
  elf.set([127,69,76,70,1,1]);
  elf.writeUInt16LE(40,18);elf.writeUInt32LE(origin+65,24);
  elf.writeUInt32LE(52,28);elf.writeUInt16LE(32,42);elf.writeUInt16LE(1,44);
  [1,256,origin,origin,256,256].forEach((v,i)=>elf.writeUInt32LE(v,52+i*4));
  elf.writeUInt32LE(0x20082000,256);elf.writeUInt32LE(origin+65,260);
  elf.writeUInt32LE(0xffffded3,280);
  [0x0a324655,0x9e5d5157,0x2000,origin,256,0,1,0xe48bff59].forEach((v,i)=>uf.writeUInt32LE(v,i*4));
  elf.copy(uf,32,256);uf.writeUInt32LE(0x0ab16f30,508);
  return {elf,uf};
}
test('RAM and flash images cannot be substituted for each other',()=>{
  for(const [type,origin] of [['diag',0x20000000],['flash',0x10000000]]){
    const {elf,uf}=image(origin);
    assert.equal(audit(type,elf,uf).raw.length,256);
    assert.throws(()=>audit(type==='diag'?'flash':'hid',elf,uf));
    for(const offset of [0,8,12,16,20,24,28,32,128,508]){
      const bad=Buffer.from(uf);bad[offset]^=1;
      assert.throws(()=>audit(type,elf,bad));
    }
  }
});
test('rounded last sector retains original bytes, unrelated changes block installation and recovery',()=>{
  const original=Buffer.alloc(4*1024*1024,0xb2), image=Buffer.alloc(37376,0x81);
  const {updated,affected}=plan(original,image);
  assert.equal(affected,40960);
  assert(updated.subarray(0,image.length).equals(image));
  assert(updated.subarray(image.length).equals(original.subarray(image.length)));
  validate('install',original,original,updated,affected);
  validate('check',updated,original,updated,affected);
  assert.throws(()=>validate('install',updated,original,updated,affected));
  const partial=Buffer.from(updated);partial[500]^=1;
  validate('restore',partial,original,updated,affected);
  partial[affected]^=1;
  assert.throws(()=>validate('restore',partial,original,updated,affected));
  assert.throws(()=>plan(original,Buffer.alloc(0x40000)));
  assert.throws(()=>plan(original.subarray(0,4096),image));
});

test('interrupted upgrade remains recoverable, boot sector staged last, final padding never wiped',()=>{
  const old=Buffer.alloc(4*1024*1024,0x61);
  const image=Buffer.alloc(45312,0x92);
  const {updated,affected}=plan(old,image);
  assert.equal(affected,49152);
  const staged=stagedPrefix(updated,affected);
  assert(staged.subarray(0,4096).every(x=>x===0xff));
  assert(staged.subarray(4096).equals(updated.subarray(4096,affected)));
  assert(updated.subarray(0,image.length).equals(image));
  for(let n=4096;n<=affected;n+=4096){
    const interrupted=Buffer.from(old);
    staged.copy(interrupted,0,0,n);
    validate('restore',interrupted,old,updated,affected);
    assert.throws(()=>validate('install',interrupted,old,updated,affected));
    assert.throws(()=>validate('check',interrupted,old,updated,affected));
    old.copy(interrupted,0,0,affected);
    assert(interrupted.equals(old));
  }
  assert.throws(()=>stagedPrefix(old,0));
  assert.throws(()=>stagedPrefix(old,4097));
});
