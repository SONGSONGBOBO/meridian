import { useLayoutEffect, useRef } from 'react';
import {
  ArrowDown, ArrowUp, Check, ChevronRight, CircleStop, GitBranch, Keyboard, Plus, ScanEye, Trash2, Zap,
} from 'lucide-react';
import { describeSafeAction, GAME_KEY_LABELS } from '../actions/protocol.ts';
import { isSafetyClassName } from '../safety.ts';
import { ActionFields } from './RecipeEditor';
import {
  END, MAX_NODES, NEXT, STOP, newNode, nodeLabels, resolveExit,
  type Flow, type FlowNode, type NodeKind, type Plan,
} from './flow.ts';
import { finished, type Report } from './run.ts';
import { skillList } from './skills.ts';
import type { Settings } from './workflow.ts';
import { v2Limits, type DeviceLimits } from '../pico/capabilities.ts';
import './flow.css';

interface Props {
  flow: Flow;
  plan?: Plan;
  error: string;
  dnf: boolean;
  pointing: boolean;
  settings: Settings;
  classes: readonly string[];
  selected: number;
  disabled: boolean;
  report: Report | null;
  limits?: DeviceLimits;
  alternate: ReadonlySet<string>;
  toggle: (id: string) => void;
  rehearse: () => void;
  blocked: boolean;
  select: (index: number) => void;
  update: (flow: Flow, index: number) => void;
}

const icons = { wait: ScanEye, branch: GitBranch, availability: GitBranch, cast: Zap, respond: Keyboard };

function exitLabel(nodes: FlowNode[], index: number, exit: string) {
  const dest = resolveExit(nodes, index, exit);
  return dest === STOP ? '停止' : dest === END ? '完成' : dest <= index ? '连接无效' : '第 ' + (dest + 1) + ' 步';
}

export function FlowEditor({ flow, plan, error, dnf, pointing, settings, classes, selected, disabled, report,
  limits = v2Limits, select, update, alternate, toggle, rehearse, blocked }: Props) {
  const { nodes } = flow;
  const active = !!report && !finished(report);
  const index = active ? report.index : selected;
  const node = nodes[index];
  const list = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const container = list.current;
    const item = container?.children[index];
    if (!container || !item) return;
    const outer = container.getBoundingClientRect();
    const inner = item.getBoundingClientRect();
    if (inner.top < outer.top) container.scrollTop -= outer.top - inner.top + 3;
    else if (inner.bottom > outer.bottom) container.scrollTop += inner.bottom - outer.bottom + 3;
  }, [index, nodes.length, active]);
  const available = classes.filter((name) => !isSafetyClassName(name));
  const skills = dnf ? skillList(settings).filter((s) => s.enabled) : [];
  const skillLabel = (key: string) => {
    const skill = skills.find((item) => item.action.key === key);
    return key === 'auto' ? '按技能优先级' : skill ? GAME_KEY_LABELS[skill.action.key] + ' · ' + skill.name : '技能不可用';
  };
  const kinds: NodeKind[] = dnf ? ['wait', 'branch', 'availability', 'cast'] : ['wait', 'branch', 'respond'];

  function replace(next: FlowNode) {
    update({ nodes: nodes.map((item, i) => i === index ? next : item) }, index);
  }
  function move(to: number) {
    const ordered = [...nodes];
    [ordered[index], ordered[to]] = [ordered[to], ordered[index]];
    update({ nodes: ordered }, to);
  }
  function summary(item: FlowNode, i: number) {
    const exit = exitLabel(nodes, i, item.next);
    if (item.kind === 'branch') return (item.yes || '条件一') + ' → ' + exit + ' / ' +
      (item.no || '条件二') + ' → ' + exitLabel(nodes, i, item.otherwise);
    if (item.kind === 'availability') return skillLabel(item.key) + ' 就绪 → ' + exit +
      ' / 冷却 → ' + exitLabel(nodes, i, item.otherwise);
    const label = item.kind === 'cast' ? skillLabel(item.key) : item.kind === 'wait'
      ? item.category || '未选择类别' : [item.trigger, describeSafeAction(item.action)
        .replace('当前指针位置', pointing ? '识别框中心' : '当前指针位置'), item.result].join(' → ');
    return label + ' → ' + exit;
  }

  function field(label: string, value: string, options: [string, string][], set: (value: string) => void) {
    const missing = !options.some(([key]) => key === value);
    return (
      <label className="vr-inline-field">
        <span>{label}</span>
        <select aria-label={label} value={value} onChange={(event) => set(event.target.value)}>
          {missing && <option value={value}>{value ? '已失效 · ' + value : '请选择'}</option>}
          {options.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </label>
    );
  }

  const exits: [string, string][] = [
    [NEXT, index + 1 === nodes.length ? '顺序执行（当前为末尾）' : '顺序执行下一步'],
    [END, '完成流程'], [STOP, '停止并交给人工'],
    ...nodes.slice(index + 1).map((n, i): [string, string] => [n.id, (index + i + 2) + ' · ' + n.title]),
  ];
  const labels = available.map((name): [string, string] => [name, name]);
  const methods = skills.map((s): [string, string] => [s.action.key, skillLabel(s.action.key)]);
  if (node.kind === 'cast') methods.unshift(['auto', '按技能优先级']);
  const bySkill = node.kind === 'availability';

  return (
    <section className="vf-flow" aria-label="流程编排器">
      <div className="vf-flow-head">
        <strong>{active ? '正在执行' : '执行路径'} · {nodes.length} 步</strong>
        <span>{plan && '最长路径含 ' + plan.longest + ' 次主要动作' + (dnf ? '，移动和转身另占次数' : '')}</span>
        <span>总时限 {limits.maxRunMs / 1_000} 秒 · 最多 {limits.maxActions} 次动作</span>
      </div>
      <div className="vf-flow-body">
        <div className="vf-path">
          <ol aria-label="步骤列表" ref={list}>
            {nodes.map((item, i) => {
              const visited = report?.visited.includes(i);
              const failed = report?.phase === 'stopped' && report.index === i;
              const Icon = failed ? CircleStop : visited ? Check : icons[item.kind];
              return (
                <li key={item.id} data-state={failed ? 'stopped' : visited ? 'done' : active && index === i ? 'now' : ''}>
                  <button type="button" aria-pressed={index === i} aria-current={active && i === index ? 'step' : undefined}
                    disabled={disabled} onClick={() => select(i)}>
                    <span className="vf-node-icon"><Icon size={15} /></span>
                    <span className="vf-node-label">
                      <strong>{i + 1}. {item.title || '未命名'}</strong>
                      <small>{summary(item, i)}</small>
                    </span>
                    <span>{item.seconds}s</span><ChevronRight size={13} />
                  </button>
                </li>
              );
            })}
          </ol>
          {!active && <div className="vf-add" role="group" aria-label="添加步骤">
            {kinds.map((kind) => (
              <button key={kind} type="button" className="vr-button" disabled={disabled || nodes.length >= MAX_NODES}
                onClick={() => update({ nodes: [...nodes, newNode(kind, nodes, settings)] }, nodes.length)}>
                <Plus size={12} />{nodeLabels[kind]}
              </button>
            ))}
          </div>}
        </div>

        <fieldset className="vf-node" disabled={disabled}>
          <div className="vf-node-head">
            <strong>第 {index + 1} 步 · {nodeLabels[node.kind]}</strong>
            {!active && <div className="vf-controls">
              <button type="button" className="vr-button" aria-label="步骤上移" title="步骤上移"
                disabled={index === 0} onClick={() => move(index - 1)}><ArrowUp size={14} /></button>
              <button type="button" className="vr-button" aria-label="步骤下移" title="步骤下移"
                disabled={index === nodes.length - 1} onClick={() => move(index + 1)}><ArrowDown size={14} /></button>
              <button type="button" className="vr-button" aria-label="删除步骤" title="删除步骤" disabled={nodes.length < 2}
                onClick={() => update({ nodes: nodes.filter((_, i) => i !== index) }, Math.max(index - 1, 0))}>
                <Trash2 size={14} />
              </button>
            </div>}
          </div>
          <div className="vf-node-fields">
            <label className="vr-inline-field">
              <span>步骤名称</span>
              <input type="text" value={node.title} maxLength={32} onChange={(e) => replace({ ...node, title: e.target.value })} />
            </label>
            {field('步骤时限', String(node.seconds),
              Array.from({ length: Math.max(1, Math.floor(limits.maxRunMs / 1_000)) },
                (_, i) => [String(i + 1), (i + 1) + ' 秒']),
              (seconds) => replace({ ...node, seconds: Number(seconds) }))}
            {node.kind === 'wait' && field('等待出现', node.category, labels, (category) => replace({ ...node, category }))}
            {node.kind === 'branch' && <>
              {field('画面一', node.yes, labels, (yes) => replace({ ...node, yes }))}
              {field('画面二', node.no, labels, (no) => replace({ ...node, no }))}
            </>}
            {(node.kind === 'cast' || bySkill) && field('选择技能', node.key, methods, (key) => replace({ ...node, key }))}
            {node.kind === 'respond' && <>
              {field('触发类别', node.trigger, labels, (trigger) => replace({ ...node, trigger }))}
              {field('复核类别', node.result, labels, (result) => replace({ ...node, result }))}
              <ActionFields action={node.action} onChange={(action) => replace({ ...node, action })} />
            </>}
            {field(bySkill ? '技能就绪时' : node.kind === 'branch' ? '命中画面一' : '通过后',
              node.next, exits, (next) => replace({ ...node, next }))}
            {'otherwise' in node && field(bySkill ? '技能冷却时' : '命中画面二',
              node.otherwise, exits, (otherwise) => replace({ ...node, otherwise }))}
          </div>
          <p className="vf-hint">
            {node.kind === 'branch' ? '只命中一个画面才分流。两者都出现或都未出现时继续等待。'
              : bySkill ? '需要图标明确显示就绪或冷却。缺失和冲突都会等待。'
              : node.kind === 'cast' ? '先检查原目标、距离和朝向，释放后等对应图标进入冷却。'
              : node.kind === 'respond' ? '等待唯一目标，动作后检查原目标消失且结果出现。鼠标位置由下方标定设置决定。'
              : '连续看到指定类别后进入下一步，不发送键鼠动作。'}
            {' '}超时结束本轮。
          </p>
          {'otherwise' in node && !active && <label className="vf-check vf-alternate">
            <input type="checkbox" checked={alternate.has(node.id)} onChange={() => toggle(node.id)} />
            合成演练时选择{bySkill ? '冷却' : '画面二'}分支
          </label>}
          {!active && <p className="vf-hint">点选步骤可预判当前画面，启动始终从第 1 步开始。</p>}
        </fieldset>
      </div>
      {error && <p className="vf-flow-error" role="alert">{error}</p>}
      {!active && <div className="vf-trial">
        <button type="button" className="vr-button" disabled={!plan || disabled || blocked} onClick={rehearse}>
          <ScanEye size={14} />演练当前流程
        </button>
        <span>使用合成画面条件与模拟回执，不读取模型或连接设备。分支默认走第一条路径。</span>
      </div>}
    </section>
  );
}
