import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, ApiError, errorMessage } from '../../../lib/api';
import { discardUpload, uploadLarge, type Phase } from './resumable';
import { formatBytes } from '../../../lib/utils';
import { Button } from '../../../components/ui/button';

interface Batch {
  path: string;
  name: string;
  index: number;
  count: number;
  percent: number;
  phase: Phase;
  large: boolean;
}

export function useUploads(path: string, writable: boolean, singleLimit = 256 * 1024 * 1024, resumableLimit = 0) {
  const limit = Math.max(singleLimit, resumableLimit);
  const sessions = useRef(new WeakMap<File, string>());
  const discard = (files: File[]) => {
    for (const file of files) {
      const id = sessions.current.get(file);
      if (!id) continue;
      sessions.current.delete(file);
      void discardUpload(id).catch(e => {
        if (!(e instanceof ApiError && e.status === 404)) toast.error('未能清理分块，过期后将自动清理');
      });
    }
  };
  const client = useQueryClient();
  const active = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<Batch | null>(null);
  const [failed, setFailed] = useState<{ path: string; files: File[]; paused: Batch | null } | null>(null);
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
    let current: Batch | null = null;
    let done = 0;
    try {
      for (const [i, file] of accepted.entries()) {
        if (controller.signal.aborted) break;
        const large = resumableLimit >= file.size && file.size > Math.min(8 * 1024 * 1024, singleLimit);
        const report = (percent: number, phase: Phase = '上传中', id?: string) => {
          if (id) sessions.current.set(file, id);
          current = { path, name: file.name, index: i + 1, count: accepted.length, percent, phase, large };
          setProgress(current);
        };
        report(0);
        try {
          if (large) await uploadLarge(path, file, controller.signal, report);
          else await api.files.upload(path, file, controller.signal, report);
          sessions.current.delete(file);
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
      if (controller.signal.reason === 'cancel') discard(retry);
      else if (retry.length) setFailed({ path, files: retry, paused: controller.signal.reason === 'pause' ? current : null });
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
        <span>{progress.phase === '正在保存' ? progress.phase : progress.phase + ' ' + progress.percent + '%'}</span>
      </div>
      <progress aria-label="上传进度" className="my-2 block h-1 w-full accent-[var(--accent)]" value={progress.percent} max={100} />
      <div className="flex flex-wrap items-center justify-end gap-2">
        {progress.large && <span className="mr-auto min-w-0 flex-1 text-muted-foreground">
          请保持页面打开。中断后 24 小时内回到此目录，重选原文件可续传。
        </span>}
        {progress.phase !== '正在保存' && <>
          {progress.large && <Button size="sm" className="min-h-11" onClick={() => active.current?.abort('pause')}>暂停</Button>}
          <Button size="sm" className="min-h-11" variant="ghost" onClick={() => active.current?.abort('cancel')}>取消上传</Button>
        </>}
      </div>
    </div>
  ) : failed && failed.path === path && writable ? (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card p-3 text-xs">
      <div role="status" className="min-w-0 flex-1">
        {failed.paused ? <>
          <span className="block truncate font-medium" title={failed.paused.name}>{failed.paused.name}</span>
          <span className="text-muted-foreground">
            {failed.paused.phase === '读取校验'
              ? failed.paused.percent === 100 ? '已暂停 · 校验完成' : '已暂停，继续时重新校验'
              : '已暂停 · 已确认 ' + failed.paused.percent + '%'}
          </span>
        </> : failed.files.length + ' 个文件未上传'}
      </div>
      <Button size="sm" className="min-h-11" onClick={() => void uploadFiles(failed.files)}>{failed.paused ? '继续上传' : '重试未完成项'}</Button>
      <Button size="sm" className="min-h-11" variant="ghost" onClick={() => { discard(failed.files); setFailed(null); }}>
        {failed.paused || failed.files.some(file => sessions.current.has(file)) ? '取消上传' : '关闭'}
      </Button>
    </div>
  ) : null;
  return { uploading: !!progress, uploadFiles, uploadPanel };
}
