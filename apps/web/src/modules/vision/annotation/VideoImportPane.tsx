import { Check, Film, LoaderCircle, Trash2 } from 'lucide-react';
import {
  formatBytes,
  formatTime,
  type VideoItem,
  type VideoProgress,
} from './import-types';

interface VideoImportPaneProps {
  items: VideoItem[];
  activeVideoId: string | null;
  progress: VideoProgress | null;
  busy: boolean;
  intervalSeconds: string;
  maxFrames: string;
  dedupePercent: string;
  onActiveVideo: (id: string) => void;
  onIntervalChange: (value: string) => void;
  onMaxFramesChange: (value: string) => void;
  onDedupePercentChange: (value: string) => void;
  onDuration: (id: string, duration: number) => void;
  onRemove: (id: string) => void;
}

export function VideoImportPane({
  items,
  activeVideoId,
  progress,
  busy,
  intervalSeconds,
  maxFrames,
  dedupePercent,
  onActiveVideo,
  onIntervalChange,
  onMaxFramesChange,
  onDedupePercentChange,
  onDuration,
  onRemove,
}: VideoImportPaneProps) {
  const activeVideo = items.find((item) => item.id === activeVideoId) ?? null;

  return (
    <div className="vision-video-pane" role="tabpanel" aria-label="视频抽帧导入">
      <div className="vision-video-settings">
        <label>
          <span>抽帧间隔（秒）</span>
          <input
            type="number"
            min="0.25"
            max="600"
            step="0.25"
            value={intervalSeconds}
            disabled={busy}
            onChange={(event) => onIntervalChange(event.target.value)}
          />
          <small>每 0.25–600 秒取一帧</small>
        </label>
        <label>
          <span>每个视频最多</span>
          <div className="vision-number-unit">
            <input
              type="number"
              min="1"
              max="200"
              step="1"
              value={maxFrames}
              disabled={busy}
              onChange={(event) => onMaxFramesChange(event.target.value)}
            />
            <em>帧</em>
          </div>
          <small>上限 200 帧，且不超过项目剩余容量</small>
        </label>
        <label>
          <span>近似画面去重</span>
          <div className="vision-number-unit">
            <input
              type="number"
              min="0"
              max="25"
              step="0.5"
              value={dedupePercent}
              disabled={busy}
              onChange={(event) => onDedupePercentChange(event.target.value)}
            />
            <em>%</em>
          </div>
          <small>相邻已保留帧的灰度差小于该值时跳过；0 表示不去重</small>
        </label>
      </div>

      {items.length === 0 ? (
        <div className="vision-import-empty">
          <Film size={28} aria-hidden="true" />
          <p>尚未选择视频</p>
          <span>抽出的帧会归入同一视频分组，并以 JPEG 串行导入。</span>
        </div>
      ) : (
        <div className="vision-video-layout">
          <div className="vision-video-list">
            {items.map((item) => (
              <article
                key={item.id}
                className={`vision-video-row${item.id === activeVideoId ? ' is-active' : ''} is-${item.status}`}
              >
                <button
                  type="button"
                  className="vision-video-select"
                  onClick={() => onActiveVideo(item.id)}
                >
                  <Film size={16} aria-hidden="true" />
                  <span>
                    <strong title={item.name}>{item.name}</strong>
                    <small>
                      {formatBytes(item.size)}
                      {item.duration !== null ? ` · ${formatTime(item.duration)}` : ''}
                    </small>
                  </span>
                  {item.status === 'running' && (
                    <LoaderCircle size={14} className="vision-spin" aria-label="处理中" />
                  )}
                  {item.status === 'done' && <Check size={14} aria-label="已完成" />}
                </button>
                <button
                  type="button"
                  className="vision-icon-button vision-icon-button--tiny"
                  aria-label={`移除 ${item.name}`}
                  disabled={busy || item.status === 'done'}
                  onClick={() => onRemove(item.id)}
                >
                  <Trash2 size={13} />
                </button>
                {item.error && <p className="vision-video-error">{item.error}</p>}
              </article>
            ))}
          </div>
          <div className="vision-video-preview">
            {activeVideo?.previewUrl ? (
              <video
                key={activeVideo.previewUrl}
                src={activeVideo.previewUrl}
                controls={!busy}
                muted
                playsInline
                preload="metadata"
                onLoadedMetadata={(event) => {
                  const duration = event.currentTarget.duration;
                  if (Number.isFinite(duration)) onDuration(activeVideo.id, duration);
                }}
              />
            ) : (
              <div className="vision-video-placeholder">
                <Film size={24} aria-hidden="true" />
                <span>{activeVideo?.error || '选择视频后可在此预览'}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {progress && (
        <div className="vision-import-progress" role="status" aria-live="polite">
          <div className="vision-progress-head">
            <span>
              {progress.fileIndex}/{progress.fileCount} · {progress.name} — {progress.message}
            </span>
            <strong>{progress.percent}%</strong>
          </div>
          <div className="vision-progress-track" aria-hidden="true">
            <span style={{ width: `${progress.percent}%` }} />
          </div>
          <small>
            时间 {formatTime(progress.time)} / {formatTime(progress.duration)} · 保留{' '}
            {progress.accepted} · 跳过 {progress.skipped} · 已上传 {progress.uploaded}
          </small>
        </div>
      )}
    </div>
  );
}
