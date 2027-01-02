import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  ArrowUpRight,
  ArrowLeftRight,
  ChevronRight,
  LogOut,
  Monitor,
  Network,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  Server,
  ServerCog,
  Settings2,
  Trash2,
  Unplug,
  UserRoundPlus,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { Spinner } from '../../components/ui/spinner';
import { cn, formatRelative } from '../../lib/utils';
import { exitGroupSession, hasGroupSession, isDesktop } from '../../lib/runtime';
import { trustedOrigin } from './sync/routes';
import GroupDialog, { type Action } from './GroupDialog';
import { DevicePairRequests } from './DevicePairRequests';
import { Topology, deviceIcon } from './Topology';
import { loadPanel, launch, message, summary, type Peer } from './model';
import './groups.css';

export default function GroupsPage() {
  const desktop = isDesktop();
  const [selected, setSelected] = useState(() => new URLSearchParams(location.search).get('group') ?? '');
  const [action, setAction] = useState<Action>();
  const [connecting, setConnecting] = useState('');
  const intent = useRef(new URLSearchParams(location.search).get('to'));
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: ['share-groups'],
    queryFn: loadPanel,
    refetchInterval: action ? false : 15000,
    refetchOnWindowFocus: true,
    gcTime: 0,
    retry: false,
  });
  const group = data?.groups.find((g) => g.id === selected) ?? data?.groups[0];
  const members = useMemo(
    () => data?.devices.filter((d) => group?.members.includes(d.id)) ?? [],
    [data, group],
  );
  const home = trustedOrigin(data?.home) ? data.home : undefined;
  const active = data?.active;
  const admin = desktop && !!group;
  const enabled = data?.share?.enabled;
  const status = desktop ? (enabled ? '网络共享已开启' : '网络共享已关闭') : '已授权访问';
  async function openServer(server?: Peer) {
    if (!data || !group || connecting) return;
    if (desktop) {
      setAction({ kind: 'server', group, server });
      return;
    }
    if ((!active && !server) || (active && server?.id === active)) {
      location.assign('/');
      return;
    }
    if (home) {
      location.assign(home + '/groups' + (server ? '?to=' + encodeURIComponent(server.id) : ''));
      return;
    }
    if (!server) return;
    setConnecting(server.id);
    try {
      await launch(server.id);
    } catch (e) {
      toast.error(message(e));
      setConnecting('');
    }
  }
  useEffect(() => {
    if (!data || desktop || home || !intent.current) return;
    const id = intent.current;
    intent.current = null;
    history.replaceState(null, '', location.pathname);
    const target = data.groups.find((g) => g.servers.some((s) => s.id === id));
    if (!target) {
      toast.error('服务器已被移除或没有访问权限');
      return;
    }
    setSelected(target.id);
    setConnecting(id);
    void launch(id).catch((e) => {
      toast.error(message(e));
      setConnecting('');
    });
  }, [data, desktop, home]);
  useEffect(() => {
    const restore = () => {
      setConnecting('');
      void refetch();
    };
    window.addEventListener('pageshow', restore);
    return () => window.removeEventListener('pageshow', restore);
  }, [refetch]);
  function edit() {
    setAction({ kind: 'edit', group });
  }
  function invite() {
    if (group) setAction({ kind: 'invite', group });
  }
  function finish(id?: string) {
    if (id) setSelected(id);
    setAction(undefined);
    void refetch();
  }
  return (
    <div className="sg-page space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">共享组</h1>
          <p className="mt-1 text-[13px] text-muted-foreground">
            {desktop
              ? '电视和手机直接申请访问。另一台电脑提供文件时，才需要服务器邀请。'
              : '选择组内的服务器，直接打开它的共享空间。'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" asChild>
            <Link to={hasGroupSession() ? '/groups/sync?view=personal'
              : '/groups/sync' + (group ? '?group=' + encodeURIComponent(group.id) : '')}>
              <ArrowLeftRight size={15} />
              {hasGroupSession() ? '个人同步' : '数据同步'}
            </Link>
          </Button>
          <Button
            size="sm"
            aria-label="刷新共享组"
            title="刷新共享组"
            onClick={() => void refetch()}
          >
            <RefreshCw size={14} className={cn(isFetching && 'animate-spin')} />
          </Button>
          {desktop && (
            <>
              <Button size="sm" onClick={() => setAction({ kind: 'join' })}>
                <Server size={14} />
                本机作为服务器加入
              </Button>
              <Button size="sm" variant="primary" onClick={() => setAction({ kind: 'edit' })}>
                <Plus size={15} />
                新建共享组
              </Button>
            </>
          )}
          {home && (
            <Button size="sm" asChild>
              <a href={home + '/groups'}>
                返回组主机
                <ArrowUpRight size={13} />
              </a>
            </Button>
          )}
        </div>
      </header>
      {error && (
        <p className="rounded-md bg-danger-soft p-3 text-sm text-danger" role="alert">
          {message(error)}
        </p>
      )}
      {!data && !error && (
        <div className="flex justify-center py-16">
          <Spinner />
        </div>
      )}
      {data && (
        <>
          {desktop && enabled && (
            <div className="sg-panel p-4">
              <DevicePairRequests
                address={data.share?.urls[0] ?? null}
                groups={data.groups}
                disabled={!!action}
                onApproved={() => { void refetch(); }}
              />
            </div>
          )}
          {desktop && !enabled && (
            <Link
              to="/settings#workspace"
              className="flex items-center gap-2 rounded-lg border bg-card p-3 text-sm text-warning"
            >
              <WifiOff size={16} />
              网络共享已关闭，组内其他设备无法连接。
              <span className="ml-auto shrink-0">前往开启 →</span>
            </Link>
          )}
          {data.groups.length > 1 && (
            <div className="flex gap-2 overflow-x-auto pb-0.5" role="group" aria-label="切换共享组">
              {data.groups.map((g) => (
                <button
                  key={g.id}
                  aria-pressed={group?.id === g.id}
                  className={cn(
                    'max-w-56 shrink-0 truncate rounded-lg border px-3 py-2 text-[13px] font-medium',
                    group?.id === g.id
                      ? 'border-accent/35 bg-accent-soft text-accent'
                      : 'bg-card text-muted-foreground hover:text-foreground',
                  )}
                  onClick={() => setSelected(g.id)}
                >
                  {g.name}
                </button>
              ))}
            </div>
          )}
          {group ? (
            <>
              <section className="sg-panel">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3.5 sm:px-5">
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="sg-icon">
                      <Network size={18} />
                    </span>
                    <div className="min-w-0">
                      <h2 className="truncate text-base font-semibold">{group.name}</h2>
                      <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                        {enabled || !desktop ? (
                          <Wifi size={13} className="text-success" />
                        ) : (
                          <WifiOff size={13} />
                        )}
                        {status}
                        <span>·</span>
                        {group.servers.length + 1} 台服务器
                        {admin ? ' · ' + members.length + ' 台设备' : ''}
                      </div>
                    </div>
                  </div>
                  {admin && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button size="sm" variant="ghost" onClick={edit}>
                        <Pencil size={13} />
                        管理成员
                      </Button>
                      <Button size="sm" onClick={invite}>
                        <Plus size={14} />
                        邀请服务器
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        title="解散共享组"
                        aria-label="解散共享组"
                        onClick={() => setAction({ kind: 'remove', group })}
                      >
                        <Trash2 size={14} />
                      </Button>
                    </div>
                  )}
                </div>
                <Topology
                  group={group}
                  devices={members}
                  admin={admin}
                  active={active}
                  edit={edit}
                  invite={invite}
                  onDevice={(device) => setAction({ kind: 'device', device })}
                  onServer={(s) => void openServer(s)}
                />
                <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-1 border-t px-3 py-2.5 text-xs text-muted-foreground">
                  <span className="flex items-center gap-2">
                    <i className="size-2 rounded-full bg-[var(--sg-green)]" />
                    成员设备
                  </span>
                  <span className="flex items-center gap-2">
                    <i className="size-2 rounded-full bg-[var(--sg-blue)]" />
                    共享服务器
                  </span>
                  <span className="hidden sm:inline">
                    {admin ? '点击节点查看配对或服务器信息' : '点击服务器节点打开共享空间'}
                  </span>
                </div>
              </section>
              <div className={cn('grid gap-4', admin && 'lg:grid-cols-2')}>
                {admin && (
                  <section className="sg-panel" id="sg-left">
                    <div className="flex items-center justify-between border-b px-4 py-2.5">
                      <h2 className="font-semibold">
                        成员设备{' '}
                        <span className="ml-1 text-xs font-normal text-muted-foreground">
                          {members.length}
                        </span>
                      </h2>
                      <Button size="sm" variant="ghost" onClick={edit}>
                        <UserRoundPlus size={14} />
                        添加成员
                      </Button>
                    </div>
                    {members.map((device) => {
                      const Icon = deviceIcon(device.name);
                      return (
                        <div key={device.id} className="sg-list-row">
                          <span className="sg-icon sg-member">
                            <Icon size={17} />
                          </span>
                          <div>
                            <strong>{device.name}</strong>
                            <small>
                              {device.access.mode === 'directories' ? '目录组限定 · 跨机暂停' : summary(device.permissions)} ·{' '}
                              {device.lastUsedAt
                                ? formatRelative(device.lastUsedAt) + '访问'
                                : '等待首次访问'}
                            </small>
                          </div>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setAction({ kind: 'device', device })}
                          >
                            <QrCode size={15} />
                            配对
                          </Button>
                        </div>
                      );
                    })}
                    {!members.length && (
                      <p className="px-4 py-7 text-center text-sm text-muted-foreground">
                        添加已授权设备，或为新设备生成二维码。
                      </p>
                    )}
                  </section>
                )}
                <section className="sg-panel" id="sg-right">
                  <div className="flex min-h-[53px] items-center justify-between border-b px-4 py-2.5">
                    <h2 className="font-semibold">
                      共享服务器{' '}
                      <span className="ml-1 text-xs font-normal text-muted-foreground">
                        {group.servers.length + 1}
                      </span>
                    </h2>
                    {admin && (
                      <Button size="sm" variant="ghost" onClick={invite}>
                        <Plus size={14} />
                        添加服务器
                      </Button>
                    )}
                  </div>
                  {[undefined, ...group.servers].map((server) => {
                    const here = active ? server?.id === active : !server;
                    return (
                      <div className="sg-list-row" key={server?.id ?? 'host'}>
                        <span className="sg-icon">
                          {server ? <Server size={17} /> : <Monitor size={17} />}
                        </span>
                        <div>
                          <strong>
                            {server?.name ?? group.host}
                            {here && <span className="ml-2 text-xs text-accent">当前</span>}
                          </strong>
                          <small>
                            {server
                              ? server.origin.replace('http://', '') +
                                ' · ' +
                                (server.lastContact
                                  ? formatRelative(server.lastContact) + '验证'
                                  : '暂无近期验证')
                              : '组主机 · 管理成员授权'}
                          </small>
                        </div>
                        {admin && server ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setAction({ kind: 'detach', server })}
                          >
                            <Unplug size={14} />
                            移除
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={!!server && connecting === server.id}
                            onClick={() => void openServer(server)}
                          >
                            {admin ? '详情' : here ? '打开文件' : server ? '访问' : '返回组主机'}
                            <ChevronRight size={14} />
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </section>
              </div>
            </>
          ) : (
            !data.joined.length && (
              <section className="sg-panel">
                <Topology devices={[]} admin={false} />
                <div className="border-t p-6 text-center">
                  <h2 className="text-base font-semibold">
                    {desktop ? '连接你的电脑和移动设备' : '当前设备尚未加入共享组'}
                  </h2>
                  <p className="mx-auto mt-2 max-w-xl text-[13px] leading-relaxed text-muted-foreground">
                    {desktop
                      ? '只看本机文件无需建组。要让已配对的设备访问多台电脑，再创建共享组并邀请其他服务器。'
                      : '请让组主机管理员把这台设备加入共享组，然后刷新。如已配对其他主机，请从组主机地址进入。'}
                  </p>
                  {desktop && (
                    <Button
                      className="mt-4"
                      variant="primary"
                      onClick={() => setAction({ kind: 'edit' })}
                    >
                      <Plus size={15} />
                      创建第一个共享组
                    </Button>
                  )}
                </div>
              </section>
            )
          )}
          {data.joined.length > 0 && (
            <section className="sg-panel">
              <h2 className="border-b px-4 py-4 font-semibold">本机加入的共享组</h2>
              {data.joined.map((link) => (
                <div key={link.id} className="sg-list-row flex-wrap">
                  <span className="sg-icon">
                    <ServerCog size={18} />
                  </span>
                  <div>
                    <strong>
                      {link.groupName} · {link.name}
                    </strong>
                    <small title={link.origin}>
                      组主机 {link.hostOrigin} · {summary(link.limits)}
                    </small>
                  </div>
                  <Button asChild size="sm">
                    <Link to={'/groups/sync?group=' + encodeURIComponent(link.id)}>
                      <ArrowLeftRight size={14} />
                      数据同步
                    </Link>
                  </Button>
                  <Button size="sm" onClick={() => setAction({ kind: 'limits', link })}>
                    <Settings2 size={14} />
                    权限
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setAction({ kind: 'leave', link })}
                  >
                    <LogOut size={14} />
                    退出
                  </Button>
                </div>
              ))}
            </section>
          )}
          {home && (
            <Button variant="ghost" size="sm" onClick={exitGroupSession}>
              <LogOut size={14} />
              退出本次组访问，恢复独立配对
            </Button>
          )}
          {desktop && (
            <p className="px-1 text-xs leading-relaxed text-muted-foreground">
              请在可信局域网内使用，组主机需保持在线。文件由目标服务器直接传输，成员访问权限受各服务器的本机设置限制。
            </p>
          )}
          {action && (
            <GroupDialog action={action} panel={data} done={finish} close={() => finish()} />
          )}
        </>
      )}
    </div>
  );
}
