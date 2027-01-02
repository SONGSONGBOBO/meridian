import { useEffect, useId, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Textarea } from '../../../components/ui/textarea';
import { command, problem } from './api';
import { Loading, Modal, Notice, useWriter } from './Controls';
import {
  isList, kindLabels, listInput, listKinds, privateText, safeText,
  type ListKind, type Local, type PublicList,
} from './model';

export default function PublicListDialog({ workspace, item, published, close }: {
  workspace: string; item?: Local; published: boolean; close: () => void;
}) {
  const [draft, setDraft] = useState<PublicList | undefined>(() => item ? undefined : {
    kind: 'collection', name: '', lines: [], version: '',
  });
  const [text, setText] = useState('');
  const [remove, setRemove] = useState(false);
  const [readError, fail] = useState('');
  const [reload, retry] = useState(0);
  const { send, busy, error, setError } = useWriter(workspace);
  const form = useId();

  useEffect(() => {
    if (!item) return;
    const controller = new AbortController();
    fail('');
    void command(workspace, { action: 'listRead', localId: item.id }, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      const value = result.data;
      if (!value || !isList(value.kind) || value.kind !== item.kind || !value.version ||
          !Array.isArray(value.lines) || typeof value.name !== 'string' || privateText(value.name) ||
          value.lines.some(line => typeof line !== 'string' || privateText(line))) {
        fail('列表内容无效或含有私密信息，无法安全编辑。');
        return;
      }
      setDraft(value);
      setText(value.lines.join('\n'));
    }).catch(cause => {
      if (!controller.signal.aborted) fail(problem(cause));
    });
    return () => controller.abort();
  }, [workspace, item, reload]);

  function save() {
    if (!draft || busy) return;
    if (remove && item) {
      void send({ action: 'listDelete', localId: item.id, version: draft.version }, close);
      return;
    }
    const input = listInput(draft.name, text);
    if (typeof input === 'string') return setError(input);
    void send({ action: 'listSave', kind: draft.kind, ...input,
      ...(item && { localId: item.id, version: draft.version }) }, close);
  }

  return (
    <Modal title={remove ? '删除公共列表' : item ? '编辑公共列表' : '新建公共列表'}
      description={item?.imported ? '只修改本机副本。协作列表可从组内来源提交修改建议。'
        : '列表单独保存在本机，发布后才会共享。不读取个人收藏。'}
      close={close} busy={busy} error={error}
      footer={draft && (remove ? <>
        <Button disabled={busy} onClick={() => { setRemove(false); setError(''); }}>返回编辑</Button>
        <Button variant="destructive" loading={busy} onClick={save}>确认删除</Button>
      </> : <Button variant="primary" type="submit" form={form} loading={busy}>保存列表</Button>)}>
      {readError ? <Notice tone="danger">{readError} <Button size="sm" onClick={() => retry(v => v + 1)}>重试</Button></Notice>
        : !draft ? <Loading>正在读取列表…</Loading> : remove ? (
          <Notice>
            删除「{safeText(item?.name)}」及其全部条目，无法撤销。个人收藏和其他服务器的副本不会改变。
            {published && ' 此列表仍在组内发布。删除本机内容会影响后续更新，如需停止共享，请先撤回发布。'}
            {item?.imported && ' 此列表来自订阅。若只想停止同步并保留内容，请改用「取消订阅」。'}
          </Notice>
        ) : (
          <form id={form} onSubmit={e => { e.preventDefault(); save(); }} autoComplete="off">
            <fieldset className="space-y-3" disabled={busy}>
              <label className="gs-field">列表类型
                <select disabled={!!item} value={draft.kind}
                  onChange={e => setDraft({ ...draft, kind: e.target.value as ListKind })}>
                  {listKinds.map(kind => <option key={kind} value={kind}>{kindLabels[kind]}</option>)}
                </select>
              </label>
              <label className="gs-field">列表名称
                <Input value={draft.name} required placeholder="例如 周末家庭片单"
                  onChange={e => { setError(''); setDraft({ ...draft, name: e.target.value }); }} />
              </label>
              <label className="gs-field">条目（{text.split('\n').filter(line => line.trim()).length} 项）
                <Textarea rows={8} value={text} placeholder="每行一个标题或名称" required
                  onChange={e => { setError(''); setText(e.target.value); }} />
                <small>请勿输入网址、文件路径、账号或凭据。自动忽略空行。</small>
              </label>
              {published && <Notice tone="info">已有发布版本。保存后，请在组内来源更新发布版本。</Notice>}
              {item &&
                <Button size="sm" variant="ghost" className="text-danger"
                  onClick={() => { setRemove(true); setError(''); }}><Trash2 size={14} />删除列表</Button>}
            </fieldset>
          </form>
        )}
    </Modal>
  );
}
