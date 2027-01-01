import { AlertTriangle, CheckCircle2, LoaderCircle, Send, StickyNote } from 'lucide-react';
import { observationBackendLabel } from '../backends';
import type { Observation, Project } from '../types';
import type { TextSample } from './cadence';
import type { SkillReading } from './useDetectionSignals';
import { PairedPreview } from './PairedPreview';
import {
  OBSERVATION_KIND_LABEL,
  recognitionOutcome,
  type HardExamplePlan,
} from './logic';

export interface RecognitionStats {
  captured: number;
  skipped: number;
  completed: number;
  actualFps: number;
  lastLatencyMs: number | null;
  e2eP50Ms: number | null;
  e2eP95Ms: number | null;
  text: { completed: number; fps: number; p50Ms: number | null; p95Ms: number | null };
}

interface RecognitionResultsProps {
  project: Project;
  observation: Observation | null;
  frameId: number;
  live: boolean;
  confidence: number;
  error: string;
  notice: string;
  analyzing: boolean;
  running: boolean;
  stats: RecognitionStats;
  ocrEnabled: boolean;
  hasModel: boolean;
  skills: SkillReading | null;
  scene: number | null;
  combinedStream: boolean;
  matched: TextSample | null;
  readingFrame: number | null;
  showStreamStats?: boolean;
  collectPlan: HardExamplePlan;
  collecting: boolean;
  collectMessage: string;
  collectedId: string;
  onCollect: () => void;
  onJumpAnnotation?: (id: string) => void;
}

function classLabel(project: Project, classId: number): string {
  return project.classes[classId] ?? `类别 ${classId}`;
}

function percent(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%`;
}

function coordinate(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function collectButtonLabel(plan: HardExamplePlan): string {
  if (plan.kind === 'blocked') return '人工接管中不可收集';
  if (plan.kind === 'error') return '收集出错帧为待审难例';
  if (plan.kind === 'no-hit') return '收集未命中帧为待审难例';
  if (plan.kind === 'low-confidence') return '收集低置信框为待审';
  return '收集当前帧为待审难例';
}

export function RecognitionResults({
  project,
  observation,
  frameId,
  live,
  confidence,
  error,
  notice,
  analyzing,
  running,
  stats,
  ocrEnabled,
  hasModel,
  skills,
  scene,
  combinedStream,
  matched,
  readingFrame,
  showStreamStats = true,
  collectPlan,
  collecting,
  collectMessage,
  collectedId,
  onCollect,
  onJumpAnnotation,
}: RecognitionResultsProps) {
  const outcome = recognitionOutcome(
    observation,
    project.classes,
    confidence,
    Boolean(error),
  );
  const blocked = outcome === 'blocked' || Boolean(observation?.blocked);
  const visibleObservation = observation && !blocked ? observation : null;
  const textResult = combinedStream ? matched?.observation : visibleObservation;
  const texts = visibleObservation && ocrEnabled ? textResult?.texts : undefined;
  const hasText = Boolean(texts?.length) && (!combinedStream || matched?.frameId === frameId);
  const textHit = outcome === 'no-hit' && hasText;
  const modeLabel = live ? '本机共享捕获' : '当前仅预览';
  const endpointP50 = blocked ? null : stats.e2eP50Ms;
  const endpointP95 = blocked ? null : stats.e2eP95Ms;

  return (
    <aside className="vr-results" aria-label="识别结果与联动">
      <section className="vr-result-block" aria-labelledby="vr-results-title">
        <div className="vr-heading-row">
          <div>
            <h2 id="vr-results-title">识别结果</h2>
            <p>
              {modeLabel}
              {visibleObservation && frameId > 0 ? ` · 第 ${frameId} 帧` : ''}
              {showStreamStats && stats.skipped > 0 && (
                <span title="推理忙碌时错过的采样时段"> · 跳过 {stats.skipped} 帧</span>
              )}
            </p>
          </div>
          <span
            className={`vr-kind ${blocked ? 'is-blocked' : outcome === 'detected' || textHit ? 'is-ok' : ''}`}
          >
            {textHit ? '已识别文字' : OBSERVATION_KIND_LABEL[outcome]}
          </span>
        </div>

        <div className="vr-result-stats">
          {hasModel && (
            <span>
              <strong>{visibleObservation?.detections.length ?? 0}</strong>
              检测
            </span>
          )}
          {ocrEnabled && (
            <span>
              <strong>{texts?.length ?? '—'}</strong>
              {matched ? `文字 · 第 ${matched.frameId} 帧` : '文字'}
            </span>
          )}
          {showStreamStats && (
            <>
              <span title="最近 120 帧从采集到收到结果的用时。P95 表示约 95% 的帧不超过此耗时。">
                <strong>
                  {endpointP50 == null ? '—' : Math.round(endpointP50)}
                  {endpointP95 == null ? '' : ` / ${Math.round(endpointP95)}`}
                </strong>
                {combinedStream ? '检测' : '采集到结果'} · 中位 / P95 (ms)
              </span>
              {combinedStream && (
                <span title="从源画面采集开始到文字返回，包括等待下一次文字取样的时间">
                  <strong>
                    {blocked || stats.text.p50Ms == null ? '—' : Math.round(stats.text.p50Ms)}
                    {blocked || stats.text.p95Ms == null ? '' : ` / ${Math.round(stats.text.p95Ms)}`}
                  </strong>
                  文字 · 中位 / P95 (ms)
                </span>
              )}
            </>
          )}
        </div>

        {visibleObservation && (
          <div className="vr-backend-result" aria-label="实际识别后端与耗时">
            <div className="vr-backend-result-main">
              <span className="vr-kind is-neutral">
                实际后端 {observationBackendLabel(visibleObservation.backend)}
              </span>
              {visibleObservation.provider && (
                <code title={visibleObservation.provider}>{visibleObservation.provider}</code>
              )}
              {visibleObservation.ocrProvider && visibleObservation.ocrProvider !== visibleObservation.provider && (
                <code>文字 {visibleObservation.ocrProvider}</code>
              )}
              <strong>服务端耗时 {Math.round(visibleObservation.latencyMs)} ms</strong>
            </div>
            {matched && (
              <div className="vr-backend-result-main">
                <span>文字 {observationBackendLabel(matched.textBackend)}</span>
                {matched.textProvider && <code>{matched.textProvider}</code>}
                <strong>服务端耗时 {Math.round(matched.textMs)} ms</strong>
              </div>
            )}
            {matched?.textFallback && <p>文字识别已切换后端。{matched.textFallback}</p>}
            {visibleObservation.fallbackReason && (
              <p>自动回退：{visibleObservation.fallbackReason}</p>
            )}
          </div>
        )}

        {blocked && (
          <div className="vr-alert is-blocked" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <div>
              <strong>需要人工接管</strong>
              <p>
                {observation?.reason || '检测到验证或安全挑战。'}
                已立即暂停流并解除联动；不会回答、绕过或向外发送图文。请人工处理后手动重新开始。
              </p>
            </div>
          </div>
        )}

        {error && !blocked && (
          <div className="vr-alert is-error" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <div>
              <strong>识别失败</strong>
              <p>{error}</p>
            </div>
          </div>
        )}

        {notice && !blocked && !error && (
          <p className="vr-notice" role="status">
            {notice}
          </p>
        )}

        {analyzing && (
          <p className="vr-analyzing" role="status">
            <LoaderCircle size={14} className="vr-spin" aria-hidden="true" />
            正在处理当前图像，不排队旧请求…
          </p>
        )}

        {!observation && !error && !analyzing && (
          <div className="vr-empty-result">
            {running ? (
              <LoaderCircle size={20} className="vr-spin" aria-hidden="true" />
            ) : (
              <CheckCircle2 size={20} aria-hidden="true" />
            )}
            <div>
              <strong>{running ? '等待首帧结果' : '等待识别'}</strong>
              <p>
                {running ? '首次使用需要加载模型，之后会复用。' : '识别结果和处理耗时会显示在这里。'}
              </p>
            </div>
          </div>
        )}

        {visibleObservation && (
          <div className="vr-output-lists">
            {scene !== null && <div className="vr-scene">场景 <b>{classLabel(project, scene)}</b></div>}
            {skills && (
              <section className="vr-skill-state" aria-labelledby="vr-skills-title">
                <h3 id="vr-skills-title">技能状态 · 第 {skills.id} 帧</h3>
                <div>
                  {skills.statuses.length === 0
                    ? <span>本次未检测到技能图标</span>
                    : skills.statuses.map((item) => (
                      <span key={item.classId}>
                        {classLabel(project, item.classId)}
                        {item.count > 1 ? ` × ${item.count}` : ''} <b>{percent(item.confidence)}</b>
                      </span>
                    ))}
                </div>
              </section>
            )}
            {hasModel && (
              <section aria-labelledby="vr-detections-title">
                <h3 id="vr-detections-title">目标检测 · {visibleObservation.detections.length}</h3>
                {visibleObservation.detections.length === 0 ? (
                  <p className="vr-muted">本帧未命中目标框。</p>
                ) : (
                  <ul className="vr-object-list">
                    {visibleObservation.detections.map((item, index) => (
                      <li key={index}>
                        <div>
                          <strong>{classLabel(project, item.classId)}</strong>
                          <span>{percent(item.confidence)}</span>
                        </div>
                        <small>
                          中心 {coordinate(item.x)}, {coordinate(item.y)} · 尺寸{' '}
                          {coordinate(item.w)} × {coordinate(item.h)}
                        </small>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            {ocrEnabled && (
              <section aria-labelledby="vr-texts-title">
                <h3 id="vr-texts-title">
                  识别文字{matched ? ` · 第 ${matched.frameId} 帧` : ''}
                  {matched?.sceneRead && ' · 场景切换加读'}
                  {readingFrame !== null && <span className="vr-reading">正在读取第 {readingFrame} 帧</span>}
                </h3>
                {matched && <PairedPreview sample={matched} classes={project.classes} />}
                {!texts || texts.length === 0 ? (
                  <p className="vr-muted">{texts ? '本帧没有识别到文字。' : '等待文字识别结果…'}</p>
                ) : (
                  <ul className="vr-object-list">
                    {texts.map((item, index) => (
                      <li key={index}>
                        <div>
                          <strong className="vr-ocr-text">{item.text}</strong>
                          <span>{percent(item.confidence)}</span>
                        </div>
                        <small>
                          中心 {coordinate(item.x)}, {coordinate(item.y)} · 尺寸{' '}
                          {coordinate(item.w)} × {coordinate(item.h)}
                        </small>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
          </div>
        )}
      </section>

      {onJumpAnnotation && (
        <section className="vr-collect-block" aria-labelledby="vr-collect-title">
          <div className="vr-heading-row">
            <div>
              <h2 id="vr-collect-title">保存为难例</h2>
              <p>
                {combinedStream
                  ? matched
                    ? `将保存第 ${matched.frameId} 帧及其检测框，供人工审核。`
                    : '等待同一帧的目标检测和文字识别完成。'
                  : '加入待审样本，同一段录像归入同一分组，保留已有标注。'}
              </p>
            </div>
            <span className="vr-kind is-neutral">
              <StickyNote size={12} aria-hidden="true" />
              {OBSERVATION_KIND_LABEL[collectPlan.kind]}
            </span>
          </div>
          <p className="vr-collect-reason">{collectPlan.reason}</p>
          <div className="vr-collect-actions">
            <button
              type="button"
              className="vr-button is-primary"
              onClick={onCollect}
              disabled={!collectPlan.eligible || collecting || readingFrame !== null}
            >
              {collecting ? (
                <LoaderCircle size={14} className="vr-spin" aria-hidden="true" />
              ) : (
                <Send size={14} aria-hidden="true" />
              )}
              {collecting ? '正在写入待审…' : matched ? '收集同帧难例' : collectButtonLabel(collectPlan)}
            </button>
            {collectedId && (
              <button
                type="button"
                className="vr-button"
                onClick={() => onJumpAnnotation(collectedId)}
              >
                在标注中打开
              </button>
            )}
          </div>
          {collectMessage && (
            <p className="vr-notice" role="status">
              {collectMessage}
            </p>
          )}
        </section>
      )}
    </aside>
  );
}
