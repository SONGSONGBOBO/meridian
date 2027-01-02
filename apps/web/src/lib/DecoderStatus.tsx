import { useEffect, useState, type RefObject } from 'react';
import { getRuntime } from './runtime';

type Decoder = { name: string; kind: 'hardware' | 'software' | 'unknown' };
const unknown = '由系统选择，未报告解码器';

// Ask only while diagnostics are visible. Neither the URL nor a device
// credential is passed through IPC, and a previous tune is never reused.
export function DecoderStatus({ video }: { video: RefObject<HTMLVideoElement | null> }) {
  const [label, setLabel] = useState(unknown);
  useEffect(() => {
    const node = video.current;
    const runtime = getRuntime();
    if (!node || !runtime.desktop || runtime.platform !== 'windows' || !globalThis.crypto?.subtle) return;
    let closed = false;
    let generation = 0;
    let pending = false;
    const clear = () => { generation++; setLabel(unknown); };
    const sample = async () => {
      if (closed || pending) return;
      const url = node.currentSrc || node.src;
      if (!url || !node.videoWidth) { clear(); return; }
      const marker = generation;
      pending = true;
      try {
        const source = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url))))
          .map(byte => byte.toString(16).padStart(2, '0')).join('');
        const { invoke } = await import('@tauri-apps/api/core');
        const decoder = await invoke<Decoder | null>('video_decoder', { source });
        if (closed || generation !== marker || (node.currentSrc || node.src) !== url) return;
        const kind = decoder?.kind === 'hardware' ? '硬件解码' : decoder?.kind === 'software' ? '软件解码' : '类型未知';
        setLabel(decoder?.name ? kind + ' · ' + decoder.name : unknown);
      } catch {
        if (!closed && generation === marker) setLabel(unknown);
      } finally {
        pending = false;
      }
    };
    node.addEventListener('emptied', clear);
    node.addEventListener('loadstart', clear);
    node.addEventListener('playing', sample);
    void sample();
    const interval = window.setInterval(sample, 1500);
    return () => {
      closed = true;
      window.clearInterval(interval);
      node.removeEventListener('emptied', clear);
      node.removeEventListener('loadstart', clear);
      node.removeEventListener('playing', sample);
    };
  }, [video]);
  return label;
}
