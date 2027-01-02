import { createHash } from 'node:crypto';
import { defineConfig } from 'vite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { featuresFor, optionalFeatures, uiFeatures } from '../../scripts/release-options.mjs';
import {
  VISION_PROFILES,
  isVisionProfile,
  parseVisionProfile,
  visionPanelsFor,
} from './src/modules/vision/profile.ts';

const selection = process.env.MERIDIAN_PACKAGE_FEATURES
  ?? (process.env.MERIDIAN_DEV_VISION === '1' ? 'vision' : undefined);
const features = featuresFor(selection);
const standaloneVision = Boolean(selection)
  && features.length === 1
  && features[0] === 'vision';
const regularWebBuild = !selection;
const rawVisionProfile = process.env.MERIDIAN_VISION_PROFILE?.trim();
if (rawVisionProfile && !isVisionProfile(rawVisionProfile)) {
  throw new Error(
    `MERIDIAN_VISION_PROFILE 无效「${rawVisionProfile}」，可选 ${VISION_PROFILES.join(', ')}`,
  );
}
const visionProfile = parseVisionProfile(rawVisionProfile);
const visionPanels = visionPanelsFor(visionProfile);

const visionPanelModules = [
  {
    panel: 'recognize',
    source: './identity/ProfilePanel',
    exportName: 'ProfilePanel',
    virtualId: '\0meridian-vision-disabled-identity',
  },
  {
    panel: visionPanels.includes('annotate') ? 'recognize' : 'annotate',
    source: './capture/CapturePanel',
    exportName: 'CapturePanel',
    virtualId: '\0meridian-vision-disabled-capture',
  },
  {
    panel: 'annotate',
    source: './annotation/AnnotationWorkspace',
    exportName: 'AnnotationWorkspace',
    virtualId: '\0meridian-vision-disabled-annotate',
  },
  {
    panel: 'train',
    source: './training/TrainingPanel',
    exportName: 'TrainingPanel',
    virtualId: '\0meridian-vision-disabled-train',
  },
  {
    panel: 'recognize',
    source: './recognition/RecognitionPanel',
    exportName: 'RecognitionPanel',
    virtualId: '\0meridian-vision-disabled-recognize',
  },
] as const;

function visionProfilePrunePlugin() {
  return {
    name: 'vision-profile-prune',
    enforce: 'pre' as const,
    resolveId(source: string, importer?: string) {
      if (!importer) return null;
      const normalizedImporter = importer.split('?')[0].replace(/\\/g, '/');
      if (!normalizedImporter.endsWith('/modules/vision/VisionPage.tsx')) return null;
      const entry = visionPanelModules.find(
        (item) => item.source === source && !visionPanels.includes(item.panel),
      );
      return entry?.virtualId ?? null;
    },
    load(id: string) {
      const entry = visionPanelModules.find((item) => item.virtualId === id);
      return entry ? `export const ${entry.exportName} = () => null;` : null;
    },
  };
}

function standaloneIndexHtml(html: string): string {
  const replacements: [string, string][] = [
    ['src="/src/main.tsx"', 'src="/src/vision-main.tsx"'],
    ['<title>Meridian</title>', '<title>Meridian Vision</title>'],
    ['<div class="boot-title">Meridian</div>', '<div class="boot-title">Meridian Vision</div>'],
  ];
  let result = html;
  for (const [from, to] of replacements) {
    if (!result.includes(from)) {
      throw new Error(`index.html 中未找到 ${from}`);
    }
    result = result.replace(from, to);
  }
  const description = /<meta\s+name="description"\s+content="[^"]*"\s*\/>/;
  if (!description.test(result)) {
    throw new Error('index.html 中未找到 description meta');
  }
  return result.replace(
    description,
    '<meta name="description" content="Meridian Vision — 本机离线视觉标注、训练与识别。" />',
  );
}

export default defineConfig({
  plugins: [visionProfilePrunePlugin(), react(), tailwindcss(), standaloneVision && {
    name: 'vision-standalone-entry',
    transformIndexHtml: {
      order: 'pre',
      handler: standaloneIndexHtml,
    },
  }, selection && {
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
    name:'local-books-offline',
    apply:'build',
    enforce:'post',
    generateBundle: {order:'post',handler(_,bundle){
      const files=new Set<string>(['books/offline/index.html']);
      const add=(file:string)=>{
        if(files.has(file))return;
        const item=bundle[file];
        if(!item)return;
        files.add(file);
        if(item.type!=='chunk')return;
        for(const child of item.imports)add(child);
        for(const style of item.viteMetadata?.importedCss??[])add(style);
        for(const asset of item.viteMetadata?.importedAssets??[])add(asset);
      };
      const main=Object.values(bundle).find(x=>x.type==='chunk'&&x.isEntry&&x.name==='offline');
      if(!main)throw new Error('Missing offline library entry');
      add(main.fileName);
      const html=bundle['books/offline/index.html'];
      if(html?.type==='asset')for(const match of String(html.source).matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g))add(match[1]);
      const routes=[...files].map(f=>'/'+f).sort();
      const script=readFileSync(join(import.meta.dirname,'books/offline/worker.js'),'utf8');
      const build=createHash('sha256').update(JSON.stringify(routes)).update(html?.type==='asset'?String(html.source):'').update(script).digest('hex').slice(0,16);
      this.emitFile({type:'asset',fileName:'books/offline/sw.js',source:'const BUILD='+JSON.stringify(build)+', FILES='+JSON.stringify(routes)+';\n'+script});
    }}
  },features.includes('books') && {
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
  define: {
    ...Object.fromEntries(optionalFeatures.map((name: string) => [
      '__' + name.toUpperCase() + '__', features.includes(name),
    ])),
    __VISION__: regularWebBuild || features.includes('vision'),
    __VISION_PROFILE__: JSON.stringify(visionProfile),
    __VISION_ANNOTATE__: visionPanels.includes('annotate'),
    __VISION_TRAIN__: visionPanels.includes('train'),
    __VISION_RECOGNIZE__: visionPanels.includes('recognize'),
  },
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:19001',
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
      ...(features.includes('books')?{input:{index:join(import.meta.dirname,'index.html'),offline:join(import.meta.dirname,'books/offline/index.html')}}:{}),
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
