import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../../lib/api';
import { useOutletContext } from 'react-router-dom';
import { FolderOpen } from 'lucide-react';
import { toast } from 'sonner';
import type { SystemInfo } from '../../../lib/types';
import { normalizeDownloadDir, validateDownloadDir } from '../../../lib/files';
import { isDesktop } from '../../../lib/runtime';
import { usePreferences } from '../../../lib/store';
import { cn } from '../../../lib/utils';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Label } from '../../../components/ui/label';
import { Select, type SelectOption } from '../../../components/ui/select';
import { DirectoryPicker } from '../files/DirectoryPicker';

const CONCURRENT_OPTIONS: SelectOption[] = Array.from({ length: 8 }, (_, index) => {
  const value = index + 1;
  return { value: String(value), label: `${value} 个任务并行` };
});
const THREAD_OPTIONS: SelectOption[] = Array.from({ length: 16 }, (_, index) => {
  const value = index + 1;
  return { value: String(value), label: `${value} 条线程` };
});

interface DownloadDefaultsFormProps {
  idPrefix?: string;
  /** When provided the parent owns the directory picker (e.g. closes a popover first). */
  onRequestDirectoryPicker?: () => void;
  className?: string;
}

interface PickedDownloadDir {
  mode: 'relative' | 'root';
  relative?: string | null;
  root?: string | null;
  changedRoot: boolean;
}

/** Device preferences are independent of explicitly saved server defaults. */
export function DownloadDefaultsForm({
  idPrefix = 'download-defaults',
  onRequestDirectoryPicker,
  className,
}: DownloadDefaultsFormProps) {
  const system = useOutletContext<SystemInfo | undefined>();
  const downloadDir = usePreferences((state) => state.downloadDir);
  const maxConcurrent = usePreferences((state) => state.maxConcurrent);
  const fragmentThreads = usePreferences((state) => state.fragmentThreads);
  const setDownloadDir = usePreferences((state) => state.setDownloadDir);
  const setMaxConcurrent = usePreferences((state) => state.setMaxConcurrent);
  const setFragmentThreads = usePreferences((state) => state.setFragmentThreads);
  const [saving, setSaving] = useState(false);
  const queryClient = useQueryClient();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const desktop = isDesktop();

  const normalized = normalizeDownloadDir(downloadDir);
  const dirError = validateDownloadDir(downloadDir);
  const rootName = system?.shareRootName || '共享根目录';

  const saveDefaults = async () => {
    if (!system?.localAccess || dirError || saving) return;
    setSaving(true);
    try {
      await api.settings.update({
        maxConcurrentDownloads: maxConcurrent,
        defaultDownloadDir: normalized,
        expectedDefaults: [system.maxConcurrentDownloads, system.defaultDownloadDir],
      });
      toast.success('服务端下载默认值已更新');
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      void queryClient.invalidateQueries({ queryKey: ['system'] });
      setSaving(false);
    }
  };

  const openPicker = async () => {
    if (desktop) {
      if (picking) return;
      setPicking(true);
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const picked = await invoke<PickedDownloadDir>('pick_download_directory');
        if (picked.changedRoot) {
          setDownloadDir('');
          toast.success('已切换共享目录并设为保存目录', {
            description: picked.root ?? undefined,
          });
          window.location.reload();
          return;
        }
        setDownloadDir(picked.relative ?? '');
      } catch (error) {
        const message =
          typeof error === 'string'
            ? error
            : error instanceof Error
              ? error.message
              : '选择目录失败';
        if (message !== 'cancelled') {
          toast.error('选择目录失败', { description: message });
        }
      } finally {
        setPicking(false);
      }
      return;
    }
    if (onRequestDirectoryPicker) onRequestDirectoryPicker();
    else setPickerOpen(true);
  };

  return (
    <>
      <div className={cn('space-y-4', className)}>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${idPrefix}-dir`}>保存目录</Label>
            <span className="text-[11px] text-muted-foreground">
              {desktop ? '可选择本机任意目录' : '位于共享空间内'}
            </span>
          </div>
          <div className="flex gap-2">
            <div className="relative min-w-0 flex-1">
              <FolderOpen
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle-foreground"
                aria-hidden="true"
              />
              <Input
                id={`${idPrefix}-dir`}
                value={downloadDir}
                onChange={(event) => setDownloadDir(event.target.value)}
                placeholder="例如 Downloads/电影（留空为共享根目录）"
                spellCheck={false}
                autoComplete="off"
                aria-invalid={Boolean(dirError)}
                className="pl-8 font-mono text-xs"
              />
            </div>
            <Button
              variant="secondary"
              onClick={() => void openPicker()}
              loading={picking}
              className="shrink-0"
              title={desktop ? '打开系统文件夹选择器，可选择本机任意目录' : '在共享空间内选择目录'}
            >
              <FolderOpen size={14} aria-hidden="true" />
              选择…
            </Button>
          </div>
          {dirError ? (
            <p className="text-xs text-danger" role="alert">
              {dirError}
            </p>
          ) : (
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              实际保存到{' '}
              <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-foreground">
                {normalized ? `/${normalized}` : `(共享根目录 · ${rootName})`}
              </code>
              {normalized !== downloadDir.trim() ? ' · 已规范化' : ''}
              ，不存在的目录会在下载时自动创建。
              {desktop ? ' 选择共享空间外的目录时，会自动将其设为新的共享目录并保存到该目录。' : ''}
            </p>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-concurrent`}>同时下载数</Label>
            <Select
              id={`${idPrefix}-concurrent`}
              disabled={!system?.localAccess}
              value={String(maxConcurrent)}
              onValueChange={(value) => setMaxConcurrent(Number(value))}
              options={CONCURRENT_OPTIONS}
              ariaLabel="同时下载数"
              className="w-full"
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              当前服务端上限为 {system?.maxConcurrentDownloads}，由主机保存后生效。
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-threads`}>分片并发线程</Label>
            <Select
              id={`${idPrefix}-threads`}
              value={String(fragmentThreads)}
              onValueChange={(value) => setFragmentThreads(Number(value))}
              options={THREAD_OPTIONS}
              ariaLabel="分片并发线程"
              className="w-full"
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              对 HLS / DASH 分段视频生效（1–16）。
            </p>
          </div>
        </div>
        {system?.localAccess && (
          <Button size="sm" variant="outline" onClick={() => void saveDefaults()}
            loading={saving} disabled={!!dirError || (normalized === system.defaultDownloadDir && maxConcurrent === system.maxConcurrentDownloads)}>
            保存目录和并发数为服务端默认值
          </Button>
        )}
      </div>

      {!onRequestDirectoryPicker ? (
        <DirectoryPicker
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          initialPath={normalized}
          onSelect={(path) => setDownloadDir(path)}
        />
      ) : null}
    </>
  );
}
