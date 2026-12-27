import type { LibraryScanProgress } from '../../../lib/types';

export function latestScan(a?: LibraryScanProgress, b?: LibraryScanProgress) {
  if (!a || !b) return a ?? b;
  return a.revision > b.revision ? a : b;
}

// Traversal has no known denominator. Completion also includes the final
// pruning transaction, so reserve 100% for a committed, successful result.
export function scanPercentage(scan?: LibraryScanProgress): number | null {
  if (!scan || scan.error) return null;
  if (!scan.running) return scan.lastResult ? 100 : null;
  if (!scan.totalFiles) return null;
  return Math.min(99, Math.floor((scan.indexed / scan.totalFiles) * 100));
}

export function scanLabel(scan?: LibraryScanProgress) {
  if (!scan) return '正在准备扫描…';
  if (scan.error) return scan.error;
  if (!scan.running) {
    return scan.lastResult?.truncated
      ? `部分目录未完成 · 已处理 ${scan.indexed} 个文件`
      : `扫描完成 · ${scan.indexed} 个文件，其中 ${scan.mediaFiles} 个媒体文件`;
  }
  if (scan.totalFiles === null) {
    return `正在扫描目录 · 已检查 ${scan.visited} 项，已处理 ${scan.indexed} 个文件`;
  }
  if (scan.indexed === scan.totalFiles) return `正在整理索引 · 已处理 ${scan.indexed} 个文件`;
  return `正在更新资料库 · ${scan.indexed} / ${scan.totalFiles} 个文件 · ${scanPercentage(scan)}%`;
}
