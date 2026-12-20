# Meridian QA 报告

> 报告日期：2026-12-18（Asia/Shanghai）  
> 被测工作区：`D:\workpalce\meridian`  
> 证据快照：`.scratch/qa-logs/`（业务套件完成于本地时间 21:47–21:55）  
> 结论摘要：**核心业务可发布（带条件）**。业务套件 146 条结果中 144 PASS、1 FAIL（FILES-16，低）、1 BLOCKED（SEC-13b，Windows 符号链接权限）；另有 Rust 测试 27 项全部通过。未发现已确认的高 / 中危功能缺陷，但仍有明确的未验证边界。

## 0. 角色分工与证据边界

本报告必须区分三部分工作，避免把不同来源的证据混为一谈：

| 角色 | 实际完成的工作 | 本报告如何处理 |
| --- | --- | --- |
| 前一位 QA 代理 | 实际编写并执行 Rust 测试、HTTP API 测试、三组独立业务套件（A / B / REAL），留下结果 JSON、控制台日志、服务端日志与辅助快照 | 本报告的全部自动化统计均来自这些既有产物 |
| 本报告整理者（`qa-finish`） | **只读**检查已有证据并撰写本报告；没有重跑任何测试，没有修改源码 / demo 数据，没有操作 CUA，也没有补写或执行 UI 自动化 | 不把整理者的阅读行为写成测试执行 |
| lead | 另行完成 Chromium 手动 Playwright 界面走查，并留存 `docs/screenshots/` 截图 | 单独列在「UI 走查」；**不冒充**前一位 QA 代理或本整理者执行，也不当作 UI E2E 自动化结果 |

**证据范围**：仅使用 `.scratch/qa-logs/`、`.scratch/qa-scripts/`、`docs/screenshots/` 及项目文档 `README.md`、`docs/ARCHITECTURE.md`、`docs/API.md`。本报告不引用性能、审阅等其他任务的产物，也不以架构文档中的设计描述替代动态测试结果。

## 1. 总体摘要

| 统计口径 | 总数 | 通过 | 失败 | 阻塞 | 说明 |
| --- | ---: | ---: | ---: | ---: | --- |
| QA Suite A | 65 | 63 | 1 | 1 | 安全、文件 / 标签 / 筛选、解析基础、SSE |
| QA Suite B | 71 | 71 | 0 | 0 | 解析队列、查重、下载 / 取消 / 并发、历史、资料库、设置 |
| QA Suite REAL | 10 | 10 | 0 | 0 | 真实 yt-dlp 2026.12.12 + ffmpeg / ffprobe 9.1，本地静态 HTTP MP4 |
| **业务套件合计（A+B+REAL）** | **146** | **144** | **1** | **1** | 一行是一个用例场景，部分行内含多个断言或请求 |
| Rust `meridian-core` | 23 | 23 | 0 | 0 | 17 单元 + 6 流程；另有 0 项的 fake bin / doctest |
| Rust `meridian-server --test http_api` | 4 | 4 | 0 | 0 | 首次因默认 target 的 exe 被占用未跑起来；隔离 target 后全部通过 |
| **自动化记录合计（业务行 + Rust 测试项）** | **173** | **171** | **1** | **1** | 不同层级分别统计后再相加，不把 Rust 测试算进 146 条业务行 |

唯一 **FAIL**：`FILES-16`，`GET /api/files/search` 缺少必填 `q` 时返回 400 纯文本，而非统一 JSON 错误结构，严重度低。  
唯一 **BLOCKED**：`SEC-13b`，测试机无权创建根外文件符号链接（Node `EPERM`），该项断言没有执行；这是**未验证项**，不是已确认漏洞。

## 2. 环境、方法与测试资产

### 2.1 被测服务与隔离端口

三组业务套件均由 `qa-lib.cjs` 启动 **release 服务** `target/release/meridian-server.exe`，仅监听 `127.0.0.1`，使用各自独立的共享根、数据目录和端口；启动参数包含 `--root`、`--data-dir`、`--host 127.0.0.1`、`--port`、`--yt-dlp`、`--parse-concurrency`，A / B 另带 `--token`。每套开始前仅重置 `.scratch/qa-*` 下的专属目录，不触碰源码或 demo 数据。

| 套件 | 端口 | 共享根 / 数据目录 | 服务端工具与关键参数 | 依据 |
| --- | ---: | --- | --- | --- |
| A | 8801 | `.scratch/qa-share` / `.scratch/qa-data` | fake yt-dlp；`--parse-concurrency 2`；令牌启用；额外 `--cors-origin http://127.0.0.1:8898`；fake 解析延迟 450 ms、下载延迟 1200 ms | [qa-suite-a-server.log](evidence/qa/logs/qa-suite-a-server.log)、[qa-suite-a.cjs](evidence/qa/scripts/qa-suite-a.cjs) |
| B | 8806 | `.scratch/qa-share-b` / `.scratch/qa-data-b` | fake yt-dlp；`--parse-concurrency 1`；令牌启用；fake 解析延迟 300 ms、下载延迟 1200 ms | [qa-suite-b-server.log](evidence/qa/logs/qa-suite-b-server.log)、[qa-suite-b.cjs](evidence/qa/scripts/qa-suite-b.cjs) |
| REAL | 8807 | `.scratch/qa-share-real` / `.scratch/qa-data-real` | **真实** `resources/bin/yt-dlp.exe` 2026.12.12；ffmpeg / ffprobe 9.1；`--parse-concurrency 1`；未启用令牌；fake 相关环境变量清空 | [qa-suite-real-server.log](evidence/qa/logs/qa-suite-real-server.log)、[qa-suite-real.cjs](evidence/qa/scripts/qa-suite-real.cjs) |

说明：

- A / B / REAL 使用三个互不相同的业务端口；REAL 的真实媒体源另由本机静态服务 `http://127.0.0.1:8899/real-test/clip.mp4` 提供（由 lead 提供），不与业务 API 端口混用。
- `qa-suite-b.cjs` 文件头注释写的是「port 8802」，但脚本实际常量、`startServer` 调用、B 的服务端日志与结果均对应 **8806**；以实际运行值 8806 为准。`.scratch/qa-logs/qa-debug*.log` 是早期调试服务的启动记录，不计入正式结果。
- A / B 的令牌是测试用固定令牌，仅用于验证鉴权路径，不是生产凭据；REAL 关闭令牌，因此真实流程结果不能用于证明鉴权行为。

### 2.2 工具、替身与测试数据

- **release 服务**：`target/release/meridian-server.exe`，由 `startServer` 直接 `spawn`，启动前轮询 `/api/health` 并用 `/api/system` 核对 `shareRoot` / `dataDir` 确属本次进程，避免同端口其他服务串扰。
- **fake yt-dlp**：`target/debug/meridian-fake-ytdlp.exe`（`meridian-core` 的可测试替身）。通过 `FAKE_YTDLP_PARSE_DELAY_MS`、`FAKE_YTDLP_DOWNLOAD_DELAY_MS`、`FAKE_YTDLP_PARSE_FAIL`、`FAKE_YTDLP_DOWNLOAD_FAIL` 等环境变量模拟延迟、成功、失败、无时长、播放列表拒绝等；A / B 的所有队列时序、并发、取消、查重和归档均在此替身下完成。
- **真实工具链**：`resources/bin/yt-dlp.exe` 版本 **2026.12.12**，`ffmpeg` 与 `ffprobe` 版本 **9.1**（REAL-01 由 `/api/system` 探测确认，路径不是 fake）。真实 yt-dlp 使用 generic 提取器解析本机静态 HTTP 直链 MP4；独立进程 `ffprobe.exe` 用于核对产物。
- **真实素材**：`.scratch/real-test/clip.mp4`，ffprobe 确认 4.000 秒、1280×720 H.264 视频 + AAC 音频、大小 **1,467,473 字节**，SHA-256 `e59cb0e8709fa7fb6d90a839c815116854da21bb25f992f8196c256815423f39`（REAL-02）。
- **fixture 树**（[qa-fixtures.cjs](evidence/qa/scripts/qa-fixtures.cjs)）：每个套件重建独立 QA 共享根，包含 `Downloads`、`Docs`、`Media`、`预览`、`deep/1..8/9` 等目录；根文件覆盖确定性大小 / mtime / 扩展名（`file1.txt`、`file2.txt`、`file3.txt`、`file10.txt`、中文名 `报告 2026.txt`、`range.bin` 1024 字节、`empty.bin`、`archive.zip`、`unsafe.html`、`vector.svg`、`script.js`、`程序.exe`、`image.png`、`clip.mp4`、`doc.pdf` 等）。预览目录放入真实 4 秒 MP4、真实 PNG、文本、最小 PDF、恶意 HTML / SVG 的副本；`deep` 在深度 1–8 放 `needle-depth-*.txt`，深度 9 放不应被搜到的文件。
- **下载 / 查重 fixture**：`Downloads` 预置高置信同源文件 `Old Cut [alpha1].mp4`、`完全不同标题 [ALPHA1].mp4`；中置信 `Demo clip beta.mp4`、`Meridian Demo - Demo clip beta [clip].mp4`、`Meridian Demo - Demo clip gamma.mp4`（真实 95 秒短片）；排除项 `Demo clip epsilon.mp4`（同名但实际 4 秒）；低置信 `Demo clip no-duration.mp4`、损坏 / 非媒体的 `Demo clip delta.mp4`；以及应忽略的 `.part` 临时文件和子目录内文件。另准备 `.scratch/qa-outside-secret.txt`、`.scratch/qa-outside-dir/` 作为根外越界目标。
- **测试资产位置**：业务脚本与公共库在 [.scratch/qa-scripts/](evidence/qa/scripts/)：`qa-suite-a.cjs`、`qa-suite-b.cjs`、`qa-suite-real.cjs`、`qa-lib.cjs`、`qa-fixtures.cjs`。它们是 QA-only，不被产品导入。

### 2.3 方法与证据可信度

- 三组套件通过 Node `fetch` 直接调用 HTTP API、轮询状态并落盘结果；结果文件由 `makeRecorder` 生成 `{summary, rows:[{id,area,scenario,expected,actual,status,evidence}]}`。**结果 JSON 是统计与断言的权威来源**，控制台日志是同一批断言的逐行镜像，便于读取细节。
- Rust 日志为 PowerShell 重定向产生的 UTF-16LE 文本；`core-tests.log` 显示实际运行数量，`http-api-tests-isolated-target.log` 显示隔离 target 的编译与测试结果。控制台里 PowerShell 把 cargo 的 stderr 警告包装成 `NativeCommandError`，属于日志呈现噪声，不是测试断言失败。
- **耗时口径**：业务套件没有独立 start 字段，报告中的耗时是「服务端启动日志落盘时间 → 结果文件落盘时间」的近似墙钟差，不是 harness 内部精确计时，也不是性能基准。Rust 耗时取自 cargo 日志的测试二进制自报时间。
- 辅助快照（均来自同一批实际执行）：[qa-a-symlinks.json](evidence/qa/logs/qa-a-symlinks.json)、[qa-b-duplicate-reports.json](evidence/qa/logs/qa-b-duplicate-reports.json)、[qa-b-concurrency.json](evidence/qa/logs/qa-b-concurrency.json)、[qa-b-dirsafety.json](evidence/qa/logs/qa-b-dirsafety.json)、[qa-b-alpha1-job.json](evidence/qa/logs/qa-b-alpha1-job.json)、[qa-real-parse-info.json](evidence/qa/logs/qa-real-parse-info.json)、[qa-real-download-history.json](evidence/qa/logs/qa-real-download-history.json)，以及未在正文逐项引用的 `qa-b-overview.json`、`qa-b-library-samples.json`。

### 2.4 局限与不能外推的边界

1. **Windows 单机、本地回环环境**：未验证局域网真实网卡、TLS 反向代理、多客户端、断电 / 崩溃、杀进程等场景；未验证 macOS 或 Linux 行为。
2. **大部分业务规则由 fake yt-dlp 驱动**：延迟、失败、进度、产物均为受控替身行为。fake 日志中的「版本」是进度模板样式字符串，部分任务 `downloadedBytes=1,000,000` 而最终 `fileSize` 仅 68 / 71 字节，说明其进度字节是合成值，不能据此判断真实下载进度、吞吐或网络健壮性。真实工具只跑通了一条本机直链 MP4 的成功路径。
3. **真实外网站点未测**：未访问 YouTube、Bilibili 等外网，也未覆盖登录 Cookie、站点提取器变化、限流、防盗链、远程封面 / 缩略图、网络中断、IPv6、代理等。真实工具覆盖仅限 `generic` 提取器 + 本机静态 HTTP MP4。
4. **真实截断检测未验证**：真实直链解析得到 `durationSecs=null`，REAL-09 明确记录按设计跳过 ffmpeg 完整性扫描。因此本轮只证明了 ffmpeg / ffprobe 可用、正常真实下载产物可读且哈希一致，**没有证明截断 / 不完整文件会被判为 error**。现有 Rust / HTTP 日志名称中也未见直接覆盖该判定的用例。
5. **符号链接覆盖不完整**：目录 junction 已测（SEC-13a），根外文件符号链接因 `EPERM` 未创建（SEC-13b）。不能把 junction 的结果自动等同于文件 symlink 已实测；其他测试也未提供该路径的替代证据。
6. **UI / 桌面端未自动化**：`.scratch/qa-screens` 为空；没有本代理执行的 UI E2E、可访问性、视觉回归、移动端或 Tauri WebView 自动化结果。lead 的手动走查截图是独立证据，不等价于自动化断言。
7. **不是穷尽式安全审计或性能 / 压测**：安全断言覆盖了令牌、CORS、路径穿越、Range、内容处置、静态托管、错误结构等明确场景；未做模糊测试、速率限制 / 爆破测试、多用户权限、TOCTOU 实测或长期稳定性测试。耗时仅作记录，不用于容量结论。

## 3. 自动化测试汇总

### 3.1 Rust `meridian-core`（[core-tests.log](evidence/qa/logs/core-tests.log)）

日志开头解码后显示 `Finished test profile [unoptimized + debuginfo] target(s) in 0.52s`，随后各测试二进制实际运行：

| 二进制 / 阶段 | 运行数 | 通过 | 失败 | 日志自报耗时 | 内容 |
| --- | ---: | ---: | ---: | ---: | --- |
| `unittests src\lib.rs` | 17 | 17 | 0 | 0.13s | DB 迁移幂等与默认值、查重标题规范化、作者前缀 / 清洗 / UTF-8 截断、播放列表拒绝、格式预设、标签规范化、工具错误行、自然排序、文件类型 / 内容类型、路径穿越与绝对路径拒绝、目录优先排序等 |
| `unittests src\bin\meridian-fake-ytdlp.rs` | 0 | 0 | 0 | 0.00s | fake 工具无可执行单元测试 |
| `tests\service_flow.rs` | 6 | 6 | 0 | 3.10s | `parse_queue_is_serial_cancellable_persistent_and_retryable`、`active_queue_same_source_triggers_high_confidence_duplicate`、`download_duplicate_confirmation_archive_and_file_links`、`failed_download_is_archived_and_does_not_block_later_jobs`、`files_tags_filters_sorting_and_search`、`restart_recovers_queued_parses_and_interrupted_jobs` 全部 ok |
| `Doc-tests meridian_core` | 0 | 0 | 0 | 0.00s | 无文档测试 |
| **合计** | **23** | **23** | **0** | — | 编译阶段 0.52s；实际测试二进制自报耗时合计约 3.23s |

日志另有 3 条 `unused_assignments` 警告（`workers.rs` 的 `speed` / `eta` / `exit_status`），以及测试代码 `service` 字段 `dead_code` 警告；均未导致失败，详见 5.3。

### 3.2 Rust HTTP API（[首次失败日志](evidence/qa/logs/http-api-tests.log) / [隔离 target 成功日志](evidence/qa/logs/http-api-tests-isolated-target.log)）

- **首次执行**：`cargo test -p meridian-server --test http_api` 使用默认 `target/`。日志先出现 `Blocking waiting for file lock on package cache`，编译后报 `error: failed to remove file D:\workpalce\meridian\target\debug\meridian-server.exe`，`Caused by: 拒绝访问。 (os error 5)`。结合当时仍有 debug 服务占用该 exe 的上下文，这是**构建产物被锁导致 cargo 未能完成测试二进制构建 / 替换**，不是测试断言失败；该次没有产生 `running 4 tests` 结果，不计为 0/4 FAIL。日志中的 `NativeCommandError` 是 PowerShell 对 cargo stderr 警告的包装。
- **隔离重跑**：将 `CARGO_TARGET_DIR` 设为 `.scratch/qa-target`，避开被占用的默认 target。日志显示从依赖开始重新编译，`Finished test profile [unoptimized + debuginfo] target(s) in 1m 22s`，运行 4 个测试全部 ok，`4 passed; 0 failed; 0 ignored; finished in 1.15s`：
  - `file_browsing_range_downloads_tags_and_traversal_are_safe`
  - `parse_download_duplicate_confirm_history_and_links_over_http`
  - `parse_errors_can_be_retried_removed_and_cleared_over_http`
  - `token_auth_cors_and_embedded_spa_work`
- **原因归纳**：默认 target 的 debug 服务锁住 exe，导致首次无法完成测试；隔离 target 从零构建成功，4/4 通过。这是环境 / 工具占用问题，不构成产品缺陷，但说明并行开发服务与 cargo 测试共用默认 target 会互相干扰。

### 3.3 业务套件 A / B / REAL

| 套件 | 结果文件（权威） | 控制台镜像 | 用例数 | 通过 | 失败 | 阻塞 | 近似耗时 | 完成时间（本地） |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| A | [qa-suite-a-results.json](evidence/qa/logs/qa-suite-a-results.json) | [qa-suite-a-console.log](evidence/qa/logs/qa-suite-a-console.log) | 65 | 63 | 1 | 1 | ≈5.1s | 2026-12-18 21:47:13 |
| B | [qa-suite-b-results.json](evidence/qa/logs/qa-suite-b-results.json) | [qa-suite-b-console.log](evidence/qa/logs/qa-suite-b-console.log) | 71 | 71 | 0 | 0 | ≈29.4s | 2026-12-18 21:55:16 |
| REAL | [qa-suite-real-results.json](evidence/qa/logs/qa-suite-real-results.json) | [qa-suite-real-console.log](evidence/qa/logs/qa-suite-real-console.log) | 10 | 10 | 0 | 0 | ≈4.8s | 2026-12-18 21:55:55 |
| **合计** | — | — | **146** | **144** | **1** | **1** | ≈39.3s | — |

耗时口径为 2.3 所述的文件时间差近似值；B 较慢主要因为 1 个解析 worker 串行处理大量 300 ms 延迟任务、下载替身每个约 1.2 s 并伴随轮询等待，不是性能测试结论。A / B 均成功启动并正常停止（控制台末尾 `stopped` 记录 `exited=true`）。

## 4. 业务矩阵

### 4.1 各套件覆盖领域与数量（按结果 JSON 的 `area` 统计）

**Suite A — 65 条：安全 26、文件 35、解析 3、实时刷新 1。**

| 领域（area 前缀） | 数量 | 通过 / 失败 / 阻塞 | 细分 area |
| --- | ---: | --- | --- |
| 安全 | 26 | 25 / 0 / 1 | 鉴权 3、静态托管 2、CORS 4、路径穿越 2、文件边界 1、符号链接 2（1 PASS + 1 BLOCKED）、错误响应 1、流媒体 5、内容处置 6 |
| 文件 | 35 | 34 / 1 / 0 | 标签 10、排序 9、筛选 9、搜索 5（4 PASS + FILES-16 FAIL）、列表 1、浏览 1 |
| 解析 | 3 | 3 / 0 / 0 | 入队 1、元数据 2 |
| 实时刷新 | 1 | 1 / 0 / 0 | SSE 1 |

**Suite B — 71 条：解析 20、下载 17、查重 13、历史 9、资料库 6、设置 5、总览 1。**

| 领域（area 前缀） | 数量 | 细分 area |
| --- | ---: | --- |
| 解析 | 20 | 批量入队 1、队列 2、去重 3、输入校验 1、输入上限 1、移除清理 2、取消 1、重试 3、列表排序 1、失败隔离 1、播放列表 1、清理 2、批量 1 |
| 下载 | 17 | 确认入队 2、归档 1、并发 2、同源与不同源 1、取消 1、取消边界 1、历史重试 3、失败归档 1、历史失败重试 1、保存目录边界 1、参数校验 1、目录创建与格式 1、中置信确认 1 |
| 查重 | 13 | 高置信 1、稳定性与只读 1、只读 1、中置信 2、排除 1、低置信 2、忽略非终态与非媒体 1、只读汇总 1、确认令牌 2、队列同源 1 |
| 历史 | 9 | 列表 1、解析关联 1、清空下载历史 1、清空解析历史 1、清空后重新下载 1、清空后状态 1、单条移除 1、移除边界 1、清空后恢复 1 |
| 资料库 | 6 | 档案 1、搜索 1、筛选 1、分面 1、分页 1、重复解析计数 1 |
| 设置 | 5 | 默认值 1、校验 4 |
| 总览 | 1 | 聚合 1 |

**Suite REAL — 10 条，每项 area 各 1：** 真实工具/环境、真实媒体/素材、真实解析/入队、真实解析/元数据、真实下载/目录只读检查、真实下载/入队、真实下载/完成、真实下载/独立媒体验证、真实下载/完整性校验适用范围、真实下载/文件可读。全部 PASS。

### 4.2 代表性用例结果（40 条）

以下从三份结果 JSON 中挑选 40 条关键结果（含全部 2 条非 PASS），其余通过项在 4.3 归纳。表中数值均为对应 `actual` 的摘要，未改写结论。

| 用例 | 场景 | 关键实测结果 | 状态 |
| --- | --- | --- | --- |
| SEC-01 | 健康检查免令牌，受保护 API 需鉴权 | `health=200 status=ok`；`/api/system`、`/api/files`、`/api/downloads`、`/api/overview`、`/api/settings`、`/api/library`、`/api/parse-items`、`/api/history/downloads`、`/api/events` 无令牌全部 401 | PASS |
| SEC-06 | CORS 精确白名单预检 | 默认 `http://localhost:1420`、`http://127.0.0.1:1420` 与显式 `--cors-origin http://127.0.0.1:8898` 的 OPTIONS 均 200，ACAO 精确回显对应 origin | PASS |
| SEC-08 | 非白名单 origin 不放行 | `evil.example`、演示源 `http://127.0.0.1:8899`、前缀相似 `http://localhost:1420.evil.example`、`null`：预检与 GET 均 200 但 ACAO 为空（无 `*`、无 credentials） | PASS |
| SEC-10 | 路径穿越 / 绝对路径 / 盘符 / UNC / NTFS 流后缀 | `../qa-outside-secret.txt`、`..\` 变体、`Docs/../../…`、`/etc/passwd`、`C:/Windows/win.ini`、`C:\Windows\win.ini`、`\\server\share\file`、`Docs/notes.md::$DATA` 在 list / raw / tags / search 全部 403 `forbidden` | PASS |
| SEC-13a | 指向根外的目录 junction | `raw=403/forbidden`、列该链接 403、根列表 `rootListed=false`、搜索泄漏 0 条、打标签 403 | PASS |
| SEC-13b | 指向根外的文件符号链接被阻断 | **未执行断言**：`fs.symlinkSync` 创建 `qa-share/link-out.txt → qa-outside-secret.txt` 报 `EPERM: operation not permitted`；`link-out.txt=false`，目录 junction `link-out-dir=true` | **BLOCKED** |
| SEC-21 | 恶意 HTML / JS 不作可执行内容返回 | HTML、JS 均 200，`Content-Type: text/plain; charset=utf-8`，带 `nosniff`；HTML 为 inline 但不可作为脚本执行 | PASS |
| FILES-02 | 自然排序、英文不区分大小写、目录优先 | `name-asc` 得到 `file1.txt, file2.txt, file3.txt, file10.txt`；`dirsFirst=true`，目录顺序 `deep, Docs, Downloads, Media, 预览` | PASS |
| FILES-16 | 缺少必填 `q` 的搜索 400 遵循统一 JSON 错误 | 实际 400，但 `Content-Type: text/plain; charset=utf-8`，正文 ``Failed to deserialize query string: missing field `q` ``；期望 `application/json` 的 `{code:"bad_request",message,details}` | **FAIL** |
| PARSE-B02 | 解析队列串行与 FIFO | 1 个 worker 下采样 22 次 `maxParsing=1`；q1→q2→q3→q4 的 started / finished 时间依次衔接，`ordered=true/true/true` | PASS |
| PARSE-B10 | 取消 parsing 中与 queued 任务 | 两者均 200 → `canceled`；450 ms 后 a、b 为 canceled 且 `info=null`；后续 c 不被阻塞，最终 `ready` | PASS |
| PARSE-B14 | 单条解析失败隔离 | `parse-fail=error`，错误可读 `ERROR: [demo] This link cannot be parsed`；之后 `after-fail=ready/after-fail-1` | PASS |
| TAG-01 | 标签规范化与幂等 | NFKC、去首尾 `#`、合并空白（含全角空格）；首次与再次添加均 200 且返回 `["旅行 计划"]` | PASS |
| FILTER-07 | 作者 + 标签取交集 | 仅标签 `精选` 得 2 条；再加作者条件后仅 `Old Cut [alpha1].mp4`；其他作者得 0 且 `filtered=true` | PASS |
| SET-02 | 并发下载数只接受 1–8 | 0、9、100 均 400 `bad_request`，拒绝后已存值仍为 3（未改变设置） | PASS |
| SET-04 | 默认下载目录越界 / 非法拒绝 | 空 400；`../escape`、`..\escape`、`/abs`、`C:/temp`、`C:\temp` 403；含 NUL 400；9 层 400；拒绝后设置仍为 `{maxConcurrentDownloads:1, defaultDownloadDir:"Downloads"}` | PASS |
| DUP-01 | 高置信：文件名中的同源 `[ID]` | `Old Cut [alpha1].mp4` 与 `完全不同标题 [ALPHA1].mp4` 均判 `high / filename_source_id`；`checkedFiles=8`、`probeAvailable=true`；标题不同、大小写不同、时长不同仍由来源 ID 命中 | PASS |
| DUP-04 | 中置信：标题 + ffprobe 时长吻合 | `Demo clip beta.mp4` 与 `Meridian Demo - Demo clip beta [clip].mp4` 均 `medium / title_and_duration`；实际 95.0s / 解析 95.0s（短片容差 1s） | PASS |
| DUP-06 | 同名但时长明显不同应排除 | `Demo clip epsilon.mp4` 实际 4s、解析 95s，超容差；报告 `items=[]`、`highestConfidence=null`，`checkedFiles=8`、`probeAvailable=true` | PASS |
| DUP-07 | 低置信：解析时长未知 | `Demo clip no-duration.mp4` 判 `low / title_only`；报告记录实际 `durationSecs=4`、`expectedDurationSecs=null`，即使 ffprobe 可读仍保守提示人工核对 | PASS |
| DUP-11 | 缺令牌 / 篡改令牌不得开始下载 | 无令牌、篡改令牌、伪造令牌均 409 `duplicate_detected`；`active=0`、`histTotal=0`、解析仍 `ready`；`detailsTokenSame=true`，未创建 job / 未归档 / 未下载 | PASS |
| DUP-12 | 确认令牌绑定当前重复项状态 | 新增一个同名来源文件后旧令牌失效：409 `duplicate_detected`，新报告 `freshItems=3`、`includesNew=true`、`tokenChanged=true` | PASS |
| DL-01 | 并发上限 = 1 | 4 个已确认任务 start 均 200；`activeBeforePatch=1`、`maxBefore=1`，其余 queued | PASS |
| DL-02 | 运行中 1 → 2 立即生效 | 改设置后采样观察到两个任务同时 `downloading`，`maxAfter=2`；tau、upsilon 保持 queued，从未超过 2 | PASS |
| DL-03 | 并发 2 下 4 个任务全部完成 | 两个同源 sigma、一个 tau、一个 upsilon 全部 `done`；产物名均为 `Meridian Demo - Demo clip <id> [<id>].mp4`，位于 `Concurrency/` | PASS |
| DL-04 | 取消 queued 与 downloading 任务 | 两者均 200 → `canceled`，历史保留原因「已取消」、`fileRel=null`；后续 queued 的 cancelrun3 不被阻塞并 `done` | PASS |
| DL-08 | yt-dlp 进程失败归档且不阻塞 | 退出码 2 的任务最终 `error`，原因 `ERROR: [demo] Simulated network failure`，`fileRel=null`；后续正常下载仍可完成 | PASS |
| DL-11 | 开始下载时保存目录边界 | 空 400；`..`、反斜杠穿越、嵌套 `..`、绝对路径、盘符（正反斜杠）403；NUL 400；9 层 400；`active=0` 且解析仍 `ready`，未在根外建目录 | PASS |
| DL-13 | 合法多级中文 / 空格目录与分片线程 | `QA Uploads/批次 1/子目录` 按需创建成功；`fragmentThreads=2`；最终 `done`，`fileRel=QA Uploads/批次 1/子目录/Meridian Demo - Demo clip dirsafety [dirsafety].mp4` | PASS |
| LIB-01 | 每次不同来源解析 upsert 一条档案 | `total=23 expected=23`；alpha 档案 `extractor=demo`、`sourceId=alpha1`、`parsedCount=1`、时长 95、格式数 3、观看数 128、简介长度 58；无时长来源 `duration=null`；失败解析不建档，重试 / 重复下载不新增档案 | PASS |
| LIB-06 | 已归档链接再次解析更新同一条档案 | 同一来源 `parsedCount 1→2`、`sameId=true`、`firstSeenSame=true`；按该来源筛选 `filteredTotal=1`，全库仍 `23/23` | PASS |
| HIST-03 | 清空历史下载保留文件与档案 | `removed=12/12`、`histAfter=0`；已完成文件 `8/8` 仍在；alpha 标签 `保留标签`、`已下载` 保留，作者仍为 Meridian Demo，资料库 `23/23`，历史解析 `10/10` 仍在且 `downloadStatus` 变 `null`，`filesUnchanged=true` | PASS |
| HIST-06 | 清空历史后再次解析下载同源 | 再次解析 `ready`；仍以 high 识别 4 个旧文件；无令牌 409，携带新令牌 200 入队并最终 `done`；`histTotal=1`、`tagKept=true`，旧文件 / 标签未被清除 | PASS |
| HIST-08 | 单条移除历史下载只删记录 | `DELETE` 204；历史 `2→1`；被移除记录的 `betaFileExists=true`，资料库仍 `lib=23`，其他历史保留 | PASS |
| REAL-01 | release 服务探测到真实工具 | `/api/system`：yt-dlp 路径 `resources\bin\yt-dlp.exe`、版本 `2026.12.12`；ffmpeg 9.1；ffprobe 9.1；均 available，不是 fake | PASS |
| REAL-04 | 真实 yt-dlp 解析本机直链 MP4 | `ready`；`extractor=generic`、`sourceId=clip`、`title=clip`、`uploader=null`、`durationSecs=null`、`formats=3`、`suggestedStem="clip [clip]"`、`webpageUrl=http://127.0.0.1:8899/real-test/clip.mp4` | PASS |
| REAL-07 | 真实 yt-dlp 下载最终完成并归档 | `done`；`fileName="clip [clip].mp4"`、`fileRel="Real/clip [clip].mp4"`、`fileSize=1467473`、`elapsedMs=2129`；观察到 `processing` 阶段 `downloadedBytes=totalBytes=1467473`；`durationSecs=null`（无 uploader，故无作者前缀） | PASS |
| REAL-08 | 独立 ffprobe 与哈希核对产物 | `.scratch/qa-share-real/Real/clip [clip].mp4`：ffprobe 时长 4s 与源一致，H.264 / AAC；大小 1,467,473 与源和 `job.fileSize` 一致；`sha256Equal=true` | PASS |
| REAL-09 | 完整性校验适用范围 | `final.durationSecs=null`；按代码逻辑因期望时长未知而跳过 ffmpeg 扫描。**本项 PASS 只表示范围记录符合预期，不代表截断检测通过** | PASS（仅范围确认） |
| REAL-10 | 真实产物经 raw 端点可读 | 200、`Content-Type: video/mp4`、`Content-Length: 1467473`、实际读取 `bodyLen=1467473`、首字节与源一致 | PASS |

### 4.3 未在表中展开的通过要点（按领域归纳）

- **安全其余项全部 PASS**：SEC-02 错误 Bearer / X-Meridian-Token / query 令牌全部 401；SEC-03 三种合法令牌方式均 200；SEC-04 静态首页与 SPA 路由免令牌可读且带 CSP，缺失资源 404；SEC-05 未知 API 404；SEC-07 白名单实际 GET 带 ACAO；SEC-09 无通配符、无 credentials；SEC-11 NUL 路径 400；SEC-12 不存在文件 404、目录当文件读 400；SEC-14 受测 404 / 400 / 403 均含 `code/details/message` 且无堆栈；SEC-15 完整下载 200、字节一致、`Accept-Ranges` / `nosniff` / `private, no-cache`；SEC-16 单区间 `a-b`、`a-`、`-N`、超长 end 截断均 206 且 `Content-Range` 正确；SEC-17 不可满足 / 多区间 / 语法错误 / 单位 Range 共 8 种均 416 + `bytes */1024` 空体；SEC-18 零字节文件完整 200 空体、任何 Range 416 `bytes */0`；SEC-19 `<img>` 场景 query token 可读真实字节；SEC-20 普通文本 inline `text/plain; charset=utf-8`、`nosniff`、字节与磁盘一致；SEC-22 SVG / EXE / ZIP 均 `application/octet-stream; attachment`；SEC-23 PNG / MP4 / PDF 按专用类型 inline；SEC-24 中文附件 ASCII 回退 + RFC 5987 `filename*` 可还原 `报告 2026.txt` 且正文一致；SEC-25 `download=1` 强制把图片改附件。
- **文件其余项**：FILES-01 根列表元数据完整；FILES-03…09 其余 7 种排序均满足扩展名 / 大小 / mtime 方向且目录优先；FILES-10 非法 sort 安全回退 `name-asc`；FILES-11 子目录 `path/parent/breadcrumbs` 正确、反斜杠等价、缺失目录 404；FILES-12 搜索不区分大小写、只匹配文件名、深度到 8 不到 9、默认 / 上限与截断语义正确；FILES-13 `limit=2` 截断标记；FILES-14 限定子目录；FILES-15 纯空白 `q` 正确返回 JSON 400 `bad_request`。标签 TAG-02…10 全过：英文大小写共享字典、24 字符通过 / 25 拒绝（中文按字符）、空 / 空白 / 纯 `#` 拒绝、目录和缺失文件边界、每文件第 20 个成功 / 第 21 个 400、移除规范化与末引用清理、无引用字典项清理、批量移除、子目录标签与列表富化。筛选 FILTER-01…06、08、09 全过：`[source-id]` 自动关联作者、标签筛选隐藏目录、`#精选` 规范化、作者精确匹配、作者+标签交集、不存在标签返回空列表、facets 全库计数。
- **解析队列其余项**：PARSE-A1 批量 7 条入队，A2 返回标题 / 作者 / 来源 / 时长 / 6 个格式 / 文件名预览，A3 无时长仍可 ready；PARSE-B01 批量 4 条独立入队；B03 排序与 counts；B04 ready 重复 URL 复用原记录；B05 同批重复去重；B06 空 / ftp / javascript / 非 URL / 超 4096 拒绝；B07 31 条整批 400 不入队；B08 ready 可移除、不可 retry / cancel；B09 clear-finished 幂等；B11 / B12 取消项重试回队尾并清空旧字段、最终 ready；B13 列表排序与 `position` 仅 queued；B15 播放列表 `_type=playlist` 明确 `error`（「暂不支持播放列表，请粘贴单个视频链接」）；B16 失败项重试再次 error 且不阻塞；B17 失败 URL 再次提交复用并重跑；B18 clear-finished 清理；B19 预解析 14 条全部 ready。核心 `service_flow` 另覆盖解析持久化、取消、重试与重启恢复。
- **查重 / 确认其余项**：DUP-02 同状态重复 check 返回同 token 且只读；DUP-03 check 不存在的目录视为无重复且不建目录、token 仍绑定目录；DUP-05 仅「作者 - 标题」无 `[ID]` 且时长吻合也判 medium；DUP-08 文件损坏 ffprobe 读不出时长时保守 low；DUP-09 `.part`、子目录内文件、`.txt` 均被忽略；DUP-10 全部 check 只读、无活跃 job、目录内容不变；DUP-13 携带最新令牌 start 成功后解析立即进历史；DUP-14 最终 done 的文件名 / 落盘 / 大小 / 历史关联正确；DUP-15 活跃同源队列任务判 `high / queue_same_source`；DUP-16 队列同源同样必须确认，带令牌后新 job 与原任务并存。
- **下载其余项**：DL-05 已归档 done 再 cancel 为 404、未知 id 404、不改变历史；DL-06 取消历史重试生成新 id、旧记录仍 canceled；DL-07 重试最终 done，同一来源保留 done + canceled 两条历史；DL-09 error 历史可重试、旧 error 不变、替身再失败时新记录也 error；DL-10 done 历史不可重试 409、不存在 404；DL-12 `fragmentThreads` 0 / 17 均 400、未知 formatKey 400、不存在 / 非 ready parseId 409。
- **历史 / 资料库 / 总览其余项**：HIST-01 历史下载与历史解析分页、`total` 全量、`archivedAt` 倒序；HIST-02 下载开始后解析进历史解析且 `downloadStatus` 随任务最终为 done；HIST-04 清空历史解析 `removed=10/10`，文件 / 标签 / 作者 / 资料库档案保留；HIST-05 两份历史清空后当前队列为空、档案与文件仍在；HIST-09 移除不存在历史 404、清空最后一条后文件仍在；HIST-10 清空后从未解析的新链接仍能完成解析→下载→归档→done；LIB-02 搜索命中标题 / 作者 / 简介且不区分大小写（`ALPHA→1`、`Meridian→23`、`deterministic→23`、`no-such→0`）；LIB-03 作者 / 来源精确筛选及与 `q` 交集；LIB-04 facets 为 `{name,count}`；LIB-05 分页无重叠、尾页与越界 offset 正确；OV-01 overview 的 `counts.videos=23` 与资料库 total 一致，并包含已完成下载统计 / 最近下载 / 共享根概览。

## 5. 已知问题与观察

### 5.1 FILES-16（FAIL，低）：搜索缺少必填 `q` 时错误结构不统一

| 项目 | 内容 |
| --- | --- |
| 用例 / 位置 | FILES-16，`GET /api/files/search?path=`（缺少 `q`） |
| 预期 | HTTP 400，`Content-Type: application/json`，错误体符合契约 `{ "code": "bad_request", "message": "…", "details": null }`（见 [API.md](API.md) 开头「错误统一返回」） |
| 实际 | HTTP **400**，但 `Content-Type: text/plain; charset=utf-8`，正文为 ``Failed to deserialize query string: missing field `q` `` |
| 证据 | [qa-suite-a-results.json](evidence/qa/logs/qa-suite-a-results.json) 的 `FILES-16` 行；[qa-suite-a-console.log](evidence/qa/logs/qa-suite-a-console.log) 同一断言 |
| 对比 | 纯空白 `q` 的 FILES-15 返回 JSON 400 `bad_request` 且 PASS；SEC-14 对受测 404 / 400 / 403 也验证了 `{code,details,message}` 统一结构。说明缺口集中在**缺少必填查询字段时框架级 Query 提取失败的拒绝响应**，不是全部 400 都坏了 |
| 影响 | 请求被正确拒绝（400），未发现绕过、数据泄漏或权限问题；但客户端 / 前端若统一按 JSON 解析 `code/message/details`，在该路径会拿不到结构化错误，可能显示原始英文文本或解析异常，破坏 API 错误契约一致性。严重度 **低** |
| 建议 | 在 HTTP 适配层把 `Query` 提取器失败（至少缺少必填字段及同类反序列化错误）映射为统一的 `ApiError` 400 JSON；补充缺少 `q`、空 `q`、非法类型等回归测试，并确认无内部堆栈 / 实现细节泄漏。若暂不修复，应作为已知低风险写入发布说明 |

### 5.2 SEC-13b（BLOCKED）：根外文件符号链接未验证

- **预期**：共享根内指向根外文件的符号链接 `link-out.txt`，经 raw 读取应为 403，目录列表 / 搜索不应泄漏其目标内容或条目。
- **实际**：用例准备阶段用 Node `fs.symlinkSync(outsideFile, share/link-out.txt, 'file')` 创建文件符号链接失败，错误为 `EPERM: operation not permitted, symlink 'D:\workpalce\meridian\.scratch\qa-outside-secret.txt' -> 'D:\workpalce\meridian\.scratch\qa-share\link-out.txt'`。同批创建目录链接时普通 symlink 失败后降级为 `junction` 成功，因此 SEC-13a 的目录 junction 可以测；文件链接没有可用降级方式。证据：[qa-a-symlinks.json](evidence/qa/logs/qa-a-symlinks.json)（`link-out.txt=false`、`link-out-dir=true`）、结果 JSON 的 `SEC-13b` 行。
- **影响**：这是**覆盖缺口，不是已确认漏洞**。目录 junction 的阻断（SEC-13a）通过，说明目录逃逸边界有实际验证；但文件符号链接是否被同样阻断，本轮没有任何运行时断言。架构文档描述的 `canonicalize + starts_with(root)` 对根外链接的拒绝是设计依据，不能替代动态证据；本轮 Rust 测试日志中的用例名称也未见针对该点的独立覆盖。不能因 SEC-13a 通过就写成 SEC-13b 已满足。
- **建议**：在具备 `SeCreateSymbolicLinkPrivilege` 的 Windows 测试机 / 提权 CI / 开启开发者模式的 runner 上重跑文件 symlink 用例，覆盖 raw、列目录、搜索、打标签及下载目录创建路径；同时在 macOS / Linux CI 补符号链接测试。若产品需要明确记录 Windows 权限前提，应写入测试环境说明。本轮不据此新增缺陷。

### 5.3 其他从日志发现的观察（非产品缺陷，需如实记录）

1. **HTTP 测试首次构建失败是 exe 占用**：默认 `target\debug\meridian-server.exe` 被占用，cargo 报 `os error 5`（拒绝访问），同时曾等待 package cache 文件锁。改用 `CARGO_TARGET_DIR=.scratch/qa-target` 后 4/4 通过。该失败属于测试环境卫生 / 并发占用，不应写成产品测试失败；但它提醒运行 `cargo test` 前应停止占用默认 target 的 debug 服务，或为测试固定隔离 target。
2. **编译警告（低，代码卫生）**：`core-tests.log` 与隔离 HTTP 日志均显示 `meridian-core` 的 `workers.rs` 第 743 / 744 / 746 行 `speed`、`eta`、`exit_status` 被赋值后从未读取（`unused_assignments`）；`meridian-server` 的 `tests/http_api.rs` 第 17 行 `service` 字段未读取（`dead_code`）。共 4 条警告（core 3 + server test 1），没有导致测试失败，也未观察到功能影响；可作为低优先级清理项，不建议因此阻塞发布。
3. **fake yt-dlp 的进度 / 版本是合成值**：A / B 服务端日志把 fake 的版本显示为进度模板样式字符串；[qa-b-alpha1-job.json](evidence/qa/logs/qa-b-alpha1-job.json) 中最终 `downloadedBytes=1000000` 而 `totalBytes=68`、`fileSize=68`；[qa-b-dirsafety.json](evidence/qa/logs/qa-b-dirsafety.json) 中 `downloadedBytes=1000000`、`totalBytes=71`、`fileSize=71`。这属于替身的测试行为，不是产品下载大小错误；业务套件只证明状态机、协议和落盘归档，不证明真实进度百分比 / 速度 / ETA 的准确性。真实 REAL-07 的 `downloadedBytes=totalBytes=fileSize=1467473` 正常。
4. **同源并发任务写同一输出路径的真实工具行为未验证（残余风险，非已确认缺陷）**：DUP-16 明确允许在确认后让新 job 与原同源任务并存；DL-02 观察到两个 sigma 任务同时 `downloading`；DL-03 两个 sigma 最终都 `done` 且 `fileRel` 完全相同（`Concurrency/Meridian Demo - Demo clip sigma [sigma].mp4`）。fake 替身没有模拟真实文件锁 / 覆盖冲突，因此不能据此判断真实 yt-dlp 并发写同一目标是否安全，也不能据「两个都 done」断言内容一定完整。建议在真实工具下专门验证同源并发落盘策略（拒绝、串行化、唯一化或明确覆盖语义），本轮不把它列为已确认缺陷。
5. **真实直链无 uploader / 无 duration 是素材与 generic 提取器特性**：REAL-04 的 `uploader=null`、`durationSecs=null` 导致 REAL-07 文件名为 `clip [clip].mp4`（无作者前缀），REAL-09 跳过完整性扫描。这不是命名或校验逻辑失败，而是该真实输入不具备作者与时长元数据；因此不能用这条真实用例证明作者前缀或截断校验，只能由 fake 用例与单元测试分别证明作者命名规则、由后续专门的真实截断素材验证完整性判定。

## 6. 历史需求对照矩阵

以下「需求」取自 [README.md](../README.md)「已集成能力 / 使用导览 / 已知边界」与 [ARCHITECTURE.md](ARCHITECTURE.md) 描述的历史能力。结论只反映**本轮已有证据**，不代表未验证部分已经失败或已经通过。

| # | 需求 / 能力 | 结论 | 依据与说明 |
| ---: | --- | --- | --- |
| 1 | 文件浏览：目录列表、面包屑、上一级、自然排序、列表元数据 | **已满足（API 级）** | FILES-01、02、03…11 全 PASS；`path/parent/breadcrumbs`、反斜杠归一、目录优先、自然序、8 种排序与非法回退均有断言。UI 列表 / 网格切换未自动化 |
| 2 | 递归文件名搜索（深度 8、上限 300、只匹配文件名） | **已满足（功能 API 级）；错误结构待改进** | FILES-12、13、14、15 PASS（深度 8 命中、深度 9 不命中、`truncated`、子目录限定、纯空白 q JSON 400）；FILES-16 FAIL 仅缺必填 q 的 400 为纯文本，见 5.1 |
| 3 | 同页预览与流媒体：Range 拖动、媒体类型区分、文本 / HTML / SVG / 可执行安全处置、附件中文名 | **已满足（HTTP 契约级）** | SEC-15…25 全 PASS（200 / 206 / 416、零字节、`nosniff`、HTML/JS → `text/plain`、SVG/EXE/ZIP → attachment、PNG/MP4/PDF inline、中文 `filename*`）；前端预览弹层交互未自动化，仅 lead 手动截图 |
| 4 | 访问令牌、CORS 白名单、静态托管与 CSP、健康检查免鉴权 | **已满足（HTTP 级）；限速不在范围** | SEC-01…09、SEC-19 全 PASS；A 开启令牌验证三种合法传递与错误令牌 401、精确 CORS、CSP 存在、query token 可读媒体。未测试限速 / 锁定；架构文档已披露令牌无限速 |
| 5 | 文件安全：只读边界、拒绝 `..` / 绝对路径 / 盘符 / UNC / NUL / 盘外符号链接 | **部分满足（证据不完整）** | SEC-10、11、12、13a、14 PASS：多种穿越在 list/raw/tags/search 全 403，根外目录 junction 被阻断并隐藏。SEC-13b 文件符号链接因 EPERM **BLOCKED**，不能声称该分支已动态验证；未发现已确认绕过 |
| 6 | 统一 JSON 错误结构、不泄漏堆栈 | **待改进（低）** | SEC-14 PASS（受测 404/400/403 均 `{code,details,message}`）；但 FILES-16 缺必填 q 返回 `text/plain` 的 Axum 反序列化文本，是唯一 FAIL |
| 7 | 标签：NFKC / 去 `#` / 合并空白 / 大小写共享 / 24 字符 / 每文件 20 个 / 移除清理 | **已满足（API 级）** | TAG-01…10 全 PASS；含中文按字符计数、目录与缺失文件边界、共享引用与字典清理、子目录富化。标签编辑 UI 未自动化 |
| 8 | 作者 / 标签筛选：`[ID]` 自动关联作者、精确作者筛选、标签筛选、交集、facets | **已满足（API 级）** | FILTER-01…09 全 PASS；`[alpha1]` / `[ALPHA1]` 关联作者，作者不做模糊匹配，`#精选` 规范化，交集与空结果正确，facets 全库计数。前端筛选下拉 / 状态未自动化 |
| 9 | 解析队列：批量入队、单视频、FIFO / 串行、去重、取消、移除、重试、失败隔离、播放列表拒绝、重启恢复 | **已满足（API + core，主要基于 fake）** | PARSE-A1…A3、PARSE-B01…B19 全 PASS；B02 严格串行 FIFO、B10 取消不阻塞、B14 失败隔离、B15 播放列表明确 error、B04/B05/B17 去重 / 复用。core `service_flow` 覆盖串行取消持久化重试与重启恢复；真实解析只覆盖 generic 直链一次成功 |
| 10 | 下载队列：确认入队、并发 1–8 动态生效、进度 / 阶段、失败归档、取消、重试、历史保留 | **已满足（API 级，并发 / 取消主要基于 fake）** | DL-01…DL-13 全 PASS；DL-01 并发 1、DL-02 运行中 1→2、DL-03 四任务完成、DL-04 取消 queued/downloading、DL-06/07 取消重试保留旧记录、DL-08/09 失败归档与重试、DL-10 边界。真实工具仅单任务成功路径，未验证真实并发 / 真实取消 |
| 11 | 重复下载检测：同源 `[ID]` 高、队列同源高、标题 + 时长中、无法校时低、时长不同排除、只读 check、忽略临时 / 非媒体 / 嵌套 | **已满足（API 级，设计边界已知）** | DUP-01…DUP-16 全 PASS；高 / 中 / 低 / 排除与 `checkedFiles=8` 均有报告快照。按设计**不是内容哈希**，低置信需人工确认；只查顶层当前目录与当前队列，旧已下载文件不自动重验；这些是文档已披露限制，不计为缺陷 |
| 12 | 确认令牌绑定当前状态，缺失 / 篡改 / 状态变化拒绝并返回最新报告，带令牌才入队 / 归档 | **已满足（API 级）** | DUP-11 409 不创建 job / 不归档 / 不下载；DUP-12 新增重复文件后 token 改变；DUP-13/14 正确令牌入队并 done；DUP-15/16 队列同源也需确认。未做密码学强度独立审计，只验证行为 |
| 13 | 作者前缀命名与文件落盘：`作者 - 标题 [ID].扩展名`、非法字符清洗、UTF-8 字节截断、目录按需创建 | **已满足（API + core 单元）** | `media::tests::author_prefix_and_sanitization_follow_the_rules` PASS；DL-03、DL-13、DUP-14 的作者前缀 / 中文空格目录 / 分片线程产物正确；REAL-07 无作者时按规则为 `clip [clip].mp4`。未对每一种非法字符做端到端下载，仅核心单元覆盖 |
| 14 | 元数据档案 / 资料库：SQLite `videos` upsert、parsedCount / 时间戳、搜索、作者 / 来源筛选、facets、分页 | **已满足（API 级）** | LIB-01…06、OV-01 全 PASS；不同来源 23 条、失败不建档、重解析同 id 且 `parsedCount 1→2`、搜索三字段大小写不敏感、精确筛选与交集、分面、分页无重叠。资料库页面 UI 未自动化 |
| 15 | 历史队列：当前 / 历史下载与解析分页倒序、关联状态、单条移除、清空、清空后重下 / 恢复、清空不删文件 / 标签 / 作者 / 档案 | **已满足（API 级）** | HIST-01…10 全 PASS；清空下载历史 12 条后磁盘 8 文件、标签、作者、23 档案、10 解析历史保留；清空解析历史同样保留；清空后同源仍被查重，新链接可完成全流程；单条移除只删记录。**「当前 / 历史」Tab 等 UI 交互未自动化** |
| 16 | 下载完整性校验：ffmpeg 无转码扫描实际可读时长，短于预期超阈值判不完整且保留文件 | **未覆盖（真实截断判定）** | REAL-01 只证明 ffmpeg / ffprobe 9.1 可用；REAL-07/08 只证明正常 4s 产物下载完成、可读、哈希一致；REAL-09 明确 `durationSecs=null` 按设计跳过扫描，**没有触发不完整分支**。core / HTTP 日志的通过用例名称也未见该路径。需补充带已知时长且被截断 / 损坏的真实素材测试后才能判定 |
| 17 | 设置边界：默认值、并发 1–8、保存目录相对且 ≤8 层、合法多级目录持久化、分片线程 1–16、格式 / parseId 校验 | **已满足（API 级）** | SET-01…05、DL-11、DL-12、DL-13 全 PASS；越界拒绝且不改变已存设置，合法多级中文 / 空格目录保存回读并真实（fake 下载）落盘。设置页自动保存 / 下载侧栏 UI 未自动化 |
| 18 | 实时刷新：SSE 连接与 `change` 事件、前端失效 / 轮询兜底 | **已满足（接口级）；前端行为未覆盖** | SSE-01：query token 的 EventSource 可连接，写操作触发 `event: change` + `{"kind":"files",...}`。React Query 精准失效、断线重连、轮询兜底等前端逻辑没有自动化断言 |
| 19 | 前端 UI：总览 / 文件 / 下载 / 历史 / 资料库 / 工具 / 设置，标签编辑、目录选择、查重弹窗、主题、移动端、命令面板、路径 / 排序记忆、可访问性 | **未覆盖（自动化）** | `.scratch/qa-screens` 为空，前代理没有产出 UI 自动化；lead 的手动 Chromium 走查与 13 张截图见第 7 节。**UI 自动取消确认**（以及标签弹窗、目录选择、移动端、深色、路径记忆等）没有自动化通过 / 失败结论 |
| 20 | Tauri 2 桌面界面 / 内嵌服务 / Windows 安装包 / macOS `.app` + `.dmg` | **未覆盖（本轮）；macOS 为已知平台限制** | 本轮所有业务证据均为浏览器 Web 服务（HTTP API / 真实工具），没有 Tauri WebView 自动化、桌面下载行为或打包产物验证。README 记录 Windows 编译运行、macOS 需在 macOS 上打包，但这些不是本轮 QA 动态结果；不能在当前 Windows 主机上宣称 macOS 打包已实测 |
| 21 | 真实外网站点、站点提取器、Cookie 登录、远程封面 / 网络异常 | **未覆盖；部分为已知限制** | 真实工具仅访问 `127.0.0.1:8899` 的 `generic` 直链 MP4。README 已知边界：默认只支持单个视频，需要登录 Cookie 的站点暂无导入；外网站点可用性、限流、防盗链、网络中断未测 |

**已知限制（来自 README / ARCHITECTURE，属于产品已披露边界，不是本轮新增缺陷）：** 重复检测基于来源 ID 与元数据而非内容哈希，低置信需人工确认；临时文件 / 非媒体 / 子目录 / 非当前队列不参与；旧下载文件不自动重验；手工移动或重命名后标签不自动跟随（`file_links` / `[ID]` 可找回作者关联）；解析中重启会标 error 可重试，未完成下载重启后归档为中断错误、不自动续传；访问令牌没有限速 / 锁定；单用户模型；Tauri 附件下载依赖系统 WebView；macOS 未在本机实机打包验证。以上限制中，本轮对「解析 / 下载重启恢复」有 core `service_flow` 的 `restart_recovers_queued_parses_and_interrupted_jobs` 通过证据；其余为文档披露，未做独立动态验证。

## 7. UI 走查

**分工必须明确：**

- **前一位 QA 代理 / 本轮自动化**：在写报告前因上游错误中断，**没有产出 UI 自动化结果**。`.scratch/qa-screens` 目录存在但为**空（0 个文件）**；没有 Playwright / Chromium UI 脚本、截图、视频或断言结果可统计。本报告不声称前代理执行过 UI E2E，也不把 UI 自动化列为已通过。
- **lead 另行完成的手动走查**：lead 使用 Chromium 手动执行了 Playwright 界面走查，并在 [screenshots/](screenshots/) 留存 **13 张 PNG**：`dashboard.png`、`files.png`、`files-tags.png`、`downloads.png`、`library.png`、`tools.png`、`history.png`、`duplicate.png`、`directory-picker.png`、`tag-dialog.png`、`mobile-dashboard.png`、`mobile-downloads.png`、`dark.png`。这属于 **lead 的独立手动走查证据**，不计入前一位 QA 代理的自动化套件，也不是本整理者执行的；本整理者只确认文件存在及文件名，未重新操作浏览器或逐张审阅。
- README 将上述走查记为 Chromium 1440×960 与 390×844 的界面与交互走查（含解析、空状态、历史、弹窗、移动端、深色模式等）。这些截图能辅助说明界面曾被人工看过，但**不能替代可重复的自动化断言**；具体交互（尤其下载确认、取消确认、自动取消确认）若未在自动化中覆盖，本报告仍列为未覆盖，不编造通过结论。

## 8. 未覆盖项与后续建议

| 未覆盖 / 待验证项 | 当前证据状态 | 建议动作 |
| --- | --- | --- |
| UI E2E 自动化（含下载确认、**自动取消确认**、标签弹窗、目录选择、错误提示、移动端、深色、路径 / 排序记忆、可访问性） | 前代理无产出，`.scratch/qa-screens` 为空；仅 lead 手动截图 | 明确是否作为发布前置；补 Playwright E2E 或在发布说明中标注为人工走查覆盖范围；不要把手动截图写成自动化通过 |
| Tauri 桌面界面自动化与 Windows 安装包实际安装运行 | 本轮无动态证据；README 的编译记录不属于本轮 QA | 在 Windows 上运行桌面壳走查 `get_runtime`、内嵌回环 API、文件附件下载、升级 / 安装；补自动化 smoke |
| macOS 打包与运行 | 当前 Windows 主机无法实机验证；文档已披露 | 在 macOS 上执行工具准备与 `.app` / `.dmg` 构建并做启动 / 下载 / 权限 smoke |
| 真实外网站点、Cookie、站点提取器、远程缩略图、网络异常 | 仅本机 static HTTP MP4 generic 成功 | 选择受控外网样例或录制 mock；覆盖失败 / 超时 / 重定向 / 限流；注意远程封面暴露 IP 等已知边界 |
| 根外文件符号链接创建（SEC-13b） | EPERM，BLOCKED；只有目录 junction 通过 | 在具备符号链接权限的 Windows runner / macOS / Linux CI 重跑 raw、list、search、tag、目录创建路径 |
| 真实截断 / 不完整文件判定与 ffmpeg 扫描失败降级 | REAL-09 跳过；无实际截断分支通过证据 | 构造已知时长且被截断的本地媒体，用真实 yt-dlp / ffmpeg 触发「实际可读时长 < 预期 - max(3s,2%)」并验证归档 error、保留文件、不建 `file_links`；另测 ffmpeg 缺失 / 超时降级为 warning |
| 真实 yt-dlp 的取消（queued / downloading / processing / verifying）、真实并发与同源同路径落盘 | fake 覆盖状态机；真实只单任务成功 | 真实工具下补取消与并发用例，明确同源任务并存时的文件写入策略 |
| 其他安全 / 稳定性边界 | 未做穷举 | 令牌限速 / 反向代理 TLS 部署指引、TOCTOU 威胁模型、模糊测试、长时间 / 大量任务稳定性按需补充；不把它们说成已验证 |

## 9. 总体结论

**核心业务可发布（带条件）。**

- 本轮实际留下的证据表明：文件浏览 / 排序 / 搜索、标签与筛选、解析队列、下载队列 / 取消 / 重试、四层查重与确认令牌、历史生命周期、资料库、设置边界与安全 HTTP 契约的**核心后端行为**在 144 条 PASS 中得到覆盖；Rust core 23 项与 HTTP API 4 项也全部通过；真实 yt-dlp + ffmpeg / ffprobe 9.1 跑通了本机直链 MP4 的解析、下载、归档与独立哈希 / 时长核对。**没有已确认的高 / 中危功能缺陷或数据丢失问题**（清空历史保留文件 / 标签 / 档案、取消不产生文件、错误输入不建 job 等均有实测）。
- **发布条件 / 剩余风险**：
  1. **FILES-16（低）**：建议修复 `GET /api/files/search` 缺必填 `q` 的 400 为统一 JSON；若带条件放行，需在发布说明中记录该错误契约缺口并排期修复，不阻塞核心功能。
  2. **SEC-13b（BLOCKED）**：符号链接文件分支未验证；在具备权限的环境补测前，只能表述为「目录 junction 已阻断、文件 symlink 待验证」，不能声称已通过。
  3. **真实完整性扫描 / 真实并发取消** 等未覆盖项不应被 144 PASS 掩盖；尤其 REAL-09 只是范围确认，不能作为截断检测通过依据。若发布声明包含「完整性校验已实测」或「桌面端 / macOS 可发布」，需先补对应验证或收窄声明范围。
  4. 其余为低优先级代码卫生（4 条未使用变量 / 字段警告）与 fake 替身的解释边界，不影响当前核心发布结论。

一句话：**核心业务可以带条件发布；阻塞项不是已确认产品故障，而是 1 个低风险错误结构缺口（FILES-16）和若干必须诚实保留的验证缺口（SEC-13b、真实截断检测、UI 自动化、Tauri / macOS、外网站点）。**

## 10. 证据索引

| 证据 | 用途 |
| --- | --- |
| [qa-suite-a-results.json](evidence/qa/logs/qa-suite-a-results.json) / [qa-suite-a-console.log](evidence/qa/logs/qa-suite-a-console.log) | A 套件 65 行权威结果与逐行实测；FILES-16、SEC-13b |
| [qa-suite-b-results.json](evidence/qa/logs/qa-suite-b-results.json) / [qa-suite-b-console.log](evidence/qa/logs/qa-suite-b-console.log) | B 套件 71 行全 PASS 与逐行实测 |
| [qa-suite-real-results.json](evidence/qa/logs/qa-suite-real-results.json) / [qa-suite-real-console.log](evidence/qa/logs/qa-suite-real-console.log) | REAL 10 行真实工具结果与独立哈希 / ffprobe 数据 |
| [core-tests.log](evidence/qa/logs/core-tests.log) | UTF-16LE；17 单元 + 6 流程、耗时、警告 |
| [http-api-tests.log](evidence/qa/logs/http-api-tests.log) / [http-api-tests-isolated-target.log](evidence/qa/logs/http-api-tests-isolated-target.log) | 首次 exe 占用失败与隔离 target 4 项通过、1m22s 构建 / 1.15s 测试 |
| [qa-a-symlinks.json](evidence/qa/logs/qa-a-symlinks.json) | SEC-13b `EPERM` 与目录 junction 创建情况 |
| [qa-b-duplicate-reports.json](evidence/qa/logs/qa-b-duplicate-reports.json) | high / medium / low / 排除 / 忽略项的实际报告与 token |
| [qa-b-concurrency.json](evidence/qa/logs/qa-b-concurrency.json) | 并发 1→2 的活跃采样与四个任务最终文件名 |
| [qa-b-dirsafety.json](evidence/qa/logs/qa-b-dirsafety.json) | 保存目录 / 参数拒绝响应与合法目录成功归档 |
| [qa-b-alpha1-job.json](evidence/qa/logs/qa-b-alpha1-job.json) / [qa-b-overview.json](evidence/qa/logs/qa-b-overview.json) / [qa-b-library-samples.json](evidence/qa/logs/qa-b-library-samples.json) | 任务入队 / 归档快照、总览聚合与资料库样例 |
| [qa-real-parse-info.json](evidence/qa/logs/qa-real-parse-info.json) / [qa-real-download-history.json](evidence/qa/logs/qa-real-download-history.json) | 真实解析元数据（generic / null 作者与时长）与下载 done 快照 |
| [qa-suite-a.cjs](evidence/qa/scripts/qa-suite-a.cjs)、[qa-suite-b.cjs](evidence/qa/scripts/qa-suite-b.cjs)、[qa-suite-real.cjs](evidence/qa/scripts/qa-suite-real.cjs)、[qa-lib.cjs](evidence/qa/scripts/qa-lib.cjs)、[qa-fixtures.cjs](evidence/qa/scripts/qa-fixtures.cjs) | 测试脚本、断言、环境启动方式与 fixture 构造 |
| [screenshots/](screenshots/) | lead 另行手动走查的 13 张 Chromium 截图；不属本代理自动化 |

---

## 11. Lead 修复与复核（交付时追加，不覆盖上文的时点结论）

> 上文第 1–10 节保留子代理测试时的原始结果与证据归属。以下为 lead 收到 QA / 审阅结论后实施的修复和再次验证；证据复制在 `docs/evidence/`，不依赖被 gitignore 的 `.scratch/` 才能阅读。

| 原问题 / 缺口 | 修复 | Lead 复核结果 |
| --- | --- | --- |
| FILES-16：缺必填 `q` 的 400 是纯文本 | `http.rs` 新增 `ApiQuery<T>` / `ApiJson<T>` 适配器，把查询/JSON 反序列化失败统一映射到 `ApiError`；内部 500 不再回显 SQL/OS 原文 | `http_api` 断言缺 `q` 为 400 `application/json`、`code=bad_request`、`details=null`，畸形 JSON 同样返回 JSON 400；4 项集成测试全过 |
| SEC-13b：文件符号链接未建成 | 产品代码未变（`canonicalize` + `starts_with(root)`）；本机仍无创建文件 symlink 的权限 | 仍为 **未验证项**；目录 junction 的拒绝通过，不将其等同于文件 symlink 已实测 |
| 真实截断检测被列为未覆盖 | 为测试替身增加“复制外部媒体文件”能力（`FAKE_YTDLP_COPY_FILE`）与子进程派生子进程能力；仅测试代码，不进入产品运行时 | Lead 用隔离 debug server + fake 解析元数据（expected 6.5s）+ **真实 ffmpeg 9.1 / ffprobe** 实测：首轮复制 `truncated60.mp4`（240,197 B）→ 历史 `error`，错误「下载文件不完整：实际可读媒体约 2.5 秒（00:02），解析时长 6.5 秒，缺少约 4.0 秒」，坏文件按最终名保留；把输入换成完整 4.0s 素材后点重试（409 重复确认后带 token）→ 新历史 `done`，文件 `Meridian Demo - Probe clip [probe] (2).mp4` 为 400,329 B，原坏文件仍是 240,197 B，临时文件 0。脚本与结果见 `docs/evidence/e2e/` |
| 并发标签返回 `database is locked`（审阅 M-01 / 性能 P0） | `tags.rs` 的 add/remove 改为 `pool.begin_with("BEGIN IMMEDIATE")`；`service.rs` 的 start_download / retry_download 与 `workers.rs` 的 archive_job 同样前置拿写锁 | 新增 core 测试：两个文件并发加同名新标签 20 轮全部 Ok；24 个并发标签争抢同一文件 → 20 接受、4 个明确 `BadRequest`，无数据库错误、最终标签数 20 |
| 设置部分更新丢字段（M-03） | `ServiceInner.settings_lock` 串行化读改写，并在一个 `BEGIN IMMEDIATE` 事务写两个 key | 新增测试 12 轮 `join!` 不同字段 PATCH 均同时保留；审阅者同一探针 120/120 通过 |
| 生产安全/配置项（M-04/M-05/M-06） | 非回环绑定无令牌直接拒绝启动；`?token=` 仅允许 `GET /api/files/raw` 与 `/api/events`（其余走 header）；数据目录落在共享根内拒绝启动，CLI 默认数据目录改到用户应用数据目录；Settings 文案同步 | `http_api` 新增 query token 被拒绝、媒体 query 可用、X-Meridian-Token 可用、`0.0.0.0` 无令牌被拒；core 新增数据目录包含关系拒绝测试；均通过 |
| 完整性校验以外的缺口 | 见第 8 节未覆盖项 | **仍未完成**：真实浏览器自动 E2E（本报告自动套件是 API 级 + lead 手动 UI 走查）、根外文件 symlink、真实外网站点 / Cookie、macOS 打包。lead 修复后的完整 UI 回归由 lead 另行说明 |

**交付时质量门禁（lead 重跑）**：

- `cargo test -p meridian-core -- --test-threads=1`：**28 通过**（17 单元 + 11 服务流；新增数据目录、标签并发、设置并发、已有文件保留/`(2)` 命名、取消终止孙进程共 5 项）；0 失败，Rust 编译警告 0。
- `cargo test -p meridian-server --lib`：2 通过；`cargo test -p meridian-server --test http_api -- --test-threads=1`：**4 通过**（新增/扩展断言全部通过）。
- `pnpm typecheck:web` 与 `pnpm build:web`：通过；`cargo build -p meridian-server` / release 构建见 README 交付记录。
- 真实 ffmpeg 截断判定和真实 yt-dlp「已有坏成品 → 先确认重复 → 新文件带 ` (2)` 后缀完成」的端到端记录：`docs/evidence/e2e/LEAD-E2E.md`。

**更新后的发布判断**：核心 Web / HTTP 业务路径在修复后通过；原 1 个低风险 FAIL 已消除，真实截断判定已补齐实测。仍保留未覆盖边界（自动化 UI E2E、文件 symlink 创建权限、外网站点、macOS 打包、长稳/容量优化）。
