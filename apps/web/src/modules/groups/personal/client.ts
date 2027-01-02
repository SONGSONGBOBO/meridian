import {
  fingerprint,
  sameBinding,
  validBinding,
  validIdentity,
  type Ack,
  type Binding,
  type Identity,
  type Page,
  type Panel,
} from './protocol.ts';
import { Replica } from './replica.ts';

export class SyncError extends Error {
  status: number;
  code: string;
  constructor(status: number, text: string, code = '') {
    super(text);
    this.status = status;
    this.code = code;
  }
}

export interface Connection {
  desktop: boolean;
  // No raw credentials in keys, entries, errors or notifications.
  key: string;
  storage: Storage | null;
  current(): boolean;
  send<T>(path: string, body?: unknown): Promise<T>;
}
export type Snapshot = {
  phase: 'local' | 'checking' | 'active' | 'offline' | 'blocked';
  busy: boolean;
  message: string;
  time?: number;
  me?: Identity;
  data?: Replica;
  version: number;
};
const local = (): Snapshot => ({ phase: 'local', busy: false, message: '', version: 0 });
const changed = '身份或授权已变化，个人同步已暂停。请核对成员后重新开启。';
const offline = '暂时无法连接主机。恢复连接后会核对身份，再同步本设备的更改。';

export class PersonalClient {
  private conn: Connection;
  private input: string;
  private expected?: Binding;
  private snapshot = local();
  private subscribers = new Set<() => void>();
  private generation = 0;
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private cloud?: Replica;
  private prefix: string;
  private trusted = false;
  private saved = false;
  private paused?: Binding;

  constructor(conn: Connection) {
    this.conn = conn;
    this.prefix = 'meridian.personal.v1.' + conn.key;
    this.input = conn.desktop ? '/api/sync/profiles/me' : '/api/sync/me';
    try {
      const saved = JSON.parse(conn.storage?.getItem(this.prefix) || 'null');
      if (validBinding(saved)) {
        this.expected = saved;
        this.saved = true;
        this.snapshot = { ...local(), phase: 'checking' };
      }
    } catch {
      /* No valid opt-in for this endpoint. */
    }
  }

  get = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  };

  private publish(next: Snapshot) {
    this.snapshot = next;
    for (const listener of this.subscribers) listener();
  }
  private update(patch: Partial<Snapshot> = {}) {
    this.publish({ ...this.snapshot, version: this.cloud?.version ?? 0, ...patch });
  }
  private authorized(g: number) {
    return g === this.generation && this.conn.current() && !!this.expected;
  }
  private consentMatches() {
    if (!this.saved) return true;
    try {
      const saved = JSON.parse(this.conn.storage?.getItem(this.prefix) || 'null');
      return validBinding(saved) && !!this.expected && sameBinding(this.expected, saved);
    } catch {
      return false;
    }
  }
  externalConsent = (key: string | null) => {
    if ((key === null || key === this.prefix) && this.expected && !this.consentMatches()) this.lock();
  };

  async discover() {
    const me = await this.conn.send<Identity>(this.input);
    if (!validIdentity(me) || !this.conn.current()) throw new SyncError(409, changed);
    return me;
  }
  async panel(body?: unknown) {
    if (!this.conn.desktop) throw new SyncError(403, '请在组主机管理成员。');
    const state = await this.conn.send<Panel>('/api/sync/profiles', body);
    if (!this.conn.current()) throw new SyncError(409, changed);
    if (this.expected && state.devices.find((d) => d.local)?.bindingId !== this.expected.bindingId)
      this.lock();
    return state;
  }

  enable = (identity: Identity) => {
    if (!validIdentity(identity) || !this.conn.current() || this.expected) return;
    if (this.paused && !sameBinding(this.paused, identity)) this.erase(this.paused);
    this.paused = undefined;
    const { spaceId, profileId, bindingId } = identity;
    this.expected = { spaceId, profileId, bindingId };
    this.publish({ ...local(), phase: 'checking' });
    return this.sync();
  };

  private namespace(binding: Binding) {
    return this.prefix + '.' + fingerprint(binding.spaceId, binding.profileId, binding.bindingId);
  }

  private erase(binding: Binding) {
    const storage = this.conn.storage;
    if (!storage) return;
    const prefix = this.namespace(binding) + '.';
    try {
      // A mismatch at startup is detected before the outbox has been loaded.
      // Purge by the previous binding's namespace without reading its contents.
      for (let i = storage.length - 1; i >= 0; i--) {
        const key = storage.key(i);
        if (key?.startsWith(prefix)) storage.removeItem(key);
      }
      const saved = JSON.parse(storage.getItem(this.prefix) || 'null');
      if (validBinding(saved) && sameBinding(saved, binding)) storage.removeItem(this.prefix);
    } catch {
      /* Never unlock an old session on a storage failure. */
    }
  }

  private reset(discard: boolean) {
    ++this.generation;
    clearTimeout(this.timer);
    this.cloud?.close(discard);
    this.cloud = undefined;
    this.running = undefined;
    if (discard && this.expected) this.erase(this.expected);
    if (discard && this.paused) this.erase(this.paused);
    this.paused = undefined;
    this.trusted = false;
    this.saved = false;
    this.expected = undefined;
  }
  disable = () => {
    this.reset(true);
    this.publish(local());
  };
  lock = () => {
    if (!this.expected) return;
    this.reset(true);
    this.publish({ ...local(), phase: 'blocked', message: changed });
  };
  workspaceChanged = () => {
    if (!this.expected) return;
    // The runtime workspace nonce also changes on a host restart. Seal the
    // outbox until a fresh connection verifies the same three durable IDs.
    const old = this.expected;
    this.reset(false);
    this.paused = old;
    this.publish({ ...local(), phase: 'blocked', message: '工作区已变化，请刷新页面并核对使用者。' });
  };
  dispose = () => {
    this.reset(false);
    this.subscribers.clear();
  };

  private changed = () => {
    this.update();
    clearTimeout(this.timer);
    this.timer = setTimeout(this.sync, 900);
  };

  sync = (): Promise<void> => {
    if (!this.expected) return Promise.resolve();
    if (!this.conn.current() || !this.consentMatches()) {
      this.lock();
      return Promise.resolve();
    }
    if (this.running) return this.running;
    clearTimeout(this.timer);
    const gen = this.generation;
    const expected = this.expected;
    const alive = () => this.authorized(gen);
    const visible = () => alive() && this.trusted;
    this.update({ busy: true });
    this.running = (async () => {
      try {
        // Check the full identity *before* even reading the offline outbox.
        const me = await this.discover();
        if (!alive()) return;
        if (!sameBinding(expected, me) || !this.consentMatches()) {
          this.lock();
          return;
        }
        if (!this.saved) {
          try {
            this.conn.storage?.setItem(this.prefix, JSON.stringify(expected));
            this.saved = !!this.conn.storage;
          } catch {
            /* This session only. */
          }
        }
        this.trusted = true;
        const namespace = this.namespace(me);
        const data = (this.cloud ??= new Replica(
          this.saved ? this.conn.storage : null,
          namespace,
          visible,
          this.changed,
        ));
        if (data.cursor > me.revision) {
          this.lock();
          return;
        }
        const bindingId = expected.bindingId;
        // Replay with the original base. Pulling first and rebasing an old
        // edit on a new tombstone would silently undo somebody else's delete.
        while (data.count) {
          const changes = data.batch();
          const result = await this.conn.send<Ack>(this.input + '/push', { bindingId, changes });
          if (!alive()) return;
          data.accept(changes, result);
        }
        let more = true;
        while (more) {
          const page = await this.conn.send<Page>(this.input + '/pull', { bindingId, after: data.cursor });
          if (!alive()) return;
          data.merge(page);
          more = page.more;
        }
        this.publish({
          phase: 'active',
          busy: false,
          data,
          me,
          time: Date.now(),
          message: '',
          version: data.version,
        });
      } catch (err) {
        if (!alive()) return;
        if (err instanceof SyncError && err.code === 'workspace_changed') {
          this.workspaceChanged();
          return;
        }
        if (err instanceof SyncError && [401, 403, 409].includes(err.status)) {
          this.lock();
          return;
        }
        // A failed first check never unlocks cached records or shared writes.
        const message =
          err instanceof SyncError && err.status === 507
            ? '个人同步空间已满。请在主机检查个人记录，暂时不要停用同步。'
            : offline;
        this.update({ phase: 'offline', message, busy: false });
      } finally {
        if (gen === this.generation) this.running = undefined;
      }
    })();
    return this.running;
  };
}
