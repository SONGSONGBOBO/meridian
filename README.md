# Meridian · 本地工作台

> 把散落的文件与媒体，收进一个安静、优雅的工作台。

Meridian 是一个面向 **Web、Windows / macOS 桌面端与 Android TV** 的工具集成平台。首个集成的工具来自历史会话 `session-75ca9c17-d1db-442b-bcf6-c2ea4951fd26`：**局域网文件浏览器 + yt-dlp 视频下载工作台**。我们把原会话里逐步长出来的能力重新梳理、补齐并平台化：文件只读浏览、同页预览、自然排序、标签与作者筛选、路径记忆、解析队列、下载队列、重复下载确认、SQLite 元数据档案、历史队列 Tab、以及下载后的完整性校验。

核心逻辑用 **Rust** 编写一次，Web 端由 **Axum** 提供 HTTP / SSE 服务，桌面端由 **Tauri 2** 封装并内嵌同一套核心服务（本机回环使用独立令牌，默认开启局域网设备授权访问）。前端采用 **React 19 + TypeScript + Vite 8 + Tailwind CSS 4**，以 shadcn/ui 风格（Radix 无头原语 + CVA + cmdk）和低饱和冷灰语义令牌构建精密工具感界面：默认跟随系统主题（可切换浅色 / 深色 / 跟随系统）、可折叠侧栏、48px 顶栏、移动端底部导航、命令面板与路由懒加载。

![Meridian 文件页](docs/screenshots/v2-files.png)

<img src="docs/screenshots/v2-app-icon.png" width="96" alt="Meridian 黑白应用图标" />

## Android TV 快速使用

电视端是独立 APK，支持 Android 8.0 及以上的兼容电视和盒子。电脑负责管理共享文件，电视通过局域网直接读取原片。请使用本次带电视配对功能的桌面端。

1. 在电脑打开 Meridian 的「设置与系统 → 授权设备」，确认网络共享已开启。
2. 打开电视应用，选择发现的电脑，或手动输入局域网地址和端口，例如 `192.168.1.20:9001`，选择「申请配对」。
3. 在电脑上核对电视显示的六位数字，批准只读访问。配对请求 5 分钟有效。如需切换多台电脑，在组主机的「共享组」中勾选这台电视。
4. 在电视上选择影片后播放。控制栏收起时，左右键快退或快进 10 秒，确认键切换播放，向上查看信息，向下打开控制栏。收藏和进度保存在电视本机。

仅在可信局域网使用。当前使用 HTTP，原片格式、音轨和 HDR 支持取决于电视。详见 [电视端构建、联调和验收](apps/android-tv/README.md)。

## Mac 与 iPhone 快速使用

1. 在 Mac 上打开 Meridian，确认共享目录。在「设置与系统 → 授权设备」添加 iPhone，选择同一 Wi-Fi 下的 Mac 地址。用手机扫码打开，配对码 5 分钟内可使用一次。需要再次扫码时点击「重新生成二维码」。
2. 手机默认只读。需要上传时，在 Mac 单独勾选写入权限。文件页点「＋」上传或新建，点「更多」管理文件。单文件上限 32 GiB。超过 8 MiB 的文件可暂停、续传或取消。上传时保持 Safari 打开，刷新后可在 24 小时内用同一设备授权回到原目录并重选原文件。
3. Mac 的「分享文件」可生成 10 分钟有效的单文件下载链接。持有链接的人可直接下载，重新打开分享窗口可撤销，重发同一文件会替换旧链接。网页端分享的是需要单独授权的访问位置。局域网传输使用 HTTP，请仅在可信网络中使用。
4. 用手机看照片时，Mac 会生成 JPEG 缩略图，可点「查看原图」或下载原件。Mac 剪贴板自动记录在未配置时默认关闭。可在设置中独立启用，自动共享另需单独开启。
5. 完整功能的 Mac 桌面包可用 `pnpm package:release:mac --targets portable,installer --run-tests` 构建。未配置 `APPLE_SIGNING_IDENTITY` 时使用本机临时签名，正式分发另需 Developer ID 和公证。内置 yt-dlp 版本及 SHA-256 固定在 `scripts/yt-dlp.json`，旧版本可用 `node scripts/setup-tools.mjs --force` 更新。

大目录翻页会短暂复用排序结果。用 Finder、资源管理器等外部工具修改文件后，可在文件页点「刷新」立即重新读取，并在「设置 → 媒体来源」或资料库手动扫描以核对索引。详见[第四阶段报告与性能实测](docs/PHASE4.md)。

## 使用与升级注意事项

- 旧数据库存在文件关联或扫描记录时，首次升级会在私有数据目录内生成 `before-root-migration-*.sqlite` 一致性快照。请预留空间并按原数据库同等保护备份。已保存的桌面根决定旧关联归属，无法确认归属的记录保存在 `unassigned` 分区。切换共享根后，文件标签和磁盘关联分别保存。
- 桌面版启动时默认开启局域网共享，监听 9001 端口。手动关闭后下次仍保持关闭。若已保存目录无法使用，默认回退目录不会被自动共享。请只在可信网络中启用共享。
- 新授权设备默认只读。主机在授权设备中独立设置文件写入、删除、下载管理和剪贴板权限。旧设备保留写入、下载和剪贴板权限，删除需重新开启。固定令牌的独立 Web 服务仍面向可信使用者。
- 自行调用 HTTP 的客户端要先取 `/api/system` 的 `workspaceId`。修改文件、手动扫描、发起下载、重试、处理重复文件、控制任务、保存恢复策略和清理缓存时带上 `X-Meridian-Workspace`，切根或重启后重新确认操作。具体规则见 [接口文档](docs/API.md)。
- 文本编辑保存时检查版本，发生冲突可另存草稿。上传默认只允许新建，支持同名冲突返回 409。切换主共享目录前，请等待排队中和运行中的任务完成或取消。
- 本设备的下载目录与分片线程偏好独立保存。只有主机点击保存按钮才会更新服务端默认值。
- `pnpm test:all` 运行 Web 行为测试、类型检查、构建、Rust 格式与严格 Clippy 检查及包含桌面端的全部测试。先执行 `pnpm build`，再用 `pnpm bench:server scale`、`pnpm bench:server archive` 和 Windows 上的 `pnpm bench:server upload` 测量独立测试数据。目录规模可附加 `--large` 测试 20,000 项。

## 视觉辅助（可选）

视觉模块用于本机、已获授权的离线游戏与测试素材，提供标注、按录制分组、训练、受控推理、辅助标注及显式确认的上位机动作协议。全功能预设 `all` 包含集成视觉，也可以单独打包。

```powershell
pnpm package:release --preset all                            # 主程序集成全部功能
pnpm package:release --preset vision-full --targets server,portable
pnpm package:release --preset vision-runtime                 # 独立 Rust 识别端
pnpm package:release --features files,vision-label --targets portable
```

- **独立视觉版**：只选 `vision`（重复项去重后仍只有它）时生成独立产品 `Meridian Vision`（macOS 为 `Meridian Vision.app`），使用独立应用标识与数据目录，不含文件、下载、资料库、剪贴板、书架等宿主功能。`server`、`portable`、`installer` 目标及 `--no-ytdlp` 均可选。独立桌面默认把数据放在 `%APPDATA%\com.meridian.vision`，可用 `MERIDIAN_VISION_DATA_DIR` 覆盖，忽略普通版的 `MERIDIAN_ROOT`/`MERIDIAN_DATA_DIR`；只写 `vision-v1`。独立 `meridian-server.exe` 只允许本机，启动时显式传 `--host 127.0.0.1`，拒绝非本机 host，即使提供令牌也不会开放到局域网。
- **集成版**：`vision` 与任何其他功能同选时自动补入 `files`，例如 `files,vision` 或 `full,vision`；入口在普通 Meridian 工作台内，沿用宿主配置与数据目录。`full` 默认仍不含 `vision`。

Windows 独立包含 `server` 或 `portable` 目标时，包根提供 `启动视觉训练.cmd`（源文件 `scripts/vision/launch-vision.cmd`，纯 ASCII 双击脚本）；仅 `installer` 包直接运行 `*-setup.exe` 安装。启动器优先使用已存在且为绝对路径的 `MERIDIAN_VISION_PYTHON`，其次自动发现带 `.meridian-vision-env.json` 身份标记的 `%LOCALAPPDATA%\MeridianVision\runtime\Scripts\python.exe`，两者都没有时仍以纯标注模式启动并给出初始化指引；不会自动安装或下载模型。`启动视觉训练.cmd --check` 只检查包根、目标 EXE 和运行时状态；含 `portable` 时优先桌面端，仅 `server` 时强制 `--host 127.0.0.1`。

训练/OCR/推理依赖由用户显式初始化到独立目录（CPU 或 NVIDIA `cuda128`，`torch==2.9.1`、`torchvision==0.24.1`、`ultralytics==8.4.267`、`rapidocr-onnxruntime==1.4.4`）；加 `-DryRun` 只打印方案，已有环境只校验身份，不覆盖用户目录，不全局安装：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\vision\setup-env.ps1 `
  -EnvDir "$env:LOCALAPPDATA\MeridianVision\runtime" -Accelerator cpu
```

推荐流程：

1. 导入首组截图或视频抽帧并人工标注；同一段录制使用同一 `group`，不同录制片段分组不同，同一组绝不跨 `train`/`val`。至少两个已审组后才能训练。
2. 冷启动没有权重时，先人工确认一个固定 HUD 框，再用标注页 **「辅助标注 → 固定 HUD 匹配」** 对同分辨率空白未审帧生成待审框；也可在 **「YOLO 文本导入」** 预检并导入同名 `.txt`。结果均为待审，不覆盖已有框，不自动确认。
3. 显式启动首轮训练（`scratch` 无需下载权重，`pretrained` 只读本地权重），查看任务指标并下载成功模型；新样本人工复核后再回流下一轮。
4. 在“识别与联动”中可单次识别项目样本，也可主动开启本机视频回放或授权共享。连续识别时能分别调整检测、技能状态汇总和读字频率。文字取自已完成检测的画面，规则与难例只使用同帧结果。静态样本和视频回放只用于预览，`live` 只来自明确开始的共享会话。遇到验证、登录或安全挑战立即暂停，由人工接管。
5. 动作建议每次需明确人工确认；Pico 2 只实现上位机协议与显式确认，不含固件或验证绕过；Jev 1.16 仅向 OpenCode System One 发送用户授权的结构化摘要，不发截图或 OCR 原文。

独立/集成存储差异、启动器、环境变量、完整步骤与上游许可说明见 [docs/VISION.md](docs/VISION.md)，动作规则与 Pico 2 协议见 [docs/VISION_ACTIONS.md](docs/VISION_ACTIONS.md)。

## 局域网共享组

从 Meridian 桌面端左侧打开 **共享组**。一台电脑创建组并验证成员设备，其他运行桌面端的电脑可作为服务器加入。所有服务器都需要启用局域网共享。原有单设备授权继续有效。

1. 在组主机点「新建共享组」，设置组名和主机名称。勾选已有授权设备，或用「授权并选中」为新设备建立独立配对。一个设备可以加入多个组。
2. 点「邀请服务器」，选择成员可访问的局域网地址，生成一次性邀请码。邀请码有效期 10 分钟，每组新生成的邀请码会使前一个失效。
3. 在另一台电脑进入「共享组 → 本机加入」，选择可从组主机所在网络访问的地址，填写本机名称并粘贴邀请码。多网卡主机应选择与组主机实际通信的网卡。每台新服务器需单独邀请。
4. 已配对成员从组主机的「共享组」进入，新设备先扫码配对。手机可从底栏或「更多」进入。点击图上的服务器节点打开文件，通过顶栏网络图标切换。青色代表成员设备，蓝色代表服务器，最近验证时间只代表上次通信。
5. 新加入的服务器默认仅开放浏览。到该服务器的「本机加入的共享组 → 权限」可单独开放写入、删除、下载、剪贴板。实际操作需同时满足组主机的设备授权和目标服务器的允许项。共享目录、剪贴板等仍受目标机自身设置限制。

**访问和撤销**

- 组主机必须在线。浏览器从组主机获取仅适用于目标服务器的临时凭据，文件、视频和上传数据由浏览器直接与目标服务器传输。打开目标后可刷新当前标签页。切换服务器不会覆盖原有独立配对，退出组访问可恢复原配对。
- 组和服务器关联保存在各自的 SQLite 数据目录。临时访问凭据最多 12 小时，组主机重启后需从组主机重新打开服务器。地址或端口改变后，请移除旧关联并重新邀请。
- 移出成员、移除服务器、吊销或轮换设备令牌、解散组会阻止后续组访问请求。已开始的文件响应可以继续传输，事件连接每 15 秒复核。移出组或解散组不删除文件，也不会撤销独立授权。要取消对组主机的访问，请同时在「设置与系统 → 授权设备」中吊销该设备。
- 退出组时若组主机离线，本机会停止接受该组访问，组主机仍可能保留旧节点，需由管理员移除。组主机移除某台服务器后，该服务器也可从本机列表退出旧关联。
- 本功能沿用局域网 HTTP，仅用于可信网络。设备配对码、服务器邀请和本地数据库含敏感凭据，请勿公开或放入共享目录。命令行独立服务不参与桌面共享组，任务管理器仍仅限本机。

## Windows 任务管理器

在 Windows 桌面端左侧选择 **任务管理器**，或在命令面板搜索「任务管理器」。此功能仅在本机运行，浏览器、局域网共享和 macOS 端均无此入口。桌面端不向 HTTP 或 SSE 提供进程数据和控制接口。

- 点开 CPU、内存、磁盘或网络可查看详情。CPU 百分比按全机逻辑处理器总时间归一化。内存列是包含共享页面的工作集，各进程之和可能超过物理内存使用量。进程 I/O 包含文件、设备和网络等读写，与磁盘卡片的本地固定卷速率口径不同。
- 默认每秒刷新，可选 0.5、1、2 或 5 秒。初次采样和恢复后需要两个采样点才能计算速率，暂不可用时显示「—」。离开页面、最小化或暂停后停止自动采样，进程快照和最近 60 个资源采样点只保留在内存中。
- 按进程名或 PID 搜索，点击列头切换排序。应用分类按可见主窗口识别，系统分类显示会话 0 进程，其余归到后台。双击进程或用方向键选择后回车查看路径、父 PID、启动时间、线程、句柄和内存信息。部分进程的路径受 Windows 权限限制。
- **结束任务会丢失未保存的工作**。选择进程后点击「结束任务」，在 Windows 确认框核对进程名和 PID。只允许结束当前用户、当前会话内有操作权限的非关键进程，禁止结束 Meridian 主进程。只操作选中的一个进程，不递归结束子进程。

开发验证可在 Windows 运行 `cargo test --locked -p meridian-tasks`。运行 `cargo test --locked --release -p meridian-tasks profile -- --ignored --nocapture` 可单独测量本机采样和 JSON 序列化耗时。采样器使用 [Windows 系统信息接口](https://learn.microsoft.com/en-us/windows/win32/api/winternl/nf-winternl-ntquerysysteminformation)，操作前用[创建时间](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-getprocesstimes)复核进程身份，并在同一进程句柄上[结束并等待退出](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-terminateprocess)。

## 解析设置与故障诊断

在「下载 → 下载设置 → 解析」或「设置与系统 → 媒体工具 → 解析队列」修改设置。主机保存后直接生效，局域网设备只读。解析并发、同时下载数和下载分片数各自独立。

| 设置 | 默认 | 范围 |
| --- | --- | --- |
| 同时解析 | 3 条 | 1–8 条 |
| 同站点上限 | 2 条 | 1–4 条，不超过实际全局并发 |
| yt-dlp 单次网络超时 | 30 秒 | 10–90 秒 |
| 单条总超时 | 90 秒 | 30–300 秒 |
| 网络错误自动重试 | 2 次 | 0–3 次 |
| 三次重试前等待 | 2、5、10 秒 | 各 1–60 秒 |
| 每条任务保留诊断 | 0（全部） | 1–200 条，设置为 0 取消条数限制 |

- 同一可注册域名下的子域共享名额，IP 地址按原地址分组。队列按提交顺序挑选符合限制的链接。降低并发不会终止运行中的任务。显式传入的 `--parse-concurrency` 或 `MERIDIAN_PARSE_CONCURRENCY` 只在独立服务启动时覆盖已保存的全局值。
- 从首次开始解析计时，备用引擎和重试等待共用总超时。等待重试不占工作名额。限流时同一站点至少暂停 30 秒。手动重试重新排队并获得新预算，仍然遵守站点暂停。
- 点「查看诊断」可查询各次调用的引擎、版本、时间、耗时和错误。成功入下载队列后仍可从历史解析查看。删除任务或清理相应历史会一并删除其诊断。升级前已被旧版本覆盖的错误无法追溯。
- 缺少可选依赖、登录授权或媒体不可用时不会自动重复请求。媒体工具面板会检查主机 PATH 中的 PhantomJS，仅作提示，不会自动安装。

## 剪贴板与手机导航

- 完整剪贴板每页默认 20 条，可选 10、20 或 50 条。顶栏的快速剪贴板每页 8 条。使用左右箭头翻页，点击中间的页码直接跳转。搜索会从第一页开始，显示全部匹配数。
- 剪贴板的「网络共享」默认开启，保留主机已保存的关闭选择。可在剪贴板首页或「设置与系统 → 剪贴板」切换。仅有剪贴板权限的授权设备可访问共享记录。关闭后远端不能查看或提交内容，重新开启后之前标记为共享的记录会恢复可见。
- 点击「新增」手动输入或读取剪贴板。开启共享时，手动保存默认共享，可以在保存前选择仅本机。自动记录默认仅保存在本机，需要时可在设置中单独启用「自动共享新采集的文本」。此功能可能包含密码和验证码，仅应在可信环境中使用。关闭网络共享或自动记录会同时关闭此选项。
- 手机上点击记录可查看全文，复制按钮直接复制完整文本。解析链接、置顶、共享及删除放在每条记录的「…」中。页面右上角的「…」提供刷新、设置和清空全部历史。
- 手机底栏根据启用的模块和设备权限显示最多 5 个入口。启用 `videos` 时优先保留视频；其余入口按可用性展示，放不下的功能由「更多」底部面板打开。设置页通过分组选择器切换分区。

## 文件多标签

在「文件」页点击路径栏上方的「＋」，从「位置」选择另一个目录。单击文件夹仍在当前标签中进入。

- 点击文件夹行或网格卡片的「在新标签页打开」图标，或在「更多操作」中选择同名命令。按住 Ctrl（macOS 为 ⌘）点击文件夹、用鼠标中键点击文件夹，或者对路径面包屑使用这些操作，也能新开标签。
- 每个标签独立保留路径、搜索、标签和作者筛选、排序、分页以及列表或网格视图。同一个目录可以打开多次，分别查看不同筛选结果。切换标签时会恢复滚动位置。
- 点击右侧下拉菜单查看全部路径、复制当前标签页或关闭其他标签页。标签较多时可以横向滑动。点击 × 或中键关闭一个标签，最后一个标签会保留。聚焦标签后可用左右方向键切换，Home 和 End 选择首尾，Delete 关闭当前标签。
- 标签保存在当前窗口的会话中。刷新页面或前往其他模块后返回可以恢复。标签不跨工作区同步，应用或服务重启后不保证恢复。只有当前标签加载文件列表。

## 手动文件索引与搜索

Meridian 提供独立的文件名索引，用于跨目录快速查找文件。它不依赖媒体来源、资料库或下载目录。服务启动、打开页面、列目录和普通 GET 请求都不会自动扫描或重建索引。

- **设置与入口**：本机在 **设置与系统 → 媒体与工具 → 搜索与索引**（`/settings#file-index`）选择目录、建立或重建索引、暂停/继续/取消、清除索引和配置搜索引擎。文件页提供「索引此目录」快捷入口，会带着当前目录打开设置。`Ctrl/⌘ K` 命令面板使用全局范围，优先查询当前索引全部内容，选择 Everything 时只查询主共享根。视频首页的「文件索引」范围仅在本机可用，用于搜索索引中的视频，不会修改媒体来源或资料库。
- **索引范围**：支持主共享根（`""`）、主共享根内目录、已授权共享目录 `@root/<id>/...`、本机绝对目录和盘符/文件系统根。`@locations`、单独的 `@root` 不可作为索引根。盘符或文件系统根必须明确勾选确认后才能建立索引，且不能启用监听。索引只接受普通目录，拒绝符号链接、重解析点、隐藏或系统根目录、Meridian 私有传输目录及数据目录。数据目录子树始终不进入索引。
- **收录筛选**：`kinds` 可多选 `video`、`audio`、`image`、`document`，缺省或空数组收录全部文件。`document` 包含 `pdf`、`txt`、`md`、`markdown`、`rtf`、`csv`、`doc`、`docx`、`ppt`、`pptx`、`xls`、`xlsx`、`odt`、`ods`、`odp`、`epub`。筛选只决定哪些文件进入索引，不跳过目录遍历，目录关系仍保留。监听模式同样只纳入或移除命中类型，跨类型重命名不会留下旧项或漏掉新项，无关文件的变更不会标脏或触发落盘，可观察到的目录变化仍按原规则标记待核对。
- **临时、持久与切换**：临时索引只保存在内存，不写入或覆盖已有持久快照。持久索引把二进制快照保存在数据目录 `file-index/<主共享根标识>/snapshot.bin`，与 SQLite 业务库和媒体索引分开。`diskBytes` 表示该工作区保留的快照大小，临时索引覆盖活动根时仍可能对应上一个持久索引，不代表临时索引已落盘。每个工作区同时只有一个活动索引根，新索引成功建立后才替换旧索引并停止旧监听，构建失败或取消时保留旧索引。`clear` 同时清除当前工作区的内存索引与持久快照，不删除源文件、媒体来源、资料库索引、视频档案或标签。设置页的“统计封面缓存”仅在用户手动点击时调用 `GET /api/search/index/cover-cache`，统计本服务所有工作区共用的封面缓存，独立于索引快照，清除索引不会影响它。
- **恢复与待核对**：持久快照恢复时会重新核对主共享根、目录授权和逻辑范围。恢复后的索引初始为 `dirty`，因为停机期间的变化未知，需由用户明确重建索引核对。快照损坏或来源失效时显示错误并保持未就绪，不会自动扫描、重建或启动监听。
- **增量监听**：只有勾选持久索引与监听变化，且构建启用 `library` 时才会运行。服务端使用 `notify` 原生监听，按防抖与有界合并处理普通目录内单文件的创建、修改、删除、覆盖和改名，并在阻塞线程中分批更新内存目录。手动暂停或本机视频播放期间只缓冲事件，不应用更新也不写快照。目录结构变化、事件或队列溢出、链接/重解析点、权限或路径状态异常会保留旧索引并标记待核对，不自动重扫。监听不能用于整盘，不会运行在包含数据目录的父目录上。索引替换、清除、关闭或丢弃都会停止监听。无需管理员权限，也不会安装或启动第三方程序。
- **快照节流**：只有实际增量变化后才安排保存。首次变化至少等待 30 秒静默后合并落盘，之后两次写入至少间隔 5 分钟并仍需静默。连续写入或暂停期间不落盘，崩溃或关机前未写入的变化由恢复后的 `dirty` 提示。
- **搜索回退**：文件页搜索默认限制在当前目录，`auto` 在索引覆盖当前路径时查询索引，否则使用原有有界目录搜索。磁盘根未建索引时不会自动递归，只返回可操作提示。显式选择 `index` 或 `everything` 而不可用时返回空结果和 `notice`，不会隐式改走磁盘遍历。远端设备不能使用本机索引、Everything 或全局搜索，只能按原有共享路径边界做目录搜索。
- **可选 Everything**：`everything` 只是 Windows 可选后端开关，不改变 Web UI。使用时须自行安装并运行官方非 Lite 版 Everything，通过本机绝对路径环境变量 `MERIDIAN_EVERYTHING_DLL` 指向与 Meridian 架构匹配的官方 SDK DLL。适配器通过该 DLL 的 Everything IPC 查询，不随包分发 DLL，不会自动安装、启动服务或申请管理员权限。未编译、未配置、架构不匹配或进程/IPC 不可用时，状态和搜索会明确提示。Meridian 尚未自行实现 NTFS 元数据或 MFT/USN 读取。

## 通过局域网增删文件

1. 在桌面端进入「设置与系统 → 共享与访问 → 授权设备」，添加或选择一台设备，点击「允许文件增删」。这会同时授予上传、新建、编辑、重命名和删除权限。也可单独勾选写入，保留删除限制。
2. 在同一局域网的手机或电脑上扫描设备二维码，进入文件页。可用「上传文件」一次添加多个文件，也可以把文件拖入当前目录。仅支持拖入文件。大文件会在设备上分段计算 SHA-256，再按 4 MiB 上传。已有同名文件时请改名，分块上传不会覆盖已有文件。
3. 点击文件行或网格中的垃圾桶，确认后删除。删除文件夹会连同子目录一起删除，无法从回收站恢复。需要限制设备时，可切回「设为文件只读」。

## 书架与阅读

在工作台打开「书架」（`/books`），窄屏上也可以从底部「更多」进入。点击「导入」多选本机文件，或把文件直接拖入书架。已经在文件管理器里的文件可用「更多操作 → 加入书架」，由服务端直接复制。导入前可选目标分组。同一工作区按文件内容去重，重复导入保留原来的分组、进度与书签。

- 支持 TXT、Markdown（.md / .markdown）、EPUB、DOCX 和 PDF，每个文件最多 128 MiB。TXT 自动识别 UTF-8、带 BOM 的 UTF-16 和 GB18030 / GBK。Markdown、EPUB、DOCX 以可重排文字阅读，保留原文件下载。PDF 按页显示，可缩放。不支持 DRM 或密码解锁。
- 「新建分组」后可用「多选 → 移动到分组」批量整理当前页。书名旁的菜单可以编辑书名、作者和分组。删除分组只会把其中的书放回「未分组」。移出书架会删除该书的副本和阅读记录，保留导入时选择的源文件。
- 点击封面开始阅读。目录可以检索标题、按序号跳转，左右方向键或横划切换章节，Page Up / Page Down 按屏滚动。可切换纸张、白昼、青瓷和夜读配色，调整字体、字号、行距、最大栏宽和首行缩进。点击专注模式中的正文即可恢复工具栏。
- **共享范围**　书架随当前主共享目录隔离。导入会创建独立副本，当前工作区所有有读取权限的设备都能查看和下载，移走源文件不会撤销此权限。有写权限的设备共用进度和书签，只读设备的进度记在当前浏览器。外观偏好按设备保存。
- **备份**　停服后一起备份数据目录中的 SQLite 数据库和 `books/`。仅复制数据库无法恢复正文和原文件。

## 媒体来源与索引

资料库与视频首页读取当前已提交的索引快照，打开页面或刷新列表不会遍历磁盘。新工作区默认没有媒体来源，当前工作区已有的索引仍可浏览。

- 本机从 **设置与系统 → 媒体与工具 → 媒体来源**（`/settings#media-sources`）配置。局域网设备可以查看索引结果，但该设置入口隐藏且相关接口仅允许本机访问。
- 来源只能从主共享空间和已配置的其他共享目录中选择，最多 32 个，不能重复、互相包含、指向整盘根、符号链接或数据目录。界面添加来源时默认选择 **仅视频**，也可改为 **常用媒体**（视频、音频和图片）或 **所有文件**，并可关闭递归。
- 保存配置不会自动扫描，只有明确点击「保存并扫描」或「立即扫描」才完整遍历已保存的来源。来源为空表示停止索引，但不会删除已有索引。外部工具修改目录后，手动模式需要手动扫描，监听模式只增量处理可确认的单文件变化。
- 更新方式默认 **手动**；选择 **监听变化** 后，服务端使用原生文件监听增量应用可确认的单文件变更。监听启动失败或来源目录失联时，状态显示未监听与错误原因、标记待重新扫描，并按 3–60 秒退避重试；目录结构变化或事件溢出也会标记待重新扫描，溢出时在手动核对前暂缓监听。已有索引仍可浏览，随时可以手动扫描。
- 保存有变更的非空配置会保留旧索引并标记待重新扫描，完整扫描成功后才按当前工作区已保存的范围清理本轮未发现的记录。保存空来源只停用索引。两种保存都不会删除已有记录。本机播放共享视频时索引暂时让路，播放页续租会话，离开或暂停后自动恢复；状态会区分手动暂停、待重新扫描和播放暂缓。
- 「维护与存储」中的操作均为独立手动操作并二次确认：**清除当前索引**只删除当前工作区的索引记录，不删除共享文件、下载元数据、标签或其他共享根，清除后索引暂停，继续或重新保存来源后再扫描；**压缩整个库**整理整个 SQLite 数据库，不会自动执行，也不会删除数据。数据库同时保存视频档案、标签、下载与历史，请不要通过删除数据库清理索引。

### 从 0.2 升级

1. 停止 Meridian，备份 `<data-dir>/meridian.sqlite` 及旁边的 `-wal` / `-shm`（停服后一起复制）。不要删除数据库或旧索引。
2. 启动新版，0.2 的索引、文件关联和标签会保留，并迁移为按共享根隔离。能确认原共享根的记录继续显示，无法确认归属的旧记录隔离保留在数据库中，不出现在当前工作区，也不会被删除。来源处于未配置状态，不会自动遍历。
3. 本机打开 `/settings#media-sources`，按需添加需要收录的共享文件夹、选择收录范围和更新方式，先点击「保存配置」。
4. 确认来源无误后点击「保存并扫描」或「立即扫描」。添加目录后手动扫描会按当前来源重新收录，旧记录在明确执行完整扫描或维护操作前不会被清理。
5. 只有确认不再需要当前工作区索引时才使用「清除当前索引」；「压缩整个库」另行手动触发。两项都不会删除文件，也不会自动运行。

## 视频与沉浸播放

启用 `videos` 时提供独立视频首页 `/videos` 和沉浸播放 `/watch?path=...`，完整包默认启用。未启用时相关页面和接口不构建，文件与资料库继续使用通用文件预览。

- 视频首页复用媒体索引，支持搜索与继续观看，不依赖资料库管理界面或下载队列；打开首页不会自动扫描，本机空状态可打开本机视频或前往媒体来源设置。
- 文件、资料库、下载历史和命令面板中的可播放视频都进入同一沉浸播放页。文件夹队列按文件名自然排序；切集后返回原入口，并保留来源路由、筛选与分页状态。自动连播只顺序播放到队列末尾，不循环；手机底栏在 `videos` 可用时优先展示视频入口。
- 收藏、播放历史和续播位置保存在当前客户端，并按服务与共享范围隔离。版本以路径、大小和修改时间区分；进度不足 5 秒，或已达到时长的 97% 时不再续播。
- 在「视频」首页点「打开视频」，或把本机视频拖到该页即可播放；「浏览文件夹」返回文件页。临时文件只在内存中播放，不上传，也不写入播放历史。
- 播放器使用浏览器 `<video>` 直接解码原文件，不提供实时转码，也不跨端同步进度。格式与音轨支持取决于浏览器。

## 处理重复文件

点击「下载此视频」或重试失败任务后，如果保存目录中存在疑似重复文件，请核对文件名、匹配原因和时长。每一行的操作只针对该文件。

- **刷新文件信息** 使用当前解析结果或历史任务信息补齐资料库关联，保留原文件、标签和当前解析结果，无需重新下载。
- **下载并替换** 确认旧文件路径后加入队列。下载成功并归档后，使用原文件名替换选中的文件，同时保留标签和资料库关联。同格式替换不会多出 ` (2)` 后缀。格式改变时沿用原文件名主体和实际新扩展名，遇到其他文件占名会另存。下载失败、校验失败、取消或旧文件发生变化时保留原件。可在历史下载查看结果。
- **保留原件并下载** 另存一份文件。仅命中排队任务时无法刷新或替换磁盘文件。

建议在媒体工具中安装 FFmpeg。替换时如已安装会扫描可读时长，工具缺失时仅检查下载进程成功且成品非空。局域网设备刷新需要下载和写入权限，替换另需删除权限。

## 下载、断点续传与重启恢复

主机在「下载 → 下载设置 → 下载与恢复」或「设置与系统 → 媒体工具」配置。下载队列支持单条和批量暂停、继续。历史队列可重试本页失败任务，需要确认重复的项目会跳过。

- 暂停会释放并发名额。已暂停任务重启后仍暂停。继续会沿用原任务和断点。关闭应用后，默认在下次打开相同数据目录和共享目录时恢复排队、传输和等待重试的任务。
- 网络异常默认最多自动重试 5 次，依次等待 5、15、30、60、120 秒。等待期间其他任务照常下载。设置为 0 可关闭自动重试。单个分片默认重试 10 次，请求超时默认 30 秒。
- yt-dlp 会重新解析原链接，检查来源、格式和本地进度。普通 HTTP 文件需要服务器支持 Range，HLS / DASH 点播需要可用的分片索引。无法确认时默认保留原断点并提示处理。直播、媒体被替换、登录失效、服务器不支持分段时无法保证续传。Lux 和 You-Get 继续时会重新下载。
- 取消会丢弃断点并留下取消历史。删除任务会同时移除活动记录和断点。从头下载会丢弃旧进度。历史里重新下载会另建任务。已完成的同名文件会保留。
- 共享根目录的 `.meridian-downloads` 保存暂存数据，Meridian 的文件浏览、搜索、资料库和直接文件读取均排除该目录。不要手动移动或修改里面的文件。默认启动时清理超过 30 天且已无任务关联的缓存，保留天数填 0 表示永久保留。手动清理也跳过所有在队任务。
- 升级前让旧版任务正常完成并退出，再使用新版。旧版中断任务缺少原目录和媒体校验信息，只能在历史里重新下载。FFmpeg 可用且有预期时长时，默认会扫描成品的可读时长。

开发者可以从仓库根目录运行 `node scripts/test-resume.cjs` 复验。先构建 Release 服务端，准备 `resources/bin/yt-dlp.exe` 和 PATH 中的 ffmpeg、ffprobe。脚本在系统临时目录生成 24 秒测试素材，使用独立数据库和本地 HTTP 服务，验证暂停、重启、断网、HLS、DASH、拒绝 Range 和内容变化。强制结束服务场景仅在 Windows 运行。可用 `QA_BIN`、`QA_YTDLP` 指定工具路径，测试目录会保留文件及请求日志供核查。

## 已集成能力

以下能力均可用，且每一项都有对应的 Rust 核心逻辑、HTTP 接口与界面入口。

启用 `videos` 时，视频统一使用「视频（可选）」条目及「视频与沉浸播放」说明；下表中同页预览、资料库内直接播放等视频行为仅在关闭 `videos` 时沿用。

| 模块 | 能力 |
| --- | --- |
| 视频（可选） | 启用 `videos` 时，媒体工作台增加「视频」（`/videos`）与沉浸播放 `/watch?path=...`，复用媒体索引，支持搜索、继续观看、收藏与客户端历史；可从文件、资料库、下载历史和命令面板直接进入，关闭时沿用通用预览。 |
| 信息架构 | 平台壳 + 工作台模块（`ToolModule` 注册表）：文件 `/`（默认，旧 `/files?...` 重定向保留）、下载 `/downloads`、资料库 `/library`、剪贴板 `/clipboard`、设置与系统 `/settings`（旧 `/tools` 重定向到 `/settings#tools`）；顶栏固定快速剪贴板按钮；设置与系统固定在桌面侧栏左下角（位于滚动导航区之外，不随主菜单滚动）；可折叠侧栏（持久化）、48px 顶栏与后台任务迷你进度、手机底栏最多 5 项，其余入口收进「更多」；删除 Dashboard / Tools 一级页与营销视觉 |
| 文件浏览 | **双层访问范围**：本机（loopback / 桌面端）可浏览整台机器的所有路径（Windows 磁盘 / macOS 根目录 / 个人目录，`@locations` 位置页）；其他网络环境只能访问主共享目录与设置中配置的远程可访问路径（`@root/<id>`，远程请求使用绝对路径返回 403）。支持目录浏览、面包屑（固定「位置」入口）、上一级、列表 / 网格视图、表头点击排序与中文自然排序、递归文件名搜索（深度 8，最多 300 条；结果显示逻辑路径）；旧相对路径与标签/文件关联保持兼容。每个非文件夹文件在列表 / 网格行内提供**详情小按钮**：关联了资料库档案的视频打开资料库同一详情抽屉，其他文件打开统一的文件详情抽屉（类型、大小、修改时间、路径、标签与预览 / 下载 / 复制链接操作） |
| 同页预览 | `?preview=` 为 URL 真相源：打开预览 push 历史，关闭按钮 / 遮罩 / Esc 返回目录（直接链接进入则 replace 回目录）；同目录可预览项 `←/→` 切换并显示 `第 i / n 项` 与相对路径；顶部提供清晰显目的「上一项 / 下一项」按钮与详情入口（视频打开资料库同款详情抽屉，其他文件打开文件详情抽屉；抽屉叠加在播放器上，关闭后继续预览）；支持图片、视频（HTTP Range 拖动）、音频、PDF、文本（只取前 1.3MB Range），缺失或加载失败显示明确错误态并支持重试；其他类型直接下载 |
| 文件操作 | **增删改**：文件页在共享空间 / 已配置共享路径内提供「上传文件」「新建文件夹」「新建文本」，行菜单提供「重命名」「删除」及文本文件的「编辑文本」（UTF-8、≤2MB）；多个文件按顺序上传，单文件最大 32 GiB。超过 8 MiB 支持断点续传，遇到同名文件时保留原件；重命名保留文件标签与资料库关联，删除文件夹递归删除并二次确认；变更后刷新相关查询，普通文件按路径更新资料库，目录变更标记待重新扫描。同时保留下载、标签编辑、分享单个文件和复制路径。桌面端生成限时只读链接，网页端复制需单独配对的访问地址；网格与列表视频封面由后端 `ffmpeg` 抽取（`/api/files/thumb`，按路径+大小+修改时间缓存到 `<data-dir>/thumb-cache/`），图片懒加载，加载失败降级文件图标；预览弹层为 `<video>` 设置同一封面 `poster` |
| 文件安全 | 浏览范围：相对主共享路径始终拒绝 `..`、绝对路径、盘符、NUL 与控制字符并阻断符号链接逃逸；本机绝对路径仅 `loopback` 请求可用（浏览共享根之外保持只读）；远程请求拒绝本机绝对路径，只能访问已配置路径且对每段做 canonical 边界校验；远程路径不能包含 Meridian 数据目录。**增删改仅允许发生在主共享根目录与已配置的共享路径内**（本机绝对路径即使命中共享根外也返回 403），禁止重命名 / 删除共享根目录本身，拒绝路径分隔符 / Windows 保留名 / 符号链接覆盖，文本写入拒绝非 UTF-8 与超大文件；读取文本永远以 `text/plain` 返回。所有写接口需要请求头令牌（不接受 query token） |
| 标签与筛选 | 给普通文件添加 / 移除自定义标签；NFKC、去首尾 `#`、合并空白、英文不区分大小写；单标签 ≤24 字符、每文件 ≤20 个；按标签、按作者或两者交集筛选；搜索模式下点击标签 / 作者胶囊会进入文件所在目录并应用筛选 |
| 排序与记忆 | 按文件名 / 修改时间 / 大小 / 类型升降序；文件夹始终优先；排序只影响显示、不影响下载；目录路径、排序、视图、主题与侧栏折叠状态跨页面记忆，兼容 `lanf.browser.path`、`lanf_sort`、`meridian.preferences.v1` |
| 解析队列 | 输入框支持多条链接。桌面回车提交，Shift+Enter 换行。手机回车换行，点击加入队列提交。粘贴和共享记录分开选择，先预览来源域名和数量。支持动态并行解析、独立站点限额和每次调用诊断；支持取消、移除、重试；重复链接不重复解析；失败不阻塞后面的任务；重启恢复 / 中断标记 |
| 多引擎与规则扩展 | 主解析/下载引擎为 yt-dlp；新增**受控 yt-dlp 插件目录** `<data-dir>/yt-dlp-plugins`（也可用 `MERIDIAN_YTDLP_PLUGIN_DIRS` 追加）：将插件包（`.zip` / `.whl` / `.egg`，根目录包含 `yt_dlp_plugins`）直接放入，或将包含 `yt_dlp_plugins` 子目录的插件文件夹放入规则目录后重新检测即可扩展更多站点规则；yt-dlp 解析失败时自动回退可选引擎 **Lux** 与 **You-Get**（若已安装或通过 `MERIDIAN_LUX` / `MERIDIAN_YOU_GET` 配置）；备用引擎的解析格式与下载任务会记录 engine 并走对应 CLI（下载到私有临时目录、完成校验后再归档，取消同样终止进程树）；Lux / You-Get 不随包分发、不会自动下载；设置「媒体工具」同时检测 yt-dlp / ffmpeg / ffprobe / lux / you-get 版本与插件列表，支持桌面端一键打开规则目录 |
| 下载队列 | 每条结果可选格式；任务级并发 1–8、分片线程 1–16；实时进度、速度、ETA、阶段；支持暂停、继续、取消和异常重试；保存目录支持共享根目录本身与任意深度的相对路径（不再限制 8 层），不存在的目录在下载时自动创建；目录选择器只列目录（专用 `/api/system/dirs`），支持面包屑 / 上一级 / 根目录快捷入口 / 手动输入新目录并按后端一致规则校验；保存目录、同时下载数、分片线程表单由下载页 Popover 与设置页共用同一组件，并由单一全局同步 Hook 防抖 `PATCH /api/settings`。取消/关闭会终止 yt-dlp 及其派生的 ffmpeg 进程树（Windows `taskkill /T /F`，Unix 进程组）；下载写入任务私有暂存名，校验/判定完成后才移到最终文件名，已有同名文件不会被覆盖，新文件使用 ` (2)` 等后缀；对 HLS/DASH 合并后仍为分片 MP4（含 `moof`）的成品，会在校验前用 ffmpeg 无转码重封装为标准 `moov` 前置 faststart MP4，修正部分播放器时长显示异常与拖动到后半段卡死的问题 |
| 重复下载检查 | 四层判断：同源 `[ID]`（高）→ 队列同源（高）→ 标题 + ffprobe 时长（中）→ 仅标题 / 无法校验时长（低）；同标题但时长明显不同会排除；返回时必须携带绑定当前状态的确认令牌，否则 `409`。解析卡片查重改为事件驱动：初次 / 格式 / 保存目录变化时查询，SSE `parse`/`files`/`history` 事件与队列成员变化触发全局失效，移除每卡 3.5s 轮询，提交时服务端仍强制查重 |
| 作者前缀命名 | 新下载文件命名为 `作者 - 标题 [来源ID].扩展名`；Windows / macOS 非法字符清理，作者 48 字节、标题 120 字节 UTF-8 截断；文件名预览实时可见 |
| 元数据档案 | SQLite `videos` 长期保存标题、作者、时长、简介、全部格式 JSON、解析次数；同一来源再次解析更新原记录；解析卡片/历史/资料库的来源封面统一经后端 `/api/videos/{id}/thumb` 代理（自动带来源站点 Referer 绕过防盗链并缓存），资料库卡片优先使用已存在本地视频的抽帧封面、代理封面作为回退；无法获取时保留占位封面 |
| 历史队列 | 「当前队列 / 历史队列」Tab 带计数；点击下载后解析快照进入历史解析；下载终态归档历史下载并保留失败 / 取消原因；历史支持 offset 分页（每页 30 条，上一页 / 下一页，接口 `limit` 1–500 + `offset`）；支持移除、清空、重试；清空历史绝不删除文件或档案 |
| 完整性校验 | 下载进程成功后用 ffmpeg 无转码扫描实际可读媒体时长；短于预期超过 `max(3 秒, 期望时长 × 2%)` 判为失败，保留原文件供排查；同时启用分片重试与 `--abort-on-unavailable-fragments` |
| 资料库 | **解析档案 + 媒体索引**：查询只读取已提交的 SQLite 快照，不自动遍历磁盘。解析归档的 `videos` 档案始终显示；启用资料库或视频时，本机可在「设置 → 媒体来源」指定共享目录（添加来源时默认仅视频，可改常用媒体或所有文件，支持递归和手动/监听）并明确保存、扫描；未配置时可点「扫描目录」手动扫描现有共享范围（旧版接口兼容，仍拒绝整盘根）。配置后只扫描指定范围；监听模式按单文件增量更新，目录变化或监听异常会标记待重扫。普通文件增删改会按当前来源与类别增量更新索引，无法确认增量时标记待重扫；目录扫描将普通文件按扩展名归入视频 / 图片 / 音频 / 其他并写入 SQLite `library_files`（深度上限 16，跳过 `node_modules`、`.git`、系统卷信息、符号链接及已关联档案的文件 / `[source-id]` 文件避免重复卡片）；扫描得到的条目以负 ID 标识，卡片显示「目录文件」、所在目录、大小与修改时间，详情抽屉展示文件路径并支持预览 / 直接播放、下载、打开所在目录；支持按「本地文件」来源筛选；**首页先展示媒体分类**（全部 / 视频 / 图片 / 音频 / 其他，各自数量与说明；`?category=` 记住当前分类），点击分类后进入列表；列表支持搜索标题 / 作者 / 简介 / 文件名 / 路径、按作者 / 来源筛选，分页（24 / 页）；`videos.media_kind` 由解析元数据自动分类（视频流/图片扩展名/纯音频），旧库启动时一次性回填；卡片显示封面、标题、作者、时长、来源、观看数、解析次数、最近解析时间与关联本地文件徽标；**资料库内直接播放**：有可预览本地文件的卡片右上角显示「播放」按钮，详情抽屉底部与关联文件行也提供「直接播放」；播放时保持 `/library` 路由与 `category` 参数不变（预览写入 `?preview=&library=`，关闭后回到原分类与筛选状态），预览顶部「视频详情」打开同一份资料详情抽屉（叠加在播放器上，关闭后继续播放）；点击档案卡片打开详情抽屉（桌面右侧 / 移动端底部 Sheet）：媒体分类、完整简介、来源链接（新窗口 / 复制）、格式数量与元数据摘要、关联本地文件（存在状态 / 大小、直接播放或所在目录）、重新解析（入队并跳转下载页）、下载（跳转下载页预填链接）、复制原链接 |
| 剪贴板 | **本地历史 + 跨设备共享**：SQLite `clipboard_items` 保存文本 / 链接历史（去重、搜索、置顶、删除、清空、默认 200 条 / 30 天可配置）；桌面端可选自动记录系统剪贴板，自动采集条目默认仅本机可见；每条可手动「共享给其他设备」，设置开启共享后已授权设备可读取共享条目并写入新共享内容（写入强制 shared 并带来源设备名；远程不可置顶/删除/清空/改设置）；顶栏剪贴板按钮打开快速面板（搜索、点击复制、链接一键解析）；剪贴板页支持手动添加、保存本机剪贴板、复制、解析链接；下载页「粘贴并解析」在本机剪贴板失败或无链接时自动回退共享剪贴板；所有写入经 header 令牌，不支持 query token |
| 平台能力 | 设置与系统分组子菜单（通用：外观 / 下载默认值；共享与访问：共享空间 / 授权设备 / 剪贴板；媒体与工具：媒体来源 / 搜索与索引 / 媒体工具），每次只显示选中的分区，桌面设置入口常驻侧栏底部；「媒体来源」仅在启用资料库或视频的本机访问中显示，可配置共享目录、收录范围、手动/监听、扫描和手动维护；「搜索与索引」仅本机可用，提供独立文件索引、收录筛选、增量监听、快照清除与搜索引擎配置；共享空间可配置「远程可访问路径」（桌面端可用原生选择器，Web 本地可输入绝对路径；远端只读展示）；剪贴板分区可配置自动采集、共享开关、条数、保留天数与清空历史；主题默认跟随系统并可切换；命令面板、SSE 实时刷新与轮询兜底；401 解锁流程与「记住此设备」；路由懒加载分包 |

> 已有坏成品不会阻止重试修复：完整性失败的坏文件会按最终名保留供排查；重试重新下载到独立暂存文件，校验通过后保存为同名 ` (2)` 文件，不覆盖旧文件，也不复用旧字节。

更多界面：

| 文件 | 下载中心 | 资料库 |
| --- | --- | --- |
| ![文件浏览](docs/screenshots/v2-files.png) | ![下载中心](docs/screenshots/v2-downloads.png) | ![资料库](docs/screenshots/v2-library.png) |

Phase 2 验收截图（桌面 1440×960、移动 390×844，Chromium 实机走查，浅色与深色）：

- 桌面：[搜索路径](docs/screenshots/v2-files-search.png) · [网格与视频首帧](docs/screenshots/v2-files-grid.png) · [预览](docs/screenshots/v2-file-preview.png) · [标签编辑](docs/screenshots/v2-tag-dialog.png) · [目录选择（手动新目录）](docs/screenshots/v2-directory-picker.png) · [下载设置](docs/screenshots/v2-downloads-settings.png) · [下载进行中](docs/screenshots/v2-downloads-active.png) · [重复确认](docs/screenshots/v2-duplicate.png) · [历史分页](docs/screenshots/v2-history-paginated.png) · [资料库详情](docs/screenshots/v2-library-detail.png) · [设置](docs/screenshots/v2-settings.png) · [深色设置](docs/screenshots/v2-settings-dark.png) · [深色文件](docs/screenshots/v2-files-dark.png) · [命令面板](docs/screenshots/v2-command-palette.png) · [解锁页](docs/screenshots/v2-auth.png)
- 移动端：[文件](docs/screenshots/v2-mobile-files.png) · [下载](docs/screenshots/v2-mobile-downloads.png) · [下载设置](docs/screenshots/v2-mobile-download-settings.png) · [目录选择底部抽屉](docs/screenshots/v2-mobile-directory-picker.png) · [资料库](docs/screenshots/v2-mobile-library.png) · [资料详情底部抽屉](docs/screenshots/v2-mobile-library-detail.png) · [设置](docs/screenshots/v2-mobile-settings.png) · [全屏预览](docs/screenshots/v2-mobile-preview.png) · [移动端深色](docs/screenshots/v2-mobile-dark.png)

## 技术选型

| 层 | 选择 | 理由 |
| --- | --- | --- |
| 领域核心 | **Rust 2021** 单 workspace，`meridian-core` 库 | 文件边界、SQLite、队列状态机、查重、进程管理集中在纯 Rust 核心；Web 与桌面共用一份实现，避免两套业务逻辑漂移 |
| Web 服务 | **Axum 0.8 + Tokio**；SSE；`rust-embed` 内嵌前端 | 轻量、无 GC、异步 IO 与子进程管理成熟；生产 Web 部署只有一个可执行文件 |
| 数据库 | **SQLite（sqlx，WAL）** | 零运维、单文件、事务可靠；适合本地工作台和后续元数据检索 |
| 桌面壳 | **Tauri 2** | 体积远小于 Electron，使用系统 WebView；Rust 壳直接嵌入同一套 Axum 核心，避免维护两套 API 客户端 |
| 前端 | **React 19 + TypeScript 7 + Vite 8** | 当前主流、生态成熟；Vite 8 构建快，类型检查严格 |
| 样式 | **Tailwind CSS 4 + shadcn/ui 风格组件** | 语义令牌（`apps/web/src/styles/tokens.css`）+ Radix 无头原语 + CVA + cmdk；原子组件集中在 `components/ui`；低饱和冷灰、1px 细线、6–12px 圆角，默认跟随系统主题 |
| 状态与数据 | **TanStack Query 5 + Zustand 5** | 服务端状态缓存 / 轮询 / 失效；本地偏好持久化（主题、路径、排序、下载设置） |
| 交互 | **Radix UI + CVA + cmdk + Lucide + Sonner + Motion** | 可访问的对话框 / 抽屉 / 下拉 / 标签页 / 命令面板；克制的 150–220ms 动效并尊重 `prefers-reduced-motion`；统一的线性图标与轻量 Toast |
| 字体 | **Inter Variable + 等宽字体** | 西文界面使用 Inter Variable，中文回退到 PingFang SC / Microsoft YaHei UI / Noto Sans SC；路径、大小、速度、时长使用等宽数字 |

> 关于「Rust + assembly」：本项目使用 Rust 作为核心语言，没有手写汇编，也没有引入 AssemblyScript。性能关键路径采用 Tokio、Axum、sqlx/SQLite 与流式 IO 等成熟实现，在性能、安全与跨平台可维护性之间更稳妥。如果你确实需要某个 WASM / 汇编模块，可以在现有 workspace 中作为独立 crate 接入。

## 架构

```text
┌─────────────────────┐      ┌─────────────────────┐
│  Web 浏览器          │      │  Windows / macOS     │
│  React 19 单页应用   │      │  Tauri 2 WebView     │
└──────────┬──────────┘      └──────────┬──────────┘
           │ HTTP / SSE                  │ invoke get_runtime → 回环地址 + 随机令牌
           ▼                             ▼
┌──────────────────────────────────────────────────────┐
│  meridian-server · Axum（Web 直接运行；桌面端内嵌）    │
│  REST · SSE · Range 流媒体 · 令牌中间件 · CORS · SPA   │
└──────────────────────────┬───────────────────────────┘
                           ▼
┌──────────────────────────────────────────────────────┐
│  meridian-core · Rust 领域核心                        │
│  文件边界 · 标签/排序 · 查重 · 解析/下载状态机         │
│  SQLite（videos / parse_items / download_history…）   │
└──────────────┬───────────────────────┬───────────────┘
               ▼                       ▼
          yt-dlp 进程             ffmpeg / ffprobe
```

更详细的数据表、状态机、查重算法、安全边界与前端信息架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，接口清单见 [docs/API.md](docs/API.md)。

## 目录结构

```text
.
├─ crates/
│  ├─ meridian-core/          # 领域核心、SQLite、队列 worker、媒体工具封装
│  │  ├─ src/bin/meridian-fake-ytdlp.rs  # 可测试的 yt-dlp 替身（测试与确定性演示）
│  │  └─ tests/service_flow.rs
│  └─ meridian-server/        # Axum 服务、静态前端嵌入、HTTP 集成测试
├─ apps/
│  ├─ web/                    # React 19 前端（Vite 8、Tailwind CSS 4；components/ui、platform/shell、modules/media-vault）
│  └─ desktop/src-tauri/      # Tauri 2 桌面壳
├─ scripts/                   # 演示启动/播种、工具下载
├─ docs/                      # 架构、API、截图、测试/性能/审阅报告
├─ resources/bin/             # yt-dlp 发布件（由 setup-tools 下载，不入库）
└─ Meridian Space/            # 随项目提供的小型演示共享空间
```

## 快速开始

环境：Rust stable（1.85+，本机 1.98）、Node.js 24+、pnpm 12+；`ffmpeg` / `ffprobe`（Windows 可用 `winget install Gyan.FFmpeg`，macOS 可用 `brew install ffmpeg`）。

```powershell
# 1. 依赖
pnpm install
pnpm setup:tools                 # 下载 yt-dlp 发布件到 resources/bin/

# 2. 构建前端 + 服务端（二选一）
pnpm build                       # 等价于 pnpm build:web && pnpm build:server（release）
cargo build -p meridian-server   # 快速调试构建，配合 pnpm demo

# 3. 一键演示（重建 .dev/demo/data，启动 http://127.0.0.1:19002，自动播种演示内容）
pnpm demo
```

演示内容：6 条媒体档案、3 条可下载解析结果、1 条失败解析、3 条历史下载（含一条「下载文件不完整」的失败记录，复刻原会话的真实场景），以及带标签、作者关联的示例文件。截图均来自这份演示数据。

### 作为 Web 服务使用

```powershell
# 限制为本机访问
.\target\release\meridian-server.exe `
  --root "D:\你的共享目录" --data-dir "D:\meridian-data" --host 127.0.0.1

# 指定访问令牌后默认开启局域网共享，可用 --host 覆盖
.\target\release\meridian-server.exe `
  --root "D:\你的共享目录" --data-dir "D:\meridian-data" `
  --port 9001 --token "换成一串足够长的随机令牌"
```

未指定 `--host` 或 `MERIDIAN_HOST` 时，独立服务有访问令牌默认监听 `0.0.0.0`，无令牌仅监听 `127.0.0.1`。启动后终端会打印本机地址、局域网地址与工具就绪状态。默认端口为 **9001**；手机、平板或另一台电脑打开 `http://<本机局域网 IP>:9001`；如果设置了令牌，会先看到解锁页。**访问路径按来源区分**：来自本机回环地址（`127.0.0.1` / `::1`）的请求可浏览本机全部路径（点击文件页面包屑的「位置」浏览磁盘 / 根目录 / 个人目录）；来自其他网络地址的请求只能访问主共享目录（`--root`）以及通过设置页或环境变量 `MERIDIAN_SHARED_PATHS` 配置的远程可访问路径。演示或测试时 `--port 0` 可让系统分配空闲端口。

其他参数：`--parse-concurrency 1..8`、`--yt-dlp/--ffmpeg/--ffprobe <路径>`、`--cors-origin <origin>`、`--legacy-db <旧数据库>`；也支持环境变量 `MERIDIAN_ROOT`、`MERIDIAN_DATA_DIR`、`MERIDIAN_TOKEN`、`MERIDIAN_HOST`、`MERIDIAN_PORT`、`MERIDIAN_YTDLP`、`MERIDIAN_LUX`、`MERIDIAN_YOU_GET`、`MERIDIAN_YTDLP_PLUGIN_DIRS`（追加 extractor 插件目录，平台路径分隔符）、`MERIDIAN_SHARED_PATHS`（按平台路径分隔符追加远程可访问路径）、`MERIDIAN_LEGACY_DB`/`LANF_DB` 等。未提供 `--data-dir` 时默认使用当前用户的应用数据目录（Windows `%LOCALAPPDATA%\Meridian\data`，Unix `$XDG_DATA_HOME/meridian/data` 或 `~/.local/share/meridian/data`）。**数据目录必须位于共享根目录之外**：启动时会 canonicalize 两者并拒绝包含关系，避免 SQLite/WAL 出现在文件浏览器中；远程可访问路径同样不能包含数据目录。绑定 `0.0.0.0` 或非回环地址时若没有令牌，服务会直接拒绝启动。

Web/CLI 模式不支持在界面内切换主共享目录：设置页只读展示当前共享目录与数据目录，需要更换主共享目录时请通过 `--root <目录>`（或环境变量 `MERIDIAN_ROOT`）重新启动服务；但**本机访问设置页时**（loopback）可添加 / 移除「远程可访问路径」，修改立即生效并持久化到 SQLite。数据库、标签与档案保存在数据目录中，不受主共享目录切换影响。

### 前端热更新开发

```powershell
# 终端 A 只在本机 19001 启动开发后端
pnpm dev:server

# 终端 B 启动 Vite（1420，/api 代理到 19001）
pnpm dev:web
```

### 桌面端（Windows / macOS）

```powershell
pnpm dev:desktop                # Tauri 开发模式（Vite 1420 + 嵌入核心）
pnpm dev:vision                 # 独立视觉版开发模式（同样使用 Vite 1420）
pnpm build:desktop              # 平台安装包：Windows NSIS / macOS .app + .dmg
```

- `pnpm build:desktop` 使用 Tauri 默认目录，Windows 生成 `target\release\meridian-desktop.exe` 与 `target\release\bundle\nsis\` 下的安装包；用于分发时请使用下方 `pnpm package:release`，其输出目录、低完整性回退与签名规则不同。
- 桌面端共享目录启动优先级：`MERIDIAN_ROOT` 环境变量 > SQLite `settings.desktop_root_dir` 中保存的共享目录 > 旧版数据自动探测的共享根（若旧 `file_links`/下载记录指向的目录位于某个磁盘根且文件存在，例如 `E:\`）> 默认 `文档/Meridian Space`；数据库与配置位于 Tauri 应用数据目录（可用 `MERIDIAN_DATA_DIR` 覆盖）。显式设置无效的 `MERIDIAN_ROOT` 会启动失败；已保存目录不存在、不可读或包含数据目录时回退默认目录并在 stderr 记录 warning。自动探测到的旧共享根会写回 SQLite，之后可在设置中更改。
- **Windows 发布包位置**：请将可信发布包解压到普通用户可写、正常完整性的文件夹（例如“下载”或“文档”中的新文件夹），无需管理员权限。若 `meridian-desktop.exe` 位于 Windows 低完整性（Low Integrity）目录，启动会被明确拒绝并提示重新解压，不会修改权限或安全防护；诊断写入 `%LOCALAPPDATA%\com.meridian.workbench\meridian-startup.log`（可用 `MERIDIAN_STARTUP_LOG` 覆盖）。
- **旧版 `lan-files` 数据自动迁移**：启动时若尚未迁移，会只读打开旧数据库（优先 `MERIDIAN_LEGACY_DB`/`LANF_DB`/`--legacy-db`，其次 `文档/deepseek-harness/default-workspace/lan-files/data/lan-files.sqlite`、`文档/lan-files/data/lan-files.sqlite`、`桌面/lan-files/data/lan-files.sqlite`、`~/lan-files/data/lan-files.sqlite`）并把 `videos`、`parse_items`、`download_history`、`file_links`、`tags`、`file_tags`、`video_tags` 导入新库（解析记录 `done`→`ready`、旧 `info_json` 转为新 `ParsedInfo`、历史字段与来源 ID 映射、Video ID 若冲突按 `extractor+source_id` 查找/重映射）；整个过程只读旧库、保留旧数据库文件与原数据，重复启动不会重复导入（`schema_meta.legacy_lanf_import_v1` 标记），清除新库历史后也不会被旧库“复活”。演示脚本 `pnpm demo` 默认设置 `MERIDIAN_DISABLE_LEGACY_IMPORT=1` 不迁移。
- 应用内「设置与系统 → 共享空间」提供「更改共享目录…」：调用 Rust 原生文件夹选择器（`rfd 0.15`，Windows/Linux 在工作线程打开，macOS 通过主线程调度），校验所选目录（必须是可读目录、数据目录不得位于新共享目录内）后，在旧服务保持可用的情况下用同一数据目录与令牌启动新的 `AppService` 与 `127.0.0.1:0` 内嵌服务；成功后写入 SQLite `settings.desktop_root_dir`、替换运行时并关闭旧服务，前端自动刷新以重新读取新端口与令牌。任一步失败都会清理新对象、保留旧服务并提示错误；取消选择不报错。切换共享目录只改变文件浏览/下载根目录，SQLite、标签与档案数据保留在数据目录中；有未完成的任务时会拒绝切换。
- 桌面端下载设置里的「选择…」同样打开原生文件夹选择器，可选择**本机任意目录**：所选目录位于当前共享根内时自动换算为相对保存路径；位于共享根外时自动切换为该共享根并把保存目录设为根目录（保留数据并刷新界面）。因此不再只能看到默认 `Meridian Space/Downloads`；Web 模式仍使用共享根内的目录选择器。
- **局域网共享与动态授权设备**：设置页「共享空间」在桌面端提供「开启网络共享 / 关闭网络共享」按钮。默认开启并记住手动开关，内嵌服务额外监听 `0.0.0.0:9001`。共享采用「**一个设备一个令牌**」：SQLite `share_devices` 表保存每台授权设备的独立 64 位令牌、名称、创建时间与最近使用时间；旧版 `<data-dir>/share-devices.json` 与单个 `desktop-share-token` 首次启动会迁移进数据库（令牌设备成为「旧版共享设备（已迁移）」）并删除旧 JSON/令牌文件，已扫码记住的手机无需重新配对。设置页「共享与访问 → 授权设备」提供设备管理：添加设备、重命名、刷新令牌（旧令牌立即失效）、吊销（立即失去访问权限）、每个设备独立的配对二维码（编码 仅可使用一次的配对码，5 分钟内有效，多网卡/Tailscale 地址可切换）以及复制配对链接/设备令牌。LAN 服务端通过共享设备存储动态校验请求令牌（无需重启服务即生效；新设备与吊销立即生效），本机 WebView 回环仍使用每次启动随机令牌。关闭共享立即释放端口、恢复仅本机回环访问；切换共享目录时保持开启并自动重绑同一端口。首次开启若被 Windows 防火墙拦截，请允许专用网络访问。Web/CLI 模式仍通过 `--host 0.0.0.0 --port 9001 --token ...` 控制（统一令牌）。
- **媒体工具检测与下载**：设置页「媒体工具」始终可点击「检测三方工具版本」重新扫描环境变量、PATH、资源目录、WinGet 目录与 `<data-dir>/tools/bin` 并重新探测 yt-dlp / ffmpeg / ffprobe / lux / you-get 的版本（结果以版本号显示，无法取得版本时显示「版本未知」）；缺失时「下载缺失工具」或对应行下载按钮会自动下载并安装到 `<data-dir>/tools/bin`（yt-dlp 从 GitHub Releases 下载；Windows 的 ffmpeg/ffprobe 从 BtbN FFmpeg-Builds 压缩包解压安装），安装后立即启用（后台解析/下载 worker 无需重启即可使用新工具）并刷新界面与 `/api/system`。可通过环境变量 `MERIDIAN_YTDLP_DOWNLOAD_URL` / `MERIDIAN_FFMPEG_DOWNLOAD_URL` 覆盖下载地址；非 Windows 平台的一键 ffmpeg 安装暂不支持，请用系统包管理器安装。**可选备用解析引擎** lux（如 `scoop install lux` / `brew install lux`，或配置 `MERIDIAN_LUX`）与 you-get（`pip install you-get`，或配置 `MERIDIAN_YOU_GET`）不会被自动下载；安装后会在 yt-dlp 解析失败时自动回退。**规则扩展**：`<data-dir>/yt-dlp-plugins`（及 `MERIDIAN_YTDLP_PLUGIN_DIRS`）会作为 `--plugin-dirs` 传给解析与下载命令；插件包（`.zip` / `.whl` / `.egg`，根目录包含 `yt_dlp_plugins`）直接放入，或放入包含 `yt_dlp_plugins` 子目录的插件文件夹（不要把 `yt_dlp_plugins` 直接放在规则目录根下）；插件以本机权限执行，请只安装可信来源。图片图集多文件队列（如 gallery-dl）暂不在当前单文件下载模型内。
- 启动性能与子进程窗口：`yt-dlp`/`ffmpeg`/`ffprobe` 版本探测在后台执行，不阻塞窗口与 HTTP 服务就绪；所有由桌面 GUI 启动的媒体工具和探测进程在 Windows 上使用 `CREATE_NO_WINDOW`（不弹出 cmd 黑窗）。旧数据迁移只在首次启动执行一次。
- 桌面壳启动时在 `127.0.0.1` 的随机端口启动与 Web 相同的 Rust 服务，并默认生成 256-bit 随机访问令牌（只有显式设置 `MERIDIAN_TOKEN` 时才会使用指定值）；前端通过 `invoke("get_runtime")` 读取地址与令牌，初始化失败会显示启动错误而不会静默退回浏览器模式。
- `tauri.windows.conf.json` / `tauri.macos.conf.json` 分别把平台的 yt-dlp 发布件打进安装包。macOS 发布包启用下载且选择内置工具时，脚本会在缺少 `resources/bin/yt-dlp` 时执行 `pnpm setup:tools` 下载 `yt-dlp_macos` 并赋予可执行权限。
- **macOS 适配**：Tauri 平台配置自动合并 `tauri.macos.conf.json`（输出 `.app` + `.dmg`）；原生目录选择在主线程打开（`rfd`）；工具探测额外包含 `/opt/homebrew/bin`、`/usr/local/bin`、`/opt/local/bin`（Finder 启动的 GUI 不继承登录 shell PATH），应用包内 `Contents/Resources/bin/yt-dlp` 通过可执行文件祖先目录被发现；`yt-dlp` 缺失时仍可从设置页下载 `yt-dlp_macos`；`ffmpeg`/`ffprobe` 可通过 `brew install ffmpeg` 安装，Windows 之外的 ffmpeg 一键下载保持禁用并提示包管理器。macOS 构建需在 macOS 主机上执行（未在 Windows 主机交叉编译）。
- 本仓库在 Windows 上完成了编译、桌面自动化与实机验证（`target/release/meridian-desktop.exe` 能启动窗口并初始化内嵌回环服务与数据目录）。

### 按功能打包（Windows / macOS）

在项目根目录运行 `pnpm package:release`，Windows 也可双击 `scripts/package-release.cmd`。两个入口使用同一份中文菜单。选择方案、选择产物、核对输出后再开始。输入 `0` 可退出。菜单会显示本次选择对应的可复用命令。

| 方案 | 命令行参数 | 功能 |
| --- | --- | --- |
| 1. 全功能集成版（菜单默认） | `--preset all` | 标准工作台、完整视觉模块、Windows 上的 Everything 适配器，集成到同一个 Meridian |
| 2. 标准工作台 | `--preset standard` | 文件、下载、资料库、剪贴板、书架、视频 |
| 3. 轻量文件版 | `--preset lite` | 文件管理与共享 |
| 4. 影音工作台 | `--preset media` | 文件、下载、资料库、视频 |
| 5. 独立视觉训练版 | `--preset vision-full` | 标注、训练、识别 |
| 6. 独立视觉识别版 | `--preset vision-runtime` | 识别与联动 |
| 7. 自定义组合 | `--features <功能列表>` | 自选模块、视觉能力、运行库、下载工具和产物 |

自定义菜单接受编号或英文名，可用空格或逗号多选。如选择 `5 6`，再选产物 `3`，就会打包带文件管理、书架和视频的服务端。单选视觉生成独立应用。若要将视觉整合到主程序，选择文件管理和视觉即可。

```powershell
pnpm package:release --list
pnpm package:release --interactive --dry-run
pnpm package:release --preset all
pnpm package:release --preset vision-runtime --targets portable,installer
pnpm package:release --features files,books,videos,vision-inference --targets server --vision-runtime-dir .dev/vision/vision-runtime
```

预设默认生成便携桌面版。用 `--targets installer` 只生成安装包，`--targets full` 生成全部产物。直接传入参数会跳过菜单。持续集成和无终端的旧式无参调用保持标准工作台与全部产物。只预览时加 `--dry-run`，不构建、不发布、不清理。

Windows 预设需要原生视觉运行库时，优先使用 `.dev/vision/vision-runtime/` 中符合清单的文件。用 `--vision-runtime-dir <目录>` 指定其他来源，或用 `--external-runtime` 由运行环境提供。未找到默认目录时预设会提示运行库外置。外置包名称带 `no-runtime`，与内置包分开。Python 训练需要另配 Python 环境。Everything 需要另配软件及 SDK DLL。

日常使用从项目的 `release/` 打开程序。版本号保留在包名中，升级后仍从同一分类进入。

| 路径 | 用途 |
| --- | --- |
| `release/app/` | 全功能集成版和原有的标准完整包 |
| `release/vision/` | 独立视觉版各配置，训练和纯识别可并存 |
| `release/variants/` | 自选功能、集成视觉、精简单端等其他组合 |
| `.dev/<desktop、vision、server 或 demo>/` | 各开发入口的独立数据、共享目录和缓存 |
| `target/`、`apps/web/dist/` | 普通 Cargo 和前端编译产物 |
| `.scratch/package-target*/`、`.scratch/package-web/` | 打包专用缓存和前端产物 |

使用开发命令时无需退出已发布的程序。开发桌面使用随机回环端口，关闭局域网共享、历史库导入和剪贴板自动采集。开发 Web、桌面与独立视觉版共用 Vite 1420，三者一次启动一个。调试程序的默认数据库与正式版分开。请勿把 `target/` 或 `.scratch/` 下的可执行文件用作日常启动入口，构建与清理会改动这些目录。

```sh
# 仅文件与共享功能，生成一个桌面安装器
pnpm package:release --features files --targets installer

# 文件与视频浏览播放，只生成带 Web 界面的服务端
pnpm package:release --features videos --targets server

# 文件、资料库和书架，只生成带 Web 界面的服务端
pnpm package:release --features library,books --targets server

# 文件、剪贴板和解析下载，生成便携版，运行时再提供 yt-dlp
pnpm package:release --features clipboard,downloads --targets portable --no-ytdlp

# 保留全部功能，生成便携版和服务端，运行时另配 yt-dlp
pnpm package:release --preset all --targets portable,server --no-ytdlp

# 视觉单独打包，或把标注功能集成到文件工作台
pnpm package:release --preset vision-full
pnpm package:release --features files,vision-label --targets server,portable
```

`--features` 与 `--preset` 二选一。`--features all` 等价于 `--preset all`。旧写法 `--features full` 代表标准工作台，可追加 `vision-full` 或 `everything`。直接使用其他 `--features` 组合时默认生成全部产物，按需使用 `--vision-runtime-dir` 附带原生运行库。只选择 `vision` 或 `vision-*` 生成独立视觉版，其他组合自动包含 `files`。仅 Windows 支持 `everything`。

Windows 上也可以只给标准工作台增加 Everything 支持。

```sh
pnpm package:release --features full,everything --targets full
```

该开关只编译适配器，不会把 Everything 或其 DLL 打进发布包。运行环境还需满足上文“可选 Everything”的配置。

| 功能 | 包含内容 |
| --- | --- |
| `files` | 除独立 `vision` 外始终保留文件管理、标签、预览、共享与设置。只选此项可生成基础版。本机有 ffmpeg 时仍可生成本地视频缩略图。 |
| `downloads` | 链接解析、下载队列、查重、历史和媒体工具。关闭后不运行解析和下载任务，仍可从共享目录下载已有文件。 |
| `library` | 资料库、档案详情和目录扫描。可独立索引本地文件。 |
| `clipboard` | 剪贴板历史、桌面自动记录和跨设备共享。普通复制粘贴不依赖此模块。 |
| `books` | 书架、文档导入与阅读器。关闭时排除 PDF.js、Worker、字符映射和备用字体。 |
| `videos` | 独立视频首页 `/videos`、沉浸播放 `/watch?path=...`、继续观看与客户端收藏/历史。复用资料库内部索引；关闭后相关页面和接口不构建，沿用通用文件预览。 |
| `vision` | 本机视觉标注、训练与受控识别。单独选择为独立 `Meridian Vision` 产品，与其他功能同选时自动补入 `files`。保留原 Python 入口。 |
| `vision-label` / `vision-inference` / `vision-runtime` | 纯标注、带标注的 Rust ONNX 识别或精简识别端。均不需要 Python。 |
| `vision-train-rust` / `vision-train-python` / `vision-full` | 可选 Burn 训练、Python 训练或多后端独立版。外置模型和引擎配置见 [视觉组件](docs/VISION.md#选择训练和识别组件)。 |

| 产物 | Windows | macOS |
| --- | --- | --- |
| `server` | `meridian-server.exe` | `meridian-server` |
| `portable` | `meridian-desktop.exe` | `Meridian.app` |
| `installer` | NSIS `*-setup.exe` | `.dmg` |

- 启用 `downloads` 时默认内置 yt-dlp，缺少本机平台的工具时自动执行 `pnpm setup:tools`。加 `--no-ytdlp` 可以保留下载功能，运行时通过 PATH、`MERIDIAN_YTDLP` 或「设置 → 媒体工具」提供工具。未开启下载时自动跳过获取和打包。ffmpeg、ffprobe 始终由运行环境提供。
- 安装器与 macOS 应用自带所选资源，单独分发它们时不重复附带外部副本。服务端和 Windows 便携版共用一份 `resources/bin`。Windows 便携版解压后如有此目录，请与 EXE 一起保留。
- 前端和 Rust 使用同一组特性。脚本将前端写入 `.scratch/package-web/<功能组合>`，在 `.scratch/package-target`（签名构建使用 `package-target-signed`）编译，保留普通开发构建及运行中的程序。输出目录名为 `Meridian-<版本>-<平台>-<架构>[选项后缀]/` 并生成同名 ZIP；包内有 `release.json`、`使用说明.txt`、`README.md`、`LICENSE` 和 `SHA256SUMS.txt`。相同组合重新打包会替换该组合的输出。
- Windows 默认在项目的 `release/` 下发布。若项目路径带有低完整性标记，会使用项目内的 `release` 目录联接访问普通权限的 `../releases/meridian/current/`。两处看到的是同一份文件。脚本检查实际写入路径，拒绝覆盖已有的其他目录或联接。
- Windows 默认发布成功后，只清理同分类下更早稳定版本中同架构、功能、目标、签名状态和运行库模式的程序目录与配套 ZIP。发现进程占用、额外文件、链接或校验失败会保留旧包。项目和模型应放在程序包之外。显式指定 `--output-dir <目录>` 或使用 `--dry-run` 时不清理历史版本。
- Windows 默认生成未签名包，`release.json` 的 `signing` 为 `unsigned`，脚本会核对可执行文件与安装包确实未带签名。仅在显式传入 `--sign-windows` 时签名：证书指纹必须是 40 位 SHA1 十六进制值，只从环境变量 `MERIDIAN_WINDOWS_CERT_THUMBPRINT` 读取；证书须存在于 `Cert:\CurrentUser\My` 且带私钥，系统需有 Windows SDK `signtool.exe`（或通过 `TAURI_WINDOWS_SIGNTOOL_PATH` 指定）。签名采用 SHA256 与时间戳（默认 `http://timestamp.digicert.com`，可用 `MERIDIAN_WINDOWS_TIMESTAMP_URL` 改为其他 HTTP(S) 地址），构建后验证服务端、便携版和安装包；不会自动申请或安装证书。签名可改善分发信任，但不保证 SmartScreen 提示一定消失。完整检查与发布流程见 [docs/WINDOWS_RELEASE.md](docs/WINDOWS_RELEASE.md)。
- `--skip-install` 跳过依赖安装，`--run-tests` 在发布构建前测试所选 Rust 特性。用 `pnpm test:package` 检查独立 `vision`、集成组合与 `everything` 叠加规则，`pnpm test:package:web` 验证全部 64 种前端组合，`pnpm test:all` 测试完整默认配置。对含服务端的包，解压后可执行 `node scripts/check-server-package.mjs "<解压出的包目录>"`，检查哈希、内嵌资源和接口，测试使用临时数据及随机回环端口。
- 兼容 `--skip-server` 和 `--skip-desktop`。Windows 仍可双击 `scripts/package-release.cmd` 或运行 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package-release.ps1 -Features files,clipboard -Targets portable -SkipInstall`，支持 `-NoYtDlp`、`-RunTests` 和 `-DryRun`。
- macOS 需在装有 Xcode Command Line Tools、Rust 和 Node/pnpm 的 Mac 上运行，也可使用 `pnpm package:release:mac` 加相同参数。正式分发可通过 Tauri 配置 Apple 签名和公证。

### 清理非依赖构建数据

`target` 中反复编译积累的增量缓存和 `.scratch` 临时测试数据可能达到上百 GB。清理脚本默认只删除可再生的非依赖数据，**保留 `target/*/deps`、`target/*/build`、`.scratch/package-target*`（打包依赖缓存）、`node_modules` 与 Cargo/Rustup 缓存**，不会删除共享目录、应用数据库或配置：

```sh
# 清理增量缓存、.scratch 临时数据和前端构建产物
pnpm clean:artifacts

# 只预览将删除的路径与大小，不实际删除
pnpm clean:artifacts -- --dry-run

# 兼容旧参数。所有清理方式均保留 release/、旧 dist/ 和 .dev/ 数据
pnpm clean:artifacts -- --keep-releases

# 连 target 全部编译缓存和 .scratch/package-target* 一起清理（下次构建需全量编译）
pnpm clean:artifacts -- --all
# 或 pnpm clean:all
```

## 配置与存储

| 项目 | 位置 / 行为 |
| --- | --- |
| SQLite | `<data-dir>/meridian.sqlite`（WAL 模式，旁边有 `-wal` / `-shm`） |
| 访问作用域 | 请求按来源自动分级：本机 loopback 请求为 `local`，可访问本机全部路径（绝对路径直接解析，`@locations` 列出主共享目录、额外共享路径、本机磁盘 / 根目录与个人目录）；其他网络地址为 `remote`，只能访问主共享根目录（旧相对路径）和 `@root/<id>/...` 形式的远程可访问路径，拒绝本机绝对路径。相对路径仍严格规范化并拒绝 `..`、盘符、冒号、NUL 与符号链接逃逸；远程路径经 canonical 边界校验 |
| 远程可访问路径 | 额外允许其他网络环境访问的本机目录列表，保存在 SQLite `remote_roots` 表（`id, name, path, created_at, updated_at`）；旧版 `settings.remote_roots` JSON 值首次启动自动迁移进表并删除旧键；仅本机请求可通过 `PATCH /api/settings` 修改（远程请求 403），修改后 LAN/共享服务立即生效；桌面端设置「共享空间」支持原生文件夹选择器添加与移除，Web 本地模式可输入绝对路径；`MERIDIAN_SHARED_PATHS` 环境变量可在启动时追加；路径不能包含或位于 Meridian 数据目录内 |
| 下载目录 | 共享根目录内的相对路径（正斜杠存储），**允许共享根目录本身（空字符串）且不限制层级深度（不再限制 8 层）**；不存在时按组件逐级创建并检查边界；仍拒绝绝对路径、`..`、盘符 / 冒号、控制字符与 Windows 保留名等，校验规则前后端一致 |
| 浏览器偏好 | `meridian.preferences.v1`（主题，默认 `system`；文件路径、排序、视图、侧栏折叠、下载设置）；同时写入 `lanf.browser.path` 与 cookie `lanf_sort` 兼容原会话习惯；下载设置另写 `lanf.dl.settings.v1` |
| 解锁记忆 | `meridian.access_token`（勾选记住此设备时写 localStorage，`meridian.remember_device=1`）或 `meridian.access_token_session`（不记住时仅 sessionStorage）；扫码 `#meridian-pair=` 后由服务端验证一次性配对码，设备凭据保留在该站点本地存储，旧链接仍兼容 |
| 桌面端配置 | 全部状态存入 `<data-dir>/meridian.sqlite`：共享目录保存在 `settings.desktop_root_dir`；授权设备保存在 `share_devices` 表（一设备一令牌，含名称、创建/最近使用时间）；旧版 `<data-dir>/desktop-config.json`、`share-devices.json`、`desktop-share-token` 首次启动自动迁移入库并删除旧文件，不再写入任何 JSON 配置文件；`<data-dir>/tools/bin/`（设置页「下载缺失工具」安装的 yt-dlp / ffmpeg / ffprobe，探测优先于系统 PATH）；`<data-dir>/yt-dlp-plugins/`（受控 yt-dlp 插件目录，启动时自动创建）；`<data-dir>/thumb-cache/` 保存本地视频抽帧与远程封面缓存；启动按 `MERIDIAN_ROOT` > 已保存 `desktop_root_dir` > 默认 `文档/Meridian Space` 选择共享目录；已保存目录不存在/不可读/包含数据目录时回退默认并记录 warning，不删除配置；首次使用默认目录且为空时写入欢迎说明并创建 `Downloads/` |
| 解析引擎与插件 | 解析顺序：yt-dlp（传 `--plugin-dirs <data-dir>/yt-dlp-plugins` 与环境追加目录）→ 若失败且可用则 Lux（`lux -j`）→ You-Get（`you-get --json`）；下载按解析结果的 `engine` 分派（yt-dlp / lux / you-get），legacy 记录默认 `yt-dlp`；Lux/You-Get 使用私有临时目录下载后由统一流程完成重封装、校验、重命名与资料库关联；`videos.metadata_json` 保存原始引擎 JSON。插件目录结构：规则目录下的 `.zip` / `.whl` / `.egg` 包，或包含 `yt_dlp_plugins` 子目录的文件夹 |
| 旧版数据迁移 | 首次启动只读扫描并导入旧 `lan-files.sqlite`（`videos` / `parse_items` / `download_history` / `file_links` / `tags` / `file_tags` / `video_tags`）；旧文件相对路径按旧共享根解析，桌面端无保存配置时可自动探测并采用旧磁盘根（如 `E:\`）；迁移完成后写入 `schema_meta.legacy_lanf_import_v1`，不删除旧数据库 |
| 服务默认设置 | `max_concurrent_downloads` / `default_download_dir` 存在 SQLite `settings` 表，由 `PATCH /api/settings` 更新并立即唤醒调度器；`default_download_dir` 允许 `""`（共享根）与任意深度相对路径；下载页与设置页共用表单，主机显式保存时核对原默认值 |
| 剪贴板 | SQLite `clipboard_items` 保存本机历史与共享状态（`shared` / `pinned` 均为表列）；`settings` 表键 `clipboard_sharing_enabled`（默认 `true`）、`clipboard_share_captures`（默认 `false`）、`clipboard_auto_capture`（Mac 桌面端未设置时默认关闭，已保存的选择优先）、`clipboard_max_items`（默认 200）、`clipboard_retention_days`（默认 30，0 为不清理）；单条文本上限 64 KB，换行统一为 `\n`；开启后，Mac 端先检查剪贴板变化计数，变化后才读取文本；内容不写日志；写入时发布 SSE `clipboard` 事件 |
| 媒体来源与索引 | 本机按工作区保存最多 32 个共享目录来源，默认界面范围为仅视频；查询只读 SQLite 快照，扫描只由明确操作启动。手动更新与原生监听按来源范围增量写入，监听异常退化为待重扫并保留旧索引，支持暂停、取消、清除当前索引与手动压缩整个数据库。 |
| 访问令牌 | 除 `/api/health` 与静态前端外，设置 `--token` 后其余 JSON API 与所有写请求需要 `Authorization: Bearer` 或 `X-Meridian-Token`；`?token=` 仅允许只读媒体/事件 `GET /api/files/raw`、`GET /api/events`（供 `<video>/<img>/<iframe>/EventSource`）。桌面端默认启用随机令牌；显式 `MERIDIAN_TOKEN` 可覆盖 |
| 错误响应 | 领域错误与 HTTP 提取器错误（缺少/非法查询参数、畸形 JSON）统一为 `{code,message,details}` JSON；500 只返回通用 `internal_error` 文案，数据库/IO 细节仅写服务端日志 |

## 使用导览

一级导航为「媒体工作台」（文件 / 视频 / 下载 / 资料库，按启用模块显示）与「平台」（设置与系统），移动端底栏按模块和权限动态展示，最多 5 项；`Ctrl/⌘ K` 可在任意页面打开命令面板（跳转页面、递归搜索文件并直接播放视频或预览、前往下载、切换主题、复制局域网地址）。

启用 `videos` 时，文件、资料库、下载历史和命令面板中的视频打开 / 直接播放统一进入 `/watch`，视频首页为 `/videos`；关闭时仍按下文各条使用通用预览。

1. **文件（默认 `/`）**：本机访问时可访问整台机器的全部路径：点击面包屑中的「位置」进入 `@locations` 页，可看到主共享目录、额外共享路径、本机磁盘（Windows）或根目录 / 个人目录（macOS / Linux），点击即可浏览；也可在地址栏路径参数中直接使用绝对路径。其他网络设备打开时只看到主共享目录与管理员配置的远程可访问路径。**共享目录内支持增删改**：页面右上「上传文件」「新建文件夹」「新建文本」；文件 / 文件夹行菜单提供「重命名」「删除」，文本文件还提供「编辑文本」（打开文本编辑对话框，支持 UTF-8，≤2MB）；上传默认不覆盖同名文件，删除文件夹会提示递归删除；共享根目录本身以及本机浏览的共享根之外路径保持只读。点击文件夹进入，点击可预览文件在弹层中查看（图片 / 视频 / 音频 / PDF / 文本，视频可拖动、文本限 1.3MB 前缀），其他文件点击即下载。预览使用 `?preview=` 写入历史，关闭或浏览器返回都会回到目录；`←/→` 或顶部醒目的「上一项 / 下一项」按钮可在同目录可预览项间切换；预览顶部「视频详情 / 文件详情」可打开对应详情抽屉（叠加在播放层上，关闭抽屉后继续预览）。每个非文件夹文件的操作区都有详情小按钮（网格中亦在菜单内）：关联了资料库档案的视频打开资料库同一详情抽屉，其他文件打开统一的文件详情抽屉。列表视图表头可点击「名称 / 大小 / 修改时间」切换升 / 降序（或使用排序下拉）；工具条支持搜索、标签与作者筛选；搜索结果显示路径并可点击进入对应目录，标签 / 作者胶囊点击会进入所在目录并应用筛选。文件行提供详情、标签、下载、复制链接与更多菜单（复制路径 / 编辑文本 / 重命名 / 删除）；网格视图展示图片缩略图与视频首帧。文件页描述会标明「本机可访问全部路径」或「仅可访问管理员配置的共享路径」。切换页面再回到文件会回到上次目录，旧 `/files?...` 链接会重定向到 `/?...`。
2. **下载（`/downloads`）** 在输入框中粘贴链接，或从共享记录中手动选择。核对域名和数量后加入队列，按站点名额与入队顺序并行解析；解析结果卡片显示封面、元数据、格式选择、保存文件名预览、事件驱动查重状态与下载按钮；点击「下载此视频」→ 若有重复，弹窗列出已有文件 / 队列同源任务与理由，确认后才入队。右上「下载设置」Popover 与设置页共用同一份表单（保存目录、同时下载数、分片线程）；桌面端「选择…」直接打开系统文件夹选择器，可选本机任意目录（共享根外的目录会自动切换为新的共享目录并作为保存目录），Web 模式使用共享根目录树（支持根目录本身、任意深度已有目录与手动输入尚不存在的新目录，按后端一致规则校验）；下载队列实时显示进度、速度、ETA、阶段、排队位置与保存目录，可取消。
3. **历史队列**：Tab 切换当前 / 历史；历史解析显示关联下载状态；历史下载支持打开文件 / 所在目录 / 重试（失败 / 取消）与单条移除，支持分页（每页 30 条）与清空；清空或移除历史不影响磁盘文件和资料库档案。
4. **资料库（`/library`）**：默认先显示「媒体分类」首页（全部 / 视频 / 图片 / 音频 / 其他及数量），点击进入对应分类列表，可返回分类首页或直接切换分类；页面读取索引快照，不自动扫描。本机可进入 `/settings#media-sources` 选择共享目录并点击「保存并扫描」或「立即扫描」；未配置时右上角「扫描目录」仍可手动扫描现有共享范围，配置后按已保存来源和收录范围扫描。目录文件按扩展名自动归入视频 / 图片 / 音频 / 其他，卡片标记「目录文件」并显示所在目录、大小与修改时间，详情抽屉显示文件路径，支持预览 / 直接播放、下载与打开所在目录，可通过来源筛选「本地文件」只看扫描文件；已关联档案的文件不会被重复列为目录文件。列表支持搜索标题 / 作者 / 简介 / 文件名 / 路径、按作者 / 来源筛选与分页；有关联可预览本地文件的卡片右上角可直接「播放」，详情抽屉底部与文件行也可「直接播放」，播放期间保持 `/library` 路径与 `category` 参数，关闭预览回到原来的分类 / 筛选状态；预览顶部「视频详情」打开同一份资料详情抽屉并叠加在播放器上，关闭抽屉后可继续播放；点击档案卡片打开详情抽屉（桌面右侧、移动端底部 Sheet），可查看媒体分类、完整简介、来源链接、格式数量与元数据、关联本地文件（存在状态 / 大小、直接播放或所在目录），并执行重新解析、下载（跳转下载页预填链接）与复制原链接。
5. **剪贴板（`/clipboard`）**：顶栏剪贴板按钮随时打开快速剪贴板面板，支持搜索、点击条目复制、含链接条目一键解析；完整页面支持自动记录（桌面端后台监听）、手动添加文本/链接、保存本机剪贴板、按内容搜索、置顶、共享/取消共享、删除与清空；开启共享后其他授权设备可读取共享条目并提交内容（来源设备名会显示在条目上）；设置「共享与访问 → 剪贴板」可配置自动记录、共享开关、最多保存条数、保留天数与清空历史（远程只读）。
6. **设置与系统（`/settings`，旧 `/tools` 重定向到 `#tools`）**：桌面侧栏左下角常驻入口；左侧分组子菜单（通用：外观 / 下载默认值；共享与访问：共享空间 / 授权设备 / 剪贴板；媒体与工具：媒体来源 / 搜索与索引 / 媒体工具），右侧每次只显示当前分区。**媒体来源**（`/settings#media-sources`，仅启用资料库或视频时的本机访问可见）提供共享文件夹选择、仅视频/常用媒体/所有文件、递归与手动/监听、保存与保存并扫描、扫描进度/暂停/继续/取消，以及需二次确认的清除当前索引和压缩整个库；远端只读浏览索引，不显示入口。**搜索与索引**（`/settings#file-index`，仅本机可见）提供独立文件索引的目录/磁盘选择、类型筛选、盘符二次确认、临时/持久与监听、暂停/恢复/取消/清除、默认搜索引擎和手动“统计封面缓存”。外观（默认跟随系统，可切换跟随系统 / 浅色 / 深色）；下载默认值（复用共享表单）；共享空间（共享根目录、更改共享目录原生选择器、**远程可访问路径列表与添加 / 移除 / 桌面原生选择器**（远程访问时只读）、数据目录、服务地址、局域网地址与桌面端「开启/关闭网络共享」按钮、访问授权状态与跳转授权设备按钮）；授权设备（一设备一令牌：添加、重命名、刷新令牌、吊销、独立二维码/配对链接/令牌、二维码地址切换）；剪贴板（自动记录、共享开关、条数/保留策略、清空）；媒体工具（yt-dlp / ffmpeg / ffprobe 与可选备用引擎 lux / you-get 状态、版本、路径、复制路径、「检测三方工具版本」与一键下载缺失必需工具；**解析规则扩展**区展示 `<data-dir>/yt-dlp-plugins`、已发现插件与桌面端「打开规则目录」按钮）。顶栏主题菜单也可切换外观。

更细的重复判定规则与完整性校验阈值见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 测试与质量

```powershell
cargo test -p meridian-core                # 含单元、可靠性和业务流测试（SQLite 存储：share_devices/remote_roots/desktop_root_dir 与旧 JSON 迁移、文件增删改作用域/重命名/文本读写/上传覆盖/根目录保护、资料库目录扫描与负 ID 详情、剪贴板历史/共享作用域/设置约束、访问作用域/绝对路径与远程共享根解析、yt-dlp 插件目录、Lux/You-Get 备用解析下载、旧 lan-files 导入/根探测、fMP4 检测与重封装、本地抽帧/远程封面代理解析、资料库分类、工具 zip 解压、并发标签上限/设置、取消孙进程树、已有成品保留、重启恢复等）
cargo test -p meridian-desktop             # 12 桌面端测试（配置/根探测/切换回滚/原生目录相对路径/网络共享开关）
cargo test -p meridian-server --test http_api  # HTTP：令牌/查询令牌限制、CORS、Range、穿越、统一 JSON 错误、文件增删改/上传/文本读写与写权限、资料库目录扫描/负 ID 详情、查重 409、历史、SSE、剪贴板
cargo test -p meridian-server --lib        # Range / Content-Disposition 单测
pnpm typecheck:web                         # TypeScript 严格类型检查
pnpm build:web                             # 生产构建
```

> 运行 HTTP 集成测试前如尚未构建过 fake 工具，请先执行 `cargo build -p meridian-core --bin meridian-fake-ytdlp`（`cargo test --workspace --exclude meridian-desktop` 会自动构建）。

Phase 2 复核时已重新执行并通过：`pnpm install`、`pnpm typecheck:web`（0 错误）、`pnpm build:web`（路由懒加载分包生效：FilesPage / DownloadsPage / LibraryPage / SettingsPage 各自独立 chunk）、`cargo test --workspace --exclude meridian-desktop`（全部通过）、`cargo check -p meridian-desktop`。实机走查覆盖桌面 1440×960 与移动 390×844 的浅色 / 深色、文件搜索路径 / 表头排序 / 预览返回与左右切换 / 复制链接、下载多链接解析 / 格式选择 / 事件驱动查重（无 3.5s 轮询）/ 队列取消 / 历史分页 / 目录选择（根目录、深层目录、手动新目录）、资料库详情与本地文件、设置四段 / 主题切换、401 解锁与 Tauri 占位分支，截图见上。

Phase 3 实现并自测：桌面端原生目录选择（`rfd 0.15.4`）、持久化共享目录与启动优先级、运行时切换与失败回滚（`DesktopState` 可在运行时替换内嵌服务/核心服务；共享目录现保存于 SQLite `settings.desktop_root_dir`，原 `desktop-config.json` 自动迁移后删除）；`meridian-desktop` 现有 12 项配置/校验/切换回滚/保存目录相对化/网络共享开关测试（含真实内嵌服务切换与 `/api/health` 检查、旧端口关闭、配置写入失败回滚、取消/同目录/数据目录落入新根拒绝、LAN 共享开关与根切换重绑、一设备一令牌鉴权/轮换/吊销）；`cargo test --workspace --exclude meridian-desktop`（81 项：46 单元 + 21 业务流 + 4 服务端单测 + 10 HTTP）、`cargo clippy --workspace --all-targets --exclude meridian-desktop -- -D warnings`、`cargo check -p meridian-desktop`、`cargo test -p meridian-desktop`（12 项）、`pnpm typecheck:web`、`pnpm build:web`、`pnpm build:desktop`（使用 Tauri 默认输出目录）均通过。Windows 实机通过 WebView2 CDP 校验了 release 桌面端按已保存共享目录启动（`/api/system` 的 `shareRoot` 为保存目录）、设置页按钮启用且无占位文案、原生文件夹选择器成功打开并在取消后返回 `cancelled`、界面不报错且保持当前页；成功切换 UI 刷新与 macOS 主线程分支由代码/集成测试覆盖，未在实机系统弹窗中自动选择目录。

后续修复轮次（旧数据迁移 / 任意目录 / 启动 / 图标）已实机验收：桌面端使用临时数据目录首次启动 0.6–0.8 秒内持久化共享目录设置并自动采用旧共享根 `E:\`，只读导入真实旧库 17 条档案、6 条解析历史、6 条下载历史与 15 条文件关联；WebView2 CDP 确认文件页显示 `E:\`（不显示 `\\?\` 前缀，也不列出 `$RECYCLE.BIN` / `.git` / `node_modules` 等系统/仓库隐藏项）、资料库显示“共 17 条档案”、下载设置 Popover 显示桌面端“可选择本机任意目录”提示；新黑白图标已生成到 `apps/desktop/src-tauri/icons` 并替换网页 `favicon.svg` 与启动屏标识；子进程控制台窗口已隐藏，工具版本改为后台探测，不再阻塞启动。

设置与授权 / 资料库分类 / 工具下载轮次已实机验收：WebView2 CDP 确认「设置与系统」位于侧栏底部且不随主导航滚动、设置页分组子菜单（通用 / 共享与访问 / 媒体与工具）每次仅显示一个分区；旧版 `desktop-share-token` 自动迁移为可管理设备（旧令牌继续可用），界面可添加设备、重命名、刷新令牌与确认吊销，LAN 端无令牌 401、设备令牌 200、刷新/吊销后旧令牌立即 401，且每个设备可生成独立二维码；资料库首页先显示全部 / 视频 / 图片 / 音频 / 其他分类卡片，旧库回填后分类计数与筛选正确（视频分类列表不含图片档案）；媒体工具页可手动检测，在清空 PATH 且隐藏内置工具/WinGet 的隔离环境中通过本地下载源点击「下载缺失工具」，yt-dlp / ffmpeg / ffprobe 均下载到 `<data-dir>/tools/bin` 并立即就绪，无需重启服务。

文件系统作用域扩充与 macOS 打包轮次已验收：本机 loopback 文件页可通过「位置」进入 `@locations` 列出主共享空间、本机磁盘（实测 C:/D:/E:）与个人目录，并可进入 `C:/` 等主共享根之外的绝对路径；设置「共享空间」可通过目录输入添加远程可访问路径并持久化到 SQLite；启用局域网共享并使用设备令牌从实际局域网 IP 访问时，`/api/system` 返回 `localAccess=false`，`@locations` 仅返回主共享目录与 `@root/<id>`，本机绝对路径返回 403，配置路径可正常列目录/读取，且远程 PATCH 共享路径返回 403；`@locations` 本地响应、绝对路径读写与远程作用域均纳入 Rust 集成测试。macOS 侧已补充 Homebrew/MacPorts 工具探测路径、适配说明与 `scripts/package-release-macos.sh`（Git Bash `bash -n` 语法检查通过）；macOS 二进制/DMG 仍需在 macOS 主机上执行该脚本生成。

多引擎与规则扩展轮次已验收：核心单元/业务流程测试覆盖 Lux 与 You-Get JSON 格式规范化、来源 ID 推导与媒体分类，以及使用确定性假引擎完成「yt-dlp 失败 → Lux/You-Get 回退解析 → 对应引擎下载 → 最终文件归档」全链路；创建受控插件目录中的假插件后，`detect_tools` 能列出插件并将 `--plugin-dirs <data-dir>/yt-dlp-plugins` 传给解析命令。设置页媒体工具现显示 yt-dlp / ffmpeg / ffprobe / lux / you-get 版本（缺失的可选引擎标记为「可选」），「检测三方工具版本」toast 显示各工具版本摘要，并提供规则目录展示、插件列表与本机打开目录入口。图集多文件下载（gallery-dl 类）仍不在当前单文件任务模型内。

资料库播放与详情抽屉轮次已验收（WebView2 CDP + 演示数据）：资料库卡片「播放」与详情抽屉「直接播放」均在 `/library` 路由内打开预览，URL 保留 `category` 并在关闭后恢复原分类（不跳转文件页）；预览顶部「上一项 / 下一项」为带边框与文字标签的醒目按钮，切换会更新预览路径，点击「视频详情」打开与资料库相同的详情抽屉并叠加在播放器上方，关闭抽屉后播放器仍在且可继续播放；文件页列表中链接了资料库档案的视频通过行内详情小按钮打开同一份资料详情抽屉并可直接播放，非视频文本文件通过详情按钮与预览顶部「文件详情」均可打开统一的文件详情抽屉（元数据、路径、标签与预览 / 下载 / 复制操作），同样叠加在预览层上；`GET /api/library/{id}` 已由 HTTP 集成测试覆盖（含 404/400）。实机走查无控制台错误。

剪贴板子系统首轮已验收：核心与 HTTP 测试覆盖本机历史去重/大小限制/搜索/置顶/删除/清空、自动采集开关、保留条数与天数设置、共享开关与权限隔离、远程读写仅限共享条目且写入强制带来源设备、远程修改/删除/清空/改设置被拒绝、剪贴板接口必须使用请求头令牌且 query token 被 401 拒绝；桌面端新增 `write_clipboard_text` 并在后台轮询系统剪贴板文本自动记录（可在设置页关闭）；前端新增 `/clipboard` 页面、顶栏快速剪贴板面板、设置「剪贴板」分区及下载页共享剪贴板解析回退。WebView2 CDP 实机验收覆盖桌面自动采集、手动添加文本/链接、搜索过滤、快速面板复制、设置页共享与自动采集开关、共享条目；并启用真实局域网共享与设备令牌验证远程设备只能读取共享条目、提交内容强制共享且带来源设备名、修改设置/条目返回 403，实机走查无控制台错误。

文件增删改与资料库目录扫描轮次已验收：核心与 HTTP 测试覆盖共享根/已配置共享路径内的文件夹创建、文件上传（默认冲突 409、覆盖更新）、UTF-8 文本创建/读取/覆盖与大小限制、重命名保留标签/关联、单文件及递归文件夹删除、删除/重命名共享根目录被拒绝、本机 shared 根之外绝对路径与远程越界路径写操作 403、上传/写操作必须请求头令牌且 query token 401；当轮资料库测试覆盖手动扫描、媒体/其他分类、负 ID 详情、按「本地文件」来源筛选、跳过已关联档案与 `[source-id]` 文件、文件增删改后的索引更新。使用 release 服务端 + 构建后前端做浏览器实机验收：文件页新建文件夹/新建文本/多文件上传/编辑文本/重命名/删除文件与文件夹均生效并即时刷新列表，资料库手动「扫描目录」正确统计视频/图片/其他条目，扫描条目卡片、负 ID 详情抽屉与图片预览正常，修复了浏览器上传时同步清空 `input.value` 导致 `FileList` 失效的问题；验收无页面异常（无效测试 MP4 的封面请求 400 属预期降级）。

存储统一入库轮次已验收：新增 SQLite `share_devices` 表（授权设备/令牌/最近使用时间）与 `remote_roots` 表（额外共享路径），桌面共享目录写入 `settings.desktop_root_dir`，剪贴板 `shared`/`pinned` 列与共享开关设置原本即在 SQLite；`desktop-config.json`、`share-devices.json` 不再写入，`settings.remote_roots` JSON 值不再写入，旧文件/旧 JSON 值首次启动自动迁移入库并从磁盘/设置表删除。核心单元与业务流测试覆盖 SQLite 往返、旧 JSON/旧令牌迁移与清理、远程路径表存储和旧设置迁移；桌面端 12 项测试覆盖配置迁移、切换失败回滚与设备管理。

已完成的验证包括：真实 yt-dlp 2026.12.12 解析并下载本地 HTTP MP4；真实 ffmpeg/ffprobe 9.1 在端到端流程中识别截断文件（实际可读约 2.5 秒 / 解析 6.5 秒）并归档为失败，把输入换成完整素材后带重复确认重试成功生成 ` (2).mp4`（见 [docs/evidence/e2e/LEAD-E2E.md](docs/evidence/e2e/LEAD-E2E.md)）；修复后的 Rust 测试 `cargo test --workspace --exclude meridian-desktop -- --test-threads=1` **34 项全过**（core 17 单元 + 11 业务流、server 2 单测 + 4 HTTP 集成；0 失败、0 编译警告）；`pnpm typecheck:web`、`pnpm build:web`、`pnpm build:desktop` 通过，NSIS 安装包已产出；`pnpm demo`（等价 `node scripts/demo.mjs`）实测启动 release 服务并播种 6 档案/3 待下载/3 历史下载/8 标签；最终 Playwright 走查确认文本预览请求返回 `206 Partial Content`（受限 Range）、重复弹窗更新为不覆盖文案、历史 Tab 3+3 行、移动端 390×844 搜索标签点击生效；Chromium 1440×960 与 390×844 的其余界面流（总览、解析、空状态、深色模式、目录选择等）在开发阶段已截图记录。

独立子代理完成了三份报告（保留它们测试/审阅时点的原始结论，并在末尾追加由 lead 编写、经再次测试的修复与复核状态）：

- [docs/QA-REPORT.md](docs/QA-REPORT.md)
- [docs/PERFORMANCE-REPORT.md](docs/PERFORMANCE-REPORT.md)
- [docs/REVIEW-REPORT.md](docs/REVIEW-REPORT.md)

测试子代理运行环境在首次构建时因 8787 调试进程占用 `target/debug/meridian-server.exe` 而改用隔离 `CARGO_TARGET_DIR=.scratch/qa-target`；原始日志与脚本已复制到 [docs/evidence/](docs/evidence/)（含 `qa/logs`、`qa/scripts`、`perf`、`review`、`e2e`），因此不依赖被忽略的 `.scratch/` 即可查看。

## 已知边界

- 默认只支持单个视频链接；播放列表会被明确拒绝。
- 需要登录 Cookie 的站点（如部分 B 站高清内容）暂未做 Cookie 导入。
- 下载队列保存在 SQLite，断点保存在原共享目录。跨平台移动、手动清理断点或切换到不同数据目录会影响恢复。解析中的任务遇到重启仍需手动重试。
- 标签按相对路径定位；手工移动 / 重命名文件后，旧标签不会自动跟随；作者关联可通过 `file_links` 或文件名里的 `[来源ID]` 找回。
- 重复检测在下载前基于来源 ID 与元数据，不假装是内容哈希；低置信提示需人工确认。
- 访问令牌没有速率限制/锁定；`yt-dlp` 解析意味着服务端会代持令牌者访问任意 http(s) 地址（可能触及回环/内网），只应在受信本机或局域网使用，不要把令牌给不可信用户。
- 桌面端原生目录选择器依赖 `rfd 0.15`（不经过 Tauri dialog 插件，因此无需额外 capability）：Windows/Linux 在阻塞线程池打开，macOS 通过 `run_on_main_thread` 在主线程打开（当前 Windows 主机未交叉编译/实机验证 macOS 分支）。从 WebView 发起的切换无法替代用户点击系统弹窗；若目录缺少可读权限、数据目录位于新共享目录内等情况会明确报错并保留旧服务。切换共享目录会关闭旧内嵌服务，旧服务上正在进行的解析/下载会被中断并可在历史中重试；Web/CLI 仍通过 `--root` 或 `MERIDIAN_ROOT` 指定共享目录。
- 旧版 `lan-files` 数据迁移只导入 `videos` / `parse_items` / `download_history` / `file_links` / `tags` / `file_tags` / `video_tags`：旧解析 `info_json` 会转换为当前 `ParsedInfo`（格式列表保留展示信息，重试下载仍使用原 `format_id`/`best`），旧下载历史缺失的 `file_size` 保持为空；旧 `file_links` 的相对路径按当前共享根解析，若旧文件所在磁盘根自动探测失败，可在设置中手动切换共享目录到旧根目录后恢复“打开文件/所在目录”。迁移只执行一次并写入 `schema_meta` 标记，不删除旧数据库，也不会在清空新库历史后复活旧记录。
- 桌面端「选择…」保存目录使用原生文件夹选择器；共享根之外的目录会触发一次共享根切换（有未完成任务时会拒绝切换）。Web 模式无法访问服务器文件系统，只能使用共享根内目录/手动相对路径或通过启动参数 `--root` 更换。
- 下载页「分片并发线程」偏好仅保存在浏览器本地，服务端设置只有保存目录与同时下载数；下载启动时仍会携带所选线程数。
- 查重失效依赖 SSE 事件与队列状态变化；若代理缓冲 SSE，则依赖解析 / 下载队列轮询兜底以及提交时服务端强制 409 重新校验。
- 根外**目录连接（junction）**的拒绝已动态验证；本机当前账户无权创建文件符号链接，文件 symlink 分支仅有源码级 `canonicalize + starts_with(root)` 保证，留待具备权限的 CI 环境补测。
- 性能报告中的历史问题（全库富化、`probe_cache` 无上限、静态资源未压缩、单 JS chunk 过大）已分别在 Phase 1（按路径集合富化、有界 LRU、gzip/brotli）与 Phase 2（路由懒加载分包、移除旧手写样式）处理；历史基线与建议仍见性能报告。
- Apple Silicon 已本机验证桌面构建。Intel 和 iPhone 真机仍需独立验证。
- 漏洞 / 安全边界、Tauri 打包注意事项、并发/归档实现与平台差异见架构文档。

## License

Apache-2.0。yt-dlp、ffmpeg、ffprobe 为独立开源项目，遵循各自许可证；演示图片来自 [Lorem Picsum](https://picsum.photos/)，仅用于界面展示。
