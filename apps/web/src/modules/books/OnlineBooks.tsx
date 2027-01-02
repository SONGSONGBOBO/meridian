import { lazy, Suspense, useRef, useState } from 'react';
import { useLocation, useNavigate, useOutletContext, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, ExternalLink, LockKeyhole, Star } from 'lucide-react';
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
import { books, type Group, type Book } from './api';
import { SaveBookDialog } from './DeviceLibrary';
import { preparedPreview, sourceApi, type Choice, type OriginChapter } from './sources';
import { Jacket } from './BookTiles';
import { Discover } from './Discover';
import { AccountSettings, SiteLink } from './SiteAccess';
import { saveSiteLink, useSavedBook } from './localLibrary';
import { normalize } from './sourcePolicy';
import './discovery.css';
import { publicAddress } from './originPolicy';
import './origin.css';

const SourceManager = lazy(() => import('./SourceManager'));
const BookSearch = lazy(() => import('./BookSearch').then((module) => ({ default: module.BookSearch })));
const DownloadManager = lazy(() =>
  import('./BookDownloads').then((module) => ({ default: module.DownloadManager })),
);
const OriginReader = lazy(() => import('./OriginReader').then((module) => ({ default: module.OriginReader })));

export default function OnlineBooks({ groups, recent }: { groups: Group[]; recent: Book[] }) {
  const { localAccess, permissions } = useOutletContext<SystemInfo>();
  const [params, setParams] = useSearchParams();
  const area = params.get('view');
  const [choice, setChoice] = useState<Choice | null>(null);
  const [copies, setCopies] = useState<Choice[]>([]);
  const choose = (c: Choice, all?: Choice[]) => {
    setChoice(c);
    setCopies(all || [c]);
  };
  const sites = useQuery({ queryKey: ['book-sources'], queryFn: sourceApi.list, staleTime: 10000 });

  if (sites.error)
    return <ErrorState message={errorMessage(sites.error)} onRetry={() => void sites.refetch()} />;
  if (sites.isPending) return <p role="status">正在读取书源…</p>;
  const enabled = sites.data.filter((s) => s.enabled);
  const requested = params.get('site');
  if (area === 'discover' && requested && requested !== 'saved' && !enabled.some(s => s.id === requested))
    return (
      <section className="space-y-3 py-6 text-sm">
        <p role="status">此书源已停用或当前设备无权访问。</p>
        <Button onClick={() => setParams({ view: 'discover' }, { replace: true })}>查看其他书源</Button>
      </section>
    );
  if (area === 'sources')
    return (
      <SourceManager
        sites={sites.data}
        manage={localAccess}
        search={(s) => setParams({ view: 'search', site: s.id })}
      />
    );
  return (
    <>
      {area === 'downloads' ? (
        <DownloadManager sites={enabled} choose={choose} />
      ) : area === 'search' ? (
        <BookSearch sites={enabled} choose={choose} />
      ) : (
        <Discover sites={enabled} choose={choose} local={localAccess} recent={recent} />
      )}
      {choice && (
        <BookDetails
          key={choice.site.id + choice.hit.url}
          choice={choice}
          initialSave={area === 'downloads'}
          copies={copies}
          select={setChoice}
          groups={groups}
          write={permissions?.write ?? true}
          close={() => setChoice(null)}
        />
      )}
    </>
  );
}

function BookDetails({
  initialSave,
  choice,
  copies,
  select,
  groups,
  write,
  close,
}: {
  initialSave: boolean;
  choice: Choice;
  copies: Choice[];
  select: (choice: Choice) => void;
  groups: Group[];
  write: boolean;
  close: () => void;
}) {
  const { site, hit } = choice;
  const commands = useRef<{ read: () => void; download: () => void }>(null);
  const original = !site.capabilities.reader && site.kind !== 3;
  const location = useLocation();
  const { saved, record } = useSavedBook(choice);
  const [lastOpened, setLastOpened] = useState<OriginChapter>();
  const [siteGroup, setSiteGroup] = useState(saved?.group ?? '');
  const [tocPage, setTocPage] = useState(0);
  const [tocSearch, setTocSearch] = useState('');
  const [accounts, setAccounts] = useState(false);
  const [sample, setSample] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState<Book>();
  const [group, setGroup] = useState(0);
  const [file, setFile] = useState(0);
  const [error, setError] = useState('');
  const client = useQueryClient();
  const navigate = useNavigate();
  const prepared = preparedPreview(hit);
  const detail = useQuery({
    initialData: prepared?.data,
    initialDataUpdatedAt: prepared?.at,
    queryKey: ['book-preview', site.id, site.revision, hit.url, hit.startUrl],
    refetchOnWindowFocus: false,
    staleTime: 120000,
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
  const data = d
    ? {
        ...d.book,
        startUrl: d.book.startUrl || hit.startUrl,
        cover: d.book.cover || hit.cover,
        category: d.book.category || hit.category,
        score: d.book.score || hit.score,
        words: d.book.words || hit.words,
      }
    : hit;
  const requested = data.startUrl ? publicAddress(site, data.startUrl) : null;
  const target =
    requested?.chapter &&
    (!requested.url.startsWith('https://chun18.com/') || requested.url.startsWith(data.url + '/'))
      ? requested.url
      : '';
  const initialChapter = target
    ? (d?.siteLinks.find((c) => c.url === target) ?? {
        url: target,
        title: '来自分享链接',
        locked: true,
        page: d?.siteCatalog?.startPage,
      })
    : saved?.chapter && { ...saved.chapter, locked: false };
  const current = lastOpened || initialChapter;
  const remember = (c: OriginChapter) => {
    setLastOpened(c);
    record(c);
  };
  const links = d?.siteLinks.filter((c) => normalize(c.title).includes(normalize(tocSearch))) ?? [];
  const setSaved = (remove: boolean) => {
    if (saveSiteLink(site, { ...data, url: hit.url }, remove ? null : siteGroup, current))
      toast.success(remove ? '已移除本机收藏' : saved ? '已更新分组' : '已收藏到本机');
  };
  async function add(read: boolean | 'download') {
    if (!d || busy) return;
    setBusy(true);
    setError('');
    try {
      const saved = d.existing
        ? { id: d.existing, duplicate: true }
        : await sourceApi.collect(d.token, group || null, site.kind === 3 ? file : undefined);
      void client.invalidateQueries({ queryKey: ['books'] });
      void client.invalidateQueries({ queryKey: ['book-sources'] });
      if (read === 'download') {
        const edition = await books.get(saved.id, new AbortController().signal);
        if (!d.existing)
          client.setQueryData(['book-preview', site.id, site.revision, hit.url, hit.startUrl], {
            ...d,
            existing: edition.id,
          });
        setSaving(edition);
        return;
      }
      if (read) {
        const back = new URLSearchParams(location.search);
        if (back.get('view') === 'search') {
          back.set('return', '1');
          back.delete('term');
        } else if (back.get('view') === 'discover') {
          back.set('offset', String(Math.max(0, Math.round(document.querySelector('main')?.scrollTop || 0))));
        }
        navigate('/books/' + saved.id, { state: { shelf: '?' + back.toString() } });
      } else toast.success(saved.duplicate ? '书籍已在书架' : '已加入书架');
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
          <DialogTitle>{original ? '作品与阅读版本' : '在线书籍'}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {copies.length > 1 && (
            <label className="flex items-center gap-3 text-sm">
              <span className="shrink-0">切换来源</span>
              <select
                value={copies.findIndex((x) => x.site.id === site.id && x.hit.url === hit.url)}
                className="source-select"
                onChange={(e) => select(copies[Number(e.target.value)])}
              >
                {copies.map((c, i) => (
                  <option key={c.site.id + c.hit.url} value={i}>
                      {c.site.name}{c.indexed && ' · 已收录'} ·{' '}
                    {c.site.capabilities.reader ? '内置阅读' : c.site.kind === 3 ? '文件下载' : '原站阅读'}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="flex items-center gap-5">
            <div className="w-20 shrink-0">
              <Jacket site={site} hit={data} />
            </div>
            <div className="min-w-0 space-y-2">
              <h2 className="break-all text-lg font-semibold">{data.title || '书籍详情'}</h2>
              <DialogDescription>
                {[
                  data.author,
                  site.name,
                  d?.siteCatalog
                    ? d.siteCatalog.total + ' 章'
                    : d?.chapters
                      ? (d.siteMore ? '本页 ' : '') + d.chapters + ' 章'
                      : '',
                  data.category,
                  data.words,
                  data.score,
                ]
                  .filter(Boolean)
                  .join('　')}
              </DialogDescription>
              <div className="flex flex-wrap gap-3 text-xs text-accent">
                <SiteLink site={site} url={data.url}>
                  在原站查看
                </SiteLink>
                {site.capabilities.loginUrl && <button onClick={() => setAccounts(true)}>原站账号</button>}
              </div>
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
              {original && (
                <div className="space-y-3">
                  {d.siteCatalog ? (
                    <Suspense fallback={<p role="status">正在打开目录…</p>}>
                      <OriginReader
                        key={d.siteCatalog.ticket}
                        resumeId={choice.resumeId}
                        commands={commands}
                        known={copies}
                        site={site}
                        book={data}
                        catalog={d.siteCatalog}
                        first={d.siteLinks}
                        current={current}
                        remember={remember}
                        refresh={() => void detail.refetch()}
                        initialSave={initialSave}
                      />
                    </Suspense>
                  ) : (
                    <>
                      <p className="source-note">
                        在原站阅读，登录和会员权限由网站确认。仅保存作品链接，不下载正文。
                      </p>
                      {d.siteLinks.length > 0 && (
                        <>
                          <div className="flex items-center justify-between gap-3">
                            <strong className="shrink-0 text-sm">章节目录</strong>
                            <Input
                              type="search"
                              aria-label="查找章节"
                              placeholder="查找章节"
                              value={tocSearch}
                              onChange={(e) => {
                                setTocPage(0);
                                setTocSearch(e.target.value);
                              }}
                              className="max-w-56"
                            />
                          </div>
                          <div className="origin-list" key={tocPage + ':' + tocSearch}>
                            {links.slice(30 * tocPage, 30 * (tocPage + 1)).map((c) => (
                              <SiteLink site={site} key={c.url} url={c.url} onOpen={() => record(c)}>
                                <span>{c.title}</span>
                                {c.locked && (
                                  <small>
                                    <LockKeyhole size={12} />
                                    原站验证
                                  </small>
                                )}
                              </SiteLink>
                            ))}
                            {!links.length && (
                              <p className="py-4 text-xs text-muted-foreground">本页未找到章节</p>
                            )}
                          </div>
                          {links.length > 30 && (
                            <div className="reader-pager">
                              <Button
                                size="sm"
                                disabled={tocPage === 0}
                                onClick={() => setTocPage(tocPage - 1)}
                              >
                                上一页
                              </Button>
                              <span>
                                {tocPage + 1} / {Math.ceil(links.length / 30)}
                              </span>
                              <Button
                                size="sm"
                                disabled={(tocPage + 1) * 30 >= links.length}
                                onClick={() => setTocPage(tocPage + 1)}
                              >
                                下一页
                              </Button>
                            </div>
                          )}
                          {(d.siteMore || d.chapters > d.siteLinks.length) && (
                            <SiteLink site={site} url={d.siteMore || data.url} className="text-sm text-accent">
                              在原站查看后续目录
                            </SiteLink>
                          )}
                        </>
                      )}
                    </>
                  )}
                  <div className="flex items-center gap-2">
                    <Input
                      value={siteGroup}
                      maxLength={36}
                      onChange={(e) => setSiteGroup(e.target.value)}
                      aria-label="本机收藏分组"
                      placeholder="本机收藏分组（可选）"
                    />
                    {saved && siteGroup !== saved.group && (
                      <Button size="sm" onClick={() => setSaved(false)}>
                        更新分组
                      </Button>
                    )}
                  </div>
                  {saved?.chapter && !d.siteCatalog && (
                    <p className="truncate text-xs text-muted-foreground">
                      上次从书架打开　{saved.chapter.title}
                    </p>
                  )}
                </div>
              )}
              {!original && d.locked > 0 && (
                <p className="source-note">其中 {d.locked} 章需在原站确认阅读权限，下载时将跳过这些章节。</p>
              )}
              {!original && d.chapters > 0 && (
                <>
                  <div className="flex items-center gap-3 border-b pb-2">
                    <Button size="sm" variant={!sample ? 'soft' : 'ghost'} onClick={() => setSample(false)}>
                      目录预览
                    </Button>
                    <Button
                      size="sm"
                      disabled={d.firstLocked}
                      variant={sample ? 'soft' : 'ghost'}
                      onClick={() => setSample(true)}
                    >
                      {d.firstLocked ? '首章需原站验证' : '试读首章'}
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
              {!original && !d.existing && write && (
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
              {!original && !write && !d.existing && (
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
        {saving && <SaveBookDialog book={saving} write={write} close={() => setSaving(undefined)} />}
        {accounts && <AccountSettings site={site} close={() => setAccounts(false)} />}
        {original && (
          <DialogFooter className={d?.siteCatalog ? 'version-footer' : ''}>
            <Button
              aria-label={saved ? '移除本机收藏' : '收藏到本机'}
              disabled={!data.title}
              onClick={() => setSaved(!!saved)}
            >
              <Star size={15} fill={saved ? 'currentColor' : 'none'} />
              <span>{saved ? '移除本机收藏' : '收藏到本机'}</span>
            </Button>
            {d?.siteCatalog ? (
              <>
                <Button onClick={() => commands.current?.download()}>下载与导出</Button>
                <Button variant="primary" onClick={() => commands.current?.read()}>
                  <BookOpen size={16} />
                  在书架阅读
                </Button>
              </>
            ) : (
              <SiteLink
                site={site}
                className="website-primary"
                url={current?.url || d?.siteLinks[0]?.url || data.url}
                onOpen={() => {
                  if (current) remember(current);
                  else if (d?.siteLinks[0]) remember({ ...d.siteLinks[0], page: 1 });
                }}
              >
                {current ? '继续在原站阅读' : d?.siteLinks.length ? '在原站阅读' : '打开原站'}{' '}
                <ExternalLink size={15} />
              </SiteLink>
            )}
          </DialogFooter>
        )}
        {!original && d && (write || d.existing) && (
          <DialogFooter>
            {!d.existing && (
              <Button disabled={busy} onClick={() => add(false)}>
                <Star size={16} />
                {site.kind === 3 ? '下载到书架' : '收藏到书架'}
              </Button>
            )}
            {site.kind !== 3 && site.capabilities.download && (
              <Button disabled={busy} onClick={() => add('download')}>
                {d.existing ? '下载与导出' : '收藏并下载'}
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
