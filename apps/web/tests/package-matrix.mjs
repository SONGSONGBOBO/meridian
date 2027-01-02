// Build in memory to keep ordinary dev and release assets untouched.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { optInUiFeatures, optionalFeatures } from '../../../scripts/release-options.mjs';
import { VISION_PROFILE_NAMES } from '../../../scripts/vision-profiles.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
delete process.env.MERIDIAN_VISION_PROFILE;
const uiFeatures = [...optionalFeatures, ...optInUiFeatures];
const pages = {
  music: ['MusicPage'],
  mail: ['MailPage'],
  books: ['BooksPage'],
  library: ['LibraryPage'],
  downloads: ['DownloadsPage'],
  clipboard: ['ClipboardPage'],
  videos: ['VideosPage', 'WatchPage', 'LivePage', 'OnlineVideos'],
  vision: ['VisionPage'],
};
const endpoints = {
  music: ['/api/music/'],
  books: ['/api/books'],
  library: ['/api/library'],
  downloads: ['/api/downloads'],
  clipboard: ['/api/clipboard'],
  videos: ['/api/media/videos', '/api/media/folder', '/api/live/', '/api/vod/'],
  vision: ['/api/vision'],
};

for (let mask = 0; mask < 2 ** uiFeatures.length; mask++) {
  const enabled = uiFeatures.filter((_, i) => mask & (1 << i));
  const selection = ['files', ...enabled].join(',');
  process.env.MERIDIAN_PACKAGE_FEATURES = selection;
  const result = await build({ root, logLevel: 'error', build: { write: false } });
  const items = [result].flat().flatMap(output => output.output);
  const names = items.map(item => item.fileName);
  const js = items.filter(item => item.type === 'chunk').map(item => item.code).join('');
  for (const [feature, featurePages] of Object.entries(pages)) {
    for (const page of featurePages) {
      assert.equal(names.some(name => name.includes(page + '-')), enabled.includes(feature), selection + ' ' + page);
    }
  }
  for (const [feature, featureEndpoints] of Object.entries(endpoints)) {
    for (const endpoint of featureEndpoints) {
      assert.equal(js.includes(endpoint), enabled.includes(feature), selection + ' ' + endpoint);
    }
  }
  const mediaIndexEnabled = enabled.includes('library') || enabled.includes('videos');
  for (const endpoint of ['/api/media/sources', '/api/media/index']) {
    assert.equal(js.includes(endpoint), mediaIndexEnabled, selection + ' ' + endpoint);
  }
  assert.equal(
    js.includes('保存并扫描'),
    mediaIndexEnabled,
    selection + ' media source settings',
  );
  assert.equal(names.some(name => name.includes('pdf.worker')), enabled.includes('books'));
  assert.equal(names.some(name => name.startsWith('pdf-assets/')), enabled.includes('books'));
  for (const file of ['books/offline/index.html', 'books/offline/sw.js']) {
    assert.equal(names.includes(file), enabled.includes('books'), selection + ' ' + file);
  }
  if (enabled.includes('books')) {
    const worker = items.find(item => item.fileName === 'books/offline/sw.js');
    const files = JSON.parse(String(worker.source).match(/FILES=(\[[^;]+\]);/)[1]);
    assert.ok(files.includes('/books/offline/index.html'));
    assert.ok(files.every(path => names.includes(path.slice(1)) &&
      (path.startsWith('/assets/') || path === '/books/offline/index.html')));
    assert.ok(!files.some(path => /(?:pdf\.worker|\/api\/|VisionPage|MusicPage|FilesPage|WatchPage)/.test(path)));
  }
  assert.equal(names.some(name => name.includes('QuickClipboardDialog')), enabled.includes('clipboard'));
  assert.ok(names.includes('favicon.svg'));
  assert.ok(names.some(name => name.includes('hash.worker-')), selection + ' upload worker');
  assert.ok(!names.some(name => name.startsWith('demo/')));
  console.log(selection, 'OK');
}

process.env.MERIDIAN_PACKAGE_FEATURES = 'vision';
const standalone = await build({ root, logLevel: 'error', build: { write: false } });
const standaloneItems = [standalone].flat().flatMap(output => output.output);
const standaloneNames = standaloneItems.map(item => item.fileName);
const standaloneJs = standaloneItems
  .filter(item => item.type === 'chunk')
  .map(item => item.code)
  .join('');
assert.ok(standaloneNames.includes('index.html'), 'standalone index.html');
const standaloneHtmlItem = standaloneItems.find(item => item.fileName === 'index.html');
assert.ok(standaloneHtmlItem && 'source' in standaloneHtmlItem, 'standalone HTML asset');
const standaloneHtml = typeof standaloneHtmlItem.source === 'string'
  ? standaloneHtmlItem.source
  : Buffer.from(standaloneHtmlItem.source).toString('utf8');
assert.match(standaloneHtml, /<title>Meridian Vision<\/title>/);
assert.match(standaloneHtml, /Meridian Vision — 本机离线视觉标注、训练与识别。/);
assert.match(standaloneHtml, /class="boot-title"[^>]*>Meridian Vision</);
assert.doesNotMatch(standaloneHtml, /本地文件、下载与媒体资料库工作台/);
assert.ok(standaloneNames.some(name => name.endsWith('.js') && name.startsWith('assets/')), 'standalone entry');
assert.ok(standaloneJs.includes('/api/vision'), 'standalone vision API');
assert.equal(standaloneJs.includes('/api/share-groups'), false, 'standalone excludes host shell');
assert.equal(
  standaloneJs.includes('配对码已使用或过期'),
  false,
  'standalone entry replaces src/main.tsx',
);
assert.equal(standaloneNames.some(name => name.includes('hash.worker-')), false, 'standalone has no upload worker');
assert.equal(standaloneNames.some(name => name.startsWith('pdf-assets/')), false, 'standalone has no book assets');
assert.ok(!standaloneNames.some(name => name.startsWith('demo/')), 'standalone excludes demo assets');
console.log('vision standalone OK');

for (const profile of VISION_PROFILE_NAMES) {
  process.env.MERIDIAN_VISION_PROFILE = profile;
  const compiled = await build({ root, logLevel: 'error', build: { write: false } });
  const modules = [compiled].flat().flatMap(result => result.output)
    .filter(item => item.type === 'chunk')
    .flatMap(chunk => Object.keys(chunk.modules))
    .map(file => file.replaceAll('\\', '/'));
  for (const [component, enabled] of [
    ['annotation/AnnotationWorkspace', profile !== 'runtime'],
    ['training/TrainingPanel', ['train-python', 'train-rust', 'full'].includes(profile)],
    ['recognition/RecognitionPanel', profile !== 'label'],
  ]) {
    assert.equal(
      modules.some(name => name.endsWith('/vision/' + component + '.tsx')),
      enabled,
      profile + ' ' + component,
    );
  }
  console.log('vision-' + profile, 'OK');
}
delete process.env.MERIDIAN_VISION_PROFILE;
delete process.env.MERIDIAN_PACKAGE_FEATURES;
const regular = await build({ root, logLevel: 'error', build: { write: false } });
const regularNames = [regular].flat().flatMap(output => output.output).map(item => item.fileName);
assert.ok(
  regularNames.some(name => name.includes('VisionPage-')),
  'regular web build compiles the vision page behind the server capability',
);
console.log('regular web build OK');
