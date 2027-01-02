// Untrusted site content never appears in an error string or in the
// chosen address. A non-ready event cannot be used for a progress update.
export type SitePageEvent = [label: string, url: string | null, ready?: boolean, status?: string];
export type SiteAlternative = { label: string; run: () => void };
export type Refusal = 'denied' | 'limited';
export function sitePageState(event: SitePageEvent) {
  const [, address, ready, status] = event;
  const code = status ?? (ready === true ? 'ready' : 'incomplete');
  if (code === 'ready' && ready === true) {
    return { address: typeof address === 'string' ? address : null, hint: '', refusal: undefined };
  }
  const messages: Record<string, string> = {
    denied: '原站拒绝了这次访问（HTTP 403）',
    limited: '访问过于频繁（HTTP 429）',
    login: '原站要求登录，请在当前页面确认账号状态。',
    verify: '请在当前页面完成原站验证，再重新检查。',
    loading: '正在等待正文或字体加载，可稍后重新检查。',
    failed: '未能确认页面状态，请检查网络或返回书架。',
    incomplete: '页面未完整显示，可稍后重新检查或返回书架。',
  };
  const refusal: Refusal | undefined = code === 'denied' || code === 'limited' ? code : undefined;
  return { address: null, refusal, hint: Object.hasOwn(messages, code) ? messages[code] : messages.incomplete };
}
