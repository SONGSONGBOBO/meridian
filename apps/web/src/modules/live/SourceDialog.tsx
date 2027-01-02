import { useRef, useState } from 'react';
import { ClipboardPaste, FileUp, Link2, LockKeyhole } from 'lucide-react';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';
import { liveApi } from './api';
import { useAdminAction, useLive } from './context';
import { FormDialog, SecretField, Toggle } from './Forms';
import {
  detectContent, initialSource, maxFileSize, readSourceFile, shareLabel, sourceInput, sourceKind, sourcePatch,
  type ContentKind, type ImportMethod, type SourceDraft,
} from './sourcePolicy';
import type { Share, Source } from './types';

const methods = [
  ['link', Link2, '地址'], ['file', FileUp, '文件'], ['paste', ClipboardPaste, '粘贴'], ['xtream', LockKeyhole, 'Xtream'],
] as const;

export function SourceDialog({ source, guide, close }: {
  source?: Source; guide?: boolean; close: () => void;
}) {
  const { catalog } = useLive();
  const { busy, run, error, setError } = useAdminAction();
  const [draft, set] = useState(() => initialSource(source, guide));
  const [loading, setLoading] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [file, setFile] = useState('');
  const fileSerial = useRef(0);
  const kind = sourceKind(draft);
  const { method, content } = draft;
  const link = method === 'link' || method === 'xtream';
  const directAllowed = kind !== 'xtream' && kind !== 'guide';
  const change = (patch: Partial<SourceDraft>) => {
    set(prev => ({ ...prev, ...patch }));
    setConfirmed(false);
    setError('');
  };
  const switchMethod = (next: ImportMethod) => {
    if (next === method) return;
    fileSerial.current++;
    setLoading(false);
    setFile('');
    change({
      method: next, content: content === 'guide' && next !== 'xtream' ? 'guide' : 'channels',
      text: '', username: '', password: '', url: '', direct: false,
    });
  };

  async function readFile(selected?: File) {
    const serial = ++fileSerial.current;
    change({ text: '' });
    setFile('');
    setLoading(false);
    if (!selected) return;
    if (selected.size > maxFileSize) return setError('文件超过 16 MiB，请拆分后再试。');
    setLoading(true);
    try {
      const text = await readSourceFile(selected);
      if (serial !== fileSerial.current) return;
      if (!text.trim()) return setError('文件为空，请重新选择。');
      setFile(selected.name);
      set(prev => ({
        ...prev, name: prev.name || selected.name.replace(/\.[^.]+$/, '').slice(0, 128),
        content: detectContent(text, selected.name), text,
      }));
    } catch (cause) {
      if (serial !== fileSerial.current) return;
      setError(cause instanceof RangeError ? '解压后超过 16 MiB，请拆分后再导入。'
        : cause instanceof Error && cause.message === 'no-gzip' ? '此浏览器不支持解压，请先解压后再导入。'
          : '无法读取文件，请检查 UTF-8 编码或压缩文件是否完整。');
    } finally {
      if (serial === fileSerial.current) setLoading(false);
    }
  }

  const save = () => {
    if (source && JSON.stringify(catalog.sources.find(s => s.id === source.id)) !== JSON.stringify(source)) {
      return setError('来源已变化，请关闭后重新编辑。');
    }
    const input = sourceInput(draft, source);
    if (typeof input === 'string') return setError(input);
    const patch = source && sourcePatch(input, source);
    if (patch && ('url' in patch || 'username' in patch || 'password' in patch) && !confirmed) {
      setConfirmed(true);
      return;
    }
    void run(w => source && patch ? liveApi.changeSource(w, source.id, patch) : liveApi.addSource(w, input),
      result => source ? '来源已更新' : '已导入 ' + result.count + (kind === 'guide' ? ' 个节目' : ' 条线路'), close);
  };
  return (
    <FormDialog size="lg" title={source ? '编辑来源' : '添加来源'}
      description={source ? '保存后共享设置立即生效。' : '支持 M3U、TXT、JSON、XMLTV 和 Xtream。请只添加有权使用的内容。'}
      submit={confirmed ? '确认替换' : source ? '保存来源' : '导入'} close={close}
      save={save} busy={busy} error={error || (confirmed ? '新地址或账号会重新获取来源并替换当前内容，请再次确认。' : '')}
      disabled={loading}>
      {!source && <div role="group" className="live-methods" aria-label="导入方式">
        {methods.map(([value, Icon, title]) => (
          <button key={value} type="button" aria-pressed={value === method} onClick={() => switchMethod(value)}>
            <Icon size={16} />{title}
          </button>
        ))}
      </div>}
      <div className="live-split">
        <label className="live-field">{content === 'single' ? '频道名称' : '来源名称'}
          <Input value={draft.name} required maxLength={128} placeholder={kind === 'guide' ? '例如 本周节目单' : '例如 客厅电视'}
            onChange={e => change({ name: e.target.value })} />
        </label>
        {!source && method !== 'xtream' && <label className="live-field">内容类型
          <select className="live-select" value={content}
            onChange={e => change({ content: e.target.value as ContentKind, direct: false })}>
            <option value="channels">{link ? '频道订阅' : '频道列表'}</option>
            {link && <option value="single">单个直播地址</option>}
            <option value="guide">XMLTV 节目单</option>
          </select>
        </label>}
      </div>
      {link && <SecretField label={method === 'xtream' ? 'Xtream 服务地址' : content === 'single' ? '直播地址' : '订阅地址'}
        value={draft.url} required change={url => change({ url })} placeholder={method === 'xtream'
          ? 'https://tv.example.com' : '粘贴完整地址'} />}
      {method === 'xtream' && <>
        <div className="live-split">
          <SecretField label="账号" value={draft.username} maxLength={256} required={!source}
            change={username => change({ username })} placeholder={source ? '留空保留原账号' : '输入账号'} />
          <SecretField label="密码" value={draft.password} maxLength={512} required={!source}
            change={password => change({ password })} placeholder={source ? '留空保留原密码' : '输入密码'} />
        </div>
        <p className="live-hint">公网服务需使用 HTTPS。更换服务地址后，请重新输入账号和密码。</p>
      </>}
      {!source && method === 'file' && <label className="live-file">
        <FileUp size={22} />
        <strong>{loading ? '正在读取…' : file || '选择文件'}</strong>
        <small>UTF-8 文本或 GZIP 压缩文件，解压后最多 16 MiB</small>
        <input aria-label="选择频道或节目单文件" type="file" accept=".m3u,.m3u8,.txt,.json,.xml,.xmltv,.gz"
          onChange={e => { void readFile(e.target.files?.[0]); e.target.value = ''; }} />
      </label>}
      {!source && method === 'paste' && <label className="live-field">粘贴内容
        <Textarea autoComplete="off" autoCapitalize="none" spellCheck={false} rows={5}
          required value={draft.text} placeholder={content === 'guide' ? '粘贴 XMLTV 内容' : '可直接粘贴频道列表，或每行填写「频道名,直播地址」'}
          onChange={e => change({ text: e.target.value,
            content: detectContent(e.target.value) === 'guide' ? 'guide' : content })} />
      </label>}
      {link && kind !== 'list' && <label className="live-field">更新间隔（小时）
        <Input type="number" min={0} max={8760} step={1} required value={draft.refreshHours}
          onChange={e => change({ refreshHours: Number(e.target.value) })} />
        <small>设为 0 可关闭自动更新。更新会替换此来源的{kind === 'guide' ? '节目单' : '线路和手动修改'}。</small>
      </label>}
      {kind === 'guide' && <p className="live-hint">节目单 ID 需和频道的 tvg-id 匹配。节目单可以单独设置共享范围。</p>}
      <div className="live-form-section">
        <label className="live-field">共享范围
          <select className="live-select" value={draft.share} onChange={e => change({ share: e.target.value as Share })}>
            {Object.entries(shareLabel).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select>
        </label>
        {draft.share === 'selected' && <div className="live-devices">
          {!catalog.devices.length && <p className="live-hint">还没有可选设备，请先在主机配对。</p>}
          {catalog.devices.map(device => (
            <label key={device.id}><input type="checkbox" checked={draft.devices.includes(device.id)}
              onChange={e => change({ devices: e.target.checked ? [...draft.devices, device.id]
                : draft.devices.filter(d => d !== device.id) })} />{device.name}</label>
          ))}
        </div>}
        {source && <Toggle label="启用来源" value={draft.enabled} change={enabled => change({ enabled })} />}
        <Toggle label="允许局域网地址" help="仅在信任来源时开启，允许主机访问明确指定的内网地址。"
          value={draft.lan} change={lan => change({ lan })} />
        {directAllowed && <Toggle label="允许原生客户端直连" value={draft.direct}
          help="会向获准设备提供原始线路地址，可能包含凭据。浏览器始终经主机播放。"
          change={direct => change({ direct })} />}
      </div>
    </FormDialog>
  );
}
