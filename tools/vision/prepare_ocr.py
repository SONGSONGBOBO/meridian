#!/usr/bin/env python3
"""Stage local PP-OCR models for Meridian's native runtime."""

import argparse
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

MODEL_FILES = (
    "ch_PP-OCRv4_det_infer.onnx",
    "ch_ppocr_mobile_v2.0_cls_infer.onnx",
    "ch_PP-OCRv4_rec_infer.onnx",
)


def prepare_models(source: Path, destination: Path) -> None:
    for name in MODEL_FILES:
        model = source / name
        if not model.is_file() or not model.stat().st_size:
            raise ValueError(f"Missing or empty PP-OCR model: {model}")
    if destination.exists():
        raise ValueError(f"Destination already exists: {destination}")

    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".meridian-ocr-", dir=destination.parent) as temp:
        staging = Path(temp) / "ocr"
        staging.mkdir()
        for name in MODEL_FILES:
            shutil.copyfile(source / name, staging / name)
        staging.rename(destination)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Local RapidOCR models directory")
    parser.add_argument(
        "destination",
        type=Path,
        help="New model directory, normally vision-runtime/ocr next to the executable",
    )
    args = parser.parse_args()
    try:
        prepare_models(args.source.expanduser().resolve(), args.destination.expanduser().resolve())
    except (OSError, ValueError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
