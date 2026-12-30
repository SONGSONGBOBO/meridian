import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, api } from '../../lib/api';
import {
  MAX_SUBTITLE_BYTES,
  isAbortError,
  sanitizeSubtitlePaths,
  subtitleToWebVtt,
  watchErrorMessage,
  watchSubtitleLabel,
  watchSubtitleLanguage,
} from './WatchUtils';

export interface PlayerSubtitleTrack {
  url: string;
  label: string;
  lang: string;
  index: number;
}

export interface PlayerSubtitlesController {
  paths: string[];
  selectedIndex: number | null;
  loading: boolean;
  error: string | null;
  track: PlayerSubtitleTrack | null;
  setSelectedIndex: (index: number | null) => void;
}

function subtitleTooLarge(): ApiError {
  return new ApiError('字幕文件超过大小限制，无法在播放器中加载。', 413, 'subtitle_too_large');
}

async function readBoundedText(response: Response, signal: AbortSignal): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_SUBTITLE_BYTES) throw subtitleTooLarge();

  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_SUBTITLE_BYTES) throw subtitleTooLarge();
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SUBTITLE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw subtitleTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(bytes);
}

async function fetchSubtitleText(path: string, signal: AbortSignal): Promise<string> {
  let response: Response;
  try {
    response = await fetch(api.files.rawUrl(path), {
      signal,
      headers: { Accept: 'text/vtt,text/plain,*/*' },
    });
  } catch (caught) {
    if (isAbortError(caught)) throw caught;
    throw new ApiError('无法连接 Meridian Core，请检查网络后重试。', 0, 'network_error');
  }
  if (!response.ok) {
    const status = response.status;
    const message =
      status === 401 || status === 403
        ? '没有读取这个字幕的权限，授权可能已被撤销。'
        : status === 404
          ? '字幕文件不存在，可能已被移动或删除。'
          : watchErrorMessage({ status }, '字幕加载失败，请稍后重试。');
    throw new ApiError(message, status);
  }
  try {
    return await readBoundedText(response, signal);
  } catch (caught) {
    if (isAbortError(caught) || caught instanceof ApiError) throw caught;
    throw new Error('字幕加载中断，请检查网络后重试。');
  }
}

interface SelectionState {
  key: string;
  index: number | null;
}

interface ActiveTrackState {
  key: string;
  index: number;
  track: PlayerSubtitleTrack;
}

export function usePlayerSubtitles(
  pathsInput: readonly string[],
  itemKey: string,
  enabled = true,
): PlayerSubtitlesController {
  const paths = useMemo(() => sanitizeSubtitlePaths(pathsInput), [pathsInput]);
  const sourceKey = `${itemKey}\n${paths.join('\n')}`;
  const [selection, setSelection] = useState<SelectionState>({ key: '', index: null });
  const [loading, setLoading] = useState<{ key: string; index: number } | null>(null);
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  const [active, setActive] = useState<ActiveTrackState | null>(null);

  const selectedIndex =
    selection.key === sourceKey &&
    selection.index !== null &&
    selection.index >= 0 &&
    selection.index < paths.length
      ? selection.index
      : null;

  const setSelectedIndex = useCallback(
    (index: number | null) => {
      setLoading(null);
      setError(null);
      setSelection({
        key: sourceKey,
        index:
          index !== null && index >= 0 && index < paths.length ? index : null,
      });
    },
    [sourceKey, paths.length],
  );

  useEffect(() => {
    if (!enabled || selectedIndex === null || !paths[selectedIndex]) return;
    const path = paths[selectedIndex];
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setLoading({ key: sourceKey, index: selectedIndex });
    setError(null);

    void fetchSubtitleText(path, controller.signal)
      .then((text) => {
        const webvtt = subtitleToWebVtt(text);
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(
          new Blob([webvtt], { type: 'text/vtt;charset=utf-8' }),
        );
        if (controller.signal.aborted) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
          return;
        }
        setActive({
          key: sourceKey,
          index: selectedIndex,
          track: {
            url: objectUrl,
            label: watchSubtitleLabel(path),
            lang: watchSubtitleLanguage(path),
            index: selectedIndex,
          },
        });
      })
      .catch((caught) => {
        if (controller.signal.aborted || isAbortError(caught)) return;
        const message = watchErrorMessage(
          caught,
          '字幕加载失败，请确认文件存在且格式正确。',
        );
        setError({ key: sourceKey, message });
        setSelection((previous) =>
          previous.key === sourceKey && previous.index === selectedIndex
            ? { key: sourceKey, index: null }
            : previous,
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading((previous) =>
            previous?.key === sourceKey && previous.index === selectedIndex
              ? null
              : previous,
          );
        }
      });

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = null;
      }
    };
  }, [enabled, sourceKey, selectedIndex, paths]);

  const track =
    active && active.key === sourceKey && active.index === selectedIndex
      ? active.track
      : null;

  return {
    paths,
    selectedIndex,
    loading: loading?.key === sourceKey && loading.index === selectedIndex,
    error: error?.key === sourceKey ? error.message : null,
    track,
    setSelectedIndex,
  };
}
