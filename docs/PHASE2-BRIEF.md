# Phase 2 执行说明（前端设计系统 + 平台壳 + 媒体工作台重构）

> 给 DeepSeek-V4-Pro 的 Phase 2 任务输入。总方案见 [REFACTOR-PLAN.md](REFACTOR-PLAN.md)。
> 前置：Phase 1 已完成并经 lead 复核（后端 API 已包含根目录保存、深层目录、history offset、library localFiles、queue_seq、gzip 等）。

## 1. 目标与边界

把当前 6 页营销式 UI + 120KB 手写 CSS 重构为 **平台壳 + 媒体工作台模块**，采用 **shadcn/ui 风格**（Tailwind CSS v4 + Radix + CVA + cmdk），视觉为低饱和、精密工具感，默认跟随系统主题可切换。

本阶段**不改**后端业务逻辑（如发现 Phase 1 缺口，记录并汇报，不擅自大改 Rust）；不要修改 `docs/evidence/**` 与历史报告；不要修改 `Meridian Space/` 演示文件。

## 2. 依赖与基础设施

- 在 `apps/web/package.json` 增加（按需）：
  - `class-variance-authority`
  - `cmdk`
  - `@radix-ui/react-tabs`、`@radix-ui/react-popover`、`@radix-ui/react-switch`、`@radix-ui/react-separator`、`@radix-ui/react-slot`、`@radix-ui/react-scroll-area`
  - 已存在：`@radix-ui/react-dialog`、`@radix-ui/react-dropdown-menu`、`@radix-ui/react-select`、`@radix-ui/react-tooltip`、`sonner`、`lucide-react`、`motion`。
  - 执行 `pnpm install`，不要无故升级既有依赖大版本。
- 新建 `apps/web/src/styles/tokens.css`（或等价）：
  - Tailwind v4 `@import "tailwindcss";` + `@theme` / CSS 变量。
  - 语义令牌：`--background`、`--foreground`、`--card`、`--card-foreground`、`--muted`、`--muted-foreground`、`--border`、`--border-strong`、`--accent`、`--accent-foreground`、`--success`、`--warning`、`--danger`、`--ring`、`--radius-*`、`--shadow-*`。
  - 浅色/深色两套（`[data-theme='dark']` 或 `.dark`，与现有 `useThemeSync` 的 `html[data-theme]` 保持一致）。
  - 删除 `index.css` 中旧视觉样式（ambient orbs、hero grad、玻璃泡泡卡片、26–32px 圆角、饱和色块、旧组件类）；仅保留极少量 base（body、滚动条、selection、focus-visible、reduced-motion）。最终 `index.css` 应显著缩小（建议 < 300 行；其余全部 Tailwind 类 + 组件 variants）。
- 组件目录 `apps/web/src/components/ui/`：
  - `button.tsx`（CVA：primary/secondary/ghost/soft/destructive/outline，sm/md/lg/icon）、`icon-button.tsx`、`input.tsx`、`textarea.tsx`、`label.tsx`、`card.tsx`、`badge.tsx`、`status-pill.tsx`、`select.tsx`（封装 Radix Select，保留 `ariaLabel`/`options` 等易用 API 或迁移调用点）、`dialog.tsx`（含 sheet 变体，移动端底部抽屉）、`tabs.tsx`、`tooltip.tsx`、`dropdown-menu.tsx`、`popover.tsx`、`command.tsx`（cmdk）、`separator.tsx`、`scroll-area.tsx`、`skeleton.tsx`、`progress.tsx`、`switch.tsx`、`empty-state.tsx`/`spinner.tsx`。
  - 保留 `cn()`（clsx + tailwind-merge）。
- 主题：`useThemeSync` 默认 `system`，更新 theme-color 为新的背景色；顶栏 ThemeMenu 与设置页均可切换 浅色/深色/跟随系统；图标与文案统一。

## 3. 信息架构与路由

- `src/platform/registry.ts`：
  - `ToolModule` 接口：`id`、`name`、`description`、`icon`、`navItems`、`routes`（可选）、`settingsSections`（可选）；注册首个模块 `media-vault`（媒体工作台）。
  - 导航项：`文件`（`/`，默认）、`下载`（`/downloads`）、`资料库`（`/library`）；平台项：`设置与系统`（`/settings`）。
  - 删除 `Dashboard`、`Tools` 一级页；`/files` 重定向到 `/`（保留旧链接兼容：`/files?...` → `/?...`）；`/tools` 重定向 `/settings#tools`；未知路由回 `/`。
- `src/app/router.tsx`：`React.lazy` 懒加载 Files/Downloads/Library/Settings；`Suspense` 显示紧凑骨架/加载态。
- Shell（`src/platform/shell/`）：
  - 左侧栏 220px（可折叠 56px 图标轨，折叠状态持久化）；移动端隐藏侧栏，底部 4 项导航（文件/下载/资料库/设置）。
  - 侧栏品牌精简（Logo + Meridian），移除伪工作区切换器、重复头像、写死「Rust Core 在线」卡片；底部仅显示真实 SSE/连接状态点 + 运行中任务数（来自 system/overview/SSE），可点击去下载页。
  - 顶栏 48px：当前模块面包屑、`Ctrl/⌘ K` 命令面板触发器、后台任务迷你进度（有活动任务时显示数量/进度）、主题菜单、侧栏折叠按钮。
  - 移除页脚营销文案（或极简版本信息）。
  - 保留 `useServerEvents`、401 解锁流程、Tauri runtime 初始化；`App.tsx` 精简。
- 命令面板（cmdk）：导航跳转、递归搜索文件并预览、快捷动作（去下载、切换主题、复制局域网地址）。键盘 ↑↓ Enter Esc，ARIA `role=combobox`/`listbox`/`aria-activedescendant` 完整。

## 4. 页面重构

### 4.1 文件（`/`，默认）
- 布局：紧凑 PageHeader（可省略大标题，保留路径面包屑工具栏）+ 工具条 + 列表/网格。
- 工具条：返回、面包屑、视图切换（列表/网格）、搜索、标签筛选、作者筛选、排序；表头「名称/大小/修改时间」可点击排序（升/降指示，保持文件夹优先）；保留排序下拉作为补充或移除（二选一，但需可发现）。
- 行：文件图标 + 文件名 + 标签/作者胶囊（点击筛选）+ 大小/修改时间（等宽 tabular-nums）+ 操作（标签、下载、复制链接/路径）。文件夹行不显示标签/下载。
- 搜索模式：在文件名下显示 `相对目录路径`（如 `Downloads/电影`），可点击进入目录；保留标签/作者点击筛选（退出搜索并应用筛选）。
- 预览（`PreviewDialog`）：
  - URL `?preview=` 真相源；打开时 **push 历史**（`replace:false`），关闭按钮/遮罩/ Esc 走 `history.back()`（若直接链接进入无历史则 replace 回目录）；浏览器返回键回到目录。
  - 同目录可预览文件 `←/→` 切换（更新 URL，保留历史或 replace 可选，但要可返回目录）；显示 `第 i / n 项` 与相对路径；图片/视频/音频/PDF/文本；文本仍只取前缀 Range（1.3MB）；缺失/加载失败有明确错误态与重试；提供下载/标签/复制链接。
- 网格：图片缩略图；视频用 `<video preload="metadata" muted>` 首帧或明确占位（失败降级图标）；文件名/大小/时间。
- 文件操作：下载、标签编辑（迁移 TagEditor 到新组件体系）、复制文件链接（`api.files.rawUrl` 或含 token 的地址；注意安全，复制给当前设备/局域网可用地址）与复制相对路径。
- 路径/排序/视图记忆保持兼容 `lanf.browser.path`、`lanf_sort`、`meridian.preferences.v1`；切换页面回到上次目录。

### 4.2 下载（`/downloads`）
- 输入区：多行 textarea，Enter 提交、Shift+Enter 换行、支持空格/换行分隔多条、提交后清空、提交中禁用；提示清晰。
- 当前/历史 Tab（Radix Tabs，带计数徽标）；当前含解析结果 + 下载队列；历史含历史解析 + 历史下载。
- 解析卡片：状态/封面/标题/作者/时长/观看数/日期/简介摘要/格式选择（保留选择，不因轮询重置）/保存文件名预览/查重状态/下载按钮；移除、取消、重试操作。
  - **查重事件驱动**：删除 `refetchInterval: 3500` 每卡轮询；用 `useQuery` 初次 + 目录/格式/解析状态变化 + SSE `parse`/`download`/`files` 事件失效触发；全局可加 debounce；保证下载按钮提交时服务端仍强制查重。
- 下载队列卡片：状态、进度条、速度、ETA、阶段、取消、排队位置、保存目录；保留终态展示逻辑。
- 历史：调用 Phase 1 `offset` 分页接口（`api.history.parse({limit, offset})`），每段「加载更多」或分页；历史解析显示关联下载状态；历史下载支持打开文件/所在目录/重试（失败/取消）/移除/清空；清空/移除不删文件/标签/档案。
- 下载设置：抽 `DownloadDefaultsForm`（保存目录、同时下载数、分片线程），下载页用紧凑 Popover/抽屉（或可折叠侧栏）呈现；目录选择器（见 4.4）；单一同步 Hook（全局只挂一次，debounce `PATCH /api/settings`），移除 Downloads 与 Settings 两处重复同步 effect。
- 重复确认对话框（DuplicateDialog）迁移到新 Dialog，保留全部信息与确认令牌语义；提交失败 409 刷新报告；关闭时 busy 保护。

### 4.3 资料库（`/library`）
- 搜索 + 作者/来源筛选 + 分页（保持 24/页或调整）；卡片显示封面、标题、作者、时长、来源、观看数、解析次数、最近解析时间、关联本地文件徽标。
- 点击卡片打开详情抽屉（Sheet）：完整标题/作者/来源/时长/日期/观看数、完整简介、来源链接（新窗口/复制）、格式数量与元数据摘要、关联本地文件列表（`localFiles`：文件名/相对路径/存在状态/大小；点击打开文件或所在目录）、操作：重新解析（调用解析入队 API 加入当前队列）、下载（跳转下载页并预填/或直接解析后入队）、复制原链接。
- 空态/错误态/骨架保持；重新解析后提示成功并跳转或 toast。

### 4.4 目录选择器（DirectoryPicker）
- 迁移到新 Dialog；内部包含：路径输入框（支持手动输入任意相对路径，含尚不存在的新目录）、面包屑、上一级、根目录快捷按钮、只列目录（优先使用 Phase 1 的 `/api/system/dirs`，若未提供则复用 files list 过滤）、加载/错误/空态。
- 允许选择共享根目录本身（空路径）；校验与后端一致（不再限制 8 层，保留非法路径/Windows 保留名提示）；目录不存在时提示「将在下载时自动创建」并允许确认；显示当前选择 `/<path>` 或 `(共享根目录)`。
- 在根目录不再禁用确认按钮。

### 4.5 设置（`/settings`）
- 分区/侧边锚点或 Tabs：外观（system/light/dark，默认 system）、下载默认值（复用 `DownloadDefaultsForm`）、共享空间与访问（共享根目录路径展示、复制局域网地址、令牌状态、服务地址；桌面端为 Phase 3「更改共享目录」预留入口/占位）、媒体工具（yt-dlp/ffmpeg/ffprobe 状态、路径、版本）。
- 移除开发文档式架构图、技术栈徽章、营销文案；信息紧凑、可复制。

## 5. 视觉验收要点

- 低饱和冷灰背景/面板 + 1px 细线 + 6–12px 圆角；无电光蓝/蓝紫渐变/光球/玻璃泡泡/彩色大卡片。
- 强调色钢青/钛蓝仅用于焦点、选中、链接、进度；状态色哑光 + 小圆点。
- 大小/速度/时长/路径/ID 使用等宽数字；层级清晰；移动端不溢出、弹层为底部 Sheet（预览全屏）。
- 深浅主题对比度达标；`prefers-reduced-motion` 生效；键盘可达（Tab/Enter/Esc/←→、命令面板、Select/Dialog 焦点管理）。
- 修复 L-15 a11y：表格 row/cell/columnheader 语义、目录选择 listbox/listitem 语义、命令面板 `aria-activedescendant`。

## 6. 测试与验收

- `pnpm install`（如新增依赖）；`pnpm typecheck:web` 0 错误；`pnpm build:web` 成功；检查 dist JS 分包（lazy chunks）与大小。
- `cargo test --workspace --exclude meridian-desktop` 保持通过（不改后端逻辑）。
- 启动服务实机走查（可用 `pnpm demo` 或 release 服务 + Playwright/浏览器）：
  - 桌面 1440×960 与移动 390×844；浅色与深色；
  - 文件浏览/搜索路径/表头排序/标签筛选/预览返回与左右切换/复制链接；
  - 下载多链接解析/格式选择/查重（事件驱动，无 3.5s 轮询）/队列取消/历史分页/目录选择（根目录 + 手动新目录）；
  - 资料库详情抽屉/打开本地文件/重新解析；
  - 设置四段/主题切换/桌面端占位；
  - 401 解锁与 Tauri 构建兼容（若环境允许 `pnpm build:desktop`）。
- 生成新的验收截图到 `docs/screenshots/`（覆盖旧图或新增 `v2-*.png`；不要留临时截图）。
- 汇报：改动文件清单、依赖变化、设计令牌摘要、构建与测试输出、走查截图路径、未完成项/风险。

## 7. 保持兼容

- 保留旧 URL `/files?...`、`lanf.browser.path`、`lanf_sort`、`lanf.dl.settings.v1`、`meridian.preferences.v1` 兼容。
- 保留 401 解锁、token 注入（raw URL / SSE query token）、Tauri `get_runtime`、CSP（不引入 unsafe-eval；避免内联脚本）。
- 不引入重型 UI 库（如整套 AntD/MUI）；坚持 shadcn 风格 + Radix 原语 + Tailwind v4。
