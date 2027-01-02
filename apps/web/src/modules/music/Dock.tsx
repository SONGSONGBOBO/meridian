import type { MusicSession } from './session';
import type { Library } from './model';
import { useStore } from 'zustand';
import { useLocation, useNavigate } from 'react-router-dom';
import { Pause, Play, SkipForward, SkipBack, X, ListMusic, LoaderCircle } from 'lucide-react';
import { Artwork } from './Artwork';
import './music.css';

export default function Dock({ session }: { session: MusicSession; library: Library }) {
  const t = useStore(session.state, (s) => s.current);
  const active = useStore(session.state, (s) => s.playing);
  const busy = useStore(session.state, (s) => !!s.pending || s.waiting);
  const compact = useStore(session.state, (s) => s.compact);
  const navigate = useNavigate(),
    location = useLocation();
  if (!t) return null;
  const here = location.pathname === '/music';
  if (here && !compact) return null;
  const open = (queue: boolean) => {
    session.state.setState({ panel: queue ? 'queue' : 'art' });
    // Only the presentation has a history entry. Browser Back must never
    // recreate the media element, edit the queue or reveal a media URL.
    navigate('/music', { state: compact ? { musicPlayer: here ? 'layer' : 'arrival' } : null });
  };
  return (
    <div className={'music-dock-frame' + (here ? ' in-music' : '')}>
      <section className="mu-dock" aria-label="迷你播放器">
        <button
          type="button"
          className="mu-dock-main"
          onClick={() => open(false)}
          aria-label={'打开播放器，' + t.title}
        >
          <Artwork track={t} workspace={session.workspace} />
          <span>
            <b>{t.title}</b>
            <small>{t.artist || t.album || t.quality}</small>
          </span>
        </button>
        <button className="mu-dock-prev" aria-label="上一首" onClick={() => void session.advance(-1)}>
          <SkipBack size={20} fill="currentColor" />
        </button>
        <button aria-label={busy ? '取消准备' : active ? '暂停' : '播放'} onClick={session.toggle}>
          {busy ? (
            <LoaderCircle className="animate-spin" size={22} />
          ) : active ? (
            <Pause size={22} fill="currentColor" />
          ) : (
            <Play size={22} fill="currentColor" />
          )}
        </button>
        <button aria-label="下一首" onClick={() => void session.advance(1)}>
          <SkipForward size={21} fill="currentColor" />
        </button>
        <button aria-label="查看队列" onClick={() => open(true)}>
          <ListMusic size={20} />
        </button>
        <button className="mu-dock-close" aria-label="停止并关闭音乐" onClick={() => session.close()}>
          <X size={17} />
        </button>
        <DockProgress session={session} />
      </section>
    </div>
  );
}
function DockProgress({ session }: { session: MusicSession }) {
  const ratio = useStore(session.clock, (c) => (c.duration ? Math.min(1, c.time / c.duration) : 0));
  return <span className="mu-dock-progress" style={{ transform: 'scaleX(' + ratio + ')' }} />;
}
