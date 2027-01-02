import { useEffect, useRef, useState } from 'react';
import { Archive, History, Trash2 } from 'lucide-react';
import { isDuplicateImageError, isStaleConflict, visionApi } from '../../api';
import type { Project } from '../../types';
import { needsTakeover } from '../../safety.ts';
import type { RecognitionSettings } from '../../recognition/logic';
import type { Program } from '../workflow.ts';
import { regress, type Comparison, type InferAgain } from './regression.ts';
import { collectRecorded } from './sample.ts';
import { TracePlayer } from './TracePlayer';
import type { Recording } from './journal.ts';
import type { RunHistory } from './useRunHistory';
import { RUN_MS } from '../run.ts';
import './review.css';

interface Props {
  project: Project;
  inference: RecognitionSettings;
  history: RunHistory;
  program: Program | null;
  streaming: boolean;
  blocked: boolean;
  busy: boolean;
  setBusy: (value: boolean) => void;
  commit?: (project: Project) => void;
  annotate?: (id: string) => void;
}

const sourceName = { video: '视频', display: '共享', demo: '合成演练' };
function label(item: Recording) {
  return new Date(item.created).toLocaleString('zh-CN', { hour12: false }) + ' · ' +
    sourceName[item.source] + (item.source === 'demo' ? '' : item.mode === 'mock' ? '模拟' : '设备') +
    ' · ' + (item.outcome === 'complete' ? '完成' : '停止') + ' · ' + item.frames.length + ' 帧' +
    ' · 上限 ' + item.limit + ' 次 / ' + ((item.durationMs ?? RUN_MS) / 1_000) + ' 秒';
}

type Job = 'batch' | 'current' | 'original' | 'model' | 'sample';

export function ReviewPanel({ history, project, inference, program, streaming, blocked, busy, setBusy, commit, annotate }: Props) {
  const { records, selected, archived } = history;
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState(0);
  const [message, setMessage] = useState('');
  const [results, setResults] = useState<Comparison[]>([]);
  const [heading, setHeading] = useState('');
  const [sample, setSample] = useState('');
  const [deleting, setDeleting] = useState('');
  const controller = useRef<AbortController | null>(null);
  const cursor = selected ? Math.min(position, Math.max(0, selected.frames.length - 1)) : 0;
  const frame = selected?.frames[cursor];
  const disabled = busy || history.busy;
  const canRun = !disabled && !blocked;
  const usable = selected && !selected.restricted && !selected.truncated && !!selected.frames.length;
  const hasAll = usable && selected.frames.every((f) => f.image);
  const images = selected?.frames.filter((f) => f.image).length ?? 0;
  const compatible = selected && selected.classes.length === project.classes.length &&
    selected.classes.every((name, index) => name === project.classes[index]);

  useEffect(() => {
    setDeleting('');
    setSample('');
  }, [selected?.id, frame?.id]);
  useEffect(() => {
    setResults([]);
    setMessage('');
    controller.current?.abort();
  }, [program, inference.modelId, inference.backend, blocked]);
  useEffect(() => {
    if (streaming) controller.current?.abort();
  }, [streaming]);
  useEffect(() => () => {
    controller.current?.abort();
    controller.current = null;
  }, []);

  function choose(item: Recording, frameId?: number) {
    history.select(item.id);
    setPosition(Math.max(0, item.frames.findIndex((f) => f.id === frameId)));
    setMessage('');
  }

  async function start(job: Job) {
    if (!selected || !canRun || controller.current) return;
    const abort = new AbortController();
    controller.current = abort;
    const { signal } = abort;
    setBusy(true);
    setMessage('');
    setSample('');
    try {
      if (job === 'sample') {
        if (!commit || !frame || streaming) return;
        const added = await collectRecorded(selected, frame, project, signal, visionApi, commit);
        setSample(added.id);
        setMessage(added.message);
        return;
      }
      setResults([]);
      const set = job === 'batch' ? records : [selected];
      const current = job === 'current' || job === 'batch';
      if (current && !program) throw new Error('请先修复当前配置');
      let infer: InferAgain | undefined;
      if (job === 'model') {
        if (!compatible || !hasAll || !inference.modelId || streaming) throw new Error('缺少原图或可用模型');
        let count = 0;
        const { confidence, ocr, roi } = selected.inference;
        infer = async (image, cancel) => {
          setMessage('本机重识别 ' + (++count) + ' / ' + selected.frames.length);
          const result = await visionApi.inferFrame(project.id, {
            backend: inference.backend, modelId: inference.modelId, confidence, ocr, roi: ocr ? roi ?? undefined : undefined,
          }, image, cancel);
          if (needsTakeover(result, project.classes)) {
            await history.restrict(selected);
            throw new Error('识别到验证或登录，已停止重算并锁定图片');
          }
          return result;
        };
      }
      const comparisons = await regress(set, current ? program : null, signal, infer,
        (done) => setMessage('重算 ' + done + ' / ' + set.length));
      signal.throwIfAborted();
      setHeading(job === 'model' ? '模型 ' + inference.modelId + ' · 原流程' : current ? '当前流程' : '原配置');
      setResults(comparisons);
      setMessage('');
    } catch (error) {
      setMessage(signal.aborted ? '已取消' : isDuplicateImageError(error) ? '该帧已存在，未覆盖标注' :
        isStaleConflict(error) ? '项目版本已变化，请刷新后重试' :
        error instanceof Error ? error.message : '操作未完成');
    } finally {
      if (controller.current === abort) {
        controller.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <details className="vf-review" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary><History size={14} /> 运行记录与回归 <span>{records.length} 轮</span></summary>
      {open && <>
        <p className="vf-hint">当前页面暂存最近 6 轮。手动保存后可在此浏览器重新打开，每个项目的每种适配器最多归档 8 轮、64 MiB 图片。</p>
        {history.message && <p role="alert">{history.message}</p>}
        {!selected ? <p>运行一次合成演练或模拟后，可在这里逐帧回放。</p> : <>
          <div className="vf-review-tools">
            <select aria-label="选择运行记录" value={selected.id} disabled={disabled} onChange={(e) =>
              choose(records.find((r) => r.id === e.target.value)!)}>
              {records.map((item) => <option key={item.id} value={item.id}>
                {archived(item) ? '已保存' : '临时'} · {label(item)}
              </option>)}
            </select>
            {!archived(selected) && <button type="button" className="vr-button"
              disabled={disabled || blocked} onClick={() => void history.change(selected, false)}>
              <Archive size={14} />保存到本机{images ? '（含 ' + images + ' 张原图）' : '（仅记录）'}
            </button>}
            <button type="button" className="vr-button" disabled={disabled} onClick={() => {
              if (deleting !== selected.id) return setDeleting(selected.id);
              setPosition(0);
              setResults([]);
              void history.change(selected, true);
            }}>
              <Trash2 size={14} />{deleting === selected.id ? '确认删除本轮' : '删除记录'}
            </button>
            {deleting === selected.id && <button type="button" className="vr-button" onClick={() => setDeleting('')}>取消删除</button>}
          </div>
          {selected.restricted && <p role="alert">该轮触发安全接管，图片、重算和样本回流已锁定。删除已保存的记录可清除本机副本。</p>}
          <TracePlayer key={selected.id + String(selected.restricted)} record={selected} cursor={cursor} seek={setPosition}
            comparison={results.find((result) => result.id === selected.id)} />
          <div className="vf-review-tools">
            <button type="button" className="vr-button" disabled={!canRun || !usable} onClick={() => void start('original')}>按原配置重算</button>
            <button type="button" className="vr-button" disabled={!canRun || !usable || !program} onClick={() => void start('current')}>按当前配置重算</button>
            <button type="button" className="vr-button" disabled={!canRun || !program} onClick={() => void start('batch')}>批量回归（{records.length}）</button>
            <button type="button" className="vr-button" disabled={!canRun || !hasAll || !compatible || !inference.modelId || streaming}
              onClick={() => void start('model')}>用所选模型重识别</button>
            {commit && <button type="button" className="vr-button" disabled={!canRun || streaming || !frame?.image || selected.restricted}
              onClick={() => void start('sample')}>第 {frame?.id ?? '—'} 帧加入待审</button>}
            {sample && annotate && <button type="button" className="vr-button" onClick={() => annotate(sample)}>去标注</button>}
            {busy && <button type="button" className="vr-button" onClick={() => controller.current?.abort()}>取消操作</button>}
          </div>
          <p className="vf-hint">固定观测按原时间重算，使用即时模拟 ACK，绝不连接设备。检测框变化按同类框重叠率 50% 匹配，不能据此判断模型准确率。</p>
          <p className="vf-hint">已保留 {images} / {selected.frames.length} 张原图。停止识别后，原图齐全且类别一致时可以用上方所选模型复跑。手动加入待审只写入原图和原检测框，不采用重识别框。</p>
          {message && <p role="status">{message}</p>}
          {!!results.length && <section className="vf-diffs">
            <strong>{heading} · 点击结果定位原记录</strong>
            {results.map((r) => {
              const run = records.find((item) => item.id === r.id);
              if (!run) return null;
              return <button key={r.id} type="button" data-status={r.status} disabled={disabled}
                onClick={() => choose(run, r.first ?? r.firstBox)}>
                <span>{label(run)}</span>
                <strong>{r.status === 'insufficient' ? '不可比较 · ' : r.first ? '首个分歧 #'+ r.first + ' · ' : ''}{r.detail}</strong>
                {r.sent !== undefined && <span>尝试 {run.sent} → {r.sent} · 复核 {run.verified} → {r.verified}</span>}
                {r.boxChanges !== undefined && <span>检测框变化 {r.boxChanges} 帧{r.firstBox && ' · 首帧 #' + r.firstBox}</span>}
              </button>;
            })}
          </section>}
        </>}
      </>}
    </details>
  );
}
