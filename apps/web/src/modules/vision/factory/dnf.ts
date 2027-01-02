import type { KeyTapAction } from '../actions/protocol.ts';
import { createCombatObserver, sideOf, type CombatFrame } from './combat.ts';
import { sameSlot, skillList, type SkillState } from './skills.ts';
import { foot } from './tracking.ts';
import { near, stop, wait, type Adapter, type Decision, type Settings, type View } from './workflow.ts';

const moves = {
  up: { kind: 'keyTap', key: 'KeyW', holdMs: 100 },
  down: { kind: 'keyTap', key: 'KeyS', holdMs: 100 },
  left: { kind: 'keyTap', key: 'KeyA', holdMs: 100 },
  right: { kind: 'keyTap', key: 'KeyD', holdMs: 100 },
} as const satisfies Record<string, KeyTapAction>;

const turns = {
  left: { kind: 'keyTap', key: 'KeyA', holdMs: 60 },
  right: { kind: 'keyTap', key: 'KeyD', holdMs: 60 },
} as const;

const arrowMoves = {
  up: { ...moves.up, key: 'ArrowUp' }, down: { ...moves.down, key: 'ArrowDown' },
  left: { ...moves.left, key: 'ArrowLeft' }, right: { ...moves.right, key: 'ArrowRight' },
} as const satisfies Record<string, KeyTapAction>;
const arrowTurns = {
  left: { ...turns.left, key: 'ArrowLeft' }, right: { ...turns.right, key: 'ArrowRight' },
} as const;

function planSkill(frame: CombatFrame, entry: SkillState, settings: Settings): Decision {
  const { player, target, facing } = frame;
  const { skill, icon } = entry;
  if (!player || !target || !icon || target.state !== 'visible') return wait('等待定位');
  const enemy = target.box;
  const dx = enemy.x - player.x;
  const dy = foot(enemy) - foot(player);
  const lane = skill.lane / 100;
  const inLane = Math.abs(dy) <= lane;
  const inReach = Math.abs(dx) <= skill.reach / 100;
  const side = sideOf(player, enemy);
  const common = {
    anchors: [player, enemy, icon],
    icon,
    targetId: target.id,
    label: '#' + target.id + ' · ' + skill.name,
    identity: skill.action.key + (skill.directional ? ':' + side : ''),
  };
  const inRoom = (next: View) => !next.bound('room') || next.boxes('room').length > 0;
  const sameTarget = (next: View) => {
    const scene = next.combat;
    if (!inRoom(next) || !scene?.player || scene.target?.id !== target.id ||
        scene.target.state !== 'visible') return null;
    return { player: scene.player, enemy: scene.target.box, facing: scene.facing };
  };

  if (Math.abs(dx) < skill.minReach / 100) return wait('目标距离过近');
  if (!inLane || !inReach) {
    const movement = settings.arrowKeys ? arrowMoves : moves;
    const action = inLane ? (dx > 0 ? movement.right : movement.left) : (dy > 0 ? movement.down : movement.up);
    const reason = inLane ? '需要接近敌人' : '需要纵向对齐';
    if (!settings.move) return wait(reason + '，当前未启用移动');
    return {
      kind: 'action', reason,
      step: {
        ...common, kind: 'move', action, final: false,
        expected: inLane ? '与原目标的横向距离缩短' : '与原目标的脚底高度差缩小',
        verify(next) {
          const after = sameTarget(next);
          if (!after || !near(player, after.player, 0.16) || !near(enemy, after.enemy, 0.16)) return false;
          const gap = Math.abs(foot(after.enemy) - foot(after.player));
          return inLane
            ? gap <= lane && Math.abs(after.enemy.x - after.player.x) < Math.abs(dx) - 0.005
            : gap <= lane || gap < Math.abs(dy) - 0.005;
        },
      },
    };
  }
  if (skill.directional) {
    if (!side) return wait('目标与角色重叠，无法判断左右');
    if (facing.source !== 'model') return wait('等待模型确认角色朝向');
    if (facing.side !== side) {
      const direction = side === 'right' ? '右' : '左';
      if (!settings.turn) return wait('需要向' + direction + '转身，当前未启用转身');
      return {
        kind: 'action', reason: '向' + direction + '转身',
        step: {
          ...common, kind: 'turn', action: (settings.arrowKeys ? arrowTurns : turns)[side], final: false,
          expected: '角色朝' + direction + '且原目标仍在该侧',
          verify(next) {
            const after = sameTarget(next);
            return !!after && after.facing.source === 'model' && after.facing.side === side &&
              sideOf(after.player, after.enemy) === side;
          },
        },
      };
    }
  }
  return {
    kind: 'action', reason: '已对齐，技能就绪',
    step: {
      ...common, kind: 'cast', action: skill.action, final: true, expected: '原技能槽进入冷却',
      verify(next) {
        // The enemy may disappear on hit. Verify the actual issued skill,
        // never the next available skill or an unrelated target's status.
        const result = next.combat?.skills.find((s) => s.skill.action.key === skill.action.key && s.skill.enabled);
        return inRoom(next) && result?.state === 'cooldown' && !!result.icon && sameSlot(icon, result.icon);
      },
    },
  };
}

export const dnf: Adapter = {
  id: 'dnf',
  name: 'DNF · 单房间练习',
  goal: '锁定目标，按距离、朝向和优先级选择一次技能，复核对应图标的冷却。',
  roles: [
    { id: 'player', label: '自己', aliases: ['player', 'self', '玩家', '主角', '自身'], optional: true },
    { id: 'enemy', label: '敌人', aliases: ['enemy', 'monster', '怪物', '敌人'] },
    { id: 'left', label: '朝左', aliases: ['facing_left', 'player_left', 'player_facing_left', '朝左', '角色朝左'], optional: true },
    { id: 'right', label: '朝右', aliases: ['facing_right', 'player_right', 'player_facing_right', '朝右', '角色朝右'], optional: true },
    { id: 'room', label: '战斗场景', aliases: ['scene_dungeon', 'dungeon', '地下城', '战斗场景'], optional: true },
    { id: 'end', label: '结算画面', aliases: ['scene_result', 'dungeon_clear', '结算', '通关'], optional: true },
  ],
  actions(settings) {
    const enabled = skillList(settings).filter((s) => s.enabled);
    return [
      ...(settings.move ? Object.values(settings.arrowKeys ? arrowMoves : moves) : []),
      ...(settings.turn && enabled.some((s) => s.directional) ? Object.values(settings.arrowKeys ? arrowTurns : turns) : []),
      ...enabled.map((s) => s.action),
    ];
  },
  createObserver: createCombatObserver,
  decide(view, settings, key) {
    if (view.boxes('end').length || view.texts.some(({ text }) =>
      /返回城镇|通关时间|挑战失败|复活币|疲劳值不足|连接中断|通关结算/.test(text.normalize('NFKC').replace(/\s/g, '')),
    )) return stop('检测到结算或中断，请人工检查');
    if (view.bound('room') && !view.boxes('room').length) return wait('等待已绑定的战斗场景');
    const frame = view.combat!;
    if (frame.overflow) return stop('同屏目标过多，无法可靠跟踪');
    if (!frame.player || !frame.target) return wait('等待唯一的自己和至少一名敌人');
    if (frame.target.state !== 'visible') return wait('目标 #' + frame.target.id + ' 暂时不可确认，保持锁定');
    const choices = key && key !== 'auto' ? frame.skills.filter((s) => s.skill.action.key === key) : frame.skills;
    const ready = choices.filter((s) => s.state === 'ready');
    if (!ready.length) {
      if (choices.every((s) => s.state === 'cooldown' || !s.skill.enabled)) return wait('技能冷却中');
      return wait('技能状态不明确，请检查类别和技能槽');
    }
    const plans = ready.map((entry) => planSkill(frame, entry, settings));
    // Prefer an immediately viable cast, then a turn, then movement. Array
    // order determines priority within a tier. Never send a sequence.
    for (const kind of ['cast', 'turn', 'move']) {
      const next = plans.find((p) => p.kind === 'action' && p.step.kind === kind);
      if (next) return next;
    }
    return plans[0];
  },
};
