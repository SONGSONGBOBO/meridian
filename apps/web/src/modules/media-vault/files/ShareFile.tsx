import { lazy, Suspense, useState } from 'react';
import { toast } from 'sonner';
import type { FileEntry, SystemInfo } from '../../../lib/types';
import { isDesktop } from '../../../lib/runtime';
import { parentRel } from '../../../lib/files';
import { copyText } from '../../../lib/utils';

const ShareDialog = lazy(() => import('./ShareDialog'));

export function useFileShare(system: SystemInfo) {
  const [entry, setEntry] = useState<FileEntry | null>(null);
  const share = (file: FileEntry) => {
    if (isDesktop()) {
      setEntry(file);
      return;
    }
    // A browser can only share a location. The recipient authenticates
    // independently, including when this browser has a group session.
    const origin = system.localAccess ? system.server?.lanUrls[0] : location.origin;
    if (!origin || origin === 'null' || file.path.startsWith('/') || /^[A-Za-z]:/.test(file.path)) {
      void copyText(file.path).then(ok => ok ? toast.success('仅本机可用，已复制文件路径') : toast.error('无法复制路径'));
      return;
    }
    const query = new URLSearchParams({ path: parentRel(file.path), preview: file.path });
    void copyText(origin + '/?' + query).then(ok => ok
      ? toast.success('已复制访问链接，接收方需自行配对')
      : toast.error('复制失败，请检查剪贴板权限'));
  };
  return { share, dialog: entry && (
    <Suspense fallback={null}>
      <ShareDialog entry={entry} workspace={system.workspaceId} close={() => setEntry(null)} />
    </Suspense>
  ) };
}
