# Meridian Vision Burn worker

独立的可选 Rust 可执行文件，通过 Montgomery 0.2.2 和 WGPU 训练 YOLO11n 并推理本地 Burnpack 检测模型。该工具及其 Montgomery 依赖按 GNU AGPL v3 授权。随工具提供 [许可证全文](LICENSE)。

## Windows 构建

在 Meridian 仓库根目录运行以下 PowerShell 命令。构建需要 Rust 和 MSVC 工具链，运行需要可用的 WGPU 适配器。

```powershell
$env:CARGO_TARGET_DIR = Join-Path (Get-Location) '.scratch/burn-target'
cargo build --locked --release -j 4 --manifest-path tools/vision/burn/Cargo.toml
cargo test --locked --release -j 4 --manifest-path tools/vision/burn/Cargo.toml
```

可执行文件位于 `.scratch/burn-target/release/meridian-vision-burn.exe`。测试覆盖训练快照的类别顺序、验证分组和空标签，以及推理框归一化、验证挑战拦截、预热请求校验和缓存隔离。

## 训练

将进程工作目录设为 Meridian 服务端生成的训练快照目录，然后调用 `meridian-vision-burn.exe train`。该目录包含 `input.json` 和 `images/`，训练选项的 `device` 为 `auto`。

- `scratch` 初始化 YOLO11n。
- `previous` 读取快照中 `previous` 指定的本地 YOLO11n `.bpk` 绝对路径，并以该模型为起点微调。
- `pretrained` 从进程环境变量 `MERIDIAN_VISION_BURN_WEIGHTS` 指定的本地 YOLO11n `.bpk` 绝对路径初始化。权重由调用者提供。

工具按快照中的 `valGroups` 转换 YOLO 数据集，保留已审核的负样本。每次运行的 `data.yaml`、拆分、检查点和验证日志位于独立的 `training/burn-*/` 子目录。训练成功后原子发布工作目录下的 `best.bpk`。

stdout 以 UTF-8 NDJSON 发送 `progress` 和 `done`。每条事件包含 `event`、`epoch`、`metrics` 和 `message`。进度使用该轮验证的真实 `map50`、`map5095`、`precision` 和 `recall`，结束事件使用所导出最佳权重的验证指标。`done.epoch` 是实际完成的轮数。

训练默认使用 CubeCL 的 Minimal 调优，并关闭启动时的吞吐探测。调用者可通过进程环境变量 `CUBECL_AUTOTUNE_LEVEL=balanced` 选择 Balanced 调优。

## 常驻推理

调用 `meridian-vision-burn.exe serve`，向 stdin 发送一行 UTF-8 JSON，并从 stdout 读取对应的一行响应。请求包含 `.bpk` 的绝对 `model` 路径，与模型元数据顺序一致的 `classes`，以及 `confidence` 和 `ocr: false`。通过 `image` 传入绝对路径的 JPG、JPEG 或 PNG，或通过 `frame` 传入纯 base64 JPEG。

响应包含 `detections`、空 `texts`、`latencyMs` 和 `blocked`。YOLO11n 按模型记录的输入尺寸复用训练验证的方形预处理，检测框映射回原图归一化中心坐标和尺寸。验证挑战类别按 `min(confidence, 0.1)` 检查，命中时响应 `blocked: true`，同时清空检测结果并返回 `reason`。两种模式的协议错误响应均为 `{"error":"…"}`。

图像文件和解码后的 JPEG 帧均限制为 8 MiB，最长边为 16,384 像素，总像素数上限为 32,000,000。推理模型保留在 worker 进程内，适用于同一版本的连续帧。

预热请求包含 `model`、`classes`、`confidence`、`ocr: false` 和 `warmup: true`。只要请求含 `image`、`frame` 或 `roi` 键，就会返回错误。工具用纯色图在该请求对应的缓存 Predictor 上运行一次，返回空 `detections`、空 `texts`、`latencyMs` 和 `blocked: false`。

## GPU 调优缓存

服务端可将受保护的现有普通目录的绝对路径传入 `MERIDIAN_VISION_BURN_CACHE`。训练和推理分别使用其 `train/` 和 `serve/` 子目录，可跨 worker 进程复用调优结果。该变量未设置时，训练把缓存写入该次尝试的 `training/burn-*/gpu-cache/`，推理使用进程内缓存。
