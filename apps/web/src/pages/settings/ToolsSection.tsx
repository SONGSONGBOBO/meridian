import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Copy,
  Download,
  FolderOpen,
  Puzzle,
  RefreshCw,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import type { SystemInfo, ToolInfo, ToolsInfo } from '../../lib/types';
import { api, errorMessage } from '../../lib/api';
import { isDesktop } from '../../lib/runtime';
import { copyText } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { RecoverySettings } from '../../modules/media-vault/downloads/RecoverySettings';
import { ParseSettingsForm } from '../../modules/media-vault/downloads/ParseSettingsForm';
import { Card } from '../../components/ui/card';
import { IconButton } from '../../components/ui/icon-button';
import { StatusPill } from '../../components/ui/status-pill';

function probeLabel(tool: ToolInfo) {
  if (tool.probe === 'timeout') return '检测超时，可重试';
  if (tool.probe === 'failed') return '执行失败，请检查权限';
  if (tool.probe === 'checking') return '后台检测中';
  return tool.available ? tool.version || '已就绪' : '未找到';
}

type ToolKey = 'ytDlp' | 'ffmpeg' | 'ffprobe' | 'lux' | 'youGet';
type InstallTarget = 'yt-dlp' | 'ffmpeg';

const TOOL_ROWS: {
  key: ToolKey;
  label: string;
  purpose: string;
  installTarget?: InstallTarget;
  optional?: boolean;
}[] = [
  { key: 'ytDlp', label: 'yt-dlp', purpose: '解析链接与下载视频流', installTarget: 'yt-dlp' },
  {
    key: 'ffmpeg',
    label: 'ffmpeg',
    purpose: '合并音视频流与下载后完整性校验',
    installTarget: 'ffmpeg',
  },
  {
    key: 'ffprobe',
    label: 'ffprobe',
    purpose: '读取媒体时长与编码信息（用于查重与校验）',
    installTarget: 'ffmpeg',
  },
  {
    key: 'lux',
    label: 'lux',
    purpose: '可选备用解析引擎（部分国内 / 亚洲站点）',
    optional: true,
  },
  {
    key: 'youGet',
    label: 'you-get',
    purpose: '可选备用解析引擎（部分中文视频站点 / 网页）',
    optional: true,
  },
];

function copyPath(label: string, path: string) {
  void copyText(path).then((ok) => {
    if (ok) toast.success(`已复制 ${label} 路径`, { description: path });
    else toast.error('复制失败，请检查浏览器剪贴板权限');
  });
}

export function ToolsSection({ system }: { system: SystemInfo }) {
  const queryClient = useQueryClient();
  const [tools, setTools] = useState<ToolsInfo>(system.tools);
  const [detecting, setDetecting] = useState(false);
  const [installing, setInstalling] = useState<InstallTarget | null>(null);
  const desktop = isDesktop();

  useEffect(() => {
    setTools(system.tools);
  }, [system.tools]);

  const applyTools = (info: ToolsInfo) => {
    setTools(info);
    queryClient.setQueryData<SystemInfo>(['system'], (current) =>
      current ? { ...current, tools: info } : current,
    );
  };

  const runDetect = async () => {
    if (detecting || installing) return;
    setDetecting(true);
    try {
      const info = await api.tools.detect();
      applyTools(info);
      const missing = TOOL_ROWS.filter(
        (row) => !row.optional && !info[row.key].available,
      ).map((row) => row.label);
      const versionSummary = TOOL_ROWS.map((row) => {
        const tool = info[row.key] as ToolInfo;
        return `${row.label} ${probeLabel(tool)}`;
      }).join(' · ');
      if (missing.length === 0) {
        toast.success('三方工具版本检测完成', { description: versionSummary });
      } else {
        toast.info('三方工具版本检测完成', {
          description: `${versionSummary}；仍缺少：${missing.join('、')}，可直接点击「下载缺失工具」。`,
        });
      }
    } catch (error) {
      toast.error('检测三方工具版本失败', { description: errorMessage(error) });
    } finally {
      setDetecting(false);
    }
  };

  const openPluginDir = async () => {
    if (!desktop) return;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke<string>('open_plugin_dir');
    } catch (error) {
      toast.error('打开规则目录失败', { description: errorMessage(error) });
    }
  };

  const installOne = async (target: InstallTarget) => {
    if (installing || detecting) return;
    setInstalling(target);
    try {
      const info = await api.tools.install(target);
      applyTools(info);
      const ok =
        target === 'yt-dlp'
          ? info.ytDlp.available
          : info.ffmpeg.available && info.ffprobe.available;
      if (ok) {
        toast.success(
          target === 'yt-dlp' ? 'yt-dlp 已下载并启用' : 'ffmpeg / ffprobe 已下载并启用',
          { description: '已安装到数据目录 tools/bin，立即生效，无需重启服务。' },
        );
      } else {
        toast.warning('下载完成但未能执行', {
          description: '请检查系统安全策略或手动通过环境变量指定工具路径。',
        });
      }
    } catch (error) {
      toast.error('下载安装失败', { description: errorMessage(error) });
    } finally {
      setInstalling(null);
    }
  };

  const rows = TOOL_ROWS.map((row) => ({
    ...row,
    tool: tools[row.key] as ToolInfo,
  }));
  const missing = rows
    .filter((item) => !item.optional && !item.tool.available)
    .map((item) => item.label);
  const windows = system.os === 'windows';
  const missingTargets: InstallTarget[] = [];
  if (!tools.ytDlp.available) missingTargets.push('yt-dlp');
  if (windows && (!tools.ffmpeg.available || !tools.ffprobe.available)) missingTargets.push('ffmpeg');

  const installMissing = async () => {
    if (installing || detecting || missingTargets.length === 0) return;
    for (const target of missingTargets) {
      setInstalling(target);
      try {
        const info = await api.tools.install(target);
        applyTools(info);
        toast.success(
          target === 'yt-dlp' ? 'yt-dlp 已下载并启用' : 'ffmpeg / ffprobe 已下载并启用',
          { description: '已安装到数据目录 tools/bin，立即生效，无需重启服务。' },
        );
      } catch (error) {
        toast.error(`${target === 'yt-dlp' ? 'yt-dlp' : 'ffmpeg / ffprobe'} 下载安装失败`, {
          description: errorMessage(error),
        });
        break;
      }
    }
    setInstalling(null);
  };

  return (
    <section id="tools" className="scroll-mt-4 space-y-5">
      <Card className="p-4"><ParseSettingsForm system={system} /></Card>
      {system.localAccess && <Card className="p-4"><RecoverySettings /></Card>}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-start gap-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
              <Wrench size={15} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground">媒体工具</h2>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                启动时自动检测三方工具版本，也可点击「检测三方工具版本」重新扫描环境变量、PATH、资源目录与数据目录{' '}
                <code className="font-mono">tools/bin</code>
                ；缺失时可一键下载到数据目录并立即启用，无需重启服务。
              </p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              loading={detecting}
              disabled={!system.localAccess || installing !== null}
              onClick={() => void runDetect()}
            >
              {!detecting ? <RefreshCw size={13} aria-hidden="true" /> : null}
              检测三方工具版本
            </Button>
            {missingTargets.length > 0 ? (
              <Button
                variant="primary"
                size="sm"
                loading={installing !== null}
                disabled={!system.localAccess || detecting}
                onClick={() => void installMissing()}
              >
                {installing === null ? <Download size={13} aria-hidden="true" /> : null}
                下载缺失工具
              </Button>
            ) : null}
          </div>
        </div>

        <div className="border-b border-border bg-muted/30 px-4 py-3 text-xs leading-relaxed">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">网页脚本依赖 · PhantomJS</span>
            <StatusPill tone={tools.phantomJs.available ? 'success' : 'neutral'}>
              {tools.phantomJs.available ? tools.phantomJs.version ?? '已找到' : '未找到，可选'}
            </StatusPill>
          </div>
          <p className="mt-1 text-muted-foreground">
            仅部分网页解析会请求该组件。它已停止维护，Meridian 只检测主机环境，不会自动安装。
          </p>
        </div>
        <div className="divide-y divide-border">
          {rows.map((item) => {
            const rowInstalling =
              item.installTarget !== undefined && installing === item.installTarget;
            const showInstall = system.localAccess && !item.tool.available && item.installTarget !== undefined &&
              (windows || item.installTarget !== 'ffmpeg');
            const ffmpegAlsoMissing = !tools.ffmpeg.available;
            const ffprobeAlsoMissing = !tools.ffprobe.available;
            const installLabel =
              item.installTarget === undefined
                ? ''
                : item.installTarget === 'yt-dlp'
                  ? '下载 yt-dlp'
                  : item.key === 'ffmpeg'
                    ? ffprobeAlsoMissing
                      ? '下载 ffmpeg + ffprobe'
                      : '下载 ffmpeg'
                    : '下载 ffprobe';
            const duplicateBundleAction =
              item.key === 'ffprobe' && !item.tool.available && ffmpegAlsoMissing;
            return (
              <div
                key={item.key}
                className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-4"
              >
                <div className="flex w-full shrink-0 items-center gap-2 sm:w-36">
                  <span className="font-mono text-xs font-medium text-foreground">
                    {item.label}
                  </span>
                  <StatusPill
                    tone={item.tool.available ? 'success' : item.optional ? 'neutral' : 'warning'}
                    dot
                  >
                    {item.tool.probe === 'ready' ? '就绪' : item.tool.available ? '已发现' : item.tool.probe === 'failed' ? '执行失败' : item.optional ? '可选' : '未找到'}
                  </StatusPill>
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                    <span>{item.purpose}</span>
                    {item.tool.version ? (
                      <span className="rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] leading-none text-foreground">
                        {item.tool.version}
                      </span>
                    ) : item.tool.available ? (
                      <span className="rounded-sm border border-border bg-muted px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground">
                        {probeLabel(item.tool)}
                      </span>
                    ) : null}
                  </div>
                  {item.tool.path ? (
                    <div className="flex items-start gap-1.5">
                      <code className="min-w-0 flex-1 break-all font-mono text-[11px] leading-relaxed text-muted-foreground">
                        {item.tool.path}
                      </code>
                      <IconButton
                        label={`复制 ${item.label} 路径`}
                        size="sm"
                        onClick={() => copyPath(item.label, item.tool.path ?? '')}
                      >
                        <Copy size={13} aria-hidden="true" />
                      </IconButton>
                    </div>
                  ) : !system.localAccess ? (
                    <p className="text-[11px] text-muted-foreground">在主机上管理工具与路径。</p>
                  ) : !windows && item.installTarget === 'ffmpeg' ? (
                    <p className="text-[11px] text-muted-foreground">请在主机安装 ffmpeg 和 ffprobe 后重新检测。</p>
                  ) : duplicateBundleAction ? (
                    <p className="text-[11px] text-muted-foreground">
                      未找到可执行文件；将与 ffmpeg 一起从同一个压缩包下载并安装。
                    </p>
                  ) : (
                    <p className="text-[11px] text-muted-foreground">
                      {item.optional ? (
                        <>
                          可选备用引擎，未安装时不影响 yt-dlp 主流程；可通过{' '}
                          <code className="font-mono">scoop install lux</code> /{' '}
                          <code className="font-mono">brew install lux</code> 或{' '}
                          <code className="font-mono">pip install you-get</code>{' '}
                          安装，然后点击「检测三方工具版本」。
                        </>
                      ) : (
                        <>
                          未找到可执行文件；点击右侧按钮即可下载到{' '}
                          <code className="font-mono">tools/bin</code>。
                        </>
                      )}
                    </p>
                  )}
                </div>
                {showInstall && !duplicateBundleAction ? (
                  <div className="shrink-0 self-start">
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={rowInstalling}
                      disabled={!system.localAccess || (installing !== null && !rowInstalling) || detecting}
                      onClick={() => {
                        if (item.installTarget) void installOne(item.installTarget);
                      }}
                    >
                      {!rowInstalling ? <Download size={13} aria-hidden="true" /> : null}
                      {installLabel}
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        <div className="border-t border-border px-4 py-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 items-start gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
                <Puzzle size={15} aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <h3 className="text-xs font-semibold text-foreground">
                  解析规则扩展（yt-dlp 插件）
                </h3>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  将插件包（<code className="font-mono">.zip</code> / <code className="font-mono">.whl</code>{' '}
                  / <code className="font-mono">.egg</code>，根目录包含{' '}
                  <code className="font-mono">yt_dlp_plugins</code>）直接放入规则目录，或将解压后的插件文件夹（其内部含{' '}
                  <code className="font-mono">yt_dlp_plugins</code> 子目录）放入规则目录；不要直接把{' '}
                  <code className="font-mono">yt_dlp_plugins</code> 放在规则目录根下。放入后点击「检测三方工具版本」即可加载更多站点解析规则；也可通过环境变量{' '}
                  <code className="font-mono">MERIDIAN_YTDLP_PLUGIN_DIRS</code>{' '}
                  追加目录。插件会以本机权限执行，请只安装可信来源。
                </p>
              </div>
            </div>
            {desktop ? (
              <Button variant="secondary" size="sm" onClick={() => void openPluginDir()}>
                <FolderOpen size={13} aria-hidden="true" />
                打开规则目录
              </Button>
            ) : null}
          </div>
          <div className="mt-2 flex items-start gap-1.5">
            <code className="min-w-0 flex-1 break-all rounded-md border border-border bg-muted/40 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
              {tools.plugins?.dir || '—'}
            </code>
            {tools.plugins?.dir ? (
              <IconButton
                label="复制规则目录路径"
                size="sm"
                onClick={() => copyPath('规则目录', tools.plugins.dir)}
              >
                <Copy size={13} aria-hidden="true" />
              </IconButton>
            ) : null}
          </div>
          {tools.plugins?.plugins?.length ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {tools.plugins.plugins.map((name) => (
                <span
                  key={name}
                  className="rounded-sm border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                >
                  {name}
                </span>
              ))}
            </div>
          ) : (
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              尚未发现插件文件。另可选安装 lux / you-get 作为备用解析引擎，yt-dlp 解析失败时会自动回退尝试。
            </p>
          )}
        </div>

        {missing.length > 0 ? (
          <div className="mx-4 mb-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
            <TriangleAlert size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            <div>
              <strong className="font-medium text-foreground">缺少：{missing.join('、')}。</strong>{' '}
              {!system.localAccess ? '请在主机上检查或安装所需的媒体工具。' :
                system.os === 'macos' ? (
                  <>可在上方下载 yt-dlp。安装 ffmpeg 和 ffprobe 可在终端运行 <code>brew install ffmpeg</code>，完成后点击检测。</>
                ) : <>
              点击「下载缺失工具」或对应行的下载按钮会自动安装到{' '}
              <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                &lt;data-dir&gt;/tools/bin
              </code>{' '}
              并立即启用：yt-dlp 来自 GitHub Releases，ffmpeg / ffprobe 来自 BtbN
              FFmpeg-Builds（需要可访问的网络；也可用环境变量{' '}
              <code className="font-mono text-[11px]">MERIDIAN_YTDLP_DOWNLOAD_URL</code> /{' '}
              <code className="font-mono text-[11px]">MERIDIAN_FFMPEG_DOWNLOAD_URL</code>{' '}
              指定下载地址）。也可通过启动参数{' '}
              <code className="font-mono">--yt-dlp / --ffmpeg / --ffprobe</code>{' '}
              或环境变量指定已有路径后点击「检测三方工具版本」。其中 ffprobe 随 ffmpeg 一起安装；
              非 Windows 平台的 ffmpeg 请使用系统包管理器安装。</>}
            </div>
          </div>
        ) : (
          <div className="mx-4 mb-4 flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
            <Wrench size={14} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div>
              已发现所需工具，请查看上方版本和检测结果。若更换了工具路径，可重新检测。
            </div>
          </div>
        )}
      </Card>
    </section>
  );
}
