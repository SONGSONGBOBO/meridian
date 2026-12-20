# Meridian HTTP API

所有 JSON 字段在 HTTP 层使用 **camelCase**。除 `GET /api/health` 与静态前端外，当服务设置 `--token` 时其余 API 需要（桌面端局域网共享服务按已授权设备令牌动态校验，一设备一令牌，见「授权设备」）：

- `Authorization: Bearer <token>`
- `X-Meridian-Token: <token>`
- 仅 `GET /api/files/raw`、`GET /api/files/thumb`、`GET /api/videos/{id}/thumb` 与 `GET /api/events` 额外接受 `?token=<token>`（用于 `<img>/<video>/<iframe>` 与 `EventSource`）；列表、设置和其它所有写请求**不接受**查询令牌，必须使用上方请求头。

**文件系统访问作用域**：文件接口根据连接来源自动区分作用域。来自本机回环地址（`127.0.0.1` / `::1`）的请求为 `local`：既可以继续使用旧的主共享根相对路径（保持标签与文件关联兼容），也可以使用本机绝对路径（Windows `C:/...`、`\\server\share\...`；Unix `/...`）或 `@locations` 访问整台机器的任意路径。来自其他网络地址的请求为 `remote`：拒绝所有本机绝对路径（403），只允许主共享根相对路径、`@locations`（仅列出主共享目录与配置的远程可访问路径）以及 `@root/<id>/<相对路径>`（设置中配置的额外共享路径）；每条路径都会 canonicalize 并校验位于对应根目录内，拒绝 `..` 与符号链接逃逸。嵌入/测试可通过 `ServerOptions.access_mode` 强制 `local` / `remote`。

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

## 系统与设置

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查（无需令牌）：`{status,name,version}` |
| GET | `/api/system` | 版本、OS / 架构、主共享根 / 数据目录、解析并发、默认下载设置、工具状态 `{ytDlp,ffmpeg,ffprobe}`、额外远程可访问路径 `remoteRoots:[{id,name,path}]`、当前请求是否本机 `localAccess`、服务端 `{host,port,lanUrls,tokenRequired}` |
| POST | `/api/tools/detect` | 重新扫描工具路径（显式配置、环境变量、`<data-dir>/tools/bin`、资源目录、PATH、WinGet）并探测版本；返回最新 `ToolsInfo` 并立即更新运行时（后续解析/下载使用新工具）。需要请求头令牌。 |
| POST | `/api/tools/install` | body `{tool}`，`tool` ∈ `yt-dlp` / `ffmpeg`（也接受 `ytdlp` / `ffprobe` / `ffmpeg+ffprobe`，后三者下载 ffmpeg+ffprobe 压缩包）；下载并安装到 `<data-dir>/tools/bin`，立即启用并返回更新后的 `ToolsInfo`。可用 `MERIDIAN_YTDLP_DOWNLOAD_URL` / `MERIDIAN_FFMPEG_DOWNLOAD_URL` 覆盖下载地址。需要请求头令牌。 |
| GET | `/api/overview` | 总览聚合：`share`、`counts`、`completedDownloads`、`completedBytes`、`recentDownloads`、`recentReady`、`weekly`（近 7 天 done/failed/canceled） |
| GET | `/api/settings` | `{maxConcurrentDownloads, defaultDownloadDir, remoteRoots:[{id,name,path}]}` |
| PATCH | `/api/settings` | 部分更新上述字段；同时下载数 1–8；`defaultDownloadDir` 为共享根内相对路径（正斜杠存储），`""` 表示共享根目录本身；不限制目录层级（总长度 ≤4096、单段 ≤255；仍拒绝 `..`、绝对路径、盘符/冒号、控制字符、Windows 保留名与结尾点/空格）。`remoteRoots` 仅本机（`local`）请求可修改（远程请求 403），数组元素 `{id?,name?,path}`，`path` 必须为已存在的绝对目录，每项 canonicalize 后不得与主共享根重复、不得包含或位于 `<data-dir>` 内；修改后立即对新的 LAN / 远程请求生效并持久化到 SQLite `settings` 表 |
| GET | `/api/events` | SSE；事件 `change`，`data: {kind, at}`，kind ∈ `parse, download, history, files, library, settings, refresh`；15 秒 keep-alive |
| GET | `/api/system/dirs?path=` | 专用目录浏览（供目录选择器）：支持与文件浏览相同的逻辑路径（主共享根相对路径、`@locations`、`@root/<id>/...`，本机还可传绝对路径）；只返回子目录；返回 `{path,parent,breadcrumbs,entries:[{name,path,modifiedAt}],total,rootName}`，按名称自然排序；不含文件 |

## 文件

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/files?path=&sort=&tag=&author=` | 列目录；`path` 支持主共享根相对路径（默认 `""`）、`@locations`（位置页）、`@root/<id>/...`（额外共享路径），本机 `local` 请求还支持绝对路径；`sort` ∈ `name-asc, name-desc, mtime-desc, mtime-asc, size-desc, size-asc, type-asc, type-desc`（默认 `name-asc`，非法回退）；`tag` / `author` 同时给出取交集，只筛当前目录顶层文件并隐藏目录；返回 `{path,parent,breadcrumbs,entries,total,filtered,sort,rootName}` |
| GET | `/api/files/search?path=&q=&limit=` | 从 `path`（默认根，支持上述逻辑路径；`@locations` 不可搜索）递归搜索文件名（忽略大小写）；`limit` 1–300 默认 100；深度 8；返回 `{query,path,items,total,truncated}` |
| GET | `/api/files/facets` | `{tags:[{name,color,count}], authors:[{name,count}]}`（全库计数，供筛选下拉） |
| GET | `/api/files/raw?path=&download=1` | 文件流。预览类型默认 `inline`；任何类型 `download=1` 强制附件。支持单区间 `Range`。文本类永远 `text/plain; charset=utf-8`；含 `Content-Disposition`（UTF-8 filename*）、`Accept-Ranges`、`ETag` 无。 |
| GET | `/api/files/thumb?path=` | 本地视频封面 JPEG：`ffmpeg` 依次尝试约 5s、1.5s、首帧（跳过黑屏/播放按钮片头与极短视频）并缩放至 640 宽，按路径+大小+修改时间缓存到 `<data-dir>/thumb-cache/`；非视频/越界路径分别 400/403，加载失败/未找到 ffmpeg 返回错误（图片元素自动降级图标）。接受查询令牌。 |
| POST | `/api/files/tags/add` | body `{path,name}`；返回该文件最新 `{path,tags}` |
| POST | `/api/files/tags/remove` | 同上；移除最后一个引用后清理标签字典 |

`FileEntry`：`{name,path,isDir,size,modifiedAt,kind,extension,tags:[TagRef],video: VideoBrief|null}`；`kind` ∈ `folder,image,video,audio,pdf,text,archive,other`。`path` 为该条目在当前逻辑命名空间下的规范路径（主共享根相对路径 / `@root/<id>/...` / 本机绝对路径 / `@locations` 子项），统一使用正斜杠；标签按该逻辑路径的稳定 key 存储（本机绝对路径使用 `abs:` 前缀，旧相对路径 key 保持不变）。

## 解析队列

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/parse-items` | 当前未归档解析列表：`{items:[ParseItem], counts:{parsing,queued,ready,ended}}`；排序：parsing → queued（FIFO，带 `position` 1..n）→ 已结束（最近完成在前） |
| POST | `/api/parse-items` | body `{urls:[...]}` 或 `{url:"..."}`（HTTP/HTTPS）；返回入队 / 复用后的 `ParseItem[]`。已存在未归档且 queued/parsing/ready 的链接直接复用；失败 / 取消的链接重置回队尾；一次最多 30 条 |
| POST | `/api/parse-items/{id}/retry` | 只允许未归档的 error/canceled → 重新排队（队尾） |
| POST | `/api/parse-items/{id}/cancel` | 只允许 queued/parsing → canceled；解析中会发送取消信号 |
| DELETE | `/api/parse-items/{id}` | 非解析中的当前记录可移除；返回 204。videos 档案保留 |
| POST | `/api/parse-items/clear-finished` | 删除当前列表中 ready/error/canceled 的记录；返回 `{removed}` |

`ParseItem`：`{id,url,status,error,videoId,queueSeq,position,createdAt,startedAt,finishedAt,updatedAt,info}`。`info` 为 `ParsedInfo | null`。

`ParsedInfo`：`{title,uploader,extractor,sourceId,thumbnailUrl,durationSecs,uploadDate,viewCount,description,isLive,webpageUrl,formats:[FormatOption],suggestedStem}`。

`FormatOption`：`{key,label,detail,selector,mergeExt,ext,kind,height,fps,filesize,needsMerge}`。默认三个预设：`best-mp4`、`best`、`best-audio`，加最多 4 个来源候选格式（`format-N`）。

## 下载与查重

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/downloads` | 当前未结束任务：`{items:[DownloadTask]}`（活跃优先，其后 queued 按单调 `queue_seq` FIFO；同毫秒提交顺序稳定） |
| POST | `/api/downloads/check` | body `{parseId,formatKey?,downloadDir}` → `DuplicateReport`。只读，不创建目录；`downloadDir` 可为 `""`（共享根）或任意深度相对路径；已归档但仍有 info 的解析也可查（用于过渡态） |
| POST | `/api/downloads/start` | body `{parseId,formatKey?,downloadDir,fragmentThreads?,duplicateToken?}`。`downloadDir` 可为 `""`（共享根）或深层相对路径（无 8 层限制，层级在下载时按需创建）。成功返回 `DownloadTask`（queued，入队分配单调队列序号）。若报告非空且 `duplicateToken` 不等于当前 token → `409 duplicate_detected`，`details` 是新报告。会校验目录、在需要时创建目录、查重、事务创建 job 并归档解析快照 |
| POST | `/api/downloads/{id}/cancel` | 取消 queued / downloading / processing / verifying；返回状态为 canceled 的 `DownloadTask` 或 409（已结束）。终止整个 yt-dlp 子进程树；已取消状态不会被稍后到达的 done/error 归档覆盖 |
| POST | `/api/downloads/{id}/retry` | `{id}` 是历史下载记录 id；仅 error/canceled 可重试。body `{downloadDir?,fragmentThreads?,duplicateToken?}`；目录规则同上（`""` 为根）；新任务排到下载队尾；返回新 `DownloadTask`；可能 409 duplicate_detected；不改动旧历史记录 |

下载先写到保存目录下的任务私有暂存名 `.meridian-tmp-{jobId}.%(ext)s`，校验判定后移到最终名。最终名按 `作者 - 标题 [来源ID].扩展名` 计算；若同名文件已存在（例如保留的坏成品或确认重复后的旧文件），旧文件保持不变，新文件依次使用 ` (2)`、` (3)` 等后缀。取消或失败会清理本任务暂存文件；完整性失败的成品会以最终名保留供排查并记入历史 `error`。

`DuplicateReport`：`{items:[DuplicateItem],token,highestConfidence,checkedFiles,probeAvailable}`。

`DuplicateItem`：`{kind:"file"|"queue",confidence:"high"|"medium"|"low",reasonCode,reason,fileName,path,jobId,title,sizeBytes,durationSecs,expectedDurationSecs,width,height,videoCodec,audioCodec,modifiedAt}`。

`DownloadTask`：`{id,parseId,videoId,url,title,uploader,extractor,sourceId,thumbnailUrl,durationSecs,formatKey,formatLabel,formatSelector,mergeExt,downloadDir,status,error,downloadedBytes,totalBytes,speedBps,etaSecs,fragmentThreads,outputStem,pageUrl,fileName,fileRel,fileSize,createdAt,startedAt,updatedAt,finishedAt,archivedAt}`。当前任务 status ∈ `queued,downloading,processing,verifying`；历史 ∈ `done,error,canceled`。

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
| GET | `/api/videos/{id}/thumb` | 返回档案来源封面图片（JPEG/PNG/WebP/GIF）。服务端按 `webpage_url` 来源域与来源站点（如 `www.pornhub.com`）带 `Referer` 抓取，规避 CDN 防盗链并在 `<data-dir>/thumb-cache/` 缓存；无封面/档案不存在返回 404。接受查询令牌。 |

`ParseHistoryItem`：`{id,url,videoId,queueSeq,createdAt,startedAt,finishedAt,updatedAt,archivedAt,downloadJobId,downloadStatus,downloadError,info}`。`downloadStatus` 优先来自 `download_history`，否则来自仍在运行的 `download_jobs`（镜像当前阶段）；两者都不存在时为 `null`。

`LibraryItem`：`{id,extractor,sourceId,title,uploader,durationSecs,uploadDate,viewCount,description,webpageUrl,thumbnailUrl,isLive,formatsCount,parsedCount,firstSeenAt,lastParsedAt,localFiles}`。`localFiles` 由 `file_links` 关联当前视频档案的本地文件，并在每次查询时检查磁盘：`[{fileRel,fileName,exists,size}]`，按 `fileRel` 排序；`size` 在文件不存在/不可读时为 `null`，越出共享根或无法解析的 `fileRel` 一律视为不存在（忽略错误，不泄露根外信息）。

清空 / 移除历史不会删除磁盘文件、`videos` 档案、`file_links` 或标签。

## 静态托管

`meridian-server` 内嵌 `apps/web/dist`。`GET /` 或任意不带扩展名的前端路由返回 `index.html`（带 CSP）；`/assets/*` 等带哈希的构建产物长期缓存；未知 `/api/*` 返回 JSON 404；缺失的静态资源返回 404。方法仅允许 GET/HEAD。

压缩：根据请求 `Accept-Encoding` 对静态资源（HTML/CSS/JS/SVG 等）与 JSON 响应启用 gzip / brotli；SSE（`text/event-stream`）、206 范围响应、`/api/files/raw` 的媒体流、已编码响应与错误响应不压缩。CORS 暴露头保持原样。
