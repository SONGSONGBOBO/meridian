export interface Rates {
  read: number;
  write: number;
}
export interface Task {
  pid: number;
  parent: number;
  birth: string;
  startedAt: number | null;
  session: number;
  name: string;
  cpu: number | null;
  memory: number;
  privateBytes: number;
  io: Rates | null;
  threads: number;
  handles: number;
  app: boolean;
  protected: boolean;
}
export interface Snapshot {
  cpu: number | null;
  cores: (number | null)[];
  totalMemory: number;
  availableMemory: number;
  commit: number;
  commitLimit: number;
  uptimeSecs: number;
  disks: { name: string; total: number; free: number; rate: Rates | null }[];
  network: Rates | null;
  processes: Task[];
  ownPid: number;
  sampleMicros: number;
}
export type Group = 'all' | 'app' | 'background' | 'system';
export const groups: Record<Group, string> = {
  all: '全部进程',
  app: '应用',
  background: '后台',
  system: '系统',
};
export function category(task: Task): Exclude<Group, 'all'> {
  return task.session === 0 ? 'system' : task.app ? 'app' : 'background';
}
export function identity(task: Task) {
  return task.pid + '@' + task.birth;
}
export const columns = {
  name: '名称',
  pid: 'PID',
  cpu: 'CPU',
  memory: '内存',
  read: 'I/O 读取',
  write: 'I/O 写入',
  threads: '线程',
};
export type SortKey = keyof typeof columns;
export type Sort = { key: SortKey; desc: boolean };
const names = new Intl.Collator('zh-CN', { sensitivity: 'base', numeric: true });
function value(task: Task, key: Exclude<SortKey, 'name'>) {
  return key === 'read' || key === 'write' ? (task.io?.[key] ?? null) : task[key];
}
export function listTasks(tasks: Task[], group: Group, query: string, sort: Sort) {
  const word = query.toLowerCase().trim();
  const counts = { all: tasks.length, app: 0, background: 0, system: 0 };
  const items = tasks.filter((task) => {
    const kind = category(task);
    counts[kind]++;
    return (
      (group === 'all' || group === kind) &&
      (!word || task.name.toLowerCase().includes(word) || String(task.pid).includes(word))
    );
  });
  const { key, desc } = sort;
  items.sort((a, b) => {
    let diff: number;
    if (key === 'name') diff = names.compare(a.name, b.name);
    else {
      const x = value(a, key),
        y = value(b, key);
      if (x === null || y === null) return Number(x === null) - Number(y === null) || a.pid - b.pid;
      diff = x - y;
    }
    return (desc ? -diff : diff) || a.pid - b.pid;
  });
  return { items, counts };
}

export function diskRate(s: Snapshot) {
  let read = 0,
    write = 0,
    count = 0;
  for (const d of s.disks)
    if (d.rate) {
      read += d.rate.read;
      write += d.rate.write;
      count++;
    }
  return count ? { read, write } : null;
}
export function point(s: Snapshot) {
  const disk = diskRate(s);
  return {
    cpu: s.cpu,
    memory: 100 * (1 - s.availableMemory / s.totalMemory),
    disk: disk ? disk.read + disk.write : null,
    network: s.network ? s.network.read + s.network.write : null,
  };
}
export type Point = ReturnType<typeof point>;
export function bytes(v: number | null | undefined, precision = 1) {
  if (v == null) return '—';
  const i = Math.min(5, Math.max(0, Math.floor(Math.log2(Math.max(v, 1)) / 10)));
  return (
    (v / 1024 ** i).toFixed(i === 0 ? 0 : precision) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB', 'PB'][i]
  );
}
export const rate = (v: number | null | undefined) => (v == null ? '—' : bytes(v) + '/s');
export const percent = (v: number | null) => (v == null ? '—' : v.toFixed(1) + '%');
export function uptime(seconds: number) {
  return (
    (seconds >= 86400 ? Math.floor(seconds / 86400) + ' 天 ' : '') +
    Math.floor((seconds / 3600) % 24) +
    ' 小时 ' +
    Math.floor((seconds / 60) % 60) +
    ' 分钟'
  );
}
export const ROW_HEIGHT = 38;
export const HEADER_HEIGHT = 36;
export function rowWindow(count: number, scroll: number, height: number) {
  const start = Math.max(0, Math.min(count, Math.floor(scroll / ROW_HEIGHT)) - 5);
  const end = Math.min(count, Math.ceil((scroll + height) / ROW_HEIGHT) + 5);
  return { start, end, before: start * ROW_HEIGHT, after: (count - end) * ROW_HEIGHT };
}
