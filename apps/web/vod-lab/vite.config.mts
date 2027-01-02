import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  root: import.meta.dirname,
  publicDir: false,
  plugins: [react(), tailwindcss()],
  define: {
    __VIDEOS__: true,
    __DOWNLOADS__: false,
    __LIBRARY__: false,
    __CLIPBOARD__: false,
    __MUSIC__: false,
    __BOOKS__: false,
    __VISION__: false,
    __MAIL__: false,
  },
  build: {
    outDir: resolve(import.meta.dirname, '../../../.scratch/vod-lab/Meridian-VOD/web'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
  },
});
