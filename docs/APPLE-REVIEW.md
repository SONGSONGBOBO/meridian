# Meridian 在 Mac 与 iPhone 上的构建、体验与性能审阅

审阅版本 `5f1cda0` · Meridian 0.1.0 · 2026-12-27（本机时间） · [原始测量](evidence/apple-5f1cda0/measurements.json) · [可选构建补丁](evidence/apple-5f1cda0/macos-build.patch)

## 结论与优先级

**建议继续让 Mac 管文件、索引、解析和下载，让 iPhone 通过 Safari 管理任务、上传和预览。** 在这台 M4 上，5,000 项目录的 100 条分页请求中位数约 12 ms。影响手机第一屏的主要问题是原图传输、文件名空间与触控操作。Mac 侧优先处理发布流程、工具检测和闲置唤醒。

| 优先级 | 用户遇到的问题 | 建议先交付的改动 | 建议验收条件 |
|---|---|---|---|
| 发布前 | Mac 复制的文件链接指向本机，手机复制的链接含设备令牌 | 分开“复制路径”和“分享单个文件”，临时授权与设备凭据分离 | 对外链接无设备令牌，无回环地址，只能读选中文件，可撤销、可过期 |
| 发布前 | 原版打包退出 1，应用无法通过严格签名校验 | 修复脚本和测试，单独建立正式签名、公证与安装验证 | 默认 macOS 环境下全链路退出 0，干净机器可安装启动 |
| 第一轮 | 图片列表直接取原图，HEIC/HEIF 被归为其他文件 | Mac 生成分级缩略图，保留原件和兼容预览 | 同一组图片首屏不下载原图，图片响应体合计低于 500 KiB |
| 第一轮 | 文件名被挤掉、只读设备能打开编辑器、粘贴可能误提交 | 收起次要操作，按权限展示，区分系统剪贴板与共享记录 | 375×667 可写状态完整展示至少 4 行，横屏可辨认文件名，只读无写请求 |
| 第一轮 | 空队列持续轮询，大视频传到上限才失败 | 在线用事件更新，离线降频补查，上传前校验大小 | 空闲下载页 30 秒至多 2 次业务请求，超限文件不传正文 |
| 第二轮 | 大目录每页重排、资料库扫描不完整 | 优化同值排序、分页复用及可续扫索引 | 2 万等大文件的大小排序 p95 低于 80 ms，分批扫描可以覆盖全目录 |

表中验收条件是建议目标。当前工作区保留产品代码原样，补丁只在独立副本中验证。以下把实测结果、代码判断和待验证项分开。

## 1. Mac 能构建并启动，发布还需两道检查

### 本机验证

Apple M4，24 GiB，macOS 26.5.1，arm64，Command Line Tools，Rust/Cargo 1.94.1，Node 26.7.0，pnpm 12.6.0。未安装完整 Xcode。依赖按锁文件安装。原版产物在项目的 `dist/Meridian-0.1.0-macos-arm64/` 下。

| 检查项 | 结果 |
|---|---|
| 前端 | TypeScript、6 项 Node 测试、Vite 生产构建均通过 |
| Rust | fmt、Clippy 零警告检查通过。原版默认临时路径下 1 项失败，规范化 `TMPDIR` 并准备资源后 133 项通过，含 14 项桌面测试 |
| 桌面运行 | 从原版应用包启动，临时工作区关闭局域网和剪贴板采集。实际窗口显示实时连接正常，可读中文文件名、预览文本、Esc 返回、⌘K 打开命令面板 |
| 产物 | Tauri 生成 arm64 应用 52.09 MiB、DMG 43.91 MiB，另有独立服务和约 128 MiB ZIP。9 个文件的 SHA-256、ZIP 解压测试和 DMG 校验通过 |
| 分发 | 原版脚本最后退出 1。应用为链接器临时签名，未绑定 Info.plist、没有 Team ID，`codesign --verify --deep --strict` 失败。未完成 Developer ID 签名、公证或另一台 Mac 的安装验证 |

### 三个可复现的构建问题

1. [打包脚本第 210 行](../scripts/package-release-macos.sh#L210) 的 `$ZIP_PATH（` 在系统 Bash 3.2 的 UTF-8 环境中触发未绑定变量错误。ZIP 在第 204 行已经写完。用 `${ZIP_PATH}（` 划清变量边界。只跑 `bash -n` 发现不了这类执行期错误。
2. [脚本第 72–97 行](../scripts/package-release-macos.sh#L72) 在准备资源前执行桌面测试。[Tauri 的 macOS 配置](../apps/desktop/src-tauri/tauri.macos.conf.json#L4) 要求存在 `resources/bin/yt-dlp`。干净检出直接执行桌面测试可复现缺文件。当前 [CI](../.github/workflows/quality.yml#L20) 用替身运行测试并检查服务端嵌入，未覆盖真实桌面打包收尾。
3. [文件操作集成测试第 1831 行](../crates/meridian-core/tests/service_flow.rs#L1831) 对字符串作比较。系统临时目录用 `/var/…` 表示，返回值用 `/private/var/…` 表示同一位置。保留服务侧的路径规范化，只改测试预期。

[补丁](evidence/apple-5f1cda0/macos-build.patch) 处理以上三点并锁定脚本内直接执行的 Cargo 命令。在隔离源码副本中，使用系统默认临时目录、复用编译缓存，运行 `CI=true bash scripts/package-release-macos.sh --run-tests`，133 项测试通过、脚本退出 0，产物校验通过。自动下载步骤等待超过 1 分钟后由审阅者中止，复测预放了经官方 SHA-256 清单核对的 yt-dlp 2026.12.12。**补丁未处理网络下载、签名或公证。**

正式发布建议按以下顺序推进。

- 将 [工具准备脚本](../scripts/setup-tools.mjs#L18) 的浮动版本改为指定发布版本和摘要，增加超时、重试、临时文件与校验后替换。版本检查失败要能区分网络、执行权限与进程超时。
- 按 [Tauri 的 macOS 签名与公证说明](https://v2.tauri.app/distribute/sign/macos/) 检查内置可执行文件和外层应用，最终校验交付物。归档校验只能验证文件完整性。用户安装说明应优先给出可信的正式包。
- 本次 Info.plist 声明 10.13，桌面端、服务端和随包工具的 arm64 Mach-O 均标注最低 11.0。前端还使用 ES2022、Tailwind 4 和动态视口单位。先在目标最低系统的 WKWebView 上实测，再统一最低系统声明。未验证 Intel。产物名称应由实际架构决定。
- 脚本先构建 Web，Tauri 的 [beforeBuildCommand](../apps/desktop/src-tauri/tauri.conf.json#L9) 再构建一次。建议在发布任务中只构建一次，独立桌面构建仍保留自动构建。打包时只选择当前版本和架构新产生的 DMG，避免从旧输出中误取。普通用户下载 DMG 即可，服务端与工具另发，可省去完整 ZIP 中重复携带的应用和工具。

## 2. iPhone 文件页先让用户看清文件

在 Mac 上用 Playwright 1.66.1 的 WebKit 27.2、触摸与移动视口运行生产前端。通过仅监听回环的 HTTP 测试代理访问 Rust 服务，服务强制使用远程作用域、真实临时设备权限与独立数据库。测试用配对 URL 进入，确认地址栏已清除令牌。没有使用真实 iPhone、相机扫码或实际 Wi-Fi。

| 视口与权限 | 首行距顶部 | 图片文件名可用宽度 | 右侧操作区 | 观察 |
|---|---:|---:|---:|---|
| [375×667，可增删](evidence/apple-5f1cda0/375-write.png) | 398 px | 81 px | 148 px | 完整可见 2 行，刷新按钮独占一行 |
| [390×844，只读](evidence/apple-5f1cda0/390-read.png) | 314 px | 96 px | 148 px | 完整可见 5 行，标签编辑可点 |
| [844×390，可增删](evidence/apple-5f1cda0/844-write.png) | 326 px | 38 px | 180 px | 侧栏和桌面列同时出现，首个文件名只显示“IM…” |

两种竖屏使用了不同权限，不能把高度差全部归给屏宽。相同样本名展开需约 169 px。未见主容器横向滚动，但横屏的文件名和搜索框几乎不可用。

![844×390 横屏触发桌面侧栏和固定列后的实际文件页](evidence/apple-5f1cda0/844-write.png)

- **收起不常用操作。** [文件表格](../apps/web/src/modules/media-vault/files/FileTable.tsx#L197) 按窗口宽度切换固定列，[侧边栏](../apps/web/src/platform/shell/Sidebar.tsx#L93) 在另一断点出现。改用内容容器宽度判断哪些列能放下，低高度横屏默认收起侧栏。将上传和新建合并为“＋”，标签、作者、排序收入筛选面板，每行保留文件主体与“更多”。将删除移入菜单，保留确认。文件名保留扩展名，中间截断。
- **加大可点区域。** 首行图标按钮实测 28×28 CSS px，搜索框字号 12 px。推荐触摸时主体整行可点，主要按钮命中区以 44×44 CSS px 为项目目标，输入框先试 16 px，再验证键盘与缩放。Apple 对原生 iOS 控件给出的默认尺寸是 44×44 pt，最小 28×28 pt，单位与 Web 分开看。[Apple 无障碍指南](https://developer.apple.com/design/human-interface-guidelines/accessibility)
- **返回符合预期。** [预览](evidence/apple-5f1cda0/375-preview.png) 切换下一张、浏览器返回关闭均通过。375 宽时预览头部占 160 px，建议收起路径和次要动作。进入子目录目前 [默认替换历史记录](../apps/web/src/modules/media-vault/files/FilesPage.tsx#L260)，浏览器返回无法逐层回退。主动进入子目录时压入历史，筛选微调仍替换，返回后恢复列表锚点。当前只有底部导航使用安全区变量，真机需检查横屏两侧、全屏预览和底部表单。

### 配对、权限与分享

- **手机连不到 Mac 时难以判断原因。** [地址枚举](../crates/meridian-server/src/lib.rs#L80) 在 macOS 只取 UDP 路由选择出的一个 IPv4。VPN、多网卡、无默认路由的 Wi-Fi 可能导致无可用地址或选错地址。[桌面端](../apps/desktop/src-tauri/src/main.rs#L230) 返回启动时保存的地址列表。建议枚举活动网卡，标明接口，切网、唤醒或点击刷新时重算，再显示二维码。避免把旧地址持续展示成可用地址。
- **新设备默认只读，但仍可提交标签。** WebKit 中实际点击管理标签并提交，`POST /api/files/tags/add` 返回 403，服务端正确拒绝。把 [行操作](../apps/web/src/modules/media-vault/files/FileActions.tsx#L79)、预览、详情、资料库扫描和命令面板的可用状态统一到权限判断。区分“可读取文件”“可管理下载任务”“可改文件”。权限变化收到 settings 事件后立即同步，保留服务端校验。
- **复制文件链接容易误分享凭据。** [URL 构造](../apps/web/src/lib/api.ts#L177) 复用媒体读取 URL，[文件页](../apps/web/src/modules/media-vault/files/FilesPage.tsx#L345) 和 [资料库](../apps/web/src/modules/media-vault/library/LibraryPage.tsx#L451) 还在提示框显示完整链接。Mac 使用临时回环端口，另一台设备无法用该地址取文件。手机复制的地址则含当前设备令牌，这个凭据的权限范围大于单文件。建议默认复制不含凭据的路径，专门的分享动作由 Mac 签发短期、限文件、只读、可撤销的授权，保留 Range。禁止把桌面令牌拼到局域网地址上。配对二维码也应逐步改为一次性换取设备授权，公共提示与日志不展示令牌。
- **剪贴板要明确来源。** 在普通 HTTP 测试域名上，实测 `isSecureContext=false`，`navigator.clipboard` 不可用。[MDN 对读取剪贴板的说明](https://developer.mozilla.org/en-US/docs/Web/API/Clipboard/readText) 要求安全上下文。[当前逻辑](../apps/web/src/modules/media-vault/downloads/Composer.tsx#L21) 在读取失败或没有链接时，会查找第一条含链接的共享记录并直接入队。若共享已开启且有权限，可能提交旧内容。建议提供“长按粘贴”和“从共享记录选择”两条路径，先展示来源与域名，确认后提交。触摸键盘回车应允许换行。

## 3. 性能实测与改法

### 先缩小图片，再考虑前端包体

**在 390×844 只读文件列表中，未滚动就传输了 7 张原图，共 7,093,688 B，约 6.77 MiB。** 同一观察窗口内 28 个非 API 资源的响应体共 269,182 B，前者约为后者的 26 倍。测试目录是 100 个不同文件名，每张为仓库 `docs/screenshots/library.png` 的副本。记录时间为首个文件名可见后约 720 ms。这是这组素材的传输量，不能直接外推到所有手机相册。

[列表](../apps/web/src/modules/media-vault/files/FileTable.tsx#L28) 的展示尺寸是 56×36 CSS px，[网格](../apps/web/src/modules/media-vault/files/FileGrid.tsx#L58) 与 [资料库](../apps/web/src/modules/media-vault/library/LibraryCard.tsx#L37) 也取原图。`loading="lazy"` 只延迟加载，无法减小单张图片。[后端缩略图](../crates/meridian-core/src/modules/media/thumbs.rs#L108) 仅处理视频，已有并发限制、磁盘缓存与原子落盘，适合扩展。

1. 为图片增加长边 192、480、约 1600 像素的列表、网格和预览版本，原件留给放大或下载。Mac 可评估 [Image I/O 的缩略图接口](https://developer.apple.com/documentation/imageio/cgimagesourcecreatethumbnailatindex%28_%3A_%3A_%3A%29)，生成时处理方向和色彩，限制并发与最大像素，失败回落为图标。缓存按工作区、文件版本、尺寸区分，合并同图并发生成，限制磁盘总量。
2. [前端](../apps/web/src/lib/files.ts#L60) 与 [后端](../crates/meridian-core/src/modules/files/paths.rs#L137) 都缺少 HEIC/HEIF。用扩展名夹具实测两者为 `other`，MOV 为 `video`。列表还会显示 `.DS_Store` 和把 `._IMG_0042.JPG` 当图片。统一分类、MIME、搜索和索引过滤，再用真实照片验证兼容预览。iPhone 可生成 HEIF 照片与 HEVC 视频，详见 [Apple 媒体格式说明](https://support.apple.com/en-us/116944)。本次没有验证真实 HEVC 解码或 HDR。
3. [预览框](../apps/web/src/modules/media-vault/files/PreviewDialog.tsx#L131) 先等一字节 Range 探测成功，再开始真实读取。对文本合并到已有有界读取，对图片和视频可先加载、报错后再诊断。保留 401、404、空文件及切换取消的处理。视频已有 `playsInline`、`preload="metadata"` 和流式 Range，值得保留。

### 降低空闲唤醒

下载页前台、空队列、事件流响应 200，初始请求后观察 30 秒，记录到 **51 次业务 GET**。其中下载列表 30、解析列表 12、概览 3、两类历史各 3。没有据此推算耗电百分比。

| 位置 | 当前机制 | 首选改动 |
|---|---|---|
| [下载页](../apps/web/src/modules/media-vault/downloads/DownloadsPage.tsx#L136)、[应用外壳](../apps/web/src/platform/shell/AppShell.tsx#L28) | 队列按 1 秒、2.5 秒，历史按 10 秒，概览按 8 秒轮询，同时接收 SSE | SSE 在线且无任务时只保留低频校准，历史只在可见时取。执行中按事件合并更新，断线才临时轮询 |
| [事件订阅](../apps/web/src/hooks/useServerEvents.ts#L30)、[查询设置](../apps/web/src/lib/queryClient.ts#L7) | 重连可全量失效，关闭了通用焦点刷新。进度事件会重置同一计时器 | 合并事件时设最长等待时间，避免多任务持续推迟刷新。页面恢复时校验工作区、权限与活动任务，旧页面写入仍需工作区匹配 |
| [下载调度器](../crates/meridian-core/src/modules/media/workers.rs#L149) | 空队列也有 400 ms 定时分支，下轮读设置、尝试领取任务 | 优先使用已有通知和最近重试时间唤醒，入队、并发调整、取消、重启恢复均验证，保留低频兜底 |
| [Mac 剪贴板](../apps/desktop/src-tauri/src/main.rs#L870) | 默认每 900 ms 读取完整文本，之后才比较哈希 | 用户明确开启后先比较 [NSPasteboard.changeCount](https://developer.apple.com/documentation/appkit/nspasteboard/changecount)，变化时才取正文。继续做长度与重复检查，不记录本应用生成的配对和授权信息 |

验证时分别测空闲、单下载、多下载、锁屏后回前台。要求队列状态正常更新、断流可恢复、没有重复提交，再用 Instruments 比较 CPU、唤醒次数和能源影响。

### 大目录的请求量与计算量要分开看

下表用 Release Rust 库和临时设备令牌，强制远程权限、关闭工具探测，在回环上串行测量。目录内为等大的 1 字节文本，每种请求预热 1 次再测 25 次。单元格为 **p50 / p95 毫秒**，含读取完整 HTTP 响应体，关闭传输压缩。

| 目录项数 | 名称排序首 100 项 | 名称排序末 100 项 | 按大小倒序首 100 项 | 跨页预览导航 |
|---:|---:|---:|---:|---:|
| 500 | 1.25 / 1.70 | 1.16 / 1.37 | 2.54 / 3.02 | 1.09 / 1.27 |
| 5,000 | 12.12 / 12.70 | 11.66 / 12.12 | 30.77 / 32.56 | 11.91 / 13.61 |
| 20,000 | 47.71 / 62.46 | 46.11 / 52.87 | 135.89 / 159.00 | 47.85 / 50.89 |

- **分页显著减小响应，仍要遍历并排序。** 用仓库 [benchmark.mjs](../scripts/benchmark.mjs#L60) 对独立服务复测，2 万项全量 3,140,190 B、p50 69.95 ms，取 100 项仅 15,890 B、p50 48.30 ms。[目录实现](../crates/meridian-core/src/modules/files/listing.rs#L584) 在分页前读取元数据并排序。先合并并发请求，再对热点目录做短期快照。缓存键须区分工作区、可访问范围、目录、排序与筛选。文件变动或授权变化时失效，读取原件仍重新校验权限。
- **同值排序是独立的热点。** [名称排序](../crates/meridian-core/src/modules/files/listing.rs#L49) 已缓存自然排序键，大小、时间或类型相同时反复构造自然排序键。本组数据故意让大小全部相同，放大了回退成本。建议只对相同主键的分组缓存名称键，保留目录优先和稳定次序，同时用大小分散、同扩展名、中文数字混排两类以上数据对照。
- **跨页预览一次拿走整个目录的可预览路径。** [前端请求](../apps/web/src/modules/media-vault/files/FilesPage.tsx#L184) 虽设 `limit=1`，[后端](../crates/meridian-core/src/modules/files/listing.rs#L635) 先生成全部路径。2 万项实测返回 20,000 条路径，400,379 B 未压缩，离线 gzip 约 52 KB。[前端](../apps/web/src/modules/media-vault/files/FilesPage.tsx#L402) 换图时还会重建对象数组。改为返回当前位置、总数、相邻一小段，临近窗口边界再请求。验证首尾循环、跨页与筛选后的顺序。
- **资料库有独立扫描上限。** [索引器](../crates/meridian-core/src/modules/media/library_index.rs#L16) 每次最多收录 5,000 个待索引文件、访问 50,000 项、深度 16。独立服务 2 万项测试中首次收录 5,000 项，新增文件再扫仍为 5,000 且 `truncated=true`。这是单次扫描上限，不能当成数据库总容量。建议保存扫描进度，按根轮转，分批写入，完整一轮后再清理缺失记录。截断提示保留。
- **首次扫描存在待定位的长尾。** 独立服务脚本每档首次手动扫描约 2.32–2.83 秒，另一组关闭工具探测、不同数据库状态的 5,000 项重复扫描约 20–21 ms。两组启动状态和请求时序不同，无法直接归因。建议分别记录请求排队、扫描锁等待、遍历、SQLite 事务和响应完成时间，再决定优化哪部分。

### 手机上传和 Mac 媒体工具

- WebKit 连续上传 3 个中文名小文件，均返回 200，观察到两次目录请求。服务端 [分段写入临时文件](../crates/meridian-core/src/modules/files/commit.rs#L44) 后原子发布。独立 HTTP 夹具中 16、64 MiB 成功，257 MiB 返回 400，未留下目标或临时文件。对 64 MiB 文件测首两字节、中段 1 MiB、末尾 1 KiB 均返回正确 206，越界返回 416。
- [上传界面](../apps/web/src/modules/media-vault/files/FilesPage.tsx#L506) 逐个发送，缺少大小预检、逐项进度、取消和断点续传。服务端会读至 [256 MiB 上限](../crates/meridian-core/src/modules/files/manage.rs#L17) 加 1 字节才拒绝超限流。建议向客户端公布上限，选文件后立即校验，服务端先检查 Content-Length，继续保留流式硬上限。补充进度、失败项重试和批量刷新，再决定是否引入可续传上传。当前下载队列的断点恢复不能用于手机上传。
- 包内 yt-dlp 2026.12.12 直接执行 `--version` 三次为 **15.11、10.01、10.80 秒**。指定该工具启动独立服务，自动探测和手动检测都返回 `available=true`、`version=null`，手动检测耗时 5,004 ms。[探测超时为 5 秒](../crates/meridian-core/src/platform/tools.rs#L569)，[可用状态只判断路径](../crates/meridian-core/src/platform/tools.rs#L646)。建议区分发现、验证中、可运行、超时和失败，按路径及文件版本缓存探测结果。首次探测独立设置更长预算，保持后台执行，单独测实际解析的启动成本。本次未定位外部程序启动慢的根因，也未实测公网下载。
- 本机未安装系统 ffmpeg、ffprobe。应用包仅携带 yt-dlp，视频海报、音视频合并和完整性检查需在具备依赖的 Mac 上复验。建议首次进入相关功能时明确标出缺失工具与受影响能力。

## 4. iPhone 构建路线与验收

当前 [工作区](../Cargo.toml#L1) 只有核心、服务和桌面应用。iPhone 使用 Mac 提供的 Web 资源，无需单独构建 IPA。若目标是浏览、预览、上传小文件和遥控下载，先完善这条路径。若确定需要系统分享扩展、文件选择器深度集成或锁屏后持续传输，再立项轻量客户端，复用现有 API。原生路线需完整 Xcode 和 iOS 工程，后台传输可评估 [Apple 后台 URLSession](https://developer.apple.com/documentation/foundation/urlsessionconfiguration/background%28withidentifier%3A%29)，开发环境见 [Tauri 前提条件](https://v2.tauri.app/start/prerequisites/)。解析器、媒体工具与长任务继续留在 Mac。

| 下轮验收 | 建议场景 | 通过条件 |
|---|---|---|
| 首次使用 | Mac 新建只读设备，iPhone 相机扫码，随后仅开放写入 | 地址可达，浏览与写入提示同步，删除仍不可用，撤权后旧页面不可继续写 |
| 媒体浏览 | 小屏与带安全区的大屏，横竖屏切换，HEIC、竖拍 MOV、中文长文件名 | 无遮挡或误触，能查清文件名，方向正确，切图返回原位置，拖动播放可继续 |
| 弱网与生命周期 | Wi-Fi 漫游、VPN、Mac 合盖再唤醒、iPhone 锁屏后返回 | 地址和事件流可恢复，过期工作区提示刷新，队列无重复提交 |
| 发布与性能 | 目标最低系统、当前系统、不同架构，真实照片库与外置卷 | 正式包可安装，满足上表目标，比较冷启动、峰值内存、唤醒和滚动帧耗时 |

### 复测入口

从仓库根目录运行以下命令。准备真实媒体工具后才可编译桌面测试。原版在部分 Mac 上会遇到前述路径断言和脚本退出问题，构建补丁可单独审阅。

```sh
pnpm install --frozen-lockfile
pnpm test:web
pnpm build:web
cargo build --locked --release -p meridian-server
node scripts/benchmark.mjs scale
node scripts/benchmark.mjs scale --large
git apply --check docs/evidence/apple-5f1cda0/macos-build.patch
```

[原始测量](evidence/apple-5f1cda0/measurements.json) 分列 CLI、远程权限和 WebKit 三组数据。脚本中的 `overview` 键实际请求 `/api/library?limit=1`。内置 `upload` 基准使用 Windows PowerShell，本文改用独立 HTTP 流测试。基准使用合成文件与临时数据库，部分采样与编译并行，适合定位数量级，未覆盖真机无线网络、实际电池消耗、真实相册解码、Intel 或正式分发。
