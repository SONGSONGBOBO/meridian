import { defineConfig } from 'vite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss(), {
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
