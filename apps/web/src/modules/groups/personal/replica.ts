import {
  validChange,
  validEntry,
  validItem,
  type Ack,
  type Change,
  type Entry,
  type Item,
  type Kind,
  type Page,
} from './protocol.ts';

const token = (kind: Kind, key: string) => kind + '.' + key;
type Pending = { change: Change; at: number };
function badReply(): never {
  throw new Error('个人同步响应格式不正确');
}

function sameValue(a: Entry['value'], b: Entry['value']) {
  if (a === null || b === null) return a === b;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && (b as Record<string, unknown>)[k] === v)
  );
}

// Server records live in memory. Only the verified binding's small unsent
// changes survive reloads. No full library or metadata is copied to storage.
export class Replica {
  private records = new Map<string, Item>();
  private pending = new Map<string, Pending>();
  private external = new Map<string, number>();
  private storage: Storage | null;
  private prefix: string;
  private notify: () => void;
  private valid: () => boolean;
  private epoch = 0;
  private stale = new Set<string>();
  cursor = 0;
  version = 0;
  durable = true;

  constructor(storage: Storage | null, prefix: string, valid: () => boolean, notify: () => void) {
    this.storage = storage;
    this.prefix = prefix + '.';
    this.valid = valid;
    this.notify = notify;
    if (!storage) this.durable = false;
    if (!storage || !this.valid()) return;
    try {
      for (let i = 0; i < storage.length; i++) {
        const name = storage.key(i);
        if (!name?.startsWith(this.prefix)) continue;
        try {
          const change: Change = JSON.parse(storage.getItem(name) || 'null');
          if (!validChange(change)) continue;
          const key = token(change.kind, change.key);
          if (name === this.prefix + key) this.pending.set(key, { change, at: Date.now() });
        } catch {
          /* A damaged entry is never uploaded. */
        }
      }
    } catch {
      this.durable = false;
    }
  }

  get count() {
    return this.pending.size;
  }
  get conflicts() {
    return this.stale.size;
  }
  // Capture on opening a reader/player. A remote delete or conflicting update
  // blocks later automatic save events from this old playback session.
  guard() {
    return this.epoch;
  }

  get<K extends Kind>(kind: K, key: string): Item<K> | undefined {
    if (!this.valid()) return;
    const id = token(kind, key);
    const queued = this.pending.get(id);
    if (queued) {
      const { value, base } = queued.change;
      return value === null
        ? undefined
        : ({ kind, key, value, revision: base, updatedAt: queued.at } as Item<K>);
    }
    const record = this.records.get(id);
    return record?.value ? (record as Item<K>) : undefined;
  }

  items<K extends Kind>(kind: K): Item<K>[] {
    if (!this.valid()) return [];
    const rows: Item<K>[] = [];
    for (const { change } of this.pending.values()) {
      if (change.kind !== kind) continue;
      const value = this.get(kind, change.key);
      if (value) rows.push(value);
    }
    for (const [id, item] of this.records) {
      if (item.kind === kind && item.value !== null && !this.pending.has(id)) rows.push(item as Item<K>);
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt || b.revision - a.revision);
  }

  put<K extends Kind>(kind: K, key: string, value: Entry<K>['value'], guard = this.epoch) {
    if (!this.valid() || !validEntry({ kind, key, value })) return false;
    const id = token(kind, key);
    if ((this.external.get(id) ?? 0) > guard) {
      if (!this.stale.has(id)) {
        this.stale.add(id);
        this.notify();
      }
      return false;
    }
    const last = this.pending.get(id);
    const base = last?.change.base ?? this.records.get(id)?.revision ?? 0;
    // Capture the allowed scalar fields now. A later UI mutation must not add
    // a title, URL or credential to an already validated queued change.
    const snapshot = value === null ? null : { ...value };
    if (snapshot) Object.freeze(snapshot);
    const change: Change = { kind, key, value: snapshot, base };
    this.stale.delete(id);
    if (value === null) this.external.set(id, ++this.epoch);
    this.queue(id, change);
    this.version++;
    this.notify();
    return true;
  }

  private queue(id: string, change: Change) {
    this.pending.set(id, { change, at: Date.now() });
    try {
      this.storage?.setItem(this.prefix + id, JSON.stringify(change));
    } catch {
      this.durable = false;
    }
  }

  private remove(id: string, entry: Pending) {
    this.pending.delete(id);
    try {
      // Another tab may already have queued a newer change for the same item.
      if (this.storage?.getItem(this.prefix + id) === JSON.stringify(entry.change)) {
        this.storage.removeItem(this.prefix + id);
      }
    } catch {
      this.durable = false;
    }
  }

  batch() {
    const changes: Change[] = [];
    for (const entry of this.pending.values()) {
      changes.push(entry.change);
      if (changes.length === 100) break;
    }
    return changes;
  }

  accept(batch: Change[], result: Ack) {
    if (!this.valid()) return;
    const requested = new Map(batch.map((change) => [token(change.kind, change.key), change]));
    if (!Array.isArray(result?.applied) || !Array.isArray(result?.conflicts)) badReply();
    const all = [...result.applied, ...result.conflicts];
    const seen = new Set<string>();
    if (all.length !== batch.length) badReply();
    for (const item of all) {
      if (!validItem(item)) badReply();
      const id = token(item.kind, item.key);
      if (!requested.has(id) || seen.has(id)) badReply();
      seen.add(id);
    }
    for (const item of result.applied) {
      const sent = requested.get(token(item.kind, item.key))!;
      if (!item.revision || item.revision < sent.base || !sameValue(item.value, sent.value)) badReply();
    }
    for (const item of all) {
      const id = token(item.kind, item.key);
      const current = this.pending.get(id);
      if (!current) continue;
      this.records.set(id, item);
      const conflict = result.conflicts.includes(item);
      if (conflict || current.change === requested.get(id)) this.remove(id, current);
      else {
        // Rebase only a later local edit following a confirmed local write.
        this.queue(id, { ...current.change, base: item.revision });
      }
      if (conflict) {
        this.external.set(id, ++this.epoch);
        this.stale.add(id);
      }
    }
    this.version++;
    // Push acknowledgements cannot advance the pull cursor. Other clients may
    // have written unrelated records between these revisions.
  }

  merge(page: Page) {
    if (!this.valid()) return;
    if (
      !Array.isArray(page?.items) ||
      page.items.length > 200 ||
      typeof page.more !== 'boolean' ||
      (page.more && page.items.length !== 200)
    )
      badReply();
    let cursor = this.cursor;
    for (const item of page.items) {
      if (!validItem(item) || item.revision <= cursor) badReply();
      cursor = item.revision;
    }
    if (cursor !== page.cursor) badReply();
    for (const item of page.items) {
      const id = token(item.kind, item.key);
      if ((this.records.get(id)?.revision ?? 0) >= item.revision) continue;
      this.records.set(id, item);
      this.external.set(id, ++this.epoch);
      this.version++;
    }
    this.cursor = cursor;
  }

  close(discard: boolean) {
    if (discard) for (const [id, entry] of this.pending) this.remove(id, entry);
    this.records.clear();
    this.pending.clear();
    this.external.clear();
    this.stale.clear();
  }
}
