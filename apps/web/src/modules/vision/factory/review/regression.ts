import { needsTakeover } from '../../safety.ts';
import type { Detection, Observation } from '../../types';
import { v2Limits } from '../../pico/capabilities.ts';
import { adapters, compile } from '../program.ts';
import { FactoryRun, finished, RUN_MS } from '../run.ts';
import type { Program } from '../workflow.ts';
import { RunJournal, type RecordedFrame, type Recording } from './journal.ts';

export interface Difference {
  frame: number;
  reason: string;
}

export interface Comparison {
  id: string;
  status: 'same' | 'changed' | 'insufficient';
  detail: string;
  first?: number;
  sent?: number;
  verified?: number;
  changedFrames?: number;
  boxChanges?: number;
  firstBox?: number;
  differences?: number[];
  decisions?: Record<number, { reason: string; decision: string; index: number }>;
  predictions?: Map<number, Detection[]>;
}

export function originalProgram(record: Recording): Program {
  const adapter = adapters.find((item) => item.id === record.adapter);
  if (!adapter) throw new Error('记录的应用适配器不可用');
  const result = compile(adapter, record.settings, record.classes, record.flow, record.calibration,
    undefined, record.limits ?? v2Limits);
  if (!result.program) throw new Error('记录的配置已不兼容');
  return result.program;
}

export type InferAgain = (image: Blob, signal: AbortSignal) => Promise<Observation>;

// Model comparison is separate from action comparison. Small box jitter
// should not count as a missing detection. This is not ground-truth accuracy.
export function boxesChanged(before: Detection[], after: Detection[]) {
  if (before.length !== after.length) return true;
  const available = new Set(after);
  for (const a of before) {
    let match: Detection | undefined;
    let score = 0;
    for (const b of available) {
      if (a.classId !== b.classId) continue;
      const width = Math.min(a.x + a.w / 2, b.x + b.w / 2) - Math.max(a.x - a.w / 2, b.x - b.w / 2);
      const height = Math.min(a.y + a.h / 2, b.y + b.h / 2) - Math.max(a.y - a.h / 2, b.y - b.h / 2);
      const area = Math.max(0, width) * Math.max(0, height);
      const iou = area / (a.w * a.h + b.w * b.h - area);
      if (iou > score) { score = iou; match = b; }
    }
    if (!match || score < .5) return true;
    available.delete(match);
  }
  return false;
}

function alignedClasses(record: Recording, program: Program, boxes: Detection[]) {
  return boxes.map((box) => {
    const classId = program.classes.indexOf(record.classes[box.classId]);
    if (classId < 0) throw new Error('当前项目缺少记录中的类别');
    return { ...box, classId };
  });
}

/** A new, internal mock session per comparison. No UI connection, approval
 * callback, serial port or saved token can be supplied by the recording. */
export async function replay(
  record: Recording, program: Program, signal: AbortSignal, infer?: InferAgain,
  differences?: number[], overlay?: Map<number, Detection[]>,
): Promise<Recording> {
  signal.throwIfAborted();
  if (record.restricted || record.truncated || !record.frames.length || record.adapter !== program.adapterId) {
    throw new Error('记录不完整或适配器不匹配');
  }
  if (program.settings.requireIdentity && (infer || !record.settings.requireIdentity)) {
    throw new Error('重识别会改变人物框顺序，无法复用原身份。请用原始检测结果回放。');
  }
  if (infer && (record.source === 'demo' || !record.frames.every((f) => f.image))) {
    throw new Error('重识别要求每一帧都保留原图');
  }
  if (program.calibration && (!record.dimensions || program.calibration.source.width !== record.dimensions.width ||
      program.calibration.source.height !== record.dimensions.height)) throw new Error('标定与记录的画面尺寸不一致');
  const predictions = new Map<number, Observation>();
  if (infer) {
    for (const frame of record.frames) {
      signal.throwIfAborted();
      const next = await infer(frame.image!, signal);
      signal.throwIfAborted();
      if (needsTakeover(next, program.classes)) throw new Error('识别到验证或登录，已停止重算');
      if (boxesChanged(frame.boxes, next.detections)) differences?.push(frame.id);
      overlay?.set(frame.id, next.detections.map(({ x, y, w, h, classId, confidence }) =>
        ({ x, y, w, h, classId, confidence })));
      predictions.set(frame.id, next);
    }
  }
  let clock = 100_000;
  const origin = clock;
  const result: Recording[] = [];
  const journal = new RunJournal(program, { ...record, keepImages: false }, (value) => result.push(value));
  const limits = record.limits ?? program.limits ?? v2Limits;
  const run = new FactoryRun(program, 'mock', () => {}, () => clock, journal, limits);
  const base = { live: false, running: true, checkingText: false, dimensions: record.dimensions };
  let previous = record.startFrame;
  try {
    await run.connect({ ...base, frameId: previous,
      observation: { capturedAt: origin + record.startCapture,
        detections: program.settings.requireIdentity ? alignedClasses(record, program, record.frames[0].boxes) : [],
        selfIndex: record.frames[0].selfIndex, texts: [], blocked: false, latencyMs: 0 } });
    run.arm(record.limit, record.durationMs ?? RUN_MS);
    for (const frame of record.frames) {
      signal.throwIfAborted();
      if (finished(run.report)) break;
      if (frame.id <= previous || frame.received < clock - origin || frame.captured > frame.received) {
        throw new Error('记录时序异常');
      }
      previous = frame.id;
      clock = origin + frame.received;
      const observation: Observation = predictions.get(frame.id) ??
          { texts: [], detections: alignedClasses(record, program, frame.boxes), selfIndex: frame.selfIndex, blocked: false,
            latencyMs: frame.latency, backend: frame.backend };
      signal.throwIfAborted();
      if (needsTakeover(observation, program.classes)) throw new Error('识别到验证或登录，已停止重算');
      await run.observe({ ...base, frameId: frame.id, observation: { ...observation, capturedAt: origin + frame.captured } });
    }
    if (!finished(run.report)) {
      clock = origin + record.duration;
      if (run.check()) run.stop('固定输入已结束');
    }
    if (!result.length) throw new Error('无法按记录启动模拟');
    return result[0];
  } finally {
    run.stop();
  }
}

function frameDifference(a: RecordedFrame, b: RecordedFrame): string | null {
  if (a.id !== b.id) return '帧序列不同';
  if (a.index !== b.index) return '流程路径不同';
  // Track IDs are local to each run. Match the measured box at this
  // instant, not two counters that may have diverged after an occlusion.
  const lockedBox = (frame: RecordedFrame) => {
    const index = frame.tracks?.find((item) => item.id === frame.target)?.index;
    return index === undefined ? undefined : frame.boxes[index];
  };
  const before = lockedBox(a), after = lockedBox(b);
  if (a.targetState !== b.targetState || !!before !== !!after ||
      (before && after && boxesChanged([before], [{ ...after, classId: before.classId }]))) return '目标锁定不同';
  if (a.facing !== b.facing) return '朝向不同';
  if (a.skills?.join() !== b.skills?.join()) return '技能状态不同';
  if (a.decision !== b.decision || a.reason !== b.reason) return '动作判断不同';
  if (a.pixel?.x !== b.pixel?.x || a.pixel?.y !== b.pixel?.y) return '定位落点不同';
  return null;
}

export function compare(record: Recording, next: Recording): Comparison {
  const differences: Difference[] = [];
  const changed = new Set<number>();
  function add(frame: number, reason: string) {
    changed.add(frame);
    differences.push({ frame, reason });
  }
  for (let i = 0; i < Math.max(record.frames.length, next.frames.length); i++) {
    const a = record.frames[i], b = next.frames[i];
    if (!a || !b) add((a ?? b).id, '结束帧不同');
    else {
      const reason = frameDifference(a, b);
      if (reason) add(a.id, reason);
    }
  }
  const actions = (r: Recording) => r.events.filter((e) => ['command', 'verified', 'transition'].includes(e.kind));
  const before = actions(record), after = actions(next);
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const a = before[i], b = after[i];
    if (!a || !b || a.frame !== b.frame || a.kind !== b.kind || a.index !== b.index) {
      add(Math.min(a?.frame ?? Infinity, b?.frame ?? Infinity), '发送、复核或跳转时机不同');
    }
  }
  // An external stop (e.g. closing a capture) cannot be regenerated by a
  // detector. Only compare the observed path up to that boundary.
  if (record.outcome !== next.outcome || (record.reason !== next.reason && next.reason !== '固定输入已结束') ||
      record.acknowledged !== next.acknowledged || record.verified !== next.verified || record.sent !== next.sent) {
    add(next.frames.at(-1)?.id ?? record.frames.at(-1)?.id ?? 0, '结束结果不同');
  }
  const first = differences.sort((a, b) => a.frame - b.frame)[0];
  return {
    id: record.id, status: first ? 'changed' : 'same', first: first?.frame,
    detail: first?.reason ?? '动作与复核轨迹一致', changedFrames: changed.size,
    sent: next.sent, verified: next.verified, differences: [...changed],
    decisions: Object.fromEntries(next.frames.filter((f) => changed.has(f.id)).map((f) =>
      [f.id, { reason: f.reason, decision: f.decision, index: f.index }])),
  };
}

export async function regress(records: readonly Recording[], program: Program | null, signal: AbortSignal,
  infer?: InferAgain, progress?: (done: number) => void): Promise<Comparison[]> {
  const results: Comparison[] = [];
  for (const record of records) {
    signal.throwIfAborted();
    try {
      const boxes: number[] = [];
      const predictions = infer ? new Map<number, Detection[]>() : undefined;
      const output = await replay(record, program ?? originalProgram(record), signal, infer, boxes, predictions);
      results.push({ ...compare(record, output), boxChanges: infer ? boxes.length : undefined, firstBox: boxes[0], predictions });
    } catch (error) {
      signal.throwIfAborted();
      results.push({ id: record.id, status: 'insufficient', detail: error instanceof Error ? error.message : '无法重算' });
      if (infer) break;
    }
    progress?.(results.length);
  }
  return results;
}

export function diagnose(record: Recording): { reason: string; frame?: number } {
  const last = record.events.at(-1);
  const frame = last?.commandFrame ?? record.frames.at(-1)?.id;
  if (record.restricted) return { reason: '安全接管，禁止重算或回流' };
  if (record.sent > record.acknowledged) return { frame, reason: '动作没有有效回执，请核对连接和固件状态' };
  if (record.acknowledged > record.verified) return { frame, reason: '设备已接收，缺少画面复核。检查触发帧及后续图标或结果类别' };
  if (record.truncated) return { frame, reason: '证据不完整，仅可查看保留的记录' };
  if (record.outcome === 'complete') return { frame, reason: '已到达流程终点' };
  const evidence = record.frames.at(-1);
  if (evidence && !evidence.boxes.length) return { frame, reason: '最后一帧未检出目标，请核对模型和检测阈值' };
  return { frame, reason: evidence ? '停止前判断 · ' + evidence.reason : '未收到可供分析的完整帧' };
}
