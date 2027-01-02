# Meridian 在线影视第二轮验收

2027-01-02，Windows x64。本轮改动在已有视频工作台上完成。桌面测试包使用独立的 WebView2 目录和数据目录，电视包的应用名为「Meridian TV · 点播」。两者均保留原安装，不会替换已安装版本。产物文件名、大小、桌面解压内容、APK 签名类型和 SHA-256 见[产物记录](artifacts.json)。

## 用真实资料验证片库

本次从 [Wikimedia Commons 视频资料接口](https://www.mediawiki.org/wiki/API:Videoinfo)与[美国国会图书馆目录](https://www.loc.gov/apis/json-and-yaml/)导入六组预选片目。来源为两家馆藏机构。支撑数据为当时返回的真实目录和媒体，导入不包含商业影视库。影片来源、译名及限制见[使用说明](../../ONLINE_VIDEO.md)。

| 目录 | 目录记录 | 检查的单片或分集 | 本轮可读取媒体 |
| --- | ---: | ---: | ---: |
| 中国早期电影 | 3 | 3 | 3 |
| 法国连续片 | 1 | 10 | 10 |
| 动画的起源 | 17 | 17 | 17 |
| 早期西部片 | 2 | 2 | 2 |
| 喜剧短片选 | 15 | 15 | 15 |
| 百年前的镜头 | 11 | 11 | 11 |
| 合计 | 49 | 58 | 58 |

[第一轮逐项探测](network-v1.json)包含 13 条 WebM、42 条 MP4 和 3 条 HLS，3 项通过备用线路读到媒体。允许在暂时失败后重试。探测读取文件索引、媒体头或 HLS 清单及起始分片，不等同于完整解码。两种《劳工之爱情》拷贝时长不同，检索时归在同一片名下，所以首页显示 48 个片名。

[首轮实播](playback-v1.json)在 8 项中完成了 6 项。慢网时《新婚夫妇》拖动超时，《爱迪生的一天》起播超时。调整长片的候选线路顺序、按清单耗时估计起播清晰度并加入卡顿恢复后，[三项复测](playback-v2.json)均通过。首轮记录保留原失败状态。

另一轮在发布版[指定原始 MP4 的测试](release-playback.json)里，《火车大劫案》能播放，但切换时间点时 42 秒内未能恢复。紧接着的纪录片测试在返回搜索页时遇到历史状态错误。已使用本地短片独立复现了播放器刷新后错误恢复的问题，为每次进入详情分配独立界面标识，并在修复后的发布版复验了播放中刷新、打开另一部和返回两次。数据见工作台回归中的 reloadDuringPlayback。保留了这轮失败原始记录。

以默认线路独立复查，[《火车大劫案》](release-auto-train.json)使用 HLS 在 180 秒处出画，[《爱迪生的一天》](release-auto-documentary.json)在 520 秒处出画。用户手动选择另一条线路时仍可能受公网延迟影响。

[修复后的发布版默认线路复测](release-final.json)在一个新工作区内依次播放 8 项，均出画并成功拖动后继续播放，覆盖 MP4、HLS 和含 VP8、VP9、AV1 的 WebM。该轮从点击播放到观察到画面和播放进度超过半秒用了约 5.2 至 20.4 秒。耗时包含探测、网络、缓冲与解码，仅代表本次环境。没有缩短影片或用测试片代替实际片目。

[《吸血鬼》十集抽查](serial-check.json)在浏览器中逐集进入播放器，确认起播和解码帧数增加后拖到中段，再拖到距结尾约 15 秒的位置，检查播放时间继续前进。共 30 个位置通过。没有逐分钟播放十集。另在[解压后的 Windows 程序](desktop-series.json)通过中文启动器导入该目录，确认 10 集、追剧、播放第 10 集并拖至距结尾约 22 秒。

[《劳工之爱情》720p 拷贝完整播放](full-film.json)使用 Chrome，正常 1 倍速，未执行跳转。媒体时长 1,324.16 秒，播放器报告 ended 且累计视频帧数 33,104。每 30 秒记录一次状态，读到结束时的墙钟时间含最后一次采样等待，不能据此精确计算中途停顿时间。该默片无音轨。

### CMS 目录差异

[三个公开 CMS 的匿名化目录回执](cms.json)仅记录测试时的协议表现，没有分发第三方商业片库链接，也没有从这些 CMS 请求影片、封面、广告或登录数据。查询词为《劳工之爱情》。下列结果不作为可观看商业影视的依据。

| 接口 | JSON 与 XML 结果 |
| --- | --- |
| A | 返回目标作品，额外媒体域名确认后能打开分集并获得一个候选项。未测试该站播放权或媒体质量 |
| B | 关键词请求返回无关的整页内容，已标识并从聚合结果隐藏 |
| C | 首屏可读，但测试关键词的响应不是兼容的 JSON 或 XML，已作为单源故障处理 |

## 客户端和权限

- [Web 界面](collection-home.json)使用真实目录，在 320、360、390、820、1440 像素宽度检查溢出，按分类查看，使用英文别名查找法国连续片，保存并重新打开追剧记录。
- [工作台回归](regressions.json)包括本机生成的校准画面与非音乐测试音。验证目录更新失败保留快照、来源启停、分集留空、换线、过期、进度、自动下一集、清除历史和补集提示。Chrome 走原生媒体路径及强制 hls.js 路径。桌面启动器还验证了两个示例片库合并、NASA 无声 1080p MP4 拖至第 72 秒。MDN 公开样片走到结束。
- [设备联调](devices.json)使用临时工作区、真实 Rust 服务、独立主机和受限回环监听器、三份临时设备身份。390 × 844 触控浏览器模拟手机，MP4 首选线路故意失效，切换到备选后播放并自动进入 HLS。两段都有实际解码帧和音频解码字节。Android TV 测试客户端使用 Media3 数据源读取 3 个 Range 位置及 HLS 清单和分片。绑定不同身份，确认历史不互通、未选设备不可见、旧播放票据在授权撤销后失效。未向真实家庭局域网开放服务。
- 电视 UI 在 Robolectric API 34、960 × 540 环境验证方向键、确认键进入、选集、缺集、标记、焦点恢复和追剧。未在实体手机或电视安装，也未验证电视硬件对不同编解码器的支持。APK 使用开发调试证书，Windows 可执行文件未签名。
- 视频功能组合的服务端库、能力、打包和 HTTP 测试合计 81 项通过。默认功能组合相应测试共 84 项通过。两种组合均跳过同一个原有的直播编码测试，不合计两轮结果。独立实验工具 22 项通过。Clippy 严格检查、TypeScript、Web 367 项、4 种 Web 功能组合通过。Android 相关 9 项常规测试通过，另 1 项仅在实际临时主机联调时启用且通过。Android Lint 为 0 错误和 25 项既有依赖及代码提示，没有指向新增的 Vod 文件。

## 复验入口

Windows 下从项目根目录运行，要求 Rust、Node、pnpm、WebView2、Chrome、Playwright、FFmpeg 和本地项目依赖。电视构建要求 JDK 17、Gradle 8.11.1 及 Android SDK 35。以下公开目录命令会在本机请求片库，网络状况影响结果。测试脚本不使用现有用户库。将 Playwright 模块、Chrome 和 Gradle 的路径换成本机安装位置。构建标签不能覆盖已有版本。

```powershell
node scripts/vod/portable.mjs --label 20270102-r4
$common = @('--server','.scratch/vod-std/rust/release/meridian-server.exe','--playwright','.scratch/dual-ui/node_modules/playwright-core','--chromium','C:\Program Files\Google\Chrome\Application\chrome.exe')
node scripts/vod/home.mjs @common
node scripts/vod/home.mjs @common --online
node scripts/vod/public.mjs @common --all --report network
node scripts/vod/public.mjs @common --browser --automatic --report release-final
node scripts/vod/public.mjs @common --browser --only serial --season --report serial-check
node scripts/vod/public.mjs @common --browser --only shanghai --uninterrupted --report full-film
node scripts/vod/desktop.mjs release/verification/Meridian-Online-20270102-r4-windows-x64/meridian-desktop.exe .scratch/dual-ui/node_modules/playwright-core --launcher --catalogue
```

设备联调使用独立编译输出目录。可用以下命令复验，Gradle 的 SDK、JDK 路径须已配置。

```powershell
$env:VOD_ANDROID_OUT = [IO.Path]::GetFullPath('.scratch/vod-online/android')
$gradle = 'C:\Users\songbo\AppData\Local\MeridianBuild\gradle-8.11.1\bin\gradle.bat'
& $gradle -p apps/android-tv -I ([IO.Path]::GetFullPath('scripts/vod/android.gradle')) --project-cache-dir (Join-Path $env:VOD_ANDROID_OUT 'cache') :app:testDebugUnitTest --tests '*VodTest' --tests '*VodScreenTest' --tests '*TransportTest' :app:assembleDebug :app:lintDebug
$env:CARGO_TARGET_DIR = [IO.Path]::GetFullPath('.scratch/vod-std/rust')
$env:MERIDIAN_PACKAGE_FEATURES = 'files,videos'
cargo build --locked --release -p meridian-server --no-default-features --features videos --example vod_devices
node scripts/vod/devices.mjs --example .scratch/vod-std/rust/release/examples/vod_devices.exe --gradle $gradle --playwright .scratch/dual-ui/node_modules/playwright-core --chromium 'C:\Program Files\Google\Chrome\Application\chrome.exe'
```

CMS 脚本 `scripts/vod/cms.mjs` 需要操作者提供获准使用的 `--endpoint`、`--server` 和本次记录的 `--label`。它将目录返回的站外域名仅作为临时筛选条件，不请求其播放内容。脚本生成的原始回执和截图位于 `.scratch/vod-std/evidence/`。公开网络结果只说明本次可达性。
