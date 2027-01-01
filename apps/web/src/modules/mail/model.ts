export type Auth = 'password' | 'appPassword';
export interface Custom {
  imapPort: number; smtpPort: number; imapStarttls: boolean; smtpStarttls: boolean; username: string;
}
export interface Provider {
  modes: Auth[];
  id: string;
  label: string;
  domains: string[];
  imap: string;
  smtp: string;
  credential: string;
  hint: string;
  help: string | null;
  validityDays: number | null;
}
export interface Identity {
  auth?: Auth;
  custom?: Custom;
  address: string;
  provider: string;
  imap: string;
  smtp: string;
}
export interface Account {
  id: string;
  identity: Identity;
  remembered: boolean;
  expires: string | null;
}
export interface Home {
  providers: Provider[];
  accounts: Account[];
  canRemember: boolean;
}
export interface Check {
  imap: string | null;
  smtp: string | null;
  ticket: string | null;
}
interface Header {
  cc: string[];
  subject: string;
  from: string;
  sender: string;
  to: string;
  replyTo: string;
  date: number | null;
  messageId: string | null;
}
export interface Summary extends Header {
  uid: number;
  size: number | null;
  seen: boolean;
  starred: boolean;
}
export interface Page {
  folders: { key: string; name: string; trash: boolean }[];
  messages: Summary[];
  total: number;
  validity: number;
  page: number;
  pages: number;
}
export interface Locator { folder: string; validity: number; uid: number }
export interface Letter extends Header {
  html?: string;
  warning?: string;
  text: string;
  truncated: boolean;
  attachments: { name: string; size: number }[];
}
export interface Upload { name: string; data: string }
export interface Compose {
  key?: string;
  cc?: string;
  bcc?: string;
  files?: Upload[];
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string | null;
}

export function providerFor(address: string, profiles: Provider[]) {
  const parts = address.trim().toLowerCase().split('@');
  return parts.length === 2 && parts[0]
    ? profiles.find(p => p.domains.includes(parts[1])) : undefined;
}

export function addresses(input: string) {
  return input.split(/[,，;；\s]+/).filter(Boolean);
}

export function mailError(e: unknown) {
  // Only display bounded messages returned by our Rust commands.
  return typeof e === 'string' && e.length <= 100 && /[\u4e00-\u9fff]/.test(e)
    ? e : '邮箱操作失败，请检查本机服务后重试';
}

export function expiryReminder(expires: string | null, now = Date.now()) {
  if (!expires) return '';
  const days = Math.ceil((new Date(expires + 'T23:59:59').getTime() - now) / 86400000);
  if (days <= 0) return '授权可能已到期，请更新凭据';
  if (days <= 7) return '授权将在 ' + days + ' 天内到期';
  return '';
}

export function formatDate(timestamp: number | null, short = false) {
  if (timestamp === null) return '';
  const date = new Date(timestamp * 1000);
  if (!Number.isFinite(date.getTime())) return '';
  const today = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat('zh-CN', short
    ? today ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric' }
    : { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function replyAll(letter: Letter, self: string): Compose {
  const seen = new Set([self.toLowerCase(),letter.replyTo.toLowerCase()]);
  const cc = [...addresses(letter.to), ...(letter.cc ?? [])].filter(address => {
    const name = address.toLowerCase();
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
  return {...reply(letter),cc:cc.join(', ')};
}

export function reply(letter: Letter, forward = false): Compose {
  const prefix = forward ? '转发' : '回复';
  return {
    to: forward ? '' : letter.replyTo,
    subject: prefix + '：' + letter.subject,
    text: '\n\n' + formatDate(letter.date) + '  ' + letter.from + ' 写道\n' +
      letter.text.split('\n').map(line => '> ' + line).join('\n'),
    inReplyTo: forward ? null : letter.messageId,
  };
}
