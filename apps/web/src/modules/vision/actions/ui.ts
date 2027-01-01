import type { EvidenceEntry, EvidenceStatus, RuleMatch } from './model.ts';
import { describeSafeAction } from './serial.ts';

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'handshaking'
  | 'ready'
  | 'error';

export function formatClock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function evidenceLabel(status: EvidenceStatus): string {
  switch (status) {
    case 'proposal':
      return '动作建议';
    case 'debouncing':
      return '连续帧等待';
    case 'cooldown':
      return '冷却中';
    case 'expired':
      return '规则过期';
    case 'no_match':
      return '未匹配';
    case 'blocked':
      return '人工接管';
    case 'paused':
      return '已暂停';
    case 'emergency_stop':
      return '急停';
    case 'no_observation':
      return '缺少观测';
    case 'stale':
      return '忽略旧帧';
    case 'confirmed':
      return '已人工确认';
    case 'sent_ack':
      return 'Pico ACK';
    case 'send_rejected':
      return '发送被拒';
    case 'jev_preview':
      return 'Jev 模拟';
    case 'jev_suggested':
      return 'Jev 建议';
    case 'jev_error':
      return 'Jev 失败';
    default:
      return status;
  }
}

export function connectionLabel(state: ConnectionState): string {
  switch (state) {
    case 'connecting':
      return '等待串口授权';
    case 'handshaking':
      return '握手中';
    case 'ready':
      return 'Pico 2 已就绪';
    case 'error':
      return '连接异常';
    default:
      return '未连接';
  }
}

export function shortHex(hex: string): string {
  return hex.length <= 36 ? hex : `${hex.slice(0, 34)}…`;
}

export function errorText(error: unknown, fallback: string): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotFoundError') return '未选择串口或已取消授权';
    if (error.name === 'NotAllowedError') return '串口授权被拒绝';
    if (error.name === 'AbortError') return '操作已取消';
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
}

export function makeManualEvidence(
  status: EvidenceStatus,
  frame: number,
  detail: string,
  match: RuleMatch | null = null,
  confidence?: number,
): EvidenceEntry {
  const at = Date.now();
  return {
    id: `${at}-${frame}-${status}-${match?.rule.id ?? 'manual'}`,
    at,
    frameId: frame,
    status,
    ruleId: match?.rule.id,
    ruleName: match?.rule.name,
    classIds: match ? [...match.matchedClassIds] : undefined,
    classNames: match ? [...match.matchedClassNames] : undefined,
    textConditionMet: match ? match.textConditionMet : undefined,
    confidence: confidence ?? match?.confidence,
    actionLabel: match ? describeSafeAction(match.rule.action) : undefined,
    detail,
  };
}
