// Node >=24. Pass a Release server binary and an output JSON path.
// Each run uses a fresh private database and synthetic files in the OS temp directory.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {randomUUID, createHash} from 'node:crypto';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync} from 'node:fs';
import {resolve, join} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';

const binary = resolve(process.argv[2]);
const output = resolve(process.argv[3]);
const count = Number(process.argv[4] ?? 20000);
assert([5000, 20000].includes(count), 'Choose 5000 or 20000 files');
const offset = i => i * (count === 20000 ? 700 : 180);
const folder = mkdtempSync(join(tmpdir(), 'meridian-bench-'));
const root = join(folder, 'share');
const db = join(folder, 'db');
const exe = join(folder, process.platform === 'win32' ? 'server.exe' : 'server');
const result = {count, platform: process.platform, cpu: process.arch, version: process.version,
  binary: createHash('sha256').update(readFileSync(binary)).digest('hex')};
const name = i => 'entry-' + String(i).padStart(5, '0') + '.txt';
const token = randomUUID();
let child;
try {
  copyFileSync(binary, exe);
  mkdirSync(root);
  for (let i = 0; i < count; i++) writeFileSync(join(root, name(i)), 'x');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=> !k.startsWith('MERIDIAN_')));
  child = spawn(exe, ['--host','127.0.0.1','--port','0','--root',root,'--data-dir',db], {
    cwd:folder, env:{...env, MERIDIAN_TOKEN:token, MERIDIAN_DISABLE_LEGACY_IMPORT:'1', RUST_LOG:'error'},
    stdio:['ignore','pipe','inherit'],
  });
  let text = '';
  child.stdout.on('data', b => {text+=b});
  for (let i=0;i<400&&!text.includes('127.0.0.1:')&&child.exitCode===null;i++) await wait(50);
  const origin = text.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert(origin);
  let workspace = '';
  async function req(path, method='GET', body) {
    const start = performance.now();
    const r = await fetch(origin+'/api/'+path, {method,body,headers:{
      authorization:'Bearer '+token, 'accept-encoding':'identity','x-meridian-workspace':workspace,
    },signal:AbortSignal.timeout(60000)});
    const bytes = Buffer.from(await r.arrayBuffer());
    const ms = +(performance.now()-start).toFixed(3);
    assert.equal(r.status,200,path+' '+bytes.toString().slice(0,120));
    return {ms,bytes:bytes.length,data:JSON.parse(bytes)};
  }
  const system = (await req('system')).data;
  workspace = system.workspaceId;
  result.resumableBytes = system.resumableUploadBytes ?? 0;
  const scan = await req('library/scan','POST');
  result.initialScan = {ms:scan.ms,...scan.data};
  const first = await req('files?limit=100');
  result.coldPageMs=first.ms;
  assert.equal(first.data.total,count);
  async function measure(key,path,check,iterations=25) {
    const samples=[];
    await req(path(0));
    let bytes;
    for(let i=0;i<iterations;i++){
      const r = await req(path(i));
      check(r.data,i);
      bytes=r.bytes;
      samples.push(r.ms);
    }
    const sorted = samples.toSorted((a,b)=>a-b);
    const stats={bytes,p50:sorted[Math.floor(iterations/2)],p95:sorted[Math.ceil(iterations*.95)-1]};
    console.log(key,stats);
    result[key]={...stats,samples};
  }
  await measure('page',i=>'files?limit=100&offset='+offset(i),(v,i)=>assert.equal(v.entries[0].name,name(offset(i))));
  await measure('sizeDesc',i=>'files?limit=100&sort=size-desc&offset='+offset(i),
    (v,i)=>assert.equal(v.entries[0].name,name(offset(i))));
  await measure('navigation',i=>'files?limit=1&navigation=true&around='+name(1000+i),
    (v,i)=>assert(v.previewPaths.includes(name(1001+i))));
  await measure('miss',i=>'files/search?q=missing'+i,v=>assert.equal(v.total,0));
  await measure('hit',i=>'files/search?q='+name(count-1-i),(v,i)=>assert.equal(v.items[0].name,name(count-1-i)));
  await measure('library',()=> 'library?limit=24',v=>assert.equal(v.items.length,24));
  const writes=[];
  for(let i=0;i<10;i++){
    const t=performance.now();
    await req('files/upload?name=added-'+i+'.txt','POST','hello');
    const r=await req('library?limit=1');
    if(result.resumableBytes) assert.equal(r.data.total,count+1+i);
    writes.push(+(performance.now()-t).toFixed(3));
  }
  const sortedWrites = writes.toSorted((a,b) => a-b);
  result.writeAndRead = {
    samples: writes, p50: +((sortedWrites[4] + sortedWrites[5]) / 2).toFixed(3),
    p95: sortedWrites.at(-1), status: (await req('library/scan')).data,
  };
  writeFileSync(join(root,'external.txt'),'external');
  const rescan=await req('library/scan','POST');
  result.externalScan = {ms:rescan.ms,...rescan.data};
  if (result.resumableBytes) {
    assert.equal(result.initialScan.files, count);
    assert.equal(result.initialScan.truncated, false);
    assert.equal(result.writeAndRead.status.runId, 1);
    assert.equal(rescan.data.files,count + 11);
    assert.equal(rescan.data.truncated, false);
  }
  console.log('index',result.initialScan,result.writeAndRead.p50,result.externalScan);
  writeFileSync(output,JSON.stringify(result,null,2)+'\n');
} finally {
  if(child && child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}
  rmSync(folder,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
