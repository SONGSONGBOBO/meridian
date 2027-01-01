import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Cable, KeyRound, MailPlus, PenLine, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle,
} from '../../components/ui/dialog';
import { AccountForm } from './AccountForm';
import { Composer } from './Composer';
import { Inbox } from './Inbox';
import { expiryReminder, mailError, type Account, type Check, type Compose, type Home } from './model';
import { DraftList, Library } from './Library';
import { Sync, useSync } from './Sync';
import { pickedFile, forgetFile } from './files';
import './mail.css';

const views = [
  ['remote','邮箱文件夹'],['inbox','统一收件箱'],['all','全文搜索'],['attachments','附件中心'],
  ['drafts','草稿箱'],['sent','本机已发'],['sync','同步与规则'],
];

export default function MailPage() {
  const [home, setHome] = useState<Home>();
  const [error, setError] = useState('');
  const [active, setActive] = useState('');
  const [dialog, setDialog] = useState<'add' | 'renew' | 'remove'>();
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [draft,setDraft] = useState<{initial:Compose;owner:Account}>();
  const [picked,setPicked] = useState(pickedFile);
  const [view,setView]=useState('remote');
  const [generation,redraw]=useState(0);
  const account=home?.accounts.find(a=>a.id===active) ?? home?.accounts[0];
  const sync=useSync(account?.id);
  function write(initial:Compose,owner=account) {if(owner)setDraft({initial,owner});}
  function dropPicked(){forgetFile();setPicked(undefined);}
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let ignore = false;
    invoke<Home>('mail_home').then(result => { if (!ignore) setHome(result); })
      .catch(e => { if (!ignore) setError(mailError(e)); });
    return () => { ignore = true; };
  }, [version]);
  if (!home) return error
    ? <div role="alert" className="space-y-4"><p>{error}</p>
        <Button onClick={() => { setError(''); setVersion(n => n + 1); }}>重新加载</Button></div>
    : <p role="status">正在加载本机账号…</p>;


  const provider = home.providers.find(p => p.id === account?.identity.provider);
  const report = account && checks[account.id];
  const warning = account ? expiryReminder(account.expires) : '';
  const close = () => setDialog(undefined);
  async function recheck() {
    if (!account) return;
    setTesting(true);
    try {
      const result = await invoke<Check>('mail_recheck', { id: account.id });
      setChecks(prev => ({ ...prev, [account.id]: result }));
      if (!result.imap && !result.smtp) toast.success('收件和发件认证均已通过');
      setVersion(n => n + 1);
    } catch (e) { toast.error(mailError(e)); }
    finally { setTesting(false); }
  }
  function accepted(a: Account, check: Check) {
    setHome(prev => prev && { ...prev, accounts: [...prev.accounts.filter(item => item.id !== a.id), a] });
    setChecks(prev => ({ ...prev, [a.id]: { ...check, ticket: null } }));
    setActive(a.id);
    setView('remote');
    sync.refresh();
    setVersion(n => n + 1);
    close();
    toast.success(dialog === 'renew' ? '邮箱凭据已更新' : '已添加邮箱');
  }
  async function remove() {
    if (!account) return;
    setBusy(true);
    try {
      await invoke('mail_remove', { id: account.id });
      setHome(prev => prev && { ...prev, accounts: prev.accounts.filter(a => a.id !== account.id) });
      setActive('');
      close();
      toast.success('已从本机移除邮箱');
    } catch (e) { toast.error(mailError(e)); }
    finally { setBusy(false); }
  }

  if (!account) return (
    <section className="mail-root mx-auto max-w-4xl pt-2 lg:pt-[6vh]">
      <div className="mb-6 flex items-center gap-3">
        <MailPlus size={30} strokeWidth={1.6} className="text-accent" />
        <div>
          <h1 className="text-xl font-semibold">添加邮箱</h1>
          {picked && <p className="text-accent">添加账号后可发送附件　{picked.name}</p>}
          <p className="mt-1 text-[13px] text-muted-foreground">在本机收发个人和企业邮件，已配对设备无法访问。</p>
        </div>
      </div>
      <div className="rounded-xl border bg-card p-5 shadow-xs sm:p-7">
        <AccountForm home={home} accepted={accepted} />
      </div>
    </section>
  );

  return (
    <div className="mail-root">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="mr-auto min-w-0">
          <select className="mail-select max-w-80 font-medium" disabled={testing} value={account.id} aria-label="选择邮箱账号"
            onChange={e => setActive(e.target.value)}>
            {home.accounts.map(a => <option key={a.id} value={a.id}>{a.identity.address}</option>)}
          </select>
          <div className="mt-1.5 text-xs text-muted-foreground">
            {provider?.label} · {account.remembered ? '本机已记住' : '仅本次登录'}
            {account.expires && ' · 授权到期日 ' + account.expires}
          </div>
        </div>
        <Button size="sm" variant="ghost" loading={testing} onClick={recheck} title="用现有凭据检测，不发送测试邮件">
          {!testing && <Cable size={15} />}检测收发
        </Button>
        <Button size="sm" variant="ghost" disabled={testing} onClick={() => setDialog('renew')}><KeyRound size={15} />更新凭据</Button>
        <Button size="sm" variant="ghost" disabled={testing} aria-label="移除账号" title="移除账号" onClick={() => setDialog('remove')}><Trash2 size={15} /></Button>
        <Button disabled={testing} onClick={() => setDialog('add')}><Plus size={15} />添加账号</Button>
        <Button variant="primary" onClick={() => write({ to: '', subject: '', text: '' })}><PenLine size={15} />写邮件</Button>
      </div>
      {warning && <p role="status" className="mb-3 text-sm text-warning">{warning}</p>}
      {report?.smtp && <p role="status" className="mb-3 text-sm text-warning">上次验证提示　{report.smtp}</p>}
      {picked && <div className="mb-3 flex items-center gap-2 rounded-md bg-accent-soft px-3 py-2">
        <span className="mr-auto truncate">来自文件管理　{picked.name}</span>
        <Button size="sm" onClick={()=>{write({to:'',text:'',subject:picked.name,files:[picked]});dropPicked();}}>用当前账号写信</Button>
        <Button size="sm" variant="ghost" onClick={dropPicked}>取消</Button>
      </div>}
      <nav className="flex items-center gap-1 overflow-x-auto pb-3" aria-label="邮件视图">
        {views.map(([key,title])=><Button key={key} size="sm" variant={view===key?'soft':'ghost'} aria-pressed={view===key}
          onClick={()=>{setView(key);if(key===view)redraw(n=>n+1);}}>
          {title}{key==='sync' && sync.status?.running?' · 同步中':''}
        </Button>)}
      </nav>
      {view==='remote' ? <Inbox key={account.id+':'+version+':'+generation} account={account} check={report}
        arrivals={sync.status?.arrivals??0} write={write}/> :
        view==='sync' ? <Sync key={account.id} account={account} {...sync}/> :
        view==='drafts' ? <DraftList key={account.id+generation} account={account} write={write}/> :
        <Library key={view+account.id+generation} accounts={home.accounts} account={account} kind={view}
          write={write} arrivals={sync.status?.arrivals??0}/>}

      {(dialog === 'add' || dialog === 'renew') && <Dialog open onOpenChange={open => { if (!open) close(); }}>
        <DialogContent size="xl" onPointerDownOutside={e => e.preventDefault()}>
          <DialogHeader>
            <div>
              <DialogTitle>{dialog === 'renew' ? '更新凭据' : '添加邮箱'}</DialogTitle>
              <DialogDescription className="mt-1">仅本机可用，验证通过后再确认保存。</DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody>
            <AccountForm home={home} existing={dialog === 'renew' ? account : undefined}
              accepted={accepted} close={close} />
          </DialogBody>
        </DialogContent>
      </Dialog>}
      {dialog === 'remove' && <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
        <DialogContent size="sm" showClose={!busy}>
          <DialogHeader><DialogTitle>从本机移除账号？</DialogTitle></DialogHeader>
          <DialogBody><DialogDescription className="break-words">
            将移除 {account.identity.address} 和本机保存的凭据、草稿、已发副本及缓存，服务器上的邮件仍保留。若需撤销授权码，请前往邮箱官网。
          </DialogDescription></DialogBody>
          <DialogFooter>
            <Button onClick={close} disabled={busy}>取消</Button>
            <Button variant="destructive" loading={busy} onClick={remove}>移除账号</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      {draft && <Composer account={draft.owner} initial={draft.initial} close={() => {setDraft(undefined); if(view!=='remote')redraw(n=>n+1);}} />}
    </div>
  );
}
