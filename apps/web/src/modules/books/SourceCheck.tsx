import { useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, LoaderCircle } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import {
  Dialog,
  DialogBody,
  DialogTitle,
  DialogFooter,
  DialogContent,
  DialogDescription,
  DialogHeader,
} from '../../components/ui/dialog';
import { errorMessage } from '../../lib/http';
import { sourceApi, type Site } from './sources';
import { examples } from './sourceExamples';

type Line = { name: string; detail: string; ms: number; error?: boolean };

export function SourceCheck({ site, close }: { site: Site; close: () => void }) {
  const [key, setKey] = useState(examples.find((s) => s.address === site.address)?.sample ?? '');
  const [log, setLog] = useState<Line[]>([]);
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const inspect = async () => {
    if (!key.trim() || busy) return;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setLog([]);
    let stage = /^https?:\/\//i.test(key.trim()) ? '识别链接' : '搜索书籍';
    let start = performance.now();
    function report(detail: string, error = false) {
      const entry = { name: stage, detail, error, ms: Math.round(performance.now() - start) };
      setLog((log) => [...log, entry]);
      start = performance.now();
    }
    try {
      const hits = await sourceApi.search(site.id, key.trim(), 1, abort.signal);
      if (!hits.length) throw new Error('未找到结果，请更换书名或核对规则');
      report(hits.length + ' 个结果，选取《' + hits[0].title + '》');
      stage = '详情和目录';
      const preview = await sourceApi.preview(site.id, hits[0], abort.signal);
      report(
        preview.chapters
          ? preview.chapters + ' 章，首章为「' + preview.sample[0] + '」'
          : preview.files.length + ' 个文件链接',
      );
      if (preview.chapters) {
        stage = '首章正文';
        const text = await sourceApi.sample(preview.token, abort.signal);
        report(text.length + ' 个字符，开头为「' + text.slice(0, 52) + '…」');
      }
    } catch (e) {
      if (!abort.signal.aborted) report(errorMessage(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>检测书源</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <DialogDescription>
            将访问「{site.name}」并检查第一条结果。检测到文件链接时不会下载文件。
          </DialogDescription>
          <Input
            aria-label="测试关键词"
            placeholder={site.searchable ? '输入书名或详情页链接' : '输入详情页链接'}
            disabled={busy}
            value={key}
            onChange={(e) => setKey(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) void inspect();
            }}
          />
          <ol className="space-y-3" aria-live="polite">
            {log.map((line) => (
              <li className="flex items-start gap-3" key={line.name}>
                {line.error ? (
                  <CircleAlert size={16} className="text-danger" />
                ) : (
                  <Check size={16} className="text-success" />
                )}
                <div className="min-w-0 flex-1">
                  <strong className="text-sm">{line.name}</strong>
                  <p className="mt-1 break-all text-xs text-muted-foreground">{line.detail}</p>
                </div>
                <small>{line.ms} ms</small>
              </li>
            ))}
            {busy && (
              <li>
                <LoaderCircle size={16} className="animate-spin" />
              </li>
            )}
          </ol>
        </DialogBody>
        <DialogFooter>
          <Button onClick={close}>{busy ? '停止' : '关闭'}</Button>
          <Button variant="primary" loading={busy} disabled={!key.trim()} onClick={inspect}>
            开始检测
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
