import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LocalDriver } from '../src/modules/vision/pico/driver.ts';
import { FactoryRun, inputError } from '../src/modules/vision/factory/run.ts';
import { compile, defaultSettings } from '../src/modules/vision/factory/program.ts';
import { target } from '../src/modules/vision/factory/workflow.ts';
import { setTimeout as wait } from 'node:timers/promises';

const classes = ['target','result','verification_required'];
const settings = defaultSettings(target, classes);
const program = compile(target, settings, classes).program;
assert.ok(program);
const serial = '00AABBCCDDEEFF11';

function fixture(overrides = {}) {
  const calls = [];
  let now = 5_000;
  let n = 0;
  const fn = {
    vision_pico_probe: () => ({device:{port:'COM8',serial,hid:true},
      firmware:'fixture',capabilities:['keyTap','mouseClick','status']}),
    vision_pico_begin: () => 'grant',
    vision_pico_poll: () => ({ready:true,stopped:false,heartbeat:1}),
    vision_pico_send: () => 1,
    vision_pico_stop: () => {},
    ...overrides,
  };
  const local = { serial, captureId:'capture1', invoke:async (name,payload) => {
    calls.push({name,payload});
    return fn[name](payload);
  }};
  const input=(classId=0)=>{
    now+=85; n++;
    return {local, live:true,hasLiveTrack:()=>true,running:true,checkingText:false,frameId:n,
      image:{frameId:n,capturedAt:now,nativeFrame:100+n},
      observation:{capturedAt:now,latencyMs:2,blocked:false,texts:[],
        detections:[{classId,x:0.25,y:0.25,w:0.15,h:0.15,confidence:0.95}]}};
  };
  const run=new FactoryRun(program,'pico',()=>{},()=>now);
  const call=name=>calls.filter(c=>c.name==='vision_pico_'+name);
  return {run, local, call, input, time:()=>now};
}

test('local mode requires a live bound source, matching frame and no absolute mapping',()=>{
  const {input,time}=fixture();
  const frame=input();
  assert.equal(inputError(frame,program,'pico',time()),'');
  for(const change of [{live:false},{hasLiveTrack:()=>false},{image:undefined},
    {image:{...frame.image,frameId:20}},{image:{...frame.image,capturedAt:1}},
    {image:{...frame.image,nativeFrame:0}},{local:{...frame.local,serial:''}}]){
    assert.ok(inputError({...frame,...change},program,'pico',time()));
  }
  assert.ok(inputError(frame,{...program,calibration:{}},'pico',time()));
});

test('local probe does not authorize, and arm cannot skip native approval',async()=>{
  const {run,call,input}=fixture();
  await run.connect(input(),async()=>{throw Error('web serial must not be requested')});
  assert.equal(run.report.phase,'ready');
  assert.equal(call('probe').length,1);
  assert.equal(call('begin').length,0);
  run.arm(1);
  assert.equal(run.report.phase,'stopped');
  assert.equal(call('send').length,0);
});

test('explicit local grant, new evidence, ACK and later visual confirmation are separate',async()=>{
  const {run,call,input}=fixture();
  try {
    await run.connect(input());
    await run.requestArm(1);
    assert.equal(run.report.phase,'watch',run.report.detail);
    assert.equal(call('begin')[0].payload.request.captureId,'capture1');
    assert.deepEqual(call('begin')[0].payload.request.actions,program.actions);
    const first=input();await run.observe(first);await run.observe(first);
    assert.equal(call('send').length,0);
    for(let i=1;i<program.stableFrames;i++)await run.observe(input());
    assert.equal(run.report.phase,'verify',run.report.detail);
    assert.equal(call('send').length,1);
    assert.equal(call('send')[0].payload.frame,101+program.stableFrames);
    assert.equal(run.report.verified,0);
    await run.observe(input(1));
    assert.equal(run.report.phase,'complete');
    assert.equal(run.report.verified,1);
    assert.equal(call('stop').length,1);
  } finally { run.stop() }
});

test('an approval arriving after stop is immediately revoked without writes',async()=>{
  const p=Promise.withResolvers();
  const {run,call,input}=fixture({vision_pico_begin:()=>p.promise});
  await run.connect(input());
  const pending=run.requestArm(1);
  assert.equal(run.report.approving,true);
  await run.requestArm(1);
  assert.equal(call('begin').length,1);
  run.stop();p.resolve('late');
  await pending;
  assert.equal(call('stop')[0].payload.id,'late');
  assert.equal(call('poll').length,0);
  assert.equal(call('send').length,0);
});

test('repeated, missing or absolute frames never issue a second command',async()=>{
  const {local,call}=fixture();
  const d=new LocalDriver(local,()=>{},()=>{});
  try{
    await d.connect();await d.authorize(program.actions,2);
    await d.send(settings.action,undefined,1);
    for(const seq of [undefined,0,1,NaN])await assert.rejects(d.send(settings.action,undefined,seq));
    await assert.rejects(d.send(settings.action,{},2));
    assert.equal(call('send').length,1);
  } finally {await d.close()}
});

test('a change of chip or capture session revokes a local grant',async()=>{
  for (const update of [{serial:'other'},{captureId:'other'},null]){
    const {local,run,call,input}=fixture();
    await run.connect(input());await run.requestArm(1);
    await run.observe({...input(),local:update?{...local,...update}:undefined});
    assert.equal(run.report.phase,'stopped');
    assert.equal(call('stop').length,1);assert.equal(call('send').length,0);
  }
});

test('failed or out-of-order receipts never retry',async()=>{
  for(const answer of [()=>2,()=>{throw Error('port gone')}]){
    const {run,call,input}=fixture({vision_pico_send:answer});
    await run.connect(input());await run.requestArm(1);
    for(let i=0;i<6;i++)await run.observe(input());
    assert.equal(run.report.phase,'stopped');
    assert.equal(call('send').length,1);assert.equal(run.report.acknowledged,0);
    assert.equal(call('stop').length,1);
  }
});

test('hardware loss revokes even while the window is unchanged',async()=>{
  let n=0;
  const {run,call,input}=fixture({vision_pico_poll:()=>++n===1 ?
    {ready:true,heartbeat:1} : {ready:false,stopped:true,message:'失焦'}});
  await run.connect(input());await run.requestArm(1);
  await wait(220);
  assert.equal(run.report.phase,'stopped');assert.match(run.report.detail,/失焦/);
  assert.equal(call('send').length,0);assert.equal(call('stop').length,1);
});

test('mock execution with a local source never opens IPC, and a blocked frame stops real mode',async()=>{
  const {run,call,input,time}=fixture();
  const simulated=new FactoryRun(program,'mock',()=>{},time);
  await simulated.connect(input());await simulated.requestArm(1);
  for(let i=0;i<4;i++)await simulated.observe(input());
  simulated.stop();assert.equal(call('probe').length,0);
  await run.connect(input());await run.requestArm(1);
  await run.observe(input(2));assert.equal(run.report.phase,'stopped');
  assert.equal(call('send').length,0);
});

test('only native Windows desktops register local commands, no HTTP route',()=>{
  const file=p=>readFileSync(new URL(p,import.meta.url),'utf8');
  for(const desktop of ['vision_standalone','workbench']){
    const code=file('../../desktop/src-tauri/src/'+desktop+'.rs');
    for(const name of ['devices','probe','begin','frame','poll','send','stop']){
      assert(code.includes('crate::vision_capture::pico::vision_pico_'+name));
    }
  }
  assert.doesNotMatch(file('../../../crates/meridian-server/src/routes/mod.rs'),/vision_pico|meridian_pico/);
});
