import { memo, useState } from 'react';
import { Music2 } from 'lucide-react';
import { musicApi } from './api';
import { type Track } from './model';
import sunset from './art/horizon.webp';
import blue from './art/echo.webp';
import forest from './art/forest.webp';
import flower from './art/bloom.webp';

export const sleeves = [sunset, forest, blue, flower];
const colors = ['#ac433c', '#387870', '#3754a7', '#c05531', '#70488b', '#4e6379', '#824660'];
function hash(text: string) {
  let n = 0;
  for (let i = 0; i < text.length; i++) n = (Math.imul(n, 31) + text.charCodeAt(i)) >>> 0;
  return n;
}
export function tint(t?: Track) {
  return t ? colors[hash(t.album || t.artist || t.title) % colors.length] : colors[0];
}
function average(img: HTMLImageElement) {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 6;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(img, 0, 0, 6, 6);
    const rgba = ctx.getImageData(0, 0, 6, 6).data;
    let r = 0,
      g = 0,
      b = 0,
      sum = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      const w =
        (1 + Math.max(rgba[i], rgba[i + 1], rgba[i + 2]) - Math.min(rgba[i], rgba[i + 1], rgba[i + 2])) *
        rgba[i + 3];
      r += w * rgba[i];
      g += w * rgba[i + 1];
      b += w * rgba[i + 2];
      sum += w;
    }
    if (sum > 0) {
      // The overlay text stays white even above a very bright album cover.
      const rgb = [r, g, b].map((v) => v / sum);
      const linear = (v: number) => (v <= 10.31 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
      let scale = 1;
      while (
        0.2126 * linear(rgb[0] * scale) + 0.7152 * linear(rgb[1] * scale) + 0.0722 * linear(rgb[2] * scale) >
        0.14
      )
        scale *= 0.94;
      return 'rgb(' + rgb.map((v) => Math.round(v * scale)).join(',') + ')';
    }
  } catch {
    /* a cross-origin cover can still be displayed */
  }
}
export const Artwork = memo(function Artwork({
  track: t,
  workspace,
  large = false,
  palette,
}: {
  track?: Track;
  workspace: string;
  large?: boolean;
  palette?: (value: string) => void;
}) {
  const [failed, setFailed] = useState('');
  const [ready, setReady] = useState('');
  const url = t ? t.picture || (t.cover ? musicApi.media(t, workspace, 'cover', large ? 640 : 144) : '') : sunset;
  const color = tint(t);
  return (
    <span className={'mu-art' + (large ? ' mu-art-lg' : '')} style={{ backgroundColor: color }} aria-hidden="true">
      {(!url || ready !== url) && (
        <span className="mu-missing">
          <span />
          <Music2 strokeWidth={1.5} />
        </span>
      )}
      {url && url !== failed && (
        <img
          key={url}
          alt=""
          draggable={false}
          decoding="async"
          crossOrigin={large && t?.cover ? 'anonymous' : undefined}
          loading={large ? 'eager' : 'lazy'}
          src={url}
          style={{ position: 'absolute', inset: 0, opacity: ready === url ? 1 : 0 }}
          onError={() => setFailed(url)}
          onLoad={(e) => {
            setReady(url);
            if (large && palette) {
              const c = average(e.currentTarget);
              if (c) palette(c);
            }
          }}
        />
      )}
    </span>
  );
});
