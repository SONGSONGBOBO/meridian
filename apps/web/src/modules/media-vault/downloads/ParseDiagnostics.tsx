import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import { formatDateTime } from '../../../lib/utils';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import { explainError } from './parsePolicy';

export function ParseDiagnostics({ id, error }: { id: string; error?: string | null }) {
  const [open, setOpen] = useState(false);
  const details = useQuery({
    queryKey: ['parse', 'attempts', id],
    queryFn: () => api.parse.attempts(id),
    enabled: open,
    staleTime: 0,
    refetchInterval: open ? 3000 : false,
  });
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1 rounded-sm text-xs text-accent hover:underline focus-visible:outline-2">
        <Activity size={13} aria-hidden="true" />查看诊断
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>解析诊断</DialogTitle>
            <DialogDescription>按时间倒序显示。每次重新入队都有独立的队列编号。</DialogDescription>
          </DialogHeader>
          <DialogBody>
            {details.isPending ? <p role="status">正在读取诊断记录…</p> :
              details.isError ? <p role="alert">{errorMessage(details.error)}</p> : (
                <ol className="divide-y divide-border">
                  {details.data.length === 0 && (
                    <li className="break-all py-2 text-xs text-muted-foreground">{error || '暂无引擎调用记录'}</li>
                  )}
                  {details.data.map(row => (
                    <li key={row.id} className="space-y-1.5 py-3 first:pt-0 last:pb-0">
                      <div className="flex flex-wrap items-baseline justify-between gap-1 text-sm">
                        <strong className="font-medium">{row.engine === 'legacy' ? '升级前记录' : row.engine} {row.version}</strong>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          队列 #{row.queueSeq}{row.attempt > 0 && <> · 第 {row.attempt} 次</>}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                        <span>{formatDateTime(row.startedAt)}</span>
                        {row.finishedAt !== null && <span>{Math.max(0, (row.finishedAt - row.startedAt) / 1000).toFixed(2)} 秒</span>}
                        <span className={row.status === 'error' ? 'text-danger' : ''}>
                          {row.status === 'ready' ? '成功' : row.status === 'parsing' ? '执行中' :
                           row.status === 'canceled' ? '已取消' : explainError(row.errorKind, row.error)[0]}
                        </span>
                      </div>
                      {row.error && <pre className="whitespace-pre-wrap break-all rounded-md bg-muted p-2.5 font-mono text-[11px] leading-relaxed">{row.error}</pre>}
                    </li>
                  ))}
                </ol>
              )}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
