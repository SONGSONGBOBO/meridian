# Meridian 视觉辅助

Meridian 的视觉模块用于**本机、用户拥有或已获授权的应用、离线游戏与测试素材**。可以截取或导入画面、人工标注、按录制分组导出、手动启动 YOLO 训练、受控推理，以及使用带明确确认的本地动作辅助。它不提供验证码/验证/安全挑战的答题、识别绕过或自动通过能力，也不向模型服务发送验证图文或 OCR 原文。

开始前请接受这些边界：

- 只在可信本机使用；视觉 HTTP 接口拒绝 LAN/远端访问。
- 所有导入、抽帧、模板匹配和训练都由用户显式触发。不会全盘扫描、不会常驻截屏、不会后台启动训练或自动调用外部 AI。
- 验证、验证码、登录和安全挑战一律暂停，由人完成；识别到 `verification_required`、挑战文字或同类状态时立即停止，不自动重试或恢复。
- 不下载模型权重，不自动安装依赖，不修改系统级配置。`setup-env.ps1` 只在用户主动运行时向指定目录安装受控 Python 包。

在含 `server` 或 `portable` 的 Windows 独立视觉包里，双击 `启动视觉训练.cmd` 即可运行。下文的 Python 安装步骤仅适用于启用了 Python 的版本。

使用 Windows 桌面版可选择进程窗口录制，浏览器版通过手动窗口共享采集。新建多角色项目、训练抽帧、面板 OCR 和按角色加载技能见[数据采集与角色档案](VISION_CAPTURE.md)。采集页需要同时包含标注和识别功能。仅识别版也可使用角色档案。

## 本地开发与发布

运行 `pnpm package:release`，选择全功能集成版、独立视觉训练版、独立视觉识别版或自定义组合。独立版放在 `release/vision/`，全功能集成版放在 `release/app/`，其他集成组合放在 `release/variants/`。Windows 低完整性项目的目录联接和升级清理规则见 [Windows 发布与验收](WINDOWS_RELEASE.md)。

使用 `pnpm dev:vision` 启动独立视觉开发窗口。该命令使用 `target/debug` 编译结果、`.dev/vision/data` 数据目录以及独立的 WebView 缓存。将可信的 ONNX Runtime、`ocr/` 和 Burn 可执行文件放进 `.dev/vision/vision-runtime/`，也可用 `MERIDIAN_DEV_VISION_ORT_DLL`、`MERIDIAN_DEV_VISION_OCR_DIR` 和 `MERIDIAN_DEV_VISION_BURN` 指定开发专用路径。需要 Python 时设置 `MERIDIAN_DEV_VISION_PYTHON`。开发启动不会安装依赖，也不从发布目录加载程序或模型。

## 选择训练和识别组件

| 发布参数 | 界面和用途 | 外置依赖 |
| --- | --- | --- |
| `--features vision-label` | 导入、标注和数据集导出 | 无 |
| `--features vision-inference` | 标注和 Rust 识别 | ONNX Runtime，识别文字另配 OCR 模型 |
| `--features vision-runtime` | 精简识别和联动界面 | 同上 |
| `--features vision-train-rust` | 标注、Burn 训练与 BPK 推理 | Rust Burn 程序 |
| `--features vision-train-python` 或原 `--features vision` | 标注、Python 训练与识别 | Python 环境 |
| `--features vision-full` | 双训练后端，支持 Python、Burn 和 ONNX 推理 | 按需配置对应组件 |

以上别名可以和其他功能组合。例如 `--features files,vision-inference` 等价于 `--features files,vision --vision-profile inference`。同一包只能选择一种视觉配置。单独的 `full` 仍代表标准工作台，`--preset all` 才包含完整视觉功能。

在 Windows 上，`--preset all`、`--preset vision-full` 和 `--preset vision-runtime` 会检查项目下的 `.dev/vision/vision-runtime/`。目录存在时，只附带所选配置所需且通过校验的组件。缺少该目录时会提示运行库外置。可用 `--vision-runtime-dir <目录>` 指定可信目录，或用 `--external-runtime` 明确外置。手工指定 `--features` 组合时仍需显式指定运行库目录。运行时不会自动安装。分发前请核对程序、权重、动态库和模型的许可及来源。

### 在识别端使用训练结果

1. 从训练历史选择版本。Python 成功导出 ONNX 后，或 Burn 生成 BPK 后，可导出部署包。部署包使用新的项目 ID，内含空项目、类别表、精简作业记录和模型，不复制样本、训练快照、日志或 PyTorch 权重。ONNX 另附带校验清单。
2. 在独立视觉端将部署 ZIP 解压到指定的数据目录中，保留顶层 `vision-v1` 结构。Windows 默认目录是 `%APPDATA%\com.meridian.vision`，也可设置 `MERIDIAN_VISION_DATA_DIR` 指向一个新目录。重新打开程序后选中部署项目。ONNX 可用识别版或完整版，BPK 需带 Burn 的版本。
3. 在「识别与联动」中选好模型。自动模式优先让 BPK 使用 Burn，让 ONNX 使用 Rust。原有 PT 模型缺少可用 ONNX 或所选运行库不可用时，可用已配置的 Python 后端继续工作。显式指定后端不会切换。模型校验或类别匹配失败时先重新导出。识别结果会显示实际后端，ONNX 还会报告注册的首选计算设备，个别算子仍可能由 CPU 计算。
4. 可主动预热 ONNX、Burn 和 OCR。预热只用本地生成的纯色帧，不触发屏幕捕获和动作。首次在新设备上使用 Burn 需要编译着色器，建议在捕获前先预热。检测和 OCR 各自空闲约 180 秒后卸载。只需固定文字时可框选 OCR 区域，实际开销取决于缩放、补边和文字数量。不同框架的补边和插值细节可能使临界置信度上的目标变化，请用完整录制分组验证新模型。

### 配置 Rust 推理

Windows 将可信的 ONNX Runtime 1.24.4 动态库放在程序旁的 `vision-runtime/onnxruntime.dll`，或用 `MERIDIAN_VISION_ORT_DLL` 指定绝对路径。默认使用 CPU。进程启动前可将 `MERIDIAN_VISION_EP` 设置成 `cuda` 或 `directml`，需要对应版本的运行库和驱动。原生文字识别默认沿用该设备。可在启动前单独设置 `MERIDIAN_VISION_OCR_EP=cpu`，让检测使用 GPU、文字使用 CPU，减少显存占用。该变量也接受 `directml` 和 `cuda`，不控制 Python RapidOCR。CUDA 依赖能被当前进程加载的 CUDA 12 和 cuDNN 9 组件。不要将多个发行版的同名 DLL 混放。

OCR 使用 `vision-runtime/ocr/`，或用 `MERIDIAN_VISION_OCR_DIR` 指定本地 RapidOCR 模型目录的绝对路径。适配 `rapidocr-onnxruntime==1.4.4` 中以下三个文件。中文字符字典从识别模型元数据读取。

- `ch_PP-OCRv4_det_infer.onnx`
- `ch_ppocr_mobile_v2.0_cls_infer.onnx`
- `ch_PP-OCRv4_rec_infer.onnx`

### 用 Rust 训练

Burn 是独立的实验性训练进程。它使用 Montgomery 0.2.2 和 WGPU，输入与 Python 共用已审核的分组快照。选择 `auto` 设备，从头训练使用 YOLO11n。上次模型只查找当前项目同一训练后端的成功版本。预训练基座从 `MERIDIAN_VISION_BURN_WEIGHTS` 加载可信的本地 BPK。微调以权重初始化新任务，不恢复旧任务的优化器状态。PT、ONNX 不能直接当作 BPK 基座。

在源码仓库根目录单独构建该组件，保留其独立的 Cargo.lock 和许可证。默认发布流程不编译这个可选工具。

服务首次使用 Burn 时在私有 `vision-v1/<命名空间>/.burn-cache-v1/` 创建 GPU 调优缓存，训练和识别分别放在 `train/` 和 `serve/`。同一工作区后续运行可以复用它。空闲时不会为此启动任务。缓存不随模型导出。关闭程序后可删除该缓存目录，下一次使用时需要重新调优。首次训练在第一轮前可能需要数分钟，训练页可显式取消。

```powershell
cargo build --release --locked --manifest-path tools/vision/burn/Cargo.toml
$env:MERIDIAN_VISION_BURN = (Resolve-Path tools/vision/burn/target/release/meridian-vision-burn.exe).Path
pnpm package:release --features vision-train-rust --targets portable --skip-install
```

也可将可执行文件放入程序旁的 `vision-runtime/`。若要在构建时一并提供本地组件，先按上面结构整理一个受信任的专用目录，再用例如 `pnpm package:release --features vision-full --targets server,portable --vision-runtime-dir D:\VisionRuntime --skip-install`。此目录直接包含 ORT、`ocr/` 以及 Burn 程序，不能放入个人数据或密钥。Burn 工具的许可见 `tools/vision/burn/LICENSE`。

### 导出 ONNX 和迁移旧版本

新建 Python 训练环境时给 `setup-env.ps1` 加 `-WithOnnx`，会额外安装并校验 `tools/vision/requirements-onnx.txt` 中的依赖。现有环境只校验，不会被脚本修改。也可将单独安装的导出依赖目录绝对路径传给 `MERIDIAN_VISION_ONNX_DEPS`。训练完成后会尝试导出，缺依赖或导出失败不会破坏 `best.pt`，请看作业结束消息。仅对自己训练的可信 PT 执行旧模型迁移。

```powershell
& $env:MERIDIAN_VISION_PYTHON -I -B -X utf8 tools/vision/export_onnx.py --run-dir "D:\VisionData\vision-v1\<命名空间>\<项目ID>\runs\<训练ID>"
```

保留原来的 `job.json` 和 `input.json`。命令在该作业目录生成 `best.onnx`、`best.onnx.json`，刷新模型列表后可用。当前识别后端接受单图、静态正方形、FP32、opset 17、无内置 NMS 的 YOLO 检测图。清单包含模型格式、输入边长、有序类别和两个文件的 SHA-256。部署时可省略 PT 文件，清单始终必需。

## 安装包与组合

选择方式决定视觉功能作为独立产品还是集成页面出现。

| 选择 | 结果 |
| --- | --- |
| 只选择 `vision` | **独立视觉版**：`--features vision` 或 `pnpm package:vision`。代码包含页面、服务和桌面端（实际产物由 `--targets` 决定），不加载文件、下载、资料库、剪贴板、书架或宿主工作台。重复写 `vision,vision` 去重后仍为独立版。 |
| `vision` 与其他功能同选 | **集成版**：自动补入 `files`，例如 `files,vision`；完整工作台加视觉用 `full,vision`。入口位于普通 Meridian 内，沿用宿主配置与数据目录。`full` 本身仍不含 `vision`。 |

独立版支持 `--targets server`、`portable`、`installer` 及其组合，也接受已有的 `--no-ytdlp`（独立版没有下载功能，该开关无实际效果）。产物后缀带 `-vision`，选择目标子集时按既有规则追加 `-server`、`-portable` 或 `-installer`。可执行文件仍名为 `meridian-server.exe` 与 `meridian-desktop.exe`；桌面产品名、macOS 应用名（`Meridian Vision.app`）和窗口标题为 **Meridian Vision**，使用独立应用标识 `com.meridian.vision`，不会覆盖或共用普通 Meridian 的安装与数据。

```powershell
pnpm package:vision
pnpm package:release --features vision --targets server,portable
pnpm package:release --features vision --targets portable --no-ytdlp
pnpm package:release --features files,vision --targets server,portable
```

从源码开发集成版时，前端用 `pnpm dev:web`，后端可运行 `cargo run -p meridian-server --features vision`。独立训练版用 `pnpm package:release --preset vision-full`。未编译视觉特性的服务不会注册 `/api/vision/*`，界面也不会显示视觉入口。

## 独立版存储与本机服务

独立版不创建普通 Meridian 的应用服务、共享根、主业务 SQLite、下载/剪贴板/配对配置或历史迁移，只读写视觉项目数据。它忽略 `MERIDIAN_ROOT` 与 `MERIDIAN_DATA_DIR`：

- 默认数据目录：Windows `%APPDATA%\com.meridian.vision`；macOS 使用 Application Support；Linux 使用 XDG 数据目录。
- 可用 `MERIDIAN_VISION_DATA_DIR` 或服务参数 `--data-dir` 显式指定数据目录。首次启动会创建 `<data-dir>\vision-v1` 作为隔离启动标记，项目保存在 `vision-v1` 下的固定独立命名空间，与普通 Meridian 的 `<data-dir>\vision-v1\<root_identity>\...` 分开。
- 集成版仍沿用 Meridian 的现有数据目录与 `<data-dir>\vision-v1\<root_identity>\<projectId>\` 布局。

独立版的 `meridian-server.exe` 只提供本机服务，只监听 `127.0.0.1`。显式使用 `--host 127.0.0.1`；任何非本机地址都会被拒绝，即使同时提供令牌：

```powershell
.\meridian-server.exe --host 127.0.0.1
.\meridian-server.exe --host 127.0.0.1 --port 9001 --data-dir "D:\Vision Data" --token "long-random-token"
```

支持 `--port`、`--data-dir`、`--token`（环境变量 `MERIDIAN_TOKEN`）。浏览器打开服务窗口打印的本机地址；设置了令牌时在解锁页输入令牌。独立服务仅注册 `/api/vision/*`、`/api/health`、`/api/system` 与嵌入静态页面，其他 API 返回 404/405；`/api/system` 标明 `visionStandalone: true`，不泄露密钥。独立桌面端由 `meridian-desktop.exe` 或包根启动器打开，内部使用随机令牌并只启动同一套本机视觉服务。

## Windows 启动器与隔离运行时

Windows 独立包在包含 `server` 或 `portable` 目标时，根目录提供 `启动视觉训练.cmd`（源文件为 `scripts/vision/launch-vision.cmd`），可双击使用。启动器按包内实际可执行文件识别目标：

- `portable`：启动 `meridian-desktop.exe`；同时含 `server` 时仍优先桌面端。
- 仅 `server`：启动 `meridian-server.exe --host 127.0.0.1`，只开本机服务。
- 仅 `installer`：包内只有 `*-setup.exe`，不生成根启动器；请直接运行安装程序。若手动对这类目录运行 `scripts\vision\launch-vision.cmd`，它会识别安装器并提示先安装，不会自动执行安装器，并以英文错误返回非零码。

`启动视觉训练.cmd --check` 只校验并打印包根、目标类型、要启动的 EXE 以及 Python 运行时状态，不启动程序、不创建目录。没有可用 EXE 时返回非零码；缺少 Python 仍是有效的纯标注模式。

运行时按以下顺序选择，并只为子进程设置 `MERIDIAN_VISION_PYTHON`：

1. `MERIDIAN_VISION_PYTHON` 指向的现有**绝对**文件（优先；相对路径不会转换，按未配置处理并给出警告）。
2. 本机固定位置 `%LOCALAPPDATA%\MeridianVision\runtime\Scripts\python.exe`，且同目录存在 `setup-env.ps1` 写入的 `.meridian-vision-env.json` 身份标记。
3. 两者都没有：不设置解释器，照常启动 **纯标注模式**；可导入、标注、分组、导出和启动器检查，训练、OCR、推理在初始化运行时后可用。

启动器不会安装任何依赖、不会下载模型或修改系统环境；找不到运行时只打印英文初始化指引。Windows 需要自行准备 Python 3.12；脚本不会安装 Python、驱动或 CUDA Toolkit，选择 NVIDIA `cuda128` 时需有兼容的 NVIDIA 驱动。

只有位于 `...\scripts\vision\launch-vision.cmd` 的文件会向上定位两层包根；其他位置或改名副本（包括包根的 `启动视觉训练.cmd`）不会回退寻找别的可执行文件。

在仓库或独立包根目录先查看方案，不创建或下载任何内容：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\vision\setup-env.ps1 `
  -EnvDir "$env:LOCALAPPDATA\MeridianVision\runtime" -Accelerator cpu -DryRun
```

确认后由用户主动初始化；CPU 和 `cuda128` 二选一，换加速器时使用**新的目录**：

```powershell
# CPU wheel（https://download.pytorch.org/whl/cpu），位于启动器默认发现路径
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\vision\setup-env.ps1 `
  -EnvDir "$env:LOCALAPPDATA\MeridianVision\runtime" -Accelerator cpu

# NVIDIA CUDA 12.8 wheel（https://download.pytorch.org/whl/cu128），二选一
# 若用此独立目录，启动前将 MERIDIAN_VISION_PYTHON 指向其 Scripts\python.exe
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\vision\setup-env.ps1 `
  -EnvDir "$env:LOCALAPPDATA\MeridianVision\runtime-cuda128" -Accelerator cuda128
```

自动找不到 Python 3.12 时，显式传入 `-Python "C:\Python312\python.exe"`。`setup-env.ps1` 在一个标准 venv 中安装以下固定版本；其他运行时依赖取自 `tools/vision/requirements.txt`，同样只安装到该目录：

- Python 3.12（任意 3.12.x）
- `torch==2.9.1`、`torchvision==0.24.1`
- `ultralytics==8.4.267`
- `rapidocr-onnxruntime==1.4.4`

PyTorch 命令和 wheel 索引遵循 [PyTorch Previous Versions](https://pytorch.org/get-started/previous-versions/) 的 2.9.1 官方说明；CPU/cu128 分别使用官方索引。脚本使用 `--no-cache-dir`，不安装全局包、不改 PATH/注册表，也不下载任何模型权重。

环境建好后会在目录内写入 `.meridian-vision-env.json` 身份标记。再次运行时只校验标记、Python 3.12、解释器前缀、torch/torchvision 的加速器后缀和四个固定包版本，**不会覆盖、升级或修复已有环境**；路径已有非空内容但没有有效标记时会直接拒绝。安装中断留下的半成品没有标记，脚本以后也不会覆盖它，请检查后换新目录。

集成包或需要指定任意新版 Meridian 路径时，可继续使用显式启动脚本（加 `-DryRun` 只打印身份与命令）：

```powershell
$meridianArgs = @('--root', 'D:\游戏 素材', '--data-dir', 'D:\Meridian 数据', '--host', '127.0.0.1')
.\scripts\vision\start-meridian.ps1 `
  -EnvDir 'D:\Meridian Vision\env-cpu' `
  -Meridian 'D:\新版 Meridian\meridian-server.exe' `
  -MeridianArgs $meridianArgs
```

桌面端可去掉 `-MeridianArgs` 并指向 `meridian-desktop.exe`。该脚本只启动你显式传入的路径，不改当前终端环境；目录和路径可包含空格及中文。

| 环境变量 | 用途 |
| --- | --- |
| `MERIDIAN_VISION_PYTHON` | 绝对 Python 解释器路径。启动器优先使用已存在且为绝对路径的值（不转换相对路径），否则尝试带身份标记的默认运行时；后端只使用该解释器启动受管 worker。 |
| `MERIDIAN_VISION_DATA_DIR` | 仅独立版：覆盖默认视觉数据目录；普通集成版使用 Meridian 自身的数据目录。 |
| `MERIDIAN_VISION_WEIGHTS` | 可选的本地可信 `.pt` 权重绝对路径（如 `D:\models\yolo11n.pt`）；仅用于 `pretrained` 基座。未设置或无效时不会下载任何权重。 |
| `MERIDIAN_OPENCODE_API_KEY` | 可选的 Jev/OpenCode 密钥；未设置时可用本地模拟预览，但不发送网络请求。`OPENCODE_API_KEY` 作为兼容回退，优先前者。 |
| `MERIDIAN_TOKEN` | 可选：独立服务 `--token` 的环境变量形式；即使设置令牌，独立版仍只监听本机。 |
| `MERIDIAN_ROOT`、`MERIDIAN_DATA_DIR`、`MERIDIAN_HOST`、`MERIDIAN_PORT` | 普通集成版 Meridian 的服务参数；独立版明确忽略前两者并拒绝非本机 host。 |

视觉 Python worker 在独立临时目录中运行，使用 `-I -u -X utf8`，环境变量经过白名单清理并强制离线；Meridian 令牌、OpenCode 密钥和普通父进程环境不会继承给 worker。

## 首组截图、标注与防泄漏

1. **建立项目与类别。** 在「视觉」中新建项目。可使用建议类别 `player`、`enemy`、`skill_ready`、`skill_cooldown`、`scene`、`text`、`verification_required`，也可按自己的界面命名。类别 ID 是数组下标；已有类别只能追加，不能删除、重排或改名，同名类别会被拒绝。
2. **导入首组素材。** 通过界面导入本机授权截图或视频抽帧。单张规范化后的图片不超过 8 MiB，项目最多 2000 张；视频抽帧会串行导入，同一视频的帧自动归入同一 `group`。不要导入含验证/验证码/安全挑战的画面作为标注或外部请求素材。
3. **人工标注。** 在画布上画框并选择类别；框坐标统一为 YOLO 中心坐标。确认好的样本点「已审」，无目标的干净画面也要在空框下确认，才能作为负样本使用。待审框不会进入训练。
4. **按录制片段分组。** `group` 代表同一段录像/同一试玩片段：同一段连续录制的帧必须放同一组，不同录制片段即使画面相似也用不同组。**同一段不得同时出现在 train 和 val**；不要靠随机拆帧制造验证集。导出/训练会按已审组名排序，取最后 `ceil(n/5)` 个组为验证集（`n<2` 时没有验证集）；因此至少准备两个不同已审组，训练才能开始。只有一个组时，YOLO zip 只导出 `train`，不会捏造 `val`。

### 冷启动：辅助标注

没有训练权重时，先用标注页工具栏的 **「辅助标注」** 产生待审框。它完全在本机运行，只处理你显式选择的样本或 `.txt`，不扫描整盘、不自动确认、不调用外部服务：

- **固定 HUD 匹配**：先人工确认一帧上的固定位置 HUD 技能图标框，然后在「辅助标注 → 固定 HUD 匹配」中选择该已审帧和框。只对同分辨率或精确同宽高比的空白未审帧做同位置小偏移搜索（默认阈值 0.92、偏移 ±4 px，可调范围 0.75–0.99、0–8 px）；每批最多 24 帧。先看缩略图与分数，勾选后再应用，写入的都是待审框，仍需逐张人工确认。低纹理模板会被跳过，不把模板匹配当作全图检测器或最终准确率证明。
- **YOLO 文本导入**：在「辅助标注 → YOLO 文本导入」中确认当前项目类别顺序，选择至多 200 个 YOLO detection `.txt`（每个不超过 256 KiB、最多 500 框、每行严格为 `classId cx cy w h` 五个归一化数值）。文件按同名图片（忽略扩展名和大小写）映射；重名、解析错误、已审样本、已有框、已验证/登录类样本会被跳过，任何错误行会使整个文件跳过，绝不覆写。预检通过后仅写入待审框。

## 使用 Python 训练与待审回流

1. **检查运行时。** 在「训练」页点击检查，确认 Python、torch、Ultralytics、OCR 和所选设备状态。`cpu` 环境也能训练；`cuda128` 环境在驱动可用时可用 `device="0"`。缺少依赖时页面显示明确原因，不要用手工复制文件蒙混环境。
2. **准备第一轮数据。** 至少有两个不同已审组、至少一个训练集目标框，并确保训练组与验证组都有已审样本。优先让组数、场景和类别分布覆盖实际录制差异；不要用同一录制的相邻帧充当独立验证。
3. **提交首次训练。** 选择轮数 `epochs`（1–500）、输入尺寸 `imgsz`（128–1280，步长 32）、批大小 `batch`（1–32）、设备 `auto/cpu/0` 和基座。没有历史模型时，`scratch` 不加载外部权重，使用随依赖提供的 `yolo11n` 架构从零训练，适合作为第一轮基准；`pretrained` 只读取 `MERIDIAN_VISION_WEIGHTS` 指定的本地权重，`previous` 只使用本项目上次成功模型。训练会冻结当前已审快照，之后标注变化不影响正在运行的任务。成功后得到版本化 `best.pt`、指标和任务历史，可取消任务；训练进行中不能删除项目。
4. **看指标并回流。** 查看作业历史中的轮次、状态和可读指标（如 `map50`、`map5095`、`precision`、`recall`），不要把指标当作真实游戏效果保证。将第一轮模型用于训练页的**批量预标注**（仅向未审空框样本写入待审框），或在识别页收集当前帧/检测框为**待审难例**；修正框/类别后重新人工确认，新增确认样本会进入下一轮训练快照。需要继续训练时显式选择 `previous` 或重新从 `scratch` 开始，并保持每个录制片段的分组不变。

## 可控推理与人工安全接管

在「识别」页，静态图片或视频回放只用于本机预览。只有用户明确开始的本地共享画面捕获会话才进入 `live`。每路同时只处理一个请求，可选择本项目的成功模型，或单独使用 Rust PP-OCR 或 Python RapidOCR 识别文字。可调置信度并添加 OCR 选区，结果需人工核对。来源限于项目内 `imageId` 或当前捕获的 JPEG 帧。新服务直接接收二进制帧，旧服务使用 Base64。两者都不接受文件路径。切换项目、识别源、模型、页面隐藏或组件卸载时会停止后续捕获和请求。

推理输出是归一化框、OCR 文本或 `blocked` 状态，**不是动作许可**。普通结果可收集为待审难例或回传待审框，但不会覆盖人工标注，也不改变样本审核状态。若检测到 `verification_required`、OCR 命中验证/验证码/挑战词或 worker 标记阻断，界面会清空结果并显示人工接管：立即停止捕获和运动类辅助，不写入或收集该帧，由人在原应用中完成验证/登录/安全挑战，再手动重新开始。不要重试挑战、不要把验证图文发给模型或 Jev，也不要试图用框选、遮挡或改写类别绕过它。

### 连续识别的设置与排查

| 识别需求 | 建议的起始设置 | 可调整范围 |
| --- | --- | --- |
| 人物、技能或场景 | 选择目标检测模型，关闭 OCR | 每秒 0.5–12 帧，默认 3 帧 |
| 只读文字 | 不使用检测模型，勾选 OCR | 每秒 0.5–4 次，默认 1 次 |
| 同时检测和读字 | 选择检测模型并勾选 OCR，先试每秒检测 6 帧、读字 1 次 | 两项可分别调整，读字不超过检测频率 |
| 关注技能变化 | 项目中有技能类时，单独调整“技能状态” | 每秒 0.5–8 次，默认 4 次，不超过检测频率 |

- 视频回放和授权共享运行时可直接调频。暂时调低检测频率时，文字频率也受限。调高后会恢复之前选择的文字频率。更换模型、切换 OCR 或修改选区需要先停止。静态图片仍使用原来的单次请求。
- 人物、技能、场景来自同一次目标检测。技能状态从最近一次检测结果按自己的频率提取，按类别显示数量与最高置信度，节省重复推理。项目类别沿用动作规则的分类，例如 `skill_ready`、`skill_cooldown`、`scene_town`、`scene_arena`。原始检测框仍按目标检测频率显示，技能摘要不参与拼接动作证据。
- 项目有场景类且启用模型和 OCR 时，可在开始前关闭“切换场景时加读”。默认开启。当前置信度最高的场景类别连续两帧变为同一新类别，或连续两帧消失时，立即清空旧场景的文字与联动依据。开启加读时提前安排一次读字。频繁切换也只保留最新候选，所有读字合计每秒最多 4 次。只改变画面颜色、人物位置或背景而模型未区分场景时，不会触发加读。
- 每次采集只生成一份 JPEG。检测结果先更新。到读字时间后从已完成检测的画面中取最新一张，复用其 JPEG 做一次文字请求。OCR 繁忙时只保留最后一个候选，错过的时段不补发。共享窗口最后一次变化后即使随后静止，仍可完成那次文字取样。暂停、拖动视频会清除等待的旧候选。
- 默认的“识别帧”视图显示已通过推理的采集画面及其对应的框，避免在运动画面上叠加上一时刻的框。“实时原画”显示视频源，暂时隐藏识别框，后台仍按当前频率采样。两种视图都可以暂停和拖动本机视频。
- 结果栏分别显示最近的检测与文字帧号。展开“核对同帧画面”可查看文字对应的原帧和两种框。保存难例、规则判断和人工确认只使用同一张图的完整结果，等待下一次文字核对时禁止动作确认和外部模型请求。任一结果触发安全挑战会立即停止并清空两路输出。
- “服务端耗时”分别测量对应请求。“中位 / P95”统计最近最多 120 次从采帧到收到相应结果的耗时。文字时间还包括等待检测和取样的时间。若只有第一帧慢，可先预热。选区适合限制文字范围，耗时还受输入形状、缩放和字数影响。
- 规则只在完整结果上累计连续帧。完整结果的时间间隔超过两秒时会重新累计。2 秒的有效期从原始采帧时算起，迟到的结果只可查看。切换到后台会主动停止识别，返回后需手动恢复。

### 复现实测

在已安装 Pillow 和 psutil 的独立 Python 环境运行以下命令。`$server` 为独立视觉版服务端路径，`$run` 指向本机可信的成功作业目录 `vision-v1/<工作区>/<项目>/runs/<作业>`，项目至少有一张已审 JPEG。模型须已导出 ONNX。工具只向临时目录复制作业及模型文件，从原项目只读取最多 24 张样本，在本机回环地址启动独立进程并使用随机令牌。退出后清理该临时目录。

```powershell
python tools/vision/benchmark_session.py --server $server --run $run --ep directml --binary
python tools/vision/benchmark_session.py --server $server --run $run --ep directml --compare-transport
python tools/vision/benchmark_session.py --server $server --run $run --ep directml --binary --warmup --phase split:600:12:1 --phase detect:205:12 --phase idle:195:1
python tools/vision/benchmark_session.py --server $server --run $run --ep directml --ocr-ep cpu --binary --warmup --phase split:600:12:1
```

双频压测参数 `split:秒数:每秒检测帧数:每秒识字次数` 需要 `--binary`。检测和文字各复用一个独立 HTTP 连接。每次 OCR 只发送刚通过检测的同帧数据。输出的 `p50` 和 `p95` 只统计检测请求，`textP50` 和 `textP95` 只统计文字请求，不包含前端等待时间。`--warmup` 在计时前加载模型，`--interval 60` 表示每分钟报告一次。若复测长时稳定性，可用 `--phase split:28800:6:1` 连续运行 8 小时。

默认按纯检测 90 秒、检测加整图 OCR 80 秒、检测加顶部四分之一 OCR 50 秒、纯检测 200 秒、空闲 195 秒、恢复 15 秒的顺序运行。可用 `--phase detect:3600:6 --phase idle:195:1` 测试一小时。对旧服务省略 `--binary`。每个区间的延迟只统计预先编码好的请求从发出到读完响应的时间，不包含浏览器取帧。计数按阶段累计。Windows 下专用显存取自 PDH，计数器不可用时为 null。进程 I/O 计数包含缓存及非磁盘操作，不能直接当作物理硬盘读写量。`--compare-transport` 在同一预热进程中交替发出两种请求，逐帧核对去掉耗时字段后的响应。

## 自动化工厂

带识别功能的版本在项目内提供「自动化工厂」。从「新建项目」选择 DNF 或通用应用类别模板，或者直接使用现有项目，在工厂里把模型类别绑定到各项条件。模板只定义标注类别，不附带权重。纯标注版可以按模板准备数据。

先试「DNF · 单房间练习 → 演练跟踪与转身」，可逐帧检查目标交叉、角色转身和 Q 冷却时选用 E 的过程。设置中可配置最多 8 个技能，分别调整优先级、距离、朝向要求和技能槽。定向技能需要左右朝向识别结果，旧模型可继续使用不限制朝向的技能。见[跟踪、标注与技能配置](VISION_ACTIONS.md#dnf-单房间练习)。

切换到「流程编排」可按画面或技能状态分支，安排多次响应。用「演练当前流程」先检查合成路径，再用实际模型和本机视频进行模拟。详见[流程编辑与双技能示例](VISION_ACTIONS.md#流程编排)。

「通用应用 · 目标响应」选择鼠标动作后默认点击当前指针。Windows 单电脑用「本机 Pico → 键鼠映射与时序」选择「识别框中心」，按当前采集窗口自动定位，开始时指针应在目标客户区。独立目标机连接 Web Serial 时，可以在左右两图拖框标定采集有效区与目标窗口，检查十字标记和像素落点。需要固件支持 `pointClick`。固件不支持时不会改点当前指针。详见[鼠标坐标标定](VISION_ACTIONS.md#鼠标坐标标定)和[设备协议扩展](VISION_ACTIONS.md#定位点击与设备状态扩展)。

网页授权窗口连接 Pico 2 后，仍按基础动作和旧版 V2 上限单独确认，不提供 V3 保持状态。Windows 本机只有固件标识、`heldState` 和全部上限完整握手后才可按 V3 配置：旧版 V2 固定最长 30 秒、最多 5 次；V3 最多 64 次、1–120 秒（默认 30 秒），持续状态另有 450 毫秒续期和连续 30 秒上限。请核对目标电脑、前台窗口、键位和技能槽；停止、超时、完成或退出后都需要重新授权，不永久有效。见[配置、复核与实机边界](VISION_ACTIONS.md#6-自动化工厂)。

本轮结束后展开「运行记录与回归」，可逐帧查看证据、从设备回执定位触发帧，或用当前流程批量重算。默认只在页面内存中记录结构化信息。需要更换模型重识别或把原帧加入待审时，请在运行前勾选「本轮暂存同帧图片」。跨刷新保留需要手动保存，本机归档可能含原图。详见[回放、回归与数据保留](VISION_ACTIONS.md#运行记录与回归)。

## 识别与联动页的 Pico 2 软件协议与逐次确认

此页的 Web Serial 要求独立目标机，维持基础动作和旧版 V2 上限，不提供 V3 保持。Windows 单电脑使用「自动化工厂 → 本机 Pico」，需要版本匹配的 [Pico 2 W Rust 固件](../tools/vision/pico/README.md)和原生窗口授权。旧版 V2 按 5 次、30 秒、单次按住或整组键序 3 秒执行；核验完整的 V3 才可使用 `heldState`、64 次、默认 30 秒且最长 120 秒的任务，普通定时按住最长 30 秒。V2、旧固件或核验不完整的设备不能启用 V3。两个入口的设备授权不共享。本机可在「键鼠实测」打开测试专窗，或明确选择前台进程窗口，核对按下、释放和急停。「键鼠映射与时序」配置 95 个键位、最多 6 键组合、分段按住、键鼠联动、双击、滚轮、移动和左键拖动；条件保持采用完整集合 `state(keys,button)`，空集合全部松开。配置按项目与适配器保存在本机。主机不直接注入 HID，验证、登录和安全挑战仍交给人工。

网页上位机协议（`actions/protocol.ts`、`session.ts`，兼容入口 `serial.ts`）采用 115200 波特、协议版本 1、二进制帧：

```text
magic "MRV1" (4 B) | version (1 B) | type (1 B) | seq (uint16 BE) | len (uint16 BE) | JSON payload | CRC32 (uint32 BE)
```

CRC32 覆盖 version 到 payload 末尾（不含 magic 与 CRC）；payload 是 UTF-8 JSON，最大 1024 字节，主机应容忍串口分片并重新同步到 `MRV1`。帧类型为 `hello=0x01`、`welcome=0x02`、`action=0x10`、`ack=0x11`、`nack=0x12`。握手由主机发 `hello`（`seq=0`，包含 `protocol/session/nonce/capabilities`），设备回 `welcome`（回显 `session/nonce` 并给出 `device/firmware/capabilities`）；握手和动作 ACK 分别有 1500 ms、1200 ms 超时。

Web Serial 的基础动作包含 `keyTap`（字母、主键区数字、方向键、F1–F12 和空格）与当前指针位置的 `mouseClick`（`left/right/middle`），按住时间 `holdMs` 为 30–200 ms。设备只支持其声明的能力，旧固件可能拒绝新增键位。Windows 本机沿用 MRV1 外层，但另有 `ARM/ARMED/KEEPALIVE/STOP/NUDGE/MOVED/KEEP_STATE` 扩展，动作模板、次数、时长与保持续期见[本机协议与上限](../tools/vision/pico/README.md#本机协议与上限)和[授权、续期与复核](../tools/vision/pico/README.md#授权续期与复核)。网页路径的 `action` 载荷携带递增 `seq`（1–65535）、32 位十六进制一次性 `token`、`issuedAt`/`notAfter`（毫秒，有效期上限 2000 ms，主机默认 1000 ms）和 `action`；`ack`/`nack` 必须回显 `session/seq/token`，NACK 带受限 `reason`。序号错误、重放令牌、过期、非白名单或未声明能力会被拒绝。

以下只展示网页基础协议的载荷与字段示例（依次为 `hello`、`welcome`、`action`、`ack`、`nack`；`session` 为 1–64 个受限 ASCII 字符，`token`/`nonce` 为 32 位小写十六进制，`issuedAt`/`notAfter` 为毫秒时间戳）：

```json
{"protocol":1,"session":"a1b2c3d4e5f60708","nonce":"0123456789abcdef0123456789abcdef","capabilities":["keyTap","mouseClick"]}
{"protocol":1,"session":"a1b2c3d4e5f60708","nonce":"0123456789abcdef0123456789abcdef","device":"pico2-target","firmware":"custom-1","capabilities":["keyTap","mouseClick"]}
{"protocol":1,"session":"a1b2c3d4e5f60708","seq":1,"token":"00112233445566778899aabbccddeeff","issuedAt":1790000000000,"notAfter":1790000001000,"action":{"kind":"keyTap","key":"KeyW","holdMs":60}}
{"protocol":1,"session":"a1b2c3d4e5f60708","seq":1,"token":"00112233445566778899aabbccddeeff","ok":true}
{"protocol":1,"session":"a1b2c3d4e5f60708","seq":1,"token":"00112233445566778899aabbccddeeff","ok":false,"reason":"expired"}
```

Web Serial 发送前还必须同时满足：页面可见、处于用户明确开始的 `live` 捕获、观测自采帧开始未超过 2 秒、未暂停/急停、`blocked=false`、Pico 2 已完成握手，且该次动作刚被用户单次确认；确认在 6 秒后过期，建议或观测变化后必须重新确认。页面隐藏、切换识别源/模型、停止、卸载、ACK 超时、NACK 或断开都会立即解除武装；不会后台发送、排队或自动重试。验证/登录/挑战状态永远禁止发送。Windows 本机按自己的完整握手、任务期限和双租约执行，不套用这组网页确认时限。

只把 Pico 2 接到你已获授权的独立目标电脑；不要在正在操作本页面的同一台电脑上确认发送，以免键鼠动作误触当前窗口。

## Jev 1.16 / OpenCode：只发授权摘要

Jev 默认关闭，未配置 `MERIDIAN_OPENCODE_API_KEY` 或 `OPENCODE_API_KEY` 时只提供本地模拟预览，不会请求外部服务。只有用户在活动 `live` 会话中查看将要发送的预览并明确点击同意后，前端才向 `/api/vision/jev` 提交一次 `consent:true` 请求。

请求只允许 `facts`（受限 `key=value` 的 ASCII 非敏感事实，1–48 条）、`candidates`（动作候选 ID 与标签，1–16 条）和 `consent`；服务端自动追加 `abstain`，并拒绝未授权候选、重复项、自由文本、OCR 原文、图片字段或自定义端点。服务端固定使用 OpenCode System One 的 `jev-1.16`（固定入口 `https://opencode.ai/inference/systemone/v1/systemone`），不重定向、不自动重试并有限频；返回 `{choice,confidence}` 仅为建议，不会自动执行，也不能绑定到验证/挑战或暂停状态。服务端错误或超时后，由用户决定是否再次明确确认，不后台重试。

## 故障与排查

- **`pythonConfigured=false` / 运行时未就绪**：先运行 `启动视觉训练.cmd --check` 查看运行时来源；纯标注仍可正常使用。把可运行的绝对解释器写入 `MERIDIAN_VISION_PYTHON`，或用 `setup-env.ps1` 初始化到 `%LOCALAPPDATA%\MeridianVision\runtime`。重跑只校验，不修复旧目录；换新目录初始化并重新指定路径。
- **CUDA 不可用**：确认选择的是 `cuda128` 环境且 NVIDIA 驱动可用；`cpu` 环境不接受 `device="0"`。驱动/CUDA Toolkit 不在本仓库自动安装。
- **`pretrained` 不可用**：未配置有效本地 `.pt`；可改选 `scratch`，或把可信权重放到本机并设置绝对路径 `MERIDIAN_VISION_WEIGHTS`。不存在“自动下载权重”。
- **待审框不参与训练**：只有人工确认的样本进入导出与训练；辅助标注和预测结果都必须复核。
- **Jev 不可用**：检查密钥和限频；不要在未读预览或验证/挑战状态点击发送。
- **Web Serial 不可用或不接受 V3 固件**：当前普通浏览器不支持串口；仍可使用网页基础模拟，或使用用户显式授权串口的 Chromium 环境。Web Serial 与网页模拟维持原来基础动作和 V2 上限，不提供 V3 `heldState`。Windows 本机的 V3、预编排测试和恢复需要版本匹配的固件与原生程序，并先按[协议与操作说明](../tools/vision/pico/README.md)在隔离板完成握手、续期、丢帧、失焦、断线和释放验收；模拟、协议单测或回执不能替代实机验收。

## 上游资料与许可

- [PyTorch Previous Versions](https://pytorch.org/get-started/previous-versions/)（2.9.1 CPU/cu128 安装命令）与 [PyTorch 本地安装说明](https://pytorch.org/get-started/locally/)
- [Ultralytics 许可说明](https://ultralytics.com/license) 与 [Ultralytics LICENSE](https://github.com/ultralytics/ultralytics/blob/main/LICENSE)：Ultralytics 代码/模型通常按 AGPL-3.0 或商业 Enterprise 许可提供，使用和分发前请自行核对义务；Meridian 的 Apache-2.0 许可不改变第三方条款。
- [OpenCode](https://opencode.ai/) 及 System One 固定入口 `https://opencode.ai/inference/systemone/v1/systemone`；实际模型/服务可用性以 OpenCode 官方说明为准。
- [RapidOCR](https://github.com/RapidAI/RapidOCR) 与 [ONNX Runtime](https://github.com/microsoft/onnxruntime) 分别遵循其上游开源许可；本仓库只固定 PyPI 包版本，不重新分发这些项目的全部代码。
