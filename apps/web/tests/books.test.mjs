import test from 'node:test';
import assert from 'node:assert/strict';
import {
  percent,
  scrollFraction,
  localProgress,
  checkFile,
  locationLabel,
} from '../src/modules/books/reading.ts';

test('reading progress is bounded and only completes at the end of the last section', () => {
  assert.equal(percent({ section: 0, sections: 0, fraction: 0 }), 0);
  assert.equal(percent({ section: 17, sections: 100, fraction: 0.75 }), 17);
  assert.equal(percent({ section: 4999, sections: 5000, fraction: 0 }), 99);
  assert.equal(percent({ section: 4999, sections: 5000, fraction: 1 }), 100);
  assert.equal(scrollFraction(110, 720, 500), 0.5);
  assert.equal(scrollFraction(-13, 720, 500), 0);
  assert.equal(scrollFraction(219.6, 720, 500), 1);
  assert.equal(scrollFraction(0, 400, 500), 0);
  assert.equal(locationLabel({ format: 'pdf', sections: 20, section: 10 }), '第 11 / 20 页');
});

test('read-only progress tolerates missing browser storage', () => {
  const book = { id: 'test', section: 0, sections: 25, fraction: 0 };
  assert.deepEqual(localProgress(book), book);
});

test('import checks file type, empty files and size before uploading', () => {
  for (const ext of ['tXt', 'Md', 'Markdown', 'PDF', 'EPUB', 'DOCX']) {
    assert.equal(checkFile({ name: 'test.' + ext, size: 128 * 1024 * 1024 }), '');
  }
  assert.match(checkFile({ name: 'test.pdf.exe', size: 1 }), /格式/);
  assert.match(checkFile({ name: 'empty.txt', size: 0 }), /空文件/);
  assert.match(checkFile({ name: 'large.pdf', size: 128 * 1024 * 1024 + 1 }), /超过/);
});
