import { defineConfig } from 'vite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { featuresFor, optionalFeatures, uiFeatures } from '../../scripts/release-options.mjs';

const selection = process.env.MERIDIAN_PACKAGE_FEATURES;
const features = featuresFor(selection);

export default defineConfig({
  plugins: [react(), tailwindcss(), selection && {
    name: 'release-public-assets',
    apply: 'build',
    generateBundle() {
      // public/demo contains fixtures for pnpm demo, not application assets.
      this.emitFile({
        type: 'asset',
        fileName: 'favicon.svg',
        source: readFileSync(join(import.meta.dirname, 'public/favicon.svg')),
      });
    },
  }, features.includes('books') && {
    name: 'book-pdf-resources',
    apply: 'build',
    generateBundle() {
      // PDF.js requests only the character maps and fallback fonts it needs.
      for (const dir of ['cmaps', 'standard_fonts']) {
        const base = join(import.meta.dirname, 'node_modules/pdfjs-dist', dir);
        for (const name of readdirSync(base)) {
          this.emitFile({ type: 'asset', fileName: 'pdf-assets/' + dir + '/' + name, source: readFileSync(join(base, name)) });
        }
      }
    },
  }],
  define: Object.fromEntries(optionalFeatures.map((name: string) => [
    '__' + name.toUpperCase() + '__', features.includes(name),
  ])),
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:9001',
        changeOrigin: false,
      },
    },
  },
  build: {
    ...(selection && {
      outDir: '../../.scratch/package-web/' + uiFeatures(features).join('-'),
      emptyOutDir: true,
      copyPublicDir: false,
    }),
    target: 'es2022',
    sourcemap: false,
    // Keep stable dependencies cacheable across UI changes.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react-runtime', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
          ],
        },
      },
    },
  },
});
