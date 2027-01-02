import { useMemo, useState } from 'react';
import { ArrowRight, ArrowUpRight, ChevronRight, MessageSquareText, Plus, RefreshCw, Settings2, Upload } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button } from '../../../components/ui/button';
import { Switch } from '../../../components/ui/switch';
import type { View } from '../SyncPage';
import { Empty, Notice, SourceTitle, useWriter } from './Controls';
import History from './History';
import Pairing from './Pairing';
import PublicationDialog, { type Subject } from './PublicationDialog';
import PublicListDialog from './PublicListDialog';
import SourceBrowser from './SourceBrowser';
import {
  countLabel, dateLabel, entryActions, entryBlock, isList, localEntries, localKey, modeBlock, modeLabels,
  modes, safeText, statusLabels, type Entry, type Group, type Kind, type Local, type SyncState,
} from './model';
import { canReview, taskLabels } from './publication';
import { modulePath } from './routes';

interface Props {
  state: SyncState;
  group?: Group;
  view: View;
  change: (view: View) => void;
  initial?: { kind: Kind; id: string };
}
type DialogState = { type: 'list'; item?: Local }
  | { type: 'publication'; subject: Subject; policy: string };
type Open = (subject: Subject) => void;

function GroupControls({ state, group, change }: Required<Pick<Props, 'state' | 'group' | 'change'>>) {
  const { busy, error, send } = useWriter(state.workspaceId);
  const [syncing, setSyncing] = useState(false);
  const unpaired = !group.owner && !group.paired;
  return (
    <>
      <div className="gs-controls">
        <div>
          <h2>组内来源</h2>
          <p>{group.lastSync ? '上次同步 ' + dateLabel(group.lastSync) : '本组尚未同步'}</p>
          <p>手动和自动同步都会推送本机已发布来源的变更。自动同步只拉取已开启自动更新的订阅。</p>
        </div>
        <div className="gs-actions">
          <label className="gs-toggle" title="定期同步本组，并获取已开启自动更新的订阅">
            <Switch aria-label="组自动同步" checked={group.auto} disabled={busy || (unpaired && !group.auto)}
              onCheckedChange={auto => {
                setSyncing(false);
                void send({ action: 'enable', group: group.id, auto });
              }} />
            自动同步
          </label>
          <Button size="sm" loading={busy && syncing} disabled={!state.online || unpaired || busy}
            onClick={() => { setSyncing(true); void send({ action: 'sync', group: group.id }); }}>
            <RefreshCw size={14} />立即同步
          </Button>
          {group.policy.publish && !unpaired && (
            <Button size="sm" variant="primary" onClick={() => change('local')}><Upload size={14} />发布来源</Button>
          )}
        </div>
      </div>
      {error && <Notice tone="danger">{error}</Notice>}
    </>
  );
}

function Suggestions({ group, open }: { group: Group; open: Open }) {
  const [expanded, show] = useState(false);
  const byId = useMemo(() => new Map(group.entries.map(item => [item.id, item])), [group.entries]);
  if (!group.proposals.length) return null;
  return (
    <section className="sg-panel gs-proposals" aria-label="修改建议">
      <div className="gs-section-head">
        <h2><MessageSquareText size={16} />待审核的修改建议（{group.proposals.length}）</h2>
        {group.proposals.length > 3 && <Button size="sm" variant="ghost" aria-expanded={expanded}
          onClick={() => show(v => !v)}>{expanded ? '收起' : '查看全部'}</Button>}
      </div>
      {group.proposals.slice(0, expanded ? undefined : 3).map(proposal => {
        const item = byId.get(proposal.publication);
        return (
          <div key={proposal.id} className="gs-proposal">
            <div>
              <strong>{safeText(proposal.name)}　v{proposal.base}</strong>
              <small>{safeText(proposal.author)} · {safeText(proposal.note, '未填写说明')}</small>
            </div>
            {item && canReview(item, proposal) ?
              <Button size="sm" onClick={() => open({ task: 'decide', item, proposal })}>预览并审核</Button>
              : <span className="gs-hint">待原发布者处理</span>}
          </div>
        );
      })}
    </section>
  );
}

function EntryRow({ item, group, source, open }: { item: Entry; group: Group; source?: Local; open: Open }) {
  const reason = entryBlock(group, item);
  const actions = entryActions(group, item, source);
  const main = actions.find(t => ['resolve', 'propose', 'subscribe', 'pull', 'update'].includes(t));
  const path = item.available && item.supported && modulePath(item);
  const label = item.mode === 'proxy' && item.status === 'new' ? '代理访问' : statusLabels[item.status];
  const status = item.status === 'conflict' || item.error ? 'danger'
    : item.status === 'update' || item.status === 'edited' || item.status === 'pending' ? 'warning'
      : item.status === 'withdrawn' || item.status === 'blocked' ? 'muted' : 'normal';
  return (
    <>
      <SourceTitle kind={item.kind} name={item.name}>
        <span>{safeText(item.owner, '组内服务器')}{item.mine && '（本机）'}</span>
        <span>{modeLabels[item.mode]}</span><span>{countLabel(item.kind, item.count)}</span>
      </SourceTitle>
      <div className="gs-facts">
        <span className={'gs-' + status}>
          {label}
          <span className="gs-versions" aria-label={item.base > 0 ? '本机 v' + item.base + '，组内 v' + item.revision : '版本 ' + item.revision}>
            {item.base > 0 && item.base !== item.revision && <>v{item.base}<ArrowRight size={12} /></>}
            v{item.revision}
          </span>
        </span>
        <small>{reason || (item.auto && !item.mine ? group.auto ? '自动更新' : '组自动同步已关闭'
          : item.health ? safeText(item.health) : dateLabel(item.updatedAt, '暂无更新记录'))}</small>
      </div>
      <div className="gs-actions">
        {main ? (
          <Button size="sm" variant={main === 'resolve' ? 'primary' : 'secondary'} onClick={() => open({ item, source, task: main })}>
            {taskLabels[main]}
          </Button>
        ) : path && <Button size="sm" asChild>
          <Link to={path}>打开<ArrowUpRight size={14} /></Link>
        </Button>}
        <Button size="sm" variant="ghost" aria-label={'查看详情 ' + safeText(item.name)}
          onClick={() => open({ item, source, task: 'details' })}>详情<ChevronRight size={14} /></Button>
      </div>
    </>
  );
}

function attention(item: Entry) {
  if (item.status === 'conflict') return 5;
  if (item.error || item.status === 'blocked') return 4;
  if (item.status === 'update') return 3;
  if (item.status === 'edited') return 2;
  if (item.status === 'pending') return 1;
  return 0;
}

function GroupSources({ group, byId, open, change }: {
  group: Group; byId: Map<string, Local>; open: Open; change: Props['change'];
}) {
  const ready = group.owner || group.paired;
  return (
    <>
      <Suggestions group={group} open={open} />
      <SourceBrowser items={group.entries}
        priority={attention} updated={entry => entry.updatedAt}
        node={entry => ({ id: entry.node, name: entry.owner })}
        describe={item => [safeText(item.owner), modeLabels[item.mode], statusLabels[item.status],
          safeText(item.health, ''), entryBlock(group, item)].join(' ')}
        filters={[
          ['issue', '待处理', item => attention(item) > 0],
          ['conflict', '有冲突', item => item.status === 'conflict'],
          ['update', '有更新', item => item.status === 'update'],
          ['edited', '本机已修改', item => item.status === 'edited'],
          ['mine', '我发布的', item => item.mine],
          ['subscription', '已订阅', item => !item.mine && item.base > 0],
          ['new', '可订阅', item => entryActions(group, item).includes('subscribe')],
          ['proxy', '仅代理', item => item.mode === 'proxy'],
          ['collab', '可协作', item => item.mode === 'collab'],
          ['withdrawn', '已撤回', item => item.status === 'withdrawn'],
          ['unsupported', '模块未安装', item => !item.supported],
        ]}
        render={item => <EntryRow item={item} group={group}
          source={item.localId ? byId.get(localKey(item.kind, item.localId)) : undefined} open={open} />}
        empty={<Empty title={ready ? '组内暂无已发布的来源' : '尚未与组主机配对'}>
          <p>{!ready ? '请向组主机索取同步配对码，配对后再同步组内来源。' :
            group.policy.publish ? '从本机选择直播源、节目单、影视源、书源、音乐源或公共列表。'
              : '请等待组内服务器发布来源，或联系组主机为本机授予发布权限。'}</p>
          {ready && group.policy.publish && <Button size="sm" onClick={() => change('local')}>选择本机来源</Button>}
        </Empty>} />
    </>
  );
}

function LocalSources({ group, state, view, change, initial, open, edit }: Props & {
  open: Open; edit: (item?: Local) => void;
}) {
  const entries = useMemo(() => localEntries(group), [group]);
  const lists = view === 'lists';
  const sources = useMemo(() => lists ? state.sources.filter(item => isList(item.kind)) : state.sources, [lists, state.sources]);
  const active = (item: Local) => entries.get(localKey(item.kind, item.id));
  const canPublish = (item: Local) => !!group && !active(item) && modes.some(mode => !modeBlock(group, item, mode));
  function status(item: Local) {
    const entry = active(item);
    if (entry) return entry.mine ? '本组已发布' : '本组已订阅';
    if (item.imported) return '订阅副本';
    if (!group) return '仅本机';
    if (canPublish(item)) return '可发布';
    return '暂不可发布';
  }
  function hint(item: Local) {
    if (item.imported) return '订阅副本不能再次发布';
    if (active(item)) return modeLabels[active(item)!.mode] + ' · v' + active(item)!.revision;
    if (group && !canPublish(item)) return modeBlock(group, item, 'copy');
    if (item.blocked != null) return '仅可代理 · ' + safeText(item.blocked, '不允许复制');
    if (item.health) return safeText(item.health);
    if (!group) return '创建或加入共享组后可发布';
    return modes.filter(mode => !modeBlock(group, item, mode)).map(m => modeLabels[m]).join(' / ');
  }
  const add = <Button size="sm" variant="primary" onClick={() => edit()}><Plus size={15} />新建列表</Button>;
  return (
    <>
      <div className="gs-controls">
        <div>
          <h2>{lists ? '公共列表' : '本机来源'}</h2>
          <p>{lists ? '按标题整理合集、推荐列表、歌单和标签。保存后可单独发布到所选组。' :
            '代理会开放给所选组成员。复制和协作只向获准服务器提供配置，设备仍按原授权访问。'}</p>
        </div>
        {lists ? add : <Button size="sm" onClick={() => change('lists')}>管理公共列表<ChevronRight size={14} /></Button>}
      </div>
      <SourceBrowser items={sources} initial={initial} clearInitial={() => change('local')}
        describe={item => [status(item), hint(item), item.enabled ? '启用' : '已停用'].join(' ')}
        filters={[
          ['can', '可发布', canPublish],
          ['mine', '本组已发布', item => !!active(item)?.mine],
          ['copy', '订阅副本', item => item.imported],
          ['off', '已停用', item => !item.enabled],
          ['restricted', '复制受限', item => item.blocked != null],
        ]}
        render={item => {
          const entry = active(item);
          return <>
            <SourceTitle kind={item.kind} name={item.name}>
              <span>{countLabel(item.kind, item.count)}</span>
              <span>{item.enabled ? '已启用' : '已停用'}</span>
            </SourceTitle>
            <div className="gs-facts">
              <span>{status(item)}</span><small>{hint(item)}</small>
            </div>
            <div className="gs-actions">
              {isList(item.kind) && <Button size="sm" variant="ghost" onClick={() => edit(item)}>编辑列表</Button>}
              {entry ? <Button size="sm" onClick={() => open({ task: 'details', item: entry, source: item })}>
                {entry.mine ? '管理发布' : '管理订阅'}
              </Button> : canPublish(item) ?
                <Button size="sm" onClick={() => open({ task: 'publish', source: item })}><Upload size={14} />发布</Button>
                : group && !item.imported && <Button size="sm" variant="ghost"
                  onClick={() => open({ task: 'publish', source: item })}>查看限制</Button>}
            </div>
          </>;
        }}
        empty={<Empty title={lists ? '暂无公共列表' : '暂无可管理的本机来源'}>
          <p>{lists ? '新建一份列表，不会自动导入个人收藏。' : '先在对应业务模块添加来源，或在这里整理一份公共列表。'}</p>
          {!lists && add}
        </Empty>} />
    </>
  );
}

export default function Admin(props: Props) {
  const { state, group, view, change } = props;
  const [modal, setModal] = useState<DialogState>();
  const workspace = state.workspaceId;
  const byId = useMemo(() => new Map(state.sources.map(item => [localKey(item.kind, item.id), item])), [state.sources]);
  const policy = JSON.stringify([group?.paired, group?.policy, group?.owner]);
  const open: Open = subject => setModal({ type: 'publication', subject, policy });
  const edit = (item?: Local) => setModal({ type: 'list', item });
  const close = () => setModal(undefined);
  const selected = modal?.type === 'publication' ? modal.subject : undefined;
  const { item, source, proposal } = selected ?? {};
  const current = item && group?.entries.find(other => other.id === item.id);
  const currentSource = source && byId.get(localKey(source.kind, source.id));
  const stale = modal?.type === 'publication' && (modal.policy !== policy
    || (!!source && (!currentSource || currentSource.version !== source.version || currentSource.enabled !== source.enabled
      || currentSource.proxy !== source.proxy || currentSource.blocked !== source.blocked || currentSource.imported !== source.imported))
    || (!!source && selected?.task === 'publish' && !!group?.entries.some(e =>
      e.localId === source.id && e.kind === source.kind && e.status !== 'withdrawn'))
    || (!!item && (!current || current.revision !== item.revision || current.status !== item.status
      || current.mine !== item.mine || current.mode !== item.mode || current.supported !== item.supported
      || current.base !== item.base || current.auto !== item.auto || current.localId !== item.localId
      || current.versions.join(',') !== item.versions.join(',')))
    || (!!proposal && !group?.proposals.some(p => p.id === proposal.id)));
  const list = modal?.type === 'list' ? modal.item : undefined;
  const published = !!list && state.groups.some(g => g.entries.some(e =>
    e.mine && e.localId === list.id && e.kind === list.kind && e.status !== 'withdrawn'));
  const local = view === 'local' || view === 'lists';
  if (view === 'history') return <History items={state.history} />;
  return (
    <>
      {state.warnings.map((warning, i) => <Notice key={i}>{safeText(warning)}</Notice>)}
      {!state.online && <Notice>
        网络共享已关闭或当前离线，组内服务器暂时无法连接。{' '}
        <Link className="underline" to="/settings#workspace">检查网络共享</Link>
      </Notice>}
      {group?.error && <Notice tone="danger">{safeText(group.error, '上次同步失败，请检查配对状态和服务器连接。')}</Notice>}
      {!group ? (
        <div className="sg-panel">
          <Empty title="还没有共享组">
            <p>请先创建共享组，或使用组主机的服务器邀请加入。公共列表可以先保存在本机。</p>
            <Button asChild size="sm"><Link to="/groups">前往共享组</Link></Button>
          </Empty>
        </div>
      ) : (
        <>
          {view !== 'peers' && ((!group.owner && !group.paired) || (group.owner && !group.peers.some(p => p.paired))) &&
            <Notice tone="info">
              {group.owner ? '还没有完成同步配对的服务器。' : '本机尚未与组主机完成同步配对。'}{' '}
              <Button size="sm" variant="ghost" onClick={() => change('peers')}><Settings2 size={14} />配对与权限</Button>
            </Notice>}
          {view === 'peers' && <Pairing group={group} workspace={workspace} online={state.online} />}
          {view === 'group' && <>
            <GroupControls state={state} group={group} change={change} />
            <GroupSources group={group} byId={byId} change={change} open={open} />
          </>}
        </>
      )}
      {local && <LocalSources {...props} open={open} edit={edit} />}
      {modal?.type === 'list' && <PublicListDialog workspace={workspace} item={list} published={published} close={close} />}
      {selected && group && <PublicationDialog {...selected} group={group} workspace={workspace} stale={stale}
        close={close} editList={source && isList(source.kind) ? () => edit(source) : undefined} />}
    </>
  );
}
