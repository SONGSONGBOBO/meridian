import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Copy, Plus, Play, Save, Square, Trash2 } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import type { Target } from '../capture/source.ts';
import { baseGesture, type Gesture } from './gestures.ts';
import { StrokeEditor } from './GestureEditor';
import { StateEditor } from './StateEditor';
import { TimeField } from './TimeField';
import { v2Limits, v3Limits, type DeviceLimits } from './capabilities.ts';
import { milliseconds } from './timing.ts';
import {
  compileTrial, describeHeldState, describeStateOperation, exeName, hasRanges, heldStateAt,
  heldStateBefore, heldStateForStatus, maxWait, newStep, planError, planLabel, readTrial, readTrialDuration, requestFor,
  sampleSteps, stepCopy, stepLabel, trialKey, TrialSession, windowMatches,
  type HeldState, type StateOperation, type TrialAction, type TrialRequest, type TrialStep, type TrialStatus,
} from './trial';
import './trial.css';

export interface TestWindow {
  project: string; windows: Target[]; target?: Target;
  choose: (target: Target | undefined) => void;
}
interface Props extends TestWindow {
  serial: string; disabled: boolean; lock: (active: boolean) => void;
  limits?: DeviceLimits;
}

const emptyHeld: HeldState = { keys: [], button: null };

/** A seven-step fixture: hold, >3 s later tap X, press another key and a mouse button, release one by one. */
export function sampleStateSteps(): TrialStep[] {
  return [
    { waitMs: 0, action: { kind: 'press', keys: ['ArrowRight'], button: null } },
    { waitMs: 3100, action: baseGesture({ kind: 'keyTap', key: 'KeyX', holdMs: 80 }) },
    { waitMs: 120, action: { kind: 'press', keys: ['KeyW'], button: null } },
    { waitMs: 80, action: { kind: 'press', keys: [], button: 'left' } },
    { waitMs: 160, action: { kind: 'release', keys: [], button: 'left' } },
    { waitMs: 100, action: { kind: 'release', keys: ['KeyW'], button: null } },
    { waitMs: 500, action: { kind: 'releaseAll', keys: [], button: null } },
  ];
}

function Timeline({ steps, states, selected, select, active }: {
  steps: TrialStep[]; states?: HeldState[]; selected: number; select: (i: number) => void; active: number;
}) {
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const container = list.current;
    const current = container?.querySelector<HTMLElement>('button[aria-pressed="true"]');
    if (!container || !current) return;
    if (current.offsetLeft < container.scrollLeft) container.scrollLeft = current.offsetLeft;
    else if (current.offsetLeft + current.offsetWidth > container.scrollLeft + container.clientWidth)
      container.scrollLeft = current.offsetLeft + current.offsetWidth - container.clientWidth;
  }, [selected, steps.length]);
  return <ol className="vt-timeline" aria-label="测试顺序" ref={list}>
    {steps.map((step, index) => {
      const action = step.action;
      const duration = action.kind === 'stroke'
        ? action.leadMs + action.tailMs + (action.twice ? action.holdMs * 2 + 85 : action.holdMs)
        : 0;
      const width = Number.isFinite(duration + step.waitMs) && step.waitMs >= 0 && duration > 0
        ? Math.min(100, Math.max(4, 100 * duration / (step.waitMs + duration))) : 0;
      const state = states?.[index];
      return <li key={index}>
        <button type="button" onClick={() => select(index)} aria-pressed={index === selected}
          aria-current={active === index + 1 ? 'step' : undefined}
          title={stepLabel(step, v3Limits)}>
          <span className="vt-caption">
            <b>{index + 1}</b>
            {index === 0 ? '起始等待' : '间隔'} {milliseconds(step.waitMs, step.waitMaxMs)}
          </span>
          <strong>{stepLabel(step, v3Limits)}</strong>
          <span className="vt-state">{state ? describeHeldState(state) : '状态待修正'}</span>
          <span className="vt-track"><span style={{ width: width + '%' }} /></span>
        </button>
      </li>;
    })}
  </ol>;
}

export function CustomTrial({ project, serial, disabled, lock, target, windows, choose, limits }: Props) {
  const key = trialKey(project);
  const cap = limits ?? v2Limits;
  const v3 = cap.stateLeaseMs > 0;
  const [saved] = useState(() => {
    try { return readTrial(window.localStorage, key, cap); } catch { return null; }
  });
  const [steps, setSteps] = useState<TrialStep[]>(saved ?? [newStep()]);
  const [durationMs, setDurationMs] = useState(() => {
    try { return readTrialDuration(window.localStorage, key, cap); } catch { return 30_000; }
  });
  const [selected, select] = useState(0);
  const [external, toWindow] = useState(false);
  const [search, setSearch] = useState('');
  const [note, setNote] = useState(saved ? '' : '未载入已保存方案：可能包含当前设备未开放的 V3 操作，原保存未被改写');
  const [status, update] = useState<TrialStatus>();
  const [chosen, setChosen] = useState<TrialRequest['steps']>();
  const running = useRef<TrialSession | null>(null);
  const [busy, setBusy] = useState(false);
  const current = steps[selected] ?? steps[0];
  const error = planError(steps, cap, v3 ? durationMs : undefined);
  const preview = useMemo(() => {
    try { return compileTrial(steps, v3Limits); } catch { return null; }
  }, [steps]);
  const requiresV3 = useMemo(() => steps.some((step) => step.action.kind !== 'stroke') ||
    (!planError(steps, v3Limits) && !!planError(steps, v2Limits)), [steps]);
  const filtered = windows.filter((w) => windowMatches(w, search));
  const match = target && filtered.some((w) => w.hwnd === target.hwnd && w.birth === target.birth &&
    w.pid === target.pid && w.path === target.path);
  const blocked = busy || disabled || !!error || (external && !match);
  const budget = error ? null : planLabel(steps, cap);
  const isMotion = steps.some((step) => step.action.kind === 'stroke' && step.action.pointer.kind !== 'current');
  const activeHeld = status && chosen ? heldStateForStatus(chosen, status) :
    preview?.states[selected] ?? emptyHeld;
  const previousHeld = heldStateBefore(steps, selected);
  const waitLabel = selected === 0 ? '起始等待' :
    previousHeld.keys.length || previousHeld.button ? '上一步状态确认后等待' : '上一步释放后间隔';
  const capacityNote = v3
    ? `V3 已开放：最多 ${cap.maxActions} 步、最长 ${cap.maxRunMs / 1000} 秒、单次/连续按住 ${cap.maxHoldMs / 1000} 秒、${cap.maxPatterns} 种模板。`
    : requiresV3
      ? `当前为 V2 设备。此方案包含 V3 按住状态或超出 V2 范围，不能发送，也不会自动改写方案。完成 mrv1-rust-ram-3/flash-3 自检后解锁。`
      : `当前为 V2 定时键鼠：最多 ${cap.maxActions} 步、单次及整轮约 ${cap.maxRunMs / 1000} 秒、按住最长 ${cap.maxHoldMs / 1000} 秒。V3 才支持 30 秒保持与持续状态。`;

  useEffect(() => {
    function escape(event: KeyboardEvent) { if (event.key === 'Escape') void running.current?.stop(); }
    function hide() { if (document.hidden) void running.current?.stop(); }
    document.addEventListener('keydown', escape);
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('keydown', escape);
      document.removeEventListener('visibilitychange', hide);
      const session = running.current;
      running.current = null;
      if (session) { void session.stop(); lock(false); }
    };
  }, [lock]);

  const edit = useCallback((next: TrialStep[], index = selected) => {
    if (running.current) return;
    setSteps(next); select(index); update(undefined); setChosen(undefined); setNote('未保存');
  }, [selected]);
  const replace = useCallback((patch: Partial<TrialStep>) => {
    edit(steps.map((step, index) => index === selected ? { ...step, ...patch } : step));
  }, [edit, selected, steps]);
  const updateAction = useCallback((action: TrialAction) => replace({ action }), [replace]);
  const insertAction = useCallback((action: TrialAction, waitMs = 200) => {
    if (running.current || steps.length >= cap.maxActions) return;
    const next = steps.slice();
    next.splice(selected + 1, 0, { waitMs, action });
    edit(next, selected + 1);
  }, [cap.maxActions, edit, selected, steps]);
  function move(index: number) {
    if (index < 0 || index >= steps.length) return;
    const next = steps.slice();
    [next[selected], next[index]] = [next[index], next[selected]];
    edit(next, index);
  }
  function save() {
    if (error || busy) return;
    try {
      localStorage.setItem(key, JSON.stringify(steps));
      if (v3) localStorage.setItem(key + ':duration', JSON.stringify(durationMs));
      setNote('已保存到本机项目');
    } catch { setNote('保存失败，本次仍可使用'); }
  }
  async function run() {
    if (blocked || running.current) return;
    const session = new TrialSession(invoke);
    running.current = session;
    setBusy(true); lock(true);
    update({ phase: 'confirm', step: 0, detail: '请在专窗核对本轮目标和动作', rows: [], done: false });
    try {
      const request = requestFor(serial, steps, external, match ? target : undefined, undefined, cap,
        v3 ? durationMs : undefined);
      setChosen(request.steps);
      await session.run(request, (state) => {
        if (running.current === session) update(state);
      });
    } catch (reason) {
      if (running.current === session)
        update((last) => ({ phase: 'stopped', step: last?.step ?? 0, detail: String(reason), rows: last?.rows ?? [], done: true }));
    } finally {
      if (running.current === session) { running.current = null; setBusy(false); lock(false); }
    }
  }

  const currentStateNote = current.action.kind === 'state'
    ? '这是完整的持续按住状态'
    : current.action.kind === 'press' || current.action.kind === 'release' || current.action.kind === 'releaseAll'
      ? '编辑器只保存按下或松开操作，下发前折算为完整持续按住状态'
      : '定时动作会叠加在当前持续按住的键或鼠标按钮上，结束后自动恢复原状态';

  return <div className="vt-custom">
    <fieldset className="vt-setup" disabled={busy}>
      <div className="vt-scope">
        <strong>测试目标</strong>
        <div role="group" aria-label="测试目标" className="vt-tabs">
          <button type="button" aria-pressed={!external} onClick={() => { toWindow(false); update(undefined); }}>测试专窗</button>
          <button type="button" aria-pressed={external} onClick={() => { toWindow(true); update(undefined); }}>选中进程</button>
        </div>
        <span>{external ? '仅向明确选中的前台窗口发送' : '专窗可核对实际收到的按下和释放事件'}</span>
      </div>
      {external && <>
        <div className="vt-target">
          <input type="search" aria-label="查找进程" placeholder="进程名、PID 或窗口标题" value={search}
            onChange={(event) => { setSearch(event.target.value); update(undefined); }} />
          <select aria-label="实测进程与窗口" value={match ? target?.hwnd : ''} onChange={(event) => {
            choose(filtered.find((window) => window.hwnd === event.currentTarget.value)); update(undefined);
          }}>
            <option value="">{filtered.length ? '选择一个可见窗口' : '没有匹配的窗口'}</option>
            {filtered.map((window) => <option key={window.hwnd} value={window.hwnd}>
              {exeName(window)} · PID {window.pid} · {window.title} · HWND {window.hwnd}
            </option>)}
          </select>
        </div>
        {target && match && <div className="vt-path">{target.path}</div>}
        <p className="vt-help">只测试已获授权的程序。确认后请在 10 秒内切到指定窗口，鼠标动作需把指针留在窗口内容区。切走即停，不采集画面。</p>
      </>}
      <div className={`vt-capability ${v3 ? 'is-v3' : 'is-v2'}`} role="status">
        <strong>{v3 ? 'V3 按键状态时序已开放' : requiresV3 ? 'V3 方案已保留，当前设备不能发送' : 'V2 定时键鼠模式'}</strong>
        <span>{capacityNote}</span>
      </div>
      <div className="vt-head">
        <strong>动作顺序</strong>
        <span>{steps.length} / {cap.maxActions} 步</span>
        {budget !== null && <span>计划 {budget}{isMotion ? '（每次定位预留 1200 ms）' : ''}</span>}
        {v3 && <label className="vt-duration">总时长
          <input type="number" aria-label="授权总时长 ms" min={1000} max={cap.maxRunMs} step={100}
            value={Number.isFinite(durationMs) ? durationMs : ''}
            onChange={(event) => { setDurationMs(event.currentTarget.valueAsNumber); update(undefined); }} />
          ms
        </label>}
        {steps.length > 5 && <label className="vt-step-select">当前
          <select aria-label="选择当前步骤" value={selected} onChange={(event) => select(Number(event.target.value))}>
            {steps.map((step, index) => <option key={index} value={index}>{index + 1}. {stepLabel(step, v3Limits)}</option>)}
          </select>
        </label>}
        <button type="button" className="vr-button" onClick={() => edit(sampleSteps(), 0)}>示例 · 空格两次</button>
        {v3 && <button type="button" className="vr-button" onClick={() => edit(sampleStateSteps(), 0)}>示例 · 7 步长保持</button>}
        <button type="button" className="vr-button" onClick={() => edit([newStep()], 0)}>清空</button>
      </div>
      <Timeline steps={steps} states={preview?.states} selected={selected} select={select}
        active={busy ? status?.step ?? 0 : 0} />
      <div className="vt-tools">
        <TimeField label={waitLabel} min={0} max={maxWait}
          low={current.waitMs} high={current.waitMaxMs}
          change={(waitMs, waitMaxMs) => replace({ waitMs, waitMaxMs })} />
        <button type="button" className="vr-button" disabled={steps.length >= cap.maxActions}
          onClick={() => edit(stepCopy(steps, selected, false, cap), selected + 1)}><Plus size={14} />添加点按</button>
        {v3 && <button type="button" className="vr-button" disabled={steps.length >= cap.maxActions}
          onClick={() => insertAction({ kind: 'press', keys: [], button: null })}><Plus size={14} />添加按下</button>}
        {v3 && <button type="button" className="vr-button" disabled={steps.length >= cap.maxActions}
          onClick={() => insertAction({ kind: 'release', keys: [], button: null })}><Plus size={14} />添加松开</button>}
        {v3 && <button type="button" className="vr-button" disabled={steps.length >= cap.maxActions}
          onClick={() => insertAction({ kind: 'releaseAll', keys: [], button: null })}>添加全部松开</button>}
        <button type="button" className="vr-button" disabled={steps.length >= cap.maxActions}
          onClick={() => edit(stepCopy(steps, selected, true, cap), selected + 1)}><Copy size={14} />复制本步</button>
        <button type="button" className="vr-button" disabled={!selected} aria-label="上移本步" title="上移本步"
          onClick={() => move(selected - 1)}><ArrowUp size={15} /></button>
        <button type="button" className="vr-button" disabled={selected === steps.length - 1} aria-label="下移本步" title="下移本步"
          onClick={() => move(selected + 1)}><ArrowDown size={15} /></button>
        <button type="button" className="vr-button" aria-label="移除本步" title="移除本步" disabled={steps.length === 1}
          onClick={() => edit(steps.filter((_, index) => index !== selected), Math.max(0, selected - 1))}><Trash2 size={14} /></button>
      </div>
      {current.action.kind === 'stroke'
        ? <StrokeEditor key={selected} current={current.action} trial limits={cap}
            change={(action: Gesture) => updateAction(action)} disabled={busy} />
        : current.action.kind === 'state'
          ? <div className="vt-absolute">持续按住：{describeHeldState({ keys: current.action.keys, button: current.action.button })}。{currentStateNote}。</div>
          : <StateEditor key={selected} current={current.action as StateOperation} disabled={busy || !v3}
              change={(action) => updateAction(action)} />}
      <div className="vt-held" aria-label="按住状态反馈">
        <strong>{status ? '当前保持状态' : '所选步骤之后'}</strong>
        <span className="vt-held-value">{describeHeldState(activeHeld)}</span>
        <span>{status ? (busy ? '每 100 ms 核对原生状态与授权续租' : '本轮结果') :
          current.action.kind === 'stroke' ? currentStateNote : describeStateOperation(current.action as StateOperation)}</span>
      </div>
    </fieldset>
    <div className="vt-run">
      <span>{error || (external && !match ? '请先指定进程与窗口' : note || '只保存动作和时序，不保存目标或授权')}</span>
      <button type="button" className="vr-button" onClick={save} disabled={!!error || busy}><Save size={14} />保存方案</button>
      {busy ? <button type="button" className="vr-button is-danger" onClick={() => void running.current?.stop()}><Square size={14} />停止测试</button>
        : <button type="button" className="vr-button is-primary" disabled={blocked} onClick={() => void run()}>
          <Play size={14} />{external ? '核对进程测试' : '核对专窗测试'}
        </button>}
    </div>
    <p>{v3
      ? `每条等待 0–10000 ms；单独定时动作按压 30–${cap.maxHoldMs} ms；按住/松开状态不携带按压时长。每段连续按住不超过 ${cap.maxHoldMs} ms，结束前必须全松开；最长总预算为所选授权时长减 1000 ms。`
      : `等待与间隔为 0–10000 ms，按住为 30–${cap.maxHoldMs} ms。首步从窗口就绪起算，其余从上一步释放确认起算。随机时每步独立抽取整数毫秒，确认窗显示本轮取值。`}</p>
    {status && <div className="vt-report" role="status">
      <strong>{status.done ? (status.phase === 'completed' ? '测试完成' : '测试已停止') : status.step ? '第 ' + status.step + ' 步' : '准备中'}</strong>
      {' '}{status.detail}
      {status.phase === 'completed' && chosen && hasRanges(steps) &&
        <button type="button" className="vr-button" onClick={() => edit(chosen, 0)}>将本轮取值设为固定值</button>}
      {!!status.rows.length && <ol className="vp-results">
        {status.rows.map((row, index) => {
          const rowStep = chosen?.[index] ?? steps[index];
          const rowState = row.state ?? (chosen ? heldStateAt(chosen, row.step) : emptyHeld);
          const stateStep = rowStep?.action.kind === 'state' ||
            rowStep?.action.kind === 'press' || rowStep?.action.kind === 'release' ||
            rowStep?.action.kind === 'releaseAll';
          return <li key={row.step}>
            <span>{row.step}. {index ? '间隔' : '等待'} {chosen?.[index].waitMs ?? steps[index].waitMs} ms · {stepLabel(rowStep, v3Limits)}</span>
            <span>{index ? '实际间隔' : '实际等待'} {row.waitMs.toFixed(1)} ms · {stateStep ? '下发到状态确认' : '下发到释放确认'} {row.elapsedMs.toFixed(1)} ms
              {row.events !== null && ' · ' + row.events + ' 个事件'}{row.position && ' · 落点 ' + row.position.join(', ')}
              {' · 状态 ' + describeHeldState(rowState)}{row.effect && ' · ' + row.effect}</span>
          </li>;
        })}
      </ol>}
    </div>}
  </div>;
}
