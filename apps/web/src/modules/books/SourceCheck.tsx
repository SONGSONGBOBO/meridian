import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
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
import { useSourceExamples } from './sourceExamples';
import { BookPanel } from './BookPanel';
import { canIsolate } from './SiteAccess';
import { adultSite } from './sourcePolicy';
import { publicAddress } from './originPolicy';

type Line = { name: string; detail: string; ms: number; error?: boolean };

export function SourceCheck({ site, close }: { site: Site; close: () => void }) {
  const examples = useSourceExamples();
  const [entered, setKey] = useState<string>();
  const key = entered ?? examples.find((s) => s.address === site.address)?.sample ?? '';
  const [checkFeed, setCheckFeed] = useState(site.capabilities.channels > 0);
  const [log, setLog] = useState<Line[]>([]);
  const [busy, setBusy] = useState(false);
  const [sample, setSample] = useState<{ ticket: string; url: string; title: string }>();
  const [opened, setOpened] = useState(false);
  const [windowResult, setWindowResult] = useState<Line>();
  const started = useRef(0);
  const resetWindow = () => {
    setSample(undefined);
    setWindowResult(undefined);
  };
  function recordWindow(detail: string, error: boolean) {
    setWindowResult({
      name: '桌面阅读窗口',
      detail,
      error,
      ms: Math.round(performance.now() - started.current),
    });
  }
  const menu = useQuery({
    queryKey: ['book-menu', site.id, site.revision],
    queryFn: ({ signal }) => sourceApi.menu(site.id, signal),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const labels: Record<string, string> = {
    explore: '发现',
    search: '搜索',
    detail: '详情与目录',
    chapter: '正文',
    catalog: '目录翻页',
  };
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const inspect = async () => {
    if ((!key.trim() && !checkFeed) || busy) return;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    resetWindow();
    setLog([]);
    let stage = /^https?:\/\//i.test(key.trim()) ? '识别链接' : '搜索书籍';
    let start = performance.now();
    function report(detail: string, error = false) {
      const entry = { name: stage, detail, error, ms: Math.round(performance.now() - start) };
      setLog((log) => [...log, entry]);
      start = performance.now();
    }
    try {
      let hits;
      if (checkFeed) {
        stage = '推荐栏目';
        const menu = await sourceApi.menu(site.id, abort.signal);
        const channel = menu.channels.find((c) => !c.external);
        if (!channel) {
          report('请手动打开原站栏目');
          return;
        }
        const data = await sourceApi.explore(site, channel.id, 1, true, abort.signal);
        hits = data.sections.flatMap((s) => s.books);
        if (data.warning) throw new Error(data.warning);
        report(data.sections.length + ' 个栏目，共 ' + hits.length + ' 本');
        stage = '抽查作品';
      } else hits = await sourceApi.search(site.id, key.trim(), 1, abort.signal);
      if (!hits.length) throw new Error('未找到结果，请更换书名或核对规则');
      report(hits.length + ' 个结果，选取《' + hits[0].title + '》');
      stage = '详情和目录';
      const preview = await sourceApi.preview(site.id, hits[0], abort.signal);
      report(
        preview.chapters
          ? (preview.siteCatalog?.total ?? preview.chapters) +
              ' 章，首章为「' +
              (preview.siteLinks?.[0]?.title ?? preview.sample[0] ?? '未命名') +
              '」'
          : preview.files.length
            ? preview.files.length + ' 个文件链接'
            : '可在原站打开',
      );
      if (!site.capabilities.reader && site.kind === 0) {
        if (site.capabilities.embeddedReader && canIsolate(site) && preview.siteCatalog) {
          const link = preview.siteLinks.find((c) => c.locked === false && publicAddress(site, c.url)?.chapter);
          if (link) setSample({ url: link.url, title: link.title, ticket: preview.siteCatalog.ticket });
        }
        stage = '阅读方式';
        report(
          site.capabilities.publicArticle && preview.siteCatalog
            ? '目录已识别。阅读窗口和离线保存权限需要分别确认。'
            : '原站阅读，网站自行核对访问权限',
        );
        return;
      }
      if (preview.firstLocked) {
        stage = '首章权限';
        report('请在原站确认权限，已跳过试读');
        return;
      }
      if (preview.chapters) {
        stage = '首章正文';
        const text = await sourceApi.sample(preview.token, abort.signal);
        report(text.length + ' 个字符，开头为「' + text.slice(0, 52) + '…」');
      }
    } catch (e) {
      if (!abort.signal.aborted) report(errorMessage(e), true);
    } finally {
      setBusy(false);
      if (!abort.signal.aborted) void menu.refetch();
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
          {site.capabilities.channels > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={checkFeed}
                disabled={busy}
                onChange={(e) => {
                  resetWindow();
                  setCheckFeed(e.target.checked);
                }}
              />
              从推荐栏目开始检测
            </label>
          )}
          {!checkFeed && (
            <Input
              aria-label="测试关键词"
              placeholder={site.searchable ? '输入书名或详情页链接' : '输入详情页链接'}
              disabled={busy}
              value={key}
              onChange={(e) => {
                resetWindow();
                setKey(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void inspect();
              }}
            />
          )}
          {!busy && !!menu.data?.health.length && (
            <details className="rounded-md border px-3 py-2 text-sm">
              <summary className="cursor-pointer">各功能最近访问状态</summary>
              {menu.data.health.map((v) => (
                <div key={v.action} className="mt-2 flex flex-wrap gap-2 text-xs">
                  <strong>{labels[v.action] || v.action}</strong>
                  <span className={v.issue ? 'text-danger' : 'text-success'}>{v.issue || '正常'}</span>
                  <span className="ml-auto text-muted-foreground">
                    {new Date(v.checkedAt).toLocaleString('zh-CN')} · {v.elapsedMs} ms
                  </span>
                </div>
              ))}
            </details>
          )}
          <ol className="space-y-3" aria-live="polite">
            {(windowResult ? [...log, windowResult] : log).map((line) => (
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
          {sample && !busy && (
            <div className="space-y-2 border-t border-border pt-3">
              <p className="text-sm break-words">
                检查「{sample.title}」在当前账号空间能否显示。不会保存正文或改变阅读进度。
              </p>
              <Button
                size="sm"
                onClick={() => {
                  started.current = performance.now();
                  setWindowResult(undefined);
                  setOpened(true);
                }}
              >
                {adultSite(site) ? '我已年满 18 岁，检查阅读窗口' : '检查阅读窗口'}
              </Button>
            </div>
          )}
        </DialogBody>
        {opened && sample && (
          <BookPanel
            site={site}
            url={sample.url}
            title={site.name + ' · 阅读检测'}
            ticket={sample.ticket}
            page={1}
            returnLabel="返回检测"
            close={() => setOpened(false)}
            changed={(url) => {
              if (url === sample.url) recordWindow('已确认所选章节的正文区域就绪。', false);
              else recordWindow('已切换到其他页面，未确认原先的章节。', true);
            }}
            onIssue={(message) => recordWindow(message, true)}
          />
        )}
        <DialogFooter>
          <Button onClick={close}>{busy ? '停止' : '关闭'}</Button>
          <Button variant="primary" loading={busy} disabled={!key.trim() && !checkFeed} onClick={inspect}>
            开始检测
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
