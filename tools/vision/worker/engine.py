from __future__ import annotations

import gc
import os
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from contracts import (
    CHALLENGE_BLOCK_REASON,
    MIN_OCR_ROI_SIDE,
    SAFETY_DETECTION_FLOOR,
    WorkerError,
    compute_roi_pixels,
    extract_detections,
    parse_ocr_results,
    validate_infer_request,
)
from image_io import load_inference_image
from offline import configure_offline_environment, lock_ultralytics_offline

ModelLoader = Callable[[Path, tuple[str, ...]], tuple[Any, str]]
OcrFactory = Callable[[], Any]
OCR_MAX_SIDE = 960
ENGINE_IDLE_SECONDS = 180


@dataclass
class _ModelCacheEntry:
    key: tuple[str, int, int]
    classes: tuple[str, ...]
    model: Any
    device: str


def _short_error(exc: BaseException, limit: int = 400) -> str:
    message = " ".join(str(exc).split())
    return message[:limit] if message else type(exc).__name__


def _to_plain(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if hasattr(value, "detach"):
        value = value.detach()
    if hasattr(value, "cpu"):
        value = value.cpu()
    if hasattr(value, "numpy"):
        value = value.numpy()
    if hasattr(value, "tolist"):
        return value.tolist()
    if isinstance(value, (list, tuple)):
        return [_to_plain(item) for item in value]
    return value


def _as_1d_list(value: Any, name: str) -> list[Any]:
    plain = _to_plain(value)
    if plain is None:
        return []
    if not isinstance(plain, list):
        raise WorkerError(f"{name} 格式无效")
    if plain and isinstance(plain[0], list):
        result: list[Any] = []
        for row in plain:
            if not isinstance(row, list) or len(row) != 1:
                raise WorkerError(f"{name} 格式无效")
            result.append(row[0])
        return result
    return plain


def _predict_candidates(
    model: Any,
    device: str,
    image: Any,
    predict_confidence: float,
) -> list[list[Any]]:
    try:
        results = model.predict(
            source=image,
            conf=predict_confidence,
            iou=0.7,
            device=device,
            max_det=300,
            save=False,
            save_txt=False,
            save_conf=False,
            save_crop=False,
            show=False,
            verbose=False,
            stream=False,
        )
    except WorkerError:
        raise
    except Exception as exc:
        raise WorkerError(f"模型推理失败: {_short_error(exc)}") from exc
    if results is None:
        return []
    if not isinstance(results, (list, tuple)):
        results = list(results)
    if not results:
        return []
    boxes = getattr(results[0], "boxes", None)
    if boxes is None:
        return []
    xywhn = _to_plain(getattr(boxes, "xywhn", None))
    confidences = _as_1d_list(getattr(boxes, "conf", None), "检测置信度")
    class_ids = _as_1d_list(getattr(boxes, "cls", None), "检测类别")
    if xywhn is None:
        return []
    if not isinstance(xywhn, list):
        raise WorkerError("检测框格式无效")
    if not xywhn:
        return []
    if len(xywhn) != len(confidences) or len(xywhn) != len(class_ids):
        raise WorkerError("检测框、置信度与类别数量不一致")
    candidates: list[list[Any]] = []
    for index, row in enumerate(xywhn):
        if not isinstance(row, (list, tuple)) or len(row) < 4:
            raise WorkerError(f"检测框 {index} 格式无效")
        candidates.append(
            [
                class_ids[index],
                row[0],
                row[1],
                row[2],
                row[3],
                confidences[index],
            ]
        )
    return candidates


def _extract_model_names(model: Any) -> tuple[str, ...]:
    names = getattr(model, "names", None)
    if isinstance(names, dict):
        try:
            keys = sorted(names.keys(), key=lambda key: int(key))
        except Exception as exc:
            raise WorkerError("模型类别索引无效") from exc
        return tuple(str(names[key]) for key in keys)
    if isinstance(names, (list, tuple)):
        return tuple(str(item) for item in names)
    raise WorkerError("模型缺少类别信息")


def _load_yolo_class():
    lock_ultralytics_offline()
    from ultralytics import YOLO

    return YOLO


def _default_model_loader(path: Path, classes: tuple[str, ...]) -> tuple[Any, str]:
    YOLO = _load_yolo_class()
    try:
        model = YOLO(str(path), task="detect", verbose=False)
    except Exception as exc:
        raise WorkerError(f"模型加载失败: {_short_error(exc)}") from exc
    loaded_names = _extract_model_names(model)
    if loaded_names != tuple(classes):
        raise WorkerError("模型类别与请求 classes 不一致")
    try:
        import torch

        cuda_available = bool(torch.cuda.is_available())
    except (ImportError, RuntimeError, OSError, AssertionError):
        cuda_available = False
    return model, "cuda:0" if cuda_available else "cpu"


def _ocr_thread_count() -> int:
    for key in ("OMP_NUM_THREADS", "TORCH_NUM_THREADS"):
        raw = os.environ.get(key)
        if raw:
            try:
                configured = int(raw)
            except ValueError:
                continue
            if configured >= 1:
                return max(1, min(4, configured))
    try:
        available = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        available = os.cpu_count() or 1
    return max(1, min(4, int(available)))


def _default_ocr_factory() -> Any:
    try:
        from rapidocr_onnxruntime import RapidOCR
    except Exception as exc:
        raise WorkerError("OCR 不可用：缺少 rapidocr-onnxruntime") from exc
    try:
        return RapidOCR(
            text_score=0.0,
            det_limit_type="max",
            det_limit_side_len=OCR_MAX_SIDE,
            intra_op_num_threads=_ocr_thread_count(),
            inter_op_num_threads=1,
        )
    except Exception as exc:
        raise WorkerError(f"OCR 初始化失败: {_short_error(exc)}") from exc


def _elapsed_ms(started_at: float) -> int:
    return max(0, round((time.perf_counter() - started_at) * 1000.0))


def _blocked_observation(started_at: float) -> dict[str, Any]:
    return {
        "detections": [],
        "texts": [],
        "latencyMs": _elapsed_ms(started_at),
        "blocked": True,
        "reason": CHALLENGE_BLOCK_REASON,
    }


def _release_model_memory(device: str) -> None:
    # Drop the owner's reference before collecting predictor cycles and
    # returning unused blocks to CUDA. CPU-only sessions need no torch probe.
    gc.collect()
    if not device.startswith("cuda"):
        return
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except (ImportError, RuntimeError, OSError, AssertionError):
        # Cache release is best effort during device shutdown.
        return


def _prepare_ocr_input(
    image: Any,
    image_size: tuple[int, int],
    roi_pixels: tuple[int, int, int, int],
) -> tuple[Any, tuple[int, int], tuple[int, int, int, int]]:
    roi_x0, roi_y0, roi_x1, roi_y1 = roi_pixels
    if roi_pixels == (0, 0, image_size[0], image_size[1]):
        crop = image
    else:
        crop = image.crop(roi_pixels)
    crop_width, crop_height = crop.size
    longest = max(crop_width, crop_height)
    if longest <= OCR_MAX_SIDE:
        return crop, image_size, roi_pixels

    scale = OCR_MAX_SIDE / float(longest)
    virtual_width = max(1, round(image_size[0] * scale))
    virtual_height = max(1, round(image_size[1] * scale))
    virtual_x0 = max(0, min(virtual_width - 1, round(roi_x0 * scale)))
    virtual_y0 = max(0, min(virtual_height - 1, round(roi_y0 * scale)))
    virtual_x1 = max(virtual_x0 + 1, min(virtual_width, round(roi_x1 * scale)))
    virtual_y1 = max(virtual_y0 + 1, min(virtual_height, round(roi_y1 * scale)))
    target_size = (virtual_x1 - virtual_x0, virtual_y1 - virtual_y0)
    if target_size == (crop_width, crop_height):
        return crop, image_size, roi_pixels

    from PIL import Image

    resized = crop.resize(target_size, Image.Resampling.BILINEAR)
    return (
        resized,
        (virtual_width, virtual_height),
        (virtual_x0, virtual_y0, virtual_x1, virtual_y1),
    )


class InferenceEngine:
    def __init__(
        self,
        model_loader: ModelLoader | None = None,
        ocr_factory: OcrFactory | None = None,
    ) -> None:
        configure_offline_environment()
        self._model_loader = model_loader or _default_model_loader
        self._ocr_factory = ocr_factory or _default_ocr_factory
        self._model_cache: _ModelCacheEntry | None = None
        self._ocr: Any | None = None
        self._ocr_error: str | None = None
        self._model_used = self._ocr_used = 0.0

    def _drop_model(self) -> None:
        if self._model_cache is not None:
            device = self._model_cache.device
            self._model_cache.model = None
            self._model_cache = None
            _release_model_memory(device)

    def _expire_unused(self, now: float) -> None:
        # Rust reaps an entirely idle worker. While it remains active, a
        # detector-only stream must not keep a previous OCR session alive.
        if now - self._model_used >= ENGINE_IDLE_SECONDS:
            self._drop_model()
        if now - self._ocr_used >= ENGINE_IDLE_SECONDS:
            self._ocr = None
            self._ocr_error = None

    def _get_model(self, path: Path, classes: tuple[str, ...]) -> _ModelCacheEntry:
        try:
            stat = path.stat()
        except OSError as exc:
            raise WorkerError("模型文件不可访问") from exc
        key = (str(path), stat.st_size, stat.st_mtime_ns)
        cached = self._model_cache
        if cached is not None and cached.key == key:
            if cached.classes != classes:
                raise WorkerError("同一模型请求的 classes 不一致")
            return cached
        try:
            model, device = self._model_loader(path, classes)
        except WorkerError:
            raise
        except Exception as exc:
            raise WorkerError(f"模型加载失败: {_short_error(exc)}") from exc
        if not isinstance(device, str) or not device:
            raise WorkerError("模型设备信息无效")
        new_entry = _ModelCacheEntry(
            key=key,
            classes=classes,
            model=model,
            device=device,
        )
        self._drop_model()
        self._model_cache = new_entry
        return new_entry

    def _get_ocr(self) -> Any:
        if self._ocr_error is not None:
            raise WorkerError(self._ocr_error)
        if self._ocr is not None:
            return self._ocr
        try:
            self._ocr = self._ocr_factory()
        except WorkerError as exc:
            self._ocr_error = str(exc)
            raise
        except Exception as exc:
            self._ocr_error = f"OCR 初始化失败: {_short_error(exc)}"
            raise WorkerError(self._ocr_error) from exc
        return self._ocr

    def infer(self, body: Any) -> dict[str, Any]:
        started_at = time.perf_counter()
        request = validate_infer_request(body)
        self._expire_unused(started_at)
        image, image_size = load_inference_image(request)

        detections: list[dict[str, Any]] = []
        if request.model is not None:
            cached = self._get_model(request.model, request.classes)
            self._model_used = time.perf_counter()
            predict_confidence = min(request.confidence, SAFETY_DETECTION_FLOOR)
            candidates = _predict_candidates(
                cached.model,
                cached.device,
                image,
                predict_confidence,
            )
            detections, detection_challenge = extract_detections(
                candidates,
                request.classes,
                request.confidence,
                SAFETY_DETECTION_FLOOR,
            )
            if detection_challenge:
                return _blocked_observation(started_at)

        texts: list[dict[str, Any]] = []
        if request.ocr:
            roi_pixels = compute_roi_pixels(image_size, request.roi)
            roi_width = roi_pixels[2] - roi_pixels[0]
            roi_height = roi_pixels[3] - roi_pixels[1]
            if roi_width >= MIN_OCR_ROI_SIDE and roi_height >= MIN_OCR_ROI_SIDE:
                self._ocr_used = time.perf_counter()
                ocr_engine = self._get_ocr()
                ocr_image, ocr_image_size, ocr_roi_pixels = _prepare_ocr_input(
                    image,
                    image_size,
                    roi_pixels,
                )
                try:
                    ocr_output = ocr_engine(
                        ocr_image,
                        use_det=True,
                        use_cls=True,
                        use_rec=True,
                    )
                except WorkerError:
                    raise
                except Exception as exc:
                    raise WorkerError(f"OCR 推理失败: {_short_error(exc)}") from exc
                if isinstance(ocr_output, tuple) and len(ocr_output) == 2:
                    raw_items = ocr_output[0]
                elif isinstance(ocr_output, list):
                    raw_items = ocr_output
                else:
                    raise WorkerError("OCR 返回格式无效")
                items = _to_plain(raw_items)
                texts, ocr_challenge = parse_ocr_results(
                    items,
                    ocr_image_size,
                    ocr_roi_pixels,
                    request.confidence,
                )
                if ocr_challenge:
                    return _blocked_observation(started_at)

        return {
            "detections": detections,
            "texts": texts,
            "latencyMs": _elapsed_ms(started_at),
            "blocked": False,
        }
