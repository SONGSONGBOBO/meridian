import { Trash2 } from 'lucide-react';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.tsx';

export function FileIndexClearDialog({
  open,
  onOpenChange,
  busy,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>清除文件索引？</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            将清除当前工作区的内存索引与持久快照（如有）。不会删除源文件、媒体来源或资料库索引，也不会改动原视频档案。
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button variant="destructive" loading={busy} onClick={onConfirm}>
            {!busy ? <Trash2 size={14} aria-hidden="true" /> : null}
            确认清除
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
