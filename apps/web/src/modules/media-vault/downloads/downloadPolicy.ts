import type { DownloadTask } from '../../../lib/types';

export const canPause = (task: Pick<DownloadTask, 'status'>) =>
  ['queued', 'resuming', 'downloading', 'processing', 'verifying', 'retry_wait'].includes(task.status);
export const canResume = (task: Pick<DownloadTask, 'status'>) =>
  ['paused', 'interrupted', 'retry_wait'].includes(task.status);
export const hasCheckpoint = (task: DownloadTask) =>
  canResume(task) && task.engine === 'yt-dlp' && task.downloadedBytes > 0;
export const isRunning = (task: Pick<DownloadTask, 'status'>) =>
  ['resuming', 'downloading', 'processing', 'verifying', 'pausing'].includes(task.status);
