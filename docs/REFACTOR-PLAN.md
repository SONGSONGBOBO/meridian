# Meridian 重构与 UI 升级方案（v2，对照 lan-files 老项目）

> 状态：Phase 1、Phase 2、Phase 3 均已完成并经 lead 复核通过（Rust 全量 49 项 + 桌面端 10 项测试、workspace clippy `-D warnings`、typecheck、build:web、build:desktop 安装包生成全部通过；实机走查与 28 张 v2 截图完成；桌面端原生目录选择/持久化/运行时切换与回滚已实现并验证）。执行模型：与主 agent 保持一致（当前 `auto/deepseek-v4.1-flash`，reasoning_effort=max；除非用户特殊说明，不切换其他模型）。
> 老项目基线：`C:\Users\songbo\Documents\deepseek-harness\default-workspace\lan-files\server.js`（3836 行）与同目录 `README.md`。

## 0. 目标

1. **架构可扩展**：后端从单体 `AppService` / 扁平 `http.rs` 拆为「平台底座 + 工具模块」；前端从 6 个营销式页面 + 120KB 手写 CSS 改为「平台壳 + 媒体工作台模块」+ 可复用组件体系。
2. **视觉升级**：精密工具感（Linear / Vercel Geist / Raycast 气质），低饱和冷灰 + 克制的钢青强调色；去掉电光蓝、蓝紫渐变、光球、玻璃泡泡大圆角。默认跟随系统主题，可切换浅色 / 深色 / 跟随系统。
3. **功能不回退**：补齐对照老项目发现的退化项，并修复既有审阅/性能报告中的高价值问题。
4. **使用逻辑顺滑**：默认进入文件工作区；下载设置单一来源；预览可返回、可左右切换；搜索结果带路径；资料库可操作；目录选择恢复任意目录能力。

## 1. 老项目对照：退化与缺口（必须修复）

| # | 老项目 lan-files 行为 | 当前 Meridian 问题 | 修复要求 |
|---|---|---|---|
| R-01 | 保存目录可输入任意相对路径，**包含共享根目录本身**（`dir=''`），不存在的目录下载时自动创建；目录树选择器可选中根目录 | `validateDownloadDir` 拒绝空/根目录（"保存目录不能是共享根目录本身"）；`normalize_download_dir` 拒绝空路径；`DirectoryPicker` 在根目录时禁用「选择此文件夹」；最多 8 层 | 前后端允许共享根目录作为保存目录（空字符串表示根）；去掉 8 层限制（保留路径总长度、单段长度、`..`/绝对路径/盘符/冒号/Windows 保留名校验）；`DirectoryPicker` 在根目录可选择，并允许直接输入任意相对路径（含尚不存在的新目录）；提供「选择共享根目录」入口 |
| R-02 | `--root` / 启动脚本可选择任意共享目录；桌面/本地工具围绕用户选择的目录工作 | 桌面端共享目录固定为 `文档/Meridian Space`（仅环境变量可覆盖），界面内无法更改；Web 默认 root 为 `.`（仓库目录） | 桌面端在设置中提供「更改共享目录」：原生文件夹选择器 → 持久化配置 → 重建/重启内嵌服务并刷新界面；Web/CLI 保留并文档化 `--root`（可加启动脚本示例）。本地 Web 也允许通过设置页只读展示当前共享目录 |
| R-03 | 预览类文件在**当前页**打开，浏览器返回键回到目录 | `PreviewModal` 通过 URL `?preview=` 但用 `replace` 写入历史，浏览器返回键会直接离开文件页；无同目录上一项/下一项 | 打开预览时 push 历史（`replace:false`），关闭按钮/遮罩走返回（或 replace 回目录）；`←/→` 在同目录可预览文件间切换；Esc 关闭；支持直接链接打开；预览显示相对路径与上一项/下一项计数 |
| R-04 | 搜索结果展示相对目录路径（`parent`） | 搜索结果行只显示文件名 + 类型/标签，丢失目录上下文 | 搜索模式下在文件名下方显示 `相对目录路径`；点击目录可跳转；保留标签/作者胶囊点击筛选 |
| R-05 | 目录选择器只显示目录且可进入任意层；手动输入新目录 | 选择器调用文件列表接口并过滤目录，无输入框；根目录禁用；校验层数 | 选择器内增加路径输入框 + 面包屑 + 上一级 + 根目录快捷入口；输入合法即允许确认（目录不存在时提示将在下载时自动创建）；只列目录，避免加载无关文件 |
| R-06 | 文件表格/筛选使用逻辑直接 | 表头不能点击排序（仅下拉框）；网格模式视频无封面；缺少复制链接/局域网地址 | 表头名称/大小/修改时间可点击排序并显示方向指示；保留下拉排序；网格视频显示首帧/占位；文件操作与设置中提供复制文件链接、复制局域网地址 |
| R-07 | 下载页内即可看到保存目录/并发/线程设置 | 下载页与设置页维护两套重复表单，各自 debounce `PATCH /api/settings`，可能互相覆盖 | 抽成一个 `DownloadDefaultsForm`（共享组件）+ 单一同步 Hook；下载页保留紧凑设置 Popover/抽屉；设置页复用同一组件，不再各自写服务端 |
| R-08 | 资料库只有 JSON API，老项目无页面 | 当前资料库卡片不可交互，不能看完整简介/原链接/重新解析/定位本地文件 | 资料库卡片可点击打开详情抽屉：完整简介、格式列表、来源链接、重新解析/下载、打开本地文件/所在目录；后端 `/api/library` 返回关联本地文件（fileRel/fileName/exists/size） |
| R-09 | 历史接口 `?limit=1..500`，前端展示最近 200 条 | 固定 `limit=200` 无分页；历史多了无法回看 | 历史接口支持 `offset`（或 cursor）分页，前端「加载更多」；保留清空/移除语义（不删文件/档案） |
| R-10 | 解析结果卡片查重只在实际变化时更新 | 每张 ready 卡片每 3.5s 独立轮询 `/api/downloads/check`，卡片多时形成请求风暴 | 改为 SSE 事件驱动失效 + 初次/格式/目录变化时查询；全局合并 debounce；去掉卡片级 3.5s `refetchInterval` |
| R-11 | 队列 FIFO 按提交顺序（同毫秒也稳定） | `download_jobs` 无 `queue_seq`，同毫秒按 UUID 随机 tie-break（L-03） | 迁移增加 `queue_seq`（兼容旧库），入队原子分配单调序号；排序按 `queue_seq` |
| R-12 | 老项目长期运行仍可用 | `probe_cache` 无上限（L-16）；每次列目录/搜索 `load_enrichment` 全表加载 `file_tags/file_links/videos`（5000 文件 p50 ~349ms） | `probe_cache` 改有界 LRU（如 512 项）；`load_enrichment` 按当前路径集合/批次查询，避免全表加载；补索引与基准/回归测试 |
| R-13 | 老项目界面轻量、专注文件/下载 | 6 个一级页面含营销 Hero、技术架构图、伪工作区切换、重复头像、写死「Rust Core 在线」；120KB 手写 CSS；单 JS chunk 720KB | 见 §2/§3：砍掉 Dashboard/Tools 一级页；默认 `/` 进文件；Shell 精简；Tailwind v4 令牌 + 组件体系；路由懒加载；服务端启用 gzip/brotli |
| R-14 | 可访问性基本语义 | 表格 role 缺 cell、目录选择 role 覆盖、命令面板缺 `aria-activedescendant`（L-15） | 修复表格语义（row/cell/columnheader）、列表语义、Radix 组件 ARIA、命令面板 combobox/activedescendant；键盘可达 |
| R-15 | 仓库卫生 | 残留 `crates/meridian-core/video.mp4`、`crates/meridian-server/video.mp4`；`.scratch` 未忽略 | 删除误提交视频；`.gitignore` 覆盖 `target/`、`demo-data/`、`.scratch/`、临时产物；README/docs 同步 |

## 2. 信息架构与使用逻辑

### 2.1 一级导航（侧栏 220px，可折叠为 56px 图标轨，状态持久化）

- **媒体工作台**（由 `ToolModule` 注册表渲染，首个模块 `media-vault`）：
  1. **文件** `/`（默认入口，旧 `/files` 重定向）— 浏览、搜索、排序、筛选、标签、预览、复制链接、下载
  2. **下载** `/downloads` — 链接解析输入 + 当前队列/历史队列 Tab；设置收进顶部紧凑 Popover/抽屉
  3. **资料库** `/library` — 媒体档案检索 + 详情抽屉 + 操作
- **平台**：
  - **设置与系统** `/settings` — 分段：外观（默认跟随系统）、下载默认值、共享空间与访问（当前共享目录、桌面端更改目录、局域网地址一键复制、令牌状态）、媒体工具（yt-dlp/ffmpeg/ffprobe 实时状态）
- 删除 Dashboard 与 Tools 一级页；`/` → 文件；`/tools` → 设置「媒体工具」锚点；移动端底栏 4 项：文件 / 下载 / 资料库 / 设置。
- 顶栏 48px：面包屑/当前模块、`Ctrl/⌘ K` 命令面板、后台任务迷你进度、主题菜单、侧栏折叠。
- 侧栏底部仅保留真实状态：SSE 连接状态 + 运行中任务数（来自 system/overview/SSE），不写死「Rust Core 在线」；删除伪工作区切换器与重复头像/营销文案。
- 命令面板（`cmdk`）：导航跳转、递归搜索文件并预览、快捷动作（去下载、切换主题、复制局域网地址）。

### 2.2 页面细节

- **文件**：
  - 工具栏：返回、面包屑、视图切换（列表/网格）、搜索、标签/作者筛选、排序；表头可点击排序。
  - 行：文件名 + 类型/标签/作者胶囊（可点击筛选）+ 大小/时间（等宽 tabular-nums）+ 操作（标签、下载、复制链接/路径）。
  - 搜索模式：显示相对目录路径；保留筛选胶囊点击。
  - 预览：push 历史、`←/→` 切换同目录可预览文件、Esc 关闭、关闭回目录；图片/视频/音频/PDF/文本（文本仍限前缀 1.3MB 请求）；缺失文件显示明确错误态；复制链接/下载/标签。
  - 网格：图片缩略图，视频显示 `<video preload="metadata" muted>` 首帧或类型占位。
- **下载**：
  - 输入区支持多行/空格分隔、Enter 提交、Shift+Enter 换行、提交后清空；错误提示清晰。
  - 解析卡片：状态、封面、元数据、格式选择（保留选择）、保存文件名预览、查重状态（事件驱动）、下载按钮。
  - 下载队列卡片：进度、速度、ETA、阶段、取消/重试、打开文件/所在目录。
  - 历史：分页加载；解析历史显示关联下载状态；下载历史支持打开/重试/移除/清空（不动文件/档案）。
  - 下载设置（保存目录/并发/线程）：紧凑 Popover/抽屉 + 共享表单组件；目录选择器支持根目录/手动路径/新目录。
- **资料库**：搜索 + 作者/来源筛选 + 分页；卡片显示封面、标题、作者、时长、来源、关联本地文件状态；点击打开详情抽屉（完整简介、格式、原网页链接、重新解析、下载、打开本地文件/目录）。
- **设置**：外观三选一（system/light/dark，默认 system）；下载默认值共享组件；共享空间（路径、复制局域网地址、令牌状态、桌面端更改目录）；媒体工具状态与路径；关于/版本。去掉开发文档式架构图与技术栈徽章。

## 3. 视觉与组件体系

### 3.1 设计令牌（Tailwind CSS v4 `@theme`，OKLCH/CSS 变量）

- **浅色**：背景 `#f6f7f9`，面板 `#ffffff`，次面板 `#f1f3f5`，边框 `#e3e6ea`（1px 细线），主文字 `#15181d`，次文字 `#5f6773`，弱文字 `#8a919c`。
- **深色**：背景 `#0b0c0f`，面板 `#111317`，次面板 `#16191e`，边框 `#23262d`，主文字 `#e7e9ed`，次文字 `#959ba6`，弱文字 `#6c727d`。
- **强调色（低饱和冷钢青/钛蓝）**：浅色 `#2f6ea8`（hover `#275d8f`），深色 `#7aa7d2`；主按钮可用近黑/近白高对比单色，强调色用于焦点、选中、链接、进度。
- **语义色（哑光）**：成功 `#3f8a63`，警告 `#a9782c`，危险 `#b5534d`，信息用钢青；全部配 1px 细边框 + 6px 状态点，禁止大块饱和底色。
- **圆角**：控件 6–8px，卡片 10px，弹层 12px；去掉 26–32px 泡泡圆角。
- **阴影/层次**：1px 边框 + 极轻阴影（如 `0 1px 2px rgba(0,0,0,.04)`），弹层中等阴影；去掉大范围发光/玻璃模糊/彩色渐变/ambient orbs。
- **字体**：Inter Variable 为主，中文回退 PingFang SC / Microsoft YaHei UI / Noto Sans SC；路径、大小、速度、时长、ID 用等宽字体 + `tabular-nums`。
- **动效**：150–220ms ease-out，仅用于展开/弹层/状态变化；尊重 `prefers-reduced-motion`。

### 3.2 组件框架

- 采用 **shadcn/ui 风格**：Tailwind v4 + Radix UI 无头原语 + CVA（`class-variance-authority`）+ `cmdk`。
- 依赖按需增加：`class-variance-authority`、`cmdk`、`@radix-ui/react-tabs`、`@radix-ui/react-popover`、`@radix-ui/react-switch`、`@radix-ui/react-separator`、`@radix-ui/react-slot`、`@radix-ui/react-scroll-area`（已有 dialog/dropdown-menu/select/tooltip）。
- 原子组件目录 `apps/web/src/components/ui/`：`button`、`icon-button`、`input`、`textarea`、`label`、`card`、`badge`/`status-pill`、`select`、`dialog`/`sheet`、`tabs`、`tooltip`、`dropdown-menu`、`popover`、`command`、`separator`、`scroll-area`、`skeleton`、`progress`、`switch`。
- 删除 120KB 手写 `index.css` 中所有旧视觉规则；仅保留 `@import "tailwindcss"`、令牌、极少量 base/scrollbar 规则。样式全部走 Tailwind 工具类 + 组件 variants + 语义令牌。
- 主题默认 `system`（现有 store 已默认 system，保持）；`html[data-theme]` + `color-scheme` 同步；顶栏与设置均可切换。

## 4. 目标代码结构

### 4.1 后端（保持现有 HTTP API 兼容，增量新增）

```text
crates/meridian-core/src/
  lib.rs
  config.rs / error.rs / models.rs
  platform/
    db.rs            迁移（新增 queue_seq 等增量迁移）
    settings.rs      服务默认设置
    tools.rs         工具探测/进程/ffmpeg/ffprobe
    events.rs        ServerEvent / 发布
    runtime.rs       共享 AppInner（pool/root/config/tools/probe_cache/notify/cancel）
  modules/
    files/
      mod.rs
      paths.rs       normalize_rel / validate_directory_component / safe resolve
      listing.rs     目录/搜索/排序/富化（按需查询）
      tags.rs        标签规范化与关联
      service.rs     文件模块服务方法
    media/
      mod.rs
      parse.rs       解析元数据/格式选择/文件名
      downloads.rs   入队/查重/开始/重试/取消/历史
      duplicates.rs  查重规则与确认令牌
      workers.rs     解析/下载 worker、调度、归档、恢复
      library.rs     资料库查询（含关联本地文件）
      service.rs     媒体模块服务方法
  service.rs         AppService 薄门面（组合 platform + modules，保留现有公开方法签名）
crates/meridian-server/src/
  lib.rs
  routes/
    mod.rs system.rs files.rs parse.rs downloads.rs history.rs library.rs
  middleware.rs      鉴权/CORS/错误映射
  assets.rs          静态资源内嵌 + 压缩
  http.rs            路由装配 + 现有单元测试
  main.rs / error.rs
```

- 保持 `meridian_core` 公开类型与方法兼容（桌面端、测试不破）；内部按模块迁移。
- 启用 `tower-http` compression（gzip/br）用于静态资源与 JSON（注意 SSE 不压缩或 flush 正常）。
- 新增/调整 API：
  - 下载目录：允许空字符串（根目录）；移除 8 层限制；其余安全校验不变。
  - `GET /api/history/parse|downloads` 支持 `offset`，返回 `total` 与 `items`（保留 `limit` 1–500）。
  - `GET /api/library` 每项补充 `localFiles`（fileRel/fileName/exists/size 等）或等价字段。
  - 资料库重新解析：复用解析入队 API（前端传入 `webpageUrl`）或新增便捷端点；避免重复实现。
  - 可选：`GET /api/system/dirs?path=` 专用目录浏览（只列目录），供选择器使用；若复用 `/api/files` 亦可但只返回目录。
- 数据库迁移：`download_jobs` 增加 `queue_seq INTEGER`（及索引）；旧库迁移时按 `created_at, id` 回填；入队用事务内 `COALESCE(MAX(queue_seq),0)+1` 或平台序号。
- 性能：`load_enrichment` 仅查询当前条目相关 `file_tags`/`file_links`/`videos`（IN 查询或按 key 批量）；`probe_cache` 有界 LRU；补充回归测试。

### 4.2 前端

```text
apps/web/src/
  main.tsx
  app/
    router.tsx        React.lazy 路由 + 重定向
    providers.tsx
  platform/
    registry.ts       ToolModule 注册表（id/name/icon/routes/nav/settings）
    shell/            AppShell、Sidebar、Topbar、MobileNav
    runtime.ts / theme.ts
  components/ui/      原子组件（§3.2）
  modules/media-vault/
    api.ts / types.ts / hooks.ts
    files/            FilesPage、FileTable、FileGrid、PreviewDialog、TagDialog、SearchResults、DirectoryPicker
    downloads/        DownloadsPage、Composer、ParseCard、JobCard、HistoryPanel、DownloadSettingsPopover、DuplicateDialog
    library/          LibraryPage、LibraryCard、LibraryDetailSheet
  pages/settings/     SettingsPage + sections（Appearance/DownloadDefaults/Workspace/Tools）
  styles/tokens.css   Tailwind v4 主题令牌 + 极少 base
  lib/                保留必要工具（files.ts/store.ts/utils.ts/queryClient.ts）
```

- `App.tsx` 精简为错误/401 解锁 + 路由；`/` 默认文件；删除 `Dashboard.tsx`、`Tools.tsx`、`nav.ts`（由 registry 替代）。
- 路由懒加载 + Suspense；构建后检查 chunk 拆分与 gzip 大小。
- 单一下载偏好同步 Hook（全局挂一次），消除双表单竞争；下载目录允许根目录。
- 查重改事件驱动（SSE `parse`/`downloads` 失效 + 格式/目录变化触发），去掉 3.5s 每卡轮询。
- 保留 401 解锁、令牌、Tauri runtime、SSE、轮询兜底、路径/排序记忆、旧 `lanf.*` 本地存储兼容。

## 5. 分阶段执行与验收

### Phase 1（DeepSeek-V4-Pro 执行，lead 复核）：后端架构 + 数据/目录能力 + 性能

交付：
1. core/server 模块化拆分（§4.1），公开 API 兼容，测试全过。
2. 保存目录允许根目录、去掉 8 层限制；相关前后端校验与测试更新（旧测试断言 9 层 400/空目录 400 需按新规则修改）。
3. 历史 offset 分页；library 返回本地文件信息；`queue_seq` 迁移与 FIFO；`probe_cache` 有界；`load_enrichment` 按需查询；gzip/brotli。
4. 清理 `crates/**/video.mp4`；`.gitignore` 补全；更新 `docs/ARCHITECTURE.md`/`docs/API.md` 中受影响内容。
5. 新增/更新测试：目录根路径、深层目录、历史分页、queue_seq、library 本地文件、富化性能单元/集成测试；`cargo test --workspace --exclude meridian-desktop`、`cargo clippy --workspace --all-targets --exclude meridian-desktop` 干净。

验收命令：
```powershell
cargo test --workspace --exclude meridian-desktop
cargo clippy --workspace --all-targets --exclude meridian-desktop -- -D warnings
pnpm typecheck:web
```

### Phase 2（DeepSeek-V4-Pro 执行，lead 复核）：前端设计系统 + 平台壳 + 媒体工作台重构

交付：
1. 依赖与 `components/ui` 原子组件、Tailwind v4 令牌；移除旧 120KB 样式与营销壳。
2. 新信息架构：文件（默认）/下载/资料库/设置；删 Dashboard/Tools；侧栏可折叠；顶栏；移动底栏；命令面板（cmdk）。
3. 文件页：表头排序、搜索路径上下文、预览历史返回 + 左右切换 + 错误态、复制链接、网格视频封面。
4. 下载页：共享下载默认值组件 + 单一同步；目录选择器支持根目录/手动输入/新目录；查重事件驱动；历史分页；解析/下载卡片视觉重构。
5. 资料库：可交互详情抽屉 + 操作；设置页四段重构；主题默认跟随系统可切换。
6. 全部旧功能与交互保持可用；`pnpm typecheck:web`、`pnpm build:web` 通过；Playwright/浏览器实机走查截图（桌面 + 移动、深浅主题）与基础交互验收。

### Phase 3（DeepSeek-V4-Pro 执行，lead 复核）：桌面端任意共享目录 + 收尾验收

交付：
1. 桌面端设置「更改共享目录」：原生目录选择（`rfd` 或 `tauri-plugin-dialog`）→ 持久化 → 重启内嵌服务/刷新；首次启动未配置时可用默认 `文档/Meridian Space`。
2. Web/CLI 文档化 `--root`；README 更新。
3. 全量验收：`cargo test`、`cargo clippy -D warnings`、`pnpm typecheck:web`、`pnpm build`、`pnpm build:desktop`（若环境允许）；真实启动 `pnpm demo` 或 release 服务，走查文件/下载/资料库/设置/目录选择/预览返回/历史分页；修复复核问题。

## 6. 约束

- 安全边界不回退：路径穿越、绝对路径、符号链接逃逸、Windows 保留名、令牌鉴权、CSP、数据目录不得位于共享根内。
- 不删除已有数据/文件；数据库迁移必须增量、幂等、可回退兼容。
- 所有改动使用 UTF-8；UI 文案中文；代码/注释保持项目现有风格。
- 不引入不需要的重依赖；不提交构建产物、临时数据库、截图草稿。
- 每阶段完成后先自测并汇报改动文件、测试结果、遗留问题，由 lead 复核后再进入下一阶段。
