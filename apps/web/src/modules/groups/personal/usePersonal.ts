import { useEffect, useSyncExternalStore } from 'react';
import { getPinnedWorkspace } from '../../../lib/http';
import { getRuntime, rememberedDevicePreference } from '../../../lib/runtime';
import { PersonalClient, SyncError } from './client';
import { fingerprint } from './protocol';

let active: { client: PersonalClient; current: () => boolean; release: () => void } | undefined;

function connect() {
  if (active?.current()) return active.client;
  active?.release();
  const { apiBase, token, desktop } = getRuntime();
  const workspace = getPinnedWorkspace();
  const current = () => {
    const rt = getRuntime();
    return (
      rt.token === token &&
      rt.apiBase === apiBase &&
      rt.desktop === desktop &&
      workspace === getPinnedWorkspace()
    );
  };
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  let storage: Storage | null = null;
  try {
    if (token && workspace) {
      storage =
        desktop || (!token.startsWith('mg1.') && rememberedDevicePreference())
          ? localStorage
          : sessionStorage;
    }
  } catch {
    /* The user can still enable sync for this session. */
  }
  const client = new PersonalClient({
    key: desktop ? 'desktop' : fingerprint(apiBase || location.origin, token),
    desktop,
    storage,
    current,
    async send<T>(path: string, body?: unknown) {
      if (!current() || !token || !workspace || signal.aborted)
        throw new SyncError(403, '此连接未获个人同步授权。');
      const headers = new Headers({
        Accept: 'application/json',
        Authorization: 'Bearer ' + token,
        'X-Meridian-Workspace': workspace,
      });
      if (body !== undefined) headers.set('Content-Type', 'application/json');
      const controller = new AbortController();
      const cancel = () => controller.abort();
      signal.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(cancel, 15000);
      try {
        const res = await fetch(apiBase + path, {
          signal: controller.signal,
          headers,
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          method: body === undefined ? 'GET' : 'POST',
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (!current() || signal.aborted) throw new SyncError(409, '工作区或连接已变化。');
        if (!res.ok) {
          const info = await res.json().catch(() => null);
          const text =
            res.status === 403
              ? '请在组主机为这台设备绑定家庭成员。'
              : res.status === 401
                ? '连接已失效，请重新配对。'
                : res.status === 404
                  ? '当前主机暂不支持个人同步。'
                  : res.status < 500 && typeof info?.message === 'string'
                    ? info.message.slice(0, 100)
                    : '个人同步暂时不可用，请检查主机连接。';
          throw new SyncError(info?.code === 'storage_full' ? 507 : res.status, text, info?.code);
        }
        return (await res.json()) as T;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
      }
    },
  });
  const refresh = () => {
    if (!document.hidden) void client.sync();
  };
  const timer = window.setInterval(refresh, 30000);
  window.addEventListener('online', refresh, { signal });
  window.addEventListener('pageshow', refresh, { signal });
  window.addEventListener('focus', refresh, { signal });
  document.addEventListener('visibilitychange', refresh, { signal });
  window.addEventListener('storage', (e) => client.externalConsent(e.key), { signal });
  window.addEventListener('meridian:workspace-changed', client.workspaceChanged, { signal });
  window.addEventListener('meridian:unauthorized', client.lock, { signal });
  active = {
    client,
    current,
    release() {
      clearInterval(timer);
      lifecycle.abort();
      client.dispose();
    },
  };
  return client;
}

// No API requests or migration for shared/anonymous clients without opt-in.
// A locked session must not silently fall back to writing the shared library.
export function usePersonal() {
  const client = connect();
  const state = useSyncExternalStore(client.subscribe, client.get, client.get);
  useEffect(() => {
    void client.sync();
  }, [client]);
  return {
    ...state,
    client,
    local: state.phase === 'local',
    waiting: state.phase !== 'local' && !state.data,
  };
}
