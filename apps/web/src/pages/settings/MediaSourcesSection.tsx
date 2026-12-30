import { FolderCog } from 'lucide-react';
import type { SystemInfo } from '../../lib/types';
import { Card } from '../../components/ui/card';
import { MediaSourceManager } from '../../modules/media-sources/MediaSourceManager';

export function MediaSourcesSection({ system }: { system: SystemInfo }) {
  return (
    <section id="media-sources" className="scroll-mt-4">
      <Card className="overflow-hidden">
        <div className="flex items-start gap-3 border-b border-border px-4 py-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
            <FolderCog size={15} aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-foreground">媒体来源</h2>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              选择共享文件夹并控制收录范围、更新和扫描。仅本机可修改。
            </p>
          </div>
        </div>
        <div className="p-3 sm:p-4">
          <MediaSourceManager system={system} />
        </div>
      </Card>
    </section>
  );
}
