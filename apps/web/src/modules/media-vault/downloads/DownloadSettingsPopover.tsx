import { useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import type { SystemInfo } from '../../../lib/types';
import { SlidersHorizontal } from 'lucide-react';
import { normalizeDownloadDir } from '../../../lib/files';
import { usePreferences } from '../../../lib/store';
import { Button } from '../../../components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../../../components/ui/popover';
import { DirectoryPicker } from '../files/DirectoryPicker';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../../../components/ui/tabs';
import { RecoverySettings } from './RecoverySettings';
import { ParseSettingsForm } from './ParseSettingsForm';
import { DownloadDefaultsForm } from './DownloadDefaultsForm';

export function DownloadSettingsPopover() {
  const downloadDir = usePreferences((state) => state.downloadDir);
  const system = useOutletContext<SystemInfo>();
  const { maxConcurrentDownloads: maxConcurrent } = system;
  const setDownloadDir = usePreferences((state) => state.setDownloadDir);
  const [open, setOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const normalized = normalizeDownloadDir(downloadDir);

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="secondary" size="sm" aria-label="下载设置" title="下载设置">
            <SlidersHorizontal size={14} aria-hidden="true" />
            <span>下载设置</span>
            <span className="ml-1 hidden max-w-[11rem] truncate font-mono text-[11px] font-normal text-muted-foreground sm:inline">
              {normalized ? `/${normalized}` : '共享根目录'} · 下载 {maxConcurrent} / 解析 {system.parseConcurrency}
            </span>
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="max-h-[var(--radix-popover-content-available-height)] w-[min(23rem,calc(100vw-1.5rem))] overflow-y-auto p-0">
          <Tabs defaultValue="downloads">
            <TabsList aria-label="任务设置" className="mx-4 mt-3">
              <TabsTrigger value="downloads">下载</TabsTrigger>
              <TabsTrigger value="parse">解析</TabsTrigger>
              {system.localAccess && <TabsTrigger value="recovery">下载与恢复</TabsTrigger>}
            </TabsList>
            <TabsContent value="downloads" className="mt-0">
              <div className="border-b border-border px-4 py-3">
                <div className="text-sm font-semibold text-foreground">下载设置</div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  保存目录和分片设置保存在本设备。主机可另行保存服务端默认值。
                </p>
              </div>
              <div className="max-h-[min(70dvh,30rem)] overflow-y-auto p-4">
                <DownloadDefaultsForm
                  idPrefix="downloads-popover"
                  onRequestDirectoryPicker={() => {
                    setOpen(false);
                    setPickerOpen(true);
                  }}
                />
              </div>
            </TabsContent>
            <TabsContent value="parse" className="mt-0 max-h-[min(68dvh,32rem)] overflow-y-auto p-4">
              <ParseSettingsForm system={system} compact />
            </TabsContent>
            {system.localAccess && <TabsContent value="recovery" className="mt-0 max-h-[min(68dvh,36rem)] overflow-y-auto p-4"><RecoverySettings /></TabsContent>}
          </Tabs>
        </PopoverContent>
      </Popover>
      <DirectoryPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        initialPath={normalized}
        onSelect={(path) => setDownloadDir(path)}
      />
    </>
  );
}
