import '@fontsource-variable/inter';
import '../../index.css';
import './vod.css';
import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Toaster } from 'sonner';
import {
  AlertCircle,
  Aperture,
  AudioLines,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  ClipboardCheck,
  Download,
  Film,
  FolderInput,
  ListChecks,
  LoaderCircle,
  LockKeyhole,
  MonitorPlay,
  Play,
  ScanLine,
  ShieldCheck,
  Square,
} from 'lucide-react';
import { inspect, message, probe } from './api';
import {
  describeTime,
  phase,
  phases,
  report,
  samplePositions,
  type Catalog,
  type Kind,
  type Result,
  type Results,
} from './model';
import { Player } from '../vod/Player';
import * as transport from './api';
import { Search } from './Search';

const sources = {
  demo: {
    title: '本机校准',
    icon: ScanLine,
    hint: '三段 10 秒的自制测试片。白色方块每秒闪现一次，对应一声短提示音。',
    field: '',
    example: '',
  },
  hongguo: {
    title: '红果短剧',
    icon: Film,
    hint: '仅检查作品公开页列出的分集和可用媒体。锁定集不会尝试取流。',
    field: '作品地址或 series_id',
    example: 'https://hongguoduanju.com/detail?series_id=7723533348051618840',
  },
  bili: {
    title: 'B 站番剧',
    icon: MonitorPlay,
    hint: '支持季度 ss 和单集 ep。匿名读取，需要随包的 yt-dlp。会核对媒体与标注时长。',
    field: '番剧地址或 ss、ep 编号',
    example: 'ss46089',
  },
  standard: {
    title: '标准影视源',
    icon: FolderInput,
    hint: '可填 HTTPS MP4、同站 HLS 点播地址、单部剧的 CMS 详情或分集 JSON。',
    field: '媒体地址或片单',
    example: 'https://developer.mozilla.org/shared-assets/videos/flower.mp4',
  },
} as const;

const inputExamples: Record<Kind, string[]> = {
  demo: [],
  hongguo: ['我的女孩', '谁让这个文盲修仙的第九季'],
  bili: ['葬送的芙莉莲 · 第一季', '第 1 集'],
  standard: ['MDN 花朵样片', 'JSON 示例'],
};
const other = {
  demo: '',
  hongguo: '7723621462992489497',
  bili: 'ep779775',
  standard: JSON.stringify(
    {
      title: '示例片单',
      total: 2,
      episodes: [
        { number: 1, title: '花朵', url: sources.standard.example },
        { number: 2, title: '待补片源', lines: [] },
      ],
    },
    null,
    2,
  ),
};

function SourcePicker({
  kind,
  onKind,
  read,
  working,
  stop,
  searchMode,
  setSearchMode,
  reset,
}: {
  kind: Kind;
  onKind: (k: Kind) => void;
  read: (value: string) => void;
  working: boolean;
  stop: () => void;
  searchMode: boolean;
  setSearchMode: (value: boolean) => void;
  reset: () => void;
}) {
  const chosen = sources[kind];
  const [value, setValue] = useState<string>(chosen.example);
  const [fileError, setFileError] = useState('');
  const version = useRef(0);
  const edit = (next: string) => {
    version.current++;
    reset();
    setValue(next);
    setFileError('');
  };
  async function choose(file?: File) {
    if (!file) return;
    const serial = ++version.current;
    if (file.size > 320 * 1024) {
      setFileError('片单不能超过 320 KiB。');
      return;
    }
    try {
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (serial === version.current) edit(raw);
    } catch {
      if (serial === version.current) setFileError('请使用 UTF-8 编码的片单。');
    }
  }
  return (
    <aside className="vod-source">
      <h2>选择片源</h2>
      <div className="vod-kinds" role="group" aria-label="选择片源">
        {(Object.keys(sources) as Kind[]).map((key) => {
          const def = sources[key],
            Icon = def.icon;
          return (
            <button type="button" key={key} aria-pressed={kind === key} onClick={() => onKind(key)}>
              <Icon size={18} />
              {def.title}
              {kind === key && <ChevronRight size={15} />}
            </button>
          );
        })}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!working) read(value);
        }}
      >
        {kind === 'standard' && (
          <div className="vod-scope" role="group" aria-label="资源方式">
            <button type="button" aria-pressed={!searchMode} onClick={() => setSearchMode(false)}>
              单部作品
            </button>
            <button type="button" aria-pressed={searchMode} onClick={() => setSearchMode(true)}>
              聚合搜索
            </button>
          </div>
        )}
        {!searchMode && kind !== 'demo' && (
          <label className="vod-field">
            {chosen.field}
            <textarea
              rows={kind === 'standard' ? 5 : 3}
              value={value}
              disabled={working}
              maxLength={327680}
              autoComplete="off"
              spellCheck="false"
              autoCapitalize="none"
              onChange={(e) => edit(e.target.value)}
            />
          </label>
        )}
        {!searchMode && kind !== 'demo' && (
          <div className="vod-examples">
            {inputExamples[kind].map((label, i) => (
              <button
                type="button"
                key={label}
                disabled={working}
                onClick={() => edit(i === 0 ? chosen.example : other[kind])}
              >
                {label}
              </button>
            ))}
            {kind === 'standard' && (
              <label>
                选择文件
                <input
                  type="file"
                  accept=".txt,.json"
                  disabled={working}
                  onChange={(e) => {
                    void choose(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
              </label>
            )}
          </div>
        )}
        <p className="vod-help">
          {searchMode
            ? '同名作品分开列出。只有片名、版本和总集数相同，且分集编号明确的片单，才可以手动合并。'
            : chosen.hint}
        </p>
        {fileError && <p role="alert">{fileError}</p>}
        {working ? (
          <button className="vod-action wide" type="button" onClick={stop}>
            <Square size={14} />
            停止检测
          </button>
        ) : (
          !searchMode && (
            <button
              className="vod-action wide"
              type="submit"
              disabled={kind !== 'demo' && (!value.trim() || !!fileError)}
            >
              <ListChecks size={16} />
              {kind === 'demo' ? '重新载入样片' : '读取目录'}
            </button>
          )
        )}
      </form>
    </aside>
  );
}

interface Watching {
  index: number;
  line: number;
}
const pageSize = 40;
function save(book: Catalog, results: Results) {
  const doc = new Blob(
    [JSON.stringify({ ...report(book, results), exportedAt: new Date().toISOString() }, null, 2)],
    { type: 'application/json' },
  );
  const link = document.createElement('a');
  link.href = URL.createObjectURL(doc);
  link.download = 'Meridian-' + book.provider + '-check.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
function App() {
  const [kind, setKind] = useState<Kind>('demo');
  const [searchMode, setSearchMode] = useState(false);
  const [book, setBook] = useState<Catalog>();
  const [results, setResults] = useState<Results>({});
  const [selected, select] = useState(0);
  const [line, setLine] = useState(0);
  const [error, setError] = useState('');
  const [job, setJob] = useState('');
  const [notice, setNotice] = useState('');
  const [watch, setWatch] = useState<Watching>();
  const [pending, setPending] = useState<number>();
  const controller = useRef<AbortController | null>(null);
  const playButton = useRef<HTMLButtonElement>(null);
  const update = useCallback((i: number, next: Result) => {
    setResults((old) => ({ ...old, [i]: { ...old[i], ...next } }));
  }, []);
  const stop = useCallback(() => {
    controller.current?.abort();
    controller.current = null;
    setJob('');
    setPending(undefined);
  }, []);
  const clear = useCallback(() => {
    stop();
    setError('');
    setNotice('');
    setBook(undefined);
    setResults({});
    select(0);
    setLine(0);
  }, [stop]);
  const read = useCallback(
    async (source: Kind, value: string) => {
      clear();
      const task = (controller.current = new AbortController());
      setJob('正在读取目录…');
      try {
        const b = await inspect(source, value, task.signal);
        if (!task.signal.aborted) setBook(b);
      } catch (e) {
        if (!task.signal.aborted) setError(message(e));
      } finally {
        if (controller.current === task) stop();
      }
    },
    [clear, stop],
  );
  useEffect(() => {
    void read('demo', '');
    return () => controller.current?.abort();
  }, [read]);
  const check = async (positions: number[]) => {
    if (!book) return;
    stop();
    setNotice('');
    setError('');
    const task = (controller.current = new AbortController());
    let headers = 0,
      denied = 0,
      failed = 0,
      previews = 0;
    try {
      for (const [step, i] of positions.entries()) {
        if (task.signal.aborted) return;
        setJob('检测第 ' + (i + 1) + ' 项 · ' + (step + 1) + ' / ' + positions.length);
        setPending(i);
        if (!book.episodes[i].lines) {
          denied++;
          continue;
        }
        try {
          const info = await probe(book.id, i, i === selected ? line : 0, task.signal);
          if (task.signal.aborted) return;
          headers++;
          if (info.preview) previews++;
          update(i, {
            media: info,
            error: undefined,
            ...(results[i]?.media?.line !== info.line || results[i]?.media?.height !== info.height
              ? { observation: undefined }
              : {}),
          });
        } catch (e) {
          if (task.signal.aborted) return;
          failed++;
          update(i, { error: message(e), media: undefined, observation: undefined });
        }
      }
      setNotice(
        [
          '检测第 ' + positions.map((i) => i + 1).join('、') + ' 项',
          headers + ' 项媒体可读',
          previews ? '其中 ' + previews + ' 项短于正片' : '',
          denied ? denied + ' 项没有可测线路' : '',
          failed ? failed + ' 项失败' : '',
        ]
          .filter(Boolean)
          .join('，') + '。',
      );
    } finally {
      if (controller.current === task) stop();
    }
  };
  const choose = (i: number) => {
    select(i);
    setLine(results[i]?.media?.line ?? 0);
  };
  const open = (i: number, sourceLine: number) => {
    select(i);
    setLine(sourceLine);
    setWatch({ index: i, line: sourceLine });
  };
  const row = book?.episodes[selected],
    result = results[selected],
    media = result?.media,
    observed = result?.observation;
  const start = Math.floor(selected / pageSize) * pageSize;
  const size = book?.episodes.length || 0;
  const rows = book?.episodes || [];
  const available = rows.filter((e) => e.lines > 0).length;
  const tested = Object.values(results).filter((r) => !!r.media && !r.error).length;
  const frames = Object.values(results).filter((r) => !!r.observation && !r.error).length;
  const shortCount = Object.values(results).filter((r) => r.media?.preview && !r.error).length;
  const listed = rows.filter((e) => e.state === 'listed').length;
  const samples = samplePositions(size);
  const working = !!job;
  const alert =
    row && !row.lines
      ? row.state === 'listed'
        ? '官网列出了这一集。验证版只读取公开作品页提供的媒体，未请求分集页。'
        : kind === 'hongguo'
          ? '官网公开目录未提供这一集的播放入口。'
          : '片单中没有这一集可用的 MP4 或 HLS 地址。'
      : result?.error;
  const short = media?.preview && !result?.error;
  const firstFrame = observed && !result?.error;

  return (
    <>
      <div className="vod" inert={!!watch}>
        <header className="vod-bar">
          <div className="vod-brand">
            <Aperture size={23} strokeWidth={1.9} />
            Meridian
          </div>
          <span className="vod-divider" />
          <h1>影视源验证</h1>
          <span className="vod-spacer" />
          <span className="vod-local">
            <ShieldCheck size={15} />
            本机测试
          </span>
          <button
            className="vod-action"
            disabled={!book || working}
            onClick={() => book && save(book, results)}
          >
            <Download size={15} />
            导出结果
          </button>
        </header>
        <main className="vod-content">
          <SourcePicker
            key={kind}
            kind={kind}
            working={working}
            stop={stop}
            reset={clear}
            searchMode={searchMode}
            setSearchMode={(next) => {
              if (next !== searchMode) {
                clear();
                setSearchMode(next);
              }
            }}
            onKind={(next) => {
              if (next === kind) return;
              clear();
              setSearchMode(false);
              setKind(next);
              if (next === 'demo') void read('demo', '');
            }}
            read={(value) => void read(kind, value)}
          />
          <section className="vod-sheet" aria-label="分集验证">
            {searchMode && (
              <Search
                hidden={!!book}
                open={(b) => {
                  clear();
                  setBook(b);
                }}
              />
            )}
            {searchMode && book && (
              <button type="button" className="vod-return" onClick={clear}>
                <ChevronLeft size={14} />
                返回搜索结果
              </button>
            )}
            {!book || !row ? (
              searchMode ? null : (
                <div className="vod-empty" role={error ? 'alert' : 'status'}>
                  {working ? (
                    <LoaderCircle className="animate-spin" size={36} />
                  ) : error ? (
                    <AlertCircle size={34} />
                  ) : (
                    <MonitorPlay size={36} />
                  )}
                  <h2>{working ? job : error ? '无法读取片源' : sources[kind].title}</h2>
                  <p>
                    {error ||
                      (working
                        ? '正在检查公开的目录信息。'
                        : '输入有权访问的片源或选用示例，再点「读取目录」。')}
                  </p>
                </div>
              )
            ) : (
              <>
                <section className="vod-overview">
                  <div>
                    <p className="vod-caption">
                      {sources[kind].title}　/　
                      {book.total ? '共 ' + book.total + ' 集' : size + ' 项目录'}
                    </p>
                    <h2>{book.title}</h2>
                  </div>
                  <button
                    type="button"
                    className="vod-action"
                    disabled={working}
                    onClick={() => void check(samples)}
                    title={'第 ' + samples.map((i) => i + 1).join('、') + ' 项'}
                  >
                    <ClipboardCheck size={16} />
                    抽检关键集
                  </button>
                </section>
                <div className="vod-stats">
                  <span>
                    可测 <b>{available}</b> 项
                  </span>
                  <span>
                    媒体可读 <b>{tested}</b> 项
                  </span>
                  <span>
                    已出画 <b>{frames}</b> 项
                  </span>
                  {shortCount > 0 && (
                    <span className="vod-rest">
                      短于正片 <b>{shortCount}</b> 项
                    </span>
                  )}
                  {available < size && <span className="vod-rest">{size - available} 项未取得媒体</span>}
                </div>
                <div className="vod-stages" role="group" aria-label="选集">
                  <div className="vod-subhead">
                    <h3>选集</h3>
                    {size > pageSize && (
                      <div className="vod-pages">
                        <button
                          aria-label="上一页"
                          disabled={!start}
                          onClick={() => choose(start - pageSize)}
                        >
                          <ChevronLeft size={17} />
                        </button>
                        <span>
                          {start + 1} – {Math.min(size, start + pageSize)} / {size}
                        </span>
                        <button
                          aria-label="下一页"
                          disabled={start + pageSize >= size}
                          onClick={() => choose(start + pageSize)}
                        >
                          <ChevronRight size={17} />
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="vod-grid">
                    {rows.slice(start, start + pageSize).map((entry, offset) => {
                      const i = start + offset;
                      const status = phase(entry, results[i]);
                      const label = entry.title + '，' + phases[status];
                      return (
                        <button
                          key={i}
                          type="button"
                          title={label}
                          aria-label={label}
                          aria-pressed={i === selected}
                          data-state={status}
                          onClick={() => choose(i)}
                        >
                          {pending === i ? (
                            <LoaderCircle size={14} className="animate-spin" />
                          ) : (
                            entry.number
                          )}
                        </button>
                      );
                    })}
                  </div>
                  <div className="vod-legend">
                    {(['candidate', 'read', 'frame', 'preview', 'failed', 'listed', 'missing'] as const)
                      .filter((p) => p !== 'listed' || listed)
                      .map((p) => (
                        <span key={p}>
                          <i data-state={p} />
                          {p === 'missing' ? '无入口' : phases[p]}
                        </span>
                      ))}
                  </div>
                  {size > pageSize && (
                    <div className="vod-jump">
                      <span>快速定位</span>
                      {samples.map((i) => (
                        <button key={i} onClick={() => choose(i)}>
                          第 {i + 1} 集
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <section className="vod-detail">
                  <div className="vod-subhead">
                    <h3>{media?.title || row.title}</h3>
                    <span className="vod-phase" data-state={phase(row, result)}>
                      {phases[phase(row, result)]}
                    </span>
                  </div>
                  {alert ? (
                    <p className="vod-note" role="alert">
                      <AlertCircle size={16} />
                      {alert}
                    </p>
                  ) : (
                    <>
                      {short && (
                        <p className="vod-note warning">
                          <AlertCircle size={16} />
                          实际媒体 {describeTime(media.duration)}，目录标注{' '}
                          {describeTime(media.declaredDuration)}。按片段处理，播完即停。
                        </p>
                      )}
                      {kind === 'demo' && (
                        <p className="vod-help">
                          {
                            [
                              '线路 1 模拟不可用。起播时会自动尝试线路 2，成功后请试试拖动进度条。',
                              '合流 HLS，按分段点播。可拖动定位，或等待自动切到音视频分轨样片。',
                              '视频与音频使用不同的分段长度。请核对白块闪现与短提示音是否同步。',
                            ][selected]
                          }
                        </p>
                      )}
                      {media ? (
                        <div className="vod-facts">
                          <span>{media.engine}</span>
                          {!!(media.duration || observed?.duration) && (
                            <span>{describeTime(media.duration || observed?.duration)}</span>
                          )}
                          {observed ? (
                            <span>
                              {observed.width} × {observed.height}
                            </span>
                          ) : media.height ? (
                            <span>{media.height}p</span>
                          ) : null}
                          <span>
                            {media.attempts > 1 ? '已转到' : '使用'}线路 {media.line + 1}
                            {row.labels[media.line] ? ' · ' + row.labels[media.line] : ''}
                          </span>
                          {!!media.videoSegments && (
                            <span>
                              视频 {media.videoSegments} 段
                              {media.audioSegments ? ' / 音频 ' + media.audioSegments + ' 段' : ''}
                            </span>
                          )}
                          {media.audio === false && <span>无音轨</span>}
                        </div>
                      ) : kind !== 'demo' ? (
                        <p className="vod-help">
                          先检查媒体是否可读，或在 Meridian 播放器中试播这一集。
                        </p>
                      ) : null}
                      {firstFrame && (
                        <p className="vod-observed">
                          <CircleCheck size={15} />
                          首帧 {(observed.firstFrameMs / 1000).toFixed(2)} 秒
                          {observed.decodedAudio && (
                            <>
                              <AudioLines size={15} />
                              已解码音频
                            </>
                          )}
                          {observed.seeked && <span>定位后出画</span>}
                          {observed.finished && <span>已到片尾</span>}
                        </p>
                      )}
                    </>
                  )}
                  <div className="vod-controls">
                    {row.lines > 1 && (
                      <select
                        aria-label="首选线路"
                        value={line}
                        disabled={working}
                        onChange={(e) => setLine(Number(e.target.value))}
                      >
                        {Array.from({ length: row.lines }, (_, i) => (
                          <option key={i} value={i}>
                            {row.labels[i] || '线路 ' + (i + 1)} 优先
                          </option>
                        ))}
                      </select>
                    )}
                    <span className="vod-spacer" />
                    <button
                      className="vod-action"
                      disabled={working || !row.lines}
                      onClick={() => void check([selected])}
                    >
                      <ScanLine size={15} />
                      检测本集
                    </button>
                    <button
                      ref={playButton}
                      className="vod-action primary"
                      disabled={working || !row.lines}
                      onClick={() => open(selected, line)}
                    >
                      <Play size={15} fill="currentColor" />
                      {short ? '播放片段' : '播放本集'}
                    </button>
                  </div>
                </section>
                <p className="vod-log" aria-live="polite">
                  {job || notice || '抽检只核对媒体结构，播放出画后再记录实际效果。'}
                </p>
              </>
            )}
          </section>
        </main>
        <footer>
          <LockKeyhole size={14} />
          仅在本机处理有权观看的内容。不会读取账号、保存视频或向电视共享。
        </footer>
      </div>
      {watch && book && (
        <Player
          key={watch.index}
          transport={transport}
          book={book}
          at={watch.index}
          line={watch.line}
          update={update}
          change={(i) => open(i, results[i]?.media?.line ?? 0)}
          exit={() => {
            setWatch(undefined);
            requestAnimationFrame(() => playButton.current?.focus());
          }}
        />
      )}
      <Toaster />
    </>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
