import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { invoke } from '@tauri-apps/api/core';
import { Tv } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import type { DevicePermissions, ShareDevice } from '../../lib/types';
import { admin, message, rules, summary, type Group } from './model';
import { AccessPicker, accessLabel, canGrant, initialAccess } from './DeviceAccess';

interface Pending {
  id: string;
  name: string;
  address: string;
  code: string;
  expiresIn: number;
}

interface Props {
  address: string | null;
  groups?: Group[];
  disabled: boolean;
  onApproved: (device: ShareDevice) => void;
}

const readOnly: DevicePermissions = { write: false, delete: false, downloads: false, clipboard: false };

export function DevicePairRequests({ address, groups, disabled, onApproved }: Props) {
  const { data: requests = [], error, refetch } = useQuery({
    queryKey: ['pair-requests'],
    queryFn: () => invoke<Pending[]>('list_pair_requests'),
    networkMode: 'always',
    refetchInterval: query => query.state.data?.length ? 1000 : 15_000,
    refetchOnWindowFocus: 'always', staleTime: 0, gcTime: 0, retry: false,
  });
  const owned = useQuery({
    queryKey: ['pairing-groups'],
    enabled: groups === undefined && requests.length > 0,
    queryFn: async () => (await admin<{ groups: Group[] }>('list')).groups,
    networkMode: 'always', gcTime: 0, retry: false,
  });
  return (
    <section aria-label="设备接入申请" className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="flex items-center gap-1.5 text-sm font-medium">
          <Tv size={16} aria-hidden="true" />
          设备接入申请{requests.length > 0 && `（${requests.length}）`}
        </h3>
        {address && <bdi className="break-all text-muted-foreground">{address}</bdi>}
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => void refetch()}>刷新申请</Button>
      </div>
      <p role="status" className="leading-relaxed text-muted-foreground">
        {error ? '暂时无法读取申请，请检查网络共享是否开启。' : requests.length
          ? '请与接入端核对六位数字。名称由对方填写，数字不一致请拒绝。'
          : '电视在「服务器」选择这台电脑并申请配对。手机用浏览器打开上面的地址，点「申请访问」。'}
      </p>
      {requests.length > 0 && (
        <ul className="divide-y">
          {requests.map(request => (
            <Decision key={request.id} request={request} disabled={disabled}
              groups={groups ?? owned.data ?? []} onApproved={onApproved}
              refresh={() => void refetch()} />
          ))}
        </ul>
      )}
      {requests.length > 0 && groups === undefined && owned.isError && (
        <p className="text-warning">未能读取共享组，仍可仅授权本机。</p>
      )}
    </section>
  );
}

function Decision({ request, disabled, groups, onApproved, refresh }: Omit<Props, 'address' | 'groups'> & {
  request: Pending; groups: Group[]; refresh: () => void;
}) {
  const [groupId, setGroupId] = useState('');
  const [access, setAccess] = useState(initialAccess);
  const [confirmed, confirm] = useState(false);
  const [permissions, setPermissions] = useState(readOnly);
  const [busy, setBusy] = useState(false);
  const group = groups.find(item => item.id === groupId);
  const extended = Object.values(permissions).some(Boolean);
  const { id, code, address, name, expiresIn } = request;

  async function decide(approve: boolean) {
    if (busy || disabled || (approve && !canGrant(access, confirmed))) return;
    setBusy(true);
    try {
      if (approve) {
        const device = await invoke<ShareDevice>('approve_pair_request', {
          id, groupId: groupId || null, permissions, access,
        });
        onApproved(device);
        toast.success(`已批准「${name}」`, {
          description: (group ? '已加入「' + group.name + '」 · ' : '') + accessLabel(device.access)
            + (access.mode === 'host' ? '' : ' · ' + summary(device.permissions)),
        });
      } else {
        await invoke('reject_pair_request', { id });
        toast.success('已拒绝接入申请');
      }
    } catch (err) {
      toast.error('处理接入申请失败', { description: message(err) });
    } finally {
      setBusy(false);
      refresh();
    }
  }

  return (
    <li className="space-y-3 border-t py-3 last:pb-1">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <strong className="font-mono text-2xl tracking-wider text-accent">{code.slice(0, 3)} {code.slice(3)}</strong>
        <div className="min-w-0 flex-1">
          <bdi className="block truncate text-sm font-medium">{name}</bdi>
          <span className="text-muted-foreground">{address}</span>
        </div>
        <span className="tabular-nums text-muted-foreground">
          剩余 {Math.floor(expiresIn / 60)}:{String(expiresIn % 60).padStart(2, '0')}
        </span>
      </div>
      <AccessPicker value={access} confirmed={confirmed} confirm={confirm} disabled={busy || disabled}
        change={next => { setAccess(next); setGroupId(''); setPermissions(readOnly); }} />
      <fieldset disabled={busy || disabled} className="flex min-w-0 flex-wrap items-center gap-3">
        {access.mode !== 'directories' && (groups.length > 0 || groupId !== '') && (
          <select aria-label={`${name} 的访问范围`} className="h-8 max-w-full rounded-md border bg-card px-2"
            value={groupId} onChange={e => setGroupId(e.target.value)}>
            <option value="">仅本机</option>
            {groupId && !group && <option disabled value={groupId}>共享组已移除</option>}
            {groups.map(item => <option key={item.id} value={item.id}>本机及共享组 · {item.name}</option>)}
          </select>
        )}
        {groupId && !group && <span className="text-warning">请重新选择访问范围</span>}
        {access.mode !== 'host' && <details className="min-w-0">
          <summary className="cursor-pointer text-accent">{summary(permissions)} · 调整权限</summary>
          <div className="mt-2 flex flex-wrap gap-3">
            {(Object.keys(rules) as (keyof DevicePermissions)[])
              .filter(key => access.mode !== 'directories' || key === 'write' || key === 'delete').map(key => (
              <label key={key} className="flex items-center gap-1.5">
                <input type="checkbox" className="accent-[color:var(--accent)]"
                  checked={permissions[key]} disabled={key === 'delete' && !permissions.write}
                  onChange={e => {
                    const next = { ...permissions, [key]: e.target.checked };
                    if (!next.write) next.delete = false;
                    setPermissions(next);
                  }} />
                {rules[key]}
              </label>
            ))}
          </div>
        </details>}
        <div className="ml-auto flex gap-2">
          <Button size="sm" disabled={busy || disabled} onClick={() => void decide(false)}>拒绝</Button>
          <Button variant={access.mode === 'host' ? 'destructive' : 'primary'} size="sm"
            disabled={busy || disabled || (!!groupId && !group) || !canGrant(access, confirmed)}
            onClick={() => void decide(true)}>{access.mode === 'host' ? '批准主机级访问' : extended ? '批准所选权限' : '批准只读访问'}</Button>
        </div>
      </fieldset>
    </li>
  );
}
