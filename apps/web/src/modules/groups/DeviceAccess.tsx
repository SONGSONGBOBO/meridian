import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, FolderOpen, FolderPlus, X } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import type { DeviceAccess, DirectoryGroup, ShareDevice } from '../../lib/types';
import { admin, message } from './model';

const groupKey = ['directory-groups'];

function useDirectoryGroups() {
  return useQuery({
    queryKey: groupKey,
    queryFn: () => admin<DirectoryGroup[]>('directoryList'),
    networkMode: 'always', staleTime: 5000, gcTime: 0, retry: false,
  });
}

export function accessLabel(access: DeviceAccess) {
  if (access.mode === 'host') return '主机级';
  if (access.mode === 'directories') return access.groups.length ? `限定 ${access.groups.length} 个目录组` : '无可用目录';
  return '普通共享';
}

export const initialAccess = (): DeviceAccess => ({mode: 'shared'});

export function AccessPicker({ value, change, confirmed, confirm, disabled, alreadyHost }: {
  value: DeviceAccess; change: (next: DeviceAccess) => void;
  confirmed: boolean; confirm: (v: boolean) => void; disabled?: boolean; alreadyHost?: boolean;
}) {
  const groups = useDirectoryGroups();
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2 text-xs">
      <label className="flex items-center gap-3">
        <span className="shrink-0 font-medium">设备范围</span>
        <select className="h-8 min-w-0 flex-1 rounded-md border bg-card px-2"
          value={value.mode} onChange={event => {
            confirm(false);
            const mode = event.target.value;
            change(mode === 'directories' ? { mode, groups: [] } : mode === 'host' ? { mode } : initialAccess());
          }}>
          <option value="shared">普通共享</option>
          <option value="directories">只访问指定目录组</option>
          <option value="host">主机级访问 · 全部权限</option>
        </select>
      </label>
      {value.mode === 'directories' && (
        <>
          <p className="leading-relaxed text-muted-foreground">只开放所选目录及其子目录，上传和删除仍需单独授权。全局资料库、下载、剪贴板和跨服务器访问暂停。</p>
          {groups.isError ? <p role="alert">目录组读取失败，请刷新。</p> : !groups.isPending && !groups.data?.length &&
            <p className="text-warning">请先到「授权设备 → 目录组」添加目录。</p>}
          <div className="max-h-48 overflow-y-auto">
            {groups.data?.map(group => (
              <label className="flex cursor-pointer items-start gap-2 py-1.5" key={group.id}>
                <input type="checkbox" className="mt-0.5" checked={value.groups.includes(group.id)}
                  onChange={e => change({mode: 'directories', groups: e.target.checked
                    ? [...value.groups, group.id] : value.groups.filter(id => id !== group.id)})} />
                <span className="min-w-0 break-words">{group.name}
                  <span className="ml-2 text-muted-foreground">{group.paths.length} 个目录</span>
                  <span className="mt-0.5 block break-all text-[11px] text-muted-foreground">{group.paths.join(' · ')}</span>
                </span>
              </label>
            ))}
          </div>
        </>
      )}
      {value.mode === 'host' && (
        <div className="space-y-2 rounded-md bg-danger-soft p-3 leading-relaxed text-danger">
          <p><AlertTriangle className="mr-1 inline" size={14} />开放本机 Web 工作台的全部权限，包括浏览磁盘、修改设置、管理下载、共享剪贴板及删除受管文件。当前局域网使用 HTTP，仅授权可信设备，勿转发令牌或二维码。</p>
          {alreadyHost ? <p>已生效。选择其他范围并保存即可撤回主机级权限。</p> : <label className="flex items-center gap-2 font-medium">
            <input type="checkbox" checked={confirmed} onChange={e => confirm(e.target.checked)} />
            我确认授予这台设备主机级权限
          </label>}
        </div>
      )}
    </fieldset>
  );
}

export function canGrant(access: DeviceAccess, confirmed: boolean) {
  if (access.mode === 'host') return confirmed;
  return access.mode === 'shared' || access.groups.length > 0;
}

export function DeviceAccessEditor({ device, disabled, reload }: {
  device: ShareDevice; disabled: boolean; reload: () => Promise<void>;
}) {
  const [access, setAccess] = useState(device.access);
  const [confirmed, confirm] = useState(device.access.mode === 'host');
  const [busy, setBusy] = useState(false);
  const dirty = JSON.stringify(access) !== JSON.stringify(device.access);
  const client = useQueryClient();
  async function apply() {
    if (busy || !dirty || !canGrant(access, confirmed)) return;
    setBusy(true);
    try {
      await admin('deviceAccess', { id: device.id, access });
      await reload();
      void client.invalidateQueries({queryKey:['share-groups']});
      toast.success('设备访问范围已更新');
    } catch (error) {
      toast.error(message(error));
    } finally { setBusy(false); }
  }
  return (
    <div className="space-y-2 rounded-lg border bg-card p-3">
      <AccessPicker value={access} change={setAccess} confirmed={confirmed} confirm={confirm} disabled={disabled || busy} alreadyHost={device.access.mode === 'host'} />
      {dirty && (
        <div className="flex items-center justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => {setAccess(device.access);confirm(device.access.mode === 'host');}}>取消</Button>
          <Button size="sm" variant={access.mode === 'host' ? 'destructive' : 'primary'} loading={busy}
            disabled={disabled || !canGrant(access, confirmed)} onClick={() => void apply()}>保存访问范围</Button>
        </div>
      )}
    </div>
  );
}

export function DirectoryGroups({ devices, reload }: { devices: ShareDevice[]; reload: () => Promise<void> }) {
  const query = useDirectoryGroups();
  const client = useQueryClient();
  const [draft, edit] = useState<DirectoryGroup>();
  const [path, setPath] = useState('');
  const [remove, setRemove] = useState('');
  const [busy, setBusy] = useState(false);
  function begin(item?: DirectoryGroup) {
    edit(item);
    setPath('');
    setRemove('');
  }
  function append(raw: string) {
    const dir = raw.trim();
    if (!draft || !dir) return;
    if (draft.paths.includes(dir)) return toast.error('该目录已添加');
    edit({...draft, paths: [...draft.paths, dir]});
    setPath('');
  }
  async function pick() {
    setBusy(true);
    try { append(await invoke<string>('pick_remote_root_folder')); }
    catch (e) { if (message(e) !== 'cancelled') toast.error(message(e)); }
    finally { setBusy(false); }
  }
  async function save(item: DirectoryGroup, deleting = false) {
    setBusy(true);
    try {
      if (deleting) await admin('deleteDirectory', { id: item.id });
      else await admin('saveDirectory', { id: item.id || null, name: item.name.trim(),
        paths: path.trim() ? [...item.paths, path.trim()] : item.paths });
      begin();
      await Promise.all([query.refetch(), reload(), client.invalidateQueries({ queryKey:['share-groups'] })]);
      toast.success(deleting ? '目录组已移除，磁盘文件已保留' : '目录组已保存');
    } catch (e) { toast.error(message(e)); }
    finally { setBusy(false); }
  }
  return (
    <section aria-label="目录组" className="space-y-2 border-y py-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <FolderOpen size={16} className="text-accent" />
        <h3 className="text-sm font-medium">目录组</h3>
        <span className="text-muted-foreground">组合不同位置的文件夹，再为设备指定范围。</span>
        <Button className="ml-auto" size="sm" disabled={busy || !!draft}
          onClick={() => begin({id:'',name:'',paths:[]})}><FolderPlus size={14}/>新建目录组</Button>
      </div>
      {query.isError && <Button size="sm" onClick={() => void query.refetch()}>重新读取目录组</Button>}
      {query.data?.map(group => {
        const count = devices.filter(d => d.access.mode === 'directories' && d.access.groups.includes(group.id)).length;
        return (
          <div key={group.id} className="flex flex-wrap items-center gap-2 py-1">
            <div className="min-w-0 flex-1">
              <span className="font-medium">{group.name}</span>
              <span className="ml-2 text-muted-foreground">{group.paths.length} 个目录 · {count} 台设备</span>
              <p className="mt-1 break-all text-muted-foreground">{group.paths.join(' · ')}</p>
            </div>
            {remove === group.id ? <>
              <span className="text-danger">撤销此组访问，不删除文件。</span>
              <Button disabled={busy} size="sm" variant="destructive" onClick={() => void save(group,true)}>确认移除</Button>
              <Button disabled={busy} size="sm" onClick={() => setRemove('')}>取消</Button>
            </> : <>
              <Button disabled={busy || !!draft} size="sm" onClick={() => begin(group)}>编辑</Button>
              <Button disabled={busy || !!draft} variant="ghost" size="sm" onClick={() => setRemove(group.id)}>移除</Button>
            </>}
          </div>
        );
      })}
      {draft && (
        <fieldset disabled={busy} className="space-y-2 rounded-lg bg-muted/60 p-3">
          <Input aria-label="目录组名称" maxLength={48} placeholder="组名，例如「客厅影音」" value={draft.name}
            onChange={e => edit({...draft,name:e.target.value})}/>
          {draft.paths.map(dir => <div key={dir} className="flex items-center gap-2">
            <span className="min-w-0 flex-1 break-all">{dir}</span>
            <Button variant="ghost" size="sm" aria-label={'移除目录 ' + dir}
              onClick={() => edit({...draft,paths:draft.paths.filter(p=>p!==dir)})}><X size={14}/></Button>
          </div>)}
          <div className="flex flex-wrap items-center gap-2">
            <Input className="min-w-36 flex-1" aria-label="目录路径" value={path} placeholder="粘贴文件夹绝对路径"
              onChange={e => setPath(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();append(path);}}} />
            <Button size="sm" disabled={!path.trim()} onClick={() => append(path)}>添加路径</Button>
            <Button size="sm" onClick={() => void pick()}>选择文件夹</Button>
          </div>
          <p className="leading-relaxed text-muted-foreground">保存后对已分配设备生效。此处添加不会扩大普通共享。已在普通共享范围内的文件仍按原规则共享。</p>
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={() => begin()}>取消</Button>
            <Button variant="primary" size="sm" loading={busy} disabled={!draft.name.trim() || (!draft.paths.length && !path.trim())}
              onClick={() => void save(draft)}>保存目录组</Button>
          </div>
        </fieldset>
      )}
    </section>
  );
}
