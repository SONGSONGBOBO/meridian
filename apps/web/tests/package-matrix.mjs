// Build in memory to keep ordinary dev and release assets untouched.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { optionalFeatures } from '../../../scripts/release-options.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pages = { books: 'BooksPage', library: 'LibraryPage', downloads: 'DownloadsPage', clipboard: 'ClipboardPage' };

for (let mask = 0; mask < 2 ** optionalFeatures.length; mask++) {
  const enabled = optionalFeatures.filter((_, i) => mask & (1 << i));
  const selection = ['files', ...enabled].join(',');
  process.env.MERIDIAN_PACKAGE_FEATURES = selection;
  const result = await build({ root, logLevel: 'error', build: { write: false } });
  const items = [result].flat().flatMap(output => output.output);
  const names = items.map(item => item.fileName);
  const js = items.filter(item => item.type === 'chunk').map(item => item.code).join('');
  for (const [feature, page] of Object.entries(pages)) {
    assert.equal(names.some(name => name.includes(page + '-')), enabled.includes(feature), selection + ' ' + page);
    assert.equal(js.includes('/api/' + feature), enabled.includes(feature), selection + ' ' + feature);
  }
  assert.equal(names.some(name => name.includes('pdf.worker')), enabled.includes('books'));
  assert.equal(names.some(name => name.startsWith('pdf-assets/')), enabled.includes('books'));
  assert.equal(names.some(name => name.includes('QuickClipboardDialog')), enabled.includes('clipboard'));
  assert.ok(names.includes('favicon.svg'));
  assert.ok(names.some(name => name.includes('hash.worker-')), selection + ' upload worker');
  assert.ok(!names.some(name => name.startsWith('demo/')));
  console.log(selection, 'OK');
}
