import { SlidersHorizontal } from 'lucide-react';
import { Card } from '../../components/ui/card';
import { DownloadDefaultsForm } from '../../modules/media-vault/downloads/DownloadDefaultsForm';

export function DownloadDefaultsSection() {
  return (
    <section id="download-defaults" className="scroll-mt-4">
      <Card className="overflow-hidden">
        <div className="flex items-start gap-3 border-b border-border px-4 py-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
            <SlidersHorizontal size={15} aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-foreground">下载默认值</h2>
            <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
              与下载页共用同一份表单与同步逻辑；保存目录支持共享根目录本身和任意深度的相对路径，不存在的目录会在下载时自动创建。
            </p>
          </div>
        </div>
        <div className="p-4">
          <DownloadDefaultsForm idPrefix="settings-download" />
        </div>
      </Card>
    </section>
  );
}
