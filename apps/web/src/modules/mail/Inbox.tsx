import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowLeft, ChevronLeft, ChevronRight, Download, Folder, Forward, Inbox as InboxIcon,
  Mail, MailOpen, RefreshCw, Reply, Search, Star,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { cn } from '../../lib/utils';
import { formatDate, mailError, reply, replyAll, type Account, type Check, type Compose,
  type Letter, type Locator, type Page, type Summary, type Upload } from './model';

type Write = (draft: Compose) => void;

export function Reader({ account, item, summary, back, update, write, cached, folders, moved }: {
  cached?: boolean; folders?: Page['folders']; moved?: () => void;
  account: Account; item: Locator; summary: Summary; back: () => void;
  update: (next: Summary) => void; write: Write;
}) {
  const [plain, setPlain] = useState(false);
  const [destination, setDestination] = useState('');
  const local = item.folder === '\0local-sent';
  const trash = folders?.find(f => f.trash && f.key !== item.folder);
  const [letter, setLetter] = useState<Letter>();
  const [error, setError] = useState('');
  const [working, setWorking] = useState('');
  const [version, reload] = useState(0);
  const id = account.id;
  useEffect(() => {
    let ignore = false;
    const timer = setTimeout(() => {
      setError('');
      invoke<Letter>(cached ? 'mail_local_read' : 'mail_read', { id, item }).then(x => { if (!ignore) setLetter(x); })
        .catch(e => { if (!ignore) setError(mailError(e)); });
    }, 100);
    return () => { ignore = true; clearTimeout(timer); };
  }, [cached, id, item.uid, item.folder, item.validity, version]);

  async function mark(flag: 'seen' | 'starred') {
    const value = !summary[flag];
    setWorking(flag);
    try {
      await invoke('mail_mark', { id, item, mark: flag, value });
      update({ ...summary, [flag]: value });
    } catch (e) { toast.error(mailError(e)); }
    finally { setWorking(''); }
  }
  async function move() {
    setWorking('move');
    try {
      await invoke('mail_relocate',{id,item,destination});
      toast.success('已移动邮件');
      moved?.();
    } catch (e) {toast.error(mailError(e));}
    finally {setWorking('');}
  }
  async function forward(letter: Letter) {
    setWorking('forward');
    try {
      const files=await invoke<Upload[]>('mail_forward_files',{id,item,indices:letter.attachments.map((_,i)=>i)});
      write({...reply(letter,true), files});
    } catch(e){toast.error(mailError(e));}
    finally {setWorking('');}
  }
  async function download(index: number) {
    setWorking(String(index));
    try {
      if (await invoke<boolean>('mail_download', { id, item, index })) toast.success('附件已保存');
    } catch (e) { toast.error(mailError(e)); }
    finally { setWorking(''); }
  }

  return (
    <article className="mail-reader min-h-0 min-w-0 overflow-y-auto" aria-label="阅读邮件">
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-1 border-b bg-card p-2">
        <Button size="sm" variant="ghost" onClick={back} aria-label="返回列表"><ArrowLeft size={15} /></Button>
        <Button size="sm" variant="ghost" disabled={!letter?.replyTo} onClick={() => letter && write(reply(letter))}>
          <Reply size={15} />回复</Button>
        {!!letter && !local && <Button size="sm" variant="ghost" disabled={!letter.replyTo}
          onClick={() => write(replyAll(letter,account.identity.address))}>全部回复</Button>}
        <Button size="sm" variant="ghost" disabled={!letter} title="仅转发正文，附件需另行添加"
          onClick={() => letter && write(reply(letter, true))}><Forward size={15} />转发正文</Button>
        {!local && <><Button size="sm" variant="ghost" className="ml-auto" disabled={!!working} onClick={() => mark('seen')}>
          {summary.seen ? <Mail size={15} /> : <MailOpen size={15} />}{summary.seen ? '标为未读' : '标为已读'}
        </Button>
        <Button size="sm" variant="ghost" disabled={!!working} aria-label={summary.starred ? '取消星标' : '添加星标'}
          aria-pressed={summary.starred} onClick={() => mark('starred')}>
          <Star size={16} className={summary.starred ? 'fill-current text-warning' : ''} />
        </Button></>}
      </div>
      {folders && <div className="flex flex-wrap gap-2 border-b px-3 py-2">
        <select className="mail-select max-w-56 flex-1 text-xs" aria-label="移动到文件夹"
          value={destination} disabled={!!working} onChange={e=>setDestination(e.target.value)}>
          <option value="">移动到…</option>
          {folders.filter(f=>f.key!==item.folder).map(f=><option key={f.key} value={f.key}>{f.name}</option>)}
        </select>
        {destination ? <>
          <Button size="sm" variant="primary" disabled={!!working} onClick={move}>
            {destination===trash?.key ? '确认移入已删除' : '确认移动'}</Button>
          <Button size="sm" disabled={!!working} onClick={()=>setDestination('')}>取消</Button>
        </> : trash && <Button size="sm" variant="ghost" onClick={()=>setDestination(trash.key)}>移入已删除</Button>}
      </div>}
      {error ? <div role="alert" className="space-y-3 p-5">
        <p className="text-danger">{error}</p>
        <Button onClick={() => reload(n => n + 1)}>重新读取</Button>
      </div> : !letter ? <p className="p-5 text-muted-foreground" role="status">正在读取正文…</p> :
        <div className="space-y-4 p-5 [overflow-wrap:anywhere]">
          <h2 className="text-lg font-semibold">{letter.subject || '（无主题）'}</h2>
          <div className="space-y-1 border-b pb-4 text-xs text-muted-foreground">
            <div className="font-medium text-foreground">
              {letter.sender} <bdi>{letter.from}</bdi>
            </div>
            <div>收件人　<bdi>{letter.to || '未显示'}</bdi></div>
            {!!letter.cc?.length && <div>抄送　{letter.cc.join('、')}</div>}
            <div>所属账号　{account.identity.address}</div>
            {letter.replyTo && letter.replyTo !== letter.from &&
              <p className="text-warning">回复将发往　<bdi>{letter.replyTo}</bdi></p>}
            <div>{formatDate(letter.date)}</div>
          </div>
          {letter.attachments.length > 0 && <div className="space-y-1">
            <h3 className="text-xs font-medium">附件（{letter.attachments.length}）</h3>
            <Button size="sm" variant="soft" disabled={!!working} onClick={()=>forward(letter)}>带附件转发</Button>
            {letter.attachments.map((f, i) => <Button className="max-w-full" key={i} size="sm"
              loading={working === String(i)} disabled={!!working} title={f.name}
              onClick={() => download(i)}><Download size={13} />
              <span className="truncate">{f.name}</span><span>{Math.ceil(f.size / 1024)} KB</span>
            </Button>)}
          </div>}
          {letter.warning && <p role="status" className="text-warning">{letter.warning}</p>}
          {letter.html && <Button size="sm" onClick={()=>setPlain(p=>!p)}>{plain?'查看原有排版':'纯文本'}</Button>}
          {letter.html && !plain ? <iframe title="邮件正文" sandbox="" referrerPolicy="no-referrer"
            className="h-[min(55vh,700px)] w-full rounded-md bg-white"
            srcDoc={`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><style>body{font:15px/1.75 system-ui;color:#15181d;overflow-wrap:anywhere}table{border-collapse:collapse}td,th{padding:5px;border:1px solid #ddd}pre{white-space:pre-wrap}blockquote{margin-left:1em;padding-left:1em;border-left:2px solid #ddd}</style>` + letter.html} />
            : <div className="text-[15px] leading-7 whitespace-pre-wrap select-text">{letter.text || '邮件没有可显示的正文。'}</div>}
          {letter.truncated && <p className="text-warning">当前只显示正文前 1 MiB。</p>}
        </div>}
    </article>
  );
}

export function Inbox({ account, check, write, arrivals }: { arrivals:number; account: Account; check?: Check; write: Write }) {
  const lastArrivals = useRef(arrivals);
  const [location, setLocation] = useState({ folder: 'INBOX', page: 0 });
  const [data, setData] = useState<Page>();
  const [current, setCurrent] = useState<number>();
  const [loading, setLoading] = useState(!check?.imap);
  const [error, setError] = useState(check?.imap ?? '');
  const [query, setQuery] = useState('');
  const [unread, setUnread] = useState(false);
  const [skip, setSkip] = useState(!!check?.imap);
  const [version, bump] = useState(0);
  const folderGeneration = useRef(0);
  const selected = data?.messages.find(m => m.uid === current);
  const folders = data?.folders ?? [{ key: 'INBOX', name: '收件箱', trash: false }];
  const rows = data?.messages.filter(m => (!unread || !m.seen) &&
    [m.subject, m.sender, m.from, m.to].some(x => x.toLowerCase().includes(query.trim().toLowerCase()))) ?? [];
  const id = account.id;
  useEffect(() => {
    if (skip) return;
    let ignore = false;
    const timer = setTimeout(() => {
      invoke<Page>('mail_list', { id, ...location }).then(page => {
        if (!ignore) setData(page);
      }).catch(e => { if (!ignore) setError(mailError(e)); })
        .finally(() => { if (!ignore) setLoading(false); });
    }, 0);
    return () => { ignore = true; clearTimeout(timer); };
  }, [id, location, version, skip]);

  useEffect(()=>{
    if (current!==undefined || loading || lastArrivals.current===arrivals) return;
    lastArrivals.current=arrivals;
    if(location.folder==='INBOX' && !location.page && !error) go('INBOX');
  },[arrivals,current,loading,location,error]);

  function go(folder: string, page = 0) {
    folderGeneration.current++;
    setCurrent(undefined);
    setError('');
    setSkip(false);
    setLoading(true);
    setQuery('');
    setLocation({ folder, page });
    bump(n => n + 1);
  }

  return (
    <section className={cn('mail-inbox', selected && 'mail-reading')}>
      <nav className="mail-folders overflow-y-auto bg-muted/40 p-2" aria-label="邮箱文件夹">
        <h2 className="px-2 pt-2 pb-3 text-xs font-medium text-muted-foreground">文件夹</h2>
        {folders.map(f => <button key={f.key} type="button" disabled={loading} title={f.name}
          onClick={() => go(f.key)} aria-current={location.folder === f.key ? 'page' : undefined}
          className={cn('mb-1 flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-muted',
            location.folder === f.key && 'bg-accent-soft font-medium text-accent')}>
          {f.key === 'INBOX' ? <InboxIcon size={16} /> : <Folder size={16} />}
          <span className="min-w-0 flex-1 truncate">{f.name}</span>
        </button>)}
      </nav>
      <div className="mail-list flex min-h-0 min-w-0 flex-col">
        <div className="space-y-2 border-b p-3">
          <div className="flex items-center gap-1">
            <select className="mail-select mail-folder-picker flex-1" value={location.folder}
              disabled={loading} aria-label="选择文件夹" onChange={e => go(e.target.value)}>
              {folders.map(f => <option key={f.key} value={f.key}>{f.name}</option>)}
            </select>
            <h2 className="mail-folder-name truncate font-semibold">{folders.find(f => f.key === location.folder)?.name}</h2>
            {!error && !loading && data && <span className="text-xs text-muted-foreground">{data.total}</span>}
            <Button className="ml-auto" variant={unread ? 'soft' : 'ghost'} size="sm"
              aria-pressed={unread} title="只看本页未读" onClick={() => setUnread(!unread)}>未读</Button>
            <Button variant="ghost" size="sm" disabled={loading} aria-label="刷新邮件"
              onClick={() => go(location.folder, data?.page)}>
              <RefreshCw size={15} className={loading ? 'motion-safe:animate-spin' : ''} /></Button>
          </div>
          <div className="relative">
            <Search size={14} className="absolute top-2.5 left-2.5 text-muted-foreground" />
            <Input type="search" className="h-8 pl-8 text-xs" placeholder="搜索本页发件人、收件人或主题"
              aria-label="搜索本页邮件" value={query} onChange={e => setQuery(e.target.value)} />
          </div>
        </div>
        <div key={location.folder + version} className="min-h-0 flex-1 divide-y overflow-y-auto">
          {loading ? <p className="p-4 text-sm text-muted-foreground" role="status">正在同步邮件头…</p> :
            error ? <div className="space-y-3 p-4"><p role="alert" className="text-danger">{error}</p>
              <Button size="sm" onClick={() => go(location.folder)}>重试</Button></div> :
            !rows.length ? <p className="p-4 text-sm text-muted-foreground">{data?.total ? '本页没有符合条件的邮件' : '这个文件夹还没有邮件'}</p> :
            rows.map(m => <button key={m.uid} type="button" onClick={() => setCurrent(m.uid)}
              aria-pressed={current === m.uid}
              className={cn('block w-full space-y-1 px-4 py-3 text-left hover:bg-muted focus-visible:outline-offset-[-2px]',
                current === m.uid && 'bg-accent-soft shadow-[inset_3px_0_var(--accent)]')}>
              <div className="flex items-center gap-1.5">
                {!m.seen && <span className="size-2 shrink-0 rounded-full bg-accent" aria-label="未读" />}
                <span className={cn('flex-1 truncate text-[13px]', !m.seen && 'font-semibold')}>
                  {m.sender || m.from || '未知发件人'}
                </span>
                {m.starred && <Star size={13} className="fill-current text-warning" />}
                <time className="text-xs text-muted-foreground">{formatDate(m.date, true)}</time>
              </div>
              <div className={cn('truncate text-sm', m.seen && 'text-muted-foreground')}>{m.subject || '（无主题）'}</div>
            </button>)}
        </div>
        {data && !error && <div className="flex items-center justify-between border-t p-2 text-xs text-muted-foreground">
          <Button size="sm" variant="ghost" aria-label="上一页" disabled={loading || !data.page}
            onClick={() => go(location.folder, data.page - 1)}><ChevronLeft size={16} /></Button>
          {data.page + 1} / {data.pages} 页
          <Button size="sm" variant="ghost" aria-label="下一页" disabled={loading || data.page + 1 === data.pages}
            onClick={() => go(location.folder, data.page + 1)}><ChevronRight size={16} /></Button>
        </div>}
      </div>
      {selected && data ? <Reader key={selected.uid} account={account} summary={selected} write={write}
        folders={folders} moved={()=>go(location.folder, data.page)}
        item={{ uid: selected.uid, validity: data.validity, folder: location.folder }} back={() => setCurrent(undefined)}
        update={next => setData(prev => version === folderGeneration.current && prev && prev.validity === data.validity ? { ...prev,
          messages: prev.messages.map(m => m.uid === next.uid ? next : m) } : prev)} />
        : <div className="mail-empty flex flex-col items-center justify-center gap-3 text-muted-foreground">
          <MailOpen size={36} strokeWidth={1.3} className="text-accent" />
          <p>选择一封邮件阅读</p>
          <p className="text-xs">已阻止远程图片和脚本</p>
        </div>}
    </section>
  );
}
