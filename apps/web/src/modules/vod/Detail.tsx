import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  LoaderCircle,
  Play,
  RotateCcw,
  ScanLine,
  Square,
  Heart,
  Bell,
  BellRing,
  CheckCircle2,
} from 'lucide-react';
import { Button } from '../../components/ui/button';
import { ApiError } from '../../lib/http';
import type { VodApi } from './api';
import { problem } from './api';
import {
  description,
  continuation,
  remember,
  restore,
  type Book,
  type Hit,
  type Mark,
  forgetLocal,
  episodeNote,
} from './model';
import { describeTime, phase, phases, samplePositions, type Results, type Result } from './playerModel';
import { Player } from './Player';
import { Cover } from './Cover';

export interface Chosen {
  visit: string;
  book: Book;
  hits: Hit[];
}

interface Props extends Chosen {
  api: VodApi;
  back: () => void;
  storageKey: string | null;
  personal: boolean;
}
interface Viewing {
  index: number;
  line: number;
  resume: number;
}
const pageSize = 40;

function Overlay({ children }: { children: React.ReactNode }) {
  const focus = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = document.getElementById('root');
    const previous = document.activeElement;
    const inert = root?.inert;
    if (root) root.inert = true;
    focus.current?.focus({ preventScroll: true });
    return () => {
      if (root) root.inert = !!inert;
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(
    <div
      className="cinema-playing"
      aria-label="在线影视播放"
      role="dialog"
      aria-modal
      tabIndex={-1}
      ref={focus}
    >
      {children}
    </div>,
    document.body,
  );
}

export function Detail({ book, hits, api, back, storageKey, personal, visit }: Props) {
  const location = useLocation();
  const navigate = useNavigate();
  const { episodes } = book;
  const top = useMemo(
    () => ({
      ...hits[0],
      ...book.info,
      ...(book.poster ? { batch: book.poster, index: 0 } : {}),
    }),
    [book, hits],
  );
  const [saved, setSaved] = useState(book.saved ?? null);
  const [saving, saveFlag] = useState(false);
  const [saveIssue, say] = useState('');
  const [progress, record] = useState(() => {
    const local = restore(storageKey).find((x) => x.uid === book.uid);
    const remote = book.saved?.position;
    return remote && (!local || remote.updated >= local.updated) ? { ...remote, uid: book.uid } : local;
  });
  async function mark(value: Mark) {
    if (saving) return;
    saveFlag(true);
    say('');
    try {
      const { item } = await api.mark(book.id, value);
      setSaved(item);
      if (value.action === 'watched' && !item?.position && value.index === progress?.index) {
        record(undefined);
        forgetLocal(storageKey, book.uid);
      }
    } catch (e) {
      say(problem(e));
    } finally {
      saveFlag(false);
    }
  }
  const initial = continuation(episodes, progress);
  const [index, select] = useState(initial.index);
  const [line, switchLine] = useState(episodes[initial.index]?.preferred ?? 0);
  const [report, setReport] = useState<Results>({});
  const [viewing, setViewer] = useState<Viewing>();
  const [checking, checkAt] = useState<number>();
  const [receipt, show] = useState('');
  const flight = useRef<AbortController | null>(null);
  const playing = location.state?.vod === 'watch' && !!viewing;
  const total = episodes.length;
  const available = episodes.filter((e) => e.lines > 0).length;
  const start = Math.floor(index / pageSize) * pageSize;
  const current = episodes[index];
  const stats = report[index];
  const media = stats?.media?.line === line ? stats.media : undefined;
  const activeIndex = useRef(index);
  activeIndex.current = index;
  const enabled = checking === undefined;
  const update = useCallback((i: number, patch: Result) => {
    if (patch.media && i === activeIndex.current) switchLine(patch.media.line);
    setReport((old) => ({ ...old, [i]: { ...old[i], ...patch } }));
  }, []);
  const saveProgress = useCallback(
    (i: number, seconds: number, duration: number, finished: boolean) => {
      const value = { index: i, seconds, duration, updated: Date.now(), finished, uid: book.uid };
      remember(storageKey, value);
      record(value);
      if (personal)
        void api
          .mark(book.id, { action: 'progress', index: i, seconds, duration, finished })
          .then(({ item }) => {
            setSaved(item);
            say('');
          })
          .catch(() => say('观看位置已留在本机，暂未同步到当前设备记录。'));
    },
    [book.uid, book.id, storageKey, api, personal],
  );
  const cancel = () => {
    flight.current?.abort();
    flight.current = null;
    checkAt(undefined);
  };
  useEffect(() => () => flight.current?.abort(), []);
  function choose(i: number) {
    if (i >= 0 && i < episodes.length) {
      select(i);
      switchLine(report[i]?.media?.line ?? episodes[i]?.preferred ?? 0);
    }
  }
  function startPlaying(i: number, chosenLine: number, resume: number) {
    if (!episodes[i]?.lines) return;
    cancel();
    choose(i);
    switchLine(chosenLine);
    setViewer({ index: i, line: chosenLine, resume });
    if (!playing) navigate(location.pathname, { state: { vod: 'watch', visit } });
  }
  async function test(positions: number[]) {
    cancel();
    show('');
    let passed = 0,
      missing = 0,
      failed = 0,
      preview = 0;
    const c = (flight.current = new AbortController());
    let queries = 0;
    for (const i of positions) {
      if (c.signal.aborted) return;
      if (!episodes[i]?.lines) {
        missing++;
        continue;
      }
      checkAt(i);
      try {
        if (queries++ > 0) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 400));
          if (c.signal.aborted) return;
        }
        const info = await api.probe(
          book.id,
          i,
          i === index ? line : (episodes[i].preferred ?? 0),
          c.signal,
        );
        if (c.signal.aborted) return;
        passed++;
        if (info.preview) preview++;
        update(i, {
          media: info,
          error: undefined,
          observation: report[i]?.media?.line === info.line ? report[i]?.observation : undefined,
        });
      } catch (e) {
        if (c.signal.aborted) return;
        failed++;
        update(i, { media: undefined, error: problem(e), observation: undefined });
        if (e instanceof ApiError && [401, 403, 404, 409, 429].includes(e.status)) {
          cancel();
          show('检测已停止。' + problem(e));
          return;
        }
      }
    }
    if (c.signal.aborted) return;
    cancel();
    show(
      [
        positions.length > 4
          ? '检测第 ' + (positions[0] + 1) + ' 至 ' + (positions[positions.length - 1] + 1) + ' 集'
          : '检测 ' + positions.map((i) => i + 1).join('、') + ' 集',
        passed + ' 项媒体可读',
        preview ? '其中 ' + preview + ' 项短于标注' : '',
        missing ? missing + ' 项缺少线路' : '',
        failed ? failed + ' 项失败' : '',
      ]
        .filter(Boolean)
        .join('，') + '。',
    );
  }
  const checked = Object.values(report).filter((r) => !!r.media && !r.error).length;
  const resume = index === initial.index ? initial.seconds : 0;
  const canResume = resume > 0 && !media?.preview;
  const intro = description(top);
  const keyPositions = samplePositions(total);
  const pagePositions = episodes.slice(start, start + pageSize).map((_, i) => start + i);
  const short = Object.values(report).filter((r) => r.media?.preview && !r.error).length;
  const failed = Object.values(report).filter((r) => r.error).length;
  return (
    <>
      <section className="cinema-detail">
        <Button variant="ghost" className="cinema-back" onClick={back}>
          <ArrowLeft size={16} />
          返回结果
        </Button>
        <div className="cinema-detail-hero">
          <Cover api={api} hit={top} />
          <div>
            <p className="cinema-source-names">{hits.map((h) => h.source.name).join(' / ')}</p>
            <h1>{book.title}</h1>
            {intro && <p>{intro}</p>}
            {top.note && <p>{top.note}</p>}
            {top.cast && <p className="cinema-wrap">{top.cast}</p>}
            {top.summary && <p className="cinema-synopsis">{top.summary}</p>}
            {personal && (
              <div className="cinema-controls cinema-save">
                <Button
                  size="sm"
                  aria-pressed={!!saved?.favorite}
                  disabled={saving}
                  onClick={() => void mark({ action: 'favorite', value: !saved?.favorite })}
                >
                  <Heart size={15} fill={saved?.favorite ? 'currentColor' : 'none'} />
                  {saved?.favorite ? '已收藏' : '收藏'}
                </Button>
                <Button
                  size="sm"
                  aria-pressed={!!saved?.following}
                  disabled={saving}
                  onClick={() => void mark({ action: 'follow', value: !saved?.following })}
                >
                  {saved?.following ? <BellRing size={15} /> : <Bell size={15} />}
                  {saved?.following ? '追剧中' : '追剧'}
                </Button>
                {!!saved?.newEpisodes.length && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={() => void mark({ action: 'read' })}
                  >
                    {episodeNote(saved.newEpisodes)} · 标为已读
                  </Button>
                )}
                {!!saved?.watched.length && <small>已看 {saved.watched.length} 集</small>}
              </div>
            )}
            {saveIssue && (
              <p role="alert" className="cinema-error">
                {saveIssue}
              </p>
            )}
            <div className="cinema-controls">
              <Button
                variant="primary"
                disabled={!enabled || !current.lines}
                onClick={() => startPlaying(index, line, canResume ? resume : 0)}
              >
                <Play size={16} fill="currentColor" />
                {canResume
                  ? '继续第 ' + (index + 1) + ' 集 · ' + describeTime(resume)
                  : media?.preview
                    ? '播放片段'
                    : total > 1
                      ? '播放第 ' + (index + 1) + ' 集'
                      : '播放'}
              </Button>
              {canResume && (
                <Button onClick={() => startPlaying(index, line, 0)} disabled={!enabled}>
                  <RotateCcw size={15} />
                  从头播放
                </Button>
              )}
              {enabled ? (
                <Button
                  onClick={() => void test(keyPositions)}
                  title={'检查第 ' + keyPositions.map((i) => i + 1).join('、') + ' 集'}
                >
                  <ScanLine size={15} />
                  {total === 1 ? '检测线路' : '抽检关键集'}
                </Button>
              ) : (
                <Button onClick={cancel}>
                  <Square size={14} />
                  停止检测
                </Button>
              )}
              {total > keyPositions.length && enabled && (
                <Button onClick={() => void test(pagePositions)}>
                  {total > pageSize ? '检测本页' : '逐集检测'}
                </Button>
              )}
            </div>
          </div>
        </div>
        <section className="cinema-episodes" aria-label="分集与线路">
          <div className="cinema-line">
            <h2>{total > 1 ? '选集' : '播放线路'}</h2>
            <p>
              {available} / {total} {book.total ? '集有线路' : '项有线路'}
              {checked ? ' · 已读 ' + checked + ' 项' : ''}
              {short ? ' · ' + short + ' 项短于标注' : ''}
              {failed ? ' · ' + failed + ' 项未通过' : ''}
            </p>
            <span />
            {total > pageSize && (
              <div className="cinema-pages">
                <Button
                  size="icon"
                  disabled={!start}
                  aria-label="上一页"
                  onClick={() => choose(start - pageSize)}
                >
                  <ChevronLeft size={16} />
                </Button>
                <span>
                  {start + 1}–{Math.min(start + pageSize, total)} / {total}
                </span>
                <Button
                  size="icon"
                  aria-label="下一页"
                  disabled={start + pageSize >= total}
                  onClick={() => choose(start + pageSize)}
                >
                  <ChevronRight size={16} />
                </Button>
              </div>
            )}
          </div>
          {total > 1 && (
            <div role="group" aria-label="选集" className="cinema-episode-grid">
              {episodes.slice(start, start + pageSize).map((item, offset) => {
                const i = start + offset,
                  stage = phase(item, report[i]);
                const watched = !!saved?.watched.includes(i + 1);
                const fresh = !!saved?.newEpisodes.includes(i + 1);
                const label =
                  item.title +
                  '，' +
                  (item.lines ? phases[stage] : '暂无线路') +
                  (watched ? '，已看' : '') +
                  (fresh ? '，有更新' : '');
                return (
                  <button
                    type="button"
                    key={i}
                    aria-label={label}
                    title={label}
                    aria-pressed={i === index}
                    data-result={stage}
                    data-watched={watched}
                    data-new={fresh}
                    onClick={() => choose(i)}
                  >
                    {checking === i ? <LoaderCircle size={15} className="animate-spin" /> : item.number}
                    {watched ? <CheckCircle2 size={12} /> : stage === 'frame' && <Check size={11} />}
                    {!watched && progress?.index === i && stage !== 'frame' && <Play size={10} />}
                  </button>
                );
              })}
            </div>
          )}
          <div className="cinema-part">
            <div className="cinema-line">
              <h3>{current.title}</h3>
              {current.lines > 0 && <small>{current.lines} 条线路</small>}
              <span />
              {personal && !!current.lines && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() =>
                    void mark({ action: 'watched', index, value: !saved?.watched.includes(index + 1) })
                  }
                >
                  <CheckCircle2 size={15} />
                  {saved?.watched.includes(index + 1) ? '标为未看' : '标为已看'}
                </Button>
              )}
              {total > 1 && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!current.lines || !enabled}
                  onClick={() => void test([index])}
                >
                  <ScanLine size={14} />
                  检测本集
                </Button>
              )}
            </div>
            {current.lines ? (
              <div className="cinema-lines" aria-label="首选线路" role="group">
                {current.labels.map((name, i) => (
                  <button
                    key={i}
                    type="button"
                    disabled={!enabled}
                    aria-pressed={line === i}
                    onClick={() => switchLine(i)}
                  >
                    {line === i && <Check size={14} />}
                    {name}
                  </button>
                ))}
              </div>
            ) : (
              <p className="cinema-inline-message">此集未取得可用线路，自动连播会在上一集结束后停止。</p>
            )}
            {stats?.error ? (
              <p className="cinema-error" role="alert">
                <CircleAlert size={14} />
                {stats.error}
              </p>
            ) : (
              media && (
                <p className="cinema-reading">
                  {media.attempts > 1 ? '已自动换到' : '已读取'} {current.labels[media.line]} ·{' '}
                  {media.engine}
                  {media.duration ? ' · ' + describeTime(media.duration) : ''}
                  {stats?.observation
                    ? ' · ' + stats.observation.width + ' × ' + stats.observation.height + ' 已出画'
                    : ''}
                  {media.preview
                    ? ' · 短于标注时长 ' + describeTime(media.declaredDuration) + '，按片段播放'
                    : ''}
                </p>
              )
            )}
            <p role="status" className="cinema-hint">
              {checking !== undefined
                ? '正在检查第 ' + (checking + 1) + ' 集…'
                : receipt || '检测只检查媒体是否可读。播放时会按选择顺序尝试本集的可用线路。'}
            </p>
          </div>
        </section>
      </section>
      {viewing && playing && (
        <Overlay>
          <Player
            key={viewing.index}
            at={viewing.index}
            resume={viewing.resume}
            transport={api}
            book={book}
            update={update}
            line={viewing.line}
            onPosition={saveProgress}
            change={(i) => startPlaying(i, report[i]?.media?.line ?? episodes[i].preferred ?? 0, 0)}
            exit={() => navigate(-1)}
          />
        </Overlay>
      )}
    </>
  );
}
