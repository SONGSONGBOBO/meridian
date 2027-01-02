import {
  backups, entryActions, modeBlock, privateText,
  type Choice, type Command, type Entry, type EntryTask, type Group, type Local, type Mode, type Proposal,
} from './model.ts';

export type PublicationTask = EntryTask | 'publish';
export const taskLabels: Record<PublicationTask, string> = {
  publish: '发布来源', update: '更新发布', mode: '更改发布方式', withdraw: '撤回发布',
  details: '来源详情', preview: '预览版本', subscribe: '订阅来源', pull: '获取更新',
  resolve: '处理冲突', watch: '自动更新', unsubscribe: '取消订阅', propose: '提交修改建议',
  rollback: '恢复备份', decide: '审核修改建议', check: '检查来源',
};
export interface Draft {
  mode: Mode;
  auto: boolean;
  note: string;
  choice?: Choice;
  target?: number;
  decision?: 'accept' | 'reject';
}
export const needsPreview = (task: PublicationTask) =>
  ['preview', 'decide', 'rollback', 'resolve', 'subscribe', 'pull'].includes(task);

export function canReview(entry: Entry, proposal?: Proposal) {
  return !!proposal && entry.mine && entry.id === proposal.publication && entry.status !== 'withdrawn';
}
export function previewRequest(group: Group, item: Entry, task: PublicationTask,
  target?: number, proposal?: Proposal): Command | null {
  if (!needsPreview(task)) return null;
  if (task === 'decide' && !canReview(item, proposal)) return null;
  if (task === 'rollback' && (!item.mine || !target || !backups(item).includes(target))) return null;
  return {
    action: 'preview', group: group.id, id: item.id, revision: item.revision,
    ...(task === 'rollback' && { target }),
    ...(task === 'decide' && { proposal: proposal!.id }),
  };
}

// Construct a fresh, minimal body for each operation. Never echo a state row,
// preview or arbitrary fields supplied by a destination.
export function buildCommand(
  action: PublicationTask, group: Group, item: Entry | undefined, source: Local | undefined,
  form: Draft, previewed: boolean, proposal?: Proposal,
): Command | null {
  if (needsPreview(action) && !previewed) return null;
  if (action === 'publish') {
    if (!source || modeBlock(group, source, form.mode) || group.entries.some(e =>
      e.kind === source.kind && e.localId === source.id && e.status !== 'withdrawn')) return null;
    return { action, group: group.id, kind: source.kind, localId: source.id, mode: form.mode };
  }
  if (!item) return null;
  if (action === 'decide') {
    if (!form.decision || !canReview(item, proposal)) return null;
    return { action, group: group.id, proposal: proposal!.id, accept: form.decision === 'accept' };
  }
  if (!entryActions(group, item, source).includes(action)) return null;
  const selected = { group: group.id, id: item.id };
  const version = { ...selected, revision: item.revision };
  switch (action) {
    case 'withdraw': case 'update': case 'pull': case 'check':
      return { action, ...version };
    case 'subscribe':
      return { action, ...version, auto: form.auto };
    case 'mode':
      if (!source || form.mode === item.mode || modeBlock(group, source, form.mode)) return null;
      return { action, ...version, mode: form.mode };
    case 'rollback':
      return form.target && backups(item).includes(form.target)
        ? { action, ...version, target: form.target } : null;
    case 'resolve':
      return form.choice ? { action, ...version, choice: form.choice } : null;
    case 'watch':
      return { action, ...selected, auto: !item.auto };
    case 'unsubscribe':
      return { action, ...selected };
    case 'propose':
      return form.note.trim() && !privateText(form.note)
        ? { action, ...version, note: form.note.trim() } : null;
    default: return null;
  }
}
