// Explicit, single-device maintenance. No discovery fallback, no force, no mass erase,
// no OTP operations. Local application code has no access to this maintenance tool.
import { strict as assert } from 'node:assert';
import { existsSync, writeFileSync, readFileSync, mkdtempSync, unlinkSync, rmdirSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checked, exec, picotool, out, sha } from './images.mjs';

const SIZE = 4*1024*1024;
export function plan(original,image) {
  assert.equal(original.length,SIZE,'expect a verified Pico 2 W 4 MiB backup');
  assert(image.length > 0 && image.length <= 192*1024 && image.length%256===0);
  const affected=Math.ceil(image.length/4096)*4096;
  const updated=Buffer.from(original);
  image.copy(updated);
  assert(updated.subarray(image.length).equals(original.subarray(image.length)));
  return {affected,updated};
}
// Withhold the vector table and image definition until the rest of the payload verifies.
// RP2350 ROM BOOTSEL remains available even if power is interrupted. Not an atomic update.
export function stagedPrefix(bytes,affected){
  assert.equal(bytes.length,SIZE);
  assert(affected>=4096 && affected<=192*1024 && affected%4096===0);
  const prefix=Buffer.from(bytes.subarray(0,affected));
  prefix.fill(0xff,0,4096);
  return prefix;
}
export function validate(operation,current,original,updated,affected){
  assert.equal(current.length,SIZE);
  assert(current.subarray(affected).equals(original.subarray(affected)),'unexpected changes outside program area');
  if(operation==='install')assert(current.equals(original),'board has changed since backup');
  if(operation==='check')assert(current.equals(updated),'unexpected installed image');
  if(operation==='restore')assert(!current.equals(original),'already restored');
  assert(['install','restore','check'].includes(operation));
}

function run([operation,serial,file,expected,imageDigest,confirmation,...extra]){
  assert(/^[A-F0-9]{16}$/.test(serial),'select one chip by its full serial');
  assert.equal(extra.length,0);
  const usb=['--ser',serial];
  const info=()=>assert(exec(picotool,['info','-d',...usb]).toUpperCase().includes('0X'+serial),'chip mismatch');
  info();
  if(operation==='ram'){
    assert(['watchdog','diag','hid'].includes(file),'RAM builds only');
    const f=checked(file);
    assert.equal(f.meta.origin,'0x20000000');
    assert.equal(f.meta.sha256,expected,'specify the approved RAM digest');
    console.log(exec(picotool,['load','-v','-x',f.path,...usb]).trim().split('\n').slice(-5).join('\n'));
    return;
  }
  assert(['plan','install','check','restore'].includes(operation),'choose plan, install, check or restore');
  const original=readFileSync(resolve(file));
  assert.equal(sha(original),expected,'backup SHA-256 mismatch');
  const {meta,raw}=checked('flash');
  assert.equal(meta.origin,'0x10000000');
  assert.equal(meta.sha256,imageDigest,'flash UF2 digest mismatch');
  const {affected,updated}=plan(original,raw);
  const writing=operation==='install'||operation==='restore';
  if(writing)assert.equal(confirmation,operation+'-'+serial,'missing explicit device confirmation');
  const receipt={operation,chip:serial.slice(-4),at:new Date().toISOString(),
    image:meta.sha256,imageBytes:raw.length,affected,backup:expected,expectedFlash:sha(updated)};
  const temp=mkdtempSync(join(tmpdir(),'meridian-pico-'));
  const snapshot=join(temp,'readback.bin'),prefix=join(temp,'sectors.bin');
  function read(){
    info();
    const log=exec(picotool,['save','-r','0x10000000','0x10400000','-v',snapshot,...usb]);
    assert(log.includes('OK'),'read-back verification failed');
    const bytes=readFileSync(snapshot);
    unlinkSync(snapshot);
    assert.equal(bytes.length,SIZE);
    return bytes;
  }
  try {
    const before=read();
    validate(operation==='plan'?'install':operation,before,original,updated,affected);
    receipt.before=sha(before);
    console.log(JSON.stringify(receipt));
    if(writing){
      const wanted=operation==='install'?updated:original;
      const staged=stagedPrefix(wanted,affected);
      writeFileSync(prefix,staged,{flag:'wx'});
      assert(readFileSync(prefix).equals(staged));
      info();
      const prepared=exec(picotool,['load','-u','-v',prefix,'-o','0x10000000',...usb]);
      assert(prepared.includes('OK') && prepared.includes('Verifying Flash'));
      receipt.stagedBytes=affected;
      receipt.stagedSHA256=sha(staged);
      unlinkSync(prefix);
      writeFileSync(prefix,wanted.subarray(0,affected),{flag:'wx'});
      assert(readFileSync(prefix).equals(wanted.subarray(0,affected)));
      info();
      // Erase only differing sectors. Do not start the image until the ENTIRE flash matches.
      const load=['load','-u','-v',prefix,'-o','0x10000000',...usb];
      const log=exec(picotool,load);
      assert(log.includes('OK') && log.includes('Verifying Flash'));
      const result=read();
      receipt.after=sha(result);
      assert(result.equals(wanted),'unexpected flash content: do not boot');
      assert(result.subarray(raw.length).equals(original.subarray(raw.length)));
      receipt.unchangedOutsideImage=SIZE-raw.length;
      receipt.matched=SIZE;
      console.log(JSON.stringify(receipt));
      // Reboot via FlashUpdate, rather than a normal watchdog reset. -u skips identical sectors.
      if(operation==='install'){
        assert(readFileSync(prefix).equals(result.subarray(0,affected)));
        const start=exec(picotool,['load','-u','-v','-x',prefix,'-o','0x10000000',...usb]);
        assert(start.includes('OK') && start.includes('rebooted'));
        receipt.rebootRequested=true;
      }
    }
    mkdirSync(out,{recursive:true});
    writeFileSync(join(out,operation+'-'+Date.now()+'.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
  }finally{
    for(const name of [snapshot,prefix]) if(existsSync(name))unlinkSync(name);
    rmdirSync(temp);
  }
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))run(process.argv.slice(2));
