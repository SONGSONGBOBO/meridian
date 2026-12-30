export type MediaSourceBusyAction =
  | 'save'
  | 'save-scan'
  | 'scan'
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'clear'
  | 'compact'
  | null;

export type MaintenanceAction = 'clear' | 'compact';

export const MEDIA_SOURCE_BUSY_LABELS: Record<
  Exclude<MediaSourceBusyAction, null>,
  string
> = {
  save: '正在保存配置…',
  'save-scan': '正在保存并准备扫描…',
  scan: '正在开始扫描…',
  pause: '正在暂停扫描…',
  resume: '正在继续扫描…',
  cancel: '正在取消扫描…',
  clear: '正在清除当前索引…',
  compact: '正在压缩整个索引库…',
};
