import type { Project } from '../types';
import {
  MAX_RULES_PER_PROJECT,
  RULE_STORAGE_NAMESPACE,
  normalizeRules,
} from './model.ts';
import type { GameActionRule } from './model.ts';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SaveRulesResult {
  ok: boolean;
  rules: GameActionRule[];
  error?: string;
}

function browserStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function ruleStorageKey(projectId: string): string {
  return `${RULE_STORAGE_NAMESPACE}:${encodeURIComponent(projectId)}`;
}

export function loadRules(
  project: Project,
  storage: StorageLike | null = browserStorage(),
): GameActionRule[] {
  if (!storage) return [];
  let raw: unknown;
  try {
    const text = storage.getItem(ruleStorageKey(project.id));
    if (!text) return [];
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    'rules' in raw
  ) {
    return normalizeRules((raw as { rules?: unknown }).rules, project);
  }
  return normalizeRules(raw, project);
}

export function saveRules(
  project: Project,
  rules: GameActionRule[],
  storage: StorageLike | null = browserStorage(),
): SaveRulesResult {
  const normalized = normalizeRules(rules, project);
  if (normalized.length > MAX_RULES_PER_PROJECT) {
    return { ok: false, rules: normalized, error: `每个项目最多保存 ${MAX_RULES_PER_PROJECT} 条规则` };
  }
  if (!storage) {
    return { ok: false, rules: normalized, error: '本机存储不可用，规则仅在当前页面保留' };
  }
  try {
    storage.setItem(
      ruleStorageKey(project.id),
      JSON.stringify({ version: 1, rules: normalized }),
    );
    return { ok: true, rules: normalized };
  } catch {
    return { ok: false, rules: normalized, error: '无法写入本机存储，请检查浏览器配额或隐私模式' };
  }
}

export function clearStoredRules(
  projectId: string,
  storage: StorageLike | null = browserStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(ruleStorageKey(projectId));
    return true;
  } catch {
    return false;
  }
}
