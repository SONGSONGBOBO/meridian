# Meridian 架构设计

## 1. 范围与原则

Meridian 把「文件 / 媒体的本地工作台」做成一个可持续接入新工具的平台。第一个工具是历史会话 `session-75ca9c17-d1db-442b-bcf6-c2ea4951fd26` 中的 **lan-files**：原本是一个零依赖 Node 单文件服务，逐步长出 yt-dlp 下载、查重、队列、SQLite、标签、排序与历史。本次不是把 `server.js` 包一层，而是按领域重写为 Rust 核心与统一平台能力，同时保持原有行为语义。

四条设计原则：

1. **一个核心，两端复用**：共享逻辑、持久化和进程调度位于 `meridian-core`。仅限本机桌面访问的邮箱由独立的 `meridian-mail` 提供。
2. **不信任路径与状态**：所有磁盘访问都先规范化、落在 canonical root 之内；所有会改变任务状态的操作都在数据库事务中检查前置条件；确认令牌绑定当时状态。
3. **慢操作全部排队**：解析与下载都不在请求线程里做；进程内只保留可丢弃的运行时状态，重启后能恢复或明确标记中断。
4. **优雅但克制**：前端首先保证任务状态、失败原因、文件位置清楚可见；视觉为信息层次服务，不做无意义的装饰。

## 2. Workspace 结构

```text
crates/
  meridian-core/    领域层（无 HTTP 依赖）
    config.rs       运行配置
    error.rs / models.rs
    platform/       共享平台能力
      db.rs         SQLite 连接与增量迁移
      local_db.rs   同步 SQLite 连接：桌面共享根设置、授权设备表与旧 JSON 一次性迁移
      legacy.rs     旧版 lan-files SQLite 一次性只读导入与旧共享根探测
      settings.rs   服务默认设置与系统信息
      share.rs      授权设备存储（SQLite share_devices，一设备一令牌）
      tools.rs      工具探测（含可选 lux / you-get）、yt-dlp 插件目录扫描、yt-dlp/lux/you-get 解析子进程、ffprobe、ffmpeg 时长扫描
      events.rs     ServerEvent 与 SSE 发布
      runtime.rs    AppInner（pool/root/config/tools/events/file_index/probe_cache/取消令牌/序号）
    modules/
      files/
        access.rs   访问作用域（本机全路径 / 远程多共享路径）、逻辑路径解析与 @locations/@root
        paths.rs    路径边界、安全解析、目录创建与写入目录校验
        listing.rs  目录/搜索/排序/按需富化、目录专用列表
        manage.rs   文件夹创建、上传、文本读写、重命名与删除（限制在共享路径内）
        tags.rs     标签规范化与关联
        service.rs  文件模块 AppService 方法
        find/       本机手动文件索引
          mod.rs       状态、单工作区活动根、快照恢复与增量检查点入口
          catalog.rs   catalog/ 紧凑目录、类型匹配、增量更新与版本化二进制快照
          policy.rs    索引根授权、盘符确认、路径/链接/数据目录校验与 kinds 规则
          scan.rs      阻塞线程上的有界目录遍历与文件收录筛选
          control.rs / commit.rs  构建、暂停、取消、清除与原子提交
          storage.rs   data_dir 下按主根隔离的二进制快照
          query.rs     auto/index/directory/everything 路由与实时结果校验
          watch.rs     watch/{path,batch,schedule,runtime}.rs 原生监听、去抖分批与节流落盘
          everything.rs + everything/  仅 Windows 可选 SDK DLL 与 IPC 查询适配
      clipboard.rs  剪贴板历史、共享作用域、去重/裁剪与设置
      media/
        parse.rs    yt-dlp / Lux / You-Get 元数据 → ParsedInfo（含 engine）/ 格式选项 / 文件名
        downloads.rs 解析/下载入队、查重、开始/重试/取消、历史分页
        duplicates.rs 查重规则、确认令牌、文件扫描、有界 LRU probe 缓存
        workers.rs  下载调度、合并、校验和归档
        transfers.rs  暂停、重试策略和任务恢复
        checkpoints.rs  暂存目录、断点校验和缓存清理
        parse_scheduler.rs  解析调度、站点名额、重试、引擎回退与总预算
        parse_diagnostics.rs  解析错误分类与逐次诊断记录
        library.rs  媒体档案查询与关联本地文件检查
        library_index.rs  媒体索引调度、增量写入与工作区隔离
        media_watch.rs   原生文件监听、防抖增量与离线退避
        sources.rs / sources/  本机媒体来源配置、校验与播放租约
        maintenance.rs   当前工作区索引清除与整库压缩
        service.rs  概览与近 7 天活动
    service.rs      AppService 薄门面（保留现有公开方法签名）
    lib.rs          对外导出 + 兼容旧模块路径（files/tags/duplicates/media/tools/db）
  meridian-mail/    仅桌面端持有的邮箱会话
    providers.rs    服务商预设、服务器和账号校验
    transport.rs    受信 TLS、IMAP 身份声明与 SMTP 认证
    store.rs        本机账号元数据、临时凭据和操作系统凭据库
    inbox.rs        邮件头分页、UID 有效性、只读预览和显式标记
    local.rs        SQLite 会话库与持久邮件库、全文检索、草稿和分类
    sync.rs         历史同步、IDLE 和定时检查、单封移动
    message.rs      MIME 解析、文本阅读、邮件及附件构建
  meridian-server/  HTTP 适配层
    routes/         system/files/parse/downloads/history/library/media/sources/clipboard 分领域 handler
    middleware.rs   鉴权、ClientIdentity 设备身份、连接作用域判定中间件与 CORS
    error.rs        CoreError → JSON 错误信封、查询/JSON 提取器
    assets.rs       内嵌 SPA 资源与回退
    http.rs         路由装配、压缩谓词与 HTTP 单元测试
    lib.rs          spawn_server / ServerHandle
    main.rs         命令行入口
apps/
  web/              React SPA
  desktop/src-tauri Tauri 2 壳，内嵌 meridian-server
scripts/            seed-demo / demo / setup-tools
```

`meridian-core` 不依赖 Axum。HTTP 层只做参数提取与错误映射；`AppService` 保持原有公开方法并汇合各模块的 `impl AppService`；Tauri 壳只暴露平台命令 `get_runtime`（返回内嵌回环 API 地址与令牌）与 `choose_shared_root`（原生目录选择 + 运行时切换共享目录），业务读写仍全部走内嵌 HTTP API。

## 3. 数据模型（SQLite）

SQLite 使用 WAL、`busy_timeout=5s`、`foreign_keys=ON`。表结构由 `db.rs` 中幂等 DDL 初始化，`settings` 采用 upsert，不会在升级时重置用户偏好。

| 表 | 用途 | 关键字段 / 约束 |
| --- | --- | --- |
| `videos` | 长期媒体档案 | `UNIQUE(extractor, source_id)`；标题、作者、时长、上传日期、观看数、完整简介、页面地址、封面、`metadata_json`、`formats_count`、`parsed_count`、`first_seen_at`、`last_parsed_at`；作者 / 来源 / 日期 / 最近解析均建索引 |
| `parse_items` | 当前解析队列 + 历史解析 | `id`、`url`、`status`、`error`、`video_id`、`info_json`（紧凑 `ParsedInfo`）、`queue_seq`、时间戳、`archived_at`、`download_job_id`；`archived_at IS NULL` 表示当前列表 |
| `download_jobs` | 当前下载任务 | 记录单调序号 `queue_seq`、原目录 `transfer_root`、进度、`retry_count`、`retry_at` 以及发布前写入的目标路径、文件长度和校验结果 |
| `download_history` | 终态下载归档 | 状态 `done / error / canceled`；`file_name / file_rel / file_size`、`error`、`finished_at`、`archived_at`；历史解析通过 `download_job_id` 左连接读取关联状态 |
| `tags` / `file_tags` | 标签字典与文件标签 | `tags.key UNIQUE`（规范化小写）；`file_tags PK(file_key, tag_id)`；`file_rel` 保存展示路径；移除最后一个引用后删除字典项 |
| `video_tags` | 预留的视频档案标签 | 与原会话设计一致，本期没有管理界面 |
| `file_links` | 已完成文件 → 视频档案 | `file_key PK`、`video_id`、`file_rel`；供作者筛选、改名后找回元数据（实际用 `[ID]` 或链接）与 `/api/library` 的 `localFiles`（查询时结合磁盘存在性与大小，越界/缺失忽略） |
| `settings` | 服务与桌面端设置 | `max_concurrent_downloads`（1–8，默认 3）、`default_download_dir`（默认 `Downloads`）、`desktop_root_dir`（桌面端共享目录）、`clipboard_*`（剪贴板共享/采集/条数/保留策略）、按工作区隔离的 `media_source_config:<root_id>` 与 `media_scan_result:<root_id>`；均为独立键值行而非 JSON 配置 |
| `share_devices` | 授权设备与令牌 | `id PK`、`name`、`token UNIQUE`、`created_at`、`last_used_at`、`updated_at`；取代原 `share-devices.json` |
| `remote_roots` | 额外远程共享路径 | `id PK`、`name`、`path`、`created_at`、`updated_at`；取代原 `settings.remote_roots` JSON 值 |
| `clipboard_items` | 剪贴板历史与共享状态 | `id`、`kind`、`text`、`content_hash`、来源设备、`shared`、`pinned`、时间戳；详见剪贴板子系统 |
| `library_files` | 按共享根隔离的媒体索引 | `root_id + path` 唯一；`id`（API 中以负 ID 暴露）、`category`、`file_kind`、`size`、`modified_at`、`scanned_at`、`search_text`；由明确扫描、监听增量或应用内文件写入更新，读取与 GET 不会重建 |

时间统一存 UTC 毫秒；API 使用 camelCase；`videos.metadata_json` 保留 yt-dlp 的完整原始信息；`parse_items.info_json` 只保留列表展示需要的紧凑结构。

增量迁移：`db.rs` 的 DDL 幂等；`download_jobs.queue_seq` 在旧库上通过 `PRAGMA table_info` 检测缺失后 `ALTER TABLE ADD COLUMN`，并按 `created_at ASC, id ASC` 回填为正递增序号（已有正序号不重写），随后创建 `(status, queue_seq)` 索引。0.2 的 `library_files`、文件关联与标签在表重建时保留并归入已保存共享根对应的 `root_id`，无法确认归属时归入 `unassigned`，不会删除旧记录；旧版全局扫描时间戳设置被移除，媒体来源初始为未配置。

`GET /api/library` 的每个 `LibraryItem` 附带 `localFiles`：按 `file_links.video_id` 批量关联本地文件，并在查询时检查磁盘（`exists` / `size`）；`file_rel` 经统一相对路径规范化与 canonical 边界检查，缺失、越界或读取错误一律按不存在处理（`size = null`），不暴露共享根之外的信息。

**存储原则**：文件工作台需跨重启保留的主要业务状态存入 `<data-dir>/meridian.sqlite`；不再写入 `desktop-config.json`、`share-devices.json` 或 `settings.remote_roots` JSON 值。`platform/local_db.rs` 使用 `rusqlite` 提供同步连接（与 `sqlx` 池共享同一个 SQLite 文件，WAL + busy_timeout），用于应用异步服务启动前读取桌面共享根以及授权设备管理；旧 `desktop-config.json`、`share-devices.json`、`desktop-share-token` 和旧 `settings.remote_roots` JSON 值在首次启动时迁移入库后删除/清除。剪贴板的 `shared`、`pinned` 为 `clipboard_items` 表列，共享开关/自动采集/条数/保留天数为 `settings` 键值行（不是 JSON blob）。

**媒体来源与索引控制** 由 `modules/media/sources.rs` 及 `library_index.rs`、`media_watch.rs`、`maintenance.rs` 组成。配置按当前主共享根的 `root_id` 存于 `settings`，新工作区无配置；`paths=[]` 表示显式禁用。保存前解析当前主根与 `remote_roots`，校验最多 32 个逻辑来源：必须存在、为目录、不含符号链接/重解析点、不越过共享根、不包含数据目录、不重叠且不是文件系统根。`categories` 非空时规范化去重为 `video`/`audio`/`image` 白名单，空时按 `mediaOnly` 选择三类媒体或全部。配置写入本身不启动扫描，保存有变更的非空配置或尚无扫描结果的非空配置会保留旧 `library_files`、清除旧扫描完成标记并标记待重扫；保存空 `paths` 只禁用索引并清除待重扫标记。旧版手动入口在无配置时仍可从现有共享范围扫描，但拒绝整盘根。

扫描由每个服务的 Tokio watch 通道串行调度：`library_index.rs` 从已保存来源或兼容旧范围构建计划，工作区在磁盘遍历前固定；阻塞线程经容量为 2、每批最多 400 条的通道送入短事务，按 `(root_id, path)` 增量写入并保留稳定 ID，发现阶段每 32 项或约 150ms 检查取消/暂停。只有无截断的完整遍历才删除本轮未出现的路径，深度上限 16，不可读目录/超深会设置 `truncated` 并保留旧条目。资料库与视频列表的 HTTP GET 只读已提交快照；索引遍历只由显式 `POST /api/library/scan`（仍兼容）或 `POST /api/media/index` 的 `scan` 启动，应用内文件写入可增量更新单条，监听事件可增量应用单文件变化，`clear` 只做显式维护删除。`library-scan` 发布进度或状态变化，`library` 通知内容变化。

`MediaControl` 维护配置、手动暂停、清除后暂停、播放租约、取消代次、维护互斥、监听状态和版本。`playing`/`stopped` 只接受本机会话 ID，35 秒 TTL、最多 64 个会话；播放期间在扫描检查点让路并拒绝 `clear`/`compact`，重复 `playing` 续租，超时或 `stopped` 自动恢复。`watch` 模式由 `notify` 原生监听已保存来源，按约 180ms 防抖串行增量应用单文件变更；目录变化标记 `dirty`，事件溢出会暂停状态并在手动扫描清除待重扫后恢复监听，根目录丢失、启动失败或通道错误会记录 `watchError` 并按 3–60 秒退避重试。退化期间保留现有索引且不阻塞手动扫描。`clear` 只删除当前 `root_id` 的 `library_files` 并进入暂停态；`compact` 在确认约两倍数据库空间可用后执行整库 `VACUUM` 并确保媒体索引结构存在，两者均不自动触发。

本机 Web 设置页 `/settings#media-sources` 负责来源、类别、手动/监听、扫描控制与维护，相关接口只允许 `AccessScope::Local` 并对非 GET 请求强制 `X-Meridian-Workspace`。前端使用轻量 `/api/media/sources` 状态查询跟踪运行/监听，视频列表不按 2 秒重查，仅在内容版本前进时按最低 10 秒节流或扫描结束后刷新；页面隐藏或播放器以 overlay 覆盖时停止后台查询、轮询和 SSE 失效，恢复可见后再按需刷新。目录选择器通过文件列表 API 分页读取，不提供任意路径输入。

**工作区边界** API 用每次启动生成的 workspaceId 拒绝跨根提交旧操作。根目录层的 @root 与 @locations 由虚拟路径保留。切换前在设置锁内重新读取附加根授权。每个连接池在连接建立时写入连接私有的 active_root。主根规范路径摘要作为 root_id，相对路径或额外根逻辑路径作为第二维度。迁移前自动快照，无法确定旧归属时隔离保存。文件写入使用同目录暂存，创建时拒绝覆盖。重命名和删除先写入 file_operations 意图，磁盘完成后在短事务内更新整棵子树，启动时根据磁盘状态恢复未完成的操作。

**调度器生命周期** 由 `lifecycle.rs` 独占数据目录的 scheduler.lock，重启按状态恢复任务。桌面端切换目录先预检，仅在空闲且保存成功时移交调度器，失败时保留原任务。

### 桌面邮箱

桌面工作台持有一份 `meridian_mail::Mail`，通过 Tauri 命令访问，切换文件共享根不重建邮箱账号。服务端同名 feature 只与打包时的前端资源选择对齐。邮箱不注册 HTTP 路由，不接入通用 SSE 或设备权限。已记住的账号元数据位于 `<data-dir>/mail-v1/mail.sqlite`，系统凭据条目绑定独立账号 ID、邮箱地址和两台服务器。未记住的账号只在进程内保留。

邮件索引、MIME 原件、草稿和本机已发副本按账号隔离。已记住账号使用主库，临时账号使用 SQLite 内存附加库，两者通过临时视图统一查询。切换记住状态时在事务中迁移，移除账号清理两侧记录。缓存按账号、原始文件夹名、UIDVALIDITY 和 UID 寻址。服务商登录凭据类型独立于端点，切换密码类别不会破坏旧版系统凭据索引。

桌面端按账号管理历史同步和后台收信任务。IMAP IDLE 使用单独的只读连接，不阻塞前台命令。后台仅取最新一页的邮件头，系统通知只含数量。自动分类只修改本机标签。服务器移动使用 UID MOVE 或 UIDPLUS 限定的单封操作，不进行全文件夹清除。SMTP 已接受时即使本机已发副本保存失败也不会重试。

验证时并行执行 IMAP 登录和只读打开收件箱、SMTP 认证和 NOOP。至少一项成功才生成限时一次性确认票据。更新凭据不能更换目标地址。读取和标记以账号、原始文件夹名、UIDVALIDITY 和 UID 定位。缓存连接串行使用，失败或中断后丢弃。邮件协议库的 trace 可能含完整登录命令，因此启用邮箱时将 Rust `log` 门面的编译级别限制在 debug 及以下。参见[邮箱使用和验证](MAIL.md)。

### 手动文件索引、搜索与可选 Everything

`modules/files/find` 提供独立于媒体库的手动目录/盘符文件名索引。`AppInner.file_index` 保存每个工作区唯一的 `FileIndexState`，其中最多只有一个活动 `ActiveIndex`（canonical、logical、kinds、共享内存 Catalog、dirty）。它不读写媒体来源配置、`library_files`、视频档案或下载目录。目录、打开页面和普通 GET 不会触发扫描。`FileIndexStatus` 的计数来自当前可查 Catalog，构建中的进度由独立 `visited` 计数提供。

**扫描与收录** 在阻塞线程执行迭代式深度优先遍历，目录层级上限为 256，单索引内存上限为 512 MiB，始终遍历并保留目录关系。`kinds=[]` 收录全部文件，`video`/`audio`/`image`/`document` 可多选且只筛选文件。`scan` 与 `watch` 共用 `policy::accepts_file(name)`，`document` 使用固定扩展名集合（`pdf`、`txt`、`md`、`markdown`、`rtf`、`csv`、`doc`、`docx`、`ppt`、`pptx`、`xls`、`xlsx`、`odt`、`ods`、`odp`、`epub`）。索引根必须是普通目录，禁止符号链接/重解析点、隐藏或系统根、内部传输目录和数据目录子树。盘符或文件系统根必须显式 `confirmVolume=true` 且不能启用监听。扫描超过内存限制或目录层级上限会保留旧索引并报错，不会部分发布。

**持久化与恢复** 使用 `data_dir/file-index/<root_id>/snapshot.bin`，与 SQLite 业务库分开。快照包含 owner 主根、逻辑/物理索引根、`kinds`、监听与盘符确认标记、时间与计数，主体是 Catalog 版本化二进制数据。持久构建先写同目录暂存文件并同步，再在状态锁内原子替换，失败时清理暂存文件且保留旧索引。临时构建只在内存中替换当前活动根，不修改已有持久快照。`diskBytes` 表示该工作区保留的快照大小，临时索引覆盖活动根时仍可能对应上一个持久索引。服务按需恢复旧快照时会重新校验主共享根、目录授权、canonical/logical 范围和盘符标记，成功后把 `dirty` 置为 `true`，表示停机期间的变化未知并等待人工重建核对。损坏或失效快照只报告错误，不自动重建或遍历磁盘。`clear` 删除当前工作区的活动索引和对应快照，但不删除源文件或任何媒体库数据。封面缓存统计接口独立于该快照，按用户请求统计整个服务所有工作区共用的封面缓存，清除索引不影响缓存文件。

**增量监听** 由 `find/watch.rs` 及子模块实现，仅在 `library` 特性和用户勾选持久索引监听时启动。使用 `notify 8.2.2` 原生后端，并拒绝退回到轮询后端。手动暂停与共享视频播放暂缓期间只缓冲事件，不修改 Catalog 或写快照。事件先在 `BTreeMap` 中有界合并为非命中/命中路径的删除或写入意图，再以每批最多 128 项送入 `spawn_blocking`。Windows 的大小写改名和同名覆盖通过批次内先统一删除、再统一写入解决，跨收录类型改名会删除旧的命中项或补入新的命中项。`accepts_file` 在文件路径分类后筛选，不会跳过已观察到为目录或异常的路径，因此目录变化仍标记待核对。不命中类型的普通文件修改不会标脏或触发落盘。对于已经消失、后缀未命中筛选且事件未携带目录类型的路径，当前事件与文件系统元数据都不足以证明它曾是目录，系统不会为此全表查找 Catalog。

监听路径在阻塞线程中逐段检查 `symlink_metadata` 与 Windows 重解析属性，拒绝逃出根目录、链接或权限不明的路径。监听根若包含数据目录会在注册时直接拒绝，事件层也会忽略该子树。后台只持有 `Weak<AppInner>`，检查点时短暂升级临时 `AppService`，不会形成 `AppInner → Guard → 任务 → AppInner` 的强引用环。`Guard` 被丢弃、索引替换、`clear`、播放/服务关闭时取消任务并释放原生监听句柄。事件通道和待处理路径都有容量上限，溢出只设置 `dirty` 与待核对标记，不自动全量重扫。

`dirty` 表示快照或结果可能需要重新核对，不用来决定是否允许落盘。独立调度器只在内存 Catalog 实际变化后启动：首次变化等待至少 30 秒静默，之后两次检查点至少间隔 5 分钟并仍需静默，无变化不写入。检查点只在活动 Catalog 仍与当前工作区指向同一对象且索引为持久模式时暂存并原子替换快照。目录变化、溢出、恢复或其他不能安全增量覆盖的情况会设置持久的待核对标记，即使后续快照成功也不自动清除，直到用户明确重建索引。

**查询路由** 的 `auto` 在请求目录被活动索引覆盖时查询索引，未覆盖且不是盘符根时回退原有有界目录搜索。盘符根未建索引时不自动递归。显式 `index` 或 `everything` 不可用时返回 `engine:"none"` 与 `notice`，不隐式遍历磁盘。全局搜索仅限本机，优先整个活动索引，没有索引时在非盘符主根上回退有界目录搜索。索引命中会重新核对实时文件、访问边界、跳过项和数据目录，防止返回已失效或越界路径。远端请求不能访问本机索引、Everything 或全局范围。

**可选 Everything** 是独立的 Cargo 特性，只在 `windows` 且启用 `everything` 时编译 `find/everything`，不增加 Web UI。六个可选 UI 功能（含可独立的 `vision`）共 64 组选择，Windows 再叠加该后端位形成 128 种发布组合，`full` 默认不包含它，发布脚本在非 Windows 平台拒绝。运行时要求 `MERIDIAN_EVERYTHING_DLL` 指向本机绝对路径的 SDK DLL，校验 PE 架构并确认 Everything 进程存在。真正查询时才加载官方 SDK DLL，通过其 IPC 查询，同一时刻只允许一个查询并受超时限制，范围限定为主共享根或请求子目录。DLL 不由项目分发，也不会自动安装、启动 Everything 或申请管理员权限。服务没有自研 NTFS 元数据、MFT 或 USN 读取，内置索引走普通文件系统遍历与原生变更通知，Everything 可用性依赖外部服务。

### 书架

在线书架由独立的 `meridian-book-source` Rust 库、`meridian-core/modules/books/online` 业务模块和原有书架路由组成。仅随 `books` 编译，不依赖视频下载器。规则、网络、页面解析与持久化分离。定义解析、DOM 匹配、正则及响应解压放在阻塞线程，网络走异步请求。详见[在线书源的兼容范围和存储](BOOK_SOURCES.md)。

`modules/books` 独立于媒体索引。连接级 `active_root` 限定当前主共享目录。书架只在显式导入时写入，启动和打开书架都不扫描源目录。

| 表 | 约束与用途 |
| --- | --- |
| book_groups | 根目录内名称唯一，组合键约束书籍不能指向其他工作区的分组 |
| books | 每份内容一条元数据，根目录内 SHA-256 唯一。可空分组外键，最近阅读时间与位置同一行更新，按根目录、分组、阅读时间、导入时间和书名建立索引 |
| book_sections | 书籍与节序号组成主键，记录标题、UTF-8 字节偏移和长度。正文按范围读取 |
| book_marks | 书籍、节序号、节内比例组成主键。与目录一样随书籍级联删除 |
| book_sources / book_source_profiles | 工作区与网站地址唯一。保存两版规则、当前编译能力、私密标记和用户优先级，切换站点不重复解析整包规则 |
| book_source_health / book_browse_cache | 按动作记录站点状态。按来源、版本及请求键缓存公开推荐和查询结果。停用与版本变更会清空旧数据 |
| online_books / online_chapters | 在线书目和稳定章节地址，沿用原书架目录与阅读位置。原站阅读的个人链接与账号数据留在当前设备 |
| book_locked_chapters / book_chapter_cache | 稀疏记录受限章。临时缓存和离线保存以章节为单位，下载和导出均检查访问状态 |
| book_editions | 只在用户确认后关联不同版本，各自保留章节、书签、下载与进度 |
| book_follows / book_follow_downloads / book_download_ranges | 分开管理追更订阅、新章自动下载和未完成的闭区间下载任务 |

导入使用两个并发槽，流式写入数据目录下的随机子目录并计算摘要。解析在阻塞线程池执行，完成后才开写事务，分批插入目录并提交元数据。临时目录守卫负责清理失败与重复请求。原件为 `original`，可重排格式另有规范化的 `text`，均不依赖用户文件名构造存储路径。SQLite 提交与文件系统操作无法组成单个事务，进程异常退出或文件被占用时可能残留未引用的副本。

正文按标题切分，长节继续拆分，每节最多 32 KiB 和 384 段。EPUB 按 OPF spine 顺序读取 XHTML，DOCX 读取主文档，限制单部件及累计解压大小，不执行嵌入内容。阅读页按需加载当前节，停留后预取下一节。PDF.js 与 worker 仅在打开 PDF 时加载，复用 Range 接口，按页渲染并限制画布像素。阅读位置按节号和节内滚动比例恢复，不同屏幕或字体下不保证逐字对齐。设备上连续滚动合并写入，退出时提交最后位置，多端同时阅读以最后一次成功写入为准。

### 当前队列的状态机

```text
parse_items(archived_at IS NULL):
  queued ──claim──▶ parsing ──ok──▶ ready
    │                 ├─transient─▶ retry_wait ──到期重新领取──▶ parsing
    │                 ├─err/timeout─▶ error
    │                 └─cancel─────▶ canceled
    ├─cancel/remove──▶ canceled / 删除
    └─error/canceled ──retry──────▶ queued（排到队尾）
  ready/error/canceled ──remove / clear-finished──▶ 删除
  ready ──start_download(成功)──▶ archived_at 非空，进入历史解析

download_jobs:
  queued → resuming / downloading → processing → verifying → 归档 done / error
  运行中 → pausing → paused → queued
  暂时失败 → retry_wait → 到期领取或手动继续
  重试用尽或需要确认 → interrupted → 手动继续
  断点不兼容 → restart_required → 从头下载或移除
  取消 → 归档 canceled
```

`download_history` 中的 `id` 与原 job id 相同，所以历史解析的 `download_job_id` 不需要改写。

### 共享组的数据同步

共享组通过设备配对和服务器入组决定谁可以访问哪台电脑。数据同步另外建立服务器配对。内嵌服务使用同一工作区的设备存储做管理校验，局域网接口不能调用管理命令。工作区切换后，旧页面的写请求由运行时工作区标识拦截。数据库中的同步记录使用稳定的 `active_root.id`，不把本机目录路径发给其他节点。

| 数据 | 所属位置与职责 |
| --- | --- |
| `source_templates` | 未启用的本机来源模板。版本升级刷新模板，保留已导入的业务源 |
| `source_registry` | 业务模块、本机 ID 与跨节点 UUID 的对应关系。首次打开同步中心或参与同步时登记。导入副本保留原始身份和来源标记 |
| `source_publications`、`source_versions` | 主机维护当前版本、撤回标记和有上限的可移植配置历史。加入方仅缓存当前摘要 |
| `source_bindings`、`source_subscriptions` | 记录已发布或已接收的可移植基线、业务版本及自动更新选择。合并使用本机版本和组内版本，保留人工编辑 |
| `sync_consents`、`sync_policies` | 来源所属电脑的明确授权和组主机授予每台服务器的能力。接收目录不能代替本机同意 |
| `sync_changes`、`sync_cursors` | 由组主机分配递增序号，按来源合并变更。每页目录与游标同事务提交，未应用的业务副本仍可重试 |
| `sync_proposals`、`sync_replicas`、`sync_history` | 协作审核、短期备用节点可用性和脱敏操作记录 |
| `sync_pair_keys` | 服务器关系、接收工作区绑定和密钥版本。Windows 与 macOS 桌面将同步密钥交给系统凭据存储。后台按版本清理过期配对码和已离组关系的旧凭据 |
| `sync_personal_*` | 家庭成员、设备绑定、带基线版本的个人记录、删除标记和本机点播索引。每次改绑分配新的绑定标识 |

只有获授权的来源定义进入版本历史。直播订阅的动态分片、设备授权、主机设置、上游登录信息和私人站点不随同步导出。每个适配器负责导出、纯校验和本地版本检查。接收方再用原有模块写入本机业务数据。源库不直接复制 SQLite 表，个人记录也不参与公共列表发布。

监听器关闭和工作区切换会取消自动同步。主机在组内版本或权限变化后发送加密更新提示，接收方根据自己设置拉取。数据和通知使用不同的握手上下文。消息由 Snow 的 Noise 传输会话加密，单次使用，收发均核对服务器身份与工作区，响应分块期间继续核对撤销。变更基线匹配时只传 JSON 差异，基线已过期则提供完整配置。使用与管理详见 [共享组数据同步](GROUP_SYNC.md)。

## 4. 队列与并发

### 解析队列

- 每个数据库所有者启动一个调度循环，Tokio JoinSet 按当前可用名额并行执行解析进程。全局并发默认 3，可设 1–8。同站点默认 2，可设 1–4。通过公共后缀列表计算可注册域名，IP 地址独立分组。按 queue_seq 选择最早满足条件的任务，已达站点上限的任务不会阻塞其他站点。
- 解析配置保存于 SQLite 的 `settings.parse_settings`。提交后刷新内存快照、唤醒调度并发出 settings 事件。调低并发仅暂停领取，桌面切换工作区移交同一份最新配置。
- 领取时校验 id、入队序号和状态。任务完成与取消均受事务保护，旧进程无法覆盖重新排队的同一任务。取消、超时会回收子进程树，单条总超时从首次领取开始，默认 90 秒，所有引擎与退避共用。yt-dlp 网络超时默认 30 秒，内部请求重试由应用层的分类重试策略接管。
- `retry_wait` 记录下次可执行时间，不占并发。HTTP 429 记录站点暂停时间。重启时保留队列与退避时间，未完成的解析和调用记录标为中断。手动重试开启新轮次。切根检查也覆盖等待重试中的任务。
- 媒体工具版本在后台探测，设置页另行显示 PATH 中可选的 PhantomJS。诊断逐次保存到 `parse_attempts`，删掉解析记录时级联删除。升级旧库只保留仍有实际时间和错误信息的旧失败快照。

### 下载队列

- 单调度循环维护 `JoinSet`；每次填充空槽前读取最新 `max_concurrent_downloads`，所以设置修改立即生效。
- 入队（开始 / 重试）在创建任务事务前分配进程内单调 `queue_seq`（启动时从 `MAX(download_jobs.queue_seq)` 恢复），随 job 一起写入；同毫秒提交也按提交顺序稳定。
- 领取通过原子 UPDATE 选择当前共享目录下排队或到达重试时间的任务。领取并登记令牌、暂停、继续、取消及提交成品共用 `download_control` 互斥锁，网络传输和完整性扫描在锁外执行。
- 保存目录允许 `""`（共享根目录本身）和任意深度相对路径：不再有 8 层限制；仍校验总长度 ≤4096、单段 ≤255、`..`、绝对路径、盘符/冒号、控制字符与 Windows 保留名/结尾点空格。下载 worker 在空目录时直接以共享根为 `dir_abs`，非空时按组件创建目录并复查 canonical 边界。
- 暂停时先写 pausing，取消时先写 canceled。结束进程树后，worker 再决定保留断点还是归档并清理。进度写入只接受仍在运行的状态。Windows 把下载进程放进带 KILL_ON_JOB_CLOSE 的 Job Object，异常退出也会终止其子进程。
- 新任务使用原任务 ID 作为持续传输标识，写入共享根下的 `.meridian-downloads/{id}`。暂存目录检查所有权和真实路径，统计和清理只处理本数据目录创建的任务。自动清理以目录修改时间为准。
- 重新获取 yt-dlp 选中格式的元数据，比较来源 ID、提取器以及流和分片信息的摘要。HTTP 对比断点前最多 8192 字节，HLS 对比去掉临时参数的点播清单，分片下载验证 .ytdl 和 .part。检查通过后从标准输入传入新元数据，使用 --continue、--part 和原生分片下载器。断点检查是兼容性判断，不保证源站内容完全相同。
- 网络故障按下载策略安排下一次尝试，不占下载名额。HTTP 429 至少等 30 秒。到达上限后保留任务供人工处理。手动继续重置重试次数。
- 任务进度由 `--progress-template` 输出 `__MERIDIAN_P__|status|downloaded|total|total_estimate|speed|eta`，约每 450ms 批量落库并发布 SSE；yt-dlp `finished`（downloading 阶段结束，可能进入合并）→ 阶段切 `processing`；进程退出 0 → `verifying`。最终文件由 `--print after_move:filepath` 提供，丢失时按输出 stem 扫描最新非临时产物兜底。
- 输出隔离与文件名：目标 stem 由 `build_output_stem` 生成（清洗非法字符并做 UTF-8 字节截断：作者 48、标题 120、来源 ID 64，末尾 `…`）；传给 yt-dlp 的模板始终是任务私有暂存 `.meridian-tmp-{job.id}.%(ext)s`（`%` 转义为 `%%`），因此 yt-dlp 不会跳过/复用已有成品。进程正常结束并完成校验判定后，把暂存文件以 `hard_link`（不覆盖；文件系统不支持则 `rename`）移到目标名；目标已存在时依次尝试 ` (2)`、` (3)`…，保留旧文件。暂存文件在成功归档或显式放弃断点后清理。
- 分片 MP4 规范化：HLS/DASH 片段经 `-c copy` 合并后可能保留 `moof` 分片结构，部分播放器会显示错误时长或拖动到后半段卡死。worker 在定位暂存成品后、完整性扫描前检测顶层 `moof` box（`is_fragmented_mp4`）；若为 `.mp4/.m4v/.mov` 则用 ffmpeg `-c copy -movflags +faststart -f mp4` 无转码重封装（隐藏控制台、支持取消/超时、先写 `.remux.mp4` 校验非分片且非空后再安全替换，失败则保留原文件并记录 warning）。普通标准 MP4 不触发生成额外开销。
- 归档：`archive_job` 在 `BEGIN IMMEDIATE` 事务中复制到历史、删除活动行、写 `file_links`（仅 done）。若活动行已被取消请求置为 `canceled`，迟到的 done/error 归档返回 `false`，由取消路径归档为 canceled。归档失败最多 5 次指数退避并记录 error 日志；持续数据库不可用仍依赖重启恢复回收活动行。
- 启动仅恢复原共享目录的任务。保留处于暂停或等待用户选择的状态和未到期的重试时间。已下载的文件根据 `.ready` 重新校验。若程序在发布到归档之间中止，通过发布记录及文件长度补归档。旧版任务没有可靠的目录标识，按中断归档。

## 5. 重复下载检测

检测在保存目录顶层与当前下载队列中进行；临时文件（`.part` `.ytdl` `.tmp` `.temp`）与非媒体文件被忽略。

### 分层

| 级别 | 条件 | 说明 |
| --- | --- | --- |
| 高 | 文件名任意 `[token]` 忽略大小写等于解析的 `source_id` | 同一来源最可靠；换清晰度 / 封装 / 改名（保留 `[ID]`）仍识别 |
| 高 | `download_jobs` 中同 `download_dir` 且 `extractor + source_id` 相同 | 文件尚未落盘也能发现重复提交 |
| 中 | 规范化后的文件名主体（去掉末尾 `[ID]`）等于规范化标题，或 `作者 - 标题`；且 ffprobe 时长与解析时长差 ≤ 容差 | 标题规范化做 NFKC、转小写、只保留 Unicode 字母数字，忽略空白和标点；覆盖去掉 `[ID]` 但保留标题 / 作者前缀的文件 |
| 低 | 标题匹配，但解析时长未知 / ffprobe 不可用 / 文件读不出时长 | 保守提示，需人工核对 |
| 排除 | 标题匹配但 ffprobe 时长明显不同 | 例如同名剪辑片段；不列重复 |

时长容差：`expected < 900s → 1.0s`，`>= 900s → 3.0s`。不把文件大小作为依据（`filesize_approx` 估计、合并 / 转封装 / 清晰度都会改变大小）。不会在下载前假装算内容哈希。

### 确认令牌

`SHA-256("meridian-duplicate-v2\n" + identity(source_id, extractor, title, uploader, url, duration) + dir + format.key + 排序后的重复项签名)`。重复项签名包含类型、级别、原因码、文件名 / job id、大小、路径、实际时长、修改时间和文件身份摘要。任何变化（新重复文件、队列任务状态变化导致签名变化、目录 / 格式变化）都会得到不同令牌，旧确认被服务端拒绝并返回最新报告（409）。

`/api/downloads/start` 在 `start_lock` 互斥下重新取解析行、创建目录、查重、校验令牌、创建 job、归档解析，全部在一个数据库事务中提交。`/api/downloads/check` 也允许对已归档但仍有 `info_json` 的解析行做只读检查，避免界面刚提交下载、列表尚未刷新时产生无意义的 404。

### 重复文件操作

`duplicate_actions.rs` 按查重报告中的文件处理。刷新时使用解析快照或重试任务元数据，按来源定位或补建 `videos`，更新原共享目录下的 `file_links`，移除重复的扫描项并通知文件列表及资料库。该操作不写媒体内容，不消费解析记录。

替换将路径和文件版本写入任务。版本包含长度、修改时间及平台文件标识。先独立保存并归档新成品，再在文件互斥锁内复核新旧文件并复制标签。同格式以单次重命名覆盖所选路径，在同一事务内修正历史名称、路径、标签和资料库关联。`file_operations.replacement_job_id` 用于重启后补记已完成的重命名。当新旧文件都还存在时不重放覆盖。跨格式则保留原名主体，使用成品扩展名，完成后仅删除选中的原件。若清理失败或应用在提交时崩溃，启动时不会凭历史记录补删文件。状态说明保存在 `replacement_note`。

## 6. 完整性校验

- 普通下载仅当任务有已知 `duration_secs > 0` 且 ffmpeg 可用时执行；直播 / 时长未知 / 工具缺失时跳过（不阻塞正常下载）。
- 方式：`ffmpeg -hide_banner -loglevel error -nostdin -progress pipe:1 -i <file> -map 0 -c copy -f null -`，无转码、不解码帧，读取 demux 到的最大 `out_time_us`。这能发现「容器头声称 30:52、实际可读数据只有 24:06」的截断文件，而不是只信 `format.duration`。
- 失败策略：`actual + max(3s, expected × 2%) < expected` 判为不完整，将本次产物移到最终文件名（同名取 ` (2)` 等后缀），写入历史 `error`，保留 `file_rel/file_size` 与原文件，不建立 `file_links`，不删除、不自动重试。用户点击重试会重新下载到新的任务私有暂存文件，不复用损坏成品；校验通过的新文件与旧坏文件并存。
- 普通下载遇到扫描失败或超时会跳过。替换任务要求输出非空，FFmpeg 可用时执行扫描，包括时长未知的文件。扫描失败、超时或无法读出时长时保留旧文件并标记新下载失败。未安装 FFmpeg 时使用下载器的成功退出状态和非空检查。
- 下载参数同时带 `--fragment-retries 10 --abort-on-unavailable-fragments`。
- 旧的已下载文件不会自动重验。此项检查只验证容器里可读媒体时间范围，不逐帧解码检错。
- 已用真实 ffmpeg 9.1 完成端到端验证：截断到约 2.5 秒的媒体（解析期望 6.5 秒）被判失败并保留；换回完整 4.0 秒素材重试并确认重复后生成 ` (2).mp4` 且 done，详见 `docs/evidence/e2e/LEAD-E2E.md`。

## 7. 文件浏览与边界

`normalize_rel`：

- 把 `\` 归一为 `/`，**不 trim**（首尾空白可能是真实文件名的一部分），丢弃空段和 `.`；空结果表示共享根目录本身（保存目录允许 `""`，下载时创建/落盘都按根处理）；
- 拒绝绝对路径（以 `/` 开头）、任何 `..` 段、包含 `:` 的段、NUL、长度 >4096、单段 >255；
- 下载目录不限制层级（不再有 8 层上限）；组件仍拒绝 Windows 保留名、结尾点/空格与 `<>:"|?*` 控制字符。

磁盘访问：

- `AppService::new` 对 root 与 data_dir 都 `canonicalize`；若 data_dir 位于共享 root 内（含相等）直接拒绝启动，避免 SQLite/WAL 被文件浏览器暴露。展示时去掉 Windows `\\?\` 前缀。CLI 未指定 `--data-dir` 时默认用户应用数据目录。
- 读取时 `canonicalize(root.join(rel))` 后检查 `starts_with(root)`，容器（目录 / 普通文件）不满足即拒绝；符号链接解析到根外时拒绝；列表与搜索跳过越界条目与目录符号链接，搜索用 canonical `HashSet` 防止环路。
- 新建下载目录按组件逐级检查：已存在段 canonicalize 并在 root 内，符号链接不得逃逸；新建段逐个创建并复查；不会在 `..` 输入上创建任何东西。`validate_directory_component` 跨平台拒绝 Windows 保留设备名（CON/PRN/AUX/NUL/COM1–9/LPT1–9）、结尾点/空格、`< > : " | ? *` 与控制字符，确保共享目录可跨平台移动。
- 列表/搜索富化不再全表加载：先收集当前条目（非目录）的 `file_key` 与小括号 `[token]`，按 400 个一组分批 `IN` 查询 `file_tags`、`file_links` 与 `videos`（按 `file_key`/小写 `source_id` 匹配），行为与逐文件标签/作者/视频简报结果一致；`file_key` 为相对路径小写化。`probe_cache` 为容量 512 的有界 LRU（含负缓存项，键含路径/mtime/size）。
- `GET /api/system/dirs?path=` 只列子目录，复用同一 root 边界与符号链接规则，供目录选择器使用。
- 搜索为 BFS，深度 8，命中上限 300（UI 用 200），访问条目上限 50,000；不可读目录跳过。
- 写操作（`modules/files/manage.rs`）：`create_folder_scoped` / `upload_file_scoped` / `write_text_file_scoped` / `rename_entry_scoped` / `delete_entry_scoped` 复用逻辑路径解析后，额外要求目标父目录或源路径 canonical 位于 `managed_roots`（主共享根 + 配置的额外共享根）内；即使本机 `local` 作用域，共享根之外的绝对路径也返回 403。禁止重命名/删除共享根目录本身；单个名称经 `validate_entry_name` 校验（拒绝路径分隔符、`.`/`..`、Windows 保留名与非法字符）；目标已存在返回 409，写入/覆盖拒绝符号链接；上传使用同目录临时文件后重命名（Windows 覆盖时先删除目标），单文件 ≤256MB；文本仅允许文本扩展名、UTF-8 且 ≤2MB；重命名文件会同步迁移 `file_tags` / `file_links` 的 key 与 `file_rel`；删除文件清理其标签/关联；每次成功写操作尝试按路径增量更新匹配索引，无法安全增量或目录发生变更时标记待重扫，并发布 `files` / `library` 事件。`FileListing.writable` 仅在当前目录位于 `managed_roots` 时为真，前端据此显示增删改入口。

## 8. HTTP 安全与流媒体

- 访问令牌：`AuthState` 支持固定令牌（启动参数 `--token`、回环 WebView 随机令牌、独立 Web 服务）与可选的 `Arc<ShareDeviceStore>`（桌面端 LAN 共享服务，一设备一令牌动态校验）。中间件对除 `/api/health` 外的全部 API 校验 `Authorization: Bearer` 或 `X-Meridian-Token`（固定令牌常量时间比较；设备令牌逐条常量时间比较并节流持久化 `lastUsedAt`）；`?token=` **仅**允许只读媒体/事件 `GET /api/files/raw`、`GET /api/files/thumb`、`GET /api/videos/{id}/thumb`、`GET /api/events`（供不能设置请求头的元素/EventSource），其余 API 与所有写请求不接受查询令牌。静态资源不需要令牌（不含私有数据）。若绑定非回环地址（`0.0.0.0`、`::`、LAN IP 等）却没有令牌/设备存储，`spawn_server` 在 bind 前拒绝启动；回环地址允许无令牌便于本机开发。
- **文件系统作用域与逻辑路径**：`platform` 中间件在鉴权外层根据 axum `ConnectInfo<SocketAddr>` 注入 `AccessScope`（`is_loopback()` → `Local`，其余 → `Remote`；缺省为 `Remote`；`ServerOptions.access_mode` 可强制覆盖供测试/嵌入使用）。`modules/files/access.rs` 统一解析逻辑路径：
  - `""` 或普通相对路径：主共享根（`CoreConfig.root_dir`）内，继续严格拒绝 `..` / 绝对路径 / 符号链接逃逸；旧标签与 `file_links` 的 key 完全兼容。
  - `Local` 作用域：允许本机绝对路径（Windows 盘符 / UNC、Unix `/...`），可访问整台机器任意路径，不受主共享根限制；`@locations` 列出主共享目录、额外共享路径、本机磁盘/根目录与个人目录。
  - `Remote` 作用域：拒绝本机绝对路径（403）；除主共享根相对路径外，只允许 `@root/<id>/<相对路径>` 访问配置的额外共享根；每个目标都必须 canonicalize 并位于对应根内；`@locations` 仅列出已配置路径。
  - 额外共享路径存储在 SQLite `remote_roots` 表（`id,name,path,created_at,updated_at`）；`AppService::new` 读取表、迁移并删除旧 `settings.remote_roots` JSON 值，并合并 `MERIDIAN_SHARED_PATHS`（`split_paths`，仅内存追加）；`update_settings_scoped` 仅允许 `Local` 请求修改（`Remote` 403），验证路径存在、绝对、为目录、不等于主共享根、不重复、不包含也不位于数据目录内，并在事务中对 `remote_roots` 表做全量替换；修改后立即更新 `AppInner.remote_roots`（LAN 共享服务共用同一 `AppService`，无需重启）。`/api/system` 返回 `remoteRoots` 与当前请求的 `localAccess` 供前端区分可编辑/只读。
  - `listing.rs`、`tags.rs`、`thumbs.rs` 与服务层改为支持 `scope` 的 `*_scoped` 变体；旧方法保留为 `Remote` 主共享根兼容包装（保持既有安全测试）。文件标签与缩略图缓存使用逻辑路径 / canonical 绝对路径作为 key，本机绝对路径使用 `abs:` 前缀避免与旧相对 key 冲突。
- **多引擎解析与规则扩展**：解析 worker 先调用 yt-dlp `--dump-single-json`（追加 `--plugin-dirs`：始终包含启动时创建的 `<data-dir>/yt-dlp-plugins`，以及 `CoreConfig.yt_dlp_plugin_dirs` / `MERIDIAN_YTDLP_PLUGIN_DIRS` 中存在的目录）；链接不受支持或提取失败时依次回退到可选 `lux -j URL` 与 `you-get --json URL`（由 `ResolveTools` 从显式路径、环境变量 `MERIDIAN_LUX`/`MERIDIAN_YOU_GET`、`<data-dir>/tools/bin`、资源目录与 PATH 发现）。插件目录语义与 yt-dlp 一致：`--plugin-dirs` 指向容器目录，其子项必须是包含 `yt_dlp_plugins` 的插件文件夹或根目录含 `yt_dlp_plugins` 的 `.zip`/`.whl`/`.egg` 包；`plugin_info` 只列出这些有效插件项。`parse_lux_info` / `parse_youget_info` 将各自 JSON 规范化为 `ParsedInfo`（`engine` 字段持久化到 parse_items.info_json；Lux 支持 `parts`/`urls`、You-Get 支持 `streams` 对象/数组与 `__default__`），并生成最多 8 个流格式；`ParsedInfo.engine` 决定下载分派。下载 worker 对 yt-dlp 保持原有命令与暂存文件；对 Lux/You-Get 在保存目录下创建 `.meridian-tmp-{jobId}.dir` 临时目录，调用 `lux -o <dir> -O <stem> -f <stream>` 或 `you-get --no-caption -o <dir> -O <stem> -F <stream>`，按目录体积轮询进度，完成后取最大产物进入统一的 MP4 重封装、完整性校验、去重命名与归档流程；取消/失败调用同一进程树终止与临时目录清理逻辑，并把已解析的 ffmpeg 目录前置到子进程 PATH。`download_jobs`/`download_history` 新列 `engine`（默认 `yt-dlp`，迁移时补列），`ParsedInfo`/`DownloadTask` 反序列化对旧数据默认 `yt-dlp`。设置页「媒体工具」探测 5 个工具版本并展示插件目录与已发现插件；桌面端 `open_plugin_dir` 命令负责创建并在系统文件管理器中打开受控目录。
- **剪贴板分页与导航** 使用 SQLite 读事务保证当前页与总数来自同一快照，置顶优先，时间相同时按行号倒序。完整页和快捷面板按搜索词、每页条数和偏移分别缓存，切换搜索回首页，末页清空时回到最后一个有效页。手机导航根据模块和权限筛选入口，超过五项时保留四个高频入口并增加「更多」面板。
- **剪贴板子系统**：`modules/clipboard.rs` 维护 SQLite `clipboard_items`（按来源和共享范围使用 SHA-256 去重、可置顶、共享标记、来源设备、`max_items`/`retention_days` 裁剪）与 `settings` 表中的剪贴板配置（`clipboard_sharing_enabled` 默认 true、`clipboard_share_captures` 默认 false、`clipboard_auto_capture` 默认 true、`clipboard_max_items` 默认 200、`clipboard_retention_days` 默认 30）。`require_token` 中间件解析固定令牌或设备令牌后写入 `ClientIdentity` 扩展（设备 id/名称、是否本机），供剪贴板接口归属来源与权限判断：本机可读写全部历史、修改设置、置顶/删除/清空；远程仅在开启共享后读取 `shared=true` 条目并写入强制共享的新条目，其余修改/删除/清空/设置 PATCH 返回 403。剪贴板接口位于鉴权层内，query token 不被允许；写入发布 SSE `kind:"clipboard"` 事件，前端失效 `['clipboard']` 查询。桌面端 Tauri 后台任务每约 900ms 检查 `autoCapture` 设置并读取系统剪贴板文本（`arboard`），去掉空值与超大内容后写入本机历史（默认 `shared=false`，网络共享和自动共享均开启后，新记录才标记为共享）；`write_clipboard_text` 命令供 WebView 在 Clipboard API 不可用时写系统剪贴板。前端新增 `/clipboard` 历史页、顶栏快速剪贴板弹层、设置「共享与访问 → 剪贴板」区块，以及下载页「粘贴并解析」在本机剪贴板失败/无链接时回退读取共享剪贴板。
- **文件写入与媒体索引**：文件增删改都是受认证的写 API（`POST /api/files/mkdir`、`POST /api/files/upload`、`GET/POST /api/files/text`、`POST /api/files/rename`、`DELETE /api/files`），与读取共享同一 `AccessScope` 与 `managed_roots` 边界，不接受 query token；上传路由单独放宽 `DefaultBodyLimit` 至 256MB，其他 JSON 接口仍受默认体限制。文件变更会按当前来源与类别增量更新匹配索引，无法安全增量时只标记待重扫；索引只存在 SQLite，不写入共享目录。`POST /api/library/scan` 保留为旧版手动入口，写权限设备可在未配置时扫描现有共享范围，已配置时遵循保存范围。`/api/media/sources` 与 `/api/media/index` 对所有方法仅允许 `AccessScope::Local`，远程即使持有令牌也返回 403，且非 GET 请求要求 `X-Meridian-Workspace`。文件页与资料库卡片前端在 `FileListing.writable=false`、搜索模式或 `@locations` 下隐藏写操作。
- **媒体文件夹与可选视频接口**：`GET /api/media/folder` 属于基础文件能力，仅启用 `files` 的构建也可用，沿用文件逻辑路径边界、鉴权与目录组权限。它不递归当前目录，仅返回顶层非空且与 `kind` 同类型的文件（`video` 默认，或 `audio`，其他值 400），返回自然排序的 `FileListing`，并支持 `around` 定位页与全目录零基 `previewIndex`；目录快照按需缓存各类型过滤索引，切换 `kind` 不重新扫描目录。启用 `videos` 时另注册 `GET /api/media/videos`，只读媒体索引快照，复用可播放视频筛选和 `totalIsExact` 分页语义。关闭 `videos` 时不注册视频索引路由；旧的 `/api/media/info`、`/api/files/raw` 与 Android TV API 保持兼容。原片直接通过 Range 流读取，服务端不做实时转码。
- CORS：仅精确放行 `http://localhost:1420`、`http://127.0.0.1:1420`、`tauri://localhost`、`http(s)://tauri.localhost` 与显式 `--cors-origin`；不使用通配符；`allow_headers / methods` 为 Any，但没有 `allow_credentials`。
- Range：解析单区间 `bytes=a-b`、`a-`、`-suffix`；多区间 / 语法错误 / 超出范围返回 `416` + `Content-Range: bytes */len`；支持 206、空文件处理；流式读取 64KiB 缓冲，不整文件读入内存。
- 响应头：`Accept-Ranges: bytes`、`X-Content-Type-Options: nosniff`、`Content-Disposition`（ASCII 回退 + RFC 5987 `filename*=UTF-8''…`）、`Cache-Control: private, no-cache`。
- 危险内容防护：HTML / JS / SVG / 可执行文件永远不会被 inline 为可执行类型——HTML/JS 等文本类一律 `text/plain; charset=utf-8` 并放在 `<pre>` 中（前端通过 fetch 后以文本渲染）；SVG / 可执行等归类 `other` 走附件下载；PDF / 视频 / 图片仅用对应的专用元素 / 内嵌查看器展示。
- 嵌入 SPA 的 CSP：`default-src 'self'`、`script-src 'self'`、`style-src 'self' 'unsafe-inline'`（Motion / 内联样式需要）、`img-src` 允许 `https:` 与 `http:`（局域网远程缩略图兼容）、`connect-src 'self'`、`frame-ancestors 'none'`、`object-src 'none'`、`base-uri 'self'`、`form-action 'self'`；没有 `unsafe-eval`。Tauri 窗口另有独立 CSP，`connect-src` 仅允许自身 + `http://127.0.0.1:*` + IPC，同样启用 `frame-ancestors 'none'` 等限制。
- SQL 全部参数绑定；LIKE 搜索转义 `% _ \`；严格校验查询/JSON 提取失败并映射统一 JSON 错误信封；Io/Database/Json 等内部错误只向客户端返回 `500 {"code":"internal_error","message":"服务器内部错误，请稍后重试","details":null}`，详细错误仅写服务端日志。
- 资源上限：一次最多 30 条链接、单条 URL ≤4096、标签 ≤24 字符、每文件 ≤20 标签、解析队列 UI 仅保留当前记录（数据库归档历史可清理）、历史接口 limit 1–500（默认 200）、同时下载 1–8、分片线程 1–16、解析默认总超时 90 秒、完整性扫描 300 秒超时。
- 历史分页：`/api/history/parse` 与 `/api/history/downloads` 支持 `offset`（默认 0），响应仍含 `total`；排序保持 archivedAt/finishedAt 倒序。
- 压缩：`tower-http` `CompressionLayer` 按 `Accept-Encoding` 对静态资源（HTML/CSS/JS/SVG 等）和 JSON 响应启用 gzip / brotli；SSE（`text/event-stream`）、206 部分响应、原始媒体流、已编码与错误响应被谓词排除，不影响流式/范围响应。

### 仍存在的边界（诚实披露）

1. **canonicalize 与后续打开之间的 TOCTOU**：本机拥有共享目录写权限的恶意进程理论上可在两步之间替换符号链接。远程共享边界主要防远程 / 路径穿越攻击；本机 loopback 访问按设计可读取整台机器任意路径，若本机不可信用户共用同一 OS 账号应配合系统权限隔离；远程共享路径仍需可信目录与 OS 权限。
2. **访问令牌没有限速 / 锁定**：请使用足够长的随机令牌并仅在可信网络监听；公网暴露应通过 VPN / 反向代理加 TLS。
3. **远程缩略图**由前端直接从源站加载，会向源站暴露用户 IP；图片加载失败自动降级到品牌占位图。`/api/files/raw` 不代理远程 URL；但 yt-dlp 解析入口会让服务端按持令牌者提交的任意 http(s) URL 发起访问（含回环/内网的可能），只在受信本机或局域网并妥善保护令牌时使用，公网部署应加网络出口限制/反向代理。
4. **桌面端的文件下载**依赖系统 WebView 对附件链接的下载处理；预览、Range 播放与 API 均通过回环 HTTP 正常工作。
5. **单用户与设备权限** 每台设备独立授权写入、删除、下载管理及剪贴板。桌面 LAN 监听器强制按远程范围处理。
6. **macOS 包**在当前 Windows 主机上无法实机编译验证；已补充 macOS 工具探测路径（Homebrew/MacPorts）、平台资源清单与 `scripts/package-release-macos.sh`，需在 macOS 上执行 `pnpm setup:tools && pnpm package:release:mac` 验证 `.app` / `.dmg` 与 zip。
7. **第三方解析插件/引擎**：yt-dlp 插件与可选备用引擎（Lux/You-Get）都是本机外部代码，插件会被直接导入执行（yt-dlp 官方明确提示无安全检查），Lux/You-Get 也会以当前用户权限运行并访问网络；只应从可信来源安装。备用引擎的格式列表与下载进度/时长校验弱于 yt-dlp 主流程（通常无远程封面、时长/观看数等元数据，进度无精确百分比）；图片图集/多文件任务（如 gallery-dl）尚未纳入当前单文件下载队列模型。
8. **剪贴板隐私与传输**：桌面端默认自动采集本机剪贴板文本到本地历史（可在设置中关闭/清空；自动采集条目默认不共享，另行开启自动共享后仅对新采集生效），但未识别密码管理器的排除标记，敏感内容可能进入本地 SQLite；共享剪贴板在 LAN HTTP 明文传输，建议只在可信网络使用并配合 Tailscale/HTTPS；目前仅支持文本/链接，图片与文件剪贴板、全局热键快速面板与跨设备自动静默同步尚未实现。
9. **文件写操作与媒体索引边界**：递归删除文件夹不可恢复且会跳过回收站；重命名文件夹会批量迁移其子文件关联；索引仅在明确扫描、监听增量或可确认的应用内文件写入时更新，GET 与定时器不会自动遍历。已配置来源只覆盖所列共享目录，未配置的兼容手动入口只覆盖主共享根与已配置附加共享目录，不扫描本机其他磁盘；遍历深度上限 16，不跟随符号链接，不可读或超深时保留旧记录并标记 `truncated`。原生监听是尽力而为的变更通道，事件溢出或离线退化后需要手动扫描核对；上传/写入仍受 OS 账号权限与磁盘空间限制。
10. **手动文件索引边界**：`kinds` 只过滤文件收录，目录仍完整遍历和保留。可观察到目录元数据或显式目录事件时会标脏待核对。任何平台删除一个后缀未命中筛选且已从磁盘消失的目录时，事件本身不再提供可靠目录类型，系统不为此扩大为全目录查找，也不保证自动识别该删除。目录结构变化、溢出与恢复不会自动全量重扫。Everything 仅作为 Windows 可选 SDK 适配，不随项目分发或安装，也没有直接读取 NTFS MFT/USN 的自研实现。

## 9. 前端架构与设计系统

- **入口**：`main.tsx` 先调用 `initRuntime()`；浏览器使用同源 API（可 `VITE_API_BASE` 覆盖），Tauri 下调用 `get_runtime` 获取内嵌 API 地址与随机令牌。之后挂载 React 19 严格模式与 QueryClient。
- **数据层**：React Query 管理服务端状态；轮询间隔：下载 1s、解析 2.5s、概览 8s、历史 10s；SSE `change` 事件按 kind 精准失效对应 query key；EventSource 断开 4s 重连，轮询是代理缓冲 SSE 时的兜底。资料库和视频列表只读取快照，不按定时器重扫；本机媒体来源面板只轮询轻量状态，扫描期间视频列表按内容版本最低 10 秒节流并在完成后刷新。文件索引设置页仅在可见时按构建/监听状态节流轮询轻量 `/api/search/index`，封面缓存只有在用户点击“统计封面缓存”时才请求 `/api/search/index/cover-cache`。视频页、资料库页签被隐藏或播放器作为 overlay 时停用查询、租约外的轮询和 SSE 失效；远端访问不请求仅本机的媒体来源或索引接口。
- **本地状态**：Zustand `persist` 存主题、目录、排序、视图、下载设置；`Files.tsx` 以 URL 查询参数为唯一路径 / 排序 / 筛选 / 预览真相源，切换页面后回落到 `lanf.browser.path` 记忆的目录（不记忆筛选与搜索词）。`useDebouncedValue` 防抖查重与自动保存。
- **预览与详情抽屉**：`PreviewDialog` 顶部提供醒目的「上一项 / 下一项」按钮与详情入口；视频 / 文件详情分别复用 `LibraryDetailSheet` 与 `FileDetailSheet`，通过 `FileDetailDrawer` 按 `entry.video.videoId` 拉取 `GET /api/library/{id}` 决定展示资料详情还是文件详情。详情抽屉叠加在预览 Dialog 上方（Radix 层级），关闭后保留预览；启用 `videos` 时，资料库的视频直接播放进入沉浸播放并保留来源，关闭 `videos` 时才使用 `/library?category=...&preview=<fileRel>&library=<id>` 保持资料库路由、分类与预览状态；卡片与详情抽屉均可直接播放关联本地文件。
- **令牌与 401**：`apiFetch` 遇 401 派发 `meridian:unauthorized`；`App` 切到全屏解锁页，提交令牌后重新拉取 `/api/system`；错误令牌有明确提示。
- **主题**：`theme: system | light | dark` 写入 `html[data-theme]` 与 `color-scheme`、`theme-color`；监听系统切换；全部组件使用语义 CSS 变量，无硬编码双份主题样式。
- **视觉令牌**（`index.css`）：玻璃层 `rgba + backdrop-filter`、卡片圆角 26–32px、控件 12–19px、胶囊按钮与标签、iOS 蓝 `#0a84ff` / 紫 `#5e5ce6`、动态渐变 Hero、彩色 Squircle 文件图标、8 套柔和语义色、悬浮与进入动效均使用 `cubic-bezier(.22,1,.36,1)`；全站尊重 `prefers-reduced-motion`。
- **响应式**：>1120px 全宽侧边栏；≤1120px 自动折叠为 82px 图标轨；≤760px 隐藏侧栏，启用顶部玻璃条与最多 5 项移动 Tab Bar；启用 `videos` 时优先保留视频，其余入口按模块与权限展示，放不下的入口收入「更多」；弹窗在手机端变为底部 Sheet（命令面板与预览除外：预览全屏化、命令浮层居中）。
- **可访问性**：语义化 `header/main/nav/aside`；弹窗 / 下拉使用 Radix 的焦点管理、Escape、ARIA；Tabs 带 `role=tablist` 与左右键 / Home / End；按钮均有可读标签与 `title`；开关状态用 `aria-pressed/selected/checked`；图标按钮有 `aria-label`；表单出错使用 `role=alert` 与 `aria-invalid`；输入均有关联 `label` 或 `aria-label`（Radix Select 触发器用 `ariaLabel`）。
- **代码组织**：`lib/api.ts` 为唯一 HTTP 入口；`lib/types.ts` 与后端 camelCase 响应一一对应；组件拆分：`AppShell`、`CommandPalette`、`ParseItemCard`、`DownloadJobCard`、`DuplicateDialog`、`DirectoryPicker`、`TagEditor`、`PreviewModal`、`MediaThumb`、`StatusPill`、`Select`、`Modal`、`States`、`SegmentedTabs`。页面按路由静态导入；Vite 目前输出单一 720KB（gzip 229KB）JS chunk，属于可接受范围，后续可按路由懒加载进一步缩短首屏。

### 视频与沉浸播放

`videos` 是 `downloads`、`library`、`clipboard`、`books` 之外的可选编译特性，完整包默认启用；基础完整包中 `files` 始终保留，五个基础可选 UI 功能合计 32 种组合，另有独立 `vision` 组成 64 种可选 UI 选择。Windows 发布还可显式加入仅后端的 `everything` 开关，共形成 128 种前后端组合。启用 `videos` 时提供 `/videos` 视频首页与 `/watch?path=...` 沉浸播放，手机底栏优先保留视频入口；关闭时不注册视频页面、索引与在线播放接口，文件与资料库继续使用通用文件预览，只读的 `GET /api/media/folder` 仍可用。

视频首页默认复用媒体索引，也可在本机切换到「文件索引」范围，仅查询当前手动索引中的视频，不修改媒体来源或资料库。文件、资料库、下载历史和命令面板统一进入同一播放流程；文件夹队列按文件名自然排序，切集时替换当前播放记录并保留背景路由，返回仍回到原入口及原来的路径、筛选与分页状态，自动连播只顺序播放到队列末尾、不循环。收藏、播放历史和续播位置仅保存在当前客户端，以服务身份和共享范围隔离；版本由路径、大小和修改时间确定，进度不足 5 秒或达到时长 97% 时不续播。播放器以 HTML `<video>` 直接解码原片，不做实时转码或跨端同步。「视频」首页的「打开视频」与拖放入口只在内存中播放临时文件，不上传，也不写入历史。本机播放页在真实播放时创建随机 session，首发 `playing` 并每 15 秒续租，暂停、离开或结束发送 `stopped`；服务端 35 秒超时自动恢复，网络失败不影响本地播放，状态面板据此显示播放暂缓。

## 10. 桌面端集成

- `apps/desktop/src-tauri/src/main.rs` 在 `setup` 中解析数据目录（`MERIDIAN_DATA_DIR` → 否则应用数据目录）与共享根目录，启动同一 `AppService` 与 `spawn_server(ServerOptions::embedded(random_token))`，然后 `app.manage(DesktopState)` 保存可替换的服务、句柄、当前根目录与 `RuntimeInfo`；同样受数据目录不得位于共享根内、非回环无令牌拒绝等启动校验约束。
- **共享目录启动优先级**：`MERIDIAN_ROOT` 环境变量（显式无效时启动失败，保持既有行为）> SQLite `settings.desktop_root_dir` > 旧版数据关联文件所在的磁盘根（无环境变量与保存配置时，打开旧 `lan-files.sqlite` 检查 `file_links` / 下载记录指向的文件存在于哪个磁盘根，如 `E:\`，命中后写回 `settings.desktop_root_dir`）> 默认 `文档/Meridian Space`。已保存目录不存在、不是目录、不可读或包含数据目录时回退默认目录并向 stderr 记录 warning，不删除数据库配置；只有使用默认根目录且目录为空时才写入欢迎说明并创建 `Downloads/`。
- **Windows 启动保护**：Tauri 创建窗口前由 `startup::guard_windows_startup` 检查当前 EXE 的完整性标签；处于低完整性（Low Integrity）目录时直接退出并提示用户将可信发布包重新解压到普通用户可写文件夹，不修改权限或安全防护。启动阶段异常只记录稳定分类/诊断码，写入 `%LOCALAPPDATA%\com.meridian.workbench\meridian-startup.log`（可用 `MERIDIAN_STARTUP_LOG` 覆盖），不把令牌或路径写入日志。
- **旧版数据自动迁移**：`platform/legacy.rs` 在 `AppService::new` 中按 `schema_meta.legacy_lanf_import_v1` 标记只读导入一次旧 `lan-files.sqlite`（`videos` / `parse_items` / `download_history` / `file_links` / `tags` / `file_tags` / `video_tags`）：`done`→`ready`、旧 `info_json` 转换为 `ParsedInfo`、按 `(extractor, source_id)` 查找或插入视频并重映射 ID、保留旧历史字段与文件路径。候选顺序：`MERIDIAN_LEGACY_DB`/`LANF_DB`/`--legacy-db` 显式路径，其次用户 `文档/deepseek-harness/default-workspace/lan-files/data/lan-files.sqlite`、`文档/lan-files/data/lan-files.sqlite`、`桌面/lan-files/data/lan-files.sqlite`、`~/lan-files/data/lan-files.sqlite`。旧库只读、不删除；数据库测试默认关闭自动探测（`CoreConfig.auto_import_legacy = false`），桌面与独立服务端启用，`pnpm demo` 通过 `MERIDIAN_DISABLE_LEGACY_IMPORT=1` 关闭。
- **配置持久化**：桌面共享目录保存于 SQLite `settings.desktop_root_dir`（`platform/local_db.rs`，Windows canonical 路径写出时去掉 `\\?\` 前缀），通过单条 UPSERT 原子更新；切换目录时若数据库写入失败则中止切换并保留旧运行时。旧 `<data_dir>/desktop-config.json` 在首次读取时迁移入库并删除，之后不再产生 JSON 配置文件。
- **`get_runtime`** 返回当前 `RuntimeInfo`（`RwLock` 读取）：`{apiBase, token, desktop, version, platform}`；前端据此初始化 `runtime`。桌面端不复用浏览器 localStorage 里的 Web 令牌。内嵌服务端口为 0（系统分配）、绑定 127.0.0.1；随机令牌 = 两个 UUIDv4 simple 拼接（256 bit），每次启动重新生成，仅在显式设置 `MERIDIAN_TOKEN` 时改用指定值；切换根目录时复用同一 data_dir、工具配置与 token。
- **原生目录选择**：`choose_shared_root` 使用 `rfd = "0.15"` 的 `FileDialog::pick_folder()`，不经 Tauri dialog 插件、因此无需新增 capability；Windows/Linux 通过 `tauri::async_runtime::spawn_blocking` 在工作线程打开（rfd 自行初始化 COM），macOS 通过 `AppHandle::run_on_main_thread` 把弹窗调度到主线程并用 oneshot 取回结果。命令用 `tokio::sync::Mutex` 串行化，避免并发弹窗/并发切换；用户取消返回错误码 `cancelled`，前端不提示错误。
- **远程可访问路径选择**：`pick_remote_root_folder` 复用同一 `rfd` 选择器与切换锁（Windows/Linux 工作线程、macOS 主线程调度），只返回 canonical 目录普通路径、不切换主共享目录；前端「共享空间 → 远程可访问路径」通过 `PATCH /api/settings` 保存列表，远程客户端只读展示。
- **规则目录**：`open_plugin_dir` 在 `<data-dir>/yt-dlp-plugins` 创建规则目录并调用系统文件管理器（Windows explorer、macOS open、Linux xdg-open）；插件目录作为 `--plugin-dirs` 传入 yt-dlp 解析/下载命令，前端「媒体工具」显示目录路径、插件清单与检测入口。
- **剪贴板监听与写入**：`read_clipboard_text`（已有）与 `write_clipboard_text` 使用 `arboard` 访问系统剪贴板；setup 后启动后台 tokio 循环，从 `DesktopState` 取当前 `AppService`（共享根切换后自动跟随）并约每 900ms 轮询剪贴板文本，受 `clipboard_auto_capture` 开关控制，`capture_clipboard_local` 写入本机历史并触发 SSE 刷新。
- **macOS 适配与打包**：`tools.rs` 的工具探测在 macOS 额外包含 `/opt/homebrew/bin`、`/usr/local/bin`、`/opt/local/bin`（Finder 启动不继承登录 shell PATH）；`tauri.macos.conf.json` 打包 `resources/bin/yt-dlp` 到 `Contents/Resources/bin/yt-dlp` 并生成 `.app` + `.dmg`。`scripts/package-release-macos.sh` 在 macOS 上构建前端、`meridian-server`、Tauri `.app`/`.dmg`，自动执行 `pnpm setup:tools` 获取 `yt-dlp_macos`，汇集到 `dist/Meridian-<version>-macos-<arch>/`、生成 `SHA256SUMS.txt` 与 zip；未签名包首次启动需右键打开或移除 quarantine 属性。
- **Windows 发布路径与签名** 由 `scripts/package-release.mjs` 管理。项目的 `release/` 按 `app`、`vision`、`variants` 分开。项目低完整性时使用目录联接，实际写入并校验 `../releases/meridian/current/`。开发命令在 `.dev/` 保存各进程的私有状态。开发清理不触碰发布包或私有状态。`--output-dir` 显式覆盖输出根（同样校验正常完整性），`--dry-run` 可先核对最终路径；暂存文件与 ZIP 发布前均拒绝低完整性。默认未签名并验证产物无签名；`--sign-windows` 仅使用 `MERIDIAN_WINDOWS_CERT_THUMBPRINT` 提供的 40 位 SHA1 指纹（证书位于 `Cert:\CurrentUser\My` 且带私钥）、Windows SDK `signtool.exe` 或 `TAURI_WINDOWS_SIGNTOOL_PATH`、SHA256 与 HTTP(S) 时间戳（可由 `MERIDIAN_WINDOWS_TIMESTAMP_URL` 覆盖），并对服务端、便携版和安装包做 Authenticode 校验。签名不保证 SmartScreen 提示消失；完整发布流程见 [docs/WINDOWS_RELEASE.md](WINDOWS_RELEASE.md)。
- **校验与运行时切换** 新根通过校验后，在同一数据目录下准备候选服务和监听器。旧服务在设置锁和入队锁保护下检查任务，排队、等待重试、解析或下载中均拒绝切根。空闲时重新读取共享范围、移交最新解析设置和调度器所有权，成功持久化后停止旧调度器。前端随后重新加载端口和工作区标识，旧页面的文件写入确认失效。
- **下载目录原生选择**：`pick_download_directory` 供下载默认值表单的「选择…」调用，允许选择本机任意文件夹：位于当前共享根内返回相对保存路径；位于共享根外时通过同一运行时切换流程把所选目录设为新共享根（数据保留、持久化配置）并把保存目录设为根（前端持久化空保存目录并刷新）。Web 模式继续使用共享根内的自定义 `DirectoryPicker`。
- **视频封面**：`modules/media/thumbs.rs` 提供 `/api/files/thumb`（本地视频 `ffmpeg` 抽帧，按路径+大小+mtime 缓存）与 `/api/videos/{id}/thumb`（按 `webpage_url` 站点 Referer 代理抓取来源封面并缓存）；列表/网格/预览 `poster`、解析/下载/历史卡片与资料库卡片统一使用（资料库优先本地文件抽帧，代理封面回退）；两个端点接受查询令牌以支持 `<img>`。`routes/files.rs`、`routes/library.rs`、`http.rs` 与 `middleware.rs` 已同步注册，数据目录 `thumb-cache/` 为纯缓存可删除。
- **粘贴并解析**：下载页 `Composer.tsx` 新增按钮，调用 `readClipboardText`（Web 用 `navigator.clipboard.readText()`，桌面端失败/为空时回退 Tauri 命令 `read_clipboard_text`，由 `arboard` 读取系统剪贴板），再用 `extractShareUrls` 从整段分享文案提取并去重 `http(s)` 链接，写回输入框并立即调用 `submitComposer(urlsText)`；手动提交也统一通过 `extractShareUrls` 提取链接，避免标题/口令文本被当作链接提交。
- **局域网共享开关**：`DesktopState` 持有可选的 `lan_server: Mutex<Option<ServerHandle>>`；`get_network_share_state` / `enable_network_share` / `disable_network_share` 三个 Tauri 命令由设置页调用。桌面端默认开启，手动开关保存在 SQLite 的 `settings.desktop_share_enabled`。目录回退、读取偏好失败或端口冲突时不自动暴露共享空间，本机仍可用。开启时用同一 `AppService` 与共享设备存储 `ShareDeviceStore` 在 `0.0.0.0:9001` 启动第二套内嵌 Axum 服务（与回环 WebView 服务分离），返回 `{enabled, port, urls, localUrl, error}`；关闭调用 `ServerHandle::abort()` 立即中止任务并释放端口（不等待 SSE 长连接），不能用优雅 shutdown 否则端口会被挂起。切换共享目录时若共享开启，会先 abort 旧 LAN server，再用新 `AppService` 在同一端口重绑；重绑失败记录 warning 并保持关闭。首次开启可能触发 Windows 防火墙授权。独立 Web 服务端 `--port` 默认值也改为 **9001**（`MERIDIAN_PORT` 默认 9001，`scripts/demo.mjs` 与 Vite 开发代理同步）。
- **设备令牌 / 二维码 / 记住设备**：`platform/share.rs` 的 `ShareDeviceStore` 在 SQLite `share_devices` 表持久化每台授权设备（独立 64 位令牌、名称、创建/最近使用时间），内存缓存用于请求校验，增删改与节流的 `last_used_at` 都会同步落库；首次打开会迁移旧 `<data-dir>/share-devices.json`（每台设备）与旧 `<data-dir>/desktop-share-token`（迁移为「旧版共享设备（已迁移）」）并删除旧文件。桌面端 Tauri 命令 `list_share_devices` / `create_share_device` / `rename_share_device` / `rotate_share_device_token` / `revoke_share_device` 供设置页「授权设备」管理；LAN 服务的 `AuthState.share_devices` 动态校验设备令牌，刷新/吊销立即生效且无需重启共享服务。`DevicesSection.tsx` 用 `qrcode.react` 渲染当前设备的 `http://<局域网 IP>:9001/?token=<device-token>&remember=1`（可切换多个地址）并提供复制配对链接/设备令牌、内联重命名、确认吊销与刷新令牌。前端 `runtime.ts` 的 `initRuntime` 在非桌面模式读取 `?token=&remember=`，按 `remember` 写入 localStorage 或 sessionStorage 后从地址栏移除；解锁页提供「记住此设备」勾选（默认勾选）。本机 WebView 回环 runtime 仍使用每次启动随机令牌。
- **前端入口与设置分区**：桌面侧栏 `Sidebar.tsx` 把设置与系统入口放在独立底部区域（滚动导航区之外），不随主导航滚动；`SettingsPage.tsx` 按 hash 渲染分组子菜单（通用：外观 / 下载默认值；共享与访问：共享空间 / 授权设备 / 剪贴板；媒体与工具：媒体来源 / 搜索与索引 / 媒体工具），每次只显示一个分区。媒体来源分区仅在启用资料库/视频且 `localAccess===true` 时加载，远端隐藏导航与命令面板描述并直接拒绝接口；面板拆分为来源/收录更新、扫描控制、手动维护与目录分页选择组件，源码在 `apps/web/src/modules/media-sources/`。「搜索与索引」分区固定路由 `/settings#file-index`，仅本机可用，包含目录/盘符选择、盘符二次确认、`kinds` 多选、临时/持久与监听开关、运行控制、清除确认、搜索引擎偏好以及手动“统计封面缓存”。文件页的“索引此目录”通过 `indexPath` 查询参数打开该分区并消费参数，视频首页的“文件索引”范围以 `engine=index&kind=video&global=true` 查询，`Ctrl/⌘ K` 命令面板在非目录引擎时使用全局范围。`WorkspaceSection.tsx` 保留「更改共享目录…」（仅在 `isDesktop()` 启用，`@tauri-apps/api/core` 动态 `import`；成功后比对新旧 `apiBase` 判断是否刷新）、服务地址、数据目录、网络共享开关与地址；令牌/二维码迁至 `DevicesSection.tsx`。下载默认值表单在桌面端直接调用 `pick_download_directory`。
- **资料库分类**：`videos.media_kind`（`video | image | audio | other`）由 `modules/media/parse.rs::classify_media_kind` 根据 yt-dlp 元数据（视频/音频编码器、扩展名、`_type`）决定；`db.rs` 启动迁移新增列与索引并一次性回填旧行（`schema_meta.videos_media_kind_v1`），解析成功时同步写入 `upsert_video`。`/api/library` 支持 `category` 过滤并返回 `categories` 计数；`LibraryPage.tsx` 默认先展示分类卡片（全部/视频/图片/音频/其他），以 `?category=` 进入列表、可返回或切换分类。
- **媒体工具检测与下载**：`AppInner.tools` 改为 `RwLock<ResolvedTools>`，`AppService::detect_tools` 重新解析并探测版本、更新 `tool_info` 后发布 `settings` 事件；`AppService::install_tool` 串行下载到 `<data-dir>/tools/bin`（`tools::install_managed_tool`：yt-dlp 直下；Windows ffmpeg/ffprobe 解压 BtbN zip；支持 `MERIDIAN_YTDLP_DOWNLOAD_URL` / `MERIDIAN_FFMPEG_DOWNLOAD_URL` 覆盖），成功后立即刷新运行时工具，解析/下载 worker 无需重启即可使用；`resolve_tools` 探测顺序加入 `<data-dir>/tools/bin` 与 `<data-dir>/tools`。HTTP 路由 `POST /api/tools/detect`、`POST /api/tools/install` 由 `ToolsSection.tsx` 调用，展示手动检测、逐项/批量下载与更新后的路径/版本。
- CSP 在 `tauri.conf.json` 中配置；`img-src` / `media-src` 允许回环 API 与远程 `https` 封面；`connect-src` 允许 IPC 与回环端口；额外限制 `object-src 'none'`、`base-uri 'self'`、`form-action 'self'`、`frame-ancestors 'none'`。前端初始化 Tauri runtime 失败时显示启动错误，不会静默改用浏览器同源 API。
- 资源清单：`tauri.windows.conf.json` 把 `resources/bin/yt-dlp.exe` 映射到 `bin/yt-dlp.exe`（NSIS 安装包）；`tauri.macos.conf.json` 映射 `resources/bin/yt-dlp` 到 `bin/yt-dlp` 并输出 `.app` + `.dmg`。`tools.rs` 的探测顺序覆盖显式配置/环境变量、`<data-dir>/tools/bin`、`<data-dir>/tools`、内置资源目录（cwd/resources/bin、exe 各级祖先 / bin、Resources/bin、PATH、WinGet）；缺失工具可从设置页下载到 `<data-dir>/tools/bin`。

## 11. 如何接入下一个工具

1. 在 `meridian-core/modules/<领域>/` 新增子模块与 `impl AppService` 方法、新增数据库表与 `platform/db.rs` 增量迁移（保持现有表只增不破坏）；复杂后台任务照搬解析 / 下载队列的 `Notify + 原子领取 + 取消令牌 + 启动恢复` 模式；共享状态放 `platform/runtime.rs`。
2. 在 `meridian-server/routes/` 新增领域 handler 并在 `http.rs` 注册路由与 DTO（错误走 `CoreError → ApiError`），必要时发 `ServerEvent`；前端 SSE 失效映射里加上新 kind。若工具需要外部程序，在 `platform/tools.rs` 扩展探测与版本。
3. 前端在 `lib/nav.ts` 注册导航与图标，新增页面与 API 客户端方法；复用 `PageHeader/Card/Select/Modal/EmptyState/StatusPill` 与 CSS 变量，自然获得桌面侧栏、移动底栏、深浅主题与 401 解锁体验。
4. 为领域规则写单元测试，为完整流程写 `service_flow.rs` 式集成测试；HTTP 端点补 `http_api.rs` 测试或 curl。桌面端只在需要调用平台原生能力时新增命令：纯 Rust 原生弹窗（如 `rfd` 的 `choose_shared_root`）无需额外 capability，若要使用 Tauri 插件（如 `tauri-plugin-dialog`）则需同步配置 capability。

## 12. 视觉辅助（可选）

视觉模块由独立的 `vision` 特性控制，**不属于默认 `full` 发布**；仅选 `vision` 是独立视觉版，与 `files,vision`／`full,vision` 集成语义并存。服务端代码位于 `meridian-server/src/vision`，核心层仅提供数据目录与关停令牌；前端位于 `apps/web/src/modules/vision/`，标注、训练、识别、动作规则和预标注辅助按子目录隔离。所有路由沿用现有令牌鉴权与工作区校验，并额外限制为 `AccessScope::Local`；LAN 或远端请求在能力探测前直接返回 403。服务端生成全部 ID，拒绝外部可执行文件路径、符号链接/重解析点和越界路径；文件操作通过阻塞线程执行，用共享互斥锁串行化并以 `revision` 拒绝过期写入。

**独立版服务与桌面** `--features vision` 编译为 `vision-standalone` 资源，只包含精简 Web entry `vision-main.tsx`、同一视觉模块和独立 HTTP 服务 `meridian_server::standalone`。`spawn(data_dir, port, token, cors_origins)` 返回带 `base_url` 与异步 `shutdown()` 的 `VisionServer`，只绑定 `127.0.0.1`，不创建 `AppService` 或任何业务库，只装配 `/api/vision/*`、`/api/health`、`/api/system` 和嵌入静态资源；其他 API 不注册。`default_data_dir()` 优先 `MERIDIAN_VISION_DATA_DIR`，默认 Windows `%APPDATA%\com.meridian.vision`、macOS Application Support、Linux XDG 目录；忽略普通版 `MERIDIAN_ROOT`／`MERIDIAN_DATA_DIR`。启动时创建 `<data-dir>/vision-v1` 标记，并以固定 `meridian-vision-standalone-v1` 命名空间传给视觉 store。独立桌面由 `vision_standalone.rs` 生成随机令牌、启动该服务并在退出时关停；Tauri 产品名与窗口标题为 `Meridian Vision`、标识符为 `com.meridian.vision`，不覆盖普通 Meridian。

**项目与标注数据** 集成版保存在 `<data-dir>/vision-v1/<root_identity>/<projectId>/`；独立版在自身数据目录的 `vision-v1` 固定命名空间下，不写入共享根。每张样本保存 JPEG/PNG 原图、真实尺寸、所属分组 `group` 和待审/已审状态；`Box` 使用 YOLO 归一化中心坐标。新上传、预标注和外部 YOLO 导入均默认 `reviewed=false`；只有人工确认的已审框参与训练/导出，确认空框是负样本。`group` 以录制片段为单位，服务端与训练快照共用同一 `validation_groups`：对已审组名排序去重，取最后 `ceil(n/5)` 组作为验证集（`n<2` 时无验证集），从而保证同一录制片段不会跨 `train`/`val`。只有一个组时数据导出只包含 `train` 并在 `data.yaml` 中省略 `val`；训练拒绝此类项目。Web 标注页的 `assist` 工具完全在本机浏览器执行：从已审框提取固定位置 HUD 模板，在选定待审画面上做小范围模板匹配并写入待审框；也可导入同名 YOLO `.txt`，跳过已审、已有框、重复或安全敏感样本，不覆盖既有标注，不自动确认。

**训练与作业** 由 `vision/jobs` 管理。训练冻结当前项目已审样本并复用同一分组划分、作业队列、取消、关停与超时机制。`Trainer` 决定可执行程序、可用设备和原生权重格式，旧记录按 Python 处理。`previous` 限定项目与训练后端，微调初始化新任务。`tools/vision/burn` 是独立 Cargo 工作区，通过 NDJSON 协议提供 WGPU 训练和 BPK 推理。主程序不链接其训练依赖。Python 训练保留 PT，具备导出依赖时另生成 ONNX 和版本化校验清单。

**推理后端** `vision-onnx` 按需加载受信任的 ORT 动态库，在阻塞线程内复用检测和 OCR 会话。每帧校验文件元数据，只在首次加载或文件变化时计算摘要。显式预热不访问截图来源。Python 的模型推理、纯文字推理和 Burn 推理各自按需启动一个工作进程，在进程内串行交换请求。断开客户端后完成已开始的协议交换并丢弃旧结果。所有后端共用观察结果校验和项目版本校验。检测与 OCR 使用独立的模型锁，每种引擎各有一个按截止时间唤醒的空闲回收任务。连续三分钟未使用的引擎会在阻塞线程上释放。相同引擎的加载、执行和卸载互斥，OCR 不占用检测模型锁。组合请求只解码一次，先完成检测、释放检测锁，再在未触发人工接管时识别文字。两阶段共用单请求的超时时间。原生 OCR 默认沿用检测设备，也可通过 `MERIDIAN_VISION_OCR_EP` 单独选择。Python 在下次请求时清理未使用的组件，整个进程空闲时由服务回收。项目缓存保留最近 4 项并保护在途快照，模型记录最多 16 条，每 5 秒复查作业文件属性，变更时重读。部署 ZIP 只传输独立命名空间下的新项目、必要作业元数据与 ONNX 或 BPK 模型。

**Python worker 边界** 仅在带 Python 的发布配置中用 `include_bytes!` 嵌入 `tools/vision/worker/` 白名单文件，运行时写入权限受限的独立临时目录。服务只接受 `MERIDIAN_VISION_PYTHON` 指向的绝对解释器，并以 `-I -u -X utf8 <临时目录>/main.py runtime|train|serve` 启动。子进程环境不继承整个父环境，只保留系统运行所需白名单与隔离的 `HOME`/`TEMP`/`YOLO_CONFIG_DIR`/`TORCH_HOME` 等目录；Meridian、OpenCode 密钥与令牌均不传入，且设置 `YOLO_AUTOINSTALL=false`、`HF_HUB_OFFLINE=1` 和 `TRANSFORMERS_OFFLINE=1`。标准输出只允许逐行 JSON，标准错误由服务有界排空，不写密钥；worker 异常以非零退出和可读消息收敛为任务失败。运行时探测、训练与推理按需求启动 worker；推理热进程只缓存一个模型并在空闲后退出，不常驻截图、不自动训练。

**连续识别** `recognition/videoScheduler.ts` 负责视频呈现、限频和暂停。`cadence.ts` 将实时检测和读字拆为两个设置，`useTextSampling.ts` 只让最新一张通过检测的 JPEG 等待读字。每次文字响应都携带其来源帧的检测结果、采集时间和帧号。旧文字不会写到新检测框上。只把同帧结果送给规则引擎和难例收集器。预览画布复用上一次通过检查的像素。技能状态只对已有检测框做限频汇总，无额外模型调用。场景主类别连续两帧变更会废弃上一场景的配对和候选，启用加读时可将文字取样提前至总频率上限允许的时间。跳转视频时使旧内容失效，切换来源或停止时取消在途请求、定时器和呈现回调。

**受控推理与安全暂停** 每次 `/infer` 处理一个项目内 `imageId` 或经校验的纯 JPEG Base64 `frame`。连续识别优先将 JPEG 直接发给 `/infer/frame`。原生引擎共享同一份帧字节，只有调用子进程时需要重新编码。服务在读取请求体之前限制并发，预热与两种推理共用两个名额。接口不接受文件路径。OCR 可选归一化 ROI。检测结果与 OCR 坐标统一转为全图归一化中心坐标。若模型类别含 `verification_required`、OCR 命中验证/验证码/挑战词，或 worker 主动标记，前端、Rust 桥与 worker 均按 `blocked=true` 处理：清空检测与文本结果，停止捕获/动作，要求人工接管并手动重新开始，不提供答题、绕过或自动恢复。Jev 建议由独立 `vision/jev` 服务实现：只接受 `consent:true` 的受限 `key=value` 结构化事实与候选规则 ID，服务端追加 `abstain`，固定访问 OpenCode System One `jev-1.16` 端点并校验返回选项；截图、原图、OCR 原文和自由文本无法通过协议进入请求，也不支持自定义端点。

**动作与 Pico 2 边界** 规则引擎、Jev 调用确认和浏览器串口协议位于 `apps/web/src/modules/vision/actions/`，不进入服务端业务数据。「识别与联动」页的建议每次需要单独人工确认。「自动化工厂」页使用独立的限时授权。两页都只允许在用户显式共享、页面可见、观测新鲜且未触发人工接管时发送。Pico 2 上位机协议使用 115200 波特率、版本 1、帧头 `MRV1`、类型、序号、长度、JSON 负载和 CRC32。`hello`/`welcome` 完成握手，`action` 使用会话、递增序号和一次性令牌，有效期最长 2 秒，仅允许白名单轻触按键或鼠标点击（30–200 ms），等待 `ack`/`nack`。超时、拒绝、NACK、断开或解除武装后不重试。仓库不包含 Pico 固件，不直接注入 HID，真实键鼠输出依赖外部设备固件。操作说明见 [VISION_ACTIONS.md](VISION_ACTIONS.md)。

### 自动化工厂的设计与实现

工厂位于 `apps/web/src/modules/vision/factory/`。以一次有明确目标和结束条件的流程为执行单位。当前两种适配都可以通过一系列短动作和新画面确认完成。采用显式状态机，保持每次动作的依据、上限和复核条件可测试。配置只允许绑定类别和受限参数，无法下发任意脚本。

| 设计选择 | 理由与代价 |
| --- | --- |
| 复用识别会话，在本机前端执行 | 复用画面授权、同帧 OCR、模型后端和 Web Serial。页面退出即停，不支持后台任务。服务端不增加键鼠控制接口。 |
| 应用适配器给出下一步及其复核方法 | 通用应用检查页面变化，DNF 需要处理脚底位置、距离和技能状态。每一步用新画面重新决策，延时和动作序列由实际识别速度决定。 |
| 设备 ACK 和画面复核分别记录 | ACK 表示设备接收。结果判定仍可能受误检、敌人移动、镜头和 HUD 改变影响。无法确认时停止，交给人决定是否再次启动。 |
| 限时授权且最多一个动作在途 | 覆盖单次响应和短流程，避免积压旧画面对应的动作。需要长流程时先明确新的终止条件、画面证据和设备能力。 |

**数据流**

```text
项目类别与工作流设置 → compile → Program
                                   ↓
RecognitionPanel → 同帧观测 → FactoryRun → Adapter.decide(view)
                                   ↓ 连续命中，检查本轮授权
                            FactoryDriver → SerialProtocolSession → 内存通道或 Web Serial
                                   ↓ 设备 ACK
后续采集的新画面 → Step.verify(view) → 重新判断、完成或停止
```

1. `program.ts` 按项目类别名绑定角色并校验冲突、白名单、阈值和范围。项目和适配器分别保存设置。模型、来源、项目版本、分辨率或已确认场景变化会终止当前会话。
2. `workflow.ts` 定义 `Adapter`、`View`、`Decision` 与 `Step`。每个完整观测先检查人工接管与框的合法性。适配器只能返回等待、停止，或带动作、参考检测框和后续复核函数的一步。通用模板和 `dnf.ts` 共用该契约。检测器快照和历史技能摘要不与其他帧的文字拼接。
3. `run.ts` 负责 `connecting → ready → watch → sending → verify`。授权后从新帧累计连续命中，要求动作签名和目标位置稳定。移动复核成功后返回 `watch`，最终目标复核成功进入 `complete`。超时、预算耗尽、失去共享、设备异常或急停进入 `stopped`。终态释放串口并忽略迟到结果，不能原地重新授权。模拟和实机共用同一套流程，模拟路径始终自行创建内存设备。
4. `useFactoryRun.ts` 将连接和浏览器生命周期绑定。`RecognitionPanel` 只挂载一个动作消费者。发送前检查活动视频轨道和页面可见性。无法读取独立目标机的前台窗口身份、实际按键映射或指针位置，授权时由操作者核对。

**DNF 的跨帧状态**

- `Program.inspect` 只做单帧预判。每次 `openStream()` 建立独立的跟踪状态，预览、握手期间与本轮执行不会共享历史。授权时清空原目标，忽略授权前采集但延迟返回的画面。运行时面板显示执行器实际使用的判断。仅当证据帧号和检测对象都与同步画面一致时，才在原图上叠加编号与朝向。
- `tracking.ts` 对最多 48 个敌人执行带未匹配选项的最小费用一对一分配。用采集间隔和速度预测脚底位置，按位置误差、框尺寸变化、运动反向和丢帧次数计算代价。重叠或候选匹配代价难以区分时，最多保留两帧和 2 秒的历史，预测位置不参与动作。编号只在当前观察器中有效。该方法只使用检测框，没有物体外观特征或跨场景身份识别。
- `combat.ts` 维护锁定编号。优先选择当前能释放技能的敌人，之后依次考虑射程、纵向对齐和距离。单独的朝向标记必须落在自己的框内，也可由互斥的左、右全身框直接提供角色位置与朝向。水平位移只产生展示提示。
- `skills.ts` 解析每个启用技能的图标状态。同一检测框不能分配给多个技能。`dnf.ts` 按可直接释放、需转身、需移动分组，组内遵循用户排序。稳定命中包含目标编号、技能键、定向技能目标侧和图标位置。移动和转身必须在后续观测中复核同一目标，释放后允许敌人消失，仍须核对已发技能的同槽冷却。配置与限制见[单房间练习说明](VISION_ACTIONS.md#dnf-单房间练习)。

**多步状态机**

1. `flow.ts` 将编辑器中的步骤编译为只允许前向边的有向无环图。顺序边在执行时取列表下一项，显式边指向稳定 ID。按列表顺序一次遍历校验可达性、最长路径、类别和技能引用，汇总可达动作并按协议签名去重。只含观察且没有动作的图不能启动。编译快照与编辑器草稿分离。
2. `FactoryRun` 分别记录当前步骤、已通过步骤和设备阶段。等待及分支要求连续帧给出同一出口。切换步骤会清空连续命中、重置步骤计时并排除进入前采集的帧。技能内部的移动和转身只消耗动作额度，复核后仍留在原步骤。最终释放或通用响应的复核成功才沿出边推进。超时、设备错误或人工接管直接停止，不沿业务分支继续。
3. 观察步骤在同一执行轮内维持跟踪，但不提前锁定新目标。指定技能使用自己的射程和朝向决定首次选敌，第一次动作后绑定目标编号。流程中的新目标不得继承余下的连招。所有步骤和分支共用同一授权、总时限和串口。
4. `FlowEditor.tsx` 负责编辑和展示执行路径。`flowRehearsal.ts` 构造合成类别框和图标状态，使用独立时钟和内存通道测试所选路线。演练选择不会进入编译快照或设备会话。操作说明见[流程编排](VISION_ACTIONS.md#流程编排)。

**运行记录与离线回归**

- `factory/review/journal.ts` 从授权时刻开始记录原始采集时间和结果到达时间的相对偏移。帧只取通过检查的同帧观测。事件分别记录尝试、应答、复核、跳转和结束。发送帧的编号独立保存，迟到回执不会归在最新的识别帧上。临时图像必须同时匹配帧号和时间，超过图片预算时优先保留最近原帧。超过观测上限的轨迹只供查看。
- `archive.ts` 在 IndexedDB 中按工作区、项目、适配器和记录编号隔离手动归档。数量和图片配额在同一读写事务里检查。安全接管清除本轮暂存图片。重识别发现验证或登录时，已保存的记录标记为受限，读取时移除图片，用户可删除原归档。
- `regression.ts` 使用独立虚拟时钟、新跟踪器、内存串口和即时模拟回执重算固定输入。比较时按名称对齐模型类别，按同帧检测框比较跨轮目标，保留首次分歧与变化帧。模型复跑单独统计同类框重叠变化。未保留全部图片时不计算模型对比。停止原因、时间与硬件动作的因果关系无法由模拟复原。
- `sample.ts` 仅在用户明确触发时通过现有接口新增待审图片，保持原录制分组。写入预测框使用新增图片返回的版本号。若第二次写入失败，图片仍留待复核，不修改其他样本。使用步骤见[运行记录与回归](VISION_ACTIONS.md#运行记录与回归)。

**驱动与坐标**

- `factory/driver.ts` 定义 `FactoryDriver` 的连接、健康检查、动作与关闭接口。当前两种运行模式复用相同的串口会话。模拟模式强制使用内存设备。工厂只保留设备标识、固件、能力、心跳序号和回执计时，不记录握手随机数和令牌。对声明状态能力的设备，检查心跳新鲜度。串口读流关闭、读写错误、忙碌或故障均解除授权。
- `factory/calibration.ts` 把采集画面的归一化检测框映射到目标窗口内的物理像素，再换算为 0–32767 的绝对坐标。编译只冻结映射参数，实际坐标来自连续命中的唯一目标。单步和流程共用同一映射。定位只向声明 `pointClick` 的设备发独立 `point` 帧，定位与点击合计消耗一次额度。不支持时不降级为原地点击。普通规则的动作类型及校验仍只包含单键和原地点击。
- `actions/session.ts` 统一约束写入和应答的超时与取消。设备接收与后续视觉复核分别计数。主机不能获知真实 HID 落点、目标机焦点或窗口是否移动。固件协议和标定示例见[定位点击与设备状态扩展](VISION_ACTIONS.md#定位点击与设备状态扩展)。

**扩展应用** 界面切换可以直接配置通用模板和流程节点。需要新的空间关系或应用判断时，实现 `Adapter` 并在 `program.ts` 注册，配置角色、可授权动作、决策和复核方法。若需要新参数，在设置校验、编辑器和授权清单一起补齐。测试至少覆盖稳定命中、条件消失、设备拒绝、画面未改变、场景变化和安全停机。扩展底层键鼠能力时先定义并验证固件协议与上位机白名单，适配器不直接调用设备。

**Windows 环境初始化与包启动器** 放在 `scripts/vision/`：`setup-env.ps1` 由用户显式运行，在 `-EnvDir` 创建标准 venv 并只向该目录安装 Python 3.12、`torch==2.9.1`、`torchvision==0.24.1`、`ultralytics==8.4.267`、`rapidocr-onnxruntime==1.4.4` 及 `tools/vision/requirements.txt`；`cpu` 与 `cuda128` 分别使用 PyTorch 官方 wheel 索引。环境内写入身份标记 `.meridian-vision-env.json`，已有环境只校验 Python、包版本、解释器前缀和加速器，不覆盖或修复，非本脚本创建的非空目录直接拒绝；不使用全局 pip、pip 缓存、注册表或 PATH 修改，也不下载模型。`launch-vision.cmd` 由 A 复制到含 `server` 或 `portable` 的独立 Windows 包根作为 `启动视觉训练.cmd`，识别 portable 桌面 EXE、仅 server 的 `meridian-server.exe --host 127.0.0.1` 及双目标时优先桌面；仅 installer 包不生成根启动器，对源脚本目录运行时会识别 `*-setup.exe` 并提示先安装。运行时原样接受已有的绝对 `MERIDIAN_VISION_PYTHON`，否则仅当 `%LOCALAPPDATA%\MeridianVision\runtime` 同时有 `.meridian-vision-env.json` 与 `Scripts\python.exe` 时启用，否则以纯标注模式启动并给出显式初始化指引，绝不自动安装或下载。只有位于 `...\scripts\vision` 且文件名为 `launch-vision.cmd` 时会回退两级寻找包根；`start-meridian.ps1` 仍只接受用户显式给出的新版 Meridian 可执行文件或目录，仅为子进程设置 `MERIDIAN_VISION_PYTHON`，不发现或运行其他已安装实例；`-DryRun` 只打印方案。
