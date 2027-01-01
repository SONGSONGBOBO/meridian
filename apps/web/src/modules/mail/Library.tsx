import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChevronLeft, ChevronRight, Download, MailOpen, Paperclip, RefreshCw, Star } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { cn } from '../../lib/utils';
import { formatDate, mailError, type Account, type Compose, type Letter, type Locator, type Summary } from './model';
import { Reader } from './Inbox';

type Write = (draft: Compose, account: Account) => void;
interface Hit {
  id: string; item: Locator; summary: Summary; cached: boolean;
  files: Letter['attachments']; label: string;
}
interface Results { rows: Hit[]; total: number; pages: number }
interface Note { key: string; subject: string; updated: number; content: string }
function rowKey(row: Hit) {
  return JSON.stringify([row.id,row.item.folder,row.item.validity,row.item.uid]);
}

export function DraftList({ account, write }: { account: Account; write: Write }) {
  const [notes,setNotes] = useState<Note[]>();
  const [deleting,setDeleting] = useState('');
  const id=account.id;
  useEffect(()=>{
    let active=true;
    invoke<Note[]>('mail_notes',{id,key:null}).then(list=>{if(active)setNotes(list);})
      .catch(e=>{ if(active){toast.error(mailError(e));setNotes([]);} });
    return ()=>{active=false;};
  },[id]);
  async function edit(key:string) {
    try {
      const [note]=await invoke<Note[]>('mail_notes',{id,key});
      write({...JSON.parse(note.content),key},account);
    } catch {toast.error('草稿不可用，请刷新');}
  }
  async function remove(key:string) {
    if (deleting!==key) {setDeleting(key);return;}
    try {
      await invoke('mail_save_note',{id,key,note:null});
      setNotes(prev=>prev?.filter(n=>n.key!==key)); setDeleting('');
    } catch(e){toast.error(mailError(e));}
  }
  return <section className="divide-y rounded-lg border bg-card">
    <h2 className="p-4 font-medium">本机草稿 · {account.identity.address}</h2>
    {!notes?.length && <p className="p-5 text-muted-foreground">{notes?'当前账号还没有草稿':'正在加载…'}</p>}
    {notes?.map(note=><div className="flex items-center gap-3 p-3" key={note.key}>
      <button className="min-w-0 flex-1 truncate text-left hover:text-accent" onClick={()=>edit(note.key)}>
        {note.subject || '（无主题）'}
        <span className="ml-3 text-xs text-muted-foreground">{formatDate(note.updated)}</span>
      </button>
      {deleting===note.key && <Button size="sm" onClick={()=>setDeleting('')}>取消</Button>}
      <Button size="sm" variant={deleting===note.key?'destructive':'ghost'} onClick={()=>remove(note.key)}>
        {deleting===note.key?'确认删除':'删除'}
      </Button>
    </div>)}
  </section>;
}

export function Library({ kind,accounts,account,write,arrivals }: {
  kind:string;accounts:Account[];account:Account;write:Write;arrivals:number;
}) {
  const [text,setText]=useState('');
  const [scope,setScope]=useState(kind==='sent'?account.id:'');
  const [filter,setFilter]=useState(kind);
  const [page,setPage]=useState(0);
  const [refresh,setRefresh]=useState(0);
  const [checking,setChecking] = useState(false);
  const [result,setResult]=useState<Results>();
  const [error,setError]=useState('');
  const [current,select]=useState('');
  const [busy,setBusy]=useState(false);
  const row=result?.rows.find(r=>rowKey(r)===current);
  const owner=accounts.find(a=>a.id===row?.id);
  const observe=current?0:arrivals;
  const [seen,setSeen]=useState(arrivals);
  useEffect(()=>{if(!current)setSeen(observe);},[current,observe]);
  useEffect(()=>{
    let active=true;
    setError('');
    setBusy(true);
    const timer=setTimeout(()=>{
      invoke<Results>('mail_search',{query:{id:scope||null,kind:filter,text,page}})
        .then(res=>{if(active){setResult(res);if(page>=res.pages)setPage(res.pages-1);}})
        .catch(e=>{if(active)setError(mailError(e));})
        .finally(()=>{if(active)setBusy(false);});
    },140);
    return ()=>{active=false;clearTimeout(timer);};
  },[text,scope,filter,page,refresh,seen]);
  function reset() {select('');setPage(0);}
  async function refreshInboxes() {
    setChecking(true);
    const failed:string[]=[];
    for(const mailbox of accounts.filter(a=>!scope || a.id===scope)) {
      try {
        await invoke('mail_list',{id:mailbox.id,folder:'INBOX',page:0});
        setRefresh(n=>n+1);
      } catch (e) {failed.push(mailbox.identity.address+' '+mailError(e));}
    }
    if(failed.length)toast.error(failed.join(' / '));
    else toast.success('已更新最新一页收件');
    setChecking(false);
  }
  async function save(r:Hit,index:number) {
    try {if(await invoke('mail_download',{id:r.id,item:r.item,index}))toast.success('附件已保存');}
    catch(e){toast.error(mailError(e));}
  }
  return <div className={cn('mail-inbox mail-library',row && 'mail-reading')}>
    <section className="mail-list flex min-w-0 flex-col overflow-hidden">
      <div className="space-y-2 border-b p-3">
        <div className="flex items-center gap-1">
          <select aria-label="搜索账号" className="mail-select flex-1 text-xs" value={scope} onChange={e=>{setScope(e.target.value);reset();}}>
            <option value="">全部账号</option>
            {accounts.map(a=><option key={a.id} value={a.id}>{a.identity.address}</option>)}
          </select>
          {kind==='all' && <select aria-label="搜索范围" className="mail-select text-xs" value={filter} onChange={e=>{setFilter(e.target.value); reset();}}>
            <option value="all">全部邮件</option><option value="unread">未读</option>
            <option value="starred">星标</option><option value="labels">已分类</option>
          </select>}
          {kind==='inbox' && <Button size="sm" loading={checking} onClick={refreshInboxes}>
            {scope?'收取新信':'所有账号收信'}</Button>}
          <Button aria-label="刷新本机列表" size="sm" variant="ghost" onClick={()=>setRefresh(n=>n+1)}><RefreshCw size={14}/></Button>
        </div>
        <Input type="search" aria-label="全文搜索" placeholder={kind==='attachments'?'搜索附件、主题或发件人':'搜索主题、地址、分类或已缓存正文'}
          value={text} onChange={e=>{setText(e.target.value);reset();}} />
        <p className="text-xs leading-5 text-muted-foreground">已索引 {result?.total ?? 0} 封 · 在「同步与规则」下载历史邮件</p>
      </div>
      <div className="min-h-0 flex-1 divide-y overflow-y-auto">
        {error ? <p className="p-4 text-danger">{error}</p> : !result?.rows.length ?
          <p className="p-4 text-muted-foreground">{busy?'正在搜索…':'当前本机索引中没有匹配项'}</p> :
          result.rows.map(r=><div key={rowKey(r)} className={cn('p-3',current===rowKey(r) && 'bg-accent-soft')}>
            <button onClick={()=>select(rowKey(r))} className="block w-full text-left hover:text-accent">
              <div className="flex items-center gap-2 text-xs">
                {r.summary.starred && <Star size={12} className="fill-current text-warning"/>}
                <span className="flex-1 truncate">{r.summary.sender||r.summary.from}</span>
                <time>{formatDate(r.summary.date,true)}</time>
              </div>
              <p className={cn('my-1 truncate',!r.summary.seen && 'font-semibold')}>{r.summary.subject||'（无主题）'}</p>
              <p className="truncate text-xs text-muted-foreground">{r.label && <b className="mr-2 text-accent">{r.label}</b>}
                {accounts.find(a=>a.id===r.id)?.identity.address} · {r.cached?'可离线':'仅邮件头'}</p>
            </button>
            {kind==='attachments' && r.files.map((file,i)=><button key={i}
              className="mt-2 flex w-full items-center gap-1 text-left text-xs text-accent" onClick={()=>save(r,i)}>
              <Paperclip size={13}/><span className="flex-1 truncate">{file.name}</span>{Math.ceil(file.size/1024)} KB <Download size={13}/>
            </button>)}
          </div>)}
      </div>
      <div className="flex items-center justify-between border-t p-2 text-xs text-muted-foreground">
        <Button size="sm" aria-label="上一页" disabled={busy||page===0} onClick={()=>{setPage(page-1);select('');}}><ChevronLeft size={15}/></Button>
        {page+1} / {result?.pages||1} 页
        <Button size="sm" aria-label="下一页" disabled={busy||page+1>=(result?.pages??1)} onClick={()=>{setPage(page+1);select('');}}><ChevronRight size={15}/></Button>
      </div>
    </section>
    {row && owner ? <Reader key={current} account={owner} item={row.item} summary={row.summary} cached={row.cached}
      back={()=>{ select('');setRefresh(n=>n+1); }} write={d=>write(d,owner)}
      update={summary=>setResult(prev=>prev && {...prev, rows:prev.rows.map(r=>rowKey(r)===current?{...r,summary}:r)})} /> :
      <div className="mail-empty flex flex-col items-center justify-center gap-3 text-muted-foreground">
        <MailOpen size={30} className="text-accent"/>选择邮件查看内容
      </div>}
  </div>;
}
