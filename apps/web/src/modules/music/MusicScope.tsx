import { createContext, lazy, Suspense, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation } from 'react-router-dom';
import type { SystemInfo } from '../../lib/types';
import type { MusicSession } from './session';
import type { Library, Job } from './model';
import { usePersonal } from '../groups/personal/usePersonal';

type Scope = { jobs: number; session?: MusicSession; library?: Library; error: unknown; retry: () => void };
const Context = createContext<Scope>({ jobs: 0, error: null, retry: () => {} });
export const useMusic = () => useContext(Context);
const Dock = __MUSIC__ ? lazy(() => import('./Dock')) : null;

// A lightweight boundary survives AppShell, /watch and /books/:id. The audio
// code, event handlers and HTTP requests are loaded only after visiting Music.
export interface OfflineFallback {
  retry: () => void;
  fallback: ReactNode;
}
export function MusicScope({
  system,
  children,
  offline,
}: {
  system: SystemInfo;
  children: ReactNode;
  offline?: OfflineFallback;
}) {
  const client = useQueryClient();
  const loc = useLocation();
  const profile = usePersonal();
  const [visited, setVisited] = useState(false);
  const [session, setSession] = useState<MusicSession>();
  const [Offline, setOffline] = useState<typeof import('./Disconnected').default>();
  const [issue, setIssue] = useState<unknown>();
  const alive = useRef<MusicSession | null>(null);
  const enabled = !offline && (loc.pathname === '/music' || visited);
  useEffect(() => {
    if (!visited && loc.pathname === '/music') setVisited(true);
  }, [loc.pathname, visited]);
  const status = useQuery({
    queryKey: ['music', system.workspaceId, 'library'],
    enabled,
    queryFn: async ({ signal }) => (await import('./api')).musicApi.library(signal),
    refetchInterval: (q) => (q.state.data?.scan.running ? 1000 : false),
    staleTime: 15000,
    gcTime: 0,
    retry: false,
  });
  const data = status.data;
  const canCount = Boolean(
    enabled &&
    __DOWNLOADS__ &&
    data?.downloads &&
    session &&
    system.permissions?.downloads !== false &&
    system.permissions?.write !== false,
  );
  const jobs = useQuery({
    queryKey: ['music-jobs', system.workspaceId, session?.scope],
    enabled: canCount,
    queryFn: async ({ signal }) => (await import('./api')).jobsApi!.list(signal),
    select: (rows: Job[]) =>
      rows.filter((j) => j.state === 'running' || j.state === 'saving' || j.state === 'queued').length,
    refetchInterval: (q) =>
      q.state.data?.some((j) => ['running', 'queued', 'saving'].includes(j.state)) ? 10000 : false,
    retry: false,
    staleTime: 5000,
  });
  const binding = profile.me?.bindingId;
  const identity = data && !profile.waiting ? JSON.stringify([data.collection.key, data.device, data.admin, binding]) : '';
  useEffect(() => {
    if (profile.data && session?.binding === binding) session?.personal.match();
  }, [session, binding, profile.data, profile.version]);
  useEffect(() => {
    if (!identity || !data) return;
    let cancelled = false;
    void Promise.all([import('./session'), import('./Disconnected')])
      .then(([{ MusicSession }, panel]) => {
        if (cancelled) return;
        const runtime = new MusicSession(system, data,
          profile.data && binding ? { data: profile.data, binding } : undefined);
        setOffline(() => panel.default);
        alive.current = runtime;
        setSession(runtime);
      })
      .catch((err) => {
        if (!cancelled) setIssue(err);
      });
    return () => {
      cancelled = true;
      alive.current?.dispose();
      alive.current = null;
      for (const family of ['music-station', 'music-jobs', 'music-lyrics'])
        client.removeQueries({ queryKey: [family], type: 'inactive' });
      setSession(undefined);
    };
    // Authorization is scoped by identity. Metadata refreshes must not recreate audio.
  }, [identity, system.workspaceId, profile.data]);
  return (
    <Context.Provider
      value={{
        session: !profile.waiting && session?.binding === binding ? session : undefined,
        jobs: canCount ? jobs.data || 0 : 0,
        library: data,
        error: issue || status.error || (profile.waiting && profile.message ? new Error(profile.message) : undefined),
        retry: () => {
          if (issue) window.location.reload();
          else void status.refetch();
        },
      }}
    >
      {offline ? Offline && session && !profile.waiting && session.binding === binding
        ? <Offline session={session} {...offline} /> : offline.fallback : children}
    </Context.Provider>
  );
}

export function MusicDock() {
  const { session, library } = useMusic();
  if (!session || !library || !Dock) return null;
  return (
    <Suspense fallback={null}>
      <Dock session={session} library={library} />
    </Suspense>
  );
}
