import {
  Activity,
  Mail,
  Music2,
  Network,
  BookOpen,
  CirclePlay,
  Tv,
  Clipboard,
  Download,
  FolderOpen,
  FolderCog,
  HardDrive,
  Library,
  ScanEye,
  Search,
  Settings2,
  Sun,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { hasMail, hasTaskManager } from '../lib/runtime.ts';

// Node tests may import this module without Vite's compile-time globals.
const VISION_COMPILED = typeof __VISION__ !== 'undefined' && __VISION__;

export interface NavItem {
  id: string;
  label: string;
  shortLabel: string;
  to: string;
  icon: LucideIcon;
  end?: boolean;
  description: string;
  groupId: string;
  /** Shows the pending work count (parses + downloads) on this item. */
  badge?: 'pending';
}

export interface SettingsSection {
  id: string;
  label: string;
  icon: LucideIcon;
  description: string;
  group: string;
  localOnly?: boolean;
}

export interface ToolModule {
  id: string;
  name: string;
  description: string;
  icon: LucideIcon;
  navItems: NavItem[];
  routes?: string[];
  settingsSections?: SettingsSection[];
}

export const MEDIA_VAULT_MODULE: ToolModule = {
  id: 'media-vault',
  name: '工作台',
  description: '本地文件与共享空间。',
  icon: FolderOpen,
  navItems: [
    {
      id: 'files',
      label: '文件',
      shortLabel: '文件',
      to: '/',
      icon: FolderOpen,
      end: true,
      description: '浏览、搜索、排序、标签与预览共享空间中的文件',
      groupId: 'media-vault',
    },
    ...(__VIDEOS__ ? [{
      id: 'videos',
      label: '视频',
      shortLabel: '视频',
      to: '/videos',
      icon: CirclePlay,
      description: '浏览和播放共享空间中的视频',
      groupId: 'media-vault',
    }, {
      id: 'live',
      label: '电视直播',
      shortLabel: '直播',
      to: '/live',
      icon: Tv,
      description: '观看直播、查看节目单、管理频道源和录像',
      groupId: 'media-vault',
    }] : []),
    ...(typeof __MUSIC__ !== 'undefined' && __MUSIC__ ? [{
      id: 'music',
      label: '音乐',
      shortLabel: '音乐',
      to: '/music',
      icon: Music2,
      description: '播放本机和在线音乐，搜索多个来源、管理歌单及离线副本',
      groupId: 'media-vault',
    }] : []),
    ...(__DOWNLOADS__ ? [{
      id: 'downloads',
      label: '下载',
      shortLabel: '下载',
      to: '/downloads',
      icon: Download,
      description: '粘贴链接解析、选择格式并管理下载队列与历史',
      groupId: 'media-vault',
      badge: 'pending' as const,
    }] : []),
    ...(__LIBRARY__ ? [{
      id: 'library',
      label: '资料库',
      shortLabel: '资料库',
      to: '/library',
      icon: Library,
      description: '检索媒体档案、查看详情并定位本地文件',
      groupId: 'media-vault',
    }] : []),
    ...(__BOOKS__ ? [{
      id: 'books',
      label: '书架',
      shortLabel: '书架',
      to: '/books',
      icon: BookOpen,
      description: '导入、分组和阅读书籍与文档',
      groupId: 'media-vault',
    }] : []),
    ...(__CLIPBOARD__ ? [{
      id: 'clipboard',
      label: '剪贴板',
      shortLabel: '剪贴板',
      to: '/clipboard',
      icon: Clipboard,
      description: '本机剪贴板历史与跨设备共享',
      groupId: 'media-vault',
    }] : []),
    ...(VISION_COMPILED ? [{
      id: 'vision',
      label: '视觉训练',
      shortLabel: '视觉',
      to: '/vision',
      icon: ScanEye,
      description: '本机图像标注、训练与识别',
      groupId: 'media-vault',
    }] : []),
  ],
  get routes() { return this.navItems.map(item => item.to); },
};

export const TOOL_MODULES: ToolModule[] = [MEDIA_VAULT_MODULE];

export const SETTINGS_SECTIONS: SettingsSection[] = [
  {
    id: 'appearance',
    label: '外观',
    icon: Sun,
    description: '主题模式与显示偏好',
    group: '通用',
  },
  ...(__DOWNLOADS__ ? [{
    id: 'download-defaults',
    label: '下载默认值',
    icon: Download,
    description: '保存目录、并发与分片线程',
    group: '通用',
  }] : []),
  {
    id: 'workspace',
    label: '共享空间',
    icon: HardDrive,
    description: '共享根目录、服务地址与网络共享开关',
    group: '共享与访问',
  },
  {
    id: 'devices',
    label: '授权设备',
    icon: Settings2,
    description: '一设备一令牌、二维码配对、刷新与吊销',
    group: '共享与访问',
  },
  ...(__CLIPBOARD__ ? [{
    id: 'clipboard',
    label: '剪贴板',
    icon: Clipboard,
    description: '剪贴板历史、自动记录与跨设备共享',
    group: '共享与访问',
  }] : []),
  ...((__VIDEOS__ || __LIBRARY__) ? [{
    id: 'media-sources',
    label: '媒体来源',
    icon: FolderCog,
    description: '固定媒体目录、索引范围、监听与维护',
    group: '媒体与工具',
    localOnly: true,
  }] : []),
  {
    id: 'file-index',
    label: '搜索与索引',
    icon: Search,
    description: '本机文件名索引、Everything 与搜索引擎偏好',
    group: '媒体与工具',
    localOnly: true,
  },
  ...(__DOWNLOADS__ ? [{
    id: 'tools',
    label: '媒体工具',
    icon: Wrench,
    description: 'yt-dlp、ffmpeg 与 ffprobe 检测和下载',
    group: '媒体与工具',
  }] : []),
];

export function settingsSectionsFor(localAccess: boolean): SettingsSection[] {
  return SETTINGS_SECTIONS.filter((section) => !section.localOnly || localAccess);
}

const TASK_MANAGER: NavItem = {
  id: 'tasks',
  label: '任务管理器',
  shortLabel: '任务',
  to: '/tasks',
  icon: Activity,
  description: 'CPU、内存、磁盘、网络和本机进程',
  groupId: 'platform',
};

const PLATFORM_NAV_ITEMS: NavItem[] = [
  {
    id: 'groups',
    label: '共享组',
    shortLabel: '共享组',
    to: '/groups',
    icon: Network,
    description: '加入共享组、管理成员与跨服务器访问',
    groupId: 'platform',
  },
  {
    id: 'settings',
    label: '设置与系统',
    shortLabel: '设置',
    to: '/settings',
    icon: Settings2,
    description: '外观、共享、设备与系统设置',
    groupId: 'platform',
  },
];

export function platformNavItems(): NavItem[] {
  const items = hasTaskManager() ? [TASK_MANAGER, ...PLATFORM_NAV_ITEMS] : [...PLATFORM_NAV_ITEMS];
  if (hasMail()) {
    items.unshift({
      id: 'mail', label: '邮箱', shortLabel: '邮箱', to: '/mail', icon: Mail,
      description: '本机邮箱账号、收件箱与写信', groupId: 'platform',
    });
  }
  return items;
}

export function visionVisible(system: {
  visionEnabled?: boolean | null;
  localAccess?: boolean | null;
}): boolean {
  return VISION_COMPILED && system.visionEnabled === true && system.localAccess === true;
}

export function primaryNav({ visionEnabled = false }: { visionEnabled?: boolean } = {}): NavItem[] {
  const items = [...MEDIA_VAULT_MODULE.navItems, ...platformNavItems()];
  return visionEnabled ? items : items.filter((item) => item.id !== 'vision');
}

export function findNavItem(
  pathname: string,
  options?: { visionEnabled?: boolean },
): NavItem {
  const items = primaryNav(options);
  if (pathname === '/') return items[0];
  return items.find((item) => isNavActive(item, pathname)) ?? items[0];
}

export function isNavActive(item: NavItem, pathname: string): boolean {
  if (item.end) return pathname === '/';
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}

export function groupLabelFor(item: NavItem): string {
  const module = TOOL_MODULES.find((entry) => entry.id === item.groupId);
  return module?.name ?? '平台';
}
