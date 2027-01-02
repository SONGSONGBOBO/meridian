import { useMemo, useState } from 'react';
import { CalendarClock, Clapperboard, Play, Square, Trash2 } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { IconButton } from '../../components/ui/icon-button';
import { Input } from '../../components/ui/input';
import { liveApi } from './api';
import { useAdminAction, useLive, type RecordingDraft } from './context';
import { Confirm, FormDialog, Toggle, type Decision } from './Forms';
import { channelNumber, epoch, localInput, shortDate, time, watchable } from './policy';
import { recordingPlan } from './recordingPlan';
import type { Recording } from './types';

const labels: Record<Recording['status'], string> = {
  ready: '可播放', scheduled: '已预约', recording: '录制中', failed: '录制失败', cancelled: '已取消',
};

export function Recordings({ replay }: { replay: (job: Recording) => void }) {
  const { catalog, schedule } = useLive();
  const [decision, confirm] = useState<Decision | null>(null);
  const [filter, setFilter] = useState('all');
  const channels = useMemo(() => new Map(catalog.channels.map(c => [c.id, c.name])), [catalog.channels]);
  const order = { recording: 0, scheduled: 1, ready: 2, cancelled: 2, failed: 2 };
  const jobs = catalog.recordings.filter(job => filter === 'all' || job.status === filter)
    .sort((a, b) => order[a.status] - order[b.status] || (a.status === 'scheduled' ? a.start - b.start : b.start - a.start));
  const available = catalog.channels.some(channel => channel.lines.some(line => line.enabled !== false));
  const ask = (job: Recording, stop: boolean) => {
    const pending = job.status === 'scheduled';
    const verb = stop ? (pending ? '取消预约' : '停止录制') : '删除录像';
    confirm({
      title: verb + '？',
      description: '「' + job.title + '」' + (stop ? pending ? '将不会录制。' : '将立即结束录制。' : '的记录和已保存的文件将一并移除，无法撤销。'),
      action: w => stop ? liveApi.stopRecording(w, job.id) : liveApi.deleteRecording(w, job.id),
      success: stop ? (pending ? '已取消预约' : '已请求停止录制') : '已删除录像',
      submit: verb,
    });
  };
  return (
    <section className="live-library" aria-label="录像">
      <header className="live-toolbar">
        <h2>录像</h2>
        {catalog.admin && <select className="live-select" aria-label="录像状态" value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="all">全部状态</option>
          {Object.entries(labels).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>}
        {catalog.admin && <Button variant="primary" disabled={!available || !catalog.ffmpeg} onClick={() => schedule({})}>
          <CalendarClock size={15} />安排录制
        </Button>}
      </header>
      {catalog.admin && !catalog.ffmpeg && <p className="live-notice">主机尚未检测到 FFmpeg，暂时无法录制。</p>}
      {!jobs.length && <div className="live-empty">
        <Clapperboard size={28} />
        <h3>{filter !== 'all' ? '没有符合条件的录像' : '暂无录像'}</h3>
        <p>{catalog.admin ? '在频道下方立即录制，或从节目单预约未来的节目。' : '主机共享的录像完成后会显示在这里。'}</p>
      </div>}
      <div className="live-rows">
        {jobs.map(job => {
          const active = job.status === 'scheduled' || job.status === 'recording';
          const end = job.actualEnd || job.end;
          return (
            <article key={job.id} className="live-entry">
              <div className="live-entry-copy">
                <strong>{job.title}</strong>
                <p>{channels.get(job.channelId) || '频道已移除'}　{shortDate(job.start)} {time(job.start)} – {
                  shortDate(end) === shortDate(job.start) ? '' : shortDate(end) + ' '}{time(end)}
                  {!!job.bytes && '　' + (job.bytes / 1024 / 1024).toFixed(1) + ' MiB'}</p>
                {!!job.error && <small className="live-danger">请检查主机的录像空间和频道信号。</small>}
              </div>
              <span className="live-job-status" data-status={job.status}>{labels[job.status]}</span>
              <div className="live-actions">
                {job.status === 'ready' && <Button size="sm" variant="soft" onClick={() => replay(job)}><Play size={14} />播放</Button>}
                {catalog.admin && (active ? (
                  <Button size="sm" onClick={() => ask(job, true)}>
                    {job.status === 'scheduled' ? '取消预约' : <><Square size={13} />停止录制</>}
                  </Button>
                ) : (
                  <IconButton label={'删除录像 ' + job.title} onClick={() => ask(job, false)}><Trash2 size={15} /></IconButton>
                ))}
              </div>
            </article>
          );
        })}
      </div>
      {decision && <Confirm decision={decision} close={() => confirm(null)} />}
    </section>
  );
}

export function ScheduleDialog({ draft, close }: { draft: RecordingDraft; close: () => void }) {
  const { catalog } = useLive();
  const { run, busy, error, setError } = useAdminAction();
  const channels = useMemo(() => watchable(catalog.channels), [catalog.channels]);
  const [channelId, setChannel] = useState(draft.channel?.id ?? channels[0]?.id ?? '');
  const channel = channels.find(c => c.id === channelId);
  const [lineId, setLine] = useState(draft.lineId ?? channel?.lines[0]?.id ?? '');
  const [title, setTitle] = useState(draft.program?.title ?? channel?.name ?? '');
  const [start, setStart] = useState(() => localInput(draft.program?.start ?? epoch() + 600));
  const [end, setEnd] = useState(() => localInput(draft.program?.end ?? epoch() + 3600));
  const [immediate, setImmediate] = useState(() => !draft.program || draft.program.start <= epoch());
  const submit = () => {
    if (!channel?.lines.some(l => l.id === lineId)) return setError('频道或线路已更新，请重新选择。');
    const plan = recordingPlan({ channelId, lineId, title, immediate, start, end }, epoch(), draft.program);
    if (typeof plan === 'string') return setError(plan);
    void run(w => liveApi.record(w, plan), immediate ? '已提交录制任务' : '已预约录制', close);
  };
  return (
    <FormDialog title="安排录制" description="使用本机时间，每次最多录制 12 小时。录制期间请保持主机运行。"
      submit={immediate ? '开始录制' : '预约录制'} close={close} save={submit} error={error} busy={busy}>
      <div className="live-split">
        <label className="live-field">频道
          <select className="live-select" value={channelId} onChange={e => {
            const station = channels.find(c => c.id === e.target.value);
            if (!station) return;
            if (title === channel?.name) setTitle(station.name);
            setChannel(station.id);
            setLine(station.lines[0].id);
          }}>
            {channels.map(c => <option key={c.id} value={c.id}>{channelNumber(c)}　{c.name}</option>)}
          </select>
        </label>
        <label className="live-field">线路
          <select className="live-select" value={lineId} onChange={e => setLine(e.target.value)}>
            {channel?.lines.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </label>
      </div>
      <label className="live-field">录像名称
        <Input value={title} required maxLength={200} onChange={e => setTitle(e.target.value)} />
      </label>
      <Toggle label="立即开始" value={immediate} change={setImmediate} />
      {!immediate && <label className="live-field">开始时间
        <Input type="datetime-local" value={start} required onChange={e => setStart(e.target.value)} />
      </label>}
      <label className="live-field">结束时间
        <Input type="datetime-local" value={end} required onChange={e => setEnd(e.target.value)} />
      </label>
    </FormDialog>
  );
}
