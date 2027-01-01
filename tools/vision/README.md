# Meridian Vision Python Worker

本目录实现 Meridian vision v1 的 Python worker，供 Rust 端以独立子进程方式调用。设计目标是 Windows 优先、本机离线、无隐式下载、无自动安装、无外部 AI 上传，并在命中验证挑战时立即安全中止。

## 环境要求与安装

已在 Windows x64、Python 3.12.16 下核对以下版本：

```text
torch==2.9.1
torchvision==0.24.1
ultralytics==8.4.267
rapidocr-onnxruntime==1.4.4
Pillow==13.0.0
PyYAML==6.0.5
```

建议为 worker 使用独立虚拟环境，不要复用含 Meridian/OpenCode 密钥的环境：

```powershell
python -m venv .venv-vision
.\.venv-vision\Scripts\python.exe -m pip install -r tools\vision\requirements.txt
```

完全离线的机器可提前准备 wheel 目录后安装，不需要在 worker 运行期联网：

```powershell
.\.venv-vision\Scripts\python.exe -m pip install --no-index --find-links <wheel-dir> -r tools\vision\requirements.txt
```

worker 不在运行期安装或升级任何依赖。`rapidocr-onnxruntime` 自带中英文 PP-OCR ONNX 模型；`ultralytics` 自带 `yolo11n.yaml` 架构配置。

## 进程启动约定

Rust 端仅使用 `MERIDIAN_VISION_PYTHON` 指定的绝对解释器路径，按以下方式启动：

```text
<python> -I -u -X utf8 <worker>/main.py runtime
<python> -I -u -X utf8 <worker>/main.py train
<python> -I -u -X utf8 <worker>/main.py serve
```

`main.py` 会主动把自身目录插入 `sys.path`，因此 Rust 端可用 `rust_embed` 嵌入 `tools/vision/worker/*.py`，运行前写到受保护的独立临时目录。当前需要嵌入的文件为：

```text
main.py
cli.py
contracts.py
dataset.py
engine.py
image_io.py
offline.py
onnx_export.py
runtime.py
training.py
vision_common.py
vision_safety.py
vision_training_contracts.py
```

父子进程共享以下约定：

- `stdout` 只输出逐行 UTF-8 JSON；第三方库日志、警告和 traceback 均写入 `stderr`。
- worker 在导入 torch/ultralytics 前强制设置 `YOLO_OFFLINE=1`、`YOLO_AUTOINSTALL=false`、隔离的 `YOLO_CONFIG_DIR`，并关闭 Ultralytics 同步、Sentry 事件和可选集成回调。
- worker 在运行期把 Ultralytics 下载函数替换为直接报错，并移除子进程中的 `ULTRALYTICS_API_KEY`；不会自动下载权重、字体、数据集或依赖。
- Ultralytics 配置目录写入本次 run 目录或 Rust 提供的受保护 worker 临时目录，不读取用户全局 Ultralytics 设置；若目标不可写则回退到进程级系统临时目录并在退出时清理。
- 父进程应白名单传递子进程环境，不传入 Meridian、OpenCode 或其他服务密钥。
- `MERIDIAN_VISION_WEIGHTS` 是可选环境变量，只能指向运行者提供的可信本地 `.pt` 文件绝对路径；路径必须是真实普通文件，符号链接会被拒绝。

## `runtime` 模式

主动探测一次，输出单行：

```json
{"ready":true,"python":"3.12.16","ultralytics":"8.4.267","torch":"2.9.1+cpu","cuda":false,"device":"cpu","ocr":true,"pretrained":false,"message":"就绪"}
```

字段说明：

- `ready`：`torch`、`torchvision` 和 `ultralytics` 均可导入时为 `true`。
- `python`、`ultralytics`、`torch`：版本字符串；未安装时为 `"未安装"`。
- `cuda`、`device`：CUDA 可用时为 `true` / `"cuda:0"`，否则为 `false` / `"cpu"`。
- `ocr`：本地 OCR 包及自带模型文件可用时为 `true`；OCR 缺失不影响 `ready`，但推理请求开启 OCR 时会返回可读错误。
- `pretrained`：`MERIDIAN_VISION_WEIGHTS` 指向可信本地 `.pt` 时为 `true`。
- `message`：就绪或依赖缺失、权重无效的中文说明。

缺依赖时仍返回完整 Runtime JSON（`ready=false`），未知异常才返回 `{"error":"说明"}`。

## `train` 模式

父进程把本次训练的绝对目录作为 `cwd`，在目录下写入：

```text
input.json
images/<imageId>.jpg | images/<imageId>.png
```

`input.json` 必须是 UTF-8 无 BOM：

```json
{
  "project": {
    "id": "projectId",
    "name": "Project",
    "revision": 1,
    "classes": ["player", "enemy", "verification_required"],
    "images": [
      {
        "id": "imageId",
        "name": "frame.jpg",
        "group": "clip-1",
        "width": 1280,
        "height": 720,
        "reviewed": true,
        "boxes": [
          {"classId": 0, "x": 0.5, "y": 0.5, "w": 0.2, "h": 0.3}
        ]
      }
    ]
  },
  "valGroups": ["clip-z"],
  "options": {
    "epochs": 10,
    "imgsz": 640,
    "batch": 8,
    "device": "auto",
    "base": "scratch"
  },
  "previous": "C:/absolute/path/to/previous-best.pt"
}
```

校验与行为：

- 只允许 `reviewed=true` 的样本；出现未审核样本会整次拒绝，不会偷偷过滤后继续。
- `boxes` 坐标为中心坐标并归一化到 `0..1`，尺寸为归一化宽高；空框表示确认的负样本。
- 至少需要两个不同已审分组，且训练集至少包含一个目标框。
- `valGroups` 必须与确定性规则一致：已审分组按字典序排序，取最后 `ceil(组数/5)` 个组作为验证组。不一致会拒绝。
- 每组只进入一个 split；同一组不会跨越 train/val。
- `epochs` 范围 `1..500`，`imgsz` 范围 `128..1280` 且为 32 的整数倍，`batch` 范围 `1..32`。
- `device` 为 `auto`、`cpu` 或 `"0"`；`auto` 有 CUDA 时使用 GPU 0，否则 CPU，显式 `"0"` 在无 CUDA 时报错。
- `base="scratch"`：从 Ultralytics 自带的 `yolo11n.yaml` 从头训练，`pretrained=false`。
- `base="pretrained"`：只从 `MERIDIAN_VISION_WEIGHTS` 加载可信本地权重；变量缺失时失败，不自动下载 `yolo11n.pt`。
- `base="previous"`：只从 `input.json.previous` 指定的本项目上一成功版本 `best.pt` 微调。
- 训练固定使用单进程数据加载（`workers=0`）、`amp=false`、`plots=false`、`cache=false`，避免 Windows 子进程残留、隐式 AMP 检查和字体/图表下载。

worker 在当前目录创建：

```text
data.yaml
train/images/...
train/labels/<imageId>.txt
val/images/...
val/labels/<imageId>.txt
training/run_<随机后缀>/...
best.pt
```

`data.yaml` 使用绝对 `path`、相对 `train`/`val` 和 UTF-8 类别名。每个样本都写标签文件，负样本标签文件为空。训练成功后，最佳权重经临时文件原子替换到 `cwd/best.pt`；失败不会输出 `done`。

每个训练轮次向 `stdout` 输出：

```json
{"event":"progress","epoch":1,"metrics":{"map50":0.0,"map5095":0.0,"precision":0.0,"recall":0.0},"message":"第 1/10 轮完成"}
```

成功后输出一次：

```json
{"event":"done","epoch":10,"metrics":{"map50":0.81,"map5095":0.52,"precision":0.78,"recall":0.73},"message":"训练完成，共 10 轮，模型已保存"}
```

`metrics` 固定归一化四个指标：`map50`、`map5095`、`precision`、`recall`，范围为 `0..1`。早停时 `epoch` 为实际完成轮数；最终指标来自对最佳模型的最终验证。

失败时 `stdout` 输出 `{"error":"可读原因"}` 并以非零退出。父进程负责运行目录清理、超时与并发限制。

## `serve` 模式

`cwd` 与嵌入目录无关。父进程按行写入请求 JSON，worker 按行返回 Observation 或错误，串行处理：

```json
{
  "model": "C:/absolute/path/to/best.pt",
  "classes": ["player", "enemy", "verification_required"],
  "image": "C:/absolute/path/to/frame.jpg",
  "ocr": false,
  "confidence": 0.25,
  "roi": {"x": 0.5, "y": 0.5, "w": 0.4, "h": 0.3}
}
```

输入约束：

- `model` 可省略；省略时 `classes` 可为空数组，且必须开启 `ocr` 进行独立 OCR。
- `image` 与 `frame` 必须二选一。`image` 是父进程验证后的本地绝对路径，后缀为 `.jpg`/`.jpeg`/`.png`，文件不超过 8 MiB。
- `frame` 是纯 base64 JPEG，不允许 `data:` 前缀，解码后不超过 8 MiB。
- `confidence` 为 `0..1`，同时作为检测阈值和 OCR 输出文本的最低置信度。
- `roi` 可选，为 OCR 选区，使用全图中心坐标和归一化宽高；必须完整位于 `0..1` 内。YOLO 始终检测全图。
- `classes` 必须与模型 checkpoint 中的类别列表完全一致，否则报错。
- 设备自动选择：有 CUDA 时使用 `cuda:0`，否则 CPU。
- 图像限制：文件/base64 解码后不超过 8 MiB，单边不超过 16384，像素数不超过 3200 万；超出时返回错误。

RapidOCR 固定使用以下本地配置，避免小块 ROI 被放大到 736 导致额外耗时：

```text
text_score=0.0
det_limit_type="max"
det_limit_side_len=960
intra_op_num_threads=1..4（优先沿用父进程设置的 OMP/TORCH 线程限制）
inter_op_num_threads=1
```

`det_limit_type="max"` 只缩小大图，不放大 ROI；`text_score=0.0` 让安全关键词检查先于 UI 置信度过滤执行。ROI 宽或高折算到像素后小于 4 时视为极小选区，直接跳过 OCR 并返回空文本，不初始化/调用 OCR 引擎。单行 OCR 结果最多 300 条、每条 512 字符，避免超过父进程的逐行协议上限。

正常 Observation：

```json
{
  "detections": [
    {"classId": 0, "x": 0.5, "y": 0.4, "w": 0.2, "h": 0.3, "confidence": 0.91}
  ],
  "texts": [
    {"text": "Hello", "confidence": 0.93, "x": 0.5, "y": 0.2, "w": 0.1, "h": 0.04}
  ],
  "latencyMs": 18,
  "blocked": false
}
```

检测框与 OCR 文本坐标均为全图归一化中心坐标；OCR 位于 ROI 时，结果会换算回全图坐标。热进程只缓存 1 个模型；同一路径重复请求复用模型，路径、文件大小或修改时间变化时切换模型。OCR 引擎在首次 OCR 请求时惰性初始化并复用。单次错误不会退出 `serve` 循环，下一条请求继续处理；进程在 `stdin` EOF 时正常退出，实际超时、闲置退出和进程树终止由 Rust 端管理。

### 验证挑战安全中止

以下任一情况都会返回：

```json
{"detections":[],"texts":[],"latencyMs":12,"blocked":true,"reason":"检测到验证挑战，已暂停并交由人工处理"}
```

- YOLO 类别名命中 `verification_required` 及等价的安全挑战类别（包括中文“验证码/安全验证”等）。检测使用独立安全下限 `min(confidence, 0.10)`，调高 UI 阈值不会绕过该检查。
- 本次 OCR 文本命中验证挑战关键词，包括“验证/验证码/人机验证/安全验证/滑块验证/拖动滑块/请完成验证”、`captcha`、`verify`、`verification`、`human verification`、`I'm not a robot`、`select all images`、`complete the challenge` 等。关键词检查使用独立安全下限 `min(confidence, 0.30)`。

命中后不会返回部分检测或 OCR 文本，也不会提供答案、求解、规避或绕过能力。父进程收到后应暂停自动化并交由人工处理。

## 离线单元测试

测试只使用临时目录、合成图像和 fake 模型，不加载外网资源，不执行真实训练：

```powershell
.\.venv-vision\Scripts\python.exe -I -u -X utf8 -m unittest discover -s tools\vision\tests -v
```

覆盖内容：

- 验证挑战类别/中英文关键词检测与安全清空；
- ROI、中心坐标、OCR 全图坐标换算和检测/OCR 置信度过滤；
- 严格 base64 JPEG 帧、路径/后缀/符号链接/越界与输入 schema 校验；
- 确定性分组划分、仅已审样本、负样本空标签、`data.yaml` 与训练进度/早停/原子保存；
- 热缓存单模型、OCR/ROI、安全阻断和 `serve` 逐行协议容错；
- 子进程 stdout 纯 JSON 与失败非零退出。
