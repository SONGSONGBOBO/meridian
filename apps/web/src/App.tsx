import { useEffect, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Lock, RefreshCw, TriangleAlert } from 'lucide-react';
import { ApiError, api, errorMessage } from './lib/api';
import { queryClient } from './lib/queryClient';
import { exitGroupSession, hasGroupSession, groupHome, rememberedDevicePreference, setAccessToken } from './lib/runtime';
import { useThemeSync } from './hooks/useTheme';
import { AppRouter } from './app/router';
import { Providers } from './app/providers';
import { Logo } from './components/Logo';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import { Label } from './components/ui/label';
import { Spinner } from './components/ui/spinner';

function BootScreen() {
  return (
    <div className="grid min-h-dvh place-items-center bg-background p-6">
      <div className="flex flex-col items-center gap-3">
        <Logo size={40} />
        <div className="text-sm font-semibold tracking-tight text-foreground">Meridian</div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner size={14} />
          正在连接服务…
        </div>
      </div>
    </div>
  );
}

function BootError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="grid min-h-dvh place-items-center bg-background p-4 sm:p-6">
      <div className="w-full max-w-sm rounded-xl border border-border bg-card p-6 text-center shadow-sm">
        <div className="mb-4 flex justify-center">
          <Logo size={36} />
        </div>
        <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-lg border border-danger/25 bg-danger-soft text-danger">
          <TriangleAlert size={20} aria-hidden="true" />
        </div>
        <h1 className="text-base font-semibold tracking-tight text-foreground">暂时连不上 Meridian 服务</h1>
        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{message}</p>
        <Button variant="primary" size="lg" className="mt-4 w-full" onClick={onRetry}>
          <RefreshCw size={15} aria-hidden="true" />
          重新连接
        </Button>
      </div>
    </div>
  );
}

function AuthScreen({
  attempted,
  busy,
  onSubmit,
  onEdit,
}: {
  attempted: boolean;
  busy: boolean;
  onSubmit: (token: string, remember: boolean) => void | Promise<void>;
  onEdit: () => void;
}) {
  const [token, setToken] = useState('');
  const [remember, setRemember] = useState(() => rememberedDevicePreference());
  const [localError, setLocalError] = useState<string | null>(null);
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!token.trim()) {
      setLocalError('请输入访问令牌');
      return;
    }
    setLocalError(null);
    void onSubmit(token, remember);
  };
  return (
    <div className="grid min-h-dvh place-items-center bg-background p-4 sm:p-6">
      <form
        className="w-full max-w-sm rounded-xl border border-border bg-card p-6 shadow-sm"
        onSubmit={handleSubmit}
      >
        <div className="mb-4 flex items-center gap-2.5">
          <Logo size={30} />
          <div className="min-w-0">
            <div className="text-sm font-semibold leading-tight text-foreground">解锁工作台</div>
            <div className="text-[11px] text-muted-foreground">Meridian · 访问令牌</div>
          </div>
        </div>
        {hasGroupSession() && <Button className="mb-3" size="sm" onClick={exitGroupSession}>退出组访问，使用本机原有配对</Button>}
        {groupHome() && <a className="mb-3 block text-sm text-accent" href={groupHome() + '/groups'}>共享组连接已失效，返回组主机重新连接 →</a>}
        <h1 className="text-lg font-semibold tracking-tight text-foreground">欢迎回到 Meridian</h1>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          这个工作台启用了访问令牌。输入服务启动时设置的令牌，即可继续使用你的共享空间。
        </p>
        <div className="mt-4 space-y-1.5">
          <Label htmlFor="access-token">访问令牌</Label>
          <div className="relative">
            <Lock
              size={15}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle-foreground"
              aria-hidden="true"
            />
            <Input
              id="access-token"
              type="password"
              value={token}
              onChange={(event) => {
                setToken(event.target.value);
                if (localError) setLocalError(null);
                onEdit();
              }}
              placeholder="粘贴启动服务时的 --token"
              autoFocus
              autoComplete="current-password"
              spellCheck={false}
              aria-invalid={Boolean(localError) || (attempted && !busy)}
              className="pl-9 font-mono text-xs"
            />
          </div>
        </div>
        {localError && !attempted ? (
          <p className="mt-2 text-xs text-danger" role="alert">
            {localError}
          </p>
        ) : null}
        {attempted && !busy ? (
          <p className="mt-2 text-xs text-danger" role="alert">
            访问令牌不正确，请核对后重试。
          </p>
        ) : null}
        <Button type="submit" variant="primary" size="lg" loading={busy} className="mt-4 w-full">
          解锁工作台
          {!busy ? <ArrowRight size={15} aria-hidden="true" /> : null}
        </Button>
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-left text-xs leading-relaxed text-muted-foreground">
          <input
            type="checkbox"
            checked={remember}
            onChange={(event) => setRemember(event.target.checked)}
            className="mt-0.5 size-4 shrink-0 cursor-pointer rounded border-border accent-[color:var(--primary)]"
          />
          <span>
            <span className="font-medium text-foreground">记住此设备</span>
            <span className="block text-[11px] text-muted-foreground">
              {remember
                ? '下次打开无需重新输入访问令牌；令牌变更或清除站点数据后需重新输入。'
                : '仅在当前浏览器会话中保留，关闭浏览器后需要重新输入。'}
            </span>
          </span>
        </label>
        <p className="mt-3 text-center text-[11px] text-muted-foreground">
          令牌仅用于这台设备与 Meridian 服务之间的通信。
        </p>
      </form>
    </div>
  );
}

function AppContent() {
  useThemeSync();
  const [workspaceChanged, setWorkspaceChanged] = useState(false);
  const [unauthorized, setUnauthorized] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const systemQ = useQuery({
    queryKey: ['system'],
    queryFn: api.system,
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    const onUnauthorized = () => setUnauthorized(true);
    const invalidateWorkspace = () => setWorkspaceChanged(true);
    window.addEventListener('meridian:workspace-changed', invalidateWorkspace);
    window.addEventListener('meridian:unauthorized', onUnauthorized);
    return () => {
      window.removeEventListener('meridian:unauthorized', onUnauthorized);
      window.removeEventListener('meridian:workspace-changed', invalidateWorkspace);
    };
  }, []);

  const is401 =
    unauthorized || (systemQ.error instanceof ApiError && systemQ.error.status === 401);

  if (workspaceChanged) {
    return <BootError message="主机已切换工作区，已停止旧页面的操作。请重新加载后确认目录。" onRetry={() => window.location.reload()} />;
  }

  if (systemQ.isPending) return <BootScreen />;

  if (is401) {
    const handleAuth = async (token: string, remember: boolean) => {
      setBusy(true);
      setAttempted(true);
      setAccessToken(token, remember);
      setUnauthorized(false);
      try {
        await systemQ.refetch();
      } finally {
        setBusy(false);
      }
    };
    return (
      <AuthScreen
        attempted={attempted}
        busy={busy}
        onSubmit={handleAuth}
        onEdit={() => setAttempted(false)}
      />
    );
  }

  if (systemQ.isError || !systemQ.data) {
    return (
      <BootError
        message={errorMessage(systemQ.error ?? new Error('服务暂时没有返回系统信息'))}
        onRetry={() => {
          void queryClient.invalidateQueries();
          void systemQ.refetch();
        }}
      />
    );
  }

  return <AppRouter system={systemQ.data} />;
}

export default function App() {
  return (
    <Providers>
      <AppContent />
    </Providers>
  );
}
