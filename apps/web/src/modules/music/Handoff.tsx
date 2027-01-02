import { useEffect, useRef, useState } from 'react';
import { Copy, MonitorSmartphone, Play } from 'lucide-react';
import { toast } from 'sonner';
import { errorMessage, request } from '../../lib/http';
import { type Track, trackKey, formatTime } from './model';
import { useView } from './ui';
import { Artwork } from './Artwork';
import { Fault, Busy } from './SongList';

type Code = { code: string; ticket: string };
type Result = { track: Track; receipt: string; position: number };
const handoff = <T,>(action: string, params: object, signal?: AbortSignal) =>
  request<T>('/api/music/handoff', { method: 'POST', body: { action, ...params }, signal });

export default function Handoff({ track }: { track?: Track }) {
  return track ? <Offer track={track} /> : <Receive />;
}
function Offer({ track }: { track: Track }) {
  const { session, reset } = useView();
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [generation, setGeneration] = useState(0);
  const [finished, done] = useState(false);
  const [seconds, setSeconds] = useState(120);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    let ticket: Code | undefined,
      timeout = 0,
      timer = 0,
      started = Date.now();
    const discard = () => {
      if (ticket) void handoff('cancel', ticket).catch(() => {});
      ticket = undefined;
    };
    const active = () => {
      const current = session.state.getState().current;
      return current && trackKey(current) === trackKey(track) && current.version === track.version;
    };
    async function check() {
      if (!ticket || abort.signal.aborted) return;
      try {
        if (!active()) {
          discard();
          setError('当前歌曲已变更，请从正在播放的歌曲重新发起。');
          return;
        }
        const r = await handoff<{ done: boolean }>('status', ticket, abort.signal);
        if (abort.signal.aborted) return;
        if (r.done) {
          clearInterval(timer);
          if (active()) session.pause();
          done(true);
          discard();
          return;
        }
        timeout = window.setTimeout(check, 1200);
      } catch (e) {
        if (!abort.signal.aborted) {
          setError(errorMessage(e));
          discard();
        }
      }
    }
    async function prepare() {
      try {
        const state = session.state.getState();
        if (!active()) throw new Error('请从正在播放的歌曲重新发起');
        const { id, source, version } = track;
        setPending(true);
        setCode('');
        setError('');
        setSeconds(120);
        const position = session.clock.getState().time;
        started = Date.now();
        ticket = await handoff<Code>(
          'offer',
          { source, id, version, position, rate: state.playing ? state.rate : 0 },
          abort.signal,
        );
        if (abort.signal.aborted) {
          discard();
          return;
        }
        setCode(ticket.code);
        timer = window.setInterval(() => {
          const remaining = Math.max(0, 120 - Math.floor((Date.now() - started) / 1000));
          setSeconds(remaining);
          if (!remaining) {
            clearInterval(timer);
            clearTimeout(timeout);
            discard();
            setError('接力码已过期');
          }
        }, 1000);
        timeout = window.setTimeout(check, 1200);
      } catch (e) {
        if (!abort.signal.aborted) setError(errorMessage(e));
      } finally {
        if (!abort.signal.aborted) setPending(false);
      }
    }
    void prepare();
    return () => {
      abort.abort();
      clearTimeout(timeout);
      clearInterval(timer);
      discard();
    };
  }, [session, track, generation]);
  return (
    <>
      <div className="mu-summary">
        <Artwork track={track} workspace={session.workspace} />
        <span>
          <b>{track.title}</b>
          <small>{track.artist}</small>
        </span>
      </div>
      {pending ? (
        <Busy text="准备继续播放…" />
      ) : finished ? (
        <>
          <p>已在另一台设备开始播放。</p>
          <button className="mu-primary" onClick={reset}>
            完成
          </button>
        </>
      ) : error ? (
        <Fault message={error} retry={() => setGeneration((v) => v + 1)} />
      ) : (
        code && (
          <>
            <div className="mu-code">
              <span>一次性接力码</span>
              <b>
                {code.slice(0, 5)} {code.slice(5)}
              </b>
              <small>{seconds} 秒内有效</small>
            </div>
            <p className="mu-note">
              在同一主机已授权的另一台设备，打开音乐右上角的加号，选择“接收播放”。对方成功开始播放后，这里才会暂停。关闭面板可取消等待。
            </p>
            {navigator.clipboard && (
              <button
                className="mu-secondary"
                onClick={() =>
                  void navigator.clipboard
                    .writeText(code)
                    .then(() => toast('已复制'))
                    .catch(() => toast('请手动抄录接力码'))
                }
              >
                <Copy size={16} />
                复制接力码
              </button>
            )}
          </>
        )
      )}
    </>
  );
}
function Receive() {
  const { session, reset } = useView();
  const [code, setCode] = useState('');
  const [data, setData] = useState<Result>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (!data) {
        const r = await handoff<Result>('receive', { code });
        if (active.current) setData(r);
      } else {
        const ok = await session.continueOnDevice(data.track, data.position);
        if (!ok) throw new Error('接收设备播放失败，原设备可继续播放。');
        try {
          await handoff('confirm', { code, receipt: data.receipt });
        } catch {
          toast.warning('已开始播放，但未能通知原设备暂停');
        }
        if (active.current) reset();
      }
    } catch (e) {
      if (active.current) setError(errorMessage(e));
    } finally {
      if (active.current) setBusy(false);
    }
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {data ? (
        <div className="mu-summary">
          <Artwork track={data.track} workspace={session.workspace} />
          <span>
            <b>{data.track.title}</b>
            <small>
              {data.track.artist} · 从 {formatTime(data.position)} 继续
            </small>
          </span>
        </div>
      ) : (
        <>
          <p className="mu-note">
            在另一台设备的播放设置中选择“在其他设备继续”，输入对方显示的接力码。只接收当前歌曲和进度。
          </p>
          <label className="mu-field">
            接力码
            <input
              autoComplete="off"
              placeholder="10 位数字和字母"
              value={code}
              onChange={(e) =>
                setCode(
                  e.target.value
                    .replace(/[^a-fA-F0-9]/g, '')
                    .toUpperCase()
                    .slice(0, 10),
                )
              }
            />
          </label>
        </>
      )}
      {error && <Fault message={error} />}
      <button className="mu-primary" disabled={code.length !== 10 || busy}>
        {data ? <Play size={16} fill="currentColor" /> : <MonitorSmartphone size={17} />}
        {busy ? '请稍候…' : data ? '在这台设备播放' : '读取歌曲'}
      </button>
    </form>
  );
}
