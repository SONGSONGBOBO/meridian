# Meridian · 本地工作台

> 把散落的文件与媒体，收进一个安静、优雅的工作台。

Meridian 是一个面向 **Web 与 Windows / macOS 桌面端** 的工具集成平台。首个集成的工具来自历史会话 `session-75ca9c17-d1db-442b-bcf6-c2ea4951fd26`：**局域网文件浏览器 + yt-dlp 视频下载工作台**。我们把原会话里逐步长出来的能力重新梳理、补齐并平台化：文件只读浏览、同页预览、自然排序、标签与作者筛选、路径记忆、解析队列、下载队列、重复下载确认、SQLite 元数据档案、历史队列 Tab、以及下载后的完整性校验。

核心逻辑用 **Rust** 编写一次，Web 端由 **Axum** 提供 HTTP / SSE 服务，桌面端由 **Tauri 2** 封装并内嵌同一套核心服务（仅监听回环地址、每次启动随机令牌）。前端采用 **React 19 + TypeScript + Vite 8 + Tailwind CSS 4**，以 shadcn/ui 风格（Radix 无头原语 + CVA + cmdk）和低饱和冷灰语义令牌构建精密工具感界面：默认跟随系统主题（可切换浅色 / 深色 / 跟随系统）、可折叠侧栏、48px 顶栏、移动端底部导航、命令面板与路由懒加载。

![Meridian 文件页](docs/screenshots/v2-files.png)

<img src="docs/screenshots/v2-app-icon.png" width="96" alt="Meridian 黑白应用图标" />

## 已集成能力

以下能力均可用，且每一项都有对应的 Rust 核心逻辑、HTTP 接口与界面入口。

| 模块 | 能力 |
| --- | --- |
| 信息架构 | 平台壳 + 媒体工作台模块（`ToolModule` 注册表）：文件 `/`（默认，旧 `/files?...` 重定向保留）、下载 `/downloads`、资料库 `/library`、设置与系统 `/settings`（旧 `/tools` 重定向到 `/settings#tools`）；设置与系统固定在桌面侧栏左下角（位于滚动导航区之外，不随主菜单滚动）；可折叠侧栏（持久化）、48px 顶栏与后台任务迷你进度、移动端 4 项底栏；删除 Dashboard / Tools 一级页与营销视觉 |
| 文件浏览 | **双层访问范围**：本机（loopback / 桌面端）可浏览整台机器的所有路径（Windows 磁盘 / macOS 根目录 / 个人目录，`@locations` 位置页）；其他网络环境只能访问主共享目录与设置中配置的远程可访问路径（`@root/<id>`，远程请求使用绝对路径返回 403）。支持目录浏览、面包屑（固定「位置」入口）、上一级、列表 / 网格视图、表头点击排序与中文自然排序、递归文件名搜索（深度 8，最多 300 条；结果显示逻辑路径）；旧相对路径与标签/文件关联保持兼容 |
| 同页预览 | `?preview=` 为 URL 真相源：打开预览 push 历史，关闭按钮 / 遮罩 / Esc 返回目录（直接链接进入则 replace 回目录）；同目录可预览项 `←/→` 切换并显示 `第 i / n 项` 与相对路径；支持图片、视频（HTTP Range 拖动）、音频、PDF、文本（只取前 1.3MB Range），缺失或加载失败显示明确错误态并支持重试；其他类型直接下载 |
| 文件操作 | 下载、标签编辑、复制文件链接（含当前设备 / 局域网可用地址与令牌参数）与复制相对路径；网格与列表视频封面由后端 `ffmpeg` 抽取（`/api/files/thumb`，按路径+大小+修改时间缓存到 `<data-dir>/thumb-cache/`），图片懒加载，加载失败降级文件图标；预览弹层为 `<video>` 设置同一封面 `poster` |
| 文件安全 | 共享目录保持只读浏览；相对主共享路径始终拒绝 `..`、绝对路径、盘符、NUL 与控制字符并阻断符号链接逃逸；本机绝对路径仅 `loopback` 请求可用；远程请求拒绝本机绝对路径，只能访问已配置路径且对每段做 canonical 边界校验；远程路径不能包含 Meridian 数据目录；文本永远以 `text/plain` 返回 |
| 标签与筛选 | 给普通文件添加 / 移除自定义标签；NFKC、去首尾 `#`、合并空白、英文不区分大小写；单标签 ≤24 字符、每文件 ≤20 个；按标签、按作者或两者交集筛选；搜索模式下点击标签 / 作者胶囊会进入文件所在目录并应用筛选 |
| 排序与记忆 | 按文件名 / 修改时间 / 大小 / 类型升降序；文件夹始终优先；排序只影响显示、不影响下载；目录路径、排序、视图、主题与侧栏折叠状态跨页面记忆，兼容 `lanf.browser.path`、`lanf_sort`、`meridian.preferences.v1` |
| 解析队列 | 一次粘贴多条链接（Enter 提交、Shift+Enter 换行、空格或换行分隔，提交后清空）；**「粘贴并解析」按钮**一键读取系统剪贴板（桌面端优先 WebView 剪贴板 API，失败回退 Tauri 原生命令 `read_clipboard_text` / `arboard`），从分享文案中提取 `http(s)` 链接、去重、自动填入并立即入队；手动粘贴含标题/口令的整段分享文案提交时也会自动提取链接；服务端串行解析（可配置 1–3 个 worker）；支持取消、移除、重试；重复链接不重复解析；失败不阻塞后面的任务；重启恢复 / 中断标记 |
| 下载队列 | 每条结果可选格式；任务级并发 1–8、分片线程 1–16；实时进度、速度、ETA、阶段；可取消、可重试；保存目录支持共享根目录本身与任意深度的相对路径（不再限制 8 层），不存在的目录在下载时自动创建；目录选择器只列目录（专用 `/api/system/dirs`），支持面包屑 / 上一级 / 根目录快捷入口 / 手动输入新目录并按后端一致规则校验；保存目录、同时下载数、分片线程表单由下载页 Popover 与设置页共用同一组件，并由单一全局同步 Hook 防抖 `PATCH /api/settings`。取消/关闭会终止 yt-dlp 及其派生的 ffmpeg 进程树（Windows `taskkill /T /F`，Unix 进程组）；下载写入任务私有暂存名，校验/判定完成后才移到最终文件名，已有同名文件不会被覆盖，新文件使用 ` (2)` 等后缀；对 HLS/DASH 合并后仍为分片 MP4（含 `moof`）的成品，会在校验前用 ffmpeg 无转码重封装为标准 `moov` 前置 faststart MP4，修正部分播放器时长显示异常与拖动到后半段卡死的问题 |
| 重复下载检查 | 四层判断：同源 `[ID]`（高）→ 队列同源（高）→ 标题 + ffprobe 时长（中）→ 仅标题 / 无法校验时长（低）；同标题但时长明显不同会排除；返回时必须携带绑定当前状态的确认令牌，否则 `409`。解析卡片查重改为事件驱动：初次 / 格式 / 保存目录变化时查询，SSE `parse`/`files`/`history` 事件与队列成员变化触发全局失效，移除每卡 3.5s 轮询，提交时服务端仍强制查重 |
| 作者前缀命名 | 新下载文件命名为 `作者 - 标题 [来源ID].扩展名`；Windows / macOS 非法字符清理，作者 48 字节、标题 120 字节 UTF-8 截断；文件名预览实时可见 |
| 元数据档案 | SQLite `videos` 长期保存标题、作者、时长、简介、全部格式 JSON、解析次数；同一来源再次解析更新原记录；解析卡片/历史/资料库的来源封面统一经后端 `/api/videos/{id}/thumb` 代理（自动带来源站点 Referer 绕过防盗链并缓存），资料库卡片优先使用已存在本地视频的抽帧封面、代理封面作为回退；无法获取时保留占位封面 |
| 历史队列 | 「当前队列 / 历史队列」Tab 带计数；点击下载后解析快照进入历史解析；下载终态归档历史下载并保留失败 / 取消原因；历史支持 offset 分页（每页 30 条，上一页 / 下一页，接口 `limit` 1–500 + `offset`）；支持移除、清空、重试；清空历史绝不删除文件或档案 |
| 完整性校验 | 下载进程成功后用 ffmpeg 无转码扫描实际可读媒体时长；短于预期超过 `max(3 秒, 期望时长 × 2%)` 判为失败，保留原文件供排查；同时启用分片重试与 `--abort-on-unavailable-fragments` |
| 资料库 | **首页先展示媒体分类**（全部 / 视频 / 图片 / 音频 / 其他，各自数量与说明；`?category=` 记住当前分类），点击分类后进入档案列表；列表支持搜索标题 / 作者 / 简介，按作者、来源筛选，分页（24 / 页）；`videos.media_kind` 由解析元数据自动分类（视频流/图片扩展名/纯音频），旧库启动时一次性回填；卡片显示封面、标题、作者、时长、来源、观看数、解析次数、最近解析时间与关联本地文件徽标；点击卡片打开详情抽屉（桌面右侧 / 移动端底部 Sheet）：媒体分类、完整简介、来源链接（新窗口 / 复制）、格式数量与元数据摘要、关联本地文件（存在状态 / 大小，打开文件或所在目录）、重新解析（入队并跳转下载页）、下载（跳转下载页预填链接）、复制原链接 |
| 平台能力 | 设置与系统分组子菜单（通用：外观 / 下载默认值；共享与访问：共享空间 / 授权设备；媒体与工具：媒体工具），每次只显示选中的分区，桌面设置入口常驻侧栏底部；共享空间可配置「远程可访问路径」（桌面端可用原生选择器，Web 本地可输入绝对路径；远端只读展示）；主题默认跟随系统并可切换；命令面板、SSE 实时刷新与轮询兜底；401 解锁流程与「记住此设备」；路由懒加载分包 |

> 已有坏成品不会阻止重试修复：完整性失败的坏文件会按最终名保留供排查；重试重新下载到独立暂存文件，校验通过后保存为同名 ` (2)` 文件，不覆盖旧文件，也不复用旧字节。

更多界面：

| 文件 | 下载中心 | 资料库 |
| --- | --- | --- |
| ![文件浏览](docs/screenshots/v2-files.png) | ![下载中心](docs/screenshots/v2-downloads.png) | ![资料库](docs/screenshots/v2-library.png) |

Phase 2 验收截图（桌面 1440×960、移动 390×844，Chromium 实机走查，浅色与深色）：

- 桌面：[搜索路径](docs/screenshots/v2-files-search.png) · [网格与视频首帧](docs/screenshots/v2-files-grid.png) · [预览](docs/screenshots/v2-file-preview.png) · [标签编辑](docs/screenshots/v2-tag-dialog.png) · [目录选择（手动新目录）](docs/screenshots/v2-directory-picker.png) · [下载设置](docs/screenshots/v2-downloads-settings.png) · [下载进行中](docs/screenshots/v2-downloads-active.png) · [重复确认](docs/screenshots/v2-duplicate.png) · [历史分页](docs/screenshots/v2-history-paginated.png) · [资料库详情](docs/screenshots/v2-library-detail.png) · [设置](docs/screenshots/v2-settings.png) · [深色设置](docs/screenshots/v2-settings-dark.png) · [深色文件](docs/screenshots/v2-files-dark.png) · [命令面板](docs/screenshots/v2-command-palette.png) · [解锁页](docs/screenshots/v2-auth.png)
- 移动端：[文件](docs/screenshots/v2-mobile-files.png) · [下载](docs/screenshots/v2-mobile-downloads.png) · [下载设置](docs/screenshots/v2-mobile-download-settings.png) · [目录选择底部抽屉](docs/screenshots/v2-mobile-directory-picker.png) · [资料库](docs/screenshots/v2-mobile-library.png) · [资料详情底部抽屉](docs/screenshots/v2-mobile-library-detail.png) · [设置](docs/screenshots/v2-mobile-settings.png) · [全屏预览](docs/screenshots/v2-mobile-preview.png) · [移动端深色](docs/screenshots/v2-mobile-dark.png)

## 技术选型

| 层 | 选择 | 理由 |
| --- | --- | --- |
| 领域核心 | **Rust 2021** 单 workspace，`meridian-core` 库 | 文件边界、SQLite、队列状态机、查重、进程管理集中在纯 Rust 核心；Web 与桌面共用一份实现，避免两套业务逻辑漂移 |
| Web 服务 | **Axum 0.8 + Tokio**；SSE；`rust-embed` 内嵌前端 | 轻量、无 GC、异步 IO 与子进程管理成熟；生产 Web 部署只有一个可执行文件 |
| 数据库 | **SQLite（sqlx，WAL）** | 零运维、单文件、事务可靠；适合本地工作台和后续元数据检索 |
| 桌面壳 | **Tauri 2** | 体积远小于 Electron，使用系统 WebView；Rust 壳直接嵌入同一套 Axum 核心，避免维护两套 API 客户端 |
| 前端 | **React 19 + TypeScript 7 + Vite 8** | 当前主流、生态成熟；Vite 8 构建快，类型检查严格 |
| 样式 | **Tailwind CSS 4 + shadcn/ui 风格组件** | 语义令牌（`apps/web/src/styles/tokens.css`）+ Radix 无头原语 + CVA + cmdk；原子组件集中在 `components/ui`；低饱和冷灰、1px 细线、6–12px 圆角，默认跟随系统主题 |
| 状态与数据 | **TanStack Query 5 + Zustand 5** | 服务端状态缓存 / 轮询 / 失效；本地偏好持久化（主题、路径、排序、下载设置） |
| 交互 | **Radix UI + CVA + cmdk + Lucide + Sonner + Motion** | 可访问的对话框 / 抽屉 / 下拉 / 标签页 / 命令面板；克制的 150–220ms 动效并尊重 `prefers-reduced-motion`；统一的线性图标与轻量 Toast |
| 字体 | **Inter Variable + 等宽字体** | 西文界面使用 Inter Variable，中文回退到 PingFang SC / Microsoft YaHei UI / Noto Sans SC；路径、大小、速度、时长使用等宽数字 |

> 关于「Rust + assembly」：本项目使用 Rust 作为核心语言，没有手写汇编，也没有引入 AssemblyScript。性能关键路径采用 Tokio、Axum、sqlx/SQLite 与流式 IO 等成熟实现，在性能、安全与跨平台可维护性之间更稳妥。如果你确实需要某个 WASM / 汇编模块，可以在现有 workspace 中作为独立 crate 接入。

## 架构

```text
┌─────────────────────┐      ┌─────────────────────┐
│  Web 浏览器          │      │  Windows / macOS     │
│  React 19 单页应用   │      │  Tauri 2 WebView     │
└──────────┬──────────┘      └──────────┬──────────┘
           │ HTTP / SSE                  │ invoke get_runtime → 回环地址 + 随机令牌
           ▼                             ▼
┌──────────────────────────────────────────────────────┐
│  meridian-server · Axum（Web 直接运行；桌面端内嵌）    │
│  REST · SSE · Range 流媒体 · 令牌中间件 · CORS · SPA   │
└──────────────────────────┬───────────────────────────┘
                           ▼
┌──────────────────────────────────────────────────────┐
│  meridian-core · Rust 领域核心                        │
│  文件边界 · 标签/排序 · 查重 · 解析/下载状态机         │
│  SQLite（videos / parse_items / download_history…）   │
└──────────────┬───────────────────────┬───────────────┘
               ▼                       ▼
          yt-dlp 进程             ffmpeg / ffprobe
```

更详细的数据表、状态机、查重算法、安全边界与前端信息架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，接口清单见 [docs/API.md](docs/API.md)。

## 目录结构

```text
.
├─ crates/
│  ├─ meridian-core/          # 领域核心、SQLite、队列 worker、媒体工具封装
│  │  ├─ src/bin/meridian-fake-ytdlp.rs  # 可测试的 yt-dlp 替身（测试与确定性演示）
│  │  └─ tests/service_flow.rs
│  └─ meridian-server/        # Axum 服务、静态前端嵌入、HTTP 集成测试
├─ apps/
│  ├─ web/                    # React 19 前端（Vite 8、Tailwind CSS 4；components/ui、platform/shell、modules/media-vault）
│  └─ desktop/src-tauri/      # Tauri 2 桌面壳
├─ scripts/                   # 演示启动/播种、工具下载
├─ docs/                      # 架构、API、截图、测试/性能/审阅报告
├─ resources/bin/             # yt-dlp 发布件（由 setup-tools 下载，不入库）
└─ Meridian Space/            # 随项目提供的小型演示共享空间
```

## 快速开始

环境：Rust stable（1.85+，本机 1.98）、Node.js 24+、pnpm 12+；`ffmpeg` / `ffprobe`（Windows 可用 `winget install Gyan.FFmpeg`，macOS 可用 `brew install ffmpeg`）。

```powershell
# 1. 依赖
pnpm install
pnpm setup:tools                 # 下载 yt-dlp 发布件到 resources/bin/

# 2. 构建前端 + 服务端（二选一）
pnpm build                       # 等价于 pnpm build:web && pnpm build:server（release）
cargo build -p meridian-server   # 快速调试构建，配合 pnpm demo

# 3. 一键演示（重建 demo-data，启动 http://127.0.0.1:9001，自动播种演示内容）
pnpm demo
```

演示内容：6 条媒体档案、3 条可下载解析结果、1 条失败解析、3 条历史下载（含一条「下载文件不完整」的失败记录，复刻原会话的真实场景），以及带标签、作者关联的示例文件。截图均来自这份演示数据。

### 作为 Web 服务使用

```powershell
# 本机使用（默认只监听 127.0.0.1，较安全）
.\target\release\meridian-server.exe `
  --root "D:\你的共享目录" --data-dir "D:\meridian-data"

# 局域网共享：显式开放网卡并设置访问令牌（强烈建议）
.\target\release\meridian-server.exe `
  --root "D:\你的共享目录" --data-dir "D:\meridian-data" `
  --host 0.0.0.0 --port 9001 --token "换成一串足够长的随机令牌"
```

启动后终端会打印本机地址、局域网地址与工具就绪状态。默认端口为 **9001**；手机、平板或另一台电脑打开 `http://<本机局域网 IP>:9001`；如果设置了令牌，会先看到解锁页。**访问路径按来源区分**：来自本机回环地址（`127.0.0.1` / `::1`）的请求可浏览本机全部路径（点击文件页面包屑的「位置」浏览磁盘 / 根目录 / 个人目录）；来自其他网络地址的请求只能访问主共享目录（`--root`）以及通过设置页或环境变量 `MERIDIAN_SHARED_PATHS` 配置的远程可访问路径。演示或测试时 `--port 0` 可让系统分配空闲端口。

其他参数：`--parse-concurrency 1..3`、`--yt-dlp/--ffmpeg/--ffprobe <路径>`、`--cors-origin <origin>`、`--legacy-db <旧数据库>`；也支持环境变量 `MERIDIAN_ROOT`、`MERIDIAN_DATA_DIR`、`MERIDIAN_TOKEN`、`MERIDIAN_HOST`、`MERIDIAN_PORT`、`MERIDIAN_YTDLP`、`MERIDIAN_SHARED_PATHS`（按平台路径分隔符追加远程可访问路径）、`MERIDIAN_LEGACY_DB`/`LANF_DB` 等。未提供 `--data-dir` 时默认使用当前用户的应用数据目录（Windows `%LOCALAPPDATA%\Meridian\data`，Unix `$XDG_DATA_HOME/meridian/data` 或 `~/.local/share/meridian/data`）。**数据目录必须位于共享根目录之外**：启动时会 canonicalize 两者并拒绝包含关系，避免 SQLite/WAL 出现在文件浏览器中；远程可访问路径同样不能包含数据目录。绑定 `0.0.0.0` 或非回环地址时若没有令牌，服务会直接拒绝启动。

Web/CLI 模式不支持在界面内切换主共享目录：设置页只读展示当前共享目录与数据目录，需要更换主共享目录时请通过 `--root <目录>`（或环境变量 `MERIDIAN_ROOT`）重新启动服务；但**本机访问设置页时**（loopback）可添加 / 移除「远程可访问路径」，修改立即生效并持久化到 SQLite。数据库、标签与档案保存在数据目录中，不受主共享目录切换影响。

### 前端热更新开发

```powershell
# 终端 A：后端（9001，数据目录自选）
$env:MERIDIAN_ROOT = "Meridian Space"; $env:MERIDIAN_DATA_DIR = "demo-data"
cargo run -p meridian-server -- --port 9001

# 终端 B：Vite 开发服务器（1420，/api 代理到 9001）
pnpm dev:web
```

### 桌面端（Windows / macOS）

```powershell
pnpm dev:desktop                # Tauri 开发模式（Vite 1420 + 嵌入核心）
pnpm build:desktop              # 平台安装包：Windows NSIS / macOS .app + .dmg
```

- Windows 上已实际执行 `pnpm build:desktop`：生成 `target\release\meridian-desktop.exe` 与 `target\release\bundle\nsis\Meridian_0.1.0_x64-setup.exe`（26.55 MiB，NSIS x64 安装包；Tauri CLI 自动下载并校验 NSIS 工具哈希）。安装包未在系统上实际执行安装；直接从 `target\release\meridian-desktop.exe` 启动的进程/窗口/内嵌服务验证见下。
- 桌面端共享目录启动优先级：`MERIDIAN_ROOT` 环境变量 > 已保存配置 `<data_dir>/desktop-config.json` 中的 `rootDir` > 旧版数据自动探测的共享根（若旧 `file_links`/下载记录指向的目录位于某个磁盘根且文件存在，例如 `E:\`）> 默认 `文档/Meridian Space`；数据库与配置位于系统应用数据目录（可用 `MERIDIAN_DATA_DIR` 覆盖）。显式设置无效的 `MERIDIAN_ROOT` 会启动失败；已保存目录不存在、不可读或包含数据目录时回退默认目录并在 stderr 记录 warning。自动探测到的旧共享根会写回 `desktop-config.json`，之后可在设置中更改。
- **旧版 `lan-files` 数据自动迁移**：启动时若尚未迁移，会只读打开旧数据库（优先 `MERIDIAN_LEGACY_DB`/`LANF_DB`/`--legacy-db`，其次 `文档/deepseek-harness/default-workspace/lan-files/data/lan-files.sqlite`、`文档/lan-files/data/lan-files.sqlite`、`桌面/lan-files/data/lan-files.sqlite`、`~/lan-files/data/lan-files.sqlite`）并把 `videos`、`parse_items`、`download_history`、`file_links`、`tags`、`file_tags`、`video_tags` 导入新库（解析记录 `done`→`ready`、旧 `info_json` 转为新 `ParsedInfo`、历史字段与来源 ID 映射、Video ID 若冲突按 `extractor+source_id` 查找/重映射）；整个过程只读旧库、保留旧数据库文件与原数据，重复启动不会重复导入（`schema_meta.legacy_lanf_import_v1` 标记），清除新库历史后也不会被旧库“复活”。演示脚本 `pnpm demo` 默认设置 `MERIDIAN_DISABLE_LEGACY_IMPORT=1` 不迁移。
- 应用内「设置与系统 → 共享空间」提供「更改共享目录…」：调用 Rust 原生文件夹选择器（`rfd 0.15`，Windows/Linux 在工作线程打开，macOS 通过主线程调度），校验所选目录（必须是可读目录、数据目录不得位于新共享目录内）后，在旧服务保持可用的情况下用同一数据目录与令牌启动新的 `AppService` 与 `127.0.0.1:0` 内嵌服务；成功后原子写入 `desktop-config.json`、替换运行时并关闭旧服务，前端自动刷新以重新读取新端口与令牌。任一步失败都会清理新对象、保留旧服务并提示错误；取消选择不报错。切换共享目录只改变文件浏览/下载根目录，SQLite、标签与档案数据保留在数据目录中；切换时旧服务上仍在进行的解析/下载会被中断，随后可在历史中重试。
- 桌面端下载设置里的「选择…」同样打开原生文件夹选择器，可选择**本机任意目录**：所选目录位于当前共享根内时自动换算为相对保存路径；位于共享根外时自动切换为该共享根并把保存目录设为根目录（保留数据并刷新界面）。因此不再只能看到默认 `Meridian Space/Downloads`；Web 模式仍使用共享根内的目录选择器。
- **局域网共享与动态授权设备**：设置页「共享空间」在桌面端提供「开启网络共享 / 关闭网络共享」按钮；开启后内嵌服务额外监听 `0.0.0.0:9001`。共享采用「**一个设备一个令牌**」：`<data-dir>/share-devices.json` 保存每台授权设备的独立 64 位令牌、名称、创建时间与最近使用时间；旧版单个 `desktop-share-token` 首次启动会迁移成一个可管理的「旧版共享设备（已迁移）」，已扫码记住的手机无需重新配对。设置页「共享与访问 → 授权设备」提供设备管理：添加设备、重命名、刷新令牌（旧令牌立即失效）、吊销（立即失去访问权限）、每个设备独立的配对二维码（编码 `http://<局域网 IP>:9001/?token=<设备令牌>&remember=1`，多网卡/Tailscale 地址可切换）以及复制配对链接/设备令牌。LAN 服务端通过共享设备存储动态校验请求令牌（无需重启服务即生效；新设备与吊销立即生效），本机 WebView 回环仍使用每次启动随机令牌。关闭共享立即释放端口、恢复仅本机回环访问；切换共享目录时保持开启并自动重绑同一端口。首次开启若被 Windows 防火墙拦截，请允许专用网络访问。Web/CLI 模式仍通过 `--host 0.0.0.0 --port 9001 --token ...` 控制（统一令牌）。
- **媒体工具检测与下载**：设置页「媒体工具」始终可点击「检测本机工具」重新扫描环境变量、PATH、资源目录、WinGet 目录与 `<data-dir>/tools/bin` 并刷新版本；缺失时「下载缺失工具」或对应行下载按钮会自动下载并安装到 `<data-dir>/tools/bin`（yt-dlp 从 GitHub Releases 下载；Windows 的 ffmpeg/ffprobe 从 BtbN FFmpeg-Builds 压缩包解压安装），安装后立即启用（后台解析/下载 worker 无需重启即可使用新工具）并刷新界面与 `/api/system`。可通过环境变量 `MERIDIAN_YTDLP_DOWNLOAD_URL` / `MERIDIAN_FFMPEG_DOWNLOAD_URL` 覆盖下载地址；非 Windows 平台的一键 ffmpeg 安装暂不支持，请用系统包管理器安装。
- 启动性能与子进程窗口：`yt-dlp`/`ffmpeg`/`ffprobe` 版本探测在后台执行，不阻塞窗口与 HTTP 服务就绪；所有由桌面 GUI 启动的媒体工具和探测进程在 Windows 上使用 `CREATE_NO_WINDOW`（不弹出 cmd 黑窗）。旧数据迁移只在首次启动执行一次。
- 桌面壳启动时在 `127.0.0.1` 的随机端口启动与 Web 相同的 Rust 服务，并默认生成 256-bit 随机访问令牌（只有显式设置 `MERIDIAN_TOKEN` 时才会使用指定值）；前端通过 `invoke("get_runtime")` 读取地址与令牌，初始化失败会显示启动错误而不会静默退回浏览器模式。
- `tauri.windows.conf.json` / `tauri.macos.conf.json` 分别把平台的 yt-dlp 发布件打进安装包。macOS 打包脚本会自动在缺少 `resources/bin/yt-dlp` 时执行 `pnpm setup:tools` 下载 `yt-dlp_macos` 并赋予可执行权限。
- **macOS 适配**：Tauri 平台配置自动合并 `tauri.macos.conf.json`（输出 `.app` + `.dmg`）；原生目录选择在主线程打开（`rfd`）；工具探测额外包含 `/opt/homebrew/bin`、`/usr/local/bin`、`/opt/local/bin`（Finder 启动的 GUI 不继承登录 shell PATH），应用包内 `Contents/Resources/bin/yt-dlp` 通过可执行文件祖先目录被发现；`yt-dlp` 缺失时仍可从设置页下载 `yt-dlp_macos`；`ffmpeg`/`ffprobe` 可通过 `brew install ffmpeg` 安装，Windows 之外的 ffmpeg 一键下载保持禁用并提示包管理器。macOS 构建需在 macOS 主机上执行（未在 Windows 主机交叉编译）。
- 本仓库在 Windows 上完成了编译、桌面自动化与实机验证（`target/release/meridian-desktop.exe` 能启动窗口并初始化内嵌回环服务与数据目录）。

### Release 打包（Windows）

```powershell
pnpm package:release
# 或直接运行（可双击 scripts\package-release.cmd）：
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package-release.ps1
```

脚本会**先结束正在运行的 `meridian-desktop` / `meridian-server` 等 Meridian 进程**（`taskkill /T /F` 连同子进程树，避免 release 可执行文件被占用），再依次执行 `pnpm install --frozen-lockfile`、前端构建（含 `tsc --noEmit`）、`cargo build --release -p meridian-server`、桌面端 `tauri build`（NSIS 安装包），最后汇集产物到 `dist\Meridian-<version>-windows-<arch>\` 并生成 `SHA256SUMS.txt` 与同名 `.zip`：

- `meridian-desktop.exe`（桌面端 release）
- `Meridian_<version>_x64-setup.exe`（Windows NSIS 安装包）
- `meridian-server.exe`（Web / 局域网服务端）
- `resources\bin\yt-dlp.exe`（仓库中存在时附带）
- `使用说明.txt`、`README.md`、`SHA256SUMS.txt`

常用参数：`-SkipInstall`（跳过依赖安装）、`-SkipServer`（只打桌面端）、`-SkipDesktop`（只打服务端）、`-RunTests`（构建前跑 workspace 与桌面端测试）。例如 `powershell -ExecutionPolicy Bypass -File scripts\package-release.ps1 -SkipInstall`。

### Release 打包（macOS）

在 macOS 主机（Apple Silicon 或 Intel，已安装 Xcode Command Line Tools、Rust、Node/pnpm）上运行：

```bash
pnpm setup:tools                 # 首次：下载 resources/bin/yt-dlp（yt-dlp_macos）
pnpm package:release:mac         # 等价于 bash scripts/package-release-macos.sh
# 可选参数：--skip-install --skip-server --skip-desktop --run-tests
```

脚本会构建前端、`meridian-server` 与桌面端 Tauri `.app` / `.dmg`，汇集到 `dist/Meridian-<version>-macos-<arch>/`（`Meridian.app`、`.dmg`、`meridian-server`、`resources/bin/yt-dlp`、`使用说明.txt`、`README.md`、`SHA256SUMS.txt`）并生成同名 `.zip`。未配置签名时首次打开可能被 Gatekeeper 拦截，可按 `使用说明.txt` 执行 `xattr -dr com.apple.quarantine /Applications/Meridian.app`；正式分发可通过 Tauri 的 Apple 签名/公证环境变量配置。macOS 版同样支持本机全路径浏览、远程可访问路径配置与局域网一设备一令牌。

## 配置与存储

| 项目 | 位置 / 行为 |
| --- | --- |
| SQLite | `<data-dir>/meridian.sqlite`（WAL 模式，旁边有 `-wal` / `-shm`） |
| 访问作用域 | 请求按来源自动分级：本机 loopback 请求为 `local`，可访问本机全部路径（绝对路径直接解析，`@locations` 列出主共享目录、额外共享路径、本机磁盘 / 根目录与个人目录）；其他网络地址为 `remote`，只能访问主共享根目录（旧相对路径）和 `@root/<id>/...` 形式的远程可访问路径，拒绝本机绝对路径。相对路径仍严格规范化并拒绝 `..`、盘符、冒号、NUL 与符号链接逃逸；远程路径经 canonical 边界校验 |
| 远程可访问路径 | 额外允许其他网络环境访问的本机目录列表，保存在 SQLite `settings.remote_roots`（JSON `[{id,name,path}]`）；仅本机请求可通过 `PATCH /api/settings` 修改（远程请求 403），修改后 LAN/共享服务立即生效；桌面端设置「共享空间」支持原生文件夹选择器添加与移除，Web 本地模式可输入绝对路径；`MERIDIAN_SHARED_PATHS` 环境变量可在启动时追加；路径不能包含或位于 Meridian 数据目录内 |
| 下载目录 | 共享根目录内的相对路径（正斜杠存储），**允许共享根目录本身（空字符串）且不限制层级深度（不再限制 8 层）**；不存在时按组件逐级创建并检查边界；仍拒绝绝对路径、`..`、盘符 / 冒号、控制字符与 Windows 保留名等，校验规则前后端一致 |
| 浏览器偏好 | `meridian.preferences.v1`（主题，默认 `system`；文件路径、排序、视图、侧栏折叠、下载设置）；同时写入 `lanf.browser.path` 与 cookie `lanf_sort` 兼容原会话习惯；下载设置另写 `lanf.dl.settings.v1` |
| 解锁记忆 | `meridian.access_token`（勾选记住此设备时写 localStorage，`meridian.remember_device=1`）或 `meridian.access_token_session`（不记住时仅 sessionStorage）；扫码 `?token=&remember=1` 会写入 local/session 存储并在加载后从地址栏移除 |
| 桌面端配置 | `<data-dir>/desktop-config.json`（字段 `{ "rootDir": "..." }`；临时文件 + `rename` 原子写入）；`<data-dir>/share-devices.json`（授权设备列表，一设备一令牌；旧 `<data-dir>/desktop-share-token` 首次启动迁移为设备后移除）；`<data-dir>/tools/bin/`（设置页「下载缺失工具」安装的 yt-dlp / ffmpeg / ffprobe，探测优先于系统 PATH）；`<data-dir>/thumb-cache/` 保存本地视频抽帧与远程封面缓存；启动按 `MERIDIAN_ROOT` > 已保存 `rootDir` > 默认 `文档/Meridian Space` 选择共享目录；已保存目录不存在/不可读/包含数据目录时回退默认并记录 warning，不删除配置；首次使用默认目录且为空时写入欢迎说明并创建 `Downloads/` |
| 旧版数据迁移 | 首次启动只读扫描并导入旧 `lan-files.sqlite`（`videos` / `parse_items` / `download_history` / `file_links` / `tags` / `file_tags` / `video_tags`）；旧文件相对路径按旧共享根解析，桌面端无保存配置时可自动探测并采用旧磁盘根（如 `E:\`）；迁移完成后写入 `schema_meta.legacy_lanf_import_v1`，不删除旧数据库 |
| 服务默认设置 | `max_concurrent_downloads` / `default_download_dir` 存在 SQLite `settings` 表，由 `PATCH /api/settings` 更新并立即唤醒调度器；`default_download_dir` 允许 `""`（共享根）与任意深度相对路径；下载页与设置页共用表单，由单一全局同步 Hook 防抖写入 |
| 访问令牌 | 除 `/api/health` 与静态前端外，设置 `--token` 后其余 JSON API 与所有写请求需要 `Authorization: Bearer` 或 `X-Meridian-Token`；`?token=` 仅允许只读媒体/事件 `GET /api/files/raw`、`GET /api/events`（供 `<video>/<img>/<iframe>/EventSource`）。桌面端默认启用随机令牌；显式 `MERIDIAN_TOKEN` 可覆盖 |
| 错误响应 | 领域错误与 HTTP 提取器错误（缺少/非法查询参数、畸形 JSON）统一为 `{code,message,details}` JSON；500 只返回通用 `internal_error` 文案，数据库/IO 细节仅写服务端日志 |

## 使用导览

一级导航为「媒体工作台」（文件 / 下载 / 资料库）与「平台」（设置与系统），移动端底栏提供 4 项入口；`Ctrl/⌘ K` 可在任意页面打开命令面板（跳转页面、递归搜索文件并预览、前往下载、切换主题、复制局域网地址）。

1. **文件（默认 `/`）**：本机访问时可访问整台机器的全部路径：点击面包屑中的「位置」进入 `@locations` 页，可看到主共享目录、额外共享路径、本机磁盘（Windows）或根目录 / 个人目录（macOS / Linux），点击即可浏览；也可在地址栏路径参数中直接使用绝对路径。其他网络设备打开时只看到主共享目录与管理员配置的远程可访问路径。点击文件夹进入，点击可预览文件在弹层中查看（图片 / 视频 / 音频 / PDF / 文本，视频可拖动、文本限 1.3MB 前缀），其他文件点击即下载。预览使用 `?preview=` 写入历史，关闭或浏览器返回都会回到目录；`←/→` 可在同目录可预览项间切换。列表视图表头可点击「名称 / 大小 / 修改时间」切换升 / 降序（或使用排序下拉）；工具条支持搜索、标签与作者筛选；搜索结果显示路径并可点击进入对应目录，标签 / 作者胶囊点击会进入所在目录并应用筛选。文件行提供标签、下载、复制链接与更多菜单（复制路径）；网格视图展示图片缩略图与视频首帧。文件页描述会标明「本机可访问全部路径」或「仅可访问管理员配置的共享路径」。切换页面再回到文件会回到上次目录，旧 `/files?...` 链接会重定向到 `/?...`。
2. **下载（`/downloads`）**：在输入框粘贴一条或多条链接（空格 / 换行分隔，Enter 加入队列，Shift+Enter 换行），或直接点 **「粘贴并解析」** 读取剪贴板里的视频分享文案（自动识别其中 `http(s)` 链接并立即提交解析队列），解析按 FIFO 串行进行；解析结果卡片显示封面、元数据、格式选择、保存文件名预览、事件驱动查重状态与下载按钮；点击「下载此视频」→ 若有重复，弹窗列出已有文件 / 队列同源任务与理由，确认后才入队。右上「下载设置」Popover 与设置页共用同一份表单（保存目录、同时下载数、分片线程）；桌面端「选择…」直接打开系统文件夹选择器，可选本机任意目录（共享根外的目录会自动切换为新的共享目录并作为保存目录），Web 模式使用共享根目录树（支持根目录本身、任意深度已有目录与手动输入尚不存在的新目录，按后端一致规则校验）；下载队列实时显示进度、速度、ETA、阶段、排队位置与保存目录，可取消。
3. **历史队列**：Tab 切换当前 / 历史；历史解析显示关联下载状态；历史下载支持打开文件 / 所在目录 / 重试（失败 / 取消）与单条移除，支持分页（每页 30 条）与清空；清空或移除历史不影响磁盘文件和资料库档案。
4. **资料库（`/library`）**：默认先显示「媒体分类」首页（全部 / 视频 / 图片 / 音频 / 其他及数量），点击进入对应分类档案列表，可返回分类首页或直接切换分类；列表支持搜索、按作者 / 来源筛选与分页；点击卡片打开详情抽屉（桌面右侧、移动端底部 Sheet），可查看媒体分类、完整简介、来源链接、格式数量与元数据、关联本地文件（存在状态 / 大小，一键打开文件或所在目录），并执行重新解析、下载（跳转下载页预填链接）与复制原链接。
5. **设置与系统（`/settings`，旧 `/tools` 重定向到 `#tools`）**：桌面侧栏左下角常驻入口；左侧分组子菜单（通用：外观 / 下载默认值；共享与访问：共享空间 / 授权设备；媒体与工具：媒体工具），右侧每次只显示当前分区。外观（默认跟随系统，可切换跟随系统 / 浅色 / 深色）；下载默认值（复用共享表单）；共享空间（共享根目录、更改共享目录原生选择器、**远程可访问路径列表与添加 / 移除 / 桌面原生选择器**（远程访问时只读）、数据目录、服务地址、局域网地址与桌面端「开启/关闭网络共享」按钮、访问授权状态与跳转授权设备按钮）；授权设备（一设备一令牌：添加、重命名、刷新令牌、吊销、独立二维码/配对链接/令牌、二维码地址切换）；媒体工具（yt-dlp / ffmpeg / ffprobe 状态、版本、路径、复制路径、手动检测与一键下载缺失工具）。顶栏主题菜单也可切换外观。

更细的重复判定规则与完整性校验阈值见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 测试与质量

```powershell
cargo test -p meridian-core                # 39 单元 + 15 业务流（访问作用域/绝对路径与远程共享根解析、旧 lan-files 导入/根探测、fMP4 检测与重封装、本地抽帧/远程封面代理解析、资料库分类、授权设备存储/迁移、工具 zip 解压、并发标签上限/设置、取消孙进程树、已有成品保留、重启恢复等）
cargo test -p meridian-desktop             # 12 桌面端测试（配置/根探测/切换回滚/原生目录相对路径/网络共享开关）
cargo test -p meridian-server --test http_api  # HTTP：令牌/查询令牌限制、CORS、Range、穿越、统一 JSON 错误、查重 409、历史、SSE
cargo test -p meridian-server --lib        # Range / Content-Disposition 单测
pnpm typecheck:web                         # TypeScript 严格类型检查
pnpm build:web                             # 生产构建
```

> 运行 HTTP 集成测试前如尚未构建过 fake 工具，请先执行 `cargo build -p meridian-core --bin meridian-fake-ytdlp`（`cargo test --workspace --exclude meridian-desktop` 会自动构建）。

Phase 2 复核时已重新执行并通过：`pnpm install`、`pnpm typecheck:web`（0 错误）、`pnpm build:web`（路由懒加载分包生效：FilesPage / DownloadsPage / LibraryPage / SettingsPage 各自独立 chunk）、`cargo test --workspace --exclude meridian-desktop`（全部通过）、`cargo check -p meridian-desktop`。实机走查覆盖桌面 1440×960 与移动 390×844 的浅色 / 深色、文件搜索路径 / 表头排序 / 预览返回与左右切换 / 复制链接、下载多链接解析 / 格式选择 / 事件驱动查重（无 3.5s 轮询）/ 队列取消 / 历史分页 / 目录选择（根目录、深层目录、手动新目录）、资料库详情与本地文件、设置四段 / 主题切换、401 解锁与 Tauri 占位分支，截图见上。

Phase 3 实现并自测：桌面端原生目录选择（`rfd 0.15.4`）、`desktop-config.json` 原子持久化与启动优先级、运行时切换与失败回滚（`DesktopState` 可在运行时替换内嵌服务/核心服务）；`meridian-desktop` 现有 12 项配置/校验/切换回滚/保存目录相对化/网络共享开关测试（含真实内嵌服务切换与 `/api/health` 检查、旧端口关闭、配置写入失败回滚、取消/同目录/数据目录落入新根拒绝、LAN 共享开关与根切换重绑、一设备一令牌鉴权/轮换/吊销）；`cargo test --workspace --exclude meridian-desktop`（66 项：39 单元 + 15 业务流 + 4 服务端单测 + 8 HTTP）、`cargo clippy --workspace --all-targets --exclude meridian-desktop -- -D warnings`、`cargo check -p meridian-desktop`、`cargo test -p meridian-desktop`（12 项）、`pnpm typecheck:web`、`pnpm build:web`、`pnpm build:desktop`（生成 `target/release/meridian-desktop.exe` 与 `Meridian_0.1.0_x64-setup.exe`，约 27 MiB）均通过。Windows 实机通过 WebView2 CDP 校验了 release 桌面端按 `desktop-config.json` 启动（`/api/system` 的 `shareRoot` 为保存目录）、设置页按钮启用且无占位文案、原生文件夹选择器成功打开并在取消后返回 `cancelled`、界面不报错且保持当前页；成功切换 UI 刷新与 macOS 主线程分支由代码/集成测试覆盖，未在实机系统弹窗中自动选择目录。

后续修复轮次（旧数据迁移 / 任意目录 / 启动 / 图标）已实机验收：桌面端使用临时数据目录首次启动 0.6–0.8 秒内写出 `desktop-config.json` 并自动采用旧共享根 `E:\`，只读导入真实旧库 17 条档案、6 条解析历史、6 条下载历史与 15 条文件关联；WebView2 CDP 确认文件页显示 `E:\`（不显示 `\\?\` 前缀，也不列出 `$RECYCLE.BIN` / `.git` / `node_modules` 等系统/仓库隐藏项）、资料库显示“共 17 条档案”、下载设置 Popover 显示桌面端“可选择本机任意目录”提示；新黑白图标已生成到 `apps/desktop/src-tauri/icons` 并替换网页 `favicon.svg` 与启动屏标识；子进程控制台窗口已隐藏，工具版本改为后台探测，不再阻塞启动。

设置与授权 / 资料库分类 / 工具下载轮次已实机验收：WebView2 CDP 确认「设置与系统」位于侧栏底部且不随主导航滚动、设置页分组子菜单（通用 / 共享与访问 / 媒体与工具）每次仅显示一个分区；旧版 `desktop-share-token` 自动迁移为可管理设备（旧令牌继续可用），界面可添加设备、重命名、刷新令牌与确认吊销，LAN 端无令牌 401、设备令牌 200、刷新/吊销后旧令牌立即 401，且每个设备可生成独立二维码；资料库首页先显示全部 / 视频 / 图片 / 音频 / 其他分类卡片，旧库回填后分类计数与筛选正确（视频分类列表不含图片档案）；媒体工具页可手动检测，在清空 PATH 且隐藏内置工具/WinGet 的隔离环境中通过本地下载源点击「下载缺失工具」，yt-dlp / ffmpeg / ffprobe 均下载到 `<data-dir>/tools/bin` 并立即就绪，无需重启服务。

文件系统作用域扩充与 macOS 打包轮次已验收：本机 loopback 文件页可通过「位置」进入 `@locations` 列出主共享空间、本机磁盘（实测 C:/D:/E:）与个人目录，并可进入 `C:/` 等主共享根之外的绝对路径；设置「共享空间」可通过目录输入添加远程可访问路径并持久化到 SQLite；启用局域网共享并使用设备令牌从实际局域网 IP 访问时，`/api/system` 返回 `localAccess=false`，`@locations` 仅返回主共享目录与 `@root/<id>`，本机绝对路径返回 403，配置路径可正常列目录/读取，且远程 PATCH 共享路径返回 403；`@locations` 本地响应、绝对路径读写与远程作用域均纳入 Rust 集成测试。macOS 侧已补充 Homebrew/MacPorts 工具探测路径、适配说明与 `scripts/package-release-macos.sh`（Git Bash `bash -n` 语法检查通过）；macOS 二进制/DMG 仍需在 macOS 主机上执行该脚本生成。

已完成的验证包括：真实 yt-dlp 2026.12.12 解析并下载本地 HTTP MP4；真实 ffmpeg/ffprobe 9.1 在端到端流程中识别截断文件（实际可读约 2.5 秒 / 解析 6.5 秒）并归档为失败，把输入换成完整素材后带重复确认重试成功生成 ` (2).mp4`（见 [docs/evidence/e2e/LEAD-E2E.md](docs/evidence/e2e/LEAD-E2E.md)）；修复后的 Rust 测试 `cargo test --workspace --exclude meridian-desktop -- --test-threads=1` **34 项全过**（core 17 单元 + 11 业务流、server 2 单测 + 4 HTTP 集成；0 失败、0 编译警告）；`pnpm typecheck:web`、`pnpm build:web`、`pnpm build:desktop` 通过，NSIS 安装包已产出；`pnpm demo`（等价 `node scripts/demo.mjs`）实测启动 release 服务并播种 6 档案/3 待下载/3 历史下载/8 标签；最终 Playwright 走查确认文本预览请求返回 `206 Partial Content`（受限 Range）、重复弹窗更新为不覆盖文案、历史 Tab 3+3 行、移动端 390×844 搜索标签点击生效；Chromium 1440×960 与 390×844 的其余界面流（总览、解析、空状态、深色模式、目录选择等）在开发阶段已截图记录。

独立子代理完成了三份报告（保留它们测试/审阅时点的原始结论，并在末尾追加由 lead 编写、经再次测试的修复与复核状态）：

- [docs/QA-REPORT.md](docs/QA-REPORT.md)
- [docs/PERFORMANCE-REPORT.md](docs/PERFORMANCE-REPORT.md)
- [docs/REVIEW-REPORT.md](docs/REVIEW-REPORT.md)

测试子代理运行环境在首次构建时因 8787 调试进程占用 `target/debug/meridian-server.exe` 而改用隔离 `CARGO_TARGET_DIR=.scratch/qa-target`；原始日志与脚本已复制到 [docs/evidence/](docs/evidence/)（含 `qa/logs`、`qa/scripts`、`perf`、`review`、`e2e`），因此不依赖被忽略的 `.scratch/` 即可查看。

## 已知边界

- 默认只支持单个视频链接；播放列表会被明确拒绝。
- 需要登录 Cookie 的站点（如部分 B 站高清内容）暂未做 Cookie 导入。
- 下载任务进度保存在进程内；服务重启后未完成任务会归档为「服务重启，下载被中断」，可手动重试；解析队列的等待任务会继续，解析中的任务会标记失败并等待重试。
- 标签按相对路径定位；手工移动 / 重命名文件后，旧标签不会自动跟随；作者关联可通过 `file_links` 或文件名里的 `[来源ID]` 找回。
- 重复检测在下载前基于来源 ID 与元数据，不假装是内容哈希；低置信提示需人工确认。
- 访问令牌没有速率限制/锁定；`yt-dlp` 解析意味着服务端会代持令牌者访问任意 http(s) 地址（可能触及回环/内网），只应在受信本机或局域网使用，不要把令牌给不可信用户。
- 桌面端原生目录选择器依赖 `rfd 0.15`（不经过 Tauri dialog 插件，因此无需额外 capability）：Windows/Linux 在阻塞线程池打开，macOS 通过 `run_on_main_thread` 在主线程打开（当前 Windows 主机未交叉编译/实机验证 macOS 分支）。从 WebView 发起的切换无法替代用户点击系统弹窗；若目录缺少可读权限、数据目录位于新共享目录内等情况会明确报错并保留旧服务。切换共享目录会关闭旧内嵌服务，旧服务上正在进行的解析/下载会被中断并可在历史中重试；Web/CLI 仍通过 `--root` 或 `MERIDIAN_ROOT` 指定共享目录。
- 旧版 `lan-files` 数据迁移只导入 `videos` / `parse_items` / `download_history` / `file_links` / `tags` / `file_tags` / `video_tags`：旧解析 `info_json` 会转换为当前 `ParsedInfo`（格式列表保留展示信息，重试下载仍使用原 `format_id`/`best`），旧下载历史缺失的 `file_size` 保持为空；旧 `file_links` 的相对路径按当前共享根解析，若旧文件所在磁盘根自动探测失败，可在设置中手动切换共享目录到旧根目录后恢复“打开文件/所在目录”。迁移只执行一次并写入 `schema_meta` 标记，不删除旧数据库，也不会在清空新库历史后复活旧记录。
- 桌面端「选择…」保存目录使用原生文件夹选择器；共享根之外的目录会触发一次共享根切换（同样会中断旧服务上运行中的任务）。Web 模式无法访问服务器文件系统，只能使用共享根内目录/手动相对路径或通过启动参数 `--root` 更换。
- 下载页「分片并发线程」偏好仅保存在浏览器本地，服务端设置只有保存目录与同时下载数；下载启动时仍会携带所选线程数。
- 查重失效依赖 SSE 事件与队列状态变化；若代理缓冲 SSE，则依赖解析 / 下载队列轮询兜底以及提交时服务端强制 409 重新校验。
- 根外**目录连接（junction）**的拒绝已动态验证；本机当前账户无权创建文件符号链接，文件 symlink 分支仅有源码级 `canonicalize + starts_with(root)` 保证，留待具备权限的 CI 环境补测。
- 性能报告中的历史问题（全库富化、`probe_cache` 无上限、静态资源未压缩、单 JS chunk 过大）已分别在 Phase 1（按路径集合富化、有界 LRU、gzip/brotli）与 Phase 2（路由懒加载分包、移除旧手写样式）处理；历史基线与建议仍见性能报告。
- 桌面端只验证到 Windows 上编译 / 启动以及安装包生成；Phase 2 重新执行了 `cargo check -p meridian-desktop`，未在本机执行 NSIS 安装流程或自动化操作桌面 WebView，macOS 未编译；组件边界见下文。
- 漏洞 / 安全边界、Tauri 打包注意事项、并发/归档实现与平台差异见架构文档。

## License

Apache-2.0。yt-dlp、ffmpeg、ffprobe 为独立开源项目，遵循各自许可证；演示图片来自 [Lorem Picsum](https://picsum.photos/)，仅用于界面展示。
