import { classifyClass } from '../actions/model.ts';
import type { Detection } from '../types';

export interface SignalClasses {
  skills: ReadonlySet<number>;
  scenes: ReadonlySet<number>;
}

export function signalClasses(classes: readonly string[]): SignalClasses {
  const skills = new Set<number>();
  const scenes = new Set<number>();
  classes.forEach((label, id) => {
    switch (classifyClass(label)) {
      case 'skill': skills.add(id); break;
      case 'scene': scenes.add(id); break;
    }
  });
  return { skills, scenes };
}

export interface SkillStatus {
  classId: number;
  count: number;
  confidence: number;
}

// Use the detections from one frame only. Multiple icons sharing a class
// count separately, and the displayed score is their maximum confidence.
export function summarizeSkills(boxes: readonly Detection[], skills: ReadonlySet<number>) {
  const statuses = new Map<number, SkillStatus>();
  for (const box of boxes) {
    if (!skills.has(box.classId)) continue;
    const old = statuses.get(box.classId);
    if (!old) {
      statuses.set(box.classId, { classId: box.classId, count: 1, confidence: box.confidence });
    } else {
      old.count++;
      old.confidence = Math.max(old.confidence, box.confidence);
    }
  }
  return [...statuses.values()].sort((a, b) => a.classId - b.classId);
}

/** Only the dominant scene label matters. Motion and confidence jitter
 * within that label do not count as scene changes. */
export class SceneTracker {
  private stable: number | null | undefined;
  private candidate: number | null | undefined;

  observe(boxes: readonly Detection[], scenes: ReadonlySet<number>) {
    let best: Detection | null = null;
    for (const box of boxes) {
      if (!scenes.has(box.classId)) continue;
      if (!best || box.confidence > best.confidence ||
        (box.confidence === best.confidence && box.classId < best.classId)) {
        best = box;
      }
    }
    const next = best?.classId ?? null;
    const changed = this.stable !== undefined && next !== this.stable && this.candidate === next;
    if (this.stable === undefined || changed) this.stable = next;
    this.candidate = next;
    return { id: this.stable ?? null, changed };
  }
}
