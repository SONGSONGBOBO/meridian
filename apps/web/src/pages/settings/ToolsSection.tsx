import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Copy, Download, RefreshCw, TriangleAlert, Wrench } from 'lucide-react';
import type { SystemInfo, ToolInfo, ToolsInfo } from '../../lib/types';
import { api, errorMessage } from '../../lib/api';
import { copyText } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { IconButton } from '../../components/ui/icon-button';
import { StatusPill } from '../../components/ui/status-pill';

type ToolKey = keyof SystemInfo['tools'];
type InstallTarget = 'yt-dlp' | 'ffmpeg';

const TOOL_ROWS: {
  key: ToolKey;
  label: string;
  purpose: string;
  installTarget: InstallTarget;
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
      const missing = TOOL_ROWS.filter((row) => !info[row.key].available).map(
        (row) => row.label,
      );
      if (missing.length === 0) {
        toast.success('检测完成', { description: 'yt-dlp、ffmpeg 与 ffprobe 均已就绪。' });
      } else {
        toast.info('检测完成', {
          description: `仍缺少：${missing.join('、')}，可直接点击「下载缺失工具」。`,
        });
      }
    } catch (error) {
      toast.error('检测本机工具失败', { description: errorMessage(error) });
    } finally {
      setDetecting(false);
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
  const missing = rows.filter((item) => !item.tool.available).map((item) => item.label);
  const missingTargets: InstallTarget[] = [];
  if (!tools.ytDlp.available) missingTargets.push('yt-dlp');
  if (!tools.ffmpeg.available || !tools.ffprobe.available) missingTargets.push('ffmpeg');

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
    <section id="tools" className="scroll-mt-4">
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-start gap-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
              <Wrench size={15} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground">媒体工具</h2>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                启动时自动探测，也可手动重新扫描环境变量、PATH、资源目录与数据目录{' '}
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
              disabled={installing !== null}
              onClick={() => void runDetect()}
            >
              {!detecting ? <RefreshCw size={13} aria-hidden="true" /> : null}
              检测本机工具
            </Button>
            {missingTargets.length > 0 ? (
              <Button
                variant="primary"
                size="sm"
                loading={installing !== null}
                disabled={detecting}
                onClick={() => void installMissing()}
              >
                {installing === null ? <Download size={13} aria-hidden="true" /> : null}
                下载缺失工具
              </Button>
            ) : null}
          </div>
        </div>

        <div className="divide-y divide-border">
          {rows.map((item) => {
            const rowInstalling = installing === item.installTarget;
            const showInstall = !item.tool.available;
            const ffmpegAlsoMissing = !tools.ffmpeg.available;
            const ffprobeAlsoMissing = !tools.ffprobe.available;
            const installLabel =
              item.installTarget === 'yt-dlp'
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
                  <StatusPill tone={item.tool.available ? 'success' : 'warning'} dot>
                    {item.tool.available ? '就绪' : '未找到'}
                  </StatusPill>
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                    <span>{item.purpose}</span>
                    {item.tool.version ? (
                      <span className="rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] leading-none text-foreground">
                        {item.tool.version}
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
                  ) : duplicateBundleAction ? (
                    <p className="text-[11px] text-muted-foreground">
                      未找到可执行文件；将与 ffmpeg 一起从同一个压缩包下载并安装。
                    </p>
                  ) : (
                    <p className="text-[11px] text-muted-foreground">
                      未找到可执行文件；点击右侧按钮即可下载到{' '}
                      <code className="font-mono">tools/bin</code>。
                    </p>
                  )}
                </div>
                {showInstall && !duplicateBundleAction ? (
                  <div className="shrink-0 self-start">
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={rowInstalling}
                      disabled={(installing !== null && !rowInstalling) || detecting}
                      onClick={() => void installOne(item.installTarget)}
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

        {missing.length > 0 ? (
          <div className="mx-4 mb-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
            <TriangleAlert size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            <div>
              <strong className="font-medium text-foreground">缺少：{missing.join('、')}。</strong>{' '}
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
              或环境变量指定已有路径后点击「检测本机工具」。其中 ffprobe 随 ffmpeg 一起安装；
              非 Windows 平台的 ffmpeg 请使用系统包管理器安装。
            </div>
          </div>
        ) : (
          <div className="mx-4 mb-4 flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
            <Wrench size={14} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div>
              三项外部工具均已就绪并可执行；若更换了工具路径，可点击「检测本机工具」立即刷新状态。
            </div>
          </div>
        )}
      </Card>
    </section>
  );
}
