from __future__ import annotations

import os
import shutil
import uuid
from pathlib import Path
from typing import Any, Callable, Mapping

from contracts import (
    TrainingConfig,
    WorkerError,
    normalize_metrics,
    validate_training_input,
)
from dataset import load_training_input, prepare_dataset
from offline import configure_offline_environment, lock_ultralytics_offline

EmitCallback = Callable[[dict[str, Any]], None]
ModelFactory = Callable[[TrainingConfig], tuple[Any, bool, str]]
PrepareDataset = Callable[[TrainingConfig], dict[str, Any]]
OnnxExporter = Callable[[Path, tuple[str, ...], int], Any]


def _short_error(exc: BaseException, limit: int = 400) -> str:
    message = " ".join(str(exc).split())
    return message[:limit] if message else type(exc).__name__


def resolve_training_device(mode: str, torch_module: Any | None = None) -> str:
    if mode == "cpu":
        return "cpu"
    if mode not in {"auto", "0"}:
        raise WorkerError("训练设备配置无效")
    if torch_module is None:
        try:
            import torch as torch_module
        except Exception as exc:
            raise WorkerError("缺少 torch，无法选择训练设备") from exc
    try:
        cuda_available = bool(torch_module.cuda.is_available())
    except Exception:
        cuda_available = False
    if mode == "auto":
        return "0" if cuda_available else "cpu"
    if not cuda_available:
        raise WorkerError("CUDA 不可用，device=0 无法执行")
    return "0"


def _load_yolo_class():
    lock_ultralytics_offline()
    from ultralytics import YOLO

    return YOLO


def _default_training_model_factory(
    config: TrainingConfig,
) -> tuple[Any, bool, str]:
    device = resolve_training_device(config.options.device)
    YOLO = _load_yolo_class()
    try:
        if config.weights_path is None:
            model = YOLO("yolo11n.yaml", task="detect", verbose=False)
            pretrained = False
        else:
            model = YOLO(str(config.weights_path), task="detect", verbose=False)
            if getattr(model, "task", None) != "detect":
                raise WorkerError("权重文件不是检测模型")
            pretrained = True
    except WorkerError:
        raise
    except Exception as exc:
        raise WorkerError(f"训练模型初始化失败: {_short_error(exc)}") from exc
    return model, pretrained, device


def _copy_model_atomically(source: Path, destination: Path) -> None:
    if not source.is_file() or source.stat().st_size <= 0:
        raise WorkerError("训练未生成有效的 best.pt")
    temporary_dir = destination.parent / "training"
    if not temporary_dir.is_dir():
        temporary_dir = destination.parent
    temporary_path = (
        temporary_dir / f".best.{os.getpid()}.{uuid.uuid4().hex}.tmp"
    )
    try:
        shutil.copyfile(source, temporary_path)
        if temporary_path.stat().st_size != source.stat().st_size:
            raise WorkerError("best.pt 复制不完整")
        os.replace(temporary_path, destination)
    except WorkerError:
        temporary_path.unlink(missing_ok=True)
        raise
    except OSError as exc:
        temporary_path.unlink(missing_ok=True)
        raise WorkerError("无法保存 best.pt") from exc


def _safe_trainer_epoch(trainer: Any) -> int | None:
    epoch = getattr(trainer, "epoch", None)
    if isinstance(epoch, bool) or not isinstance(epoch, int):
        return None
    return epoch


def _friendly_training_error(exc: BaseException) -> str:
    if isinstance(exc, WorkerError):
        return str(exc)
    message = _short_error(exc)
    lowered = message.lower()
    if "out of memory" in lowered or "cuda oom" in lowered:
        return "内存或显存不足，请降低 batch 或 imgsz"
    return f"训练失败: {message or type(exc).__name__}"


def _onnx_export_status(
    run_dir: Path,
    classes: tuple[str, ...],
    imgsz: int,
    exporter: OnnxExporter | None,
) -> str:
    unavailable_type: type[BaseException] | None = None
    try:
        from onnx_export import OnnxExportUnavailable

        unavailable_type = OnnxExportUnavailable
        if exporter is None:
            from onnx_export import export_run_onnx

            exporter = export_run_onnx
        exporter(run_dir, classes, imgsz)
    except Exception as exc:
        detail = _short_error(exc, 240)
        if unavailable_type is not None and isinstance(exc, unavailable_type):
            return f"ONNX 未导出：{detail}（best.pt 仍可用）"
        return f"ONNX 导出失败：{detail}（best.pt 仍可用）"
    return "ONNX 已导出并通过校验"


def run_training_job(
    run_dir: Path,
    body: Any,
    emit: EmitCallback,
    model_factory: ModelFactory | None = None,
    prepare_dataset_fn: PrepareDataset | None = None,
    weights_env: str | None = None,
    onnx_exporter: OnnxExporter | None = None,
) -> dict[str, Any]:
    config = validate_training_input(body, run_dir, weights_env=weights_env)
    configure_offline_environment(config.run_dir / ".ultralytics-config")
    prepare = prepare_dataset_fn or prepare_dataset
    dataset = prepare(config)
    factory = model_factory or _default_training_model_factory
    try:
        model, pretrained, device = factory(config)
    except WorkerError:
        raise
    except Exception as exc:
        raise WorkerError(_friendly_training_error(exc)) from exc

    state: dict[str, Any] = {
        "pending_epoch": None,
        "last_epoch": 0,
        "last_metrics": normalize_metrics({}),
    }

    def on_train_epoch_start(trainer: Any) -> None:
        state["pending_epoch"] = None

    def on_train_epoch_end(trainer: Any) -> None:
        epoch = _safe_trainer_epoch(trainer)
        state["pending_epoch"] = None if epoch is None else epoch + 1

    def on_fit_epoch_end(trainer: Any) -> None:
        pending_epoch = state["pending_epoch"]
        state["pending_epoch"] = None
        if pending_epoch is None:
            return
        epoch_number = int(pending_epoch)
        current_epoch = _safe_trainer_epoch(trainer)
        if current_epoch is None or epoch_number != current_epoch + 1:
            return
        if epoch_number < 1 or epoch_number > config.options.epochs:
            return
        if epoch_number <= int(state["last_epoch"]):
            return
        metrics = normalize_metrics(getattr(trainer, "metrics", None))
        state["last_epoch"] = epoch_number
        state["last_metrics"] = metrics
        emit(
            {
                "event": "progress",
                "epoch": epoch_number,
                "metrics": metrics,
                "message": (
                    f"第 {epoch_number}/{config.options.epochs} 轮完成"
                ),
            }
        )

    try:
        model.add_callback("on_train_epoch_start", on_train_epoch_start)
        model.add_callback("on_train_epoch_end", on_train_epoch_end)
        model.add_callback("on_fit_epoch_end", on_fit_epoch_end)
    except Exception as exc:
        raise WorkerError("无法注册训练进度回调") from exc

    run_name = f"run_{uuid.uuid4().hex[:12]}"
    train_kwargs = {
        "data": dataset["data_yaml"],
        "epochs": config.options.epochs,
        "imgsz": config.options.imgsz,
        "batch": config.options.batch,
        "device": device,
        "workers": 0,
        "project": str(config.run_dir / "training"),
        "name": run_name,
        "exist_ok": False,
        "pretrained": pretrained,
        "amp": False,
        "plots": False,
        "save": True,
        "val": True,
        "cache": False,
        "verbose": False,
        "save_period": -1,
        "seed": 0,
        "resume": False,
    }
    # Horizontal flips keep class ids unchanged, which corrupts left/right labels.
    if any(label.strip().lower() in {
        "facing_left", "facing_right", "player_left", "player_right",
        "player_facing_left", "player_facing_right", "朝左", "朝右", "角色朝左", "角色朝右",
    } for label in config.classes):
        train_kwargs["fliplr"] = 0.0
    try:
        model.train(**train_kwargs)
    except Exception as exc:
        raise WorkerError(_friendly_training_error(exc)) from exc

    trainer = getattr(model, "trainer", None)
    if trainer is None:
        raise WorkerError("训练完成但缺少 trainer 状态")
    best_path_value = getattr(trainer, "best", None)
    if best_path_value is None:
        raise WorkerError("训练未生成 best.pt")
    best_path = Path(best_path_value)
    _copy_model_atomically(best_path, config.run_dir / "best.pt")

    raw_metrics = getattr(trainer, "metrics", None)
    if isinstance(raw_metrics, Mapping) and raw_metrics:
        final_metrics = normalize_metrics(raw_metrics)
    else:
        final_metrics = state["last_metrics"]

    completed_epochs = int(state["last_epoch"])
    if completed_epochs <= 0:
        trainer_epoch = _safe_trainer_epoch(trainer)
        completed_epochs = (
            1
            if trainer_epoch is None
            else max(1, min(config.options.epochs, trainer_epoch + 1))
        )
    onnx_status = _onnx_export_status(
        config.run_dir,
        config.classes,
        config.options.imgsz,
        onnx_exporter,
    )
    done_payload = {
        "event": "done",
        "epoch": completed_epochs,
        "metrics": final_metrics,
        "message": (
            f"训练完成，共 {completed_epochs} 轮，模型已保存；{onnx_status}"
        ),
    }
    emit(done_payload)
    return done_payload
