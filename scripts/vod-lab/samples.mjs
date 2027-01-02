// Original A/V calibration material. The centre marker and the short,
// non-musical test pulse occur together every second.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';

export function samples(dir) {
  mkdirSync(dir, { recursive: true });
  function run(...args) {
    execFileSync(
      process.env.MERIDIAN_FFMPEG || 'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-threads',
        '2',
        '-filter_threads',
        '1',
        ...args,
      ],
      { cwd: dir, windowsHide: true, timeout: 90_000, stdio: 'inherit' },
    );
  }
  run(
    '-f',
    'lavfi',
    '-i',
    "testsrc2=s=640x360:r=25:d=10,drawbox=x=280:y=140:w=80:h=80:color=white:t=fill:enable='lt(mod(t,1),0.12)'",
    '-f',
    'lavfi',
    '-i',
    'aevalsrc=0.05*sin(2*PI*660*t)*lt(mod(t\\,1)\\,0.12):s=48000:d=10',
    '-c:v',
    'libx264',
    '-profile:v',
    'main',
    '-level',
    '3.0',
    '-preset',
    'veryfast',
    '-pix_fmt',
    'yuv420p',
    '-threads',
    '2',
    '-bf',
    '0',
    '-g',
    '25',
    '-sc_threshold',
    '0',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-movflags',
    '+faststart',
    'intro.mp4',
  );
  run(
    '-i',
    'intro.mp4',
    '-c',
    'copy',
    '-f',
    'hls',
    '-hls_time',
    '2',
    '-hls_playlist_type',
    'vod',
    '-hls_segment_filename',
    'clip%02d.ts',
    'main.m3u8',
  );
  writeFileSync(
    dir + '/master.m3u8',
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1600000,RESOLUTION=640x360\nmain.m3u8\n',
  );
  const flags = '+dash+global_sidx+empty_moov+default_base_moof';
  run('-i', 'intro.mp4', '-an', '-c:v', 'copy', '-movflags', flags + '+frag_keyframe', 'video.mp4');
  run(
    '-i',
    'intro.mp4',
    '-vn',
    '-c:a',
    'copy',
    '-movflags',
    flags,
    '-frag_duration',
    '1450000',
    'audio.mp4',
  );
}
