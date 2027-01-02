import type { Detection } from '../types';
import { type FlowNode } from './flow.ts';
import { FactoryRun, finished, programBudget, type Report } from './run.ts';
import { skillList } from './skills.ts';
import type { Program, Settings } from './workflow.ts';
import type { Recorder } from './review/journal.ts';

/** Exercise the compiled route with synthetic evidence, never a device or actual capture.
 * Outcomes are supplied by this fixture, not predictions about game behavior. */
export async function rehearseFlow(
  program: Program, settings: Settings, alternate: ReadonlySet<string>, record?: Recorder,
): Promise<Report> {
  const plan = program.plan;
  if (!plan) throw new Error('未编排流程');
  const skills = skillList(settings).filter((s) => s.enabled);
  const bindings = settings.bindings;
  let clock = 1_000;
  let frameId = 0;
  const run = new FactoryRun(program, 'mock', () => {}, () => clock, record?.(program));
  const budget = programBudget(program);

  function evidence(node: FlowNode, verifying: boolean) {
    const boxes: Detection[] = [];
    const put = (label: string, x = .5, y = .5, size = .06) => {
      if (!label || boxes.some((box) => program.classes[box.classId] === label)) return;
      const w = Math.min(size, x, 1 - x);
      const h = Math.min(size, y, 1 - y);
      boxes.push({ classId: program.classes.indexOf(label), x, y, w, h, confidence: .99 });
    };
    const other = alternate.has(node.id);
    if (node.kind === 'respond') {
      const c = program.calibration;
      if (c && node.action.kind === 'mouseClick') {
        put(verifying ? node.result : node.trigger, (c.crop.x + c.crop.width / 2) / c.source.width,
          (c.crop.y + c.crop.height / 2) / c.source.height,
          Math.min(c.crop.width / c.source.width, c.crop.height / c.source.height) / 4);
      } else put(verifying ? node.result : node.trigger);
    }
    if (node.kind === 'wait') put(node.category);
    if (node.kind === 'branch') put(other ? node.no : node.yes);
    if (bindings.enemy) {
      const selected = 'key' in node ? skills.find((s) => s.action.key === node.key) ?? skills[0] : skills[0];
      const x = .68 - (selected.minReach + selected.reach) / 200;
      // Keep the target in place and put the player at an eligible distance.
      // A gate may itself refer to one of these classes.
      for (const label of [bindings.player, bindings.enemy, bindings.right, bindings.room]) {
        if (node.kind === 'branch' && label === (other ? node.yes : node.no)) continue;
        if (node.kind === 'branch' && (other ? node.no : node.yes) === bindings.left && label === bindings.right) continue;
        const actor = label === bindings.player || label === bindings.right;
        const px = actor ? x : label === bindings.enemy ? .68 : .1;
        const present = boxes.find((box) => program.classes[box.classId] === label);
        if (present) present.x = px;
        else put(label, px);
      }
      if (node.kind === 'cast' || node.kind === 'availability') {
        const cooling = node.kind === 'cast' ? verifying : other;
        put(cooling ? selected.cooldown : selected.ready,
          selected.slot?.x ?? .5, selected.slot?.y ?? .9, .008);
      }
    }
    return {
      running: true, live: false, checkingText: false, frameId: ++frameId, dimensions: program.calibration?.source,
      observation: { capturedAt: clock, texts: [], latencyMs: 0, blocked: false, detections: boxes,
        selfIndex: settings.requireIdentity ? boxes.findIndex((b) => program.classes[b.classId] === bindings.player) : undefined },
    };
  }

  try {
    await run.connect(evidence(plan.nodes[0], false));
    run.arm(budget.limit, budget.durationMs);
    while (!finished(run.report)) {
      clock += 100;
      await run.observe(evidence(plan.nodes[run.report.index], run.report.phase === 'verify'));
    }
    return run.report;
  } finally {
    run.stop();
  }
}
