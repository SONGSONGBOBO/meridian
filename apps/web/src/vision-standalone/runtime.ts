import { getRuntime } from '../lib/runtime';
import {
  ApiError,
  getPinnedWorkspace,
  pinWorkspace,
  request,
} from '../lib/http';
import {
  parseStandaloneTokenFromUrl,
  readStandaloneStoredToken,
  rememberedStandalonePreference,
  removeStandaloneStoredToken,
  writeStandaloneStoredToken,
  type TokenStorage,
} from './session';

export interface StandaloneSystemInfo {
  workspaceId: string;
  visionEnabled?: boolean;
  visionStandalone?: boolean;
  localAccess?: boolean;
  platform?: string;
  version?: string;
}

function browserStorage(kind: 'localStorage' | 'sessionStorage'): TokenStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window[kind];
  } catch {
    return null;
  }
}

export function standaloneRememberedDevice(): boolean {
  return rememberedStandalonePreference(browserStorage('localStorage'));
}

export function setStandaloneAccessToken(token: string, remember = true): void {
  const value = token.trim();
  getRuntime().token = value;
  if (value) {
    writeStandaloneStoredToken(
      value,
      remember,
      browserStorage('localStorage'),
      browserStorage('sessionStorage'),
    );
  } else {
    clearStandaloneAccessToken();
  }
}

export function clearStandaloneAccessToken(): void {
  getRuntime().token = '';
  const local = browserStorage('localStorage');
  const session = browserStorage('sessionStorage');
  removeStandaloneStoredToken(local, session);
}

export function applyStandaloneRuntimeBoot(boot: {
  apiBase: string;
  token: string;
  desktop: boolean;
  platform?: string;
}): void {
  const runtime = getRuntime();
  runtime.apiBase = boot.apiBase.replace(/\/+$/, '');
  runtime.token = boot.token;
  runtime.desktop = boot.desktop;
  runtime.platform = boot.platform;
  pinWorkspace(undefined);
}

export async function prepareStandaloneRuntime(): Promise<{
  desktop: boolean;
  hadUrlToken: boolean;
  hasToken: boolean;
}> {
  if (typeof window === 'undefined') {
    throw new Error('缺少浏览器运行环境');
  }
  if ((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const value = await invoke<{
        apiBase?: unknown;
        token?: unknown;
        platform?: unknown;
      }>('get_runtime');
      if (typeof value.apiBase !== 'string' || !value.apiBase) {
        throw new Error('桌面运行环境未返回本机服务地址');
      }
      const token = typeof value.token === 'string' ? value.token : '';
      applyStandaloneRuntimeBoot({
        apiBase: value.apiBase,
        token,
        desktop: true,
        platform: typeof value.platform === 'string' ? value.platform : undefined,
      });
      return { desktop: true, hadUrlToken: false, hasToken: Boolean(token) };
    } catch (error) {
      if (error instanceof Error && error.message === '桌面运行环境未返回本机服务地址') throw error;
      console.error('Failed to read the Meridian Vision desktop runtime', error);
      throw new Error('无法读取 Meridian Vision 桌面运行环境，请重新打开应用');
    }
  }

  const parsed = parseStandaloneTokenFromUrl(window.location.href);
  if (parsed.cleanUrl !== window.location.href) {
    window.history.replaceState(null, '', parsed.cleanUrl);
  }
  const local = browserStorage('localStorage');
  const session = browserStorage('sessionStorage');
  const selected =
    parsed.hadToken && parsed.token
      ? { token: parsed.token, remember: parsed.remember }
      : readStandaloneStoredToken(local, session);
  const apiBase = (import.meta.env.VITE_API_BASE as string | undefined) ?? '';
  applyStandaloneRuntimeBoot({ apiBase, token: selected.token, desktop: false });
  if (parsed.hadToken && parsed.token) {
    writeStandaloneStoredToken(selected.token, selected.remember, local, session);
  }
  return {
    desktop: false,
    hadUrlToken: parsed.hadToken,
    hasToken: Boolean(selected.token),
  };
}

export async function loadStandaloneSystem(
  signal?: AbortSignal,
): Promise<StandaloneSystemInfo> {
  const info = await request<StandaloneSystemInfo>('/api/system', { signal });
  if (!info || typeof info.workspaceId !== 'string' || !info.workspaceId.trim()) {
    throw new Error('服务返回的系统信息缺少工作区标识');
  }
  if (info.visionEnabled !== true) {
    throw new Error('当前 Meridian 服务未启用视觉功能');
  }
  const pinned = getPinnedWorkspace();
  if (pinned && pinned !== info.workspaceId) {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event('meridian:workspace-changed'));
    }
    throw new ApiError('工作区已变化，请重新加载视觉工作台', 409, 'workspace_changed');
  }
  pinWorkspace(info.workspaceId);
  return info;
}
