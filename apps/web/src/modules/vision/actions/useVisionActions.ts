import { useEffect, useRef, useState } from 'react';
import type { JevDecision, Observation, Project } from '../types';
import { visionApi } from '../api';
import {
  CONFIRMATION_TTL_MS,
  MAX_OBSERVATION_AGE_MS,
  MAX_RULES_PER_PROJECT,
  appendEvidence,
  canRequestJev,
  canSendAction,
  createBlankRule,
  createRuleEngineState,
  evaluateRules,
  isFreshObservation,
  isObservationBlocked,
  proposalKey,
  sanitizeRuleForSave,
  simulateRules,
  validateRuleForSave,
} from './model.ts';
import type {
  ActionConfirmation,
  EvidenceEntry,
  GameActionRule,
  RuleEngineState,
  RuleEvaluation,
  RuleMatch,
} from './model.ts';
import {
  JEV_MIN_INTERVAL_MS,
  buildJevPreview,
  canCallJev,
  createJevRateLimiter,
  describeJevDecision,
  executeJevOnce,
  simulateJevPreview,
  validateJevInput,
} from './jev.ts';
import type { JevPreview } from './jev.ts';
import {
  SerialProtocolSession,
  createAllowlistAction,
  requestWebSerialChannel,
  simulateProtocolSession,
  webSerialSupport,
} from './serial.ts';
import type { PicoDeviceInfo, ProtocolSimulation, SerialChannel } from './serial.ts';
import { loadRules, saveRules } from './storage.ts';
import { errorText, formatClock, makeManualEvidence } from './ui.ts';
import type { ConnectionState } from './ui.ts';

export interface ActionPanelProps {
  project: Project;
  observation: Observation | null;
  frameId: number;
  jevConfigured: boolean;
  checkingText?: boolean;
  live: boolean;
  onStop: () => void;
}

interface PreviousEvaluationInputs {
  projectId: string;
  project: Project;
  frameId: number;
  observation: Observation | null;
  rules: GameActionRule[];
  paused: boolean;
  emergencyStopped: boolean;
}

function sameClasses(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

export function useVisionActions({
  project,
  observation,
  frameId,
  jevConfigured,
  checkingText = false,
  live,
  onStop,
}: ActionPanelProps) {
  const [rules, setRules] = useState<GameActionRule[]>(() => loadRules(project));
  const [rulesProjectId, setRulesProjectId] = useState(project.id);
  const [editorRule, setEditorRule] = useState<GameActionRule | null>(null);
  const [editorErrors, setEditorErrors] = useState<string[]>([]);
  const [editingExistingId, setEditingExistingId] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);

  const [evaluation, setEvaluation] = useState<RuleEvaluation | null>(null);
  const [evidenceLog, setEvidenceLog] = useState<EvidenceEntry[]>([]);
  const [rulePreview, setRulePreview] = useState<{
    evaluation: RuleEvaluation;
    iterations: number;
  } | null>(null);

  const [paused, setPaused] = useState(false);
  const [emergencyStopped, setEmergencyStopped] = useState(false);
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  const [observationReceivedAt, setObservationReceivedAt] = useState<number | null>(null);
  const [confirmation, setConfirmation] = useState<ActionConfirmation | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [deviceInfo, setDeviceInfo] = useState<PicoDeviceInfo | null>(null);
  const [serialMessage, setSerialMessage] = useState('尚未连接 Pico 2。');
  const [simulation, setSimulation] = useState<ProtocolSimulation | null>(null);
  const [simulationError, setSimulationError] = useState<string | null>(null);

  const [jevEnabled, setJevEnabled] = useState(false);
  const [jevResult, setJevResult] = useState<{
    decision: JevDecision;
    simulated: boolean;
    note: string;
  } | null>(null);
  const [jevError, setJevError] = useState<string | null>(null);
  const [jevSending, setJevSending] = useState(false);
  const [jevRetryAfterMs, setJevRetryAfterMs] = useState(0);
  const [uiNow, setUiNow] = useState(() => Date.now());

  const observationBlocked = isObservationBlocked(project, observation);
  const selected =
    evaluation?.status === 'proposal' && evaluation.selected ? evaluation.selected : null;
  const selectedKey = selected ? proposalKey(selected) : null;

  const mountedRef = useRef(true);
  const projectRef = useRef(project);
  const observationRef = useRef(observation);
  const frameIdRef = useRef(frameId);
  const liveRef = useRef(live);
  const pageVisibleRef = useRef(pageVisible);
  const pausedRef = useRef(paused);
  const emergencyRef = useRef(emergencyStopped);
  const blockedRef = useRef(observationBlocked);
  const checkingTextRef = useRef(checkingText);
  const rulesRef = useRef(rules);
  const evaluationRef = useRef(evaluation);
  const selectedRef = useRef<RuleMatch | null>(selected);
  const confirmationRef = useRef<ActionConfirmation | null>(confirmation);
  const sendingRef = useRef(false);
  const observationReceivedAtRef = useRef(observationReceivedAt);
  const engineStateRef = useRef<RuleEngineState>(createRuleEngineState());
  const previousEvalInputsRef = useRef<PreviousEvaluationInputs | null>(null);
  const previousProjectIdRef = useRef(project.id);
  const sessionRef = useRef<SerialProtocolSession | null>(null);
  const connectAttemptRef = useRef(0);
  const simulationRequestRef = useRef(0);
  const jevRateLimiterRef = useRef(createJevRateLimiter());
  const jevAbortRef = useRef<AbortController | null>(null);
  const jevSendingRef = useRef(false);

  projectRef.current = project;
  observationRef.current = observation;
  frameIdRef.current = frameId;
  liveRef.current = live;
  pageVisibleRef.current = pageVisible;
  pausedRef.current = paused;
  emergencyRef.current = emergencyStopped;
  blockedRef.current = observationBlocked;
  checkingTextRef.current = checkingText;
  rulesRef.current = rules;
  evaluationRef.current = evaluation;
  selectedRef.current = selected;
  confirmationRef.current = confirmation;
  observationReceivedAtRef.current = observationReceivedAt;

  function clearConfirmation(): void {
    confirmationRef.current = null;
    setConfirmation(null);
  }

  function abortJevRequest(): void {
    const controller = jevAbortRef.current;
    jevAbortRef.current = null;
    controller?.abort();
  }

  function disconnectSession(message?: string): void {
    connectAttemptRef.current += 1;
    const current = sessionRef.current;
    sessionRef.current = null;
    if (mountedRef.current) {
      setDeviceInfo(null);
      setConnectionState('disconnected');
      if (message) setSerialMessage(message);
      clearConfirmation();
      sendingRef.current = false;
      setSending(false);
    }
    if (current) void current.disconnect().catch(() => undefined);
  }

  function recordEvidence(entry: EvidenceEntry, dedupe = false): void {
    if (!mountedRef.current) return;
    setEvidenceLog((current) => appendEvidence(current, entry, dedupe));
  }

  async function handleBlockedStop(): Promise<void> {
    setPaused(true);
    pausedRef.current = true;
    clearConfirmation();
    abortJevRequest();
    if (sessionRef.current) disconnectSession('人工接管：已断开串口并保持暂停');
    try {
      onStop();
    } catch {}
  }

  function handleEmergencyStop(): void {
    emergencyRef.current = true;
    pausedRef.current = true;
    setEmergencyStopped(true);
    setPaused(true);
    setJevEnabled(false);
    clearConfirmation();
    abortJevRequest();
    setJevResult(null);
    setJevError(null);
    setSendError(null);
    disconnectSession('急停已触发：已断开串口、禁止发送与模型请求');
    recordEvidence(
      makeManualEvidence('emergency_stop', frameIdRef.current, '用户触发急停并停止当前捕获'),
      false,
    );
    try {
      onStop();
    } catch {}
  }

  function releaseEmergencyStop(): void {
    emergencyRef.current = false;
    setEmergencyStopped(false);
    setSerialMessage('急停已解除，但规则仍保持暂停；请重新连接并再次确认动作。');
  }

  function togglePaused(): void {
    if (emergencyRef.current) return;
    if (!pausedRef.current) {
      clearConfirmation();
      abortJevRequest();
      setSendError(null);
      if (sessionRef.current) {
        disconnectSession('规则已暂停：已断开串口并解除武装。');
      } else {
        setSerialMessage('规则已暂停；串口不会收到任何新动作。');
      }
    }
    const next = !pausedRef.current;
    pausedRef.current = next;
    setPaused(next);
  }

  useEffect(() => {
    const handleVisibility = () => {
      const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
      pageVisibleRef.current = visible;
      setPageVisible(visible);
      if (!visible) {
        connectAttemptRef.current += 1;
        abortJevRequest();
        clearConfirmation();
        if (sessionRef.current) {
          disconnectSession('页面隐藏：已解除确认并断开串口');
        }
      }
    };
    handleVisibility();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  useEffect(() => {
    const switched = previousProjectIdRef.current !== project.id;
    previousProjectIdRef.current = project.id;
    const loaded = loadRules(project);
    rulesRef.current = loaded;
    setRules(loaded);
    setRulesProjectId(project.id);
    setEditorRule(null);
    setEditorErrors([]);
    setEditingExistingId(null);
    setPendingDeleteId(null);
    setStorageError(null);
    setSendError(null);
    setEvidenceLog([]);
    setRulePreview(null);
    setSimulation(null);
    setSimulationError(null);
    setEvaluation(null);
    evaluationRef.current = null;
    setJevEnabled(false);
    setJevResult(null);
    setJevError(null);
    setJevRetryAfterMs(0);
    setJevSending(false);
    jevSendingRef.current = false;
    jevRateLimiterRef.current = createJevRateLimiter();
    engineStateRef.current = createRuleEngineState();
    previousEvalInputsRef.current = null;
    observationReceivedAtRef.current = null;
    setObservationReceivedAt(null);
    simulationRequestRef.current += 1;
    abortJevRequest();
    clearConfirmation();
    disconnectSession(switched ? '项目已切换：串口已解除武装并断开。' : undefined);
  }, [project.id]);

  useEffect(() => {
    if (!live || emergencyStopped) {
      connectAttemptRef.current += 1;
      clearConfirmation();
      abortJevRequest();
      if (emergencyStopped) setJevEnabled(false);
      if (sessionRef.current) {
        disconnectSession(
          emergencyStopped
            ? '急停已触发：已断开串口并解除武装'
            : '离开活动共享会话：已断开串口并解除武装',
        );
      }
      return;
    }
    if (observationBlocked) {
      connectAttemptRef.current += 1;
      clearConfirmation();
      abortJevRequest();
      setJevEnabled(false);
      if (!pausedRef.current) {
        pausedRef.current = true;
        setPaused(true);
      }
      if (sessionRef.current) {
        disconnectSession('检测到验证/登录/挑战：已断开串口并等待人工接管');
      }
      return;
    }
    if (!observation) {
      connectAttemptRef.current += 1;
      clearConfirmation();
      abortJevRequest();
      if (sessionRef.current) {
        disconnectSession('缺少识别观测：已解除武装并断开串口');
      }
      return;
    }
    if (paused) {
      connectAttemptRef.current += 1;
      clearConfirmation();
      abortJevRequest();
      if (sessionRef.current) {
        disconnectSession('规则已暂停：已断开串口并解除武装');
      }
    }
  }, [live, emergencyStopped, observationBlocked, observation, paused]);

  useEffect(() => {
    if (!live || !pageVisible || paused || emergencyStopped || observationBlocked || !observation) {
      abortJevRequest();
    }
    if (emergencyStopped || observationBlocked) setJevEnabled(false);
  }, [live, pageVisible, paused, emergencyStopped, observationBlocked, observation]);

  useEffect(() => {
    if (rulesProjectId !== project.id) return;
    const previous = previousEvalInputsRef.current;
    const projectChanged = !previous || previous.projectId !== project.id;
    const projectMetadataChanged = Boolean(
      previous && !sameClasses(previous.project.classes, project.classes),
    );
    const rulesChanged = Boolean(previous && previous.rules !== rules);
    const controlChanged =
      !previous ||
      previous.paused !== paused ||
      previous.emergencyStopped !== emergencyStopped;
    const frameAdvanced =
      !previous ||
      projectChanged ||
      frameId > (engineStateRef.current.lastFrameId ?? -1);
    const observationChanged = Boolean(previous && previous.observation !== observation);
    const meaningfulChange =
      !previous ||
      projectChanged ||
      projectMetadataChanged ||
      rulesChanged ||
      controlChanged ||
      frameAdvanced ||
      observationChanged;
    if (!meaningfulChange && previous) {
      previousEvalInputsRef.current = {
        ...previous,
        project,
        observation,
        rules,
        paused,
        emergencyStopped,
        frameId,
      };
      return;
    }
    const now = Date.now();

    if (observation) {
      if (frameAdvanced || projectChanged || observationReceivedAtRef.current === null) {
        const captured = observation.capturedAt ?? now;
        const observedAt = Number.isFinite(captured) ? Math.min(now, captured) : null;
        observationReceivedAtRef.current = observedAt;
        setObservationReceivedAt(observedAt);
      }
    } else if (observationReceivedAtRef.current !== null) {
      observationReceivedAtRef.current = null;
      setObservationReceivedAt(null);
    }

    let stateForEvaluation = engineStateRef.current;
    if (projectChanged) {
      stateForEvaluation = createRuleEngineState();
    } else if (rulesChanged || projectMetadataChanged) {
      stateForEvaluation = {
        lastFrameId: null,
        matchCounts: {},
        lastSentAt: { ...engineStateRef.current.lastSentAt },
      };
    } else if (!frameAdvanced && controlChanged && !paused && !emergencyStopped) {
      stateForEvaluation = {
        ...engineStateRef.current,
        lastFrameId: null,
        matchCounts: {},
      };
    }

    const result = evaluateRules(
      project,
      rules,
      observation,
      frameId,
      stateForEvaluation,
      now,
      { paused, emergencyStopped },
    );
    engineStateRef.current = result.nextState;
    evaluationRef.current = result;
    setEvaluation(result);
    setEvidenceLog((current) => appendEvidence(current, result.evidence));
    previousEvalInputsRef.current = {
      projectId: project.id,
      project,
      frameId,
      observation,
      rules,
      paused,
      emergencyStopped,
    };
  }, [project, rulesProjectId, frameId, observation, rules, paused, emergencyStopped]);

  // New text is still being checked. Keep the serial connection but
  // invalidate approval and remote advice from the previous pair.
  useEffect(() => {
    if (!checkingText) return;
    clearConfirmation();
    abortJevRequest();
    setJevResult(null);
  }, [checkingText]);

  useEffect(() => {
    if (!confirmation) return;
    if (!selectedKey || confirmation.proposalKey !== selectedKey) clearConfirmation();
  }, [selectedKey, confirmation]);

  useEffect(() => {
    if (!confirmation) return;
    const remaining = Math.max(0, confirmation.expiresAt - Date.now());
    const timer = window.setTimeout(() => {
      if (confirmationRef.current?.proposalKey === confirmation.proposalKey) clearConfirmation();
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [confirmation]);

  useEffect(() => {
    if (!confirmation) return;
    setUiNow(Date.now());
    const timer = window.setInterval(() => setUiNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [confirmation]);

  // In the absence of a new frame the action controls must expire even if
  // the capture source is perfectly still. Only a confirmation needs a clock.
  useEffect(() => {
    if (!live || observationReceivedAt === null) return;
    const remaining = observationReceivedAt + MAX_OBSERVATION_AGE_MS + 1 - Date.now();
    const expire = () => {
      clearConfirmation();
      abortJevRequest();
      setUiNow(Date.now());
    };
    if (remaining <= 0) {
      expire();
      return;
    }
    const timer = window.setTimeout(expire, remaining);
    return () => window.clearTimeout(timer);
  }, [live, observationReceivedAt]);

  useEffect(() => {
    setJevError(null);
    setJevResult(null);
    setSimulation(null);
    setSimulationError(null);
  }, [selectedKey]);

  useEffect(() => {
    if (jevRetryAfterMs <= 0) return;
    const timer = window.setTimeout(() => setJevRetryAfterMs(0), jevRetryAfterMs);
    return () => window.clearTimeout(timer);
  }, [jevRetryAfterMs]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      connectAttemptRef.current += 1;
      abortJevRequest();
      const current = sessionRef.current;
      sessionRef.current = null;
      if (current) void current.disconnect().catch(() => undefined);
    };
  }, []);

  function persistRules(nextRules: GameActionRule[]): GameActionRule[] {
    const result = saveRules(projectRef.current, nextRules);
    rulesRef.current = result.rules;
    setRules(result.rules);
    setStorageError(result.ok ? null : result.error ?? '无法保存到本机存储');
    return result.rules;
  }

  function openNewRule(): void {
    setEditorRule(createBlankRule(project, Date.now()));
    setEditorErrors([]);
    setEditingExistingId(null);
  }

  function openEditRule(rule: GameActionRule): void {
    setEditorRule({
      ...rule,
      classIds: [...rule.classIds],
      action: { ...rule.action },
    });
    setEditorErrors([]);
    setEditingExistingId(rule.id);
  }

  function saveEditorRule(): void {
    if (!editorRule) return;
    const now = Date.now();
    const candidate = sanitizeRuleForSave(editorRule, projectRef.current, now);
    const errors = validateRuleForSave(candidate, projectRef.current, now);
    if (errors.length > 0) {
      setEditorErrors(errors);
      return;
    }
    const existing = rulesRef.current.some((rule) => rule.id === candidate.id);
    const next = existing
      ? rulesRef.current.map((rule) => (rule.id === candidate.id ? candidate : rule))
      : [...rulesRef.current, candidate];
    if (next.length > MAX_RULES_PER_PROJECT) {
      setEditorErrors([`每个项目最多保存 ${MAX_RULES_PER_PROJECT} 条规则`]);
      return;
    }
    const saved = persistRules(next);
    setRules(saved);
    setEditorRule(null);
    setEditorErrors([]);
    setEditingExistingId(null);
    clearConfirmation();
    setRulePreview(null);
  }

  function toggleRuleEnabled(rule: GameActionRule): void {
    persistRules(
      rulesRef.current.map((item) =>
        item.id === rule.id ? { ...item, enabled: !item.enabled, updatedAt: Date.now() } : item,
      ),
    );
    if (confirmationRef.current?.ruleId === rule.id) clearConfirmation();
  }

  function deleteRule(ruleId: string): void {
    if (pendingDeleteId !== ruleId) {
      setPendingDeleteId(ruleId);
      return;
    }
    persistRules(rulesRef.current.filter((rule) => rule.id !== ruleId));
    setPendingDeleteId(null);
    if (editorRule?.id === ruleId) {
      setEditorRule(null);
      setEditorErrors([]);
      setEditingExistingId(null);
    }
    if (confirmationRef.current?.ruleId === ruleId) clearConfirmation();
  }

  function previewCurrentFrame(): void {
    if (!observation) return;
    const result = simulateRules(
      projectRef.current,
      rulesRef.current,
      observation,
      frameIdRef.current,
      Date.now(),
      { paused: pausedRef.current, emergencyStopped: emergencyRef.current },
    );
    setRulePreview(result);
  }

  async function handleConnect(): Promise<void> {
    if (
      !liveRef.current ||
      !pageVisibleRef.current ||
      pausedRef.current ||
      emergencyRef.current ||
      blockedRef.current
    ) {
      setSerialMessage('只能在活动共享会话内、未暂停/急停且无验证挑战时授权连接。');
      return;
    }
    const support = webSerialSupport();
    if (!support.supported) {
      setConnectionState('error');
      setSerialMessage(support.reason);
      return;
    }
    const attempt = ++connectAttemptRef.current;
    setConnectionState('connecting');
    setDeviceInfo(null);
    setSendError(null);
    setSerialMessage('请在浏览器串口选择框中明确选择已授权的目标机 Pico 2…');
    let channel: SerialChannel;
    try {
      channel = await requestWebSerialChannel();
    } catch (error) {
      if (attempt === connectAttemptRef.current && mountedRef.current) {
        setConnectionState('error');
        setSerialMessage(errorText(error, 'Web Serial 授权失败'));
      }
      return;
    }
    if (
      attempt !== connectAttemptRef.current ||
      !liveRef.current ||
      !pageVisibleRef.current ||
      pausedRef.current ||
      emergencyRef.current ||
      blockedRef.current
    ) {
      await channel.close().catch(() => undefined);
      if (attempt === connectAttemptRef.current && mountedRef.current) {
        setConnectionState('disconnected');
        setSerialMessage('共享会话或安全状态已变化，本次连接授权已作废。');
      }
      return;
    }
    const session = new SerialProtocolSession(channel, {
      onDisconnect: () => {
        if (sessionRef.current === session) disconnectSession('设备已断开，请重新连接');
      },
      onStatus: (state) => {
        if (state !== 'ready' && sessionRef.current === session) disconnectSession('设备忙碌或故障，已断开连接');
      },
    });
    sessionRef.current = session;
    setConnectionState('handshaking');
    setSerialMessage('正在握手；设备必须声明 keyTap/mouseClick 受限能力。');
    try {
      const device = await session.handshake();
      if (
        attempt !== connectAttemptRef.current ||
        sessionRef.current !== session ||
        !liveRef.current ||
        !pageVisibleRef.current ||
        pausedRef.current ||
        emergencyRef.current ||
        blockedRef.current
      ) {
        if (sessionRef.current === session) sessionRef.current = null;
        await session.disconnect().catch(() => undefined);
        if (attempt === connectAttemptRef.current && mountedRef.current) {
          setConnectionState('disconnected');
          setDeviceInfo(null);
          setSerialMessage('握手期间共享会话或安全状态已变化，连接已解除武装。');
        }
        return;
      }
      if (mountedRef.current) {
        setDeviceInfo(device);
        setConnectionState('ready');
        setSerialMessage(
          `握手完成：${device.device} / ${device.firmware}。每条动作仍需单独确认且 1 秒内有效。`,
        );
      }
    } catch (error) {
      if (sessionRef.current === session) sessionRef.current = null;
      await session.disconnect().catch(() => undefined);
      if (attempt === connectAttemptRef.current && mountedRef.current) {
        setDeviceInfo(null);
        setConnectionState('error');
        setSerialMessage(errorText(error, 'Pico 2 握手失败'));
      }
    }
  }

  function handleDisconnect(): void {
    abortJevRequest();
    disconnectSession('已由用户断开 Pico 2 串口并解除武装。');
  }

  function openConfirmation(): void {
    const match = selectedRef.current;
    if (!match || checkingTextRef.current) return;
    const now = Date.now();
    const next: ActionConfirmation = {
      proposalKey: proposalKey(match),
      ruleId: match.rule.id,
      expiresAt: now + CONFIRMATION_TTL_MS,
    };
    confirmationRef.current = next;
    setConfirmation(next);
    setSendError(null);
  }

  async function confirmSingleAction(): Promise<void> {
    const now = Date.now();
    const currentProject = projectRef.current;
    const currentObservation = observationRef.current;
    const currentEvaluation = evaluationRef.current;
    const proposal = currentEvaluation?.status === 'proposal' ? currentEvaluation.selected : null;
    const currentConfirmation = confirmationRef.current;
    const session = sessionRef.current;
    const currentBlocked = isObservationBlocked(currentProject, currentObservation);
    const guard = canSendAction({
      live: liveRef.current,
      visible: pageVisibleRef.current,
      paused: pausedRef.current,
      emergencyStopped: emergencyRef.current,
      observation: currentObservation,
      observationBlocked: currentBlocked,
      checkingText: checkingTextRef.current,
      observationReceivedAt: observationReceivedAtRef.current,
      now,
      sessionReady: connectionState === 'ready' && session?.ready === true,
      proposal,
      confirmation: currentConfirmation,
      cooldownReady: Boolean(
        proposal && !currentEvaluation?.cooldownRuleIds.includes(proposal.rule.id),
      ),
    });
    if (!guard.ok || !proposal || !session || !currentConfirmation) {
      setSendError(guard.ok ? '单次确认状态已失效，请重新审阅' : guard.reason);
      clearConfirmation();
      return;
    }
    if (!session.supports(proposal.rule.action)) {
      setSendError('Pico 2 固件未声明支持此动作');
      clearConfirmation();
      return;
    }
    if (sendingRef.current) return;

    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    clearConfirmation();
    const projectId = currentProject.id;
    engineStateRef.current = {
      ...engineStateRef.current,
      lastSentAt: {
        ...engineStateRef.current.lastSentAt,
        [proposal.rule.id]: now,
      },
    };
    const afterConfirm = evaluateRules(
      projectRef.current,
      rulesRef.current,
      observationRef.current,
      frameIdRef.current,
      { ...engineStateRef.current, lastFrameId: null },
      now,
      { paused: pausedRef.current, emergencyStopped: emergencyRef.current },
    );
    engineStateRef.current = afterConfirm.nextState;
    evaluationRef.current = afterConfirm;
    setEvaluation(afterConfirm);
    recordEvidence(
      makeManualEvidence(
        'confirmed',
        frameIdRef.current,
        '用户明确确认仅发送这一次单次动作',
        proposal,
      ),
      false,
    );
    try {
      const ack = await session.sendAction(proposal.rule.action);
      const stillCurrent =
        mountedRef.current &&
        sessionRef.current === session &&
        projectRef.current.id === projectId &&
        observationRef.current !== null &&
        liveRef.current &&
        pageVisibleRef.current &&
        !pausedRef.current &&
        !emergencyRef.current &&
        !blockedRef.current;
      if (!stillCurrent || !ack.accepted) return;
      setConnectionState(session.ready ? 'ready' : 'disconnected');
      setSerialMessage(
        `Pico 2 ACK #${ack.seq}：本次单次动作已接受（${formatClock(ack.sentAt)}）。未排队、未重试。`,
      );
      recordEvidence(
        makeManualEvidence(
          'sent_ack',
          frameIdRef.current,
          `Pico 2 ACK #${ack.seq}，仅此 1 次`,
          proposal,
        ),
        false,
      );
    } catch (error) {
      const stillCurrent =
        mountedRef.current &&
        sessionRef.current === session &&
        projectRef.current.id === projectId &&
        observationRef.current !== null &&
        liveRef.current &&
        pageVisibleRef.current &&
        !emergencyRef.current &&
        !blockedRef.current;
      if (!stillCurrent) return;
      setSendError(
        `${errorText(error, '单次动作未获 ACK')}。连接已解除武装，未自动重试；请重新授权连接。`,
      );
      disconnectSession('发送失败或超时：已断开串口，未自动重试。');
      recordEvidence(
        makeManualEvidence(
          'send_rejected',
          frameIdRef.current,
          '单次动作未获 Pico 2 ACK，未重试且已断开',
          proposal,
        ),
        false,
      );
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) setSending(false);
    }
  }

  async function runProtocolSimulation(): Promise<void> {
    if (emergencyRef.current || blockedRef.current) return;
    const request = ++simulationRequestRef.current;
    const projectId = projectRef.current.id;
    const action = selectedRef.current?.rule.action ?? createAllowlistAction('keyTap');
    setSimulationError(null);
    try {
      const result = await simulateProtocolSession(action);
      if (
        !mountedRef.current ||
        request !== simulationRequestRef.current ||
        projectRef.current.id !== projectId
      ) {
        return;
      }
      setSimulation(result);
    } catch (error) {
      if (
        mountedRef.current &&
        request === simulationRequestRef.current &&
        projectRef.current.id === projectId
      ) {
        setSimulation(null);
        setSimulationError(errorText(error, '协议模拟失败'));
      }
    }
  }

  function simulateJevLocally(): void {
    const preview = currentJevPreview;
    if (!preview || observationBlocked || emergencyStopped) return;
    const simulated = simulateJevPreview(preview, jevConfigured);
    setJevResult({
      decision: { choice: simulated.choice, confidence: simulated.confidence },
      simulated: true,
      note: simulated.note,
    });
    setJevError(null);
    recordEvidence(
      makeManualEvidence(
        'jev_preview',
        frameIdRef.current,
        '本地 Jev 模拟预览，未调用网络',
        selectedRef.current,
      ),
      false,
    );
  }

  async function sendJevOnce(): Promise<void> {
    const preview = currentJevPreview;
    if (!preview || !effectiveJevEnabled || jevSendingRef.current) return;
    const guard = canRequestJev({
      live: liveRef.current,
      visible: pageVisibleRef.current,
      paused: pausedRef.current,
      emergencyStopped: emergencyRef.current,
      observation: observationRef.current,
      observationBlocked: blockedRef.current,
      checkingText: checkingTextRef.current,
      observationReceivedAt: observationReceivedAtRef.current,
      now: Date.now(),
    });
    const gate = canCallJev({
      enabled: effectiveJevEnabled,
      configured: jevConfigured,
      guardOk: guard.ok,
      guardReason: guard.reason,
      preview,
      retryAfterMs: jevRetryAfterMs,
    });
    if (!gate.ok) {
      setJevError(gate.reason);
      return;
    }
    const inputError = validateJevInput(preview.input);
    if (inputError) {
      setJevError(inputError);
      return;
    }
    const slot = jevRateLimiterRef.current.take(Date.now());
    if (!slot.ok) {
      setJevRetryAfterMs(slot.retryAfterMs);
      setJevError(`请求限频中，请等待约 ${Math.ceil(slot.retryAfterMs / 1_000)} 秒`);
      return;
    }
    setJevRetryAfterMs(JEV_MIN_INTERVAL_MS);
    abortJevRequest();
    const controller = new AbortController();
    jevAbortRef.current = controller;
    jevSendingRef.current = true;
    setJevSending(true);
    setJevError(null);
    setJevResult(null);
    const projectId = projectRef.current.id;
    const requestFrameId = frameIdRef.current;
    const requestSelectedKey = selectedKey;
    try {
      const decision = await executeJevOnce(
        preview.input,
        (input, signal) => visionApi.jev(input, signal),
        controller.signal,
      );
      const stillCurrent =
        mountedRef.current &&
        projectRef.current.id === projectId &&
        liveRef.current &&
        pageVisibleRef.current &&
        !pausedRef.current &&
        !emergencyRef.current &&
        !blockedRef.current &&
        !checkingTextRef.current &&
        Boolean(
          requestSelectedKey &&
            selectedRef.current &&
            proposalKey(selectedRef.current) === requestSelectedKey,
        ) &&
        isFreshObservation(observationRef.current, observationReceivedAtRef.current, Date.now());
      if (!stillCurrent || controller.signal.aborted) return;
      setJevResult({
        decision,
        simulated: false,
        note: 'Jev 只返回建议，不会执行动作；若需发送，仍须重新审阅并点击单次确认。',
      });
      const described = describeJevDecision(decision, preview.candidates);
      const chosen = preview.candidates.find((candidate) => candidate.id === decision.choice);
      recordEvidence(
        {
          ...makeManualEvidence(
            'jev_suggested',
            requestFrameId,
            `Jev 仅建议 ${described.chosenLabel}，置信度 ${described.confidencePercent}`,
            selectedRef.current,
            decision.confidence,
          ),
          ruleId: chosen?.id ?? 'abstain',
          ruleName: chosen?.label ?? '不采取动作（abstain）',
        },
        false,
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      if (!mountedRef.current || controller.signal.aborted) return;
      setJevError(errorText(error, 'Jev 请求失败，未自动重试'));
      recordEvidence(
        makeManualEvidence(
          'jev_error',
          requestFrameId,
          'Jev 请求失败，未自动重试',
          selectedRef.current,
        ),
        false,
      );
    } finally {
      if (jevAbortRef.current === controller) jevAbortRef.current = null;
      jevSendingRef.current = false;
      if (mountedRef.current) setJevSending(false);
    }
  }

  const nowForGuard = Date.now();
  const observationFresh = isFreshObservation(observation, observationReceivedAt, nowForGuard);
  const session = sessionRef.current;
  const sessionReady = connectionState === 'ready' && session?.ready === true;
  const capabilityOk = Boolean(
    selected && sessionReady && session?.supports(selected.rule.action),
  );
  const sendGuard = canSendAction({
    live,
    visible: pageVisible,
    paused,
    emergencyStopped,
    observation,
    observationBlocked,
    checkingText,
    observationReceivedAt,
    now: nowForGuard,
    sessionReady,
    proposal: selected,
    confirmation,
    cooldownReady: Boolean(
      selected && evaluation && !evaluation.cooldownRuleIds.includes(selected.rule.id),
    ),
  });
  const effectiveSendGuard =
    sendGuard.ok && !capabilityOk && selected
      ? { ok: false, reason: 'Pico 2 固件未声明支持此动作' }
      : sendGuard;
  const reviewBlockReason = checkingText && live && !observationBlocked && !emergencyStopped && !paused
    ? '正在核对同一帧的文字，请等待本次结果'
    : emergencyStopped
    ? '急停已触发，需人工解除'
    : paused
      ? '规则已暂停'
      : !live
        ? '静态图片或回放只允许预览，不连接设备也不发送'
        : !pageVisible
          ? '页面不可见，已解除武装'
          : observationBlocked
            ? '验证/登录/挑战状态必须人工接管，禁止发送'
            : !observation
              ? '缺少当前观测'
              : !observationFresh
                ? '观测已过期，禁止发送'
                : !selected
                  ? '当前没有通过去抖的匹配规则'
                  : !sessionReady
                    ? '请先由你授权连接并完成 Pico 2 握手'
                    : !capabilityOk
                      ? 'Pico 2 固件未声明支持此动作'
                      : '';
  const canOpenReview = reviewBlockReason === '' && !sending;
  const support = webSerialSupport();
  const connectBlockReason = emergencyStopped
    ? '急停状态禁止连接'
    : !live
      ? '仅活动共享会话可授权连接'
      : !pageVisible
        ? '页面隐藏时禁止连接'
        : paused
          ? '请先继续规则'
          : observationBlocked
            ? '验证/登录/挑战状态禁止连接'
            : !support.supported
              ? support.reason
              : '';
  const canConnect =
    connectBlockReason === '' &&
    (connectionState === 'disconnected' || connectionState === 'error') &&
    !sending;
  const effectiveJevEnabled = jevEnabled && !observationBlocked && !emergencyStopped;
  const currentJevPreview: JevPreview | null =
    evaluation && effectiveJevEnabled ? buildJevPreview(evaluation) : null;
  const jevGuard = canRequestJev({
    live,
    visible: pageVisible,
    paused,
    emergencyStopped,
    observation,
    observationBlocked,
    checkingText,
    observationReceivedAt,
    now: nowForGuard,
  });
  const jevGate = canCallJev({
    enabled: effectiveJevEnabled,
    configured: jevConfigured,
    guardOk: jevGuard.ok,
    guardReason: jevGuard.reason,
    preview: currentJevPreview,
    retryAfterMs: jevRetryAfterMs,
  });
  const confirmationRemainingMs = confirmation
    ? Math.max(0, confirmation.expiresAt - uiNow)
    : 0;
  const simulationBlocked = emergencyStopped || observationBlocked;

  return {
    rules,
    editorRule,
    editorErrors,
    editingExistingId,
    pendingDeleteId,
    storageError,
    evaluation,
    evidenceLog,
    rulePreview,
    paused,
    emergencyStopped,
    observationBlocked,
    confirmation,
    confirmationRemainingMs,
    sending,
    sendError,
    canOpenReview,
    reviewBlockReason,
    effectiveSendGuard,
    connectionState,
    sessionReady,
    deviceInfo,
    serialMessage,
    simulation,
    simulationError,
    support,
    connectBlockReason,
    canConnect,
    simulationBlocked,
    effectiveJevEnabled,
    currentJevPreview,
    jevGuard,
    jevGate,
    jevSending,
    jevError,
    jevResult,
    jevRetryAfterMs,
    selected,
    setEditorRule,
    setEditorErrors,
    setEditingExistingId,
    setPendingDeleteId,
    setJevEnabled,
    setJevError,
    setJevResult,
    setEvidenceLog,
    abortJevRequest,
    openNewRule,
    openEditRule,
    saveEditorRule,
    toggleRuleEnabled,
    deleteRule,
    previewCurrentFrame,
    handleConnect,
    handleDisconnect,
    openConfirmation,
    clearConfirmation,
    confirmSingleAction,
    runProtocolSimulation,
    simulateJevLocally,
    sendJevOnce,
    handleBlockedStop,
    handleEmergencyStop,
    releaseEmergencyStop,
    togglePaused,
  };
}
