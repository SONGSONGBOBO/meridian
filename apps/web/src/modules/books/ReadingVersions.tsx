import { useEffect, useRef, useState, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate, useOutletContext } from 'react-router-dom';
import { BookOpen, BookCheck, ChevronDown, Download, FileUp, Search, Unlink } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { errorMessage } from '../../lib/http';
import type { SystemInfo } from '../../lib/types';
import { books, type Book } from './api';
import { sourceApi, type Choice, type Hit, type Site, type OriginCatalog, type Preview } from './sources';
import { alternativeSites, describeEdition, sameWork, uniqueHeading } from './versionPolicy';
import { SaveBookDialog, useDeviceCopies, useFileImport } from './DeviceLibrary';
import { deviceStore, unlockPrivate, isDevice, type DeviceCopy } from './deviceStore';
import { exportLocalBook, saveToDevice } from './deviceTransfer';
import {
  matchDeviceReading,
  needsWholeSignature,
  type WholeDirectoryProof,
} from './deviceReading';
import type { OriginDirectory, Section } from './originDirectory';
import { wholeSelection } from './siteEdition';

type Selection = {
  value: Book;
  device?: DeviceCopy;
  confirmed: boolean;
  associated: boolean;
  match: string;
};
type Props = {
  site: Site;
  book: Hit;
  catalog: OriginCatalog;
  known: Choice[];
  embedded: boolean;
  embed: () => void;
};
export function useReadingVersion(
  site: Site,
  book: Hit,
  catalog: OriginCatalog,
  directory: OriginDirectory,
) {
  const navigation = useNavigate();
  const location = useLocation();
  const { localAccess, permissions } = useOutletContext<SystemInfo>();
  const write = permissions?.write ?? true;
  const client = useQueryClient();
  const key = site.id + '|' + book.url;
  const privateSite = site.capabilities.private;
  const [chosen, setChosen] = useState<Book>();
  const [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState<Book>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const marker = useRef<HTMLElement>(null);
  const versions = useQuery({
    queryKey: ['readable-versions', site.id, site.revision, catalog.ticket],
    queryFn: ({ signal }) => sourceApi.versions(site, catalog.ticket, signal, book.startUrl),
    refetchOnWindowFocus: false,
    staleTime: 60000,
    retry: false,
    gcTime: 0,
  });
  const copies = useDeviceCopies();
  const wholeRows = directory.complete ? directory.all() : undefined;
  const deviceBase = useMemo(() => {
    const output: DeviceCopy[] = [];
    for (const d of copies.data || []) {
      if (!d.complete || d.privateCopy !== privateSite || (d.edition && d.edition.scope !== 'whole')) continue;
      if (d.originKey !== key && !sameWork(d, book)) continue;
      output.push(d);
    }
    return output;
  }, [copies.data, key, book.title, book.author, privateSite]);
  const signatureNeeded =
    !!wholeRows && deviceBase.some((d) => needsWholeSignature(d, site, book, catalog));
  const wholeCatalogKey = [
    catalog.total,
    catalog.pageSize,
    catalog.pages,
    catalog.startPage,
  ].join('|');
  const [wholeProof, setWholeProof] = useState<{
    rows: readonly Section[];
    catalogKey: string;
    signature?: string;
    failed?: boolean;
  }>();
  const wholeState = useMemo<WholeDirectoryProof>(() => {
    if (!wholeRows) return { state: 'incomplete' };
    if (!signatureNeeded) return { state: 'checked', signature: '' };
    if (wholeProof?.rows !== wholeRows || wholeProof.catalogKey !== wholeCatalogKey)
      return { state: 'pending' };
    if (wholeProof.failed) return { state: 'invalid' };
    return { state: 'checked', signature: wholeProof.signature! };
  }, [wholeRows, signatureNeeded, wholeProof, wholeCatalogKey]);
  useEffect(() => {
    if (
      !wholeRows ||
      !signatureNeeded ||
      (wholeProof?.rows === wholeRows && wholeProof.catalogKey === wholeCatalogKey)
    )
      return;
    let live = true;
    const rows = wholeRows;
    void wholeSelection(rows, catalog).then(
      (selection) => {
        if (live)
          setWholeProof({ rows, catalogKey: wholeCatalogKey, signature: selection.signature });
      },
      () => {
        if (live) setWholeProof({ rows, catalogKey: wholeCatalogKey, failed: true });
      },
    );
    return () => {
      live = false;
    };
  }, [
    wholeRows,
    signatureNeeded,
    wholeProof?.rows,
    wholeProof?.catalogKey,
    wholeCatalogKey,
  ]);
  const candidates = useMemo(() => {
    const candidates: Selection[] = [];
    for (const d of deviceBase) {
      const resolved = matchDeviceReading(d, site, book, catalog, wholeState);
      candidates.push({
        value: d,
        device: d,
        confirmed: resolved.confirmed,
        associated: resolved.associated,
        match: resolved.match,
      });
    }
    for (const candidate of versions.data || []) {
      candidates.push({
        value: candidate.book,
        confirmed: candidate.confirmed,
        associated: candidate.confirmed,
        match: [
          candidate.confirmed ? '已关联' : candidate.authorMatches ? '书名、作者相符' : '书名相符，需核对作者',
          candidate.compared ? '章节抽查 ' + candidate.chapterMatches + '/' + candidate.compared + ' 相符' : '',
        ]
          .filter(Boolean)
          .join(' · '),
      });
    }
    return candidates;
  }, [deviceBase, versions.data, wholeState, site, book, catalog]);
  const active = candidates.find((c) => c.value.id === chosen?.id) ?? candidates.find((c) => c.confirmed);
  function reveal(message = '') {
    setVisible(true);
    setNotice(message);
    requestAnimationFrame(() => marker.current?.scrollIntoView({ block: 'nearest' }));
  }
  async function work(run: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      await run();
    } catch (e) {
      reveal(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function openBook(b: Book, heading?: string) {
    const device = isDevice(b.id);
    if (device && privateSite) unlockPrivate(b.id);
    let chapter: number | undefined;
    if (heading && b.format !== 'pdf') {
      chapter = device
        ? await deviceStore.findTitle(b.id, heading)
        : uniqueHeading(await books.contents(b.id, 0, heading, new AbortController().signal), heading);
      if (chapter === undefined) {
        reveal('两版目录没有唯一对应的「' + heading + '」。可从已保存的位置继续，或在阅读器里选择章节。');
        return;
      }
    }
    const back = new URLSearchParams(location.search);
    if (back.get('view') === 'search' && !privateSite) back.set('return', '1');
    back.delete('term');
    navigation('/books/' + b.id, { state: { shelf: '?' + back.toString(), chapter } });
  }
  function open(heading?: string) {
    if (active) void work(() => openBook(active.value, heading));
    else reveal('请选择可读版本，或导入你已有的电子书。');
  }
  async function bind(b: Book, read = true) {
    let target = b;
    if (isDevice(b.id)) {
      if (privateSite) unlockPrivate(b.id);
      await deviceStore.associate(b.id, key);
    } else if (privateSite) {
      target = await saveToDevice(b, key);
    } else if (write) {
      await sourceApi.associate(b.id, site.id, catalog.ticket);
    }
    // Keep a single preferred local copy for this work, without deleting any files.
    for (const c of candidates)
      if (c.device && c.associated && c.value.id !== target.id) await deviceStore.detach(c.value.id);
    setChosen(target);
    await Promise.all([copies.refetch(), versions.refetch()]);
    setVisible(false);
    setNotice('');
    if (read) await openBook(target);
  }
  async function unlink() {
    if (!active) return;
    if (active.device) await deviceStore.detach(active.value.id);
    else if (write && active.confirmed)
      await sourceApi.associate(active.value.id, site.id, catalog.ticket, true);
    setChosen(undefined);
    await Promise.all([copies.refetch(), versions.refetch()]);
    setVisible(true);
  }
  function save() {
    if (!active) return;
    const local = active.device;
    if (local) {
      if (local.privateCopy) unlockPrivate(local.id);
      void work(() => exportLocalBook(local));
    } else setSaving(active.value);
  }
  return {
    key,
    notice,
    busy,
    active,
    write,
    localAccess,
    marker,
    privateSite,
    candidates,
    bind,
    open,
    work,
    save,
    unlink,
    reveal,
    visible,
    setVisible,
    saving,
    setSaving,
    client,
    checking: versions.isPending || copies.isPending || wholeState.state === 'pending',
    error: versions.error,
  };
}
type Actions = ReturnType<typeof useReadingVersion>;
export function ReadingVersions({
  site,
  book,
  catalog,
  known,
  embedded,
  embed,
  versions: v,
}: Props & { versions: Actions }) {
  const picker = useRef<HTMLInputElement>(null);
  const importer = useFileImport(v.localAccess);
  const [imported, setImported] = useState<DeviceCopy>();
  const [found, setFound] = useState<Choice[]>([]);
  const [feedback, setFeedback] = useState('');
  const [matching, setMatching] = useState(false);
  const [preview, setPreview] = useState<{ data: Preview; site: Site }>();
  const [file, setFile] = useState(0);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const all = v.client.getQueryData<Site[]>(['book-sources']) || [];
  const other = alternativeSites(site, all);
  const allowed = new Set(other.map((s) => s.id));
  const alternatives = new Map<string, Choice>();
  for (const c of [...known, ...found]) {
    if (allowed.has(c.site.id) && sameWork(book, c.hit)) alternatives.set(c.site.id + '|' + c.hit.url, c);
  }
  async function search() {
    if (!other.length || v.privateSite || matching) return;
    const ctrl = new AbortController();
    controller.current = ctrl;
    setFound([]);
    setFeedback('');
    setMatching(true);
    let n = 0,
      failed = 0,
      hits = 0;
    async function worker() {
      while (n < other.length && !ctrl.signal.aborted) {
        const s = other[n++];
        try {
          const rows = (await sourceApi.search(s.id, book.title, 1, ctrl.signal))
            .filter((x) => sameWork(x, book))
            .slice(0, 5);
          if (!ctrl.signal.aborted) {
            hits += rows.length;
            setFound((prev) => prev.concat(rows.map((hit) => ({ site: s, hit }))));
          }
        } catch {
          failed++;
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, other.length) }, worker));
    setMatching(false);
    setFeedback(
      ctrl.signal.aborted
        ? '查找已停止'
        : '已查 ' +
            other.length +
            ' 个正文来源，匹配 ' +
            hits +
            ' 本' +
            (failed ? '，其中 ' + failed + ' 个来源未响应' : ''),
    );
  }
  function inspect(candidate: Choice) {
    void v.work(async () => {
      const ctrl = new AbortController();
      controller.current = ctrl;
      const data = await sourceApi.preview(candidate.site.id, candidate.hit, ctrl.signal);
      if (!sameWork(book, data.book)) throw new Error('详情中的书名或作者不同，该版本未关联。');
      setPreview({ data, site: candidate.site });
      setFile(0);
    });
  }
  function collect(download = false) {
    if (!preview) return;
    void v.work(async () => {
      const { data, site: provider } = preview;
      const id =
        data.existing ?? (await sourceApi.collect(data.token, null, provider.kind === 3 ? file : undefined)).id;
      void v.client.invalidateQueries({ queryKey: ['books'] });
      const actual = await books.get(id, new AbortController().signal);
      if (!sameWork(book, actual)) {
        await v.client.invalidateQueries({ queryKey: ['readable-versions'] });
        throw new Error('导入后书籍的元数据不符。已保留独立版本，没有自动关联。');
      }
      await v.bind(actual, !download);
      if (download) v.setSaving(actual);
    });
  }
  const title = v.active?.value;
  return (
    <section ref={v.marker} className="version-shelf" aria-label="阅读版本">
      <div className="version-title">
        <strong>
          <BookCheck size={16} />
          {title ? '已选阅读版本' : '书架内阅读'}
        </strong>
        <button type="button" onClick={() => v.setVisible(!v.visible)} aria-expanded={v.visible}>
          {v.visible ? '收起' : v.candidates.length ? '选择版本（' + v.candidates.length + '）' : '查找版本'}
          <ChevronDown size={13} />
        </button>
      </div>
      {title ? (
        <p>
          {describeEdition(title)}　{title.readAt ? '已读至第 ' + (title.section + 1) + ' 章' : '可直接打开'}
          {v.active?.match ? '　' + v.active.match : ''}
        </p>
      ) : (
        <p>
          {v.checking
            ? '正在匹配书架和本机副本…'
            : v.candidates.length
              ? '找到同名版本，请核对来源、作者和目录。'
              : site.capabilities.publicArticle
                ? embedded
                  ? '可在书架内阅读。打开「下载与保存」核对公开章节并保存到本机。'
                  : '打开「下载与保存」可核对原站正文，或导入已有的 EPUB。'
                : embedded
                  ? '可在当前窗口阅读。整本下载需要可保存的正文版本。'
                  : '选择含正文的版本或导入已有文件，即可在这里阅读和保存。'}
        </p>
      )}
      <div className="edition-actions">
        {v.active && site.capabilities.publicArticle && !v.active.device?.edition && (
          <Button size="sm" disabled={v.busy} onClick={v.save}>
            <Download size={15} />
            {v.active.device ? '导出所选副本' : '下载所选版本'}
          </Button>
        )}
        {embedded && (
          <Button size="sm" disabled={v.busy} variant={v.active ? 'ghost' : 'primary'} onClick={embed}>
            内嵌原站阅读
          </Button>
        )}
        {(!v.active || v.visible) && (
          <>
            <input
              ref={picker}
              hidden
              type="file"
              accept={v.localAccess ? '.txt,.epub,.md,.markdown,.docx' : '.txt,.md,.markdown,.epub'}
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (!f) return;
                if (!v.localAccess && !/\.(txt|md|markdown|epub)$/i.test(f.name)) {
                  toast.error('此设备支持 TXT、Markdown 和本书架导出的原站 EPUB。');
                  return;
                }
                const item = await importer.read(f, {
                  private: v.privateSite,
                  key: v.key,
                  title: book.title,
                  author: book.author,
                });
                if (
                  item &&
                  (item.privateCopy !== v.privateSite || (item.edition && item.edition.scope !== 'whole'))
                ) {
                  toast.info('已保存到本机副本。选章或不同隐私范围的版本不能关联到整本作品。');
                } else if (item) {
                  setImported(item);
                  v.reveal();
                }
              }}
            />
            <Button size="sm" disabled={v.busy || importer.busy} onClick={() => picker.current?.click()}>
              <FileUp size={15} />
              {importer.busy ? '正在解析…' : '导入已有文件'}
            </Button>
            {importer.busy && (
              <Button size="sm" onClick={importer.abort}>
                取消导入
              </Button>
            )}
          </>
        )}
        {!v.privateSite && (!v.active || v.visible) && other.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            disabled={v.busy}
            onClick={() => {
              v.reveal();
              if (matching) controller.current?.abort();
              else void search();
            }}
          >
            <Search size={15} />
            {matching ? '停止查找' : '查找正文书源'}
          </Button>
        )}
      </div>
      {v.notice && <p role="alert">{v.notice}</p>}
      {v.visible && (
        <div className="edition-choices">
          {v.error && <p role="alert">{errorMessage(v.error)}</p>}
          {imported && (
            <div className="edition-question">
              <div>
                已导入本机《{imported.title}》　{describeEdition(imported)}
                <p>请核对是否为同一作品。版本之间不会自动覆盖进度。</p>
              </div>
              <Button size="sm" disabled={v.busy} onClick={() => v.work(() => v.bind(imported))}>
                确认关联并阅读
              </Button>
              <Button size="sm" onClick={() => setImported(undefined)}>
                仅保留本机副本
              </Button>
            </div>
          )}
          {v.candidates.map((candidate) => (
            <div key={candidate.value.id} className="version-line">
              <div>
                <strong>{candidate.value.title}</strong>
                <small>{describeEdition(candidate.value)}</small>
                <small>{candidate.match}</small>
              </div>
              {v.active?.value.id === candidate.value.id ? (
                <Button
                  size="sm"
                  disabled={v.busy || (!v.write && !candidate.device && candidate.confirmed)}
                  onClick={() => v.work(v.unlink)}
                >
                  <Unlink size={14} />
                  解除关联
                </Button>
              ) : (
                <Button size="sm" disabled={v.busy} onClick={() => v.work(() => v.bind(candidate.value))}>
                  {v.privateSite && !candidate.device
                    ? '保存私密副本'
                    : !v.write && !candidate.device
                      ? '仅此一次阅读'
                      : '使用此版本'}
                </Button>
              )}
            </div>
          ))}
          {v.privateSite ? (
            <p>私密来源不会发送到其他网站。文件仅保留在此设备，不加入共享书架。</p>
          ) : (
            <p>仅在你点击查找后，书名才会发送到已启用的正文书源。关联后各版本仍保留独立书签和进度。</p>
          )}
          {!v.candidates.length && !alternatives.size && !feedback && !v.checking && !imported && (
            <p>
              {!v.privateSite && !other.length ? '尚未启用支持站内查询的正文书源。' : '暂无同名版本。'}
              {v.localAccess
                ? '可导入 TXT、EPUB、Markdown 或 DOCX 文件。'
                : '可导入此设备的 TXT、Markdown 或选择主机上的同名书。'}
            </p>
          )}
          {feedback && <small role="status">{feedback}</small>}
          {[...alternatives.values()].map((item) => (
            <div className="version-line" key={item.site.id + item.hit.url}>
              <div>
                <strong>{item.hit.title}</strong>
                <small>
                  {item.site.name}　{item.hit.author || '作者未标明'}
                </small>
              </div>
              <Button size="sm" disabled={v.busy} onClick={() => inspect(item)}>
                对照目录
              </Button>
            </div>
          ))}
          {preview && (
            <div className="edition-question">
              <div>
                <strong>
                  {preview.site.name} · {preview.data.book.title}
                </strong>
                <p>
                  {preview.data.book.author}　
                  {preview.data.chapters
                    ? preview.data.chapters + ' 章，原目录 ' + catalog.total + ' 章'
                    : '文件版本'}
                </p>
                <small>{preview.data.sample.slice(0, 3).join(' / ')}</small>
                {preview.data.files.length > 0 && (
                  <select aria-label="可用文件" value={file} onChange={(e) => setFile(Number(e.target.value))}>
                    {preview.data.files.map((f, i) => (
                      <option value={i} key={i}>
                        {f}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <Button
                size="sm"
                disabled={v.busy || (!preview.data.existing && !v.write)}
                onClick={() => collect()}
              >
                {preview.data.existing ? '关联并打开' : '加入主机书架并阅读'}
              </Button>
              {preview.site.capabilities.download && v.write && (
                <Button size="sm" disabled={v.busy} onClick={() => collect(true)}>
                  关联后下载
                </Button>
              )}
              <Button size="sm" onClick={() => setPreview(undefined)}>
                取消
              </Button>
            </div>
          )}
        </div>
      )}
      {v.saving && <SaveBookDialog book={v.saving} close={() => v.setSaving(undefined)} write={v.write} />}
    </section>
  );
}
