import { lazy, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AccountSettings, canIsolate, closeSiteWindows } from './SiteAccess';
import {
  BookOpen,
  Check,
  CircleAlert,
  Download,
  FileJson,
  Library,
  Pencil,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogContent,
  DialogBody,
  DialogDescription,
  DialogFooter,
} from '../../components/ui/dialog';
import { errorMessage } from '../../lib/api';
import { sourceApi, type Site, type Definition } from './sources';
import { SourceCheck } from './SourceCheck';
import { originalSite } from './originPolicy';
import { useSourceExamples } from './sourceExamples';
import { SyncLink } from '../groups/SyncLink';

const CatalogManager = lazy(() => import('./CatalogManager'));

type Props = { sites: Site[]; manage: boolean; search: (site: Site) => void };
type Editor = { text: string; site?: Site; restore?: boolean };

export default function SourceManager({ sites, manage, search }: Props) {
  const [editor, setEditor] = useState<Editor | null>(null);
  const [filter, setFilter] = useState('');
  const [web, setWeb] = useState('');
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState<Site | null>(null);
  const [testing, setTesting] = useState<Site | null>(null);
  const [page, setPage] = useState(0);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const client = useQueryClient();
  const examples = useSourceExamples(manage).filter(e => e.raw);
  const available = examples.filter((example) => !sites.some((s) => s.address === example.address));
  const [params] = useSearchParams();
  const [chosen, setChosen] = useState(params.get('example') || '');
  const [account, setAccount] = useState<Site | null>(null);
  const example = available.find((v) => v.address === chosen) ?? available[0];
  const filtered = sites.filter((s) =>
    [s.name, s.group, s.address].join(' ').toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const offset = Math.min(page, Math.max(0, Math.ceil(filtered.length / 30) - 1)) * 30;
  function refresh() {
    void client.invalidateQueries({ queryKey: ['books'] });
    void client.invalidateQueries({ queryKey: ['book-sources'] });
    client.removeQueries({ queryKey: ['book-feed'], type: 'inactive' });
    client.removeQueries({ queryKey: ['book-menu'], type: 'inactive' });
  }
  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    try {
      await work();
      refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function edit(site: Site, restore = false) {
    await run(async () =>
      setEditor({ text: JSON.stringify(await sourceApi.raw(site.id, restore), null, 2), site, restore }),
    );
  }
  if (manage && catalogOpen) {
    return <CatalogManager sites={sites} manage={manage} close={() => setCatalogOpen(false)} />;
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="mr-auto text-base font-semibold">
          书源管理{' '}
          <span className="text-sm font-normal text-muted-foreground">
            {sites.filter((s) => s.enabled).length} / {sites.length} 已启用
          </span>
        </h2>
        {manage && (
          <Button variant="secondary" onClick={() => setCatalogOpen(true)}>
            <Library size={16} />
            本地书目
          </Button>
        )}
        {manage && (
          <Button variant="primary" onClick={() => setEditor({ text: '' })}>
            <FileJson size={16} />
            导入书源
          </Button>
        )}
      </div>
      {!manage && (
        <p className="mt-3 text-sm text-muted-foreground">书源由主机管理，此处只显示已启用的书源。</p>
      )}
      {manage && (
        <details className="mt-4 rounded-lg border bg-card px-4 py-3 text-sm">
          <summary className="cursor-pointer font-medium">从公开目录页生成书源</summary>
          <p className="my-3 text-xs leading-5 text-muted-foreground">
            只分析你指定的目录页和同站首章，生成可编辑规则。适用于允许自动访问的静态网页，生成后用书籍网址检索。
          </p>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const data = await sourceApi.suggest(web.trim());
                setEditor({ text: JSON.stringify(data, null, 2) });
              });
            }}
          >
            <Input
              aria-label="公开书籍目录页"
              type="url"
              placeholder="https://…"
              maxLength={2048}
              value={web}
              onChange={(e) => setWeb(e.target.value)}
            />
            <Button type="submit" disabled={!web.trim()} loading={busy}>
              生成规则
            </Button>
          </form>
        </details>
      )}
      {manage && example && (
        <div className="source-example">
          <BookOpen size={28} aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <select
              aria-label="选择示例书源"
              value={example.address}
              className="max-w-full cursor-pointer bg-transparent text-sm font-semibold [&>option]:bg-card"
              onChange={(e) => setChosen(e.target.value)}
            >
              {available.map((item) => (
                <option key={item.address} value={item.address}>
                  {item.title}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {example.hint}。启用后进入发现或主动检索时访问网站。
            </p>
          </div>
          <Button onClick={() => setEditor({ text: example.raw })}>查看示例规则</Button>
        </div>
      )}
      {sites.length > 0 && (
        <>
          <Input
            className="my-4 max-w-md"
            type="search"
            value={filter}
            placeholder="按书源名称、分组或地址筛选"
            aria-label="筛选书源"
            onChange={(e) => {
              setFilter(e.target.value);
              setPage(0);
            }}
          />
          <ul>
            {filtered.slice(offset, offset + 30).map((s) => (
              <li className="source-row" key={s.id}>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span
                      className={
                        'size-2 shrink-0 rounded-full ' +
                        (s.issue ? 'bg-warning' : s.enabled ? 'bg-success' : 'bg-border-strong')
                      }
                    />
                    <strong className="truncate">{s.name}</strong>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {s.kind === 3
                        ? '文件'
                        : s.capabilities.reader
                          ? '内置阅读'
                          : s.issue
                            ? '待检查'
                            : s.capabilities.publicArticle
                              ? '原站 · 公开章保存'
                              : '原站阅读'}
                      　v{s.revision}
                    </span>
                  </div>
                  <p className="mt-1 truncate text-xs text-muted-foreground">
                    {[s.group, s.address, s.books + ' 本收藏'].filter(Boolean).join('　')}
                  </p>
                  {!s.issue && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {[
                        s.capabilities.private ? '仅限本机' : null,
                        s.capabilities.channels ? s.capabilities.channels + ' 个栏目' : null,
                        s.capabilities.aggregate
                          ? '聚合搜索'
                          : originalSite(s)
                            ? '原站搜索'
                            : s.searchable
                              ? '站内搜索'
                              : null,
                        s.capabilities.download ? '可下载' : null,
                        s.priority > 0 ? '优先检索' : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  )}
                  {s.capabilities.exploreIssue && (
                    <p className="text-xs text-warning">部分栏目不可用 · {s.capabilities.exploreIssue}</p>
                  )}
                  {s.issue && <p className="mt-1 break-all text-xs text-warning">{s.issue}</p>}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {manage && <SyncLink kind="book" localId={s.id} name={s.name} disabled={busy} />}
                  {manage &&
                    s.capabilities.channels === 0 &&
                    examples.some((e) => e.address === s.address && /exploreUrl|"channels"/.test(e.raw)) && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          setEditor({ text: examples.find((e) => e.address === s.address)!.raw, site: s })
                        }
                      >
                        查看新版示例
                      </Button>
                    )}
                  {s.enabled && s.capabilities.channels > 0 && (
                    <Button size="sm" variant="ghost" asChild>
                      <Link to={'/books?view=discover&site=' + s.id}>浏览</Link>
                    </Button>
                  )}
                  {(s.capabilities.loginUrl || canIsolate(s)) && (
                    <Button size="sm" variant="ghost" onClick={() => setAccount(s)}>
                      {s.capabilities.loginUrl ? '原站账号' : '浏览空间'}
                    </Button>
                  )}
                  {manage && s.enabled && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => run(() => sourceApi.priority(s, s.priority > 0 ? 0 : 50))}
                    >
                      {s.priority > 0 ? '取消优先' : '优先'}
                    </Button>
                  )}
                  {manage && s.enabled && (
                    <Button size="sm" variant="ghost" onClick={() => setTesting(s)}>
                      检测
                    </Button>
                  )}
                  {s.enabled && (
                    <Button size="sm" variant="ghost" onClick={() => search(s)}>
                      <Search size={14} />
                      检索
                    </Button>
                  )}
                  {manage && (
                    <>
                      <Button
                        disabled={busy}
                        size="icon"
                        aria-label={'编辑 ' + s.name}
                        title="编辑与导出"
                        variant="ghost"
                        onClick={() => edit(s)}
                      >
                        <Pencil size={15} />
                      </Button>
                      {s.canRevert && (
                        <Button
                          size="icon"
                          aria-label={'恢复 ' + s.name + ' 的上一版'}
                          title="查看上一版"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => edit(s, true)}
                        >
                          <RotateCcw size={15} />
                        </Button>
                      )}
                      <Button
                        size="icon"
                        aria-label={'删除 ' + s.name}
                        title={s.books ? '请先移除关联书籍' : '删除书源'}
                        variant="ghost"
                        disabled={busy || s.books > 0}
                        onClick={() => setRemove(s)}
                      >
                        <Trash2 size={15} />
                      </Button>
                      <Button
                        size="sm"
                        variant={s.enabled ? 'secondary' : 'soft'}
                        disabled={busy || !!s.issue}
                        onClick={() =>
                          run(async () => {
                            if (s.enabled) await closeSiteWindows(s);
                            await sourceApi.toggle(s);
                          })
                        }
                      >
                        {s.enabled ? '停用' : '启用'}
                      </Button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {filtered.length === 0 && <p className="py-8 text-center text-muted-foreground">未找到匹配的书源</p>}
          {filtered.length > 30 && (
            <div className="mt-4 flex items-center justify-center gap-4">
              <Button disabled={!offset} onClick={() => setPage(offset / 30 - 1)}>
                上一页
              </Button>
              {offset / 30 + 1} / {Math.ceil(filtered.length / 30)}
              <Button disabled={offset + 30 >= filtered.length} onClick={() => setPage(offset / 30 + 1)}>
                下一页
              </Button>
            </div>
          )}
        </>
      )}
      {account && <AccountSettings site={account} close={() => setAccount(null)} />}
      {testing && <SourceCheck site={testing} close={() => setTesting(null)} />}
      {editor && (
        <SourceEditor initial={editor} sites={sites} close={() => setEditor(null)} refresh={refresh} />
      )}
      {remove && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setRemove(null);
          }}
        >
          <DialogContent size="sm">
            <DialogHeader>
              <DialogTitle>删除书源</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>将删除「{remove.name}」及保存的上一版规则。</DialogDescription>
            </DialogBody>
            <DialogFooter>
              <Button onClick={() => setRemove(null)}>取消</Button>
              <Button
                variant="destructive"
                loading={busy}
                onClick={() =>
                  run(async () => {
                    await closeSiteWindows(remove);
                    await sourceApi.remove(remove.id);
                    setRemove(null);
                  })
                }
              >
                确认删除
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function SourceEditor({
  initial,
  sites,
  close,
  refresh,
}: {
  initial: Editor;
  sites: Site[];
  close: () => void;
  refresh: () => void;
}) {
  const [text, setText] = useState(initial.text);
  const [blob, setBlob] = useState<File | null>(null);
  const [checked, setChecked] = useState<{ payload: Blob; entries: Definition[]; skipped: number } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const [onlyValid, setOnlyValid] = useState(false);
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(0);
  const known = new Set(sites.map((s) => s.address));
  const invalid = checked?.entries.filter((s) => s.issue).length ?? 0;
  const changed = checked?.entries.filter((s) => known.has(s.address)).length ?? 0;
  const visible = (checked?.entries ?? []).filter(
    (s) => filter === 'all' || (filter === 'issues') === !!s.issue,
  );
  const pages = Math.ceil(visible.length / 30);
  const save = async () => {
    setError('');
    setBusy(true);
    try {
      if (checked) {
        if (initial.site?.enabled) await closeSiteWindows(initial.site);
        const r = await sourceApi.import(checked.payload, true, onlyValid);
        toast.success(
          `已保存 ${r.saved} 条，未变化 ${r.unchanged} 条，跳过 ${r.skipped} 条。新规则需手动启用。`,
        );
        refresh();
        close();
      } else {
        let payload = blob ?? new Blob([text]);
        if (payload.size > 12 * 1024 * 1024) throw new Error('文件超过 12 MiB');
        if (!blob && /^https:\/\//i.test(text.trim())) {
          const remote = await sourceApi.remote(text.trim());
          // Avoid laying out a multi-megabyte JSON document in a mobile textarea.
          const file = new File([JSON.stringify(remote)], `远程书源（${remote.length} 条）.json`);
          if (file.size > 12 * 1024 * 1024) throw new Error('解包后的书源超过 12 MiB');
          payload = file;
          if (!initial.site && (remote.length >= 32 || file.size > 256 * 1024)) {
            setText('');
            setBlob(file);
          } else {
            setText(JSON.stringify(remote, null, 2));
          }
        }
        const r = await sourceApi.import(payload);
        if (initial.site && (r.entries.length !== 1 || r.entries[0].address !== initial.site.address))
          throw new Error('编辑时不可更改书源地址。新地址请单独导入。');
        setPage(0);
        setFilter('all');
        setOnlyValid(r.entries.some((s) => !s.issue) && r.entries.some((s) => s.issue));
        setChecked({ entries: r.entries, payload, skipped: r.skipped });
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent size="lg" showClose={!busy}>
        <DialogHeader>
          <DialogTitle>{initial.restore ? '恢复上一版' : initial.site ? '编辑书源' : '导入书源'}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-3">
          <DialogDescription>
            支持阅读 3.0
            文本和文件书源。导入时只检查规则，新增或更新的书源默认停用。请使用有权访问的公开内容，勿粘贴账号凭据。
          </DialogDescription>
          <div className="flex flex-wrap items-center gap-2">
            {!initial.site && (
              <>
                <input
                  hidden
                  ref={input}
                  type="file"
                  accept=".json,.txt,.gz,.gzip"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) {
                      setBlob(file);
                      setText('');
                      setChecked(null);
                      setError('');
                    }
                    e.target.value = '';
                  }}
                />
                <Button disabled={busy} size="sm" onClick={() => input.current?.click()}>
                  选择文件
                </Button>
                {blob && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setBlob(null);
                      setChecked(null);
                    }}
                  >
                    改用粘贴
                  </Button>
                )}
              </>
            )}
            {initial.site && (
              <Button
                size="sm"
                onClick={() => {
                  const a = document.createElement('a');
                  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
                  a.download = initial.site!.name + '.json';
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
                }}
              >
                <Download size={14} />
                导出 JSON
              </Button>
            )}
          </div>
          {blob ? (
            <p className="truncate text-sm">{blob.name}</p>
          ) : (
            <textarea
              className="h-52 w-full rounded-md border bg-background p-3 font-mono text-xs leading-5"
              spellCheck={false}
              disabled={busy}
              aria-label="书源配置"
              placeholder="粘贴 JSON、Base64 或 HTTPS 书源文件地址"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setChecked(null);
                setError('');
              }}
            />
          )}
          {checked && (
            <div className="space-y-2 text-sm">
              <p>
                共 {checked.entries.length} 条，规则通过 {checked.entries.length - invalid} 条，需检查 {invalid}{' '}
                条{changed > 0 ? `，已有 ${changed} 条` : ''}。
              </p>
              <p className="text-xs text-muted-foreground">
                通过检查仅表示规则可解析。缺名、缺地址、超限或重复项会跳过，同地址变更会保留上一版。
              </p>
              {invalid > 0 && checked.entries.length > 1 && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={onlyValid}
                      disabled={busy}
                      onChange={(e) => setOnlyValid(e.target.checked)}
                    />
                    仅保存通过检查的书源
                  </label>
                  <select
                    className="rounded-md border bg-background px-2 py-1 text-xs"
                    value={filter}
                    aria-label="筛选检查结果"
                    onChange={(e) => {
                      setFilter(e.target.value);
                      setPage(0);
                    }}
                  >
                    <option value="all">全部结果</option>
                    <option value="valid" disabled={invalid === checked.entries.length}>
                      规则通过
                    </option>
                    <option value="issues">需检查</option>
                  </select>
                </div>
              )}
              <ul key={filter + page} className="max-h-40 overflow-auto">
                {visible.slice(page * 30, (page + 1) * 30).map((s, i) => (
                  <li key={i} className="flex items-center gap-2 border-b py-2 text-xs">
                    {s.issue ? (
                      <CircleAlert size={14} className="shrink-0 text-warning" />
                    ) : (
                      <Check size={14} className="shrink-0 text-success" />
                    )}
                    <span className="break-all">
                      {s.name}　{s.issue || s.address}
                    </span>
                  </li>
                ))}
              </ul>
              {pages > 1 && (
                <div className="flex items-center justify-center gap-3 text-xs">
                  <Button size="sm" disabled={!page} onClick={() => setPage(page - 1)}>
                    上一页
                  </Button>
                  <span aria-live="polite">
                    {page + 1} / {pages}
                  </span>
                  <Button size="sm" disabled={page + 1 === pages} onClick={() => setPage(page + 1)}>
                    下一页
                  </Button>
                </div>
              )}
            </div>
          )}
          {error && (
            <p className="break-all text-sm text-danger" role="alert">
              {error}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={
              (!blob && !text.trim()) ||
              !!(checked && (onlyValid ? invalid : checked.skipped) === checked.entries.length)
            }
            onClick={save}
          >
            {checked ? '确认保存' : '检查规则'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
