from __future__ import annotations

import io
import warnings
from typing import Any, Callable

from vision_common import (
    MAX_IMAGE_PIXELS,
    MAX_IMAGE_SIDE,
    InferRequest,
    WorkerError,
)


def _load_rgb_image(
    opener: Callable[[], Any],
    expected_formats: set[str],
    expected_size: tuple[int, int] | None = None,
) -> tuple[Any, tuple[int, int]]:
    try:
        from PIL import Image
    except Exception as exc:
        raise WorkerError("缺少 Pillow，无法读取图像") from exc

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", Image.DecompressionBombWarning)
            with Image.open(opener()) as probe:
                width, height = probe.size
                image_format = (probe.format or "").upper()
                if width <= 0 or height <= 0:
                    raise WorkerError("图像尺寸无效")
                if width > MAX_IMAGE_SIDE or height > MAX_IMAGE_SIDE:
                    raise WorkerError("图像单边尺寸超过上限")
                if width * height > MAX_IMAGE_PIXELS:
                    raise WorkerError("图像像素数量超过上限")
                if image_format not in expected_formats:
                    expected = "/".join(sorted(expected_formats))
                    raise WorkerError(f"图像真实格式与扩展名不符，期望 {expected}")
                if expected_size is not None and (width, height) != expected_size:
                    raise WorkerError(
                        f"图像真实尺寸 {width}x{height} 与项目记录 "
                        f"{expected_size[0]}x{expected_size[1]} 不一致"
                    )
                probe.verify()
        with Image.open(opener()) as image:
            image.load()
            rgb = image.convert("RGB")
            rgb.load()
            return rgb, (width, height)
    except WorkerError:
        raise
    except Image.DecompressionBombError as exc:
        raise WorkerError("图像像素数量超过上限") from exc
    except Exception as exc:
        raise WorkerError("图像无法解码或已损坏") from exc


def load_inference_image(request: InferRequest) -> tuple[Any, tuple[int, int]]:
    if request.image is not None:
        path = request.image
        expected = (
            {"JPEG"} if path.suffix.lower() in {".jpg", ".jpeg"} else {"PNG"}
        )
        return _load_rgb_image(lambda: path, expected)
    if request.frame_bytes is not None:
        data = request.frame_bytes
        return _load_rgb_image(lambda: io.BytesIO(data), {"JPEG"})
    raise WorkerError("缺少图像输入")
