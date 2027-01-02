import { useRef, useState } from 'react';
import { Globe2, Plus, RefreshCw, Settings2, Check, Download, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { errorMessage } from '../../lib/http';
import { musicApi } from './api';
import { type Source, type SourceDraft } from './model';
import { useView } from './ui';
import { Empty, Fault } from './SongList';
import { SyncLink } from '../groups/SyncLink';

const names = { catalog: 'JSON 在线曲库', subsonic: 'OpenSubsonic', jamendo: 'Jamendo' };
const blank: SourceDraft = {
  id: '',
  kind: 'catalog',
  name: '',
  endpoint: '',
  priority: 0,
  aggregate: true,
  enabled: true,
  shared: false,
  downloads: false,
  key: '',
};
function clean(source: Source): SourceDraft {
  const { needsKey, revision, ...value } = source;
  return { ...value, key: '' };
}
export function Sources() {
  const { library, open, site } = useView();
  return (
    <>
      <p className="mu-note">只有启用并允许聚合搜索的来源会收到关键词。站点内部的授权与实际可用音质分别生效。</p>
      {library.sources.map((s) => (
        <div className="mu-option" key={s.id}>
          <button className="mu-grow" onClick={() => site(s.id)} disabled={!s.enabled || s.needsKey}>
            <Globe2 size={21} />
            <span>
              <b>{s.name}</b>
              <small>
                {names[s.kind]} ·{' '}
                {s.enabled ? (s.needsKey ? '需要密钥' : s.aggregate ? '聚合搜索' : '站内搜索') : '已停用'}
                {library.admin ? (s.shared ? ' · 已共享' : ' · 仅主机') : ''}
              </small>
            </span>
          </button>
          {library.admin && <SyncLink kind="music" localId={s.id} name={s.name} compact />}
          {library.admin && (
            <button
              className="mu-icon"
              title="编辑"
              aria-label={'编辑 ' + s.name}
              onClick={() => open({ kind: 'site', source: s })}
            >
              <Settings2 size={19} />
            </button>
          )}
        </div>
      ))}
      {library.admin ? (
        <>
          <button className="mu-primary" onClick={() => open({ kind: 'site' })}>
            <Plus size={18} />
            添加音乐源
          </button>
          {!library.sources.length && (
            <p className="mu-note">可接入自建音乐服务器、已授权的在线目录和开放平台。此处不预置音乐账号。</p>
          )}
        </>
      ) : !library.sources.length ? (
        <Empty title="还没有可用的在线来源" hint="可请主机添加来源并启用设备共享。" />
      ) : null}
    </>
  );
}
function Setting({
  onChange,
  value,
  children,
  hint,
}: {
  onChange: (v: boolean) => void;
  value: boolean;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <label className="mu-switch">
      <span>
        {children}
        {hint && <small>{hint}</small>}
      </span>
      <input role="switch" checked={value} onChange={(e) => onChange(e.target.checked)} type="checkbox" />
    </label>
  );
}
export function SourceEditor({ source }: { source?: Source }) {
  const { open, refresh, close, library } = useView();
  const [d, set] = useState<SourceDraft>(() => (source ? clean(source) : blank));
  const patch = (fields: Partial<SourceDraft>) => set((old) => ({ ...old, ...fields }));
  const [busy, setBusy] = useState(false),
    [issue, setIssue] = useState(''),
    [result, setResult] = useState('');
  const file = useRef<HTMLInputElement>(null);
  if (!library.admin) return <Fault message="请在主机管理音乐源" />;
  async function save() {
    if (busy) return;
    setBusy(true);
    setIssue('');
    try {
      await musicApi.source(d);
      refresh();
      close();
      toast.success(source ? '音乐源已更新' : '音乐源已添加');
    } catch (e) {
      setIssue(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function test() {
    if (!source || !source.enabled || busy) return;
    setBusy(true);
    setIssue('');
    setResult('');
    try {
      const res = await musicApi.online(source.id, '', 0, undefined, '', true);
      setResult('已连接，首批读取 ' + res.items.length + ' 首。只有实际播放时才验证音频。');
    } catch (e) {
      setIssue(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function load(f: File) {
    try {
      if (f.size > 32768) throw new Error('来源配置最多 32 KiB');
      const v = JSON.parse(await f.text());
      if (!v || !Object.hasOwn(names, v.kind) || typeof v.name !== 'string' || typeof v.endpoint !== 'string')
        throw new Error('配置需要 name、kind 和 endpoint');
      set({
        ...blank,
        name: v.name.slice(0, 50),
        kind: v.kind,
        endpoint: v.endpoint,
        enabled: false,
        aggregate: false,
        priority: Number.isInteger(v.priority) ? Math.min(100, Math.max(-100, v.priority)) : 0,
      });
      setIssue('');
      setResult('已读入配置。核对站点后再启用，共享、密钥和下载权限不会随配置导入。');
    } catch (e) {
      setIssue(errorMessage(e));
    }
  }
  function exportConfig() {
    const { name, kind, endpoint, priority } = d;
    const blob = new Blob([JSON.stringify({ name, kind, endpoint, priority }, null, 2)], {
      type: 'application/json',
    });
    const a = document.createElement('a');
    a.download = 'meridian-music-source.json';
    a.href = URL.createObjectURL(blob);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  return (
    <form
      className="mu-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="mu-inline">
        {source ? (
          <button className="mu-link" type="button" disabled={!source.enabled || busy} onClick={test}>
            <RefreshCw size={15} />
            检测已保存配置
          </button>
        ) : (
          <button type="button" className="mu-link" onClick={() => file.current?.click()}>
            <Upload size={15} />
            导入配置
          </button>
        )}
        {source && (
          <button className="mu-link" type="button" onClick={exportConfig}>
            <Download size={15} />
            导出配置
          </button>
        )}
        <input
          ref={file}
          type="file"
          accept=".json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void load(f);
            e.target.value = '';
          }}
        />
      </div>
      <label className="mu-field">
        来源类型
        <select
          value={d.kind}
          onChange={(e) =>
            patch({
              kind: e.target.value as SourceDraft['kind'],
              key: '',
              endpoint: '',
              downloads: false,
              shared: false,
            })
          }
        >
          {Object.entries(names).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </label>
      <label className="mu-field">
        显示名称
        <input
          required
          maxLength={50}
          value={d.name}
          placeholder="例如 家庭音乐服务器"
          onChange={(e) => patch({ name: e.target.value })}
        />
      </label>
      {d.kind !== 'jamendo' && (
        <label className="mu-field">
          {d.kind === 'catalog' ? '曲库 JSON 地址' : '服务器根地址'}
          <input
            type="url"
            required
            value={d.endpoint}
            maxLength={1800}
            spellCheck={false}
            autoComplete="off"
            placeholder={d.kind === 'catalog' ? 'https://example.org/music.json' : 'https://example.org/'}
            onChange={(e) => patch({ endpoint: e.target.value })}
          />
          <small>请使用不含密钥的 HTTPS 地址。可信内网可填明确的 IP 地址。更换地址后需重新输入密钥。</small>
        </label>
      )}
      {d.kind === 'catalog' ? (
        <details>
          <summary>查看曲库格式</summary>
          <p className="mu-note">
            提供同一站点的 JSON 文档与音频。下载字段只用于允许用户保存的文件，未提供时只支持播放。
          </p>
          <pre>
            {JSON.stringify(
              {
                tracks: [
                  {
                    id: '01',
                    title: '曲名',
                    artist: '艺人',
                    album: '专辑',
                    duration: 180,
                    stream: 'audio/01.mp3',
                    cover: 'cover.jpg',
                    download: 'audio/01.mp3',
                  },
                ],
              },
              null,
              2,
            )}
          </pre>
        </details>
      ) : (
        <label className="mu-field">
          {d.kind === 'jamendo' ? 'Jamendo Client ID' : 'OpenSubsonic API Key'}
          <input
            type="password"
            maxLength={2048}
            placeholder={source && !source.needsKey ? '留空保留本次运行的密钥' : '输入密钥'}
            autoComplete="new-password"
            value={d.key || ''}
            onChange={(e) => patch({ key: e.target.value })}
          />
          <small>
            仅保留在主机内存。重新启动或停用来源后需重新输入。
            {d.kind === 'subsonic' ? '服务器需支持 API Key 扩展。' : ''}
          </small>
        </label>
      )}
      <label className="mu-field">
        搜索优先级
        <input
          type="number"
          min={-100}
          max={100}
          value={d.priority}
          onChange={(e) => patch({ priority: Number(e.target.value) })}
        />
      </label>
      <Setting value={d.enabled} onChange={(enabled) => patch({ enabled })}>
        启用来源
      </Setting>
      <Setting
        value={d.aggregate}
        onChange={(aggregate) => patch({ aggregate })}
        hint="打开后，搜索“全部来源”时也会向该站点发送关键词。"
      >
        参与聚合搜索
      </Setting>
      <Setting
        value={d.shared}
        onChange={(shared) => patch({ shared })}
        hint="允许使用此来源的账号权限浏览和收听，限定目录设备除外。"
      >
        向工作区设备共享
      </Setting>
      {__DOWNLOADS__ && (
        <Setting
          value={d.downloads}
          onChange={(downloads) => patch({ downloads })}
          hint="仅在你有权保存且来源提供下载接口时启用。"
        >
          允许下载
        </Setting>
      )}
      {issue && <Fault message={issue} />}
      {result && (
        <p className="mu-note" role="status">
          {result}
        </p>
      )}
      <button type="submit" disabled={busy || !d.name.trim()} className="mu-primary">
        <Check size={17} />
        {busy ? '处理中…' : '保存来源'}
      </button>
      {source && (
        <button
          className="mu-delete"
          type="button"
          onClick={() =>
            open({
              kind: 'confirm',
              title: '移除来源 ' + source.name + '？',
              hint: '该来源的在线歌曲将不能再播放。已保存的文件会保留。',
              run: () =>
                void musicApi
                  .removeSource(source.id)
                  .then(() => {
                    refresh();
                    close();
                    toast.success('来源已移除');
                  })
                  .catch((e) => toast.error(errorMessage(e))),
            })
          }
        >
          移除来源
        </button>
      )}
    </form>
  );
}
