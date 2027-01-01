from __future__ import annotations

import math
import re
import unicodedata
from typing import Any, Sequence

from vision_common import (
    MAX_OCR_TEXTS,
    MAX_OCR_TEXT_LENGTH,
    WorkerError,
    _as_finite_float,
    _is_number,
    normalize_xywh,
)

SAFETY_DETECTION_FLOOR = 0.10
SAFETY_OCR_FLOOR = 0.30
CHALLENGE_BLOCK_REASON = "检测到验证挑战，已暂停并交由人工处理"

_ZERO_WIDTH_RE = re.compile(r"[\u200b-\u200f\u202a-\u202e\u2060\ufeff\u00ad]")
_WHITESPACE_RE = re.compile(r"\s+")
_NON_WORD_RE = re.compile(r"[\W_]+", flags=re.UNICODE)
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")

_CHALLENGE_CHINESE_TERMS = (
    "验证",
    "校验码",
    "人机校验",
    "安全挑战",
    "滑块验证",
    "滑动验证",
    "拖动滑块",
    "拖拽验证",
    "图文验证",
    "真人验证",
    "机器人验证",
    "防机器人",
    "旋转验证",
    "点击验证",
)

_CHALLENGE_ENGLISH_COMPACT_TERMS = (
    "captcha",
    "recaptcha",
    "hcaptcha",
    "verify",
    "verified",
    "verification",
    "humanverification",
    "securitycheck",
    "securityverification",
    "securitychallenge",
    "botcheck",
    "botverification",
    "areyouarobot",
    "areyouhuman",
    "proveyouarehuman",
    "proveyourehuman",
    "iamnotarobot",
    "imnotarobot",
    "completethechallenge",
    "completeverification",
    "verificationrequired",
    "challengerequired",
    "entercharacters",
    "typecharacters",
    "selectallimages",
    "selectallsquares",
    "clickallimages",
    "slidetoverify",
    "slidethepuzzle",
    "rotateimage",
    "rotatetheimage",
    "verificationcode",
)

_CHALLENGE_ENGLISH_PHRASE_RE = re.compile(
    r"\b(?:"
    r"are you (?:a )?(?:human|robot)|"
    r"i(?:'m| am) (?:a )?human|"
    r"i(?:'m| am) not a robot|"
    r"prove (?:that )?(?:you are|you're) (?:a )?human|"
    r"verify (?:that )?(?:you are|you're) (?:a )?human|"
    r"human verification|"
    r"security (?:check|verification|challenge)|"
    r"bot (?:check|verification|challenge)|"
    r"(?:complete|finish) (?:the |this )?(?:challenge|verification|security check)|"
    r"challenge required|verification required|"
    r"enter (?:the )?(?:captcha|verification code|code shown|characters (?:you see|shown))|"
    r"type (?:the )?(?:captcha|characters (?:you see|shown))|"
    r"select all (?:images|squares)|"
    r"click all (?:images|squares)|"
    r"slide (?:to verify|the puzzle)|"
    r"rotate (?:the )?image"
    r")\b",
    flags=re.IGNORECASE,
)


def _normalize_for_safety(text: str) -> str:
    normalized = unicodedata.normalize("NFKC", text).casefold()
    normalized = _ZERO_WIDTH_RE.sub("", normalized)
    return _WHITESPACE_RE.sub(" ", normalized).strip()


def _compact_for_safety(normalized: str) -> str:
    return _NON_WORD_RE.sub("", normalized)


def is_verification_class(name: str) -> bool:
    if not isinstance(name, str):
        return False
    normalized = _normalize_for_safety(name)
    compact = _compact_for_safety(normalized)
    if "验证" in compact or "人机验证" in compact or "验证码" in compact:
        return True
    if compact in {
        "verificationrequired",
        "verificationchallenge",
        "verification",
        "verify",
        "captcha",
        "recaptcha",
        "hcaptcha",
        "humanverification",
        "securityverification",
        "securitychallenge",
        "botcheck",
        "robotcheck",
        "antibot",
    }:
        return True
    if "captcha" in compact:
        return True
    return "verification" in compact and any(
        token in compact
        for token in ("required", "challenge", "human", "security", "bot")
    )


def is_verification_text(text: str) -> bool:
    if not isinstance(text, str) or not text.strip():
        return False
    normalized = _normalize_for_safety(text)
    compact = _compact_for_safety(normalized)
    if any(term in compact for term in _CHALLENGE_CHINESE_TERMS):
        return True
    if any(term in compact for term in _CHALLENGE_ENGLISH_COMPACT_TERMS):
        return True
    return bool(_CHALLENGE_ENGLISH_PHRASE_RE.search(normalized))


def extract_detections(
    candidates: Sequence[Sequence[Any]],
    classes: Sequence[str],
    confidence: float,
    safety_floor: float = SAFETY_DETECTION_FLOOR,
) -> tuple[list[dict[str, Any]], bool]:
    effective_floor = min(confidence, safety_floor)
    detections: list[dict[str, Any]] = []
    challenge = False
    for index, candidate in enumerate(candidates):
        if not isinstance(candidate, (list, tuple)) or len(candidate) < 6:
            raise WorkerError(f"检测结果 {index} 格式无效")
        raw_class = _as_finite_float(candidate[0], "检测类别")
        class_id = int(round(raw_class))
        if abs(raw_class - class_id) > 1e-5:
            raise WorkerError("检测类别编号不是整数")
        if class_id < 0 or class_id >= len(classes):
            raise WorkerError("检测类别编号超出 classes 范围")
        score = _as_finite_float(candidate[5], "检测置信度")
        if score < effective_floor:
            continue
        if is_verification_class(classes[class_id]):
            challenge = True
            continue
        if score < confidence:
            continue
        normalized = normalize_xywh(
            candidate[1],
            candidate[2],
            candidate[3],
            candidate[4],
        )
        if normalized is None:
            continue
        x, y, width, height = normalized
        detections.append(
            {
                "classId": class_id,
                "x": x,
                "y": y,
                "w": width,
                "h": height,
                "confidence": round(max(0.0, min(1.0, score)), 6),
            }
        )
    if challenge:
        return [], True
    return detections, False


def _ocr_box_bounds(box: Any) -> tuple[float, float, float, float]:
    if not isinstance(box, (list, tuple)) or len(box) < 2:
        raise WorkerError("OCR 检测框格式无效")
    if len(box) >= 4 and all(_is_number(item) for item in box[:4]):
        x1 = float(box[0])
        y1 = float(box[1])
        x2 = float(box[2])
        y2 = float(box[3])
        if not all(math.isfinite(item) for item in (x1, y1, x2, y2)):
            raise WorkerError("OCR 检测框包含非有限数值")
        return min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)
    points: list[tuple[float, float]] = []
    for point in box:
        if not isinstance(point, (list, tuple)) or len(point) < 2:
            raise WorkerError("OCR 检测框格式无效")
        px = _as_finite_float(point[0], "OCR 检测框")
        py = _as_finite_float(point[1], "OCR 检测框")
        points.append((px, py))
    if not points:
        raise WorkerError("OCR 检测框为空")
    xs = [point[0] for point in points]
    ys = [point[1] for point in points]
    return min(xs), min(ys), max(xs), max(ys)


def parse_ocr_results(
    items: Sequence[Sequence[Any]] | None,
    image_size: tuple[int, int],
    roi_pixels: tuple[int, int, int, int],
    confidence: float,
    safety_floor: float = SAFETY_OCR_FLOOR,
) -> tuple[list[dict[str, Any]], bool]:
    width, height = image_size
    if width <= 0 or height <= 0:
        raise WorkerError("图像尺寸无效")
    roi_x0, roi_y0, roi_x1, roi_y1 = roi_pixels
    crop_width = roi_x1 - roi_x0
    crop_height = roi_y1 - roi_y0
    if crop_width <= 0 or crop_height <= 0:
        raise WorkerError("OCR 区域无效")
    effective_floor = min(confidence, safety_floor)
    texts: list[dict[str, Any]] = []
    challenge = False
    for index, item in enumerate(items or ()):
        if not isinstance(item, (list, tuple)) or len(item) < 3:
            raise WorkerError(f"OCR 结果 {index} 格式无效")
        text_value = item[1]
        if not isinstance(text_value, str):
            raise WorkerError("OCR 文本必须是字符串")
        full_text = _WHITESPACE_RE.sub(
            " ",
            _CONTROL_RE.sub(" ", text_value),
        ).strip()
        if not full_text:
            continue
        score = _as_finite_float(item[2], "OCR 置信度")
        score = max(0.0, min(1.0, score))
        if score < effective_floor:
            continue
        if is_verification_text(full_text):
            challenge = True
            continue
        if score < confidence:
            continue
        min_x, min_y, max_x, max_y = _ocr_box_bounds(item[0])
        min_x = max(0.0, min(float(crop_width), min_x))
        max_x = max(0.0, min(float(crop_width), max_x))
        min_y = max(0.0, min(float(crop_height), min_y))
        max_y = max(0.0, min(float(crop_height), max_y))
        if max_x - min_x <= 1e-9 or max_y - min_y <= 1e-9:
            continue
        global_x0 = roi_x0 + min_x
        global_y0 = roi_y0 + min_y
        global_x1 = roi_x0 + max_x
        global_y1 = roi_y0 + max_y
        if len(texts) < MAX_OCR_TEXTS:
            texts.append(
                {
                    "text": full_text[:MAX_OCR_TEXT_LENGTH],
                    "confidence": round(score, 6),
                    "x": round(((global_x0 + global_x1) / 2) / width, 6),
                    "y": round(((global_y0 + global_y1) / 2) / height, 6),
                    "w": round((global_x1 - global_x0) / width, 6),
                    "h": round((global_y1 - global_y0) / height, 6),
                }
            )
    if challenge:
        return [], True
    return texts, False
