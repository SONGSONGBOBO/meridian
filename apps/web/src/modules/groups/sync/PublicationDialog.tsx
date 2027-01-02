import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ChevronRight, FileDiff, History, RefreshCw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Switch } from '../../../components/ui/switch';
import { command, problem } from './api';
import { Loading, Modal, Notice, useWriter } from './Controls';
import {
  backups, countLabel, dateLabel, entryActions, entryBlock, kindLabels, modeBlock, modeHints,
  modeLabels, modes, privateText, safeText, statusLabels,
  type Choice, type Entry, type Group, type Local, type Preview, type Proposal,
} from './model';
import { buildCommand, needsPreview, previewRequest, taskLabels, type Draft, type PublicationTask } from './publication';
import { modulePath } from './routes';

export interface Subject {
  item?: Entry;
  source?: Local;
  proposal?: Proposal;
  task: PublicationTask;
}
interface Props extends Subject {
  workspace: string;
  group: Group;
  stale: boolean;
  close: () => void;
  editList?: () => void;
}

const resolutions: [Choice, string, string][] = [
  ['local', '保留本机修改', '保留当前内容，并将组内的这个版本标记为已处理。'],
  ['remote', '采用组内版本', '用组内版本替换本机副本，未提交的本机修改会丢失。'],
  ['detach', '转为独立副本', '保留本机内容，停止订阅，之后不再接收更新。'],
];

function PreviewPanel({ preview }: { preview: Preview }) {
  return (
    <section className="gs-preview" aria-label="版本预览">
      <h3><FileDiff size={16} aria-hidden />{safeText(preview.name)}　v{preview.revision}</h3>
      {preview.summary.length > 0 && <ul>{preview.summary.map((line, i) => <li key={i}>{safeText(line)}</li>)}</ul>}
      <h4>变更内容</h4>
      {preview.changes.length > 0
        ? <ul>{preview.changes.map((line, i) => <li key={i}>{safeText(line)}</li>)}</ul>
        : <p className="gs-hint">暂无可展示的差异。</p>}
    </section>
  );
}

function usePreview({ workspace, group, item, proposal, stale }: Props, task: PublicationTask, target?: number) {
  const [retry, retryRead] = useState(0);
  const [state, setState] = useState<{ key: string; error?: string; value?: Preview }>();
  const request = item && !stale ? previewRequest(group, item, task, target, proposal) : null;
  // The operation, proposal and exact target revision all participate in the
  // key. An earlier preview must never enable a different submission.
  const key = request ? JSON.stringify([workspace, request, task, retry]) : '';
  useEffect(() => {
    if (!key || !request) return;
    const controller = new AbortController();
    void command(workspace, request, controller.signal).then(({ preview }) => {
      if (controller.signal.aborted) return;
      const versions = [item?.revision, task === 'rollback' ? target : undefined, task === 'decide' ? proposal?.base : undefined];
      if (!preview || preview.kind !== item?.kind || !Number.isSafeInteger(preview.revision)
        || !versions.includes(preview.revision) || !Array.isArray(preview.summary) || !Array.isArray(preview.changes)) {
        setState({ key, error: '无法读取版本预览，操作已暂停。' });
      } else setState({ key, value: preview });
    }).catch(cause => {
      if (!controller.signal.aborted) setState({ key, error: problem(cause) });
    });
    return () => controller.abort();
  }, [key]);
  const current = key && state?.key === key ? state : null;
  return {
    previewed: !!current?.value,
    content: !needsPreview(task) ? null : !key ? <Notice>所选版本或建议已不可用。</Notice>
      : current?.error ? <Notice tone="danger">{current.error}{' '}
        <Button size="sm" onClick={() => retryRead(n => n + 1)}><RefreshCw size={13} />重新预览</Button>
      </Notice> : current?.value ? <PreviewPanel preview={current.value} /> : <Loading>正在读取版本差异…</Loading>,
  };
}

function Details({ group, item, source, choose, editList }: {
  group: Group; item: Entry; source?: Local; choose: (task: PublicationTask) => void; editList?: () => void;
}) {
  const path = item.available && item.supported && modulePath(item);
  const actions = entryActions(group, item, source);
  const reason = entryBlock(group, item);
  return (
    <>
      <dl className="gs-detail">
        <dt>发布者</dt><dd>{safeText(item.owner, '组内服务器')}{item.mine && '（本机）'}</dd>
        <dt>发布方式</dt><dd>{modeLabels[item.mode]}　{modeHints[item.mode]}</dd>
        <dt>组内版本</dt><dd>v{item.revision}　{dateLabel(item.updatedAt, '时间未知')}</dd>
        {!item.mine && !!item.base && <>
          <dt>本机版本</dt><dd>v{item.base}　{statusLabels[item.status]}</dd>
          <dt>自动更新</dt><dd>{item.auto ? group.auto ? '已开启' : '等待开启组自动同步' : '已关闭'}</dd>
        </>}
        <dt>内容</dt><dd>{countLabel(item.kind, item.count)}</dd>
        {item.health && <><dt>来源状态</dt><dd>{safeText(item.health)}</dd></>}
        {item.mine && <><dt>历史备份</dt><dd>{backups(item).length} 个可恢复版本</dd></>}
      </dl>
      {reason && <Notice>{reason}</Notice>}
      {item.mine && !source && <Notice>未找到对应的本机来源。请检查来源管理或刷新本机列表。</Notice>}
      {source?.blocked && <Notice>{safeText(source.blocked, '本机配置不允许复制。')}</Notice>}
      <div className="gs-operations">
        {path && <Button asChild><Link to={path}>在模块中打开<ArrowUpRight size={14} /></Link></Button>}
        {editList && <Button onClick={editList}>编辑本机列表<ChevronRight size={14} /></Button>}
        {actions.map(action => (
          <Button key={action} onClick={() => choose(action)}
            className={action === 'withdraw' || action === 'unsubscribe' ? 'text-danger' : undefined}>
            {action === 'watch' ? (item.auto ? '关闭自动更新' : '开启自动更新') : taskLabels[action]}
            {action === 'rollback' ? <History size={14} /> : <ChevronRight size={14} />}
          </Button>
        ))}
      </div>
    </>
  );
}

export default function PublicationDialog(props: Props) {
  const { group, item, source, proposal, workspace, stale, close, editList } = props;
  const { busy, send, error, setError } = useWriter(workspace);
  const [task, choose] = useState(props.task);
  const [form, edit] = useState<Draft>(() => ({
    mode: modes.find(mode => source && mode !== item?.mode && !modeBlock(group, source, mode)) ?? 'copy',
    auto: false, note: '', target: item ? backups(item)[0] : undefined,
  }));
  const { content, previewed } = usePreview(props, task, form.target);
  const body = !stale && buildCommand(task, group, item, source, form, previewed, proposal);
  const selected = item ?? source!;
  const destructive = task === 'withdraw' || task === 'unsubscribe' || task === 'rollback'
    || (task === 'resolve' && form.choice === 'remote') || (task === 'decide' && form.decision === 'reject');
  const title = task === 'watch' ? (item?.auto ? '关闭自动更新' : '开启自动更新') : taskLabels[task];
  const label = task === 'resolve'
    ? resolutions.find(([key]) => key === form.choice)?.[1] ?? '确认处理'
    : task === 'decide' ? (form.decision === 'reject' ? '拒绝建议' : '采纳建议')
      : task === 'mode' ? '确认更改' : title;
  const top = useRef<HTMLDivElement>(null);
  function change(next: PublicationTask) {
    setError('');
    choose(next);
    requestAnimationFrame(() => {
      top.current?.focus();
      top.current?.scrollIntoView({ block: 'start' });
    });
  }
  const back = !stale && props.task === 'details' && task !== 'details';
  const footer = (!stale && (back || (task !== 'details' && task !== 'preview'))) && (
    <>
      {back && <Button disabled={busy} onClick={() => change('details')}>返回详情</Button>}
      {task !== 'preview' && <Button disabled={!body} variant={destructive ? 'destructive' : 'primary'} loading={busy}
        onClick={() => { if (body) void send(body, close); }}>{label}</Button>}
    </>
  );
  return (
    <Modal title={title} description={safeText(group.name) + ' · ' + kindLabels[selected.kind] + ' · ' + safeText(selected.name)}
      close={close} busy={busy} error={error} footer={footer} wide={task === 'decide' || task === 'resolve'}>
      <div ref={top} tabIndex={-1} className="gs-dialog-start" />
      {stale ? <Notice>来源、同步权限或版本已变化，请关闭窗口并核对最新内容。</Notice> : (
        <>
          {task === 'details' && item && (
            <Details group={group} item={item} source={source} choose={change} editList={editList} />
          )}
          {(task === 'publish' || task === 'mode') && source && (
            <>
              <fieldset className="gs-choices" disabled={busy}>
                <legend>{task === 'mode' ? '当前方式为' + modeLabels[item!.mode] + '，请选择新方式' : '选择发布方式'}</legend>
                {modes.map(mode => {
                  const reason = mode === item?.mode ? '当前发布方式' : modeBlock(group, source, mode);
                  return (
                    <label key={mode} data-disabled={!!reason} data-chosen={form.mode === mode && !reason}>
                      <input type="radio" name="mode" value={mode} checked={form.mode === mode && !reason}
                        disabled={!!reason} onChange={() => edit({ ...form, mode })} />
                      <span><strong>{modeLabels[mode]}</strong><small>{reason || modeHints[mode]}</small></span>
                    </label>
                  );
                })}
              </fieldset>
              <Notice tone="info">
                {form.mode !== 'proxy'
                  ? '只授予服务器接收配置的权限，不新增设备访问权限。副本不会因撤回发布而删除。'
                  : <>「{safeText(group.name)}」的成员将能通过本机使用此来源。其他设备的访问范围不变。</>}
                {task === 'mode' && form.mode === 'proxy' && ' 已分发的副本不会被收回。'}
              </Notice>
            </>
          )}
          {task === 'update' && item && <>
            <p>将本机当前配置发布为新版本，替换组内的 v{item.revision}。订阅方可获取这次更新。</p>
            <Notice>{modeHints[item.mode]}</Notice>
          </>}
          {task === 'withdraw' && item && <Notice>
            将从「{safeText(group.name)}」撤回 {safeText(item.owner)} 发布的 v{item.revision}。
            {item.mode === 'proxy' ? '组内目录将不再提供此入口。' : '之后无法继续订阅，已保存的副本仍会保留。'}
          </Notice>}
          {task === 'unsubscribe' && <p>停止接收此来源的更新。本机已保存的内容会保留。</p>}
          {task === 'check' && <p>使用本机检查该版本。网络订阅会访问上游，直播源会尝试解码第一条线路。检查不会导入配置。</p>}
          {task === 'rollback' && item && <label className="gs-field">选择要恢复的历史备份
            <select disabled={busy} value={form.target} onChange={e => edit({ ...form, target: Number(e.target.value) })}>
              {backups(item).map(v => <option key={v} value={v}>版本 v{v}</option>)}
            </select>
          </label>}
          {task === 'decide' && proposal && (
            <div className="gs-suggestion">
              <strong>{safeText(proposal.author)} 提交于 {dateLabel(proposal.createdAt, '时间未知')}</strong>
              <p>{safeText(proposal.note, '未填写说明')}</p>
              <small>建议基于 v{proposal.base}，当前发布版本 v{item?.revision}</small>
            </div>
          )}
          {item && (task === 'pull' || task === 'resolve') && <p>本机基于 v{item.base}，组内最新为 v{item.revision}。</p>}
          {content}
          {task === 'rollback' && <Notice>恢复将替换本机当前配置，并把备份发布为新版本。请先核对差异。</Notice>}
          {task === 'subscribe' && <>
            <Notice tone="info">将在本机保存一份配置。设备权限不会随来源复制，请在对应模块中核对并按需启用。</Notice>
            <label className="gs-toggle">自动获取后续更新
              <Switch disabled={busy} checked={form.auto} aria-label="自动获取后续更新" onCheckedChange={auto => edit({ ...form, auto })} />
            </label>
          </>}
          {task === 'watch' && <p>{item?.auto ? '以后需手动获取更新，本机内容会保留。' :
            '组自动同步时检查此来源。有本机修改时，需先处理冲突。'}</p>}
          {((task === 'subscribe' && form.auto) || (task === 'watch' && !item?.auto)) && !group.auto &&
            <Notice>当前组未开启自动同步。请在组内来源中开启，自动更新才会生效。</Notice>}
          {task === 'pull' && <Notice tone="info">发现本机修改时会保留冲突，等待你选择处理方式。</Notice>}
          {task === 'resolve' && (
            <fieldset className="gs-choices" disabled={busy || !previewed}>
              <legend>核对差异后选择处理方式</legend>
              {resolutions.map(([value, name, help]) => <label key={value} data-chosen={form.choice === value}>
                <input type="radio" name="resolution" value={value} checked={form.choice === value}
                  onChange={() => edit({ ...form, choice: value })} />
                <span><strong>{name}</strong><small>{help}</small></span>
              </label>)}
            </fieldset>
          )}
          {task === 'propose' && (
            <label className="gs-field">修改说明
              <Input placeholder="简述调整的内容和原因" autoComplete="off" disabled={busy}
                value={form.note} onChange={e => edit({ ...form, note: e.target.value })} />
              <small>将本机修改提交给原发布者审核，请勿包含个人信息。</small>
              {privateText(form.note) && <small role="alert" className="text-danger">请移除地址、路径或凭据。</small>}
            </label>
          )}
          {task === 'decide' && <fieldset className="gs-choices" disabled={busy || !previewed}>
            <legend>审核结果</legend>
            <label data-chosen={form.decision === 'accept'}>
              <input type="radio" name="decision" checked={form.decision === 'accept'}
                onChange={() => edit({ ...form, decision: 'accept' })} />
              <span><strong>采纳建议</strong><small>将建议应用到本机并发布为新版本。</small></span>
            </label>
            <label data-chosen={form.decision === 'reject'}>
              <input type="radio" name="decision" checked={form.decision === 'reject'}
                onChange={() => edit({ ...form, decision: 'reject' })} />
              <span><strong>拒绝建议</strong><small>保留当前版本，结束这次审核。</small></span>
            </label>
          </fieldset>}
        </>
      )}
    </Modal>
  );
}
