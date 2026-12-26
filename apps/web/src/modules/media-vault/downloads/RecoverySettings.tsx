import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, errorMessage } from '../../../lib/api';
import type { DownloadPolicy } from '../../../lib/types';
import { formatBytes } from '../../../lib/utils';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';

const toggles = [
  ['resumeEnabled', '启用断点续传'],
  ['restoreOnLaunch', '启动后自动恢复'],
  ['keepOnExit', '退出时保留进度'],
  ['refreshExpired', '地址失效时自动重新解析'],
  ['verifyIntegrity', '下载完成后校验完整性'],
  ['restartInvalid', '断点失效时自动从头下载'],
] as const;
const numbers = [
  ['maxRetries', '任务重试次数', 0, 20],
  ['fragmentRetries', '分片重试次数', 0, 50],
  ['socketTimeoutSecs', '请求超时（秒）', 10, 120],
  ['orphanDays', '无任务缓存保留天数', 0, 3650],
] as const;

export function RecoverySettings() {
  const client = useQueryClient();
  const policy = useQuery({ queryKey: ['download-policy'], queryFn: api.downloads.policy });
  const storage = useQuery({ queryKey: ['download-storage'], queryFn: api.downloads.storage, refetchInterval: 15000 });
  const [draft, setDraft] = useState<DownloadPolicy>();
  const [busy, setBusy] = useState(false);
  const value = draft ?? policy.data;
  if (!value) return <p className="text-xs text-muted-foreground">{policy.error ? errorMessage(policy.error) : '读取恢复设置…'}</p>;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || busy) return;
    if ((!draft.keepOnExit || draft.restartInvalid) &&
      !window.confirm('当前设置可能丢弃未完成的下载进度，确认保存吗？')) return;
    setBusy(true);
    try {
      client.setQueryData(['download-policy'], await api.downloads.savePolicy(draft));
      setDraft(undefined);
      toast.success('下载恢复设置已保存');
    } catch (err) { toast.error(errorMessage(err)); }
    finally { setBusy(false); }
  };
  const clean = async () => {
    if (busy || !window.confirm('仅清理不再关联任何下载任务的缓存，确认清理吗？')) return;
    setBusy(true);
    try {
      const stats = await api.downloads.clean();
      client.setQueryData(['download-storage'], stats);
      toast.success('已释放 ' + formatBytes(stats.removedBytes));
    } catch (err) { toast.error(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return <form className="space-y-4 text-xs" onSubmit={save}>
    <header className="space-y-1">
      <h3 className="text-sm font-semibold">下载与恢复</h3>
      <p className="leading-relaxed text-muted-foreground">启动时会跳过手动暂停的任务。续传需要来源支持，备用引擎会从头下载。</p>
    </header>
    <fieldset disabled={busy} className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        {toggles.map(([key, label]) => <label key={key} className="flex items-center gap-2">
          <input type="checkbox" className="size-3.5 accent-primary" checked={value[key]}
            onChange={e => setDraft({ ...value, [key]: e.target.checked })} />{label}
        </label>)}
      </div>
      <div className="grid grid-cols-2 gap-3 border-t border-border pt-3">
        {numbers.map(([key,label,min,max]) => <label className="space-y-1" key={key}>
          <span>{label}</span>
          <Input type="number" min={min} max={max} step={1} required value={Number.isNaN(value[key]) ? '' : value[key]}
            onChange={e => setDraft({ ...value, [key]: e.target.valueAsNumber })} />
        </label>)}
      </div>
      <p className="text-muted-foreground">重试次数填 0 可关闭重试。保留天数填 0 表示永久保留。</p>
      {value.maxRetries > 0 && <div className="space-y-1.5">
        <div>每次重试前等待的秒数</div>
        <div className="grid grid-cols-5 gap-1.5">
          {value.retryDelays.map((delay, i) => <Input key={i} type="number" required min={1} max={3600} step={1}
            className="px-1.5 text-center" aria-label={`第 ${i+1} 次重试等待秒数`}
            value={Number.isNaN(delay) ? '' : delay} onChange={e => {
              const retryDelays = [...value.retryDelays];
              retryDelays[i] = e.target.valueAsNumber;
              setDraft({ ...value, retryDelays });
            }} />)}
        </div>
        <p className="text-muted-foreground">第 5 次及以后使用最后一项。</p>
      </div>}
      <Button type="submit" size="sm" loading={busy} disabled={!draft}>保存恢复设置</Button>
    </fieldset>
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
      <div className="space-y-1">
        <div>下载缓存</div>
        <p className="text-muted-foreground">{storage.data ?
          `任务占用 ${formatBytes(storage.data.activeBytes)} · 可清理 ${formatBytes(storage.data.orphanBytes)}`
          : storage.error ? errorMessage(storage.error) : '统计中…'}</p>
      </div>
      <Button type="button" variant="secondary" size="sm" disabled={busy || !storage.data?.orphanCount} onClick={clean}>清理无任务缓存</Button>
    </div>
  </form>;
}
