// No third-party content is read by default. --public adds a small, bounded
// sample of catalogue and container reads, not a download or playback claim.
import assert from 'node:assert/strict';
import { withLab, report } from './client.mjs';

const online = process.argv.includes('--public');
const evidence = { checkedAt: new Date().toISOString(), online, sources: [] };
await withLab(async ({ base, request, api }) => {
  const demo = { kind: 'demo', value: '' };
  for (const headers of [{ 'x-meridian-vod': '' }, { origin: 'https://unrelated.example' }]) {
    assert.equal((await request('inspect', demo, headers)).status, 403);
  }
  for (const value of [
    'http://localhost/file.mp4',
    'https://127.0.0.1/a.mp4',
    'https://user:password@host.example/movie.mp4',
    'https://[::1]/b.m3u8',
    'https://169.254.169.254/video.mp4',
    'https://198.19.8.7/video.mp4',
  ]) {
    assert.ok(!(await request('inspect', { kind: 'standard', value })).ok);
  }
  const sample = await api('inspect', demo);
  assert.deepEqual(
    sample.episodes.map((e) => e.lines),
    [2, 1, 1],
  );
  const demoChecks = [];
  for (const index of [0, 1, 2]) {
    const { url, ticket, ...data } = await api('play', { id: sample.id, index });
    assert.ok(url.startsWith('/media/' + ticket + '/'));
    assert.equal(data.attempts, index === 0 ? 2 : 1);
    const res = await fetch(base + url, index === 0 ? { headers: { range: 'bytes=65-124' } } : {});
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    if (index === 0) {
      assert.equal(res.status, 206);
      assert.match(res.headers.get('content-range'), /^bytes 65-124\//);
      assert.equal((await res.arrayBuffer()).byteLength, 60);
      assert.equal((await fetch(base + url, { headers: { range: 'bytes=0-1,4-5' } })).status, 422);
      assert.equal((await fetch(base + url, { headers: { range: 'bytes=9999999999-' } })).status, 416);
    } else {
      const text = await res.text();
      assert.ok(text.startsWith('#EXTM3U'));
      assert.doesNotMatch(text, /https?:|samples\/|token=/);
      if (index === 1) assert.match(text, /#EXT-X-ENDLIST/);
      if (index === 2) {
        assert.notEqual(data.audioSegments, data.videoSegments);
        const path = new URL(text.trimEnd().split('\n').at(-1), base + url);
        const list = await (await fetch(path)).text();
        assert.doesNotMatch(list, /https?:|samples\//);
        const entry = new URL(list.match(/(\d+\.m4s)\n/)[1], path);
        const part = await fetch(entry, { headers: { range: 'bytes=4-7' } });
        assert.equal(part.status, 206);
        assert.equal(await part.text(), 'moof');
        assert.equal((await fetch(entry, { headers: { range: 'bytes=9999999999-' } })).status, 416);
      }
    }
    assert.equal((await fetch(base + url + '?url=arbitrary')).status, 403);
    await api('stop', { ticket });
    assert.equal((await fetch(base + url)).status, 410);
    demoChecks.push(data);
  }
  evidence.sources.push({ kind: 'demo', episodes: demoChecks });
  const cms = await api('inspect', {
    kind: 'standard',
    value: JSON.stringify({
      list: [
        {
          vod_name: '验证片单',
          vod_total: '4',
          vod_play_url:
            '第1集$https://media.example.org/a.mp4?access=private#第3集$https://media.example.org/b.mp4$$$第3集$https://other.example.org/c.mp4#第1集$https://other.example.org/d.mp4',
        },
      ],
    }),
  });
  assert.deepEqual(
    cms.episodes.map((e) => e.lines),
    [2, 0, 2, 0],
  );
  assert.doesNotMatch(JSON.stringify(cms), /https?:|access=|private/);
  assert.equal((await request('play', { id: cms.id, index: 1 })).status, 422);
  assert.equal((await request('play', { id: cms.id, index: 0, url: 'file:///x' })).status, 422);
  evidence.cms = { total: cms.total, lines: cms.episodes.map((e) => e.lines) };
  const mix = await api('search', { keyword: '色彩', value: '@sample' });
  assert.equal(mix.hits.length, 3);
  assert.equal((await request('combine', { id: mix.id, indexes: [0, 2] })).status, 422);
  const combined = await api('combine', { id: mix.id, indexes: [0, 1] });
  assert.deepEqual(
    combined.episodes.map((e) => e.lines),
    [1, 1, 2, 1],
  );
  const third = await api('probe', { id: combined.id, index: 2 });
  assert.equal(third.line, 1);
  const custom = await api('search', {
    keyword: '测试片',
    value: JSON.stringify({
      sources: [
        {
          name: '片库甲',
          list: [
            {
              title: '测试片',
              total: 2,
              episodes: [{ number: 1, url: 'https://media.example.org/a.mp4?token=private' }],
            },
          ],
        },
        {
          name: '片库乙',
          list: [
            {
              vod_name: '测试片',
              vod_total: 2,
              vod_play_url: '第2集$https://files.example.org/clip.m3u8',
            },
          ],
        },
        { name: '错误来源', endpoint: 'http://127.0.0.1:1234/api.php/provide/vod/' },
      ],
    }),
  });
  assert.equal(custom.failed, 1);
  assert.equal(custom.hits.length, 2);
  const joined = await api('combine', { id: custom.id, indexes: [0, 1] });
  assert.deepEqual(
    joined.episodes.map((e) => e.labels),
    [['片库甲'], ['片库乙']],
  );
  assert.doesNotMatch(JSON.stringify([custom, joined]), /https?:|token=|private/);
  evidence.search = {
    results: mix.hits.length,
    alternateLine: third.line + 1,
    isolatedInvalidSource: custom.failed,
    lines: combined.episodes.map((e) => e.lines),
    wrongEditionRejected: true,
  };
  console.log(
    'PASS: isolation, MP4 range, alternate line, HLS VOD, two-track indexes, ticket revocation, CMS gaps.',
  );
  if (online) {
    for (const [kind, value] of [
      ['hongguo', '7723533348051618840'],
      ['hongguo', '7723621462992489497'],
      ['bili', 'ss46089'],
      ['standard', 'https://developer.mozilla.org/shared-assets/videos/flower.mp4'],
    ]) {
      const record = { kind, sample: kind === 'standard' ? 'MDN flower' : value, results: [] };
      evidence.sources.push(record);
      try {
        const book = await api('inspect', { kind, value });
        const n = book.episodes.length;
        Object.assign(record, {
          title: book.title,
          total: book.total,
          rows: n,
          listed: book.episodes.filter((e) => e.state !== 'missing').length,
          candidates: book.episodes.filter((e) => e.lines > 0).length,
        });
        for (const index of new Set([0, 3, Math.floor((n - 1) / 2), n - 1].filter((i) => i < n))) {
          const row = { number: index + 1, state: book.episodes[index].state };
          try {
            const data = await api('probe', { id: book.id, index });
            assert.ok(book.episodes[index].lines > 0);
            assert.doesNotMatch(JSON.stringify(data), /https?:|ticket|cookie|authorization/i);
            row.result = 'headers';
            row.metadata = data;
          } catch (e) {
            if (!e.code || e.code === 'ERR_ASSERTION') throw e;
            row.result = e.code;
          }
          record.results.push(row);
          console.log(kind, book.title, row.number, row.result, row.metadata?.engine ?? '');
        }
      } catch (e) {
        if (e.code === 'ERR_ASSERTION') throw e;
        record.error = e.code || 'network';
        console.warn('UNVERIFIED', kind, record.error);
      }
    }
  }
});
await report(online ? 'source-probes.json' : 'fixture-checks.json', evidence);
