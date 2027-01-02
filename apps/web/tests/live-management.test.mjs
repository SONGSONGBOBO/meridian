import test from 'node:test';
import assert from 'node:assert/strict';
import {
  guideAt, localInput, parsePrefs, stations, stepStation, watchable,
} from '../src/modules/live/policy.ts';
import { gzipSync } from 'node:zlib';
import { detectContent, initialSource, readSourceFile, sourceInput, sourcePatch } from '../src/modules/live/sourcePolicy.ts';
import { recordingPlan } from '../src/modules/live/recordingPlan.ts';
import { probeAll, targets } from '../src/modules/live/probe.ts';

const stationsList = [
  { id: 'a', number: 12, name: '映像', group: '影视', lines: [{ id: 'held', enabled: false }, { id: '1', enabled: true }] },
  { id: 'b', number: 23, name: '城市观察', group: '综合', lines: [{ id: '2' }] },
  { id: 'c', number: 33, name: '山河纪行', group: '纪录片', lines: [{ id: '3', enabled: false }] },
];
const draft = { ...initialSource(), name: '电视', url: 'https://example.invalid/synthetic.m3u' };
const account = { ...draft, method: 'xtream', username: 'sample', password: 'private', direct: true };

test('bounded GZIP channel and programme imports reject broken or oversized expanded bytes', async () => {
  const xml = '<tv><programme>晚间报道</programme></tv>';
  const data = gzipSync(xml);
  assert.equal(await readSourceFile(new Blob([data])), xml);
  assert.equal(await readSourceFile(new Blob([xml])), xml);
  assert.equal(detectContent('', 'today.xmltv.gz'), 'guide');
  await assert.rejects(readSourceFile(new Blob([data.subarray(0, data.length - 3)])));
  await assert.rejects(readSourceFile(new Blob([gzipSync('x'.repeat(4096))]), 256), RangeError);
});

test('disabled lines are editable but never dialled, probed or included in recent/favourite views', () => {
  const prefs = parsePrefs(JSON.stringify({ recent: ['b', 'a', 'a', 'c', '/api/live/stream/secret'],
    favorites: ['c', 'a', 'a', 'https://example.invalid/list', null, true] }));
  assert.deepEqual(prefs, { recent: ['b', 'a', 'c'], favorites: ['c', 'a'] });
  assert.deepEqual(parsePrefs('null'), { favorites: [], recent: [] });
  assert.deepEqual(parsePrefs('bad-json'), { favorites: [], recent: [] });
  const channels = watchable(stationsList);
  assert.equal(channels.length, 2);
  assert.equal(channels[0].lines.length, 1);
  assert.equal(stationsList[0].lines.length, 2);
  assert.deepEqual(stations(channels, prefs, 'favorites', '', ''), [channels[0]]);
  assert.deepEqual(stations(channels, prefs, 'recent', '', ''), [channels[1], channels[0]]);
  assert.deepEqual(stations(channels, prefs, 'all', '影视', '12'), [channels[0]]);
  assert.deepEqual(stations(channels, prefs, 'all', '', '观察'), [channels[1]]);
  assert.equal(stepStation(channels, 'a', -1).id, 'b');
  assert.equal(stepStation(channels, 'b', 1).id, 'a');
  assert.equal(stepStation([], 'b', 1), undefined);
  assert.deepEqual(targets(stationsList).map(t => t.line.id), ['1', '2']);
});

test('programme boundaries are half-open and a gap does not invent a current programme', () => {
  const shows = [{ start: 100, end: 200 }, { start: 200, end: 300 }, { start: 330, end: 360 }];
  assert.deepEqual(guideAt(shows, 150), { current: shows[0], upcoming: shows[1], progress: 0.5 });
  assert.deepEqual(guideAt(shows, 200), { current: shows[1], upcoming: shows[2], progress: 0 });
  assert.deepEqual(guideAt(shows, 310), { current: undefined, upcoming: shows[2], progress: 0 });
  assert.equal(guideAt(shows, 360).current, undefined);
});

test('source creation defaults private, no LAN or direct mode, with selected devices only when requested', () => {
  const body = sourceInput({ ...draft, devices: ['not-used'] });
  assert.deepEqual(body, {
    kind: 'subscription', name: '电视', share: 'private', enabled: true, devices: [], refreshHours: 24,
    url: draft.url, direct: false, lan: false,
  });
  assert.match(sourceInput({ ...draft, share: 'selected' }), /设备/);
  assert.deepEqual(sourceInput({ ...draft, share: 'selected', devices: ['allowed'] }).devices, ['allowed']);
  assert.match(sourceInput({ ...draft, url: 'https://user:password@example.invalid/path' }), /账号/);
  assert.match(sourceInput({ ...draft, refreshHours: -1 }), /间隔/);
  assert.match(sourceInput({ ...draft, refreshHours: 8761 }), /间隔/);
  assert.match(sourceInput({ ...draft, url: 'file:///private/example' }), /HTTP/);
});

test('single links, local channel formats and XMLTV do not send stale subscription or account fields', () => {
  assert.equal(detectContent('  <?xml version="1.0"?><tv generator="test"></tv>'), 'guide');
  assert.equal(detectContent('synthetic', 'guide.XML'), 'guide');
  const single = sourceInput({ ...draft, content: 'single', url: 'rtsp://192.168.0.1/channel', lan: true });
  assert.equal(single.kind, 'list');
  assert.equal(single.text, '#EXTM3U\n#EXTINF:-1,电视\nrtsp://192.168.0.1/channel');
  assert.equal(single.url, undefined);
  assert.match(sourceInput({ ...draft, content: 'single', url: 'udp://@239.100.1.1:1234' }), /局域网/);
  assert.match(sourceInput({ ...draft, content: 'single', url: 'ftp://example.invalid/channel' }), /协议/);
  assert.match(sourceInput({ ...draft, method: 'paste', text: 'http://192.168.3.7/live.m3u8' }), /局域网/);
  assert.equal(sourceInput({ ...draft, method: 'paste', text: 'https://example.invalid/live' }).text,
    '#EXTM3U\n#EXTINF:-1,电视\nhttps://example.invalid/live');
  for (const text of ['#EXTM3U\n#EXTINF:-1,电视\nhttps://example.invalid/live', '电视,https://example.invalid/channel',
    '[{"name":"电视","url":"https://example.invalid/live"}]']) {
    const local = sourceInput({ ...account, method: 'file', text });
    assert.equal(local.kind, 'list');
    assert.equal(local.refreshHours, 0);
    assert.equal(local.text, text);
    assert.equal(local.url, undefined);
    assert.equal(local.password, undefined);
    assert.equal(local.username, undefined);
  }
  const guide = sourceInput({ ...account, method: 'paste', content: 'guide', text: '<tv></tv>' });
  assert.equal(guide.kind, 'guide');
  assert.equal(guide.direct, false);
  assert.equal(guide.url, undefined);
  assert.equal(guide.password, undefined);
  assert.match(sourceInput({ ...draft, method: 'file', text: '#EXTM3U\n#EXT-X-TARGETDURATION:6' }), /原始直播地址/);
});

test('Xtream never exports direct access or resends credentials on a metadata-only change', () => {
  const body = sourceInput(account);
  assert.equal(body.kind, 'xtream');
  assert.equal(body.direct, false);
  const source = { ...body, id: 'source', password: undefined, username: undefined, updatedAt: 10 };
  const existing = initialSource(source);
  assert.equal(existing.password, '');
  assert.equal(existing.username, '');
  const input = sourceInput({ ...existing, name: '更名' }, source);
  assert.deepEqual(sourcePatch(input, source), { name: '更名' });
  assert.match(sourceInput({ ...existing, url: 'https://different.invalid' }, source), /重新输入/);
  assert.match(sourceInput({ ...account, url: 'https://example.invalid/get.php?username=x' }), /查询参数/);
  const newServer = sourceInput({ ...account, url: 'https://new.invalid' }, source);
  assert.equal(newServer.username, 'sample');
  assert.equal(newServer.password, 'private');
});

test('recording schedules honor local time, preserve guide seconds and reject stale or oversized ranges', () => {
  const now = Math.floor(new Date('2026-04-16T10:00:00').getTime() / 1000);
  const draft = { channelId: 'a', lineId: '1', title: '  纪录片  ', immediate: false,
    start: localInput(now + 1800), end: localInput(now + 5400) };
  assert.deepEqual(recordingPlan(draft, now),
    { channelId: 'a', lineId: '1', title: '纪录片', start: now + 1800, end: now + 5400 });
  assert.equal(recordingPlan({ ...draft, immediate: true }, now + 3).start, now + 3);
  assert.equal(recordingPlan(draft, now, { start: now + 1805, end: now + 5408 }).end, now + 5408);
  assert.match(recordingPlan(draft, now + 2000), /已过/);
  assert.match(recordingPlan({ ...draft, start: 'not-a-date' }, now), /有效/);
  assert.match(recordingPlan({ ...draft, end: draft.start }, now), /结束/);
  assert.match(recordingPlan({ ...draft, immediate: true, end: localInput(now + 43260) }, now), /12/);
  assert.equal(recordingPlan({ ...draft, immediate: true, end: localInput(now + 43200) }, now).end, now + 43200);
});

test('batch probes run sequentially and neither report stale results nor continue after cancel or revocation', async () => {
  const list = targets(stationsList);
  const seen = [], results = [];
  const abort = new AbortController();
  await probeAll(list, abort.signal, async ({ line }) => {
    seen.push(line.id);
    if (line.id === '2') abort.abort();
    return { ok: true };
  }, value => results.push(value.ok));
  assert.deepEqual(seen, ['1', '2']);
  assert.deepEqual(results, [true]);
  const calls = [];
  await assert.rejects(probeAll(list, new AbortController().signal, async ({ line }) => {
    calls.push(line.id);
    throw { code: 'workspace_changed', status: 409 };
  }, () => assert.fail()), { code: 'workspace_changed' });
  assert.deepEqual(calls, ['1']);
});
