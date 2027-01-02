import { useEffect, useId, useState } from 'react';
import { Check, Copy, Eye, EyeOff, KeyRound, Link2, Server, ShieldCheck, Unplug } from 'lucide-react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Switch } from '../../../components/ui/switch';
import { Modal, Notice, SearchBox, useWriter } from './Controls';
import { matches, safeText, type Group, type Peer, type Policy } from './model';

const rules: [keyof Policy, string, string][] = [
  ['publish', '发布来源', '将本机来源发布到共享组，并更新发布版本。'],
  ['download', '下载副本', '订阅可复制的配置，保留在本机。'],
  ['collaborate', '参与协作', '配合发布或下载权限，发布协作来源或提交修改建议。'],
];

type Task = { action: 'issue' | 'policy'; peer: Peer }
  | { action: 'accept'; peer?: never }
  | { action: 'revoke'; peer?: Peer };
const labels = { issue: '生成同步配对码', accept: '输入同步配对码', policy: '设置同步权限', revoke: '解除同步配对' };

function Permissions({ policy }: { policy: Policy }) {
  return (
    <div className="gs-permissions">
      {rules.map(([key, label]) => <span key={key} data-granted={policy[key]}>
        {policy[key] && <Check size={13} aria-hidden />}{label}<span className="sr-only">{policy[key] ? '已授予' : '未授予'}</span>
      </span>)}
    </div>
  );
}

function PairDialog({ workspace, group, task, close }: {
  workspace: string; group: Group; task: Task; close: () => void;
}) {
  const { action, peer } = task;
  const { busy, error, send, setError } = useWriter(workspace);
  const [policy, setPolicy] = useState(peer?.policy ?? group.policy);
  const [code, setCode] = useState('');
  const [reveal, setReveal] = useState(false);
  const [expires, setExpires] = useState(0);
  const form = useId();
  const current = peer && group.peers.find(p => p.id === peer.id);
  const target = safeText(peer?.name ?? group.host, '所选服务器');
  const stale = peer ? !current || current.paired !== peer.paired || rules.some(([k]) => peer.policy[k] !== current.policy[k])
    : action === 'accept' ? group.paired : !group.paired;
  const issued = action === 'issue' && !!code && !stale;
  useEffect(() => {
    if (!expires) return;
    const expire = () => {
      setCode('');
      setReveal(false);
      setExpires(0);
      setError('同步配对码已过期，请重新生成。');
    };
    const hide = () => {
      if (document.hidden) setReveal(false);
      if (Date.now() >= expires) expire();
    };
    const timer = window.setTimeout(expire, Math.max(0, expires - Date.now()));
    document.addEventListener('visibilitychange', hide);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [expires, setError]);

  function confirm() {
    if (stale || issued || busy) return;
    if (action === 'policy') {
      void send({ action, group: group.id, peer: peer.id, policy }, close);
    } else if (action === 'issue') {
      const started = Date.now();
      void send({ action, group: group.id, peer: peer.id }, result => {
        if (!result.code) return setError('未收到有效配对码，请重新生成。');
        setCode(result.code);
        setExpires(started + 10 * 60 * 1000);
      });
    } else if (action === 'accept' && code.trim()) {
      void send({ action, group: group.id, code: code.trim() }, close);
    } else if (action === 'revoke') {
      void send({ action, group: group.id, peer: peer?.id ?? group.node }, close);
    }
  }
  const footer = !stale && !issued && (
    <Button type="submit" form={form} loading={busy}
      disabled={action === 'accept' ? !code.trim() : action === 'policy' && rules.every(([k]) => policy[k] === peer.policy[k])}
      variant={action === 'revoke' ? 'destructive' : 'primary'}>
      {action === 'accept' ? '确认配对' : action === 'policy' ? '保存权限' : labels[action]}
    </Button>
  );
  return (
    <Modal title={issued ? '同步配对码' : labels[action]} description={safeText(group.name) + ' · ' + target}
      close={close} error={error} busy={busy} footer={footer}>
      {stale ? <Notice>配对或权限已变化，请关闭窗口并确认最新状态。</Notice> :
        <form id={form} autoComplete="off" className="space-y-3" onSubmit={e => { e.preventDefault(); confirm(); }}>
          {action === 'policy' ? (
            <>
              <p>以下权限仅适用于这台服务器，不改变组内手机或电视的访问范围。</p>
              <fieldset className="gs-rules" disabled={busy}>
                {rules.map(([key, label, hint]) => (
                  <label key={key}>
                    <span><strong>{label}</strong><small>{hint}</small></span>
                    <Switch aria-label={label} checked={policy[key]} disabled={busy}
                      onCheckedChange={value => setPolicy(old => ({ ...old, [key]: value }))} />
                  </label>
                ))}
              </fieldset>
              <Notice>关闭下载权限无法删除对方已经保存的副本。</Notice>
            </>
          ) : action === 'revoke' ? (
            <Notice>与「{target}」的数据同步将停止。已经保存的副本会保留，服务器仍在原共享组内。</Notice>
          ) : action === 'accept' ? (
            <>
              <p>请在组主机的「配对与权限」中，为本机生成同步配对码。</p>
              <label className="gs-field">同步配对码
                <Input type="password" spellCheck={false} autoComplete="new-password" autoCapitalize="none"
                  disabled={busy} value={code} onChange={e => setCode(e.target.value)} required placeholder="粘贴完整配对码" />
              </label>
              <p className="gs-hint">此处只接受同步配对码。服务器邀请和设备确认码不能用于同步。</p>
            </>
          ) : issued ? (
            <>
              <p>在「{target}」的共享组中打开「数据同步 → 配对与权限」，粘贴此码。</p>
              <label className="gs-field">同步配对码
                <Input type={reveal ? 'text' : 'password'} value={code} readOnly autoComplete="off"
                  onFocus={e => e.currentTarget.select()} />
              </label>
              <div className="gs-actions">
                <Button size="sm" aria-pressed={reveal} onClick={() => setReveal(v => !v)}>
                  {reveal ? <EyeOff size={15} /> : <Eye size={15} />}{reveal ? '隐藏' : '显示配对码'}
                </Button>
                <Button size="sm" onClick={async () => {
                  if (Date.now() >= expires) return setError('配对码已过期，请重新生成。');
                  try {
                    await navigator.clipboard.writeText(code);
                    toast.success('已复制同步配对码');
                  } catch { setError('无法复制，请显示配对码后手动复制。'); }
                }}><Copy size={15} />复制配对码</Button>
              </div>
              <Notice>配对码约在 {new Date(expires).toLocaleTimeString('zh-CN', { hour12: false })} 过期。仅交给目标服务器管理员，请勿转发。</Notice>
            </>
          ) : (
            <p>仅为「{target}」生成有效期 10 分钟的同步配对码。配对后，请在这里单独设置发布、下载和协作权限。</p>
          )}
        </form>}
    </Modal>
  );
}

export default function Pairing({ group, workspace, online }: {
  group: Group; workspace: string; online: boolean;
}) {
  const [task, setTask] = useState<Task>();
  const [search, setSearch] = useState('');
  const peers = group.peers.filter(p => matches(safeText(p.name), search));
  return (
    <section className="sg-panel gs-peers">
      <div className="gs-section-head">
        <div>
          <h2>服务器同步权限</h2>
          <p>{group.owner ? '先配对，再为每台服务器单独授权。电视和手机沿用设备访问范围。'
            : '本机的发布、下载和协作权限由组主机分配。'}</p>
        </div>
        {group.owner && <Button asChild size="sm"><Link to="/groups">管理共享组</Link></Button>}
      </div>
      {group.owner ? (
        <>
          {group.peers.length > 5 && <div className="gs-tools">
            <SearchBox label="按服务器名称搜索" value={search} set={setSearch} />
          </div>}
          {!group.peers.length ? <p className="gs-quiet">请先在共享组中邀请另一台服务器加入，再为它生成同步配对码。</p>
            : !peers.length && <p className="gs-quiet">没有找到符合条件的服务器。</p>}
          {peers.map(peer => (
            <div key={peer.id} className="gs-peer">
              <div className="gs-title">
                <span className="gs-kind"><Server size={16} /></span>
                <div><strong>{safeText(peer.name, '未命名服务器')}</strong>
                  <small>{peer.paired ? '已配对' : '尚未配对'}</small>
                </div>
              </div>
              {peer.paired ? <Permissions policy={peer.policy} />
                : <span className="gs-hint">需由对方在桌面端输入同步配对码。</span>}
              <div className="gs-actions">
                {peer.paired ? <>
                  <Button size="sm" onClick={() => setTask({ action: 'policy', peer })}>
                    <ShieldCheck size={14} />设置权限
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setTask({ action: 'revoke', peer })}>
                    <Unplug size={14} />解除配对
                  </Button>
                </> : <Button size="sm" disabled={!online} onClick={() => setTask({ action: 'issue', peer })}>
                  <KeyRound size={14} />生成配对码
                </Button>}
              </div>
            </div>
          ))}
        </>
      ) : (
        <div className="gs-peer">
          <div className="gs-title">
            <span className="gs-kind"><Server size={16} /></span>
            <div><strong>{safeText(group.host, '组主机')}</strong><small>{group.paired ? '已配对' : '尚未配对'}</small></div>
          </div>
          {group.paired ? <Permissions policy={group.policy} /> : <span className="gs-hint">请向组主机索取同步配对码。</span>}
          <div className="gs-actions">
            {group.paired ? <Button size="sm" onClick={() => setTask({ action: 'revoke' })}>
              <Unplug size={14} />解除配对
            </Button> : <Button size="sm" disabled={!online} variant="primary" onClick={() => setTask({ action: 'accept' })}>
              <Link2 size={14} />输入配对码
            </Button>}
          </div>
        </div>
      )}
      {task && <PairDialog workspace={workspace} group={group} task={task} close={() => setTask(undefined)} />}
    </section>
  );
}
