from __future__ import annotations

import argparse
import json
import sys
import traceback
from pathlib import Path
from typing import Any, TextIO

sys.dont_write_bytecode = True

WORKER_DIR = Path(__file__).resolve().parent / "worker"
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from contracts import WorkerError
from onnx_export import (
    OnnxExportResult,
    export_run_onnx,
    load_run_export_spec,
)


def _short_message(exc: BaseException, limit: int = 1000) -> str:
    if isinstance(exc, WorkerError):
        message = str(exc)
    else:
        detail = " ".join(str(exc).split()) or type(exc).__name__
        message = f"{type(exc).__name__}: {detail}"
    return " ".join(message.split())[:limit]


def _emit_json(stream: TextIO, payload: dict[str, Any]) -> None:
    text = json.dumps(
        payload,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
    )
    stream.write(text + "\n")
    stream.flush()


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="离线导出已成功训练 run 目录中的 best.pt 为 best.onnx"
    )
    parser.add_argument(
        "--run-dir",
        required=True,
        type=Path,
        help="包含 best.pt、job.json 和 input.json 的成功训练目录",
    )
    return parser


def _export_summary(result: OnnxExportResult) -> dict[str, Any]:
    return {
        "ok": True,
        "onnx": str(result.onnx_path),
        "manifest": str(result.manifest_path),
    }


def main(argv: list[str] | None = None) -> int:
    protocol_out = sys.stdout
    error_stream = sys.stderr if sys.stderr is not None else protocol_out
    try:
        if hasattr(protocol_out, "reconfigure"):
            protocol_out.reconfigure(encoding="utf-8", errors="strict")
        if hasattr(sys.stderr, "reconfigure"):
            sys.stderr.reconfigure(encoding="utf-8", errors="strict")
    except Exception:
        pass

    try:
        args = _build_parser().parse_args(argv)
    except SystemExit as exc:
        return exc.code if isinstance(exc.code, int) else 2

    sys.stdout = error_stream
    try:
        run_dir = args.run_dir
        if not run_dir.is_absolute():
            run_dir = Path.cwd() / run_dir
        spec = load_run_export_spec(run_dir)
        result = export_run_onnx(
            spec.run_dir,
            spec.classes,
            spec.imgsz,
        )
        _emit_json(protocol_out, _export_summary(result))
        return 0
    except KeyboardInterrupt:
        _emit_json(protocol_out, {"ok": False, "error": "进程已中断"})
        return 130
    except Exception as exc:
        _emit_json(protocol_out, {"ok": False, "error": _short_message(exc)})
        if not isinstance(exc, WorkerError):
            try:
                traceback.print_exc(file=error_stream)
            except Exception:
                pass
        return 1
    finally:
        sys.stdout = protocol_out


if __name__ == "__main__":
    raise SystemExit(main())
