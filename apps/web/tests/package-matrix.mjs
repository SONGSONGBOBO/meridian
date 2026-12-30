// Build in memory to keep ordinary dev and release assets untouched.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { optionalFeatures } from '../../../scripts/release-options.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pages = {
  books: ['BooksPage'],
  library: ['LibraryPage'],
  downloads: ['DownloadsPage'],
  clipboard: ['ClipboardPage'],
  videos: ['VideosPage', 'WatchPage'],
};
const endpoints = {
  books: ['/api/books'],
  library: ['/api/library'],
  downloads: ['/api/downloads'],
  clipboard: ['/api/clipboard'],
  videos: ['/api/media/videos', '/api/media/folder'],
};

for (let mask = 0; mask < 2 ** optionalFeatures.length; mask++) {
  const enabled = optionalFeatures.filter((_, i) => mask & (1 << i));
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
  assert.equal(names.some(name => name.includes('QuickClipboardDialog')), enabled.includes('clipboard'));
  assert.ok(names.includes('favicon.svg'));
  assert.ok(names.some(name => name.includes('hash.worker-')), selection + ' upload worker');
  assert.ok(!names.some(name => name.startsWith('demo/')));
  console.log(selection, 'OK');
}
