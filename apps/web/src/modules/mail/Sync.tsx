import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { mailError, type Account } from './model';

type Rule = { keyword:string; label:string };
interface Settings { background:boolean; rules: Rule[] }
interface Status {
  running:boolean; error?:string; watch?:string; arrivals:number;
  progress?:{folder:string;indexed:number;downloaded:number;skipped:number;warning?:string};
}

export function useSync(id?:string) {
  const [state,setState]=useState<{id:string;status:Status}>();
  const status=state?.id===id?state?.status:undefined;
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    if(!id)return;
    let ended=false;
    let timer:number;
    async function check(key:string) {
      try {
        const next=await invoke<Status>('mail_sync',{id:key,action:'status'});
        if(ended || !next)return;
        setState({id:key,status:next});
        if(next.watch||next.running)timer=window.setTimeout(()=>check(key),next.running?1200:8000);
      } catch(e){if(!ended)toast.error(mailError(e));}
    }
    void check(id);
    return ()=>{ended=true;window.clearTimeout(timer);};
  },[id,revision]);
  return {status,refresh:()=>setRevision(r=>r+1)};
}

export function Sync({account,status,refresh}:{account:Account;status?:Status;refresh:()=>void}) {
  const [settings,setSettings]=useState<Settings>();
  const [clearing,setClearing]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const id=account.id;
  const p=status?.progress;
  useEffect(()=>{
    invoke<Settings>('mail_settings',{id,settings:null}).then(setSettings).catch(e=>setError(mailError(e)));
  },[id]);
  async function action(name:string) {
    setBusy(true); setError('');
    try {
      if (name==='clear') {
        await invoke('mail_cache_clear',{id});
        setClearing(false);toast.success('已清理本机收件缓存');
      } else if(name==='save') {
        setSettings(await invoke<Settings>('mail_settings',{id,settings}));
        toast.success('已更新收信设置和分类规则');
      } else await invoke('mail_sync',{id,action:name});
      refresh();
    } catch(e){setError(mailError(e));}
    finally {setBusy(false);}
  }
  function updateRule(i:number,rule:Rule) {
    if(settings)setSettings({...settings,rules:settings.rules.map((r,j)=>j===i?rule:r)});
  }
  return <section className="divide-y rounded-lg border bg-card">
    <div className="space-y-3 p-5">
      <h2 className="font-semibold">历史同步 · {account.identity.address}</h2>
      <p className="max-w-2xl text-[13px] leading-6 text-muted-foreground">
        遍历所有可访问文件夹，已缓存的正文会跳过。同步正文会下载附件，单封最多 20 MiB。
        {account.remembered?'本机离线原件上限 1 GiB。应用私有目录中的邮件未额外加密。':'当前账号仅用内存，原件上限 64 MiB，退出后清除。'}
      </p>
      <div className="flex flex-wrap gap-2">
        {status?.running ? <Button onClick={()=>action('cancel')} disabled={busy}>停止同步</Button> :
          <><Button variant="primary" onClick={()=>action('full')} disabled={busy}>同步正文和附件</Button>
            <Button onClick={()=>action('headers')} disabled={busy}>仅同步邮件头</Button>
            <Button variant={clearing?'destructive':'ghost'} disabled={busy} onClick={()=>clearing?action('clear'):setClearing(true)}>
              {clearing?'确认清理缓存':'清理本机缓存'}
            </Button>
            {clearing && <Button onClick={()=>setClearing(false)}>取消</Button>}</>}
      </div>
      {clearing && <p className="text-xs text-muted-foreground">保留草稿、本机已发送和服务器邮件。</p>}
      {p && <p role="status" className="text-sm">
        {status?.running?'正在同步':status?.error?'同步中止':'上次同步'}　{p.folder}　已索引 {p.indexed} · 新下载 {p.downloaded} · 跳过 {p.skipped}
      </p>}
      {(p?.warning||status?.error)&&<p role="alert" className="text-warning">{status?.error||p?.warning}</p>}
    </div>
    {settings && <div className="space-y-4 p-5">
      <label className="flex items-center gap-2 font-medium">
        <input type="checkbox" checked={settings.background} onChange={e=>setSettings({...settings,background:e.target.checked})} />
        桌面应用运行时后台收信并通知
      </label>
      <p className="text-xs text-muted-foreground">{status?.watch || '关闭'} · 支持 IDLE 时监听收件箱，其他情况每两分钟检查。通知仅显示数量。</p>
      <h2 className="font-semibold">本机自动分类</h2>
      <p className="text-xs leading-5 text-muted-foreground">匹配主题、发件人或收件地址，按顺序应用首条匹配规则。在全文搜索中按分类查找，不移动服务器邮件。</p>
      {settings.rules.map((rule,i)=><div key={i} className="flex max-w-xl items-center gap-2">
        <Input placeholder="包含关键词，如发票" aria-label={'关键词 '+(i+1)} value={rule.keyword} onChange={e=>updateRule(i,{...rule,keyword:e.target.value})}/>
        <Input placeholder="分类名，如财务" aria-label={'分类名 '+(i+1)} value={rule.label} onChange={e=>updateRule(i,{...rule,label:e.target.value})}/>
        <Button aria-label="移除规则" variant="ghost" size="icon"
          onClick={()=>setSettings({...settings,rules:settings.rules.filter((_,j)=>i!==j)})}><Trash2 size={14}/></Button>
      </div>)}
      <div className="flex gap-2">
        <Button disabled={settings.rules.length>=32} onClick={()=>setSettings({...settings,rules:[...settings.rules,{keyword:'',label:''}]})}><Plus size={14}/>添加规则</Button>
        <Button disabled={busy} variant="primary" onClick={()=>action('save')}>保存收信与分类设置</Button>
      </div>
    </div>}
    {error && <p role="alert" className="p-4 text-danger">{error}</p>}
  </section>;
}
