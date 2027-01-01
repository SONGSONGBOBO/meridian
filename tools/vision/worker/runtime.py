from __future__ import annotations

import importlib
import importlib.metadata
import importlib.util
import os
import platform
from pathlib import Path
from typing import Any

from contracts import WorkerError, validate_model_file
from offline import configure_offline_environment, lock_ultralytics_offline


def _short_error(exc: BaseException, limit: int = 240) -> str:
    message = " ".join(str(exc).split())
    return message[:limit] if message else type(exc).__name__


def _installed_version(package_name: str) -> str:
    try:
        return importlib.metadata.version(package_name)
    except importlib.metadata.PackageNotFoundError:
        return "未安装"
    except Exception:
        return "未知"


def _probe_ocr() -> tuple[bool, str]:
    try:
        spec = importlib.util.find_spec("rapidocr_onnxruntime")
        if spec is None:
            return False, "未安装 rapidocr-onnxruntime"
        package = importlib.import_module("rapidocr_onnxruntime")
        from rapidocr_onnxruntime import RapidOCR

        package_file = getattr(package, "__file__", None)
        if not package_file:
            return False, "OCR 包路径无效"
        models_dir = Path(package_file).resolve().parent / "models"
        model_files = [
            path
            for path in models_dir.glob("*.onnx")
            if path.is_file() and path.stat().st_size > 0
        ]
        if RapidOCR is None or len(model_files) < 3:
            return False, "OCR 模型文件不完整"
        return True, ""
    except Exception as exc:
        return False, f"OCR 不可用: {_short_error(exc)}"


def probe_runtime(weights_env: str | None = None) -> dict[str, Any]:
    configure_offline_environment()
    errors: list[str] = []

    torch_version = _installed_version("torch")
    torch_ok = False
    cuda_available = False
    device = "不可用"
    try:
        import torch

        torch_ok = True
        torch_version = str(getattr(torch, "__version__", torch_version))
        try:
            cuda_available = bool(torch.cuda.is_available())
        except Exception:
            cuda_available = False
        device = "cuda:0" if cuda_available else "cpu"
    except Exception as exc:
        errors.append(f"torch 不可用: {_short_error(exc)}")

    ultralytics_version = _installed_version("ultralytics")
    ultralytics_ok = False
    try:
        lock_ultralytics_offline()
        import ultralytics

        ultralytics_version = str(
            getattr(ultralytics, "__version__", ultralytics_version)
        )
        ultralytics_ok = True
    except Exception as exc:
        errors.append(f"ultralytics 不可用: {_short_error(exc)}")

    torchvision_ok = False
    try:
        import torchvision

        torchvision_ok = True
    except Exception as exc:
        errors.append(f"torchvision 不可用: {_short_error(exc)}")

    support_dependencies_ok = True
    for module_name, display_name in (("PIL", "Pillow"), ("yaml", "PyYAML")):
        try:
            importlib.import_module(module_name)
        except Exception as exc:
            support_dependencies_ok = False
            errors.append(f"{display_name} 不可用: {_short_error(exc)}")

    ocr_available, ocr_message = _probe_ocr()

    raw_weights = (
        os.environ.get("MERIDIAN_VISION_WEIGHTS")
        if weights_env is None
        else weights_env
    )
    pretrained_available = False
    weights_message = ""
    if raw_weights:
        try:
            validate_model_file(raw_weights, "MERIDIAN_VISION_WEIGHTS")
            pretrained_available = True
        except WorkerError as exc:
            weights_message = str(exc)

    ready = (
        torch_ok
        and ultralytics_ok
        and torchvision_ok
        and support_dependencies_ok
    )
    if ready:
        notes: list[str] = []
        if not ocr_available:
            notes.append(f"OCR 不可用：{ocr_message}")
        if weights_message:
            notes.append(f"预训练权重不可用：{weights_message}")
        message = "就绪" if not notes else "就绪；" + "；".join(notes)
    else:
        message = "训练与推理不可用：" + "；".join(errors)
        if not ocr_available:
            message += f"；OCR 不可用：{ocr_message}"
        if weights_message:
            message += f"；预训练权重不可用：{weights_message}"

    return {
        "ready": ready,
        "python": platform.python_version(),
        "ultralytics": ultralytics_version,
        "torch": torch_version,
        "cuda": cuda_available,
        "device": device,
        "ocr": ocr_available,
        "pretrained": pretrained_available,
        "message": message,
    }
