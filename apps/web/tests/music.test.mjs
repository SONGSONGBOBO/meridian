import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateSources,
  combine,
  fileTrack,
  formatTime,
  isPersistent,
  isTrack,
  lyricIndex,
  moveInQueue,
  normalize,
  parseLyrics,
  sameRecording,
  searchable,
  shuffled,
  trackKey,
  validWebsite,
} from '../src/modules/music/model.ts';

const library = {
  ...fileTrack('专辑/乐队 - 暮色.wav', 100000, 1),
  source: 'host',
  id: '33',
  duration: 196,
  recording: 'ZZ-test-001',
  album: '远方',
};
const remote = { ...library, source: '8460bd2a-54d6-41cc-a99d-cb165eb575a6', id: 'test.1', duration: 195 };
test('search identity is independent of request order and never guesses versions from titles', () => {
  const live = { ...remote, title: '暮色 (Live)', id: 'live' };
  const cover = { ...remote, artist: '另一位艺人', id: 'other' };
  const remaster = { ...remote, duration: 217, id: 'remaster' };
  const unknown = { ...library, recording: '', id: 'unverified' };
  const rows = combine([remote, live, cover, unknown, remaster, library, library]);
  assert.equal(rows.length, 5);
  assert.equal(rows[0].track, remote);
  assert.deepEqual(rows[0].copies, [remote, library]);
  assert.deepEqual(
    rows.map((v) => v.key),
    [remote, live, cover, unknown, remaster].map(trackKey),
  );
  assert.ok(!sameRecording(unknown, { ...unknown, id: 'different' }));
  assert.ok(!sameRecording(library, { ...library, version: 'new' }));
  assert.ok(sameRecording(library, remote));
  assert.ok(!sameRecording(library, live));
  assert.ok(!sameRecording(library, cover));
  assert.ok(!sameRecording(library, remaster));
});
test('private and disabled sources are not queried by aggregate search', () => {
  const a = { id: 'a', name: '一', priority: 1, enabled: true, aggregate: true, needsKey: false };
  const list = [
    a,
    { ...a, id: 'b', priority: 10 },
    { ...a, id: 'disabled', enabled: false },
    { ...a, id: 'pending', needsKey: true },
    { ...a, id: 'private', aggregate: false },
  ];
  assert.deepEqual(
    aggregateSources(list).map((v) => v.id),
    ['b', 'a'],
  );
  assert.equal(list[0].id, 'a');
});
test('device selection parses title and artist and keeps transient file objects out of storage', () => {
  const f = new File([''], 't.wav'),
    song = fileTrack('music/艺人 - 曲目.wav', 1024, 99, f);
  assert.equal(song.artist, '艺人');
  assert.equal(song.title, '曲目');
  assert.equal(song.quality, 'WAV');
  assert.ok(!isPersistent(song));
  assert.ok(!isPersistent(fileTrack('any.mp3', 1, 2)));
  assert.ok(isTrack(remote));
  assert.ok(isTrack(library));
  assert.ok(!isTrack(song));
  assert.ok(!isTrack({ ...remote, source: 'file' }));
  assert.ok(!isTrack({ title: 'copy' }));
  assert.ok(searchable(library, '远方'));
  assert.equal(normalize(' ＡＢＣ  Fox '), 'abc fox');
});
test('shuffle is exhaustive, avoids immediate repeats, and moving a queue entry follows the same occurrence', () => {
  const values = shuffled(31, 9, () => 0.37);
  assert.equal(values.length, 30);
  assert.equal(new Set(values).size, 30);
  assert.ok(!values.includes(9));
  assert.deepEqual(shuffled(1, 0), []);
  const queue = ['a', 'b', 'a', 'c'];
  assert.deepEqual(moveInQueue(queue, 2, 0, 3), { index: 1, items: ['b', 'a', 'c', 'a'] });
  assert.deepEqual(moveInQueue(queue, 2, 3, 1), { index: 3, items: ['a', 'c', 'b', 'a'] });
  assert.deepEqual(moveInQueue(queue, 2, 2, 0), { index: 0, items: ['a', 'a', 'b', 'c'] });
  assert.deepEqual(moveInQueue(queue, 2, 0, -1), { index: 2, items: queue });
});
test('LRC supports milliseconds, duplicate stamps, global offset and plain lyrics', () => {
  const lines = parseLyrics('\uFEFF[ti:sample]\r\n[00:07.55][00:02]line A\n[00:04.350]line B\n[offset:-250]');
  assert.deepEqual(
    lines.map((v) => v.time),
    [1.75, 4.1, 7.3],
  );
  assert.equal(lyricIndex(lines, 0.1), -1);
  assert.equal(lyricIndex(lines, 4.1), 1);
  assert.equal(lyricIndex(lines, 100), 2);
  assert.equal(lyricIndex(parseLyrics('plain\ntext'), 10), -1);
  assert.equal(formatTime(3723), '1:02:03');
  assert.equal(formatTime(NaN), '0:00');
});
test('optional original-site action never interprets script, local paths or inline credentials', () => {
  for (const v of ['javascript:alert(1)', 'file:///etc', 'http://127.0.0.1/', 'https://user:pw@example.org'])
    assert.equal(validWebsite(v), undefined);
  assert.equal(validWebsite('https://example.org/work'), 'https://example.org/work');
});

test('playlist export cannot transfer addresses, private files or credentials between workspaces', async () => {
  const { exportList, importList } = await import('../src/modules/music/playlist.ts');
  const original = {
    ...library,
    version: '4512-115',
    picture: 'blob:private.cover',
    lyric: 'embedded lyric',
    website: 'https://example.org/private',
  };
  const json = exportList('随身歌单', [original, remote, fileTrack('secret.wav', 45, 1)], 'scope1');
  for (const s of ['secret.wav', 'private.cover', 'embedded lyric', 'example.org', '专辑/'])
    assert.ok(!json.includes(s));
  assert.throws(() => importList(json, 'scope2', []));
  const subset = importList(json, 'scope1', []);
  assert.equal(subset.skipped, 1);
  assert.deepEqual(
    subset.items.map((i) => i.id),
    ['33'],
  );
  const all = importList(json, 'scope1', [
    { id: remote.source, enabled: true, revision: remote.version, downloads: false },
  ]);
  assert.equal(all.items.length, 2);
  assert.equal(all.items[1].downloadable, false);
});

test('device imports match optional LRC files by folder without decoding the whole directory', async () => {
  const { selectedFiles, enrich } = await import('../src/modules/music/local.ts');
  let reads = 0;
  function input(name, dir = '第一张', size = 128) {
    return {
      name,
      webkitRelativePath: dir + '/' + name,
      size,
      lastModified: 1000,
      async text() {
        reads++;
        return '[00:00]设备样本';
      },
    };
  }
  const first = input('测试.wav'),
    second = input('测试.wav', '第二张');
  const own = input('测试.lrc'),
    translation = input('测试.zh.lrc');
  const actual = selectedFiles([first, second, own, translation, input('测试.lrc', '第二张', 600 * 1024)]);
  assert.equal(actual.length, 2);
  assert.equal(actual[0].lyricFile, own);
  assert.equal(actual[0].translationFile, translation);
  assert.equal(actual[1].lyricFile, undefined);
  assert.equal(actual[1].translationFile, undefined);
  await enrich(actual, new AbortController().signal, () => assert.fail('unexpected background text load'));
  assert.equal(reads, 0);
});

test('a supplied translation aligns to nearby timestamps without shifting after a missing line', async () => {
  const { alignLyrics } = await import('../src/modules/music/model.ts');
  const lines = parseLyrics('[00:00]A\n[00:03]B\n[00:06]C\n[00:08]D');
  const tr = parseLyrics('[00:00.10]一\n[00:06.05]三\n[00:12]无匹配');
  assert.deepEqual(
    alignLyrics(lines, tr).map((l) => l.translation),
    ['一', undefined, '三', undefined],
  );
  assert.deepEqual(alignLyrics(lines, parseLyrics('一\n二')), lines);
  assert.deepEqual(
    alignLyrics(parseLyrics('[00:00]甲\n[00:00.2]乙'), parseLyrics('[00:00.2]Y')).map((v) => v.translation),
    [undefined, 'Y'],
  );
  assert.equal(alignLyrics(parseLyrics('A\nB'), parseLyrics('甲\n乙'))[1].translation, '乙');
});
