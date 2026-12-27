// Run from the project root with Node 24 after cargo build --release -p meridian-server.
// Each run uses new empty folders and a random loopback port. No legacy import.
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID, createHash } from 'node:crypto'
import { resolve, join, dirname, basename } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import os from 'node:os'
const host = '127.0.0.1', folder = (mkdirSync('.scratch/bench',{recursive:true}), realpathSync('.scratch/bench'))
const exe = realpathSync('target/release/meridian-server'+(process.platform==='win32'?'.exe':''))
const mode = process.argv[2] || 'scale'
assert.ok(['scale','upload','archive'].includes(mode))
const temp = mkdtempSync(join(folder,'fixture-'))
const results = { mode, started:new Date().toISOString(), node:process.version, os:os.release(), cpu:os.cpus()[0].model,
    hash:createHash('sha256').update(readFileSync(exe)).digest('hex') }
const file = join(folder,mode+'-'+Date.now()+'.json')
function record(k,v) {
  results[k]=v
  console.log(k, JSON.stringify(v, (key,val)=>key==='samples'?undefined:val))
  writeFileSync(file,JSON.stringify(results,null,2)+'\n')
}
const make = name => { const path=join(temp,name); mkdirSync(path); return path }
function clean() {
  const root=realpathSync(temp)
  if (dirname(root)!==folder || !basename(root).startsWith('fixture-')) throw Error('unexpected fixture path')
  rmSync(root,{recursive:true,maxRetries:5,retryDelay:250})
}
async function run(root,db,work,options={}){
  const token = randomUUID()
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(MERIDIAN_|FAKE_YTDLP_)/i.test(k)))
  const child=spawn(exe,['--host',host,'--port','0','--root',root,'--data-dir',db],{
    cwd:temp,windowsHide:true,env:{...env, MERIDIAN_TOKEN:token,MERIDIAN_DISABLE_LEGACY_IMPORT:'1',RUST_LOG:'error',...options},
    stdio:['ignore','pipe','pipe']})
  let std='',err=''
  child.stdout.on('data',b=>std+=b.toString()); child.stderr.on('data',b=>err+=b.toString())
  const exited=once(child,'exit')
  try {
    for (let i=0;i<500 && child.exitCode===null && !std.match(/http:\/\/127\.0\.0\.1:\d+/);i++) await delay(40)
    const base=std.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
    if(!base) throw Error('start failed '+std+err)
    let workspaceId = ''
    async function raw(url,method='GET',body){
      const json=body!==undefined&&!Buffer.isBuffer(body)
      const t=performance.now()
      const r=await fetch(base+'/api/'+url,{method,headers:{authorization:'Bearer '+token,'accept-encoding':'identity','x-meridian-workspace':workspaceId,...(json?{'content-type':'application/json'}:{})},body:json?JSON.stringify(body):body,signal:AbortSignal.timeout(60000)})
      const bytes=await r.arrayBuffer()
      const ms=Number((performance.now()-t).toFixed(3))
      return {code:r.status,ms,bytes:bytes.byteLength,data:()=>JSON.parse(Buffer.from(bytes).toString())}
    }
    async function req(...args){const r=await raw(...args);if(r.code!==200) throw Error(args[0]+' '+r.code+' '+JSON.stringify(r.data()).slice(0,160));return r.data()}
    await req('health')
    workspaceId=(await req('system')).workspaceId
    await work({raw,req,pid:child.pid})
  } finally {
    if(child.exitCode===null) child.kill()
    await exited
  }
}
async function scale(){
  for(const n of (process.argv.includes('--large') ? [20000] : [500,5000])){
    const db=make('db'+n),root=make('files'+n)
    for(let i=0;i<n;i++)writeFileSync(join(root,'entry-'+String(i).padStart(5,'0')+'.txt'),'x')
    await run(root,db,async({raw,req})=>{
      await delay(1200)
      const scan=await raw('library/scan','POST')
      assert.equal(scan.data().files,Math.min(n,5000))
      record('manual'+n,{ms:scan.ms,...scan.data()})
      for(const [key,url] of Object.entries({health:'health',files:'files',page:'files?limit=100',bySize:'files?limit=100&sort=size-desc',byType:'files?limit=100&sort=type-desc',miss:'files/search?q=xxnomatchxx',overview:'library?limit=1',list:'library?limit=24'})){
        const pre=await req(url)
        if(['files','page','bySize','byType','overview','list'].includes(key))assert.equal(pre.total,['overview','list'].includes(key)?Math.min(n,5000):n)
        const samples=[]
        let bytes
        for(let i=0;i<25;i++){
          const r=await raw(url); assert.equal(r.code,200)
          samples.push(r.ms);bytes=r.bytes
        }
        const s=[...samples].sort((a,b)=>a-b)
        record(key+n,{url,bytes,p50:s[12],p95:s[23],samples})
      }
      await req('files/rename','POST',{path:'entry-00000.txt',newName:'changed.txt'})
      const responses=await Promise.all(Array.from({length:4},async()=>{
        const r=await raw('library?limit=24')
        assert.equal(r.code,200)
        const b=r.data()
        return {ms:r.ms,lastScannedAt:b.lastScannedAt,headId:b.items[0].id}
      }))
      record('dirtyReaders'+n,{responses,uniqueScanTimes:new Set(responses.map(r=>r.lastScannedAt)).size})
      assert.equal(new Set(responses.map(r=>r.lastScannedAt)).size,1)
      writeFileSync(join(root,'external.txt'),'xyz')
      const old=await req('library?limit=24')
      const res=await req('library/scan','POST')
      const fresh=await req('library?limit=24')
      record('external'+n,{totalBeforeScan:old.total,totalAfterScan:fresh.total,manualTruncated:res.truncated,listHasTruncated:'truncated' in fresh})
    })
  }
}
async function upload(){
  for (const mib of [16,64]){
    await run(make('root'+mib),make('db'+mib),async({raw,pid})=>{
      await delay(1200)
      const readMemory=()=>process.platform === 'win32' ? JSON.parse(execFileSync('powershell.exe',['-NoProfile','-Command','Get-Process -Id '+pid+' | Select-Object WorkingSet64,PeakWorkingSet64 | ConvertTo-Json -Compress'],{windowsHide:true,encoding:'utf8'}))
        : { WorkingSet64: Number(execFileSync('ps',['-o','rss=','-p',String(pid)],{encoding:'utf8'}).trim()) * 1024 }
      const before=readMemory()
      // ps only supplies current RSS. Report a sampled maximum and do not
      // label it as the kernel high water mark used on Windows.
      let highest = before.WorkingSet64
      const timer = process.platform === 'win32' ? undefined : setInterval(() => {
        try { highest = Math.max(highest, readMemory().WorkingSet64) } catch { /* child exited */ }
      }, 50)
      const r=await raw('files/upload?name=test.bin','POST',Buffer.alloc(mib*1048576,97)).finally(() => clearInterval(timer))
      assert.equal(r.code,200)
      const after=readMemory()
      const delta = process.platform === 'win32'
        ? { peakIncreaseMiB: +((after.PeakWorkingSet64-before.PeakWorkingSet64)/1048576).toFixed(2) }
        : { sampledRssIncreaseMiB: +((Math.max(highest,after.WorkingSet64)-before.WorkingSet64)/1048576).toFixed(2) }
      record('upload'+mib,{before,after,ms:r.ms,...delta})
    })
  }
}
async function archive(){
  const {DatabaseSync}=await import('node:sqlite')
  const root=make('archive-share'),db=make('archive-db'),count=2000
  // Let core initialize the schema before adding synthetic archive records.
  await run(root,db,async({req})=>{
    await req('library/scan','POST')
    await delay(900)
  })
  const path=join(db,'meridian.sqlite')
  function seed(links){
    const conn=new DatabaseSync(path)
    const insert=conn.prepare('INSERT INTO videos(id, extractor, source_id, title, webpage_url, metadata_json, first_seen_at, last_parsed_at) VALUES(?,?,?,?,?,?,?,?)')
    const link=conn.prepare('INSERT INTO file_links(file_key,video_id,file_rel,created_at) VALUES(?,?,?,?)')
    conn.exec('BEGIN IMMEDIATE')
    for(let i=1;i<=count;i++){
      if(!links)insert.run(i,'unit','src'+i,'Archive '+i,'https://example.invalid/'+i,'{}',1600000000000+i,1600000000000+i)
      else {
        const name='sample-'+i+'.mp4'
        writeFileSync(join(root,name),'x')
        link.run(name,i,name,1600000000000+i)
      }
    }
    conn.exec('COMMIT')
    conn.close()
  }
  for(const links of [false,true]){
    seed(links)
    await run(root,db,async({raw,req})=>{
      await delay(1000)
      await req('library/scan','POST')
      for(const limit of [1,24]){
        const url='library?limit='+limit
        const pre=await req(url)
        assert.equal(pre.total,count)
        assert.equal(pre.items.length,limit)
        assert.equal(pre.items[0].localFiles.length,links?1:0)
        if(links)assert.ok(pre.items[0].localFiles[0].exists)
        const samples=[]
        for(let i=0;i<25;i++){
          const r=await raw(url); assert.equal(r.code,200)
          samples.push(r.ms)
        }
        const s=[...samples].sort((a,b)=>a-b)
        record((links?'linked':'unlinked')+limit,{url,count,p50:s[12],p95:s[23],samples})
      }
    })
  }
}
try {await ({scale,upload,archive})[mode]();record('complete',true)}finally{
  // Allow version-probe children to release their Windows working directory.
  await delay(2500)
  clean()
}
