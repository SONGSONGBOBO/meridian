import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import type { FileEntry, NetworkShareState } from '../../../lib/types';
import { copyText } from '../../../lib/utils';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogBody } from '../../../components/ui/dialog';

// Keep revocation available when the dialog is reopened, without persisting codes.
const links = new Map<string, { code: string; expires: number }>();

export default function ShareDialog({ entry, workspace, close }: { entry: FileEntry; workspace: string; close: () => void }) {
  const key = JSON.stringify([workspace, entry.path]);
  const [link, setLink] = useState(() => {
    const saved = links.get(key);
    return saved && saved.expires > Date.now() ? saved : undefined;
  });
  const [busy, setBusy] = useState(false);
  const [urls, setUrls] = useState<string[]>([]);
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    void invoke<NetworkShareState>('get_network_share_state').then(state => {
      setUrls(state.urls);
      setAddress(state.urls[0] ?? '');
      if (!state.enabled || !state.urls.length) setError('请连接 Wi-Fi 并在设置中开启局域网共享。');
    }).catch(e => setError(String(e)));
  }, []);
  useEffect(() => {
    if (!link) return;
    const timer = window.setTimeout(() => setLink(undefined), link.expires - Date.now());
    return () => window.clearTimeout(timer);
  }, [link]);
  const change = async () => {
    setBusy(true);
    setError('');
    try {
      if (link) {
        await invoke('revoke_file_link', { code: link.code });
        links.delete(key);
        setLink(undefined);
        toast.success('临时链接已撤销');
      } else {
        const code = await invoke<string>('share_file', { workspace, path: entry.path });
        const issued = { code, expires: Date.now() + 600_000 };
        for (const [k, v] of links) if (v.expires <= Date.now()) links.delete(k);
        links.set(key, issued);
        setLink(issued);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const url = link && address ? address + '/s/' + link.code : '';
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>分享单个文件</DialogTitle>
          <DialogDescription>同一局域网内，持有链接的人可在 10 分钟内下载此文件，无需配对。请只在可信网络使用。</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <p className="break-all text-sm font-medium">{entry.name}</p>
          {urls.length > 1 && <select aria-label="共享地址" className="w-full rounded-md border bg-card p-2" value={address}
            onChange={e => setAddress(e.target.value)}>{urls.map(u => <option key={u}>{u}</option>)}</select>}
          {url && link && <div className="flex flex-col items-center gap-2">
            <QRCodeSVG className="rounded-lg bg-white p-3" size={208} value={url} />
            <span className="text-xs text-muted-foreground">扫码下载 · {new Date(link.expires).toLocaleTimeString()} 到期</span>
          </div>}
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button onClick={change} loading={busy} disabled={!link && !address} variant={link ? 'secondary' : 'primary'}>
              {link ? '撤销链接' : '生成临时链接'}
            </Button>
            {url && <Button variant="primary" disabled={busy} onClick={() => void copyText(url).then(ok =>
              ok ? toast.success('临时链接已复制') : toast.error('无法复制链接'))}>复制链接</Button>}
          </div>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
