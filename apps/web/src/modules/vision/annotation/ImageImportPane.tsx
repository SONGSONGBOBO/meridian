import { Check, Image as ImageIcon, X } from 'lucide-react';
import {
  formatBytes,
  type ImageItem,
  type ImageProgress,
} from './import-types';

interface ImageImportPaneProps {
  items: ImageItem[];
  progress: ImageProgress | null;
  busy: boolean;
  onRemove: (id: string) => void;
}

export function ImageImportPane({
  items,
  progress,
  busy,
  onRemove,
}: ImageImportPaneProps) {
  const percent = progress?.total
    ? Math.min(100, Math.round((progress.completed / progress.total) * 100))
    : 0;

  return (
    <div className="vision-import-pane" role="tabpanel" aria-label="图片导入">
      <div className="vision-import-hint">
        单张输出不超过 8 MiB。无透明通道转为 JPEG，含透明通道保留为 PNG；必要时自动降低分辨率。
      </div>
      {items.length === 0 ? (
        <div className="vision-import-empty">
          <ImageIcon size={26} aria-hidden="true" />
          <p>尚未选择图片</p>
          <span>可一次选择多张 JPG、PNG、WebP 等本机图片。</span>
        </div>
      ) : (
        <div className="vision-image-grid">
          {items.map((item) => (
            <article key={item.id} className={`vision-image-card is-${item.status}`}>
              <div className="vision-image-preview">
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt="" draggable={false} />
                ) : item.status === 'done' ? (
                  <Check size={24} aria-hidden="true" />
                ) : (
                  <ImageIcon size={22} aria-hidden="true" />
                )}
              </div>
              <div className="vision-image-copy">
                <strong title={item.name}>{item.name}</strong>
                <span>{formatBytes(item.size)}</span>
                <small className={`is-${item.status}`}>
                  {item.status === 'queued' && '待导入'}
                  {item.status === 'normalizing' && '规范化中…'}
                  {item.status === 'uploading' && '上传中…'}
                  {item.status === 'done' && '已导入'}
                  {item.status === 'duplicate' && '重复内容'}
                  {item.status === 'error' && (item.error || '处理失败')}
                </small>
              </div>
              <button
                type="button"
                className="vision-icon-button vision-icon-button--tiny vision-image-remove"
                aria-label={`移除 ${item.name}`}
                disabled={busy || item.status === 'done'}
                onClick={() => onRemove(item.id)}
              >
                <X size={13} />
              </button>
            </article>
          ))}
        </div>
      )}
      {progress && (
        <div className="vision-import-progress" role="status" aria-live="polite">
          <div className="vision-progress-head">
            <span>{progress.message}</span>
            <strong>{percent}%</strong>
          </div>
          <div className="vision-progress-track" aria-hidden="true">
            <span style={{ width: `${percent}%` }} />
          </div>
          <small>
            成功 {progress.uploaded} · 重复 {progress.duplicates} · 失败 {progress.failed}
          </small>
        </div>
      )}
    </div>
  );
}
