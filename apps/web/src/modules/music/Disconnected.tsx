import { useEffect, useState, type ReactNode } from 'react';
import { useStore } from 'zustand';
import { Music2, Pause, Play, RefreshCw, WifiOff } from 'lucide-react';
import { formatTime, trackKey } from './model';
import type { MusicSession } from './session';

// This component is fetched together with the player, before a network loss.
// It has no links to host routes, authentication data or protected catalog pages.
export default function Disconnected({
  session: s,
  retry,
  fallback,
}: {
  session: MusicSession;
  retry: () => void;
  fallback: ReactNode;
}) {
  const local = useStore(s.personal.store, (v) => v.local);
  const offline = useStore(s.personal.store, (v) => v.offline);
  const current = useStore(s.state, (v) => v.current);
  const playing = useStore(s.state, (v) => v.playing);
  const [limit, setLimit] = useState(40);
  const saved = [...local, ...offline];
  useEffect(() => {
    s.setDisconnected(true);
    window.addEventListener('online', retry);
    return () => {
      s.setDisconnected(false);
      window.removeEventListener('online', retry);
    };
  }, [s, retry]);
  if (!saved.length) return fallback;
  const active =
    current && saved.findIndex((t) => trackKey(t) === trackKey(current) && t.version === current.version);
  return (
    <div className="mu-disconnected">
      <main>
        <header>
          <WifiOff size={20} />
          <h1>设备音乐</h1>
          <button onClick={retry}>
            <RefreshCw size={15} />
            重新连接
          </button>
        </header>
        <p>暂时无法连接主机，当前只显示这台设备上的文件和已验证的离线副本。</p>
        {active !== undefined && active >= 0 && <Seek session={s} />}
        {saved.slice(0, limit).map((t, i) => (
          <button
            key={trackKey(t)}
            className="mu-disconnected-item"
            onClick={() => {
              if (active === i) s.toggle();
              else s.playFrom(saved, i);
            }}
          >
            {active === i && playing ? <Pause size={18} /> : <Play size={18} />}
            <span>
              {t.title}
              <small>{t.artist || t.quality}</small>
            </span>
            <Music2 size={18} />
          </button>
        ))}
        {saved.length > limit && <button onClick={() => setLimit(limit + 40)}>显示更多</button>}
      </main>
    </div>
  );
}
function Seek({ session }: { session: MusicSession }) {
  const { duration, time } = useStore(session.clock);
  return (
    <label>
      {formatTime(time)}
      <input
        aria-label="离线播放进度"
        type="range"
        disabled={!duration}
        max={duration || 1}
        value={time}
        step={0.1}
        onChange={(e) => session.seek(Number(e.target.value))}
      />
      {formatTime(duration)}
    </label>
  );
}
