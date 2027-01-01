import { useEffect, useRef, useState } from 'react';
import { useNavigate, useOutletContext, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookOpen,
  ChevronRight,
  Globe2,
  Library,
  LoaderCircle,
  Search,
  Settings2,
  Square,
  Star,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import {
  Dialog,
  DialogHeader,
  DialogBody,
  DialogFooter,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../components/ui/dialog';
import { ErrorState } from '../../components/ui/error-state';
import type { SystemInfo } from '../../lib/types';
import { errorMessage } from '../../lib/http';
import type { Group } from './api';
import { BookCover } from './BookCover';
import { sourceApi, type Hit, type Site } from './sources';
import SourceManager from './SourceManager';
import { targetsFor } from './sourcePolicy';
import { examples } from './sourceExamples';

type Result = { site: Site; hits: Hit[]; error?: string };
type Choice = { site: Site; hit: Hit };

export default function OnlineBooks({ groups }: { groups: Group[] }) {
  const { localAccess, permissions } = useOutletContext<SystemInfo>();
  const [params, setParams] = useSearchParams();
  const managing = params.get('view') === 'sources';
  const [selected, setSelected] = useState('');
  const [term, setTerm] = useState('');
  const [page, setPage] = useState(1);
  const [results, setResults] = useState<Result[]>([]);
  const [active, setActive] = useState(false);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [started, setStarted] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const sites = useQuery({ queryKey: ['book-sources'], queryFn: sourceApi.list, staleTime: 10000 });
  const all = sites.data ?? [];
  const enabled = all.filter((s) => s.enabled);
  const targets = targetsFor(all, selected, term);
  const total = results.reduce((n, r) => r.hits.length + n, 0);
  function reset() {
    controller.current?.abort();
    setResults([]);
    setStarted(false);
    setActive(false);
    setPage(1);
  }
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (managing) reset();
  }, [managing]);
  useEffect(() => {
    if (selected && sites.data && !sites.data.some((s) => s.id === selected && s.enabled)) setSelected('');
  }, [selected, sites.data]);
  function open(view: string, site?: Site) {
    reset();
    setSelected(site?.id ?? '');
    setParams({ view }, { replace: true });
  }
  async function search(p = 1, query = term, siteId = selected) {
    const q = query.trim();
    const targets = targetsFor(all, siteId, q);
    if (!q || !targets.length) return;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setResults([]);
    setStarted(true);
    setActive(true);
    setPage(p);
    let cursor = 0;
    const run = async () => {
      while (cursor < targets.length && !abort.signal.aborted) {
        const site = targets[cursor++];
        try {
          const hits = await sourceApi.search(site.id, q, p, abort.signal);
          if (!abort.signal.aborted) setResults((prev) => [...prev, { site, hits }]);
        } catch (e) {
          if (!abort.signal.aborted)
            setResults((prev) => [...prev, { site, hits: [], error: errorMessage(e) }]);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, targets.length) }, run));
    if (!abort.signal.aborted) setActive(false);
  }
  if (sites.error)
    return <ErrorState message={errorMessage(sites.error)} onRetry={() => void sites.refetch()} />;
  if (sites.isPending) return <p role="status">正在读取书源…</p>;
  if (managing) return <SourceManager sites={all} manage={localAccess} search={(s) => open('discover', s)} />;
  if (!enabled.length)
    return (
      <div className="shelf-empty">
        <Library className="mb-4 text-accent" size={42} strokeWidth={1.4} />
        <h2 className="text-lg font-semibold">还没有启用的书源</h2>
        <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">
          {localAccess
            ? '在书源管理中导入阅读 3.0 规则，或从中文维基文库示例开始。'
            : '请先在主机上添加并启用书源。'}
        </p>
        {localAccess && (
          <Button variant="primary" className="mt-5" onClick={() => open('sources')}>
            <Settings2 size={16} />
            管理书源
          </Button>
        )}
      </div>
    );
  return (
    <section>
      <form
        className="book-discover"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <select
          className="source-select"
          aria-label="选择搜索书源"
          value={selected}
          onChange={(e) => {
            reset();
            setSelected(e.target.value);
          }}
        >
          <option value="">聚合搜索</option>
          {enabled.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <div className="relative min-w-0">
          <Search size={17} className="absolute top-3 left-3 text-muted-foreground" />
          <Input
            type="search"
            aria-label="搜索在线书籍"
            placeholder="输入书名或粘贴书籍网址"
            maxLength={500}
            value={term}
            className="h-10 pl-9"
            onChange={(e) => {
              reset();
              setTerm(e.target.value);
            }}
          />
        </div>
        {active ? (
          <Button
            key="stop"
            className="h-10"
            onClick={() => {
              controller.current?.abort();
              setActive(false);
            }}
          >
            <Square size={14} />
            停止
          </Button>
        ) : (
          <Button
            key="search"
            type="submit"
            className="h-10"
            variant="primary"
            disabled={!term.trim() || !targets.length}
          >
            搜索
          </Button>
        )}
      </form>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {active && <LoaderCircle size={15} className="animate-spin" />}
        {started
          ? '已返回 ' + results.length + ' / ' + targets.length + ' 个书源，共 ' + total + ' 条结果'
          : selected
            ? '仅检索选中的书源'
            : targets.length
              ? '检索前 ' + targets.length + ' 个可用书源，可单独选择其他书源'
              : '没有匹配的书源，请选择书源或输入完整网址'}
        {!started &&
          examples.map((item) => {
            const match = enabled.find((s) => s.address === item.address && (!selected || s.id === selected));
            return (
              match && (
                <button
                  key={item.address}
                  className="text-accent hover:underline"
                  onClick={() => {
                    setSelected(match.id);
                    setTerm(item.sample);
                    void search(1, item.sample, match.id);
                  }}
                >
                  {item.action}
                </button>
              )
            );
          })}
      </div>
      {!started && (
        <div className="mx-auto mt-16 max-w-lg">
          <h2 className="mb-2 flex items-center gap-2 font-semibold">
            <Globe2 size={17} className="text-accent" />
            已启用书源
          </h2>
          {enabled.slice(0, 10).map((s) => (
            <button
              key={s.id}
              className="flex w-full items-center gap-4 border-b py-4 text-left hover:text-accent"
              onClick={() => setSelected(s.id)}
            >
              <span className="min-w-0 flex-1 truncate">{s.name}</span>
              <span className="text-xs text-muted-foreground">
                {s.searchable ? (s.kind === 3 ? '电子书下载' : '在线阅读') : '仅支持链接'}
              </span>
              <ChevronRight size={15} />
            </button>
          ))}
        </div>
      )}
      {results.map((r) => (
        <div key={r.site.id} className="mt-6">
          <h3 className="flex items-center gap-2 text-sm font-medium">
            {r.site.name}
            <small className="text-muted-foreground">{r.hits.length}</small>
          </h3>
          {r.error ? (
            <p className="py-2 text-xs text-danger">{r.error}</p>
          ) : !r.hits.length ? (
            <p className="py-2 text-xs text-muted-foreground">没有匹配结果</p>
          ) : (
            <ul className="book-hits">
              {r.hits.map((hit) => (
                <li key={hit.url} className="min-w-0">
                  <button className="book-hit" onClick={() => setChoice({ site: r.site, hit })}>
                    <div className="w-14 shrink-0">
                      <BookCover book={{ ...hit, format: 'web' }} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <strong className="line-clamp-2 break-all font-semibold">
                        {hit.title || '查看书籍详情'}
                      </strong>
                      <p className="mt-1 truncate text-xs text-muted-foreground">{hit.author || r.site.name}</p>
                      {hit.latest && (
                        <p className="mt-1 truncate text-xs text-muted-foreground">{hit.latest}</p>
                      )}
                    </div>
                    <ChevronRight className="shrink-0 text-muted-foreground" size={15} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
      {started && !active && !/^https?:/i.test(term) && (
        <div className="my-6 flex items-center justify-center gap-3">
          <Button disabled={page <= 1} onClick={() => search(page - 1)}>
            上一页
          </Button>
          第 {page} 页
          <Button disabled={!total || page >= 1000} onClick={() => search(page + 1)}>
            下一页
          </Button>
        </div>
      )}
      {choice && (
        <BookDetails
          choice={choice}
          groups={groups}
          write={permissions?.write ?? true}
          close={() => setChoice(null)}
        />
      )}
    </section>
  );
}

function BookDetails({
  choice,
  groups,
  write,
  close,
}: {
  choice: Choice;
  groups: Group[];
  write: boolean;
  close: () => void;
}) {
  const { site, hit } = choice;
  const [sample, setSample] = useState(false);
  const [busy, setBusy] = useState(false);
  const [group, setGroup] = useState(0);
  const [file, setFile] = useState(0);
  const [error, setError] = useState('');
  const client = useQueryClient();
  const navigate = useNavigate();
  const detail = useQuery({
    queryKey: ['book-preview', site.id, hit.url],
    retry: false,
    gcTime: 0,
    queryFn: ({ signal }) => sourceApi.preview(site.id, hit, signal),
  });
  const d = detail.data;
  const first = useQuery({
    queryKey: ['book-excerpt', d?.token],
    retry: false,
    enabled: !!d && sample,
    gcTime: 0,
    queryFn: ({ signal }) => sourceApi.sample(d!.token, signal),
  });
  const data = d?.book ?? hit;
  async function add(read: boolean) {
    if (!d || busy) return;
    setBusy(true);
    setError('');
    try {
      const saved = d.existing
        ? { id: d.existing, duplicate: true }
        : await sourceApi.collect(d.token, group || null, site.kind === 3 ? file : undefined);
      void client.invalidateQueries({ queryKey: ['books'] });
      void client.invalidateQueries({ queryKey: ['book-sources'] });
      if (read) navigate('/books/' + saved.id);
      else toast.success(saved.duplicate ? '书籍已在书架' : '已加入书架');
      close();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
    >
      <DialogContent size="lg" showClose={!busy}>
        <DialogHeader>
          <DialogTitle>在线书籍</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <div className="flex items-center gap-5">
            <div className="w-20 shrink-0">
              <BookCover book={{ ...data, format: 'web' }} />
            </div>
            <div className="min-w-0 space-y-2">
              <h2 className="break-all text-lg font-semibold">{data.title || '书籍详情'}</h2>
              <DialogDescription>
                {[data.author, site.name, d?.chapters ? d.chapters + ' 章' : ''].filter(Boolean).join('　')}
              </DialogDescription>
              <a
                className="text-xs text-accent hover:underline"
                rel="noreferrer"
                target="_blank"
                href={data.url}
              >
                在原站查看
              </a>
            </div>
          </div>
          {detail.isPending && <p role="status">正在解析详情和目录…</p>}
          {detail.error && (
            <ErrorState compact message={errorMessage(detail.error)} onRetry={() => void detail.refetch()} />
          )}
          {d && (
            <>
              {data.intro && (
                <p className="line-clamp-4 break-words text-sm leading-6 text-muted-foreground">{data.intro}</p>
              )}
              {d.chapters > 0 && (
                <>
                  <div className="flex items-center gap-3 border-b pb-2">
                    <Button size="sm" variant={!sample ? 'soft' : 'ghost'} onClick={() => setSample(false)}>
                      目录预览
                    </Button>
                    <Button size="sm" variant={sample ? 'soft' : 'ghost'} onClick={() => setSample(true)}>
                      试读首章
                    </Button>
                  </div>
                  {sample ? (
                    first.isPending ? (
                      '正在获取正文…'
                    ) : first.error ? (
                      <ErrorState
                        compact
                        message={errorMessage(first.error)}
                        onRetry={() => void first.refetch()}
                      />
                    ) : (
                      <p className="max-h-72 overflow-auto whitespace-pre-wrap text-base leading-loose">
                        {first.data}
                      </p>
                    )
                  ) : (
                    <div className="space-y-2">
                      {d.sample.map((name, i) => (
                        <p key={i} className="truncate">
                          {name}
                        </p>
                      ))}
                      {d.chapters > d.sample.length && (
                        <p className="truncate text-sm text-muted-foreground">最新章节　{data.latest}</p>
                      )}
                    </div>
                  )}
                </>
              )}
              {!!d.files.length && (
                <select
                  className="source-select"
                  value={file}
                  aria-label="选择文件"
                  onChange={(e) => setFile(Number(e.target.value))}
                >
                  {d.files.map((name, i) => (
                    <option key={i} value={i}>
                      {name}
                    </option>
                  ))}
                </select>
              )}
              {!d.existing && write && (
                <div className="space-y-2">
                  <select
                    className="source-select"
                    aria-label="收藏到分组"
                    value={group}
                    onChange={(e) => setGroup(Number(e.target.value))}
                  >
                    <option value={0}>未分组</option>
                    {groups.map((g) => (
                      <option value={g.id} key={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground">
                    加入后此工作区的授权设备可阅读。请仅保存允许分享的内容。
                  </p>
                </div>
              )}
              {!write && !d.existing && (
                <p className="text-sm text-muted-foreground">此设备为只读，可试读首章或前往原站。</p>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
        </DialogBody>
        {d && (write || d.existing) && (
          <DialogFooter>
            {!d.existing && (
              <Button disabled={busy} onClick={() => add(false)}>
                <Star size={16} />
                {site.kind === 3 ? '下载到书架' : '收藏到书架'}
              </Button>
            )}
            <Button variant="primary" loading={busy} onClick={() => add(true)}>
              <BookOpen size={16} />
              {d.existing ? '继续阅读' : site.kind === 3 ? '下载并阅读' : '收藏并阅读'}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
