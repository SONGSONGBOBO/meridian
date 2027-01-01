import { useEffect, useState } from 'react';
import { AlertTriangle, Bot, Send } from 'lucide-react';
import type { JevDecision } from '../types';
import { JEV_MIN_INTERVAL_MS, describeJevDecision } from './jev.ts';
import type { JevPreview } from './jev.ts';

export interface JevSectionProps {
  configured: boolean;
  enabled: boolean;
  toggleDisabled: boolean;
  onToggle: (enabled: boolean) => void;
  preview: JevPreview | null;
  guard: { ok: boolean; reason: string };
  gate: { ok: boolean; reason: string };
  sending: boolean;
  error: string | null;
  result: { decision: JevDecision; simulated: boolean; note: string } | null;
  retryAfterMs: number;
  onSimulate: () => void;
  onSend: () => void;
}

export function JevSection({
  configured,
  enabled,
  toggleDisabled,
  onToggle,
  preview,
  guard,
  gate,
  sending,
  error,
  result,
  retryAfterMs,
  onSimulate,
  onSend,
}: JevSectionProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  useEffect(() => {
    setDetailsOpen(enabled);
  }, [enabled]);

  const described = result && preview
    ? describeJevDecision(result.decision, preview.candidates)
    : null;

  return (
    <section className="vision-actions__section" aria-labelledby="vision-jev-title">
      <div className="vision-actions__section-head">
        <div>
          <h4 id="vision-jev-title">Jev 1.16 建议</h4>
          <p>默认关闭 · 仅建议，不执行动作。</p>
        </div>
        <span className={`vision-actions__badge${enabled ? ' is-live' : ''}`}>
          <Bot size={13} /> {enabled ? '已启用（逐次同意）' : '默认关闭'}
        </span>
      </div>

      <label className="vision-actions__toggle">
        <input
          type="checkbox"
          checked={enabled}
          disabled={toggleDisabled}
          onChange={(event) => onToggle(event.target.checked)}
        />
        <span>启用 Jev 决策建议（仅建议，不会执行）</span>
      </label>

      <p className="vision-actions__hint">
        只发送非敏感结构化摘要，不传图、OCR 原文、令牌或日志。
      </p>

      {enabled && (
        <div className="vision-actions__jev-panel">
          <p className="vision-actions__hint">
            {preview
              ? `将发送 ${preview.facts.length} 条事实与 ${preview.candidates.length} 个候选（含 abstain）。`
              : '当前没有通过连续帧且可比较的规则建议。'}
          </p>
          <div className="vision-actions__button-row">
            <button
              type="button"
              className="vision-actions__button vision-actions__button--quiet"
              disabled={!preview}
              onClick={onSimulate}
            >
              本地模拟预览
            </button>
            <button
              type="button"
              className="vision-actions__button vision-actions__button--primary"
              disabled={!gate.ok || sending}
              onClick={onSend}
              title={gate.reason}
            >
              <Send size={14} /> {sending ? '请求中…' : '同意并发送 1 次'}
            </button>
          </div>

          {!gate.ok && <p className="vision-actions__hint">{gate.reason}</p>}
          {retryAfterMs > 0 && (
            <p className="vision-actions__hint">
              请求限频中，还需约 {Math.ceil(retryAfterMs / 1_000)} 秒。
            </p>
          )}
          {error && (
            <p className="vision-actions__inline-error" role="alert">
              <AlertTriangle size={14} /> {error}
            </p>
          )}
          {result && described && (
            <div className="vision-actions__jev-result" aria-live="polite">
              <strong>
                {result.simulated ? '本地模拟结果（未调用网络）' : 'Jev 建议（仅建议，不执行）'}
              </strong>
              <p>
                {described.chosenLabel} · 置信度 {described.confidencePercent}
              </p>
              <p className="vision-actions__hint">{result.note}</p>
            </div>
          )}

          <details
            className="vision-actions__fold"
            open={detailsOpen}
            onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
          >
            <summary>发送内容与调用说明</summary>
            <div className="vision-actions__fold-body">
              {!configured && (
                <p className="vision-actions__hint">
                  未检测到 OpenCode 密钥。可本地模拟预览；真实调用需在启动 Meridian 前设置{" "}
                  <code>MERIDIAN_OPENCODE_API_KEY</code> 或 <code>OPENCODE_API_KEY</code>。
                </p>
              )}
              {preview ? (
                <>
                  <p className="vision-actions__hint">
                    以下为点击“同意并发送 1 次”后才会发送的完整内容，当前尚未发送：
                  </p>
                  <pre className="vision-actions__payload">{preview.previewText}</pre>
                </>
              ) : (
                <p className="vision-actions__hint">没有可发送的候选内容。</p>
              )}
              <p className="vision-actions__hint">
                固定模型 <code>jev-1.16</code>，System One <code>choice</code> + <code>abstain</code>；
                限频每 {JEV_MIN_INTERVAL_MS / 1_000} 秒 1 次、每分钟 6 次；一次点击只发送一次，不自动重试。
                验证/登录/挑战、暂停、急停、静态回放或页面隐藏时禁止请求。
              </p>
              {!guard.ok && <p className="vision-actions__hint">当前不可请求：{guard.reason}</p>}
            </div>
          </details>
        </div>
      )}
    </section>
  );
}
