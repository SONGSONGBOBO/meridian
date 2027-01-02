import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, ChevronDown, ChevronUp, Server } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../../../components/ui/button';
import { openDirectorySource, problem, queryScope, readPublishedList } from './api';
import { Empty, Loading, Notice, PageControls, SearchBox, SourceTitle } from './Controls';
import SourceBrowser from './SourceBrowser';
import {
  countLabel, dateLabel, isList, matches, modeLabels, readableList, safeText,
  type Alternate, type DirectoryEntry, type DirectoryGroup,
} from './model';
import { directoryTargets, modulePath } from './routes';

type Open = (row: DirectoryEntry, target: Alternate) => void;

function Titles({ workspace, group, item }: { workspace: string; group: string; item: DirectoryEntry }) {
  const [search, setSearch] = useState('');
  const [index, setPage] = useState(0);
  const query = useQuery({
    queryKey: [...queryScope(workspace), 'titles', group, item.id, item.revision],
    queryFn: ({ signal }) => readPublishedList(workspace, group, item, signal),
    retry: false, gcTime: 0, networkMode: 'always', refetchOnWindowFocus: true,
  });
  if (query.isPending) return <Loading>正在读取条目…</Loading>;
  if (query.isError) return <Notice tone="danger">{problem(query.error)}{' '}
    <Button size="sm" onClick={() => void query.refetch()}>重试</Button>
  </Notice>;
  const rows = query.data.filter(title => !search || matches(title, search));
  const size = 50;
  const page = Math.max(0, Math.min(index, Math.ceil(rows.length / size) - 1));
  return <>
    {(query.data.length > 10 || search) && <div className="gs-tools">
      <SearchBox label="在列表内搜索" value={search} set={v => { setSearch(v); setPage(0); }} />
      <span role="status">{rows.length} 项</span>
      <PageControls page={page} set={setPage} total={rows.length} size={size} />
    </div>}
    {rows.length > 0 ? <ol start={page * size + 1}>
      {rows.slice(page * size, (page + 1) * size).map((line, i) => <li key={i}>{line}</li>)}
    </ol> : <p role="status" className="gs-quiet">{search ? '没有匹配的标题。' : '列表暂时没有条目。'}</p>}
  </>;
}

function ListAccess({ workspace, group, item }: { workspace: string; group: string; item: DirectoryEntry }) {
  const [expanded, show] = useState(false);
  const id = useId();
  return <>
    <div className="gs-actions">
      <Button size="sm" aria-expanded={expanded} aria-controls={id} onClick={() => show(v => !v)}>
        {expanded ? <>收起列表<ChevronUp size={14} /></> : <>展开列表<ChevronDown size={14} /></>}
      </Button>
    </div>
    <section hidden={!expanded} className="gs-titles" id={id} aria-label={safeText(item.name) + '的条目'}>
      {expanded && <Titles workspace={workspace} group={group} item={item} key={item.revision} />}
    </section>
  </>;
}

function Access({ item, open, busy }: { item: DirectoryEntry; open: Open; busy: string }) {
  const [chosen, setChosen] = useState('');
  const choices = directoryTargets(item);
  const selected = choices.findIndex(target => target.usable && JSON.stringify([target.peer, target.localId]) === chosen);
  const current = selected >= 0 ? selected : choices.findIndex(target => target.usable);
  const target = choices[current];
  const reason = isList(item.kind) ? '代理列表不提供条目'
    : !modulePath({ kind: item.kind, localId: null }) ? '当前版本不支持此来源'
    : !target ? '发布服务器离线或访问受限' : '';
  return (
    <>
      <SourceTitle kind={item.kind} name={item.name}>
        <span>{countLabel(item.kind, item.count)}</span>
        <span>{modeLabels[item.mode]}</span>
        <span>v{item.revision}</span>
      </SourceTitle>
      <div className="gs-facts">
        <span><Server size={13} aria-hidden />{safeText(item.owner, '组内服务器')}</span>
        <small>{item.health ? safeText(item.health) : dateLabel(item.updatedAt, '暂无更新记录')}</small>
      </div>
      <div className="gs-actions">
        {choices.length > 1 && target && <select value={current} disabled={!!busy}
          aria-label={'选择访问服务器 ' + safeText(item.name)}
          onChange={e => {
            const choice = choices[Number(e.target.value)];
            setChosen(JSON.stringify([choice.peer, choice.localId]));
          }}>
          {choices.map((choice, i) => <option key={i} value={i} disabled={!choice.usable}>
            {choice.primary ? '发布 · ' : '备用 · '}{safeText(choice.owner, '组内服务器')}
          </option>)}
        </select>}
        {reason ? <span className="gs-reason">{reason}</span> :
          <Button size="sm" disabled={!!busy} loading={busy === item.id}
            aria-label={'打开 ' + safeText(item.name)} onClick={() => open(item, target)}>
            打开<ArrowUpRight size={14} />
          </Button>}
      </div>
    </>
  );
}

export default function GroupDirectory({ workspace, group }: { workspace: string; group: DirectoryGroup }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState<{ id: string; message: string }>();
  const connection = useRef<AbortController | null>(null);
  useEffect(() => {
    const restore = () => {
      connection.current?.abort();
      connection.current = null;
      setBusy('');
    };
    window.addEventListener('pageshow', restore);
    return () => {
      window.removeEventListener('pageshow', restore);
      connection.current?.abort();
    };
  }, [workspace, group.id]);
  const open: Open = async (row, target) => {
    if (connection.current) return;
    const controller = new AbortController();
    connection.current = controller;
    setBusy(row.id);
    setError(undefined);
    try {
      await openDirectorySource(workspace, group.id, {
        kind: row.kind, localId: target.localId, peer: target.peer,
      }, navigate, controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setError({
        id: row.id,
        message: problem(cause) + (row.alternates?.length ? ' 可尝试备用服务器或刷新目录。' : ' 请刷新目录后重试。'),
      });
    } finally {
      if (!controller.signal.aborted) {
        connection.current = null;
        setBusy('');
      }
    }
  };
  return (
    <>
      <SourceBrowser items={group.entries}
        node={item => ({ id: item.peer ?? 'host', name: item.owner })}
        describe={item => [safeText(item.owner), modeLabels[item.mode], safeText(item.health, ''),
          ...(item.alternates?.map(a => safeText(a.owner)) ?? [])].join(' ')}
        updated={item => item.updatedAt}
        filters={[
          ['available', '可以打开', item => readableList(item) || directoryTargets(item).some(t => t.usable)],
          ['backup', '有备用服务器', item => directoryTargets(item).some(t => !t.primary && t.usable)],
          ['unavailable', '暂不可用', item => !readableList(item) && !directoryTargets(item).some(t => t.usable)],
        ]}
        render={item => readableList(item) ? <>
          <SourceTitle kind={item.kind} name={item.name}>
            <span>{countLabel(item.kind, item.count)}</span><span>v{item.revision}</span>
          </SourceTitle>
          <div className="gs-facts">
            <span><Server size={13} aria-hidden />{safeText(item.owner, '组内服务器')}</span>
            <small>{dateLabel(item.updatedAt, '暂无更新记录')}</small>
          </div>
          <ListAccess workspace={workspace} group={group.id} item={item} />
        </> : <>
          <Access item={item} open={open} busy={busy} />
          {item.id === error?.id && <Notice tone="danger">{error.message}</Notice>}
        </>}
        empty={<Empty title="暂无可访问的组内来源">
          <p>请让发布者为本组开放代理，或为这台设备授权，然后刷新目录。</p>
        </Empty>} />
    </>
  );
}
