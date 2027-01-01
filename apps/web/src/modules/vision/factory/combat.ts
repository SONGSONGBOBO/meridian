import type { Detection } from '../types';
import { EnemyTracker, foot, TRACK_LIMIT, type Track } from './tracking.ts';
import { readSkills, skillList, type SkillState } from './skills.ts';
import type { Settings, View } from './workflow.ts';

type Side = 'left' | 'right';
export interface Facing {
  side: Side | null;
  source: 'model' | 'motion' | 'unknown' | 'conflict';
}

export interface CombatFrame {
  player: Detection | null;
  tracks: Track[];
  target: Track | null;
  facing: Facing;
  skills: SkillState[];
  overflow: boolean;
}

export const facingText = (facing: Facing) => {
  if (facing.source === 'conflict') return '朝向冲突';
  if (!facing.side) return '朝向未知';
  return (facing.side === 'left' ? '朝左' : '朝右') +
    (facing.source === 'model' ? ' · 模型' : ' · 位移推测');
};

export function sideOf(player: Detection, enemy: Detection): Side | null {
  if (Math.abs(enemy.x - player.x) < 0.01) return null;
  return enemy.x < player.x ? 'left' : 'right';
}

function readPlayer(view: View) {
  const players = view.boxes('player');
  const left = view.boxes('left');
  const right = view.boxes('right');
  const markers = [...left, ...right];
  // With separate player and direction labels only consider markers inside
  // the player. A direction-only model labels the full body instead.
  const boxes = view.bound('player') ? players : markers;
  const player = boxes.length === 1 ? boxes[0] : null;
  const facing: Facing = { side: null, source: 'unknown' };
  if (!player) {
    if (boxes.length > 1) facing.source = 'conflict';
    return { player, facing };
  }
  const owned = markers.filter((marker) =>
    Math.abs(marker.x - player.x) <= player.w / 2 && Math.abs(marker.y - player.y) <= player.h / 2);
  if (owned.length === 1) {
    facing.side = left.includes(owned[0]) ? 'left' : 'right';
    facing.source = 'model';
  } else if (owned.length > 1) facing.source = 'conflict';
  return { player, facing };
}

function acquire(tracks: Track[], player: Detection, skills: SkillState[], facing: Facing) {
  const enabled = skills.filter((entry) => entry.skill.enabled);
  const available = enabled.filter((entry) => entry.state === 'ready');
  const choices = available.length ? available : enabled;
  const ranked = tracks.filter((t) => t.state === 'visible').map((track) => {
    const dx = Math.abs(track.box.x - player.x);
    const dy = Math.abs(foot(track.box) - foot(player));
    const aligned = choices.filter(({ skill }) => dy <= skill.lane / 100);
    const reachable = aligned.filter(({ skill }) => dx >= skill.minReach / 100 && dx <= skill.reach / 100);
    const usable = reachable.some(({ skill }) => !skill.directional ||
      (facing.source === 'model' && facing.side === sideOf(player, track.box)));
    return { track, rank: usable ? 0 : reachable.length ? 1 : aligned.length ? 2 : 3, distance: Math.hypot(dx, dy) };
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.distance - b.distance ||
    b.track.box.confidence - a.track.box.confidence || a.track.id - b.track.id)[0]?.track ?? null;
}

export function createCombatObserver(settings: Settings) {
  const tracker = new EnemyTracker();
  const skills = skillList(settings);
  let locked: number | undefined;
  let previous: Detection | null = null;
  let motion: Side | null = null;
  let lastAt = -Infinity;

  return (view: View, at: number, focus?: string | null): CombatFrame => {
    const { player, facing } = readPlayer(view);
    const enemies = view.boxes('enemy');
    const overflow = enemies.length > TRACK_LIMIT;
    const inRoom = !view.bound('room') || view.boxes('room').length > 0;
    if (!inRoom || overflow || at <= lastAt || at - lastAt > 2_000) {
      tracker.clear();
      previous = null;
      motion = null;
      locked = undefined;
    }
    lastAt = at;
    // Displacement is only a hint. Never infer facing from a key sent or
    // the location of an enemy, and never use a hint to authorize a cast.
    const dx = previous && player ? player.x - previous.x : 0;
    const direction = Math.abs(dx) >= 0.008 && Math.abs(dx) <= 0.14 ? (dx > 0 ? 'right' : 'left') : null;
    if (!view.bound('left') && direction && direction === motion) {
      facing.side = direction;
      facing.source = 'motion';
    }
    motion = direction;
    previous = player;
    const states = readSkills(view, skills);
    const tracks = inRoom && !overflow ? tracker.update(enemies, at) : [];
    // Gates maintain tracks without locking a new enemy. The first cast's
    // actual skill range determines initial selection, not unrelated skills.
    const choices = focus && focus !== 'auto' ? states.filter((s) => s.skill.action.key === focus) : states;
    const target = tracks.find((track) => track.id === locked) ??
      (player && focus !== null ? acquire(tracks, player, choices, facing) : null);
    locked = target?.id;
    return { player, tracks, target, facing, skills: states, overflow };
  };
}
