import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useSearchParams } from 'react-router-dom';
import { CalendarDays, ListVideo, Plus, RadioTower } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { liveApi } from './api';
import { useLive } from './context';
import { Guide, NowNext } from './Guide';
import { Player } from './Player';
import { StationSearch, Stations } from './Stations';
import { cleanPrefs, epoch, parsePrefs, shortDate, stations, stepStation, time, tune, watchable, type Filter, type Selection } from './policy';
import type { Channel } from './types';
import { usePersonal } from '../groups/personal/usePersonal';
import { liveKey } from '../groups/personal/protocol';

const noPrograms: never[] = [];

function useFavorites(stationKey: string | null, channels: Channel[]) {
  const { local, data, version } = usePersonal();
  const key = stationKey && 'meridian.live.stations.v1:' + stationKey;
  const [prefs, setPrefs] = useState(() => {
    try { return parsePrefs(key && localStorage.getItem(key)); } catch { return parsePrefs(null); }
  });
  useEffect(() => {
    if (!key || !local) return;
    try { localStorage.setItem(key, JSON.stringify(cleanPrefs(prefs))); } catch { /* Optional. */ }
  }, [key, prefs, local]);
  const stationIds = useMemo(() => new Map(data ? channels.map(c => [liveKey(c.id), c.id]) : []), [channels, data]);
  const personal = useMemo(() => {
    const ids = (kind: 'favorite' | 'history') => data?.items(kind).flatMap(row => {
      const id = row.value?.media === 'live' && stationIds.get(row.key);
      return id ? [id] : [];
    }) ?? [];
    return { favorites: ids('favorite'), recent: ids('history').slice(0, 30) };
  }, [data, stationIds, version]);
  const watched = useCallback((id: string) => {
    if (!local) {
      data?.put('history', liveKey(id), { media: 'live' });
      return;
    }
    setPrefs(prev => prev.recent[0] === id ? prev : {
      ...prev, recent: [id, ...prev.recent.filter(key => key !== id)].slice(0, 30),
    });
  }, [local, data]);
  const toggle = (id: string) => {
    if (!local) {
      const key = liveKey(id);
      if (!data) return toast.warning('请在「个人同步」中核对使用者后再收藏。');
      data?.put('favorite', key, data.get('favorite', key) ? null : { media: 'live' });
      return;
    }
    setPrefs(prev => ({
      ...prev,
      favorites: prev.favorites.includes(id) ? prev.favorites.filter(key => key !== id) : [...prev.favorites, id],
    }));
  };
  return { prefs: local ? prefs : personal, toggle, watched };
}

export function Watch({ choice, select, addSource, stationKey }: {
  stationKey: string | null;
  choice: Selection | null;
  select: (choice: Selection | null) => void;
  addSource: (kind: 'channels' | 'guide') => void;
}) {
  const { catalog } = useLive();
  const { workspaceId } = catalog;
  const [params, changeParams] = useSearchParams();
  const source = params.get('source');
  const channels = useMemo(() => watchable(!source ? catalog.channels : catalog.channels.map(channel => ({
    ...channel, lines: channel.lines.filter(line => line.sourceId === source),
  }))), [catalog.channels, source]);
  const clearSource = () => {
    const next = new URLSearchParams(params);
    next.delete('source');
    changeParams(next, { replace: true });
  };
  const { prefs, toggle, watched } = useFavorites(stationKey, channels);
  const [panel, setPanel] = useState<'stations' | 'guide'>(() => params.get('panel') === 'guide' ? 'guide' : 'stations');
  const [filter, setFilter] = useState<Filter>('all');
  const [text, setText] = useState('');
  const [group, setGroup] = useState('');
  const [now, setNow] = useState(epoch);
  const groups = useMemo(() => [...new Set(channels.map(c => c.group).filter(Boolean))], [channels]);
  const activeGroup = groups.includes(group) ? group : '';
  const list = useMemo(() => stations(channels, prefs, filter, activeGroup, text),
    [channels, prefs, filter, activeGroup, text]);
  const channel = channels.find(c => c.id === (choice?.channelId ?? prefs.recent[0])) ?? (!choice ? channels[0] : undefined);
  const recording = choice?.recordingId ? catalog.recordings.find(job =>
    job.id === choice.recordingId && job.status === 'ready') : undefined;
  const available = choice?.recordingId ? !!recording : !!channel &&
    (!choice || channel.lines.some(line => line.id === choice.lineId) &&
      (choice.mode !== 'software' || catalog.settings.software && catalog.ffmpeg));

  useEffect(() => {
    const timer = window.setInterval(() => setNow(epoch()), 10_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (choice && !available) select(null);
  }, [choice, available, select]);

  const guide = useQuery({
    queryKey: ['live-guide', workspaceId, stationKey, channel?.id], gcTime: 0, retry: false, enabled: !!channel,
    queryFn: async ({ signal }) => {
      const response = await liveApi.guide(channel!.id, signal);
      return response.programs.filter(p => p.end > p.start).sort((a, b) => a.start - b.start);
    },
    refetchInterval: 90_000,
  });
  const guideProps = { programs: guide.data ?? noPrograms, now, loading: guide.isPending, failed: guide.isError };
  function play(c: Channel) { select(tune(c)); }
  function step(delta: 1 | -1) {
    const next = stepStation(list, channel?.id, delta);
    if (next) play(next);
  }
  const reset = () => { setText(''); setGroup(''); setFilter('all'); };

  if (!channel && !recording) {
    if (source) return (
      <section className="live-welcome">
        <h2>此来源没有可收看的频道</h2>
        <p>来源可能已停用，或这台设备没有访问权限。</p>
        <Button onClick={clearSource}>查看全部频道</Button>
      </section>
    );
    return (
      <section className="live-welcome">
        <div className="live-standby" aria-hidden><RadioTower size={36} strokeWidth={1.5} /></div>
        <h2>{catalog.admin ? '添加第一个频道' : '还没有共享频道'}</h2>
        <p>{catalog.admin
          ? '订阅频道列表、打开本地文件，或粘贴你有权收看的直播地址。'
          : '请在主机的直播管理中，将频道来源共享给这台设备。'}</p>
        {catalog.admin && <Button onClick={() => addSource('channels')}><Plus size={16} />添加来源</Button>}
      </section>
    );
  }

  const replay = recording ?? choice?.program;
  return (
    <div className="live-watch">
      <div className="live-stage-column">
        <Player choice={available ? choice : null} channel={channel} recording={recording} select={select}
          step={step} canStep={list.length > 1 || !!list.length && list[0].id !== channel?.id}
          watched={watched} favorite={!!channel && prefs.favorites.includes(channel.id)} toggleFavorite={toggle} />
        {replay ? (
          <div className="live-replay-label">
            <div><small>{recording ? '录像' : '回看'}　{shortDate(replay.start)}　{time(replay.start)} – {time(replay.end)}</small>
            <strong>{replay.title}</strong></div>
            {channel && <Button size="sm" onClick={() => play(channel)}>回到直播</Button>}
          </div>
        ) : channel && <NowNext {...guideProps} open={() => setPanel('guide')} />}
      </div>
      <aside className="live-rail" aria-label="频道和节目单">
        <div className="live-rail-tabs">
          <button aria-pressed={panel === 'stations'} onClick={() => setPanel('stations')}><ListVideo size={16} />频道</button>
          <button aria-pressed={panel === 'guide'} disabled={!channel} onClick={() => setPanel('guide')}><CalendarDays size={15} />节目单</button>
        </div>
        {source && <Button size="sm" variant="soft" onClick={clearSource}>
          已限定来源（{channels.length} 个频道） · 查看全部
        </Button>}
        {panel === 'guide' && channel ? (
          <Guide {...guideProps} channel={channel} key={channel.id}
            retry={() => void guide.refetch()} addGuide={() => addSource('guide')}
            replay={program => select(tune(channel, channel.lines.find(l => l.catchup)?.id, 'auto', program))} />
        ) : (
          <>
            <StationSearch groups={groups} group={activeGroup} setGroup={setGroup} text={text} setText={setText}
              enter={() => { if (list[0]) play(list[0]); }} />
            <Stations list={list} current={channel?.id} favorites={prefs.favorites}
              filter={filter} setFilter={setFilter} toggle={toggle} select={play} reset={reset}
              filtered={!!text || !!activeGroup} />
          </>
        )}
      </aside>
    </div>
  );
}
