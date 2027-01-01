import { useEffect, useRef, useState } from 'react';
import { FileVideo, Monitor, Pause, Play, RefreshCw, Square } from 'lucide-react';
import { getRuntime } from '../../../lib/runtime';
import { useRecognitionModels } from '../recognition/useRecognitionModels';
import type { VisionPanelProps } from '../types';
import { CaptureSession, type Config, type Stats } from './session';
import { chooseProgram, windowsList, type Target } from './source';
import '../workspace.css';

const labels = { opening: '等待授权', waiting: '等待窗口', recording: '正在采集', paused: '已暂停', closing: '正在封装', ended: '已结束' };

export function CapturePanel({ project, onProject, onAnnotate, backends }: VisionPanelProps) {
  const runtime = getRuntime();
  const desktop = runtime.desktop && runtime.platform === 'windows';
  const [source, setSource] = useState(desktop ? 'window' : 'browser');
  const [items, setItems] = useState<Target[]>([]);
  const [selected, setSelected] = useState<Target>();
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const [options, setOptions] = useState<Omit<Config, 'source'>>({
    mode: 'smart', videoFps: 0, previewHz: 3, interval: 1000, limit: 100, expected: -1, modelId: '', ocr: false,
  });
  const { modelJobs, error: modelsError } = useRecognitionModels(project.id);
  const [stats, setStats] = useState<Stats>();
  const [url, setUrl] = useState('');
  const session = useRef<CaptureSession | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const busy = !!stats && stats.phase !== 'ended';
  const clip = stats?.output?.video;
  useEffect(() => {
    if (!clip) { setUrl(''); return; }
    const link = URL.createObjectURL(clip);
    setUrl(link);
    return () => URL.revokeObjectURL(link);
  }, [clip]);
  useEffect(() => {
    function hide() { if (document.hidden) void session.current?.stop('页面已隐藏，采集结束'); }
    function unload() { const job = session.current; session.current = null; void job?.stop(); }
    window.addEventListener('pagehide', unload);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('pagehide', unload);
      document.removeEventListener('visibilitychange', hide);
      unload();
    };
  }, []);
  async function refresh() {
    setError('');
    setSelected(undefined);
    try { setItems(await windowsList()); } catch (e) { setError(String(e)); }
  }
  useEffect(() => { if (desktop) void refresh(); }, [desktop]);
  async function browse() {
    setError('');
    try { const program = await chooseProgram(); if (program) setPath(program); } catch (e) { setError(String(e)); }
  }
  function patch(value: Partial<typeof options>) { setOptions((prev) => ({ ...prev, ...value })); }
  const invalid = (source === 'window' && !selected) || (source === 'program' && !path) ||
    (!options.videoFps && options.mode === 'none') || (options.mode === 'hard' && !options.modelId);
  function start() {
    if (!canvas.current || busy || invalid) return;
    setError('');
    canvas.current.width = 1;
    const job = new CaptureSession({
      ...options, source: source === 'browser' ? { kind: 'browser' }
        : source === 'window' ? { kind: 'window', target: selected! } : { kind: 'program', path },
    }, project, canvas.current, (value) => { if (session.current === job) onProject(value); },
    (value) => { if (session.current === job) setStats(value); });
    session.current = job;
    void job.start();
  }
  const phase = stats?.phase;
  return <section className="vw-layout" aria-label="数据采集">
    <div className="vw-card">
      <h2><Monitor size={17}/> 采集设置</h2>
      <fieldset disabled={busy}>
        <label>来源<select value={source} onChange={(e) => setSource(e.target.value)}>
          {desktop && <><option value="window">正在运行的窗口</option><option value="program">等待程序启动</option></>}
          <option value="browser">手动共享窗口</option>
        </select></label>
        {source === 'window' && <>
          <div className="vw-row"><select aria-label="采集窗口" value={selected?.hwnd ?? ''} onChange={(e) => setSelected(items.find((item) => item.hwnd === e.target.value))}>
            <option value="">选择可见窗口</option>{items.map((t) => <option key={t.hwnd} value={t.hwnd}>{t.title} · PID {t.pid}</option>)}
          </select><button className="vision-secondary-button" onClick={refresh} aria-label="刷新窗口"><RefreshCw size={14}/></button></div>
          <p>{selected?.path || '请将目标窗口完整放在屏幕内，保持可见后刷新列表。'}</p>
        </>}
        {source === 'program' && <>
          <button className="vision-secondary-button" onClick={browse}>选择应用程序 .exe</button>
          <p>{path || '只等待所选程序的唯一可见窗口，最长 15 分钟。'}</p>
        </>}
        <div className="vw-pair">
          <label>录像<select value={options.videoFps} onChange={(e) => patch({ videoFps: +e.target.value })}>
            <option value={0}>关闭</option><option value={15}>15 FPS</option><option value={30}>30 FPS</option>
          </select></label>
          <label>预览上限<select value={options.previewHz} onChange={(e) => patch({ previewHz: +e.target.value })}>
            {[1, 2, 3, 5].map((v) => <option key={v} value={v}>{v} FPS</option>)}
          </select></label>
        </div>
        <label>训练抽帧<select value={options.mode} onChange={(e) => patch({ mode: e.target.value as Config['mode'] })}>
          <option value="smart">智能去重</option><option value="interval">定时抽帧</option>
          <option value="hard">筛选模型难例</option><option value="none">关闭抽帧</option>
        </select></label>
        {options.mode !== 'none' && <div className="vw-pair">
          <label>最短间隔<select value={options.interval} onChange={(e) => patch({ interval: +e.target.value })}>
            {[500, 1000, 2000, 5000, 10000].map((v) => <option key={v} value={v}>{v / 1000} 秒</option>)}
          </select></label>
          <label>待审上限<select value={options.limit} onChange={(e) => patch({ limit: +e.target.value })}>
            {[20, 50, 100, 200].map((v) => <option key={v} value={v}>{v} 张</option>)}
          </select></label>
        </div>}
        {options.mode === 'hard' && <>
          <label>检测模型<select value={options.modelId} onChange={(e) => patch({ modelId: e.target.value })}>
            <option value="">{modelJobs.length ? '选择模型' : '暂无可用模型'}</option>
            {modelJobs.map((job) => <option key={job.id} value={job.id}>{job.backend} · {job.id.slice(0, 12)}</option>)}
          </select></label>
          <label>预期目标<select value={options.expected} onChange={(e) => patch({ expected: +e.target.value })}>
            <option value={-1}>任意目标</option>{project.classes.map((name, i) => <option key={i} value={i}>{name}</option>)}
          </select></label>
          {(backends.ocr || backends.python) && <label className="vw-inline"><input type="checkbox" checked={options.ocr}
            onChange={(e) => patch({ ocr: e.target.checked })}/>同时检查登录和验证文字</label>}
          <p>{modelsError || '预期目标缺失或置信度低于 55% 时保留候选图，需人工复核。'}</p>
        </>}
      </fieldset>
      <p>只采集已获授权的画面。离开此页会停止采集，单次最长 30 分钟。抽帧直接加入当前项目，按会话分组。</p>
      {options.videoFps > 0 && <p>{source === 'browser' ? '无声录像最多约 256 MiB，停止后请在离开前下载。' : '无声 MP4 保存到“视频 / Meridian Vision”。暂停后继续会分段保存。'}</p>}
    </div>
    <div className="vw-card vw-live">
      <div className="vw-toolbar">
        <h2><span className="vw-dot" data-live={phase === 'recording'} />{phase ? labels[phase] : '采集预览'}{stats?.pid ? ' · PID ' + stats.pid : ''}</h2>
        <div className="vw-row">
          {!busy ? <button className="vision-primary-button" disabled={invalid} onClick={start}><Play size={14}/>{source === 'program' ? '开始等待' : '开始采集'}</button>
            : <>
              {(phase === 'recording' || phase === 'paused') && <button className="vision-secondary-button" onClick={() => session.current?.pause(phase !== 'paused')}>
                {phase === 'paused' ? <><Play size={14}/>继续</> : <><Pause size={14}/>暂停</>}</button>}
              <button className="vision-danger-button" disabled={phase === 'closing'} onClick={() => void session.current?.stop()}><Square size={14}/>停止</button>
            </>}
        </div>
      </div>
      <div className="vw-preview">
        <canvas ref={canvas} hidden={!stats?.seen} />
        {!stats?.seen && <><FileVideo size={36}/><strong>{phase === 'waiting' ? '等待目标窗口出现' : '等待首帧'}</strong>
          <span>录像与抽帧独立运行 · 此页不会发送键鼠操作</span></>}
      </div>
      <div className="vw-stats">{[['预览帧', stats?.seen], ['跳过相似', stats?.similar], ['新增待审', stats?.saved],
        ...(source !== 'browser' ? [['繁忙跳过', stats?.skipped], ['录像帧', stats?.frames]] : [])].map(([label, value]) =>
        <div key={label}><span>{label}</span><strong>{value ?? 0}</strong></div>)}</div>
      {(error || stats?.error) && <p role="alert">{error || stats?.error}</p>}
      {stats?.saved === options.limit && <p>已达到本组待审上限，停止抽帧。</p>}
      {stats?.output?.files.map((file) => <p key={file}>{file}</p>)}
      <div className="vw-row">
        {url && <a className="vision-secondary-button" download={stats?.group + (clip?.type.includes('mp4') ? '.mp4' : '.webm')} href={url}>下载录像</a>}
        {!busy && stats?.last && <button className="vision-secondary-button" onClick={() => onAnnotate(stats.last!)}>标注最近一张</button>}
        {!!stats?.saved && <p>{stats.group}</p>}
      </div>
    </div>
  </section>;
}
