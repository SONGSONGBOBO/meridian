# Meridian HTTP API

[桌面邮箱](MAIL.md)仅通过本机 Tauri 命令访问。HTTP API、通用事件流和局域网配对均不提供邮箱账号、内容或收发权限。

所有 JSON 字段在 HTTP 层使用 **camelCase**。除 `GET /api/health` 与静态前端外，当服务设置 `--token` 时其余 API 需要（桌面端局域网共享服务按已授权设备令牌动态校验，一设备一令牌，设备/令牌/最近使用时间保存在 SQLite `share_devices` 表，见「授权设备」）：

- `Authorization: Bearer <token>`
- `X-Meridian-Token: <token>`
- 文件原片、缩略图、事件流以及已编入的音乐媒体和直播台标 GET 请求可以使用查询令牌。列表、设置和写入操作只接受请求头认证。直播媒体使用下文的临时会话路径，不传设备令牌。

### Android TV、Apple 原生客户端与浏览器设备配对

设备访问范围由桌面主窗口决定。桌面命令 `approve_pair_request` 可选传入 `access`，省略时为 `{mode:"shared"}`。已有设备通过 `share_groups` 的 `deviceAccess` 操作更新。主机用 `directoryList`、`saveDirectory` 和 `deleteDirectory` 管理目录组。以上均为本机 Tauri 命令，网络申请方没有权限指定或更改授权。

- `{mode:"host"}` 的直接设备令牌对本机工作台 API 具有本机访问范围，`/api/system` 返回 `localAccess:true` 和完整设备权限。此范围不会传递给跨服务器委托。
- `{mode:"directories",groups:[...组ID]}` 仅允许本机文件接口。根路径和 `@locations` 返回选中目录的并集，使用 `@root/<id>` 路径，`/api/system` 返回 `directoryOnly:true`。主共享根相对路径、绝对路径及未授权根无法访问。能力接口停用全局资料库和跨机访问。组失效时不回退到普通共享。

Android TV、浏览器与 Apple TV、iPhone、iPad、Mac 上的 Meridian Viewer 共用设备授权模型。以下配对申请仅在桌面端共享监听器提供，普通客户端不能通过 HTTP 批准配对。原先的扫码配对保持兼容。服务器间的 `#meridian-join` 邀请与设备配对相互独立，不能用作设备访问令牌。

- `POST /api/pair/request` 提交 `{"name":"客厅电视"}`，返回 `{code, secret, expiresIn}`。code 是六位字符串，保留前导零，仅用于人工核对。secret 是申请者的临时高熵凭据，禁止放进 URL 或日志。有效期 300 秒，同一监听器最多同时保留 16 份申请。每个来源 IP 每 30 秒最多申请 5 次、轮询 90 次。
- 局域网收到申请后只向本机工作台推送 `pair-request` 变更信号。桌面命令 `list_pair_requests` 列出申请 ID、名称、来源地址、六位数字和剩余时间。名称由申请者填写，批准前需核对实际设备显示的数字。
- 桌面端调用 `approve_pair_request`，参数为 `{id, permissions?, groupId?, access?}`，或调用 `reject_pair_request` 拒绝。默认按普通共享授予本机只读访问。指定目录组时必须提供有效的非空组列表，不能同时指定跨机共享组 `groupId`。设备和成员关系一次写入，写入失败保留待审批请求，不发放凭据。若设备未领取凭据，可从授权设备列表吊销。
- `POST /api/pair/poll` 提交 `{"secret":"…"}`。等待返回 202 和 `{"status":"pending"}`，成功仅一次返回 200 和 `{"token":"…"}`。无效、过期或拒绝返回 410，限流返回 429。设备凭据用 Authorization Bearer 请求，图片和播放器也走相同的来源校验。
- `GET /api/capabilities` 返回 `{protocol:1,serverId,rootId,library,groups}`。服务端标识保存在私有数据库，主根标识反映当前共享路径。二者可用于分开本地播放记录。工作区变更保护仍由 workspaceId 负责。开启桌面 LAN 共享时尽力发布 `_meridian._tcp.local.` 服务，TXT 仅含公开 id 和 version。发现结果不是身份证明。
- `GET /api/library?playableOnly=true&category=video&limit=24&offset=0` 按可读、非空且扩展名属于视频的本地文件筛选档案，不验证解码器。每个档案可包含多个 localFiles，带 size 和 modifiedAt。totalIsExact 为 false 时 total 是下限，下一页按 offset + items.length 前进，小于 total 表示有下一页。统计维度仍基于整个资料库。深页会重新检查之前的候选，列表不会因失效文件而产生分页空位。GET 只读快照，旧客户端附带的 `background=true` 不会触发扫描。
- `GET /api/media/info?path=…` 返回 `{path,size,modifiedAt,subtitles}`。modifiedAt 为毫秒。subtitles 是同目录、同文件名主干且通过读权限校验的逻辑路径，支持 srt、vtt、zh.srt、zh.vtt、en.srt、en.vtt、zh-CN.srt、zh-TW.srt，单个不超过 4 MiB。媒体和字幕均通过 `GET /api/files/raw?path=…` 读取。该接口不触发转码。

### Mac 与移动浏览器

桌面 LAN 监听器另外提供两个限时入口。它们使用独立的一次性码或文件授权，不接受普通设备令牌代替该授权。

- `POST /api/pair` 接受 JSON `{"code":"…"}`，成功返回 `{"token":"…"}`，禁止缓存。配对码通过二维码的 URL 片段传递，有效期 5 分钟。重发、使用、设备轮换、吊销或重启共享后失效。无效码返回 410。
- `GET /s/{code}` 只允许读取一份被明确分享的文件，按附件下载，支持单段 Range。10 分钟后或撤销后返回 404。分享由桌面命令签发，重新校验共享范围和文件版本，关闭共享时清空。已开始的传输可能继续。
- `GET /api/system` 提供 `maxUploadBytes`、`resumableUploadBytes` 与 `imageThumbnails`，工具的 `probe` 可为 `missing / checking / ready / timeout / failed`。检测成功时按文件路径、大小和修改时间在进程内缓存版本。上传先校验已知长度，同时保留流式上限。

**文件系统访问作用域**

连接来自本机回环时默认为 `local`，其他地址默认为 `remote`。嵌入服务可通过 `ServerOptions.access_mode` 设置监听器的基础范围，桌面共享监听器使用 `remote`。直接验证设备令牌后，再按主机保存的设备范围决定实际权限。

- 本机以及直接获得主机级授权的终端可用主共享根相对路径、绝对路径或 `@locations` 浏览进程有权读取的文件。
- 普通远程终端可用主共享根相对路径、`@locations` 和 `@root/<id>/<相对路径>` 访问主共享及额外共享路径，禁止使用本机绝对路径。
- 目录组终端的 `@locations` 和空路径都是虚拟入口，仅能通过获准目录的 `@root/<id>` 路径访问实际文件。目录组由主机独立保存，不更改普通共享配置。

文件操作校验规范化后的路径边界，禁止通过 `..` 或符号链接越出授权目录。增删改限于当前范围的受管目录，不能重命名或删除根本身。本机浏览受管目录之外的文件时也只读。普通共享和目录组设备的写入、删除还需相应的设备权限。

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

**写入前置条件** 先从 `GET /api/system` 取得 `workspaceId`。对文件、书籍和下载的非只读操作、`POST /api/library/scan`、`PUT /api/media/sources` 与 `POST /api/media/index`，请加请求头 `X-Meridian-Workspace`，值为打开页面时取得的标识。标识缺失或工作区已变更时返回 409 和 `workspace_changed`。主机重启或切换目录后需重新获取列表并由用户确认操作，不应自动重试旧写入。桌面 LAN 监听器的回环连接也按远程范围处理。

主共享目录下的 `@root` 与 `@locations` 保留给虚拟位置，禁止用它们创建或替换普通条目。原有同名目录通过本机绝对路径读取。


设备访问时 `GET /api/system` 返回 `permissions`，包含 `write`、`delete`、`downloads`、`clipboard`。新设备默认仅可读，主机可以一键为选中设备设置文件增删权限，删除需同时满足前两项，剪贴板还需主机开启共享。固定令牌与桌面本机服务该字段为 null。所有远程连接均隐藏根目录、数据目录和工具的实际路径，工具管理、PATCH 设置、`/api/media/sources` 与 `/api/media/index` 要求本机访问；远程设备即使持有令牌，访问媒体来源与索引控制接口也返回 403，且这些接口不接受查询令牌。可选 `expectedDefaults: [原并发数, 原目录]` 用于防止覆盖已变更的默认值，冲突返回 409。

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
| GET | `/api/files/search?path=&q=&limit=&refresh=&engine=&kind=&global=` | 从 `path`（默认根，支持上述逻辑路径；`@locations` 不可搜索）搜索文件名。原目录搜索忽略大小写，`limit` 1–300 默认 100，深度 8，最多访问 50,000 项。新增 `engine`、`kind` 与 `global`，响应保留 `{query,path,items,total,truncated}` 并增加 `engine`、`notice`；完整规则见「手动文件索引与搜索」 |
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

写操作限制：`mkdir` / `upload` / `text` / `rename` / `delete` 都必须使用请求头令牌（不接受 query token）；只能作用于主共享根或 `@root/<id>` 配置路径内，越界返回 403；`rename` / `delete` 的目标经 canonicalize 校验，禁止删除或重命名共享根目录；所有写操作成功后发布 SSE `files` 与 `library` 事件。文件增删改会同步尝试按路径更新匹配的索引。目录操作、扫描进行中或暂停、目标状态暂时无法确认、增量失败等情况会标记待重新扫描，之后由用户明确执行扫描。单个文件写入不在当前来源或类别范围内，或来源已禁用时只跳过索引，不会自动触发完整遍历。

### 手动文件索引与搜索

手动文件索引始终随 `files` 模块提供，独立于媒体来源、资料库 SQLite 索引和下载目录。普通 `GET`、页面打开和服务启动都不会自动建立、重建或遍历索引。HTTP 路由始终注册，其中索引管理接口仅允许本机访问：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/search/index` | 返回当前工作区的 `FileIndexStatus`。不触发扫描或目录遍历 |
| POST | `/api/search/index` | 请求体直接是 `FileIndexCommand`，返回更新后的 `FileIndexStatus`。仅 `AccessScope::Local`，必须带 `X-Meridian-Workspace` |
| GET | `/api/search/index/cover-cache` | 仅本机用户在设置页手动点击“统计封面缓存”时调用，再次点击可刷新。统计 `<data-dir>/thumb-cache` 第一层中的 `file-*.jpg` 与 `media-*.img` 普通文件并返回 `{bytes, files}`，不递归子目录，忽略链接、重解析点和其他文件，目录不存在时返回 `{bytes: 0, files: 0}`。表示这台服务所有工作区共用的封面缓存，独立于索引快照，`clear` 索引不影响它 |

以上接口沿用请求头令牌鉴权，不接受 query token。来自 LAN 或其他非回环来源的请求访问管理接口返回 403。`GET /api/search/index/cover-cache` 是显式按需统计，每次点击请求一次，不随启动、状态轮询或其他 GET 自动运行。

```json
{
  "action": "build",
  "path": "",
  "kinds": [],
  "persistent": true,
  "watch": false,
  "confirmVolume": false
}
```

`FileIndexCommand` 除 `action` 外的字段缺省值如示例。`action` 默认空字符串且必须显式提供，支持以下动作：

| action | 行为 |
| --- | --- |
| `build` | 后台显式建立指定范围的索引并立即返回状态。`path` 为空表示主共享根，也支持主共享根内目录、已授权共享目录 `@root/<id>/...`、本机绝对目录及盘符/文件系统根。`@locations` 和单独的 `@root` 被拒绝。盘符或文件系统根必须传 `confirmVolume=true`，且禁止 `watch=true`。`watch=true` 同时要求 `persistent=true`。新索引完整成功后替换当前工作区旧索引并停止旧监听，失败或取消保留旧索引 |
| `pause` / `resume` | 设置或清除手动暂停。暂停期间构建在检查点等待，监听到达的事件只缓冲，不应用变化也不写快照。播放暂缓同样只缓冲 |
| `cancel` | 取消当前构建并返回状态，不删除已提交索引或源文件 |
| `clear` | 清除当前工作区内存索引和该工作区持久快照，停止监听并取消进行中的构建。不删除源文件、媒体来源、资料库 `library_files`、视频档案、标签或其他工作区快照 |

`kinds` 为文件收录筛选，缺省或 `[]` 表示全部文件，可多选 `video`、`audio`、`image`、`document`。`build` 会去除空白、转为小写并去重，未知类型返回 400，其他控制动作忽略该字段。`document` 收录 `pdf`、`txt`、`md`、`markdown`、`rtf`、`csv`、`doc`、`docx`、`ppt`、`pptx`、`xls`、`xlsx`、`odt`、`ods`、`odp`、`epub`。筛选只影响文件是否进入索引，不跳过目录遍历，目录条目与目录关系保留。监听模式只纳入或移除命中类型的文件，跨类型重命名会按两侧分别处理，不相关类型的修改不会标脏或触发快照写入，可观察到的目录变化仍标记待核对。索引根必须是普通目录，拒绝符号链接、重解析点、隐藏或系统根、内部传输目录及数据目录。监听还会拒绝包含数据目录的父目录，并始终忽略该子树。

`persistent=false` 的临时索引只保留在内存，不创建或覆盖持久快照。`persistent=true` 在 `<data-dir>/file-index/<工作区标识>/snapshot.bin` 保存独立二进制快照，不写入 SQLite 业务库。同一工作区同时只有一个活动索引根。恢复旧快照时会重新验证主共享根、授权目录和逻辑范围，并把 `dirty` 设为 `true`，因为停机期间的变化未知，需要用户明确重建核对。快照损坏、来源被撤销或目录已变化时返回可读错误并保持未就绪，不自动重扫或重建。临时构建也不会修改已有持久快照。

`FileIndexStatus` 字段（JSON camelCase）：

| 字段 | 含义 |
| --- | --- |
| `ready` / `running` | 是否存在可查询活动索引，以及是否有后台构建 |
| `path` / `kinds` | 活动索引的逻辑根，空字符串表示主共享根，以及规范化的收录类型列表 |
| `persistent` / `diskBytes` | 当前活动索引是否为持久索引，以及当前工作区保留的持久快照字节数。临时索引覆盖活动根时，`diskBytes` 仍可能对应上一个持久索引，不代表临时索引已落盘 |
| `paused` / `playbackPaused` | 手动暂停或播放暂缓是否生效，以及其中播放暂缓的状态 |
| `visited` / `files` / `directories` / `skipped` | 运行中进度、当前可查询目录中的文件数与目录数（不含根）、扫描跳过项数 |
| `memoryBytes` / `builtAt` | 当前内存目录估算字节数和最近建立时间（毫秒） |
| `dirty` | 快照可能陈旧或结果需要重新核对。恢复、目录变化、溢出等异常会保持该提示，普通增量成功落盘后清除 |
| `watching` / `watchSupported` / `error` | 原生监听是否运行、当前构建是否支持监听以及最近错误。监听依赖 `library` 特性 |
| `everythingCompiled` / `everythingAvailable` | 是否在 Windows 上编译可选 Everything 适配，以及本地 DLL/架构/进程前提是否满足。实际查询仍以 IPC 返回为准 |

增量监听使用 `notify` 原生事件，仅在持久目录明确勾选 `watch` 时启动。单文件增删改名经去抖与有界合并后在阻塞线程分批更新。首次实际变化至少等待 30 秒静默后写快照，之后两次写入至少间隔 5 分钟并仍需静默，无变化不写。目录结构变化、事件或待处理队列溢出、链接/重解析点、权限及无法确认的路径状态保留旧索引并标记 `dirty`，不会自动全量重扫。监听在索引替换、清除、关闭或丢弃时终止，不监听整盘，也不需要管理员权限或第三方程序。对于已消失且后缀未命中 `kinds` 的单个路径，事件本身不携带可靠目录类型，无法仅凭路径判定其为目录。可观察的目录元数据或显式目录事件仍会标脏。

`GET /api/files/search` 新增参数：

| 参数 | 取值与行为 |
| --- | --- |
| `engine` | `auto`（默认）、`directory`、`index`、`everything`，其他值 400 |
| `kind` | `""`（全部）、`video`、`audio`、`image`、`folder`、`file`，其他值 400 |
| `global` | 布尔值。仅本机可用。`global=true&engine=directory` 返回 400 |
| `refresh` | 保留原语义，只刷新目录搜索短期缓存，不触发任何磁盘重扫或索引重建 |

`q` 通常为必填文件名查询。仅 `engine=index&kind=video&global=true` 允许空 `q` 浏览索引中的全部视频。`limit` 夹取到 1–300，默认 100。`SearchResponse` 保留 `query`、`path`、`items`、`total`、`truncated`，并增加 `engine`（`directory`、`index`、`everything` 或 `none`）和可选 `notice`。`total` 仍为本次返回项数，`truncated` 表示还有未返回结果。

搜索引擎行为：

- `auto`：非全局搜索先解析 `path`。当前目录被活动索引覆盖时使用 `index`，未覆盖时回退原有有界 `directory` 搜索。盘符或文件系统根未建索引时返回 `engine:"none"` 和可操作提示，不自动递归。全局搜索优先查询整个活动索引，没有索引时仅在主共享根不是盘符根时回退有界目录搜索。
- `directory`：始终使用原有有界目录遍历，深 8 层、最多 50,000 项，并遵守原访问范围。它不会使用活动索引，也不能与 `global=true` 组合。
- `index`：只查询当前工作区活动索引，可对当前索引根的子目录使用，全局搜索查询整个索引。索引不存在或当前路径不在其范围内时返回空列表、`engine:"none"` 和 `notice`，不隐式走盘。
- `everything`：仅 Windows 且编译 `everything` 后端后可用。非全局搜索限制在请求路径内，`global=true` 时限制在主共享根。未编译、未配置、未运行或 IPC/数据库不可用时返回 `engine:"none"` 和提示，不隐式走盘。查询结果仍会重新校验路径边界、数据目录、跳过项和实时文件状态。

活动索引处于 `dirty` 时，`index` 结果仍可返回，并附带“结果可能不是最新”的 `notice`。远程请求（非本机回环）调用 `global=true`、`engine=index` 或 `engine=everything` 均返回 403。远程的 `auto` 会忽略本机索引并按允许的共享目录走原有有界目录搜索，`directory` 也只能访问主共享根和已授权共享目录，不能枚举本机索引、Everything 或数据目录。

**Everything 配置**：`everything` 是 Windows 专用、显式启用的后端开关，不是 UI 开关，也不由 `full` 默认包含。它与六个可选 UI 功能的 64 组选择形成 128 种前后端发布组合。运行前需安装并启动官方非 Lite 版 Everything，设置 `MERIDIAN_EVERYTHING_DLL` 为匹配进程架构的本机绝对 `.dll` 路径。服务只加载该官方 SDK DLL 并通过其 IPC 接口查询，不捆绑 DLL、不自动安装或启动 Everything、不请求管理员权限，也未自行实现 NTFS 元数据或 MFT/USN 读取。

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
| GET | `/api/library?background=true` | 兼容参数；仍只读取当前已提交的快照，不启动扫描、不等待遍历。响应中的 `scan` 为最近扫描状态 |
| GET | `/api/library/scan` | 仅读取当前扫描状态，不触发扫描。授权的只读设备也可使用 |
| POST | `/api/library/scan?background=true` | 旧版手动扫描入口：异步启动并返回 HTTP 202 与当前扫描状态，已有扫描时加入同一任务。已配置媒体来源时使用已保存范围；未配置时扫描现有主共享根与附加共享目录，并拒绝磁盘/文件系统根。需本机或具有写权限的已授权设备、请求头令牌与工作区请求头 |
| POST | `/api/library/scan` | 旧版手动扫描入口：等待遍历完成并返回 `{roots,files,mediaFiles,truncated,scannedAt}`。已配置时仅处理保存的来源与收录类别；未配置时扫描现有共享范围；来源为空或禁用时不遍历。分批扫描，深度上限 16，取消或未遍历完整时保留未核对的记录，跳过系统/仓库目录、符号链接、已关联 `file_links` 或文件名含匹配视频 `source_id` 的 `[id]` 文件；发布 SSE `library-scan` / `library` 事件 |
| GET | `/api/library/{id}` | 获取单个资料条目 `LibraryItem`。正 ID 为解析档案（含关联本地文件 `localFiles`）；负 ID 为目录扫描出的文件条目（`origin="file"`，`fileRel` 等字段）；`id` 不存在返回 404，非数字返回 400 |
| GET | `/api/videos/{id}/thumb` | 返回档案来源封面图片（JPEG/PNG/WebP/GIF）。服务端按 `webpage_url` 来源域与来源站点（如 `www.pornhub.com`）带 `Referer` 抓取，规避 CDN 防盗链并在 `<data-dir>/thumb-cache/` 缓存；无封面/档案不存在返回 404。接受查询令牌。 |

普通文件通过 Meridian 新增、编辑、改名或删除后，匹配当前来源与类别的索引会按路径即时更新。目录操作、扫描中或暂停时的并发修改、目标状态无法确认或增量失败会标记待重新扫描，由用户之后明确执行扫描。不在当前来源或类别范围内的文件不进入索引。资料库与视频列表 GET 只读取当前已提交的 SQLite 快照，不启动遍历，也没有定时全盘重扫。外部文件管理器产生的变化在手动模式下需要手动扫描；监听模式（`mode="watch"`）由原生监听增量应用可确认的单文件变化，目录变化、事件溢出或监听不可用时保留旧索引并标记待重扫。

`ParseHistoryItem`：`{id,url,videoId,queueSeq,createdAt,startedAt,finishedAt,updatedAt,archivedAt,downloadJobId,downloadStatus,downloadError,info}`。`downloadStatus` 优先来自 `download_history`，否则来自仍在运行的 `download_jobs`（镜像当前阶段）；两者都不存在时为 `null`。

`LibraryItem`：`{id,extractor,sourceId,title,uploader,durationSecs,uploadDate,viewCount,description,webpageUrl,thumbnailUrl,isLive,formatsCount,parsedCount,firstSeenAt,lastParsedAt,localFiles,category,origin,fileRel,fileSize,fileModifiedAt}`。`origin` ∈ `archive` / `file`；目录扫描条目使用负 `id`、`extractor="本地文件"`，`localFiles` 含对应磁盘文件。`localFiles` 由 `file_links` 关联当前视频档案的本地文件，并在每次查询时检查磁盘：`[{fileRel,fileName,exists,size}]`，按 `fileRel` 排序；`size` 在文件不存在/不可读时为 `null`，越出共享根或无法解析的 `fileRel` 一律视为不存在（忽略错误，不泄露根外信息）。

资料库 GET 不会等待扫描；`POST /api/library/scan?background=true` 立即返回 202，未传 `background=true` 的旧版 POST 会等待完成。扫描状态字段如下。

| 字段 | 含义 |
| --- | --- |
| `runId` / `running` | 当前服务实例内的轮次和运行状态。扫描期间发生变动时会合并启动下一轮 |
| `revision` / `contentRevision` | 进度版本和最近一次索引变更或扫描完成的版本。只需在结果版本超过列表快照版本时刷新当前列表 |
| `visited` / `discovered` | 已检查的目录项数和已发现的可收录文件数 |
| `indexed` / `mediaFiles` | 本轮已处理文件数及其中的媒体文件数，包含未变化的记录 |
| `totalFiles` | 遍历完成前为 `null`。已知后可计算百分比。以 `running=false` 和 `error=null` 确认成功，检查 `lastResult.truncated` 判断是否部分扫描 |
| `lastResult` / `error` | 上次完成的扫描结果及当前错误，初始均为 `null` |

SSE 事件 `library-scan` 通知客户端拉取最新状态，`library` 通知刷新资料库。客户端从断线或后台恢复时可以直接查询状态。状态响应不包含系统绝对路径。

`GET /api/library` 响应包含 `scannedFiles`（`library_files` 当前索引总数，含被过滤器隐藏的条目）与 `lastScannedAt`（毫秒时间戳或 `null`）；`truncated` 表示最近一次扫描不完整。GET 不会因首次访问、过期或文件写操作自动重扫。`categories[].count` 与 `total` 同时包含解析档案与目录扫描文件；`extractors` 含 `本地文件` 来源（有扫描文件时）。`q` 对扫描文件匹配文件名与逻辑路径。

清空 / 移除历史不会删除磁盘文件、`videos` 档案、`file_links` 或标签。

## 在线影视

打开 `videos` 功能时提供 `/api/vod/`。能力查询返回 `vod`，只访问目录的设备不可使用。除临时媒体 GET 外均沿用工作台请求头鉴权，所有写操作及 POST 查询均校验 `X-Meridian-Workspace`。上游地址不接受客户端临时覆盖。主机指本机身份且无设备 ID，设备的主机文件权限不授予来源管理权。

| 方法及路径 | 输入与行为 |
| --- | --- |
| GET /api/vod/sources | 返回 workspaceId、admin、sources 和 devices。只在本地主机返回非空的 collections 公开片库定义以及来源 health 统计。配对设备仅见启用且被授权的来源摘要 |
| POST /api/vod/sources/check | 主机提交 `{config,text?}` 试读目录。返回 count、candidates、skipped、preview、suggestedHosts，不保存配置或自动放行新域名 |
| POST /api/vod/sources | 主机提交同样内容，保存后返回 id、version、count、skipped。CMS 的 count 为 -1 |
| GET /api/vod/sources/{id} | 主机读取 config、version 和本地导入的原始 text |
| PUT /api/vod/sources/{id} | 主机提交 `{version,config,text?}`。仅改权限、优先级或启用状态时不重新联网 |
| POST /api/vod/sources/{id}/refresh | 主机提交 `{version}` 更新订阅或检查 CMS。失败时保留已保存内容 |
| DELETE /api/vod/sources/{id} | 主机提交 `{version}` 移除。旧版本修改或删除返回 409 |
| POST /api/vod/search | `{sourceId,version,keyword,page,cached?}`。空词浏览，第 1 页起。客户端分来源请求，合并结果。CMS 首页设置 cached 为 true 时使用本机保存的首屏元数据，限定空关键词第 1 页。返回 batch、hits、page、hasMore、skipped、unmatched。pending 为 true 时由 open 按 ID 获取详情 |
| GET /api/vod/poster/{batch}/{index} | 仅当前授权搜索结果，返回经格式检查的 JPEG、PNG 或 WebP，最多 2 MiB。通过请求头取回 Blob |
| POST /api/vod/open | `{items:[{batch,index}],confirmSameEdition}`。按选择顺序组合，最多 8 个来源。返回 id、uid、info、title、total、episodes 及可选 poster 批次 |
| POST /api/vod/probe | `{id,index,line,height?}`。检查指定集和首选线路，可选用同集后续线路。可传 HLS 目标档位高度，0 为自动选择。不签发播放票据 |
| POST /api/vod/play | 同 probe，额外返回 ticket 和 url，仅用于本次播放 |
| GET /api/vod/stream/{ticket}/{file} | 临时能力路径，限定签发监听器、来源版本和有效设备，媒体请求不传主机令牌。支持单范围 Range，不接受查询参数 |
| POST /api/vod/stop | `{ticket}` 主动释放自己的播放会话 |
| POST /api/vod/feedback | `{ticket,success,width,height,firstFrameMs}`。限当前客户端的有效票据，每张票据接受一次。成功反馈还要求主机已响应媒体文件或分片请求 |
| GET /api/vod/shelf | 当前访问身份的 enabled、items。仅返回其所有关联来源仍可访问的条目 |
| POST /api/vod/mark | `{id,action,value?,index?,seconds?,duration?,finished?}`。操作为 favorite、follow、watched、read、progress 或 clearProgress。id 为已打开的分集目录，布尔开关用 value，进度以秒为单位 |
| POST /api/vod/revisit | `{uid,checkOnly?}`。按已保存的来源顺序重新验证作品和版本。checkOnly 只更新新增集记录并返回 item，普通请求重新签发目录句柄并返回 saved 及 sourceIds |
| POST /api/vod/forget | `{uid}` 清除当前身份的一部作品的全部个人记录，重复调用安全 |

来源检查和搜索仅向本地主机提示 suggestedHosts，客户端应先让操作者逐个确认。来源更新若未改变快照，只更新检查时间和失败状态，返回 unchanged 和原版本。CMS 保存的首屏元数据不包含播放直链。多档 HLS 会返回 heights 与当前 height。format 可为 mp4、webm 或 hls，文件扩展名依次为 mp4、webm 或 m3u8。

主机使用 `vod_shelf` 按工作区和访问身份保存收藏、追剧、上次进度和已看记录。watched 与 newEpisodes 中的集号从 1 开始，position.index 从 0 开始。封面缓存按来源版本和媒体地址摘要区分，最多保留 24 项、10 分钟，读取前后校验设备和来源权限。来源质量表 `vod_health` 按来源和阶段保留最多 32 次记录，统计取近 30 天。play 是播放器上报的首帧结果，read 是主机线路探测结果，search 是实时查询结果。

config 含 name、kind、url、enabled、priority、share、devices、lan、hosts。kind 取 inline、subscription、cms 或 xml。share 取 private、selected、all。priority 为 0–99 的整数。片单内 number 从 1 开始，接口中的 index、line 从 0 开始。合并只接受编号明确且关键版本信息一致的片单。返回的 uid 用于区分观看进度，不可替代 batch 或播放票据。

搜索结果、分集目录、播放会话的最长有效期依次为 30 分钟、4 小时和 2 小时。每个监听器分开保管，内存达到数量或容量上限时会提前淘汰。设备令牌轮换、停用或移除来源会使后续请求失效。详情和示例见[在线影视](ONLINE_VIDEO.md)。

## 共享组数据同步

见 [数据同步使用说明](GROUP_SYNC.md)。同步接口均按当前根隔离。管理接口要求本机嵌入服务的身份。普通配对、主机文件权限或服务器委托均无法获取管理权限。变更请求必须带当前 `X-Meridian-Workspace`，切换工作区后旧值返回 409。同步配对密钥、同步配置和个人记录不得写入访问日志。

| 接口 | 使用范围 |
| --- | --- |
| `GET /api/sync/state` | 本机读取现有来源、组及服务器、发布和订阅、权限、审核及最近操作的摘要。不会返回具体配置或密钥 |
| `POST /api/sync/command` | 本机配对、授权、发布、订阅、检查、版本恢复、处理冲突和维护清单 |
| `GET /api/sync/directory` | 组主机上的配对设备读取自己所属的组和获准使用的来源。备用节点须拥有相同版本和本机访问授权 |
| `GET /api/sync/directory/{group}/{id}` | 成员读取指定组当前发布的纯文字清单。不能读取网站配置 |
| `GET /api/sync/profiles`、`POST /api/sync/profiles` | 桌面管理家庭成员及设备绑定 |
| `GET /api/sync/me` | 设备核对身份。桌面自身使用 `/api/sync/profiles/me` |
| `POST /api/sync/me/pull`、`POST /api/sync/me/push` | 分页拉取、提交个人变更。桌面在 `/api/sync/profiles/me` 下使用相同后缀 |
| `POST /api/share-groups/sync/exchange` | 专供已加入组的电脑。独立配对的 Noise 会话，二进制消息，不接受普通客户端令牌代替配对 |

组主机侧用共享组 ID 选择本地同步范围。加入方使用本地服务器关联 ID。两者均由 `state.groups[].id` 返回，不能传工作区路径或目标 URL。管理命令的 `action` 可取以下值。

- `issue`、`accept`、`revoke` 和 `policy` 管理单个节点的配对及发布、下载、协作权限。重新生成配对码会要求重新确认权限。
- `publish` 使用 `kind`、`localId` 和 `mode`。可选方式为 `proxy`、`copy` 和 `collab`。后续的 `update`、`withdraw`、`mode`、`rollback`、`preview` 和 `check` 使用发布 ID 和当前版本。回滚用 `target` 选择历史版本。
- `subscribe`、`pull`、`unsubscribe`、`watch` 管理单个订阅。冲突处理 `resolve` 提供 `local`、`remote`、`detach` 三种选择。`propose` 提交修改，`decide` 根据建议 ID 和 `accept` 布尔值审核。`enable` 控制整个组的自动更新，`sync` 立即检查。
- `listSave`、`listRead`、`listDelete` 操作本机清单。修改和删除必须带当前本地版本。清单只接受非空文本标题。

个人拉取传入 `bindingId` 和 `after`，初次从 0 开始。服务端按版本递增返回 `items`、`cursor`、`more`，每页最多 200 项。推送每批 1–100 项，每项包含 `kind`、`key`、`base`、`value`。删除使用 `value: null` 并保留版本。服务端按条目返回 `applied`、`conflicts`，推送不推进拉取位置。设备必须重新核对工作区、用户和绑定身份后才可恢复本机队列。用户改绑会生成全新的绑定标识，正文、书签摘录、绝对路径和上游凭据不属于个人协议。

## 电视直播

启用 `videos` 后，`GET /api/capabilities` 返回 `liveTv: true`。仅授权目录的设备不可使用主机直播库。所有 POST、PUT、DELETE 要同时发送 `X-Meridian-Workspace`，值取自频道库的 `workspaceId`。时间为 Unix 秒。使用步骤见[电视直播说明](LIVE_TV.md)。

| 请求 | 行为 |
| --- | --- |
| `GET /api/live/catalog` | 返回 `admin`、`workspaceId`、`ffmpeg`、`channels`、`sources`、`devices`、`settings` 和 `recordings`。非主机仅返回获授权的频道、线路和可回放录像。 |
| `GET /api/live/guide?channelId=…` | 返回 `programs`，包含 `title`、`start`、`end`、`description`、`catchup`。 |
| `GET /api/live/logo/{id}` | 受授权限制的台标，允许图片元素的查询令牌。 |
| `POST /api/live/play` | 请求 `{channelId, lineId, mode}`，回看追加 `start` 和 `end`，录像用 `{recordingId}`。返回 `{sessionId,path,mode,format,encoder}`。 |
| `GET /api/live/stream/{sessionId}/{file}` | 仅接受当前监听器签发的临时媒体地址。按媒体类型提供 HLS、MP4、初始化片段或已登记的分片，支持字节范围。客户端只能在已配对主机上解析返回的相对路径。 |
| `POST /api/live/stop` | `{sessionId}`，结束自己的会话，重复关闭安全。 |

播放模式有 `auto`、`proxy`、`remux`、`audio`、`hardware`、`software`、`timeshift`。只有允许直连的来源才提供可分发的 `directUrl`。主机媒体路径使用随机临时票据，不能持久化或附加设备令牌。配对权限和直播源权限在每次读取时复核。默认闲置 3 分钟后回收，时移增加所选缓冲窗口，录像为 1 小时，绝对期限 12 小时。停播、禁用来源或删除对应授权会提前失效。

以下接口仅物理主机可用，包括在桌面工作台上调用的回环 API。远端的主机文件访问权限不包含直播管理。

| 请求 | 行为 |
| --- | --- |
| `POST /api/live/sources` | `name` 和 `kind` 必填。`list` 提交 `text`，`subscription` 提交 `url`，`guide` 提交 XMLTV 文本或订阅网址，`xtream` 提交服务网址、`username` 和 `password`。 |
| `PUT /api/live/sources/{id}` | 更新名称、地址、授权、启用状态或订阅频率。访问字段为 `share: private/all/selected`、`devices: string[]`、`direct`、`lan`。`refreshHours: 0` 关闭自动更新。 |
| `POST /api/live/sources/{id}/refresh`、`DELETE /api/live/sources/{id}` | 更新或删除来源。更新失败保留原数据。 |
| `PUT /api/live/channels/{id}`、`DELETE /api/live/channels/{id}` | 编辑或移除频道。编辑包含 `name,group,number,tvgId,logoUrl,lines`，线路按数组顺序确定优先级。 |
| `GET /api/live/export?format=json` | 显式导出，支持 `json`、`m3u`、`txt`。不导出 Xtream 账号线路。 |
| `POST /api/live/probe` | 传 `channelId` 和 `lineId`，返回实际视频帧检测结果及耗时。 |
| `PUT /api/live/settings` | 保存 `software,encoder,timeshiftMinutes,recordLimitGiB`。 |
| `POST /api/live/recordings` | `{channelId,lineId,title,start,end}`，返回 `id`。 |
| `POST /api/live/recordings/{id}/stop`、`DELETE /api/live/recordings/{id}` | 停止或取消，删除已停止的录像及其文件。 |

### 直播联调

以下测试只使用本机回环监听器、临时资料库与合成片源。从仓库根目录执行。

```sh
cargo test --locked -p meridian-server --features videos --test live_http -- --include-ignored
cargo test --locked -p meridian-server --features library,videos --test share_groups tv_roundtrip -- --ignored --nocapture
node scripts/test-live-tv.mjs --server <带视频的发布版服务端路径> --playwright <playwright包目录> --chromium <浏览器路径>
```

第一项的真实分片、探测、时移和录制测试需要 FFmpeg。第二项还需要 Android SDK、JDK 17 和 Gradle，会验证两台主机的播放会话及限定目录设备。第三项使用发布包内嵌前端，首条线路模拟故障，备用线路每秒更新真实 MPEG-TS 分片。测试会检查真实视频尺寸、时间进度、时移窗口、快退、回到直播、关闭会话和请求头隔离。传入 `--mse` 可单独覆盖没有原生 HLS 的浏览器。已在仓库安装 Playwright 及对应浏览器时可省略最后两个路径参数。

## 媒体来源与索引

以下接口在启用 `library` 或 `videos` 的构建中注册；`videos` 在核心中隐含 `library`，因此纯视频构建也可使用。JSON 字段统一 camelCase。

**权限与前置条件**：所有方法仅允许本机 `AccessScope::Local`，来自 LAN 或其他非回环来源的请求一律返回 403，即使持有有效设备令牌。接口沿用请求头鉴权（`Authorization: Bearer` / `X-Meridian-Token`），不接受查询令牌。GET 不需要工作区头；`PUT /api/media/sources` 与 `POST /api/media/index` 必须携带与 `GET /api/system.workspaceId` 一致的 `X-Meridian-Workspace`，缺失或过期返回 409 `workspace_changed`。

| 方法 | 路径 | 请求 / 响应 |
| --- | --- | --- |
| GET | `/api/media/sources` | 只读取当前工作区的 `MediaSourceStatus` 快照；不遍历目录、不启动扫描、不改索引 |
| PUT | `/api/media/sources` | 请求体直接是 `MediaSourceConfig`（无包裹）。校验并保存后返回 `MediaSourceStatus`；不会自动扫描 |
| POST | `/api/media/index` | 请求体 `{"action":"scan|pause|resume|cancel|clear|compact|playing|stopped","session":"可选"}`；执行一次明确动作并返回同一 `MediaSourceStatus` |

`MediaSourceConfig`：

```json
{
  "paths": ["Movies"],
  "mode": "manual",
  "mediaOnly": true,
  "recursive": true,
  "categories": ["video"]
}
```

成功响应（`GET` / `PUT` / `POST /api/media/index` 共用结构，数值随当前工作区变化）：

```json
{
  "configured": true,
  "config": {
    "paths": ["Movies"],
    "mode": "manual",
    "mediaOnly": true,
    "recursive": true,
    "categories": ["video"]
  },
  "dirty": true,
  "watching": false,
  "watchError": null,
  "paused": false,
  "playbackPaused": false,
  "scan": {
    "runId": 0,
    "revision": 1,
    "contentRevision": 0,
    "running": false,
    "visited": 0,
    "discovered": 0,
    "indexed": 0,
    "mediaFiles": 0,
    "totalFiles": null,
    "lastResult": null,
    "error": null
  },
  "indexedFiles": 0,
  "reclaimableBytes": 0
}
```

| 字段 | 默认与约束 |
| --- | --- |
| `paths` | 最多 32 个已存在目录。`""` 表示主共享根，普通相对路径指向主共享根内，`@root/<id>/...` 指向已配置的其他共享目录；按当前工作区保存，远程共享目录撤权后对应来源不可用。拒绝绝对路径、`..`、盘符/冒号、NUL、虚拟/私有目录、非目录、符号链接或别名越出、整盘/文件系统根、数据目录及其祖先、重复或互相包含的目录 |
| `mode` | `manual`（默认）或 `watch`；未知值返回 400 |
| `mediaOnly` | 默认 `true`，在 `categories` 为空时收录视频、音频和图片；`false` 收录全部逻辑类别 |
| `recursive` | 默认 `true`；`false` 时只处理来源目录第一层文件 |
| `categories` | 可选，默认 `[]`。非空时作为白名单，仅允许并规范化去重 `video`、`audio`、`image`，未知项返回 400；此时以白名单为准。前端界面初始草稿选择“仅视频”，保存时发送 `["video"]` |

保存 `paths: []` 会禁用后续索引，但配置仍视为已保存（`configured=true`、`dirty=false`），已有记录不会因此删除，之后 `POST /api/media/index` 的 `scan` 返回 409，旧版 `POST /api/library/scan` 不遍历。保存有变更的非空配置或尚无扫描结果的非空配置会保留现有索引、清除旧的扫描完成标记并把 `dirty` 置为 `true`；保存本身不创建扫描轮次。配置未变化且已有扫描结果时保持当前完成状态。

`MediaSourceStatus`：

| 字段 | 含义 |
| --- | --- |
| `configured` | 是否已显式保存过来源配置；新工作区为 `false`，附默认 `config` |
| `config` | 规范化后的 `MediaSourceConfig` |
| `dirty` | 当前配置或文件变化待一次完整扫描核对；不等同于监听状态 |
| `watching` / `watchError` | 原生文件监听是否运行及最近错误；未启用、暂停或失败时为 `false`，错误详情在 `watchError` |
| `paused` / `playbackPaused` | `paused` 为手动暂停、清除后的暂停或播放暂缓任一；`playbackPaused` 单独表示存在本机共享视频播放租约 |
| `scan` | 最近扫描进度 `LibraryScanProgress`，包含 `running`、版本、计数、错误和 `lastResult` |
| `indexedFiles` | 当前工作区在 `library_files` 中的索引条目数 |
| `reclaimableBytes` | SQLite 空闲页估算的整库可回收字节数，不是单个工作区独占值 |

`POST /api/media/index` 动作：

| `action` | 行为 |
| --- | --- |
| `scan` | 仅对已配置且 `paths` 非空的来源启动后台扫描并立即返回状态；校验来源、不得处于暂停状态，已有扫描时加入同一任务。不修改配置，不自动压缩 |
| `pause` / `resume` | 设置或清除手动暂停；扫描在检查点等待，文件监听状态随之更新。`resume` 不创建新的扫描轮次 |
| `cancel` | 取消当前扫描；未遍历完整时保留未核对的旧记录，不清理索引 |
| `clear` | 只删除当前工作区 `library_files` 索引，保留配置、共享文件、下载元数据、`videos` 档案、标签、其他工作区/共享根；随后索引暂停、监听关闭，需 `resume` 或重新保存配置后再扫描。扫描中或 `playbackPaused=true` 时返回 409 |
| `compact` | 对整个 SQLite 数据库执行 `VACUUM` 并确保媒体索引存在；要求当前无扫描、无播放租约且可用磁盘不少于数据库大小约两倍。独立手动执行，不自动触发，不删除业务数据 |
| `playing` / `stopped` | 仅限本机共享视频播放状态。`session` 必填，长度 1–128，仅允许 ASCII 字母数字及 `-_.`；每个会话是 35 秒租约，重复 `playing` 续期，最多同时 64 个会话。播放页首发后每 15 秒续租，在暂停、离开、结束时发送 `stopped`；网络失败不打断播放。超时自动恢复。`playing` 使索引在扫描检查点等待，且 `clear` / `compact` 返回 409 |

未知动作返回 400；配置、路径或类别校验失败返回 400/403；本机维护/配置互斥、暂停中启动扫描、清除或压缩与播放/扫描冲突返回 409。`scan`、暂停/恢复、清除和播放状态转换会发布 `library-scan` SSE，索引内容变化发布 `library`，保存来源还会发布 `settings`。客户端可高频读取轻量 `/api/media/sources`，只在 `scan.revision` / `contentRevision` 前进时按需刷新大型列表。

**监听退化**：`mode="watch"` 使用原生文件监听对已保存来源进行防抖增量应用，不替代首次明确扫描。普通目录结构变化会标记 `dirty`；事件溢出会保留已提交索引、标记 `dirty`、设置 `watching=false` 与 `watchError`，并在一次手动扫描清除待重扫状态后恢复监听。监听启动失败、来源暂时离线或根目录丢失时同样保留旧索引、记录可读 `watchError`，后台按约 3–60 秒退避重试。手动 `scan` 始终可作为恢复路径；离线期间未监听的外部变更不会自动入库。

**兼容入口**：启用 `library` 时，`POST /api/library/scan` 继续作为显式手动入口；已配置媒体来源时使用保存的 `paths` / `recursive` / 类别规则，未配置（全新库或 0.2 升级库）时扫描现有主共享根与配置的附加共享目录，但仍拒绝文件系统根。`POST /api/library/scan?background=true` 返回 202；不带参数时等待完成。`GET /api/library`、`GET /api/library/scan` 与 `GET /api/media/videos` 只读索引快照或状态，`GET /api/media/info` 只读文件元数据，均不触发索引遍历。纯 `videos` 构建不注册 `/api/library*`，但仍注册 `/api/media/sources` 与 `/api/media/index`。

**0.2 升级**：启动与 schema 迁移保留现有 `library_files`，并为索引补齐当前根作用域，不会删除数据库或旧记录。迁移优先按已保存的 `desktop_root_dir` 确认原共享根，无法确认归属的旧记录隔离在 `unassigned`，不归属于当前工作区。升级后首次 `GET /api/media/sources` 为未配置，当前工作区已有记录仍可浏览；添加目录并手动 `scan` 会重新收录到当前工作区，保存来源本身不会清理旧索引，只有明确 `scan` 且完整遍历后才按当前工作区保存的范围移除未发现记录。`clear` 与 `compact` 均不会自动运行；数据库仍包含 `videos`、标签、下载与历史，不应靠删除数据库清理索引。

## 视频

`GET /api/media/folder` 属于基础文件能力，仅启用 `files` 的构建也可用，沿用请求头鉴权，不接受查询令牌，并执行与 `GET /api/files` 相同的逻辑路径、共享范围和目录组权限校验。`GET /api/media/videos` 仅在启用 `videos` 的构建中注册；未启用时不提供 `/videos`、`/watch` 及视频索引路由，文件和资料库继续使用通用预览。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/media/videos?q=&limit=24&offset=0` | 只读媒体索引快照，复用可播放视频筛选语义：仅返回可读、非空且扩展名属于视频的本地文件，不验证解码器。响应结构与 `GET /api/library?playableOnly=true&category=video&limit=24&offset=0` 相同；`q` 搜索，`limit` 默认 24 并夹取到 1–100，`offset` 默认 0。`totalIsExact=false` 时 `total` 是下限，下一页按 `offset + items.length` 前进，新的 offset 小于 `total` 表示仍有下一页；`totalIsExact=true` 时 `total` 为准确值。 |
| GET | `/api/media/folder?path=目录&kind=video&around=完整逻辑路径&offset=0&limit=60` | 返回 `FileListing`。`path` 为目录逻辑路径；`kind` 可选 `video`（默认，与旧行为一致）或 `audio`，其他值返回 400。`around` 为完整逻辑路径，`limit` 默认 60 并夹取到 1–200，`offset` 默认 0；仅列举当前目录顶层非空且类型匹配的文件，不递归，按自然排序，`matched` 为匹配文件数，`total` 为目录全部条目数。`around` 命中当前类型列表时优先返回其所在页，`previewIndex` 是 `around` 在整目录该类型列表中的零基序号；锚点不存在时忽略并采用分页参数。只读当前目录快照，不触发资料库或索引扫描。 |

这些接口不触发转码，也不存储跨端进度；播放器通过 `GET /api/files/raw` 读取原片，收藏、历史和续播记录保存在当前客户端。既有的 `GET /api/media/info`、`GET /api/files/raw` 与 Android TV API 保持原行为。

## 书架

### 在线书源

沿用工作区请求头及鉴权。主机本地管理规则。已配对设备仅能看到已启用的书源，不能获取或编辑原始规则。阅读权限可检索和试读，收藏、追更、下载到主机需写入权限，清除缓存还需删除权限。

| 方法与路径 | 请求与结果 |
| --- | --- |
| GET /api/books/sources | 书源摘要、启用状态、版本、兼容性、收藏数、priority 和 capabilities。远程设备看不到 private 书源 |
| POST /api/books/sources/import | 请求体是原始文件字节。默认仅检查，`?commit=true` 才保存，返回 entries、saved、unchanged、skipped |
| POST /api/books/sources/remote | `{path}` 获取 HTTPS 规则文件并解包，仅返回 JSON，不保存 |
| POST /api/books/sources/suggest | `{path}` 从公开目录页和首章生成候选规则，不保存 |
| GET /api/books/sources/{id} | 原始 JSON，`?previous=true` 查看上一版 |
| PATCH /api/books/sources/{id} | `{enabled,revision}` 使用当前版本启停，规则检查失败时不能启用 |
| DELETE /api/books/sources/{id} | 删除未关联收藏的规则 |
| PATCH /api/books/sources/{id}/priority | 本机管理。传入 `{priority,revision}`，优先级为 -100 到 100，数值越大越优先 |
| GET /api/books/sources/{id}/menu | 启用的书源返回 channels、revision、health 和 catalog。external 栏目只供用户在原站打开 |
| POST /api/books/sources/{id}/explore | `{channel,page,revision,refresh?}`，channel 取自 menu，页码从 1 开始。同一请求组的多个栏目复用响应，返回 sections、fetchedAt、cached、warning、catalogUpdated |
| POST /api/books/catalog/search | 查询当前工作区的公开书目。传 `{q,sourceId?,group?,mode?,offset?,limit?}`，返回 `{items,hasMore}`。无需写入权限，不向原站发请求 |
| GET /api/books/catalog/status | 仅主机本地管理端。返回 `{sources:[{sourceId,revision,books,channels,updatedAt}]}`，仅列出当前版本下有公开记录的来源 |
| DELETE /api/books/catalog | 仅主机本地管理端。`?sourceId=…` 指定一个来源，省略则清理当前工作区全部公开书目，返回 `{removed}`。不移除书架、收藏、设备副本或正文缓存 |
| GET /api/books/sources/{id}/cover?key=… | 只接受公开列表或预览返回的同源版本封面引用，要求登录主机或已配对设备的正常鉴权。失效后前端显示本地书封 |
| POST /api/books/sources/{id}/search | `{q,page}` 检索书名或识别同源详情链接，页码从 1 开始。番茄、红袖招可识别作品和章节网址，关键词站内搜索由用户在原站发起 |
| POST /api/books/sources/{id}/preview | 传入一条搜索结果，返回预览令牌、元数据、章节数量、目录摘要、可选文件与已有收藏 ID。原站模式返回空令牌、siteLinks 和可选 siteMore。两站也可直接传入带 url 的作品或章节，返回规范作品网址、可选 book.startUrl 及 siteCatalog |
| POST /api/books/sources/{id}/catalog | `{ticket,page}` 读取选定作品的公开目录段，返回 `{page,chapters:[{url,title,locked}]}`。页码从 1 开始，私密书源只对主机开放 |
| POST /api/books/sources/{id}/article | `{ticket,revision,number,address,confirmed:true}` 核对所选公开章节，`number` 是原站目录的 1 基章号，`address` 必须与该位置的规范链接完全一致。返回 `{title,paragraphs,characters,requiresLayout,text?}`，`paragraphs` 包含正文段落和卷内标题，`characters` 为非空白 Unicode 标量数。响应设置 `Cache-Control: private, no-store` |
| POST /api/books/sources/{id}/versions | `{ticket,chapter?}` 只在当前工作区按票据中的书名、作者匹配版本。最多返回 12 项，带书目、目录抽查计数、是否已确认和可选的唯一同名章序号 |
| PUT /api/books/{id}/association | `{source,ticket,remove?}` 将当前作品与指定藏书关联或解除关联。需要写权限，拒绝私密来源、过期票据和作者冲突 |
| GET /api/books/{id}/device | `?start=0&sections=总节数&revision=书源版本` 按零基序号返回连续的 `{section,title,text}` 数组，本地书版本为 0。必须使用实际返回数量前移。目录、版本变化返回 409，未许可设备留存或含受限章节时拒绝 |
| POST /api/books/device/import/{format} | 仅本机窗口上传待解析文件字节，返回逐行 JSON。首行包含 title、author、sections，后续各行为章节数组。响应结束清理临时文件，不创建共享书目。TXT、Markdown 在浏览器中也可完全离线解析 |
| PUT /api/books/{id}/sync-position | `{position:{section,sections,fraction},expectedReadAt}` 按上次主机时间戳合并进度，未读时传 null。目录或阅读时间有变动返回 409，成功返回新时间戳。需要写权限 |
| GET /api/books/{id}/export/{format} | `txt` 或 `epub`。在线书须已永久保存全书且允许对应格式，导出期间不访问书站。验证完完整文件后以附件形式发送。PDF 继续使用原文件接口 |
| POST /api/books/excerpt/{token} | 试读首章，不创建收藏 |
| POST /api/books/collect | `{token,groupId?,file?}` 收藏文本或导入选中的文件，file 为零基下标。令牌最长有效 10 分钟，过期请重做预览 |
| POST /api/books/{id}/refresh | 重新检索目录，返回追加章数。原有章节链接不一致时返回 409 |
| POST /api/books/{id}/follow | JSON 布尔值，切换自动追更 |
| POST /api/books/{id}/auto-download | JSON 布尔值。为已经追更的书启停新章自动下载，取消追更同时取消自动下载 |
| POST /api/books/{id}/range | `{first,last}`，零基序号，包含两端。跳过已下载及原站受限章，支持恢复未完成区间 |
| GET /api/books/{id}/editions | 当前工作区内可能匹配的其他已收藏在线版本 |
| GET /api/books/{id}/editions/{other} | 对照目录与进度，只有唯一同名章会有 suggested。其他情况需明确选择目标章 |
| POST /api/books/{id}/editions | 提交上一步返回的对照数据并指定 section。两端进度已改变时返回 409。只更新目标版本的位置，不移动原书书签或缓存 |
| POST /api/books/{id}/cache 或 /pause | 开始、继续或暂停主机下载，进度见书目的 online 字段 |
| DELETE /api/books/{id}/cache | 清除所有本书缓存，先暂停下载 |

书架列表可选 `scope=web|following|updates|downloads`。在线书籍复用章节、书签和进度接口。在线书的 original 只在允许 TXT 导出且永久保存全书后返回 UTF-8 文本，未完成返回 409。主机更改书源发送 `book-sources` 事件，下载、追更及进度变化发送 `books` 事件。

书源能力新增 `searchMode`、`contentMode`、`embeddedReader`、`deviceCopy`、`exportTxt` 和 `exportEpub`。在线藏书的 `sourceRevision` 用于校验设备副本，`downloadStatus` 表示 running、paused、retry、failed 或无任务，`retryAt` 使用毫秒时间戳。目录的 `availability` 取 local、saved、cached、online、locked 或 unavailable，`canSave` 表示章节可由主机保存。客户端仍须检查当前设备写权限。

原站目录的 `siteCatalog` 包含 `ticket`、`pageSize`、`pages`、`total` 和 `startPage`。总章数使用 `siteCatalog.total`，`siteLinks` 是第一段。票据只在当前工作区、书源及版本有效，持续 30 分钟，过期或淘汰后返回 409。停用、更新、删除会使票据失效。客户端不能指定下一页网址。目录票据不能当作常规试读或收藏令牌。原站登录、选书和单章 PDF 打印属于本机操作，HTTP 接口不接收网页登录凭据。

`capabilities.publicArticle` 只适用于支持原站目录且规则允许本机保存和 EPUB 导出的番茄小说、红袖招。它与常规文本源的 `reader`、`deviceCopy`、`download` 独立。私密来源仅主机本地可见。单章请求会重新检查使用权限、规则版本、目录序号、锁定标记与实际页面。匿名 GET 只访问经验证的公开章节，不带账号或来源自定义请求头，不接受重定向。禁用、未确认、正文损坏、访问受限或身份不符均按失败返回。客户端在长任务中定期更新票据，收到过期响应时最多再更新一次。续传和更新票据时复核所选范围中的章节序号、链接、标题与锁定标志。

可验证的普通文字返回 `text`，另存 TXT 还需 `capabilities.articleTxt`。遇到依赖专用字形的章节，`requiresLayout=true` 且省略 `text`，这一步只确认公开页元数据。桌面本机才能以短时凭据检查独立访客阅读区的可见版面。书架中的图文副本及 EPUB 直接在设备上生成，HTTP 不提供版面、字体、凭据及跨设备私密内容。

### 公开书目

`menu.catalog` 返回 `{indexable,reason,groups:[{key,channel,channels}]}`。更新时以 `channel` 调用一次 `explore`，取 `page=1`、当前 `revision` 和 `refresh=true`，`channels` 是共享此请求的栏目编号。只允许管理页按返回的非空组依次操作。`indexable=true` 且 `groups=[]` 时只能复用正常浏览的合格响应。遇到权限、验证、限流或版本错误应中止本轮。即使 HTTP 成功，也需检查 `warning` 和 `catalogUpdated`。命中缓存或返回旧数据时 `catalogUpdated=false`。

书目检索的 `q` 为 1 至 128 字符，`mode` 可取 `all`（默认）、`title`（标准化后精确书名）或 `author`（作者包含）。`group` 是书源分组。`offset` 从 0 起，`limit` 为 1 至 60，默认 30。每个结果为 `{sourceId,revision,hit,channelId,channelTitle,seenAt}`。`hit` 可提交给同一书源的 `preview`，不携带封面凭据、正文或阅读票据。客户端须按原始结果数推进偏移量，再做跨源展示合并。三个书目接口均使用 `Cache-Control: private, no-store`。

### 书架与本地导入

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

## 视觉辅助（`vision`，可选）

视觉接口只在显式启用 `vision` 相关特性时注册，默认 `full` 不包含此功能。有两种形态：

- **集成版**（`--features files,vision` 或 `full,vision`）：视觉接口与普通 Meridian 宿主 API 共存，沿用既有数据目录、共享根与业务配置。
- **独立版**（只选 `vision`，Cargo 特性为 `vision-standalone`）：不创建普通 Meridian 的 `AppService`、共享根、主业务 SQLite、下载、剪贴板、配对或设置 API。服务实际只绑定 `127.0.0.1`；CLI `--host` 仅接受回环地址（推荐 `127.0.0.1`，也接受 `localhost`/`::1`），拒绝 `0.0.0.0` 等非本机地址。CLI 支持 `--port`、`--data-dir`、`--token`（环境变量 `MERIDIAN_TOKEN`），即使设置令牌也不会开放局域网。路由仅为 `/api/vision/*`、`/api/health`、`/api/system` 与嵌入的独立 Web 页面；其他 API 返回 404/405，不返回 SPA。`/api/system` 至少返回 `workspaceId`、`visionEnabled:true`、`localAccess:true`、`visionStandalone:true`、`platform` 与版本等必要公共字段，不泄露密钥。桌面端在内部生成随机令牌，并复用同一独立服务。

所有视觉接口只允许本机 `AccessScope::Local`；来自 LAN 或其他非回环来源的请求返回 403，不暴露功能状态。鉴权复用现有请求头令牌，不接受查询令牌。所有非 `GET`/`HEAD`/`OPTIONS` 视觉请求还必须携带与 `GET /api/system.workspaceId` 一致的 `X-Meridian-Workspace`，包括 `POST /api/vision/runtime` 与 `POST /api/vision/jev`，缺失或过期返回 409 `workspace_changed`。项目 ID、样本 ID 与作业 ID 均由服务端生成，为 32 位小写十六进制；服务端不接受外部文件路径。

集成版项目数据保存在 `<data-dir>/vision-v1/<root_identity>/<projectId>/`。独立版忽略 `MERIDIAN_ROOT` 与 `MERIDIAN_DATA_DIR`，默认数据目录在 Windows 为 `%APPDATA%\com.meridian.vision`（macOS 使用 Application Support，Linux 使用 XDG 数据目录），可用 `MERIDIAN_VISION_DATA_DIR` 或 `--data-dir` 覆盖；启动时创建 `<data-dir>/vision-v1` 作为隔离标记，项目只保存在 `vision-v1` 下的固定独立命名空间。两种形态的图像均不进入共享目录。

项目与样本写接口使用 `revision` 做乐观并发控制，过期返回 409 `revision_conflict`；训练启动也校验项目 `revision`；错误沿用统一 `{code,message,details}` 信封。`Box` 为 `{classId,x,y,w,h}`，其中 `x`、`y` 是归一化中心坐标，`w`、`h` 是归一化宽高，范围 0..1，框必须位于图像内。图片上传仅接受 JPEG 或 PNG，单张不超过 8 MiB、边长不超过 8192 像素、总像素不超过 33,554,432；项目最多 2000 张图，每张最多 200 个框。`classId` 是 `classes` 的零基下标；已有类别只能追加，不能删除、修改或重排，同名类别拒绝。

**项目、样本与数据集**

| 方法 | 路径 | 请求 / 结果 |
| --- | --- | --- |
| GET | `/api/vision/projects` | `{projects:Summary[],pythonConfigured,jevConfigured,backends}`，`Summary={id,name,revision,count,reviewed}` |
| POST | `/api/vision/projects` | `{name,classes}`；省略或空 `classes` 使用默认类别。返回完整 `Project` |
| GET | `/api/vision/projects/{id}` | 返回 `Project={id,name,revision,classes,images:Sample[]}` |
| PUT | `/api/vision/projects/{id}` | `{revision,name,classes}`；只允许追加类别。返回更新后的 `Project` |
| DELETE | `/api/vision/projects/{id}?revision=N` | 204；训练任务进行中返回 409 `training_active` |
| POST | `/api/vision/projects/{id}/images?revision=N&name=...&group=...` | 请求体是 JPEG 或 PNG 原始字节；`group` 省略或为空时使用服务端分配的样本 ID。返回 `{revision,image:Sample}`。重复内容返回 409 `duplicate_image` |
| GET | `/api/vision/projects/{id}/images/{imageId}` | 返回原图字节，`Cache-Control: private, no-store` |
| PUT | `/api/vision/projects/{id}/images/{imageId}` | `{revision,boxes,reviewed}`；`reviewed=true` 表示人工确认，空框表示确认负样本。返回 `{revision,image:Sample}` |
| DELETE | `/api/vision/projects/{id}/images/{imageId}?revision=N` | 返回 `{revision}` |
| GET | `/api/vision/projects/{id}/dataset` | 下载 YOLO zip：`data.yaml`、`images/train/`（有验证组时另有 `images/val/`）与对应 `labels/`。只包含 `reviewed=true` 的样本；没有已审样本返回 409 `dataset_empty` |

`Sample={id,name,group,width,height,reviewed,boxes}`。`group` 表示同一段录像或同一场景片段，是防泄漏的最小单位。数据导出与训练共用同一分组规则：把所有 `reviewed=true` 样本的组名去重并按字典序排序，组数 `n<2` 时没有验证组；`n>=2` 时取排序后的最后 `ceil(n/5)` 个组作为验证集，其余为训练集。同一组不会同时进入训练和验证。只有一个组时只导出 `train`，不伪造 `val`；未审核样本和待审框从不参与导出或训练。

**训练与受控推理**

| 方法 | 路径 | 请求 / 结果 |
| --- | --- | --- |
| POST | `/api/vision/projects/{id}/train` | `{revision,epochs,imgsz,batch,device,base,backend?}`，返回 `Job`。`backend` 可选 `python`（默认）或 `burn`（仅允许 `auto` 设备）。`epochs` 为 1..500；`imgsz` 为 128..1280 且是 32 的倍数；`batch` 为 1..32；`device` 为 `auto`/`cpu`/`0`；`base` 为 `scratch`/`pretrained`/`previous` |
| GET | `/api/vision/projects/{id}/train` | `{jobs:Job[]}`，最新在前，包括已结束任务 |
| POST | `/api/vision/projects/{id}/train/{jobId}/cancel` | 请求体 `{}`，返回更新后的 `Job` |
| GET | `/api/vision/projects/{id}/train/{jobId}/model` | 默认下载原生 `.pt` 或 `.bpk`。`?format=onnx` 下载已校验的 ONNX 文件，`?format=runtime` 导出带新项目 ID 的独立部署 ZIP。仅成功作业可下载。 |
| POST | `/api/vision/projects/{id}/infer` | 单次推理请求，返回 `Observation` |
| POST | `/api/vision/projects/{id}/infer/frame?options=...` | 图片帧以 `image/jpeg` 原始字节上传，返回相同的 `Observation` |
| POST | `/api/vision/projects/{id}/warmup` | `{modelId?,ocr}`，至少启用一种能力。使用纯色帧预热 Rust ONNX 或 Burn，不返回检测结果，响应 `{backend,provider,ocrProvider?,latencyMs}`。 |
| POST | `/api/vision/runtime` | 请求体 `{}`，主动探测 Python 运行时，返回 `Runtime`；缺依赖时返回 `ready=false` 和可读 `message` |

`Job={id,projectId,revision,status,epoch,epochs,trainCount,valCount,createdAt,message,metrics,backend,hasModel,hasOnnx}`。`hasModel` 表示训练原生权重，`hasOnnx` 表示有 ONNX 与清单，部署项目允许只有后者。旧记录归为 `python`。列表不加载模型，首次推理和下载校验清单、类别、文件摘要。`status` 为 `queued|running|succeeded|failed|cancelled`，`createdAt` 为毫秒。至少需要两个不同的已审组，训练集至少一个目标。创建任务会冻结已审核的数据。`scratch` 以 YOLO11n 从零开始，`pretrained` 使用本机的 `MERIDIAN_VISION_WEIGHTS`（Python）或 `MERIDIAN_VISION_BURN_WEIGHTS`（Burn），`previous` 只使用同一项目、同一训练后端最近可用的成功权重。

当 `GET /api/vision/projects` 返回 `binaryFrames: true` 时，连续采集优先使用 `/infer/frame`。请求体为单张 JPEG，最大 8 MiB。`options` 是经过 URL 编码的 JSON 对象，解码后不超过 2048 字节，只允许 `backend?`、`modelId?`、`ocr`、`confidence` 和 `roi?`，不包含图片内容、样本 ID 或文件名。该接口沿用普通推理的认证、本机访问和项目版本检查。未声明此能力的服务沿用 `/infer`。发送后不自动重试。前端双频模式先发 `{modelId,ocr:false,confidence,backend?}`，仅在检测通过并到达文字采样时间时，才用相同 JPEG 发 `{ocr:true,confidence,backend?,roi?}`。单独读字不传 `modelId`，Burn 对应的文字请求显式使用 ONNX。两路各最多一个在途请求。原生单路响应的 `provider` 表示该路设备，组合响应可用 `ocrProvider` 单独指示文字设备。帧号、时间和配对关系由采集客户端维护。同一视觉服务同时接收最多两个推理或预热请求，超限返回 HTTP 429 和 `inference_busy`。

JSON 接口 `/infer` 的推理请求体为 `{backend?,modelId?,imageId?,frame?,ocr,confidence,roi?}`。`imageId` 与 `frame` 必须且只能提供一个；`imageId` 必须是当前项目的样本 ID，`frame` 是不带 data URL 前缀的纯 JPEG Base64，解码后不超过 8 MiB，不接受任意文件路径。`modelId` 必须是本项目成功作业 ID；未提供模型时 `ocr` 必须为 `true`。`confidence` 为 0..1；`roi` 可省略，用于限定 OCR 选区，坐标与框相同为中心坐标归一化值。`backend` 可选 `auto`（默认）、`onnx`、`python`、`burn`。自动模式按 BPK 或 ONNX 优先选择。可用的 Python 环境能接管未导出的 PT 及运行库不可用的情况。显式选择不会回退。`Observation={detections:Detection[],texts:OcrText[],latencyMs,blocked,reason?,backend,provider?,ocrProvider?,fallbackReason?}`；`Detection` 为 `Box` 加 `confidence`，`OcrText={text,confidence,x,y,w,h}`，均为全图归一化坐标。检测到类别 `verification_required`、OCR 命中验证/验证码/安全挑战词或 worker 主动标记时，服务端强制返回 `blocked=true`、空的 `detections` 与 `texts` 以及 `reason`；前端必须暂停并要求人工接管，手动重新开始，不自动恢复。

`Runtime={ready,python,ultralytics,torch,cuda,device,ocr,pretrained,message,backends}`。Python 进程仅由 `MERIDIAN_VISION_PYTHON` 指定的绝对解释器启动，使用 `-I -u -X utf8`；不会自动安装依赖或下载模型。`pretrained` 仅反映是否配置了有效本地权重。Python worker 使用独立临时目录和清理后的环境变量，不继承 Meridian 或 OpenCode 密钥、令牌。

`backends={python,onnx,ocr,burn,burnPretrained,profile}`。前五项是本机文件配置状态，`ocr` 指原生 OCR 组件。`profile` 为发布时的视觉组件组合。`Runtime.ready`、顶层 `ocr` 和 `pretrained` 仍描述 Python 环境。配置检查不保证 GPU 可用，请以预热或推理结果为准。

**Jev / OpenCode 辅助建议**

`POST /api/vision/jev` 请求体严格为 `{facts:string[],candidates:{id,label}[],consent:true}`。`facts` 为 1..48 条 `key=value` 形式的受限 ASCII 非敏感事实，禁止自由文本、OCR 原文、截图内容或日志；`candidates` 为 1..16 条受限 ASCII ID 与可读标签，服务端自动加入 `abstain`（不采取动作）。每次调用必须由用户明确设置 `consent:true`，且只能选择传入的建议或 `abstain`；结果不会自动执行。返回 `{choice,confidence}`，置信度为 0..1。服务端固定使用 OpenCode System One 的 `jev-1.16` 与固定端点，禁止透传自定义端点，不重定向、不自动重试，并有限频。未配置 `MERIDIAN_OPENCODE_API_KEY` 或 `OPENCODE_API_KEY` 时返回服务不可用错误，不产生外部调用；截图、原图和 OCR 原文绝不发送给该接口。

## 静态托管

`meridian-server` 内嵌 `apps/web/dist`。`GET /` 或任意不带扩展名的前端路由返回 `index.html`（带 CSP）；`/assets/*` 等带哈希的构建产物长期缓存；未知 `/api/*` 返回 JSON 404；缺失的静态资源返回 404。方法仅允许 GET/HEAD。

压缩：根据请求 `Accept-Encoding` 对静态资源（HTML/CSS/JS/SVG 等）与 JSON 响应启用 gzip / brotli；SSE（`text/event-stream`）、206 范围响应、`/api/files/raw` 的媒体流、已编码响应与错误响应不压缩。CORS 暴露头保持原样。
