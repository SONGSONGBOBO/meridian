import {
  AlertTriangle,
  CircleStop,
  Clock3,
  Pause,
  Play,
  Radio,
  Save,
  ShieldAlert,
  Usb,
} from 'lucide-react';
import { EvidenceSection } from './EvidenceSection.tsx';
import { JevSection } from './JevSection.tsx';
import { PicoSection } from './PicoSection.tsx';
import { ProposalSection } from './ProposalSection.tsx';
import { RulesSection } from './RulesSection.tsx';
import { describeSafeAction } from './serial.ts';
import { connectionLabel, evidenceLabel } from './ui.ts';
import { useVisionActions } from './useVisionActions.ts';
import type { ActionPanelProps } from './useVisionActions.ts';
import './actions.css';

export type { ActionPanelProps } from './useVisionActions.ts';

export function ActionPanel(props: ActionPanelProps) {
  const { project, observation, jevConfigured, live } = props;
  const {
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
  } = useVisionActions(props);

  return (
    <section className="vision-actions" aria-labelledby="vision-actions-title">
      <header className="vision-actions__header">
        <div className="vision-actions__title">
          <h3 id="vision-actions-title">动作规则与建议</h3>
          <p>
            {props.checkingText
              ? '正在核对文字，暂不接受动作确认或外部建议请求。'
              : observation && !observationBlocked
                ? `依据第 ${props.frameId} 帧。每次动作都要单独确认。`
                : '规则仅保存在本机。每次动作都要单独确认。'}
          </p>
        </div>
        <div className="vision-actions__badges" aria-label="动作安全状态">
          <span className={`vision-actions__badge${live ? ' is-live' : ''}`}>
            {live ? <Radio size={13} /> : <Clock3 size={13} />}
            {live ? '活动共享会话' : '静态 / 回放预览'}
          </span>
          {paused && (
            <span className="vision-actions__badge is-warning">
              <Pause size={13} /> 规则已暂停
            </span>
          )}
          {emergencyStopped && (
            <span className="vision-actions__badge is-danger">
              <ShieldAlert size={13} /> 急停锁定
            </span>
          )}
          {observationBlocked && (
            <span className="vision-actions__badge is-danger">
              <AlertTriangle size={13} /> 人工接管
            </span>
          )}
          <span className={`vision-actions__badge${sessionReady ? ' is-ready' : ''}`}>
            <Usb size={13} /> {connectionLabel(connectionState)}
          </span>
        </div>
      </header>

      {observationBlocked && (
        <div className="vision-actions__banner is-danger" role="alert">
          <div>
            <strong>需要人工接管：规则、动作与模型请求已暂停</strong>
            <p>
              检测到验证、验证码、登录或安全挑战。本功能不会完成、规避或绕过验证，也不会发送验证图文给模型。
              请人工处理后再手动重新开始。
            </p>
          </div>
          <button
            type="button"
            className="vision-actions__button vision-actions__button--danger"
            onClick={() => void handleBlockedStop()}
          >
            <CircleStop size={14} /> 停止捕获并保持人工接管
          </button>
        </div>
      )}

      {!live && !observationBlocked && (
        <div className="vision-actions__banner is-info">
          <div>
            <strong>静态图片 / 视频回放只用于预览</strong>
            <p>可编辑规则、模拟连续帧与协议回放，但不会连接串口、不会发送键鼠，也不会请求外部模型。</p>
          </div>
        </div>
      )}

      {emergencyStopped && (
        <div className="vision-actions__banner is-danger" role="alert">
          <div>
            <strong>急停已触发并锁定</strong>
            <p>串口已断开、待确认动作已清除。解除急停后仍需继续规则、重新连接并再次确认单次动作。</p>
          </div>
          <button
            type="button"
            className="vision-actions__button vision-actions__button--quiet"
            onClick={releaseEmergencyStop}
          >
            解除急停（仍保持暂停）
          </button>
        </div>
      )}

      <div className="vision-actions__toolbar">
        <button
          type="button"
          className="vision-actions__button vision-actions__button--quiet"
          onClick={togglePaused}
          disabled={emergencyStopped}
        >
          {paused ? <Play size={14} /> : <Pause size={14} />}
          {paused ? '继续规则' : '暂停规则'}
        </button>
        <button
          type="button"
          className="vision-actions__button vision-actions__button--danger"
          onClick={handleEmergencyStop}
        >
          <ShieldAlert size={14} /> 急停并停止捕获
        </button>
        <button
          type="button"
          className="vision-actions__button vision-actions__button--quiet"
          onClick={previewCurrentFrame}
          disabled={!observation}
        >
          <Save size={14} /> 模拟当前识别帧（不发送）
        </button>
      </div>

      {rulePreview && (
        <div className="vision-actions__preview-strip" aria-live="polite">
          <strong>离线模拟 {rulePreview.iterations} 帧：</strong>
          <span>
            {rulePreview.evaluation.status === 'proposal' && rulePreview.evaluation.selected
              ? `${rulePreview.evaluation.selected.rule.name} → ${describeSafeAction(
                  rulePreview.evaluation.selected.rule.action,
                )}`
              : `${evidenceLabel(rulePreview.evaluation.status)} · ${rulePreview.evaluation.reason}`}
          </span>
          <em>未改变实时计数，未连接或发送设备。</em>
        </div>
      )}

      {storageError && (
        <div className="vision-actions__inline-alert" role="alert">
          <AlertTriangle size={14} /> {storageError}
        </div>
      )}

      <div className="vision-actions__grid">
        <div className="vision-actions__column">
          <RulesSection
            project={project}
            rules={rules}
            editorRule={editorRule}
            editorErrors={editorErrors}
            editingExistingId={editingExistingId}
            pendingDeleteId={pendingDeleteId}
            onNewRule={openNewRule}
            onEditRule={openEditRule}
            onChangeEditor={setEditorRule}
            onSaveRule={saveEditorRule}
            onCancelEditor={() => {
              setEditorRule(null);
              setEditorErrors([]);
              setEditingExistingId(null);
            }}
            onToggleRule={toggleRuleEnabled}
            onDeleteRule={deleteRule}
            onClearPendingDelete={() => setPendingDeleteId(null)}
          />
        </div>

        <div className="vision-actions__column">
          <ProposalSection
            evaluation={evaluation}
            selected={selected}
            confirmation={confirmation}
            confirmationRemainingMs={confirmationRemainingMs}
            sending={sending}
            sendError={sendError}
            canOpenReview={canOpenReview}
            reviewBlockReason={reviewBlockReason}
            effectiveSendGuard={effectiveSendGuard}
            onOpenConfirmation={openConfirmation}
            onCancelConfirmation={clearConfirmation}
            onConfirmSingleAction={() => void confirmSingleAction()}
          />

          <PicoSection
            connectionState={connectionState}
            sessionReady={sessionReady}
            deviceInfo={deviceInfo}
            serialMessage={serialMessage}
            simulation={simulation}
            simulationError={simulationError}
            support={support}
            connectBlockReason={connectBlockReason}
            canConnect={canConnect}
            simulationBlocked={simulationBlocked}
            onConnect={() => void handleConnect()}
            onDisconnect={handleDisconnect}
            onSimulate={() => void runProtocolSimulation()}
          />

          <JevSection
            configured={jevConfigured}
            enabled={effectiveJevEnabled}
            toggleDisabled={observationBlocked || emergencyStopped}
            onToggle={(enabled) => {
              setJevEnabled(enabled);
              setJevError(null);
              setJevResult(null);
              if (!enabled) abortJevRequest();
            }}
            preview={currentJevPreview}
            guard={jevGuard}
            gate={jevGate}
            sending={jevSending}
            error={jevError}
            result={jevResult}
            retryAfterMs={jevRetryAfterMs}
            onSimulate={simulateJevLocally}
            onSend={() => void sendJevOnce()}
          />
        </div>
      </div>

      <EvidenceSection entries={evidenceLog} onClear={() => setEvidenceLog([])} />
    </section>
  );
}
