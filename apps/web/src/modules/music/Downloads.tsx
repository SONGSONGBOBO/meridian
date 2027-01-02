import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useStore } from 'zustand';
import {
  CircleCheck,
  CloudDownload,
  Download,
  FolderOpen,
  HardDrive,
  Pause,
  Play,
  RefreshCw,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { formatBytes } from '../../lib/utils';
import { errorMessage } from '../../lib/http';
import { DirectoryPicker } from '../media-vault/files/DirectoryPicker';
import { jobsApi, musicApi } from './api';
import { useView } from './ui';
import { sourceName, fileTrack, formatTime, trackKey, type Job, type Track } from './model';
import { Busy, Empty, Fault, Heading, ListLink } from './SongList';
import { Artwork } from './Artwork';
const status = {
  queued: '排队中',
  running: '下载中',
  saving: '正在校验和保存',
  paused: '已暂停',
  error: '下载失败',
  done: '已保存到主机',
  cancelled: '已取消',
};

export function SaveMusic({ items }: { items: Track[] }) {
  const { session, system, library, hostWrite, downloads, go, reset } = useView();
  const [folder, setFolder] = useState([system.defaultDownloadDir, 'Music'].filter(Boolean).join('/'));
  const [picking, setPicking] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const client = useQueryClient();
  const offline = useStore(session.personal.store, (s) => s.offline);
  const first = items[0],
    single = items.length === 1;
  const local = first.source === 'host' || first.source === 'file';
  const tracks = items.filter(
    (t) => t.source !== 'host' && t.source !== 'device' && t.source !== 'file' && t.downloadable,
  );
  const saved = offline.find((t) => trackKey(t) === trackKey(first) && first.version === t.version);
  if (!first || !downloads) return <Fault message="当前设备没有下载权限" />;
  async function start() {
    if (!jobsApi || busy || !hostWrite) return;
    setBusy(true);
    setStatus('');
    let ok = 0;
    const errors: string[] = [];
    for (const t of tracks.slice(0, 100)) {
      if (session.life.signal.aborted) return;
      try {
        await jobsApi.start(t, folder);
        ok++;
      } catch (e) {
        errors.push(errorMessage(e));
      }
      setStatus('已提交 ' + ok + ' 首' + (errors.length ? '，跳过 ' + errors.length + ' 首' : ''));
    }
    void client.invalidateQueries({ queryKey: ['music-jobs'] });
    setBusy(false);
    if (errors.length) setStatus('已提交 ' + ok + ' 首，跳过 ' + errors.length + ' 首。' + errors[0]);
    else {
      toast.success('已加入主机下载队列');
      go('downloads');
    }
  }
  return (
    <>
      {single ? (
        <div className="mu-summary">
          <Artwork track={first} workspace={session.workspace} />
          <span>
            <b>{first.title}</b>
            <small>
              {[first.artist, sourceName(first, library.sources), first.quality].filter(Boolean).join(' · ')}
            </small>
          </span>
        </div>
      ) : (
        <p className="mu-note">
          共选择 {items.length} 首，本次可下载 {Math.min(100, tracks.length)}{' '}
          首。主机已有的曲目和无下载许可的版本将跳过，每批最多 100 首。
        </p>
      )}
      {hostWrite && tracks.length > 0 && (
        <>
          <Heading>保存到主机</Heading>
          <label className="mu-field">
            共享目录内的位置
            <span className="mu-input-action">
              <input
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                maxLength={600}
                placeholder="共享根目录"
              />
              <button aria-label="选择保存目录" onClick={() => setPicking(true)}>
                <FolderOpen size={19} />
              </button>
            </span>
          </label>
          <p className="mu-note">保存后其他已授权设备也可访问，播放仍需连接主机。不会覆盖同名文件。</p>
          <button className="mu-primary" onClick={start} disabled={busy}>
            <CloudDownload size={17} />
            {busy ? '提交中…' : '下载到主机'}
          </button>
          <DirectoryPicker
            open={picking}
            onOpenChange={setPicking}
            initialPath={folder}
            onSelect={(v) => {
              setFolder(v);
              setPicking(false);
            }}
          />
          {status && (
            <div className="mu-notice" role="status">
              <span>{status}</span>
              {!busy && <button onClick={() => go('downloads')}>查看任务</button>}
            </div>
          )}
        </>
      )}
      {single && first.downloadable && first.source !== 'device' && (
        <>
          <Heading>此设备</Heading>
          {first.source !== 'file' && (
            <ListLink
              icon={<Smartphone size={20} />}
              label={saved ? '移除此设备副本' : '在此设备离线'}
              sub="仅在本浏览器内保留，受存储空间与系统清理策略影响"
              onClick={() => {
                if (saved) void session.removeOffline(first);
                else void session.saveOffline(first);
                reset();
              }}
            />
          )}
          <a
            className="mu-link-row"
            href={musicApi.media(first, session.workspace, 'download')}
            referrerPolicy="no-referrer"
            download
          >
            <Download size={20} />
            <span>
              <b>下载文件</b>
              <small>由系统或浏览器保存原件</small>
            </span>
          </a>
        </>
      )}
      {!single && !hostWrite && <p className="mu-note">此设备无法提交主机下载，请单曲保存。</p>}
      {single && local && <p className="mu-note">该文件已在主机中。</p>}
    </>
  );
}

function Bandwidth() {
  const { session } = useView();
  const client = useQueryClient();
  const key = ['music-jobs', session.workspace, session.scope, 'bandwidth'];
  const q = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => jobsApi!.bandwidth(signal),
    retry: false,
    staleTime: 30000,
  });
  const [saving, setSaving] = useState(false);
  async function change(kib: number) {
    if (saving || !jobsApi) return;
    setSaving(true);
    try {
      const next = await jobsApi.setBandwidth(kib);
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData(key, next);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }
  if (q.isError) return <Fault message="无法读取音乐下载限速" retry={q.refetch} />;
  return (
    <label className="mu-bandwidth">
      <span>
        主机音乐下载限速<small>所有音乐任务共用，不限制播放</small>
      </span>
      <select
        aria-label="主机音乐下载限速"
        disabled={saving || q.isPending}
        value={q.data?.kib ?? 0}
        onChange={(e) => void change(Number(e.target.value))}
      >
        <option value={0}>不限速</option>
        {[64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384].map((kib) => (
          <option key={kib} value={kib}>
            {kib < 1024 ? kib + ' KiB/s' : kib / 1024 + ' MiB/s'}
          </option>
        ))}
      </select>
    </label>
  );
}

function TransferProgress({ job: j }: { job: Job }) {
  const sample = useRef<{ bytes: number; time: number } | null>(null);
  const [speed, setSpeed] = useState(0);
  useEffect(() => {
    const now = performance.now();
    const prev = sample.current;
    const value =
      j.state === 'running' && prev && j.done > prev.bytes && now - prev.time > 200
        ? (1000 * (j.done - prev.bytes)) / (now - prev.time)
        : 0;
    sample.current = j.state === 'running' ? { bytes: j.done, time: now } : null;
    setSpeed(value);
    if (value) {
      const timer = window.setTimeout(() => setSpeed(0), 4500);
      return () => clearTimeout(timer);
    }
  }, [j.done, j.state]);
  return (
    <>
      <progress aria-label={j.title + ' 的下载进度'} max={j.total || 1} value={j.total ? j.done : undefined} />
      <small>
        {formatBytes(j.done)}
        {j.total ? ' / ' + formatBytes(j.total) : ''}
        {speed > 0 && ' · ' + formatBytes(speed) + '/s'}
        {speed > 0 &&
          !!j.total &&
          j.total > j.done &&
          ' · 约剩 ' + formatTime(Math.ceil((j.total - j.done) / speed))}
      </small>
    </>
  );
}

export function Downloads() {
  const { session, go, hostWrite, library } = useView();
  const [waiting, setWaiting] = useState('');
  const [message, setMessage] = useState('');
  const jobs = useQuery({
    queryKey: ['music-jobs', session.workspace, session.scope],
    enabled: hostWrite && !!jobsApi,
    retry: false,
    queryFn: ({ signal }) => jobsApi!.list(signal),
    refetchInterval: (q) =>
      q.state.data?.some((j) => ['running', 'queued', 'saving'].includes(j.state)) ? 1200 : false,
  });
  const rows = jobs.data || [];
  async function action(job: Job, op: 'pause' | 'cancel' | 'forget' | 'resume') {
    if (waiting || !jobsApi) return;
    setWaiting(job.id);
    setMessage('');
    try {
      await jobsApi.control(job.id, op);
      await jobs.refetch();
    } catch (e) {
      setMessage(errorMessage(e));
    } finally {
      setWaiting('');
    }
  }
  return (
    <div>
      <Heading
        action={
          <button className="mu-link" onClick={() => go('library', 'offline')}>
            <Smartphone size={16} />
            设备离线
          </button>
        }
      >
        音乐下载
      </Heading>
      {hostWrite && library.admin && jobsApi && <Bandwidth />}
      {!hostWrite ? (
        <Empty
          title="此设备无法提交主机任务"
          hint="需要同时拥有写入和下载权限。仍可在允许的曲目上选择下载文件。"
        />
      ) : jobs.isPending ? (
        <Busy />
      ) : jobs.isError ? (
        <Fault message={errorMessage(jobs.error)} retry={jobs.refetch} />
      ) : !rows.length ? (
        <Empty title="还没有音乐下载" hint="选择支持下载的在线版本，即可保存到主机或此设备。">
          <button onClick={() => go('discover')}>去发现</button>
        </Empty>
      ) : null}
      {message && <Fault message={message} />}
      {rows.map((j) => {
        const live = j.state === 'queued' || j.state === 'running',
          resume = j.state === 'paused' || j.state === 'error';
        const title = j.title || '未命名';
        return (
          <div className="mu-job" key={j.id}>
            <div className="mu-option">
              <span className="mu-grow">
                {j.state === 'done' ? <CircleCheck size={20} /> : <HardDrive size={20} />}
                <span>
                  <b>{title}</b>
                  <small>{[j.artist, j.quality, status[j.state]].filter(Boolean).join(' · ')}</small>
                </span>
              </span>
              {live && (
                <button
                  className="mu-icon"
                  aria-label={'暂停下载 ' + title}
                  disabled={!!waiting}
                  onClick={() => action(j, 'pause')}
                >
                  <Pause size={17} />
                </button>
              )}
              {resume && (
                <button
                  className="mu-icon"
                  aria-label={'继续下载 ' + title}
                  disabled={!!waiting}
                  onClick={() => action(j, 'resume')}
                >
                  <RefreshCw size={17} />
                </button>
              )}
              {j.state === 'done' && j.path && (
                <button
                  className="mu-icon"
                  aria-label={'播放 ' + title}
                  onClick={() =>
                    session.play({ ...fileTrack(j.path!, j.done, j.changed), title: j.title, artist: j.artist })
                  }
                >
                  <Play size={17} />
                </button>
              )}
              {j.state !== 'saving' &&
                (live || j.state === 'paused' ? (
                  <button
                    className="mu-icon"
                    disabled={!!waiting}
                    aria-label={'取消下载 ' + title}
                    onClick={() => action(j, 'cancel')}
                  >
                    <X size={18} />
                  </button>
                ) : (
                  <button
                    className="mu-icon"
                    disabled={!!waiting}
                    title="只移除任务记录，保留已下载文件"
                    aria-label={'移除任务记录 ' + title}
                    onClick={() => action(j, 'forget')}
                  >
                    <Trash2 size={16} />
                  </button>
                ))}
            </div>
            {(live || resume) && <TransferProgress job={j} />}
            {j.path && <small>{j.path}</small>}
            {j.error && <p className="mu-note">{j.error}</p>}
          </div>
        );
      })}
    </div>
  );
}
