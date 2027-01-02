import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Clapperboard, Radio, RefreshCw, Settings2, TvMinimal } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { ErrorState } from '../../components/ui/error-state';
import { Spinner } from '../../components/ui/spinner';
import { request } from '../../lib/http';
import { getRuntime } from '../../lib/runtime';
import type { SystemInfo } from '../../lib/types';
import { historyAccessIdentity, historyStorageKey, type HistoryAccess } from '../videos/history';
import { liveApi, problem } from './api';
import { LiveContext, type RecordingDraft } from './context';
import { epoch, shortDate, time, type Selection } from './policy';
import { Recordings, ScheduleDialog } from './Recordings';
import { Watch } from './Watch';
import './live.css';

const Management = lazy(() => import('./Management'));
type Page = 'watch' | 'recordings' | 'manage';

function Loading() {
  return <div className="live-loading" role="status"><Spinner />正在读取电视直播…</div>;
}

function Clock() {
  const [now, setNow] = useState(epoch);
  useEffect(() => {
    const clock = window.setInterval(() => setNow(epoch()), 10_000);
    return () => window.clearInterval(clock);
  }, []);
  return <time className="live-clock">{shortDate(now)}　{time(now)}</time>;
}

export default function LivePage({ system }: { system: SystemInfo }) {
  const { desktop, token } = getRuntime();
  const access = useMemo(() => ({ desktop, token, localAccess: system.localAccess }), [desktop, token, system.localAccess]);
  const identity = useMemo(() => historyAccessIdentity(access), [access]);
  const scope = [system.workspaceId, identity.surface, identity.auth].join(':');
  return <Workspace key={scope} workspace={system.workspaceId} scope={scope} access={access} />;
}

function Workspace({ workspace, scope, access }: { workspace: string; scope: string; access: HistoryAccess }) {
  const [page, setPage] = useState<Page>('watch');
  const [choice, setChoice] = useState<Selection | null>(null);
  const [draft, schedule] = useState<RecordingDraft | null>(null);
  const [importing, setImporting] = useState<'channels' | 'guide' | null>(null);

  const capability = useQuery({
    queryKey: ['live-capabilities', scope], gcTime: 0, retry: false,
    queryFn: ({ signal }) => request<{ liveTv?: boolean; serverId?: string; rootId?: string }>('/api/capabilities', { signal }),
  });
  const query = useQuery({
    queryKey: ['live-catalog', scope], gcTime: 0, retry: false,
    enabled: capability.data?.liveTv === true,
    queryFn: ({ signal }) => liveApi.catalog(workspace, signal),
    refetchInterval: query => query.state.data?.recordings.some(r =>
      r.status === 'recording' || r.status === 'scheduled') ? 15_000 : 60_000,
    refetchOnWindowFocus: true,
  });

  const catalog = query.data;
  // workspaceId changes on every server launch. Use the same persistent
  // server/root and access identity as films, under a separate key.
  const stationKey = useMemo(() => historyStorageKey(capability.data, access), [capability.data, access]);
  if (capability.isPending) return <Loading />;
  if (!capability.data?.liveTv) {
    return (
      <section className="live-empty">
        <TvMinimal size={32} aria-hidden />
        <h1>电视直播暂不可用</h1>
        <p>{capability.error ? problem(capability.error) : '请检查主机是否已更新并开启视频模块。'}</p>
        <Button onClick={() => void capability.refetch()} loading={capability.isFetching}>重新检查</Button>
      </section>
    );
  }
  if (query.isPending) return <Loading />;
  if (query.isError || !catalog) {
    return <ErrorState title="无法打开电视直播" message={problem(query.error)} onRetry={() => void query.refetch()} />;
  }
  const tab = page === 'manage' && !catalog.admin ? 'watch' : page;
  function navigate(next: Page, play: Selection | null = null, addSource: 'channels' | 'guide' | null = null) {
    setChoice(play);
    setPage(next);
    setImporting(addSource);
  }
  const refresh = async () => { await query.refetch(); };
  const recordingCount = catalog.recordings.filter(job => job.status === 'recording').length;

  return (
    <LiveContext.Provider value={{ catalog, refresh, schedule }}>
      <div className="live-page">
        <h1 className="sr-only">电视直播</h1>
        <header className="live-head">
          <nav className="live-navigation" aria-label="电视直播">
            <button aria-current={tab === 'watch' ? 'page' : undefined}
              onClick={() => { if (tab !== 'watch') navigate('watch'); }}>
              <Radio size={16} />收看
            </button>
            <button aria-current={tab === 'recordings' ? 'page' : undefined}
              onClick={() => navigate('recordings')}>
              <Clapperboard size={16} />录像
              {!!recordingCount && <span className="live-record-pip" aria-label={recordingCount + ' 项录制中'} />}
            </button>
            {catalog.admin && (
              <button aria-current={tab === 'manage' ? 'page' : undefined} onClick={() => navigate('manage')}>
                <Settings2 size={16} />管理
              </button>
            )}
          </nav>
          <Clock />
          <Button aria-label="刷新频道和录像" title="刷新频道和录像" variant="ghost" size="icon"
            disabled={query.isFetching} onClick={refresh}>
            <RefreshCw size={15} className={query.isFetching ? 'animate-spin' : ''} />
          </Button>
        </header>
        {tab === 'watch' && (
          <Watch key={stationKey ?? scope} stationKey={stationKey} choice={choice} select={setChoice}
            addSource={kind => navigate('manage', null, kind)} />
        )}
        {tab === 'recordings' && (
          <Recordings replay={job => navigate('watch', {
            channelId: job.channelId, lineId: '', mode: 'auto', recordingId: job.id,
          })} />
        )}
        {tab === 'manage' && catalog.admin && (
          <Suspense fallback={<Loading />}>
            <Management importing={importing} watch={choice => navigate('watch', choice)} />
          </Suspense>
        )}
        {draft && catalog.admin && <ScheduleDialog draft={draft} close={() => schedule(null)} />}
      </div>
    </LiveContext.Provider>
  );
}
