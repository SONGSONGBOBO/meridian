# Meridian 性能测试报告

> 独立性能基准 · 2026-12-18（UTC+8）· 仅针对 `target/release/meridian-server.exe`，不修改产品源码、演示数据或 `Meridian Space`。

## 1. 摘要

- **冷启动到 `/api/health` 可用**：全新 SQLite 数据目录 7 次，均值 **153.75 ms**（范围 **138.46–237.40 ms**，中位 140.43 ms；首次 237.40 ms 为离群点，其余 6 次 138.46–141.48 ms）；已有数据库热重启 4 次均值 **124.98 ms**（124.04–125.82 ms）。健康后进程 WorkingSet 约 **10.0–10.6 MB**、Private 约 3.3–3.4 MB、CPU 累计 0.016–0.047 s。
- **核心读接口在 5000 文件规模下的真实成本**（fresh DB，无标签/档案，Node keep-alive 单客户端）：
  - `GET /api/files?path=`（根目录 5000 文件 + 7 目录）：并发 1 **p50 248.61 ms / 3.90 RPS**；并发 10 p50 536.11 ms / 17.61 RPS；并发 50 p50 **2037.40 ms** / 23.47 RPS（吞吐在并发 8 后基本见顶）。
  - `GET /api/files/search?q=needle`（1 个命中，扫描整棵树）：并发 1 **p50 394.14 ms / avg 529.63 ms / 1.89 RPS**；并发 8 13.90 RPS；并发 32 19.38 RPS。
  - `GET /api/files/search?q=scalehit&limit=300`（250 个命中）：并发 1 p50 274.40 ms / 3.59 RPS；并发 50 p50 2140.43 ms / 17.92 RPS。
  - `GET /api/health`：并发 50 p50 5.98 ms / **8132.9 RPS**，0 错误；`/api/system` 并发 10 9174.8 RPS。
- **规模趋势（合成种子：500 / 2000 / 5000 文件 + 50 标签 + 同规模 videos + 100/400/1000 条历史）**：
  - `files-root` 并发 1 p50：**34.28 → 145.91 → 348.96 ms**；并发 10 p50：**73.29 → 301.60 → 749.00 ms**，RPS 126.61 → 31.58 → 12.47。元数据富化（10500 条 `file_tags` + 5000 条 `videos`）使 5000 文件的根目录读取从 fresh DB 的 248.61 ms 增至 348.96 ms（并发 1 p50，+40%）。
  - `search-needle` 并发 1 p50：32.78 → 124.73 → 377.76 ms；`overview` 并发 1 p50：2.02 → 4.37 → 10.42 ms；`history/downloads?limit=200` 并发 1 p50：2.74 → 4.40 → 5.84 ms；`facets` 并发 1 p50：0.80 → 1.82 → 5.42 ms；`library?limit=24` 并发 1 p50：0.74 → 1.33 → 2.20 ms。
- **大文件与 Range**（128 MiB 全零文件）：全量 128 MiB 并发 1 **348.8 MiB/s**（p50 296.39 ms），并发 2 **423.9 MiB/s**（p50 511.10 ms）；1 MiB Range 并发 1/8/16 吞吐 209.1 / 311.2 / **349.4 MiB/s**，p50 2.53 / 23.21 / 43.55 ms，0 错误；服务器采样峰值 WorkingSet 仅 **20.8 MB**，没有整文件读入内存。
- **写路径存在 P0 失败**：并发标签写入/删除在并发 8 和 10 时 **40.0%–45.8% 请求返回 HTTP 500 `database is locked`**（`SQLITE_BUSY` code 5 / 517），标签 add/remove 共 **210/480** 个错误样本（writes 批总计 210/1470）。20 标签上限在本次试验中未被突破（最终 20、19 个标签，审计无文件 >20），但顺序控制实验正确返回 400；并发时大量合法写入失败，**“并发无 500”要求未通过**。根因指向 `tags::add_file_tag` / `remove_file_tag` 的 deferred 事务读后升级写锁与 SQLite 单写者冲突。
- **下载队列限流有效（轻量 fake 验证）**：`PATCH /api/settings` 设 `maxConcurrentDownloads=2` / `4`；队列 5 / 8 个任务，观测到最大 active 并发分别 **2 / 4**，最大 queued 3 / 4，从未超限，任务全部归档 `done`，排空耗时 2309 / 1552 ms（fake 下载延迟 700 ms）。不代表真实 yt-dlp 网络吞吐。
- **重复下载检查**（`POST /api/downloads/check` 扫描 `dupe-scan/` 500 个无关 `.mp4`）：并发 1 p50 **76.21 ms** / 12.88 RPS；并发 8 p50 100.42 ms / 75.69 RPS；并发 10 p50 127.33 ms / 75.63 RPS，0 错误。
- **SSE**：40 条 `/api/events` 连接全部 200；8 次设置变更触发每连接各收到 8 个 `change` 事件（合计 **320/320**）；进程 WorkingSet 16.0 → 18.7（打开后）→ 19.0（事件后）→ 16.3 MB（关闭后），没有观测到断流或积压。
- **前端体积**：最大 JS `assets/index-BDtIqMvh.js` **720,095 B**（gzip-6 226,645 B / 31.5%；brotli-11 190,828 B / 26.5%）；最大 CSS `assets/index-DqyuZ5Br.css` **115,146 B**（gzip-6 25,099 B / 21.8%；brotli-11 21,064 B）。首屏 HTML+主 JS+runtime+CSS 合计 **837,638 B**，gzip-6 估算 **253,081 B**、brotli-11 估算 **212,911 B**。实测服务端返回这些静态资源时 `Content-Encoding` 为 `null`（未做协商压缩）。

## 2. 环境、版本与数据集

### 2.1 主机与软件

| 项目 | 值 |
| --- | --- |
| 主机（单一 Windows 机器） | AMD Ryzen 5 5600G with Radeon Graphics；6 物理核 / 12 逻辑处理器；最高频率 3901 MHz |
| 内存 | 29,948,784,640 B（27.9 GiB） |
| 操作系统 | Microsoft Windows 11 专业版，10.0.26300，Build 26300，64 位（x64） |
| 工作区所在盘 | D:，总 682.9 GB，测试时可用约 45.3 GB（非独占机器，其他进程同时在运行） |
| PowerShell | 5.1.26100.10248（采样使用 `Get-Process`） |
| Node.js | v24.20.0（V8 13.6.233.17-node.53；内置 `node:sqlite` SQLite 3.53.4；HTTP 客户端为内置 `node:http`） |
| Rust / Cargo | rustc 1.98.1 (48a229cea 2026-09-01) / cargo 1.98.1 |
| pnpm | 12.6.0 |
| Git 工作区 | branch `main`，基准时 HEAD `637921632f2bbbe87521487a706753ba2e972f59` |
| 服务端二进制 | `target/release/meridian-server.exe`，7,428,608 B，mtime 2026-12-18T12:41:05.771Z，SHA-256 `e66037aa2659a0b9986f8f9dcff4092b64233806aa18c0025982aef8538b670a`；`/api/health` 与 `/api/system` 返回 version `0.1.0` |
| fake yt-dlp | `target/debug/meridian-fake-ytdlp.exe`，296,960 B，SHA-256 `8ee98a9def5383a7ca9320fcecb7b9676745f9ed245c39323aee4bc1a156a855` |
| 真实工具探测（`/api/system`） | ffmpeg 9.1、ffprobe 9.1 可用（用于重复检查 probe 与下载后完整性扫描）；下载队列并发测试由 fake yt-dlp 完成 |
| 端口隔离 | 仅在允许的 **8802–8809** 范围内动态选空闲端口；启动后校验监听 socket 的 `OwningProcess` 等于自己 spawn 的 PID（防并行任务抢端口）。**未使用 8787**（lead 的演示服务保持运行，未操作它） |

### 2.2 数据集（全部位于 `.scratch/perf-*`，隔离于产品/demo）

| 数据集 | 共享根 | 规模与内容 | 数据目录与种子 |
| --- | --- | --- | --- |
| 500 | `.scratch/perf-share-500` | 根 500 文件 + `sub/` 500 文件 + nested/special 小夹具，共 1005 文件；根下 4 个目录 | `.scratch/perf-data-500`；SQLite 种子：50 标签、1050 `file_tags`、500 `videos`（20 个上传者、1 个 extractor）、100 条 `download_history`（80 done / 10 error / 10 canceled）；种子耗时 18 ms，DB 462,848 B |
| 2000 | `.scratch/perf-share-2000` | 根 2000 文件 + `sub/` 2000 文件 + 夹具，共 4005 文件；根下 4 个目录 | `.scratch/perf-data-2000`；50 标签、4200 `file_tags`、2000 `videos`、400 条历史（320 done）；种子 51 ms，DB 1,466,368 B |
| 5000（核心主数据集） | `.scratch/perf-share` | 根 **5000** 文件（每 20 个中有 1 个 `file-NNNNN-scalehit.txt`，共 250 个；其余 `file-NNNNN.txt`）+ `sub/` 5000 文件 + nested/special/empty/media/dupe-scan/Downloads 等；`special/small.txt` 1024 B（0x41 填充）；`media/allzero-128m.bin` **134,217,728 B（128 MiB，ftruncate 全零文件）**；`dupe-scan/` 500 个无关 `.mp4`；初始共 10,506 个文件（另有 7 个根下目录），队列测试后新增 13 个 fake 下载文件在 `perf-dl-c2/`、`perf-dl-c4/` 子目录（根下目录变为 9 个，根文件仍为 5000，含 fake 文件共 10,519 个文件） | 核心读测试先在**全新空 DB**（`.scratch/perf-data` 清空后由 release server 建表）上测；随后写入队列阶段重新清空 DB 做写/队列/SSE；规模趋势阶段再清空并直接 `node:sqlite` 种子：50 标签、**10,500 `file_tags`**、**5000 `videos`**、**1000 条 `download_history`**（800 done / 100 error / 100 canceled）；种子 94 ms，DB 3,452,928 B |

说明：

- 规模阶段种子策略：每个根文件 2 个标签（轮转 50 个标签），`sub/` 每 10 个文件 1 个标签，合计 `2N + N/10 = 2.1N` 条 `file_tags`；videos 的 title 为 `Perf Video NNNNN synthetic benchmark clip`，uploader 轮转 20 个，描述为合成文本；历史记录覆盖近 7 天，`archived_at` 每 10 分钟递减，done 记录带 10 MiB 级 `file_size`。
- 种子通过 Node 24 内置 `DatabaseSync` 直接向隔离的 perf SQLite 写入（先启动一次 release server 创建表，再停服写库、再启服测）；**不是走产品 API**，因此规模数字是“合成元数据 + 真实 HTTP/SQLite/文件系统路径”的结果。
- 生成脚本：既有 `.scratch/perf-generate-data.mjs`（仅生成 share 文件）+ 本次 `.scratch/perf-scale.mjs`（种子与规模测试）；没有改动 `demo-data`、`Meridian Space`、`apps/`、`crates/`。

## 3. 方法与局限

### 3.1 测量方法

- **客户端**：Node 24 `node:http` + `http.Agent({ keepAlive: true, maxSockets: concurrency, scheduling: 'lifo' })`；每项先预热（warmup 为 5–50 次，见 raw），再统计 samples（小接口 100–300，大文件全量 6–8 次）。计时从发起请求到完整读完响应体（毫秒），p50/p95/p99 为对成功样本的线性插值分位数（`perf-lib.mjs` 的 `summarizeLatencies`），RPS = samples / 计时墙钟时间。错误按非 2xx 或校验失败计入 `errorCount` / `errorRate`；标签并发写另记 `errorLatencyMs` 与错误响应样本。`avg`、`min`、`max`、状态码分布、socket 复用率都在 raw 中。
- **令牌**：每个 server 进程用 `--token <crypto.randomBytes(24).hex>` 启动；除 `/api/health` 外所有 API 使用 `Authorization: Bearer <token>`。`/api/health` 基准不带 Authorization。原始数据不保存令牌。
- **冷启动**：`spawn` release 可执行文件，记录从 spawn 前到 `/api/health` 返回 `{status:"ok"}` 的墙钟（wallReadyMs，含 spawn 与 5 ms 轮询粒度）；全新 DB 7 次（每次删除并重建 `.scratch/perf-data` 后启动、停止），随后已有 DB 热重启 4 次。健康后立刻用 `Get-Process` 记录 WorkingSet/Private/CPU/Threads。
- **进程与峰值**：`Get-Process -Id <pid>` 采集 WorkingSet64、PrivateMemorySize64、PeakWorkingSet64、PeakPagedMemorySize64（raw 字段 `peakPrivateMB` 来自 `PeakPagedMemorySize64`）、CPU、Threads、Handles。核心 raw 与写入批另用 `perf-sampler.ps1` 每 100 ms 采样 WorkingSet/Private/CPU 写入 `.scratch/perf-mem-*.csv`。批平均 CPU% = CPU 秒增量 / 墙钟秒 × 100（单核百分比；12 逻辑核上限 1200%）。
- **静态资源**：Node `zlib.gzipSync`（level 6、9）与 `brotliCompressSync`（quality 5、11）对 `apps/web/dist` 原始文件估算；另用真实 HTTP GET 校验服务器实际响应头。
- **脚本**：`.scratch/perf-env.mjs`、`perf-frontend.mjs`、`perf-http-probe.mjs`、`perf-cold.mjs`、`perf-core-json.mjs`、`perf-core-raw.mjs`、`perf-writes.mjs`、`perf-scale.mjs <500|2000|5000>`、`perf-merge-raw.mjs`；启动命令均为 `node .scratch/perf-*.mjs`，工作目录 `D:\workpalce\meridian`。原始结果在 `docs/PERFORMANCE-RAW.json`（合并、已脱敏）以及 `.scratch/perf-raw-*.json`（分阶段原始件）。

### 3.2 局限与诚实披露

- 单机回环、单一 Node 客户端进程、共享主机（同时有 8787 演示服务、MCP 与其他后台进程）；未做绑核、实时优先级、关闭 Defender/索引或清空系统文件缓存。所有延迟是“暖 OS 缓存 + 本机回环 + 无并发他测流量”的结果，不能直接外推为跨网/冷缓存。
- `files-root` / `files-sub` / `search` 的延迟受文件系统状态与 Windows 安全扫描影响较大（同一项 p95/p99 尾部明显）；`health` 级别的小接口在并发 50 时也会受单 Node 客户端调度限制（此报告把它当作下限/参考）。
- 128 MiB 文件为 ftruncate 生成的全零文件，读路径与真实媒体容器相同（`tokio::fs::File` 流式读），但没有视频解码/网络因素；全量仅 6 个样本/并发（1、2 并发），用于 MB/s 与内存，不用于稳定 p99 推断。
- 计时基准共 **122 个测试点、14,932 个计时样本 + 1,685 个预热请求**（另加上限/队列/SSE/冷启动/探针试验），计时样本累计返回约 **3.28 GiB** 响应体；明细见 raw `totals`。`core-json` 批耗时 263 s（略超 2–3 分钟/批的建议值，原因是并发 1 下每个文件/搜索请求 0.25–0.53 s；未出现 OOM、崩溃或错误）；其余批 8–216 s。
- **未做/可选未做**：
  - **前端导航 TTFB / DCL / load：BLOCKED（可选未做）**。原因：本次未在隔离浏览器会话中运行 Playwright 导航计时，避免与并行任务共享的浏览器 MCP 会话互相干扰；只报告真实资源体积、压缩估算与服务器响应头。
  - **真实 yt-dlp 外网下载吞吐 / 真实 ffmpeg 完整性扫描负载：未测（非本次必需）**。下载队列仅用 `target/debug/meridian-fake-ytdlp.exe`（700 ms 延迟、无网络）验证调度限流与归档；真实媒体下载速度、分片线程、ffmpeg 扫描 CPU 与本报告的 fake 结果不可等同。
  - **Tauri 桌面 WebView / macOS / Linux：未测**。本机是 Windows 11，仅 release Web server。
  - **多 Range 单请求（`bytes=a-b,c-d`）**：按 API 设计返回 416，本次只测单 Range 请求的并发流（并发 1/8/16），未把多区间单请求当性能项。

## 4. 冷启动、内存与 CPU

### 4.1 冷启动

| 类型 | 次数 | wallReadyMs 均值 | 范围 | 中位 | 健康后 WorkingSet | 健康后 Private | 健康后 CPU 累计 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 全新数据目录（每次删 DB 重建表） | 7 | **153.75 ms** | 138.46–237.40 ms | 140.43 ms | 10.0–10.6 MB（均值 10.2） | 3.3–3.4 MB | 0.0156–0.0469 s |
| 已有 DB 热重启 | 4 | **124.98 ms** | 124.04–125.82 ms | 125.74 ms | 9.9–10.2 MB（均值 10.02） | 3.2–3.6 MB | 0.0313–0.0625 s |

全新 DB 的 7 次明细：237.40、139.20、141.48、140.43、138.46、140.50、138.78 ms（第一次为离群；7 次均值 153.75 ms）。服务停止由 `taskkill /T /F` + 端口释放轮询确认；启动错误/端口占用尝试由自有启动器校验 PID 归属后重试（最终成功的测量均来自自己的进程）。

### 4.2 满载前后进程资源（Get-Process / 采样器）

| 批次（测试内容） | 批墙钟 | 开始 WS→结束 WS | 开始 Private→结束 Private | 进程生命期 Peak WS / Peak Private | CPU 秒增量（批均单核%） | 采样器峰值 WS / Private |
| --- | --- | --- | --- | --- | --- | --- |
| 冷启动健康后（fresh ≤7 次） | — | 10.0–10.6 MB | 3.3–3.4 MB | 见 raw 每次快照 | 0.016–0.047 s 累计 | — |
| `core-json`（47 项 JSON 并发矩阵，含文件/搜索重负载） | 261.69 s | 10.1 → 20.2 MB | 3.3 → 15.0 MB | **91.8 MB / 114.7 MB** | +776.31 s，**296.7%** | 未采样（用 Get-Process 峰值） |
| `core-raw`（小文件 + 128MiB 全量 + Range） | 7.23 s | 10.1 → 11.8 MB | 3.4 → 5.6 MB | 20.9 MB / 15.1 MB | +4.67 s，64.6% | **20.8 MB / 15.1 MB**（62 样本） |
| `writes`（标签并发 + 重复检查 + 队列 + SSE） | 30.37 s | 9.9 → 16.3 MB | 3.2 → 9.9 MB | 19.1 MB / 12.8 MB | +31.09 s，102.4% | 19.0 MB / 12.8 MB（256 样本） |
| `scale-500`（种子 + 18 项） | 22.22 s | 10.0 → 24.5 MB | 3.3 → 18.8 MB | 24.9 MB / 18.8 MB | +47.81 s，215.2% | — |
| `scale-2000` | 80.23 s | 10.0 → 33.6 MB | 3.3 → 29.9 MB | 58.7 MB / 54.6 MB | +193.17 s，240.8% | — |
| `scale-5000`（种子 + 18 项） | 206.46 s | 10.0 → 82.1 MB | 3.3 → 77.5 MB | **116.8 MB / 124.2 MB** | +479.39 s，232.2% | — |

观察：

- 空闲启动占用很低（约 10 MB WS）；全量 128 MiB 流式下载没有造成整文件驻留，采样峰值 WS 仅 20.8 MB。Range/大文件流按 64 KiB 缓冲流式发送，内存表现符合设计预期。
- 真正的内存峰值来自**高并发返回大 JSON + 全量元数据富化 + 文件系统遍历**（`core-json` Peak WS 91.8 MB，`scale-5000` Peak WS 116.8 MB、Peak Private 124.2 MB）；结束时 WS 并未回到起点（scale-5000 结束 82.1 MB），反映运行时/分配器保留峰值页，不是持续泄漏（未做长时间稳定性复测）。
- CPU：`core-json` 全批平均消耗约 2.97 个逻辑核（296.7% 单核），其中文件/搜索 RPS 在并发 8 后基本见顶，属于服务端 CPU/系统调用瓶颈；`scale-5000` 平均约 2.32 核。`core-raw` 全量流式测试仅 64.6%，未吃满 CPU，吞吐受缓冲/IO/客户端循环影响更大。

## 5. 端点 × 并发结果

### 5.1 核心 JSON 端点（5000 文件，fresh DB，无标签/档案/历史）

请求全部带 Bearer（`health` 除外）。延迟单位 ms；错误率为错误请求数 / samples；`n(warm)` 中 warm 为预热次数。全部 47 个测试点错误率 0.00%。完整 `avg/min/max/bytesTotal/reusedSocketRate` 在 raw `coreJson.tests`。

| 端点（分组） | 并发 | n(warm) | p50 | p95 | p99 | avg | RPS | 错误率 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `/api/health`（无 token） | 1 | 300(20) | 0.173 | 0.239 | 0.314 | 0.183 | 4564.70 | 0.00% |
| `/api/health` | 8 | 300(20) | 1.230 | 1.855 | 2.155 | 1.268 | 6132.24 | 0.00% |
| `/api/health` | 32 | 300(32) | 4.610 | 6.286 | 6.737 | 4.487 | 6941.21 | 0.00% |
| `/api/health` | 50 | 300(50) | 5.977 | 7.702 | 8.039 | 5.875 | **8132.90** | 0.00% |
| `/api/system` | 1 | 150(15) | 0.305 | 0.445 | 0.616 | 0.342 | 2673.04 | 0.00% |
| `/api/system` | 8 | 150(15) | 0.795 | 1.151 | 1.520 | 0.856 | 8926.39 | 0.00% |
| `/api/system` | 10 | 150(15) | 1.022 | 1.561 | 1.650 | 1.051 | 9174.82 | 0.00% |
| `/api/overview` | 1 | 120(12) | 5.451 | 6.751 | 7.586 | 5.506 | 179.06 | 0.00% |
| `/api/overview` | 8 | 120(12) | 9.122 | 10.559 | 10.934 | 9.090 | 872.95 | 0.00% |
| `/api/overview` | 10 | 120(12) | 11.405 | 18.465 | 19.431 | 12.014 | 825.42 | 0.00% |
| `/api/overview` | 32 | 150(20) | 36.277 | 48.617 | 70.894 | 39.054 | 795.05 | 0.00% |
| `/api/files?path=` 根（5007 项） | 1 | 120(12) | **248.612** | 284.943 | 309.029 | 252.742 | 3.90 | 0.00% |
| `/api/files?path=` 根 | 8 | 120(12) | 434.378 | 511.757 | 547.081 | 440.722 | 17.78 | 0.00% |
| `/api/files?path=` 根 | 10 | 120(12) | 536.112 | 734.054 | 823.913 | 548.645 | 17.61 | 0.00% |
| `/api/files?path=` 根 | 32 | 120(20) | 1418.510 | 2333.786 | 2479.249 | 1463.228 | 20.53 | 0.00% |
| `/api/files?path=` 根 | 50 | 120(20) | **2037.403** | 2787.257 | 2911.776 | 1980.861 | 23.47 | 0.00% |
| `/api/files?path=sub` 子目录（5000 项） | 1 | 100(10) | 249.608 | 295.106 | 305.420 | 254.127 | 3.89 | 0.00% |
| `/api/files?path=sub` | 8 | 100(10) | 407.620 | 482.780 | 499.059 | 415.915 | 18.34 | 0.00% |
| `/api/files?path=sub` | 10 | 100(10) | 475.964 | 533.848 | 551.871 | 478.651 | 20.25 | 0.00% |
| `/api/files/search?q=scalehit&limit=300`（250 命中） | 1 | 100(10) | **274.404** | 321.491 | 343.463 | 277.919 | 3.59 | 0.00% |
| 同上 | 8 | 100(10) | 810.058 | 2862.664 | 3095.469 | 1089.627 | 7.16 | 0.00% |
| 同上 | 10 | 100(10) | 763.861 | 1350.281 | 3598.203 | 910.579 | 10.57 | 0.00% |
| 同上 | 32 | 100(20) | 1258.057 | 4373.009 | 4594.099 | 1778.592 | 16.32 | 0.00% |
| 同上 | 50 | 100(20) | 2140.425 | 3253.276 | 3299.478 | 2254.183 | 17.92 | 0.00% |
| `/api/files/search?q=needle&limit=100`（1 命中） | 1 | 100(10) | **394.141** | 1121.701 | 1949.523 | 529.634 | 1.89 | 0.00% |
| 同上 | 8 | 100(10) | 538.207 | 722.447 | 1017.579 | 565.304 | 13.90 | 0.00% |
| 同上 | 10 | 100(10) | 551.676 | 846.312 | 883.858 | 591.769 | 16.66 | 0.00% |
| 同上 | 32 | 100(20) | 1548.330 | 1723.081 | 1777.432 | 1525.088 | 19.38 | 0.00% |
| `/api/files/search?q=scalehit`（默认 limit=100，截断） | 1 | 100(10) | 60.307 | 100.970 | 111.993 | 65.958 | 15.11 | 0.00% |
| 同上 | 10 | 100(10) | 83.292 | 95.372 | 100.130 | 84.979 | 116.93 | 0.00% |
| `/api/files/facets`（fresh，空标签/作者） | 1 | 150(15) | 0.256 | 0.314 | 0.395 | 0.262 | 3487.90 | 0.00% |
| `/api/files/facets` | 8 | 150(15) | 1.127 | 1.444 | 1.640 | 1.135 | 6794.40 | 0.00% |
| `/api/files/facets` | 10 | 150(15) | 1.514 | 2.624 | 3.348 | 1.580 | 6164.85 | 0.00% |
| `/api/files/facets` | 32 | 150(20) | 4.961 | 13.838 | 14.194 | 5.700 | 5403.81 | 0.00% |
| `/api/files/facets` | 50 | 150(20) | 7.697 | 25.082 | 25.552 | 11.056 | 4261.19 | 0.00% |
| `/api/parse-items`（fresh 空队列） | 1 | 150(15) | 0.212 | 0.244 | 0.288 | 0.219 | 4117.66 | 0.00% |
| `/api/parse-items` | 8 | 150(15) | 1.052 | 1.320 | 1.446 | 1.056 | 7307.84 | 0.00% |
| `/api/parse-items` | 10 | 150(15) | 1.241 | 1.604 | 1.737 | 1.278 | 7555.72 | 0.00% |
| `/api/downloads`（fresh 空队列） | 1 | 150(15) | 0.212 | 0.243 | 0.263 | 0.216 | 4172.45 | 0.00% |
| `/api/downloads` | 8 | 150(15) | 0.946 | 1.155 | 1.217 | 0.948 | 8142.22 | 0.00% |
| `/api/downloads` | 10 | 150(15) | 1.396 | 1.689 | 1.712 | 1.355 | 7161.75 | 0.00% |
| `/api/history/downloads?limit=200`（fresh 0 行） | 1 | 150(15) | 0.245 | 0.338 | 0.378 | 0.255 | 3587.82 | 0.00% |
| 同上 | 8 | 150(15) | 1.020 | 1.177 | 1.198 | 1.006 | 7687.30 | 0.00% |
| 同上 | 10 | 150(15) | 1.429 | 1.709 | 1.762 | 1.406 | 6910.98 | 0.00% |
| `/api/library?limit=24`（fresh 0 条） | 1 | 150(15) | 0.335 | 0.435 | 0.563 | 0.349 | 2675.14 | 0.00% |
| 同上 | 8 | 150(15) | 1.140 | 1.366 | 2.513 | 1.179 | 6044.61 | 0.00% |
| 同上 | 10 | 150(15) | 1.397 | 2.179 | 2.421 | 1.441 | 6727.63 | 0.00% |

注：fresh DB 下 facets、history、library 的 SQL 只处理很少行，数字用于对照空载成本；带 50 标签/5000 视频/1000 历史时的规模结果见 §6。`files-root` 的响应体约 785,634 B，`files-sub` 约 795,186 B，`search-hit` 约 43,570 B；`files-root` 在并发 32/50 时 socket 复用率 0.90/0.75（高并发有新连接建立）。

### 5.2 小文件、128 MiB 全量与 Range

5000 文件共享根；128 MiB 为 `media/allzero-128m.bin`；Range 为 `bytes=67108864-68157439`（从 64 MiB 偏移读 1 MiB）。全量样本量较小（预热 2 次 + 6 个计时样本/并发），仅用于吞吐与内存；所有请求 200/206 校验通过，错误 0。

| 端点 | 并发 | n(warm) | p50 | p95 | p99 | avg | RPS | 吞吐 | 错误率 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `/api/files/raw?path=special/small.txt` 1 KiB | 1 | 120(12) | 0.610 | 0.913 | 1.176 | 0.645 | 1415.16 | 1.4 MiB/s | 0.00% |
| 同上 | 8 | 120(12) | 1.868 | 2.648 | 3.004 | 1.979 | 3875.64 | 3.8 MiB/s | 0.00% |
| 同上 | 10 | 120(12) | 2.366 | 4.011 | 4.323 | 2.562 | 3765.38 | 3.7 MiB/s | 0.00% |
| 同上 | 32 | 100(20) | 8.785 | 21.665 | 22.449 | 9.824 | 2952.12 | 2.9 MiB/s | 0.00% |
| `/api/files/raw?path=media/allzero-128m.bin` 全量 128 MiB | 1 | 6(2) | **296.390** | 421.127 | 447.892 | 315.700 | 2.72 | **348.8 MiB/s**（365.7 MB/s） | 0.00% |
| 全量 128 MiB | 2 | 6(2) | **511.104** | 649.363 | 670.116 | 522.723 | 3.31 | **423.9 MiB/s**（444.5 MB/s） | 0.00% |
| 1 MiB Range（64 MiB 偏移） | 1 | 120(5) | 2.529 | 11.912 | 25.860 | 4.138 | 209.05 | **209.1 MiB/s** | 0.00% |
| 1 MiB Range | 8 | 120(16) | 23.207 | 40.440 | 52.160 | 24.593 | 311.16 | **311.2 MiB/s** | 0.00% |
| 1 MiB Range | 16 | 160(16) | 43.552 | 52.787 | 64.170 | 41.300 | 349.40 | **349.4 MiB/s** | 0.00% |

注：吞吐按 `bytesTotal / wall秒` 计算（含响应头，MiB=1048576）；全量 6 个样本/并发 + 2 预热，本批 9 个测试点总共 872 个计时样本、约 2.03 GB 响应体。全量样本少，其 p95/p99 仅供参考。

## 6. 数据集规模趋势（种子元数据）

以下均为种子后 fresh release server + 真实 HTTP；错误率全部 0.00%（n=100/120，每单元格 `p50 / p95 / p99 ms ; RPS`，p50/p95/p99 为 ms，RPS 为 requests/s）。完整 avg/预热等见 raw `scale`。

### 6.1 并发 1

| 端点 | 500 文件：p50 / p95 / p99 ; RPS | 2000 文件：p50 / p95 / p99 ; RPS | 5000 文件：p50 / p95 / p99 ; RPS |
| --- | --- | --- | --- |
| `/api/files?path=`（根） | 34.276 / 43.720 / 65.830 ; 27.25 | 145.911 / 175.044 / 190.439 ; 6.65 | **348.957 / 600.098 / 1008.066 ; 2.45** |
| `/api/files?path=sub` | 34.409 / 43.816 / 45.730 ; 27.51 | 142.908 / 168.771 / 172.536 ; 6.85 | 329.064 / 400.967 / 489.099 ; 2.93 |
| `/api/files/search?q=scalehit&limit=300` | 34.007 / 42.496 / 43.798 ; 28.48 | 131.289 / 154.537 / 160.617 ; 7.49 | 330.244 / 388.740 / 400.188 ; 2.97 |
| `/api/files/search?q=needle&limit=100` | 32.782 / 44.000 / 49.028 ; 29.08 | 124.725 / 146.150 / 157.464 ; 7.85 | 377.758 / 532.882 / 604.391 ; 2.54 |
| `/api/files/facets` | 0.795 / 1.167 / 1.310 ; 1089.99 | 1.820 / 2.715 / 3.227 ; 489.09 | 5.421 / 9.108 / 11.029 ; 168.36 |
| `/api/library?limit=24` | 0.741 / 1.011 / 1.286 ; 1144.78 | 1.328 / 1.683 / 2.155 ; 684.59 | 2.198 / 4.369 / 6.213 ; 377.29 |
| `/api/library?q=Perf%20Video%20001&limit=24` | 0.956 / 1.391 / 2.010 ; 896.56 | 1.890 / 2.742 / 3.065 ; 477.19 | 5.265 / 7.955 / 8.952 ; 179.41 |
| `/api/history/downloads?limit=200` | 2.742 / 3.850 / 5.443 ; 286.67 | 4.403 / 5.717 / 6.014 ; 186.76 | 5.842 / 9.823 / 14.843 ; 131.57 |
| `/api/overview` | 2.019 / 2.773 / 2.916 ; 450.04 | 4.368 / 5.500 / 6.112 ; 214.06 | 10.422 / 14.389 / 17.077 ; 89.61 |

### 6.2 并发 10

| 端点 | 500 文件：p50 / p95 / p99 ; RPS | 2000 文件：p50 / p95 / p99 ; RPS | 5000 文件：p50 / p95 / p99 ; RPS |
| --- | --- | --- | --- |
| `/api/files?path=`（根） | 73.286 / 101.199 / 107.140 ; 126.61 | 301.597 / 367.548 / 396.383 ; 31.58 | **749.001 / 1030.606 / 1084.020 ; 12.47** |
| `/api/files?path=sub` | 69.882 / 91.666 / 95.740 ; 132.65 | 283.332 / 357.151 / 372.140 ; 33.92 | 691.469 / 937.363 / 969.377 ; 13.37 |
| `/api/files/search?q=scalehit&limit=300` | 72.289 / 86.784 / 91.642 ; 132.95 | 299.910 / 365.178 / 370.692 ; 32.41 | 741.309 / 920.941 / 979.525 ; 12.82 |
| `/api/files/search?q=needle&limit=100` | 70.456 / 90.936 / 93.988 ; 134.58 | 272.421 / 347.516 / 355.016 ; 34.78 | 690.887 / 935.925 / 984.051 ; 13.52 |
| `/api/files/facets` | 3.283 / 5.018 / 5.715 ; 2853.90 | 12.988 / 22.818 / 24.432 ; 675.08 | 33.979 / 56.916 / 62.392 ; 261.84 |
| `/api/library?limit=24` | 2.772 / 4.154 / 5.435 ; 3171.88 | 2.719 / 5.447 / 6.460 ; 3176.50 | 4.333 / 7.491 / 8.952 ; 1940.93 |
| `/api/library?q=Perf%20Video%20001&limit=24` | 3.140 / 4.679 / 5.224 ; 2910.94 | 4.415 / 7.168 / 7.859 ; 2007.13 | 9.483 / 13.861 / 15.149 ; 979.82 |
| `/api/history/downloads?limit=200` | 15.591 / 21.319 / 24.085 ; 592.06 | 35.539 / 44.365 / 47.848 ; 260.04 | 34.847 / 50.049 / 60.649 ; 262.94 |
| `/api/overview` | 4.051 / 5.765 / 6.361 ; 2242.89 | 8.118 / 14.355 / 17.180 ; 1093.64 | 22.499 / 31.186 / 32.859 ; 416.97 |

趋势解读：

- **读文件/列表的主成本随 N 近似线性增长**：500→5000（10 倍），`files-root` 并发 1 p50 34.28→348.96 ms（10.2 倍），并发 10 RPS 126.61→12.47（约 1/10）。这既来自 `read_entries_blocking` 对每个目录项的多轮 `symlink_metadata`/`metadata`/`modified` 调用，也来自 `list_files`/`search_files` 每次请求都调用 `load_enrichment` 全表加载 `file_tags JOIN tags`、`file_links JOIN videos`、以及**全部 `videos`**（`files.rs:428-493`、`:535`、`:646`）。在 5000 种子数据下，每次根目录读取都额外加载 10,500 条标签关联与 5000 条视频，即使当前目录只返回/只命中很少条目。
- **搜索随树大小增长**：`q=needle` 只命中 1 个深层文件，但需要 BFS 整个目录树；`q=scalehit&limit=300` 虽有 250 命中，因未达到 300 上限也会继续扫描完整树，因此两者延迟接近。`/api/files/search?q=scalehit` 默认 limit=100 提前截断，延迟从 274 ms 降到 60 ms（fresh DB），说明“命中数/limit”决定扫描停止时机。
- **数据库聚合端点增长较慢但可测**：`facets` 并发 1 0.80→5.42 ms（约 6.8 倍）；`library` 2.20 ms、`library-q`（LIKE 三列全表）5.27 ms；`history` 5.84 ms（1000 行）；`overview` 10.42 ms（约 5.2 倍）。并发 10 下 `overview` 22.50 ms（89.6→417 RPS），`facets` 33.98 ms（RPS 从 2854 降到 262），`history` 34.85 ms（RPS 约 263），这些聚合端点在并发下受 SQLite 连接池/CPU 竞争影响明显。
- **full-width `files-root` 并发收益有限**：500 文件 c1→c10 RPS 27.25→126.61（4.6×），但 5000 文件 c1→c10 RPS 2.45→12.47（5.1×）后继续增加并发已接近平台（fresh DB c32 20.53、c50 23.47 RPS，p50 却升到 1418/2037 ms）。说明瓶颈是服务端 CPU/系统调用，而不是队列等待；提高并发只会抬高延迟。

## 7. 写入、队列与 SSE

### 7.1 设置读取与并发标签写入

标签并发测试在清空 DB 后的 5000 文件数据集上进行；每个 add 请求体带**不同**的新标签名，每个 remove 先顺序预创建不同标签再并发删除（预创建不计时）。延迟统计为成功样本；错误率含失败请求，失败均为 HTTP 500 `internal_error`，响应示例 `database error: error returned from database: (code: 5) database is locked`（也观测到 code 517 `SQLITE_BUSY_SNAPSHOT`）。

| 请求 | 并发 | n(warm) | 成功/错误 | p50 | p95 | p99 | avg（成功） | RPS | 错误率 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `GET /api/settings` | 1 | 150(15) | 150/0 | 0.331 | 0.463 | 0.802 | 0.354 | 2505.10 | 0.00% |
| `GET /api/settings` | 8 | 150(15) | 150/0 | 1.760 | 2.581 | 5.555 | 1.847 | 4193.24 | 0.00% |
| `GET /api/settings` | 10 | 150(15) | 150/0 | 2.514 | 3.944 | 4.036 | 2.612 | 3684.59 | 0.00% |
| `POST /api/files/tags/add`（不同标签） | 1 | 120(8) | 120/0 | 0.881 | 1.401 | 1.824 | 0.962 | 971.20 | 0.00% |
| 同上 | 8 | 120(16) | **65/55** | 2.415 | 3.407 | 4.450 | 2.498 | 3479.27 | **45.83%** |
| 同上 | 10 | 120(16) | **66/54** | 2.439 | 2.958 | 3.362 | 2.433 | 4216.44 | **45.00%** |
| `POST /api/files/tags/remove`（不同预创建标签） | 1 | 120(8) | 120/0 | 0.776 | 1.149 | 1.456 | 0.806 | 1170.33 | 0.00% |
| 同上 | 8 | 120(16) | **72/48** | 1.663 | 4.731 | 7.163 | 2.092 | 4058.44 | **40.00%** |
| 同上 | 10 | 120(16) | **67/53** | 1.980 | 3.014 | 5.164 | 2.195 | 4675.26 | **44.17%** |

标签写入/删除全部 480 个计时样本中 210 个为 HTTP 500（43.75%）；顺序（并发 1）正常且很快（p50 <1 ms），并发 8/10 下错误大量出现，说明不是单个请求慢，而是 SQLite 事务并发控制问题。

**20 标签上限并发/顺序试验**（直接读 SQLite 校验最终标签数；非计时基准）：

| 试验 | 文件 | 顺序预置标签 | 并发追加 | 并发 | 结果 | 最终标签数 | 是否 >20 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| lima | `special/small.txt` | 15（全部 200） | 20 个不同新标签 | 20 | 5×200，15×500（code 5 / 517 locked） | 20 | 否 |
| limb | `nested/l1/l2/medium-b.md` | 18（全部 200） | 8 个不同新标签 | 8 | 1×200，7×500（code 5 locked） | 19 | 否 |
| limc（顺序控制） | `nested/top-c.json` | 20（全部 200） | 1 个额外标签 | 1 | **400** `每个文件最多添加 20 个标签` | 20 | 否 |

标签试验后 DB 审计：`tags=449`、`file_tags=449`、单文件最大标签数 **20**、`filesOver20=[]`。结论：本次没有复现“超过 20”越界；但 `add_file_tag`/`remove_file_tag` 在真实并发下大量返回 500，**“同时验证 20 上限不越界/无 500”中“无 500”未通过（FAIL/BLOCKED）**。此外上限的“计数-插入”虽在同事务内，但 deferred 事务在并发下会失败，只有改为立即写事务/单写者后才能在并发下可靠保持不变量。

### 7.2 重复下载检查（可选端点）

`POST /api/downloads/check`，body `{parseId, downloadDir:"dupe-scan"}`；解析项 `http://example.test/perf-check-ready` 由 fake yt-dlp 快速解析为 ready；目录 `dupe-scan/` 有 500 个无关 `.mp4`。校验 `checkedFiles=500`、`probeAvailable=true`、返回非空 duplicate token。

| 端点 | 并发 | n(warm) | p50 | p95 | p99 | avg | RPS | 错误率 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `POST /api/downloads/check`（扫描 500 文件） | 1 | 100(10) | **76.209** | 85.352 | 89.268 | 77.515 | 12.88 | 0.00% |
| 同上 | 8 | 100(10) | 100.418 | 111.227 | 113.228 | 101.459 | 75.69 | 0.00% |
| 同上 | 10 | 100(10) | 127.327 | 187.503 | 191.068 | 131.420 | 75.63 | 0.00% |

并发 10 相比并发 1 吞吐约 5.9×，但 p50 增至 1.67×；每请求遍历 500 个文件、对每个媒体文件 `canonicalize` + `metadata`（`duplicates.rs:228-306`），在 500 规模上已约 76 ms，目录更大时会线性变慢。

### 7.3 下载队列并发上限（fake yt-dlp）

`PATCH /api/settings` 设置并回读 `maxConcurrentDownloads`；fake yt-dlp 下载延迟 700 ms；HTTP 轮询 `/api/downloads` 每约 25 ms 记录 active（`downloading+processing+verifying`）。

| 轮次 | PATCH 设置 | 入队/开始 | 观测 maxActive | maxQueued | 排空耗时 | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| A | `maxConcurrentDownloads=2`（200，4.83 ms；回读 2） | 5 个 URL → 5 个 parse ready（104 ms），5 个 start 全 200 | **2**（`reachedLimit=true`，无越界） | 3 | 2309 ms | 5/5 归档 `done`，单任务 751–761 ms |
| B | `maxConcurrentDownloads=4`（200，13.28 ms；回读 4） | 8 个 URL → 8 个 parse ready（108 ms），8 个 start 全 200 | **4**（`reachedLimit=true`，无越界） | 4 | 1552 ms | 8/8 归档 `done`，单任务 749–758 ms |

- 轮次 B 观测时间线（压缩重复轮询）：约 757 ms 时 `total=4, queued=0, downloading=4`；约 1412 ms 时 `total=3, verifying=2`；约 1505 ms 清空。轮次 A 类似：先 2 active + 3 queued，再 2 verifying，再推进下一批。
- 结束后 `/api/downloads` 为空，`/api/history/downloads` 总数 13（5+8），`/api/settings` 回读 `maxConcurrentDownloads=4`。快速路径启动耗时每次约 2.5–16.9 ms（含 `start_lock` 串行化）。fake 输出仅 74 B 的假文件，ffmpeg 扫描失败会按设计跳过校验；这**只验证调度器并发上限/归档流程**，不验证真实网络下载并发、yt-dlp 分片内存或 ffmpeg 校验 CPU。

### 7.4 SSE 40 连接

40 条原始 HTTP `/api/events` 长连接（带 Bearer，`Accept: text/event-stream`，无连接池复用）；全部返回 200，`content-type: text/event-stream`、`cache-control: no-cache`。连接建立后，依次发送 8 次 `PATCH /api/settings`（`maxConcurrentDownloads` 在 1 与 4 间交替，全部 200，单次 1.8–13.5 ms），每次成功 PATCH 发布一个 `settings` 事件。等待 1.8 s 后统计：

- 收到事件：**320/320**（每连接 8 个，分布 `{8: 40}`；事件 kind 全部 `settings`）；未观测到 keepalive 注释（观察窗约 3.1 s，15 s keepalive 未到期），无断流。
- 进程内存：打开前 WS **16.0 MB** / Private 9.4 MB；40 连接打开后 WS **18.7 MB** / Private 12.4 MB；事件后 WS **19.0 MB** / Private 12.8 MB；关闭 500 ms 后 WS **16.3 MB** / Private 9.9 MB。即 40 条空闲 SSE 约增加 **+2.7 MB WS / +3.0 MB Private**（约 68–75 KB/连接），关闭后基本回收。

## 8. 前端资源体积

### 8.1 dist 文件与压缩估算（Node zlib）

`apps/web/dist` 共 21 个文件（19 个在 `assets/`，另有 `index.html`、`favicon.svg`），总原始体积 1,183,426 B。以下 gzip/brotli 为 Node `zlib.gzipSync`/`brotliCompressSync` 在原始文件上的估算，**不是**当前服务器实际线上传输体积。

| 文件 | 原始 B | gzip-6 B（比例） | gzip-9 B | brotli-5 B | brotli-11 B（比例） |
| --- | --- | --- | --- | --- | --- |
| **JS 最大** `assets/index-BDtIqMvh.js` | **720,095** | **226,645（31.5%）** | 226,196 | 211,401 | **190,828（26.5%）** |
| **CSS 最大（也是唯一）** `assets/index-DqyuZ5Br.css` | **115,146** | **25,099（21.8%）** | 24,923 | 23,670 | **21,064（18.3%）** |
| `assets/layout-fetched-BYLQk0UZ.js` | 36,827 | 11,626 | 11,568 | 11,451 | 10,572 |
| `assets/drag-measure-BVoww9GH.js` | 14,813 | 5,220 | 5,204 | 5,094 | 4,736 |
| `assets/measure-Dco772aO.js` | 2,833 | 1,273 | 1,273 | 1,178 | 1,128 |
| `assets/rolldown-runtime-Dl_DZoUm.js` | 590 | 356 | 356 | 331 | 318 |
| `assets/core-CwxXejkd.js` | 95 | 108 | 108 | 83 | 97 |
| `index.html` | 1,807 | 981 | 981 | 789 | 701 |
| `favicon.svg` | 680 | 347 | 347 | 323 | 309 |
| JS 合计（6 文件） | 775,253 | 245,228 | 244,705 | 229,538 | 207,679 |
| CSS 合计（1 文件） | 115,146 | 25,099 | 24,923 | 23,670 | 21,064 |
| WOFF2 字体（12 文件，已压缩格式，gzip 不再变小） | 290,540 | 290,805 | 290,805 | 290,544 | 290,545 |

- `index.html` 引用：module script `/assets/index-BDtIqMvh.js`、modulepreload `/assets/rolldown-runtime-Dl_DZoUm.js`、stylesheet `/assets/index-DqyuZ5Br.css`，另有 728 B 内联 `<style>` 启动样式。
- **首屏引用资源合计**（HTML + 上述 JS + runtime + CSS）：原始 **837,638 B**；gzip-6 估算 **253,081 B**（-69.8%）；brotli-5 236,191 B；brotli-11 **212,911 B**（-74.6%）。其余按路由/功能拆出的 JS 与字体未计入首屏。

### 8.2 实际服务端响应头（真实 HTTP 探针）

启动 release server（500 文件数据集 + 种子 DB，8807）GET 静态资源并检查响应头：

| 资源 | 状态 | Content-Length / 实收 | Content-Encoding | Cache-Control | CSP |
| --- | --- | --- | --- | --- | --- |
| `/`（index.html） | 200 | 1,807 B | **null** | `no-cache` | 有（`default-src 'self'; ...`） |
| `/assets/index-BDtIqMvh.js` | 200 | 720,095 B | **null** | `public, max-age=31536000, immutable` | 无（仅 HTML 带 CSP） |
| `/assets/index-DqyuZ5Br.css` | 200 | 115,146 B | **null** | `public, max-age=31536000, immutable` | 无 |
| `/assets/rolldown-runtime-Dl_DZoUm.js` | 200 | 590 B | **null** | `public, max-age=31536000, immutable` | 无 |

结论：内嵌静态资源已正确带哈希长缓存，但**没有 gzip/brotli 协商压缩**；主 JS 单 chunk 720 KB、首屏未压缩传输 838 KB。若增加预压缩或中间件压缩，按 gzip-6 估算首屏可少传约 **584.6 KB**（838→253 KB，降 69.8%）；brotli-11 可到 212.9 KB（降 74.6%）。由于本机回环带宽不是瓶颈（`/api/health` 可达 8k RPS），这一项主要影响真实局域网/Wi-Fi 首访与移动端，不改变后端 CPU 瓶颈。

HTTP 探针同时确认令牌策略：`GET /api/files?path=` 无 Authorization 返回 **401** `{"code":"unauthorized","message":"需要有效的访问令牌"}`；错误 Bearer 也是 401；带正确 Bearer 的 `/api/system` 返回 200（`version 0.1.0`，`shareRootName perf-share-500`，`tools.ytDlp/ffmpeg/ffprobe` 均为 true，`server.host 127.0.0.1`，`tokenRequired true`）；无 token 的 `/api/health` 返回 200。

前端导航 TTFB/DCL/load：**BLOCKED（可选未做）**，原因见 §3.2；未编造浏览器导航数字。

## 9. 瓶颈分析与优化建议

### P0（优先修复：正确性/可用性 + 主性能瓶颈）

1. **SQLite 并发写锁导致标签写 500（可用性/数据面 P0）**
   - 现象：并发 8/10 时 `POST /api/files/tags/add` 错误率 45.83%/45.00%，`remove` 40.00%/44.17%，错误均为 `database error ... (code: 5) database is locked` 或 code 517；顺序并发 1 为 0 错误。上限试验中 20/8 并发也分别有 15/7 个 500。
   - 定位：`crates/meridian-core/src/tags.rs:102`（`add_file_tag`）、`:179`（`remove_file_tag`）使用 `pool.begin()`（SQLite 默认 `BEGIN DEFERRED`），事务内先 `SELECT` 再 `INSERT/DELETE/UPDATE`；多连接同时读后升级为写事务时，SQLite 立即报 BUSY/BUSY_SNAPSHOT，`db.rs:163-178` 的 `busy_timeout(5s)` 对“升级失败”不生效。`archive_job`（`workers.rs:491`）、`start_download`（`service.rs:1005`）、`update_settings`（`service.rs:313`）等也有相似的读后写事务，需要一并审计。
   - 建议：
     - 所有写事务改用 `BEGIN IMMEDIATE`（例如在专用连接上执行 `BEGIN IMMEDIATE` / sqlx 对应 API），让 `busy_timeout` 在**获取写锁**阶段等待，而不是在快照升级时失败；或加一个 `tokio::sync::Mutex` 的写串行化器（SQLite 本就单写者），让标签 add/remove/设置/归档共享同一把异步写锁。
     - 在核心层封装带抖动的重试（针对 `SQLITE_BUSY`、`SQLITE_BUSY_SNAPSHOT`、`SQLITE_LOCKED`，最多 3–5 次、指数退避 + 随机抖动），重试耗尽映射为 503/429 + 清晰中文提示，而非 500 并泄漏底层 SQL 错误（`http.rs:120-141` 的 `CoreError::Database` 当前统一成 500）。
     - 保持“20 标签上限检查 + 插入”在同一个立即写事务内，防止修复 500 后暴露超限；补并发测试（20/8 并发同时 add/remove）到回归套件。
2. **`/api/files` 与 `/api/files/search` 的全量富化 + 每次全量遍历（性能 P0）**
   - 现象：5000 文件 fresh DB 根列表 c1 p50 248.6 ms；种子 5000 后 349.0 ms（+100 ms），c10 达 749 ms、12.47 RPS；c50 更高到 2037 ms 而 RPS 仅 23.47（并发不扩容）。搜索 `needle` 扫描全树（初始约 1.05 万个文件及目录），c1 p50 394 ms（种子后 378 ms）、avg 530 ms，仅 1.89 RPS。
   - 定位：`files.rs:428-493` `load_enrichment` 每次加载**全部** `file_tags JOIN tags`、`file_links JOIN videos` 与**全部** `videos`（并建 HashMap）；`files::list_files`（`files.rs:535`）和 `search_files`（`files.rs:646`）无条件调用，即使当前目录/搜索只命中少量条目。`read_entries_blocking`（`files.rs:337-420`）对每个目录项做 `symlink_metadata` + `metadata` + `modified` 等多轮系统调用；`search_files_blocking`（`files.rs:666-778`）同步 BFS 每请求重新遍历并进行小写分配/逐目录 canonicalize。
   - 建议：
     - **按需富化**：先读目录/搜索结果得到 `file_key` 集合，再用 `WHERE file_key IN (...)` 分块查询 `file_tags/tags` 与 `file_links/videos`；不再每次查询全部 `videos`。只有文件名带 `[token]` 又未命中 `file_links` 的条目，才按 token 批量查询 `videos`；给 `videos(source_id COLLATE NOCASE)`（或规范化小写列）建索引，避免 by_source 全表扫描。
     - **元数据缓存**：为 `load_enrichment`/`get_facets` 建立带失效版本的进程内缓存（标签、归档、videos 解析变更时递增 epoch 或发 `Notify`）；当前标签/搜索每次请求 3 条全表 SQL，缓存后可将 5000 文件额外 +100 ms 的富化成本降到命中查询级别。
     - **目录索引/缓存**：`read_entries_blocking` 减少每个条目的元数据调用（优先 `DirEntry::file_type`，只在必要时 `metadata`），对目录列表做短 TTL 缓存并按目录 mtime/事件失效；把 `search` 改为后台维护的文件名索引（或启动时构建 + 变更增量更新），搜索直接在内存索引上匹配，仅对命中项 stat/enrich；至少为相同 `(root, q, limit)` 加有界 TTL 结果缓存，并在 c1/c10 复测。
     - 搜索命中达到 limit 时当前提前终止（默认 100 时 60 ms 已明显快）；UI 如不需要 250 条应保持较小 limit，同时把默认 100 的表现与 limit=300 区别展示。

### P1（高收益、较大影响首屏/扩展性）

1. **静态资源预压缩 + 路由拆分**（`crates/meridian-server/src/http.rs:619` `asset_response`）：当前 `Content-Encoding` 始终 null。构建时生成 `.br`/`.gz` 并与原文件一起嵌入（或启用 `tower_http::compression` 对 `text/javascript`/`text/css`/JSON 压缩，阈值如 1 KB），按 `Accept-Encoding` 返回 `Content-Encoding: br/gzip` + `Vary`；主 JS 720 KB→gzip6 227 KB / br11 191 KB，首屏 838 KB→253 KB / 213 KB。同时用路由动态 import/`manualChunks` 拆小 `index-BDtIqMvh.js`，降低解析与缓存失效率。
2. **`/api/downloads/check` 的目录扫描与重复 probe 缓存**（`service.rs:873`、`duplicates.rs:228`）：500 个无关 mp4 的单次 check p50 76 ms、c10 127 ms、RPS 仅 75.6。建议按 `(dir, mtime/size清单)` 缓存顶层候选文件列表与规范化文件名/标题索引；对非符号链接跳过逐项 `canonicalize`（只对 symlink 解析），目录项变化时失效。`probe_cache` 目前按完整路径+mtime+size 存在 `Mutex<HashMap>` 无上限，长期运行/大文件变动会有增长风险，建议 LRU + TTL 上限。
3. **`facets`、`library` 及历史列表的聚合与缓存**（`files.rs:780` `get_facets`；`service.rs:1241` `list_library`；`:1135` `parse_history`；`:1178` `download_history`）：
   - `get_facets` 每次 `GROUP BY` 全部 `file_tags JOIN tags` 与 `GROUP BY uploader` 全量 videos；`list_library` 每次执行过滤 COUNT + 数据页 + 两个 `GROUP BY`（uploader、extractor）查询，`q` 用三列 `LIKE '%...%'` 无法走普通索引。规模 500→5000 时 `facets` c10 3.28→33.98 ms、`overview` c10 4.05→22.50 ms、`library-q` c1 0.96→5.27 ms。建议：给 facets 建缓存（按标签/档案变更失效），`list_library` 的 uploader/extractor 选项单独缓存或低频刷新；为 `videos(title,uploader,description)` 建 **FTS5** 虚表（trigram 或 unicode61 + content 表），`q` 非空走 FTS5 并按 `last_parsed_at DESC,id DESC` 加入复合索引；把 `COUNT(*)` 与分页查询合并用窗口函数 `COUNT(*) OVER()` 或单独缓存 total。
   - `download_history` 每次独立 `COUNT(*)` 再 `SELECT ... LIMIT 200`；1000 行时响应 191 KB、c10 p50 34.85 ms、RPS 263（受行解码/JSON/网络拷贝影响）。建议计数随维护或缓存、分页改 `(archived_at,id)` 游标而非 OFFSET，并为大 JSON 响应启用 gzip/brotli；若前端列表不需要全部 32 列，可裁剪 DTO 或拆列表/详情接口。
4. **`/api/overview` 的重复扫描与多查询**（`service.rs:380-451`）：一次请求执行 9+ 个独立 `COUNT(*)`/`SUM` 查询，调用 `download_history(5)`（内部再次 `COUNT(*)` + 查询），调用 `list_parse_items()` 加载全部当前 parse_items 只取前 3 个 ready，`weekly_activity`（`:453-501`）把最近 7 天全部历史行取回 Rust 内存分组。1000 行时 c1 p50 10.42 ms、c10 22.50 ms（89.6/417 RPS），随历史增长线性变慢。建议单条 SQL 用 `COUNT(*) FILTER`/条件聚合或 CTE 返回 counts；`weekly` 直接在 SQL `GROUP BY` 日期（或维护日聚合表）；recent ready 用 `WHERE status='ready' ORDER BY ... LIMIT 3`，避免全量 `list_parse_items`；recent downloads 用窗口函数或复用一次查询；设置/状态变更触发的小缓存可进一步减少重复聚合。

### P2（次级优化与后续验证）

1. **大文件/Range 流式缓冲调优**（`http.rs:427-450`）：当前 `ReaderStream::with_capacity(file, 64*1024)`。实测全量并发 1 348.8 MiB/s、并发 2 423.9 MiB/s，Range 并发 16 349.4 MiB/s，峰值 WS 仅 20.8 MB，说明流式内存控制正确；吞吐仍远低于本机回环/磁盘能力，CPU 平均仅 64.6%，偏向每 64 KiB 调度的开销与客户端单线程。可试 256 KiB–1 MiB 缓冲、`TCP_NODELAY`/发送批量，生产环境若以局域网视频拖动为主重点测 1 MiB Range 的 p95（c16 p95 52.8 ms）。
2. **JSON 响应压缩**：`/api/files` 5000 根响应 0.79–1.19 MB、`/api/history/downloads?limit=200` 191 KB；对包含 `Accept-Encoding` 的 API 响应启用 gzip/brotli（注意高并发压缩 CPU 与延迟权衡，可设阈值和缓存压缩结果），预计显著降低局域网/Wi-Fi 传输。
3. **搜索/列表并发模型**：`search_files_blocking` 在 `spawn_blocking` 中同步遍历，c8/c10 相比 c1 的 RPS 提升有限且尾延迟高（fresh needle c1 p50 394 ms、c8 p50 538 ms/p95 722 ms、c32 p50 1548 ms）；索引化后可移除每请求阻塞任务，避免占满 blocking 线程池影响解析/下载归档。
4. **设置更新事务与 SSE 规模**：`update_settings`（`service.rs:313`）先读后逐键 upsert，两个 PATCH 并发可能相互覆盖不同字段，建议单条 upsert/事务；SSE 40 连接实测每连接约 +68–75 KB WS 且关闭回收，长连接扩容前建议再做 100–200 连接/15 s keepalive/慢消费者（广播 lag）测试；当前 8 个事件无 lag。
5. **真实下载/ffmpeg 校验与 Tauri WebView**：本次只用 fake yt-dlp 做调度限流验证；上线前用真实 yt-dlp 对大文件限速、`--fragment-retries`、并发 4–8、ffmpeg 9.1 扫描负载做端到端基准，并单独测桌面 WebView 首屏。

## 10. 原始数据、脚本与复现

- **合并脱敏原始结果**：[docs/PERFORMANCE-RAW.json](PERFORMANCE-RAW.json)（228,636 B；顶层键：`environment`、`frontend`、`httpProbe`、`coldStart`、`coreJson`、`coreRaw`、`writesQueueSse`、`scale{500,2000,5000}`、`totals`、`sourceRawFiles`、`commandsDocumentedInReport`、`caveats`；不含令牌、绝对工作区路径或用户名）。
- **分阶段原始件**（均在 `.scratch/`，为 `perf-raw-*.json`）：
  - `.scratch/perf-raw-env.json`、`.scratch/perf-raw-frontend.json`、`.scratch/perf-raw-http-probe.json`
  - `.scratch/perf-raw-cold.json`
  - `.scratch/perf-raw-core-json.json`、`.scratch/perf-raw-core-raw.json`
  - `.scratch/perf-raw-writes.json`
  - `.scratch/perf-raw-scale-500.json`、`.scratch/perf-raw-scale-2000.json`、`.scratch/perf-raw-scale-5000.json`
  - 采样 CSV：`.scratch/perf-mem-core-raw.csv`、`.scratch/perf-mem-writes.csv`；服务端日志：`.scratch/perf-server-*.log`；运行日志：`.scratch/perf-*-run.log`；汇总草稿：`.scratch/perf-summary.md`。
- **脚本**：`.scratch/perf-common.mjs`、`.scratch/perf-lib.mjs`、`.scratch/perf-sampler.ps1` 及上列 `perf-*.mjs`；复现顺序（工作目录 `D:\workpalce\meridian`，Node 24，可用端口 8802–8809）：

  ```powershell
  node .scratch/perf-env.mjs
  node .scratch/perf-frontend.mjs
  node .scratch/perf-http-probe.mjs
  node .scratch/perf-cold.mjs
  node .scratch/perf-core-json.mjs
  node .scratch/perf-core-raw.mjs
  node .scratch/perf-writes.mjs
  node .scratch/perf-scale.mjs 500
  node .scratch/perf-scale.mjs 2000
  node .scratch/perf-scale.mjs 5000
  node .scratch/perf-merge-raw.mjs
  ```

  每个脚本都会自选 8802–8809 内的空闲端口、校验监听 PID 归属、持随机 `--token` 启动 release server，并在 `finally` 中停止自身服务/采样器；结束后已确认 8802–8809 无监听、无遗留 `meridian-server.exe`（仅保留 lead 的 8787 演示进程，未触碰）与 `meridian-fake-ytdlp.exe`/采样器进程。

## 11. 结论与优先级清单

| 级别 | 项目 | 关键证据 |
| --- | --- | --- |
| **P0** | 标签并发写/删 40%–46% 返回 500 `database is locked`；需 `BEGIN IMMEDIATE`/单写者 + 重试与 503 映射，并审计全部读后写事务 | tags-add c8 55/120、c10 54/120；tags-remove c8 48/120、c10 53/120；顺序 0 错误；上限试验 lima 15×500、limb 7×500 |
| **P0** | `/api/files`、`/api/files/search` 全局富化 + 每次全量遍历/多轮 stat | 5000 文件根列表 c1 348.96 ms、c10 749.00 ms、12.47 RPS（种子）；fresh 根列表 248.61 ms、c50 2037 ms；fresh needle c1 avg 529.6 ms、1.89 RPS |
| **P1** | 静态资源未压缩 + 主 JS 单 chunk 720 KB | Content-Encoding=null；首屏 838 KB → gzip-6 253 KB / br-11 213 KB；JS gzip-6 226.6 KB（省 68.5%） |
| **P1** | `/api/downloads/check` 逐文件 canonicalize/stat 扫描 | 500 文件 check p50 76.21 ms@c1、127.33 ms@c10，75.6 RPS 上限 |
| **P1** | facets/library/overview/history 重复聚合与全量行加载 | 5000 种子：facets c10 33.98 ms（2854→262 RPS）；overview c1 10.42→c10 22.50 ms；history 1000 行 191 KB、34.85 ms@c10；library-q c1 5.27 ms 且 LIKE 无法走索引 |
| **P2** | 大文件流式 64 KiB 缓冲、JSON 响应压缩、搜索索引/并发模型、probe_cache 上限、真实 yt-dlp/ffmpeg 与浏览器/桌面后续复测 | 全量 348.8→423.9 MiB/s（c1→c2），Range c16 349.4 MiB/s，峰值 WS 20.8 MB；SSE 40 连接、队列限流与上限审计正常 |

**总体判断**：Meridian 的轻量健康检查、空载元数据接口、SSE 广播、流式大文件内存控制与下载调度并发上限表现良好；主要性能与稳定性风险集中在 **SQLite 写事务并发**、**文件/搜索的无索引全量遍历与全局富化**，以及 **大 JSON/静态资源的传输效率**。本次未修改任何产品源码，上述建议供后续实现与回归基准使用。

---

## Lead 修复说明与复核（交付时追加）

> 本报告的基准数字全部由独立性能子代理在修复前的 release 二进制上测得，仍作为基线保留；以下说明哪些问题在交付前已处理，以及哪些优化未做。原始分阶段结果与脚本已复制到 `docs/evidence/perf/`，合并脱敏结果见 [PERFORMANCE-RAW.json](PERFORMANCE-RAW.json)。

- **已修复：并发标签写 500（P0）**。`add_file_tag` / `remove_file_tag` 改为 `BEGIN IMMEDIATE`，在事务开头取得写锁；`start_download`、`retry_download`、`archive_job` 也统一为立即写事务；`update_settings` 加互斥锁 + 事务。新增 core 并发测试 24 路争抢 20 标签上限：20 接受、4 个明确 400、0 个 500、不越界；两个文件 20 轮并发同名新标签全部成功；设置字段并发 PATCH 12 轮全部保留。**未重跑完整的 5000 文件 / 标签 c8/c10 压测**，所以原错误率（45.83%/45%）是修复前的基线，不能当作修复后结果；保守预计原本的锁冲突消失，但写入仍受单写者 SQLite 串行化限制。
- **未优化：文件/搜索全量富化与遍历（P0）**。`files.rs` 仍然每次加载全库标签/作者/视频 relation，5000 文件规模下列表 p50 数百毫秒、并发 10 约 12 RPS 是当前真实上限；建议按命中 file_key 分块富化、结果/索引缓存、后台索引，列为下一迭代首要性能工作。
- **未优化：静态资源未压缩 / 单 chunk 720 KB（P1）**、**`/api/downloads/check` 逐文件扫描（P1）**、**aggregation 重复查询（P1）**、**大文件缓冲与 probe_cache 淘汰（P2）** 保持原报告建议，未在交付前改动，避免在收尾窗口内引入未充分基准化的重写。
- **安全/正确性修复对性能的影响**：下载现在写入 `.meridian-tmp-{job.id}` 私有暂存名，校验后再 hard-link/rename 到最终名（已有同名文件保留并加 ` (2)` 后缀）；取消用进程树终止；文本预览只请求前 1.3 MB Range 而非整文件（显著降低大文本网络与内存峰值）。这些改动未做单独吞吐回归，但只增加一次同目录链接/重命名，对下载吞吐影响相对网络可忽略。
- **交付门禁**：修复后已重跑 core（28 通过）、http_api（4 通过）、前端 typecheck/build，并完成真实 yt-dlp + 真实 ffmpeg 截断判定/重试端到端（见 `docs/evidence/e2e/LEAD-E2E.md`）。发布 release 二进制已重新构建。
