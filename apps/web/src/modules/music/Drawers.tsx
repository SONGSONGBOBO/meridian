import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  MonitorSmartphone,
  Check,
  ChevronLeft,
  CircleArrowDown,
  CloudDownload,
  Download,
  ExternalLink,
  FileAudio,
  FolderOpen,
  Heart,
  Library,
  ListEnd,
  ListMusic,
  ListPlus,
  Music2,
  Pencil,
  Play,
  Plus,
  Shuffle,
  Trash2,
  X,
} from 'lucide-react';
import { useStore } from 'zustand';
import { toast } from 'sonner';
import { errorMessage } from '../../lib/http';
import { Artwork } from './Artwork';
import { formatTime, sourceName, trackKey, validWebsite, type Track, type Matches } from './model';
import { type Drawer, useView, useDownloadable } from './ui';
import { SourceEditor, Sources } from './Sources';
import { Busy, Fault, Heading, ListLink, Songs } from './SongList';
import { exportList } from './playlist';
import { useHost, More } from './LibraryViews';

const Handoff = lazy(() => import('./Handoff'));
const Save = __DOWNLOADS__ ? lazy(() => import('./Downloads').then((m) => ({ default: m.SaveMusic }))) : null;

export function Panel({ panel, back }: { panel: Drawer; back: boolean }) {
  const { close, reset } = useView();
  const content = useRef<HTMLElement>(null);
  useEffect(() => {
    const node = content.current;
    node?.querySelector('button')?.focus({ preventScroll: true });
    node?.scrollTo(0, 0);
  }, [panel]);
  const title =
    panel.kind === 'handoff'
      ? panel.track
        ? '在其他设备继续'
        : '接收播放'
      : panel.kind === 'confirm'
        ? panel.title
        : panel.kind === 'collection'
          ? panel.playlist
            ? '歌单'
            : '曲目列表'
          : panel.kind === 'site'
            ? panel.source
              ? '编辑音乐源'
              : '添加音乐源'
            : panel.kind === 'list'
              ? panel.edit
                ? '重命名歌单'
                : '添加到歌单'
              : { save: '下载音乐', options: '歌曲与来源', sources: '音乐源', import: '添加音乐' }[panel.kind];
  return (
    <section aria-label={title} className="mu-drawer" ref={content}>
      <div className="mu-drawer-top">
        {back && (
          <button className="mu-icon" onClick={close} aria-label="返回">
            <ChevronLeft size={20} />
          </button>
        )}
        <h2>{title}</h2>
        <button className="mu-icon" onClick={reset} aria-label="关闭面板">
          <X size={18} />
        </button>
      </div>
      {panel.kind === 'options' && <Options match={panel.match} />}
      {panel.kind === 'sources' && <Sources />}
      {panel.kind === 'site' && <SourceEditor source={panel.source} />}
      {panel.kind === 'import' && <ImportOptions />}
      {panel.kind === 'handoff' && (
        <Suspense fallback={<Busy />}>
          <Handoff track={panel.track} />
        </Suspense>
      )}
      {panel.kind === 'collection' && <Collection data={panel} />}
      {panel.kind === 'list' && <AddList tracks={panel.items} edit={panel.edit} />}
      {panel.kind === 'save' && Save && (
        <Suspense fallback={<Busy />}>
          <Save items={panel.items} />
        </Suspense>
      )}
      {panel.kind === 'confirm' && (
        <>
          <p className="mu-note">{panel.hint}</p>
          <button
            className="mu-primary"
            onClick={() => {
              close();
              panel.run();
            }}
          >
            确认
          </button>
          <button className="mu-secondary" onClick={close}>
            取消
          </button>
        </>
      )}
    </section>
  );
}

function ImportOptions() {
  const { files, open, chooseFolder, library, go } = useView();
  return (
    <>
      <Heading>此设备</Heading>
      <ListLink
        icon={<FileAudio size={21} />}
        label="打开音频"
        sub="支持多选，歌词可与同名音频一起选择"
        onClick={() => files()}
      />
      <ListLink
        icon={<FolderOpen size={21} />}
        label="打开本机文件夹"
        sub="临时访问，关闭页面后释放"
        onClick={() => files(true)}
      />
      <ListLink
        icon={<MonitorSmartphone size={21} />}
        label="接收播放"
        sub="用同一主机的接力码继续收听"
        onClick={() => open({ kind: 'handoff' })}
      />
      <Heading>主机与网站</Heading>
      {library.admin && (
        <ListLink
          icon={<Library size={21} />}
          label="添加音乐目录"
          sub="收录共享范围内的音频，保留原文件"
          onClick={chooseFolder}
        />
      )}
      <ListLink
        icon={<Music2 size={21} />}
        label="浏览主机目录"
        sub={library.collection.count + ' 首'}
        onClick={() => go('library', 'folders')}
      />
      <ListLink
        icon={<Plus size={21} />}
        label={library.admin ? '管理在线来源' : '浏览在线来源'}
        onClick={() => open({ kind: 'sources' })}
      />
    </>
  );
}

function Version({ t }: { t: Track }) {
  const { library, session, open, reset } = useView();
  const enabled = useDownloadable(t);
  const current = useStore(session.state, (s) => s.current && trackKey(s.current) === trackKey(t));
  const website = validWebsite(t.website);
  return (
    <div className="mu-option">
      <button
        disabled={!t.playable}
        className="mu-grow"
        onClick={() => {
          if (!current || !session.state.getState().playing) session.play(t, true);
          reset();
        }}
      >
        {current ? <Check size={18} /> : <Play size={17} />}
        <span>
          <b>
            {sourceName(t, library.sources)}
            {current ? ' · 当前' : ''}
          </b>
          <small>
            {[
              t.quality,
              t.duration ? formatTime(t.duration) : '',
              enabled ? '可下载' : !t.playable ? '仅原站' : t.source === 'device' ? '临时文件' : '仅播放',
            ]
              .filter(Boolean)
              .join(' · ')}
          </small>
        </span>
      </button>
      {website && (
        <a href={website} className="mu-icon" rel="noreferrer noopener" target="_blank" aria-label="在原站查看">
          <ExternalLink size={17} />
        </a>
      )}
      {enabled && (
        <button
          className="mu-icon mu-accent"
          aria-label={'下载 ' + sourceName(t, library.sources) + ' 版本'}
          onClick={() => open({ kind: 'save', items: [t] })}
        >
          <CircleArrowDown size={21} />
        </button>
      )}
    </div>
  );
}
function Options({ match }: { match: Matches }) {
  const { open, reset, session, library } = useView();
  const t = match.track;
  const known = useStore(session.versions, (s) => s.rows.get(trackKey(t)));
  const versions = (
    known?.some((v) => trackKey(v) === match.key && v.version === t.version) ? known : match.copies
  ).filter(
    (v) =>
      ['host', 'file', 'device'].includes(v.source) ||
      library.sources.some((s) => s.enabled && s.revision === v.version && s.id === v.source),
  );
  const liked = useStore(session.personal.store, (v) => v.liked.some((l) => trackKey(l) === trackKey(t)));
  const saved = useStore(session.personal.store, (v) =>
    v.offline.some((l) => trackKey(l) === trackKey(t) && l.version === t.version),
  );
  const also = useDownloadable(t);
  return (
    <>
      <div className="mu-summary">
        <Artwork track={t} workspace={session.workspace} />
        <span>
          <b>{t.title}</b>
          <small>{[t.artist, t.album].filter(Boolean).join(' · ') || sourceName(t, library.sources)}</small>
        </span>
      </div>
      {versions.map((v) => (
        <Version key={trackKey(v)} t={v} />
      ))}
      {!versions.length && <Fault message="该来源已变更或停用，请重新搜索当前歌曲" />}
      {t.playable && (
        <>
          <ListLink
            label="下一首播放"
            icon={<ListPlus size={20} />}
            onClick={() => {
              session.enqueue([t], true);
              reset();
            }}
          />
          <ListLink
            label="添加到队列末尾"
            icon={<ListEnd size={20} />}
            onClick={() => {
              session.enqueue([t]);
              reset();
            }}
          />
          <ListLink
            label={liked ? '取消收藏' : '加入收藏'}
            icon={<Heart size={20} fill={liked ? 'currentColor' : 'none'} />}
            onClick={() => {
              session.personal.remember(t, 'liked', true);
              toast(liked ? '已取消收藏' : '已加入收藏');
            }}
          />
          <ListLink
            label="添加到歌单"
            icon={<ListMusic size={20} />}
            onClick={() => open({ kind: 'list', items: [t] })}
          />
        </>
      )}
      {also && (
        <ListLink
          label={saved ? '管理设备副本' : '下载与离线'}
          icon={<CloudDownload size={20} />}
          onClick={() => open({ kind: 'save', items: [t] })}
        />
      )}
      {t.source === 'host' && t.album && (
        <ListLink
          label="查看专辑"
          sub={t.album}
          icon={<Library size={20} />}
          onClick={() =>
            open({
              kind: 'collection',
              name: t.album,
              subtitle: t.albumArtist,
              group: { album: t.album, albumArtist: t.albumArtist },
            })
          }
        />
      )}
      {t.source === 'host' && t.artist && (
        <ListLink
          label="查看艺人"
          sub={t.artist}
          icon={<Music2 size={20} />}
          onClick={() => open({ kind: 'collection', name: t.artist, group: { artist: t.artist } })}
        />
      )}
      {t.path && <p className="mu-note">{t.path}</p>}
      {t.file && <p className="mu-note">临时文件只在本次打开期间保留，收藏和歌单中的这首歌也一样。</p>}
    </>
  );
}
function AddList({ tracks, edit }: { tracks: Track[]; edit?: string }) {
  const { session, close, reset } = useView();
  const lists = useStore(session.personal.store, (s) => s.lists);
  const [name, setName] = useState(lists.find((l) => l.id === edit)?.name || '');
  function save() {
    const title = name.trim();
    if (edit) {
      if (!title || lists.some((l) => l.name === title && l.id !== edit)) {
        toast.error('请填写不重复的歌单名称');
        return;
      }
      session.personal.listEdit(edit, (l) => ({ ...l, name: title }));
      close();
      return;
    }
    if (!session.personal.newList(title, tracks)) {
      toast.error('名称重复、为空，或歌单已满');
      return;
    }
    toast.success('歌单已创建');
    reset();
  }
  return (
    <>
      <form
        className="mu-form"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label className="mu-field">
          {edit ? '歌单名称' : '新建歌单'}
          <input maxLength={60} value={name} placeholder="歌单名称" onChange={(e) => setName(e.target.value)} />
        </label>
        <button className="mu-primary" disabled={!name.trim()}>
          {edit ? '保存' : '创建歌单'}
        </button>
      </form>
      {tracks.some((t) => t.file) && <p className="mu-note">本机临时曲目不会在浏览器关闭后保留。</p>}
      {!edit &&
        tracks.length > 0 &&
        lists.map((l) => (
          <ListLink
            key={l.id}
            icon={<ListMusic size={20} />}
            label={l.name}
            sub={l.items.length + ' 首'}
            onClick={() => {
              session.personal.addTo(l.id, tracks);
              reset();
            }}
          />
        ))}
    </>
  );
}
function Collection({ data }: { data: Extract<Drawer, { kind: 'collection' }> }) {
  const { session, open, reset, hostWrite, library } = useView();
  function exportSongs() {
    const content = exportList(name, tracks, library.collection.key);
    const count = JSON.parse(content).tracks.length;
    if (!count) {
      toast('当前没有可导出的主机或站点曲目');
      return;
    }
    const a = document.createElement('a');
    a.download = 'Meridian-Playlist.json';
    a.href = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2500);
    toast('已导出 ' + count + ' 条曲目记录，不含音频或临时文件');
  }
  const q = useHost(data.group ?? {}, !!data.group);
  const playlist = useStore(session.personal.store, (s) => s.lists.find((l) => l.id === data.playlist));
  const [editing, setEditing] = useState(false);
  const tracks = playlist?.items || data.items || q.data?.pages.flatMap((p) => p.items) || [];
  const name = playlist?.name || data.name;
  if (data.group && q.isPending) return <Busy />;
  if (data.group && q.error) return <Fault message={errorMessage(q.error)} retry={q.refetch} />;
  return (
    <>
      <div className="mu-summary">
        {tracks.length > 0 && <Artwork track={tracks[0]} workspace={session.workspace} />}
        <span>
          <b>{name}</b>
          <small>
            {[data.subtitle, tracks.length + ' 首' + (q.hasNextPage ? ' · 还有更多' : '')]
              .filter(Boolean)
              .join(' · ')}
          </small>
        </span>
      </div>
      {tracks.length > 0 && (
        <>
          <div className="mu-inline mu-actions">
            <button className="mu-primary" onClick={() => session.playAll(tracks)}>
              <Play size={15} fill="currentColor" />
              {q.hasNextPage ? '播放已载入' : '播放全部'}
            </button>
            <button className="mu-secondary" onClick={() => session.playAll(tracks, true)}>
              <Shuffle size={17} />
              随机播放
            </button>
          </div>
          <div className="mu-inline">
            <button className="mu-link" onClick={() => session.enqueue(tracks)}>
              <ListPlus size={16} />
              加入队列
            </button>
            <button className="mu-link" onClick={() => open({ kind: 'list', items: tracks })}>
              <Plus size={15} />
              存为歌单
            </button>
            {hostWrite && tracks.some((t) => t.source !== 'host' && t.source !== 'file' && t.downloadable) && (
              <button className="mu-link" onClick={() => open({ kind: 'save', items: tracks })}>
                <Download size={16} />
                批量下载
              </button>
            )}
          </div>
        </>
      )}
      {playlist && (
        <div className="mu-inline">
          <button className="mu-link" onClick={exportSongs}>
            导出
          </button>
          <button className="mu-link" onClick={() => setEditing(!editing)}>
            <Pencil size={15} />
            {editing ? '完成' : '管理歌曲'}
          </button>
          <button className="mu-link" onClick={() => open({ kind: 'list', items: [], edit: playlist.id })}>
            重命名
          </button>
          <button
            className="mu-link"
            onClick={() =>
              open({
                kind: 'confirm',
                title: '删除歌单？',
                hint: '只删除歌单记录，原件保留。',
                run: () => {
                  session.personal.store.setState((s) => ({ lists: s.lists.filter((l) => l.id !== playlist.id) }));
                  reset();
                },
              })
            }
          >
            删除歌单
          </button>
        </div>
      )}
      {editing && playlist ? (
        tracks.map((t, i) => (
          <div className="mu-option" key={trackKey(t)}>
            <span className="mu-grow">{t.title}</span>
            <button
              disabled={i === 0}
              className="mu-link"
              onClick={() =>
                session.personal.listEdit(playlist.id, (l) => {
                  const items = [...l.items];
                  [items[i - 1], items[i]] = [items[i], items[i - 1]];
                  return { ...l, items };
                })
              }
            >
              上移
            </button>
            <button
              className="mu-icon"
              aria-label={'移除 ' + t.title}
              onClick={() =>
                session.personal.listEdit(playlist.id, (l) => ({ ...l, items: l.items.filter((_, n) => n !== i) }))
              }
            >
              <Trash2 size={15} />
            </button>
          </div>
        ))
      ) : (
        <Songs items={tracks} />
      )}
      {data.group && <More query={q} />}
    </>
  );
}
