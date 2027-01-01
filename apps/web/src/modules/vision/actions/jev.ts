import type { JevDecision, JevInput } from '../types';
import type { RuleEvaluation, RuleMatch } from './model.ts';
import { actionSignature } from './serial.ts';

export const JEV_MODEL = 'jev-1.16';
export const JEV_ENDPOINT = 'https://opencode.ai/inference/systemone/v1/systemone';
export const JEV_ABSTAIN_ID = 'abstain';
export const JEV_ABSTAIN_LABEL = '不采取动作（abstain）';
export const JEV_MIN_INTERVAL_MS = 5_000;
export const JEV_WINDOW_MS = 60_000;
export const JEV_MAX_PER_WINDOW = 6;
export const JEV_MAX_CANDIDATES = 4;
export const JEV_MAX_FACTS = 48;

const SAFE_CANDIDATE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_FACT_KEY = /^[a-z][a-z0-9_.]{0,63}$/;
const SAFE_FACT_VALUE = /^[A-Za-z0-9_.,:/-]{1,96}$/;
const FORBIDDEN_FACT_SEGMENTS = new Set([
  'token',
  'secret',
  'password',
  'authorization',
  'apikey',
  'image',
  'frame',
  'ocr',
  'log',
  'bearer',
  'credential',
]);

export interface JevPreview {
  input: JevInput;
  facts: string[];
  candidates: { id: string; label: string }[];
  previewText: string;
}

export interface JevSimulation extends JevDecision {
  simulated: true;
  note: string;
}

export interface JevRateLimiter {
  take(now: number): { ok: true } | { ok: false; retryAfterMs: number };
  reset(): void;
}

export interface JevResponseContext {
  chosenLabel: string;
  isAbstain: boolean;
  confidencePercent: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampFact(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_.,:/-]/g, '_').slice(0, 96);
  return cleaned || 'none';
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? value.toFixed(3) : '0.000';
}

function sanitizeCandidateLabel(label: string, fallback: string): string {
  const cleaned = label.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(cleaned || fallback).slice(0, 160).join('');
}

function candidateFacts(match: RuleMatch, index: number, evaluation: RuleEvaluation): string[] {
  const rule = match.rule;
  const actionParam = rule.action.kind === 'keyTap' ? rule.action.key : rule.action.button;
  const textState = match.textConditionMet === true
    ? 'met'
    : match.textConditionMet === false
      ? 'not_met'
      : 'not_required';
  const debounce = evaluation.debounce[rule.id];
  const cooldownReady = !evaluation.cooldownRuleIds.includes(rule.id);
  return [
    `candidate.${index}.rule_id=${clampFact(rule.id)}`,
    `candidate.${index}.priority=${rule.priority}`,
    `candidate.${index}.confidence=${formatNumber(match.confidence)}`,
    `candidate.${index}.matched_classes=${clampFact(match.matchedClassIds.join(',') || 'none')}`,
    `candidate.${index}.text_condition=${textState}`,
    `candidate.${index}.debounce=${debounce ? `${debounce.count}/${debounce.required}` : 'ready'}`,
    `candidate.${index}.cooldown_ready=${cooldownReady}`,
    `candidate.${index}.action=${actionSignature(rule.action)}`,
    `candidate.${index}.hold_ms=${rule.action.holdMs}`,
  ];
}

export function buildJevPreview(evaluation: RuleEvaluation): JevPreview | null {
  if (evaluation.eligible.length === 0 || evaluation.blocked) return null;
  const selectedMatches: RuleMatch[] = [];
  const seenIds = new Set<string>();
  for (const match of evaluation.eligible) {
    if (match.rule.id.toLowerCase() === JEV_ABSTAIN_ID) continue;
    if (!SAFE_CANDIDATE_ID.test(match.rule.id) || seenIds.has(match.rule.id)) continue;
    seenIds.add(match.rule.id);
    selectedMatches.push(match);
    if (selectedMatches.length >= JEV_MAX_CANDIDATES) break;
  }
  if (selectedMatches.length === 0) return null;
  const candidates = selectedMatches.map((match) => ({
    id: match.rule.id,
    label: sanitizeCandidateLabel(match.rule.name, `规则 ${match.rule.id.slice(0, 8)}`),
  }));
  candidates.push({ id: JEV_ABSTAIN_ID, label: JEV_ABSTAIN_LABEL });
  const facts = [
    'schema=meridian.vision.jev.v1',
    'mode=live',
    'manual_takeover=false',
    `rule_state=${evaluation.status}`,
    `matched_rule_count=${evaluation.matches.length}`,
    `eligible_rule_count=${evaluation.eligible.length}`,
    `selected_rule=${clampFact(evaluation.selected?.rule.id ?? 'none')}`,
  ];
  selectedMatches.forEach((match, index) => {
    facts.push(...candidateFacts(match, index, evaluation));
  });
  const boundedFacts = facts.slice(0, JEV_MAX_FACTS);
  const input: JevInput = {
    facts: boundedFacts,
    candidates,
    consent: true,
  };
  return {
    input,
    facts: boundedFacts,
    candidates,
    previewText: JSON.stringify(input, null, 2),
  };
}

export function validateJevFacts(facts: string[]): string | null {
  if (!Array.isArray(facts) || facts.length === 0 || facts.length > JEV_MAX_FACTS) {
    return `facts 必须包含 1 到 ${JEV_MAX_FACTS} 条结构化事实`;
  }
  for (const fact of facts) {
    if (typeof fact !== 'string') return 'facts 只能包含字符串';
    const separator = fact.indexOf('=');
    if (separator <= 0) return '每条事实必须使用 key=value 结构';
    const key = fact.slice(0, separator);
    const value = fact.slice(separator + 1);
    if (!SAFE_FACT_KEY.test(key)) return `事实键不合法：${key.slice(0, 32)}`;
    if (key.split(/[._]/).some((segment) => FORBIDDEN_FACT_SEGMENTS.has(segment))) {
      return `事实键包含禁止的敏感字段：${key.slice(0, 32)}`;
    }
    if (!SAFE_FACT_VALUE.test(value)) return `事实值包含不允许的自由文本：${key}`;
  }
  return null;
}

export function validateJevInput(input: JevInput): string | null {
  if (!isRecord(input)) return 'Jev 请求必须是对象';
  if (input.consent !== true) return '必须由用户明确同意单次请求';
  const extraKeys = Object.keys(input).filter(
    (key) => key !== 'facts' && key !== 'candidates' && key !== 'consent',
  );
  if (extraKeys.length > 0) return 'Jev 请求只允许 facts、candidates、consent 字段';
  const factError = validateJevFacts(input.facts);
  if (factError) return factError;
  if (
    !Array.isArray(input.candidates) ||
    input.candidates.length === 0 ||
    input.candidates.length > JEV_MAX_CANDIDATES + 1
  ) {
    return '候选规则数量超出限制';
  }
  let sawAbstain = false;
  const seen = new Set<string>();
  for (const candidate of input.candidates) {
    if (!isRecord(candidate) || Object.keys(candidate).some((key) => key !== 'id' && key !== 'label')) {
      return '候选规则包含未允许字段';
    }
    if (typeof candidate.id !== 'string' || !SAFE_CANDIDATE_ID.test(candidate.id)) {
      return '候选规则编号不合法';
    }
    if (candidate.id === JEV_ABSTAIN_ID) sawAbstain = true;
    if (seen.has(candidate.id)) return '候选规则编号重复';
    seen.add(candidate.id);
    if (
      typeof candidate.label !== 'string' ||
      candidate.label.trim().length === 0 ||
      candidate.label.length > 160 ||
      /[\u0000-\u001f\u007f]/.test(candidate.label)
    ) {
      return '候选规则名称不合法';
    }
  }
  if (!sawAbstain) return '候选规则必须包含 abstain';
  return null;
}

export function canCallJev(options: {
  enabled: boolean;
  configured: boolean;
  guardOk: boolean;
  guardReason: string;
  preview: JevPreview | null;
  retryAfterMs: number;
}): { ok: boolean; reason: string } {
  if (!options.enabled) return { ok: false, reason: 'Jev 默认关闭，请先手动开启' };
  if (!options.configured) {
    return { ok: false, reason: '未配置 OpenCode 密钥，仅可使用“无密钥模拟预览”' };
  }
  if (!options.guardOk) return { ok: false, reason: options.guardReason };
  if (!options.preview) return { ok: false, reason: '当前没有通过连续帧且可比较的规则建议' };
  const validationError = validateJevInput(options.preview.input);
  if (validationError) return { ok: false, reason: validationError };
  if (options.retryAfterMs > 0) {
    return { ok: false, reason: `请求限频中，还需等待 ${Math.ceil(options.retryAfterMs / 1000)} 秒` };
  }
  return { ok: true, reason: '仅在本次点击同意后发送一次非敏感结构化摘要' };
}

export function createJevRateLimiter(
  options: { minIntervalMs?: number; windowMs?: number; maxPerWindow?: number } = {},
): JevRateLimiter {
  const minIntervalMs = options.minIntervalMs ?? JEV_MIN_INTERVAL_MS;
  const windowMs = options.windowMs ?? JEV_WINDOW_MS;
  const maxPerWindow = options.maxPerWindow ?? JEV_MAX_PER_WINDOW;
  let calls: number[] = [];
  let lastCallAt: number | null = null;
  return {
    take(now: number) {
      calls = calls.filter((timestamp) => now - timestamp < windowMs);
      if (lastCallAt !== null && now - lastCallAt < minIntervalMs) {
        return {
          ok: false,
          retryAfterMs: Math.max(0, minIntervalMs - (now - lastCallAt)),
        };
      }
      if (calls.length >= maxPerWindow) {
        const oldest = calls[0];
        return {
          ok: false,
          retryAfterMs: Math.max(0, windowMs - (now - oldest)),
        };
      }
      calls.push(now);
      lastCallAt = now;
      return { ok: true };
    },
    reset() {
      calls = [];
      lastCallAt = null;
    },
  };
}

export function simulateJevPreview(
  preview: JevPreview,
  configured: boolean,
  note?: string,
): JevSimulation {
  const primary = preview.candidates.find((candidate) => candidate.id !== JEV_ABSTAIN_ID);
  const defaultNote = configured
    ? '仅本地模拟，未调用网络；真实请求需要再次点击“同意并发送 1 次”。'
    : `未配置 OpenCode 密钥（MERIDIAN_OPENCODE_API_KEY / OPENCODE_API_KEY）。${note ?? '当前为本地模拟预览。'}`;
  return {
    choice: primary?.id ?? JEV_ABSTAIN_ID,
    confidence: 0,
    simulated: true,
    note: defaultNote,
  };
}

export function parseJevDecision(
  value: unknown,
  candidates: readonly { id: string; label: string }[],
): JevDecision {
  if (!isRecord(value)) throw new Error('Jev 响应格式无效');
  const extraKeys = Object.keys(value).filter((key) => key !== 'choice' && key !== 'confidence');
  if (extraKeys.length > 0) throw new Error('Jev 响应包含未允许字段');
  if (typeof value.choice !== 'string' || value.choice.length === 0 || value.choice.length > 64) {
    throw new Error('Jev 未返回有效选项');
  }
  if (
    typeof value.confidence !== 'number' ||
    !Number.isFinite(value.confidence) ||
    value.confidence < 0 ||
    value.confidence > 1
  ) {
    throw new Error('Jev 置信度超出 0 到 1');
  }
  const allowed = new Set(candidates.map((candidate) => candidate.id));
  allowed.add(JEV_ABSTAIN_ID);
  if (!allowed.has(value.choice)) throw new Error('Jev 返回了候选之外的选项，已拒绝');
  return { choice: value.choice, confidence: value.confidence };
}

export function describeJevDecision(
  decision: JevDecision,
  candidates: readonly { id: string; label: string }[],
): JevResponseContext {
  const match = candidates.find((candidate) => candidate.id === decision.choice);
  return {
    chosenLabel: match?.label ?? (decision.choice === JEV_ABSTAIN_ID ? JEV_ABSTAIN_LABEL : decision.choice),
    isAbstain: decision.choice === JEV_ABSTAIN_ID,
    confidencePercent: `${Math.round(decision.confidence * 100)}%`,
  };
}

export async function executeJevOnce(
  input: JevInput,
  sender: (input: JevInput, signal?: AbortSignal) => Promise<JevDecision>,
  signal?: AbortSignal,
): Promise<JevDecision> {
  const validationError = validateJevInput(input);
  if (validationError) throw new Error(validationError);
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
  const raw = await sender(input, signal);
  return parseJevDecision(raw, input.candidates);
}
