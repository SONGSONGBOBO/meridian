# Phase 3 执行说明（桌面端任意共享目录 + 收尾验收）

> 给 DeepSeek-V4-Pro 的 Phase 3 任务输入。总方案见 [REFACTOR-PLAN.md](REFACTOR-PLAN.md)，前端细节见 [PHASE2-BRIEF.md](PHASE2-BRIEF.md)。
> 前置：Phase 1 后端模块化与 Phase 2 前端重构已完成并经 lead 复核。

## 1. 目标

解决老项目对照中的 R-02：**桌面端不能选择任意共享目录**（当前固定为 `文档/Meridian Space`，仅 `MERIDIAN_ROOT` 环境变量可覆盖）。要求在桌面端设置页提供「更改共享目录」，选择任意本机文件夹后生效并持久化，无需重启应用；Web/CLI 继续使用 `--root` 并在文档说明。

## 2. 桌面端实现

涉及文件：
- `apps/desktop/src-tauri/src/main.rs`
- `apps/desktop/src-tauri/Cargo.toml`
- `apps/desktop/src-tauri/tauri.conf.json`（仅必要处：窗口 backgroundColor 等）
- `apps/web/src/platform/...` 设置页「共享空间」卡片（Phase 2 已预留入口）
- `apps/web/src/lib/runtime.ts`（如需类型补充）

### 2.1 目录选择器

- 使用 Rust 原生文件夹对话框：优先 `rfd = "0.15"`（`FileDialog::new().set_title("选择共享目录").pick_folder()`），无需 Tauri 插件 capability；若 `rfd` 依赖/编译在 Windows 有问题，可改用 `tauri-plugin-dialog` 并配置 capability（`dialog:allow-open` / 对应权限），但必须在汇报中说明。不要用前端 `<input type=file>`（拿不到真实路径）。
- 自定义 Tauri command：`choose_shared_root(app: AppHandle, state: State<DesktopState>) -> Result<RuntimeInfo, String>`。
  - 打开文件夹选择器（阻塞调用放到 `tauri::async_runtime::spawn_blocking` 或 `std::thread` 避免卡 UI；注意 `rfd` 主线程要求，Windows 可在任意线程使用，macOS 需主线程——按平台处理或使用 Tauri dialog 插件）。
  - 用户取消返回 `Ok` 当前 runtime 或特定错误码；前端据此不报错。
  - 校验：目标必须是目录（不存在可创建？共享目录应已存在，选择器只能选已存在文件夹）；`canonicalize`；`data_dir` 不得位于新 root 内（复用/调用与 `AppService::new` 相同校验）；若新 root 与当前相同直接返回。

### 2.2 持久化与启动读取

- 配置文件：`<data_dir>/desktop-config.json`（或 app config dir 下的 `desktop.json`，二选一并在汇报说明），字段 `{ "rootDir": "D:\\..." }`；写入原子（临时文件 + rename）并 `create_dir_all`。
- 启动优先级：`MERIDIAN_ROOT` 环境变量 > 已保存配置 > 默认 `文档/Meridian Space`（首次运行仍写入欢迎说明与 Downloads 的现有逻辑，仅在默认根且为空时执行）。
- 如果已保存目录不存在/不可读：回退默认并记录 warning，不要启动失败（除非显式 `MERIDIAN_ROOT` 无效）。

### 2.3 运行时切换（不重启应用）

- 将 `DesktopState` 改为可在运行时替换：
  - `runtime: RwLock<RuntimeInfo>`（或 `Mutex`）
  - `server: Mutex<Option<ServerHandle>>`
  - `service: Mutex<Option<AppService>>`
  - `data_dir: PathBuf`、`token: String`、`current_root: Mutex<PathBuf>`
- 切换流程（保持旧服务可用直到新服务成功）：
  1. 读取/选择新 root，`canonicalize`；
  2. 用同一 `data_dir`、`parse_concurrency`、工具路径配置等构建新 `AppService`（`AppService::new(config).await`），并 `start_background().await`；
  3. 用同一 token 在 `127.0.0.1:0` 启动新 `spawn_server(ServerOptions::embedded(token))`；
  4. 成功后：`old_server.shutdown().await`、`old_service.shutdown().await`，替换 state 中 server/service/runtime/current_root，持久化 rootDir；
  5. 返回新 `RuntimeInfo`；前端收到后 `window.location.reload()`（重新 `initRuntime()` 获取新端口/令牌）。
  6. 任一步失败：清理新 service/server（若已创建），保留旧服务并返回错误给前端；不得破坏当前运行状态。
- `get_runtime` 改为读取 `state.runtime` 的当前值（`RwLock`）。
- 现有 `shutdown`/退出逻辑保持可用；窗口关闭时旧 server/service 正常释放。

### 2.4 前端设置页

- 在「设置与系统 → 共享空间与访问」卡片显示当前 `system.shareRoot`（绝对路径，等宽字体可复制）。
- 仅 `isDesktop()` 时显示「更改共享目录…」按钮：
  - 点击调用 `invoke<RuntimeInfo>('choose_shared_root')`；loading 状态；用户取消不报错；成功后 toast + `window.location.reload()`；失败显示错误信息（保持当前目录）。
  - 可加说明：更改后文件/标签/档案数据保留（数据库在数据目录，不随 root 改变）。
- Web 模式下不显示按钮，改为提示「通过启动参数 --root 指定共享目录」。
- 注意 Tauri `invoke` 只在桌面 runtime 中可用；不要破坏浏览器模式。

## 3. 文档与清理

- 更新 `README.md`：桌面端「更改共享目录」说明、Web `--root` 示例、数据目录/共享目录关系；删除过时「固定为文档/Meridian Space」表述。
- 更新 `docs/ARCHITECTURE.md` 桌面端章节（配置持久化、切换流程、`rfd`/dialog 选择）。
- 确认 `crates/**/video.mp4` 已清理；`.gitignore` 完整；无临时文件/截图草稿。

## 4. 验收

- `cargo test --workspace --exclude meridian-desktop` 通过。
- `cargo clippy --workspace --all-targets --exclude meridian-desktop -- -D warnings` 通过。
- `cargo check -p meridian-desktop` 通过（如环境允许，运行 `pnpm build:desktop` 验证安装包构建）。
- `pnpm typecheck:web`、`pnpm build:web` 通过。
- 桌面端实机（若本机可运行）或代码级验证：
  - 默认启动使用保存的/默认目录；
  - 选择新目录后内嵌服务端口/共享根更新，界面刷新后文件页显示新目录内容；
  - 取消选择、非法目录、数据目录位于新 root 内时均安全失败并保留旧服务；
  - 重启应用后仍使用新选择的目录。
- 最终整体走查（可结合 Phase 2 截图）：`pnpm demo`/release 服务 + 浏览器，覆盖文件/下载/资料库/设置/目录选择/预览返回/历史分页/主题切换。

## 5. 汇报

- 改动文件清单、依赖变化（rfd / tauri-plugin-dialog）、配置存储位置与启动优先级；
- 切换流程的失败回滚策略；
- 测试/clippy/typecheck/build 实际输出；
- 未完成项与风险（例如 macOS 对话框线程限制、构建环境限制）。
