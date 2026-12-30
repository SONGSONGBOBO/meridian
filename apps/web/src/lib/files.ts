import type { Breadcrumb, FileEntry, FileKind, FileSort } from './types';

export interface SortChoice {
  value: FileSort;
  label: string;
}

export const SORT_OPTIONS: SortChoice[] = [
  { value: 'name-asc', label: '文件名 · A → Z' },
  { value: 'name-desc', label: '文件名 · Z → A' },
  { value: 'mtime-desc', label: '修改时间 · 最新在前' },
  { value: 'mtime-asc', label: '修改时间 · 最旧在前' },
  { value: 'size-desc', label: '文件大小 · 大在前' },
  { value: 'size-asc', label: '文件大小 · 小在前' },
  { value: 'type-asc', label: '类型 · A → Z' },
  { value: 'type-desc', label: '类型 · Z → A' },
];

const SORT_VALUES = new Set<string>(SORT_OPTIONS.map((item) => item.value));
const TYPE_SORT_VALUES = new Set<string>(['mtime-desc', 'mtime-asc', 'size-desc', 'size-asc', 'type-asc', 'type-desc']);

export function isValidSort(value: string | null | undefined): value is FileSort {
  return !!value && SORT_VALUES.has(value);
}

export function readRememberedPath(): string {
  try {
    return window.localStorage.getItem('lanf.browser.path') ?? '';
  } catch {
    return '';
  }
}

export function rememberPath(path: string): void {
  try {
    window.localStorage.setItem('lanf.browser.path', path);
  } catch {
    // Storage can be unavailable in locked-down webviews; path memory is best-effort.
  }
}

export function readSortCookie(): string | null {
  try {
    const match = document.cookie.split('; ').find((row) => row.startsWith('lanf_sort='));
    const value = match ? decodeURIComponent(match.split('=')[1] ?? '') : null;
    return isValidSort(value) ? value : null;
  } catch {
    return null;
  }
}

export function rememberSort(sort: string): void {
  try {
    document.cookie = `lanf_sort=${encodeURIComponent(sort)}; Max-Age=31536000; Path=/; SameSite=Lax`;
  } catch {
    // Ignore cookie failures.
  }
}

const IMAGE = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'heic', 'heif', 'ico', 'tif', 'tiff']);
const VIDEO = new Set(['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'flv', 'wmv', 'ts', 'm2ts', 'mpg', 'mpeg', '3gp', 'ogv']);
const AUDIO = new Set(['mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'opus', 'wma', 'aiff', 'aif']);
const TEXT = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'xml', 'csv', 'tsv', 'log',
  'ini', 'conf', 'cfg', 'rs', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'java', 'c', 'h',
  'cpp', 'hpp', 'cs', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql', 'html', 'htm', 'css',
  'scss', 'sass', 'less', 'vue', 'svelte', 'env', 'gitignore', 'editorconfig', 'lock',
]);
const ARCHIVE = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'zst', 'iso', 'dmg']);

export function extensionOf(name: string): string {
  const index = name.lastIndexOf('.');
  if (index <= 0 || index === name.length - 1) return '';
  return name.slice(index + 1).toLowerCase();
}

export function kindFromName(name: string): FileKind {
  const ext = extensionOf(name);
  if (IMAGE.has(ext)) return 'image';
  if (VIDEO.has(ext)) return 'video';
  if (AUDIO.has(ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (TEXT.has(ext)) return 'text';
  if (ARCHIVE.has(ext)) return 'archive';
  if (!ext && ['readme', 'license', 'licence', 'notice', 'changelog', 'makefile', 'dockerfile'].includes(name.toLowerCase())) return 'text';
  return 'other';
}

export function isPreviewable(kind: string): boolean {
  return ['image', 'video', 'audio', 'pdf', 'text'].includes(kind);
}

export function hasVideoPreview(file: {
  isDir?: boolean;
  kind: string;
  size: number | null;
}): boolean {
  return !file.isDir && file.kind === 'video' && file.size !== 0;
}

export function fileKindLabel(kind: string): string {
  switch (kind) {
    case 'folder': return '文件夹';
    case 'image': return '图片';
    case 'video': return '视频';
    case 'audio': return '音频';
    case 'pdf': return 'PDF 文档';
    case 'text': return '文本';
    case 'archive': return '压缩包';
    default: return '文件';
  }
}

export function parentRel(rel: string): string {
  if (!rel) return '';
  const index = rel.lastIndexOf('/');
  if (index === -1) return '';
  if (index === 0) return '/';
  // Windows drive root, e.g. "C:/Users" -> "C:/".
  if (index === 2 && /^[A-Za-z]:\//.test(rel)) return rel.slice(0, 3);
  return rel.slice(0, index);
}

export function joinLogicalPath(base: string, name: string): string {
  if (!base) return name;
  if (base.endsWith('/')) return `${base}${name}`;
  return `${base}/${name}`;
}

export function baseName(rel: string): string {
  const index = rel.lastIndexOf('/');
  return index === -1 ? rel : rel.slice(index + 1);
}

export function previewStub(rel: string): FileEntry {
  const name = baseName(rel);
  const kind = kindFromName(name);
  return {
    name,
    path: rel,
    isDir: false,
    size: 0,
    modifiedAt: 0,
    kind,
    extension: extensionOf(name) || null,
    tags: [],
    video: null,
  };
}

export function normalizeDownloadDir(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part !== '' && part !== '.')
    .join('/');
}

export function validateDownloadDir(raw: string): string | null {
  const value = raw.trim().replace(/\\/g, '/');
  // Empty means the shared root itself, which is a valid download directory.
  if (!value) return null;
  if (value.length > 4096) return '保存目录路径过长';
  if (value.includes('\0')) return '保存目录包含非法字符';
  if (value.startsWith('/')) return '请使用共享目录内的相对路径';
  const parts = value.split('/').filter((part) => part !== '' && part !== '.');
  for (const part of parts) {
    if (part === '..') return '保存目录不能包含 ..';
    if (part.includes(':')) return '保存目录不能包含冒号';
    if (part.length > 255) return '保存目录名称过长（单段最多 255 个字符）';
    // Mirrors backend validate_directory_component so the shared workspace stays
    // portable across Windows, macOS and Linux.
    if (/[\u0000-\u001f\u007f-\u009f<>:"|?*]/.test(part)) {
      return '保存目录包含系统不允许的字符';
    }
    if (part.endsWith('.') || part.endsWith(' ')) return '保存目录名不能以空格或点结尾';
    const stem = (part.split('.')[0] ?? part).trimEnd().toUpperCase();
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
      return `「${part}」是系统保留名称，请换一个目录名`;
    }
  }
  return null;
}

export function breadcrumbsFromPath(path: string, rootName: string): Breadcrumb[] {
  const crumbs: Breadcrumb[] = [{ name: rootName || '共享空间', path: '' }];
  let acc = '';
  for (const part of path.split('/').filter(Boolean)) {
    acc = acc ? `${acc}/${part}` : part;
    crumbs.push({ name: part, path: acc });
  }
  return crumbs;
}

export function formatViews(value: number | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (value >= 100_000_000) return `${(value / 100_000_000).toFixed(1)} 亿次观看`;
  if (value >= 10_000) return `${(value / 10_000).toFixed(1)} 万次观看`;
  return `${value.toLocaleString('zh-CN')} 次观看`;
}

export function isTimestampSort(sort: string): boolean {
  return TYPE_SORT_VALUES.has(sort) && (sort.startsWith('mtime') || sort.startsWith('size') || sort.startsWith('type'));
}
