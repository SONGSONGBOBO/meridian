import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { liveApi, problem } from './api';
import { useLive } from './context';
import { probeAll, targets } from './probe';
import type { Channel, Probe } from './types';

export function ProbeDialog({ channels, close }: { channels: Channel[]; close: () => void }) {
  const { catalog } = useLive();
  const [line, setLine] = useState('');
  const [page, setPage] = useState(0);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(0);
  const [error, setError] = useState('');
  const ref = useRef<AbortController | null>(null);
  const results = useRef<Probe[]>([]);
  const ok = useRef(0);
  const all = useMemo(() => targets(channels), [channels]);
  const list = useMemo(() => line ? all.filter(t => t.line.id === line) : all, [line, all]);
  const perPage = 40;

  useEffect(() => () => ref.current?.abort(), []);

  function reset() {
    results.current = [];
    ok.current = 0;
    setDone(0);
    setPage(0);
    setError('');
  }

  async function start() {
    if (running || ref.current || !catalog.admin) return;
    reset();
    const controller = new AbortController();
    ref.current = controller;
    setRunning(true);
    try {
      await probeAll(list, controller.signal, ({ channel, line }, signal) =>
        liveApi.probe(catalog.workspaceId, channel.id, line.id, signal), result => {
        results.current.push(result);
        if (result.ok) ok.current++;
        setDone(results.current.length);
      });
    } catch (cause) {
      if (!controller.signal.aborted) setError(problem(cause));
    } finally {
      ref.current = null;
      setRunning(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent className="live-dialog" size="lg">
        <DialogHeader><div>
          <DialogTitle>线路测试</DialogTitle>
          <DialogDescription>主机依次连接已启用的线路，使用 FFmpeg 验证视频帧。测试会消耗流量，可随时停止。</DialogDescription>
        </div></DialogHeader>
        <DialogBody>
          {channels.length === 1 && all.length > 1 && (
            <select className="live-select" aria-label="测试线路" disabled={running} value={line}
              onChange={e => { reset(); setLine(e.target.value); }}>
              <option value="">全部线路</option>
              {all.map(t => <option key={t.line.id} value={t.line.id}>{t.line.name}</option>)}
            </select>
          )}
          <div className="live-test-status" role="status">
            <span>已测试 {done} / {list.length}</span><span>通过 {ok.current}　失败 {done - ok.current}</span>
          </div>
          <progress max={Math.max(1, list.length)} value={done} className="live-test-progress" />
          {list.slice(page * perPage, (page + 1) * perPage).map(({ channel, line }, index) => {
            const n = page * perPage + index;
            const result = results.current[n];
            const codec = result?.codec && /^[\w.-]{1,20}$/.test(result.codec) ? result.codec : '';
            return (
              <div className="live-test-row" key={line.id}>
                <div><strong>{channel.name}</strong><small>{line.name}　{line.protocol.toUpperCase()}</small></div>
                <div data-ok={result?.ok}>
                  {result ? result.ok ? '收到视频帧' : '未验证到画面' : running && n === done ? '正在连接…' : '待测试'}
                  {!!result && <small>
                    {!!result.width && !!result.height && result.width + ' × ' + result.height + '　'}
                    {codec && codec + '　'}{result.elapsedMs > 0 && result.elapsedMs + ' ms'}
                  </small>}
                </div>
              </div>
            );
          })}
          {list.length > perPage && <div className="live-page-buttons">
            <Button size="sm" disabled={!page} onClick={() => setPage(page - 1)}>上一页</Button>
            <span>{page + 1} / {Math.ceil(list.length / perPage)}</span>
            <Button size="sm" disabled={(page + 1) * perPage >= list.length} onClick={() => setPage(page + 1)}>下一页</Button>
          </div>}
          {!!error && <p className="live-danger" role="alert">{error}</p>}
        </DialogBody>
        <DialogFooter>
          <Button onClick={close}>关闭</Button>
          {running ? <Button onClick={() => ref.current?.abort()}>停止测试</Button>
            : <Button variant="primary" disabled={!list.length} onClick={() => void start()}>{done ? '重新测试' : '开始测试'}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
