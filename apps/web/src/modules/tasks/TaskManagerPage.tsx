import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Activity, Ban, Info, Pause, Play, RefreshCw, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog';
import { cn } from '../../lib/utils';
import {
  bytes,
  category,
  groups,
  identity,
  listTasks,
  percent,
  rate,
  uptime,
  type Group,
  type Sort,
  type Task,
} from './model';
import { ProcessTable } from './ProcessTable';
import Resources from './Resources';
import { useMonitor } from './useMonitor';
import './tasks.css';

function Details({
  task,
  close,
  end,
  busy,
}: {
  task: Task;
  close: () => void;
  end: () => void;
  busy: boolean;
}) {
  const [path, setPath] = useState('正在读取…');
  const { pid, birth } = task;
  useEffect(() => {
    let disposed = false;
    invoke<string>('task_image_path', { pid, birth }).then(
      (value) => {
        if (!disposed) setPath(value);
      },
      (e) => {
        if (!disposed) setPath(String(e));
      },
    );
    return () => {
      disposed = true;
    };
  }, [pid, birth]);
  const fields = [
    ['父进程 PID', task.parent],
    ['会话 ID', task.session],
    ['CPU', percent(task.cpu)],
    ['内存工作集', bytes(task.memory)],
    ['线程', task.threads],
    ['句柄', task.handles],
    ['I/O 读取', rate(task.io?.read)],
    ['I/O 写入', rate(task.io?.write)],
    ['私有提交', bytes(task.privateBytes)],
    ['启动时间', task.startedAt ? new Date(task.startedAt).toLocaleString() : '—'],
  ];
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close();
      }}
    >
      <DialogContent>
        <div className="overflow-y-auto p-6">
          <DialogTitle className="mr-7 break-all">{task.name}</DialogTitle>
          <DialogDescription className="mt-1 text-xs">
            {groups[category(task)]} · PID {pid}
            {task.protected ? ' · 受保护' : ''}
          </DialogDescription>
          <dl className="my-5 grid grid-cols-2 gap-4 tabular-nums">
            {fields.map(([k, v]) => (
              <div key={k}>
                <dt className="text-xs text-muted-foreground">{k}</dt>
                <dd className="mt-1">{v}</dd>
              </div>
            ))}
          </dl>
          <p className="mb-1 text-xs text-muted-foreground">程序路径</p>
          <p className="select-text rounded-md bg-muted p-2 font-mono text-xs break-all">{path}</p>
          <div className="mt-6 flex justify-end gap-2">
            <Button onClick={close}>关闭</Button>
            <Button variant="destructive" disabled={task.protected} loading={busy} onClick={end}>
              结束任务
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default function TaskManagerPage() {
  const { frame, error, paused, speeds, interval, pause, refresh, changeInterval } = useMonitor();
  const [group, setGroup] = useState<Group>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>({ key: 'cpu', desc: true });
  const [key, setKey] = useState('');
  const [detail, setDetail] = useState(false);
  const [busy, setBusy] = useState(false);
  const data = frame?.data;
  const { items, counts } = useMemo(
    () => listTasks(data?.processes ?? [], group, query, sort),
    [data, group, query, sort],
  );
  const selected = key ? items.find((p) => identity(p) === key) : undefined;
  useEffect(() => {
    if (key && !selected) {
      setKey('');
      setDetail(false);
    }
  }, [key, selected]);
  async function end() {
    if (!selected || selected.protected || busy) return;
    setBusy(true);
    try {
      const confirmed = await invoke<boolean>('end_task', {
        pid: selected.pid,
        birth: selected.birth,
      });
      if (confirmed) {
        toast.success('已结束 ' + selected.name + ' · PID ' + selected.pid);
        setDetail(false);
        setKey('');
        refresh();
      }
    } catch (e) {
      toast.error(String(e));
      refresh();
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="tm-page">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="mr-1 text-xl font-semibold tracking-tight">系统概览</h1>
        <span
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
          role="status"
        >
          <span
            className={cn(
              'size-1.5 rounded-full',
              error ? 'bg-danger' : paused ? 'bg-warning' : 'bg-success',
            )}
          />
          {error ? '刷新失败' : paused ? '已暂停' : '实时'}
        </span>
        {data && (
          <span className="hidden border-l pl-3 text-xs text-muted-foreground min-[1130px]:inline">
            已运行 {uptime(data.uptimeSecs)}
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          <select
            aria-label="刷新间隔"
            className="h-8 rounded-sm border bg-card px-2 text-xs"
            value={interval}
            onChange={(e) => changeInterval(Number(e.target.value))}
          >
            {speeds.map((ms) => (
              <option key={ms} value={ms}>
                每 {ms / 1000} 秒
              </option>
            ))}
          </select>
          <Button size="sm" onClick={pause}>
            {paused ? <Play size={13} /> : <Pause size={13} />}
            {paused ? '继续' : '暂停'}
          </Button>
          <Button size="sm" title="立即刷新" aria-label="立即刷新" onClick={refresh}>
            <RefreshCw size={14} />
          </Button>
        </div>
      </header>
      {error && (
        <div role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
          {error}
          {frame ? '，当前显示上次快照。' : ''}
        </div>
      )}
      {!frame || !data ? (
        !error && (
          <div
            role="status"
            className="flex items-center justify-center gap-2 py-24 text-muted-foreground"
          >
            <Activity size={18} />
            正在读取本机资源…
          </div>
        )
      ) : (
        <>
          <Resources data={data} history={frame.history} />
          <section className="tm-panel" aria-label="进程管理">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-3 py-2.5">
              <div className="flex gap-1" role="group" aria-label="进程分类">
                {(Object.keys(groups) as Group[]).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={group === kind}
                    onClick={() => {
                      setGroup(kind);
                      setKey('');
                    }}
                    title={
                      kind === 'app'
                        ? '有可见主窗口的进程'
                        : kind === 'system'
                          ? '会话 0 中的进程'
                          : undefined
                    }
                    className={cn(
                      'inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium',
                      group === kind
                        ? 'bg-accent-soft text-accent'
                        : 'text-muted-foreground hover:bg-muted',
                    )}
                  >
                    {groups[kind]}
                    <span className="text-xs opacity-80">{counts[kind]}</span>
                  </button>
                ))}
              </div>
              <label className="ml-auto flex h-8 min-w-44 items-center gap-2 rounded-md border px-2.5 text-muted-foreground focus-within:border-accent">
                <Search size={14} />
                <input
                  className="w-36 text-[13px] text-foreground outline-none xl:w-48"
                  aria-label="搜索进程"
                  placeholder="搜索名称或 PID"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setKey('');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setQuery('');
                  }}
                />
                <button
                  type="button"
                  aria-label="清除搜索"
                  onClick={() => setQuery('')}
                  className={!query ? 'invisible' : ''}
                >
                  <X size={14} />
                </button>
              </label>
            </div>
            <ProcessTable
              items={items}
              totalMemory={data.totalMemory}
              sort={sort}
              onSort={setSort}
              filter={group + query}
              selected={selected}
              onSelect={(task) => setKey(identity(task))}
              onDetails={(task) => {
                setKey(identity(task));
                setDetail(true);
              }}
            />
            <footer className="flex items-center gap-2 border-t px-4 py-2.5">
              <div className="mr-auto flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                {selected ? (
                  <>
                    <span className="truncate font-medium text-foreground">{selected.name}</span>
                    <span className="shrink-0">
                      PID {selected.pid}
                      {selected.protected ? ' · 受保护' : ''}
                    </span>
                  </>
                ) : (
                  <>
                    <span>{items.length} 个进程</span>
                    <span>·</span>
                    <span>
                      {new Date(frame.at).toLocaleTimeString('zh-CN', { hour12: false })} 更新
                    </span>
                    <span className="hidden lg:inline" title="Rust 采集耗时，不含传输和绘制">
                      ·　采样 {(data.sampleMicros / 1000).toFixed(1)} ms
                    </span>
                  </>
                )}
              </div>
              <Button size="sm" disabled={!selected} onClick={() => setDetail(true)}>
                <Info size={14} />
                详情
              </Button>
              <Button
                size="sm"
                variant={selected && !selected.protected ? 'destructive' : 'secondary'}
                disabled={!selected || selected.protected || !!error}
                loading={busy}
                onClick={end}
              >
                <Ban size={14} />
                结束任务
              </Button>
            </footer>
          </section>
          {detail && selected && (
            <Details task={selected} close={() => setDetail(false)} end={end} busy={busy} />
          )}
        </>
      )}
    </div>
  );
}
