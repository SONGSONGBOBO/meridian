import { textBatches, textEncoding } from '../src/modules/books/deviceText.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { checksum, validBatch, freshId, isDevice } from '../src/modules/books/deviceStore.ts';
import { alternativeSites, uniqueHeading, sameWork } from '../src/modules/books/versionPolicy.ts';

const story = { title: '《山 谷》', author: '作者：甲' };
const site = (id, patch = {}) => ({
  id,
  enabled: true,
  searchable: true,
  priority: id,
  errors: 0,
  kind: 0,
  capabilities: { private: false, reader: true, aggregate: true },
  ...patch,
});
test('matching a reading edition rejects conflicting authors and never joins by chapter number', () => {
  assert.ok(sameWork(story, { title: '山谷', author: '甲' }));
  assert.ok(sameWork(story, { title: '山谷', author: '佚名' }));
  assert.ok(!sameWork(story, { title: '山谷', author: '乙' }));
  assert.ok(!sameWork(story, { title: '山谷续', author: '甲' }));
  assert.ok(!sameWork({ title: '', author: '' }, { title: '', author: '' }));
  const chapters = [
    { title: '第 3 章 来信', section: 91 },
    { title: '来信', section: 2 },
  ];
  assert.equal(uniqueHeading(chapters, '第3章 来信'), 91);
  assert.equal(uniqueHeading(chapters, '第三章'), undefined);
  assert.equal(uniqueHeading([...chapters, { title: '来信', section: 92 }], '来信'), undefined);
  assert.equal(uniqueHeading([{ ...chapters[0], locked: true }], '第3章来信'), undefined);
  assert.equal(
    uniqueHeading(
      Array.from({ length: 101 }, (_, i) => ({ title: String(i), section: i })),
      '0',
    ),
    undefined,
  );
});
test('alternative search is opt-in for public text or file providers and never sends private titles', () => {
  const publicSite = site(20);
  const hidden = site(22, { capabilities: { reader: true, aggregate: true, private: true } });
  const others = [
    publicSite,
    hidden,
    site(21, { enabled: false }),
    site(24, { searchable: false }),
    site(26, { capabilities: { aggregate: true, reader: false } }),
    site(25, { kind: 3, capabilities: { aggregate: true, reader: false } }),
    ...Array.from({ length: 30 }, (_, i) => site(100 + i)),
  ];
  assert.deepEqual(alternativeSites(hidden, others), []);
  assert.deepEqual(
    alternativeSites(publicSite, others.slice(0, 6)).map((s) => s.id),
    [25],
  );
  const selected = alternativeSites(publicSite, others);
  assert.equal(selected.length, 10);
  assert.equal(selected[0].priority, 129);
});
test('device copies accept only contiguous committed pages bounded by the selected edition', () => {
  const info = { received: 21, sections: 23 };
  const entries = [
    { section: 21, title: '甲', text: '一' },
    { section: 22, title: '乙', text: '二' },
  ];
  assert.ok(validBatch(info, entries));
  for (const bad of [
    [],
    entries.slice(1),
    entries.concat(entries),
    [entries[0], entries[0]],
    [{ ...entries[0], text: null }],
    [{ ...entries[0], text: 'x'.repeat(524289) }],
  ]) {
    assert.equal(validBatch(info, bad), false);
  }
  assert.notEqual(checksum('万里'), checksum('万里。'));
  assert.notEqual(checksum('文'), checksum('斉'));
  assert.equal(checksum('中文🎋'), checksum('中文🎋'));
  assert.ok(isDevice(freshId()));
  assert.ok(!isDevice('device-../books'));
  assert.ok(!isDevice('2e85b9d4-e94d-4f4b-9c12-85d583042510'));
});

async function decodeText(input, signal = new AbortController().signal) {
  const file = new Blob([input]);
  const encoding = await textEncoding(file, signal);
  const chapters = [];
  for await (const group of textBatches(file, encoding, signal)) chapters.push(...group);
  return { chapters, encoding };
}
test('device import is independent of the network and handles UTF-8, UTF-16, GB18030 and Markdown', async () => {
  const original = '第一章 出发\r\n清晨。\r\n第二章 重逢\n旧友。';
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(original, 'utf16le')]);
  const utf8 = await decodeText(original);
  assert.equal(utf8.encoding, 'utf-8');
  assert.deepEqual((await decodeText(utf16)).chapters, utf8.chapters);
  assert.equal(utf8.chapters.length, 2);
  assert.equal(utf8.chapters[1].title, '第二章 重逢');
  assert.equal(utf8.chapters[1].text.trim(), '旧友。');
  const gbk = await decodeText(
    Buffer.concat([Buffer.from('a'.repeat(65536) + '\n'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4])]),
  );
  assert.equal(gbk.encoding, 'gb18030');
  assert.ok(gbk.chapters.at(-1).text.includes('中文'));
  assert.equal((await decodeText('# 开头\n文本\n## 结尾\n末尾')).chapters[1].title, '结尾');
  await assert.rejects(decodeText('  \r\n\t'), /没有/);
  await assert.rejects(decodeText('file\0body'), /二进制/);
});
test('device import supports very long paragraphs without slicing surrogate pairs or accepting a cancelled job', async () => {
  const line = '字'.repeat(8191) + '🦊' + '长段落与标点。'.repeat(35000);
  const { chapters } = await decodeText(line);
  assert.ok(chapters.length > 20);
  assert.equal(chapters.map((c) => c.text.replaceAll('\n', '')).join(''), line);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(decodeText('正文', aborted.signal), { name: 'AbortError' });
  const body = Array.from({ length: 10001 }, (_, i) => '第' + (i + 1) + '章\n正文' + i + '\n').join('');
  const long = await decodeText(body);
  assert.equal(long.chapters.length, 10001);
  assert.equal(long.chapters.at(-1).section, 10000);
  assert.equal(long.chapters.at(-1).text.trim(), '正文10000');
});
