import { useEffect, useState } from 'react';
import { usePairing } from '../../hooks/usePairing';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { QRCodeSVG } from 'qrcode.react';
import {
  Check,
  Copy,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Smartphone,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type { NetworkShareState, ShareDevice, SystemInfo } from '../../lib/types';
import { isDesktop } from '../../lib/runtime';
import { cn, copyText, formatRelative, formatShortDate } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { IconButton } from '../../components/ui/icon-button';
import { Input } from '../../components/ui/input';
import { Select, type SelectOption } from '../../components/ui/select';
import { Spinner } from '../../components/ui/spinner';
import { StatusPill } from '../../components/ui/status-pill';
import { DevicePairRequests } from '../../modules/groups/DevicePairRequests';
import { accessLabel, DeviceAccessEditor, DirectoryGroups } from '../../modules/groups/DeviceAccess';

function errorText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return '操作失败，请重试';
}

function copyWithToast(text: string, title: string, description?: string) {
  void copyText(text).then((ok) => {
    if (ok) toast.success(title, description ? { description } : undefined);
    else toast.error('复制失败，请检查剪贴板权限');
  });
}

export function DevicesSection({ system: _system }: { system: SystemInfo }) {
  const desktop = isDesktop();
  const [shareState, setShareState] = useState<NetworkShareState | null>(null);
  const [devices, setDevices] = useState<ShareDevice[]>([]);
  const [loading, setLoading] = useState(desktop);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [shareUrlIndex, setShareUrlIndex] = useState(0);

  const load = async (notify = false) => {
    if (!desktop) return;
    setLoading(true);
    setLoadError(null);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const [nextShare, nextDevices] = await Promise.all([
        invoke<NetworkShareState>('get_network_share_state'),
        invoke<ShareDevice[]>('list_share_devices'),
      ]);
      setShareState(nextShare);
      setDevices(nextDevices);
      setSelectedId((current) =>
        current && nextDevices.some((device) => device.id === current)
          ? current
          : nextDevices[0]?.id ?? null,
      );
      if (notify) toast.success('已刷新授权设备列表');
    } catch (error) {
      const message = errorText(error);
      setLoadError(message);
      if (notify) toast.error('读取授权设备失败', { description: message });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!desktop) return;
    void load();
    const refresh = () => { if (!document.hidden) void load(); };
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop]);

  const shareUrls = shareState?.urls ?? [];
  const activeShareIndex = Math.min(shareUrlIndex, Math.max(0, shareUrls.length - 1));
  const activeShareUrl = shareUrls[activeShareIndex] ?? null;
  const selectedDevice =
    devices.find((device) => device.id === selectedId) ?? devices[0] ?? null;

  useEffect(() => {
    if (shareUrlIndex >= shareUrls.length) setShareUrlIndex(0);
  }, [shareState, shareUrlIndex, shareUrls.length]);

  useEffect(() => {
    if (selectedDevice && selectedDevice.id !== selectedId) {
      setSelectedId(selectedDevice.id);
    }
  }, [selectedDevice, selectedId]);

  const shareUrlOptions: SelectOption[] = shareUrls.map((url, index) => ({
    value: String(index),
    label: url,
  }));
  const { url: pairingUrl, error: pairingError, renew } = usePairing(
    selectedDevice, shareState?.enabled ? activeShareUrl : null,
  );

  const createDevice = async () => {
    if (creating || busyAction) return;
    setCreating(true);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const device = await invoke<ShareDevice>('create_share_device', {
        name: newName.trim() || null,
      });
      setDevices((current) => [...current, device]);
      setSelectedId(device.id);
      setNewName('');
      toast.success(`已添加设备「${device.name}」`, {
        description: '已生成该设备专属访问令牌；用右侧二维码扫码配对。',
      });
    } catch (error) {
      toast.error('添加设备失败', { description: errorText(error) });
    } finally {
      setCreating(false);
    }
  };

  const updatePermission = async (device: ShareDevice, key: keyof ShareDevice['permissions'] | 'files', enabled: boolean) => {
    if (busyAction) return;
    setBusyAction('permissions');
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const permissions = key === 'files'
        ? { ...device.permissions, write: enabled, delete: enabled }
        : { ...device.permissions, [key]: enabled };
      if (!permissions.write) permissions.delete = false;
      const saved = await invoke<ShareDevice>('set_share_permissions', { id: device.id, permissions });
      setDevices((current) => current.map((item) => item.id === saved.id ? saved : item));
      toast.success('设备权限已更新');
    } catch (error) {
      toast.error('权限保存失败', { description: errorText(error) });
    } finally {
      setBusyAction(null);
    }
  };

  const saveRename = async (device: ShareDevice) => {
    const name = editingName.trim();
    if (!name) {
      toast.error('设备名称不能为空');
      return;
    }
    setBusyAction(`rename:${device.id}`);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const updated = await invoke<ShareDevice>('rename_share_device', {
        id: device.id,
        name,
      });
      setDevices((current) =>
        current.map((item) => (item.id === updated.id ? updated : item)),
      );
      setEditingId(null);
      setEditingName('');
      toast.success('设备名称已更新');
    } catch (error) {
      toast.error('重命名失败', { description: errorText(error) });
    } finally {
      setBusyAction(null);
    }
  };

  const rotateDevice = async (device: ShareDevice) => {
    if (busyAction) return;
    setBusyAction(`rotate:${device.id}`);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const updated = await invoke<ShareDevice>('rotate_share_device_token', {
        id: device.id,
      });
      setDevices((current) =>
        current.map((item) => (item.id === updated.id ? updated : item)),
      );
      setSelectedId(updated.id);
      toast.success(`已刷新「${updated.name}」的访问令牌`, {
        description: '旧令牌已立即失效，已记住该令牌的设备需要重新扫码或输入新令牌。',
      });
    } catch (error) {
      toast.error('刷新令牌失败', { description: errorText(error) });
    } finally {
      setBusyAction(null);
    }
  };

  const revokeDevice = async (device: ShareDevice) => {
    if (busyAction) return;
    setBusyAction(`revoke:${device.id}`);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('revoke_share_device', { id: device.id });
      setDevices((current) => current.filter((item) => item.id !== device.id));
      setConfirmRevokeId(null);
      const remaining = devices.filter((item) => item.id !== device.id);
      setSelectedId((current) =>
        current === device.id ? remaining[0]?.id ?? null : current,
      );
      toast.success(`已吊销设备「${device.name}」`, {
        description: '该设备的访问令牌已立即失效。',
      });
    } catch (error) {
      toast.error('吊销设备失败', { description: errorText(error) });
    } finally {
      setBusyAction(null);
    }
  };

  const toggleShare = async () => {
    if (busyAction || !desktop) return;
    setBusyAction('share');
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
      toast.error('切换网络共享失败', { description: errorText(error) });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <section id="devices" className="scroll-mt-4 space-y-4">
      <Link to="/groups" className="flex items-center justify-between gap-2 rounded-lg border bg-card px-4 py-3 text-sm hover:border-accent">
        <span>使用共享组，让同一设备访问多台服务器</span>
        <span className="shrink-0 text-accent">打开共享组 →</span>
      </Link>
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-4 py-3">
          <div className="flex items-start gap-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
              <KeyRound size={15} aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-foreground">授权设备</h2>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                每台设备使用独立令牌。手机和电脑可扫码配对，电视需先发起申请，再在这里核对并批准。
              </p>
            </div>
          </div>
          {desktop ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void load(true)}
              disabled={loading || Boolean(busyAction)}
            >
              <RefreshCw size={13} aria-hidden="true" />
              刷新
            </Button>
          ) : null}
        </div>

        {!desktop ? (
          <div className="space-y-2 p-4 text-xs leading-relaxed text-muted-foreground">
            <div className="flex items-center gap-2">
              <StatusPill tone="neutral" dot>
                仅桌面端
              </StatusPill>
              <span>授权设备与二维码管理在桌面端设置中提供。</span>
            </div>
            <p>
              Web / 独立服务模式仍使用启动参数{' '}
              <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                --token
              </code>{' '}
              或环境变量 <code className="font-mono text-[11px]">MERIDIAN_TOKEN</code>{' '}
              设置统一访问令牌。
            </p>
          </div>
        ) : loading && !shareState ? (
          <div className="flex items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
            <Spinner size={15} />
            正在读取授权设备…
          </div>
        ) : loadError ? (
          <div className="space-y-2 p-4 text-xs">
            <p className="text-danger">读取授权设备失败：{loadError}</p>
            <Button variant="secondary" size="sm" onClick={() => void load(true)}>
              重试
            </Button>
          </div>
        ) : (
          <div className="space-y-4 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <StatusPill tone={shareState?.enabled ? 'success' : 'neutral'} dot>
                  {shareState?.enabled ? '局域网共享已开启' : '局域网共享未开启'}
                </StatusPill>
                <span className="text-[11px] text-muted-foreground">
                  {shareState?.enabled
                    ? `启动时自动开启 · 端口 ${shareState.port} · 可用地址 ${shareUrls.length} 个`
                    : (shareState?.error || '手动关闭后，下次启动仍保持关闭。开启后可扫码或接收设备申请。')}
                </span>
              </div>
              <Button
                variant={shareState?.enabled ? 'secondary' : 'primary'}
                size="sm"
                loading={busyAction === 'share'}
                disabled={Boolean(busyAction) && busyAction !== 'share'}
                onClick={() => void toggleShare()}
              >
                {busyAction !== 'share' ? (
                  shareState?.enabled ? (
                    <WifiOff size={13} aria-hidden="true" />
                  ) : (
                    <Wifi size={13} aria-hidden="true" />
                  )
                ) : null}
                {shareState?.enabled ? '关闭网络共享' : '开启网络共享'}
              </Button>
            </div>

            <DirectoryGroups devices={devices} reload={load} />
            {shareState?.enabled && (
              <DevicePairRequests
                address={activeShareUrl}
                disabled={Boolean(busyAction) || creating}
                onApproved={(device) => {
                  setDevices((current) => [...current.filter((item) => item.id !== device.id), device]);
                  setSelectedId(device.id);
                }}
              />
            )}

            <form
              className="flex flex-col gap-2 sm:flex-row"
              onSubmit={(event) => {
                event.preventDefault();
                void createDevice();
              }}
            >
              <Input
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="设备名称（可选，例如：我的手机）"
                aria-label="新设备名称"
                maxLength={48}
                disabled={creating}
                className="h-9 flex-1 text-xs"
              />
              <Button
                type="submit"
                variant="primary"
                size="md"
                loading={creating}
                disabled={Boolean(busyAction)}
              >
                {!creating ? <Plus size={14} aria-hidden="true" /> : null}
                添加设备
              </Button>
            </form>

            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
              <div className="min-w-0 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-medium text-foreground">
                    已授权设备
                    <span className="ml-1.5 tabular-nums text-muted-foreground">
                      {devices.length}
                    </span>
                  </h3>
                  <span className="text-[10px] text-muted-foreground">
                    已配对设备会记住令牌
                  </span>
                </div>
                {devices.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border px-4 py-8 text-center">
                    <span className="flex size-9 items-center justify-center rounded-full border border-border bg-muted text-muted-foreground">
                      <Smartphone size={16} aria-hidden="true" />
                    </span>
                    <div className="text-xs font-medium text-foreground">还没有授权设备</div>
                    <p className="max-w-xs text-[11px] leading-relaxed text-muted-foreground">
                      在上方输入设备名称并点击「添加设备」，即可生成该设备专属令牌与配对二维码。
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                    {devices.map((device) => {
                      const selected = selectedDevice?.id === device.id;
                      const editing = editingId === device.id;
                      const confirming = confirmRevokeId === device.id;
                      const rotating = busyAction === `rotate:${device.id}`;
                      const renaming = busyAction === `rename:${device.id}`;
                      const revoking = busyAction === `revoke:${device.id}`;
                      return (
                        <div
                          key={device.id}
                          className={cn(
                            'space-y-2 p-3 transition-colors',
                            selected ? 'bg-accent-soft/35' : 'hover:bg-muted/30',
                          )}
                        >
                          <div className="flex items-start gap-2">
                            {editing ? (
                              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                                <Input
                                  value={editingName}
                                  onChange={(event) => setEditingName(event.target.value)}
                                  maxLength={48}
                                  autoFocus
                                  disabled={renaming}
                                  aria-label={`重命名设备 ${device.name}`}
                                  className="h-8 min-w-0 flex-1 text-xs"
                                  onKeyDown={(event) => {
                                    if (event.key === 'Enter') {
                                      event.preventDefault();
                                      void saveRename(device);
                                    }
                                    if (event.key === 'Escape') {
                                      setEditingId(null);
                                      setEditingName('');
                                    }
                                  }}
                                />
                                <IconButton
                                  label="保存设备名称"
                                  size="sm"
                                  disabled={renaming}
                                  onClick={() => void saveRename(device)}
                                >
                                  {renaming ? <Spinner size={13} /> : <Check size={14} />}
                                </IconButton>
                                <IconButton
                                  label="取消重命名"
                                  size="sm"
                                  disabled={renaming}
                                  onClick={() => {
                                    setEditingId(null);
                                    setEditingName('');
                                  }}
                                >
                                  <X size={14} />
                                </IconButton>
                              </div>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => setSelectedId(device.id)}
                                  className="flex min-w-0 flex-1 items-start gap-2.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                                >
                                  <span
                                    className={cn(
                                      'mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border',
                                      selected
                                        ? 'border-accent/30 bg-card text-accent'
                                        : 'border-border bg-muted text-muted-foreground',
                                    )}
                                  >
                                    <Smartphone size={15} aria-hidden="true" />
                                  </span>
                                  <span className="min-w-0 flex-1">
                                    <span className="flex items-center gap-1.5">
                                      <span
                                        className="truncate text-sm font-medium text-foreground"
                                        title={device.name}
                                      >
                                        {device.name}
                                      </span>
                                      <span className={device.access.mode === 'host' ? 'text-danger' : 'text-muted-foreground'}>
                                        {accessLabel(device.access)}
                                      </span>
                                      {selected ? (
                                        <span className="shrink-0 rounded-sm border border-accent/25 bg-card px-1.5 py-0.5 text-[10px] leading-none text-accent">
                                          当前
                                        </span>
                                      ) : null}
                                    </span>
                                    <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                                      添加于 {formatShortDate(device.createdAt)} ·{' '}
                                      {device.lastUsedAt
                                        ? `最近使用 ${formatRelative(device.lastUsedAt)}`
                                        : '尚未使用'}{' '}
                                      · {device.token.slice(0, 8)}…
                                    </span>
                                  </span>
                                </button>
                                <div className="flex shrink-0 items-center gap-0.5">
                                  {confirming ? (
                                    <>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 px-2 text-[11px] text-danger"
                                        loading={revoking}
                                        onClick={() => void revokeDevice(device)}
                                      >
                                        确认吊销
                                      </Button>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 px-2 text-[11px]"
                                        disabled={revoking}
                                        onClick={() => setConfirmRevokeId(null)}
                                      >
                                        取消
                                      </Button>
                                    </>
                                  ) : (
                                    <>
                                      <IconButton
                                        label={`重命名设备 ${device.name}`}
                                        size="sm"
                                        disabled={Boolean(busyAction)}
                                        onClick={() => {
                                          setEditingId(device.id);
                                          setEditingName(device.name);
                                          setConfirmRevokeId(null);
                                        }}
                                      >
                                        <Pencil size={13} aria-hidden="true" />
                                      </IconButton>
                                      <IconButton
                                        label={`刷新设备 ${device.name} 的令牌`}
                                        title="刷新令牌（旧令牌立即失效）"
                                        size="sm"
                                        disabled={Boolean(busyAction)}
                                        onClick={() => void rotateDevice(device)}
                                      >
                                        {rotating ? (
                                          <Spinner size={13} />
                                        ) : (
                                          <RefreshCw size={13} aria-hidden="true" />
                                        )}
                                      </IconButton>
                                      <IconButton
                                        label={`吊销设备 ${device.name}`}
                                        title="吊销设备"
                                        size="sm"
                                        disabled={Boolean(busyAction)}
                                        onClick={() => {
                                          setConfirmRevokeId(device.id);
                                          setEditingId(null);
                                        }}
                                      >
                                        <Trash2 size={13} aria-hidden="true" />
                                      </IconButton>
                                    </>
                                  )}
                                </div>
                              </>
                            )}
                          </div>
                          {!editing && confirming ? (
                            <p className="ml-10 rounded-md border border-danger/20 bg-danger-soft px-2.5 py-1.5 text-[11px] leading-relaxed text-danger">
                              吊销后该设备立即失去访问权限；需要重新添加设备并扫码配对，无法恢复旧令牌。
                            </p>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="min-w-0">
                {selectedDevice ? (
                  <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-foreground">
                          设备配对二维码
                        </div>
                        <div
                          className="truncate text-[11px] text-muted-foreground"
                          title={selectedDevice.name}
                        >
                          {selectedDevice.name}
                        </div>
                      </div>
                      <StatusPill
                        tone={shareState?.enabled && activeShareUrl ? 'success' : 'neutral'}
                        dot
                      >
                        {shareState?.enabled && activeShareUrl ? '可扫码' : '待开启共享'}
                      </StatusPill>
                    </div>

                    <DeviceAccessEditor
                      key={selectedDevice.id + JSON.stringify(selectedDevice.access)}
                      device={selectedDevice} disabled={!!busyAction || loading} reload={load}
                    />
                    {selectedDevice.access.mode !== 'host' && <fieldset className="space-y-2 rounded-lg border border-border p-3 text-xs">
                      <legend className="px-1 font-medium">设备权限</legend>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium">
                          {selectedDevice.permissions.write
                            ? selectedDevice.permissions.delete ? '文件可增删' : '文件可写入' : '文件只读'}
                        </span>
                        <Button size="sm" variant="secondary" disabled={!!busyAction}
                          onClick={() => void updatePermission(selectedDevice, 'files', !selectedDevice.permissions.delete)}>
                          {selectedDevice.permissions.delete ? '设为文件只读' : '允许文件增删'}
                        </Button>
                      </div>
                      <p className="leading-relaxed text-muted-foreground">新设备默认只读。允许增删会同时开放上传、编辑、重命名和删除，请仅授权可信设备。</p>
                      {([['write', '上传、新建、编辑和重命名'], ['delete', '删除文件和文件夹'],
                        ['downloads', '管理解析、下载和历史'], ['clipboard', '读写共享剪贴板']] as const)
                        .filter(([key]) => (key !== 'downloads' || __DOWNLOADS__) && (key !== 'clipboard' || __CLIPBOARD__)
                          && (selectedDevice.access.mode !== 'directories' || key === 'write' || key === 'delete'))
                        .map(([key, label]) => (
                        <label key={key} className="flex items-center gap-2">
                          <input type="checkbox" checked={selectedDevice.permissions[key]}
                            disabled={!!busyAction || (key === 'delete' && !selectedDevice.permissions.write)}
                            onChange={(e) => void updatePermission(selectedDevice, key, e.target.checked)} />
                          {label}
                        </label>
                      ))}
                    </fieldset>}
                    {shareState?.enabled && activeShareUrl ? (
                      <>
                        <div className="mx-auto w-fit rounded-lg border border-border bg-white p-2.5 shadow-xs">
                          {pairingUrl ? <QRCodeSVG
                            value={pairingUrl}
                            size={176}
                            level="M"
                            bgColor="#ffffff"
                            fgColor="#111317"
                          /> : <span className="text-xs text-black">{pairingError || "正在生成…"}</span>}
                        </div>
                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                          用手机扫码配对并记住此设备。二维码 5 分钟内有效，仅可使用一次。
                        </p>
                        {shareUrls.length > 1 ? (
                          <div className="space-y-1">
                            <span className="text-[11px] text-muted-foreground">
                              二维码使用的局域网地址
                            </span>
                            <Select
                              value={String(activeShareIndex)}
                              onValueChange={(value) => setShareUrlIndex(Number(value))}
                              options={shareUrlOptions}
                              ariaLabel="二维码使用的局域网地址"
                              size="sm"
                              className="w-full"
                            />
                          </div>
                        ) : null}
                        <div className="space-y-1">
                          <span className="text-[11px] text-muted-foreground">
                            设备专属令牌
                          </span>
                          <div className="flex items-start gap-1.5 rounded-md border border-border bg-card px-2 py-1.5">
                            <code className="min-w-0 flex-1 break-all font-mono text-[10px] leading-relaxed text-foreground">
                              ••••••••
                            </code>
                            <IconButton
                              label="复制设备令牌"
                              size="sm"
                              onClick={() =>
                                copyWithToast(
                                  selectedDevice.token,
                                  '已复制设备令牌',
                                  selectedDevice.name,
                                )
                              }
                            >
                              <Copy size={13} aria-hidden="true" />
                            </IconButton>
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <Button size="sm" onClick={renew}>重新生成二维码</Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={!pairingUrl}
                            onClick={() =>
                              copyWithToast(pairingUrl, '已复制配对链接', activeShareUrl)
                            }
                          >
                            <Copy size={13} aria-hidden="true" />
                            复制配对链接
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            loading={busyAction === `rotate:${selectedDevice.id}`}
                            disabled={Boolean(busyAction)}
                            onClick={() => void rotateDevice(selectedDevice)}
                          >
                            <RefreshCw size={13} aria-hidden="true" />
                            刷新令牌
                          </Button>
                        </div>
                        <p className="text-[10px] leading-relaxed text-muted-foreground">
                          配对链接只发给对应设备。重新生成后旧码失效，已配对设备不受影响。
                        </p>
                      </>
                    ) : (
                      <>
                        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border px-3 py-6 text-center">
                          <span className="flex size-9 items-center justify-center rounded-full border border-border bg-card text-muted-foreground">
                            {shareState?.enabled ? (
                              <WifiOff size={16} aria-hidden="true" />
                            ) : (
                              <Wifi size={16} aria-hidden="true" />
                            )}
                          </span>
                          <div className="text-xs font-medium text-foreground">
                            {shareState?.enabled
                              ? '未检测到可用的局域网 IPv4 地址'
                              : '局域网共享尚未开启'}
                          </div>
                          <p className="text-[11px] leading-relaxed text-muted-foreground">
                            {shareState?.enabled
                              ? '请检查 Wi-Fi 或 VPN 后刷新地址。'
                              : '开启后即可生成一次性配对二维码。'}
                          </p>
                          {!shareState?.enabled ? (
                            <Button
                              variant="primary"
                              size="sm"
                              loading={busyAction === 'share'}
                              onClick={() => void toggleShare()}
                            >
                              <Wifi size={13} aria-hidden="true" />
                              开启网络共享
                            </Button>
                          ) : null}
                        </div>
                        <div className="space-y-1">
                          <span className="text-[11px] text-muted-foreground">
                            设备专属令牌
                          </span>
                          <div className="flex items-start gap-1.5 rounded-md border border-border bg-card px-2 py-1.5">
                            <code className="min-w-0 flex-1 break-all font-mono text-[10px] leading-relaxed text-foreground">
                              ••••••••
                            </code>
                            <IconButton
                              label="复制设备令牌"
                              size="sm"
                              onClick={() =>
                                copyWithToast(
                                  selectedDevice.token,
                                  '已复制设备令牌',
                                  selectedDevice.name,
                                )
                              }
                            >
                              <Copy size={13} aria-hidden="true" />
                            </IconButton>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="flex h-full min-h-[220px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border px-4 py-6 text-center text-muted-foreground">
                    <Smartphone size={18} aria-hidden="true" />
                    <p className="text-[11px] leading-relaxed">
                      添加设备后，这里会显示该设备专属的配对二维码和访问令牌。
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </Card>

      <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
        <strong className="font-medium text-foreground">安全提示：</strong>
        每台设备使用独立令牌，刷新令牌或吊销设备会立即使对应旧令牌失效，不影响其他设备；本机界面使用每次启动随机的回环令牌，桌面端重启后设备令牌仍然有效。
      </div>
    </section>
  );
}
