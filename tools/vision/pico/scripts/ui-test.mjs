// Exercise the production bundle in a private headless context. All HTTP and
// Tauri responses below are synthetic. No hardware, profile or server is used.
import { createRequire } from 'node:module';
import { resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';

const { values } = parseArgs({ options: {
  dist: { type: 'string' }, playwright: { type: 'string' }, chromium: { type: 'string' },
}});
assert(values.dist, 'Pass --dist <Vision web build>');
const root = resolve(values.dist);
const { chromium } = createRequire(import.meta.url)(
  values.playwright ? resolve(values.playwright) : 'playwright-core',
);
const browser = await chromium.launch({
  ...(values.chromium ? { executablePath: resolve(values.chromium) } : { channel: 'chrome' }),
  headless: true,
});
try {
  for (const scenario of [
    'chord', 'point', 'offset', 'trial', 'pad', 'ranges', 'mapped-ranges', 'state', 'state-switch',
  ]) await verify(scenario);
} finally {
  await browser.close();
}

async function verify(mode) {
  const page=await browser.newPage({serviceWorkers:'block',viewport:{width:1320,height:940}});
  page.setDefaultTimeout(9000);
  const errors=[],calls=[];
  const job={id:'testmodel',hasOnnx:true,status:'succeeded',hasModel:false,metrics:{}};
  const project={id:'fixture',name:'本机联调',revision:1,images:[],classes:['target','result','verification_required']};
  const replies={
    '/api/system':{visionEnabled:true,localAccess:true,workspaceId:'fixture'},
    '/api/vision/projects':{projects:[{...project,count:0,reviewed:0}],pythonConfigured:false,jevConfigured:false,backends:{onnx:true,ocr:true,profile:'full'}},
    '/api/vision/projects/fixture':project, '/api/vision/projects/fixture/train':{jobs:[job]},
  };
  let sent=false,approval=null,packet=null,trial=null,intervals;
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('eventForTest',(name,data)=>{calls.push(name);if(name==='vision_pico_trial_start')trial=data.request;if(name==='vision_pico_begin'){approval=data.request.actions;intervals=data.request.intervals;}if(name==='vision_pico_send'){packet=data;sent=true;}});
  await page.addInitScript(({stateMode})=>{
    let n=0, checks=0, startedRequest=null;
    const first='00ABCDEF0102F7E7', second='00ABCDEF0102F7E8';
    const board={serial:first,port:'COM7',hid:true};
    const other={serial:second,port:'COM8',hid:true};
    if(stateMode==='state-switch')localStorage.setItem('meridian.vision.pico.v2:fixture:dnf',JSON.stringify({
      'keyTap:Space:60':{kind:'stroke',keys:['Space'],held:[],button:null,pointer:{kind:'current'},
        wheel:0,holdMs:60,leadMs:0,tailMs:0,twice:false,untilChanged:true},
    }));
    window.__TAURI_INTERNALS__={invoke:async(name,data={})=>{
      await window.eventForTest(name,data);
      switch(name){
        case 'get_runtime':return {desktop:true,platform:'windows',apiBase:location.origin,token:'fixture'};
        case 'vision_pico_devices':return stateMode==='state-switch'?[board,other]:[board];
        case 'vision_windows':return [{title:'Meridian Pico 2 W · 专用测试窗口',pid:1772,hwnd:'42',path:'test.exe',birth:'42'}];
        case 'vision_pico_probe':{
          const selected=stateMode==='state-switch'&&data.serial===second?other:board;
          if(stateMode==='state'||(stateMode==='state-switch'&&data.serial===first))
            return {device:selected,latencyMs:2.4,firmware:'mrv1-rust-ram-3',
              capabilities:['keyTap','mouseClick','pointClick','status','heldState'],
              limits:{maxActions:64,maxRunMs:120000,maxHoldMs:30000,maxPatterns:20,stateLeaseMs:450}};
          return {device:selected,latencyMs:2.4,firmware:'mrv1-rust-ram-2',
            capabilities:['keyTap','mouseClick','pointClick','status']};
        }
        case 'vision_pico_test':return [{label:'测试事件，仅界面模拟',events:2,elapsedMs:72,position:null}];
        case 'vision_capture_start':if(!data.options.localPico)throw Error('expected local');return 'capture1';
        case 'vision_pico_frame':{
          const canvas=document.createElement('canvas');canvas.width=800;canvas.height=420;
          const ctx=canvas.getContext('2d');ctx.fillStyle='#224267';ctx.fillRect(0,0,800,420);ctx.fillStyle='#eee';ctx.font='24px system-ui';ctx.fillText('Pico 2 W    '+(++n),40,40);
          const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg'));
          const body=await blob.arrayBuffer();const out=new Uint8Array(body.byteLength+12);
          new DataView(out.buffer).setBigUint64(0,BigInt(n),true);out.set(new Uint8Array(body),12);return out.buffer;
        }
        case 'vision_pico_trial_start':{
          startedRequest=data.request;
          return 'trial';
        }
        case 'vision_pico_trial_status':{
          if(data.id!=='trial')throw Error('Unexpected trial');
          if(stateMode==='state'){
            if(data.cancel)return {phase:'stopped',step:0,detail:'已停止测试',done:true,rows:[]};
            checks++;
            if(checks===1)return {phase:'confirm',step:0,detail:'请在专窗核对',done:false,rows:[]};
            if(checks===2)return {phase:'waiting',step:2,detail:'已按住方向，等待第 2 步',done:false,rows:[]};
            if(checks<=11)return {phase:'running',step:2,detail:'叠加短按 X',done:false,rows:[]};
            if(checks<=16)return {phase:'waiting',step:6,detail:'松开鼠标后等待',done:false,rows:[]};
            return {phase:'completed',step:0,detail:'已核对 7 步状态流',done:true,
              rows:(startedRequest?.steps||[]).map((step,index)=>({step:index+1,waitMs:step.waitMs,
                elapsedMs:step.action.kind==='state'?1.2:80.4,events:step.action.kind==='stroke'?2:2,
                position:null,effect:step.action.kind==='state'
                  ?(step.action.keys?.join('+')||step.action.button||'全部松开')
                  :'短按 X'}))};
          }
          const done=data.cancel || ++checks===3;
          return {phase:done?'completed':'confirm', step:0, detail:done?'已核对测试结果':'等待专窗',
            done, rows:done?[{step:1,waitMs:310.2,elapsedMs:62.4,events:null,position:null}]:[]};
        }
        case 'vision_pico_begin':return 'grant';
        case 'vision_pico_poll':return {ready:true,heartbeat:n,stopped:false};
        case 'vision_pico_send':return 1;
        case 'vision_pico_stop':case 'vision_capture_stop':return {};
        default: throw Error('Unknown '+name);
      }
    }};
  },{stateMode:mode});
  await page.route('**/*',async route=>{
    const {hostname,pathname}=new URL(route.request().url());
    if(hostname!=='127.0.0.1')return route.abort();
    if(replies[pathname])return route.fulfill({json:replies[pathname]});
    if(pathname.includes('/infer'))return route.fulfill({json:{blocked:false,latencyMs:6,backend:'onnx',texts:[],
      detections:[{classId:sent?1:0,x:.35,y:.56,w:.06,h:.12,confidence:.98}]}});
    if(pathname.startsWith('/api/')){console.log('Unknown',pathname);return route.abort()}
    const file=resolve(root,pathname==='/'?'index.html':pathname.slice(1));
    if(!file.startsWith(root+sep))return route.abort();
    return route.fulfill({path:file});
  });
  const button=name=>page.getByRole('button',{name,exact:true});
  try {
    await page.goto('http://127.0.0.1:55873/');
    const visionLink=page.locator('a[href="/vision"]');
    await visionLink.first().or(page.getByRole('tab',{name:'自动化工厂'})).first().waitFor();
    if(await visionLink.count())await visionLink.first().click();
    await page.getByRole('tab',{name:'自动化工厂'}).click();
    await button('本机 Pico').click();
    await page.locator('select:has(option[value="target"])').first().selectOption('target');
    await page.locator('select:has(option[value="testmodel"])').first().selectOption('testmodel');
    await page.locator('.vp-binding select').first().selectOption('42');
    if(mode==='state-switch')await page.locator('.vp-binding select').nth(1).selectOption('00ABCDEF0102F7E7');
    await button('通信自检').click();
    await page.getByText('握手通过',{exact:true}).waitFor();
    if(mode==='state'){
      await page.getByText(/V3 状态时序/).waitFor();
      await page.locator('.vp-drills summary').click();
      await button('自定义测试').click();
      const panel=page.locator('.vt-custom');
      assert.equal(await panel.getByLabel('授权总时长 ms').inputValue(),'30000');
      await panel.getByText('V3 按键状态时序已开放',{exact:true}).waitFor();
      assert.equal(await button('添加按下').isEnabled(),true);
      assert.equal(await button('添加松开').isEnabled(),true);
      assert.equal(await button('添加全部松开').isEnabled(),true);
      assert.equal(calls.filter(k=>k==='vision_pico_trial_start').length,0);
      await button('示例 · 7 步长保持').click();
      assert.equal(await panel.locator('.vt-timeline li').count(),7);
      await panel.locator('.vt-timeline button').nth(3).click();
      assert.equal(await panel.getByLabel('按下鼠标按钮').inputValue(),'left');
      await panel.locator('.vt-timeline button').nth(4).click();
      assert.equal(await panel.getByLabel('松开鼠标按钮').inputValue(),'left');
      await panel.locator('.vt-timeline button').nth(1).click();
      assert.equal(await panel.getByLabel('按住 ms',{exact:true}).inputValue(),'80');
      assert.equal(await panel.getByLabel('上一步状态确认后等待 ms',{exact:true}).inputValue(),'3100');
      assert.equal((await panel.locator('.vt-held-value').innerText()).trim(),'→');
      await page.setViewportSize({width:740,height:820});
      assert(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
      await page.setViewportSize({width:1320,height:940});
      await button('核对专窗测试').click();
      await panel.getByText('叠加短按 X').waitFor();
      assert.match(await panel.locator('.vt-held-value').innerText(),/→/);
      await panel.getByText('松开鼠标后等待').waitFor();
      assert.match(await panel.locator('.vt-held-value').innerText(),/W/);
      await panel.getByText('测试完成',{exact:true}).waitFor();
      assert.equal(trial.durationMs,30000);
      assert.equal(trial.steps.length,7);
      assert.equal(trial.steps[0].action.kind,'state');
      assert.deepEqual(trial.steps[0].action.keys,['ArrowRight']);
      assert.equal(trial.steps[1].waitMs,3100);
      assert.equal(trial.steps[1].action.kind,'stroke');
      assert.deepEqual(trial.steps[1].action.keys,['KeyX']);
      assert.equal(trial.steps[1].action.holdMs,80);
      assert.equal(trial.steps[3].action.button,'left');
      assert.deepEqual(trial.steps[6].action,{kind:'state',keys:[],button:null});
      assert.equal(calls.filter(k=>k==='vision_pico_trial_start').length,1);
      assert.equal(calls.filter(k=>k==='vision_pico_begin'||k==='vision_pico_send').length,0);
      const reportText=await panel.locator('.vt-report').innerText();
      assert.match(reportText,/状态/);
      assert.match(reportText,/下发到状态确认/);
      assert.match(reportText,/下发到释放确认/);
      assert.deepEqual(errors,[]);
      console.log('PASS synthetic V3 hold >3s, overlay tap, mouse release, 7 steps, state feedback and narrow layout');
      return;
    }
    if(mode==='state-switch'){
      await page.getByText(/V3 状态时序/).waitFor();
      await page.locator('.vp-drills summary').click();
      await button('自定义测试').click();
      assert.equal(await button('添加按下').count(),1);
      const saved=await page.evaluate(()=>localStorage.getItem('meridian.vision.pico.v2:fixture:dnf'));
      await page.locator('.vp-binding select').nth(1).selectOption('00ABCDEF0102F7E8');
      await page.getByText(/通信自检不会发动作/).waitFor();
      await page.locator('.vp-drills summary').click();
      await button('自定义测试').click();
      await page.getByText('V2 定时键鼠模式',{exact:true}).waitFor();
      assert.equal(await button('添加按下').count(),0);
      assert.equal(await button('添加全部松开').count(),0);
      await button('通信自检').click();
      await page.locator('.vp-line').filter({hasText:'V2 定时键鼠'}).waitFor();
      await button('自定义测试').click();
      assert.equal(await button('添加按下').count(),0);
      assert.equal(await page.evaluate(()=>localStorage.getItem('meridian.vision.pico.v2:fixture:dnf')),saved);
      assert.deepEqual(errors,[]);
      console.log('PASS serial switch clears V3 ability and preserves stored V3 mappings');
      return;
    }
    await page.locator('.vp-drills summary').click();
    if(mode==='ranges'){
      await button('自定义测试').click();
      const panel=page.locator('.vt-custom');
      await button('示例 · 空格两次').click();
      await button('随机起始等待').click();
      await panel.getByLabel('起始等待上限 ms',{exact:true}).fill('360');
      await button('随机按住').click();
      await panel.getByLabel('按住上限 ms',{exact:true}).fill('105');
      await panel.locator('.vt-timeline button').nth(1).click();
      await button('随机上一步释放后间隔').click();
      const end=panel.getByLabel('上一步释放后间隔上限 ms',{exact:true});
      for (const invalid of ['','-1','199','10001','222.5']) {
        await end.fill(invalid);
        assert.equal(await button('核对专窗测试').isEnabled(),false);
        assert.equal(await button('保存方案').isEnabled(),false);
      }
      await end.fill('310');
      await button('随机按住').click();
      await panel.getByLabel('按住上限 ms',{exact:true}).fill('145');
      await button('保存方案').click();
      await page.setViewportSize({width:740,height:820});
      assert(await panel.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
      await page.setViewportSize({width:1320,height:940});
      await button('核对专窗测试').click();
      await panel.getByText('测试完成').waitFor();
      const [a,b]=trial.steps;
      assert(a.waitMs>=300&&a.waitMs<=360&&a.action.holdMs>=60&&a.action.holdMs<=105);
      assert(b.waitMs>=200&&b.waitMs<=310&&b.action.holdMs>=60&&b.action.holdMs<=145);
      assert(!JSON.stringify(trial).includes('MaxMs'));
      assert((await panel.locator('.vt-report').innerText()).includes('空格 · '+a.action.holdMs+' ms'));
      await button('将本轮取值设为固定值').click();
      assert.equal(await panel.getByLabel('按住 ms',{exact:true}).inputValue(),String(a.action.holdMs));
      assert.equal(await panel.getByLabel('起始等待 ms',{exact:true}).inputValue(),String(a.waitMs));
      assert.equal(calls.filter(k=>k==='vision_pico_trial_start').length,1);
      assert.deepEqual(errors,[]);
      console.log('PASS independent timing ranges, displayed sample and fixed replay without sending');
      return;
    }
    if(mode==='trial'||mode==='pad'){
      await button('自定义测试').click();
      const panel=page.locator('.vt-custom');
      const review=button(mode==='trial'?'核对进程测试':'核对专窗测试');
      assert.equal(await button('核对专窗测试').isEnabled(),false);
      if(mode==='trial'){
        await button('选中进程').click();
        await panel.getByLabel('查找进程').fill('1789');
        await button('示例 · 空格两次').click();
        assert.equal(await review.isEnabled(),false);
        await panel.getByLabel('查找进程').fill('1772');
        await panel.getByLabel('实测进程与窗口').selectOption('42');
        assert.equal(await review.isEnabled(),true);
      } else {
        await panel.locator('button[data-key=KeyX]').click();
        await button('复制本步').click();
        await panel.locator('.vt-timeline button').first().click();
      }
      const gap=panel.locator('.vt-tools input');
      await gap.fill('310');
      await panel.locator('.vt-timeline button').nth(1).click();
      await gap.fill('');
      assert.equal(await review.isEnabled(),false);
      await gap.fill('10001');
      assert.equal(await review.isEnabled(),false);
      await gap.fill('175');
      await panel.getByLabel('按住 ms',{exact:true}).fill('120');
      await button('保存方案').click();
      const data=await page.evaluate(()=>Object.entries(localStorage).find(([key])=>key.startsWith('meridian.vision.trial.')));
      assert(data);assert(!data[1].includes('1772')&&!data[1].includes('F7E7'));
      assert.equal(calls.filter(k=>k==='vision_pico_trial_start').length,0);
      await page.setViewportSize({width:740,height:820});
      assert(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
      await page.setViewportSize({width:1320,height:940});
      await review.click();
      await panel.getByText('测试完成').waitFor();
      assert.equal(trial.steps.length,2);
      assert.deepEqual(trial.steps.map(s=>[s.waitMs,s.action.holdMs]),[[310,60],[175,120]]);
      assert.equal(trial.destination.kind,mode==='trial'?'window':'pad');
      if(mode==='trial')assert.equal(trial.destination.target.pid,1772);
      else assert.equal(trial.destination.target,undefined);
      assert.equal(calls.filter(k=>k==='vision_pico_trial_start').length,1);
      assert.equal(calls.filter(k=>k==='vision_capture_start'||k==='vision_pico_send').length,0);
      assert.deepEqual(errors,[]);
      console.log('PASS',mode,'custom sequence, target, scope, timing, local storage and UI');
      return;
    }
    await button('键盘组合').click();
    await page.getByText(/1 项通过/).waitFor();
    if(mode==='point'){
      await page.locator('details.vf-setup summary').first().click();
      await page.locator('select:has(option[value=left])').first().selectOption('left');
      await page.locator('details.vf-setup summary').first().click();
    }
    await page.locator('details.vk-wrap summary').click();
    if(mode==='mapped-ranges'){
      await button('随机按住').click();
      await page.getByLabel('按住上限 ms',{exact:true}).fill('110');
      await page.getByLabel('释放后间隔 ms',{exact:true}).fill('120');
      await button('随机释放后间隔').click();
      await page.getByLabel('释放后间隔上限 ms',{exact:true}).fill('260');
    }else if(mode==='offset'){
      await page.locator('.vk-board button[data-key=Space]').click();
      const motion=page.locator('.vk-pointer select:has(option[value="dragBy"])');
      await motion.selectOption('relative');
      const axes=page.locator('.vk-pointer input[type=number]');
      const x=axes.first(), y=axes.nth(1);
      const saved=()=>page.evaluate(()=>{
        const pair=Object.entries(localStorage).find(([key])=>key.startsWith('meridian.vision.pico.v2:'));
        return Object.values(JSON.parse(pair[1]))[0].pointer;
      });
      const typeOffset=async (field,str)=>{
        const previous=await saved();
        await field.focus();
        await field.press('ControlOrMeta+a');
        await field.pressSequentially('-');
        await page.locator('.vk-layout .vk-invalid').waitFor();
        assert.deepEqual(await saved(),previous,'a partial minus sign must not overwrite a saved offset');
        await field.pressSequentially(str);
        assert.equal(await field.inputValue(),'-'+str);
      };
      await typeOffset(x,'375');
      await typeOffset(y,'63');
      const negative={kind:'relative',x:-375,y:-63};
      assert.deepEqual(await saved(),negative);
      for (const value of ['', '-2049', '2049', '1.5']) {
        await x.fill(value);
        await page.locator('.vk-layout .vk-invalid').waitFor();
        assert.deepEqual(await saved(),negative);
      }
      await x.fill('-2048');
      await page.locator('.vk-output').waitFor();
      await motion.selectOption('dragBy');
      assert.equal(await page.locator('.vk-board button:enabled').count(),0);
      assert.equal(await page.locator('.vk-pointer select').first().inputValue(),'left');
      assert.equal(await page.locator('.vk-times input[type=checkbox]').isEnabled(),false);
      await motion.selectOption('client');
      await page.locator('.vk-pointer select').first().selectOption('wheel');
      await page.locator('.vk-pointer select').nth(1).selectOption('-8');
      assert.match(await page.locator('.vk-output').innerText(),/下滚 8/);
      await page.locator('.vk-pointer select').first().selectOption('none');
      await motion.selectOption('relative');
      await typeOffset(x,'375');
      await typeOffset(y,'63');
      assert.equal(calls.filter(c=>c==='vision_pico_send').length,0);
    }else if(mode==='point'){
      await page.locator('select:has(option[value=recognition])').selectOption('recognition');
    }else{
      await page.locator('.vk-board button[data-key=Space]').click();
      await page.locator('.vk-board button[data-key=KeyX]').click();
      await page.locator('.vk-tabs button').nth(1).click();
      await page.locator('.vk-board button[data-key=ArrowRight]').click();
      await page.locator('.vk-times input[type=number]').nth(1).fill('420');
    }
    await page.locator('.vk-output').waitFor();
    await page.locator('.vk-layout').scrollIntoViewIfNeeded();
    const raw=await page.evaluate(()=>Object.entries(localStorage).filter(([k])=>k.startsWith('meridian.vision.pico.v2')));
    assert(raw.length);
    await page.setViewportSize({width:760,height:820});
    await page.locator('.vk-layout').scrollIntoViewIfNeeded();
    const bad=await page.locator('.vk-layout').evaluate(e=>e.scrollWidth-e.clientWidth);assert(bad<2,'horizontal overflow '+bad);
    await page.locator('details.vk-wrap summary').click();
    const overflow=await page.locator('.vp-source').evaluate(e=>e.scrollWidth-e.clientWidth);assert(overflow<2);
    await page.setViewportSize({width:1320,height:940});
    await page.locator('.vr-consent input').check();
    await button('开始窗口共享').click();
    await button('核对本机 Pico').click();
    await page.locator('.vf-authorization input').check();
    await page.getByRole('button',{name:/确认自动执行/}).click();
    await page.waitForFunction(()=>document.body.innerText.includes('复核 1')||document.body.innerText.includes('已复核 1'));
    await button('停止窗口共享').click();
    assert.equal(calls.filter(c=>c==='vision_pico_send').length,1);
    assert.equal(calls.filter(c=>c==='vision_pico_stop').length,1);
    assert.equal(calls.filter(c=>c==='vision_capture_stop').length,1);
    assert.deepEqual(packet.action,approval[0]);
    if(mode==='mapped-ranges'){
      assert(packet.action.holdMs>=60&&packet.action.holdMs<=110);
      assert(intervals[0]>=120&&intervals[0]<=260);
      assert.equal(packet.timingSlot,0);
      assert(!('holdMaxMs' in packet.action) && !('afterMs' in packet.action));
    }else if(mode==='offset'){
      assert.deepEqual(packet.action.pointer,{kind:'relative',x:-375,y:-63});
      assert.deepEqual(packet.action.keys,[]);
      assert.equal(packet.action.button,null);
      assert.equal(packet.aim,null);
    }else if(mode==='point'){
      assert.equal(packet.action.pointer.kind,'recognition');
      assert.equal(packet.aim.width,800);assert.equal(packet.aim.height,420);
      assert.equal(packet.aim.x,Math.round(Math.round(0.35*799)*32767/799));
    }else{
      assert.deepEqual(packet.action.held,['ArrowRight']);assert.deepEqual(packet.action.keys,['KeyX']);assert.equal(packet.action.holdMs,420);
    }
    assert.deepEqual(errors,[]);
    console.log('PASS', mode, 'isolated UI, one approved action, ACK, visual verification, disconnect');
  }finally{
    await page.close();
  }
}
