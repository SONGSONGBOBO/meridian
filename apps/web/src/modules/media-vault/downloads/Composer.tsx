import { useState } from 'react';
import { Clipboard, Link2, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../../lib/api';
import { extractShareUrls, readClipboardText } from '../../../lib/utils';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { Textarea } from '../../../components/ui/textarea';

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (rawText?: string) => void | Promise<void>;
  submitting: boolean;
}

export function Composer({ value, onChange, onSubmit, submitting }: ComposerProps) {
  const [pasting, setPasting] = useState(false);

  const pasteAndParse = async () => {
    if (submitting || pasting) return;
    setPasting(true);
    try {
      let clipboardText = '';
      let readError: unknown = null;
      try {
        clipboardText = await readClipboardText();
      } catch (error) {
        readError = error;
      }
      let urls = extractShareUrls(clipboardText);
      let fromShared = false;
      if (__CLIPBOARD__ && urls.length === 0) {
        try {
          const shared = await api.clipboard.list({ limit: 100 });
          const candidate = shared.items.find(
            (item) => extractShareUrls(item.text).length > 0,
          );
          if (candidate) {
            clipboardText = candidate.text;
            urls = extractShareUrls(candidate.text);
            fromShared = true;
          }
        } catch {
          // Shared clipboard is optional; fall through to the local error.
        }
      }
      if (urls.length === 0) {
        if (readError) throw readError;
        toast.error('剪贴板中没有可解析的视频链接', {
          description: clipboardText.trim()
            ? '未找到 http:// 或 https:// 开头的链接，请确认复制的是视频分享链接。'
            : '请先复制视频分享链接后再点击「粘贴并解析」。',
        });
        return;
      }
      if (fromShared) {
        toast.success('已从共享剪贴板读取链接', {
          description: `共 ${urls.length} 条链接，正在加入解析队列。`,
        });
      }
      const normalized = urls.join('\n');
      onChange(normalized);
      await onSubmit(normalized);
    } catch (error) {
      toast.error('读取剪贴板失败', {
        description:
          error instanceof Error
            ? error.message
            : typeof error === 'string'
              ? error
              : '请点击输入框后按 Ctrl+V 手动粘贴。',
      });
    } finally {
      setPasting(false);
    }
  };

  return (
    <Card>
      <div className="flex flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex size-7 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
            <Link2 size={14} aria-hidden="true" />
          </span>
          <h2 className="text-sm font-semibold tracking-tight text-foreground">解析视频链接</h2>
          <Badge variant="neutral">支持多条链接</Badge>
          <span className="text-[11px] text-muted-foreground">
            支持 YouTube、哔哩哔哩、抖音等站点。多条链接按可用名额并行解析。
          </span>
        </div>

        <Textarea
          id="downloads-composer"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (!submitting) void onSubmit();
            }
          }}
          placeholder="粘贴视频链接，支持一次多条（换行或空格分隔）…"
          rows={2}
          spellCheck={false}
          disabled={submitting}
          aria-label="视频链接，每行一条或用空格分隔"
          className="min-h-[64px] text-sm"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
            <span>
              <kbd>Enter</kbd> 加入解析队列
            </span>
            <span>
              <kbd>Shift</kbd> + <kbd>Enter</kbd> 换行
            </span>
            <span>提交后自动清空，可继续粘贴</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="md"
              loading={pasting}
              disabled={submitting && !pasting}
              onClick={() => void pasteAndParse()}
              title="读取剪贴板中的分享链接并立即加入解析队列"
            >
              {!pasting ? <Clipboard size={15} aria-hidden="true" /> : null}
              粘贴并解析
            </Button>
            <Button
              variant="primary"
              size="md"
              loading={submitting}
              disabled={pasting}
              onClick={() => void onSubmit()}
            >
              {!submitting ? <Plus size={15} aria-hidden="true" /> : null}
              加入解析队列
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}
