import { useQuery } from '@tanstack/react-query';
import { invoke } from '@tauri-apps/api/core';
import { MonitorSmartphone } from 'lucide-react';
import { Button } from '../../components/ui/button';

type PairRequest = {
  id: string;
  name: string;
  code: string;
  expiresIn: number;
};

type Props = {
  address: string | null;
  disabled: boolean;
  onDecision: (id: string, approve: boolean) => Promise<void>;
};

export function DevicePairRequests({ address, disabled, onDecision }: Props) {
  const { data: requests = [], error, refetch } = useQuery({
    queryKey: ['pair-requests'],
    queryFn: () => invoke<PairRequest[]>('list_pair_requests'),
    networkMode: 'always',
    refetchInterval: (query) => query.state.data?.length ? 1000 : 2500,
    refetchOnWindowFocus: 'always',
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  async function decide(id: string, approve: boolean) {
    await onDecision(id, approve);
    await refetch();
  }

  return (
    <section aria-label="设备配对申请" className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="flex items-center gap-1.5 font-medium">
          <MonitorSmartphone size={15} aria-hidden="true" />
          设备配对申请
        </h3>
        <p role="status" className="text-muted-foreground">
          {error ? '暂时无法读取配对申请，正在重试…' : requests.length
            ? '请核对申请设备上的 6 位数字。只有完全一致时才批准。'
            : '在 Apple 客户端或 Android TV 上申请配对，申请会显示在这里。'}
        </p>
        {address && <span className="ml-auto break-all text-muted-foreground">{address}</span>}
      </div>
      {!error && requests.length > 0 && (
        <ul className="divide-y divide-border rounded-lg border border-accent/30 bg-accent-soft px-3">
          {requests.map(({ id, name, code, expiresIn }) => (
            <li key={id} className="flex flex-wrap items-center gap-x-5 gap-y-2 py-2.5">
              <div className="min-w-0 flex-1 basis-32">
                <bdi className="break-all font-medium">{name}</bdi>
                <div className="mt-0.5 tabular-nums text-muted-foreground">
                  剩余 {Math.floor(expiresIn / 60)}:{String(expiresIn % 60).padStart(2, '0')}
                </div>
              </div>
              <strong className="text-xl font-semibold tabular-nums tracking-[0.14em]">{code}</strong>
              <div className="ml-auto flex gap-2">
                <Button size="sm" disabled={disabled} aria-label={`拒绝 ${name} 的申请 ${code}`}
                  onClick={() => void decide(id, false)}>拒绝</Button>
                <Button size="sm" variant="primary" disabled={disabled} aria-label={`批准 ${name} 只读访问 ${code}`}
                  onClick={() => void decide(id, true)}>批准只读访问</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
