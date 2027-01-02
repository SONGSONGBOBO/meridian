# 在线影视验收记录

日期为 2027-01-02，Windows x64。本次在现有工作台的「视频 → 在线影视」入口验收。每次启动使用独立临时目录、回环监听器和新的访问身份，结束后释放。未使用个人工作区、已安装的 Meridian 实例、真实配对设备或商业平台账号。

## 验收范围

- 在文件和视频组合下，服务端库、权限、打包特性和影视 HTTP 共 70 项通过。原有依赖 FFmpeg 的直播编码测试标记为忽略。另有 21 项独立验证工具测试通过。仅文件的服务端能力和打包测试共 4 项通过。服务端默认功能组合的库及同一组集成测试共 73 项通过，跳过同一项原有直播测试。不同构建的测试存在重叠，不累加计数。严格 Clippy 检查包含服务端库、点播 HTTP 和验证工具。
- 前端类型检查通过。Web 测试按当前工作区运行，348 项通过。另检查了仅文件、文件加资料库、文件加视频和文件加下载、资料库、剪贴板、书架、视频、音乐四种构建。仅含视频的两种组合会打入在线影视页面和请求。工作台未编入验证工具的专属接口。
- [原生媒体路径](native.json)和[强制走 hls.js 的路径](mse.json)使用同一组本地 JSON、XML 及订阅测试服务。覆盖保存四个来源后重启、关键词、分页、失败重试、版本选择、逐集探测、缺集保护、同集备选、一次模拟过期、拖动、续播、自动下一集、订阅失败保留旧数据。流请求不附工作区请求头、令牌参数或 Cookie。浏览器仅访问当前主机。覆盖 320、390、820 及 1370 像素宽度。
- [管理操作](management.json)覆盖批量导入预览、跳过脚本和重复项、远程配置不预选、导入不继承共享、导出、编辑、停用、移除和慢请求取消。HTTP 测试还覆盖共享范围缩小、私有配置、设备身份、来源版本、工作区切换和票据失效。
- [MDN 样片](public.json)在 Chrome 从头播到结束，960 × 540、5.055 秒，检测到视频帧和音频解码字节。[公开双片库示例](examples.json)用真实 JSON 文件上传，选中同版，依次播放三条不同分辨率的无声 MP4 并拖到 65 秒以后。三条都读到 120 秒时长。示例地址和署名见[使用说明](../../ONLINE_VIDEO.md)。
- [桌面启动](desktop.json)与[中文启动器](launcher.json)使用解压后程序和 WebView2，检查从视频入口保存片单、播放 640 × 360 有声 MP4、定位片尾、自动连播有声 HLS，并返回详情。启动器单独检查隔离数据目录。[桌面在线复验](desktop-online.json)从解压后的示例文件导入两个来源，搜索「月球」、确认版本、选择第三条线路，实际解码 1920 × 1080，跳到第 72 秒后继续播放。压缩包和解压文件校验见[包记录](artifact.json)。

片库里的《山海来信》、短片和测试故障由本地脚本生成。公开示例的两个来源是整理出的两份片单。测试不证明商业 CMS、加密内容、长时间连续播放、整部剧集完整性或电视客户端可用。此次未对系统音量、实体扬声器或主观音画同步作判断。

## 复验入口

这次使用 Node 24.20.0、Rust 1.98.1、Chrome 159.0.8154.113、FFmpeg 9.1 和本机 WebView2。脚本需要已安装的项目依赖、FFmpeg、Playwright 或 playwright-core 和一个可用的 Chromium。Windows x64 可在仓库根目录运行以下命令，新的包标签不能与已有目录或压缩包重复。

```powershell
node scripts/vod/portable.mjs --label 20270102-r2
$server = '.scratch/vod-std/rust/release/meridian-server.exe'
$playwright = '.scratch/dual-ui/node_modules/playwright-core'
$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$common = @('--server', $server, '--playwright', $playwright, '--chromium', $chrome)
node scripts/vod/browser.mjs @common
node scripts/vod/browser.mjs @common --mse
node scripts/vod/management.mjs @common
node scripts/vod/desktop.mjs 'release/verification/Meridian-Online-20270102-r2-windows-x64/meridian-desktop.exe' $playwright --launcher
```

将 Playwright 目录和浏览器路径换成本机实际值。上述测试使用本地校准媒体。只有下列附加命令在验收片单时请求外部样片。

```powershell
node scripts/vod/browser.mjs @common --public
node scripts/vod/browser.mjs @common --examples docs/examples/online-vod-sources.json
node scripts/vod/desktop.mjs 'release/verification/Meridian-Online-20270102-r2-windows-x64/meridian-desktop.exe' $playwright --launcher --examples
```

浏览器和桌面产生的截图与结构化结果输出到 `.scratch/vod-std/evidence/`。打包目录仅含桌面程序、启动器、使用说明、示例 JSON 和文件校验清单。
