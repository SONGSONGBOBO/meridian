import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  TrialSession, estimate, newStep, planError, readTrial, requestFor, sampleSteps,
  stepCopy, trialKey, windowMatches,
} from '../src/modules/vision/pico/trial.ts';

const serial='000000000000F7E7';
const target={pid:9754,path:'C:\\Demo\\Panel.exe',birth:'abcd',title:'Window 1',hwnd:'198'};
const other={...target,hwnd:'199',title:'Window 2'};
const read=steps=>readTrial({getItem:()=>JSON.stringify(steps)},'test');

test('matches executable, PID, title and pins the exact window of a multi-window process',()=>{
  for (const q of ['PANEL.exe',' 9754 ','window 1']) assert(windowMatches(target,q));
  assert(!windowMatches(other,'window 1'));
  assert.throws(()=>requestFor(serial,sampleSteps(),true));
  assert.throws(()=>requestFor('COM1',sampleSteps(),true,target));
  const req=requestFor(serial,sampleSteps(),true,other);
  assert.deepEqual(req.destination,{kind:'window',target:other});
  assert.deepEqual(requestFor(serial,sampleSteps(),false,target).destination,{kind:'pad'});
});

test('custom trial reserves each delay and hold including motion and lead/tail time',()=>{
  const plan=sampleSteps();
  assert.equal(estimate(plan),620);
  const a=plan[0].action;
  a.held=['ArrowUp'];a.leadMs=150;a.tailMs=180;
  a.pointer={kind:'relative',x:-42,y:130};
  assert.equal(estimate(plan),2150);
  assert.equal(planError(plan),'');
  const cloned=stepCopy(plan,0,true);
  cloned[1].action.held[0]='ArrowRight';
  assert.equal(plan[0].action.held[0],'ArrowUp');
  assert.equal(cloned[1].waitMs,200);
  assert.deepEqual(stepCopy(plan,0,false)[1],newStep(200));
});

test('incomplete, over-budget or silently repeated entries cannot be saved or sent',()=>{
  const a=sampleSteps()[0];
  const patch=props=>[{...a,action:{...a.action,...props}}];
  const busy={waitMs:10000,action:{...a.action,holdMs:3000}};
  for(const seq of [[],[newStep()],Array(6).fill(a),[busy,busy,busy],patch({twice:true}),
    patch({pointer:{kind:'recognition'},button:'left'}),patch({keys:['AltLeft','F4']}),
    [{...a,target}],patch({keyboardText:'hello'}),patch({holdMs:3001}),
    ...[-1,10001,NaN,3.4,null,'50'].map(waitMs=>[{...a,waitMs}])]){
    assert(planError(seq));assert.equal(read(seq),null);
    assert.throws(()=>requestFor(serial,seq,false));
  }
  assert.equal(planError([busy,busy,{...busy,waitMs:0}]),'');
  assert.equal(planError(Array(5).fill(a)),'');
  assert.deepEqual(read(sampleSteps()),sampleSteps());
  assert.notEqual(trialKey('proj'),trialKey('proj 2'));
});

test('one native request freezes the plan and never sends browser-timed HID commands',async()=>{
  let state;
  const commands=[];
  const session=new TrialSession(async (cmd,value)=>{
    commands.push([cmd,value]);
    if(cmd==='vision_pico_trial_start')return 'one';
    return {done:true,phase:'completed',rows:[]};
  });
  const request=requestFor(serial,sampleSteps(),true,target);
  const run=session.run(request,x=>{state=x;});
  request.steps[0].waitMs=1234;
  await run;
  assert.equal(state.phase,'completed');
  assert.deepEqual(commands.map(([name])=>name),['vision_pico_trial_start','vision_pico_trial_status']);
  assert.equal(commands[0][1].request.steps[0].waitMs,300);
  assert.deepEqual(commands[1][1],{id:'one',cancel:false});
  await assert.rejects(session.run(request,()=>{}));
});

test('leaving while opening the test cancels a late native session and never restarts it',async()=>{
  let allow;
  const calls=[];
  const session=new TrialSession(async(cmd,value)=>{
    if(cmd==='vision_pico_trial_start')return new Promise(done=>{allow=done;});
    calls.push(value);
    return {done:true,phase:'stopped',rows:[]};
  });
  const run=session.run(requestFor(serial,sampleSteps(),false),()=>{});
  await session.stop();
  allow('late');
  await run;
  assert.deepEqual(calls,[{id:'late',cancel:true}]);
});

test('loss of a status response stops the trial without a second start',async()=>{
  let stops=0;
  const session=new TrialSession(async(cmd,value)=>{
    if(cmd==='vision_pico_trial_start')return 'only';
    if(value.cancel){stops++;return {done:true};}
    throw Error('offline');
  });
  await assert.rejects(session.run(requestFor(serial,sampleSteps(),false),()=>{}),/offline/);
  assert.equal(stops,1);
});

test('both Windows clients register the test API and it is not exposed as an HTTP route',()=>{
  for(const file of ['workbench','vision_standalone']){
    const src=readFileSync(new URL('../../desktop/src-tauri/src/'+file+'.rs',import.meta.url),'utf8');
    for(const command of ['start','status'])assert(src.includes('crate::vision_capture::pico::vision_pico_trial_'+command));
  }
  const api=readFileSync(new URL('../../../crates/meridian-server/src/routes/mod.rs',import.meta.url),'utf8');
  assert.doesNotMatch(api,/vision_pico_trial/);
});
