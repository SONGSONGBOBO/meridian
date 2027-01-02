import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { actionSignature, ALLOWED_GAME_KEYS, GAME_KEY_LABELS } from '../src/modules/vision/actions/protocol.ts';
import { target } from '../src/modules/vision/factory/workflow.ts';
import { compile, defaultSettings, readSettings } from '../src/modules/vision/factory/program.ts';
import { dnf } from '../src/modules/vision/factory/dnf.ts';
import { fullCalibration } from '../src/modules/vision/factory/calibration.ts';
import { baseGesture, buttons, displayed, loadBindings, mapped, PICO_KEYS, problem, totalMs } from '../src/modules/vision/pico/gestures.ts';
import { LocalDriver } from '../src/modules/vision/pico/driver.ts';
const k = { kind:'keyTap', key:'KeyX', holdMs:60 };
const click = { kind:'mouseClick', button:'left', holdMs:60 };
const keys = baseGesture(k), mouse = baseGesture(click);
const combined = {...keys,held:['ArrowRight'],leadMs:130,tailMs:110};
const locate = {...mouse,pointer:{kind:'recognition'}};
const mappedTo = (a,g) => ({[actionSignature(a)]:g});

test('all 95 keys and 5 buttons match Rust, all keycaps are selectable',()=>{
  const file = path=>readFileSync(new URL(path,import.meta.url),'utf8');
  const wire = file('../../../tools/vision/pico/wire/src/lib.rs');
  const table=s=>[...s.matchAll(/\("([A-Za-z0-9]+)",\s*\d+\)/g)].map(m=>m[1]);
  assert.deepEqual(PICO_KEYS,table(wire.split('pub const KEYS:')[1].split('];')[0]));
  assert.equal(PICO_KEYS.length,95);assert.equal(new Set(PICO_KEYS).size,95);
  assert.deepEqual(Object.keys(buttons),table(wire.split('pub const BUTTONS:')[1].split('];')[0]));
  const pad = file('../src/modules/vision/pico/GestureEditor.tsx').split('const layout =')[1].split('const initialPointer')[0];
  const caps = [...pad.matchAll(/'([^']+)'/g)].flatMap(m=>m[1].split(' '));
  assert.deepEqual(caps.sort(),[...PICO_KEYS].sort());
  for(const key of PICO_KEYS)assert.equal(problem({...keys,keys:[key]}),'',key);
  for(const button of Object.keys(buttons))assert.equal(problem({...mouse,button}),'');
  for(const key of ALLOWED_GAME_KEYS)assert(PICO_KEYS.includes(key) && GAME_KEY_LABELS[key]);
  for(const key of ['Escape','MetaLeft','MetaRight','Power'])assert(!PICO_KEYS.includes(key));
});

test('the entire timed combination and its limits are checked before saving or sending',()=>{
  assert.equal(problem(combined),'');assert.equal(totalMs(combined),300);
  assert.equal(totalMs({...combined,twice:true}),445);
  assert.equal(problem({...combined,button:'left',keys:['KeyZ','KeyC','KeyX'],twice:true}),'');
  assert.equal(problem({...keys,holdMs:3000}),'');
  assert.equal(problem({...keys,held:['ShiftLeft'],leadMs:30,tailMs:90}),'');
  for(const patch of [{holdMs:3001},{holdMs:0},{holdMs:Infinity},{leadMs:1},{keys:['KeyX','KeyX']},
    {held:['AltLeft'],keys:['Tab']},{held:['AltLeft'],keys:['F4']},{keys:['ControlLeft','AltLeft','Delete']},
    {keys:['ShiftLeft','KeyX'],button:'left'},{keys:['ArrowDown','KeyA','KeyB','KeyW','KeyR','KeyS','KeyT']},
    {script:'x'},{twice:true,holdMs:151},{held:['KeyX']},{button:'unknown'},{keys:[]},{wheel:9}]){
    assert.ok(problem({...keys,...patch}),JSON.stringify(patch));
  }
});

test('motion and drag require finite client geometry and reject ambiguous combinations',()=>{
  for(const kind of ['relative','dragBy','client','drag']){
    assert.equal(problem({...mouse,pointer:{kind,x:33,y:18}}),'');
    assert.ok(problem({...mouse,pointer:{kind,x:NaN,y:0}}));
  }
  for(const pointer of [{kind:'client',x:-1,y:0},{kind:'relative',x:0,y:0},{kind:'relative',x:2049,y:0},
    {kind:'current',x:1},{kind:'script'},{kind:'drag',x:123,y:0,extra:1}])assert.ok(problem({...mouse,pointer}));
  assert.equal(problem(locate),'');
  assert.ok(problem({...keys,pointer:{kind:'recognition'}}));
  assert.ok(problem({...mouse,pointer:{kind:'drag',x:55,y:6},keys:['KeyA']}));
  assert.equal(problem({...mouse,button:null,wheel:-8}),'');
  assert.ok(problem({...mouse,button:null,wheel:1,twice:true}));
});

test('local settings round trip, corrupt mappings cannot silently become other actions',()=>{
  const presets=mappedTo(k,combined);
  assert.deepEqual(loadBindings({getItem:()=>JSON.stringify(presets)},'id'),presets);
  assert.equal(loadBindings({getItem:()=>'{"__proto__":{}}'},'id'),null);
  assert.equal(loadBindings({getItem:()=>'bad'},'id'),null);
  assert.equal(loadBindings({getItem:()=>JSON.stringify(mappedTo(k,{...combined,holdMs:0}))},'id'),null);
  assert.throws(()=>mapped(mappedTo(k,{...combined,holdMs:0}),k));
  assert.deepEqual(mapped(presets,click),click);
  assert.match(displayed(presets,k),/提前 130/);
});

function local(profiles){
  const calls=[];
  const driver=new LocalDriver({captureId:'capture',serial:'chip',size:{width:800,height:450},bindings:profiles,
    invoke:async(name,payload)=>{
      calls.push([name,payload]);
      switch(name){
        case 'vision_pico_probe':return {device:{serial:'chip',port:'COM7',hid:true},capabilities:['status','keyTap','pointClick','mouseClick']};
        case 'vision_pico_begin':return 'grant';
        case 'vision_pico_poll':return {ready:true,heartbeat:1};
        case 'vision_pico_send':return 1;
      }
    }},()=>{},()=>{});
  return {driver,calls};
}
test('the submitted action is exactly the snapshot approved before an edit',async()=>{
  const bindings=mappedTo(k,structuredClone(combined));
  const {driver,calls}=local(bindings);
  try{
    await driver.connect();await driver.authorize([k],1);
    bindings[actionSignature(k)].keys[0]='KeyH';
    await assert.rejects(driver.send(click,undefined,1));
    await driver.send(k,undefined,1);
    const auth=calls.find(([name])=>name==='vision_pico_begin')[1];
    const sent=calls.find(([name])=>name==='vision_pico_send')[1];
    assert.deepEqual(auth.request.actions,[combined]);assert.deepEqual(sent.action,combined);
    assert.equal(sent.aim,null);
  }finally{await driver.close()}
});
test('center aim binds the detected point and exact source dimensions and never falls back to click',async()=>{
  const {driver,calls}=local(mappedTo(click,locate));
  try{
    await driver.connect();await driver.authorize([click],1);
    await assert.rejects(driver.send(click,undefined,4));
    await assert.rejects(driver.send(click,{absolute:{x:-1,y:5}},5));
    const capture=fullCalibration({width:800,height:450});
    const classes=['target','result'];
    const {program}=compile(target,{...defaultSettings(target,classes),action:click},classes,undefined,capture,new Set([actionSignature(click)]));
    const {decision}=program.inspect({blocked:false,texts:[],detections:[{classId:0,x:.5,y:.5,w:.2,h:.2,confidence:.99}]});
    assert.equal(decision.kind,'action');
    const aim=decision.step.aim;
    await driver.send(click,aim,6);
    const sent=calls.filter(([name])=>name==='vision_pico_send');assert.equal(sent.length,1);
    assert.deepEqual(sent[0][1].aim,{...aim.absolute,width:800,height:450});
    assert.equal(sent[0][1].action.pointer.kind,'recognition');
  }finally{await driver.close()}
});

test('DNF direction keys change both authorization list and decision; movement conflicts are rejected',()=>{
  const classes=['enemy','skill_cooldown','player','skill_ready','scene_dungeon'];
  const settings={...defaultSettings(dnf,classes),action:k,move:true,arrowKeys:true,reach:10};
  const restored=readSettings('p',dnf,classes,{getItem:()=>JSON.stringify(settings)});
  assert.equal(restored.arrowKeys,true);
  const compiled=compile(dnf,restored,classes);assert(compiled.program,compiled.error);
  assert.deepEqual(compiled.program.actions.map(a=>a.key),['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','KeyX']);
  const box=(classId,x,y)=>({classId,x,y,w:.05,h:.1,confidence:.96});
  const {decision}=compiled.program.inspect({blocked:false,texts:[],capturedAt:1,detections:[
    box(0,.7,.5),box(2,.3,.5),box(3,.7,.9),box(4,.5,.5)]});
  assert.equal(decision.step.action.key,'ArrowRight');
  assert.match(compile(dnf,{...settings,action:{...k,key:'ArrowLeft'}},classes).error,/冲突/);
  assert.ok(compile(dnf,{...settings,action:{...k,key:'KeyA'}},classes).program);
});

test('a partially edited signed field cannot be persisted or turned into a zero move', () => {
  const pointer = {kind:'relative', x:-375, y:-63};
  const shift = {...keys, keys:[], pointer};
  assert.equal(problem(shift),'');
  assert.deepEqual(mapped(mappedTo(k,shift),k).pointer,pointer);
  for (const invalid of [
    {...combined,leadMs:NaN}, {...combined,tailMs:NaN}, {...keys,holdMs:NaN},
    ...[NaN,null,undefined,Infinity,0.1,'-'].map(x => ({...shift,pointer:{...pointer,x}})),
  ]) {
    const next=mappedTo(k,invalid);
    assert.ok(problem(invalid));
    assert.throws(()=>mapped(next,k));
    assert.equal(loadBindings({getItem:()=>JSON.stringify(next)},'test'),null);
  }
});

test('only one native action may run, even with fresh frames during a long press',async()=>{
  let release;
  const observed=[];
  const driver=new LocalDriver({captureId:'capture',serial:'chip',bindings:mappedTo(k,{...keys,holdMs:3000}),
    invoke:async(name,payload)=>{
      if(name==='vision_pico_begin')return 'a';
      if(name==='vision_pico_poll')return {ready:true,heartbeat:1};
      if(name==='vision_pico_send'){
        observed.push(payload);
        return new Promise(resolve=>{release=resolve;});
      }
    }},()=>{},()=>{});
  try{
    await driver.authorize([k],1);
    const action=driver.send(k,undefined,1);
    await assert.rejects(driver.send(k,undefined,2));
    assert.equal(observed.length,1);
    assert.equal(observed[0].action.holdMs,3000);
    await driver.close();
    release(1);
    await assert.rejects(action);
    await assert.rejects(driver.send(k,undefined,3));
    assert.equal(observed.length,1);
  }finally{await driver.close()}
});
