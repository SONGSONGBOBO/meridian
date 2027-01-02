import { createContext, useContext } from 'react';
import type { SystemInfo } from '../../lib/types';
import { type Library, type Track, type Matches, type Source, type Browse, trackKey } from './model';
import type { MusicSession } from './session';

export type Area = 'discover' | 'library' | 'downloads';
export type Section =
  | 'all'
  | 'device'
  | 'host'
  | 'albums'
  | 'artists'
  | 'folders'
  | 'liked'
  | 'recent'
  | 'playlists'
  | 'offline'
  | 'archive';
export type Drawer =
  | { kind: 'import' | 'sources' }
  | { kind: 'handoff'; track?: Track }
  | { kind: 'site'; source?: Source }
  | { kind: 'options'; match: Matches }
  | { kind: 'collection'; name: string; subtitle?: string; group?: Browse; items?: Track[]; playlist?: string }
  | { kind: 'list'; items: Track[]; edit?: string }
  | { kind: 'save'; items: Track[] }
  | { kind: 'confirm'; title: string; hint: string; run: () => void };

export interface View {
  session: MusicSession;
  library: Library;
  system: SystemInfo;
  source: string;
  open: (panel: Drawer) => void;
  close: () => void;
  closePlayer: () => void;
  reset: () => void;
  go: (area: Area, section?: Section) => void;
  site: (source: string) => void;
  files: (directory?: boolean) => void;
  chooseFolder: () => void;
  refresh: () => void;
  downloads: boolean;
  hostWrite: boolean;
}
export const MusicView = createContext<View | null>(null);
export function useView() {
  return useContext(MusicView)!;
}
export function detail(t: Track): Drawer {
  return { kind: 'options', match: { key: trackKey(t), track: t, copies: [t] } };
}
export function useDownloadable(t: Track) {
  const { downloads, library } = useView();
  return (
    downloads &&
    t.downloadable &&
    t.source !== 'device' &&
    (t.source === 'host' ||
      t.source === 'file' ||
      library.sources.some((s) => s.id === t.source && s.enabled && s.downloads && !s.needsKey))
  );
}
