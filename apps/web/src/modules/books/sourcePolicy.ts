import type { Site } from './sources';
import type { Book } from './api';

export function targetsFor(sites: Site[], selected: string, term: string) {
  const enabled = sites.filter((s) => s.enabled);
  if (selected) return enabled.filter((s) => s.id === selected);
  if (/^https?:\/\//i.test(term.trim())) {
    try {
      const origin = new URL(term.trim()).origin;
      return enabled
        .filter((s) => {
          if (!s.address) return true;
          try {
            return new URL(s.address).origin === origin;
          } catch {
            return false;
          }
        })
        .slice(0, 10);
    } catch {
      return [];
    }
  }
  return enabled.filter((s) => s.searchable).slice(0, 10);
}

export function downloadLabel(book: Book, workspace: string) {
  const state = book.online;
  if (!state) return '';
  if (state.saved === book.sections) return '已下载';
  if (state.job && state.owner === workspace) return '下载中 ' + state.saved + '/' + book.sections;
  if (state.failure || state.job) return '已暂停 ' + state.saved + '/' + book.sections;
  if (state.additions) return '更新 ' + state.additions + ' 章';
  return state.saved ? '已保存 ' + state.saved + '/' + book.sections : state.source;
}
