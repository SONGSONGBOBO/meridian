import { apiFailure, retryable, type Failure } from './health.ts';
import { ticketPath } from './policy.ts';
import type { PlayRequest, Ticket } from './types';
import type { VideoQuality } from '../videos/frameQuality';

export interface PlaybackInfo {
  state: 'loading' | 'blocked' | 'playing' | 'buffering' | 'paused' | 'ended' | 'failed';
  attempt: number;
  request: PlayRequest;
  issue?: Failure;
  mode?: string;
  encoder?: string;
  engine?: string;
  quality?: VideoQuality;
  position?: number;
  firstFrameMs?: number;
  start?: number;
  end?: number;
}

export interface MediaControl {
  toggle: () => void;
  close: () => void;
}

interface Setup {
  queue: PlayRequest[];
  play: (body: PlayRequest, signal: AbortSignal) => Promise<Ticket>;
  release: (sessionId: string) => Promise<unknown>;
  attach: (
    ticket: Ticket, request: PlayRequest,
    update: (status: Partial<PlaybackInfo>) => void, fail: (failure: Failure) => void,
  ) => MediaControl;
  changed: (info: PlaybackInfo) => void;
  retryDelay?: number;
}

// Each tune has one owner. An obsolete response must still return its ticket,
// but can no longer change the video or schedule a retry.
export function openSession({ queue, play, release, attach, changed, retryDelay = 400 }: Setup): MediaControl {
  let closed = false;
  let media: MediaControl | undefined;
  let dispose: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = (ticket: Ticket) => {
    if (ticket.sessionId) void release(ticket.sessionId).catch(() => {});
  };

  function attempt(index: number, issue?: Failure) {
    const request = queue[index];
    if (!request || closed) return;
    let info: PlaybackInfo = { state: 'loading', attempt: index + 1, request, issue };
    let active = true;
    let ticket: Ticket | undefined;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 40_000);
    const update = (patch: Partial<PlaybackInfo>) => {
      if (!active || closed) return;
      info = { ...info, ...patch };
      changed(info);
    };
    dispose = () => {
      if (!active) return;
      active = false;
      media?.close();
      media = undefined;
      if (ticket) stop(ticket);
      // Allow in-flight issuance to finish so a late ticket can be returned.
      // The timeout bounds a host that never responds.
    };
    const fail = (reason: Failure) => {
      if (!active || closed) return;
      dispose?.();
      if (!retryable(reason) || index + 1 >= queue.length) {
        changed({ ...info, state: 'failed', issue: reason });
        return;
      }
      changed({ ...info, state: 'loading', issue: reason });
      timer = setTimeout(() => attempt(index + 1, reason), retryDelay);
    };

    update({});
    void play(request, controller.signal).then(value => {
      if (!active || closed) {
        stop(value);
        return;
      }
      ticket = value;
      if (!ticketPath(ticket)) return fail('ticket');
      update({ mode: ticket.mode, encoder: ticket.encoder });
      const control = attach(ticket, request, update, fail);
      if (active) media = control;
      else control.close();
    }).catch(error => fail(apiFailure(error))).finally(() => clearTimeout(timeout));
  }

  attempt(0);
  return {
    toggle() { media?.toggle(); },
    close() {
      closed = true;
      clearTimeout(timer);
      dispose?.();
    },
  };
}
