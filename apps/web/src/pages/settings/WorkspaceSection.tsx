import { useEffect, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import {
  Copy,
  Database,
  FolderOpen,
  Globe,
  HardDrive,
  Plus,
  Server,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  NetworkShareState,
  SharedRootInfo,
  SharedRootInput,
  SystemInfo,
} from '../../lib/types';
import { api, errorMessage } from '../../lib/api';
import { getRuntime, isDesktop } from '../../lib/runtime';
import { usePreferences } from '../../lib/store';
import { copyText } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { IconButton } from '../../components/ui/icon-button';
import { Input } from '../../components/ui/input';
import { StatusPill } from '../../components/ui/status-pill';

function InfoRow({
  label,
  icon,
  value,
  hint,
  action,
}: {
  label: string;
  icon: ReactNode;
  value: ReactNode;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-4">
      <div className="flex w-full shrink-0 items-center gap-2 text-xs text-muted-foreground sm:w-36 sm:pt-0.5">
        <span className="text-subtle-foreground">{icon}</span>
        <span>{label}</span>
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="min-w-0">{value}</div>
        {hint ? <p className="text-[11px] leading-relaxed text-muted-foreground">{hint}</p> : null}
      </div>
      {action ? <div className="shrink-0 self-start">{action}</div> : null}
    </div>
  );
}

export function WorkspaceSection({ system }: { system: SystemInfo }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const maxConcurrent = usePreferences((state) => state.maxConcurrent);
  const fragmentThreads = usePreferences((state) => state.fragmentThreads);
  const [changingRoot, setChangingRoot] = useState(false);
  const [shareState, setShareState] = useState<NetworkShareState | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const [remoteRoots, setRemoteRoots] = useState<SharedRootInfo[]>(system.remoteRoots ?? []);
  const [newRootPath, setNewRootPath] = useState('');
  const [rootsBusy, setRootsBusy] = useState<string | null>(null);
  const localAccess = system.localAccess !== false;
  const server = system.server;
  const tokenProtected = server?.tokenRequired ?? true;
  const lanUrls = server?.lanUrls ?? [];
  const desktop = isDesktop();
  const lanOpen = desktop ? Boolean(shareState?.enabled) : lanUrls.length > 0;
  const desktopEmbedded = server
    ? server.host === '127.0.0.1' || server.host === 'localhost'
    : true;
  const address = server ? `${server.host}:${server.port}` : '桌面内嵌 · 127.0.0.1';
  const lanTarget =
    lanUrls[0] ??
    (server ? `http://${server.host}:${server.port}` : window.location.origin);

  useEffect(() => {
    setRemoteRoots(system.remoteRoots ?? []);
  }, [system.remoteRoots]);

  const saveRemoteRoots = async (next: SharedRootInput[]) => {
    const saved = await api.settings.update({ remoteRoots: next });
    setRemoteRoots(saved.remoteRoots);
    queryClient.setQueryData<SystemInfo>(['system'], (old) =>
      old ? { ...old, remoteRoots: saved.remoteRoots } : old,
    );
    return saved.remoteRoots;
  };

  const addRemoteRoot = async () => {
    const path = newRootPath.trim();
    if (!path) {
      toast.error('请输入要添加的绝对路径');
      return;
    }
    if (rootsBusy) return;
    setRootsBusy('add');
    try {
      await saveRemoteRoots([
        ...remoteRoots.map((root) => ({ id: root.id, name: root.name, path: root.path })),
        { path },
      ]);
      setNewRootPath('');
      toast.success('已添加远程可访问路径', { description: path });
    } catch (error) {
      toast.error('添加远程路径失败', { description: errorMessage(error) });
    } finally {
      setRootsBusy(null);
    }
  };

  const removeRemoteRoot = async (root: SharedRootInfo) => {
    if (rootsBusy) return;
    setRootsBusy(`remove:${root.id}`);
    try {
      await saveRemoteRoots(
        remoteRoots
          .filter((item) => item.id !== root.id)
          .map((item) => ({ id: item.id, name: item.name, path: item.path })),
      );
      toast.success('已移除远程可访问路径', { description: root.path });
    } catch (error) {
      toast.error('移除远程路径失败', { description: errorMessage(error) });
    } finally {
      setRootsBusy(null);
    }
  };

  const pickRemoteRoot = async () => {
    if (!desktop || rootsBusy) return;
    setRootsBusy('pick');
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const path = await invoke<string>('pick_remote_root_folder');
      setNewRootPath(path);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== 'cancelled') {
        toast.error('选择文件夹失败', { description: message });
      }
    } finally {
      setRootsBusy(null);
    }
  };

  const copyWithToast = (text: string, title: string, description?: string) => {
    void copyText(text).then((ok) => {
      if (ok) toast.success(title, description ? { description } : undefined);
      else toast.error('复制失败，请检查浏览器剪贴板权限');
    });
  };

  const copyLan = () => {
    void copyText(lanTarget).then((ok) => {
      if (!ok) {
        toast.error('复制失败，请检查浏览器剪贴板权限');
        return;
      }
      toast.success(lanOpen ? '已复制局域网地址' : '未开启局域网监听，已复制本机地址', {
        description: lanTarget,
      });
    });
  };

  const changeSharedRoot = async () => {
    if (changingRoot || !desktop) return;
    setChangingRoot(true);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const next = await invoke<{ apiBase: string; token?: string | null }>('choose_shared_root');
      if (next.apiBase === getRuntime().apiBase) {
        toast.info('共享目录未更改');
        return;
      }
      toast.success('共享目录已更新，正在刷新…');
      window.location.reload();
    } catch (error) {
      const message =
        typeof error === 'string'
          ? error
          : error instanceof Error
            ? error.message
            : '更改共享目录失败';
      if (message === 'cancelled') return;
      toast.error('更改共享目录失败', { description: message });
    } finally {
      setChangingRoot(false);
    }
  };

  useEffect(() => {
    if (!desktop) return;
    let alive = true;
    const refreshAddresses = () => void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke<NetworkShareState>('get_network_share_state'))
      .then((next) => {
        if (alive) setShareState(next);
      })
      .catch((error) => {
        if (!alive) return;
        const message = typeof error === 'string' ? error : '无法读取状态';
        toast.error('读取网络共享状态失败', { description: message });
      });
    refreshAddresses();
    window.addEventListener('online', refreshAddresses);
    window.addEventListener('focus', refreshAddresses);
    return () => {
      alive = false;
      window.removeEventListener('online', refreshAddresses);
      window.removeEventListener('focus', refreshAddresses);
    };
  }, [desktop]);

  const toggleNetworkShare = async () => {
    if (shareBusy || !desktop) return;
    setShareBusy(true);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const command = shareState?.enabled ? 'disable_network_share' : 'enable_network_share';
      const next = await invoke<NetworkShareState>(command);
      setShareState(next);
      if (next.enabled) {
        toast.success('网络共享已开启', {
          description: next.urls[0] ?? `监听端口 ${next.port}`,
        });
      } else {
        toast.success('网络共享已关闭', { description: '已切换为仅本机访问，下次启动保持关闭' });
      }
    } catch (error) {
      const message =
        typeof error === 'string'
          ? error
          : error instanceof Error
            ? error.message
            : '操作失败';
      toast.error(shareState?.enabled ? '关闭网络共享失败' : '开启网络共享失败', {
        description: message,
      });
    } finally {
      setShareBusy(false);
    }
  };

  return (
    <section id="workspace" className="scroll-mt-4">
      <Card className="overflow-hidden">
        <div className="flex items-start gap-3 border-b border-border px-4 py-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
            <HardDrive size={15} aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-foreground">共享空间与访问</h2>
            <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
              这些信息来自当前正在运行的服务实例；开启桌面端网络共享后，局域网访问使用「授权设备」中一设备一令牌的独立令牌。
            </p>
          </div>
        </div>

        <div className="divide-y divide-border">
          <InfoRow
            label="共享根目录"
            icon={<HardDrive size={14} aria-hidden="true" />}
            value={
              <code className="block break-all font-mono text-xs text-foreground">
                {system.shareRoot}
              </code>
            }
            hint="远程设备可在授权范围内访问此目录。"
            action={
              <IconButton
                label="复制共享根目录路径"
                size="sm"
                onClick={() => copyWithToast(system.shareRoot, '已复制共享根目录路径', system.shareRoot)}
              >
                <Copy size={14} aria-hidden="true" />
              </IconButton>
            }
          />

          <InfoRow
            label="远程可访问路径"
            icon={<Globe size={14} aria-hidden="true" />}
            value={
              <div className="space-y-2">
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="rounded-sm border border-border bg-muted px-1.5 py-0.5 text-[10px] text-foreground">
                      主共享目录
                    </span>
                    <code className="min-w-0 break-all font-mono text-[11px] text-muted-foreground">
                      {system.shareRoot}
                    </code>
                  </div>
                  {remoteRoots.length > 0 ? (
                    remoteRoots.map((root) => (
                      <div
                        key={root.id}
                        className="flex items-center gap-2 rounded-md border border-border bg-card px-2.5 py-1.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs text-foreground">{root.name}</div>
                          <code className="block break-all font-mono text-[11px] text-muted-foreground">
                            {root.path}
                          </code>
                        </div>
                        {localAccess ? (
                          <IconButton
                            label={`移除远程可访问路径 ${root.name}`}
                            size="sm"
                            disabled={Boolean(rootsBusy)}
                            onClick={() => void removeRemoteRoot(root)}
                          >
                            <X size={13} aria-hidden="true" />
                          </IconButton>
                        ) : null}
                      </div>
                    ))
                  ) : (
                    <p className="text-[11px] text-muted-foreground">
                      未配置额外路径，其他网络环境只能访问主共享目录。
                    </p>
                  )}
                </div>
                {localAccess ? (
                  <div className="space-y-1.5">
                    <span className="text-[11px] text-muted-foreground">
                      添加允许其他网络访问的本机文件夹
                    </span>
                    <div className="flex flex-wrap gap-2">
                      <Input
                        value={newRootPath}
                        onChange={(event) => setNewRootPath(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            void addRemoteRoot();
                          }
                        }}
                        placeholder="输入绝对路径，例如 D:\Media 或 /Volumes/Media"
                        aria-label="远程可访问路径"
                        spellCheck={false}
                        disabled={Boolean(rootsBusy)}
                        className="h-8 min-w-[12rem] flex-1 font-mono text-xs"
                      />
                      {desktop ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={rootsBusy === 'pick'}
                          disabled={Boolean(rootsBusy) && rootsBusy !== 'pick'}
                          onClick={() => void pickRemoteRoot()}
                        >
                          {rootsBusy !== 'pick' ? (
                            <FolderOpen size={13} aria-hidden="true" />
                          ) : null}
                          选择…
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={rootsBusy === 'add'}
                        disabled={Boolean(rootsBusy) && rootsBusy !== 'add'}
                        onClick={() => void addRemoteRoot()}
                      >
                        {rootsBusy !== 'add' ? <Plus size={13} aria-hidden="true" /> : null}
                        添加路径
                      </Button>
                    </div>
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      仅对其他网络环境生效；本机可访问全部路径。路径必须为已存在的绝对目录，且不能包含
                      Meridian 数据目录。
                    </p>
                  </div>
                ) : (
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    当前为远程访问：仅可访问管理员配置的共享路径，如需调整请在主机上的 Meridian
                    设置中修改。
                  </p>
                )}
              </div>
            }
            hint="其他网络设备（局域网 / 远程）只能访问主共享目录与这里列出的路径；本机 loopback 访问不受此限制。"
          />

          <InfoRow
            label="更改共享目录"
            icon={<FolderOpen size={14} aria-hidden="true" />}
            value={
              desktop ? (
                <div className="space-y-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={changingRoot}
                    aria-busy={changingRoot}
                    title="选择新的共享目录并立即切换"
                    onClick={() => void changeSharedRoot()}
                  >
                    {changingRoot ? null : <FolderOpen size={14} aria-hidden="true" />}
                    更改共享目录…
                  </Button>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    通过系统文件夹选择器切换，立即生效并持久化，重启后仍使用新目录。更改只切换共享目录；
                    文件、标签与档案数据保留在数据目录中，不会丢失。若设置了
                    <code className="mx-1 rounded-sm bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                      MERIDIAN_ROOT
                    </code>
                    环境变量，启动时仍优先使用它。
                  </p>
                </div>
              ) : (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Web 模式通过启动参数{' '}
                  <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                    --root &lt;目录&gt;
                  </code>{' '}
                  指定共享目录，重启服务后生效。
                </p>
              )
            }
          />

          <InfoRow
            label="数据目录"
            icon={<Database size={14} aria-hidden="true" />}
            value={
              <code className="block break-all font-mono text-xs text-muted-foreground">
                {system.dataDir}
              </code>
            }
            hint="SQLite 与运行状态；启动时已校验不在共享根目录内。"
          />

          <InfoRow
            label="服务地址"
            icon={<Server size={14} aria-hidden="true" />}
            value={<code className="font-mono text-xs text-foreground">{address}</code>}
            hint={
              desktop && shareState?.enabled
                ? `本机回环地址；局域网共享监听端口 ${shareState.port}`
                : desktopEmbedded
                  ? '仅本机回环可访问'
                  : '正在监听指定网卡'
            }
            action={
              <IconButton
                label="复制服务地址"
                size="sm"
                onClick={() =>
                  copyWithToast(
                    server ? `http://${server.host}:${server.port}` : address,
                    '已复制服务地址',
                  )
                }
              >
                <Copy size={14} aria-hidden="true" />
              </IconButton>
            }
          />

          <InfoRow
            label="局域网地址"
            icon={<Globe size={14} aria-hidden="true" />}
            value={
              desktop ? (
                <div className="space-y-2">
                  {shareState ? (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusPill tone={shareState.enabled ? 'success' : 'neutral'} dot>
                          {shareState.enabled ? '已开启' : '未开启'}
                        </StatusPill>
                        <span className="text-[11px] text-muted-foreground">
                          端口 <code className="font-mono">{shareState.port}</code>
                          {shareState.enabled ? ' · 启动时自动开启' : ' · 手动关闭后保持关闭'}
                        </span>
                      </div>
                      {shareState.enabled ? (
                        <div className="space-y-2">
                          {shareState.urls.length > 0 ? (
                            <div className="space-y-1">
                              {shareState.urls.map((url) => (
                                <div key={url} className="flex items-center gap-1.5">
                                  <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
                                    {url}
                                  </code>
                                  <IconButton
                                    label="复制局域网地址"
                                    size="sm"
                                    onClick={() => copyWithToast(url, '已复制局域网地址', url)}
                                  >
                                    <Copy size={13} aria-hidden="true" />
                                  </IconButton>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p className="text-[11px] leading-relaxed text-warning">
                              未检测到可用的局域网 IPv4 地址，请确认网络连接后关闭再重新开启；本机监听地址：
                              <code className="font-mono">{shareState.localUrl ?? `127.0.0.1:${shareState.port}`}</code>
                            </p>
                          )}
                          <div className="flex flex-wrap gap-2">
                            <Button
                              variant="secondary"
                              size="sm"
                              loading={shareBusy}
                              onClick={() => void toggleNetworkShare()}
                            >
                              关闭网络共享
                            </Button>
                            {shareState.urls[0] ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() =>
                                  copyWithToast(
                                    shareState.urls[0],
                                    '已复制局域网地址',
                                    shareState.urls[0],
                                  )
                                }
                              >
                                <Copy size={14} aria-hidden="true" />
                                复制局域网地址
                              </Button>
                            ) : null}
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => navigate('/settings#devices')}
                            >
                              <ShieldCheck size={14} aria-hidden="true" />
                              管理授权设备与二维码
                            </Button>
                          </div>
                          <p className="text-[11px] leading-relaxed text-muted-foreground">
                            同一局域网设备需使用「授权设备」中为它单独生成的令牌（或扫描该设备的二维码）才能访问；支持刷新令牌和单独吊销。只在可信网络中使用。Mac 和手机需要互相可达，若系统询问，请确认局域网访问权限。
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {shareState.error && <p role="alert" className="break-words text-xs text-warning">{shareState.error}</p>}
                          <Button
                            variant="primary"
                            size="sm"
                            loading={shareBusy}
                            onClick={() => void toggleNetworkShare()}
                          >
                            {!shareBusy ? <Globe size={14} aria-hidden="true" /> : null}
                            开启网络共享
                          </Button>
                          <p className="text-[11px] leading-relaxed text-muted-foreground">
                            开启后监听 <code className="font-mono">0.0.0.0:{shareState.port}</code>
                            ，同一局域网设备可通过上方端口访问（需要访问令牌）。请只在可信网络中使用。切换共享目录时会保持开启。
                          </p>
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="text-xs text-muted-foreground">正在读取网络共享状态…</p>
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  {lanOpen ? (
                    <div className="space-y-1">
                      {lanUrls.map((url) => (
                        <code key={url} className="block break-all font-mono text-xs text-foreground">
                          {url}
                        </code>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      未开放局域网监听（仅本机 127.0.0.1 可访问）。
                    </p>
                  )}
                  <Button variant="secondary" size="sm" onClick={copyLan}>
                    <Copy size={14} aria-hidden="true" />
                    复制局域网地址
                  </Button>
                  <p className="break-all text-[11px] text-muted-foreground">
                    复制目标：<code className="font-mono">{lanTarget}</code>
                  </p>
                </div>
              )
            }
          />

          <InfoRow
            label="访问授权"
            icon={<ShieldCheck size={14} aria-hidden="true" />}
            value={
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill tone={tokenProtected ? 'success' : lanOpen ? 'warning' : 'neutral'} dot>
                    {tokenProtected ? '已启用' : '未启用'}
                  </StatusPill>
                  <span className="text-[11px] leading-relaxed text-muted-foreground">
                    {desktop
                      ? '局域网按设备授权：每台设备各自持有独立访问令牌，可单独刷新或吊销；本机界面使用每次启动随机的回环令牌。'
                      : tokenProtected
                        ? '所有 API 与媒体流请求都需要 Authorization 或 token 参数。'
                        : '当前未设置访问令牌。'}
                  </span>
                </div>
                {__DOWNLOADS__ && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                    <span>
                      解析并发{' '}
                      <span className="tabular-nums text-foreground">{system.parseConcurrency}</span>
                      ，同站点最多 {Math.min(system.parseSiteConcurrency, system.parseConcurrency)} 条
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      同时下载上限{' '}
                      <span className="tabular-nums text-foreground">{maxConcurrent}</span>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      分片线程{' '}
                      <span className="tabular-nums text-foreground">{fragmentThreads}</span>
                    </span>
                  </div>
                )}
                {desktop ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => navigate('/settings#devices')}
                  >
                    <ShieldCheck size={14} aria-hidden="true" />
                    管理授权设备
                  </Button>
                ) : null}
              </div>
            }
          />
        </div>

        {lanOpen ? (
          tokenProtected ? (
            <div className="mx-4 mb-4 flex items-start gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
              <ShieldCheck size={14} className="mt-0.5 shrink-0 text-success" aria-hidden="true" />
              {desktop
                ? '局域网访问已受设备专属令牌保护：在「授权设备」中为每台设备生成令牌或二维码，可随时刷新与吊销。'
                : '局域网访问已受令牌保护：同一网络中的设备输入访问令牌后即可使用工作台，请只在可信网络中使用。'}
            </div>
          ) : (
            <div className="mx-4 mb-4 flex items-start gap-2.5 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2.5 text-xs leading-relaxed">
              <ShieldAlert size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
              <div>
                <strong className="font-medium text-foreground">
                  当前正在向局域网开放，且没有访问令牌
                </strong>
                <p className="mt-0.5 text-muted-foreground">
                  同一局域网内的设备无需令牌即可读取共享目录。建议重启服务并改用{' '}
                  <code className="font-mono">--host 0.0.0.0 --token &lt;你的令牌&gt;</code>，或改回{' '}
                  <code className="font-mono">--host 127.0.0.1</code> 仅本机访问。
                </p>
              </div>
            </div>
          )
        ) : null}
      </Card>
    </section>
  );
}
