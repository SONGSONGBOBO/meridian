import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CircleUserRound,
  CloudCheck,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Smartphone,
  Trash2,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog';
import { isDesktop } from '../../../lib/runtime';
import { SyncError } from './client';
import type { Device, Identity, Panel, Profile } from './protocol';
import { usePersonal } from './usePersonal';
import './personal.css';

type Edit =
  | { kind: 'create' }
  | { kind: 'rename' | 'remove'; person: Profile }
  | { kind: 'bind'; device: Device }
  | { kind: 'stop'; pending: number }
  | { kind: 'clear'; identity: Identity };
const titles = {
  create: '添加家庭成员',
  rename: '修改称呼',
  remove: '删除家庭成员',
  bind: '绑定使用者',
  stop: '停用本设备的个人同步',
  clear: '清除进度和历史',
};
const issue = (e: unknown) => (e instanceof SyncError ? e.message : '暂时无法连接主机，请稍后重试。');
const clearing = ['playback', 'episode', 'watched', 'reading', 'history'] as const;

function Confirmation({
  edit,
  panel,
  close,
  submit,
}: {
  edit: Edit;
  panel?: Panel;
  close: () => void;
  submit: (command?: object) => Promise<void>;
}) {
  const [name, setName] = useState('person' in edit ? edit.person.name : '');
  const device = edit.kind === 'bind' ? edit.device : undefined;
  const [person, select] = useState(device?.profileId ?? '');
  const [error, warn] = useState('');
  const [busy, wait] = useState(false);
  const naming = edit.kind === 'create' || edit.kind === 'rename';
  const disabled = naming
    ? !name.trim() || (edit.kind === 'rename' && name.trim() === edit.person.name)
    : !!device && (device.profileId ?? '') === person;
  const primary =
    edit.kind === 'remove'
      ? '删除成员'
      : edit.kind === 'stop'
        ? '停用同步'
        : edit.kind === 'clear'
          ? '确认清除'
          : device
            ? person
              ? '确认绑定'
              : '解除绑定'
            : '保存';
  async function save() {
    if (disabled || busy) return;
    wait(true);
    warn('');
    try {
      switch (edit.kind) {
        case 'create':
          await submit({ action: 'create', name: name.trim() });
          break;
        case 'rename':
          await submit({
            action: 'rename',
            profileId: edit.person.id,
            name: name.trim(),
            expectedName: edit.person.name,
          });
          break;
        case 'remove':
          await submit({
            action: 'remove',
            profileId: edit.person.id,
            revision: edit.person.revision,
            expectedName: edit.person.name,
          });
          break;
        case 'bind':
          await submit({
            action: person ? 'bind' : 'unbind',
            deviceId: edit.device.id,
            ...(person ? { profileId: person } : {}),
            expected: edit.device.bindingId,
          });
          break;
        default:
          await submit();
      }
    } catch (e) {
      warn(issue(e));
    } finally {
      wait(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
    >
      <DialogContent>
        <DialogHeader className="flex-col gap-1.5">
          <DialogTitle>{device ? '为「' + device.name + '」选择使用者' : titles[edit.kind]}</DialogTitle>
          <DialogDescription>
            {naming && '使用家人能认出的称呼，例如“小雨”。称呼会显示在绑定的设备上。'}
            {device && '这台设备将能读取和修改所选成员的个人记录。公用设备建议保持未绑定。'}
            {edit.kind === 'remove' &&
              '「' +
                edit.person.name +
                '」的绑定和全部个人同步记录都将删除，无法恢复。书籍和媒体文件会保留。'}
            {edit.kind === 'stop' && '停用后恢复本设备原有记录。主机上的个人记录和设备绑定会保留。'}
            {edit.kind === 'clear' &&
              '「' +
                edit.identity.name +
                '」所有设备上的播放、阅读、已看集数和历史记录都将清除。书签、收藏和追剧会保留。'}
          </DialogDescription>
        </DialogHeader>
        {(naming || device || error || (edit.kind === 'stop' && edit.pending > 0)) && (
          <DialogBody className="space-y-3">
            {naming && (
              <label className="block space-y-2 text-sm">
                <span>成员称呼</span>
                <Input
                  autoFocus
                  maxLength={24}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) void save();
                  }}
                />
              </label>
            )}
            {device && (
              <label className="block space-y-2 text-sm">
                <span>使用者</span>
                <select
                  className="block h-10 w-full rounded-md border bg-card px-2 focus-visible:ring-2 focus-visible:ring-ring"
                  value={person}
                  onChange={(e) => select(e.target.value)}
                >
                  <option value="">未绑定</option>
                  {panel?.profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                {device.profileId && (
                  <span className="block text-xs text-warning">
                    原使用者的同步将停止。新使用者需在设备上确认开启。
                  </span>
                )}
              </label>
            )}
            {edit.kind === 'stop' && edit.pending > 0 && (
              <p className="text-sm text-danger">还有 {edit.pending} 条更改未同步。停用后将丢弃这些更改。</p>
            )}
            {error && (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
          </DialogBody>
        )}
        <DialogFooter>
          <Button disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            loading={busy}
            disabled={disabled}
            variant={['clear', 'remove', 'stop'].includes(edit.kind) ? 'destructive' : 'primary'}
            onClick={() => void save()}
          >
            {primary}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function PersonalSync() {
  const sync = usePersonal();
  const { client, phase, data, me } = sync;
  const desktop = isDesktop();
  const [panel, setPanel] = useState<Panel>();
  const [candidate, setCandidate] = useState<Identity>();
  const [edit, open] = useState<Edit>();
  const [loading, wait] = useState(false);
  const [error, warn] = useState('');
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const n = ++request.current;
    wait(true);
    warn('');
    try {
      const next = desktop ? await client.panel() : undefined;
      if (n !== request.current) return;
      setPanel(next);
      if (client.get().data) await client.sync();
      const self =
        !desktop || next?.devices.some((d) => d.local && d.bindingId) ? await client.discover() : undefined;
      if (n === request.current) setCandidate(self);
    } catch (e) {
      if (n !== request.current) return;
      setCandidate(undefined);
      if (!(e instanceof SyncError && e.status === 403 && !desktop)) warn(issue(e));
    } finally {
      if (n === request.current) wait(false);
    }
  }, [client, desktop]);
  useEffect(() => {
    void refresh();
    return () => {
      ++request.current;
    };
  }, [refresh, phase === 'blocked']);
  const shown = me ?? candidate;
  const active = !!data;
  const updating = sync.busy || loading;
  const description =
    phase === 'checking'
      ? '正在核对使用者并拉取个人记录…'
      : sync.message ||
        (active
          ? (data.count ? data.count + ' 条更改待同步' : '已同步') +
            (sync.time
              ? '　' + new Date(sync.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
              : '')
          : candidate
            ? '已绑定。确认是你本人后，开启本设备的个人同步。'
            : loading
              ? '正在核对绑定…'
              : desktop
                ? '添加家庭成员后，在下方为这台电脑选择使用者。'
                : '请让组主机为这台设备绑定家庭成员，再点刷新。');
  async function submit(command?: object) {
    if (command) {
      ++request.current;
      const next = await client.panel(command);
      setPanel(next);
      setCandidate(undefined);
      toast.success(edit?.kind === 'bind' ? '已更新设备绑定' : '已更新家庭成员');
      void refresh();
    } else if (edit?.kind === 'stop') {
      client.disable();
    } else if (edit?.kind === 'clear' && data && me && me.bindingId === edit.identity.bindingId) {
      for (const kind of clearing) for (const item of data.items(kind)) data.put(kind, item.key, null);
      await client.sync();
    }
    open(undefined);
  }

  return (
    <div className="ps-area">
      <section className="sg-panel" aria-label="本设备的个人同步">
        <div className="ps-row ps-current">
          <span className="ps-avatar" aria-hidden>
            {shown ? Array.from(shown.name)[0] : <CircleUserRound size={22} />}
          </span>
          <div className="ps-copy">
            <h2>
              {shown ? shown.name : '本设备'}
              <small>{active ? '个人同步已开启' : phase === 'blocked' ? '已暂停' : '个人同步未开启'}</small>
            </h2>
            <p role="status">{description}</p>
          </div>
          <div className="ps-actions">
            <Button size="sm" disabled={updating} onClick={() => void refresh()}>
              <RefreshCw size={14} className={updating ? 'motion-safe:animate-spin' : ''} />
              {active ? '立即同步' : '刷新'}
            </Button>
            {active || phase === 'offline' || phase === 'checking' ? (
              <Button size="sm" onClick={() => open({ kind: 'stop', pending: data?.count ?? 0 })}>
                停用同步
              </Button>
            ) : (
              candidate && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={updating}
                  onClick={() => void client.enable(candidate)}
                >
                  <CloudCheck size={15} />
                  确认并开启同步
                </Button>
              )
            )}
            {phase === 'blocked' && (
              <Button size="sm" onClick={client.disable}>
                使用原有记录
              </Button>
            )}
          </div>
        </div>
        <div className="ps-foot">
          <p>
            同步播放和阅读进度、追剧、书签、收藏、历史与偏好。只同步开启后的操作，不上传文件路径、站点密钥或正文。
          </p>
          {active && me && (
            <Button
              size="sm"
              variant="ghost"
              disabled={updating}
              onClick={() => open({ kind: 'clear', identity: me })}
            >
              清除进度和历史
            </Button>
          )}
        </div>
        {data && !data.durable && (
          <p className="ps-alert" role="status">
            当前无法保存离线更改，请在关闭窗口前完成同步。
          </p>
        )}
        {!!data?.conflicts && (
          <p className="ps-alert" role="status">
            有 {data.conflicts} 条记录在其他设备上变化，已保留主机版本。重新打开作品可继续记录新进度。
          </p>
        )}
        {error && (
          <p className="ps-alert" role="alert">
            {error}
          </p>
        )}
      </section>
      {desktop && panel && (
        <section className="sg-panel" aria-label="家庭成员与设备">
          <div className="ps-row ps-heading">
            <Users size={18} />
            <h2>家庭成员</h2>
            <Button size="sm" className="ml-auto" onClick={() => open({ kind: 'create' })}>
              <Plus size={14} />
              添加成员
            </Button>
          </div>
          {panel.profiles.length === 0 ? (
            <p className="ps-empty">
              为每个人创建一份独立记录。把常用的电视、手机或电脑绑定到同一位成员，就能换台设备继续。
            </p>
          ) : (
            <ul>
              {panel.profiles.map((p) => {
                const names = panel.devices.filter((d) => d.profileId === p.id).map((d) => d.name);
                return (
                  <li key={p.id} className="ps-row ps-line">
                    <span className="ps-avatar" aria-hidden>
                      {Array.from(p.name)[0]}
                    </span>
                    <div className="ps-copy">
                      <strong>{p.name}</strong>
                      <p>{names.join('、') || '还没有绑定设备'}</p>
                    </div>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={'修改' + p.name + '的称呼'}
                      title="修改称呼"
                      onClick={() => open({ kind: 'rename', person: p })}
                    >
                      <Pencil size={15} />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={'删除成员' + p.name}
                      title="删除成员"
                      onClick={() => open({ kind: 'remove', person: p })}
                    >
                      <Trash2 size={15} />
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
          <h3 className="ps-subheading">设备绑定</h3>
          <ul>
            {panel.devices.map((d) => {
              const owner = panel.profiles.find((p) => p.id === d.profileId);
              return (
                <li className="ps-row ps-line" key={d.id}>
                  {d.local ? <Monitor size={17} /> : <Smartphone size={17} />}
                  <div className="ps-copy">
                    <strong>{d.name}</strong>
                    <p>{owner?.name ?? '未绑定，保留原有记录'}</p>
                  </div>
                  <Button
                    size="sm"
                    disabled={!panel.profiles.length}
                    onClick={() => open({ kind: 'bind', device: d })}
                  >
                    {owner ? '更改绑定' : '绑定成员'}
                  </Button>
                </li>
              );
            })}
          </ul>
          <div className="ps-foot">
            <p>
              只列出本机和已配对的普通、主机级设备。绑定不改变文件或来源权限。多人共用一台设备时，请留意其他人也能看到该成员的记录。
            </p>
          </div>
        </section>
      )}
      {edit && <Confirmation edit={edit} panel={panel} close={() => open(undefined)} submit={submit} />}
    </div>
  );
}
