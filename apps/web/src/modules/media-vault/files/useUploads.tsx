import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, ApiError, errorMessage } from '../../../lib/api';
import { formatBytes } from '../../../lib/utils';
import { Button } from '../../../components/ui/button';

interface Batch {
  path: string;
  name: string;
  index: number;
  count: number;
  percent: number;
}

export function useUploads(path: string, writable: boolean, limit = 256 * 1024 * 1024) {
  const client = useQueryClient();
  const active = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<Batch | null>(null);
  const [failed, setFailed] = useState<{ path: string; files: File[] } | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const uploadFiles = async (files: File[]) => {
    if (active.current || !files.length || !writable) return;
    const accepted = files.filter(file => file.size <= limit);
    if (accepted.length !== files.length) {
      toast.error(`已跳过 ${files.length - accepted.length} 个超过 ${formatBytes(limit)} 的文件`);
    }
    if (!accepted.length) return;
    const controller = new AbortController();
    active.current = controller;
    setFailed(null);
    const retry: File[] = [];
    let done = 0;
    try {
      for (const [i, file] of accepted.entries()) {
        if (controller.signal.aborted) break;
        const report = (percent: number) =>
          setProgress({ path, name: file.name, index: i + 1, count: accepted.length, percent });
        report(0);
        try {
          await api.files.upload(path, file, controller.signal, report);
          done++;
        } catch (e) {
          if (controller.signal.aborted) {
            retry.push(...accepted.slice(i));
            break;
          }
          toast.error(`上传「${file.name}」失败`, { description: errorMessage(e) });
          if (e instanceof ApiError && (e.status === 401 || e.status === 403 || e.code === 'workspace_changed')) break;
          retry.push(file);
        }
      }
    } finally {
      active.current = null;
      setProgress(null);
      if (retry.length) setFailed({ path, files: retry });
      if (done) {
        toast.success(`已上传 ${done} 个文件到 ${path || '共享根目录'}`);
        // An upload may have completed while SSE was reconnecting.
        const completedAt = Date.now();
        // SSE normally wins. Only refill if that event was missed.
        window.setTimeout(() => {
          void client.invalidateQueries({
            queryKey: ['files', 'list', path],
            predicate: query => query.state.dataUpdatedAt < completedAt && query.state.fetchStatus === 'idle',
          });
        }, 500);
      }
    }
  };

  const uploadPanel = progress ? (
    <div className="rounded-lg border bg-card p-3 text-xs" role="status">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate">上传 {progress.index}/{progress.count} · {progress.path ? progress.path + '/' : ''}{progress.name}</span>
        <span>{progress.percent === 100 ? '正在保存' : progress.percent + '%'}</span>
        <Button size="sm" onClick={() => active.current?.abort()}>取消上传</Button>
      </div>
      <progress aria-label="上传进度" className="mt-2 block h-1 w-full accent-[var(--accent)]" value={progress.percent} max={100} />
    </div>
  ) : failed && failed.path === path && writable ? (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card p-3 text-xs">
      <span className="mr-auto">{failed.files.length} 个文件未上传</span>
      <Button size="sm" onClick={() => void uploadFiles(failed.files)}>重试未完成项</Button>
      <Button size="sm" variant="ghost" onClick={() => setFailed(null)}>关闭</Button>
    </div>
  ) : null;
  return { uploading: !!progress, uploadFiles, uploadPanel };
}
