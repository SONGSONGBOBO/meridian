import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, ChevronRight, RotateCcw } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Spinner } from '../../components/ui/spinner';
import { useLive } from './context';
import { guideAt, localInput, shortDate, time } from './policy';
import type { Channel, Program } from './types';

interface GuideProps {
  channel: Channel;
  programs: Program[];
  now: number;
  loading: boolean;
  failed: boolean;
}

export function NowNext({ programs, now, loading, failed, open }: Omit<GuideProps, 'channel'> & {
  open: () => void;
}) {
  const { current, upcoming, progress } = guideAt(programs, now);
  return (
    <button className="live-now-next" onClick={open} aria-label="打开节目单">
      <span className="live-on-air">
        <small>{current ? time(current.start) + ' – ' + time(current.end) : '节目单'}</small>
        <strong>{current?.title ?? (loading ? '正在加载…' : failed ? '暂时无法读取节目单' : '暂无当前节目')}</strong>
        {current && <span className="live-progress"><span style={{ width: progress * 100 + '%' }} /></span>}
      </span>
      {upcoming && <span className="live-up-next"><small>接下来　{time(upcoming.start)}</small><strong>{upcoming.title}</strong></span>}
      <ChevronRight size={16} aria-hidden />
    </button>
  );
}

function day(seconds: number) {
  return localInput(seconds).slice(0, 10);
}

export function Guide({ channel, programs, now, loading, failed, retry, replay, addGuide }: GuideProps & {
  retry: () => void;
  replay: (program: Program) => void;
  addGuide: () => void;
}) {
  const { catalog, schedule } = useLive();
  const [selected, setSelected] = useState('');
  const days = useMemo(() => {
    const result = new Map<string, Program[]>();
    for (const program of programs) {
      const key = day(program.start);
      if (!result.has(key)) result.set(key, []);
      result.get(key)!.push(program);
    }
    return result;
  }, [programs]);
  const { current, upcoming } = guideAt(programs, now);
  const focus = current ?? upcoming ?? programs.at(-1);
  const key = days.has(selected) ? selected : focus && day(focus.start);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const active = node.querySelector<HTMLElement>('[data-focus="true"]');
    node.scrollTop = active ? active.offsetTop - 10 : 0;
  }, [key, channel.id, programs.length]);

  if (loading) return <div className="live-quiet" role="status"><Spinner />正在读取节目单…</div>;
  if (failed) return <div className="live-quiet" role="alert">无法获取节目单<Button size="sm" onClick={retry}>重试</Button></div>;
  if (!programs.length) return (
    <div className="live-quiet">
      <CalendarClock size={24} />
      <b>{channel.name} 暂无节目单</b>
      {catalog.admin && <>
        <p>导入 XMLTV 节目单，并检查频道的节目单 ID 是否匹配。</p>
        <Button size="sm" onClick={addGuide}>管理节目单</Button>
      </>}
    </div>
  );

  return (
    <>
      <label className="live-guide-day">
        <strong>{channel.name}</strong>
        <select aria-label="节目日期" value={key} onChange={e => setSelected(e.target.value)}>
          {[...days].map(([value, rows]) => (
            <option key={value} value={value}>{value === day(now) ? '今天' : shortDate(rows[0].start)}</option>
          ))}
        </select>
      </label>
      <div className="live-guide" ref={list}>
        {key && days.get(key)?.map((program, index) => {
          const past = program.end <= now;
          const booked = catalog.recordings.some(job => job.channelId === channel.id &&
            (job.status === 'scheduled' || job.status === 'recording') &&
            job.start < program.end && job.end >= program.end);
          return (
            <article key={program.start + '-' + index} data-focus={program === focus}
              data-air={current === program} data-past={past}>
              <time>{time(program.start)}</time>
              <div>
                <strong>{program.title}</strong>
                {program === current && <small>正在播出</small>}
                {!!program.description && <details><summary>简介</summary><p>{program.description}</p></details>}
              </div>
              {past && program.catchup && (
                <Button size="sm" variant="soft" onClick={() => replay(program)}><RotateCcw size={13} />回看</Button>
              )}
              {!past && catalog.admin && catalog.ffmpeg && (
                <Button size="sm" variant="ghost" disabled={booked} onClick={() => schedule({ channel, program })}>
                  {booked ? '已安排' : program === current ? '录制' : '预约'}
                </Button>
              )}
            </article>
          );
        })}
      </div>
    </>
  );
}
