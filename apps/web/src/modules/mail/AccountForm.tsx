import { useEffect, useRef, useState, type FormEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowDownLeft, ArrowUpRight, CheckCircle2, CircleAlert, ExternalLink,
  KeyRound, LockKeyhole, ShieldCheck,
} from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { mailError, providerFor, type Account, type Auth, type Check, type Home, type Custom } from './model';

function Connection({ host, incoming, status, custom }: {
  host: string; custom?: Custom; incoming?: boolean; status?: string | null;
}) {
  const Icon = incoming ? ArrowDownLeft : ArrowUpRight;
  return (
    <div className="py-3">
      <div className="flex items-center gap-2 text-xs">
        <Icon size={15} aria-hidden="true" />
        <span className="font-medium">{incoming ? '收件 IMAP' : '发件 SMTP'}</span>
        <span className="ml-auto">
          {status === undefined ? '待验证' : status
            ? <span className="flex items-center gap-1 text-danger"><CircleAlert size={14} />未通过</span>
            : <span className="flex items-center gap-1 text-success"><CheckCircle2 size={14} />已通过</span>}
        </span>
      </div>
      <div className="mt-1 pl-[23px] font-mono text-xs break-all text-muted-foreground">
        {host || '待填写'}:{incoming ? custom?.imapPort ?? 993 : custom?.smtpPort ?? 465}
        {(incoming ? custom?.imapStarttls : custom?.smtpStarttls) && ' STARTTLS'}
      </div>
      {status && <p className="mt-2 text-xs leading-relaxed text-danger">{status}</p>}
    </div>
  );
}

const discard = (ticket: string) => void invoke('mail_discard', { ticket }).catch(() => {});

export function AccountForm({ home, existing, close, accepted }: {
  home: Home; existing?: Account; close?: () => void;
  accepted: (account: Account, check: Check) => void;
}) {
  const [address, setAddress] = useState(existing?.identity.address ?? '');
  const [service, setService] = useState(existing?.identity.provider ?? '');
  const [method, setMethod] = useState<Auth | undefined>(existing?.identity.auth);
  const [advanced, setAdvanced] = useState<Custom>(existing?.identity.custom ?? {
    imapPort: 993, smtpPort: 465, imapStarttls: false, smtpStarttls: false, username: '',
  });
  const [imap, setImap] = useState(existing?.identity.imap ?? '');
  const [smtp, setSmtp] = useState(existing?.identity.smtp ?? '');
  const [remember, setRemember] = useState(home.canRemember && !!existing?.remembered);
  const [expires, setExpires] = useState('');
  const [report, setReport] = useState<Check>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'checking' | 'saving'>();
  const [protectedCopy, setProtectedCopy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<string | null>(null);
  const alive = useRef(false);
  const provider = home.providers.find(p => p.id === service);
  const modes = provider?.modes ?? [];
  const auth = method && modes.includes(method) ? method : modes[0];
  const credential = auth === 'password' ? '邮箱登录密码' : provider?.credential ?? '客户端凭据';
  const custom = service === 'custom';
  const settings = custom && (!existing || existing.identity.custom) ? advanced : undefined;
  const locked = !!existing || !!busy || !!report?.ticket;
  const incoming = custom ? imap.trim() : provider?.imap;
  const outgoing = custom ? smtp.trim() : provider?.smtp;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (pending.current) discard(pending.current);
    };
  }, []);

  useEffect(() => {
    if (!provider) {
      setProtectedCopy(false);
      return;
    }
    let disposed = false;
    const protect = () => invoke('mail_privacy', { active: true })
      .then(() => { if (!disposed) setProtectedCopy(true); })
      .catch(() => { if (!disposed) setProtectedCopy(false); });
    void protect();
    const timer = setInterval(protect, 45_000);
    return () => {
      disposed = true;
      clearInterval(timer);
      void invoke('mail_privacy', { active: false }).catch(() => {});
    };
  }, [provider]);

  function reset() {
    if (pending.current) discard(pending.current);
    pending.current = null;
    setReport(undefined);
    setError('');
    if (input.current) input.current.value = '';
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!provider || !incoming || !outgoing || busy) return;
    setError('');
    if (report?.ticket) {
      setBusy('saving');
      try {
        const account = await invoke<Account>('mail_accept', {
          ticket: report.ticket, remember, replace: existing?.id ?? null, expires: expires || null,
        });
        pending.current = null;
        if (alive.current) accepted(account, report);
      } catch (e) {
        reset();
        setError(mailError(e));
      } finally { setBusy(undefined); }
      return;
    }
    if (!input.current?.value || !protectedCopy) return;
    if (!existing && home.accounts.some(a => a.identity.address.toLowerCase() === address.trim().toLowerCase())) {
      setError('这个邮箱已添加，请在账号菜单中更新凭据。');
      return;
    }
    setBusy('checking');
    const secret = input.current.value;
    input.current.value = '';
    setReport(undefined);
    try {
      const result = await invoke<Check>('mail_check', {
        identity: { auth, custom: settings, address: address.trim(), provider: service, imap: incoming, smtp: outgoing },
        secret,
      });
      if (!alive.current) {
        if (result.ticket) discard(result.ticket);
        return;
      }
      pending.current = result.ticket;
      setReport(result);
    } catch (e) { setError(mailError(e)); }
    finally { setBusy(undefined); }
  }

  return (
    <form autoComplete="off" onSubmit={submit} className="mail-setup">
      <div className="space-y-4">
        <label className="mail-label">邮箱地址
          <Input type="email" disabled={locked} required autoComplete="off" spellCheck={false}
            placeholder="name@example.com" value={address}
            onChange={e => {
              reset(); setMethod(undefined);
              setAddress(e.target.value);
              setService(providerFor(e.target.value, home.providers)?.id ?? '');
              setExpires('');
            }} />
        </label>
        <label className="mail-label">邮箱服务商
          <select className="mail-select" disabled={locked} value={service} required
            onChange={e => { reset(); setMethod(undefined); setService(e.target.value); setExpires(''); }}>
            <option value="">选择服务商，企业域名需手动确认</option>
            {home.providers.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
        {custom && <div className="grid grid-cols-2 gap-3">
          <label className="mail-label">收件服务器
            <Input disabled={locked} required value={imap} placeholder="imap.example.com"
              onChange={e => { reset(); setImap(e.target.value); }} />
          </label>
          <label className="mail-label">发件服务器
            <Input disabled={locked} required value={smtp} placeholder="smtp.example.com"
              onChange={e => { reset(); setSmtp(e.target.value); }} />
          </label>
        </div>}
        {settings && <div className="space-y-2">
          {(['imap', 'smtp'] as const).map(kind => {
            const port = (kind + 'Port') as 'imapPort' | 'smtpPort';
            const mode = (kind + 'Starttls') as 'imapStarttls' | 'smtpStarttls';
            return <div key={kind} className="grid grid-cols-[1fr_96px] gap-2">
              <label className="mail-label">{kind.toUpperCase()} 加密
                <select className="mail-select" disabled={locked} value={advanced[mode] ? 'starttls' : 'tls'}
                  onChange={e => {
                    reset();
                    const start = e.target.value === 'starttls';
                    setAdvanced({ ...advanced, [mode]: start, [port]: kind === 'imap' ? start ? 143 : 993 : start ? 587 : 465 });
                  }}>
                  <option value="tls">SSL / TLS</option><option value="starttls">强制 STARTTLS</option>
                </select>
              </label>
              <label className="mail-label">端口<Input type="number" required min={1} max={65535} disabled={locked}
                value={advanced[port] || ''} onChange={e => { reset(); setAdvanced({ ...advanced, [port]: Number(e.target.value) }); }} /></label>
            </div>;
          })}
          <label className="mail-label">登录名（可选）<Input disabled={locked} value={advanced.username} placeholder="默认使用邮箱地址"
            onChange={e => { reset(); setAdvanced({ ...advanced, username: e.target.value }); }} /></label>
        </div>}
        {modes.length > 1 && <fieldset disabled={!!busy || !!report?.ticket}>
          <legend className="mb-2 text-[13px] font-medium">登录方式</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-2 text-[13px]">
            {modes.map(mode => <label key={mode} className="flex items-center gap-1.5">
              <input type="radio" name="mail-mode" checked={mode === auth}
                onChange={() => { reset(); setMethod(mode); }} />
              {mode === 'password' ? '邮箱登录密码' : provider?.credential}
            </label>)}
          </div>
        </fieldset>}
        {!report?.ticket && <label className="mail-label">{credential}
          <Input disabled={!provider || !!busy || !protectedCopy} ref={input} type="password"
            required spellCheck={false} autoComplete="new-password" maxLength={1024}
            placeholder={provider ? '请输入' + credential : '请先选择邮箱服务商'} />
        </label>}
        {!!provider?.validityDays && <label className="mail-label">授权到期日（可选）
          <Input type="date" value={expires} disabled={!!busy} onChange={e => setExpires(e.target.value)} />
        </label>}
        {home.canRemember && <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={remember} disabled={!!busy} onChange={e => setRemember(e.target.checked)} />
          记住账号，保留本机邮件缓存和草稿
        </label>}
        {remember && <p className="text-xs text-muted-foreground">密码保存在系统凭据库。正文、附件缓存及草稿保存在应用私有目录，未另加密。</p>}
        {!remember && <p className="text-xs text-muted-foreground">
          {existing?.remembered ? '保存后将移除原有系统凭据。' : ''}退出桌面应用后需重新添加。
        </p>}
        {report?.ticket && (report.imap || report.smtp) && <p className="text-xs text-warning" role="status">
          只有{report.imap ? '发件' : '收件'}通过验证。{existing ? '确认后将替换原凭据。' : '可先保存账号，稍后更新凭据。'}
        </p>}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button variant="primary" type="submit" loading={!!busy} disabled={!provider || !protectedCopy}>
            {!busy && <KeyRound size={15} />}
            {busy === 'checking' ? '正在验证收发…' : busy ? '正在保存…'
              : report?.ticket ? existing ? '确认更新凭据' : '确认添加账号' : '验证收件和发件'}
          </Button>
          {report?.ticket && <Button disabled={!!busy} onClick={reset}>重新填写</Button>}
          {close && <Button variant="ghost" disabled={!!busy} onClick={close}>取消</Button>}
        </div>
      </div>
      <aside className="mail-help" aria-live="polite">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <ShieldCheck size={17} className="text-accent" />{provider?.label ?? '连接你的邮箱'}
        </h3>
        <p className="mt-2 text-[13px] leading-6 text-muted-foreground">
          {provider?.hint ?? '填写地址后自动识别 QQ、网易、阿里云、139 和新浪邮箱。公司邮箱请按实际服务商选择。'}
        </p>
        {provider && <p className="mt-2 text-xs leading-5 text-accent">
          {auth === 'password' ? '账号允许普通密码时，直接填写网页邮箱登录密码。若已强制开启专用密码，请切换登录方式。' : '请填写客户端专用凭据，不要填写短信验证码。'}
        </p>}
        {provider?.help && <Button variant="link" size="sm" className="mt-1 px-0 text-accent"
          onClick={() => invoke('mail_help', { provider: provider.id }).catch(e => setError(mailError(e)))}>
          查看授权指引 <ExternalLink size={13} />
        </Button>}
        {provider && <div className="mt-3 divide-y border-y">
          <Connection custom={settings} incoming host={incoming ?? ''} status={report?.imap} />
          <Connection custom={settings} host={outgoing ?? ''} status={report?.smtp} />
        </div>}
        <div className="mt-4 flex items-start gap-2 text-xs leading-5 text-muted-foreground">
          <LockKeyhole size={14} className="mt-0.5 shrink-0" />
          <p>仅本机通过 TLS 连接。验证不会发送邮件。{!provider ? '选择服务商后将暂停 Meridian 剪贴板记录。' : protectedCopy
            ? '填写期间暂停 Meridian 剪贴板记录。' : '尚未开启剪贴板保护，请稍后再试。'}</p>
        </div>
      </aside>
    </form>
  );
}
