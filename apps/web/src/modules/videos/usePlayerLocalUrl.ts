import { useEffect, useState } from 'react';

export interface PlayerLocalUrlState {
  url: string | null;
  error: string | null;
}

interface StoredLocalUrl extends PlayerLocalUrlState {
  file: File | null;
}

export function usePlayerLocalUrl(file: File | null | undefined): PlayerLocalUrlState {
  const target = file ?? null;
  const [stored, setStored] = useState<StoredLocalUrl>({
    file: null,
    url: null,
    error: null,
  });

  useEffect(() => {
    if (!target) {
      setStored({ file: null, url: null, error: null });
      return;
    }
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      setStored({ file: target, url: null, error: '当前环境不支持播放本机临时文件。' });
      return;
    }
    let objectUrl: string | null = null;
    try {
      objectUrl = URL.createObjectURL(target);
    } catch {
      setStored({ file: target, url: null, error: '无法读取这个本机临时文件，请重新选择。' });
      return;
    }
    setStored({ file: target, url: objectUrl, error: null });
    return () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [target]);

  if (stored.file !== target) return { url: null, error: null };
  return { url: stored.url, error: stored.error };
}
