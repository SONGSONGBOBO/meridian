from __future__ import annotations

import json
import os
import shutil
import uuid
from pathlib import Path
from typing import Any

from contracts import (
    MAX_IMAGE_PIXELS,
    MAX_TRAIN_INPUT_BYTES,
    SampleSpec,
    TrainingConfig,
    WorkerError,
    format_yolo_label,
)


def load_training_input(path: Path) -> Any:
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise WorkerError("无法读取 input.json") from exc
    if not raw:
        raise WorkerError("input.json 为空")
    if len(raw) > MAX_TRAIN_INPUT_BYTES:
        raise WorkerError("input.json 超过大小上限")
    if raw.startswith(b"\xef\xbb\xbf"):
        raise WorkerError("input.json 必须是 UTF-8 无 BOM")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise WorkerError("input.json 不是有效 UTF-8") from exc
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise WorkerError("input.json 不是有效 JSON") from exc


def _reset_child_directory(root: Path, name: str) -> Path:
    target = root / name
    if target.is_symlink() or (
        hasattr(target, "is_junction") and target.is_junction()
    ):
        raise WorkerError(f"{name} 目录不能是链接")
    if target.exists():
        try:
            resolved = target.resolve(strict=True)
        except OSError as exc:
            raise WorkerError(f"{name} 目录不可访问") from exc
        if resolved.parent != root:
            raise WorkerError(f"{name} 目录越界")
        if resolved.is_dir():
            shutil.rmtree(resolved)
        else:
            resolved.unlink()
    target.mkdir(parents=False, exist_ok=False)
    return target


def _verify_training_image(sample: SampleSpec) -> None:
    try:
        from PIL import Image
    except Exception as exc:
        raise WorkerError("缺少 Pillow，无法校验训练图片") from exc
    expected_format = (
        "JPEG" if sample.image_path.suffix.lower() in {".jpg", ".jpeg"} else "PNG"
    )
    try:
        with Image.open(sample.image_path) as image:
            if image.size != (sample.width, sample.height):
                raise WorkerError(
                    f"样本 {sample.id} 图片真实尺寸与项目记录不一致"
                )
            if (image.format or "").upper() != expected_format:
                raise WorkerError(f"样本 {sample.id} 图片格式与后缀不一致")
            if sample.width * sample.height > MAX_IMAGE_PIXELS:
                raise WorkerError(f"样本 {sample.id} 像素数量超过上限")
            image.verify()
    except WorkerError:
        raise
    except Exception as exc:
        raise WorkerError(f"样本 {sample.id} 图片无法解码") from exc


def _link_or_copy(source: Path, destination: Path) -> None:
    try:
        os.link(source, destination)
        return
    except OSError:
        pass
    try:
        shutil.copy2(source, destination)
    except OSError as exc:
        raise WorkerError(f"无法写入训练图片: {destination.name}") from exc


def _write_label_file(destination: Path, sample: SampleSpec) -> None:
    lines = [format_yolo_label(box) for box in sample.boxes]
    content = "\n".join(lines)
    if content:
        content += "\n"
    try:
        with destination.open("w", encoding="utf-8", newline="\n") as handle:
            handle.write(content)
    except OSError as exc:
        raise WorkerError(f"无法写入标签: {destination.name}") from exc


def _write_data_yaml(config: TrainingConfig) -> Path:
    try:
        import yaml
    except Exception as exc:
        raise WorkerError("缺少 PyYAML，无法生成 data.yaml") from exc
    data_path = config.run_dir / "data.yaml"
    temporary_path = (
        config.run_dir / f".data.yaml.{os.getpid()}.{uuid.uuid4().hex}.tmp"
    )
    payload = {
        "path": str(config.run_dir),
        "train": "train/images",
        "val": "val/images",
        "nc": len(config.classes),
        "names": list(config.classes),
    }
    try:
        with temporary_path.open("w", encoding="utf-8", newline="\n") as handle:
            yaml.safe_dump(
                payload,
                handle,
                allow_unicode=True,
                sort_keys=False,
                default_flow_style=False,
            )
        os.replace(temporary_path, data_path)
    except OSError as exc:
        temporary_path.unlink(missing_ok=True)
        raise WorkerError("无法写入 data.yaml") from exc
    return data_path


def prepare_dataset(config: TrainingConfig) -> dict[str, Any]:
    root = config.run_dir
    train_root = _reset_child_directory(root, "train")
    val_root = _reset_child_directory(root, "val")
    split_roots = {"train": train_root, "val": val_root}
    split_samples = {
        "train": config.train_samples,
        "val": config.val_samples,
    }
    for split_name, split_root in split_roots.items():
        images_dir = split_root / "images"
        labels_dir = split_root / "labels"
        images_dir.mkdir(parents=False, exist_ok=False)
        labels_dir.mkdir(parents=False, exist_ok=False)
        for sample in split_samples[split_name]:
            _verify_training_image(sample)
            suffix = sample.image_path.suffix.lower()
            destination_image = images_dir / f"{sample.id}{suffix}"
            destination_label = labels_dir / f"{sample.id}.txt"
            _link_or_copy(sample.image_path, destination_image)
            _write_label_file(destination_label, sample)
    data_path = _write_data_yaml(config)
    return {
        "data_yaml": str(data_path),
        "trainCount": len(config.train_samples),
        "valCount": len(config.val_samples),
    }
