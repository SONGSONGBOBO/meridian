import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Clipboard, ShieldAlert, Trash2 } from 'lucide-react';
import type {
  ClipboardSettingsPatch,
  SystemInfo,
} from '../../lib/types';
import { api, errorMessage } from '../../lib/api';
import { isDesktop } from '../../lib/runtime';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Select } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import { Skeleton } from '../../components/ui/skeleton';

const MAX_ITEM_OPTIONS = [50, 100, 200, 500, 1000];
const RETENTION_OPTIONS = [
  { value: '0', label: '不自动清理' },
  { value: '7', label: '保留 7 天' },
  { value: '30', label: '保留 30 天' },
  { value: '90', label: '保留 90 天' },
  { value: '365', label: '保留 1 年' },
];

export function ClipboardSection({ system }: { system: SystemInfo }) {
  const queryClient = useQueryClient();
  const desktop = isDesktop();
  const [busy, setBusy] = useState<string | null>(null);
  const stateQ = useQuery({
    queryKey: ['clipboard', 'settings'],
    queryFn: () => api.clipboard.state(),
    staleTime: 2000,
  });
  const settings = stateQ.data?.settings;
  const localAccess = stateQ.data?.localAccess ?? system.localAccess;

  const update = async (
    key: string,
    patch: ClipboardSettingsPatch,
    success?: string,
  ) => {
    if (!localAccess || busy) return;
    setBusy(key);
    try {
      const saved = await api.clipboard.updateSettings(patch);
      queryClient.setQueryData(['clipboard', 'settings'], saved);
      void queryClient.invalidateQueries({ queryKey: ['clipboard'] });
      if (success) toast.success(success);
    } catch (error) {
      toast.error('更新剪贴板设置失败', { description: errorMessage(error) });
    } finally {
      setBusy(null);
    }
  };

  const clearAll = async () => {
    if (!localAccess || busy) return;
    if (!window.confirm('确定清空全部剪贴板历史？此操作不可恢复。')) return;
    setBusy('clear');
    try {
      const result = await api.clipboard.clear();
      void queryClient.invalidateQueries({ queryKey: ['clipboard'] });
      toast.success(`已清空 ${result.removed} 条剪贴板记录`);
    } catch (error) {
      toast.error('清空失败', { description: errorMessage(error) });
    } finally {
      setBusy(null);
    }
  };

  const maxOptions = MAX_ITEM_OPTIONS.includes(settings?.maxItems ?? 200)
    ? MAX_ITEM_OPTIONS
    : [...MAX_ITEM_OPTIONS, settings?.maxItems ?? 200].sort((a, b) => a - b);
  const retentionValue = String(settings?.retentionDays ?? 30);
  const retentionOptions = RETENTION_OPTIONS.some((item) => item.value === retentionValue)
    ? RETENTION_OPTIONS
    : [...RETENTION_OPTIONS, { value: retentionValue, label: `保留 ${retentionValue} 天` }];

  return (
    <section id="clipboard" className="scroll-mt-4">
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-start gap-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
              <Clipboard size={15} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground">剪贴板</h2>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                历史保存在主机。只有获得剪贴板权限的设备可以查看共享记录。
              </p>
            </div>
          </div>
        </div>

        {!localAccess ? (
          <div className="mx-4 mt-3 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
            <ShieldAlert size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            <div>当前为远程访问，剪贴板设置只读；请在主机上修改。</div>
          </div>
        ) : null}

        {stateQ.isPending || !settings ? (
          <div className="space-y-3 p-4">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : (
          <div className="divide-y divide-border">
            <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-foreground">自动记录本机剪贴板</div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  {desktop
                    ? '桌面端后台约每秒检查一次系统剪贴板文本并保存到本机历史；自动采集的内容默认不共享。'
                    : '仅在桌面端生效；当前浏览器端无法后台监听系统剪贴板，可手动保存。'}
                </p>
              </div>
              <Switch
                checked={settings.autoCapture}
                disabled={!localAccess || busy !== null}
                onCheckedChange={(checked) =>
                  void update('auto-capture', { autoCapture: checked }, checked ? '已开启自动记录' : '已关闭自动记录')
                }
                aria-label="自动记录本机剪贴板"
              />
            </div>

            <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-foreground">
                  网络共享
                </div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  默认开启。关闭后远程设备无法读取或提交内容，重新开启后已共享的记录会恢复可见。
                </p>
              </div>
              <Switch
                checked={settings.sharingEnabled}
                disabled={!localAccess || busy !== null}
                onCheckedChange={(checked) =>
                  void update(
                    'sharing',
                    { sharingEnabled: checked },
                    checked ? '已开启共享剪贴板' : '已关闭共享剪贴板',
                  )
                }
                aria-label="允许其他授权设备访问共享剪贴板"
              />
            </div>

            <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-foreground">自动共享新采集的文本</div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  默认关闭。开启后，桌面端新复制的内容也会共享，可能包含密码和验证码。关闭网络共享或自动记录会同时关闭此项。
                </p>
              </div>
              <Switch checked={settings.shareCaptures}
                disabled={!localAccess || !!busy || !settings.sharingEnabled || !settings.autoCapture}
                aria-label="自动共享新采集的文本"
                onCheckedChange={checked => {
                  if (checked && !window.confirm('新复制的文本可能包含密码、验证码等敏感内容。确定自动共享给已授权设备吗？')) return;
                  void update('captures', { shareCaptures: checked }, checked ? '已开启自动共享' : '已关闭自动共享');
                }}
              />
            </div>
            <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-foreground">历史最多保存条数</div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  仅计算普通历史，超出后清理最旧的未置顶条目。置顶条目单独保留。
                </p>
              </div>
              <Select
                value={String(settings.maxItems)}
                onValueChange={(value) =>
                  void update('max-items', { maxItems: Number(value) }, '已更新保存条数')
                }
                options={maxOptions.map((value) => ({
                  value: String(value),
                  label: `${value} 条`,
                }))}
                ariaLabel="历史最多保存条数"
                size="sm"
                disabled={!localAccess || busy !== null}
                className="w-full sm:w-36"
              />
            </div>

            <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-foreground">自动清理历史</div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  按首次保存时间清理未置顶条目；置顶条目始终保留。
                </p>
              </div>
              <Select
                value={retentionValue}
                onValueChange={(value) =>
                  void update(
                    'retention',
                    { retentionDays: Number(value) },
                    '已更新自动清理策略',
                  )
                }
                options={retentionOptions}
                ariaLabel="剪贴板历史保留天数"
                size="sm"
                disabled={!localAccess || busy !== null}
                className="w-full sm:w-40"
              />
            </div>

            <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-foreground">清空剪贴板历史</div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  删除本机全部剪贴板历史与共享条目（包括置顶项），不可恢复。
                </p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                loading={busy === 'clear'}
                disabled={!localAccess || busy !== null}
                onClick={() => void clearAll()}
              >
                {busy !== 'clear' ? <Trash2 size={13} aria-hidden="true" /> : null}
                清空全部历史
              </Button>
            </div>
          </div>
        )}
      </Card>
    </section>
  );
}
