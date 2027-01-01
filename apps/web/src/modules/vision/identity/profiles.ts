import type { OcrText } from '../types';
import { MAX_SKILLS, validSkill, type Skill } from '../factory/skills.ts';

export interface Pattern {
  // Normalized dimensions; 48 x 12 luma samples from a user selected name only.
  w: number; h: number; pixels: number[];
}
export interface Profile {
  id: string; server: string; name: string; profession: string; level: string;
  placement: 'above' | 'below'; pattern?: Pattern; skills?: Skill[];
}
export interface Career { name: string; aliases: string[]; skills?: Skill[] }
export interface Book { revision: number; profiles: Profile[]; careers: Career[] }
export const emptyBook = (): Book => ({ revision: 0, profiles: [], careers: [] });
export const clean = (s: string) => s.normalize('NFKC').trim();
const keyOf = (ws: string | undefined, project: string) =>
  'meridian.vision.profiles.v1:' + JSON.stringify([ws ?? '', project]);
export const clearProfiles = (ws: string | undefined, project: string) => localStorage.removeItem(keyOf(ws, project));

export function careerFor(book: Book, profession: string) {
  return book.careers.find((c) => c.name === clean(profession) || c.aliases.includes(clean(profession)));
}

export function draftProfile(): Profile {
  return { id: '', server: '', name: '', profession: '', level: '', placement: 'above' };
}

function validText(s: string) {
  return typeof s === 'string' && clean(s) === s && !!s && s.length <= 64 && !/[\u0000-\u001f\u007f]/.test(s);
}

function validate(book: Book) {
  const validSkills = (skills?: Skill[]) => skills === undefined ||
    (Array.isArray(skills) && skills.length > 0 && skills.length <= MAX_SKILLS && skills.every(validSkill));
  if (!Number.isSafeInteger(book.revision) || !Array.isArray(book.profiles) || !Array.isArray(book.careers) ||
      book.profiles.length > 100 || book.careers.length > 200) throw Error('档案格式有误或超出容量');
  const professions = new Set<string>();
  for (const c of book.careers) {
    if (!Array.isArray(c.aliases) || c.aliases.length > 24 || !validSkills(c.skills)) throw Error('职业别名或技能配置无效');
    for (const name of [c.name, ...c.aliases]) {
      if (!validText(name) || professions.has(name)) throw Error('职业名和别名需要唯一，请检查重名');
      professions.add(name);
    }
  }
  const keys = new Set<string>();
  const ids = new Set<string>();
  for (const p of book.profiles) {
    if (![p.server, p.name, p.id, p.profession].every(validText) || !book.careers.some((c) => c.name === p.profession) ||
        !['above', 'below'].includes(p.placement) || typeof p.level !== 'string' || !/^\d{0,3}$/.test(p.level) ||
        !validSkills(p.skills)) throw Error('请检查区服、角色名、职业和等级');
    const t = p.pattern;
    if (t !== undefined && (!t || !(t.w > 0 && t.w <= .45 && t.h > 0 && t.h <= .12) ||
      !Array.isArray(t.pixels) || t.pixels.length !== 576 ||
      !t.pixels.every((x) => Number.isInteger(x) && x >= 0 && x <= 255))) throw Error('名称模板格式异常');
    const key = JSON.stringify([p.server, p.name]);
    if (keys.has(key) || ids.has(p.id)) throw Error('该区服已有同名角色，请编辑已有档案');
    ids.add(p.id);
    keys.add(key);
  }
  return book;
}

export function readBook(ws: string | undefined, project: string): Book {
  const raw = localStorage.getItem(keyOf(ws, project));
  return raw ? validate(JSON.parse(raw)) : emptyBook();
}
export function writeBook(ws: string | undefined, project: string, book: Book) {
  const next = validate({ ...book, revision: book.revision + 1 });
  if (readBook(ws, project).revision !== book.revision) throw Error('档案已在其他页面更新，请重新打开');
  localStorage.setItem(keyOf(ws, project), JSON.stringify(next));
  return next;
}

export function upsert(book: Book, draft: Profile, aliases: string, id: string): Book {
  const p = { ...draft, id: draft.id || id, name: clean(draft.name), server: clean(draft.server),
    profession: clean(draft.profession), level: clean(draft.level) };
  const existing = book.profiles.find((v) => v.id === p.id);
  const career = careerFor(book, p.profession);
  if (career) p.profession = career.name;
  if (existing && existing.profession !== p.profession) delete p.skills;
  if (existing && existing.name !== p.name && existing.pattern === p.pattern) delete p.pattern;
  const updated = { ...career, name: p.profession, aliases: [...new Set(aliases.split(/[,，、]/).map(clean).filter(Boolean))] };
  return validate({
    ...book,
    profiles: existing ? book.profiles.map((v) => v.id === p.id ? p : v) : [...book.profiles, p],
    careers: career ? book.careers.map((c) => c === career ? updated : c) : [...book.careers, updated],
  });
}

export function parsePanel(texts: OcrText[]): Partial<Profile> {
  const result: Partial<Profile> = {};
  const fields: [keyof Pick<Profile, 'server'|'name'|'level'|'profession'>, RegExp][] = [
    ['server', /^(?:所属大区|服务器|区服|大区)\s*:?\s*(.*)$/],
    ['name', /^(?:角色名称|角色名|昵称|名称|姓名)\s*:?\s*(.*)$/],
    ['profession', /^(?:当前职业|转职名称|职业|转职)\s*:?\s*(.*)$/],
    ['level', /^(?:角色等级|等级|lv\.?)\s*:?\s*(\d{0,3})$/i],
  ];
  const reliable = texts.filter((t) => t.confidence >= .7);
  for (const [key, pattern] of fields) {
    const candidates = new Set<string>();
    for (const t of reliable) {
      const match = clean(t.text).match(pattern);
      if (!match) continue;
      const neighbor = !match[1] && reliable.filter((n) => n.x > t.x && n.x - t.x < .35 &&
        Math.abs(n.y - t.y) < Math.max(t.h, n.h) * .6).sort((a, b) => a.x - b.x)[0];
      const value = clean(match[1] || (neighbor && neighbor.text) || '');
      if (value && (key !== 'level' || /^\d{1,3}$/.test(value))) candidates.add(value);
    }
    if (candidates.size === 1) result[key] = [...candidates][0];
  }
  return result;
}
