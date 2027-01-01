from __future__ import annotations

import json
import sys
import traceback
from pathlib import Path
from typing import Any, Callable, TextIO

from contracts import MAX_FRAME_BASE64_CHARS, WorkerError

MAX_REQUEST_CHARS = MAX_FRAME_BASE64_CHARS + 64 * 1024
MODES = {"runtime", "train", "serve"}


def _short_message(exc: BaseException, limit: int = 1000) -> str:
    if isinstance(exc, WorkerError):
        message = str(exc)
    else:
        detail = " ".join(str(exc).split()) or type(exc).__name__
        message = f"{type(exc).__name__}: {detail}"
    return " ".join(message.split())[:limit]


def emit_json(stream: TextIO, payload: dict[str, Any]) -> None:
    text = json.dumps(
        payload,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
    )
    stream.write(text + "\n")
    stream.flush()


def _best_effort_emit(stream: TextIO, payload: dict[str, Any]) -> None:
    try:
        emit_json(stream, payload)
    except Exception:
        pass


def serve_requests(
    input_stream: TextIO,
    emit: Callable[[dict[str, Any]], None],
    engine: Any,
) -> int:
    for raw_line in input_stream:
        if not raw_line.strip():
            continue
        try:
            if len(raw_line) > MAX_REQUEST_CHARS:
                raise WorkerError("单次推理请求超过大小上限")
            body = json.loads(raw_line)
            if not isinstance(body, dict):
                raise WorkerError("推理请求必须是 JSON 对象")
            response = engine.infer(body)
        except json.JSONDecodeError:
            response = {"error": "请求 JSON 无效"}
        except WorkerError as exc:
            response = {"error": _short_message(exc)}
        except Exception as exc:
            response = {"error": _short_message(exc)}
        try:
            emit(response)
        except (BrokenPipeError, OSError):
            return 0
    return 0


def _run_runtime(protocol_out: TextIO) -> int:
    from runtime import probe_runtime

    payload = probe_runtime()
    emit_json(protocol_out, payload)
    return 0


def _run_train(protocol_out: TextIO) -> int:
    from training import load_training_input, run_training_job

    run_dir = Path.cwd()
    body = load_training_input(run_dir / "input.json")

    def emit(payload: dict[str, Any]) -> None:
        emit_json(protocol_out, payload)

    run_training_job(run_dir, body, emit)
    return 0


def _run_serve(protocol_out: TextIO) -> int:
    from engine import InferenceEngine

    engine = InferenceEngine()

    def emit(payload: dict[str, Any]) -> None:
        emit_json(protocol_out, payload)

    return serve_requests(sys.stdin, emit, engine)


def _dispatch(mode: str, protocol_out: TextIO) -> int:
    if mode == "runtime":
        return _run_runtime(protocol_out)
    if mode == "train":
        return _run_train(protocol_out)
    return _run_serve(protocol_out)


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    protocol_out = sys.stdout
    error_stream = sys.stderr if sys.stderr is not None else protocol_out
    try:
        if hasattr(protocol_out, "reconfigure"):
            protocol_out.reconfigure(encoding="utf-8", errors="strict")
        if hasattr(sys.stdin, "reconfigure"):
            sys.stdin.reconfigure(encoding="utf-8", errors="strict")
    except Exception:
        pass
    sys.stdout = error_stream
    try:
        if len(args) != 1 or args[0] not in MODES:
            _best_effort_emit(
                protocol_out,
                {"error": "用法: main.py runtime|train|serve"},
            )
            return 2
        return _dispatch(args[0], protocol_out)
    except KeyboardInterrupt:
        _best_effort_emit(protocol_out, {"error": "进程已中断"})
        return 130
    except BrokenPipeError:
        return 0
    except Exception as exc:
        _best_effort_emit(protocol_out, {"error": _short_message(exc)})
        if not isinstance(exc, WorkerError):
            try:
                traceback.print_exc(file=error_stream)
            except Exception:
                pass
        return 1
    finally:
        sys.stdout = protocol_out
