import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Lock, RefreshCw, TriangleAlert } from 'lucide-react';
import { ApiError, api, errorMessage } from './lib/api';
import { queryClient } from './lib/queryClient';
import { exitGroupSession, getRuntime, hasGroupSession, groupHome, rememberedDevicePreference, setAccessToken } from './lib/runtime';
import { looksLikeInvitation, requestAccess, type PairingStatus } from './lib/pairing';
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

function PendingCode({ ticket }: { ticket: PairingStatus }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const remaining = Math.max(0, Math.ceil((ticket.expiresAt - now) / 1000));
  return (
    <div className="space-y-2 text-center">
      <p className="text-xs text-muted-foreground">请在电脑端打开「共享组」或「设置与系统 → 授权设备」核对数字</p>
      <strong className="block font-mono text-4xl tracking-widest text-accent">
        {ticket.code.slice(0, 3)} {ticket.code.slice(3)}
      </strong>
      <p className="text-xs tabular-nums text-muted-foreground">
        等待电脑批准 · 剩余 {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, '0')}
      </p>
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
  const [name, setName] = useState('浏览器设备');
  const [manual, setManual] = useState(getRuntime().desktop || hasGroupSession());
  const [ticket, setTicket] = useState<PairingStatus | null>(null);
  const [waiting, setWaiting] = useState(false);
  const active = useRef<AbortController | null>(null);
  const [remember, setRemember] = useState(() => rememberedDevicePreference());
  const [localError, setLocalError] = useState<string | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const stop = () => {
    active.current?.abort();
    active.current = null;
    setTicket(null);
    setWaiting(false);
  };
  async function apply() {
    if (active.current || busy) return;
    const current = new AbortController();
    active.current = current;
    setWaiting(true);
    try {
      const credential = await requestAccess(getRuntime().apiBase, name, current.signal, setTicket);
      if (!current.signal.aborted) await onSubmit(credential, remember);
    } catch (error) {
      if (!current.signal.aborted) setLocalError(errorMessage(error));
    } finally {
      if (active.current === current && !current.signal.aborted) stop();
    }
  }
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || waiting) return;
    setLocalError(null);
    onEdit();
    if (!manual) {
      void apply();
      return;
    }
    if (looksLikeInvitation(token)) {
      setToken('');
      setManual(getRuntime().desktop);
      setLocalError('这是另一台电脑加入共享组的邀请。要在此设备浏览文件，请申请访问。');
      return;
    }
    if (!token.trim()) {
      setLocalError('请输入访问令牌');
      return;
    }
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
            <div className="text-[11px] text-muted-foreground">Meridian · {manual ? '访问令牌' : '设备配对'}</div>
          </div>
        </div>
        {hasGroupSession() && <Button className="mb-3" size="sm" onClick={exitGroupSession}>退出组访问，使用本机原有配对</Button>}
        {groupHome() && <a className="mb-3 block text-sm text-accent" href={groupHome() + '/groups'}>共享组连接已失效，返回组主机重新连接 →</a>}
        {getRuntime().openedServerInvitation && !waiting && (
          <p className="mb-3 text-xs leading-relaxed text-warning">这是邀请另一台电脑提供文件的链接。手机或电视只需向主机申请访问。</p>
        )}
        {!manual && !ticket && (
          <>
            <h1 className="text-lg font-semibold tracking-tight">申请访问这台电脑</h1>
            <p className="mt-1 break-all text-xs text-muted-foreground">
              {getRuntime().apiBase || window.location.host} · 主机核对六位数字后授权
            </p>
            <div className="mt-4 space-y-1.5">
              <Label htmlFor="access-name">设备名称</Label>
              <Input id="access-name" value={name} maxLength={48} disabled={waiting}
                onChange={event => { setName(event.target.value); setLocalError(null); onEdit(); }} />
            </div>
          </>
        )}
        {ticket && <PendingCode ticket={ticket} />}
        {manual && <div className="mt-4 space-y-1.5">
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
              placeholder="请输入设备令牌或服务启动令牌"
              autoFocus
              autoComplete="current-password"
              spellCheck={false}
              aria-invalid={Boolean(localError) || (attempted && !busy)}
              className="pl-9 font-mono text-xs"
            />
          </div>
        </div>}
        {localError && !attempted ? (
          <p className="mt-2 text-xs text-danger" role="alert">
            {localError}
          </p>
        ) : null}
        {attempted && !busy ? (
          <p className="mt-2 text-xs text-danger" role="alert">
            {manual ? '访问令牌不正确，请核对后重试。' : '授权已失效，请重新申请。'}
          </p>
        ) : null}
        {waiting ? (
          <Button className="mt-4 w-full" onClick={stop} disabled={busy}>停止等待</Button>
        ) : (
          <Button type="submit" variant="primary" size="lg" loading={busy} className="mt-4 w-full">
            {manual ? '解锁工作台' : '申请访问'}
            {!busy ? <ArrowRight size={15} aria-hidden="true" /> : null}
          </Button>
        )}
        {!waiting && !getRuntime().desktop && (
          <Button variant="ghost" className="mt-1 w-full" disabled={busy}
            onClick={() => { setManual(!manual); setToken(''); setLocalError(null); onEdit(); }}>
            {manual ? '改用设备配对' : '已有令牌，直接连接'}
          </Button>
        )}
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-left text-xs leading-relaxed text-muted-foreground">
          <input
            type="checkbox"
            checked={remember}
            disabled={waiting || busy}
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
  const scope = useRef<string | null>(null);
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
  const system = systemQ.data;
  const nextScope = !system ? null : JSON.stringify([
    system.localAccess, system.directoryOnly,
    system.directoryOnly && system.remoteRoots.map(root => [root.id, root.name]),
  ]);
  const accessChanged = nextScope !== null && scope.current !== null && nextScope !== scope.current;
  useEffect(() => {
    if (accessChanged) {
      // Drop previews, downloads and cached rows from the old permission scope.
      window.location.replace('/?path=');
    } else if (nextScope !== null) scope.current = nextScope;
  }, [accessChanged, nextScope]);
  if (accessChanged) return <BootScreen />;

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
    const retry = () => {
      void queryClient.invalidateQueries();
      void systemQ.refetch();
    };
    const fallback = <BootError message={errorMessage(systemQ.error ?? new Error('服务暂时没有返回系统信息'))} onRetry={retry} />;
    // Keep only verified on-device media on a transport outage. Actual access
    // revocations, changed roots and failed authentication must unmount it.
    if (__MUSIC__ && system && !system.directoryOnly && systemQ.error instanceof ApiError && systemQ.error.code === 'network_error') {
      return <AppRouter system={system} offline={{ fallback, retry }} />;
    }
    return fallback;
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
