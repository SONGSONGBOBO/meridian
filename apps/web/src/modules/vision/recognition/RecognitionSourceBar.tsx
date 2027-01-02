import type { ChangeEvent, ReactNode } from 'react';
import {
  Image as ImageIcon,
  LoaderCircle,
  MonitorUp,
  ScanLine,
  Square,
  Upload,
  Video,
  Usb,
} from 'lucide-react';
import type { Sample } from '../types';
import type { CaptureSupport, RecognitionSource } from './logic';

interface RecognitionSourceBarProps {
  localPico?: ReactNode;
  selectLocal?: () => void;
  factory?: boolean;
  source: RecognitionSource;
  onSourceChange: (source: RecognitionSource) => void;
  samples: Sample[];
  sampleId: string;
  selectedSample: Sample | null;
  imageLoading: boolean;
  imageError: string;
  analyzing: boolean;
  sampleDisabled: boolean;
  onSampleChange: (id: string) => void;
  onRunSample: () => void;
  onJumpSample?: () => void;
  videoName: string;
  videoUrl: string | null;
  videoReady: boolean;
  videoError: string;
  phase: string;
  videoDisabled: boolean;
  onVideoFile: (file: File) => void;
  onStartVideo: () => void;
  onStopVideo: () => void;
  consent: boolean;
  onConsentChange: (checked: boolean) => void;
  captureSupport: CaptureSupport;
  acquiring: boolean;
  displayRunning: boolean;
  displayDisabled: boolean;
  onStartDisplay: () => void;
  onStopDisplay: () => void;
}

export function RecognitionSourceBar({
  localPico,
  selectLocal,
  factory,
  source,
  onSourceChange,
  samples,
  sampleId,
  selectedSample,
  imageLoading,
  imageError,
  analyzing,
  sampleDisabled,
  onSampleChange,
  onRunSample,
  onJumpSample,
  videoName,
  videoUrl,
  videoReady,
  videoError,
  phase,
  videoDisabled,
  onVideoFile,
  onStartVideo,
  onStopVideo,
  consent,
  onConsentChange,
  captureSupport,
  acquiring,
  displayRunning,
  displayDisabled,
  onStartDisplay,
  onStopDisplay,
}: RecognitionSourceBarProps) {
  function handleVideoFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) onVideoFile(file);
  }

  const tabs: Array<[RecognitionSource, string, ReactNode]> = [
    ['sample', '项目样本', <ImageIcon key="sample" size={14} aria-hidden="true" />],
    ['video', '本机视频', <Video key="video" size={14} aria-hidden="true" />],
    ['display', '授权窗口', <MonitorUp key="display" size={14} aria-hidden="true" />],
  ];

  return (
    <>
      <header className="vr-topbar">
        <div className="vr-title-block">
          <h2>{factory ? '自动化工厂' : '识别与联动'}</h2>
          <p>{factory ? '选择画面和模型，先模拟再授权设备。' : '画面只在本机预览与推理；默认不向外部发送数据。'}</p>
        </div>
        <div className="vr-source-tabs" role="group" aria-label="识别来源">
          {tabs.map(([value, label, icon]) => (
            <button
              key={value}
              type="button"
              className={!localPico && source === value ? 'is-active' : undefined}
              aria-pressed={!localPico && source === value}
              onClick={() => onSourceChange(value)}
            >
              {icon}
              {label}
            </button>
          ))}
          {selectLocal && (
            <button type="button" className={localPico ? 'is-active' : undefined}
              aria-pressed={!!localPico} onClick={selectLocal}>
              <Usb size={14} aria-hidden="true" /> 本机 Pico
            </button>
          )}
        </div>
      </header>

      <div className="vr-source-bar">
        {source === 'sample' && (
          <>
            <label className="vr-inline-field vr-grow">
              <span>项目样本</span>
              <select
                value={selectedSample ? sampleId : ''}
                onChange={(event) => onSampleChange(event.target.value)}
                disabled={samples.length === 0}
                aria-label="选择识别用项目样本"
              >
                {samples.length === 0 && <option value="">项目中还没有样本</option>}
                {samples.map((sample) => (
                  <option key={sample.id} value={sample.id}>
                    {sample.name} · 分组 {sample.group} · {sample.reviewed ? '已审' : '待审'}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="vr-button is-primary"
              onClick={onRunSample}
              disabled={sampleDisabled}
            >
              {analyzing ? (
                <LoaderCircle size={14} className="vr-spin" aria-hidden="true" />
              ) : (
                <ScanLine size={14} aria-hidden="true" />
              )}
              {analyzing
                ? '识别中…'
                : phase === 'blocked'
                  ? '人工接管后重新识别'
                  : '识别当前图'}
            </button>
            {onJumpSample && (
              <button
                type="button"
                className="vr-button"
                onClick={onJumpSample}
                disabled={!sampleId}
              >
                跳转标注
              </button>
            )}
            {(samples.length === 0 || imageError) && (
              <span className="vr-inline-hint">
                {samples.length === 0
                  ? '项目暂无样本，可切换到本机视频或授权窗口。'
                  : `当前图片无法预览：${imageError}`}
              </span>
            )}
            {imageLoading && (
              <span className="vr-inline-hint">正在载入当前样本预览…</span>
            )}
          </>
        )}

        {source === 'video' && (
          <>
            <label className="vr-button vr-file-picker">
              <Upload size={14} aria-hidden="true" />
              选择本机视频
              <input
                type="file"
                accept="video/*"
                onChange={handleVideoFile}
                aria-label="选择本机视频文件"
              />
            </label>
            <span className="vr-video-name" title={videoName}>
              {videoName || '尚未选择视频'}
            </span>
            {phase === 'running' ? (
              <button type="button" className="vr-button is-danger" onClick={onStopVideo}>
                <Square size={13} aria-hidden="true" />
                停止抽帧
              </button>
            ) : (
              <button
                type="button"
                className="vr-button is-primary"
                onClick={onStartVideo}
                disabled={videoDisabled}
              >
                <Video size={14} aria-hidden="true" />
                {phase === 'blocked' ? '人工接管后重新开始' : '开始抽帧回放'}
              </button>
            )}
            <span className="vr-inline-hint">
              {videoError
                ? videoError
                : videoUrl && !videoReady
                  ? '正在读取视频元数据…'
                  : '仅预览与抽帧检查，不触发实时联动；同一录像归入同一分组。'}
            </span>
          </>
        )}

        {source === 'display' && (
          <>
            {localPico}
            <div className="vr-display-controls">
              <label className="vr-consent">
                <input
                  type="checkbox"
                  checked={consent}
                  onChange={(event) => onConsentChange(event.target.checked)}
                  disabled={acquiring}
                />
                <span>
                  我确认具有画面授权，仅用于本人拥有或获授权的应用或离线游戏测试，不用于验证码或安全挑战。
                </span>
              </label>
              {displayRunning ? (
                <button type="button" className="vr-button is-danger" onClick={onStopDisplay}>
                  <Square size={13} aria-hidden="true" />
                  停止窗口共享
                </button>
              ) : (
                <button
                  type="button"
                  className="vr-button is-primary"
                  onClick={onStartDisplay}
                  disabled={displayDisabled}
                >
                  {acquiring ? (
                    <LoaderCircle size={14} className="vr-spin" aria-hidden="true" />
                  ) : (
                    <MonitorUp size={14} aria-hidden="true" />
                  )}
                  {acquiring
                    ? '等待窗口授权…'
                    : phase === 'blocked'
                      ? '人工接管后重新开始共享'
                      : '开始窗口共享'}
                </button>
              )}
            </div>
            <p className="vr-compat" role="status">
              {localPico ? '仅采集选中的窗口，不录制视频。请将窗口与 Meridian 并排显示。' : captureSupport.message}
            </p>
            <p className="vr-inline-hint">
              仅明确点击并成功捕获后才联动；停止、隐藏或遇到验证挑战会立即解除。
            </p>
          </>
        )}
      </div>
    </>
  );
}
