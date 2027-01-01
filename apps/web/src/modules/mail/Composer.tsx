import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Paperclip, Send, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle,
} from '../../components/ui/dialog';
import { addresses, mailError, type Account, type Compose } from './model';

import { encode } from './files';
import type { Upload } from './model';

function bytes(file: Upload) {
  return Math.floor(file.data.length * 3 / 4) - (file.data.endsWith('==') ? 2 : file.data.endsWith('=') ? 1 : 0);
}

export function Composer({ initial, account, close }: {
  initial: Compose; account: Account; close: () => void;
}) {
  const [to, setTo] = useState(initial.to);
  const [cc, setCc] = useState(initial.cc ?? '');
  const [bcc, setBcc] = useState(initial.bcc ?? '');
  const [key] = useState(() => initial.key ?? crypto.randomUUID());
  const [fileBusy, setFileBusy] = useState(false);
  const [saved, setSaved] = useState(initial.key ? '已恢复草稿' : '');
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const [subject, setSubject] = useState(initial.subject);
  const [text, setText] = useState(initial.text);
  const [files, setFiles] = useState<Upload[]>(initial.files ?? []);
  const [stage, setStage] = useState<'edit' | 'confirm' | 'discard' | 'sending'>('edit');
  const [error, setError] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const lock = useRef(false);
  const sending = stage === 'sending';

  function persist(remove = false) {
    const content = remove ? '' : JSON.stringify({key, to, cc, bcc, subject, text, files, inReplyTo:initial.inReplyTo});
    const next = queue.current.catch(() => {}).then(() => invoke('mail_save_note', {
      id:account.id, key, note:remove ? null : {key,subject,content,updated:0},
    }));
    queue.current = next;
    return next;
  }
  useEffect(() => {
    if (sending || !(initial.key || to || cc || bcc || subject || text || files.length)) return;
    setSaved('正在保存…');
    const timer=setTimeout(() => {
      if (!lock.current) persist().then(() => setSaved(account.remembered ? '草稿已保存到本机' : '草稿已暂存至退出'))
        .catch(e => setSaved(mailError(e)));
    }, 700);
    return () => clearTimeout(timer);
  }, [to, cc, bcc, subject, text, files, sending]);

  function cancel() {
    if (lock.current || fileBusy) return;
    if (stage !== 'edit') { setStage('edit'); return; }
    if (initial.key || to || cc || bcc || subject || text || files.length || saved) setStage('discard');
    else close();
  }
  async function finish(remove:boolean) {
    if (lock.current) return;
    lock.current=true;
    try { await persist(remove); close(); }
    catch (e) { setError(mailError(e)); setStage('edit'); lock.current=false; }
  }
  async function addFiles(next:File[]) {
    if (files.length + next.length > 10 ||
        next.reduce((n,f)=>n+f.size,0) + files.reduce((n,f)=>n+bytes(f),0)>10*1024*1024) {
      setError('最多 10 个附件，合计上限 10 MiB'); return;
    }
    setFileBusy(true);
    try {
      const encoded=await Promise.all(next.map(encode));
      setFiles(old=>[...old,...encoded]); setError('');
    } catch(e){ setError(mailError(e)); }
    finally {setFileBusy(false);}
  }
  async function send() {
    if (stage !== 'confirm' || lock.current) return;
    lock.current = true;
    setStage('sending');
    try {
      await persist();
      const draft = { to: addresses(to), cc: addresses(cc), bcc:addresses(bcc), subject, text, inReplyTo: initial.inReplyTo ?? null };
      const stored = await invoke<boolean>('mail_send', { id: account.id, draft, files });
      toast.success(stored ? '发件服务器已接受邮件，已保留本机副本' : '服务器已接受，保存本机副本失败，请勿重发');
      await persist(true).catch(() => toast.warning('邮件已提交，旧草稿未清理，请勿重复发送'));
      close();
    } catch (e) {
      setError(mailError(e));
      setStage('edit');
      lock.current = false;
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) cancel(); }}>
      <DialogContent size="xl" showClose={!sending} onPointerDownOutside={e => e.preventDefault()}>
        <DialogHeader>
          <div className="min-w-0">
            <DialogTitle>{stage === 'discard' ? '保留这封草稿？' : stage === 'edit' ? '写邮件' : '确认发送'}</DialogTitle>
            <DialogDescription className="mt-1 truncate">发件人　{account.identity.address}</DialogDescription>
          </div>
        </DialogHeader>
        <DialogBody className="space-y-3">
          {stage === 'discard' ? <p>保存草稿会同时保留收件人、正文和附件。</p> : stage !== 'edit' ? <>
            <p className="break-all">收件人　{addresses(to).join('、')}</p>
            {!!cc && <p className="break-all">抄送　{addresses(cc).join('、')}</p>}
            {!!bcc && <p className="break-all">密送　{addresses(bcc).join('、')}</p>}
            <h3 className="font-semibold break-words">{subject || '（无主题）'}</h3>
            <div className="max-h-56 overflow-auto border-y py-3 whitespace-pre-wrap break-words">{text}</div>
            {files.map((f, i) => <div className="break-all" key={i}>附件　{f.name}</div>)}
          </> : <>
            <label className="mail-compose-row">收件人
              <Input value={to} onChange={e => setTo(e.target.value)} placeholder="多个地址用逗号分隔" />
            </label>
            <label className="mail-compose-row">抄送
              <Input value={cc} onChange={e => setCc(e.target.value)} placeholder="可选" />
            </label>
            <label className="mail-compose-row">密送
              <Input value={bcc} onChange={e => setBcc(e.target.value)} placeholder="其他收件人不可见" />
            </label>
            <label className="mail-compose-row">主题
              <Input value={subject} onChange={e => setSubject(e.target.value)} placeholder="邮件主题" />
            </label>
            <textarea aria-label="正文" className="min-h-40 w-full resize-y rounded-md border bg-card p-3 text-sm leading-6 focus-visible:outline-ring"
              rows={10} value={text} placeholder="撰写正文…" onChange={e => setText(e.target.value)} />
            <input type="file" multiple hidden ref={picker} onChange={e => {
              const selected=Array.from(e.target.files ?? []);
              e.target.value='';
              void addFiles(selected);
            }} />
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" loading={fileBusy} onClick={() => picker.current?.click()}><Paperclip size={14} />添加附件</Button>
              <span className="text-xs text-muted-foreground">合计最多 10 MiB</span>
              {files.map((f, i) => <Button key={i} className="max-w-full" size="sm" variant="soft"
                aria-label={'移除附件 ' + f.name} onClick={() => setFiles(files.filter((_, j) => i !== j))}>
                <span className="truncate">{f.name}</span><X size={14} />
              </Button>)}
            </div>
            {error && <p role="alert" className="text-danger">{error}</p>}
          </>}
        </DialogBody>
        <DialogFooter>
          {stage === 'edit' && <span className="mr-auto self-center text-xs text-muted-foreground" role="status">{saved}</span>}
          <Button disabled={sending || fileBusy} onClick={cancel}>{stage === 'edit' ? '取消' : '继续编辑'}</Button>
          {stage === 'discard' ? <><Button variant="destructive" onClick={()=>finish(true)}>删除草稿</Button>
            <Button variant="primary" onClick={()=>finish(false)}>保存草稿</Button></>
            : stage === 'edit' ? <Button variant="primary" disabled={fileBusy || !addresses(to).length}
              onClick={() => { setError(''); setStage('confirm'); }}>核对收件人</Button>
            : <Button variant="primary" loading={sending} onClick={send}>
              {!sending && <Send size={15} />}{sending ? '正在发送…' : '确认发送'}
            </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
