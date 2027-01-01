import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowRight,
  LoaderCircle,
  LockKeyhole,
  Monitor,
  Moon,
  RefreshCw,
  Sun,
} from 'lucide-react';
import { Toaster } from 'sonner';
import { ApiError, errorMessage } from '../lib/http';
import VisionPage from '../modules/vision/VisionPage';
import {
  clearStandaloneAccessToken,
  loadStandaloneSystem,
  prepareStandaloneRuntime,
  setStandaloneAccessToken,
  standaloneRememberedDevice,
  type StandaloneSystemInfo,
} from './runtime';
import {
  applyVisionTheme,
  readVisionTheme,
  resolveVisionTheme,
  writeVisionTheme,
  type VisionThemeMode,
} from './theme';
import './vision-standalone.css';

type StandalonePhase = 'loading' | 'auth' | 'ready' | 'error';

const THEME_OPTIONS: {
  value: VisionThemeMode;
  label: string;
  icon: typeof Monitor;
}[] = [
  { value: 'system', label: '跟随系统', icon: Monitor },
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
];

function VisionMark({ size = 28 }: { size?: number }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true">
      <path
        d="M6.5 11.5v-5h5M20.5 6.5h5v5M25.5 20.5v5h-5M11.5 25.5h-5v-5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M9.4 16c2.1-3.6 4.3-5.4 6.6-5.4s4.5 1.8 6.6 5.4c-2.1 3.6-4.3 5.4-6.6 5.4s-4.5-1.8-6.6-5.4Z"
        stroke="currentColor"
        strokeWidth="1.7"
      />
      <circle cx="16" cy="16" r="2.6" fill="currentColor" />
    </svg>
  );
}

function StandaloneBrand() {
  return (
    <div className="vision-standalone-brand">
      <span className="vision-standalone-mark">
        <VisionMark />
      </span>
      <span className="vision-standalone-wordmark">
        <strong>
          Meridian <span>Vision</span>
        </strong>
        <small>本机视觉工作台</small>
      </span>
    </div>
  );
}

function ThemeSwitch({
  mode,
  onChange,
}: {
  mode: VisionThemeMode;
  onChange: (mode: VisionThemeMode) => void;
}) {
  return (
    <div className="vision-theme-switch" role="group" aria-label="外观主题">
      {THEME_OPTIONS.map((option) => {
        const Icon = option.icon;
        const active = mode === option.value;
        return (
          <button
            key={option.value}
            type="button"
            aria-label={`${option.label}主题`}
            aria-pressed={active}
            title={`${option.label}主题`}
            onClick={() => onChange(option.value)}
          >
            <Icon size={15} aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
}

function useThemeController() {
  const [mode, setModeState] = useState<VisionThemeMode>(() => readVisionTheme());
  const [systemDark, setSystemDark] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });
  const resolved = resolveVisionTheme(mode, systemDark);

  useEffect(() => {
    applyVisionTheme(resolved);
  }, [resolved]);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const listener = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, []);

  const setMode = useCallback((next: VisionThemeMode) => {
    setModeState(next);
    writeVisionTheme(next);
  }, []);

  return { mode, resolved, setMode };
}

function BootScreen() {
  return (
    <main className="vision-standalone-main vision-standalone-main--center">
      <div className="vision-boot-card" role="status" aria-live="polite">
        <span className="vision-boot-spinner" aria-hidden="true">
          <LoaderCircle size={22} />
        </span>
        <div>
          <strong>正在打开 Meridian Vision</strong>
          <span>连接本机视觉服务并读取工作区…</span>
        </div>
      </div>
    </main>
  );
}

function AuthScreen({
  attempted,
  busy,
  authError,
  onSubmit,
  onEdit,
}: {
  attempted: boolean;
  busy: boolean;
  authError: string | null;
  onSubmit: (token: string, remember: boolean) => void | Promise<void>;
  onEdit: () => void;
}) {
  const [token, setToken] = useState('');
  const [remember, setRemember] = useState(() => standaloneRememberedDevice());
  const [localError, setLocalError] = useState<string | null>(null);
  const message =
    localError ??
    authError ??
    (attempted && !busy ? '访问令牌不正确，请核对后重试。' : null);

  function submit(event: FormEvent) {
    event.preventDefault();
    const value = token.trim();
    if (!value) {
      setLocalError('请输入访问令牌');
      return;
    }
    setLocalError(null);
    void onSubmit(value, remember);
  }

  return (
    <main className="vision-standalone-main vision-standalone-main--center">
      <form className="vision-auth-card" onSubmit={submit}>
        <div className="vision-auth-heading">
          <span className="vision-auth-icon" aria-hidden="true">
            <LockKeyhole size={18} />
          </span>
          <div>
            <h1>解锁视觉工作台</h1>
            <p>Meridian Vision · 本机访问令牌</p>
          </div>
        </div>
        <p className="vision-auth-lead">
          这个视觉服务启用了访问令牌。输入启动服务时设置的令牌，即可继续标注、训练和导出。
        </p>
        <label className="vision-auth-field" htmlFor="vision-access-token">
          <span>访问令牌</span>
          <span className="vision-auth-input">
            <LockKeyhole size={15} aria-hidden="true" />
            <input
              id="vision-access-token"
              type="password"
              value={token}
              autoFocus
              autoComplete="current-password"
              spellCheck={false}
              placeholder="粘贴启动服务时的 --token"
              aria-invalid={Boolean(message)}
              onChange={(event) => {
                setToken(event.target.value);
                if (localError) setLocalError(null);
                onEdit();
              }}
            />
          </span>
        </label>
        {message && (
          <p className="vision-auth-error" role="alert">
            {message}
          </p>
        )}
        <button type="submit" className="vision-auth-submit" disabled={busy}>
          {busy ? <LoaderCircle size={15} className="vision-standalone-spin" /> : null}
          {busy ? '正在验证…' : '解锁视觉工作台'}
          {!busy ? <ArrowRight size={15} aria-hidden="true" /> : null}
        </button>
        <label className="vision-auth-remember">
          <input
            type="checkbox"
            checked={remember}
            onChange={(event) => setRemember(event.target.checked)}
          />
          <span>
            <strong>记住此设备</strong>
            <small>
              {remember
                ? '下次打开无需重新输入访问令牌；令牌变更或清除站点数据后需重新输入。'
                : '仅在当前浏览器会话中保留，关闭浏览器后需要重新输入。'}
            </small>
          </span>
        </label>
        <p className="vision-auth-foot">
          令牌仅保存在当前设备，用于与这台 Meridian Vision 服务通信。
        </p>
      </form>
    </main>
  );
}

function FailureScreen({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <main className="vision-standalone-main vision-standalone-main--center">
      <div className="vision-failure-card" role="alert">
        <span className="vision-failure-icon" aria-hidden="true">
          <AlertTriangle size={20} />
        </span>
        <h1>无法打开 Meridian Vision</h1>
        <p>{message}</p>
        <button type="button" className="vision-failure-retry" onClick={onRetry}>
          <RefreshCw size={15} aria-hidden="true" />
          重新连接
        </button>
        <small>请确认独立版服务正在本机运行，且访问令牌有效。</small>
      </div>
    </main>
  );
}

export function StandaloneApp() {
  const theme = useThemeController();
  const [phase, setPhase] = useState<StandalonePhase>('loading');
  const [system, setSystem] = useState<StandaloneSystemInfo | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [authAttempted, setAuthAttempted] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const phaseRef = useRef<StandalonePhase>(phase);
  const bootIdRef = useRef(0);
  const bootAbortRef = useRef<AbortController | null>(null);
  phaseRef.current = phase;

  const boot = useCallback(async () => {
    const bootId = bootIdRef.current + 1;
    bootIdRef.current = bootId;
    bootAbortRef.current?.abort();
    const controller = new AbortController();
    bootAbortRef.current = controller;
    setPhase('loading');
    setBootError(null);
    let prepared: Awaited<ReturnType<typeof prepareStandaloneRuntime>> | undefined;
    try {
      prepared = await prepareStandaloneRuntime();
      if (controller.signal.aborted || bootId !== bootIdRef.current) return;
      const info = await loadStandaloneSystem(controller.signal);
      if (controller.signal.aborted || bootId !== bootIdRef.current) return;
      setSystem(info);
      setAuthAttempted(false);
      setAuthError(null);
      setPhase('ready');
    } catch (error) {
      if (
        controller.signal.aborted ||
        bootId !== bootIdRef.current ||
        (error instanceof DOMException && error.name === 'AbortError')
      ) {
        return;
      }
      if (error instanceof ApiError && error.status === 401) {
        const hadToken = prepared?.hasToken ?? false;
        clearStandaloneAccessToken();
        setAuthAttempted(hadToken);
        setAuthError(null);
        setPhase('auth');
        return;
      }
      setBootError(errorMessage(error));
      setPhase('error');
    }
  }, []);

  useEffect(() => {
    void boot();
    return () => {
      bootIdRef.current += 1;
      bootAbortRef.current?.abort();
    };
  }, [boot]);

  useEffect(() => {
    const onUnauthorized = () => {
      if (phaseRef.current !== 'ready') return;
      clearStandaloneAccessToken();
      setAuthAttempted(true);
      setAuthError(null);
      setPhase('auth');
    };
    const onWorkspaceChanged = () => {
      if (phaseRef.current !== 'ready') return;
      setBootError('工作区已变化，请重新加载视觉工作台。');
      setPhase('error');
    };
    window.addEventListener('meridian:unauthorized', onUnauthorized);
    window.addEventListener('meridian:workspace-changed', onWorkspaceChanged);
    return () => {
      window.removeEventListener('meridian:unauthorized', onUnauthorized);
      window.removeEventListener('meridian:workspace-changed', onWorkspaceChanged);
    };
  }, []);

  async function handleAuth(token: string, remember: boolean) {
    if (authBusy) return;
    setAuthBusy(true);
    setAuthAttempted(true);
    setAuthError(null);
    setStandaloneAccessToken(token, remember);
    try {
      const info = await loadStandaloneSystem();
      setSystem(info);
      setAuthAttempted(false);
      setAuthError(null);
      setPhase('ready');
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        clearStandaloneAccessToken();
        setAuthError(null);
      } else {
        setAuthError(errorMessage(error));
      }
    } finally {
      setAuthBusy(false);
    }
  }

  return (
    <div className="vision-standalone">
      <header className="vision-standalone-bar">
        <StandaloneBrand />
        <ThemeSwitch mode={theme.mode} onChange={theme.setMode} />
      </header>

      {phase === 'ready' && system ? (
        <div className="vision-standalone-main vision-standalone-main--ready">
          <VisionPage />
        </div>
      ) : phase === 'auth' ? (
        <AuthScreen
          attempted={authAttempted}
          busy={authBusy}
          authError={authError}
          onSubmit={handleAuth}
          onEdit={() => {
            setAuthAttempted(false);
            setAuthError(null);
          }}
        />
      ) : phase === 'error' ? (
        <FailureScreen
          message={bootError ?? '本机视觉服务暂时不可用'}
          onRetry={() => void boot()}
        />
      ) : (
        <BootScreen />
      )}

      <Toaster
        position="top-center"
        gap={10}
        visibleToasts={4}
        toastOptions={{
          style: {
            background: 'var(--popover)',
            color: 'var(--popover-foreground)',
            border: '1px solid var(--border)',
            boxShadow: 'var(--shadow-lg)',
            borderRadius: '10px',
            fontSize: '13px',
          },
          classNames: {
            description: 'text-muted-foreground!',
          },
        }}
      />
    </div>
  );
}
