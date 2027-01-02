import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PersonalClient, SyncError } from '../src/modules/groups/personal/client.ts';
import { Replica } from '../src/modules/groups/personal/replica.ts';
import {
  readingView,
  personalMarks,
  editMark,
  saveReading,
  orderedShelf,
} from '../src/modules/groups/personal/books.ts';
import {
  progress as saveVideo,
  favorite,
  removeVideo,
  videoRecords,
} from '../src/modules/groups/personal/video.ts';
import { personalVod } from '../src/modules/groups/personal/vod.ts';
import { resumeAudio, saveAudio, resolveMusic } from '../src/modules/groups/personal/music.ts';
import {
  bookKey,
  bookmarkKey,
  videoKey,
  liveKey,
  vodKey,
  prefKey,
  watchedKey,
  musicKey,
  validEntry,
} from '../src/modules/groups/personal/protocol.ts';

const digest = (s) => createHash('sha256').update(s).digest('hex');

test('recent reading is ordered before pagination and never introduces an inaccessible book', async () => {
  const all = ['first', 'second', 'third', 'fourth', 'fifth'].map((id) => ({ id }));
  let pages = 0;
  const read = async (offset) => {
    pages++;
    return { books: all.slice(offset, offset + 2), total: all.length, resume: { id: 'previous-device' } };
  };
  const order = ['fourth', 'second'].map(bookKey);
  const signal = new AbortController().signal;
  const first = await orderedShelf(order, 0, 2, read, signal);
  assert.deepEqual(
    first.books.map((b) => b.id),
    ['fourth', 'second'],
  );
  assert.equal(first.resume.id, 'fourth');
  assert.equal(pages, 2, 'stop once the relevant fingerprints were matched');
  const second = await orderedShelf(order, 2, 2, read, signal);
  assert.deepEqual(
    second.books.map((b) => b.id),
    ['first', 'third'],
  );
  assert.equal(second.resume, null);
  const restricted = await orderedShelf([bookKey('hidden'), ...order], 0, 5, read, signal);
  assert.deepEqual(
    restricted.books.map((b) => b.id),
    ['fourth', 'second', 'first', 'third', 'fifth'],
  );
});
const video = videoKey({ path: 'C:\\home\\private\\示例.mp4', size: 812, modifiedAt: 123456 });
const progress = (seconds) => ({ seconds, duration: 100 });
function storage() {
  const entries = new Map();
  return {
    get length() {
      return entries.size;
    },
    key: (i) => [...entries.keys()][i],
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: (key) => entries.delete(key),
    entries,
  };
}
const identity = (who, device) => ({
  bindingId: device.repeat(32),
  profileId: who.repeat(32),
  spaceId: 'a'.repeat(32),
  name: '小明',
  revision: 0,
});

// Exercise two independent browser clients against the same versioned profile.
function host() {
  const profiles = new Map();
  function device(initial, key = 'test', mem = storage()) {
    const requests = [];
    const conn = {
      desktop: false,
      key,
      storage: mem,
      user: initial,
      network: true,
      current: () => true,
      async send(path, body) {
        requests.push({ path, body });
        if (!conn.network) throw Error('offline');
        const user = conn.user;
        if (!user) throw new SyncError(403, 'unbound');
        const db = profiles.get(user.profileId) ?? { rev: 0, rows: new Map() };
        profiles.set(user.profileId, db);
        if (path === '/api/sync/me') return { ...user, revision: db.rev };
        if (body.bindingId !== user.bindingId) throw new SyncError(409, 'rebound');
        if (path.endsWith('/pull')) {
          const items = [...db.rows.values()]
            .filter((x) => x.revision > body.after)
            .sort((a, b) => a.revision - b.revision);
          return { items, cursor: db.rev, more: false };
        }
        assert.equal(path, '/api/sync/me/push');
        const applied = [],
          conflicts = [];
        for (const { kind, key, base, value } of body.changes) {
          const id = kind + key;
          const current = db.rows.get(id);
          if ((current?.revision ?? 0) !== base) conflicts.push(current);
          else {
            const item = { kind, key, revision: ++db.rev, updatedAt: Date.now(), value };
            db.rows.set(id, item);
            applied.push(item);
          }
        }
        return { applied, conflicts };
      },
    };
    return { conn, requests, client: new PersonalClient(conn) };
  }
  return device;
}

test('fingerprints are stable across operating systems and payloads contain no local media details', () => {
  assert.equal(video, digest('video\n示例.mp4\n812\n123456'));
  assert.equal(video, videoKey({ path: '/other/folder/示例.mp4', size: 812, modifiedAt: 123456 }));
  assert.notEqual(video, videoKey({ path: '/other/示例.mp4', size: 812, modifiedAt: 123457 }));
  assert.equal(videoKey({ path: '/other/示例.mp4', size: 812 }), null);
  assert.equal(musicKey({ source: 'file', id: '/private/audio.flac' }), null);
  assert.equal(musicKey({ source: 'device', id: 'retained' }), null);
  assert.equal(prefKey('video'), '463ee5ee7e3bf7588d0c977a727e375d578838c36c09d95a5e2a2a664d050f08');
  const p = { section: 0, sections: 12, fraction: 0.125 };
  const book = bookKey('private/book.id');
  const series = vodKey('abc');
  const entries = [
    ['playback', video, progress(44)],
    ['reading', book, p],
    ['bookmark', bookmarkKey(book, p), { ...p, book }],
    ['follow', series, { media: 'vod' }],
    ['favorite', liveKey('id'), { media: 'live' }],
    ['history', video, { media: 'video' }],
    ['episode', series, { ...progress(18), index: 0, finished: false }],
    ['watched', watchedKey(series, 1), { series, index: 1 }],
    ['preference', prefKey('video'), { rate: 1.5, autoNext: false }],
  ];
  const replica = new Replica(
    null,
    'test',
    () => true,
    () => {},
  );
  for (const [kind, key, value] of entries) {
    assert.equal(replica.put(kind, key, value), true);
    for (const leak of [{ label: 'excerpt' }, { cookie: 'secret' }, { path: 'D:/private' }]) {
      assert.equal(replica.put(kind, key, { ...value, ...leak }), false);
    }
  }
  assert.equal(validEntry({ kind: 'playback', key: '/path', value: null }), false);
  assert.equal(validEntry({ kind: 'reading', key: book, value: { ...p, section: 12 } }), false);
  assert.doesNotMatch(JSON.stringify(replica.batch()), /private|示例|excerpt|cookie|secret/);
});

test('opt-in, two-device continuation, offline replay and server-wins deletion', async () => {
  const create = host();
  const phone = create(identity('1', '2'));
  const tv = create(identity('1', '3'));
  const guest = create(identity('4', '5'));
  for (const d of [phone, tv, guest]) {
    await d.client.sync();
    assert.equal(d.client.get().phase, 'local');
    assert.equal(d.requests.length, 0);
    await d.client.enable(d.conn.user);
  }
  const a = phone.client.get().data,
    b = tv.client.get().data;
  a.put('playback', video, progress(17));
  a.put('favorite', video, { media: 'video' });
  await phone.client.sync();
  await tv.client.sync();
  await guest.client.sync();
  assert.equal(b.get('playback', video).value.seconds, 17);
  assert.equal(b.get('favorite', video).value.media, 'video');
  assert.equal(guest.client.get().data.get('playback', video), undefined);
  const playback = b.guard();
  tv.conn.network = false;
  b.put('playback', video, progress(23), playback);
  b.put('playback', video, progress(29), playback);
  await tv.client.sync();
  assert.equal(tv.client.get().phase, 'offline');
  assert.equal(b.count, 1);
  assert.equal(b.batch()[0].base, 1);
  a.put('playback', video, null);
  await phone.client.sync();
  tv.conn.network = true;
  await tv.client.sync();
  assert.equal(b.conflicts, 1);
  assert.equal(b.count, 0);
  assert.equal(b.get('playback', video), undefined);
  assert.equal(b.put('playback', video, progress(43), playback), false, 'old autosave cannot resurrect');
  assert.equal(
    b.put('playback', video, progress(9), b.guard()),
    true,
    'explicitly reopening starts a new session',
  );
  await tv.client.sync();
  await phone.client.sync();
  assert.equal(a.get('playback', video).value.seconds, 9);
  for (const d of [phone, tv, guest]) d.client.dispose();
});

test('offline restart verifies full binding before reading the outbox and never follows a new owner', async () => {
  const create = host();
  const d = create(identity('a', '1'));
  await d.client.enable(d.conn.user);
  const old = d.client.get().data;
  old.put('playback', video, progress(11));
  d.client.dispose();
  assert.equal(old.get('playback', video), undefined);
  const first = new PersonalClient(d.conn);
  d.conn.network = false;
  await first.sync();
  assert.equal(first.get().data, undefined);
  d.conn.network = true;
  await first.sync();
  assert.equal(first.get().data.get('playback', video).value.seconds, 11);
  first.get().data.put('playback', video, progress(22));
  first.dispose();
  d.conn.user = identity('b', '2');
  const restart = new PersonalClient(d.conn);
  d.requests.length = 0;
  await restart.sync();
  assert.equal(restart.get().phase, 'blocked');
  assert.equal(restart.get().data, undefined);
  assert.deepEqual(
    d.requests.map((r) => r.path),
    ['/api/sync/me'],
  );
  await restart.enable(d.conn.user);
  assert.equal(restart.get().data.get('playback', video), undefined);
  assert.equal(
    d.requests.some((r) => r.path.endsWith('/push')),
    false,
  );
  assert.equal(old.put('playback', video, progress(67)), false);
  restart.dispose();
});

test('revocation, workspace change and same-user rebinding revoke captured callbacks and cached views', async () => {
  for (const cause of ['revoked', 'workspace', 'rebound', 'root', 'token']) {
    const d = host()(identity('a', '1'));
    await d.client.enable(d.conn.user);
    const data = d.client.get().data;
    data.put('history', video, { media: 'video' });
    if (cause === 'revoked') d.conn.user = null;
    if (cause === 'workspace') d.conn.current = () => false;
    if (cause === 'rebound') d.conn.user = identity('a', '2');
    if (cause === 'root') d.conn.user.spaceId = 'b'.repeat(32);
    if (cause === 'token') d.client.lock();
    await d.client.sync();
    assert.equal(d.client.get().phase, 'blocked');
    assert.equal(data.items('history').length, 0);
    assert.equal(data.put('history', video, { media: 'video' }), false);
    assert.equal(
      d.requests.some((r) => r.path.endsWith('/push')),
      false,
    );
    d.client.dispose();
  }
});

test('an acknowledgement cannot erase edits made in flight, advance pull cursor or accept foreign keys', () => {
  const storage1 = storage();
  const rep = new Replica(
    storage1,
    'k',
    () => true,
    () => {},
  );
  rep.put('playback', video, progress(14));
  const sent = rep.batch();
  rep.put('playback', video, progress(22));
  const saved = { kind: 'playback', key: video, revision: 4, updatedAt: 200, value: progress(14) };
  assert.throws(() =>
    rep.accept(sent, { applied: [{ ...saved, key: bookKey('unrelated') }], conflicts: [] }),
  );
  rep.accept(sent, { applied: [saved], conflicts: [] });
  assert.equal(rep.cursor, 0);
  assert.equal(rep.batch()[0].base, 4);
  assert.equal(rep.batch()[0].value.seconds, 22);
  const restored = new Replica(
    storage1,
    'k',
    () => true,
    () => {},
  );
  assert.deepEqual(restored.batch(), rep.batch());
  assert.throws(() => rep.merge({ items: [saved], cursor: 6, more: false }));
  rep.merge({ items: [saved], cursor: 4, more: false });
  assert.equal(rep.cursor, 4);
  assert.equal(rep.get('playback', video).value.seconds, 22);
});

test('a host restart seals edits until the user, root and binding have all been verified again', async () => {
  const d = host()(identity('a', '8'));
  await d.client.enable(d.conn.user);
  const locked = d.client.get().data;
  const reference = progress(32);
  locked.put('playback', video, reference);
  reference.title = 'private';
  reference.seconds = 70;
  assert.deepEqual(locked.batch()[0].value, progress(32));
  d.client.workspaceChanged();
  assert.equal(d.client.get().phase, 'blocked');
  assert.equal(locked.get('playback', video), undefined);
  const fresh = new PersonalClient(d.conn);
  assert.equal(fresh.get().data, undefined);
  await fresh.sync();
  assert.equal(fresh.get().data.get('playback', video).value.seconds, 32);
  fresh.get().data.put('playback', video, progress(42));
  fresh.dispose();
  d.conn.user = identity('b', '9');
  const switched = new PersonalClient(d.conn);
  await switched.sync();
  assert.equal(switched.get().phase, 'blocked');
  assert.equal(d.conn.storage.entries.size, 0);
  switched.dispose();
});

test('authorized business objects resume without leaking paths, chapter titles, or source keys', async () => {
  const create = host();
  const first = create(identity('a', '3')),
    second = create(identity('a', '4'));
  for (const d of [first, second]) await d.client.enable(d.conn.user);
  const a = first.client.get().data,
    b = second.client.get().data;
  const movie = { path: 'D:\\private\\示例.mp4', title: '示例', size: 812, modifiedAt: 123456 };
  const book = {
    id: 'private-book-id',
    section: 9,
    sections: 15,
    fraction: 0.5,
    currentTitle: 'secret from shelf',
    format: 'epub',
    readAt: 123456,
  };
  const song = {
    source: 'host',
    id: 'private-track-id',
    title: '原曲',
    duration: 300,
    path: 'C:/hidden/audio.opus',
  };
  const pos = { section: 5, sections: 15, fraction: 0.785, label: 'private chapter' };
  assert.equal(readingView(book, a).readAt, null);
  assert.equal(readingView(book, a).section, 0);
  assert.equal(readingView(book, a).currentTitle, null);
  const guard = a.guard();
  saveVideo(a, movie, 35, 70, guard);
  favorite(a, movie);
  saveReading(a, book.id, pos, guard);
  editMark(a, book.id, pos, false);
  saveAudio(a, song, 78, guard);
  a.put('history', musicKey(song), { media: 'music' });
  a.put('favorite', musicKey(song), { media: 'music' });
  a.put('favorite', liveKey('station'), { media: 'live' });
  a.put('preference', prefKey('video'), { rate: 1.5, autoNext: false });
  assert.doesNotMatch(JSON.stringify(a.batch()), /private|D:|C:|原曲|示例|station|secret|chapter|hidden/i);
  await first.client.sync();
  await second.client.sync();
  const secondMovie = { ...movie, path: '/shared/示例.mp4' };
  const resumed = videoRecords(b, [secondMovie]);
  assert.equal(resumed[0].path, secondMovie.path);
  assert.equal(resumed[0].position, 35);
  assert.equal(resumed[0].favorite, true);
  assert.deepEqual(videoRecords(b, [{ ...secondMovie, size: 55 }]), []);
  assert.equal(readingView(book, b).section, 5);
  assert.equal(readingView(book, b).fraction, 0.785);
  assert.equal(readingView({ ...book, sections: 1 }, b).readAt, null);
  assert.deepEqual(personalMarks(b, book.id, 15, '节'), [{ section: 5, fraction: 0.785, label: '第 6 节' }]);
  assert.deepEqual(personalMarks(b, 'other', 15, '节'), []);
  assert.equal(resumeAudio(b, song), 78);
  assert.equal(resumeAudio(b, { ...song, duration: 205 }), 0);
  assert.deepEqual(resolveMusic(b, new Map(), 'favorite', []), []);
  assert.deepEqual(resolveMusic(b, new Map([[musicKey(song), song]]), 'favorite', []), [song]);
  assert.equal(b.get('favorite', liveKey('station')).value.media, 'live');
  assert.equal(b.get('preference', prefKey('video')).value.rate, 1.5);
  removeVideo(b, video);
  editMark(b, book.id, pos, true);
  await second.client.sync();
  await first.client.sync();
  saveVideo(a, movie, 46, 70, guard);
  assert.equal(a.get('playback', video), undefined);
  assert.equal(a.get('favorite', video).value.media, 'video');
  assert.equal(personalMarks(a, book.id, 15, '节').length, 0);
  first.client.dispose();
  second.client.dispose();
});

test('VOD ignores the legacy device shelf, preserves per-episode state and projects only authorized catalogues', async () => {
  const create = host();
  const phone = create(identity('a', '1')),
    tv = create(identity('a', '2'));
  for (const d of [phone, tv]) await d.client.enable(d.conn.user);
  const uid = '3'.repeat(64);
  const source = { uid, title: '本地片目', sourceIds: ['hidden-source'], newEpisodes: [1, 2], checkedAt: 0 };
  const book = {
    id: 'session-only',
    uid,
    episodes: [{ lines: 2 }, { lines: 1 }],
    title: source.title,
    saved: { ...source, favorite: true, following: true, position: { index: 1, seconds: 62 } },
  };
  let indexed = 0;
  const api = {
    open: async () => book,
    mark: () => assert.fail('default device shelf write'),
    forget: () => assert.fail('default device shelf deletion'),
    index: async (id) => {
      assert.equal(id, book.id);
      indexed++;
      return { item: source };
    },
    shelf: async () => ({ enabled: true, items: [source] }),
    revisit: async () => ({ ...book, saved: source }),
  };
  const adapt = (d) => personalVod(api, d.client, d.client.get().data, false);
  const first = adapt(phone);
  assert.equal((await first.open([])).saved, null);
  await first.mark(book.id, { action: 'follow', value: true });
  await first.mark(book.id, { action: 'favorite', value: true });
  await first.mark(book.id, { action: 'progress', index: 0, seconds: 70, duration: 70, finished: true });
  await first.mark(book.id, { action: 'progress', index: 1, seconds: 7, duration: 70, finished: false });
  assert.equal(indexed, 1);
  assert.doesNotMatch(JSON.stringify(phone.client.get().data.batch()), /session-only|hidden-source|本地片目/);
  await phone.client.sync();
  const second = adapt(tv);
  const shelf = await second.shelf();
  assert.equal(shelf.items[0].following, true);
  assert.equal(shelf.items[0].favorite, true);
  assert.deepEqual(shelf.items[0].watched, [1]);
  assert.deepEqual(shelf.items[0].newEpisodes, [2]);
  const continued = await second.revisit(uid);
  assert.equal(continued.saved.position.index, 1);
  assert.equal(continued.saved.position.seconds, 7);
  await second.forget(uid);
  await tv.client.sync();
  assert.deepEqual((await first.shelf()).items, []);
  await first.mark(book.id, { action: 'progress', index: 1, seconds: 48, duration: 70, finished: false });
  assert.equal(phone.client.get().data.get('episode', vodKey(uid)), undefined);
  phone.client.dispose();
  tv.client.dispose();
});
