from __future__ import annotations

import hashlib
import io
import json
import re
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

WORKER_DIR = Path(__file__).resolve().parents[1] / "worker"
VISION_DIR = Path(__file__).resolve().parents[1]
for directory in (WORKER_DIR, VISION_DIR):
    if str(directory) not in sys.path:
        sys.path.insert(0, str(directory))

import onnx_export
from onnx_export import (
    OnnxExportError,
    OnnxExportResult,
    OnnxExportUnavailable,
    export_run_onnx,
    load_run_export_spec,
    validate_onnx_artifact,
)


def _load_onnx():
    try:
        onnx_export.configure_onnx_dependency_path()
        import onnx
        import numpy as np
        from onnx import helper, numpy_helper

        return onnx, np, helper, numpy_helper
    except Exception:
        return None


ONNX_BUNDLE = _load_onnx()


def _write_valid_model(
    path: Path,
    classes: tuple[str, ...],
    imgsz: int,
    *,
    opset: int = 17,
    input_shape: list[int | str | None] | None = None,
    output_shape: list[int | str | None] | None = None,
    output_channels: int | None = None,
) -> None:
    if ONNX_BUNDLE is None:
        raise unittest.SkipTest("onnx 依赖不可用")
    onnx, np, helper, numpy_helper = ONNX_BUNDLE
    channels = output_channels or (4 + len(classes))
    input_shape = input_shape or [1, 3, imgsz, imgsz]
    output_shape = output_shape or [1, channels, 16]
    zeros = numpy_helper.from_array(
        np.zeros((1, channels, 16), dtype=np.float32),
        name="zeros",
    )
    input_info = helper.make_tensor_value_info(
        "images",
        onnx.TensorProto.FLOAT,
        input_shape,
    )
    output_info = helper.make_tensor_value_info(
        "output0",
        onnx.TensorProto.FLOAT,
        output_shape,
    )
    graph = helper.make_graph(
        [
            helper.make_node(
                "ReduceMean",
                ["images"],
                ["scalar"],
                axes=[1, 2, 3],
                keepdims=0,
            ),
            helper.make_node("Mul", ["scalar", "zeros"], ["output0"]),
        ],
        "yolo-detect",
        [input_info],
        [output_info],
        [zeros],
    )
    model = helper.make_model(
        graph,
        opset_imports=[helper.make_opsetid("", opset)],
    )
    onnx.checker.check_model(model)
    onnx.save_model(model, str(path))


def _write_run_metadata(
    run_dir: Path,
    *,
    status: str = "succeeded",
    classes: list[str] | None = None,
    job_classes: list[str] | None = None,
    imgsz: int = 320,
) -> None:
    classes = classes or ["player", "enemy"]
    job = {
        "id": "job1",
        "projectId": "project1",
        "revision": 2,
        "status": status,
        "classes": classes if job_classes is None else job_classes,
    }
    training_input = {
        "project": {
            "id": "project1",
            "revision": 2,
            "classes": classes,
            "images": [],
        },
        "options": {"imgsz": imgsz},
    }
    (run_dir / "job.json").write_text(
        json.dumps(job, ensure_ascii=False),
        encoding="utf-8",
    )
    (run_dir / "input.json").write_text(
        json.dumps(training_input, ensure_ascii=False),
        encoding="utf-8",
    )


class RunMetadataTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.run_dir = Path(self.temp_dir.name).resolve()

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_reads_successful_run_metadata(self) -> None:
        _write_run_metadata(
            self.run_dir,
            classes=["player", "enemy", "verification_required"],
            imgsz=640,
        )
        spec = load_run_export_spec(self.run_dir)
        self.assertEqual(spec.run_dir, self.run_dir)
        self.assertEqual(
            spec.classes,
            ("player", "enemy", "verification_required"),
        )
        self.assertEqual(spec.imgsz, 640)

    def test_rejects_unsuccessful_job_and_mismatched_metadata(self) -> None:
        _write_run_metadata(self.run_dir, status="running")
        with self.assertRaisesRegex(OnnxExportError, "尚未成功"):
            load_run_export_spec(self.run_dir)

        _write_run_metadata(
            self.run_dir,
            classes=["player", "enemy"],
            job_classes=["player", "other"],
        )
        with self.assertRaisesRegex(OnnxExportError, "classes"):
            load_run_export_spec(self.run_dir)

        _write_run_metadata(self.run_dir, imgsz=321)
        with self.assertRaises(OnnxExportError):
            load_run_export_spec(self.run_dir)

    def test_rejects_missing_input_and_bom(self) -> None:
        _write_run_metadata(self.run_dir)
        (self.run_dir / "input.json").unlink()
        with self.assertRaisesRegex(OnnxExportError, "input.json"):
            load_run_export_spec(self.run_dir)

        _write_run_metadata(self.run_dir)
        input_path = self.run_dir / "input.json"
        input_path.write_bytes(b"\xef\xbb\xbf" + input_path.read_bytes())
        with self.assertRaisesRegex(OnnxExportError, "BOM"):
            load_run_export_spec(self.run_dir)


class ModelHelperTests(unittest.TestCase):
    def test_extract_model_names_accepts_dict_and_list(self) -> None:
        model = SimpleNamespace(names={2: "c", 0: "a", 1: "b"})
        self.assertEqual(onnx_export._extract_model_names(model), ("a", "b", "c"))
        model = SimpleNamespace(names=["player", "enemy"])
        self.assertEqual(onnx_export._extract_model_names(model), ("player", "enemy"))
        with self.assertRaisesRegex(OnnxExportError, "不连续"):
            onnx_export._extract_model_names(SimpleNamespace(names={1: "enemy"}))

    def test_export_arguments_are_fixed_and_offline(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            checkpoint = root / "best.pt"
            checkpoint.write_bytes(b"checkpoint")
            onnx_path = root / "best.onnx"
            calls: list[dict] = []
            names = {0: "player", 1: "enemy"}

            def fake_yolo(path, task=None, verbose=None):
                self.assertEqual(Path(path), checkpoint)
                self.assertEqual(task, "detect")
                self.assertFalse(verbose)

                def export(**kwargs):
                    calls.append(kwargs)
                    onnx_path.write_bytes(b"fake-onnx")
                    return str(onnx_path)

                return SimpleNamespace(
                    task="detect",
                    names=names,
                    export=export,
                )

            with mock.patch.object(
                onnx_export,
                "_load_yolo_class",
                return_value=fake_yolo,
            ):
                onnx_export._export_checkpoint_to_onnx(
                    checkpoint,
                    onnx_path,
                    ("player", "enemy"),
                    320,
                )
            self.assertEqual(
                calls,
                [
                    {
                        "format": "onnx",
                        "imgsz": 320,
                        "batch": 1,
                        "device": "cpu",
                        "opset": 17,
                        "nms": False,
                        "simplify": False,
                        "dynamic": False,
                        "quantize": 32,
                        "verbose": False,
                    }
                ],
            )

    def test_model_classes_mismatch_fails_before_export(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            checkpoint = root / "best.pt"
            checkpoint.write_bytes(b"checkpoint")
            exported = []

            def fake_yolo(path, task=None, verbose=None):
                def export(**kwargs):
                    exported.append(kwargs)
                    return str(root / "best.onnx")

                return SimpleNamespace(
                    task="detect",
                    names={0: "player", 1: "other"},
                    export=export,
                )

            with mock.patch.object(
                onnx_export,
                "_load_yolo_class",
                return_value=fake_yolo,
            ):
                with self.assertRaisesRegex(OnnxExportError, "类别"):
                    onnx_export._export_checkpoint_to_onnx(
                        checkpoint,
                        root / "best.onnx",
                        ("player", "enemy"),
                        320,
                    )
            self.assertEqual(exported, [])


@unittest.skipIf(ONNX_BUNDLE is None, "onnx 依赖不可用")
class OnnxValidationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name).resolve()
        self.classes = ("player", "enemy")

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_valid_model_returns_sha256(self) -> None:
        model_path = self.root / "best.onnx"
        _write_valid_model(model_path, self.classes, 320)
        digest = validate_onnx_artifact(model_path, self.classes, 320)
        self.assertRegex(digest, re.compile(r"^[0-9a-f]{64}$"))
        self.assertEqual(
            digest,
            hashlib.sha256(model_path.read_bytes()).hexdigest(),
        )

    def test_rejects_wrong_shapes_opset_and_dynamic_input(self) -> None:
        model_path = self.root / "best.onnx"
        _write_valid_model(model_path, self.classes, 320, output_channels=7)
        with self.assertRaisesRegex(OnnxExportError, r"4\+nc|输出形状"):
            validate_onnx_artifact(model_path, self.classes, 320)

        _write_valid_model(model_path, self.classes, 320, opset=16)
        with self.assertRaisesRegex(OnnxExportError, "opset"):
            validate_onnx_artifact(model_path, self.classes, 320)

        _write_valid_model(
            model_path,
            self.classes,
            320,
            input_shape=[1, 3, 352, 320],
        )
        with self.assertRaisesRegex(OnnxExportError, "输入形状"):
            validate_onnx_artifact(model_path, self.classes, 320)

        _write_valid_model(
            model_path,
            self.classes,
            320,
            input_shape=[1, 3, 320, "width"],
        )
        with self.assertRaisesRegex(OnnxExportError, "静态"):
            validate_onnx_artifact(model_path, self.classes, 320)

        _write_valid_model(
            model_path,
            self.classes,
            320,
            output_shape=[1, 6, "anchors"],
        )
        with self.assertRaisesRegex(OnnxExportError, "静态"):
            validate_onnx_artifact(model_path, self.classes, 320)

    def test_rejects_external_data_nms_and_non_fp32_tensors(self) -> None:
        onnx, np, helper, numpy_helper = ONNX_BUNDLE
        model_path = self.root / "best.onnx"
        _write_valid_model(model_path, self.classes, 320)
        model = onnx.load(str(model_path))
        tensor = model.graph.initializer[0]
        tensor.ClearField("raw_data")
        tensor.data_location = onnx.TensorProto.EXTERNAL
        entry = tensor.external_data.add()
        entry.key = "location"
        entry.value = "weights.bin"
        model_path.write_bytes(model.SerializeToString())
        with self.assertRaisesRegex(OnnxExportError, "外部数据"):
            validate_onnx_artifact(model_path, self.classes, 320)

        _write_valid_model(model_path, self.classes, 320)
        model = onnx.load(str(model_path))
        model.graph.node.append(
            helper.make_node(
                "NonMaxSuppression",
                ["boxes", "scores", "max_output"],
                ["selected"],
            )
        )
        model_path.write_bytes(model.SerializeToString())
        with self.assertRaisesRegex(OnnxExportError, "NMS"):
            validate_onnx_artifact(model_path, self.classes, 320)

        _write_valid_model(model_path, self.classes, 320)
        model = onnx.load(str(model_path))
        model.graph.initializer.append(
            numpy_helper.from_array(
                np.zeros((1,), dtype=np.float16),
                name="half_weight",
            )
        )
        model_path.write_bytes(model.SerializeToString())
        with self.assertRaisesRegex(OnnxExportError, "FP32"):
            validate_onnx_artifact(model_path, self.classes, 320)


@unittest.skipIf(ONNX_BUNDLE is None, "onnx 依赖不可用")
class ExportOrchestrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.run_dir = Path(self.temp_dir.name).resolve()
        self.run_dir.joinpath("best.pt").write_bytes(b"baseline-model")
        self.classes = ("player", "enemy")

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def _fake_export(self, checkpoint_path, onnx_path, classes, imgsz):
        self.assertEqual(checkpoint_path.read_bytes(), b"baseline-model")
        _write_valid_model(onnx_path, classes, imgsz)

    def test_export_writes_atomic_onnx_and_strict_manifest(self) -> None:
        with mock.patch.object(
            onnx_export,
            "_export_checkpoint_to_onnx",
            side_effect=self._fake_export,
        ):
            result = export_run_onnx(self.run_dir, self.classes, 320)

        onnx_path = self.run_dir / "best.onnx"
        manifest_path = self.run_dir / "best.onnx.json"
        self.assertTrue(onnx_path.is_file())
        self.assertTrue(manifest_path.is_file())
        self.assertEqual(result.onnx_path, onnx_path)
        self.assertEqual(result.manifest_path, manifest_path)
        self.assertEqual(
            (self.run_dir / "best.pt").read_bytes(),
            b"baseline-model",
        )
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(
            list(manifest.keys()),
            [
                "schema",
                "format",
                "imgsz",
                "opset",
                "classes",
                "sha256",
                "sourceSha256",
            ],
        )
        self.assertEqual(
            manifest,
            {
                "schema": 1,
                "format": "yolo-detect-v1",
                "imgsz": 320,
                "opset": 17,
                "classes": list(self.classes),
                "sha256": hashlib.sha256(onnx_path.read_bytes()).hexdigest(),
                "sourceSha256": hashlib.sha256(b"baseline-model").hexdigest(),
            },
        )
        self.assertEqual(result.manifest, manifest)
        self.assertRegex(manifest["sha256"], re.compile(r"^[0-9a-f]{64}$"))
        self.assertRegex(
            manifest["sourceSha256"],
            re.compile(r"^[0-9a-f]{64}$"),
        )
        self.assertEqual(
            list(self.run_dir.glob(".onnx-export-*.tmp")),
            [],
        )

    def test_failed_export_preserves_previous_artifacts(self) -> None:
        with mock.patch.object(
            onnx_export,
            "_export_checkpoint_to_onnx",
            side_effect=self._fake_export,
        ):
            export_run_onnx(self.run_dir, self.classes, 320)
        onnx_path = self.run_dir / "best.onnx"
        manifest_path = self.run_dir / "best.onnx.json"
        previous_onnx = onnx_path.read_bytes()
        previous_manifest = manifest_path.read_bytes()

        def broken_export(checkpoint_path, onnx_path, classes, imgsz):
            onnx_path.write_bytes(b"invalid-onnx")

        with mock.patch.object(
            onnx_export,
            "_export_checkpoint_to_onnx",
            side_effect=broken_export,
        ):
            with self.assertRaises(OnnxExportError):
                export_run_onnx(self.run_dir, self.classes, 320)
        self.assertEqual(onnx_path.read_bytes(), previous_onnx)
        self.assertEqual(manifest_path.read_bytes(), previous_manifest)
        self.assertEqual(
            list(self.run_dir.glob(".onnx-export-*.tmp")),
            [],
        )

    def test_missing_dependency_skips_export_without_writing_files(self) -> None:
        with mock.patch.object(
            onnx_export,
            "_missing_export_dependencies",
            return_value=("onnx",),
        ), mock.patch.object(
            onnx_export,
            "_export_checkpoint_to_onnx",
        ) as export_mock:
            with self.assertRaisesRegex(OnnxExportUnavailable, "onnx"):
                export_run_onnx(self.run_dir, self.classes, 320)
        export_mock.assert_not_called()
        self.assertFalse((self.run_dir / "best.onnx").exists())
        self.assertFalse((self.run_dir / "best.onnx.json").exists())
        self.assertEqual(
            list(self.run_dir.glob(".onnx-export-*.tmp")),
            [],
        )


class ManualCliTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.run_dir = Path(self.temp_dir.name).resolve()
        _write_run_metadata(self.run_dir)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_cli_reads_job_and_input_and_reports_success(self) -> None:
        import export_onnx

        expected = OnnxExportResult(
            onnx_path=self.run_dir / "best.onnx",
            manifest_path=self.run_dir / "best.onnx.json",
            manifest={"schema": 1},
        )
        output = io.StringIO()
        with mock.patch.object(
            export_onnx,
            "export_run_onnx",
            return_value=expected,
        ) as export_mock:
            with redirect_stdout(output):
                code = export_onnx.main(["--run-dir", str(self.run_dir)])
        self.assertEqual(code, 0)
        export_mock.assert_called_once_with(
            self.run_dir,
            ("player", "enemy"),
            320,
        )
        payload = json.loads(output.getvalue().strip())
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["onnx"], str(expected.onnx_path))
        self.assertEqual(payload["manifest"], str(expected.manifest_path))

    def test_cli_returns_nonzero_for_unsuccessful_job(self) -> None:
        import export_onnx

        _write_run_metadata(self.run_dir, status="failed")
        output = io.StringIO()
        with redirect_stdout(output):
            code = export_onnx.main(["--run-dir", str(self.run_dir)])
        self.assertEqual(code, 1)
        payload = json.loads(output.getvalue().strip())
        self.assertFalse(payload["ok"])
        self.assertIn("尚未成功", payload["error"])


if __name__ == "__main__":
    unittest.main()
