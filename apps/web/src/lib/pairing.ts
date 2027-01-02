// The secret lives only in this async operation. No URL, log, query cache or
// storage sees it. Only the desktop's approval can yield a real device token.
export interface PairingStatus {
  code: string;
  expiresAt: number;
}

export function looksLikeInvitation(text: string) {
  return /#meridian-join=|^[\da-f]{32}\.[\da-f]{64}$/i.test(text.trim());
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export async function requestAccess(
  base: string,
  name: string,
  signal: AbortSignal,
  pending: (status: PairingStatus) => void,
  wait = pause,
): Promise<string> {
  name = name.trim();
  if (!name || name.length > 48 || /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(name) || looksLikeInvitation(name)) {
    throw new Error('请输入设备名称，例如「客厅平板」。');
  }
  const post = async (path: 'request' | 'poll', data: Record<string, string>) => {
    signal.throwIfAborted();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, 12000);
    try {
      const response = await fetch(base + '/api/pair/' + path, {
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
        signal: controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      if (response.status === 410) throw new Error('申请已过期、被拒绝或主机已重新开启共享，请重新申请。');
      if (response.status === 429) throw new Error('申请过于频繁，请稍后再试。');
      if ([401, 403, 404, 405].includes(response.status)) {
        throw new Error('此服务未开放设备申请，请确认连接的是已开启共享的桌面端，或使用设备令牌。');
      }
      if (!response.ok) throw new Error('申请失败，请检查电脑上的网络共享。');
      const body = await response.json();
      if (body && typeof body === 'object') return { status: response.status, body };
      throw new Error('主机未返回有效配对信息。');
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TypeError || error instanceof SyntaxError || controller.signal.aborted) {
        throw new Error('无法完成配对，请检查网络与主机地址。');
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
  };
  const { body, status } = await post('request', { name });
  const { code, expiresIn, secret } = body;
  if (status !== 200 || typeof code !== 'string' || !/^\d{6}$/.test(code)
      || typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret)
      || !Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 300) {
    throw new Error('主机返回的配对码无效。');
  }
  signal.throwIfAborted();
  const expiresAt = Date.now() + expiresIn * 1000;
  pending({ code, expiresAt });
  while (Date.now() < expiresAt) {
    await wait(2100, signal);
    if (Date.now() >= expiresAt) break;
    const reply = await post('poll', { secret });
    signal.throwIfAborted();
    if (reply.status === 202 && reply.body.status === 'pending') continue;
    const token = reply.body.token;
    if (reply.status === 200 && typeof token === 'string' && /^[a-f0-9]{64}$/.test(token)) return token;
    throw new Error('主机未返回有效的设备授权。');
  }
  throw new Error('申请已过期，请重新申请。');
}
