# Meridian 独立代码审阅报告

> 审阅对象：`D:\workpalce\meridian`（Windows）；审阅时间：2026-12-18 21:40–22:06（UTC+08:00）。  
> 快照：`git HEAD = 637921632f2bbbe87521487a706753ba2e972f59`，分支 `main`。仓库工作树本身不干净：`README.md` 为已修改、其余项目文件基本为未跟踪；审阅期间其他活动还在工作区根目录生成了未跟踪的 `video.mp4`，不是本次审阅产生的。  
> 本次只写入 `docs/REVIEW-REPORT.md` 与 `.scratch/review-*`。未修改产品源码、配置、demo 数据或 `Meridian Space`，未操作 CUA，未连接/重启 8787、8801–8809 或 release 服务。关键文件快照 SHA-256 见 `.scratch/review-snapshot-sha256.txt`。下文行号以 **22:05 的并行修复后快照**为准；修复状态注记见 §2 末尾“并行修复复核”，完整修复/遗留状态由 lead addendum 记录。

## 1. 范围与方法

### 1.1 实际阅读范围

- 文档：`README.md`、`docs/ARCHITECTURE.md`、`docs/API.md`（另核对了 `docs/` 实际文件清单）；`docs/QA-REPORT.md`、`docs/PERFORMANCE-REPORT.md` 审阅时不存在。
- Rust 核心（逐行）：`crates/meridian-core/src/{workers,service,files,duplicates,tags,tools,media,db,models,error,config,lib}.rs`、`src/bin/meridian-fake-ytdlp.rs`，以及 `tests/service_flow.rs`。
- 服务端（逐行）：`crates/meridian-server/src/{http,lib,main}.rs`、`tests/http_api.rs`。
- 桌面壳：`apps/desktop/src-tauri/src/main.rs`、`tauri.conf.json`、`tauri.windows.conf.json`、`tauri.macos.conf.json`、`capabilities/default.json`、`Cargo.toml`、`build.rs`。
- 前端：`lib/{api,runtime,store,files,utils,queryClient}`、`hooks/{useServerEvents,useTheme}`、`App.tsx`、`main.tsx`、`components/{ParseItemCard,DownloadJobCard,DuplicateDialog,DirectoryPicker,TagEditor,PreviewModal,MediaThumb,Modal,AppShell,CommandPalette}.tsx`、`pages/{Downloads,Files,Settings,LibraryPage,Dashboard,Tools}.tsx`（重点逐行审阅下载/文件/设置；其余页面按关键区段与检索核对）、`index.css` 的响应式/reduced-motion 规则。
- 脚本：`scripts/seed-demo.mjs`、`scripts/demo.mjs`、`scripts/setup-tools.mjs`；另检查了已构建的 `apps/web/dist` 资产清单与体积。

### 1.2 运行的验证

| 验证 | 结果 | 证据 |
| --- | --- | --- |
| `cargo test -p meridian-core --offline` | 17 单元测试 + 6 业务流集成测试全部通过；有 3 个未使用赋值警告 | `.scratch/review-cargo-test-core.log` |
| `cargo test -p meridian-server --test http_api --offline` | 在隔离的 `CARGO_TARGET_DIR=.scratch/review-target` 下 4/4 通过（默认 target 的 exe 被占用，首次构建失败不是测试失败） | `.scratch/review-cargo-test-server.log` |
| `pnpm --dir apps/web typecheck` | 退出码 0，无类型错误 | `.scratch/review-typecheck-web.log` |
| `cargo clippy -p meridian-core -p meridian-server --tests --offline` | 退出码 0，但有警告（非 `-D warnings` 干净） | `.scratch/review-cargo-clippy.log` |
| 本机 ffmpeg/ffprobe 9.1 命令核对 | `ffmpeg -progress pipe:1 ... -map 0 -c copy -f null -` 正常输出 `out_time_us`；实读样本时长与 ffprobe 可区分 | 见 §1.4 说明 |
| 隔离的替代工具探针 | 取消后后代进程仍存活；yt-dlp 第二次复用既有坏文件；并发设置丢失、并发标签报错；路径别名误命中 | 见下及各发现 |

上表正式测试结果来自初始快照（修复前）；并行修复后仅重新构建 scratch 探针并复测对应行为（§2.1），未为追逐后续改动重复跑全套门禁。最终版本须由 lead/CI 重新运行全套测试。

未运行：`pnpm build:web`（会改写受保护的前端构建产物）、Tauri/桌面编译、macOS 构建、真实浏览器/桌面 UI 操作、真实 ffmpeg/ffprobe 接入 worker 的端到端下载、外部站点下载。所有测试/探针只用 `127.0.0.1` 系统分配端口或临时目录，不依赖外网。

本机 ffmpeg 9.1 的只读核对在既有 QA 样本上进行：`source4s.mp4` 的 ffprobe 声明时长 4.0s，`ffmpeg -progress pipe:1 ... -c copy -f null -` 最大 `out_time_us` 折算 4.02s；`truncated60.mp4` 的 ffprobe 仍报容器时长 4.0s，但最大 `out_time_us` 仅 2.48s。说明 `out_time_us` 路径确实能识别“头长数据短”的样本；不过未把 ffmpeg 接入 worker 做自动端到端测试（见盲区）。

### 1.3 审阅用复现探针（均只写 `.scratch/review-*`）

- `.scratch/review-probe`：独立 scratch Cargo 工程，通过路径依赖调用真实 `meridian-core` 与自制 `review-fake-ytdlp`（不是产品代码、不进入产品构建）。
- `.scratch/review-proc-tree.log`：取消下载后，替代 yt-dlp 的父进程被终止，但它派生的子进程在历史已归档为 `canceled` 后仍持续写心跳。
- `.scratch/review-repro-ytdlp.log`：用仓库自带 yt-dlp 2026.12.12 对本地 `127.0.0.1` 临时 HTTP 服务执行与 worker 等价的下载参数两次。
- `.scratch/review-settings-race.log`：对同一 `AppService` 并发调用两个字段的部分更新；初始快照 120 轮中 108 轮丢失，并行修复后同一探针重链运行 120/120 通过（当前日志为修复后结果，见 M-03）。
- `.scratch/review-tag-race.log`：并发给同一文件加最后一个标签、并发给两个不同文件加同名新标签；初始观察 `database is locked`（SQLite code 5 / 517），修复后当前日志为 30/30 通过、边界返回明确上限错误（见 M-01）。
- `.scratch/review-path-probe.log`：验证首尾空白路径别名，以及 `CON`/`a.` 目录创建。

### 1.4 未验证/限制

- 归档事务竞态（M-02）、取消与终态归档的极窄窗口（M-08）、跨站 source_id 碰撞（L-13）等为代码级静态结论，未构造确定性时序复现；文中已逐项标注。
- Tauri macOS 资源路径仅静态推演，未在 macOS 构建；未验证 Finder 启动时的 PATH/ffmpeg 探测。
- UI 未做真实浏览器/辅助技术回归；“响应式/暗色/reduced-motion”仅核对 CSS 与文档，不把既有截图当作独立 UI 验证。

## 2. 总体结论与 Top 风险

**总体：架构方向正确、代码可读，安全基线明显高于原型水平；但“首个集成工具已可用”的完成度表述偏乐观。本轮记录 2 个 High、8 个 Medium、19 个 Low、1 个 Nit（按发现时严重度）；并行修复后复测 M-01、M-03 已解决，M-02 的 SQLite 主要风险已修复，L-08 的提取器契约部分已修复，余下仍开放项见各条“复核”注记。未发现 Critical。**

- 我没有发现可利用的路径穿越读写、SQL 注入、存储型 XSS、令牌比较时序漏洞或越权 Tauri 命令；参数化 SQL、`canonicalize` 后 `starts_with(root)`、HTML/SVG 强制非可执行、精确 CORS 白名单、无 `unsafe`（生产代码）等都做得认真。
- 最严重的是两个直接破坏核心承诺的问题：**取消不终止 ffmpeg 孙进程树**，以及 **对已保留损坏成品的任务点“重试”时 yt-dlp 默认直接复用旧文件**。前者会继续写盘，后者让“重试修复不完整下载”闭环失效；两者均应作为发布阻断项。
- 并发正确性在初始快照中不足：`BEGIN DEFERRED` 读后升级写会触发 `SQLITE_BUSY_SNAPSHOT`（标签并发当时 30/30 出错），设置读改写当时 108/120 丢更新。审阅期间 lead 已并行修复这些 SQLite 问题（`BEGIN IMMEDIATE`/`settings_lock`/统一提取器错误），本轮重链探针复测标签与设置通过、归档事务已改 `BEGIN IMMEDIATE` 但未单独压测；仍剩取消/归档终态竞态 M-08 与归档失败被吞 M-02，不能把并发测试门禁省略。
- 部署与需求一致性：按任务要求“health 外都要令牌”，实现却是可选令牌且绑 `0.0.0.0` 不强制；查询参数令牌对所有写接口生效；默认 CLI 参数会把 `data/` 放进共享根，Settings 页面却写“不会通过文件浏览器暴露”。这些是真实的防御缺口/表述错误，不应被“本地工具”一笔带过。
- 已诚实披露的限制（TOCTOU、无速率限制、远程缩略图 IP、扫描进程失败时跳过校验、无多用户、macOS 未实机验证）不作为新增漏洞重复夸大；但“取消会杀进程”“清空/重试/完整性校验”的承诺与实现有可验证差距，见下。

**最值得修的 3 个问题（按优先级）：**

1. **H-01**：用 Job Object / 进程组终止并等待整个下载子进程树；否则取消/退出后 ffmpeg 仍可写文件。
2. **H-02**：每次下载/重试使用独立暂存输出，校验通过后再原子落到最终文件名；修掉“重试复用损坏文件”。
3. **M-08（以及 M-02 残余）**：取消与最终归档必须用条件状态迁移决定唯一终态，归档错误必须可重试/可见；补齐并发测试门禁，避免声称支持多任务并行后再出现 500、丢更新或“取消成功但历史完成”。（初始 SQLite `BEGIN IMMEDIATE` 修复已在 §2.1 复核。）

### 2.1 并行修复复核（22:06，供 lead addendum 对照）

审阅期间（22:03–22:04）lead 并行修改了 `workers.rs`、`service.rs`、`tags.rs`、`http.rs`。本轮只做一次定点复核，ID 保持发现时编号不变：

| 原发现 | 当前代码核对（22:05 快照） | 本轮复测/状态 |
| --- | --- | --- |
| M-01 标签并发 500 | `tags.rs:120-124`、`:199` 改用 `pool.begin_with("BEGIN IMMEDIATE")`，读计数/写入在持写锁后完成 | 已解决：`.scratch/review-tag-race.log` 现为 `both_ok=30, at_least_one_error=0`；同文件第 20 个边界为一方 Ok(20)、另一方 `BadRequest(每个文件最多添加 20 个标签)`、最终 20，符合预期 |
| M-02 归档读后写快照冲突 | `workers.rs:499-502` `archive_job` 改 `BEGIN IMMEDIATE`；`service.rs:1013` 启动事务也改 `BEGIN IMMEDIATE` | 主要 SQLite 快照冲突风险已修复；**残余**：归档错误仍 `let _ =` 忽略、无重试（见 M-02 注记与 L-19），取消/归档终态覆盖仍在 M-08 |
| M-03 设置丢更新 | `service.rs:35,256` 新增 `settings_lock`；`:315-353` 持锁读改写并在 `BEGIN IMMEDIATE` 事务写两 key | 已解决：`.scratch/review-settings-race.log` 120 轮 `both_updates_preserved=120 lost_update=0`（初始 12/120） |
| M-04 令牌可选 | 未改：`http.rs:218-220`、`main.rs:77-85` | 仍开放（非回环无 token 仍可启动） |
| M-05 查询令牌全接口 | 未改：`http.rs:235-242` | 仍开放 |
| M-06 数据目录可在共享根内 | 未改：`main.rs:59-62`、`service.rs:226-233` | 仍开放 |
| M-08 取消与归档终态竞态 | 未改终态守卫：`workers.rs:911-949` vs `:491-565`、`:896-904` | 仍开放（静态） |
| L-08 错误提取器/500 泄露 | `http.rs:149-194` 新增 `ApiQuery`/`ApiJson` 统一为 JSON；但 `:129-142` 仍把内部错误原文作为 `message` | 提取器部分已解决，500 消息泄露残余仍开放 |

---

## 3. 发现详情

### High

#### H-01｜取消/关闭/超时只终止直接子进程，yt-dlp 派生的 ffmpeg 后代继续运行（High，并发/进程安全）

- **位置**：`crates/meridian-core/src/workers.rs:674-714`（spawn、`kill_on_drop(true)`）、`:754-762`（取消/关闭分支仅 `child.kill()`）、`:92-108`；解析侧同类 `crates/meridian-core/src/tools.rs:288-320`。
- **问题**：`tokio::process::Child::kill()` / `kill_on_drop` 只结束直接子进程，不会结束其派生的 ffmpeg（Windows 未使用 Job Object，Unix 未建进程组/杀组）。取消下载分支在 `workers.rs:754-762` 直接返回，也不等待后代退出或确认文件句柄释放。
- **场景/影响**：在 yt-dlp 合并音视频阶段（或任何 yt-dlp 已启动 ffmpeg 的时刻）点“取消”或关闭服务，界面/历史已归档为“已取消”，ffmpeg 仍继续读/写输出文件，占用 CPU/磁盘与文件句柄；随后的重试或新任务会碰撞同名文件，可能留下半成品/损坏文件。关机后进程也可能变成孤儿继续写盘。
- **证据/验证**：`.scratch/review-proc-tree.log` 是本机隔离探针：替代 yt-dlp 的进程派生子进程并继承 stdout/stderr；`cancel_download` 返回 `status=canceled`，历史状态 `canceled` 后心跳文件仍在推进（归档后 `1797601968457` → 再等 500ms `1797601968942`），只有显式 `taskkill /T` 后才停止。该探针不是实际 ffmpeg，但真实 yt-dlp 合并时会派生 ffmpeg，父子关系与 `kill()` 语义相同；这是静态+受控动态验证，不是“已复现真实 ffmpeg 残留”。
- **修复建议**：在启动时把 yt-dlp 放入受控的进程树容器（Windows Job Object，设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`/`TerminateJobObject`；Unix 用进程组或专用 child-killing 库）。取消/关闭先终止整个树，再 `await` 所有子孙及 stdout/stderr 读取任务（设上限），确认句柄释放后才归档；解析/探测进程同样处理。增加“派生子进程的替代 yt-dlp”回归测试，断言取消后子孙 PID 不存活且无后续写盘。

#### H-02｜重试 / 已存在同名成品：yt-dlp 默认跳过下载并复用旧文件，损坏任务无法通过重试修复，甚至可能被标记为 done（High，功能/完整性）

- **位置**：`crates/meridian-core/src/service.rs:1036-1123`（重试生成同样的 `output_stem`，`output_stem` 在 `:1102-1106`）；`crates/meridian-core/src/workers.rs:672-705`（`-o` 直接用最终 stem，未传 `--force-overwrites`/隔离 temp；yt-dlp 默认 `--no-force-overwrites`/不覆盖成品）、`:603-615`（`locate_final_file` 优先取已存在的 hint 文件）、`:848-904`（校验/归档）。
- **问题**：完整性失败时按设计**保留损坏成品**（`file_rel/file_size` 写入 error 历史）。用户看到“重试下载”后，`retry_download` 用原 `output_stem`、原目录重新排队；yt-dlp 发现最终文件已存在就跳过下载、退出码 0，并仍输出 `after_move` 路径；代码随后定位到同一个坏文件并重复校验，或时长未知/ffmpeg 不可用时直接归档 `done`。这也是“仍然下载”确认同名已有文件时的风险。
- **场景/影响**：(1) 演示中的“下载文件不完整”记录重试会再次失败（或误报成功），用户无法通过 UI 修复；(2) 取消发生在合并产物落盘后、失败但保留了成品的状态同理；(3) 若解析时长缺失/ffmpeg 缺失，扫描跳过，坏文件会被当作成功并建立 `file_links`。
- **证据/验证**：`.scratch/review-repro-ytdlp.log` 用仓库自带 yt-dlp 2026.12.12、本地回环 HTTP 与相同 `-f/-P/-o/--merge-output-format/--print after_move` 参数：第一次下载生成 400,329 字节文件，截断为 200,164 字节后执行第二次，退出码 0、文件仍为 200,164 字节，stdout 仍打印 `__MERIDIAN_FILE__|...\Probe [probe].mp4`。未做真实 worker 的重复扫描端到端测试；扫描/归档链路由上述代码行直接推出。
- **修复建议**：不要直接下载到最终文件名。每次任务/重试使用带 `job.id` 的唯一暂存 stem 或同目录隐藏暂存子目录（`--force-overwrites` 仅作用于这个唯一暂存名），校验通过后再重命名到最终名；若最终名冲突则生成唯一名或在用户明确确认后替换，而不是静默复用。补齐“损坏成品→重试→完整重新下载→done”的真实 yt-dlp 回归测试，以及“未知时长 + 已有坏文件”的测试。

### Medium

#### M-01｜并发标签写入高概率触发 `SQLITE_BUSY_SNAPSHOT`，接口返回 500（发现时 Medium，并发/SQLite）【复核：已修复，复测通过】

- **位置（修复前）**：`crates/meridian-core/src/tags.rs` 旧 120-176（添加）、旧 195-219（删除）；`db.rs:172-174`；`http.rs:129-132`（现内部错误仍映射 500）。**修复后**：`tags.rs:120-124`、`:199` 使用 `pool.begin_with("BEGIN IMMEDIATE")`。
- **问题（原始发现）**：`add_file_tag` 用默认 deferred 事务先读后写；两个连接同时读后都尝试升级为写时，SQLite WAL 返回 `SQLITE_BUSY_SNAPSHOT`（code 517）或 `SQLITE_BUSY`（code 5）。`busy_timeout` 只等待普通锁，不会让快照升级成功；`?` 直接变 `CoreError::Database` → HTTP 500。20 标签上限“先 COUNT 后 INSERT”也不原子。
- **场景/影响**：两个标签操作同时发生（双击不同建议、两个浏览器/设备）时，“添加标签”随机失败为内部错误；并发给同一文件加第 20、21 个标签时没有清晰的“达到上限”语义。
- **证据/验证**：修复前 `.scratch/review-tag-race.log`：并发给两个不同文件加同名新标签 30/30 轮至少一个失败（code 5 `database is locked`）；同文件第 20 个标签竞争，一方成功、另一方 `SqliteError { code: 517 }`。**修复后重新链接最新 core 复测同一探针**：`both_ok=30, at_least_one_error=0`；同文件并发加第 20 个时一方 `Ok(20)`、另一方 `BadRequest(每个文件最多添加 20 个标签)`、最终 count=20。修复后日志覆盖为通过结果。
- **修复/回归建议**：lead 已在 `tags.rs:120-124,199` 采用 `BEGIN IMMEDIATE`，建议保留并在正式测试套件加入多连接并发标签、20 边界用例；对超过 `busy_timeout` 的持续锁仍可加有上限退避重试。删除同类已在 `:199` 同步修复。

#### M-02｜归档事务竞争与归档失败被忽略（发现时 Medium，并发/状态机）【复核：主要 SQLite 竞争已修复，错误处理残余】

- **位置**：`crates/meridian-core/src/workers.rs:499-565`（现 `archive_job` 以 `begin_with("BEGIN IMMEDIATE")` 开始，`:499-502`）、`:567-595`（`run_download` 仍对两次 `archive_job` 用 `let _ =` 丢弃）、`:896-904`；`service.rs:1013`（start_download 事务也改 BEGIN IMMEDIATE）。
- **问题（原始发现）**：旧实现默认 deferred 事务先 SELECT 再 INSERT/DELETE/UPDATE，并发任务每约 450ms 写进度时可能 `SQLITE_BUSY_SNAPSHOT`；归档失败被 `run_download` 忽略：第一次成功归档失败后错误处理会尝试把任务归档为 error（丢失 `file_rel`，可能把成功下载记失败）；第二次再失败则 `download_jobs` 留在非 queued 状态，直到重启恢复。
- **复核/残余**：lead 已把读前取写锁加上（消除快照升级失败的主要根因）；**`run_download` 仍吞掉归档错误，没有延迟重试/内部回收/可见告警**（残余见 L-19）。`archive_job` 仍无条件采用调用方传入的终态，取消竞态仍见 M-08。
- **证据/验证**：当前代码已确认 `BEGIN IMMEDIATE`；初版实测同库标签写事务可复现 code 5/517，修复后标签复测通过，说明事务模式修正有效；未单独对归档做端到端高并发压测，残余错误吞掉为静态确认。
- **修复建议**：保留 `BEGIN IMMEDIATE`；`archive_job` 返回错误必须记录/上报并后台重试（不能 `let _ =`），对无 worker 的终态行增加兜底回收；归档压力测试纳入正式套件。

#### M-03｜`PATCH /api/settings` 的读-改-写无锁无事务，并发部分更新会丢失（发现时 Medium，并发/设置）【复核：已修复，复测通过】

- **位置（修复前）**：旧 `service.rs:313-346`；前端 `Downloads.tsx:339-356`、`Settings.tsx:88-105` 每次 PATCH 都回写两字段。**修复后**：`service.rs:35,256` 新增 `settings_lock`，`:315-353` 持锁读改写并在 `BEGIN IMMEDIATE` 事务中写两 key。
- **问题（原始发现）**：两个请求同时读旧值、各自修改字段再写回两字段，后提交者覆盖前者；两行写为两次独立 autocommit，还能读到半更新。前端每次同步整个表单放大双标签页互相覆盖。
- **证据/验证**：修复前 `.scratch/review-settings-race.log`：并发 `{max:5}` 与 `{dir:...}` 部分更新 120 轮仅 12 轮两个都保留、108 轮丢失。**修复后同一探针**：`both_updates_preserved=120 lost_update=0`。日志现为修复后结果。
- **修复/回归建议**：已解决服务端丢更新；建议正式测试补并发 PATCH，前端可进一步只发送变更字段以减少跨标签页“最后一个整表单覆盖”的 UX 竞争（非当前 bug）。

#### M-04｜访问令牌是可选模式，绑非回环地址仍不强制；按任务要求“health 外需要令牌”属于缺口（Medium，安全/需求一致性）

- **位置**：`crates/meridian-server/src/http.rs:213-220`（`:218` `auth.token.is_none()` 直接放行，未改）；`crates/meridian-server/src/lib.rs:98-99`；`crates/meridian-server/src/main.rs:13-24,77-85`；`apps/web/src/pages/Settings.tsx:278-293`。
- **问题**：只有传入非空 `--token` 才启用中间件；`--host 0.0.0.0` 没有令牌也能启动并对外提供全部读写 API（文件读取、标签写入、任意下载/解析触发、设置修改）。没有最小长度/熵检查。文档与 UI 已警告这一模式，因此不是“隐蔽漏洞”；但若按任务验收口径“中间件要求令牌（health 除外）”，当前不满足。
- **场景/影响**：用户按“局域网共享”说明只设置了 `--host 0.0.0.0` 而忘记 `--token`，同一局域网内任何设备无需认证即可读取共享目录全部内容、触发服务器联网下载、改设置；UI 的状态/警告只有在服务启动并打开页面后才能看到，无法阻止误配置。当前测试只覆盖 `token=Some` 的鉴权路径，未覆盖非回环主机无 token 的启动拒绝。
- **证据/验证**：静态代码确认；`Settings.tsx:278-293` 仅在 `lanUrls.length>0` 时显示 LAN 安全警告；`meta.lanUrls` 依赖 `local_ipv4()` 是否能选出默认路由（`lib.rs:57-78`），无路由/特殊网卡绑定 `0.0.0.0` 时即使实际对外监听，`lanOpen` 也为 false（`Settings.tsx:339-344` 会显示“仅为本机提供服务”的错误暗示）。
- **修复建议**：当绑定非回环地址（或显式 LAN 模式）时拒绝无令牌启动，或自动生成并打印一次性令牌；仅保留显式 `--allow-unauthenticated-loopback` 供本机受控调试。对用户提供的 token 做最小长度/熵校验；把 `0.0.0.0` 无 token 必须失败、回环无 token 允许写进启动测试。

#### M-05｜查询参数令牌对所有 `/api/*` 方法和写接口生效，扩大 URL 日志/历史泄露面（Medium，安全/令牌）

- **位置**：`crates/meridian-server/src/http.rs:235-242`（`query_ok` 不区分方法/路由）、`:735-771`；`docs/API.md:3-7` 与 `README.md:165` 表述不一致；前端实际仅在 `apps/web/src/lib/api.ts:128-150` 的 EventSource/媒体 URL 使用查询令牌，业务写请求走 Authorization 头（`:64-65`）。
- **问题**：即使 `POST/PATCH/DELETE`（开始下载、取消、清标签、清历史、改设置）也可用 `?token=` 通过鉴权。查询串会进入反向代理访问日志、浏览器历史、诊断抓包、Referer（API 响应未设 Referrer-Policy）等，比头部更易泄露；一旦泄露，攻击者同样能调用所有写接口。文档一处说“用于 img/video/iframe/EventSource”，一处说所有 API，验收口径不清晰。
- **场景/影响**：部署在反代/NAS 日志中，或用户从带 token 的 URL 分享/复制链接，长期有效令牌被记录；攻击者获日志后可读写整个共享空间，而浏览器侧本可避免把令牌放在写请求 URL。
- **证据/验证**：静态确认中间件检查顺序与路由注册；现有 HTTP 测试只测了 GET `/api/system?token=`，没有验证写接口应拒绝查询令牌（`.scratch/review-cargo-test-server.log`）。
- **修复建议**：将查询令牌认证限制为只读媒体/EventSource 的 GET（`/api/files/raw`、`/api/events`），其余接口包括所有变更方法只接受 `Authorization`/`X-Meridian-Token`；条件允许时用短时效、仅限媒体范围的独立票据替代主令牌。统一 API/README 文案并加方法级测试；给媒体响应加 `Referrer-Policy: no-referrer`、避免在 `<iframe>` 外暴露带令牌 URL。

#### M-06｜数据目录可位于共享根内且无启动校验；默认 CLI 参数就会这样，Settings 文案却声称不会暴露（Medium，安全/配置）

- **位置**：`crates/meridian-server/src/main.rs:11-12`（默认 `root="."`）、`:59-62`（未给 `--data-dir` 时 `cwd/data`）；`crates/meridian-core/src/service.rs:226-233`（不检查 root/data 关系）；`crates/meridian-core/src/db.rs:163-181`；`apps/web/src/pages/Settings.tsx:248-249`；`README.md:131` 已警告。
- **问题**：`AppService::new` 不校验 `data_dir` 是否在 canonical root 内；直接用默认参数启动时根就是当前目录、数据目录是 `./data`，SQLite 主文件/WAL/SHM 会出现在文件浏览器并可经 `/api/files/raw?path=data/meridian.sqlite` 下载。环境变量 `MERIDIAN_DATA_DIR` 或 Tauri `MERIDIAN_DATA_DIR` 指向共享根时同样发生。Settings UI 却写“SQLite 与运行状态，不会通过文件浏览器暴露”，与实现相反。
- **场景/影响**：用户按“直接运行程序”或只改 `--root` 未设 `--data-dir`，共享空间列表出现 `data/meridian.sqlite*`，任何具备（或缺失）令牌的 API 客户端可下载数据库，暴露所有解析过的 URL、简介、设置、历史与元数据；也容易被误分享/备份。README 的警告不能替代程序约束，且 UI 给了错误保证。
- **证据/验证**：静态代码路径确定，未启动默认配置的可写服务以免改写 demo/产品数据；不依赖运行。默认 `root="."` + `data_dir=cwd.join("data")` 两者关系在该参数下确定成立。
- **修复建议**：启动最迟在 `AppService::new` canonicalize root 与 data 后，若 `data_dir.starts_with(root)`（或 data 内存在共享根）直接返回配置错误，并给 CLI 明确提示；默认数据目录改为系统用户数据目录而非 cwd。若支持“共享根内含数据目录”的既有部署，给它一个显式不推荐开关并在文件列表/原始接口层排除并拒绝该子树；修正 Settings 文案与 README 一致。

#### M-07｜文本预览先整文件 `fetch().text()` 再截前 300,000 字符，大文本可拖垮标签页（Medium，前端/资源耗尽）

- **位置**：`apps/web/src/components/PreviewModal.tsx:21-31`（无 Range/大小上限、无 abort 信号）、`:123-127`（仅渲染时 `slice`）；`apps/web/src/index.css:804-805`；`apps/web/src/lib/api.ts:144-150`；服务端 `crates/meridian-server/src/http.rs:437-501`（GET 全量流）。
- **问题**：“只显示前 300,000 字符”只是显示层截断，网络传输和字符串分配仍是完整文件；`fetch` 无 `signal`，关闭弹层不会中止请求，React Query 会把整个字符串留在缓存（默认 gcTime 约 5 分钟）。服务端 raw 文本没有预览上限。
- **场景/影响**：用户误点一个 GB 级日志/转储文本，浏览器下载完整内容并 `response.text()` 分配同等内存，导致页面卡死/OOM；移动端更明显。并发打开多个大文本会放大。
- **证据/验证**：代码静态确认；未用超大文件跑浏览器。已确认 Range 解析器本身可靠（测试通过），说明可低成本采用字节范围。
- **修复建议**：用 `Range: bytes=0-<N>`（如 512 KiB/1 MiB）请求预览片段，或新增 `/api/files/preview` 服务端按字节上限读取并标记截断；处理 UTF-8 边界（可用 `TextDecoder({fatal:false})` 或服务端返回文本）。为查询传 `AbortSignal`，关闭弹层取消请求并限制缓存大小；界面对二进制/大文件给出打开/下载提示。加 10MB+ 文本的内存/请求大小测试。

#### M-08｜取消与终态归档缺少最终条件更新：取消已成功但历史被 worker 写成 done/error（Medium，状态机一致性，静态）

- **位置**：`crates/meridian-core/src/workers.rs:841-843`（扫描后唯一 token 检查）、`:896-904`（扫描完成到归档之间无取消检查/状态条件）；`:491-565`（`archive_job` 无条件用传入 status 覆盖）；`:911-949`（`cancel_download` 先 `UPDATE ... status='canceled'`、再读 token；若 token 存在则把取消留给 worker；取不到当前行时回退返回 canceled）。
- **问题**：取消协议本身对“worker 尚未接管”的设计是成立的，但 worker 在完成校验后、进入 `archive_job` 前存在窗口：`cancel_download` 的 UPDATE 可成功（返回 canceled），随后 worker 的 `archive_job` 又把同一行按 `done`/`error` 归档/删除，没有 `WHERE status` 守卫；类似地错误路径可能把已接受取消的任务记成失败。归档失败被吞时也可能让调用方收到 canceled 而历史缺失（与 M-02 相关）。
- **场景/影响**：用户点取消很及时（校验刚完成）却看到历史“已完成”；客户端根据响应以为没产出而重试/清理，实际文件已落地。对自动化客户端是状态不一致；窗口很窄，未构造确定性复现。
- **证据/验证**：静态推演；现有测试只覆盖下载中取消（fake 延迟），没有覆盖 verifying 末段/归档前取消。
- **修复建议**：把终态写入变成数据库条件状态迁移（例如 `UPDATE ... WHERE id=? AND status IN ('processing','verifying')`；取消先 CAS 为 `canceled` 后 worker 的 done 更新必须影响 0 行并按当前状态归档）；`cancel_download` 若发现任务已进入不可取消的最终提交/已完成，应返回 409 而不是优先返回伪造的 canceled。增加可控屏障（扫描完成钩子）单测两个次序结果一致。

### Low

#### L-01｜路径首尾空白被 `trim()` 吃掉，带前导空格的真实文件被解析成另一个文件（Low，路径正确性；已实测）

- **位置**：`crates/meridian-core/src/files.rs:20-21`（`input.trim()`）、`:815-832`（`resolve_existing` 使用规范化后的路径）；列目录时 `:399-403` 原样返回文件名。
- **问题/场景**：列表返回 ` notes.txt`，客户端原样请求时被规范化为 `notes.txt`；若两者同时存在（Windows 允许前导空格文件名），预览/加标签会命中没有空格的那个文件，且无法对真实目标执行操作。尾随空格变体同理。
- **证据/验证**：`.scratch/review-path-probe.log` 在真实 Windows 临时目录创建 `notes.txt` 与 ` notes.txt`，`resolve_existing(root," notes.txt")` 实际解析到 `notes.txt`。
- **修复建议**：不要对路径整体 `trim()`；只拒绝纯空/控制字符，按原始码点保留段名；前后端不要把用户路径当普通输入做 trim。添加带前导空格/尾随空格文件名的集成测试。前后端可另行约定只对下载目录做便利性裁剪，但读取既有文件名必须原样。

#### L-02｜Windows 保留名/结尾点目录可被创建成不可正常访问的“逐字”目录；非 UTF-8 文件名被有损字符串化（Low，Windows/编码）

- **位置**：`crates/meridian-core/src/files.rs:20-47`（只检查 `:`/NUL/`..` 等）、`:836-884`（`ensure_directory` 直接 `create_dir`）、`:355`、`:399-403`、`:908-919`（`to_string_lossy`）。
- **问题/场景**：`ensure_directory(root, "sub/CON")` 与 `"sub/a. "` 在 Rust 的逐字路径下会创建字面目录 `CON` / `a.`，资源管理器或调用普通 Win32 API 的外部工具很难访问/清理；用户输入这类下载目录名或从 yt-dlp 来源拼出的名称可能触发。非 UTF-8 组件（Unix 或 Windows 非配对代理）经 `to_string_lossy` 变 `�` 后，返回的 path 无法再定位原文件，甚至碰撞；这是可移植性/读写定位缺陷，不是越界漏洞。
- **证据/验证**：`.scratch/review-path-probe.log` 实测创建出 `sub/a.` 与 `sub/CON`；非 UTF-8 为静态分析，本机 Windows 未构造未配对 UTF-16 文件名。
- **修复建议**：下载目录/新建组件拒绝 Windows 保留设备名（CON/PRN/AUX/NUL/COM1–9/LPT1–9，大小写与扩展名形式）、结尾点/空格、非法字符 `<>:"|?*`；对无法表示为 UTF-8 的现有文件名，要么在 API 用不透明 ID/字节键支持，要么在列目录时明确标注不可操作而不是返回一个可能指向别处的 lossy 路径。补充 Windows/macOS/Linux 文件名测试矩阵。

#### L-03｜下载队列 FIFO 在同毫秒创建时按随机 UUID 打破平局（Low，并发/FIFO）

- **位置**：`crates/meridian-core/src/workers.rs:426-435`（`ORDER BY created_at ASC, id ASC`）；创建时间仅毫秒 `service.rs:995-1012`；解析队列有单调 `queue_seq`（`service.rs:283-285`），下载没有。
- **场景/影响**：连续快速提交的两个下载在同一毫秒落库时，后提交但 UUID 字典序较小者先被领取；用户看到提交顺序和执行顺序不一致。现代机器上 `start_lock` 内含查重使同毫秒概率不高，但重试/并发客户端可触发。
- **证据/验证**：静态。未做亿次压测。
- **修复建议**：给 `download_jobs` 加单调递增 `queue_seq`（同事务分配）并按它排序；或使用高精度递增序列而非随机 ID 做 tie-break。补同毫秒入队顺序测试。

#### L-04｜`cancel_parse` 未检查 UPDATE 影响行数，竞争失败仍可能返回成功（Low，解析状态机）

- **位置**：`crates/meridian-core/src/service.rs:796-823`（UPDATE `WHERE status IN ('queued','parsing')` 后忽略 `rows_affected`，再返回最新行）。
- **场景/影响**：取消请求读到 queued/parsing 后，worker 恰好完成将其置为 ready；UPDATE 影响 0 行，但接口仍返回 200 和 `status=ready`，调用方按成功处理“已取消解析”。UI 会读返回但仅弹“已取消解析”toast，实际卡片仍 ready。
- **证据/验证**：静态；现有测试仅取消稳定 parsing 的 fake 任务。
- **修复建议**：检查 `rows_affected()==0` 返回 409/当前状态，仅当取消确实生效才返回 canceled；与前端 toast 用返回状态判断。

#### L-05｜历史 UI 固定只取最近 200 条且无分页；解析历史甚至没有“仅显示最近 N 条”提示（Low，历史/可用性）

- **位置**：`apps/web/src/pages/Downloads.tsx:303-314`（`api.history.parse(200)` / `downloads(200)`）、`:954`、`:958-969`、`:1013`、`:1066-1070`（仅下载历史有脚注）；API `service.rs:1143-1203` 最多 500 且只提供 limit。
- **场景/影响**：长期使用后第 201 条以前的记录无法在 UI 查看、单条移除或重试；解析历史总条数徽标显示 total 却只列 200 条且无说明，用户误以为记录丢失或无法清理。清空仍会全部删掉。
- **证据/验证**：静态 UI 与 API 签名确认；测试只覆盖少量数据。
- **修复建议**：加游标/offset 分页或“加载更多”；至少解析历史也显示截断脚注与范围；若产品决定只保留最近 N 条，应在后端清理/归档策略明确实现并显示。

#### L-06｜在搜索结果里点击标签/作者只会改 URL 参数，搜索仍生效，看起来“点了没反应”（Low，前端交互）

- **位置**：`apps/web/src/pages/Files.tsx:104-106`（`search` 来自 URL `q`）、`:147-162`（`enabled: Boolean(search)` 时只查 search，忽略 tag/author）、`:276-323`（`renderSubline` 的标签/作者按钮 `commit({tag/author})`，没有清除 `q`）。
- **场景/影响**：用户递归搜索 `报告` 后在结果行点作者“张三”，URL 增加 `author=张三` 但页面仍显示原搜索结果；筛选控件被搜索模式隐藏，无法看出为何无效。清除搜索后筛选才突然生效。
- **证据/验证**：静态数据流确认；未做浏览器交互。
- **修复建议**：点击标签/作者时同时清除 `q`（并保留/回到合适目录），或在搜索模式下不把这些按钮渲染为可点筛选；添加交互测试。

#### L-07｜错误/401 路径两处缺口：文本预览绕过全局 401 事件；Tauri 运行时初始化失败被静默降级（Low，前端健壮性）

- **位置**：`apps/web/src/components/PreviewModal.tsx:21-28`（直接 `fetch(api.files.rawUrl(...))`，不经过 `api.ts:83-85` 的 401 事件）；`apps/web/src/lib/runtime.ts:19-33`（`invoke('get_runtime')` 异常只 `console.error`，随后按浏览器模式继续初始化，`apiBase=''`、读 localStorage）。
- **场景/影响**：令牌轮换/失效后只有文本预览报“无法读取文本（401）”，应用不切到解锁页（其他轮询可能稍后补救）；桌面端 IPC 命令失败时应用进入浏览器降级模式，启动后以 `tauri://` 同源请求 `/api/system` 失败，用户只看到“连不上”而非初始化错误，诊断信息只在 console。
- **证据/验证**：静态。
- **修复建议**：文本预览复用统一 `request`/错误处理或至少检查 401 并触发现有 unauthorized 流程，关闭弹层中止请求；`initRuntime` 在检测到 Tauri 环境但 `invoke` 失败时返回可显示的错误，不静默当浏览器模式；加错误路径单测。

#### L-08｜500 响应 `message` 仍携带数据库/IO 原文（Low，API/信息泄露）【复核：提取器纯文本问题已修复】

- **位置**：`crates/meridian-server/src/http.rs:121-144`（`CoreError::Database/Io/Json` 的 `to_string()` 直接放入 `message`）；`docs/API.md:9-13` 承诺错误统一 JSON。复核后 `:149-194` 的 `ApiQuery`/`ApiJson` 已将 Query/JSON 提取拒绝映射成 `ApiError` JSON（原纯文本问题已由 lead 修复）。
- **场景/影响**：数据库 busy/约束错误或 IO 细节的 SQLite/系统原文返回给 LAN 客户端（例如 `database error: ... database is locked`），便于侦察内部实现且对用户不可操作；前端把内部消息直接 toast，缺少稳定的重试语义。
- **证据/验证**：静态；初始版本 `Json`/`Query` 拒绝为 Axum 纯文本，复核确认已由 `http.rs:149-194` 统一为 400 JSON；但 `ApiError` 的 500 分支未脱敏。未有测试断言 500 消息不包含内部细节。
- **修复建议**：5xx 返回稳定通用文案+请求 ID，详细信息只写服务端日志；对 SQLite busy 等已知瞬时错误映射为可重试 503/409 或由内部有上限重试吸收；统一改用 `ApiQuery`/`ApiJson` 的改动加入正式测试（规范化请求体无效、查询参数无效）。

#### L-09｜CSP 缺少 `frame-ancestors`（Tauri 还缺 `form-action`/`object-src` 等显式项）；`img-src http:` 与架构文档不一致（Low，安全加固/文档）

- **位置**：`crates/meridian-server/src/http.rs:664-666`；`apps/desktop/src-tauri/tauri.conf.json:28`；`docs/ARCHITECTURE.md:154` 写 `https:` 远程缩略图；`docs/ARCHITECTURE.md:177`/README 宣称完整安全头。
- **场景/影响**：没有 `frame-ancestors 'none'` 也没有 `X-Frame-Options`，任意外部站点可把 Meridian Web UI 嵌入 iframe 做点击劫持（本地已解锁的浏览器会话可被诱导点取消/清空/下载；SOP 只阻止读响应，不阻止 UI redress）。Tauri 生产 origin 不面向外部站点，风险较低但配置也不完整。`http:` 图片允许是局域网明文兼容的合理选择，但文档说不一致。
- **证据/验证**：静态头值核对；HTTP 测试只断言包含 `default-src 'self'`，没有断言 `frame-ancestors`。未做点击劫持 PoC。
- **修复建议**：两个 CSP 增加 `frame-ancestors 'none'`（或按需要指定 Tauri/自身域），Tauri 显式补 `object-src 'none'; base-uri 'self'; form-action 'self'`；同步文档或在 `img-src` 保留 `http:` 并说明局域网缩略图原因。加响应头断言测试。

#### L-10｜`setup-tools` 从 GitHub `latest` 下载可执行文件，无版本固定、SHA-256 或签名校验（Low，供应链）

- **位置**：`scripts/setup-tools.mjs:20-33`（`releases/latest/download/...` 直接 `writeFileSync`，保存后执行 `--version`）；`resources/bin/` 为未入库运行依赖，README 引导 `pnpm setup:tools`。
- **场景/影响**：上游发布被劫持/网络中间人（取决于 TLS 之外信任）或未来最新版行为回退时，构建/运行会静默使用未经验证的可执行文件；版本不可复现，审计无法从仓库确认实际运行二进制。
- **证据/验证**：静态审阅；未执行下载。现有 `resources/bin/yt-dlp.exe` 版本 2026.12.12 与 README 一致。
- **修复建议**：固定版本号 + 官方校验和（checksum/哈希）并校验后再落盘/执行；可选 GPG 签名校验，输出哈希并锁定平台架构；在 CI 缓存固定 artifact，升级需人工审核。

#### L-11｜资源上限只覆盖单次请求/单条参数：30 条上限在去重后检查；解析/下载队列总量无限；无速率限制（Low，资源耗尽；限流缺失已披露）

- **位置**：`crates/meridian-core/src/service.rs:689-702`（先去重再 `cleaned.len()>30`，只限制单次）；`:901-938`（每个 job 查所有 queue 行）；`db.rs` 无队列上限；`docs/ARCHITECTURE.md:156,161` 仅披露无令牌限速。
- **场景/影响**：一次传十万级重复短 URL（仍在 Axum 默认 2MB JSON 内）会在 `cleaned` 去重阶段以 O(n²) `Vec::contains` 消耗 CPU，且绕过“最多 30 条”；拥有令牌（或 M-04 下 LAN 任意人）可反复入队无限解析/下载任务，耗尽磁盘/队列/内存。下载不设总量/大小上限是工具固有属性，但队列应有配额/背压。
- **证据/验证**：静态；未对产品服务压测。`docs/ARCHITECTURE.md:156` 准确标为“一次最多 30”，因此不是隐瞒，但实现与文案的意图“单次请求限流”可更严谨。
- **修复建议**：在去重前检查原始输入数量（并限制总 body/url 数量，用 HashSet 替代 Vec.contains）；设置当前队列总长度上限/拒绝策略、并发搜索/标签写限制；公开部署前在反代加认证速率限制和请求体上限；前端提示队列配额。

#### L-12｜yt-dlp 解析入口允许任意 HTTP(S)（含回环/内网/云元数据地址），是认证用户的 SSRF/内网探测面（Low，安全/信任边界）

- **位置**：`crates/meridian-core/src/service.rs:666-687`（仅校验 scheme http/https 与 host 存在）；`crates/meridian-core/src/tools.rs:273-284`（直接交给 yt-dlp）；`docs/ARCHITECTURE.md:162` 仅说 `/api/files/raw` 不代理远程 URL。
- **场景/影响**：文档没有声称整个工具无 SSRF；`/api/files/raw` 本身确实安全。但任何令牌持有者（或 M-04 无令牌 LAN）可让服务器用 yt-dlp 抓取 `http://127.0.0.1:<port>/...`、`http://169.254.169.254/...` 等，产生服务端 GET、可能通过错误/耗时/元数据回显推断内网服务或云凭据端点响应。它需要网络访问且不直接 RCE，评为 Low。
- **证据/验证**：静态；未发实际 SSRF 请求。
- **修复建议**：若只面向个人本机/受信 LAN，在文档明确“解析=服务器代任意 URL 抓取”的信任边界并提示不要把令牌给不可信用户；若面向共享 LAN，解析前解析主机、拒绝 loopback/private/link-local/组播/IPv6 映射并对 yt-dlp 出口做网络隔离或允许域名列表；限制重定向到内网地址。

#### L-13｜查重/元数据关联仅以 source_id 全局匹配，不看 extractor；不同站点相同数字 ID 会误报高置信重复或错误作者（Low，查重/元数据边界）

- **位置**：`crates/meridian-core/src/duplicates.rs:90-100`（任意 `[token]` 等于 source_id 即 high）、`:152-158`；`crates/meridian-core/src/files.rs:467-487`（`by_source` 仅以小写 source_id 建 map，后解析覆盖，不看 extractor）、`:507-517`、`:576-585`（作者筛选依赖该关联）。
- **场景/影响**：文件名生成只带 `[source_id]`，不带 extractor。两个不同来源都使用数字 ID（如 `[12345]`）时，现有文件会被高置信判为重复（且高置信不受时长差异排除）；`videos` 中后解析者覆盖 `by_source`，使 `[12345]` 文件显示错误作者、按作者筛选漏/错。内置测试使用 `alpha` 等独特 ID，未覆盖跨来源撞号。
- **证据/验证**：静态逻辑确认；未构造双站点真实解析。
- **修复建议**：高置信同源应把 extractor/规范化站点域纳入文件名标记或 `file_links` 优先映射；纯 `[ID]` 文件名若无法确认来源，降级为“低/中，需人工确认”而非 high；`by_source` 改成 `(extractor, source_id)` 或在歧义时返回 None/仅用 file_links。补撞号测试。

#### L-14｜前端 `DownloadJobCard` 未处理终态 `canceled/error`；取消进行中可能短暂显示“准备下载”且仍显示“取消”（Low，前端状态呈现）

- **位置**：`apps/web/src/components/DownloadJobCard.tsx:23-42`（只匹配 queued/downloading/processing/verifying，其他状态保留默认 `label='准备下载', tone='info'`）、`:72-82`（任何状态都渲染取消按钮）；`workers.rs:935-941` 会返回已置为 canceled 的行，SSE/refetch 期间该对象可能进入 `['downloads']` 缓存。
- **场景/影响**：取消瞬间卡片文案从“下载中”跳为“准备下载/速度 —”，而不是“正在取消/已取消”；用户可能再次点击取消得到 409 toast。正常情况下归档很快、1 秒轮询/SSE 后消失，故为短暂/低概率 UI 瑕疵。
- **证据/验证**：静态；未做浏览器时序复现。
- **修复建议**：终态显式分支（“正在取消…”/不显示取消按钮）或在取消成功后乐观从 current download 列表移除/标记；为所有状态写组件测试。

#### L-15｜若干可访问性语义问题：表格角色缺单元格/行结构、目录行把 button 角色覆盖为 listitem、命令面板缺 aria-activedescendant（Low，a11y）

- **位置**：`apps/web/src/pages/Files.tsx:572-598`（`role="table"` 内 header cells 无 `role="row"` 包裹，数据行内容是普通 div/span 没有 `role="cell"`）；`apps/web/src/components/DirectoryPicker.tsx:109-115`（`<button role="listitem">`）；`apps/web/src/components/CommandPalette.tsx:130-165`（listbox options 用 aria-selected，焦点留在 input，无 id/aria-activedescendant/aria-controls）。
- **场景/影响**：屏幕阅读器对文件表格列/行关系与目录选择项的“按钮”语义识别不完整；键盘/读屏用户难以知道命令面板当前选中项。视觉用户与一般鼠标操作不受影响，且 Radix 弹窗焦点/ESC、语义 CSS、媒体 `prefers-reduced-motion`（`index.css:1500`）已有良好基础。
- **证据/验证**：静态 ARIA 审阅；未用 NVDA/VoiceOver/axe 跑。
- **修复建议**：表格用完整 grid/table 语义或普通列表+列布局避免半套 role；把 `role=listitem` 放到包裹元素、保留 button 原生角色；命令面板给每个 option 唯一 id、给 input `role=combobox aria-controls aria-activedescendant`，或把焦点移到选项。纳入 axe/Playwright 可访问性检查。

#### L-16｜长期运行内存/扫描成本：`probe_cache` 永不淘汰；每次列目录/搜索都加载全库标签、file_links 与 videos（Low，性能）

- **位置**：`crates/meridian-core/src/duplicates.rs:11`、`:206-224`（key 永留，不限大小；文件修改后新 key 旧项不删）；`crates/meridian-core/src/files.rs:428-492`（每次加载全部 file_tags、全部 links、全部 videos）、`:535`、`:646`；`ParseItemCard.tsx:67-79` 每张 ready 卡片每 3.5 秒轮询一次查重。
- **场景/影响**：长期大量查重使进程内存无界增长（含旧 mtime/size 条目、负缓存）；资料库/文件数量大时每次目录浏览都要搬运所有元数据，ready 卡片多时按卡片数线性放大查重请求。属于可扩展性成本，非当前小数据集功能错误；文档的 PERFORMANCE-REPORT 缺失，无法核验规模结论。
- **证据/验证**：静态；未做大规模/长时间压测。
- **修复建议**：probe cache 用 LRU + TTL/容量上限或按目录批处理回收；enrichment 按当前目录 keys 查 IN 子集/缓存内容版本；查重轮询只在 Downloads 页面活跃且合并为批量查询；补性能基准测试并随报告提交。

#### L-17｜解析历史关联“活跃下载”时显示成笼统“历史记录”，看不到排队/下载/校验状态（Low，UX/需求语义）

- **位置**：`apps/web/src/pages/Downloads.tsx:101-112`（只看 `downloadStatus` 的 done/error/canceled，其余默认“历史记录”）；`crates/meridian-core/src/service.rs:1150-1156` 只 `LEFT JOIN download_history`，未 join `download_jobs`。
- **场景/影响**：点击下载后解析记录立即归档（正确），但下载尚在 queued/downloading/processing/verifying 时，历史解析行显示“历史记录”的灰色 pill，用户误以为未开始/无状态；只有终态后才变“下载完成/失败/已取消”。历史下载被清空后同样是默认“历史记录”，两种语义无法区分。
- **证据/验证**：静态查询/UI 映射确认；未做浏览器走查。
- **修复建议**：历史解析查询同时 LEFT JOIN `download_jobs`（或通过 `download_job_id` 合并状态）返回 queued/downloading/...，前端显示对应进度文案；明确区分“关联下载记录已清理”。

#### L-18｜文档/声明与实际不一致：QA/性能报告死链、桌面“始终随机令牌”可被 ENV 覆盖、完整性/取消表述偏满（Low，工程/文档）

- **位置**：`README.md:189-193` 指向 `docs/QA-REPORT.md`、`docs/PERFORMANCE-REPORT.md`（本报告交付时只有 `ARCHITECTURE.md`、`API.md`、`screenshots/`）；`README.md:151-152`、`docs/ARCHITECTURE.md:183` 称桌面每次启动随机令牌、始终启用，`apps/desktop/src-tauri/src/main.rs:78-88` 实际优先使用 `MERIDIAN_TOKEN` 环境变量（可弱令牌）；`README.md:24`/`docs/ARCHITECTURE.md:90-98` 的取消/恢复表述未提后代进程残留；`docs/ARCHITECTURE.md:154` 写 `img-src` 允许 `https:` 而 `http.rs:664` 也允许 `http:`。
- **场景/影响**：评审/验收者按 README 链接找不到证据报告，误以为已验证；运维以为桌面无法被环境变量弱令牌替换；安全审计依据的 CSP 描述与响应头有差异。已披露项本身不算新漏洞，但未随实现同步的声明会误导验收。
- **证据/验证**：`docs/` 实际清单（`Get-ChildItem docs`）、代码/配置/文档逐行比对；`.scratch/review-snapshot-sha256.txt`。
- **修复建议**：补齐并链接 QA/性能报告（或删除死链、标注未完成）；文档改为“随机令牌除非显式 MERIDIAN_TOKEN 覆盖”；CSP/取消语义按修复后实现同步；在 README 的验证结果处区分“已验证/仅静态/未在 macOS 验证”。

#### L-19｜归档失败仍被静默忽略且无内部重试，极端 DB 错误可能把成功任务归档成 error 或卡住（Low，状态机/持久化；M-02 残余）

- **位置**：`crates/meridian-core/src/workers.rs:576-588`（`run_download` 对 `archive_job` 两次调用都用 `let _ =` 丢弃）；`:896-904`（第一次归档失败转成 `DownloadFailure::Failed`，外层随后尝试以 error 再归档）。复核后 `archive_job` 已使用 `BEGIN IMMEDIATE`（`:499-502`），原快照升级冲突的主要路径已修复。
- **问题**：即便写锁已前置，SQLite busy 超过 `busy_timeout`、磁盘满、只读/IO 错误仍可能使归档失败；第一次失败后外层再按 `error` 归档会丢失 `file_rel` 并把已下载成功的任务记为失败；两次都失败则行留在 `download_jobs` 的 `verifying` 等非 queued 状态，调度器只领取 `queued`，直到进程重启 `recover_interrupted` 才清理。没有告警/内部重试/定期回收。
- **场景/影响**：长时间高并发写、外部备份/杀软锁库、磁盘故障等情况下，用户看到“归档下载结果失败”或任务永久停在“校验完整性/下载中”，重试入口只在历史中存在。触发条件比原 M-02 窄；无独立动态复现。
- **证据/验证**：静态；修复后 `archive_job` 前置写锁已确认，原并发根因复测（标签/设置）通过。未构造 busytimeout/IO 失败注入。
- **修复建议**：将归档失败视为可重试操作：记录带 job id 的错误、在后台以退避重试或在内存中保留待归档终态并定期回收；不要用第二次 `archive_job(error)` 覆盖第一次的暂时性失败；`archive_job` 返回真实结果并让上层可见。测试注入 `SQLITE_BUSY`/失败事务确认无丢失任务。

### Nit

#### N-01｜编译/静态检查噪音：未使用赋值、`let _ = JoinHandle`、超长参数、`&mut Vec`、测试未使用字段（Nit，代码质量）

- **位置**：`crates/meridian-core/src/workers.rs:746-749`（`speed`/`eta`/`exit_status` 初始值永不读）、`:833-834`（`let _ = stdout_task/stderr_task` 只是丢弃句柄，Clippy `let_underscore_future`；实际 EOF 顺序依赖通道关闭，不是这里保证的）；`crates/meridian-core/src/service.rs:167-177`（9 个参数）、`:601`（`&mut Vec`）；`crates/meridian-core/src/tools.rs:395-401`（`Default::default` 后赋值字段）；`crates/meridian-server/tests/http_api.rs:17`（未读 `service` 字段）。
- **场景/影响**：`cargo test` 输出 3 条 `unused_assignments`，`cargo clippy --tests` 额外报 9 条 lib 警告；噪音掩盖真正回归，且 `let _ =` 可能被误读为已等待任务。当前未导致行为错误。
- **证据/验证**：`.scratch/review-cargo-test-core.log`、`.scratch/review-cargo-clippy.log`（均退出 0）；生产 Rust 代码未发现 `unsafe`/`unwrap`/`panic!`（仅 Tauri `main.rs:115 .run(...).expect(...)` 为最终启动失败路径）。
- **修复建议**：改为直接初始化变量/删除无意义赋值；显式 `drop(handle)` 或 `await` 并处理 JoinError；引入 `cargo clippy -- -D warnings` 与 fmt 检查、清理测试警告。

---

## 4. 历史需求对照矩阵

> 状态：✅ 当前实现与文档语义基本一致且有对应证据；⚠️ 已实现但存在边界缺陷/仅静态验证；❌ 与验收语义或核心承诺不符。

| 功能 | 实现位置（代码/测试） | 状态 | 主要缺口（发现 ID） |
| --- | --- | --- | --- |
| 目录浏览、面包屑、搜索、列/网格 | `files.rs:337-420,520-664,666-778`；`Files.tsx`；`README:17` | ✅ | 前导空格路径误命中 L-01；非 UTF8/保留名 L-02；搜索结果内标签点击无效 L-06 |
| 自然排序、类型/时间/大小、文件夹优先 | `files.rs:156-299`；`files.rs` 测试；HTTP 测试 | ✅ | 仅 ASCII 数字自然序（不是拼音本地化排序）；同值回退稳定 |
| 标签规范化/20 个限制/清理字典 | `tags.rs:16-241`；`service_flow.rs:107-176`；`http_api.rs:350-430` | ✅（并发已修） | M-01 已用 `BEGIN IMMEDIATE` 修复并探针复测通过；正式测试仍缺并发用例；外部删除文件后 facets 可能保留陈旧计数（文档只声明移动/重命名不跟随） |
| 标签/作者交集筛选 | `files.rs:547-589`；`service_flow.rs:119-128` | ⚠️ | 作者依赖 source_id 全局唯一，跨站撞号误归属 L-13；外部删除导致陈旧 facet |
| 路径/排序记忆与 legacy 兼容 | `store.ts:57-133`；`files.ts:26-58`；`Files.tsx:84-145` | ✅ | `lanf.*` 与 `meridian.preferences.v1` 双向镜像；legacy 若停留会被每次挂载优先覆盖新 store（边缘迁移风险，未单列） |
| 同页预览：图片/视频/音频/PDF/文本 | `PreviewModal.tsx`；`files.rs:104-154`；`http.rs:437-501` | ⚠️ | 大文本全量拉取 M-07；文本 401 不触发解锁 L-07；缺失文件的预览无明确错误态（仅空白/坏图） |
| Range 206/416、Content-Range/Disposition | `http.rs:365-501,801-846`；`http_api.rs:276-310` | ✅ | 单区间/多区间拒绝/尾缀/边界测试通过；未测 `If-Range`/HEAD 特殊语义，非本需求 |
| 路径边界、符号链接、只读浏览 | `files.rs:15-48,814-905`；`http_api.rs:311-350` | ✅（已披露 TOCTOU） | 已诚实披露 canonicalize→open 的本地 TOCTOU；L-01/L-02 为边界正确性问题，不是已发现逃逸 |
| HTML/SVG 不内联、文本 text/plain、nosniff | `files.rs:67-154,301-330`；`http.rs:443-466` | ✅ | 代码静态确认；测试缺 html/svg/polyglot 具体用例（测试盲区） |
| 解析队列 FIFO/并发 1–3/取消/重试/重启 | `service.rs:689-856`；`workers.rs:152-368`；`workers.rs:110-145`；测试 | ⚠️ | 解析完成瞬间取消的假成功 L-04；单次上限在去重后/无限总量 L-11；正常停机关闭不等待任务（同 H-01 家族） |
| 下载队列并发 1–8/阶段/进度/取消/重试 | `service.rs:966-1123`；`workers.rs:374-950`；`http_api.rs` | ❌ | 取消子进程树 H-01；重试复用坏成品 H-02；取消 vs 归档竞态 M-08；FIFO 平局 L-03；归档错误被吞 M-02/L-19（BEGIN IMMEDIATE 已修主要 DB 竞争） |
| 作者前缀命名、非法字符、UTF-8 字节截断、`%` 转义 | `media.rs:54-61,261-317,294-312`；`media.rs` 测试 | ✅ | 48/120/64 字节预算实现正确并单测；极端 source_id 含非法字符/超 64 字节会与高置信 `[ID]` 识别不一致（边缘）；无 ext 的格式预览显示 `.*` 为近似（未单列） |
| SQLite 元数据档案、格式 JSON、重复解析更新 | `db.rs:18-41,183-205`；`workers.rs:215-260`；`service.rs:1249-1348` | ✅ | `CREATE IF NOT EXISTS` 幂等但 `schema_version` 未用于升级迁移；解析失败前 upsert 也会增 `parsed_count`（统计边缘）；无旧库迁移测试 |
| 下载成功/失败/取消归档、历史解析关联 | `workers.rs:491-565`；`service.rs:1143-1243`；前端 Downloads | ⚠️ | 活跃下载在解析历史显示“历史记录”L-17；历史仅 200 条 L-05；归档并发 M-02/M-08 |
| 清空/移除历史不删文件、档案、标签、file_links | `service.rs:1205-1243`；`service_flow.rs:373-386`；`http_api.rs:669-742` | ✅ | 核心测试覆盖且通过；无文件删除 API。注意清下载历史后解析历史状态变 null 是文档行为 |
| 分级查重（高/中/低/时长明显不同排除）与确认令牌 | `duplicates.rs:81-204,228-392`；`service.rs:881-1034,1036-1123` | ✅（语义） | 高置信/中置信/低置信/时长排除与单测一致；令牌绑定 identity/目录/格式 key/重排序项摘要，状态变化重算，无 TTL、非授权凭证；跨来源 ID 误报 L-13；缓存无限 L-16 |
| 路径记忆跨页面与 legacy 兼容 | `Files.tsx:91-145`；`files.ts:26-58`；`store.ts` | ✅ | 首访以 URL 为准；legacy cookie 优先于 store；无自动化前端测试 |
| 完整性校验阈值与实际扫描 | `workers.rs:862-904`；`tools.rs:426-479`；`README:28`/`ARCH:122-129` | ⚠️ | 阈值/无转码/失败跳过策略与文档一致，且用本机 ffmpeg 核对 `out_time_us` 输出；但**重试坏成品直接复用** H-02；ffmpeg 不可用/扫描失败跳过是披露限制，不是新缺陷；真实 worker+ffmpeg 无自动化测试 |
| 中间件令牌（health 除外）、比较/熵 | `http.rs:200-252,768-771`；`lib.rs:98-99`；Tauri `main.rs:78-99` | ❌（按验收口径） | 可配置时 API 全部校验且常量时间比较，桌面 244 bit 随机；但可选且非回环不强制 M-04，查询参数全方法可传 M-05；文档已披露“可选”，不计为隐蔽漏洞 |
| CORS 白名单 | `http.rs:773-794`；`lib.rs:29-36`；`http_api.rs:187-209` | ✅ | 精确 origin 列表、无 credentials；允许 Any methods/headers 对非凭证 token 模式可接受；未测跨源实际写 CSRF（JSON/CORS 预检约束） |
| CSP/安全响应头 | `http.rs:664-690`；Tauri config | ⚠️ | 无 `unsafe-eval`，脚本 self，nosniff/CSP 只在 index；缺 frame-ancestors/部分 Tauri 显式项 L-09；图片 http: 文档不一致 L-18 |
| 参数化 SQL/LIKE 转义/错误映射 | `service.rs:1261-1290`；各处 `query*.bind`；`http.rs:121-144,149-194` | ⚠️ | 未发现 SQL 注入；提取器错误已统一 JSON（复核），500 仍含 DB/IO 原文 L-08 |
| Tauri 2 能力/命令面/随机 token/资源清单 | `desktop/src-tauri/src/main.rs`；`capabilities/default.json`；`tauri.*.conf.json` | ✅（仅静态） | 仅 main 窗口 `core:default` + 自定义 `get_runtime`，无 fs/shell 插件命令面；244 bit token（ENV 覆盖文档不符 L-18）；Windows 资源目标/祖先搜索路径静态吻合；macOS 未编译验证，Finder PATH 下 ffmpeg/ffprobe 可能找不到（系统依赖，需实测） |
| React Query/SSE/轮询/401 解锁 | `App.tsx`、`api.ts`、`queryClient.ts`、`useServerEvents.ts`、`Downloads.tsx` | ⚠️ | SSE kind 失效映射合理，轮询兜底存在；L-07 二处错误路径；L-16 每卡 3.5s 查重放大；无前端测试覆盖竞态 |
| 空/错/加载、深色、响应式、a11y | 组件 `States.tsx`、`index.css` 多断点/reduced-motion、Radix Modal、README 截图 | ⚠️（静态） | CSS 断点/reduced-motion 存在；L-15 a11y 语义问题；浏览器实际走查/深色对比度未独立重跑 |
| 工程/测试/文档 | 上述测试、Cargo/package scripts、README/docs | ⚠️ | core 23 tests + HTTP 4 pass、tsc 0、clippy 非干净；缺 ffmpeg/ffprobe/子进程/并发/前端测试；QA/PERF 报告死链 L-18；N-01 警告 |

## 5. 值得保留的设计

- **单核心双表面**：业务、状态机、进程与数据库集中在 `meridian-core`，Axum/Tauri 复用；Tauri 仅暴露 `get_runtime`，无多余文件系统/shell 命令，能力面克制。
- **状态领取和确认思路正确**：解析/下载 URL 原子 `UPDATE ... RETURNING` 领取；`start_lock` 内重新查重、校验确认令牌，并在同一事务创建 job + 归档解析，避免重复提交。
- **确认令牌是状态快照而非伪安全控制**：绑定 source/title/uploader/url/duration/目录/格式 key 与排序后的重复项摘要；旧令牌或多任务状态变化确实会失配；设计定位清楚（不走“内容哈希”噱头）。
- **文件边界与安全输出基线认真**：先规范化再 canonicalize + 根前缀检查、跨根 symlink 拒绝、HTML/JS 文本强制 `text/plain`+`<pre>`、SVG/未知附件、nosniff；Range 有单测且行为清晰；CSP 不含 `unsafe-eval`；令牌常量时间比较；桌面 token 用 UUID v4 ×2（244 bit）。
- **恢复/归档模型清晰**：运行任务在 `download_jobs`、终态在 `download_history`，同事务写历史+删除 job+file_links；重启把解析中置错误/排队继续，下载中断明确归档；清历史不删实体有集成测试验证。
- **UI 文案与已知边界总体诚实**：可选令牌警告、无速率限制、TOCTOU、远程缩略图、macOS 未实测、扫描失败跳过校验都有披露；设计系统在响应式/reduced-motion/Radix 焦点管理方面有真实投入。缺的是把这些原则贯彻到边界与并发细节，而不是重写架构。

## 6. 测试盲区与后续建议（按优先级）

### P0（发布前必须）

1. **进程树终止回归**：真实 yt-dlp（或会派生长期子进程的替身）在合并/下载/校验阶段取消、关闭服务、超时，断言子孙全部退出、无文件句柄/写入、历史先取消后不再被改写。覆盖 Windows Job Object 与非 Windows 进程组，并把替代工具的 stdout/stderr 继承场景纳入。
2. **重试修复真实闭环**：用真实 yt-dlp + 本地回环 HTTP 生成完整文件→截断→让真实 ffmpeg 扫出 error→重试→断言完整重新下载并 done；同时覆盖已有同名手动文件、未知 duration、ffmpeg 缺失、取消后残留成品。验证暂存/重命名策略不覆盖或静默复用旧文件。
3. **并发集成测试**：把本轮 scratch 探针固化为正式测试：在真实 WAL SQLite、max 连接 >1 下并发标签新增/删除+20 边界、`PATCH /api/settings` 不同字段、多个下载同时完成/取消/归档+标签写入、`clear_finished_parses` 与 start/retry。断言无 5xx、无丢更新、无“响应 canceled 但历史 done/error”、无卡在非队列状态的任务。M-01/M-03 已修并探针复测通过，但仓库正式 tests 尚未覆盖；M-02 残余与 M-08 仍需先修复。

### P1（下一迭代）

4. **真实 ffmpeg/ffprobe worker 测试**：短于阈值、边界 `max(3s,2%)`、时长未知、扫描非零退出/超时/取消、多音轨/字幕/`-map 0` 失败文件、已存在旧文件；不再把两个媒体工具固定为 `None`（现有 `service_flow.rs`/`http_api.rs` 测试 helper 均禁用）。
5. **Web 前端自动化**：Vitest/RTL + Playwright：错误令牌→锁屏→正确令牌→恢复所有查询；401 由媒体/文本请求触发；DuplicateDialog 二次 409 刷新与关闭时 busy；删除/清空中的按钮防重复；搜索+筛选；长文本预览请求大小/关闭中止；移动端断点、深色对比、键盘/ARIA（axe）。至少补 L-05/06/07/14/15 的回归。
6. **HTTP/安全契约测试**：写接口拒绝查询令牌、`0.0.0.0` 无 token 启动拒绝、data_dir 在 root 内配置拒绝、非法 JSON/Query 的 JSON 错误体、500 不泄露 DB 文案、CSP `frame-ancestors`/Tauri CSP、HEAD/Range 边界；补充 HTML/SVG/文件名含空格/路径大小写测试。
7. **Tauri 实机验证**：Windows 安装包启动、`get_runtime` capability 与 token 不泄露、文件下载/预览、取消后进程清理；macOS 在真实机器执行 `pnpm setup:tools && pnpm build:desktop`，确认 `Contents/Resources/bin/yt-dlp`、可执行位、Finder 启动的 ffmpeg/ffprobe 探测与 PATH 方案（必要时设置环境变量/Bundle 资源）。本报告未验证此平台。

### P2（工程质量）

8. 引入版本化 SQLite 迁移（当前 `schema_version` 只写不读；`CREATE TABLE IF NOT EXISTS` 不能补列），在旧 schema 副本上测试升级与回滚策略。
9. 添加下载队列表单调序号、probe cache LRU/容量、全局队列配额与速率限制（反代或应用层）；对 10k 视频/50k 文件的目录列表/搜索/查重做基准并保留报告。补 L-01/02/03/09/10/11/13/16/17/19。
10. 清理 Clippy/编译器警告并设 `-D warnings` 门禁；按 L-18 同步文档与未提供的 QA/PERF 报告；`setup-tools` 固定版本和校验和。

---

### 附：关键结论的取证文件

- 取消子进程：`.scratch/review-proc-tree.log`（以及 `.scratch/review-probe/src/bin/review-fake-ytdlp.rs`、`.scratch/review-probe/src/bin/review-probe.rs`）
- yt-dlp 复用旧成品：`.scratch/review-repro-ytdlp.log`（脚本 `.scratch/review-repro-ytdlp.mjs`）
- 设置并发探针（当前日志为修复后 120/120 通过；修复前 108/120 丢失的值见 M-03）：`.scratch/review-settings-race.log`
- 标签并发探针（当前日志为修复后 30/30 通过、边界清晰；修复前 30/30 失败的值见 M-01）：`.scratch/review-tag-race.log`
- 路径空白别名与保留名：`.scratch/review-path-probe.log`
- 正式测试/静态检查：`.scratch/review-cargo-test-core.log`、`.scratch/review-cargo-test-server.log`、`.scratch/review-typecheck-web.log`、`.scratch/review-cargo-clippy.log`
- 审阅快照哈希：`.scratch/review-snapshot-sha256.txt`

---

## 7. Lead 修复复核（交付时追加；上文为审阅时点的原始结论）

> 审阅者在报告主体中已自行复核 M-01 / M-03 的修复；以下是 lead 后续完成并测试的全部状态。原始 `.scratch` 日志已复制到 `docs/evidence/review/`，端到端结果在 `docs/evidence/e2e/LEAD-E2E.md`。

| 编号 | 状态 | 交付实现与证据 |
| --- | --- | --- |
| **H-01** 取消不杀后代进程 | **已修复（Windows 实测；Unix 代码未在本机编译/运行）** | `tools::kill_process_tree`：Windows `taskkill /PID <pid> /T /F`（无窗口）后 `child.kill`/有界 `wait`；Unix `process_group(0)` + `kill -KILL -<pid>`。下载取消/关闭与解析取消/超时统一调用。新增 `cancel_download_terminates_spawned_grandchild_process`（fake yt-dlp 派生子进程每 60ms 写心跳）：取消后历史 `canceled`，心跳停止推进，无临时文件；core 11 项服务流通过。限制：未在真实 yt-dlp+ffmpeg 合并阶段人工触发取消；Unix 分支不在 Windows 上执行 |
| **H-02** 重试复用损坏成品 | **已修复（真实 yt-dlp 与真实 ffmpeg 端到端实测）** | 每次下载写入任务唯一私有暂存 `.meridian-tmp-{job.id}.%(ext)s`；完成后选最终名：先 `hard_link`（不覆盖，失败回退 `rename`），同名则 ` (2)`、` (3)`…；取消/失败清理暂存。真实 yt-dlp 对本地 `clip.mp4`：保留旧 `clip [clip].mp4`（16 B 哨兵），新文件 `clip [clip] (2).mp4` 1,467,473 B `done`，无临时残留。真实 ffmpeg 截断夹具：首轮 error 保留 240,197 B 且提示实际可读约 2.5 秒 / 解析 6.5 秒；替换完整 4.0s 输入后重试带重复 token 成功生成 ` (2).mp4` 400,329 B。自动化测试 `existing_final_file_is_preserved_and_new_download_gets_suffix` 通过 |
| **M-01** 标签并发写锁错误 | **已修复并测** | `BEGIN IMMEDIATE`（标签 add/remove）；并发测试 20 轮双文件同名标签全过；24 路争抢 20 上限 = 20 成功 / 4 明确 BadRequest / 0 数据库错误。审阅者探针重建后 30/30 通过 |
| **M-02** 归档事务 / 吞错误 | **大部分修复，保留边界** | `archive_job` 改 `BEGIN IMMEDIATE`；新增 `archive_job_retry`（最多 5 次指数退避，失败写 error 日志），`run_download` 与完成/失败路径统一调用；不再静默丢弃。残留：若 SQLite 持续不可用超过重试窗口，活动行仍只能等服务重启恢复回收；未实现周期性孤儿回收 |
| **M-03** 设置并发丢更新 | **已修复并测** | `settings_lock` + `BEGIN IMMEDIATE` 事务；审阅者探针 120/120 通过；新增 core 测试 12 轮并发部分更新均保留 |
| **M-04** 非回环无令牌可启动 | **已修复** | `spawn_server` 在 bind 前检查：host 非 loopback（含 localhost/127.0.0.0/8/::1 以外）且无 token → 直接 Err；`http_api` 测 `0.0.0.0`+无 token 被拒。桌面 `ServerOptions::embedded` 恒带 token。限制：仍不校验弱 token 长度/熵，`MERIDIAN_TOKEN` 可显式覆盖随机 token（文档已更正） |
| **M-05** 查询令牌可用于写接口 | **已修复** | `require_token` 仅允许 `GET /api/files/raw` 与 `GET /api/events` 使用 `?token=`；JSON API 与所有写方法必须 header。`http_api` 断言 `/api/files?token=`、`PATCH /api/settings?token=` 均 401，媒体 query 200，`X-Meridian-Token` 200。前端原本仅在媒体/SSE URL 带 query token |
| **M-06** 数据目录可在共享根内 | **已修复** | `AppService::new` canonicalize 后拒绝 `data_dir.starts_with(root)`；CLI 未指定时默认 `%LOCALAPPDATA%\\Meridian\\data`（或 XDG/home 用户数据目录），不再 `./data`；Settings 文案改为「启动时已校验不在共享根目录内」。新增 `data_directory_inside_share_is_rejected` 通过；README/API 同步 |
| **M-07** 文本预览整文件拉取 | **已修复（需浏览器复测）** | `PreviewModal` 文本请求带 `Range: bytes=0-1299999`（最多约 1.3MB，足够 300k 4字节码点）、`AbortSignal` 绑定 React Query、关闭/切换时 `cancelQueries`、416 当空文件、401 派发 unauthorized、gcTime 60s。typecheck/build 通过；最终 Playwright 手工走查确认文本预览正常 |
| **M-08** 取消与 done/error 竞态 | **已修复（核心）；极窄窗口残余可接受** | `archive_job` 在 `BEGIN IMMEDIATE` 内检查当前行：若已是 `canceled` 而请求归档 done/error，则回滚返回 `false`；`run_download_inner` 在最终提交前检查 token、归档返回 false 时返回 Canceled 由外层归档为 canceled。若取消恰在文件已提升为最终名之后落地，可能留下未入库的成品文件，但数据库/接口状态保持 canceled 一致，不再把已接受取消记成 done；未专门做屏障单测 |
| **L-01** 路径被 trim | **已修复** | `normalize_rel` 不再 trim 首尾空白；单测更新为保留 `" a/b/c "`；前端/服务自身路径均传规范化字符串 |
| **L-02** 保留名/结尾点目录 | **已修复（下载目录）** | `validate_directory_component` 拒绝 Windows 保留设备名、结尾点/空格、`< > : " | ? *` 与控制字符；`ensure_directory` 与 `normalize_download_dir` 调用。未改变已有文件浏览对特殊名字的读取；未新增跨平台文件名测试 |
| **L-04** cancel_parse 忽略行数 | **已修复** | 检查 `rows_affected == 0` 返回 409 conflict；原有解析取消/重试测试通过 |
| **L-06** 搜索中点击标签/作者无效果 | **已修复** | `Files.tsx` 点击标签胶囊/作者按钮时同时清除 `q`，退出搜索并应用筛选；typecheck 通过 |
| **L-07** 预览/桌面初始化错误路径 | **已修复** | PreviewModal 401 派发全局解锁事件（见 M-07）；`initRuntime` 在 Tauri `invoke` 失败时重新抛出，由 `main.tsx` 显示启动失败卡片，不再静默降级浏览器模式 |
| **L-08** 错误结构/500 泄露内部细节 | **已修复** | `ApiQuery`/`ApiJson` 统一 JSON 错误；`ApiError` 对 Io/Database/Json 只回 `internal_error` + 通用中文消息，详细错误仅 `tracing::error!` 记录；`http_api` 测 malformed query/JSON |
| **L-09** CSP 缺 frame-ancestors | **已修复** | Axum `APP_CSP` 增加 `frame-ancestors 'none'`；Tauri CSP 增加 `object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`；http_api 断言 frame-ancestors。`img-src http:` 保留用于局域网封面，文档明确 |
| **L-11** 输入上限可被重复 URL 绕过 | **已修复（单次请求）** | `enqueue_parses` 先检查原始 `urls.len() > 30`，去重改 `HashSet`（O(n)）；未增加全局队列配额/速率限制（仍为已披露限制） |
| **L-14** DownloadJobCard 终态显示错 | **已修复** | 增加 canceled/error/done 分支文案/tone，终态隐藏取消按钮与进度条 |
| **L-17** 历史解析显示不出进行中下载 | **已修复** | `parse_history` 同时 `LEFT JOIN download_jobs`，`COALESCE(h.status, j.status)` / error；前端 queued/downloading/processing/verifying 分别展示「下载排队中/下载中/合并处理中/校验中」，历史已清理显示「下载记录已清理」 |
| **N-01** 3 条 unused_assignments / 测试字段警告 | **已修复（Rust 警告）** | `workers.rs` 的 speed/eta/exit_status 改为按路径赋值；core/server 测试编译警告 0；未全面跑 clippy `-D warnings` |
| **L-03** 同毫秒下载 FIFO 随机 tie-break | **未修** | 接受为低风险；下载仍按 `created_at ASC, id ASC`，未加 queue_seq |
| **L-05** 历史 UI 固定 200 条无分页 | **未修** | 已知限制；API 最多 500 条/次，仍只取最近 200 |
| **L-10** setup-tools 无校验和/版本锁定 | **未修** | 仍下载 upstream latest；`resources/bin/README.md` 记录来源与许可证，后续应 pin SHA-256 |
| **L-12** yt-dlp 入口可访问回环/内网（SSRF 面） | **未修，文档边界** | 解析=服务端代任意 http(s) URL 抓取；仅在受信个人/局域网并持有令牌时使用；未加网络隔离/目标过滤 |
| **L-13** source_id 跨站点撞号误判 | **未修** | 高置信仍按文件名 `[source_id]`；已知边界，跨 extractor 数字 ID 可能误报，后续在链接/文件名加入来源命名空间 |
| **L-15** a11y 语义 | **未修** | 表格角色、目录选择 role=listitem、combobox aria-activedescendant 等留待可访问性专项 |
| **L-16 / 性能 P0–P2** 全量富化、probe_cache、压缩、拆包 | **未优化** | 详见 `docs/PERFORMANCE-REPORT.md` 的 Lead 修复说明；性能数字是修复前基线 |

**复核结论**：两个 High 与所有影响安全基线/核心一致性的 Medium 已在交付前修复或明确缓解；未修复项均为已文档化的边界、低风险或后续性能/可访问性改进，不再宣称「全部能力零缺陷」。最终门禁：core 17 单元 + 11 流、server lib 2、http_api 4、typecheck/build 全过；真实 yt-dlp 下载、真实 ffmpeg 截断判定与重试端到端通过（详见 `docs/evidence/e2e/LEAD-E2E.md`）。
