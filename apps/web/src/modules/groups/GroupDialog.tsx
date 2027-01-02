import { useState } from 'react';
import { usePairing } from '../../hooks/usePairing';
import { Link } from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';
import { Copy, Plus } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogBody,
  DialogFooter,
} from '../../components/ui/dialog';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Switch } from '../../components/ui/switch';
import { copyText } from '../../lib/utils';
import type { DevicePermissions, ShareDevice } from '../../lib/types';
import {
  admin,
  summary,
  rules,
  message,
  type Invitation,
  type Group,
  type LinkInfo,
  type Panel,
  type Peer,
} from './model';

export type Action =
  | { kind: 'edit'; group?: Group }
  | { kind: 'remove' | 'invite'; group: Group }
  | { kind: 'join' }
  | { kind: 'device'; device: ShareDevice }
  | { kind: 'limits' | 'leave'; link: LinkInfo }
  | { kind: 'detach'; server: Peer }
  | { kind: 'server'; server?: Peer; group: Group };

async function copy(value: string) {
  if (await copyText(value)) toast.success('已复制，请仅发送给受信任的设备');
  else toast.error('复制失败，请手动复制');
}

export default function GroupDialog({
  action: a,
  panel,
  close,
  done,
}: {
  action: Action;
  panel: Panel;
  close: () => void;
  done: (id?: string) => void;
}) {
  const group = 'group' in a ? a.group : undefined;
  const [name, setName] = useState(group?.name ?? '');
  const [host, setHost] = useState(group?.host ?? '组主机');
  const [members, setMembers] = useState(group?.members ?? []);
  const [devices, setDevices] = useState(panel.devices);
  const [deviceName, setDeviceName] = useState('');
  const [invite, setInvite] = useState('');
  const [invitation, setInvitation] = useState<Invitation>();
  const [limits, setLimits] = useState<DevicePermissions | undefined>(
    a.kind === 'limits' ? a.link.limits : undefined,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const urls = panel.share?.urls ?? [];
  const [origin, setOrigin] = useState(urls[0]?.replace(/\/+$/, '') ?? '');
  const title = {
    edit: group ? '管理共享组' : '新建共享组',
    remove: '解散共享组',
    invite: '邀请另一台电脑提供文件',
    join: '本机加入共享组',
    limits: '本机共享权限',
    leave: '退出共享组',
    device: '配对成员设备',
    detach: '移除服务器',
    server: '服务器信息',
  }[a.kind];
  const danger = ['remove', 'detach', 'leave'].includes(a.kind);
  const [actionLabel, description] = {
    edit: [
      group ? '保存更改' : '创建共享组',
      '已授权的成员可以访问组主机，以及现在和以后加入的服务器。',
    ],
    remove: ['解散共享组', '此操作撤销组内跨服务器访问，保留原先的单设备配对与文件。'],
    invite: [
      invitation ? '完成' : '生成邀请码',
      '在另一台电脑打开 Meridian → 共享组 → 本机作为服务器加入，粘贴邀请码。',
    ],
    join: ['确认加入', '只加入受信任的组。组主机可授权成员浏览本机共享目录，写入等权限默认关闭。'],
    limits: [
      '保存权限',
      '成员实际权限取设备授权与本机允许项的交集，所有成员都可浏览本机共享目录。',
    ],
    leave: ['退出共享组', '本机停止接受该组授权。已保存的文件和独立配对保持不变。'],
    detach: ['移除服务器', '组成员将无法再通过本组访问此服务器，独立授权保持不变。'],
    device: ['完成', '使用目标设备扫描二维码，首次配对后从共享组切换服务器。'],
    server: ['完成', '从成员设备进入共享组，点击服务器即可访问。'],
  }[a.kind];
  async function add() {
    if (busy || !deviceName.trim()) return;
    setBusy(true);
    setError('');
    try {
      const d = await invoke<ShareDevice>('create_share_device', { name: deviceName.trim() });
      setDevices((old) => [...old, d]);
      setMembers((old) => [...old, d.id]);
      setDeviceName('');
      toast.success('已新建独立授权设备，保存组后可扫码');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function submit() {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      switch (a.kind) {
        case 'edit': {
          if (!name.trim() || !host.trim()) throw Error('请填写组名和组主机名称');
          const id = await admin<string>('save', { id: group?.id ?? null, name, host, members });
          toast.success(group ? '共享组已更新' : '共享组已创建');
          done(id);
          return;
        }
        case 'invite':
          if (invitation) {
            done();
            return;
          }
          setInvitation(await admin<Invitation>('invite', { origin, id: a.group.id }));
          return;
        case 'join':
          if (!invite.trim() || !name.trim()) throw Error('请填写邀请码和本机名称');
          await admin('join', { origin, invite: invite.trim(), name });
          toast.success('已加入共享组，本机初始仅允许浏览');
          break;
        case 'limits':
          await admin('limits', { id: a.link.id, limits });
          toast.success('本机权限已更新');
          break;
        case 'leave': {
          const notified = await admin<boolean>('leave', { id: a.link.id });
          if (!notified) toast.info('已在本机退出。组主机未响应，请组管理员移除旧节点。');
          else toast.success('已退出共享组');
          break;
        }
        case 'remove':
          await admin('remove', { id: a.group.id });
          toast.success('已解散共享组');
          break;
        case 'detach':
          await admin('detach', { id: a.server.id });
          toast.success('已移除服务器');
          break;
        default:
          close();
          return;
      }
      done();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const needsNetwork = ['device', 'invite', 'join'].includes(a.kind);
  const { url, renew, error: pairError } = usePairing(a.kind === 'device' ? a.device : null, origin, true);
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <div>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="mt-1 text-xs">{description}</DialogDescription>
          </div>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {a.kind === 'edit' && (
            <>
              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1.5 text-xs font-medium">
                  共享组名称
                  <Input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={40}
                    placeholder="例如 家庭空间"
                  />
                </label>
                <label className="space-y-1.5 text-xs font-medium">
                  组主机名称
                  <Input
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    maxLength={40}
                    placeholder="例如 书房电脑"
                  />
                </label>
              </div>
              <section>
                <div className="mb-2 flex items-center justify-between text-xs">
                  <span className="font-medium">成员设备 · 已选 {members.length} 台</span>
                  <Link to="/settings#devices" className="text-accent">
                    管理设备权限
                  </Link>
                </div>
                <div className="max-h-56 divide-y overflow-y-auto rounded-lg border">
                  {!devices.length && (
                    <p className="px-3 py-5 text-center text-xs text-muted-foreground">
                      还没有授权设备，可以在下方新建。
                    </p>
                  )}
                  {devices.map((device) => (
                    <label
                      key={device.id}
                      className="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-muted"
                    >
                      <input
                        type="checkbox"
                        className="size-4 accent-accent"
                        checked={members.includes(device.id)}
                        disabled={device.access.mode === 'directories' && !members.includes(device.id)}
                        onChange={(e) =>
                          setMembers(
                            e.target.checked
                              ? [...members, device.id]
                              : members.filter((id) => id !== device.id),
                          )
                        }
                      />
                      <span className="min-w-0 flex-1 truncate">{device.name}</span>
                      <span className="max-w-1/2 truncate text-xs text-muted-foreground">
                        {device.access.mode === 'directories' ? '目录组限定 · 跨机暂停' : summary(device.permissions)}
                      </span>
                    </label>
                  ))}
                </div>
                <div className="mt-3 flex gap-2">
                  <Input
                    placeholder="新授权设备名称"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void add();
                    }}
                  />
                  <Button disabled={busy || !deviceName.trim()} onClick={() => void add()}>
                    <Plus size={14} />
                    授权并选中
                  </Button>
                </div>
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                  授权设备会单独保存。移出组后，该设备仍可访问组主机。如需彻底停用，请在授权设备中吊销。
                </p>
              </section>
            </>
          )}
          {needsNetwork &&
            (!origin ? (
              <Link
                className="block rounded-md bg-warning-soft p-3 text-sm text-warning"
                to="/settings#workspace"
              >
                请先开启网络共享并连接局域网 →
              </Link>
            ) : (
              <label className="block text-xs font-medium">
                本机共享地址
                <select
                  aria-label="本机共享地址"
                  className="mt-1.5 block h-9 w-full rounded-md border bg-card px-3 text-sm"
                  disabled={!!invitation}
                  value={origin}
                  onChange={(e) => setOrigin(e.target.value)}
                >
                  {urls.map((u) => (
                    <option value={u.replace(/\/+$/, '')} key={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          {a.kind === 'join' && (
            <>
              <label className="block space-y-1.5 text-xs font-medium">
                本机服务器名称
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如 家庭存储"
                />
              </label>
              <label className="block text-xs font-medium">
                服务器邀请码
                <textarea
                  className="mt-1.5 block w-full rounded-md border bg-card p-3 font-mono text-xs break-all"
                  rows={4}
                  value={invite}
                  onChange={(e) => setInvite(e.target.value)}
                  placeholder="粘贴组主机生成的完整邀请码"
                />
              </label>
            </>
          )}
          {a.kind === 'invite' && (
            <div className="space-y-3">
              <p className="font-medium">{a.group.name}</p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                仅供另一台电脑粘贴到「本机作为服务器加入」。电视和手机请直接申请配对，无需邀请码。
              </p>
              {invitation ? (
                <>
                  <textarea
                    aria-label="服务器邀请码"
                    className="w-full rounded-md border bg-muted p-3 font-mono text-xs break-all"
                    value={invitation.code}
                    rows={4}
                    readOnly
                  />
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">
                      仅一次有效 · {new Date(invitation.expiresAt).toLocaleTimeString()} 到期
                    </span>
                    <Button size="sm" onClick={() => void copy(invitation.code)}>
                      <Copy size={13} />
                      复制服务器邀请
                    </Button>
                  </div>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">
                  邀请码 10 分钟内有效，仅限一台服务器使用。生成新邀请后，旧邀请立即失效。
                </p>
              )}
            </div>
          )}
          {a.kind === 'device' && origin && (
            <div className="flex flex-col items-center gap-3">
              <strong>{a.device.name}</strong>
              <div className="rounded-xl border bg-white p-4">
                {url ? <QRCodeSVG size={184} value={url} /> : <span className="text-black">{pairError || "生成中…"}</span>}
              </div>
              <p className="text-xs text-muted-foreground">
                5 分钟内有效，仅可使用一次。请勿转发。
              </p>
              <Button size="sm" onClick={renew}>重新生成二维码</Button>
              <Button size="sm" disabled={!url} onClick={() => void copy(url)}>
                <Copy size={14} />
                复制配对链接
              </Button>
            </div>
          )}
          {a.kind === 'limits' && limits && (
            <div className="divide-y rounded-lg border px-4">
              {(Object.keys(rules) as (keyof DevicePermissions)[]).map((k) => (
                <label key={k} className="flex items-center justify-between py-3">
                  {rules[k]}
                  <Switch
                    aria-label={rules[k]}
                    disabled={k === 'delete' && !limits.write}
                    checked={limits[k]}
                    onCheckedChange={(checked) =>
                      setLimits({
                        ...limits,
                        [k]: checked,
                        ...(k === 'write' && !checked ? { delete: false } : {}),
                      })
                    }
                  />
                </label>
              ))}
            </div>
          )}
          {a.kind === 'server' && (
            <div className="rounded-lg bg-muted p-4">
              <strong>{a.server?.name ?? a.group.host}</strong>
              <p className="mt-1 break-all font-mono text-xs">{a.server?.origin ?? origin}</p>
              <p className="mt-3 text-xs text-muted-foreground">
                {a.server
                  ? a.server.lastContact
                    ? '上次验证于 ' + new Date(a.server.lastContact).toLocaleString()
                    : '暂无近期验证记录'
                  : '本机负责管理组内设备授权，请保持网络共享开启。'}
              </p>
            </div>
          )}
          {danger && (
            <p className="rounded-lg bg-danger-soft p-4 font-medium text-danger">
              {a.kind === 'remove'
                ? a.group.name
                : a.kind === 'leave'
                  ? a.link.groupName
                  : a.kind === 'detach'
                    ? a.server.name
                    : ''}
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          {actionLabel !== '完成' && (
            <Button disabled={busy} onClick={close}>
              取消
            </Button>
          )}
          <Button
            variant={danger ? 'destructive' : 'primary'}
            disabled={needsNetwork && !origin && actionLabel !== '完成'}
            loading={busy}
            onClick={() => void submit()}
          >
            {actionLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
