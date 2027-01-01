from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import shutil
import sys
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from contracts import (
    MAX_MODEL_BYTES,
    MAX_TRAIN_INPUT_BYTES,
    WorkerError,
    validate_classes,
)
from offline import (
    configure_offline_environment,
    disable_ultralytics_autoinstall,
    lock_ultralytics_offline,
)

ONNX_SCHEMA = 1
ONNX_FORMAT = "yolo-detect-v1"
ONNX_OPSET = 17
CHECKPOINT_FILENAME = "best.pt"
ONNX_FILENAME = "best.onnx"
MANIFEST_FILENAME = "best.onnx.json"
DEPENDENCY_ENV = "MERIDIAN_VISION_ONNX_DEPS"
MAX_JOB_BYTES = 1024 * 1024


class OnnxExportError(WorkerError):
    pass


class OnnxExportUnavailable(OnnxExportError):
    pass


@dataclass(frozen=True)
class OnnxExportSpec:
    run_dir: Path
    classes: tuple[str, ...]
    imgsz: int


@dataclass(frozen=True)
class OnnxExportResult:
    onnx_path: Path
    manifest_path: Path
    manifest: dict[str, Any]


def _short_error(exc: BaseException, limit: int = 400) -> str:
    message = " ".join(str(exc).split())
    return message[:limit] if message else type(exc).__name__


def _is_link(path: Path) -> bool:
    return path.is_symlink() or (
        hasattr(path, "is_junction") and path.is_junction()
    )


def _resolve_run_dir(run_dir: Path) -> Path:
    if not isinstance(run_dir, Path) or not run_dir.is_absolute():
        raise OnnxExportError("run dir 必须是绝对路径")
    if _is_link(run_dir):
        raise OnnxExportError("run dir 不能是链接")
    try:
        resolved = run_dir.resolve(strict=True)
    except OSError as exc:
        raise OnnxExportError("run dir 不存在或不可访问") from exc
    if not resolved.is_dir():
        raise OnnxExportError("run dir 必须是目录")
    return resolved


def _validate_imgsz(value: Any) -> int:
    if (
        not isinstance(value, int)
        or isinstance(value, bool)
        or value < 128
        or value > 1280
    ):
        raise OnnxExportError("imgsz 必须是 128..1280 之间的整数")
    if value % 32 != 0:
        raise OnnxExportError("imgsz 必须是 32 的整数倍")
    return value


def _read_json_object(
    path: Path,
    label: str,
    maximum_size: int,
) -> dict[str, Any]:
    if _is_link(path):
        raise OnnxExportError(f"{label} 不能是链接")
    try:
        resolved = path.resolve(strict=True)
    except OSError as exc:
        raise OnnxExportError(f"缺少 {label}") from exc
    if resolved.parent != path.parent or not resolved.is_file():
        raise OnnxExportError(f"{label} 不是普通文件")
    try:
        size = resolved.stat().st_size
    except OSError as exc:
        raise OnnxExportError(f"无法访问 {label}") from exc
    if size <= 0:
        raise OnnxExportError(f"{label} 不能为空")
    if size > maximum_size:
        raise OnnxExportError(f"{label} 超过大小上限")
    try:
        raw = resolved.read_bytes()
    except OSError as exc:
        raise OnnxExportError(f"无法读取 {label}") from exc
    if raw.startswith(b"\xef\xbb\xbf"):
        raise OnnxExportError(f"{label} 必须是 UTF-8 无 BOM")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise OnnxExportError(f"{label} 不是有效 UTF-8") from exc
    try:
        value = json.loads(text)
    except json.JSONDecodeError as exc:
        raise OnnxExportError(f"{label} 不是有效 JSON") from exc
    if not isinstance(value, Mapping):
        raise OnnxExportError(f"{label} 必须是 JSON 对象")
    return dict(value)


def load_run_export_spec(run_dir: Path) -> OnnxExportSpec:
    resolved_run_dir = _resolve_run_dir(run_dir)
    job = _read_json_object(
        resolved_run_dir / "job.json",
        "job.json",
        MAX_JOB_BYTES,
    )
    training_input = _read_json_object(
        resolved_run_dir / "input.json",
        "input.json",
        MAX_TRAIN_INPUT_BYTES,
    )
    if job.get("status") != "succeeded":
        raise OnnxExportError("训练任务尚未成功，不能导出 ONNX")

    project = training_input.get("project")
    if not isinstance(project, Mapping):
        raise OnnxExportError("input.json 缺少有效的 project")
    classes = validate_classes(project.get("classes"), require_nonempty=True)
    if "classes" in job:
        job_classes = validate_classes(job.get("classes"), require_nonempty=True)
        if job_classes != classes:
            raise OnnxExportError("job.json 与 input.json 的 classes 不一致")

    options = training_input.get("options")
    if not isinstance(options, Mapping):
        raise OnnxExportError("input.json 缺少有效的 options")
    imgsz = _validate_imgsz(options.get("imgsz"))

    if (
        "projectId" in job
        and "id" in project
        and job.get("projectId") != project.get("id")
    ):
        raise OnnxExportError("job.json 与 input.json 的 projectId 不一致")
    if (
        "revision" in job
        and "revision" in project
        and job.get("revision") != project.get("revision")
    ):
        raise OnnxExportError("job.json 与 input.json 的 revision 不一致")
    return OnnxExportSpec(
        run_dir=resolved_run_dir,
        classes=classes,
        imgsz=imgsz,
    )


def configure_onnx_dependency_path() -> Path | None:
    raw = os.environ.get(DEPENDENCY_ENV)
    if raw is None or not raw.strip():
        return None
    if "\x00" in raw:
        raise OnnxExportError(f"{DEPENDENCY_ENV} 包含非法字符")
    candidate = Path(raw)
    if not candidate.is_absolute():
        raise OnnxExportError(f"{DEPENDENCY_ENV} 必须是绝对路径")
    if _is_link(candidate):
        raise OnnxExportError(f"{DEPENDENCY_ENV} 不能指向链接")
    try:
        resolved = candidate.resolve(strict=True)
    except OSError as exc:
        raise OnnxExportError(f"{DEPENDENCY_ENV} 目录不存在") from exc
    if not resolved.is_dir():
        raise OnnxExportError(f"{DEPENDENCY_ENV} 必须是目录")
    resolved_text = str(resolved)
    if resolved_text not in sys.path:
        sys.path.insert(0, resolved_text)
    return resolved


def _missing_export_dependencies() -> tuple[str, ...]:
    missing: list[str] = []
    for module_name in ("torch", "ultralytics", "onnx"):
        try:
            available = importlib.util.find_spec(module_name) is not None
        except Exception:
            available = False
        if not available:
            missing.append(module_name)
    return tuple(missing)


def _require_export_dependencies() -> None:
    configure_onnx_dependency_path()
    missing = _missing_export_dependencies()
    if missing:
        raise OnnxExportUnavailable(
            f"缺少本地 ONNX 导出依赖: {', '.join(missing)}"
        )


def _sha256_file(
    path: Path,
    label: str,
    *,
    maximum_size: int,
) -> str:
    if _is_link(path):
        raise OnnxExportError(f"{label} 不能是链接")
    try:
        resolved = path.resolve(strict=True)
        stat = resolved.stat()
    except OSError as exc:
        raise OnnxExportError(f"{label} 不存在或不可访问") from exc
    if not resolved.is_file():
        raise OnnxExportError(f"{label} 必须是普通文件")
    if stat.st_size <= 0:
        raise OnnxExportError(f"{label} 不能为空")
    if stat.st_size > maximum_size:
        raise OnnxExportError(f"{label} 超过大小上限")
    digest = hashlib.sha256()
    try:
        with resolved.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
    except OSError as exc:
        raise OnnxExportError(f"无法读取 {label}") from exc
    return digest.hexdigest()


def _validate_checkpoint(path: Path) -> Path:
    if _is_link(path):
        raise OnnxExportError("best.pt 不能是链接")
    try:
        resolved = path.resolve(strict=True)
        stat = resolved.stat()
    except OSError as exc:
        raise OnnxExportError("缺少 best.pt") from exc
    if not resolved.is_file() or resolved.parent != path.parent:
        raise OnnxExportError("best.pt 必须是 run 目录内的普通文件")
    if resolved.suffix.lower() != ".pt":
        raise OnnxExportError("best.pt 后缀无效")
    if stat.st_size <= 0 or stat.st_size > MAX_MODEL_BYTES:
        raise OnnxExportError("best.pt 大小无效")
    return resolved


def _extract_model_names(model: Any) -> tuple[str, ...]:
    names = getattr(model, "names", None)
    if isinstance(names, Mapping):
        try:
            keys = sorted(names.keys(), key=lambda key: int(key))
            indices = [int(key) for key in keys]
        except Exception as exc:
            raise OnnxExportError("模型类别索引无效") from exc
        if indices != list(range(len(keys))):
            raise OnnxExportError("模型类别索引不连续")
        return tuple(str(names[key]) for key in keys)
    if isinstance(names, (list, tuple)):
        return tuple(str(item) for item in names)
    raise OnnxExportError("模型缺少类别信息")


def _load_yolo_class():
    lock_ultralytics_offline()
    from ultralytics import YOLO

    disable_ultralytics_autoinstall()
    return YOLO


def _export_checkpoint_to_onnx(
    checkpoint_path: Path,
    onnx_path: Path,
    classes: tuple[str, ...],
    imgsz: int,
) -> None:
    YOLO = _load_yolo_class()
    try:
        model = YOLO(str(checkpoint_path), task="detect", verbose=False)
    except Exception as exc:
        raise OnnxExportError(f"无法加载 best.pt: {_short_error(exc)}") from exc
    if getattr(model, "task", None) != "detect":
        raise OnnxExportError("best.pt 不是 YOLO detect 模型")
    model_names = _extract_model_names(model)
    if model_names != classes:
        raise OnnxExportError("模型类别与训练 classes 不一致")
    try:
        exported = model.export(
            format="onnx",
            imgsz=imgsz,
            batch=1,
            device="cpu",
            opset=ONNX_OPSET,
            nms=False,
            simplify=False,
            dynamic=False,
            quantize=32,
            verbose=False,
        )
    except Exception as exc:
        raise OnnxExportError(f"ONNX 导出失败: {_short_error(exc)}") from exc
    try:
        exported_path = Path(exported).resolve(strict=True)
        expected_path = onnx_path.resolve(strict=True)
        if exported_path != expected_path or not expected_path.is_file():
            raise OnnxExportError("ONNX 导出路径与预期不一致")
    except OnnxExportError:
        raise
    except Exception as exc:
        raise OnnxExportError("ONNX 导出未生成有效文件") from exc


def _walk_tensor_protos(onnx_module: Any, message: Any):
    try:
        from google.protobuf.message import Message
    except Exception:
        Message = None
    if isinstance(message, onnx_module.TensorProto):
        yield message
        return
    if isinstance(message, onnx_module.SparseTensorProto):
        yield from _walk_tensor_protos(onnx_module, message.values)
        yield from _walk_tensor_protos(onnx_module, message.indices)
        return
    if Message is None or not isinstance(message, Message):
        return
    for field, value in message.ListFields():
        is_repeated = getattr(field, "is_repeated", None)
        if is_repeated is None:
            is_repeated = field.label == field.LABEL_REPEATED
        if is_repeated:
            for item in value:
                if isinstance(
                    item,
                    (onnx_module.TensorProto, onnx_module.SparseTensorProto),
                ) or (
                    Message is not None and isinstance(item, Message)
                ):
                    yield from _walk_tensor_protos(onnx_module, item)
        elif isinstance(
            value,
            (onnx_module.TensorProto, onnx_module.SparseTensorProto),
        ) or (
            Message is not None and isinstance(value, Message)
        ):
            yield from _walk_tensor_protos(onnx_module, value)


def _walk_nodes(graph: Any):
    for node in graph.node:
        yield node
        for attribute in node.attribute:
            attribute_type = type(attribute)
            if attribute.type == attribute_type.GRAPH:
                yield from _walk_nodes(attribute.g)
            elif attribute.type == attribute_type.GRAPHS:
                for subgraph in attribute.graphs:
                    yield from _walk_nodes(subgraph)


def _forbidden_float_types(onnx_module: Any) -> set[int]:
    result: set[int] = set()
    for name in (
        "FLOAT16",
        "DOUBLE",
        "COMPLEX64",
        "COMPLEX128",
        "BFLOAT16",
        "FLOAT8E4M3FN",
        "FLOAT8E4M3FNUZ",
        "FLOAT8E5M2",
        "FLOAT8E5M2FNUZ",
        "FLOAT4E2M1",
        "FLOAT8E8M0",
    ):
        value = getattr(onnx_module.TensorProto, name, None)
        if isinstance(value, int):
            result.add(value)
    return result


def _static_shape(value_info: Any, label: str) -> tuple[int, ...]:
    value_type = value_info.type
    field = value_type.DESCRIPTOR.fields_by_name.get("tensor_type")
    if field is None or value_type.WhichOneof("value") != "tensor_type":
        raise OnnxExportError(f"{label} 不是张量")
    tensor_type = value_type.tensor_type
    shape = tensor_type.shape
    if not shape.dim:
        raise OnnxExportError(f"{label} 缺少静态形状")
    dimensions: list[int] = []
    for dimension in shape.dim:
        if not dimension.HasField("dim_value") or dimension.dim_value <= 0:
            raise OnnxExportError(f"{label} 必须使用静态正尺寸")
        dimensions.append(int(dimension.dim_value))
    return tuple(dimensions)


def _validated_io_shapes(
    input_info: Any,
    output_info: Any,
    onnx_module: Any,
    class_count: int,
    imgsz: int,
) -> tuple[tuple[int, ...], tuple[int, ...]]:
    if input_info.type.tensor_type.elem_type != onnx_module.TensorProto.FLOAT:
        raise OnnxExportError("ONNX 输入必须为 FP32")
    if output_info.type.tensor_type.elem_type != onnx_module.TensorProto.FLOAT:
        raise OnnxExportError("ONNX 输出必须为 FP32")
    input_shape = _static_shape(input_info, "ONNX 输入")
    output_shape = _static_shape(output_info, "ONNX 输出")
    if input_shape != (1, 3, imgsz, imgsz):
        raise OnnxExportError(
            f"ONNX 输入形状必须为 [1,3,{imgsz},{imgsz}]"
        )
    if (
        len(output_shape) != 3
        or output_shape[0] != 1
        or output_shape[1] != 4 + class_count
        or output_shape[2] <= 0
    ):
        raise OnnxExportError(
            "ONNX 输出形状必须为 [1,4+nc,N] 且 N 为静态正整数"
        )
    return input_shape, output_shape


def validate_onnx_artifact(
    path: Path,
    classes: Sequence[str],
    imgsz: int,
) -> str:
    configure_onnx_dependency_path()
    try:
        onnx_available = importlib.util.find_spec("onnx") is not None
    except Exception:
        onnx_available = False
    if not onnx_available:
        raise OnnxExportUnavailable("缺少本地 ONNX 导出依赖: onnx")
    expected_classes = validate_classes(list(classes), require_nonempty=True)
    expected_imgsz = _validate_imgsz(imgsz)
    if _is_link(path) or not path.is_file():
        raise OnnxExportError("ONNX 文件不存在或不是普通文件")
    try:
        onnx_size = path.stat().st_size
    except OSError as exc:
        raise OnnxExportError("无法访问 ONNX 文件") from exc
    if onnx_size <= 0 or onnx_size > MAX_MODEL_BYTES:
        raise OnnxExportError("ONNX 文件大小无效")
    try:
        import onnx
    except Exception as exc:
        raise OnnxExportUnavailable(
            f"无法导入 onnx: {_short_error(exc)}"
        ) from exc
    try:
        model = onnx.load(str(path), load_external_data=False)
    except Exception as exc:
        raise OnnxExportError(f"ONNX 文件无法解析: {_short_error(exc)}") from exc

    default_opsets: list[int] = []
    for opset in model.opset_import:
        domain = opset.domain or "ai.onnx"
        if domain == "ai.onnx":
            default_opsets.append(int(opset.version))
        else:
            raise OnnxExportError(f"ONNX 包含不支持的自定义域: {domain}")
    if default_opsets != [ONNX_OPSET]:
        raise OnnxExportError("ONNX opset 必须为 17")

    graphs = [model.graph]
    try:
        graphs.extend(item.graph for item in model.training_info)
    except Exception:
        pass
    node_containers = [*graphs, *getattr(model, "functions", [])]
    forbidden_floats = _forbidden_float_types(onnx)
    for container in node_containers:
        for node in _walk_nodes(container):
            op_type = node.op_type.lower().replace("_", "")
            if "nonmaxsuppression" in op_type or op_type.endswith("nms"):
                raise OnnxExportError("ONNX 图不能包含 NMS")
            if node.op_type != "Cast":
                continue
            for attribute in node.attribute:
                if attribute.name == "to" and attribute.i in forbidden_floats:
                    raise OnnxExportError("ONNX 图必须使用 FP32")

    for tensor in _walk_tensor_protos(onnx, model):
        if (
            tensor.data_location == onnx.TensorProto.EXTERNAL
            or len(tensor.external_data) > 0
        ):
            raise OnnxExportError("ONNX 图不能引用外部数据")
        if tensor.data_type in forbidden_floats:
            raise OnnxExportError("ONNX 图必须使用 FP32")

    try:
        onnx.checker.check_model(model, full_check=True)
        inferred = onnx.shape_inference.infer_shapes(
            model,
            strict_mode=True,
            data_prop=False,
        )
    except Exception as exc:
        raise OnnxExportError(f"ONNX 图校验失败: {_short_error(exc)}") from exc
    if len(model.graph.input) != 1 or len(model.graph.output) != 1:
        raise OnnxExportError("ONNX 图必须只有一个输入和一个输出")
    if len(inferred.graph.output) != 1:
        raise OnnxExportError("ONNX 输出数量无效")
    declared_shapes = _validated_io_shapes(
        model.graph.input[0],
        model.graph.output[0],
        onnx,
        len(expected_classes),
        expected_imgsz,
    )
    inferred_shapes = _validated_io_shapes(
        inferred.graph.input[0],
        inferred.graph.output[0],
        onnx,
        len(expected_classes),
        expected_imgsz,
    )
    if inferred_shapes != declared_shapes:
        raise OnnxExportError("ONNX 推断形状与声明形状不一致")
    return _sha256_file(
        path,
        "best.onnx",
        maximum_size=MAX_MODEL_BYTES,
    )


def _build_manifest(
    classes: tuple[str, ...],
    imgsz: int,
    onnx_sha256: str,
    source_sha256: str,
) -> dict[str, Any]:
    return {
        "schema": ONNX_SCHEMA,
        "format": ONNX_FORMAT,
        "imgsz": imgsz,
        "opset": ONNX_OPSET,
        "classes": list(classes),
        "sha256": onnx_sha256,
        "sourceSha256": source_sha256,
    }


def _write_manifest(path: Path, manifest: Mapping[str, Any]) -> None:
    try:
        text = json.dumps(
            manifest,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        )
        with path.open("w", encoding="utf-8", newline="\n") as handle:
            handle.write(text + "\n")
            handle.flush()
            os.fsync(handle.fileno())
    except (OSError, TypeError, ValueError) as exc:
        raise OnnxExportError("无法写入 ONNX 清单") from exc


def export_run_onnx(
    run_dir: Path,
    classes: Sequence[str],
    imgsz: int,
) -> OnnxExportResult:
    resolved_run_dir = _resolve_run_dir(run_dir)
    expected_classes = validate_classes(list(classes), require_nonempty=True)
    expected_imgsz = _validate_imgsz(imgsz)
    _require_export_dependencies()
    configure_offline_environment(resolved_run_dir / ".ultralytics-config")

    checkpoint_path = _validate_checkpoint(
        resolved_run_dir / CHECKPOINT_FILENAME
    )
    source_sha256 = _sha256_file(
        checkpoint_path,
        CHECKPOINT_FILENAME,
        maximum_size=MAX_MODEL_BYTES,
    )

    staging_dir = (
        resolved_run_dir
        / f".onnx-export-{os.getpid()}.{uuid.uuid4().hex}.tmp"
    )
    try:
        staging_dir.mkdir(parents=False, exist_ok=False)
    except OSError as exc:
        raise OnnxExportError("无法创建 ONNX 导出临时目录") from exc

    final_onnx = resolved_run_dir / ONNX_FILENAME
    final_manifest = resolved_run_dir / MANIFEST_FILENAME
    try:
        staged_checkpoint = staging_dir / CHECKPOINT_FILENAME
        staged_onnx = staging_dir / ONNX_FILENAME
        staged_manifest = staging_dir / MANIFEST_FILENAME
        try:
            shutil.copyfile(checkpoint_path, staged_checkpoint)
        except OSError as exc:
            raise OnnxExportError("无法准备 ONNX 导出副本") from exc
        if _sha256_file(
            staged_checkpoint,
            CHECKPOINT_FILENAME,
            maximum_size=MAX_MODEL_BYTES,
        ) != source_sha256:
            raise OnnxExportError("ONNX 导出副本与原模型不一致")

        _export_checkpoint_to_onnx(
            staged_checkpoint,
            staged_onnx,
            expected_classes,
            expected_imgsz,
        )
        if _is_link(staged_onnx) or not staged_onnx.is_file():
            raise OnnxExportError("ONNX 导出未生成有效文件")
        if staged_onnx.resolve(strict=True).parent != staging_dir.resolve(
            strict=True
        ):
            raise OnnxExportError("ONNX 导出文件越界")
        onnx_sha256 = validate_onnx_artifact(
            staged_onnx,
            expected_classes,
            expected_imgsz,
        )
        if _sha256_file(
            checkpoint_path,
            CHECKPOINT_FILENAME,
            maximum_size=MAX_MODEL_BYTES,
        ) != source_sha256:
            raise OnnxExportError("导出期间 best.pt 发生变化")

        manifest = _build_manifest(
            expected_classes,
            expected_imgsz,
            onnx_sha256,
            source_sha256,
        )
        _write_manifest(staged_manifest, manifest)
        try:
            os.replace(staged_onnx, final_onnx)
            os.replace(staged_manifest, final_manifest)
        except OSError as exc:
            raise OnnxExportError("无法原子写入 ONNX 产物") from exc
        return OnnxExportResult(
            onnx_path=final_onnx,
            manifest_path=final_manifest,
            manifest=manifest,
        )
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)
