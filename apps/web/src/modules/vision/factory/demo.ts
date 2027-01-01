import type { Detection, Observation } from '../types';
import { dnf } from './dnf.ts';
import { compile, defaultSettings } from './program.ts';
import { FactoryRun, type Report } from './run.ts';
import type { CombatFrame } from './combat.ts';
import { skillList } from './skills.ts';
import type { Recorder } from './review/journal.ts';

/** Fixed synthetic example, independent of the current project and active capture. */
export async function rehearseDnf(record?: Recorder): Promise<Report> {
  const classes = ['player', 'enemy', 'skill_ready', 'skill_cooldown', 'scene_dungeon'];
  const settings = { ...defaultSettings(dnf, classes), move: true };
  const { program, error } = compile(dnf, settings, classes);
  if (!program) throw new Error(error);

  let clock = 1_000;
  const run = new FactoryRun(program, 'mock', () => {}, () => clock, record?.(program));
  function frame(frameId: number, x: number, y: number, cooldown = false) {
    const box = (classId: number, x: number, y: number, w = 0.08, h = 0.16): Detection =>
      ({ classId, x, y, w, h, confidence: 0.94 });
    const observation: Observation = {
      detections: [
        box(0, x, y), box(1, 0.65, 0.55), box(cooldown ? 3 : 2, 0.45, 0.92, 0.04, 0.06),
        box(4, 0.5, 0.5, 1, 1),
      ],
      capturedAt: clock, texts: [], latencyMs: 10, blocked: false,
    };
    return { running: true, live: false, checkingText: false, frameId, observation };
  }
  await run.connect(frame(1, 0.35, 0.45));
  run.arm(3);
  const route = [
    [0.35, 0.45], [0.35, 0.45], [0.35, 0.55],
    [0.35, 0.55], [0.35, 0.55], [0.46, 0.55],
    [0.46, 0.55], [0.46, 0.55], [0.46, 0.55],
  ];
  for (const [index, [x, y]] of route.entries()) {
    clock += 250;
    await run.observe(frame(index + 2, x, y, index === route.length - 1));
  }
  return run.report;
}

export interface DemoFrame {
  frameId: number;
  combat: CombatFrame;
  detail: string;
}

/** Fixed crossing, a single merged detection, and a ready lower-priority slot. */
export async function rehearseTracking(record?: Recorder) {
  const classes = ['player', 'enemy', 'skill_ready', 'skill_cooldown', 'facing_left', 'facing_right'];
  const config = defaultSettings(dnf, classes);
  const first = {
    ...skillList(config)[0], name: '斩击', directional: true, slot: { x: 0.4, y: 0.91 },
  };
  const second = {
    ...first, name: '突刺', reach: 45, slot: { x: 0.52, y: 0.91 },
    action: { ...first.action, key: 'KeyE' as const },
  };
  const { program, error } = compile(dnf, { ...config, turn: true, skills: [first, second] }, classes);
  if (!program) throw new Error(error);
  let clock = 1_000;
  const run = new FactoryRun(program, 'mock', () => {}, () => clock, record?.(program));
  const frames: DemoFrame[] = [];
  const path = [[.40, .64], [.44, .60], [.48, .56], [.52], [.56, .48], [.60, .44]];
  for (let i = 0; i <= 10; i++) {
    clock += 250;
    const box = (classId: number, x: number, y = .55, w = .06, h = .16): Detection =>
      ({ classId, x, y, w, h, confidence: .94 });
    const enemies = path[i - 1] ?? [.62, .42];
    const input = {
      running: true, live: false, checkingText: false, frameId: i + 1,
      observation: {
        capturedAt: clock, texts: [], latencyMs: 10, blocked: false,
        detections: [
          box(0, .25), ...enemies.map((x) => box(1, x)), box(i < 7 ? 4 : 5, .25, .52, .025, .04),
          box(3, .4, .91, .06, .08), box(i >= 5 && i < 10 ? 2 : 3, .52, .91, .06, .08),
        ],
      },
    };
    if (i === 0) {
      await run.connect(input);
      run.arm(2);
      continue;
    }
    const scene: CombatFrame[] = [];
    await run.observe(input, ({ view }) => { if (view.combat) scene.push(view.combat); });
    if (scene[0]) frames.push({ frameId: input.frameId, combat: scene[0], detail: run.report.detail });
  }
  return { report: run.report, frames };
}
