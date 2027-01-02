import { useEffect, useId, useRef, useState } from 'react';
import {
  CloudDownload,
  FileJson,
  FileUp,
  Film,
  Globe,
  LockKeyhole,
  Pencil,
  Plus,
  RefreshCw,
  SearchCheck,
  Trash2,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Switch } from '../../components/ui/switch';
import { Textarea } from '../../components/ui/textarea';
import { SyncLink } from '../groups/SyncLink';
import { type VodApi, problem } from './api';
import { Transfer } from './Import';
import {
  blank,
  fromExample,
  input,
  kinds,
  shares,
  type Check,
  type Config,
  type Directory,
  type Draft,
  type SourceKind,
  type Summary,
} from './model';

const icons = { cms: Globe, xml: FileJson, inline: Film, subscription: CloudDownload };
const hints: Record<SourceKind, string> = {
  inline: '支持 JSON、XML、M3U、TXT 片单和单个 MP4、WebM、M3U8 地址。文件上限 4 MiB。',
  subscription: '从固定地址获取片单。更新失败会继续使用上一次的片单。',
  cms: '输入 JSON 接口根地址，搜索时才会发送片名。支持直接返回详情和按编号取详情的片库。',
  xml: '输入 XML 接口根地址。请求时自动附加 XML 格式和分页参数。',
};
interface Props {
  directory: Directory;
  api: VodApi;
  changed: (message: string) => void;
}
export interface Edit {
  id?: string;
  example?: boolean;
  suggestedHosts?: string[];
}

export function Editor({
  api,
  directory,
  edit,
  close,
  changed,
}: Props & { edit: Edit; close: () => void }) {
  const [draft, set] = useState<Draft>(() => (edit.example ? fromExample() : blank()));
  const [hosts, editHosts] = useState('');
  const [active, setActive] = useState<'load' | 'save' | 'check' | 'file' | ''>(edit.id ? 'load' : '');
  const [error, fail] = useState('');
  const [checked, show] = useState<Check | null>(null);
  const [more, advanced] = useState(false);
  const request = useRef<AbortController | null>(null);
  const form = useId();
  const cfg = draft.config;
  const waiting = !!active;
  const isLocal = cfg.kind === 'inline';
  useEffect(() => {
    let stale = false;
    if (edit.id) {
      const c = new AbortController();
      request.current = c;
      void api
        .edit(edit.id, c.signal)
        .then((d) => {
          if (stale) return;
          set(d);
          if (edit.suggestedHosts?.length)
            show({ count: -1, skipped: 0, preview: [], suggestedHosts: edit.suggestedHosts });
          editHosts(d.config.hosts.join(', '));
          advanced(d.config.lan || !!d.config.hosts.length);
        })
        .catch((e) => {
          if (!stale) fail(problem(e));
        })
        .finally(() => {
          if (!stale) setActive('');
        });
    }
    return () => {
      stale = true;
      request.current?.abort();
    };
  }, [api, edit.id]);
  function patch(config: Partial<Config>, text = draft.text) {
    fail('');
    show(null);
    set({ ...draft, text, config: { ...cfg, ...config } });
  }
  function switchKind(kind: SourceKind) {
    if (kind === cfg.kind) return;
    const sameType = ['cms', 'xml'].includes(kind) && ['cms', 'xml'].includes(cfg.kind);
    patch({ kind, url: sameType ? cfg.url : '', lan: sameType && cfg.lan }, '');
    if (!sameType) editHosts('');
  }
  async function file(f?: File) {
    if (!f) return;
    show(null);
    fail('');
    setActive('file');
    try {
      if (f.size > 4194304) throw RangeError();
      const data = await f.arrayBuffer();
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(data);
      if (!raw.trim()) throw Error();
      patch({ name: cfg.name || f.name.replace(/\.[^.]+$/, '').slice(0, 64) }, raw);
    } catch (e) {
      fail(e instanceof RangeError ? '文件超过 4 MiB，请拆分后重试。' : '没有读到有效的 UTF-8 文本。');
    } finally {
      setActive('');
    }
  }
  async function submit(check: boolean) {
    if (waiting || (edit.id && !draft.version)) return;
    const payload = input({ ...draft, config: { ...cfg, hosts: hosts.split(/[，,\s]+/) } });
    if (typeof payload === 'string') {
      fail(payload);
      return;
    }
    fail('');
    show(null);
    const c = new AbortController();
    request.current = c;
    setActive(check ? 'check' : 'save');
    try {
      if (check) {
        const summary = await api.check(payload, c.signal);
        if (!c.signal.aborted) show(summary);
      } else {
        const result = await api.save(payload, edit.id);
        const count = result.count >= 0 ? '，共 ' + result.count + ' 部' : '';
        const skipped = result.skipped ? '，跳过 ' + result.skipped + ' 项' : '';
        changed((edit.id ? '已更新' : '已添加') + '「' + payload.config.name + '」' + count + skipped);
      }
    } catch (e) {
      if (!c.signal.aborted) fail(problem(e));
    } finally {
      if (!c.signal.aborted) setActive('');
    }
  }
  const unable = !!edit.id && !draft.version;
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && active !== 'save') close();
      }}
    >
      <DialogContent size="lg" showClose={active !== 'save'} className="cinema-dialog">
        <DialogHeader>
          <div>
            <DialogTitle>{edit.id ? '编辑影视源' : '添加影视源'}</DialogTitle>
            <DialogDescription>
              只添加有权使用的内容。请勿填入登录密码、Cookie 或私人令牌。
            </DialogDescription>
          </div>
        </DialogHeader>
        <DialogBody>
          {active === 'load' ? (
            <p role="status">正在读取配置…</p>
          ) : (
            !unable && (
              <form
                id={form}
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit(false);
                }}
                autoComplete="off"
              >
                <fieldset className="cinema-fields" disabled={waiting}>
                  <div className="cinema-picker" role="group" aria-label="片源类型">
                    {(Object.keys(kinds) as SourceKind[]).map((kind) => {
                      const Icon = icons[kind];
                      return (
                        <button
                          type="button"
                          key={kind}
                          aria-pressed={cfg.kind === kind}
                          onClick={() => switchKind(kind)}
                        >
                          <Icon size={16} aria-hidden />
                          {kinds[kind]}
                        </button>
                      );
                    })}
                  </div>
                  <p className="cinema-hint">{hints[cfg.kind]}</p>
                  <div className="cinema-split">
                    <label>
                      来源名称
                      <Input
                        required
                        maxLength={64}
                        placeholder="如 家庭片库"
                        value={cfg.name}
                        onChange={(e) => patch({ name: e.target.value })}
                      />
                    </label>
                    <label>
                      优先级
                      <Input
                        type="number"
                        value={cfg.priority}
                        min="0"
                        max="99"
                        onChange={(e) => patch({ priority: Number(e.target.value) })}
                      />
                      <small>0–99，较小的数字排在前面。</small>
                    </label>
                  </div>
                  {isLocal && (
                    <div className="cinema-doc">
                      <div className="cinema-line">
                        <label htmlFor={form + '-data'}>片单内容</label>
                        <span />
                        <label className="cinema-upload">
                          <FileUp size={14} />
                          选择文件
                          <input
                            type="file"
                            aria-label="选择片单文件"
                            accept=".json,.xml,.txt,.m3u,.m3u8"
                            onChange={(e) => {
                              void file(e.target.files?.[0]);
                              e.target.value = '';
                            }}
                          />
                        </label>
                        {!edit.id && (
                          <Button
                            size="sm"
                            variant="link"
                            onClick={() => {
                              const d = fromExample();
                              patch({ name: cfg.name || d.config.name }, d.text);
                            }}
                          >
                            填入样片
                          </Button>
                        )}
                      </div>
                      <Textarea
                        id={form + '-data'}
                        required
                        value={draft.text}
                        rows={5}
                        onChange={(e) => patch({}, e.target.value)}
                        placeholder={
                          '片名,https://media.example.org/film.mp4\n或粘贴 CMS 详情、分集 JSON'
                        }
                        spellCheck={false}
                        autoCapitalize="none"
                      />
                    </div>
                  )}
                  {(!isLocal || cfg.lan) && (
                    <label>
                      {isLocal
                        ? '允许的内网服务地址'
                        : cfg.kind === 'subscription'
                          ? '订阅地址'
                          : '接口地址'}
                      <Input
                        value={cfg.url}
                        onChange={(e) => patch({ url: e.target.value })}
                        required
                        autoCapitalize="none"
                        spellCheck={false}
                        maxLength={4096}
                        placeholder={
                          isLocal
                            ? 'http://192.168.1.20:8090'
                            : cfg.kind === 'subscription'
                              ? 'https://media.example.org/catalog.json'
                              : 'https://media.example.org/api.php/provide/vod/'
                        }
                      />
                    </label>
                  )}
                  <label>
                    可访问设备
                    <select
                      className="cinema-select"
                      value={cfg.share}
                      onChange={(e) => patch({ share: e.target.value as Config['share'] })}
                    >
                      {Object.entries(shares).map(([k, title]) => (
                        <option key={k} value={k}>
                          {title}
                        </option>
                      ))}
                    </select>
                  </label>
                  {cfg.share === 'selected' && (
                    <div className="cinema-devices">
                      {!directory.devices.length && <small>当前没有可选设备，请先完成配对。</small>}
                      {directory.devices.map((d) => (
                        <label key={d.id}>
                          <input
                            type="checkbox"
                            checked={cfg.devices.includes(d.id)}
                            onChange={(e) =>
                              patch({
                                devices: e.target.checked
                                  ? [...cfg.devices, d.id]
                                  : cfg.devices.filter((id) => id !== d.id),
                              })
                            }
                          />
                          {d.name}
                        </label>
                      ))}
                    </div>
                  )}
                  <details open={more} onToggle={(e) => advanced(e.currentTarget.open)}>
                    <summary>网络与媒体域名</summary>
                    <label className="cinema-check">
                      <input
                        type="checkbox"
                        checked={cfg.lan}
                        onChange={(e) => patch({ lan: e.target.checked })}
                      />
                      允许指定内网 IP 和端口
                    </label>
                    <label>
                      额外媒体域名
                      <Input
                        value={hosts}
                        onChange={(e) => {
                          editHosts(e.target.value);
                          show(null);
                          fail('');
                        }}
                        placeholder="cdn.example.org, img.example.org"
                        autoCapitalize="none"
                        spellCheck={false}
                      />
                      <small>
                        订阅和 CMS 默认使用同站媒体。其他 HTTPS 域名请逐个列出，最多 16
                        个。仅允许可信域名使用本机 TUN 映射。
                      </small>
                    </label>
                  </details>
                  <div className="cinema-line">
                    <Switch
                      aria-label="启用该来源"
                      checked={cfg.enabled}
                      onCheckedChange={(enabled) => patch({ enabled })}
                    />
                    <strong>启用该来源</strong>
                  </div>
                </fieldset>
              </form>
            )
          )}
          {checked && (
            <div className="cinema-check-result" role="status">
              <strong>
                {checked.candidates === 0 && checked.suggestedHosts?.length
                  ? '已读取目录，暂无允许的播放线路'
                  : checked.count < 0
                    ? '接口响应正常'
                    : '识别到 ' + checked.count + ' 部作品'}
              </strong>
              {checked.preview.length > 0 && <p>{checked.preview.join('、')}</p>}
              <p>
                {checked.skipped > 0 ? '已跳过 ' + checked.skipped + ' 项。' : ''}
                仅检查目录，分集可在详情中试播。
              </p>
              {!!checked.suggestedHosts?.length && (
                <>
                  <p>目录引用了以下站外域名。只勾选你信任的媒体或封面域名，保存后生效。</p>
                  <div className="cinema-host-options">
                    {checked.suggestedHosts.map((h) => {
                      const list = hosts.split(/[，,\s]+/).filter(Boolean);
                      return (
                        <label key={h}>
                          <input
                            type="checkbox"
                            disabled={waiting || (!list.includes(h) && list.length >= 16)}
                            checked={list.includes(h)}
                            onChange={(e) => {
                              editHosts(
                                (e.target.checked ? [...list, h] : list.filter((v) => v !== h)).join(
                                  ', ',
                                ),
                              );
                              fail('');
                            }}
                          />
                          {h}
                        </label>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}
          {error && (
            <p className="cinema-error" role="alert">
              {error}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button onClick={close} disabled={active === 'save'}>
            取消
          </Button>
          <Button
            disabled={waiting || unable}
            loading={active === 'check'}
            onClick={() => void submit(true)}
          >
            <SearchCheck size={15} />
            检查目录
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={form}
            disabled={waiting || unable}
            loading={active === 'save'}
          >
            保存来源
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function Manager({
  directory,
  api,
  changed,
  open,
  refresh,
}: Props & { open: (e: Edit) => void; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState('');
  const [removing, setRemove] = useState<Summary>();
  const [error, fail] = useState('');
  async function action(row: Summary, op: 'remove' | 'refresh' | 'toggle') {
    if (busy) return;
    fail('');
    setBusy(row.id);
    try {
      if (op === 'remove') {
        await api.remove(row);
        setRemove(undefined);
      } else if (op === 'refresh') await api.refresh(row);
      else {
        const draft = await api.edit(row.id, new AbortController().signal);
        if (draft.version !== row.version) {
          toast.error('片源已更新，请刷新列表。');
          return;
        }
        draft.config.enabled = !row.enabled;
        await api.save(draft, row.id);
      }
      changed(
        op === 'remove'
          ? '已移除来源'
          : op === 'refresh'
            ? '已更新来源'
            : row.enabled
              ? '已停用来源'
              : '已启用来源',
      );
    } catch (e) {
      fail(problem(e));
      if (op === 'refresh') await refresh();
    } finally {
      setBusy('');
    }
  }
  return (
    <section className="cinema-manager">
      <div className="cinema-line cinema-manager-head">
        <div>
          <h2>影视源</h2>
          <p>数字越小越靠前，同优先级优先使用近期稳定的来源。每项统计保留近 30 天的最近 32 次记录。</p>
        </div>
        <span />
        <Transfer api={api} directory={directory} changed={changed} blocked={!!busy} />
        <Button variant="primary" disabled={!!busy} onClick={() => open({})}>
          <Plus size={15} />
          添加影视源
        </Button>
      </div>
      {!directory.sources.length && (
        <p className="cinema-no-data">暂无来源。可导入本地片单，或添加自己的订阅与 CMS 接口。</p>
      )}
      {directory.sources.map((s) => {
        const Icon = icons[s.kind],
          Access = s.share === 'private' ? LockKeyhole : Users;
        return (
          <article key={s.id} className="cinema-source">
            <Icon size={21} className="cinema-symbol" />
            <div className="cinema-source-text">
              <h3>{s.name}</h3>
              <p>
                {kinds[s.kind]}
                {s.count >= 0 ? ' · ' + s.count + ' 部' : ''} · 优先级 {s.priority}
              </p>
              {s.failedRefresh && (
                <p className="cinema-error">
                  更新失败{s.kind === 'subscription' ? '，已保留上次的片单' : '，请重试或编辑接口'}
                </p>
              )}
              {s.health && (
                <details className="cinema-health">
                  <summary>
                    {
                      (
                        {
                          unstable: '多次失败',
                          slow: '偏慢或有失败',
                          good: '近期稳定',
                          learning: '样本积累中',
                        } as const
                      )[s.health.state]
                    }{' '}
                    · 质量记录
                  </summary>
                  {(['search', 'read', 'play'] as const).map((k) => {
                    const m = s.health![k];
                    return (
                      <p key={k}>
                        {
                          {
                            search: s.kind === 'cms' || s.kind === 'xml' ? '接口搜索' : '片单查询',
                            read: '线路可读',
                            play: '实际出画',
                          }[k]
                        }{' '}
                        · {m.count ? m.success + '/' + m.count + ' 成功' : '暂无样本'}
                        {m.success
                          ? ' · 中位 ' +
                            (m.medianMs < 1000
                              ? m.medianMs + ' 毫秒'
                              : (m.medianMs / 1000).toFixed(1) + ' 秒')
                          : ''}
                        {m.maxHeight ? ' · 最高 ' + m.maxHeight + 'p' : ''}
                        {m.failureStreak ? ' · 连续失败 ' + m.failureStreak + ' 次' : ''}
                      </p>
                    );
                  })}
                </details>
              )}
            </div>
            <div className="cinema-sharing">
              <p>
                <Access size={13} />
                {shares[s.share ?? 'private']}
                {s.share === 'selected' ? ' · ' + s.deviceCount + ' 台' : ''}
              </p>
              <p>
                {s.updatedAt
                  ? new Date(s.updatedAt * 1000).toLocaleString('zh-CN', {
                      dateStyle: 'short',
                      timeStyle: 'short',
                    }) + ' 更新'
                  : '尚未更新'}
              </p>
            </div>
            <div className="cinema-actions">
              <SyncLink kind="vod" localId={s.id} name={s.name} disabled={!!busy} compact />
              <Switch
                aria-label={(s.enabled ? '停用 ' : '启用 ') + s.name}
                checked={s.enabled}
                disabled={!!busy}
                onCheckedChange={() => void action(s, 'toggle')}
              />
              {s.kind !== 'inline' && (
                <Button
                  disabled={!!busy}
                  size="icon"
                  variant="ghost"
                  title="更新来源"
                  aria-label={'更新 ' + s.name}
                  onClick={() => void action(s, 'refresh')}
                >
                  <RefreshCw size={15} className={busy === s.id ? 'animate-spin' : ''} />
                </Button>
              )}
              <Button
                disabled={!!busy}
                size="sm"
                onClick={() => open({ id: s.id })}
                aria-label={'编辑 ' + s.name}
              >
                <Pencil size={13} />
                编辑
              </Button>
              <Button
                size="icon"
                variant="ghost"
                disabled={!!busy}
                aria-label={'移除 ' + s.name}
                title="移除来源"
                onClick={() => {
                  fail('');
                  setRemove(s);
                }}
              >
                <Trash2 size={15} />
              </Button>
            </div>
          </article>
        );
      })}
      {error && !removing && (
        <p className="cinema-error" role="alert">
          {error}
        </p>
      )}
      {removing && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v && !busy) {
              fail('');
              setRemove(undefined);
            }
          }}
        >
          <DialogContent size="sm">
            <DialogHeader>
              <div>
                <DialogTitle>移除「{removing.name}」？</DialogTitle>
                <DialogDescription>
                  此操作会移除此来源的配置和片单，并使相关播放会话失效。原文件不会被删除。
                </DialogDescription>
              </div>
            </DialogHeader>
            {error && (
              <DialogBody>
                <p role="alert" className="cinema-error">
                  {error}
                </p>
              </DialogBody>
            )}
            <DialogFooter>
              <Button disabled={!!busy} onClick={() => setRemove(undefined)}>
                取消
              </Button>
              <Button
                variant="destructive"
                onClick={() => void action(removing, 'remove')}
                loading={!!busy}
              >
                确认移除
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
