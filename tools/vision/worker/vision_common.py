from __future__ import annotations

import base64
import binascii
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_MODEL_BYTES = 512 * 1024 * 1024
MAX_IMAGE_PIXELS = 32_000_000
MAX_IMAGE_SIDE = 16_384
MAX_FRAME_BASE64_CHARS = ((MAX_IMAGE_BYTES + 2) // 3) * 4
MAX_SAMPLES = 2000
MAX_BOXES_PER_SAMPLE = 5000
MAX_CLASSES = 1000
MAX_CLASS_NAME_LENGTH = 256
MAX_OCR_TEXTS = 300
MAX_OCR_TEXT_LENGTH = 512
MAX_TRAIN_INPUT_BYTES = 64 * 1024 * 1024
MIN_OCR_ROI_SIDE = 4

IMAGE_SUFFIXES = (".jpg", ".jpeg", ".png")
MODEL_SUFFIXES = (".pt",)

_IMAGE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")


class WorkerError(RuntimeError):
    pass


@dataclass(frozen=True)
class Roi:
    x: float
    y: float
    w: float
    h: float


@dataclass(frozen=True)
class InferRequest:
    model: Path | None
    classes: tuple[str, ...]
    image: Path | None
    frame_bytes: bytes | None
    ocr: bool
    confidence: float
    roi: Roi | None


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _as_finite_float(value: Any, name: str) -> float:
    if not _is_number(value):
        raise WorkerError(f"{name} 必须是数字")
    result = float(value)
    if not math.isfinite(result):
        raise WorkerError(f"{name} 必须是有限数字")
    return result


def _as_int(value: Any, name: str, minimum: int, maximum: int) -> int:
    if not isinstance(value, int) or isinstance(value, bool):
        raise WorkerError(f"{name} 必须是整数")
    if value < minimum or value > maximum:
        raise WorkerError(f"{name} 必须在 {minimum}..{maximum} 之间")
    return value


def validate_classes(value: Any, require_nonempty: bool) -> tuple[str, ...]:
    if not isinstance(value, list):
        raise WorkerError("classes 必须是字符串数组")
    if len(value) > MAX_CLASSES:
        raise WorkerError(f"类别数量不能超过 {MAX_CLASSES}")
    if require_nonempty and not value:
        raise WorkerError("classes 不能为空")
    classes: list[str] = []
    seen: set[str] = set()
    for index, item in enumerate(value):
        if not isinstance(item, str) or not item.strip():
            raise WorkerError(f"classes[{index}] 必须是非空字符串")
        if len(item) > MAX_CLASS_NAME_LENGTH:
            raise WorkerError(f"classes[{index}] 长度超过 {MAX_CLASS_NAME_LENGTH}")
        if any(ord(char) < 32 or ord(char) == 127 for char in item):
            raise WorkerError(f"classes[{index}] 不能包含控制字符")
        if item in seen:
            raise WorkerError(f"类别名重复: {item}")
        seen.add(item)
        classes.append(item)
    return tuple(classes)


def validate_roi(value: Any) -> Roi | None:
    if value is None:
        return None
    if not isinstance(value, Mapping):
        raise WorkerError("roi 必须是对象")
    for key in ("x", "y", "w", "h"):
        if key not in value:
            raise WorkerError(f"roi.{key} 缺失")
    x = _as_finite_float(value["x"], "roi.x")
    y = _as_finite_float(value["y"], "roi.y")
    width = _as_finite_float(value["w"], "roi.w")
    height = _as_finite_float(value["h"], "roi.h")
    if width <= 0 or height <= 0:
        raise WorkerError("roi 的宽高必须大于 0")
    tolerance = 1e-4
    x0 = x - width / 2
    x1 = x + width / 2
    y0 = y - height / 2
    y1 = y + height / 2
    if min(x0, y0) < -tolerance or max(x1, y1) > 1 + tolerance:
        raise WorkerError("roi 必须位于图像 0..1 范围内")
    x0 = min(1.0, max(0.0, x0))
    x1 = min(1.0, max(0.0, x1))
    y0 = min(1.0, max(0.0, y0))
    y1 = min(1.0, max(0.0, y1))
    if x1 <= x0 or y1 <= y0:
        raise WorkerError("roi 面积必须大于 0")
    return Roi(
        x=(x0 + x1) / 2,
        y=(y0 + y1) / 2,
        w=x1 - x0,
        h=y1 - y0,
    )


def compute_roi_pixels(
    image_size: tuple[int, int],
    roi: Roi | None,
) -> tuple[int, int, int, int]:
    width, height = image_size
    if width <= 0 or height <= 0:
        raise WorkerError("图像尺寸无效")
    if roi is None:
        return 0, 0, width, height
    x0 = math.floor((roi.x - roi.w / 2) * width)
    x1 = math.ceil((roi.x + roi.w / 2) * width)
    y0 = math.floor((roi.y - roi.h / 2) * height)
    y1 = math.ceil((roi.y + roi.h / 2) * height)
    x0 = max(0, min(width - 1, x0))
    y0 = max(0, min(height - 1, y0))
    x1 = max(x0 + 1, min(width, x1))
    y1 = max(y0 + 1, min(height, y1))
    return x0, y0, x1, y1


def _validate_local_file(
    raw: Any,
    label: str,
    suffixes: Sequence[str],
    maximum_size: int,
) -> Path:
    if not isinstance(raw, str) or not raw or not raw.strip():
        raise WorkerError(f"{label} 必须是非空绝对路径")
    if "\x00" in raw:
        raise WorkerError(f"{label} 包含非法字符")
    path = Path(raw)
    if not path.is_absolute():
        raise WorkerError(f"{label} 必须是绝对路径")
    try:
        if path.is_symlink():
            raise WorkerError(f"{label} 不能是符号链接")
        resolved = path.resolve(strict=True)
    except WorkerError:
        raise
    except OSError as exc:
        raise WorkerError(f"{label} 不存在或不可访问") from exc
    if not resolved.is_file():
        raise WorkerError(f"{label} 必须是普通文件")
    if resolved.suffix.lower() not in suffixes:
        expected = "/".join(suffixes)
        raise WorkerError(f"{label} 后缀必须是 {expected}")
    size = resolved.stat().st_size
    if size <= 0:
        raise WorkerError(f"{label} 不能为空文件")
    if size > maximum_size:
        raise WorkerError(f"{label} 超过大小上限")
    return resolved


def validate_model_file(raw: Any, label: str = "权重") -> Path:
    return _validate_local_file(raw, label, MODEL_SUFFIXES, MAX_MODEL_BYTES)


def _decode_frame(value: Any) -> bytes:
    if not isinstance(value, str) or not value:
        raise WorkerError("frame 必须是非空 base64 字符串")
    if value.startswith("data:"):
        raise WorkerError("frame 必须是纯 base64，不能包含 data URL 前缀")
    if len(value) > MAX_FRAME_BASE64_CHARS:
        raise WorkerError("frame 超过大小上限")
    try:
        ascii_bytes = value.encode("ascii")
        decoded = base64.b64decode(ascii_bytes, validate=True)
    except (UnicodeEncodeError, ValueError, binascii.Error) as exc:
        raise WorkerError("frame 不是有效的 base64") from exc
    if not decoded or len(decoded) > MAX_IMAGE_BYTES:
        raise WorkerError("frame 超过大小上限或为空")
    if not decoded.startswith(b"\xff\xd8\xff"):
        raise WorkerError("frame 必须是 JPEG 图像")
    return decoded


def validate_infer_request(body: Any) -> InferRequest:
    if not isinstance(body, Mapping):
        raise WorkerError("推理请求必须是 JSON 对象")
    if "classes" not in body:
        raise WorkerError("classes 缺失")
    classes = validate_classes(body.get("classes"), require_nonempty=False)
    if "ocr" not in body or not isinstance(body.get("ocr"), bool):
        raise WorkerError("ocr 必须是布尔值")
    ocr = body["ocr"]
    if "confidence" not in body:
        raise WorkerError("confidence 缺失")
    confidence = _as_finite_float(body.get("confidence"), "confidence")
    if confidence < 0.0 or confidence > 1.0:
        raise WorkerError("confidence 必须在 0..1 之间")
    roi = validate_roi(body.get("roi"))

    raw_model = body.get("model")
    model_path: Path | None = None
    if raw_model is not None:
        model_path = validate_model_file(raw_model, "model")
        if not classes:
            raise WorkerError("提供 model 时 classes 不能为空")
    elif not ocr:
        raise WorkerError("model 缺失时必须开启 OCR")

    raw_image = body.get("image")
    raw_frame = body.get("frame")
    has_image = raw_image is not None
    has_frame = raw_frame is not None
    if has_image == has_frame:
        raise WorkerError("image 与 frame 必须二选一")

    image_path: Path | None = None
    frame_bytes: bytes | None = None
    if has_image:
        image_path = _validate_local_file(
            raw_image,
            "image",
            IMAGE_SUFFIXES,
            MAX_IMAGE_BYTES,
        )
    else:
        frame_bytes = _decode_frame(raw_frame)

    return InferRequest(
        model=model_path,
        classes=classes,
        image=image_path,
        frame_bytes=frame_bytes,
        ocr=ocr,
        confidence=confidence,
        roi=roi,
    )


def normalize_xywh(
    x: Any,
    y: Any,
    width: Any,
    height: Any,
) -> tuple[float, float, float, float] | None:
    x_value = float(x)
    y_value = float(y)
    width_value = float(width)
    height_value = float(height)
    if not all(
        math.isfinite(item)
        for item in (x_value, y_value, width_value, height_value)
    ):
        raise WorkerError("检测框包含非有限数值")
    if width_value <= 0.0 or height_value <= 0.0:
        return None
    x0 = max(0.0, min(1.0, x_value - width_value / 2))
    x1 = max(0.0, min(1.0, x_value + width_value / 2))
    y0 = max(0.0, min(1.0, y_value - height_value / 2))
    y1 = max(0.0, min(1.0, y_value + height_value / 2))
    if x1 - x0 <= 1e-9 or y1 - y0 <= 1e-9:
        return None
    return (
        round((x0 + x1) / 2, 6),
        round((y0 + y1) / 2, 6),
        round(x1 - x0, 6),
        round(y1 - y0, 6),
    )


def normalize_metrics(raw: Any) -> dict[str, float]:
    result = {
        "map50": 0.0,
        "map5095": 0.0,
        "precision": 0.0,
        "recall": 0.0,
    }
    if not isinstance(raw, Mapping):
        return result
    for key, value in raw.items():
        if not _is_number(value):
            continue
        numeric = float(value)
        if not math.isfinite(numeric):
            continue
        lowered = str(key).strip().lower()
        if "map50-95" in lowered:
            result["map5095"] = numeric
        elif "map50" in lowered:
            result["map50"] = numeric
        elif "precision" in lowered:
            result["precision"] = numeric
        elif "recall" in lowered:
            result["recall"] = numeric
    return {
        key: round(max(0.0, min(1.0, value)), 6)
        for key, value in result.items()
    }
