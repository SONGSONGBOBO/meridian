import test from 'node:test';
import assert from 'node:assert/strict';
import { actionSignature } from '../src/modules/vision/actions/protocol.ts';
import { sampleMs, validTime, picoTiming } from '../src/modules/vision/pico/timing.ts';
import { loadBindings, baseGesture, problem, resolveGesture } from '../src/modules/vision/pico/gestures.ts';
import { estimate, planError, planLabel, readTrial, sampleSteps, stepCopy, requestFor } from '../src/modules/vision/pico/trial.ts';
import { LocalDriver, prepareGrant } from '../src/modules/vision/pico/driver.ts';
import { FactoryRun } from '../src/modules/vision/factory/run.ts';
import { target } from '../src/modules/vision/factory/workflow.ts';
import { compile, defaultSettings } from '../src/modules/vision/factory/program.ts';

const key = {kind:'keyTap',key:'Space',holdMs:60};
const click = {kind:'mouseClick',button:'left',holdMs:60};
const id=actionSignature(key);
const serial='0000000000001234';
const hi=1-Number.EPSILON;
const variable={...baseGesture(key),holdMaxMs:110,afterMs:125,afterMaxMs:285};
const fixed={...baseGesture(key)};
const draws=(values)=>()=>{assert(values.length>0);return values.shift()};

test('integer sampling includes both endpoints and consumes no draw for constants',()=>{
  const fail=()=>{throw Error('fixed field sampled')};
  assert.equal(sampleMs(0,undefined,fail),0);
  assert.equal(sampleMs(30,30,fail),30);
  assert.equal(sampleMs(30,31,()=>0),30);
  assert.equal(sampleMs(30,31,()=>.5),31);
  assert.equal(sampleMs(30,3000,()=>hi),3000);
  for(const x of [1,NaN,-.1,Infinity])assert.throws(()=>sampleMs(1,4,()=>x));
  for(const [lo,upper] of [[0,-1],[1,0],[NaN,11],[0,null],[0,10.9],[1,Infinity]]) {
    assert(!validTime(lo,upper,0,100));assert.throws(()=>sampleMs(lo,upper));
  }
  const counts=[0,0,0,0];
  for(let n=0;n<40_000;n++)counts[sampleMs(40,43,()=>((n+.5)/40_000))-40]++;
  assert.deepEqual(counts,[10000,10000,10000,10000]);
});

test('trial drafts retain bounds while native receives only exact independent samples',()=>{
  const steps=sampleSteps();
  for (const s of steps) {s.waitMaxMs=400;s.action.holdMaxMs=90;}
  assert.equal(estimate(steps),980);assert.equal(planLabel(steps),'620–980 ms');
  assert.deepEqual(readTrial({getItem:()=>JSON.stringify(steps)},'k'),steps);
  const req=requestFor(serial,steps,false,undefined,draws([0,hi,hi,0]));
  assert.deepEqual(req.steps.map(s=>[s.waitMs,s.action.holdMs]),[[300,90],[400,60]]);
  assert(!JSON.stringify(req).includes('MaxMs'));
  const copied=stepCopy(steps,0,true);
  assert.equal(copied[1].waitMaxMs,400);assert.equal(copied[1].waitMs,300);
  assert.equal(copied[1].action.holdMaxMs,90);
  copied[0].action.keys[0]='KeyA';assert.equal(req.steps[0].action.keys[0],'Space');
  const frozen=requestFor(serial,req.steps,false,undefined,()=>{throw Error('replay drew again')});
  assert.deepEqual(frozen,req);
});

test('rejects invalid maxima and oversize aggregate even if a minimum sample would fit',()=>{
  for (const bad of [NaN,59.5,59,null,3001,'70']) {
    const s=[{waitMs:60,action:{...fixed,holdMaxMs:bad}}];
    assert(planError(s));assert.throws(()=>requestFor(serial,s,false));
    assert.equal(readTrial({getItem:()=>JSON.stringify(s)},'k'),null);
    assert.equal(loadBindings({getItem:()=>JSON.stringify({[id]:s[0].action})},'k'),null);
  }
  for(const bad of [0,10001,0.5,null,'5',NaN]){
    assert(planError([{waitMs:1,waitMaxMs:bad,action:fixed}]));
  }
  for(const g of [{...variable,afterMaxMs:5},{...variable,afterMs:-2},{...variable,afterMs:undefined},
    {...variable,unknown:true},{...variable,twice:true,holdMaxMs:151},
    {...baseGesture(click),pointer:{kind:'dragBy',x:15,y:-11},holdMaxMs:501},
    {...variable,held:['KeyW'],leadMs:1500,tailMs:1400}])assert(problem(g));
  assert.equal(problem({...variable,held:['KeyW'],leadMs:1500,tailMs:1390}),'');
  const steps=Array.from({length:3},()=>({waitMs:10,waitMaxMs:10000,action:fixed}));
  assert(planError(steps));assert.throws(()=>requestFor(serial,steps,false,undefined,()=>0));
  assert(planError([{waitMs:0,action:variable}]));
});

test('one freshly prepared template per use, repeated equal samples can share a slot',()=>{
  const result=prepareGrant([key,key],{[id]:variable},3,draws([0,hi,hi,0,0,hi]));
  assert.deepEqual(result.choices.get(id).map(s=>[s.action.holdMs,s.intervalMs,s.slot]),[
    [60,285,0],[110,125,1],[60,285,0]]);
  assert.equal(result.templates.length,2);
  assert(!JSON.stringify(result.templates).includes('MaxMs'));
  assert.equal(resolveGesture(fixed).intervalMs,0);
  assert.deepEqual(prepareGrant([key],{},2).templates[0].action,key);
  const a=['KeyA','KeyB','KeyC','KeyD','KeyE'].map(k=>({...key,key:k}));
  const bindings=Object.fromEntries(a.map(v=>[actionSignature(v),{...variable,keys:[v.key]}]));
  for(const draw of [()=>0,()=>hi,Math.random])assert.throws(()=>prepareGrant(a,bindings,picoTiming.maxActions,draw),/模板/);
});

test('local driver matches every issued slot to the approved sampled plan without re-drawing',async()=>{
  let permit; const sent=[];
  const invoke=async(name,arg)=>{
    if(name==='vision_pico_begin'){permit=structuredClone(arg.request);return 'grant'}
    if(name==='vision_pico_poll')return {ready:true,stopped:false,heartbeat:1};
    if(name==='vision_pico_send'){sent.push(arg);return sent.length}
  };
  const driver=new LocalDriver({invoke,serial,captureId:'cap',bindings:{[id]:variable}},()=>{},()=>{});
  try{
    await driver.authorize([key],3);
    for(let i=1;i<=3;i++){
      const ack=await driver.send(key,undefined,i);
      const {timingSlot,action}=sent.at(-1);
      assert.deepEqual(action,permit.actions[timingSlot]);
      assert.equal(ack.intervalMs,permit.intervals[timingSlot]);
      assert(action.holdMs>=60&&action.holdMs<=110);
      assert(ack.intervalMs>=125&&ack.intervalMs<=285);
    }
    await assert.rejects(driver.send(key,undefined,4));
    assert.equal(sent.length,3);
  }finally{await driver.close()}
});

test('generic visual flow verifies the last result during the gap and needs fresh stable frames afterwards',async()=>{
  const classes=['one','two','three'];
  const nodes=[0,1].map(i=>({id:'n'+(i+1),title:'step'+i,kind:'respond',next:'next',seconds:8,trigger:classes[i],result:classes[i+1],action:key}));
  const {program,error}=compile(target,defaultSettings(target,classes),classes,{nodes});
  assert(program,error);
  let now=10000,n=0;
  const sent=[];
  const invoke=async(name,arg)=>{
    if(name==='vision_pico_probe')return {device:{serial,port:'COM7',hid:true},firmware:'fixture',capabilities:['keyTap','mouseClick','status']};
    if(name==='vision_pico_begin')return 'grant';
    if(name==='vision_pico_poll')return {ready:true,stopped:false,heartbeat:1};
    if(name==='vision_pico_send'){sent.push(arg);return sent.length;}
  };
  const local={serial,invoke,captureId:'cap',bindings:{[id]:{...variable,afterMs:400,afterMaxMs:400}}};
  const frame=(classId,ms=50)=>{
    n++;now+=ms;
    return {local,live:true,running:true,checkingText:false,hasLiveTrack:()=>true,frameId:n,
      image:{frameId:n,capturedAt:now,nativeFrame:n},observation:{capturedAt:now,blocked:false,
      texts:[],latencyMs:1,detections:[{classId,x:.5,y:.5,w:.1,h:.1,confidence:.95}]}};
  };
  const run=new FactoryRun(program,'pico',()=>{},()=>now);
  try{
    await run.connect(frame(0));await run.requestArm(2);
    await run.observe(frame(0));await run.observe(frame(0));
    assert.equal(sent.length,1,run.report.detail);
    await run.observe(frame(1));assert.equal(run.report.verified,1);
    await run.observe(frame(1,150));await run.observe(frame(1,200));
    assert.equal(sent.length,1);
    await run.observe(frame(1));assert.equal(sent.length,1);
    await run.observe(frame(1));assert.equal(sent.length,2,run.report.detail);
    await run.observe(frame(2));assert.equal(run.report.phase,'complete');
  }finally{run.stop()}
});
