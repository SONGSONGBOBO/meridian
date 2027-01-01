export interface TokenStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ParsedStandaloneToken {
  token: string | null;
  remember: boolean;
  hadToken: boolean;
  cleanUrl: string;
}

export const STANDALONE_TOKEN_KEYS = {
  token: 'meridian.vision.access_token',
  sessionToken: 'meridian.vision.access_token_session',
  remember: 'meridian.vision.remember_device',
} as const;

export function parseStandaloneTokenFromUrl(href: string): ParsedStandaloneToken {
  const url = new URL(href);
  const rawToken = url.searchParams.get('token');
  if (rawToken === null) {
    return { token: null, remember: true, hadToken: false, cleanUrl: href };
  }
  const remember = url.searchParams.get('remember') !== '0';
  url.searchParams.delete('token');
  url.searchParams.delete('remember');
  const token = rawToken.trim() || null;
  return { token, remember, hadToken: Boolean(token), cleanUrl: url.toString() };
}

function safeGet(storage: TokenStorage | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function safeSet(storage: TokenStorage | null, key: string, value: string): void {
  try {
    storage?.setItem(key, value);
  } catch {
    // Browser storage may be unavailable in locked-down webviews.
  }
}

function safeRemove(storage: TokenStorage | null, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    // Ignore unavailable storage.
  }
}

export function rememberedStandalonePreference(local: TokenStorage | null): boolean {
  return safeGet(local, STANDALONE_TOKEN_KEYS.remember) !== '0';
}

export function readStandaloneStoredToken(
  local: TokenStorage | null,
  session: TokenStorage | null,
): { token: string; remember: boolean } {
  const remembered = safeGet(local, STANDALONE_TOKEN_KEYS.token);
  if (remembered) return { token: remembered, remember: true };
  const sessionToken = safeGet(session, STANDALONE_TOKEN_KEYS.sessionToken);
  if (sessionToken) return { token: sessionToken, remember: false };
  return { token: '', remember: rememberedStandalonePreference(local) };
}

export function writeStandaloneStoredToken(
  token: string,
  remember: boolean,
  local: TokenStorage | null,
  session: TokenStorage | null,
): void {
  const value = token.trim();
  if (!value) {
    removeStandaloneStoredToken(local, session);
    return;
  }
  if (remember) {
    safeSet(local, STANDALONE_TOKEN_KEYS.token, value);
    safeRemove(session, STANDALONE_TOKEN_KEYS.sessionToken);
    safeSet(local, STANDALONE_TOKEN_KEYS.remember, '1');
  } else {
    safeRemove(local, STANDALONE_TOKEN_KEYS.token);
    safeSet(session, STANDALONE_TOKEN_KEYS.sessionToken, value);
    safeSet(local, STANDALONE_TOKEN_KEYS.remember, '0');
  }
}

export function removeStandaloneStoredToken(
  local: TokenStorage | null,
  session: TokenStorage | null,
): void {
  safeRemove(local, STANDALONE_TOKEN_KEYS.token);
  safeRemove(session, STANDALONE_TOKEN_KEYS.sessionToken);
}
