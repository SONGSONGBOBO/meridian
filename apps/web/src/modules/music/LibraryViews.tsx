import { useRef, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useStore } from 'zustand';
import {
  ChevronLeft,
  ChevronRight,
  Disc3,
  Folder,
  FolderPlus,
  Globe2,
  Library,
  Plus,
  RefreshCw,
  Square,
  Star,
  Headphones,
  CloudDownload,
} from 'lucide-react';
import { toast } from 'sonner';
import { errorMessage } from '../../lib/http';
import { type Section, useView } from './ui';
import { importList } from './playlist';
import { musicApi } from './api';
import { api } from '../../lib/api';
import { kindFromName } from '../../lib/files';
import { type Source, type Track, type Browse, normalize, searchable, trackKey, fileTrack } from './model';
import { sleeves, Artwork } from './Artwork';
import {
  Busy,
  CollectionGrid,
  Empty,
  Fault,
  Filter,
  groupSongs,
  Heading,
  ListLink,
  ShuffleButton,
  Songs,
} from './SongList';

export function useHost(filter: Browse, enabled = true) {
  const { session } = useView();
  return useInfiniteQuery({
    queryKey: ['music', session.workspace, 'host', filter],
    enabled,
    queryFn: ({ pageParam, signal }) => musicApi.tracks({ ...filter, offset: pageParam * 48, limit: 48 }, signal),
    initialPageParam: 0,
    getNextPageParam: (page, _, last) => (page.more ? last + 1 : undefined),
    retry: false,
    staleTime: 30000,
  });
}
type Pagination = { hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => unknown };
export function More({ query: q }: { query: Pagination }) {
  return q.hasNextPage ? (
    <button className="mu-more" disabled={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>
      {q.isFetchingNextPage ? '加载中…' : '加载更多'}
    </button>
  ) : null;
}
export function Host({ filter, title = '主机曲库' }: { filter: Browse; title?: string }) {
  const q = useHost(filter),
    { library, chooseFolder } = useView();
  const items = q.data?.pages.flatMap((p) => p.items) || [];
  return (
    <>
      <Heading
        action={
          filter.group || !items.length ? (
            <span className="mu-sub">{library.collection.count} 首</span>
          ) : (
            <ShuffleButton items={items} />
          )
        }
      >
        {title}
      </Heading>
      {q.isError ? (
        <Fault message={errorMessage(q.error)} retry={q.refetch} />
      ) : q.isPending ? (
        <Busy />
      ) : !items.length ? (
        <Empty
          title={filter.q ? '没有匹配的歌曲' : '这里还没有曲目'}
          hint={library.admin && !filter.q ? '选择一个共享目录，已有文件会留在原位。' : undefined}
        >
          {library.admin && !filter.q && <button onClick={chooseFolder}>添加音乐目录</button>}
        </Empty>
      ) : filter.group ? (
        <CollectionGrid items={items} artists={filter.group === 'artists'} />
      ) : (
        <Songs items={items} />
      )}
      <More query={q} />
    </>
  );
}

function Archive({ query }: { query: string }) {
  const data = useInfiniteQuery({
    queryKey: ['library', 'music-audio', query],
    queryFn: ({ pageParam }) => api.library.list({ category: 'audio', q: query, limit: 48, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.offset + last.limit < last.total ? last.offset + last.limit : undefined),
    retry: false,
    staleTime: 30000,
  });
  const distinct = new Map<string, Track>();
  for (const item of data.data?.pages.flatMap((v) => v.items) || []) {
    for (const file of item.localFiles) {
      if (!file.exists || kindFromName(file.fileName) !== 'audio') continue;
      const t = fileTrack(file.fileRel, file.size || 0, file.modifiedAt || 0);
      distinct.set(t.id, { ...t, duration: item.durationSecs || 0, artist: item.uploader || t.artist });
    }
  }
  return (
    <>
      <Heading>资料库音频</Heading>
      <p className="mu-note">浏览现有资料库中可用的音频文件。添加音乐目录后可按标签、专辑和艺人检索。</p>
      {data.isError ? (
        <Fault message={errorMessage(data.error)} retry={data.refetch} />
      ) : data.isPending ? (
        <Busy />
      ) : (
        <Songs items={[...distinct.values()]} />
      )}
      <More query={data} />
    </>
  );
}
const scopes = [
  ['all', '曲库'],
  ['device', '本机'],
  ['host', '主机'],
  ['liked', '收藏'],
  ['recent', '最近'],
  ['playlists', '歌单'],
  ['albums', '专辑'],
  ['artists', '艺人'],
  ['folders', '目录'],
  ['offline', '离线'],
  ...(__LIBRARY__ ? [['archive', '资料库音频'] as const] : []),
] as const;
export function LibraryView({ section, query }: { section: Section; query: string }) {
  const { go, session, library, files, open } = useView();
  const pick = useRef<HTMLInputElement>(null);
  async function importSongs(f: File) {
    try {
      if (f.size > 4 * 1024 ** 2) throw new Error('歌单文件不得超过 4 MiB');
      const restored = importList(await f.text(), library.collection.key, library.sources);
      let title = restored.name;
      let i = 1;
      while (lists.some((l) => l.name === title)) title = restored.name.slice(0, 54) + ' (' + ++i + ')';
      if (!session.personal.newList(title, restored.items)) throw new Error('无法导入，请检查歌单数量');
      toast.success(
        '已导入 ' + restored.items.length + ' 首' + (restored.skipped ? '，跳过 ' + restored.skipped + ' 首' : ''),
      );
    } catch (e) {
      toast.error(e instanceof SyntaxError ? '无法解析歌单 JSON' : errorMessage(e));
    }
  }
  const { local, liked, recent, lists, offline } = useStore(session.personal.store);
  const filtered = (rows: Track[]) => (query ? rows.filter((t) => searchable(t, query)) : rows);
  return (
    <>
      <Filter options={scopes} label="音乐库分类" value={section} onChange={(v) => go('library', v)} />
      {(section === 'device' || (section === 'all' && local.length > 0)) && (
        <>
          <Heading
            action={
              <button className="mu-link" onClick={() => files()}>
                <Plus size={15} />
                打开文件
              </button>
            }
          >
            此设备
          </Heading>
          <Songs
            items={filtered(local)}
            empty={
              <Empty title="还没有选择本机音频" hint="仅在当前页面中播放，不会上传到主机。">
                <button onClick={() => files()}>选择音频</button>
                <button onClick={() => files(true)}>选择文件夹</button>
              </Empty>
            }
          />
          {local.length > 0 && <p className="mu-note">本机临时文件仅保留到关闭或刷新页面。</p>}
        </>
      )}
      {(section === 'all' || section === 'host') && <Host filter={{ q: query }} />}
      {(section === 'liked' || section === 'recent' || section === 'offline') && (
        <>
          <Heading
            action={
              section === 'recent' && recent.length ? (
                <button
                  className="mu-link"
                  onClick={() =>
                    open({
                      kind: 'confirm',
                      title: '清空最近播放？',
                      hint: session.binding
                        ? '将清除这个成员所有已同步设备上的音乐播放记录和进度，保留收藏和歌单。'
                        : '保留收藏和歌单，只清除此设备的播放记录。',
                      run: () => session.personal.clearRecent(),
                    })
                  }
                >
                  清空记录
                </button>
              ) : undefined
            }
          >
            {section === 'liked' ? '我的收藏' : section === 'recent' ? '最近播放' : '此设备离线'}
          </Heading>
          <Songs
            items={filtered({ liked, recent, offline }[section])}
            empty={
              <Empty
                title={
                  query
                    ? '没有匹配的歌曲'
                    : section === 'recent'
                      ? '还没有播放记录'
                      : section === 'liked'
                        ? '还没有收藏歌曲'
                        : '还没有离线副本'
                }
              />
            }
          />
          {section === 'offline' && (
            <p className="mu-note">
              离线副本保存在本浏览器，可能因空间不足被清理。页面重新打开与授权仍需连接主机。
            </p>
          )}
        </>
      )}
      {section === 'playlists' && (
        <>
          <Heading
            action={
              <div className="mu-inline">
                <input
                  type="file"
                  hidden
                  accept=".json"
                  ref={pick}
                  aria-label="选择歌单文件"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void importSongs(f);
                    e.target.value = '';
                  }}
                />
                <button className="mu-link" onClick={() => pick.current?.click()}>
                  导入歌单
                </button>
                <button className="mu-link" onClick={() => open({ kind: 'list', items: [] })}>
                  <Plus size={15} />
                  新建歌单
                </button>
              </div>
            }
          >
            我的歌单
          </Heading>
          {lists
            .filter((l) => normalize(l.name).includes(normalize(query)))
            .map((l) => (
              <ListLink
                key={l.id}
                label={l.name}
                sub={l.items.length + ' 首'}
                icon={
                  l.items[0] ? <Artwork track={l.items[0]} workspace={session.workspace} /> : <Disc3 size={23} />
                }
                onClick={() => open({ kind: 'collection', name: l.name, playlist: l.id })}
              />
            ))}
          {!lists.length && <Empty title="收集喜欢的音乐" hint="在歌曲的更多菜单里添加，或从队列保存歌单。" />}
        </>
      )}
      {(section === 'albums' || section === 'artists') && (
        <>
          {filtered(local).length > 0 && (
            <>
              <Heading>本机</Heading>
              <CollectionGrid
                items={groupSongs(filtered(local), section === 'artists')}
                subset={filtered(local)}
                artists={section === 'artists'}
              />
            </>
          )}
          <Host filter={{ group: section, q: query }} title={section === 'albums' ? '主机专辑' : '主机艺人'} />
        </>
      )}
      {section === 'folders' && <Folders />}
      {__LIBRARY__ && section === 'archive' && <Archive query={query} />}
    </>
  );
}

export function Folders() {
  const { library, open, refresh, chooseFolder } = useView(),
    { scan } = library;
  const [busy, setBusy] = useState(false);
  async function update() {
    if (busy) return;
    setBusy(true);
    try {
      await musicApi.scan(scan.running);
      refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Heading
        action={
          library.admin ? (
            <button className="mu-link" onClick={chooseFolder} disabled={scan.running}>
              <FolderPlus size={16} />
              添加目录
            </button>
          ) : undefined
        }
      >
        主机目录
      </Heading>
      <p className="mu-note">曲目保留在原位置。加入曲库的目录可供当前工作区已授权设备浏览，移除目录会保留原件。</p>
      {library.admin && library.collection.folders.length > 0 && (
        <label className="mu-switch">
          <span>
            监听目录变化
            <small>
              {library.watch.enabled
                ? '正在监听 ' + library.watch.watching + ' 个目录。'
                : '按需开启，自动收录新增或变更的音频。'}
            </small>
          </span>
          <input
            type="checkbox"
            role="switch"
            checked={library.watch.enabled}
            disabled={busy}
            onChange={(e) => {
              setBusy(true);
              void musicApi
                .watch(e.target.checked)
                .then(refresh)
                .catch((err) => toast.error(errorMessage(err)))
                .finally(() => setBusy(false));
            }}
          />
        </label>
      )}
      {library.watch?.issue && <Fault message={library.watch.issue} />}
      {library.collection.folders.map((f) => (
        <div className="mu-option" key={f.id}>
          <button
            className="mu-grow"
            disabled={!f.available}
            onClick={() => open({ kind: 'collection', name: f.path || '共享根目录', group: { folder: f.id } })}
          >
            <Folder size={20} />
            <span>
              <b>{f.path || '共享根目录'}</b>
              <small>
                {f.available
                  ? f.count + ' 首' + (f.scanned ? ' · ' + new Date(f.scanned).toLocaleString() : '')
                  : '当前不可用'}
              </small>
            </span>
          </button>
          {library.admin && (
            <button
              className="mu-link"
              disabled={scan.running}
              onClick={() =>
                open({
                  kind: 'confirm',
                  title: '移除此音乐目录？',
                  hint: (f.path || '共享根目录') + ' 的原始文件将保留。',
                  run: () =>
                    void musicApi
                      .removeFolder(f.id)
                      .then(refresh)
                      .catch((e) => toast.error(errorMessage(e))),
                })
              }
            >
              移除
            </button>
          )}
        </div>
      ))}
      {scan.error && <Fault message={scan.error} />}
      {library.admin && library.collection.folders.length > 0 && (
        <button className="mu-secondary" onClick={update} disabled={busy}>
          {scan.running ? (
            <>
              <Square size={13} />
              停止扫描 · {scan.scanned} 首
            </>
          ) : (
            <>
              <RefreshCw size={16} />
              更新所有目录
            </>
          )}
        </button>
      )}
      {!scan.running && scan.scanned > 0 && (
        <p className="mu-note">
          上次扫描 {scan.scanned} 首，更新 {scan.updated} 首，跳过 {scan.skipped} 处。
        </p>
      )}
    </>
  );
}
function OnlineSite({ source: s }: { source: Source }) {
  const { site, open, library } = useView();
  const [channel, setChannel] = useState('');
  const [generation, setGeneration] = useState(0);
  const data = useInfiniteQuery({
    queryKey: ['music-station', library.collection.key, library.device, s.id, s.revision, channel, generation],
    queryFn: ({ pageParam, signal }) =>
      musicApi.online(s.id, '', pageParam, signal, channel, generation > 0 && pageParam === 0),
    initialPageParam: 0,
    getNextPageParam: (p, _, last) => (p.more ? last + 1 : undefined),
    staleTime: 90_000,
    gcTime: 5 * 60_000,
    retry: false,
    enabled: s.enabled && !s.needsKey,
  });
  const items = data.data?.pages.flatMap((p) => p.items) || [];
  const sections = useRef<string[]>([]);
  if (data.data?.pages[0]) sections.current = data.data.pages[0].channels || [];
  const filters: [string, string][] =
    s.kind === 'jamendo'
      ? [
          ['', '本周热门'],
          ['new', '最新发布'],
          ['all', '历年热门'],
        ]
      : s.kind === 'catalog'
        ? [
            ['', '全部'],
            ...sections.current.map((s) => ['section:' + s, s] as [string, string]),
            ...(s.downloads ? [['download', '可下载'] as [string, string]] : []),
          ]
        : [['', '随机选曲']];
  return (
    <>
      <div className="mu-heading">
        <button className="mu-link" onClick={() => site('all')}>
          <ChevronLeft size={17} />
          全部来源
        </button>
        <button
          className="mu-icon"
          aria-label="刷新站点"
          disabled={data.isFetching}
          onClick={() => setGeneration((v) => v + 1)}
        >
          <RefreshCw size={17} />
        </button>
      </div>
      <h2 className="mu-site-title">{s.name}</h2>
      {s.needsKey ? (
        <Fault message="需要在主机重新设置此来源的密钥" />
      ) : (
        <>
          <Filter options={filters} label="站点栏目" value={channel} onChange={setChannel} />
          {data.isPending ? (
            <Busy />
          ) : data.error ? (
            <Fault message={errorMessage(data.error)} retry={() => void data.refetch()} />
          ) : (
            <>
              {items.some((t) => t.album) && (
                <>
                  <Heading>专辑</Heading>
                  <CollectionGrid
                    items={groupSongs(
                      items.filter((t) => t.album),
                      false,
                    ).slice(0, 12)}
                    subset={items}
                    strip
                  />
                </>
              )}
              <Heading action={<ShuffleButton items={items} />}>歌曲</Heading>
              <Songs items={items} collapse />
              <More query={data} />
            </>
          )}
        </>
      )}
      {library.admin && (
        <button className="mu-more" onClick={() => open({ kind: 'site', source: s })}>
          编辑此来源
        </button>
      )}
    </>
  );
}
function StartHere() {
  const { files, chooseFolder, open, library, go } = useView();
  const actions: Array<[string, string, () => void]> = [
    ['打开音频', '本机选歌', () => files()],
    library.admin
      ? ['音乐目录', '添加主机文件夹', chooseFolder]
      : ['主机曲库', '浏览共享音乐', () => go('library', 'host')],
    ['在线音乐', '浏览音乐源', () => open({ kind: 'sources' })],
  ];
  return (
    <>
      <Heading>开始聆听</Heading>
      <div className="mu-entry-tiles">
        {actions.map(([title, label, fn], i) => (
          <button className="mu-tile" key={title} onClick={fn}>
            <span className="mu-art">
              <img src={sleeves[i + 1]} draggable={false} alt="" />
            </span>
            <b>{title}</b>
            <small>{label}</small>
          </button>
        ))}
      </div>
    </>
  );
}
export function Discover() {
  const { session, library, open, go, source, site } = useView();
  const { local, liked, recent, lists, offline } = useStore(session.personal.store);
  const host = source === 'all' && library.collection.count > 0;
  const album = useQuery({
    queryKey: ['music', session.workspace, 'albums'],
    enabled: host,
    queryFn: ({ signal }) => musicApi.tracks({ group: 'albums', limit: 12 }, signal),
    staleTime: 60_000,
  });
  const newest = useQuery({
    queryKey: ['music', session.workspace, 'newest'],
    enabled: host,
    queryFn: ({ signal }) => musicApi.tracks({ limit: 12 }, signal),
    staleTime: 20_000,
  });
  const all = library.sources.filter((v) => v.enabled);
  const target = all.find((v) => v.id === source);
  if (target) return <OnlineSite key={source} source={target} />;
  if (source === 'device') return <LibraryView section="device" query="" />;
  if (source === 'host') return <LibraryView section="host" query="" />;
  const items = local.length ? local.slice(0, 10) : newest.data?.items || [];
  const albums = album.data?.items || [];
  const visible = new Set(items.slice(0, 6).map(trackKey));
  const resume = recent.filter((t) => !visible.has(trackKey(t))).slice(0, 3);
  return (
    <>
      {albums.length ? (
        <>
          <Heading
            action={
              <button className="mu-link" onClick={() => go('library', 'albums')}>
                全部专辑
                <ChevronRight size={15} />
              </button>
            }
          >
            最近加入
          </Heading>
          <CollectionGrid items={albums} strip />
        </>
      ) : !local.length ? (
        <StartHere />
      ) : null}

      {items.length > 0 && (
        <>
          <Heading action={<ShuffleButton items={items} />}>{local.length ? '此设备' : '主机曲库'}</Heading>
          <Songs items={items.slice(0, 6)} />
          {items.length > 6 && (
            <button className="mu-more" onClick={() => go('library', local.length ? 'device' : 'host')}>
              查看全部歌曲
            </button>
          )}
        </>
      )}
      {resume.length > 0 && (
        <>
          <Heading
            action={
              <button className="mu-link" onClick={() => go('library', 'recent')}>
                全部
                <ChevronRight size={15} />
              </button>
            }
          >
            最近播放
          </Heading>
          <Songs items={resume} />
        </>
      )}
      {newest.isError && <Fault message={errorMessage(newest.error)} retry={newest.refetch} />}
      {all.length > 0 && (
        <>
          <Heading
            action={
              <button className="mu-link" onClick={() => open({ kind: 'sources' })}>
                管理
              </button>
            }
          >
            按网站浏览
          </Heading>
          {all.map((s) => (
            <ListLink
              key={s.id}
              label={s.name}
              icon={<Globe2 size={20} />}
              sub={
                (s.kind === 'subsonic' ? 'OpenSubsonic' : s.kind === 'jamendo' ? 'Jamendo' : '在线曲库') +
                (s.needsKey ? ' · 需授权' : s.aggregate ? ' · 参与聚合搜索' : ' · 仅站内搜索')
              }
              onClick={() => site(s.id)}
            />
          ))}
        </>
      )}
      <Heading>我的音乐</Heading>
      <ListLink
        label="我的收藏"
        sub={liked.length + ' 首'}
        icon={<Star size={20} />}
        onClick={() => go('library', 'liked')}
      />
      <ListLink
        label="歌单"
        sub={lists.length + ' 个歌单'}
        icon={<Library size={20} />}
        onClick={() => go('library', 'playlists')}
      />
      <ListLink
        label="此设备离线"
        sub={offline.length + ' 首'}
        icon={<CloudDownload size={20} />}
        onClick={() => go('library', 'offline')}
      />
      {__LIBRARY__ && (
        <ListLink label="资料库音频" icon={<Headphones size={20} />} onClick={() => go('library', 'archive')} />
      )}
      {library.admin && !all.length && (
        <ListLink
          label="管理在线来源"
          sub="JSON 曲库、OpenSubsonic、Jamendo"
          icon={<Globe2 size={20} />}
          onClick={() => open({ kind: 'sources' })}
        />
      )}
    </>
  );
}
