export interface RuntimeBoot {
  apiBase: string;
  token: string;
  desktop: boolean;
  mailEnabled?: boolean;
  openedServerInvitation?: boolean;
  platform?: string;
}

// A delegated session belongs to this tab only. Preserve any independent
// device pairing already stored for this server.
const GROUP_KEY = 'meridian.group.session';
const GROUP_HOME = 'meridian.group.home';
export function groupHome(): string | null {
  try {
    const home = sessionStorage.getItem(GROUP_HOME);
    return home && /^http:\/\/\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(home) ? home : null;
  } catch { return null; }
}

function consumeGroupToken(): string {
  const match = /^#meridian-access=(mg1\.[a-f0-9]{32}\.[a-f0-9]{64})$/.exec(location.hash);
  if (match) {
    history.replaceState(null, '', location.pathname + location.search);
    try {
      sessionStorage.setItem(GROUP_KEY, match[1]);
      sessionStorage.removeItem(GROUP_HOME);
    } catch { /* continue in this page only */ }
    return match[1];
  }
  try { return sessionStorage.getItem(GROUP_KEY) ?? ''; } catch { return ''; }
}

export function rememberGroupHome(home: string) {
  try { sessionStorage.setItem(GROUP_HOME,home); } catch { /* optional */ }
}

export function exitGroupSession() {
  clearGroupToken();
  location.replace('/');
}

export function hasGroupSession() {
  return !runtime.desktop && runtime.token.startsWith('mg1.');
}

function clearGroupToken() {
  try {
    sessionStorage.removeItem(GROUP_KEY);
    sessionStorage.removeItem(GROUP_HOME);
  } catch { /* optional */ }
}

const TOKEN_KEY = 'meridian.access_token';
const SESSION_TOKEN_KEY = 'meridian.access_token_session';
const REMEMBER_KEY = 'meridian.remember_device';

function persistAccessToken(token: string, remember: boolean): void {
  try {
    if (remember) {
      window.localStorage.setItem(TOKEN_KEY, token);
      window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
    } else {
      window.sessionStorage.setItem(SESSION_TOKEN_KEY, token);
      window.localStorage.removeItem(TOKEN_KEY);
    }
    window.localStorage.setItem(REMEMBER_KEY, remember ? '1' : '0');
  } catch {
    // Storage can be unavailable in locked-down webviews.
  }
}

function readStoredAccessToken(): string {
  try {
    return (
      window.localStorage.getItem(TOKEN_KEY) ??
      window.sessionStorage.getItem(SESSION_TOKEN_KEY) ??
      ''
    );
  } catch {
    return '';
  }
}

export function rememberedDevicePreference(): boolean {
  try {
    return window.localStorage.getItem(REMEMBER_KEY) !== '0';
  } catch {
    return true;
  }
}

/**
 * QR links look like `/?token=<share-token>&remember=1`. Consume the token,
 * persist it according to `remember`, and strip it from the address bar so it
 * is not left in browser history.
 */
function consumeQueryToken(): { token: string; remember: boolean } | null {
  try {
    const url = new URL(window.location.href);
    if (url.pathname === '/groups' && url.hash.startsWith('#meridian-device=')) {
      const token = decodeURIComponent(url.hash.slice('#meridian-device='.length)).trim();
      window.history.replaceState(null, '', url.pathname);
      return token ? { token, remember: true } : null;
    }
    const raw = url.searchParams.get('token');
    if (!raw || !raw.trim()) return null;
    const remember = url.searchParams.get('remember') !== '0';
    url.searchParams.delete('token');
    url.searchParams.delete('remember');
    const cleaned = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(null, '', cleaned || '/');
    return { token: raw.trim(), remember };
  } catch {
    return null;
  }
}

let runtime: RuntimeBoot = { apiBase: '', token: '', desktop: false };

/**
 * The web build talks to its own origin. The Tauri build invokes a Rust command
 * that returns the embedded loopback API address and a per-launch token.
 */
export async function initRuntime(): Promise<RuntimeBoot> {
  let desktop = false;
  let mailEnabled = false;
  let platform: string | undefined;
  let apiBase = '';
  let token = '';
  let openedServerInvitation = false;
  if (typeof window !== 'undefined' && (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const value = await invoke<{ apiBase: string; token?: string | null; desktop?: boolean; mailEnabled?: boolean; platform?: string }>('get_runtime');
      apiBase = value.apiBase ?? '';
      token = value.token ?? '';
      mailEnabled = value.mailEnabled === true;
      platform = value.platform;
      desktop = true;
    } catch (error) {
      console.error('Failed to read the Meridian desktop runtime', error);
      // Never silently fall back to browser mode inside the Tauri shell: that
      // would send API calls to the webview origin and hide the real failure.
      throw error;
    }
  }
  if (!desktop) {
    if (location.hash.startsWith('#meridian-join=')) {
      // Only a second desktop can redeem this invitation. Never persist it as
      // a device credential or forward it with a browser access request.
      openedServerInvitation = true;
      history.replaceState(null, '', location.pathname + location.search);
    }
    apiBase = (import.meta.env.VITE_API_BASE as string | undefined) ?? '';
    const pair = /^#meridian-pair=([a-f0-9]{64})$/.exec(location.hash);
    let fromQuery = consumeQueryToken();
    if (pair) {
      history.replaceState(null, '', location.pathname);
      const response = await fetch('/api/pair', {
        method: 'POST', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: pair[1] }),
      });
      if (!response.ok) throw new Error('pairing_expired');
      const result = await response.json();
      if (!/^[a-f0-9]{64}$/.test(result.token)) throw new Error('pairing_expired');
      fromQuery = { token: result.token, remember: true };
    }
    if (fromQuery) {
      clearGroupToken();
      token = fromQuery.token;
      persistAccessToken(token, fromQuery.remember);
    } else {
      token = consumeGroupToken() || readStoredAccessToken();
    }
  }
  runtime = {
    apiBase: apiBase.replace(/\/+$/, ''),
    token,
    desktop,
    mailEnabled,
    openedServerInvitation,
    platform,
  };
  return runtime;
}

export function getRuntime(): RuntimeBoot {
  return runtime;
}

export function setAccessToken(token: string, remember = true): void {
  clearGroupToken();
  runtime.token = token.trim();
  if (!runtime.desktop) {
    if (runtime.token) {
      persistAccessToken(runtime.token, remember);
    } else {
      try {
        window.localStorage.removeItem(TOKEN_KEY);
        window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
      } catch {
        // Ignore storage failures.
      }
    }
  }
}

export function isDesktop(): boolean {
  return runtime.desktop;
}

export function hasMail(): boolean {
  return typeof __MAIL__ !== 'undefined' && __MAIL__ && runtime.desktop && runtime.mailEnabled === true;
}

export function hasTaskManager(): boolean {
  return runtime.desktop && runtime.platform === 'windows';
}
