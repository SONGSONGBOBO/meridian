import { lazy, Suspense } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ArrowUpRight, Network, RefreshCw, Server } from 'lucide-react';
import { Link, useOutletContext, useSearchParams } from 'react-router-dom';
import { Button } from '../../components/ui/button';
import { groupHome, hasGroupSession, isDesktop } from '../../lib/runtime';
import type { SystemInfo } from '../../lib/types';
import { problem, queryScope, readDirectory, readState } from './sync/api';
import { Empty, Loading, Notice } from './sync/Controls';
import GroupDirectory from './sync/Directory';
import { isKind, safeText, type Group, type DirectoryGroup } from './sync/model';
import { safeId, trustedOrigin } from './sync/routes';
import './groups.css';
import './sync/sync.css';

const Admin = lazy(() => import('./sync/Admin'));
const PersonalSync = lazy(() => import('./personal/PersonalSync'));

const tabs = {
  group: '组内来源', local: '本机来源', lists: '公共列表', peers: '配对与权限',
  history: '同步记录', personal: '个人同步',
};
export type View = keyof typeof tabs;
const allTabs = Object.keys(tabs) as View[];
const mobileTabs: View[] = ['group', 'personal'];

export default function SyncPage() {
  const { workspaceId } = useOutletContext<SystemInfo>();
  return <Center workspace={workspaceId} key={workspaceId} />;
}

function Center({ workspace }: { workspace: string }) {
  const desktop = isDesktop();
  const delegated = hasGroupSession();
  const home = groupHome();
  const [params, setParams] = useSearchParams();
  const requested = params.get('view');
  const kind = params.get('kind');
  const id = params.get('localId');
  const initial = desktop && isKind(kind) && safeId(id) ? { kind, id } : undefined;
  const available = desktop ? allTabs : mobileTabs;
  const view = available.find(k => k === requested) ?? (initial ? 'local' : 'group');
  const selection = params.get('group');
  const enabled = !delegated && view !== 'personal';
  const state = useQuery({
    queryKey: [...queryScope(workspace), 'state'],
    enabled: enabled && desktop,
    queryFn: ({ signal }) => readState(workspace, signal),
    gcTime: 0, retry: false, networkMode: 'always', refetchOnWindowFocus: true, refetchInterval: 60_000,
  });
  const directory = useQuery({
    queryKey: [...queryScope(workspace), 'directory'],
    enabled: enabled && !desktop,
    queryFn: ({ signal }) => readDirectory(workspace, signal),
    gcTime: 0, retry: false, networkMode: 'always', refetchOnWindowFocus: true,
    refetchInterval: query => query.state.data === null ? false : 60_000,
  });
  const query = desktop ? state : directory;
  const groups: (Group | DirectoryGroup)[] = query.data?.groups ?? [];
  const group = selection ? groups.find(g => g.id === selection) : groups[0];
  const adminGroup = state.data?.groups.find(g => g.id === group?.id);
  const deviceGroup = directory.data?.groups.find(g => g.id === group?.id);
  const badge = adminGroup?.proposals.length ?? 0;
  const scoped = view !== 'personal' && view !== 'history';
  const missingGroup = scoped && !!selection && !group && groups.length > 0;
  const original = group && adminGroup?.owner !== false ? '/groups?group=' + encodeURIComponent(group.id) : '/groups';

  function change(next: View, current = group?.id ?? selection, keepSource = false) {
    const url = new URLSearchParams();
    if (next !== 'group') url.set('view', next);
    if (current) url.set('group', current);
    if (initial && keepSource) {
      url.set('kind', initial.kind);
      url.set('localId', initial.id);
    }
    setParams(url, { replace: true });
  }

  return (
    <div className={'sg-page gs-center' + (desktop ? '' : ' gs-device')}>
      <header className="gs-header">
        <Button asChild size="icon" variant="ghost">
          <Link to={original} title="返回共享组" aria-label="返回共享组"><ArrowLeft size={18} /></Link>
        </Button>
        <h1 tabIndex={-1} className="text-xl font-semibold tracking-tight">数据同步</h1>
        {enabled && <Button size="sm" disabled={query.isFetching} onClick={() => void query.refetch()}>
          <RefreshCw size={14} className={query.isFetching ? 'animate-spin' : ''} />刷新
        </Button>}
      </header>
      <nav aria-label="数据同步" className="gs-tabs">
        {available.map(k => (
          <button key={k} aria-current={view === k ? 'page' : undefined} onClick={() => change(k)}>
            {tabs[k]}{k === 'group' && badge > 0 && <span aria-label={badge + ' 条修改建议'}>{badge}</span>}
          </button>
        ))}
      </nav>
      {view === 'personal' ? (
        <Suspense fallback={<Loading>正在读取个人同步…</Loading>}><PersonalSync /></Suspense>
      ) : delegated ? (
        <div className="sg-panel">
          <Empty title="请从配对的组主机查看组内来源">
            <p>跨服务器访问时，仍可在此使用个人同步。</p>
            {trustedOrigin(home)
              ? <Button asChild><a href={home + '/groups/sync'}>返回组主机<ArrowUpRight size={14} /></a></Button>
              : <Button asChild><Link to="/groups">查看共享组</Link></Button>}
          </Empty>
        </div>
      ) : query.isError ? (
        <Notice tone="danger">{problem(query.error)} <Button size="sm" onClick={() => void query.refetch()}>重试</Button></Notice>
      ) : query.isPending ? <Loading /> : (
        <>
          {missingGroup && <Notice>原共享组已不可用，请重新选择共享组。</Notice>}
          {scoped && groups.length > 0 && (
            <section className="gs-group" aria-label="当前共享组">
              <Network size={19} aria-hidden />
              <label>
                <span className="sr-only">选择共享组</span>
                <select value={group?.id ?? ''} onChange={e => change(view, e.target.value, true)}>
                  {!group && <option value="" disabled>请选择共享组</option>}
                  {groups.map(g => <option value={g.id} key={g.id}>{safeText(g.name, '未命名共享组')}
                    {groups.some(other => other.id !== g.id && other.name === g.name) && ' · ' + safeText(g.host, '组主机')}
                  </option>)}
                </select>
              </label>
              {group && <span className="gs-host"><Server size={14} aria-hidden />
                {adminGroup?.owner ? '本机是组主机' : '组主机 ' + safeText(group.host, '已隐藏地址')}
              </span>}
              {adminGroup && <span className="gs-host">
                {adminGroup.owner
                  ? adminGroup.peers.filter(p => p.paired).length + ' / ' + adminGroup.peers.length + ' 台已配对'
                  : adminGroup.paired ? '已配对' : '未配对'}
              </span>}
            </section>
          )}
          {missingGroup ? null : desktop && state.data ? (
            <Suspense fallback={<Loading />}>
              <Admin key={(adminGroup?.id ?? '') + '/' + view} state={state.data} group={adminGroup} view={view}
                initial={view === 'local' ? initial : undefined} change={change} />
            </Suspense>
          ) : deviceGroup ? (
            <GroupDirectory key={deviceGroup.id} group={deviceGroup} workspace={workspace} />
          ) : (
            <div className="sg-panel">
              <Empty title={directory.data === null ? '当前主机暂不提供来源目录' : '当前设备没有可用的共享组'}>
                <p>{directory.data === null ? '仍可通过共享组直接访问服务器。' : '请让组主机将这台设备加入共享组，再刷新目录。'}</p>
                <Button asChild size="sm"><Link to="/groups">查看共享组</Link></Button>
              </Empty>
            </div>
          )}
        </>
      )}
    </div>
  );
}
