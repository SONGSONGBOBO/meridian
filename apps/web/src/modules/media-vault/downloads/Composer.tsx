import { useRef, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import type { SystemInfo } from '../../../lib/types';
import { isDesktop } from '../../../lib/runtime';
import { Dialog, DialogTitle, DialogDescription, DialogContent, DialogHeader, DialogBody } from '../../../components/ui/dialog';
import { useQuery } from '@tanstack/react-query';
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

  const system = useOutletContext<SystemInfo>();
  const input = useRef<HTMLTextAreaElement>(null);
  const [choose, setChoose] = useState(false);
  const [source, setSource] = useState('');
  const canChoose = __CLIPBOARD__ && system.permissions?.clipboard !== false;
  const shared = useQuery({
    enabled: canChoose && choose,
    queryKey: ['clipboard', 'composer'],
    queryFn: () => api.clipboard.list({limit: 50}),
    gcTime: 0,
  });
  const candidates = shared.data?.items.filter(item => item.shared && extractShareUrls(item.text).length) ?? [];
  const links = extractShareUrls(value);
  const touch = window.matchMedia('(pointer: coarse)').matches;
  const manual = !isDesktop() && !navigator.clipboard?.readText;
  const paste = async () => {
    if (submitting || pasting) return;
    if (manual) {
      input.current?.focus();
      toast.info(touch ? '长按输入框，选择粘贴' : '请在输入框中粘贴链接');
      return;
    }
    setPasting(true);
    try {
      const urls = extractShareUrls(await readClipboardText());
      if (!urls.length) throw new Error('未找到链接');
      onChange(urls.join('\n'));
      setSource('本机剪贴板');
    } catch {
      input.current?.focus();
      toast.info('未读取到链接，请在输入框中手动粘贴');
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
          ref={input}
          autoCorrect="off"
          autoCapitalize="none"
          id="downloads-composer"
          value={value}
          onChange={(event) => { setSource(""); onChange(event.target.value); }}
          onKeyDown={(event) => {
            if ((!touch || event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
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
          {links.length > 0 && <span className="w-full truncate text-xs text-muted-foreground">
            {source || '输入框'} · {new URL(links[0]).hostname} · 共 {links.length} 条，确认后加入队列
          </span>}
          {!touch && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
            <span>
              <kbd>Enter</kbd> 加入解析队列
            </span>
            <span>
              <kbd>Shift</kbd> + <kbd>Enter</kbd> 换行
            </span>
            <span>提交后自动清空，可继续粘贴</span>
          </div>}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="md"
              loading={pasting}
              disabled={submitting && !pasting}
              onClick={() => void paste()}
              title="将本机链接填入输入框"
            >
              {!pasting ? <Clipboard size={15} aria-hidden="true" /> : null}
              {manual && touch ? '长按粘贴' : '粘贴'}
            </Button>
            {canChoose && <Button disabled={submitting} onClick={() => setChoose(true)}>共享记录</Button>}
            <Button
              variant="primary"
              size="md"
              loading={submitting}
              disabled={pasting}
              onClick={() => void onSubmit()}
            >
              {!submitting ? <Plus size={15} aria-hidden="true" /> : null}
              {touch ? '加入队列' : '加入解析队列'}
            </Button>
          </div>
        </div>
      </div>
      {canChoose && <Dialog open={choose} onOpenChange={setChoose}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>从共享剪贴板选择</DialogTitle>
            <DialogDescription>选择后填入输入框，确认后再提交。</DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-1 text-sm">
            {shared.isPending ? '正在读取…' : shared.isError ? '读取失败，请检查共享权限' :
              !candidates.length ? '最近的共享记录中没有可解析的链接' :
              candidates.map(item => (
                <button type="button" key={item.id} className="block w-full rounded-lg p-3 text-left hover:bg-muted"
                  onClick={() => {
                    setSource('共享 · ' + item.sourceName);
                    onChange(extractShareUrls(item.text).join('\n'));
                    setChoose(false);
                  }}>
                  <span className="text-xs text-muted-foreground">{item.sourceName} · {new Date(item.createdAt).toLocaleString()}</span>
                  <span className="block truncate">{extractShareUrls(item.text)[0]}</span>
                </button>
              ))}
          </DialogBody>
        </DialogContent>
      </Dialog>}
    </Card>
  );
}
