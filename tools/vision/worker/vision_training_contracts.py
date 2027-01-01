from __future__ import annotations

import math
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping

from vision_common import (
    MAX_BOXES_PER_SAMPLE,
    MAX_IMAGE_BYTES,
    MAX_IMAGE_PIXELS,
    MAX_IMAGE_SIDE,
    MAX_SAMPLES,
    WorkerError,
    _IMAGE_ID_RE,
    _as_finite_float,
    _as_int,
    validate_classes,
    validate_model_file,
)


@dataclass(frozen=True)
class BoxSpec:
    class_id: int
    x: float
    y: float
    w: float
    h: float


@dataclass(frozen=True)
class SampleSpec:
    id: str
    group: str
    width: int
    height: int
    boxes: tuple[BoxSpec, ...]
    image_path: Path


@dataclass(frozen=True)
class TrainOptions:
    epochs: int
    imgsz: int
    batch: int
    device: str
    base: str


@dataclass(frozen=True)
class TrainingConfig:
    run_dir: Path
    classes: tuple[str, ...]
    train_samples: tuple[SampleSpec, ...]
    val_samples: tuple[SampleSpec, ...]
    options: TrainOptions
    weights_path: Path | None


def format_yolo_label(box: BoxSpec) -> str:
    return (
        f"{box.class_id} "
        f"{box.x:.8f} {box.y:.8f} {box.w:.8f} {box.h:.8f}"
    )


def _locate_sample_image(
    images_dir: Path,
    samples_root: Path,
    image_id: str,
) -> Path:
    if not isinstance(image_id, str) or not _IMAGE_ID_RE.fullmatch(image_id):
        raise WorkerError("样本 id 不合法")
    candidates: list[Path] = []
    for suffix in (".jpg", ".png"):
        candidate = images_dir / f"{image_id}{suffix}"
        if candidate.exists() or candidate.is_symlink():
            candidates.append(candidate)
    if not candidates:
        raise WorkerError(f"样本图片不存在: {image_id}")
    if len(candidates) > 1:
        raise WorkerError(f"样本同时存在 jpg 与 png: {image_id}")
    candidate = candidates[0]
    if candidate.is_symlink():
        raise WorkerError(f"样本图片不能是符号链接: {image_id}")
    try:
        resolved = candidate.resolve(strict=True)
    except OSError as exc:
        raise WorkerError(f"样本图片不可访问: {image_id}") from exc
    if resolved.parent != images_dir or not resolved.is_relative_to(samples_root):
        raise WorkerError(f"样本图片越界: {image_id}")
    if not resolved.is_file():
        raise WorkerError(f"样本图片不是普通文件: {image_id}")
    size = resolved.stat().st_size
    if size <= 0 or size > MAX_IMAGE_BYTES:
        raise WorkerError(f"样本图片大小无效: {image_id}")
    return resolved


def _validate_box(
    raw: Any,
    class_count: int,
    sample_id: str,
    index: int,
) -> BoxSpec:
    if not isinstance(raw, Mapping):
        raise WorkerError(f"样本 {sample_id} 的标注框 {index} 必须是对象")
    for key in ("classId", "x", "y", "w", "h"):
        if key not in raw:
            raise WorkerError(f"样本 {sample_id} 的标注框 {index} 缺少 {key}")
    class_id = _as_int(raw["classId"], "classId", 0, class_count - 1)
    x = _as_finite_float(raw["x"], "x")
    y = _as_finite_float(raw["y"], "y")
    width = _as_finite_float(raw["w"], "w")
    height = _as_finite_float(raw["h"], "h")
    if width <= 0 or height <= 0:
        raise WorkerError(f"样本 {sample_id} 的标注框 {index} 宽高必须大于 0")
    tolerance = 1e-4
    x0 = x - width / 2
    x1 = x + width / 2
    y0 = y - height / 2
    y1 = y + height / 2
    if (
        min(x0, y0) < -tolerance
        or max(x1, y1) > 1 + tolerance
        or x < -tolerance
        or x > 1 + tolerance
        or y < -tolerance
        or y > 1 + tolerance
    ):
        raise WorkerError(f"样本 {sample_id} 的标注框 {index} 超出归一化范围")
    x0 = min(1.0, max(0.0, x0))
    x1 = min(1.0, max(0.0, x1))
    y0 = min(1.0, max(0.0, y0))
    y1 = min(1.0, max(0.0, y1))
    clamped_width = x1 - x0
    clamped_height = y1 - y0
    if clamped_width <= 0 or clamped_height <= 0:
        raise WorkerError(f"样本 {sample_id} 的标注框 {index} 面积无效")
    return BoxSpec(
        class_id=class_id,
        x=(x0 + x1) / 2,
        y=(y0 + y1) / 2,
        w=clamped_width,
        h=clamped_height,
    )


def validate_training_input(
    body: Any,
    run_dir: Path,
    weights_env: str | None = None,
) -> TrainingConfig:
    if not isinstance(body, Mapping):
        raise WorkerError("input.json 必须是 JSON 对象")
    if not isinstance(run_dir, Path) or not run_dir.is_absolute():
        raise WorkerError("run dir 必须是绝对路径")
    try:
        resolved_run_dir = run_dir.resolve(strict=True)
    except OSError as exc:
        raise WorkerError("run dir 不存在或不可访问") from exc
    if not resolved_run_dir.is_dir():
        raise WorkerError("run dir 必须是目录")

    project = body.get("project")
    if not isinstance(project, Mapping):
        raise WorkerError("project 必须是对象")
    classes = validate_classes(project.get("classes"), require_nonempty=True)
    raw_images = project.get("images")
    if not isinstance(raw_images, list) or not raw_images:
        raise WorkerError("project.images 不能为空")
    if len(raw_images) > MAX_SAMPLES:
        raise WorkerError(f"样本数量不能超过 {MAX_SAMPLES}")

    images_dir_raw = resolved_run_dir / "images"
    if images_dir_raw.is_symlink():
        raise WorkerError("images 目录不能是符号链接")
    try:
        images_dir = images_dir_raw.resolve(strict=True)
    except OSError as exc:
        raise WorkerError("images 目录不存在") from exc
    if images_dir.parent != resolved_run_dir or not images_dir.is_dir():
        raise WorkerError("images 目录越界或不是目录")

    samples: list[SampleSpec] = []
    seen_ids: set[str] = set()
    group_names: set[str] = set()
    for sample_index, raw_sample in enumerate(raw_images):
        if not isinstance(raw_sample, Mapping):
            raise WorkerError(f"project.images[{sample_index}] 必须是对象")
        for key in ("id", "group", "width", "height", "reviewed", "boxes"):
            if key not in raw_sample:
                raise WorkerError(f"project.images[{sample_index}] 缺少 {key}")
        sample_id = raw_sample["id"]
        if not isinstance(sample_id, str):
            raise WorkerError("样本 id 必须是字符串")
        if sample_id in seen_ids:
            raise WorkerError(f"样本 id 重复: {sample_id}")
        if raw_sample["reviewed"] is not True:
            raise WorkerError(f"未审核样本不能参与训练: {sample_id}")
        group = raw_sample["group"]
        if (
            not isinstance(group, str)
            or not group.strip()
            or len(group) > 256
            or any(ord(char) < 32 or ord(char) == 127 for char in group)
        ):
            raise WorkerError(f"样本 {sample_id} 的 group 不合法")
        width = _as_int(raw_sample["width"], "width", 1, MAX_IMAGE_SIDE)
        height = _as_int(raw_sample["height"], "height", 1, MAX_IMAGE_SIDE)
        if width * height > MAX_IMAGE_PIXELS:
            raise WorkerError(f"样本 {sample_id} 像素数量超过上限")
        raw_boxes = raw_sample["boxes"]
        if not isinstance(raw_boxes, list):
            raise WorkerError(f"样本 {sample_id} 的 boxes 必须是数组")
        if len(raw_boxes) > MAX_BOXES_PER_SAMPLE:
            raise WorkerError(f"样本 {sample_id} 的目标框过多")
        boxes = tuple(
            _validate_box(raw_box, len(classes), sample_id, box_index)
            for box_index, raw_box in enumerate(raw_boxes)
        )
        image_path = _locate_sample_image(images_dir, resolved_run_dir, sample_id)
        seen_ids.add(sample_id)
        group_names.add(group)
        samples.append(
            SampleSpec(
                id=sample_id,
                group=group,
                width=width,
                height=height,
                boxes=boxes,
                image_path=image_path,
            )
        )

    ordered_groups = sorted(group_names)
    if len(ordered_groups) < 2:
        raise WorkerError("至少需要两个不同分组的已审样本")
    val_count = math.ceil(len(ordered_groups) / 5)
    expected_val_groups = set(ordered_groups[-val_count:])

    raw_val_groups = body.get("valGroups")
    if not isinstance(raw_val_groups, list) or any(
        not isinstance(item, str) for item in raw_val_groups
    ):
        raise WorkerError("valGroups 必须是字符串数组")
    if len(set(raw_val_groups)) != len(raw_val_groups):
        raise WorkerError("valGroups 不能包含重复分组")
    if set(raw_val_groups) != expected_val_groups:
        raise WorkerError("valGroups 与确定性分组划分不一致")

    train_samples = tuple(
        sample for sample in samples if sample.group not in expected_val_groups
    )
    val_samples = tuple(
        sample for sample in samples if sample.group in expected_val_groups
    )
    if not train_samples or not val_samples:
        raise WorkerError("训练集与验证集都必须至少包含一个已审分组")
    if sum(len(sample.boxes) for sample in train_samples) < 1:
        raise WorkerError("训练集至少需要一个目标框")

    raw_options = body.get("options")
    if not isinstance(raw_options, Mapping):
        raise WorkerError("options 必须是对象")
    for key in ("epochs", "imgsz", "batch", "device", "base"):
        if key not in raw_options:
            raise WorkerError(f"options.{key} 缺失")
    epochs = _as_int(raw_options["epochs"], "epochs", 1, 500)
    imgsz = _as_int(raw_options["imgsz"], "imgsz", 128, 1280)
    if imgsz % 32 != 0:
        raise WorkerError("imgsz 必须是 32 的整数倍")
    batch = _as_int(raw_options["batch"], "batch", 1, 32)
    device = raw_options["device"]
    if not isinstance(device, str) or device not in {"auto", "cpu", "0"}:
        raise WorkerError("device 必须是 auto、cpu 或 0")
    base = raw_options["base"]
    if not isinstance(base, str) or base not in {
        "scratch",
        "pretrained",
        "previous",
    }:
        raise WorkerError("base 必须是 scratch、pretrained 或 previous")

    weights_path: Path | None = None
    if base == "pretrained":
        if weights_env is None:
            weights_env = os.environ.get("MERIDIAN_VISION_WEIGHTS")
        if weights_env is None or weights_env == "":
            raise WorkerError(
                "未配置 MERIDIAN_VISION_WEIGHTS，无法使用 pretrained 模式"
            )
        weights_path = validate_model_file(
            weights_env,
            "MERIDIAN_VISION_WEIGHTS",
        )
    elif base == "previous":
        previous = body.get("previous")
        if previous is None:
            raise WorkerError("previous 模式缺少 previous 权重路径")
        weights_path = validate_model_file(previous, "previous")

    return TrainingConfig(
        run_dir=resolved_run_dir,
        classes=classes,
        train_samples=train_samples,
        val_samples=val_samples,
        options=TrainOptions(
            epochs=epochs,
            imgsz=imgsz,
            batch=batch,
            device=device,
            base=base,
        ),
        weights_path=weights_path,
    )
