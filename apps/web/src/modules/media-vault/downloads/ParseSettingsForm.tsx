import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, errorMessage } from '../../../lib/api';
import type { ParseSettings, SystemInfo } from '../../../lib/types';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { cn } from '../../../lib/utils';

const fields = [
  ['parseConcurrency', '同时解析', 1, 8, '条'],
  ['parseSiteConcurrency', '同站点上限', 1, 4, '条'],
  ['parseSocketTimeoutSecs', '网络请求超时', 10, 90, '秒'],
  ['parseTimeoutSecs', '单条总超时', 30, 300, '秒'],
  ['parseRetries', '自动重试', 0, 3, '次'],
  ['parseHistoryLimit', '每条保留诊断', 0, 200, '条'],
] as const;

export function ParseSettingsForm({ system, compact = false }: { system: SystemInfo; compact?: boolean }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = (key: string, value: string) => {
    setDraft(prev => ({ ...prev, [key]: value }));
    setError(null);
  };
  const retries = Number(draft.parseRetries ?? system.parseRetries);
  const limit = Number(draft.parseHistoryLimit ?? system.parseHistoryLimit);
  const reducing = limit > 0 && (!system.parseHistoryLimit || limit < system.parseHistoryLimit);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !system.localAccess) return;
    const patch: Partial<ParseSettings> = {};
    for (const [key] of fields) {
      if (draft[key] !== undefined && Number(draft[key]) !== system[key]) patch[key] = Number(draft[key]);
    }
    const delays: ParseSettings['parseRetryDelaysSecs'] = [...system.parseRetryDelaysSecs];
    for (let i = 0; i < retries; i++) {
      const value = draft['delay' + i];
      if (value !== undefined && Number(value) !== delays[i]) {
        delays[i] = Number(value);
        patch.parseRetryDelaysSecs = delays;
      }
    }
    if (reducing && !window.confirm('每条任务仅保留最近 ' + limit + ' 次引擎记录。超出部分将被删除，确认保存吗？')) return;
    setSaving(true);
    try {
      if (Object.keys(patch).length) {
        const saved = await api.settings.update(patch);
        client.setQueryData<SystemInfo>(['system'], previous => previous && { ...previous, ...saved });
        void client.invalidateQueries({ queryKey: ['parse'] });
      }
      setDraft({});
      toast.success('解析设置已保存');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold">解析队列</h3>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {system.localAccess
            ? '保存后立即调整并发。调低上限时，正在解析的链接会继续完成。'
            : '当前为主机设置，仅主机可修改。'}
        </p>
      </div>
      <fieldset disabled={saving || !system.localAccess} className="min-w-0 space-y-3">
        <div className={cn('grid grid-cols-2 gap-x-3 gap-y-3', !compact && 'lg:grid-cols-3')}>
          {fields.map(([key, label, min, max, unit]) => (
            <label key={key} className="min-w-0 space-y-1 text-xs">
              <span className="block font-medium">{label} <span className="text-muted-foreground">({min}–{max})</span></span>
              <span className="relative block">
                <Input type="number" min={min} max={max} required inputMode="numeric" aria-label={label}
                  className="pr-9 tabular-nums" value={draft[key] ?? system[key]}
                  onChange={e => change(key, e.target.value)} />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground">{unit}</span>
              </span>
            </label>
          ))}
        </div>
        {retries > 0 && (
          <div className="space-y-1.5">
            <p className="text-xs font-medium">每次重试前等待 <span className="text-muted-foreground">(1–60 秒)</span></p>
            <div className="flex flex-wrap gap-3">
              {system.parseRetryDelaysSecs.slice(0, retries).map((value, i) => (
                <label key={i} className="min-w-0 max-w-28 flex-1 text-[11px] text-muted-foreground">
                  第 {i + 1} 次
                  <Input type="number" min={1} max={60} required inputMode="numeric"
                    className="mt-1 tabular-nums text-foreground" value={draft['delay' + i] ?? value}
                    onChange={e => change('delay' + i, e.target.value)} />
                </label>
              ))}
            </div>
          </div>
        )}
      </fieldset>
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        同一主域名下的子域共享名额。网络超时用于 yt-dlp，总超时从首次启动算起，包含备用引擎与重试等待。
        自动重试设为 0 可关闭。诊断设为 0 保留该任务的全部记录。
      </p>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      {system.localAccess && (
        <div className="flex items-center justify-end gap-2">
          <Button size="sm" variant="ghost" type="button" disabled={saving || !Object.keys(draft).length}
            onClick={() => { setDraft({}); setError(null); }}>撤销更改</Button>
          <Button size="sm" type="submit" disabled={!Object.keys(draft).length} loading={saving}>保存解析设置</Button>
        </div>
      )}
    </form>
  );
}
