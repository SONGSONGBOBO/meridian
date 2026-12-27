export interface RuntimeBoot {
  apiBase: string;
  token: string;
  desktop: boolean;
  platform?: string;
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
  let platform: string | undefined;
  let apiBase = '';
  let token = '';
  if (typeof window !== 'undefined' && (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const value = await invoke<{ apiBase: string; token?: string | null; desktop?: boolean; platform?: string }>('get_runtime');
      apiBase = value.apiBase ?? '';
      token = value.token ?? '';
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
    apiBase = (import.meta.env.VITE_API_BASE as string | undefined) ?? '';
    const fromQuery = consumeQueryToken();
    if (fromQuery) {
      token = fromQuery.token;
      persistAccessToken(token, fromQuery.remember);
    } else {
      token = readStoredAccessToken();
    }
  }
  runtime = {
    apiBase: apiBase.replace(/\/+$/, ''),
    token,
    desktop,
    platform,
  };
  return runtime;
}

export function getRuntime(): RuntimeBoot {
  return runtime;
}

export function setAccessToken(token: string, remember = true): void {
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

export function hasTaskManager(): boolean {
  return runtime.desktop && runtime.platform === 'windows';
}
