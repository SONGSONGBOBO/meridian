import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Check, ChevronRight, FlaskConical, Play, ShieldAlert, Square, Usb } from 'lucide-react';
import { actionSignature, describeSafeAction, webSerialSupport } from '../actions/serial.ts';
import { GestureEditor } from '../pico/GestureEditor';
import { displayed, problem, loadBindings, settingsKey, type Bindings } from '../pico/gestures.ts';
import { stateActionFor } from '../pico/driver.ts';
import { v2Limits, v3Limits, type DeviceLimits } from '../pico/capabilities.ts';
import { needsTakeover } from '../safety.ts';
import type { Project } from '../types';
import { dnf } from './dnf.ts';
import { rehearseDnf, rehearseTracking, type DemoFrame } from './demo.ts';
import type { CombatFrame } from './combat.ts';
import { CombatReadout, TrackingReplay } from './CombatReadout';
import { CalibrationPanel } from './CalibrationPanel';
import { calibrationError, calibrationKey, fullCalibration, matchesSize, readCalibration, type Aim, type Calibration } from './calibration.ts';
import { capabilityLabels } from './driver.ts';
import { adapters, compile, defaultSettings, readSettings, storageKey, validOptions } from './program.ts';
import { RecipeEditor } from './RecipeEditor';
import { FlowEditor } from './FlowEditor';
import { rehearseFlow } from './flowRehearsal.ts';
import { flowKey, loadDraft, starterFlow, type FlowDraft } from './flow.ts';
import { MAX_STEPS, RUN_MS, type Input, type Report } from './run.ts';
import { useFactoryRun } from './useFactoryRun';
import { useIdentity } from '../identity/useIdentity';
import { skillList } from './skills.ts';
import { useRunHistory } from './review/useRunHistory';
import { ReviewPanel } from './review/ReviewPanel';
import {
  HOLD_MIN_DETECTION_HZ, HOLD_RECOMMENDED_DETECTION_HZ, HoldCadencePolicy,
  holdCadenceBlocked, holdCadenceRequired as requiresHoldCadence,
} from './holdCadence.ts';
import type { RecognitionSettings } from '../recognition/logic';
import type { Adapter, Settings } from './workflow.ts';
import './factory.css';

interface Props {
  project: Project;
  modelId: string;
  inference: RecognitionSettings;
  group: string;
  onCommit?: (project: Project) => void;
  onAnnotate?: (id: string) => void;
  context: string;
  input: Input;
  onCombat: (combat: CombatFrame | null) => void;
  onAim: (aim: Aim | null) => void;
  previewRef: RefObject<HTMLCanvasElement | null>;
  sampleUrl: string | null;
  onStop: () => void;
  detectionHz: number;
  setDetectionHz: (hz: number) => void;
}

export default function FactoryPanel(props: Props) {
  const [adapter, choose] = useState(dnf);
  const cadencePolicy = useRef<HoldCadencePolicy | null>(null);
  if (!cadencePolicy.current && props.modelId) {
    cadencePolicy.current = new HoldCadencePolicy(props.detectionHz);
  }
  return <Workbench key={props.project.id + ':' + adapter.id} {...props} adapter={adapter} choose={choose}
    cadencePolicy={cadencePolicy.current} />;
}

function Workbench({ project, input: source, modelId, inference, group, onCommit, onAnnotate, context, onStop,
  onCombat, onAim, previewRef, sampleUrl, adapter, choose, detectionHz, setDetectionHz, cadencePolicy }: Props & {
  adapter: Adapter;
  choose: (adapter: Adapter) => void;
  cadencePolicy: HoldCadencePolicy | null;
}) {
  const { classes, id } = project;
  const [base, setSettings] = useState(() => readSettings(id, adapter, classes));
  const identity = useIdentity(adapter === dnf, id, classes, base, source, previewRef, context);
  const { settings } = identity;
  const key = settingsKey(id, adapter.id);
  const localInput = identity.input.local;
  const usingLocal = !!source.local;
  const compileLimits = usingLocal ? (localInput?.limits ?? v2Limits) : v2Limits;
  const [bindings, setBindings] = useState<Bindings | null>(() => {
    try {
      const loaded = loadBindings(window.localStorage, key, compileLimits);
      if (loaded !== null || compileLimits.stateLeaseMs > 0) return loaded;
      return loadBindings(window.localStorage, key, v3Limits);
    } catch { return null; }
  });
  const [bindingWarning, setBindingWarning] = useState(false);
  useEffect(() => {
    if (!usingLocal || bindings !== null) return;
    try {
      const loaded = loadBindings(window.localStorage, key, compileLimits);
      if (loaded !== null) {
        setBindings(loaded);
        return;
      }
      if (compileLimits.stateLeaseMs <= 0) {
        const recovered = loadBindings(window.localStorage, key, v3Limits);
        if (recovered !== null) setBindings(recovered);
      }
    } catch {}
  }, [usingLocal, key, compileLimits.stateLeaseMs, bindings]);
  const local = localInput && {
    ...localInput, bindings: bindings ?? {}, size: identity.input.dimensions,
  };
  const input = { ...identity.input, local };
  const localWidth = local?.size?.width;
  const localHeight = local?.size?.height;
  const [draft, setDraft] = useState(() => loadDraft(id, adapter));
  const [selected, setSelected] = useState(0);
  const [draftError, setDraftError] = useState(false);
  const [mapping, setMapping] = useState(() => adapter === dnf ? null : readCalibration(id));
  const [mappingError, setMappingError] = useState(false);
  const flow = draft?.enabled ? draft.flow : undefined;
  const [saveError, setSaveError] = useState(false);
  const [alternate, setAlternate] = useState<Set<string>>(new Set());
  const [demo, setDemo] = useState<{ report: Report; frames?: DemoFrame[]; custom?: boolean } | null>(null);
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoError, setDemoError] = useState(false);
  const { program, error } = useMemo(() => {
    if (!usingLocal) return compile(adapter, settings, classes, flow, mapping);
    const plain = compile(adapter, settings, classes, flow, undefined, undefined, compileLimits);
    if (!plain.program || !localWidth || !localHeight || !bindings) return plain;
    const targets = new Set(plain.program.actions.filter(a => a.kind === 'mouseClick' &&
      bindings[actionSignature(a)]?.pointer?.kind === 'recognition').map(actionSignature));
    return targets.size ? compile(adapter, settings, classes, flow,
      fullCalibration({ width: localWidth, height: localHeight }), targets, compileLimits) : plain;
  }, [adapter, classes, settings, flow, mapping, bindings, usingLocal, localWidth, localHeight, compileLimits]);
  const [editing, setEditing] = useState(!!error);
  useEffect(() => { setDemo(null); }, [context]);
  const [reviewBusy, setReviewBusy] = useState(false);
  const localActions = program?.actions ?? [settings.action];
  const bindingProblem = useCallback((g: Bindings[string]) => {
    const basic = problem(g, compileLimits);
    if (basic || !g.untilChanged) return basic;
    try {
      stateActionFor(g);
      return '';
    } catch (reason) {
      return reason instanceof Error ? reason.message : '保持至条件变化配置无效';
    }
  }, [compileLimits]);
  const usesHold = localActions.some(a => {
    const g = bindings?.[actionSignature(a)];
    return !!g?.untilChanged && bindingProblem(g) === '';
  });
  const verifiedV3 = usingLocal && !!localInput?.limits?.stateLeaseMs && compileLimits.stateLeaseMs > 0;
  const needsHoldCadence = requiresHoldCadence({
    local: usingLocal, verifiedV3, usesHold, modelSelected: !!modelId,
  });
  const blockedHoldCadence = holdCadenceBlocked(needsHoldCadence, detectionHz);
  const cadenceProblem = blockedHoldCadence
    ? '持续保持需至少 ' + HOLD_MIN_DETECTION_HZ + ' Hz 检测频率（当前 ' + detectionHz +
      ' Hz），低于要求不能开始真实授权；请先调为 ' + HOLD_RECOMMENDED_DETECTION_HZ + ' Hz。'
    : '';
  const runInput = { ...input, holdCadenceBlocked: blockedHoldCadence };
  const history = useRunHistory(id, adapter.id, {
    revision: project.revision, inference, group, source: input.live ? 'display' : 'video',
  });
  const run = useFactoryRun(program, context, runInput, onStop, flow ? selected : 0, history.record);
  const report = demo?.report ?? run.report;
  const blocked = needsTakeover(input.observation, classes);
  const current = run.frame?.decision;
  const mismatch = program?.calibration && input.dimensions && !matchesSize(program.calibration.source, input.dimensions);
  const aim = !blocked && !mismatch && current?.kind === 'action' ? current.step.aim : undefined;
  useLayoutEffect(() => { onAim(aim ?? null); }, [aim, onAim]);
  useLayoutEffect(() => () => onAim(null), [onAim]);
  const combat = blocked ? null : run.frame?.combat ?? null;
  useLayoutEffect(() => { onCombat(combat); }, [combat, onCombat]);
  useLayoutEffect(() => () => onCombat(null), [onCombat]);
  const support = webSerialSupport();
  const disabled = run.active || demoBusy || reviewBusy;
  const readyNotApproving = run.report?.phase === 'ready' && !run.report.approving;
  const showHoldCadence = needsHoldCadence && (!run.active || readyNotApproving);
  const cadenceButtonDisabled = disabled && !readyNotApproving;
  useEffect(() => {
    if (!cadencePolicy) return;
    const next = cadencePolicy.next({ required: needsHoldCadence, busy: disabled, detectionHz });
    if (next !== null) setDetectionHz(next);
  }, [cadencePolicy, needsHoldCadence, disabled, detectionHz, setDetectionHz]);
  useLayoutEffect(() => { identity.follow(disabled); });
  const reason = blocked ? '需要人工接管，请先处理验证或登录。'
    : mismatch ? '采集尺寸与标定不一致，请重新标定。'
    : error || (!modelId ? (adapter === dnf ? '选择已训练的检测模型，或用合成示例了解流程。' : '请选择已训练的检测模型。')
      : !input.running ? '先开始视频回放或授权窗口共享，再模拟当前流程。'
      : run.stale ? '识别帧已过期，等待新画面。'
      : !input.observation ? '等待第一帧完整识别结果。'
      : settings.requireIdentity && input.observation.selfIndex === undefined ? '等待本帧确认角色身份。'
      : current?.kind === 'stop' ? current.reason : '');
  const describe = (action: Settings['action']) => local ?
    (bindings?.[actionSignature(action)]?.untilChanged ? '保持至条件变化 · ' : '') +
      displayed(local.bindings, action, compileLimits) : describeSafeAction(action)
      .replace('当前指针位置', mapping ? '识别框中心' : '当前指针位置');
  const preview = mismatch ? '' : input.checkingText ? '正在核对同帧文字' :
    current?.kind === 'action' ? [current.step.label, current.reason, describe(current.step.action)].filter(Boolean).join(' · ') : current?.reason;
  const reusesTemplates = compileLimits.stateLeaseMs > 0 && localActions.some(a => {
    const g = bindings?.[actionSignature(a)];
    if (!g || g.untilChanged) return false;
    return ((g.holdMaxMs ?? g.holdMs) - g.holdMs + 1) *
      ((g.afterMaxMs ?? g.afterMs ?? 0) - (g.afterMs ?? 0) + 1) > 1;
  });
  const bindingError = local && (!bindings ? '保存的键鼠配置无效，请在下方重置' :
    localActions.map(a => {
      const g = bindings[actionSignature(a)];
      return g ? bindingProblem(g) || (g.pointer.kind === 'recognition' && a.kind !== 'mouseClick' ? '定位需要鼠标触发动作' : '') : '';
    }).find(Boolean));
  const localProblem = !local ? '' : !local.serial ? '先选择 Meridian Pico。' :
    bindingError ? bindingError :
    cadenceProblem ? cadenceProblem :
    !local.captureId || !input.image?.nativeFrame ? '等待已授权的本机窗口画面。' : '';
  const canUseDevice = !disabled && !reason && input.live && !blockedHoldCadence &&
    (local ? !localProblem : support.supported);
  const isDnf = adapter === dnf;
  const enabled = isDnf ? skillList(settings).filter((s) => s.enabled) : [];
  const mouse = !isDnf && (flow ? flow.nodes.some((n) => n.kind === 'respond' && n.action.kind === 'mouseClick')
    : settings.action.kind === 'mouseClick');

  const saveBindings = useCallback((next: Bindings) => {
    if (disabled) return;
    setBindings(next);
    setDemo(null);
    if (Object.values(next).some(g => bindingProblem(g))) {
      setBindingWarning(true);
      return;
    }
    try {
      window.localStorage.setItem(key, JSON.stringify(next));
      setBindingWarning(false);
    } catch { setBindingWarning(true); }
  }, [disabled, key, compileLimits, bindingProblem]);

  function changeMapping(value: Calibration | null) {
    if (disabled) return;
    setMapping(value);
    setDemo(null);
    try {
      if (!value) window.localStorage.removeItem(calibrationKey(id));
      else if (!calibrationError(value)) window.localStorage.setItem(calibrationKey(id), JSON.stringify(value));
      setMappingError(false);
    } catch { setMappingError(true); }
  }

  function updateDraft(next: FlowDraft, index = 0) {
    if (disabled) return;
    setDraft(next);
    setSelected(index);
    setDemo(null);
    setAlternate((prev) => new Set(next.flow.nodes.filter((n) => prev.has(n.id)).map((n) => n.id)));
    try {
      window.localStorage.setItem(flowKey(id, adapter), JSON.stringify(next));
      setDraftError(false);
    } catch {
      setDraftError(true);
    }
  }

  function update(patch: Partial<Settings>) {
    if (disabled) return;
    const next = { ...settings, ...patch };
    setDemo(null);
    if (identity.mode) {
      identity.edit(next);
      return;
    }
    setSettings(next);
    // Don't replace a valid stored profile while one coordinate is still blank.
    if (!validOptions(next)) return;
    try {
      window.localStorage.setItem(storageKey(id, adapter), JSON.stringify(next));
      setSaveError(false);
    } catch {
      setSaveError(true);
    }
  }

  async function example(kind: 'single' | 'tracking' | 'flow') {
    setDemo(null);
    setDemoBusy(true);
    setDemoError(false);
    try {
      if (kind === 'flow' && program?.plan) {
        setDemo({ report: await rehearseFlow(program, settings, alternate, history.demo), custom: true });
      } else {
        setDemo(kind === 'tracking' ? await rehearseTracking(history.demo) : { report: await rehearseDnf(history.demo) });
      }
    } catch {
      setDemoError(true);
    } finally {
      setDemoBusy(false);
    }
  }

  return (
    <section className="vf-panel" aria-label="自动化工作流">
      <div className="vf-header">
        <select aria-label="应用适配器" disabled={disabled} value={adapter.id}
          onChange={(event) => choose(adapters.find((item) => item.id === event.target.value)!)}>
          {adapters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <div className="vf-mode" role="group" aria-label="执行方式">
          <button type="button" disabled={disabled} aria-pressed={!flow}
            onClick={() => draft && updateDraft({ ...draft, enabled: false })}>单步模式</button>
          <button type="button" disabled={disabled} aria-pressed={!!flow}
            onClick={() => !flow && updateDraft({ enabled: true, flow: draft?.flow ?? starterFlow(adapter, settings) })}>流程编排</button>
        </div>
        <p>{flow ? '按画面条件推进，每次动作后单独复核。' : adapter.goal}</p>
        {isDnf && !flow && <div className="vf-controls">
          <button type="button" className="vr-button" disabled={disabled || blocked}
            onClick={() => void example('single')}>
            <FlaskConical size={14} />演练合成示例
          </button>
          <button type="button" className="vr-button" disabled={disabled || blocked}
            onClick={() => void example('tracking')}>
            <Play size={14} />演练跟踪与转身
          </button>
        </div>}
      </div>
      {isDnf && <div className="vf-identity">
        <label className="vr-inline-field"><span>身份定位</span>
          <select disabled={disabled} value={identity.mode} onChange={(e) => {
            identity.choose(e.target.value); setDemo(null); setSaveError(false);
          }}>
            <option value="">旧版 · 唯一自己框</option>
            <option value="auto" disabled={!identity.profiles.length}>自动识别已确认角色</option>
            {identity.profiles.map((p) => <option key={p.id} value={p.id}>{p.server} / {p.name} · {p.profession}</option>)}
          </select>
        </label>
        {!identity.profiles.length && <span>在「角色档案」确认身份后，可使用通用 character 框。</span>}
        {identity.role && <strong>{identity.role.name} · {identity.role.profession} · {
          identity.role.skills ? '专属技能' : identity.career?.skills ? '职业技能' : '项目技能'}</strong>}
        {identity.status && <span role="status">{identity.status}</span>}
        {identity.role && <div className="vf-controls">
          <button className="vr-button" disabled={disabled || !!error} onClick={() => identity.save('career')}>保存职业技能</button>
          <button className="vr-button" disabled={disabled || !!error} onClick={() => identity.save('personal')}>保存角色专属技能</button>
          <button className="vr-button" disabled={disabled || !identity.role.skills} onClick={() => identity.save('reset')}>恢复继承</button>
        </div>}
        {identity.message && <span>{identity.message}</span>}
      </div>}
      {draftError && <p role="alert">工作流未能写入本机存储，本次修改仅在当前页面有效。</p>}
      {flow ? <FlowEditor flow={flow} plan={program?.plan} error={error} dnf={isDnf} settings={settings} pointing={!!program?.calibration}
        classes={classes} selected={selected} disabled={disabled} report={report} select={setSelected}
        limits={run.report?.limits ?? compileLimits}
        alternate={alternate} blocked={blocked} rehearse={() => void example('flow')}
        toggle={(nodeId) => {
          const next = new Set(alternate);
          if (next.has(nodeId)) next.delete(nodeId);
          else next.add(nodeId);
          setAlternate(next);
          setDemo(null);
        }}
        update={(next, index) => updateDraft({ enabled: true, flow: next }, index)} />
      : <div className="vf-route" aria-label="流程步骤">
        {[
          isDnf ? '追踪并锁定目标' : '触发目标',
          isDnf ? '检查位置与朝向' : '连续命中',
          isDnf ? '按优先级选技能' : describe(settings.action),
          '复核操作结果',
        ].map((label, index) => (
          <div key={index} data-active={run.active && index === (run.report?.phase === 'verify' ? 3
            : run.report?.phase === 'sending' ? 2 : current?.kind === 'action' ? 1 : 0)}>
            {index > 0 && <ChevronRight size={15} aria-hidden="true" />}
            <span>{label}</span>
          </div>
        ))}
      </div>}
      {combat && !demo && <CombatReadout combat={combat} frameId={input.frameId} />}
      {!!demo?.frames?.length && <TrackingReplay frames={demo.frames} />}
      <details className="vf-setup" open={editing} onToggle={(event) => setEditing(event.currentTarget.open)}>
        <summary>
          类别与动作设置
          <span>{error || ((isDnf ? enabled.length + ' 个技能启用 · ' : '') +
            settings.stableFrames + ' 帧连续命中 · 最低置信度 ' + Math.round(settings.confidence * 100) + '%')}</span>
        </summary>
        <RecipeEditor adapter={adapter} classes={classes} value={settings} update={update} composed={!!flow}
          observation={input.observation} disabled={disabled} reset={() => update(defaultSettings(adapter, classes))} />
        {error && <p role="alert" className="vf-error">{error}</p>}
        {saveError && <p role="alert">无法写入本机存储，设置仅在当前页面有效。</p>}
      </details>

      {local && <GestureEditor actions={localActions} bindings={bindings} change={saveBindings}
        disabled={disabled} warning={bindingWarning} limits={compileLimits} />}
      {!local && mouse && <CalibrationPanel value={mapping} update={changeMapping} disabled={disabled}
        input={input} previewRef={previewRef} sampleUrl={sampleUrl} aim={aim} />}
      {mappingError && <p role="alert">标定设置仅本次有效，未能保存到本机。</p>}
      {report?.device && <DeviceFeedback report={report} />}
      {!run.active && <label className="vf-check vf-capture-record">
        <input type="checkbox" checked={history.keep} disabled={disabled || blocked}
          onChange={(e) => history.setKeep(e.target.checked)} />
        本轮暂存同帧图片，供模型复跑和难例回流（最多 16 MiB，可能含敏感画面）
      </label>}
      <div className="vf-console">
        <div className="vf-status">
          <strong>{run.active ? (run.report?.mode === 'pico' ? 'Pico 2' : '模拟运行') :
            input.observation ? '第 ' + input.frameId + ' 帧预判' : '等待识别'}</strong>
          {flow && <strong>步骤 {(run.active ? run.report!.index : selected) + 1} / {flow.nodes.length}</strong>}
          <span role="status">{run.active ? run.report?.detail : preview || reason}</span>
          {run.active && !!run.report?.limit &&
            <span>已发 {run.report.sent}/{run.report.limit} 次 · 最长 {run.report.durationMs / 1000} 秒 · 已复核 {run.report.verified} 次</span>}
        </div>
        <div className="vf-controls">
          {run.active ? (
            <>
              <button type="button" className="vr-button" onClick={() => run.stop()}>
                <Square size={13} /> 结束本轮
              </button>
              <button type="button" className={'vr-button is-danger' + (run.report?.mode === 'pico' ? ' vf-emergency' : '')} onClick={run.emergency}>
                <ShieldAlert size={15} /> 急停并停止捕获 · Esc
              </button>
            </>
          ) : (
            <>
              <button type="button" className="vr-button is-primary" disabled={disabled || !!reason}
                onClick={() => { setDemo(null); void run.connect('mock'); }}>
                <Play size={14} /> 模拟运行
              </button>
              <button type="button" className="vr-button" disabled={!canUseDevice}
                onClick={() => { if (!canUseDevice) return; setDemo(null); void run.connect('pico'); }}>
                <Usb size={14} /> {local ? '核对本机 Pico' : '连接 Pico 2'}
              </button>
            </>
          )}
        </div>
      </div>
      {showHoldCadence && <p className="vf-hint" role={blockedHoldCadence ? 'alert' : 'status'}>
        持续保持需每个新画面续期：主机 300 ms 保护、帧龄 ≤250 ms，检测频率至少 {HOLD_MIN_DETECTION_HZ} Hz。
        当前 {detectionHz} Hz。{blockedHoldCadence && '低于 ' + HOLD_MIN_DETECTION_HZ + ' Hz，真实授权已禁用。'}
        {detectionHz !== HOLD_RECOMMENDED_DETECTION_HZ && <button type="button" className="vr-button"
          disabled={cadenceButtonDisabled} onClick={() => setDetectionHz(HOLD_RECOMMENDED_DETECTION_HZ)}>
          调为 {HOLD_RECOMMENDED_DETECTION_HZ} Hz
        </button>}
      </p>}
      {!run.active && <p className="vf-hint">
        {preview && reason ? reason + ' ' : ''}
        {local ? localProblem || '本机只允许前台目标窗口。切换窗口即结束，Ctrl + Alt + F10 全局急停。' :
        input.live ? (support.supported ? '连接后仍需授权。本轮结束即断开。' : support.reason) :
          '模拟只走内存串口。真实设备仅在授权窗口共享时可连接。'}
      </p>}
      {run.active && local && <p className="vp-stop">全局急停 Ctrl + Alt + F10 · 操作期间须保持目标在前台</p>}
      {readyNotApproving && run.report?.mode === 'pico' && program && !blockedHoldCadence &&
        <Authorization local={!!local} actions={program.actions.map((action) => {
          const match = enabled.find((s) => action.kind === 'keyTap' && s.action.key === action.key);
          const label = match ? match.name : isDnf ? (action.holdMs === 60 ? '转身' : '移动') : '';
          return (label ? label + ' · ' : '') + describe(action);
        })} allowMotion={(program.plan?.longest ?? 1) > 1 || (isDnf && (settings.move || !!settings.turn))}
          calibration={local ? undefined : program.calibration} planned={program.plan?.longest ?? 1}
          limits={run.report?.limits ?? compileLimits} hold={usesHold} reuseTemplates={reusesTemplates} arm={run.arm} />}
      {demoError && <p role="alert">模拟协议未完成，请检查当前环境。</p>}
      {report && !run.active && <RunLog key={demo ? 'demo' : 'run'} report={report} composed={!!flow}
        demo={demo ? (demo.custom ? '当前流程' : demo.frames ? 'D / E' : 'S / D / Q') : ''} />}
      {!run.active && <ReviewPanel history={history} program={program} project={project} inference={inference}
        streaming={input.running} blocked={blocked} busy={reviewBusy} setBusy={setReviewBusy}
        commit={onCommit} annotate={onAnnotate} />}
    </section>
  );
}

function DeviceFeedback({ report }: { report: Report }) {
  const { device, lastAck, lastAim } = report;
  if (!device) return null;
  return (
    <div className="vf-device" aria-label="设备状态">
      <strong>{report.mode === 'mock' ? '模拟设备' : 'Pico 2'} · {device.connected ? '已连接' :
        report.phase === 'ready' ? '等待授权' : '已断开'}</strong>
      <span>{device.device} / {device.firmware}</span>
      <span>{device.capabilities.map((key) => capabilityLabels[key]).join('、')}</span>
      {device.connected && <span>{device.capabilities.includes('status')
        ? report.heartbeat ? '就绪心跳 #' + report.heartbeat : '等待首次心跳'
        : '无心跳，仅检查串口与回执'}</span>}
      <span>尝试 {report.sent} · ACK {report.acknowledged} · 复核 {report.verified}</span>
      {lastAck && <span>最近 ACK #{lastAck.seq} · {lastAck.latencyMs} ms</span>}
      {lastAim && <span>最近定位 ({lastAim.pixel.x}, {lastAim.pixel.y}) px</span>}
    </div>
  );
}

function Authorization({ actions, allowMotion, planned, arm, calibration, local, limits, hold, reuseTemplates }: {
  local: boolean;
  actions: string[]; allowMotion: boolean; planned: number;
  arm: (limit: number, durationMs?: number) => void; calibration?: Calibration;
  limits: DeviceLimits; hold: boolean; reuseTemplates: boolean;
}) {
  const [consent, setConsent] = useState(false);
  const [limit, setLimit] = useState(1);
  const maxSeconds = Math.floor(limits.maxRunMs / 1_000);
  const [seconds, setSeconds] = useState(Math.min(30, maxSeconds));
  const durationMs = seconds * 1_000;
  const durationOk = Number.isInteger(seconds) && durationMs >= 1_000 && durationMs <= limits.maxRunMs;
  const showLimit = allowMotion || limits.maxActions > MAX_STEPS;
  const showDuration = limits.maxRunMs > RUN_MS;
  return (
    <div className="vf-authorization">
      <strong>本轮允许的动作</strong>
      <p>{actions.join('、')}</p>
      {hold && <p>持续保持动作每次启动计 1 次，必须用同一目标、同一动作意图的新鲜完整画面续期；条件结束即停止本轮，不自动重跑。</p>}
      {reuseTemplates && <p>随机时序会在授权前预抽样，共用最多 {limits.maxPatterns} 个已批准模板；同一原动作的后续执行复用池内条目，不会再次抽取。</p>}
      {calibration && <p>定位范围为 {calibration.screen.width} × {calibration.screen.height} 屏幕上的
        ({calibration.region.x}, {calibration.region.y}) 起始区域，宽 {calibration.region.width}、高 {calibration.region.height} 像素。
        请核对屏幕映射、窗口和预览落点。每次点击以届时的检测框中心为准。</p>}
      {limit < planned && <p>最长路径有 {planned} 个主要动作。当前授权只允许 {limit} 次，次数耗尽时会停止。</p>}
      <label className="vf-check">
        <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
        {local ? '我已核对目标窗口与动作，仅同意在该窗口处于前台时执行本轮。确认系统提示后，请在 10 秒内切回目标窗口。' :
          <>已核对独立目标机、前台窗口、键位{calibration && '与定位范围'}，同意条件命中时自动发送。不要将 Pico 2 接到当前操作电脑。</>}
      </label>
      <div className="vf-controls">
        {showLimit && (
          <label>本轮上限 <select value={limit} onChange={(event) => {
            setLimit(Number(event.target.value));
            setConsent(false);
          }}>
            {Array.from({ length: limits.maxActions }, (_, i) => <option key={i} value={i + 1}>{i + 1} 次</option>)}
          </select></label>
        )}
        {showDuration && (
          <label>本轮最长 <input type="number" min={1} max={maxSeconds} step={1}
            value={Number.isInteger(seconds) ? seconds : ''} onChange={(event) => {
              setSeconds(event.currentTarget.valueAsNumber);
              setConsent(false);
            }} /> 秒</label>
        )}
        <button type="button" className="vr-button is-primary" disabled={!consent || !durationOk}
          onClick={() => arm(limit, durationMs)}>
          确认自动执行 · 最多 {limit} 次 / {durationOk ? durationMs / 1_000 : '?'} 秒
        </button>
      </div>
    </div>
  );
}

function RunLog({ report, demo, composed }: { report: Report; demo: string; composed: boolean }) {
  const success = report.phase === 'complete';
  return (
    <details className="vf-log" open={!!demo || !success}>
      <summary>
        <span>{demo ? '合成演练 · ' + demo : report.mode === 'mock' ? '模拟运行' : 'Pico 2'}</span>
        <strong>{success && <Check size={14} />}{report.detail}</strong>
        <span>已发 {report.sent} 次 · 复核 {report.verified} 次 · 上限 {report.limit} 次 / {report.durationMs / 1_000} 秒</span>
      </summary>
      <ol>
        {report.history.map(({ frame, detail, index }, i) => (
          <li key={i}><span>第 {frame} 帧</span>{(composed ? '步骤 ' + (index + 1) + ' · ' : '') + detail}</li>
        ))}
      </ol>
    </details>
  );
}
