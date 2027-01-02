import { useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { IconButton } from '../../components/ui/icon-button';
import { Input } from '../../components/ui/input';
import { liveApi } from './api';
import { useAdminAction, useLive } from './context';
import { FormDialog, SecretField } from './Forms';
import { addressIssue } from './sourcePolicy';
import type { Channel, ChannelInput } from './types';

type LineEdit = ChannelInput['lines'][number] & { key: string; managed: boolean };

export function ChannelDialog({ channel, close }: { channel: Channel; close: () => void }) {
  const { catalog } = useLive();
  const { run, error, setError, busy } = useAdminAction();
  const owners = catalog.sources.filter(s => s.kind !== 'guide' && s.kind !== 'xtream');
  const [name, setName] = useState(channel.name);
  const [number, setNumber] = useState(String(channel.number));
  const [group, setGroup] = useState(channel.group);
  const [tvgId, setTvgId] = useState(channel.tvgId);
  const [logoUrl, setLogo] = useState(channel.logoUrl ?? '');
  const [remove, setRemove] = useState('');
  const [serial, setSerial] = useState(1);
  const [lines, setLines] = useState<LineEdit[]>(() => channel.lines.map(line => ({
    key: line.id, id: line.id, sourceId: line.sourceId, url: line.url ?? '', name: line.name,
    catchup: line.catchup ?? '', managed: !!line.managed || catalog.sources.some(s => s.id === line.sourceId && s.kind === 'xtream'),
  })));

  function addLine() {
    const owner = owners.find(s => s.id === lines[0]?.sourceId) ?? owners.find(s => s.kind === 'list') ?? owners[0];
    if (!owner) return;
    setLines([...lines, {
      key: 'new-' + serial, sourceId: owner.id, url: '', name: '线路 ' + (lines.length + 1), managed: false,
    }]);
    setSerial(serial + 1);
  }
  function change(index: number, patch: Partial<LineEdit>) {
    setLines(prev => prev.map((line, n) => n === index ? { ...line, ...patch } : line));
  }
  function move(index: number, step: 1 | -1) {
    const next = lines.slice();
    const [line] = next.splice(index, 1);
    next.splice(index + step, 0, line);
    setLines(next);
  }
  function save() {
    if (JSON.stringify(catalog.channels.find(c => c.id === channel.id)) !== JSON.stringify(channel)) {
      return setError('频道已更新，请关闭后重新编辑。');
    }
    if (!name.trim()) return setError('请填写频道名称。');
    if (!lines.length || lines.some(l => !l.managed && !l.url.trim())) return setError('请填写所有播放线路的地址。');
    for (const [index, line] of lines.entries()) {
      if (line.managed) continue;
      const source = owners.find(s => s.id === line.sourceId);
      const issue = addressIssue(line.url.trim(), 'list', !!source?.lan);
      if (issue) return setError('线路 ' + (index + 1) + '　' + issue);
    }
    if (remove) return setError('请先确认或取消移除线路。');
    const body: ChannelInput = {
      name: name.trim(), number: Number(number), group: group.trim(), tvgId: tvgId.trim(), logoUrl: logoUrl.trim(),
      lines: lines.map(l => ({
        id: l.id, sourceId: l.sourceId, name: l.name.trim(), url: l.url.trim(), catchup: l.catchup?.trim(),
      })),
    };
    void run(w => liveApi.changeChannel(w, channel.id, body), '已保存频道和线路顺序', close);
  }

  return (
    <FormDialog title="编辑频道" description="台号决定频道顺序，首条启用的线路优先播放。订阅更新可能覆盖手动修改。"
      error={error} busy={busy} submit="保存频道" save={save} close={close} size="lg">
      <div className="live-split">
        <label className="live-field">频道名称
          <Input value={name} required maxLength={192} onChange={e => setName(e.target.value)} />
        </label>
        <label className="live-field">台号
          <Input value={number} type="number" min={1} max={999999} required onChange={e => setNumber(e.target.value)} />
        </label>
        <label className="live-field">分组
          <Input value={group} maxLength={128} onChange={e => setGroup(e.target.value)} />
        </label>
        <label className="live-field">节目单 ID（tvg-id）
          <Input value={tvgId} maxLength={128} onChange={e => setTvgId(e.target.value)} />
        </label>
      </div>
      <SecretField label="台标地址" value={logoUrl} change={setLogo} placeholder="可选，填写图片地址" />
      {lines.map((line, index) => {
        const owner = catalog.sources.find(s => s.id === line.sourceId);
        return (
          <div className="live-line-edit" key={line.key}>
            <div className="live-line-head">
              <strong>线路 {index + 1}</strong>
              <span>{owner?.name}{owner?.enabled === false && '（已停用）'}</span>
              <IconButton label={'上移线路 ' + (index + 1)} disabled={index === 0}
                onClick={() => move(index, -1)}><ArrowUp size={15} /></IconButton>
              <IconButton label={'下移线路 ' + (index + 1)} disabled={index === lines.length - 1}
                onClick={() => move(index, 1)}><ArrowDown size={15} /></IconButton>
              <IconButton label={'移除线路 ' + (index + 1)} disabled={lines.length < 2}
                onClick={() => setRemove(line.key)}><Trash2 size={15} /></IconButton>
            </div>
            {remove === line.key && <div className="live-line-remove">
              <span>保存频道时移除此线路？</span>
              <Button size="sm" onClick={() => setRemove('')}>保留</Button>
              <Button size="sm" variant="destructive" onClick={() => {
                setLines(lines.filter(l => l.key !== line.key));
                setRemove('');
                setError('');
              }}>确认移除</Button>
            </div>}
            <div className="live-split">
              <label className="live-field">线路名称
                <Input value={line.name} maxLength={128} onChange={e => change(index, { name: e.target.value })} />
              </label>
              {!line.id && <label className="live-field">归属来源
                <select className="live-select" value={line.sourceId} onChange={e => change(index, { sourceId: e.target.value })}>
                  {owners.map(s => <option value={s.id} key={s.id}>{s.name}</option>)}
                </select>
                <small>沿用所选来源的共享范围。</small>
              </label>}
              {!line.managed && <SecretField label="播放地址" value={line.url} required change={url => change(index, { url })} />}
            </div>
            {line.managed ? <p className="live-hint">地址由 Xtream 管理，请通过来源更新。</p> : (
              <SecretField label="回看模板" value={line.catchup ?? ''} maxLength={4096}
                change={catchup => change(index, { catchup })} placeholder="可选，例如 ?start={start}&end={end}" />
            )}
          </div>
        );
      })}
      {owners.length > 0 && <Button onClick={addLine} disabled={lines.length >= 128}><Plus size={15} />添加线路</Button>}
    </FormDialog>
  );
}
