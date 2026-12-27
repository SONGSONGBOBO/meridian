import { useId, useState, type CSSProperties } from 'react';
import { Cpu, MemoryStick, HardDrive, ArrowDownUp, ChevronRight } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../../components/ui/dialog';
import { bytes, diskRate, percent, rate, uptime, type Point, type Snapshot } from './model';

const resources = {
  cpu: { title: 'CPU', icon: Cpu, color: 'var(--accent)' },
  memory: { title: '内存', icon: MemoryStick, color: 'var(--task-violet)' },
  disk: { title: '磁盘', icon: HardDrive, color: 'var(--task-teal)' },
  network: { title: '网络', icon: ArrowDownUp, color: 'var(--task-amber)' },
};
type Metric = keyof Point;

function Trend({
  history,
  metric,
  large = false,
}: {
  history: Point[];
  metric: Metric;
  large?: boolean;
}) {
  const id = useId();
  const data = history.map((p) => p[metric]);
  const max =
    metric === 'memory' || metric === 'cpu'
      ? 100
      : Math.max(1024, ...data.map((v) => v ?? 0)) * 1.12;
  const segments: string[][] = [];
  data.forEach((v, i) => {
    if (v == null) return;
    if (i === 0 || data[i - 1] == null) segments.push([]);
    const x = 300 - ((data.length - 1 - i) * 300) / 59;
    segments[segments.length - 1].push(x.toFixed(2) + ',' + (58 - (55 * v) / max).toFixed(2));
  });
  return (
    <svg
      viewBox="0 0 300 60"
      preserveAspectRatio="none"
      aria-hidden="true"
      className={large ? 'h-32 w-full' : 'tm-chart'}
    >
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity=".22" />
          <stop offset="100%" stopColor="currentColor" stopOpacity=".025" />
        </linearGradient>
      </defs>
      {[15, 30, 45].map((y) => (
        <path
          key={y}
          d={'M0 ' + y + 'h300'}
          stroke="currentColor"
          strokeDasharray="2 4"
          opacity=".13"
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {segments.map((segment, i) => {
        const first = segment[0].split(',')[0],
          last = segment[segment.length - 1].split(',')[0];
        return (
          <g key={i}>
            <polygon
              points={[first + ',60', ...segment, last + ',60'].join(' ')}
              fill={'url(#' + id + ')'}
            />
            <polyline
              points={segment.join(' ')}
              stroke="currentColor"
              strokeWidth="1.65"
              fill="none"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
            {segment.length === 1 && (
              <circle cx={first} cy={segment[0].split(',')[1]} r="2" fill="currentColor" />
            )}
          </g>
        );
      })}
    </svg>
  );
}

function MetricDetails({ data, metric }: { data: Snapshot; metric: Metric }) {
  if (metric === 'cpu')
    return (
      <>
        <p className="mb-3 text-xs text-muted-foreground">
          {data.cores.length} 个逻辑处理器 · 已运行 {uptime(data.uptimeSecs)}
        </p>
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
          {data.cores.map((v, i) => (
            <div className="rounded-md border p-2" key={i}>
              <div className="flex justify-between gap-1 text-xs">
                <span className="text-muted-foreground">CPU {i}</span>
                {percent(v)}
              </div>
              <div className="mt-2 h-1 rounded bg-muted">
                <div className="h-full rounded bg-accent" style={{ width: (v ?? 0) + '%' }} />
              </div>
            </div>
          ))}
        </div>
      </>
    );
  if (metric === 'disk')
    return (
      <div className="space-y-4">
        {!data.disks.length && <p>未检测到可读取的固定卷</p>}
        {data.disks.map((d) => (
          <div key={d.name}>
            <div className="flex items-center justify-between">
              <strong>{d.name}</strong>
              <span>
                可用 {bytes(d.free)} / {bytes(d.total)}
              </span>
            </div>
            <div className="my-2 h-1.5 rounded bg-muted">
              <div
                className="h-full rounded bg-current"
                style={{
                  width: 100 - (100 * d.free) / Math.max(d.total, 1) + '%',
                  color: resources.disk.color,
                }}
              />
            </div>
            <div className="text-xs text-muted-foreground">
              {d.rate
                ? '读取 ' + rate(d.rate.read) + '　写入 ' + rate(d.rate.write)
                : '暂无读写速率'}
            </div>
          </div>
        ))}
        <p className="text-xs text-muted-foreground">
          容量每 20 秒更新。总速率仅统计提供读写计数器的本地固定卷。
        </p>
      </div>
    );
  const fields =
    metric === 'memory'
      ? [
          ['物理内存', bytes(data.totalMemory)],
          ['使用中', bytes(data.totalMemory - data.availableMemory)],
          ['可用内存', bytes(data.availableMemory)],
          ['已提交 / 上限', bytes(data.commit) + ' / ' + bytes(data.commitLimit)],
        ]
      : [
          ['接收', rate(data.network?.read)],
          ['发送', rate(data.network?.write)],
        ];
  return (
    <>
      <dl className="grid grid-cols-2 gap-4">
        {fields.map(([key, v]) => (
          <div key={key}>
            <dt className="text-xs text-muted-foreground">{key}</dt>
            <dd className="mt-1 font-medium">{v}</dd>
          </div>
        ))}
      </dl>
      {metric === 'network' && (
        <p className="mt-4 text-xs text-muted-foreground">
          汇总已连接的非回环网络接口，包含虚拟网卡。
        </p>
      )}
    </>
  );
}

export default function Resources({ data, history }: { data: Snapshot; history: Point[] }) {
  const [detail, setDetail] = useState<Metric | null>(null);
  const latest = history[history.length - 1];
  const disk = diskRate(data);
  const fields: Record<Metric, [string, string]> = {
    cpu: [percent(data.cpu), data.cores.length + ' 个逻辑处理器'],
    memory: [
      percent(latest.memory),
      bytes(data.totalMemory - data.availableMemory) + ' / ' + bytes(data.totalMemory),
    ],
    disk: [
      rate(latest.disk),
      disk ? '读 ' + rate(disk.read) + '　写 ' + rate(disk.write) : data.disks.length + ' 个固定卷',
    ],
    network: [
      rate(latest.network),
      '收 ' + rate(data.network?.read) + '　发 ' + rate(data.network?.write),
    ],
  };
  return (
    <>
      <section aria-label="资源趋势" className="tm-resources">
        {(Object.keys(resources) as Metric[]).map((key) => {
          const { title, icon: Icon, color } = resources[key];
          return (
            <button
              type="button"
              key={key}
              onClick={() => setDetail(key)}
              className="tm-resource"
              style={{ '--chart': color } as CSSProperties}
              aria-label={'查看' + title + '详情'}
            >
              <span className="flex items-center gap-2 text-[13px] font-medium">
                <Icon size={16} style={{ color }} />
                {title}
                <ChevronRight size={14} className="ml-auto text-subtle-foreground" />
              </span>
              <strong className="my-1 block text-[23px] leading-7 font-semibold tracking-tight">
                {fields[key][0]}
              </strong>
              <span className="block truncate text-xs text-muted-foreground" title={fields[key][1]}>
                {fields[key][1]}
              </span>
              <Trend history={history} metric={key} />
            </button>
          );
        })}
      </section>
      <Dialog
        open={detail != null}
        onOpenChange={(open) => {
          if (!open) setDetail(null);
        }}
      >
        {detail && (
          <DialogContent size="lg" className="tabular-nums">
            <div className="overflow-y-auto p-6">
              <DialogTitle>
                {resources[detail].title} · {fields[detail][0]}
              </DialogTitle>
              <DialogDescription className="mt-1 text-xs">
                最近 {history.length} 次采样
                {detail === 'disk'
                  ? ' · 读取与写入总速率'
                  : detail === 'network'
                    ? ' · 接收与发送总速率'
                    : ''}
              </DialogDescription>
              <div
                className="my-5 overflow-hidden rounded-md border"
                style={{ color: resources[detail].color }}
              >
                <Trend history={history} metric={detail} large />
              </div>
              <MetricDetails data={data} metric={detail} />
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
