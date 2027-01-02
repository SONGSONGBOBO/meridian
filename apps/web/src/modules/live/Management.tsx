import { useMemo, useState } from 'react';
import { Download, ListChecks, Pencil, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { IconButton } from '../../components/ui/icon-button';
import { Input } from '../../components/ui/input';
import { SyncLink } from '../groups/SyncLink';
import { liveApi } from './api';
import { ChannelDialog } from './ChannelDialog';
import { useAdminAction, useLive } from './context';
import { Confirm, FormDialog, Toggle, type Decision } from './Forms';
import { channelNumber, shortDate, stations, time, tune, watchable, type Selection } from './policy';
import { ProbeDialog } from './ProbeDialog';
import { SourceDialog } from './SourceDialog';
import { kindLabel, shareLabel } from './sourcePolicy';
import { Logo, StationSearch } from './Stations';
import type { Channel, ExportFormat, Settings, Source } from './types';
import './management.css';

type Panel = 'sources' | 'channels' | 'settings';
type Overlay =
  | { kind: 'source'; source?: Source; guide?: boolean }
  | { kind: 'channel'; channel: Channel }
  | { kind: 'probe'; channels: Channel[] }
  | { kind: 'confirm'; decision: Decision }
  | { kind: 'export' };

interface Props {
  importing: 'channels' | 'guide' | null;
  watch: (choice: Selection) => void;
}

export default function Management({ importing, watch }: Props) {
  const [panel, setPanel] = useState<Panel>('sources');
  const [overlay, open] = useState<Overlay | null>(importing ? { kind: 'source', guide: importing === 'guide' } : null);
  const close = () => open(null);
  const { catalog } = useLive();
  if (!catalog.admin) return null;

  return (
    <section className="live-library">
      <div className="live-toolbar">
        <div className="live-management-tabs" role="group" aria-label="管理项目">
          <button aria-pressed={panel === 'sources'} onClick={() => setPanel('sources')}>来源</button>
          <button aria-pressed={panel === 'channels'} onClick={() => setPanel('channels')}>频道</button>
          <button aria-pressed={panel === 'settings'} onClick={() => setPanel('settings')}>播放与录制</button>
        </div>
        {panel !== 'settings' && <Button variant="primary" size="sm" onClick={() => open({ kind: 'source' })}>
          <Plus size={15} />添加来源
        </Button>}
      </div>
      {panel === 'sources' && <Sources open={open} />}
      {panel === 'channels' && <Channels open={open} watch={watch} />}
      {panel === 'settings' && <Preferences />}
      {overlay?.kind === 'source' && <SourceDialog source={overlay.source} guide={overlay.guide} close={close} />}
      {overlay?.kind === 'channel' && <ChannelDialog channel={overlay.channel} close={close} />}
      {overlay?.kind === 'probe' && <ProbeDialog channels={overlay.channels} close={close} />}
      {overlay?.kind === 'confirm' && <Confirm decision={overlay.decision} close={close} />}
      {overlay?.kind === 'export' && <ExportDialog close={close} />}
    </section>
  );
}

type Open = { open: (overlay: Overlay) => void };

function Sources({ open }: Open) {
  const { catalog } = useLive();
  const ask = (source: Source, remove: boolean) => open({
    kind: 'confirm',
    decision: remove ? {
      title: '删除来源？', description: '「' + source.name + '」的线路或节目单会被移除，相关设备将无法访问。此操作无法撤销。',
      submit: '删除来源', success: '来源已删除', action: w => liveApi.deleteSource(w, source.id),
    } : {
      title: '更新来源？', description: '主机会重新获取「' + source.name + '」，替换此来源已有的内容和手动修改。获取失败时保留当前内容。',
      submit: '更新来源', success: '来源已更新', danger: false, action: w => liveApi.refreshSource(w, source.id),
    },
  });
  return (
    <>
      <div className="live-source-intro">
        <p>管理频道订阅和节目单。新来源默认仅主机可见。</p>
        <Button variant="ghost" size="sm" onClick={() => open({ kind: 'source', guide: true })}>添加节目单</Button>
      </div>
      {!catalog.sources.length && (
        <div className="live-empty">
          <h3>还没有直播来源</h3>
          <p>添加频道地址、频道列表或 Xtream 服务，再按需共享给设备。</p>
        </div>
      )}
      <div className="live-rows">
        {catalog.sources.map(source => (
          <article key={source.id} className="live-entry">
            <div className="live-entry-copy">
              <strong>{source.name}</strong>
              <p>{kindLabel[source.kind]}　{source.count}{source.kind === 'guide' ? ' 个节目' : ' 条线路'}　{shareLabel[source.share]}
                {source.share === 'selected' && '（' + source.devices.length + '）'}{source.direct && '　允许直连'}</p>
              {!!source.error && <small className="live-danger">更新失败，已保留上次内容。请检查地址或账号。</small>}
            </div>
            <div className="live-source-date">
              <span>{source.enabled ? source.refreshHours ? '每 ' + source.refreshHours + ' 小时更新'
                : source.url ? '手动更新' : '本地导入' : '已停用'}</span>
              {!!source.updatedAt && <small>{shortDate(source.updatedAt)} {time(source.updatedAt)}</small>}
            </div>
            <div className="live-actions">
              <SyncLink kind={source.kind === 'guide' ? 'guide' : 'live'} localId={source.id} name={source.name} />
              {!!source.url && <IconButton label={'更新来源 ' + source.name} onClick={() => ask(source, false)}><RefreshCw size={15} /></IconButton>}
              <Button size="sm" onClick={() => open({ kind: 'source', source })}><Pencil size={14} />编辑</Button>
              <IconButton label={'删除来源 ' + source.name} onClick={() => ask(source, true)}><Trash2 size={15} /></IconButton>
            </div>
          </article>
        ))}
      </div>
    </>
  );
}

function Channels({ open, watch }: Open & Pick<Props, 'watch'>) {
  const { catalog } = useLive();
  const [group, setGroup] = useState('');
  const [text, setText] = useState('');
  const [index, setIndex] = useState(0);
  const groups = useMemo(() => [...new Set(catalog.channels.map(c => c.group).filter(Boolean))], [catalog.channels]);
  const filtered = useMemo(() => stations(catalog.channels, { favorites: [], recent: [] }, 'all', group, text),
    [catalog.channels, group, text]);
  const pageSize = 50;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(index, pages - 1);
  const ask = (c: Channel) => open({
    kind: 'confirm',
    decision: {
      title: '删除频道？', description: '「' + c.name + '」和全部关联线路将被移除。订阅更新后，频道可能重新出现。',
      submit: '删除频道', success: '频道已删除', action: w => liveApi.deleteChannel(w, c.id),
    },
  });
  return (
    <>
      <div className="live-channel-tools">
        <StationSearch groups={groups} group={group} setGroup={g => { setGroup(g); setIndex(0); }}
          text={text} setText={q => { setText(q); setIndex(0); }} />
        <div className="live-actions">
          <Button size="sm" onClick={() => open({ kind: 'probe', channels: filtered })}
            disabled={!catalog.ffmpeg || !filtered.some(c => c.lines.some(l => l.enabled !== false))}>
            <ListChecks size={15} />批量测试
          </Button>
          <Button size="sm" onClick={() => open({ kind: 'export' })}
            disabled={!catalog.channels.some(c => c.lines.some(l => !l.managed))}>
            <Download size={15} />导出
          </Button>
        </div>
      </div>
      <div className="live-page-buttons">
        <span>{filtered.length} 个频道{!catalog.ffmpeg && '　主机缺少 FFmpeg，无法测试线路'}</span>
        {pages > 1 && <>
          <Button size="sm" disabled={!page} onClick={() => setIndex(page - 1)}>上一页</Button>
          <span>{page + 1} / {pages}</span>
          <Button size="sm" disabled={page + 1 >= pages} onClick={() => setIndex(page + 1)}>下一页</Button>
        </>}
      </div>
      <div className="live-rows">
        {filtered.slice(page * pageSize, (page + 1) * pageSize).map(c => {
          const [station] = watchable([c]);
          return (
            <article className="live-entry" key={c.id}>
              <span className="live-number">{channelNumber(c)}</span><Logo channel={c} />
              <div className="live-entry-copy">
                <strong>{c.name}</strong>
                <p>{c.group || '未分组'}　{c.lines.length} 条线路　{station ? station.lines[0].protocol.toUpperCase() : '已停用'}</p>
              </div>
              <div className="live-actions">
                <IconButton label={'收看 ' + c.name} disabled={!station} onClick={() => watch(tune(station))}><Play size={16} /></IconButton>
                <Button size="sm" variant="ghost" disabled={!station || !catalog.ffmpeg}
                  onClick={() => open({ kind: 'probe', channels: [c] })}>测试</Button>
                <Button size="sm" onClick={() => open({ kind: 'channel', channel: c })}>编辑</Button>
                <IconButton label={'删除频道 ' + c.name} onClick={() => ask(c)}><Trash2 size={15} /></IconButton>
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}

function ExportDialog({ close }: { close: () => void }) {
  const [format, setFormat] = useState<ExportFormat>('m3u');
  const [approved, setApproved] = useState(false);
  const { busy, error, run } = useAdminAction();
  return (
    <FormDialog title="导出频道列表" description="导出全部可导出线路，不受当前筛选影响。Xtream 账号线路不会导出。"
      submit="下载文件" error={error} busy={busy} close={close} disabled={!approved}
      save={() => void run((w, signal) => liveApi.download(w, format, signal), '已请求保存频道列表', close, false)}>
      <label className="live-field">文件格式
        <select className="live-select" value={format} onChange={e => setFormat(e.target.value as ExportFormat)}>
          <option value="m3u">M3U</option><option value="txt">TXT</option><option value="json">JSON</option>
        </select>
      </label>
      <label className="live-export-warning"><input type="checkbox" checked={approved} onChange={e => setApproved(e.target.checked)} />
        我了解文件包含原始播放地址，可能带有访问凭据，会妥善保管。</label>
    </FormDialog>
  );
}

const encoders: Record<Settings['encoder'], string> = {
  auto: '自动选择硬件', nvenc: 'NVIDIA NVENC', qsv: 'Intel Quick Sync', amf: 'AMD AMF',
  videotoolbox: 'Apple VideoToolbox', vaapi: 'VA-API',
};

function Preferences() {
  const { catalog } = useLive();
  const { run, error, busy } = useAdminAction();
  const [values, set] = useState(catalog.settings);
  return (
    <form className="live-preferences live-fields" onSubmit={e => {
      e.preventDefault();
      void run(w => liveApi.saveSettings(w, values), '播放与录制设置已保存');
    }}>
      {!catalog.ffmpeg && <p className="live-notice">主机尚未检测到 FFmpeg，暂时仅可使用原流代理。</p>}
      <label className="live-field">主机硬件编码器
        <select className="live-select" value={values.encoder}
          onChange={e => set({ ...values, encoder: e.target.value as Settings['encoder'] })}>
          {Object.entries(encoders).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
        <small>优先使用原始视频。需要转码时，主机会尝试所选硬件。客户端解码由设备系统决定。</small>
      </label>
      <Toggle label="允许软件转码" help="硬件转码失败后可使用 CPU，会增加主机负载。"
        value={values.software} change={software => set({ ...values, software })} />
      <div className="live-split">
        <label className="live-field">时移窗口（分钟）
          <Input type="number" min={1} max={180} required value={values.timeshiftMinutes || ''}
            onChange={e => set({ ...values, timeshiftMinutes: Number(e.target.value) })} /><small>1 至 180 分钟</small>
        </label>
        <label className="live-field">录像空间上限（GiB）
          <Input type="number" min={1} max={500} required value={values.recordLimitGiB || ''}
            onChange={e => set({ ...values, recordLimitGiB: Number(e.target.value) })} /><small>1 至 500 GiB</small>
        </label>
      </div>
      {!!error && <p className="live-danger" role="alert">{error}</p>}
      <Button type="submit" variant="primary" loading={busy}>保存设置</Button>
    </form>
  );
}
