# Meridian HTTP API

所有 JSON 字段在 HTTP 层使用 **camelCase**。除 `GET /api/health` 与静态前端外，当服务设置 `--token` 时其余 API 需要（桌面端局域网共享服务按已授权设备令牌动态校验，一设备一令牌，设备/令牌/最近使用时间保存在 SQLite `share_devices` 表，见「授权设备」）：

- `Authorization: Bearer <token>`
- `X-Meridian-Token: <token>`
- 仅 `GET /api/files/raw`、`GET /api/files/thumb`、`GET /api/videos/{id}/thumb` 与 `GET /api/events` 额外接受 `?token=<token>`（用于 `<img>/<video>/<iframe>` 与 `EventSource`）；列表、设置和其它所有写请求**不接受**查询令牌，必须使用上方请求头。

### Mac 与移动浏览器

桌面 LAN 监听器另外提供两个限时入口。它们使用独立的一次性码或文件授权，不接受普通设备令牌代替该授权。

- `POST /api/pair` 接受 JSON `{"code":"…"}`，成功返回 `{"token":"…"}`，禁止缓存。配对码通过二维码的 URL 片段传递，有效期 5 分钟。重发、使用、设备轮换、吊销或重启共享后失效。无效码返回 410。
- `GET /s/{code}` 只允许读取一份被明确分享的文件，按附件下载，支持单段 Range。10 分钟后或撤销后返回 404。分享由桌面命令签发，重新校验共享范围和文件版本，关闭共享时清空。已开始的传输可能继续。
- `GET /api/system` 提供 `maxUploadBytes`、`resumableUploadBytes` 与 `imageThumbnails`，工具的 `probe` 可为 `missing / checking / ready / timeout / failed`。检测成功时按文件路径、大小和修改时间在进程内缓存版本。上传先校验已知长度，同时保留流式上限。

**文件系统访问作用域**：文件接口根据连接来源自动区分作用域。来自本机回环地址（`127.0.0.1` / `::1`）的请求为 `local`：既可以继续使用旧的主共享根相对路径（保持标签与文件关联兼容），也可以使用本机绝对路径（Windows `C:/...`、`\\server\share\...`；Unix `/...`）或 `@locations` 访问整台机器的任意路径。来自其他网络地址的请求为 `remote`：拒绝所有本机绝对路径（403），只允许主共享根相对路径、`@locations`（仅列出主共享目录与配置的远程可访问路径）以及 `@root/<id>/<相对路径>`（设置中配置的额外共享路径）；每条路径都会 canonicalize 并校验位于对应根目录内，拒绝 `..` 与符号链接逃逸。嵌入/测试可通过 `ServerOptions.access_mode` 强制 `local` / `remote`。**写操作（增删改）在 local 与 remote 下都只允许发生在主共享根目录与设置中配置的共享路径内**，本机浏览共享根之外保持只读；禁止重命名 / 删除共享根目录本身。

错误统一返回（包括 Axum 提取器失败，如缺少 `q`、查询参数类型不合法或畸形 JSON 请求体）：

```json
{ "code": "bad_request", "message": "可读的中文说明", "details": null }
```

| HTTP | code 示例 | 场景 |
| --- | --- | --- |
| 400 | `bad_request` | 参数非法、目录 / 标签校验失败、状态不允许 |
| 401 | `unauthorized` | 缺少或错误的访问令牌 |
| 403 | `forbidden` | 路径越界、`..`、绝对路径、符号链接逃逸 |
| 404 | `not_found` | 文件 / 目录 / 任务 / 历史不存在 |
| 409 | `conflict` / `duplicate_detected` | 状态冲突；`duplicate_detected` 的 `details` 是 `DuplicateReport` |
| 416 | — | Range 不可满足（`Content-Range: bytes */N`） |
| 500 | `internal_error` | 仅返回通用文案，数据库 / IO 细节只写服务端日志 |
| 503 | `tool_unavailable` | 开始下载时找不到 yt-dlp |

错误信封包含 `code`、`message`、`details` 三个字段（`details` 通常为 `null`，仅 `duplicate_detected` 时为最新 `DuplicateReport`）。未设置 `--token` 时仅允许绑定回环地址；非回环绑定无令牌会在启动时被拒绝。数据目录必须位于共享根目录之外。

## 工作区与设备权限

**写入前置条件** 先从 `GET /api/system` 取得 `workspaceId`。对 `/api/files` 及其子路由的写操作、手动扫描、开始下载、重试、处理重复文件、取消、控制任务、保存下载策略及清理缓存，请加请求头 `X-Meridian-Workspace`，值为打开页面时取得的标识。标识缺失或工作区已变更时返回 409 和 `workspace_changed`。主机重启或切换目录后需重新获取列表并由用户确认操作，不应自动重试旧写入。桌面 LAN 监听器的回环连接也按远程范围处理。

主共享目录下的 `@root` 与 `@locations` 保留给虚拟位置，禁止用它们创建或替换普通条目。原有同名目录通过本机绝对路径读取。


设备访问时 `GET /api/system` 返回 `permissions`，包含 `write`、`delete`、`downloads`、`clipboard`。新设备默认仅可读，主机可以一键为选中设备设置文件增删权限，删除需同时满足前两项，剪贴板还需主机开启共享。固定令牌与桌面本机服务该字段为 null。所有远程连接均隐藏根目录、数据目录和工具的实际路径，工具管理与 PATCH 设置要求本机访问。可选 `expectedDefaults: [原并发数, 原目录]` 用于防止覆盖已变更的默认值，冲突返回 409。

`GET /api/files` 支持 `limit`（1–500）与 `offset`。省略 limit 保持全量兼容。返回 total 为原目录数，matched 为筛选后条目数。请求 `navigation=true` 才附加同一排序和筛选下的 `previewPaths`。同时传 `around=<条目的逻辑路径>` 时，最多返回 33 个首尾环绕的邻近路径，锚点位于 `floor(length / 2)`。`previewIndex` 是锚点在全目录可预览项中的零基序号，`previewTotal` 为可预览总数。锚点不存在时返回空数组并省略序号。目录分页和搜索均可传 `refresh=true` 跳过短期缓存。资料库 `overview=true` 只返回总数和分类等统计，不展开本地文件。

## 系统与设置

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查（无需令牌）：`{status,name,version}` |
| GET | `/api/system` | 版本、OS / 架构、主共享根 / 数据目录、解析并发、默认下载设置、工具状态 `{ytDlp,ffmpeg,ffprobe,lux,youGet,phantomJs,plugins:{dir,dirs,plugins}}`、额外远程可访问路径 `remoteRoots:[{id,name,path}]`、当前请求是否本机 `localAccess`、服务端 `{host,port,lanUrls,tokenRequired}` |
| POST | `/api/tools/detect` | 重新扫描工具路径（显式配置、环境变量、`<data-dir>/tools/bin`、资源目录、PATH、WinGet）并探测 yt-dlp / ffmpeg / ffprobe / lux / you-get 版本与插件目录；返回最新 `ToolsInfo` 并立即更新运行时（后续解析/下载使用新工具）。需要请求头令牌。 |
| POST | `/api/tools/install` | body `{tool}`，`tool` ∈ `yt-dlp` / `ffmpeg`（也接受 `ytdlp` / `ffprobe` / `ffmpeg+ffprobe`，后三者下载 ffmpeg+ffprobe 压缩包）；下载并安装到 `<data-dir>/tools/bin`，立即启用并返回更新后的 `ToolsInfo`。可用 `MERIDIAN_YTDLP_DOWNLOAD_URL` / `MERIDIAN_FFMPEG_DOWNLOAD_URL` 覆盖下载地址。需要请求头令牌。 |

`ToolInfo`：`{name,available,path,version,probe}`。`lux` / `you-get` 是可选备用解析引擎，不会由 `/api/tools/install` 自动下载：需通过系统包管理器/Python 安装，或用 `MERIDIAN_LUX` / `MERIDIAN_YOU_GET`（以及 `LUX_PATH` / `YOU_GET_PATH`）指定路径；它们可用后自动参与解析回退。

`plugins`：`{dir,dirs,plugins}`。`dir` 为受控目录 `<data-dir>/yt-dlp-plugins`；`dirs` 为当前传给 yt-dlp 的全部插件目录（含 `MERIDIAN_YTDLP_PLUGIN_DIRS`）；`plugins` 为发现的插件包名称列表（规则目录下的 `.zip` / `.whl` / `.egg` 包，或包含 `yt_dlp_plugins` 子目录的插件文件夹；不要把 `yt_dlp_plugins` 直接放在规则目录根下）。解析与下载调用 yt-dlp 时都会追加 `--plugin-dirs <dir>`；插件会以本机权限执行，请只安装可信来源。
| GET | `/api/overview` | 总览聚合：`share`、`counts`、`completedDownloads`、`completedBytes`、`recentDownloads`、`recentReady`、`weekly`（近 7 天 done/failed/canceled） |
| GET | `/api/settings` | `{maxConcurrentDownloads, defaultDownloadDir, remoteRoots:[{id,name,path}]}` |
| PATCH | `/api/settings` | 部分更新上述字段；同时下载数 1–8；`defaultDownloadDir` 为共享根内相对路径（正斜杠存储），`""` 表示共享根目录本身；不限制目录层级（总长度 ≤4096、单段 ≤255；仍拒绝 `..`、绝对路径、盘符/冒号、控制字符、Windows 保留名与结尾点/空格）。`remoteRoots` 仅本机（`local`）请求可修改（远程请求 403），数组元素 `{id?,name?,path}`，`path` 必须为已存在的绝对目录，每项 canonicalize 后不得与主共享根重复、不得包含或位于 `<data-dir>` 内；修改后立即对新的 LAN / 远程请求生效并持久化到 SQLite `remote_roots` 表（不再以 JSON 值存入 settings；旧 `settings.remote_roots` JSON 在启动时一次性迁移并删除） |
| GET | `/api/events` | SSE；事件 `change`，`data: {kind, at}`，kind ∈ `parse, download, history, files, library, library-scan, settings, clipboard, refresh`；15 秒 keep-alive |
| GET | `/api/system/dirs?path=` | 专用目录浏览（供目录选择器）：支持与文件浏览相同的逻辑路径（主共享根相对路径、`@locations`、`@root/<id>/...`，本机还可传绝对路径）；只返回子目录；返回 `{path,parent,breadcrumbs,entries:[{name,path,modifiedAt}],total,rootName}`，按名称自然排序；不含文件 |

## 文件

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/files?path=&sort=&tag=&author=` | 列目录；`path` 支持主共享根相对路径（默认 `""`）、`@locations`（位置页）、`@root/<id>/...`（额外共享路径），本机 `local` 请求还支持绝对路径；`sort` ∈ `name-asc, name-desc, mtime-desc, mtime-asc, size-desc, size-asc, type-asc, type-desc`（默认 `name-asc`，非法回退）；`tag` / `author` 同时给出取交集，只筛当前目录顶层文件并隐藏目录；返回 `{path,parent,breadcrumbs,entries,total,filtered,sort,rootName,writable}`，`writable` 表示当前目录是否位于可写共享路径内 |
| GET | `/api/files/search?path=&q=&limit=` | 从 `path`（默认根，支持上述逻辑路径；`@locations` 不可搜索）递归搜索文件名（忽略大小写）；`limit` 1–300 默认 100。深度 8，最多访问 50,000 项。返回 `{query,path,items,total,truncated}` |
| GET | `/api/files/facets` | `{tags:[{name,color,count}], authors:[{name,count}]}`（全库计数，供筛选下拉） |
| GET | `/api/files/raw?path=&download=1` | 文件流。预览类型默认 `inline`；任何类型 `download=1` 强制附件。支持单区间 `Range`。文本类永远 `text/plain; charset=utf-8`；含 `Content-Disposition`（UTF-8 filename*）、`Accept-Ranges`、`ETag` 无。 |
| GET | `/api/files/thumb?path=&size=` | 视频使用 ffmpeg 生成海报。Mac 图片使用 Image I/O 生成 JPEG，长边取 192、480（默认）或 1600。缓存按路径、尺寸、大小和修改时间区分。 |
| POST | `/api/files/tags/add` | body `{path,name}`；返回该文件最新 `{path,tags}` |
| POST | `/api/files/tags/remove` | 同上；移除最后一个引用后清理标签字典 |
| POST | `/api/files/mkdir` | body `{path,name}`；在 `path` 目录下创建文件夹 `name`（`path` 默认共享根）；返回 `{path,size,modifiedAt}`；同名冲突 409；`name` 不允许包含路径分隔符或 Windows 非法字符，目标必须位于可写共享路径内 |
| POST | `/api/files/upload?path=&name=&overwrite=1` | 原始字节请求体上传文件到 `path` 目录，`name` 为单级文件名；默认不覆盖（同名 409），`overwrite=1` 允许覆盖普通文件；单文件上限 256 MiB；返回 `{path,size,modifiedAt}`；通过临时文件写入后重命名，拒绝覆盖符号链接 / 文件夹 |
| POST | `/api/files/uploads` | 以 `{path,name,size,sha256}` 开始或查找会话。返回 `{id,offset,chunkBytes,result}`。最后一项通常为 null，已完成时为文件写入结果 |
| PUT | `/api/files/uploads/{id}?offset=` | 发送原始分块，长度必须为 `min(chunkBytes,size-offset)`。成功时返回更新后的会话，进度冲突返回 409 |
| POST | `/api/files/uploads/{id}/complete` | 校验完整长度与摘要后发布，返回 `{path,size,modifiedAt}`。已有同名文件时返回 409。一次成功的提交可重复确认 |
| DELETE | `/api/files/uploads/{id}` | 清理调用方的会话和临时分块，成功返回 JSON null。已发布的文件保持原样 |
| GET | `/api/files/text?path=` | 读取可编辑文本文件（UTF-8，≤2 MB）；返回 `{path,content,size,modifiedAt,version}`；非文本类型 / 非 UTF-8 / 超过 2 MB 返回 400，越界 403 |
| POST | `/api/files/text` | body `{path,content,overwrite?,expectedVersion?}`；新建或保存文本文件（扩展名需为文本类型，UTF-8 ≤2 MB）；新建冲突返回 409，覆盖需带读取时的 version 作为 expectedVersion，缺失或过期返回 409；返回 `{path,size,modifiedAt}` |
| POST | `/api/files/rename` | body `{path,newName}`；在所在目录内重命名文件/文件夹（不支持跨目录移动）；目标已存在 409；文件及目录子树重命名会同步 `file_tags`/`file_links` 的 key 与相对路径；共享根目录本身不可重命名；返回 `{path,size,modifiedAt}` |
| DELETE | `/api/files?path=` | 删除文件或递归删除文件夹（共享根目录本身返回 403）；返回 `{path,removed:true}`；同步清理关联和索引记录，目录变更安排复扫 |

### 分块上传与续传

所有会话操作沿用写权限和 `X-Meridian-Workspace` 请求头。`GET /api/system` 的 `maxUploadBytes` 为原始单请求上限，`resumableUploadBytes` 为分块上传上限。未声明分块能力的服务仍用单请求接口。文件大小按字节计，允许 1 字节到 32 GiB，摘要是 64 位十六进制 SHA-256。分块大小为 4 MiB。

重连时用同一授权、共享根、目录、文件名、大小和摘要再次发起 `POST /api/files/uploads`，从响应的 `offset` 继续。服务重启后须先刷新工作区标识并重新确认文件。禁止用本机发送进度猜测断点。长度错误或摘要不符返回 400，整文件校验失败会清理分块。会话不存在、已过期或归属不符时返回 404。

服务端将临时分块保存在数据目录的 `.meridian-uploads` 中，24 小时无活动后过期。启动、每小时及开启上传时清理过期会话。全服务最多 64 个未完成会话，按声明的大小合计最多 64 GiB。跨卷发布时，目标卷还需有完整文件大小的可用空间。

### 条目结构

`FileEntry`：`{name,path,isDir,size,modifiedAt,kind,extension,tags:[TagRef],video: VideoBrief|null}`；`kind` ∈ `folder,image,video,audio,pdf,text,archive,other`。`path` 为该条目在当前逻辑命名空间下的规范路径（主共享根相对路径 / `@root/<id>/...` / 本机绝对路径 / `@locations` 子项），统一使用正斜杠；标签按该逻辑路径的稳定 key 存储（本机绝对路径使用 `abs:` 前缀，旧相对路径 key 保持不变）。

写操作限制：`mkdir` / `upload` / `text` / `rename` / `delete` 都必须使用请求头令牌（不接受 query token）；只能作用于主共享根或 `@root/<id>` 配置路径内，越界返回 403；`rename` / `delete` 的目标经 canonicalize 校验，禁止删除或重命名共享根目录；所有写操作成功后发布 SSE `files` 与 `library` 事件，并将 `settings.library_last_scan_at` 标记失效。

## 解析队列

### 解析参数

`GET /api/system`、`GET /api/settings` 及 `PATCH /api/settings` 使用下列顶层字段。只有主机能修改，支持部分更新，越界返回 400。

| 字段 | 默认 | 取值 |
| --- | --- | --- |
| `parseConcurrency` | 3 | 整数 1–8 |
| `parseSiteConcurrency` | 2 | 整数 1–4 |
| `parseSocketTimeoutSecs` | 30 | yt-dlp 网络超时 10–90 秒 |
| `parseTimeoutSecs` | 90 | 从首次领取至最后一次尝试的总预算 30–300 秒 |
| `parseRetries` | 2 | 0–3 次，首次调用不计入 |
| `parseRetryDelaysSecs` | [2,5,10] | 三个整数，每项 1–60 秒 |
| `parseHistoryLimit` | 0 | 每条解析任务保留最近 1–200 条已结束的引擎调用，0 表示不限。调小会清理旧记录 |

网络、DNS、连接失败可自动重试。遇到限流，同站点暂停至少 30 秒。若剩余预算不足以再次尝试，直接结束。调低并发不取消活跃任务。调低自动重试次数时，已用完次数的等待任务停止重试。每个新任务在首次领取时确定总预算。手动重试保留历史并分配新队列号。

### 队列接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/parse-items` | 当前未归档解析列表：`{items:[ParseItem], counts:{parsing,queued,retryWait,ready,failed,ended}}`；排序：parsing → queued（带 `position` 1..n）→ retry_wait → 已结束（最近完成在前） |
| POST | `/api/parse-items` | body `{urls:[...]}` 或 `{url:"..."}`（HTTP/HTTPS）；返回入队 / 复用后的 `ParseItem[]`。已存在未归档且 queued/parsing/retry_wait/ready 的链接直接复用；失败 / 取消的链接重置回队尾；一次最多 30 条 |
| GET | `/api/parse-items/{id}/attempts` | 按时间倒序返回调用记录数组，每项包括 id、queueSeq、attempt、engine、version、status、errorKind、error、startedAt、finishedAt。设备令牌需下载权限，已删除记录返回 404 |
| POST | `/api/parse-items/{id}/retry` | 只允许未归档的 error/canceled/retry_wait → 重新排队（队尾） |
| POST | `/api/parse-items/{id}/cancel` | 只允许 queued/parsing/retry_wait → canceled；解析中会发送取消信号 |
| DELETE | `/api/parse-items/{id}` | 非解析中的当前记录可移除；返回 204。videos 档案保留 |
| POST | `/api/parse-items/clear-finished` | 删除当前列表中 ready/error/canceled 的记录；返回 `{removed}` |

`ParseItem`：`{id,url,site,status,error,errorKind,attempt,parseEngine,retryAt,sitePausedUntil,deadlineAt,videoId,queueSeq,position,createdAt,startedAt,finishedAt,updatedAt,info}`。`info` 为 `ParsedInfo | null`。

`ParsedInfo`：`{title,uploader,extractor,sourceId,thumbnailUrl,durationSecs,uploadDate,viewCount,description,isLive,webpageUrl,formats:[FormatOption],suggestedStem,engine}`。`engine` ∈ `yt-dlp` / `lux` / `you-get`（缺省 `yt-dlp`，旧数据反序列化保持兼容）。

`FormatOption`：`{key,label,detail,selector,mergeExt,ext,kind,height,fps,filesize,needsMerge}`。yt-dlp 结果默认三个预设：`best-mp4`、`best`、`best-audio`，加最多 4 个来源候选格式（`format-N`）；Lux / You-Get 结果为规范化后的最多 8 个流格式（`lux-*` / `you-get-*`，`selector` 为对应引擎的流 ID，You-Get 默认流为空字符串）。

**解析回退与诊断** 优先 yt-dlp。未安装或无法识别链接时可尝试 Lux 和 You-Get。错误类型包括 `network_timeout`、`dns_error`、`connection_failed`、`rate_limited`、`missing_dependency`、`authentication_required`、`unsupported_url`、`media_unavailable`、`extractor_error`、`process_timeout`、`interrupted` 和 `internal_error`。当前结果展示最后一个引擎的错误，历史调用可在诊断接口查看。时间字段均为 Unix 毫秒。

## 下载与查重

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/downloads` | 当前未结束任务：`{items:[DownloadTask]}`（活跃优先，其后 queued 按单调 `queue_seq` FIFO；同毫秒提交顺序稳定） |
| POST | `/api/downloads/check` | body `{parseId,formatKey?,downloadDir}` → `DuplicateReport`。只读，不创建目录；`downloadDir` 可为 `""`（共享根）或任意深度相对路径；已归档但仍有 info 的解析也可查（用于过渡态） |
| POST | `/api/downloads/duplicates/refresh` | 为命中的单个磁盘文件补齐资料库关联，返回 `{videoId}`。设备令牌需下载及写入权限 |
| POST | `/api/downloads/duplicates/replace` | 下载后替换选中的单个磁盘文件，返回 `DownloadTask`。设备令牌需下载、写入和删除权限 |
| POST | `/api/downloads/start` | body `{parseId,formatKey?,downloadDir,fragmentThreads?,duplicateToken?}`。`downloadDir` 可为 `""`（共享根）或深层相对路径（无 8 层限制，层级在下载时按需创建）。成功返回 `DownloadTask`（queued，入队分配单调队列序号）。若报告非空且 `duplicateToken` 不等于当前 token → `409 duplicate_detected`，`details` 是新报告。会校验目录、在需要时创建目录、查重、事务创建 job 并归档解析快照 |
| POST | `/api/downloads/{id}/cancel` | 取消未结束的下载并删除断点；返回状态为 canceled 的 `DownloadTask` 或 409（已结束）。终止整个 yt-dlp 子进程树；已取消状态不会被稍后到达的 done/error 归档覆盖 |
| POST | `/api/downloads/{id}/retry` | `{id}` 是历史下载记录 id；仅 error/canceled 可重试。body `{downloadDir?,fragmentThreads?,duplicateToken?}`；目录规则同上（`""` 为根）；新任务排到下载队尾；返回新 `DownloadTask`；可能 409 duplicate_detected；不改动旧历史记录 |
| POST | `/api/downloads/{id}/control/{action}` | action 可用 `pause`、`resume`、`restart`、`remove`。返回任务快照。暂停中的任务先变为 pausing，停止写入后变为 paused。resume 允许 paused、interrupted 和 retry_wait。restart 也接受 restart_required，先删除原断点。remove 可删除排队或已停止的任务及其断点。状态冲突返回 409 |
| GET / PUT | `/api/downloads/policy` | 限本机。读取或整体替换下载恢复策略，返回保存的对象。建议先 GET 再修改并 PUT |
| GET / DELETE | `/api/downloads/storage` | 限本机。查询用量或清理本工作区没有活动记录的缓存。返回 `{activeBytes,orphanBytes,orphanCount,removedBytes}` |

两个重复文件接口使用相同请求体，必须包含 `X-Meridian-Workspace`。新解析传入 `parseId` 及查重时的 `formatKey`，历史重试传入 `historyId`，两个 ID 只能提供一个。其余字段为 `downloadDir`、可选的 `fragmentThreads`、查重报告的 `duplicateToken` 与选中文件的相对 `path`。服务器重新查重，不接受队列项或报告之外的路径。若令牌失效，重新核对返回的 409 报告后再选择文件。替换后从历史记录的 `replacementNote` 读取实际结果。

恢复策略默认值如下。

```json
{
  "resumeEnabled": true, "restoreOnLaunch": true, "keepOnExit": true,
  "maxRetries": 5, "retryDelays": [5,15,30,60,120], "fragmentRetries": 10,
  "socketTimeoutSecs": 30, "refreshExpired": true, "verifyIntegrity": true,
  "restartInvalid": false, "orphanDays": 30
}
```

任务重试 0–20 次，分片重试 0–50 次，超时 10–120 秒。每次延迟 1–3600 秒，第五次以后沿用第五项。保留期限 0–3650 天，0 表示不自动清理。修改设置不会打断已经启动的下载进程。keepOnExit 仅决定正常退出时是否保留正在传输的进度。

下载在共享根目录下的 `.meridian-downloads/{id}` 暂存。暂停、网络失败和重启保留可恢复数据。取消、从头下载和移除会删除断点。校验失败的成品保留并记入历史 error，再次下载时不会被复用。同名成品自动追加数字后缀。Lux 和 You-Get 重新开始传输。

`DuplicateReport`：`{items:[DuplicateItem],token,highestConfidence,checkedFiles,probeAvailable}`。

`DuplicateItem`：`{kind:"file"|"queue",confidence:"high"|"medium"|"low",reasonCode,reason,fileName,path,jobId,title,sizeBytes,durationSecs,expectedDurationSecs,width,height,videoCodec,audioCodec,modifiedAt}`。

`DownloadTask`：`{id,parseId,videoId,url,title,uploader,extractor,sourceId,thumbnailUrl,durationSecs,formatKey,formatLabel,formatSelector,mergeExt,engine,downloadDir,status,error,replacePath,replacementNote,retryCount,retryAt,downloadedBytes,totalBytes,speedBps,etaSecs,fragmentThreads,outputStem,pageUrl,fileName,fileRel,fileSize,createdAt,startedAt,updatedAt,finishedAt,archivedAt}`。`engine` ∈ `yt-dlp` / `lux` / `you-get`（缺省 `yt-dlp`）；当前任务 status ∈ `queued,resuming,downloading,processing,verifying,pausing,paused,retry_wait,interrupted,restart_required`；历史 ∈ `done,error,canceled`。

## 剪贴板

剪贴板历史保存在 SQLite `clipboard_items`，默认 200 条 / 保留 30 天（可配置）；单条文本上限 64 KB，换行标准化为 `\n`，相同来源、相同可见范围内去重。显式共享可提升本机私有条目，私有采集不会重新公开同文内容，置顶不占用普通历史配额。网络共享默认开启，已保存的开关优先。本机手动保存时界面默认选择共享，API 未传 `shared` 的本机请求仍仅本机可见。自动采集默认不共享。远程请求只可见 `shared=true` 的记录，关闭共享时列表为空且 `total=0`，远程写入返回 403。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/clipboard?q=&limit=&offset=` | 返回 `{items,total,limit,offset,settings,localAccess}`。按置顶、创建时间、行号降序分页。`offset` 从 0 开始，默认 0。`limit` 默认为 200，限制在 1–500。`total` 为经过 `q` 子串搜索、权限和保留期筛选后的总数。远程请求仅返回 `shared=true` 条目，未开启共享时返回空列表与 `localAccess:false` |
| POST | `/api/clipboard` | body `{text, shared?}`；创建或去重复用条目并发布 SSE `clipboard` 事件。远程请求需主机开启共享且 `shared` 强制为 `true`；来源设备由鉴权令牌决定（设备令牌为设备名，固定令牌为「固定令牌设备」/「本机」） |
| PATCH | `/api/clipboard/{id}` | body `{pinned?, shared?}`；仅本机请求可用（远程 403），用于置顶或切换共享状态；返回更新后的 `ClipboardItem` |
| DELETE | `/api/clipboard/{id}` | 仅本机请求可用；删除条目，返回 204；不存在 404 |
| DELETE | `/api/clipboard` | 仅本机请求可用；清空全部剪贴板历史；返回 `{removed}` |
| GET | `/api/clipboard/settings` | 返回 `{settings:{sharingEnabled,autoCapture,shareCaptures,maxItems,retentionDays},localAccess}` |
| PATCH | `/api/clipboard/settings` | 仅本机请求可用（远程 403）；部分更新上述设置；`maxItems` 20–2000，`retentionDays` 0–3650（0 表示不自动清理）；收紧策略后立即裁剪历史 |

`ClipboardItem`：`{id,kind,text,contentHash,sourceDeviceId,sourceName,shared,pinned,createdAt,updatedAt}`；`kind` ∈ `text` / `link`（含 `http://` 或 `https://`）。

所有剪贴板接口都需要请求头令牌（`Authorization: Bearer` 或 `X-Meridian-Token`），**不接受**查询参数 token；SSE 事件 `change` 的 `kind` 新增 `clipboard`（仅通知变更，正文通过 `GET /api/clipboard` 获取）。桌面端后台自动采集直接写入本机历史（`sourceName="本机"`），并受 `autoCapture` 设置控制。只有 `sharingEnabled`、`autoCapture` 和 `shareCaptures` 都开启时，新采集的文本才会自动共享。后者默认关闭，前两项任意一项关闭会将其重置为关闭。

## 历史与资料库

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/history/parse?limit=200&offset=0` | `{items:[ParseHistoryItem],total}`，按 archivedAt 倒序、finishedAt 倒序；`limit` 1–500（默认 200），`offset` ≥0（默认 0，用于分页）；`total` 为该类历史总数 |
| DELETE | `/api/history/parse/{id}` | 删除一条历史解析；204 |
| DELETE | `/api/history/parse` | 清空历史解析；`{removed}` |
| GET | `/api/history/downloads?limit=200&offset=0` | `{items:[DownloadTask],total}`，按 archivedAt 倒序、finishedAt 倒序；`limit` 1–500（默认 200），`offset` ≥0（默认 0） |
| DELETE | `/api/history/downloads/{id}` | 删除一条历史下载；204 |
| DELETE | `/api/history/downloads` | 清空历史下载；`{removed}` |
| GET | `/api/library?q=&uploader=&extractor=&category=&limit=24&offset=0` | 媒体档案检索；`q` 匹配标题 / 作者 / 简介；`category` ∈ `video,image,audio,other`（非法 400），按解析元数据分类；`limit` 1–100；返回 `{items,total,limit,offset,uploaders,extractors,categories:[{key,label,count}]}`；每条 `item.category` 为分类键。桌面端授权设备管理通过本机 Tauri 命令（`list_share_devices` / `create_share_device` / `rename_share_device` / `rotate_share_device_token` / `revoke_share_device`）操作，不暴露为 HTTP 管理接口。 |
| GET | `/api/library?background=true` | 立即读取当前可用索引，必要时启动后台扫描。支持相同的搜索、分页和 `overview=true`。响应中的 `scan` 为当前扫描状态 |
| GET | `/api/library/scan` | 仅读取当前扫描状态，不触发扫描。授权的只读设备也可使用 |
| POST | `/api/library/scan?background=true` | 异步扫描，返回 HTTP 202 和扫描状态。已有扫描时加入同一任务。需工作区请求头和写入权限 |
| POST | `/api/library/scan` | 立即递归扫描主共享根与已配置共享路径并刷新 `library_files` 索引；返回 `{roots,files,mediaFiles,truncated,scannedAt}`；分批扫描，深度上限 16，取消或未遍历完整时保留未核对的记录，跳过系统/仓库目录、符号链接、已关联 `file_links` 或文件名含匹配视频 `source_id` 的 `[id]` 文件；发布 SSE `library` 事件 |
| GET | `/api/library/{id}` | 获取单个资料条目 `LibraryItem`。正 ID 为解析档案（含关联本地文件 `localFiles`）；负 ID 为目录扫描出的文件条目（`origin="file"`，`fileRel` 等字段）；`id` 不存在返回 404，非数字返回 400 |
| GET | `/api/videos/{id}/thumb` | 返回档案来源封面图片（JPEG/PNG/WebP/GIF）。服务端按 `webpage_url` 来源域与来源站点（如 `www.pornhub.com`）带 `Referer` 抓取，规避 CDN 防盗链并在 `<data-dir>/thumb-cache/` 缓存；无封面/档案不存在返回 404。接受查询令牌。 |

普通文件通过 Meridian 新增、编辑、改名或删除后，已有完整索引按路径更新。目录操作、重叠共享根、扫描中的并发变更和增量更新失败会触发完整核对。距上次完整扫描 90 秒后再次查询资料库也会触发核对，手动扫描可立即核对外部修改。

`ParseHistoryItem`：`{id,url,videoId,queueSeq,createdAt,startedAt,finishedAt,updatedAt,archivedAt,downloadJobId,downloadStatus,downloadError,info}`。`downloadStatus` 优先来自 `download_history`，否则来自仍在运行的 `download_jobs`（镜像当前阶段）；两者都不存在时为 `null`。

`LibraryItem`：`{id,extractor,sourceId,title,uploader,durationSecs,uploadDate,viewCount,description,webpageUrl,thumbnailUrl,isLive,formatsCount,parsedCount,firstSeenAt,lastParsedAt,localFiles,category,origin,fileRel,fileSize,fileModifiedAt}`。`origin` ∈ `archive` / `file`；目录扫描条目使用负 `id`、`extractor="本地文件"`，`localFiles` 含对应磁盘文件。`localFiles` 由 `file_links` 关联当前视频档案的本地文件，并在每次查询时检查磁盘：`[{fileRel,fileName,exists,size}]`，按 `fileRel` 排序；`size` 在文件不存在/不可读时为 `null`，越出共享根或无法解析的 `fileRel` 一律视为不存在（忽略错误，不泄露根外信息）。

未传 `background=true` 的原有列表和扫描接口仍等待扫描完成。状态字段如下。

| 字段 | 含义 |
| --- | --- |
| `runId` / `running` | 当前服务实例内的轮次和运行状态。扫描期间发生变动时会合并启动下一轮 |
| `revision` / `contentRevision` | 进度版本和最近一次索引变更或扫描完成的版本。只需在结果版本超过列表快照版本时刷新当前列表 |
| `visited` / `discovered` | 已检查的目录项数和已发现的可收录文件数 |
| `indexed` / `mediaFiles` | 本轮已处理文件数及其中的媒体文件数，包含未变化的记录 |
| `totalFiles` | 遍历完成前为 `null`。已知后可计算百分比。以 `running=false` 和 `error=null` 确认成功，检查 `lastResult.truncated` 判断是否部分扫描 |
| `lastResult` / `error` | 上次完成的扫描结果及当前错误，初始均为 `null` |

SSE 事件 `library-scan` 通知客户端拉取最新状态，`library` 通知刷新资料库。客户端从断线或后台恢复时可以直接查询状态。状态响应不包含系统绝对路径。

`GET /api/library` 响应新增 `scannedFiles`（`library_files` 当前索引总数，含被过滤器隐藏的条目）与 `lastScannedAt`（毫秒时间戳或 `null`）；truncated 表示本次扫描不完整。首次查询及扫描超过 90 秒后的查询会刷新，文件写操作后索引失效并在下次列表请求时重扫。`categories[].count` 与 `total` 同时包含解析档案与目录扫描文件；`extractors` 含 `本地文件` 来源（有扫描文件时）。`q` 对扫描文件匹配文件名与逻辑路径。

清空 / 移除历史不会删除磁盘文件、`videos` 档案、`file_links` 或标签。

## 书架

启用 `books` 模块时注册以下接口。沿用 Bearer 鉴权。所有写入携带 `X-Meridian-Workspace`，设备需写权限，DELETE 另需删除权限。原件下载同样使用请求头认证。书籍 ID 为 UUID，分组 ID 为正整数。写入成功后发布 `books` 变更事件（书签由阅读器单独刷新）。

| 方法与路径 | 请求与结果 |
| --- | --- |
| GET /api/books | 可传 q、sort（recent / added / title）、groupId（不传为全部，0 为未分组）、offset、limit（默认 36，最多 100）。返回 books、groups、all、ungrouped、total、resume，不含正文与存储路径 |
| POST /api/books?name=…&groupId=… | 请求体为文件字节，文件名按 URL 编码。返回 `{id, duplicate}`。不分组时省略 groupId |
| POST /api/books/from-file | `{path, groupId?}` 从当前调用方有权读取的文件创建副本 |
| POST /api/books/groups，PATCH /api/books/groups/{id} | `{name}` 创建或改名，返回分组 ID |
| DELETE /api/books/groups/{id} | 组内书籍移回未分组 |
| POST /api/books/move | `{ids, groupId}` 一次移动 1–100 本，目标为 null 时移回未分组。所选项有误则整体回滚 |
| GET /api/books/{id} | 单本元数据与阅读位置 |
| PATCH /api/books/{id} | `{title, author, groupId}` 修改书架信息 |
| DELETE /api/books/{id} | 移除书架副本、目录、进度与书签 |
| GET /api/books/{id}/original | 附件下载，支持单段 Range |
| GET /api/books/{id}/contents | start 是从零开始的分节序号，可选 q 搜标题。最多返回 101 项，前 100 项为一页，下一页从第 101 项的 section 开始 |
| GET /api/books/{id}/chapters/{section} | 返回 `{section,title,text}`，只适用于文本类书籍 |
| PUT /api/books/{id}/position | `{section,sections,fraction}`，序号从零起，fraction 是节内滚动比例 0–1，PDF 按页计 |
| GET /api/books/{id}/marks | 按位置列出书签，每本至多 500 个 |
| POST 或 DELETE /api/books/{id}/marks | 请求体同阅读位置，添加时另传 label |

## 静态托管

`meridian-server` 内嵌 `apps/web/dist`。`GET /` 或任意不带扩展名的前端路由返回 `index.html`（带 CSP）；`/assets/*` 等带哈希的构建产物长期缓存；未知 `/api/*` 返回 JSON 404；缺失的静态资源返回 404。方法仅允许 GET/HEAD。

压缩：根据请求 `Accept-Encoding` 对静态资源（HTML/CSS/JS/SVG 等）与 JSON 响应启用 gzip / brotli；SSE（`text/event-stream`）、206 范围响应、`/api/files/raw` 的媒体流、已编码响应与错误响应不压缩。CORS 暴露头保持原样。
