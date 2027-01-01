import { useMemo, useRef, useState, type RefObject } from 'react';
import { getPinnedWorkspace } from '../../../lib/http';
import { needsTakeover } from '../safety';
import type { Input } from '../factory/run';
import type { Settings } from '../factory/workflow';
import { copySkill, skillList } from '../factory/skills';
import { careerFor, emptyBook, readBook, writeBook, type Profile } from './profiles';
import { associate, genericBody, patchReader, type Match } from './matching';

function load(workspace: string | undefined, id: string) {
  try { return readBook(workspace, id); } catch { return null; }
}

export function useIdentity(enabled: boolean, id: string, classes: string[], base: Settings, source: Input,
  preview: RefObject<HTMLCanvasElement | null>, context: string) {
  const workspace = getPinnedWorkspace();
  const [loaded, setBook] = useState(() => enabled ? load(workspace, id) : emptyBook());
  const book = loaded ?? emptyBook();
  const [mode, setMode] = useState('');
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState<Settings>();
  const [message, setMessage] = useState('');
  const pending = useRef<{ context: string; frame: number; id: string; time: number } | null>(null);
  const role = book.profiles.find((p) => p.id === selected);
  const career = role && careerFor(book, role.profession);
  const settings = draft ?? base;

  function recipe(p?: Profile, personal = true) {
    const generic = classes.filter(genericBody);
    const player = generic.length === 1 ? generic[0] : base.bindings.player;
    const skills = (personal && p?.skills) || (p && careerFor(book, p.profession)?.skills) || skillList(base);
    return { ...base, requireIdentity: true, bindings: { ...base.bindings, player }, skills: skills.map(copySkill) };
  }
  function choose(value: string) {
    const p = book.profiles.find((item) => item.id === value);
    pending.current = null;
    setMode(value); setSelected(p?.id ?? ''); setMessage('');
    setDraft(value ? recipe(p) : undefined);
  }
  function edit(next: Settings) {
    setDraft({ ...next, requireIdentity: true });
    setMessage('临时修改，保存后才会用于下次加载');
  }
  function save(target: 'personal'|'career'|'reset') {
    if (!role || !career) return;
    try {
      const skills = skillList(settings).map(copySkill);
      const next = { ...book };
      if (target === 'career') next.careers = book.careers.map((c) => c === career ? { ...c, skills } : c);
      else next.profiles = book.profiles.map((p) => p === role ? { ...p, skills: target === 'reset' ? undefined : skills } : p);
      setBook(writeBook(workspace, id, next));
      if (target === 'reset') setDraft(recipe(role, false));
      setMessage(target === 'career' ? '已更新同职业共享技能，角色专属设置仍优先' :
        target === 'personal' ? '已保存角色专属技能' : '已恢复继承');
    } catch (e) { setMessage(String(e)); }
  }

  const { observation, frameId } = source;
  const match = useMemo<Match>(() => {
    if (!mode || !observation || needsTakeover(observation, classes)) return { state: 'missing' };
    const canvas = preview.current;
    const profiles = mode === 'auto' ? book.profiles : role ? [role] : [];
    // Never read pixels from a preview newer than the paired detection/OCR frame.
    const read = canvas && canvas.dataset.frame === String(frameId) && profiles.some((p) => p.pattern)
      ? patchReader(canvas) : undefined;
    return associate(observation, classes, settings.bindings.player, settings.confidence, profiles, read);
  }, [mode, role, book.profiles, observation, classes, frameId, preview, settings.bindings.player, settings.confidence]);
  const index = match.state === 'matched' && match.id === selected ? match.index : undefined;
  const evidence = useMemo(() => !mode || !observation ? observation :
    { ...observation, selfIndex: index }, [index, observation, mode]);
  const input = { ...source, observation: evidence };

  // Called only after the current run has consumed this frame. Never move an approval across roles.
  function follow(locked: boolean) {
    if (locked || mode !== 'auto' || !source.running || match.state !== 'matched' || !observation?.capturedAt) {
      pending.current = null; return;
    }
    if (match.id === selected) { pending.current = null; return; }
    const prev = pending.current;
    const time = observation.capturedAt;
    if (prev?.frame === frameId && prev.context === context) return;
    pending.current = { context, frame: frameId, id: match.id, time };
    if (!prev || prev.context !== context || prev.id !== match.id || prev.frame >= frameId ||
      time <= prev.time || time - prev.time > 2000) return;
    const p = book.profiles.find((v) => v.id === match.id);
    if (p) {
      setSelected(p.id); setDraft(recipe(p)); setMessage('已连续确认角色，切换后需要重新授权');
    }
  }
  const status = !loaded ? '本机档案无法读取' : !mode ? '' :
    match.state === 'ambiguous' ? '多个名称或人物框可能匹配，暂停操作' :
    match.state === 'overflow' ? '匹配范围过大，请指定单个角色或标注 nameplate' :
    match.state === 'missing' ? '未确认身份，请开启 OCR 或配置战斗名称模板' :
    match.state !== 'matched' || index === undefined ? '等待连续两帧确认同一角色' :
    (match.via === 'ocr' ? '名称 OCR' : '战斗模板') + ' · 已关联人物框 ' + (index + 1);
  return { mode, choose, edit, save, follow, settings, input, role, career, profiles: book.profiles, status, message };
}
