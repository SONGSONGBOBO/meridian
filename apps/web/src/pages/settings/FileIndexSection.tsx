import { Search } from 'lucide-react';
import type { SystemInfo } from '../../lib/types';
import { Card } from '../../components/ui/card';
import { FileIndexManager } from '../../modules/file-index/FileIndexManager';

export function FileIndexSection({ system }: { system: SystemInfo }) {
  return (
    <section id="file-index" className="scroll-mt-4">
      <Card className="overflow-hidden">
        <div className="flex items-start gap-3 border-b border-border px-4 py-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
            <Search size={15} aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-foreground">搜索与索引</h2>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              本机专用。手动建立文件名索引，不写入媒体来源或资料库。
            </p>
          </div>
        </div>
        <div className="p-3 sm:p-4">
          <FileIndexManager system={system} />
        </div>
      </Card>
    </section>
  );
}
