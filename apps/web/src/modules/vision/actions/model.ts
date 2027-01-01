import type { Observation, Project } from '../types';
import { isSafetyClassName, needsTakeover } from '../safety.ts';
export { isSafetyClassName } from '../safety.ts';
import {
  ACTION_MAX_HOLD_MS,
  ACTION_MIN_HOLD_MS,
  actionSignature,
  describeSafeAction,
  validateSafeGameAction,
} from './serial.ts';
import type { SafeGameAction } from './serial.ts';

export const MAX_RULES_PER_PROJECT = 64;
export const MAX_EVIDENCE_ENTRIES = 60;
export const MAX_CONSECUTIVE_FRAMES = 120;
export const MAX_COOLDOWN_MS = 3_600_000;
export const MAX_PRIORITY = 1_000;
export const MAX_RULE_NAME_LENGTH = 80;
export const MAX_TEXT_QUERY_LENGTH = 80;
export const MAX_OBSERVATION_AGE_MS = 2_000;
export const CONFIRMATION_TTL_MS = 6_000;
export const RULE_STORAGE_NAMESPACE = 'meridian.vision.actions.v1';

export type ClassCategory = 'role' | 'skill' | 'scene' | 'text' | 'safety' | 'other';

export interface GameActionRule {
  id: string;
  name: string;
  enabled: boolean;
  classIds: number[];
  textContains: string;
  confidenceThreshold: number;
  consecutiveFrames: number;
  priority: number;
  cooldownMs: number;
  expiresAt: number | null;
  action: SafeGameAction;
  createdAt: number;
  updatedAt: number;
}

export interface RuleClassOption {
  classId: number;
  name: string;
  category: ClassCategory;
  selectable: boolean;
}

export interface RuleClassGroup {
  category: ClassCategory;
  label: string;
  options: RuleClassOption[];
}

export interface RuleMatch {
  rule: GameActionRule;
  confidence: number;
  matchedClassIds: number[];
  matchedClassNames: string[];
  textConditionMet: boolean | null;
}

export interface RuleDebounceState {
  count: number;
  required: number;
}

export type EvaluationStatus =
  | 'emergency_stop'
  | 'paused'
  | 'blocked'
  | 'no_observation'
  | 'stale'
  | 'proposal'
  | 'debouncing'
  | 'cooldown'
  | 'expired'
  | 'no_match';

export type EvidenceStatus =
  | 'emergency_stop'
  | 'paused'
  | 'blocked'
  | 'no_observation'
  | 'stale'
  | 'proposal'
  | 'debouncing'
  | 'cooldown'
  | 'expired'
  | 'no_match'
  | 'confirmed'
  | 'sent_ack'
  | 'send_rejected'
  | 'jev_preview'
  | 'jev_suggested'
  | 'jev_error';

export interface EvidenceEntry {
  id: string;
  at: number;
  frameId: number;
  status: EvidenceStatus;
  ruleId?: string;
  ruleName?: string;
  classIds?: number[];
  classNames?: string[];
  textConditionMet?: boolean | null;
  confidence?: number;
  actionLabel?: string;
  detail: string;
}

export interface RuleEngineState {
  lastFrameId: number | null;
  lastCapturedAt?: number;
  matchCounts: Record<string, number>;
  lastSentAt: Record<string, number>;
}

export interface EvaluateRuleOptions {
  paused?: boolean;
  emergencyStopped?: boolean;
}

export interface RuleEvaluation {
  status: EvaluationStatus;
  frameId: number;
  at: number;
  selected: RuleMatch | null;
  pending: RuleMatch | null;
  matches: RuleMatch[];
  eligible: RuleMatch[];
  debounce: Record<string, RuleDebounceState>;
  expiredRuleIds: string[];
  cooldownRuleIds: string[];
  blocked: boolean;
  manualTakeover: boolean;
  reason: string;
  evidence: EvidenceEntry;
  nextState: RuleEngineState;
}

export interface ActionConfirmation {
  proposalKey: string;
  ruleId: string;
  expiresAt: number;
}

export interface SendActionGuardContext {
  live: boolean;
  visible: boolean;
  paused: boolean;
  emergencyStopped: boolean;
  observation: Observation | null;
  observationBlocked: boolean;
  checkingText?: boolean;
  observationReceivedAt: number | null;
  now: number;
  sessionReady: boolean;
  proposal: RuleMatch | null;
  confirmation: ActionConfirmation | null;
  cooldownReady: boolean;
}

export interface SendActionGuardResult {
  ok: boolean;
  reason: string;
}

const SKILL_CLASS_PATTERN = /(skill|技能|cooldown|ready|ability|图标)/i;
const ROLE_CLASS_PATTERN = /(player|enemy|role|boss|npc|hero|unit|角色|敌人|队友|玩家)/i;
const SCENE_CLASS_PATTERN = /(scene|场景|map|关卡|room|area|区域|竞技场)/i;
const TEXT_CLASS_PATTERN = /(text|ocr|文字)/i;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const SAFE_RULE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function boundedInteger(value: unknown, minimum: number, maximum: number): value is number {
  return Number.isInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
}

function normalizeForMatch(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

function hasControlCharacter(text: string): boolean {
  return CONTROL_CHAR_PATTERN.test(text);
}

export function classifyClass(name: string): ClassCategory {
  const normalized = name.normalize('NFKC').toLowerCase();
  if (isSafetyClassName(name)) return 'safety';
  if (SKILL_CLASS_PATTERN.test(normalized)) return 'skill';
  if (ROLE_CLASS_PATTERN.test(normalized)) return 'role';
  if (SCENE_CLASS_PATTERN.test(normalized)) return 'scene';
  if (TEXT_CLASS_PATTERN.test(normalized)) return 'text';
  return 'other';
}

export function classCategoryLabel(category: ClassCategory): string {
  if (category === 'role') return '角色';
  if (category === 'skill') return '技能图标';
  if (category === 'scene') return '场景';
  if (category === 'text') return '文字类别';
  if (category === 'safety') return '验证 / 登录（仅暂停）';
  return '其他';
}

export function projectClassGroups(project: Project): RuleClassGroup[] {
  const order: ClassCategory[] = ['role', 'skill', 'scene', 'text', 'other', 'safety'];
  const grouped = new Map<ClassCategory, RuleClassOption[]>();
  for (const category of order) grouped.set(category, []);
  project.classes.forEach((name, classId) => {
    const category = classifyClass(name);
    grouped.get(category)?.push({
      classId,
      name,
      category,
      selectable: category !== 'safety',
    });
  });
  return order
    .map((category) => ({
      category,
      label: classCategoryLabel(category),
      options: grouped.get(category) ?? [],
    }))
    .filter((group) => group.options.length > 0);
}

export function isObservationBlocked(project: Project, observation: Observation | null): boolean {
  return needsTakeover(observation, project.classes);
}

export function createRuleEngineState(): RuleEngineState {
  return { lastFrameId: null, matchCounts: {}, lastSentAt: {} };
}

export function createRuleId(now = Date.now()): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID().replace(/-/g, '');
  }
  return `rule${now.toString(36)}${Math.floor(Math.random() * 0xffffffff)
    .toString(36)
    .padStart(8, '0')}`;
}

export function createBlankRule(project: Project, now = Date.now()): GameActionRule {
  const firstSelectable = project.classes.findIndex((name) => !isSafetyClassName(name));
  return {
    id: createRuleId(now),
    name: '',
    enabled: true,
    classIds: firstSelectable >= 0 ? [firstSelectable] : [],
    textContains: '',
    confidenceThreshold: 0.65,
    consecutiveFrames: 2,
    priority: 10,
    cooldownMs: 1_000,
    expiresAt: null,
    action: { kind: 'keyTap', key: 'KeyW', holdMs: 60 },
    createdAt: now,
    updatedAt: now,
  };
}

export function normalizeRule(
  raw: unknown,
  project: Project,
  options: { allowExpired?: boolean; now?: number } = {},
): GameActionRule | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== 'string' || !SAFE_RULE_ID_PATTERN.test(raw.id)) return null;
  if (typeof raw.name !== 'string') return null;
  const name = raw.name.trim();
  if (name.length === 0 || name.length > MAX_RULE_NAME_LENGTH || hasControlCharacter(name)) return null;
  if (typeof raw.enabled !== 'boolean') return null;
  if (!Array.isArray(raw.classIds) || raw.classIds.length === 0) return null;
  const classIds: number[] = [];
  for (const value of raw.classIds) {
    if (!boundedInteger(value, 0, project.classes.length - 1)) return null;
    if (isSafetyClassName(project.classes[value])) return null;
    if (!classIds.includes(value)) classIds.push(value);
  }
  if (classIds.length === 0) return null;
  if (typeof raw.textContains !== 'string') return null;
  const textContains = raw.textContains.trim();
  if (textContains.length > MAX_TEXT_QUERY_LENGTH || hasControlCharacter(textContains)) return null;
  if (!finiteNumber(raw.confidenceThreshold) || raw.confidenceThreshold < 0 || raw.confidenceThreshold > 1) {
    return null;
  }
  if (!boundedInteger(raw.consecutiveFrames, 1, MAX_CONSECUTIVE_FRAMES)) return null;
  if (!boundedInteger(raw.priority, 0, MAX_PRIORITY)) return null;
  if (!boundedInteger(raw.cooldownMs, 0, MAX_COOLDOWN_MS)) return null;
  if (raw.expiresAt !== null && !finiteNumber(raw.expiresAt)) return null;
  const now = options.now ?? Date.now();
  if (raw.expiresAt !== null && options.allowExpired === false && (raw.expiresAt as number) <= now) {
    return null;
  }
  const action = validateSafeGameAction(raw.action);
  if (!action) return null;
  if (!finiteNumber(raw.createdAt) || !finiteNumber(raw.updatedAt)) return null;
  return {
    id: raw.id,
    name,
    enabled: raw.enabled,
    classIds,
    textContains,
    confidenceThreshold: raw.confidenceThreshold,
    consecutiveFrames: raw.consecutiveFrames,
    priority: raw.priority,
    cooldownMs: raw.cooldownMs,
    expiresAt: raw.expiresAt === null ? null : (raw.expiresAt as number),
    action,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

export function normalizeRules(raw: unknown, project: Project): GameActionRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: GameActionRule[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const rule = normalizeRule(item, project, { allowExpired: true });
    if (!rule || seen.has(rule.id)) continue;
    seen.add(rule.id);
    rules.push(rule);
    if (rules.length >= MAX_RULES_PER_PROJECT) break;
  }
  return rules;
}

export function validateRuleForSave(
  rule: GameActionRule,
  project: Project,
  now = Date.now(),
): string[] {
  const errors: string[] = [];
  if (!SAFE_RULE_ID_PATTERN.test(rule.id)) errors.push('规则编号无效');
  const name = rule.name.trim();
  if (!name) errors.push('请填写规则名称');
  else if (name.length > MAX_RULE_NAME_LENGTH) errors.push(`规则名称不能超过 ${MAX_RULE_NAME_LENGTH} 个字符`);
  else if (hasControlCharacter(name)) errors.push('规则名称包含控制字符');
  if (rule.classIds.length === 0) {
    errors.push('至少选择一个角色、技能图标或场景类别');
  }
  const seenClasses = new Set<number>();
  for (const classId of rule.classIds) {
    if (!Number.isInteger(classId) || classId < 0 || classId >= project.classes.length) {
      errors.push('规则引用了不存在的类别');
      continue;
    }
    if (seenClasses.has(classId)) errors.push('类别不能重复选择');
    seenClasses.add(classId);
    if (isSafetyClassName(project.classes[classId])) {
      errors.push('验证/登录类别只用于人工暂停，不能绑定动作');
    }
  }
  if (rule.textContains.trim().length > MAX_TEXT_QUERY_LENGTH) {
    errors.push(`文字包含条件不能超过 ${MAX_TEXT_QUERY_LENGTH} 个字符`);
  }
  if (hasControlCharacter(rule.textContains)) errors.push('文字包含条件包含控制字符');
  if (!finiteNumber(rule.confidenceThreshold) || rule.confidenceThreshold < 0 || rule.confidenceThreshold > 1) {
    errors.push('置信门槛必须在 0 到 1 之间');
  }
  if (!boundedInteger(rule.consecutiveFrames, 1, MAX_CONSECUTIVE_FRAMES)) {
    errors.push(`连续帧必须在 1 到 ${MAX_CONSECUTIVE_FRAMES} 之间`);
  }
  if (!boundedInteger(rule.priority, 0, MAX_PRIORITY)) {
    errors.push(`优先级必须在 0 到 ${MAX_PRIORITY} 之间`);
  }
  if (!boundedInteger(rule.cooldownMs, 0, MAX_COOLDOWN_MS)) {
    errors.push('冷却时间必须在 0 到 3600 秒之间');
  }
  if (rule.expiresAt !== null) {
    if (!finiteNumber(rule.expiresAt)) errors.push('有效期无效');
    else if (rule.expiresAt <= now) errors.push('有效期必须晚于当前时间');
  }
  const safeAction = validateSafeGameAction(rule.action);
  if (!safeAction) errors.push('动作只能是一个受限游戏键轻触或当前指针位置的单次鼠标点击');
  else if (safeAction.holdMs < ACTION_MIN_HOLD_MS || safeAction.holdMs > ACTION_MAX_HOLD_MS) {
    errors.push(`轻触时长必须在 ${ACTION_MIN_HOLD_MS} 到 ${ACTION_MAX_HOLD_MS} ms 之间`);
  }
  return errors;
}

export function sanitizeRuleForSave(
  rule: GameActionRule,
  project: Project,
  now = Date.now(),
): GameActionRule {
  return {
    ...rule,
    name: rule.name.trim(),
    classIds: Array.from(new Set(rule.classIds)),
    textContains: rule.textContains.trim(),
    action: validateSafeGameAction(rule.action) ?? { kind: 'keyTap', key: 'KeyW', holdMs: 60 },
    updatedAt: now,
  };
}

function matchRule(
  project: Project,
  observation: Observation,
  rule: GameActionRule,
): RuleMatch | null {
  if (
    !rule.classIds.every(
      (classId) =>
        Number.isInteger(classId) && classId >= 0 && classId < project.classes.length,
    )
  ) {
    return null;
  }
  const threshold = rule.confidenceThreshold;
  const bestByClass = new Map<number, number>();
  for (const detection of observation.detections ?? []) {
    if (!rule.classIds.includes(detection.classId)) continue;
    if (!finiteNumber(detection.confidence) || detection.confidence < threshold) continue;
    const previous = bestByClass.get(detection.classId) ?? -1;
    if (detection.confidence > previous) bestByClass.set(detection.classId, detection.confidence);
  }
  let overallConfidence = 1;
  const matchedClassIds: number[] = [];
  const matchedClassNames: string[] = [];
  for (const classId of rule.classIds) {
    const confidence = bestByClass.get(classId);
    if (confidence === undefined) return null;
    matchedClassIds.push(classId);
    matchedClassNames.push(project.classes[classId]);
    overallConfidence = Math.min(overallConfidence, confidence);
  }
  const query = normalizeForMatch(rule.textContains.trim());
  let textConditionMet: boolean | null = null;
  if (query.length > 0) {
    let bestTextConfidence = -1;
    for (const item of observation.texts ?? []) {
      if (!finiteNumber(item.confidence) || item.confidence < threshold) continue;
      if (normalizeForMatch(item.text).includes(query)) {
        if (item.confidence > bestTextConfidence) bestTextConfidence = item.confidence;
      }
    }
    if (bestTextConfidence < 0) return null;
    textConditionMet = true;
    overallConfidence = Math.min(overallConfidence, bestTextConfidence);
  }
  return {
    rule,
    confidence: overallConfidence,
    matchedClassIds,
    matchedClassNames,
    textConditionMet,
  };
}

function compareMatches(left: RuleMatch, right: RuleMatch): number {
  if (left.rule.priority !== right.rule.priority) return right.rule.priority - left.rule.priority;
  if (left.confidence !== right.confidence) return right.confidence - left.confidence;
  if (left.rule.createdAt !== right.rule.createdAt) return left.rule.createdAt - right.rule.createdAt;
  return left.rule.id.localeCompare(right.rule.id);
}

function matchEvidenceFields(match: RuleMatch | null): Partial<EvidenceEntry> {
  if (!match) return {};
  return {
    ruleId: match.rule.id,
    ruleName: match.rule.name,
    classIds: [...match.matchedClassIds],
    classNames: [...match.matchedClassNames],
    textConditionMet: match.textConditionMet,
    confidence: match.confidence,
    actionLabel: describeSafeAction(match.rule.action),
  };
}

function makeEvidence(
  status: EvidenceStatus,
  frameId: number,
  at: number,
  detail: string,
  match: RuleMatch | null = null,
): EvidenceEntry {
  return {
    id: `${at}-${frameId}-${status}-${match?.rule.id ?? 'none'}`,
    at,
    frameId,
    status,
    ...matchEvidenceFields(match),
    detail,
  };
}

function resetCounts(rules: GameActionRule[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const rule of rules) counts[rule.id] = 0;
  return counts;
}

export function isFreshObservation(
  observation: Observation | null,
  receivedAt: number | null,
  now: number,
): boolean {
  if (!observation || receivedAt === null) return false;
  const captureAge = now - (observation.capturedAt ?? receivedAt);
  const receiptAge = now - receivedAt;
  return captureAge >= -500 && captureAge <= MAX_OBSERVATION_AGE_MS &&
    receiptAge >= -500 && receiptAge <= MAX_OBSERVATION_AGE_MS;
}

export function evaluateRules(
  project: Project,
  rules: GameActionRule[],
  observation: Observation | null,
  frameId: number,
  previousState: RuleEngineState,
  now: number,
  options: EvaluateRuleOptions = {},
): RuleEvaluation {
  const state: RuleEngineState = {
    lastFrameId: previousState.lastFrameId,
    lastCapturedAt: previousState.lastCapturedAt,
    matchCounts: { ...previousState.matchCounts },
    lastSentAt: { ...previousState.lastSentAt },
  };
  const clearState = () => {
    state.matchCounts = resetCounts(rules);
    if (frameId > (state.lastFrameId ?? -1)) state.lastFrameId = frameId;
  };
  if (options.emergencyStopped) {
    clearState();
    return {
      status: 'emergency_stop',
      frameId,
      at: now,
      selected: null,
      pending: null,
      matches: [],
      eligible: [],
      debounce: {},
      expiredRuleIds: [],
      cooldownRuleIds: [],
      blocked: false,
      manualTakeover: false,
      reason: '急停已触发，需人工解除后再重新确认',
      evidence: makeEvidence('emergency_stop', frameId, now, '急停已触发，禁止建议与发送'),
      nextState: state,
    };
  }
  if (options.paused) {
    clearState();
    return {
      status: 'paused',
      frameId,
      at: now,
      selected: null,
      pending: null,
      matches: [],
      eligible: [],
      debounce: {},
      expiredRuleIds: [],
      cooldownRuleIds: [],
      blocked: false,
      manualTakeover: false,
      reason: '规则已暂停，不产生新建议',
      evidence: makeEvidence('paused', frameId, now, '规则已暂停'),
      nextState: state,
    };
  }
  if (!observation) {
    state.matchCounts = resetCounts(rules);
    return {
      status: 'no_observation',
      frameId,
      at: now,
      selected: null,
      pending: null,
      matches: [],
      eligible: [],
      debounce: {},
      expiredRuleIds: [],
      cooldownRuleIds: [],
      blocked: false,
      manualTakeover: false,
      reason: '当前没有识别观测，已解除待确认动作',
      evidence: makeEvidence('no_observation', frameId, now, '缺少观测，禁止发送'),
      nextState: state,
    };
  }
  const blocked = isObservationBlocked(project, observation);
  if (blocked) {
    clearState();
    return {
      status: 'blocked',
      frameId,
      at: now,
      selected: null,
      pending: null,
      matches: [],
      eligible: [],
      debounce: {},
      expiredRuleIds: [],
      cooldownRuleIds: [],
      blocked: true,
      manualTakeover: true,
      reason: '检测到验证、验证码、登录或安全挑战，已暂停并交由人工接管',
      evidence: makeEvidence('blocked', frameId, now, '检测到验证/登录/挑战，立即暂停并人工接管'),
      nextState: state,
    };
  }
  const staleCapture = !isFreshObservation(observation, now, now);
  if (staleCapture || (state.lastFrameId !== null && frameId <= state.lastFrameId)) {
    if (staleCapture) clearState();
    const reason = staleCapture ? '画面已过期，等待下一帧' : '重复或回退的帧编号已忽略';
    return {
      status: 'stale',
      frameId,
      at: now,
      selected: null,
      pending: null,
      matches: [],
      eligible: [],
      debounce: {},
      expiredRuleIds: [],
      cooldownRuleIds: [],
      blocked: false,
      manualTakeover: false,
      reason,
      evidence: makeEvidence('stale', frameId, now, reason),
      nextState: state,
    };
  }
  if (observation.capturedAt !== undefined && state.lastCapturedAt !== undefined &&
      (observation.capturedAt - state.lastCapturedAt > MAX_OBSERVATION_AGE_MS ||
       observation.capturedAt < state.lastCapturedAt)) {
    state.matchCounts = resetCounts(rules);
  }
  state.lastCapturedAt = observation.capturedAt;
  state.lastFrameId = frameId;

  const matches: RuleMatch[] = [];
  const waiting: RuleMatch[] = [];
  const cooldownMatches: RuleMatch[] = [];
  const eligible: RuleMatch[] = [];
  const debounce: Record<string, RuleDebounceState> = {};
  const expiredRuleIds: string[] = [];
  const cooldownRuleIds: string[] = [];
  const nextCounts: Record<string, number> = {};

  for (const rule of rules) {
    if (!rule.enabled) {
      nextCounts[rule.id] = 0;
      continue;
    }
    if (rule.expiresAt !== null && now >= rule.expiresAt) {
      nextCounts[rule.id] = 0;
      expiredRuleIds.push(rule.id);
      continue;
    }
    const match = matchRule(project, observation, rule);
    if (!match) {
      nextCounts[rule.id] = 0;
      continue;
    }
    matches.push(match);
    const previousCount = state.matchCounts[rule.id] ?? 0;
    const count = Math.min(rule.consecutiveFrames, previousCount + 1);
    nextCounts[rule.id] = count;
    debounce[rule.id] = { count, required: rule.consecutiveFrames };
    if (count < rule.consecutiveFrames) {
      waiting.push(match);
      continue;
    }
    const lastSentAt = state.lastSentAt[rule.id];
    const cooldownActive =
      rule.cooldownMs > 0 &&
      lastSentAt !== undefined &&
      now - lastSentAt < rule.cooldownMs;
    if (cooldownActive) {
      cooldownRuleIds.push(rule.id);
      cooldownMatches.push(match);
      continue;
    }
    eligible.push(match);
  }
  state.matchCounts = nextCounts;
  eligible.sort(compareMatches);
  waiting.sort(compareMatches);
  cooldownMatches.sort(compareMatches);
  matches.sort(compareMatches);
  const selected = eligible[0] ?? null;
  const pendingMatch = selected
    ? null
    : waiting[0] ?? cooldownMatches[0] ?? excludeExpiredFocus(rules, expiredRuleIds, matches);

  let status: EvaluationStatus = 'no_match';
  let reason = '当前帧未满足任何启用规则';
  let evidenceMatch: RuleMatch | null = selected;
  if (selected) {
    status = 'proposal';
    reason = `命中最高优先级规则：${selected.rule.name}`;
    evidenceMatch = selected;
  } else if (waiting.length > 0) {
    status = 'debouncing';
    const focus = waiting[0];
    const progress = debounce[focus.rule.id];
    reason = `等待连续帧 ${progress.count}/${progress.required}`;
    evidenceMatch = focus;
  } else if (cooldownMatches.length > 0) {
    status = 'cooldown';
    const focus = cooldownMatches[0];
    reason = '规则冷却中，暂不生成动作建议';
    evidenceMatch = focus;
  } else if (expiredRuleIds.length > 0) {
    status = 'expired';
    reason = '匹配规则已过期';
  }
  const evidence = makeEvidence(status, frameId, now, reason, evidenceMatch);
  return {
    status,
    frameId,
    at: now,
    selected,
    pending: pendingMatch,
    matches,
    eligible,
    debounce,
    expiredRuleIds,
    cooldownRuleIds,
    blocked: false,
    manualTakeover: false,
    reason,
    evidence,
    nextState: state,
  };
}

function excludeExpiredFocus(
  rules: GameActionRule[],
  expiredRuleIds: string[],
  matches: RuleMatch[],
): RuleMatch | null {
  if (matches.length > 0) return matches[0];
  if (expiredRuleIds.length === 0) return null;
  const expiredRule = rules.find((rule) => rule.id === expiredRuleIds[0]);
  if (!expiredRule) return null;
  return {
    rule: expiredRule,
    confidence: 0,
    matchedClassIds: [],
    matchedClassNames: [],
    textConditionMet: null,
  };
}

export function simulateRules(
  project: Project,
  rules: GameActionRule[],
  observation: Observation | null,
  frameId: number,
  now: number,
  options: EvaluateRuleOptions = {},
): { evaluation: RuleEvaluation; iterations: number } {
  const enabledRules = rules.filter((rule) => rule.enabled);
  const maxFrames = Math.min(
    MAX_CONSECUTIVE_FRAMES,
    Math.max(1, ...enabledRules.map((rule) => rule.consecutiveFrames)),
  );
  let evaluation = evaluateRules(
    project,
    rules,
    observation,
    frameId,
    createRuleEngineState(),
    now,
    options,
  );
  let iterations = 1;
  if (
    observation &&
    !evaluation.blocked &&
    !options.paused &&
    !options.emergencyStopped
  ) {
    let state = evaluation.nextState;
    for (let iteration = 1; iteration < maxFrames; iteration += 1) {
      evaluation = evaluateRules(
        project,
        rules,
        observation,
        frameId + iteration,
        state,
        now + iteration,
        options,
      );
      state = evaluation.nextState;
      iterations += 1;
      if (evaluation.selected) break;
    }
  }
  return { evaluation, iterations };
}

export function evidenceSignature(entry: EvidenceEntry): string {
  return [
    entry.status,
    entry.ruleId ?? '',
    entry.textConditionMet === null || entry.textConditionMet === undefined
      ? ''
      : String(entry.textConditionMet),
    entry.confidence === undefined ? '' : entry.confidence.toFixed(3),
    entry.detail,
  ].join('|');
}

export function appendEvidence(
  current: EvidenceEntry[],
  entry: EvidenceEntry,
  dedupeConsecutive = true,
): EvidenceEntry[] {
  const last = current[current.length - 1];
  if (dedupeConsecutive && last && evidenceSignature(last) === evidenceSignature(entry)) {
    return current;
  }
  const next = [...current, entry];
  return next.length > MAX_EVIDENCE_ENTRIES
    ? next.slice(next.length - MAX_EVIDENCE_ENTRIES)
    : next;
}

export function proposalKey(match: RuleMatch): string {
  return `${match.rule.id}:${actionSignature(match.rule.action)}`;
}

export function canSendAction(context: SendActionGuardContext): SendActionGuardResult {
  if (context.emergencyStopped) return { ok: false, reason: '急停已触发，需人工解除' };
  if (context.paused) return { ok: false, reason: '规则已暂停' };
  if (!context.live) return { ok: false, reason: '静态图片或回放仅允许预览，不连接设备也不发送' };
  if (!context.visible) return { ok: false, reason: '页面不可见，动作已解除武装' };
  if (!context.observation) return { ok: false, reason: '缺少当前观测' };
  if (context.observationBlocked) {
    return { ok: false, reason: '验证/登录/挑战状态必须人工接管，禁止发送' };
  }
  if (context.checkingText) return { ok: false, reason: '正在核对同一帧的文字，请等待本次结果' };
  if (context.observationReceivedAt === null) {
    return { ok: false, reason: '观测时间未知，禁止发送' };
  }
  if (!isFreshObservation(context.observation, context.observationReceivedAt, context.now)) {
    return { ok: false, reason: '观测已过期或不稳定，禁止发送' };
  }
  if (!context.sessionReady) return { ok: false, reason: 'Pico 2 尚未连接并完成握手' };
  if (!context.proposal) return { ok: false, reason: '当前没有可确认的动作建议' };
  if (!context.cooldownReady) return { ok: false, reason: '规则仍在冷却中' };
  if (!context.confirmation) return { ok: false, reason: '必须再次明确确认这一次动作' };
  if (context.confirmation.ruleId !== context.proposal.rule.id) {
    return { ok: false, reason: '动作建议已变化，请重新确认' };
  }
  if (context.confirmation.proposalKey !== proposalKey(context.proposal)) {
    return { ok: false, reason: '动作内容已变化，请重新确认' };
  }
  if (context.now > context.confirmation.expiresAt) {
    return { ok: false, reason: '单次确认已过期，请重新审阅' };
  }
  return { ok: true, reason: '已获本次单次动作确认' };
}

export function canRequestJev(
  context: Pick<
    SendActionGuardContext,
    'live' | 'visible' | 'paused' | 'emergencyStopped' | 'observation' | 'observationBlocked' | 'checkingText' | 'observationReceivedAt' | 'now'
  >,
): SendActionGuardResult {
  if (context.emergencyStopped) return { ok: false, reason: '急停状态不请求模型' };
  if (context.paused) return { ok: false, reason: '暂停状态不请求模型' };
  if (!context.live) return { ok: false, reason: '静态图片或回放只允许本地预览，不请求模型' };
  if (!context.visible) return { ok: false, reason: '页面隐藏时不请求模型' };
  if (!context.observation) return { ok: false, reason: '缺少观测，不请求模型' };
  if (context.observationBlocked) return { ok: false, reason: '验证/登录/挑战状态禁止请求模型' };
  if (context.checkingText) return { ok: false, reason: '正在核对同一帧的文字，暂不请求模型' };
  if (context.observationReceivedAt === null) return { ok: false, reason: '观测时间未知，不请求模型' };
  if (!isFreshObservation(context.observation, context.observationReceivedAt, context.now)) {
    return { ok: false, reason: '观测已过期，不请求模型' };
  }
  return { ok: true, reason: '可预览将要发送的非敏感结构化摘要' };
}

export function ruleSummary(rule: GameActionRule, project: Project): string {
  const classNames = rule.classIds
    .map((classId) => project.classes[classId])
    .filter((name): name is string => typeof name === 'string');
  const textPart = rule.textContains.trim() ? ' + 文字包含条件' : '';
  return `${classNames.join(' + ') || '未选类别'}${textPart} · P${rule.priority} · ${rule.consecutiveFrames} 帧 · 冷却 ${Math.round(rule.cooldownMs / 100) / 10}s`;
}
