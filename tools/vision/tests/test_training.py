from __future__ import annotations

import json
import sys
import tempfile
import unittest
from collections import defaultdict
from pathlib import Path
from types import SimpleNamespace

WORKER_DIR = Path(__file__).resolve().parents[1] / "worker"
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from contracts import WorkerError, validate_training_input
from onnx_export import OnnxExportUnavailable
from training import (
    load_training_input,
    prepare_dataset,
    run_training_job,
)

try:
    from PIL import Image
except Exception:
    Image = None


def _write_image(path: Path, size: tuple[int, int] = (64, 64)) -> None:
    if Image is None:
        raise unittest.SkipTest("Pillow 未安装")
    Image.new("RGB", size, (24, 80, 140)).save(path, format="JPEG")


def _build_project(run_dir: Path) -> dict:
    images_dir = run_dir / "images"
    images_dir.mkdir(parents=True, exist_ok=True)
    samples = [
        (
            "s1",
            "a",
            64,
            64,
            [{"classId": 0, "x": 0.5, "y": 0.5, "w": 0.25, "h": 0.25}],
        ),
        ("s2", "b", 64, 64, []),
        ("s3", "a", 64, 64, []),
        (
            "s4",
            "c",
            64,
            64,
            [{"classId": 1, "x": 0.4, "y": 0.6, "w": 0.2, "h": 0.3}],
        ),
    ]
    images = []
    for sample_id, group, width, height, boxes in samples:
        _write_image(images_dir / f"{sample_id}.jpg", (width, height))
        images.append(
            {
                "id": sample_id,
                "name": f"{sample_id}.jpg",
                "group": group,
                "width": width,
                "height": height,
                "reviewed": True,
                "boxes": boxes,
            }
        )
    return {
        "project": {
            "id": "project1",
            "name": "Project",
            "revision": 1,
            "classes": ["player", "enemy", "verification_required"],
            "images": images,
        },
        "valGroups": ["c"],
        "options": {
            "epochs": 3,
            "imgsz": 128,
            "batch": 1,
            "device": "cpu",
            "base": "scratch",
        },
    }


class FakeModel:
    def __init__(
        self,
        *,
        complete_epochs: int = 2,
        create_best: bool = True,
    ) -> None:
        self.complete_epochs = complete_epochs
        self.create_best = create_best
        self.callbacks: dict[str, list] = defaultdict(list)
        self.trainer = None
        self.kwargs = None

    def add_callback(self, event: str, callback) -> None:
        self.callbacks[event].append(callback)

    def _fire(self, event: str) -> None:
        for callback in list(self.callbacks[event]):
            callback(self.trainer)

    def train(self, **kwargs) -> None:
        self.kwargs = kwargs
        weights_dir = (
            Path(kwargs["project"]) / kwargs["name"] / "weights"
        )
        weights_dir.mkdir(parents=True, exist_ok=True)
        best_path = weights_dir / "best.pt"
        if self.create_best:
            best_path.write_bytes(b"fake-best-model")
        else:
            best_path = Path(kwargs["project"]) / "missing-best.pt"
        self.trainer = SimpleNamespace(
            best=best_path,
            epoch=0,
            epochs=kwargs["epochs"],
            metrics={},
        )
        for epoch in range(self.complete_epochs):
            self.trainer.epoch = epoch
            self._fire("on_train_epoch_start")
            self.trainer.metrics = {
                "metrics/precision(B)": 0.5 + epoch * 0.1,
                "metrics/recall(B)": 0.4 + epoch * 0.1,
                "metrics/mAP50(B)": 0.3 + epoch * 0.2,
                "metrics/mAP50-95(B)": 0.2 + epoch * 0.1,
            }
            self._fire("on_train_epoch_end")
            self._fire("on_fit_epoch_end")
        self.trainer.epoch = self.complete_epochs
        self.trainer.metrics = {
            "metrics/precision(B)": 0.8,
            "metrics/recall(B)": 0.7,
            "metrics/mAP50(B)": 0.9,
            "metrics/mAP50-95(B)": 0.6,
        }
        self._fire("on_fit_epoch_end")
        self.trainer.epoch = self.complete_epochs - 1


@unittest.skipIf(Image is None, "Pillow 未安装")
class DatasetPreparationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.run_dir = Path(self.temp_dir.name).resolve()

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_prepare_dataset_splits_by_group_and_writes_labels(self) -> None:
        body = _build_project(self.run_dir)
        config = validate_training_input(body, self.run_dir)
        self.assertEqual(len(config.train_samples), 3)
        self.assertEqual(len(config.val_samples), 1)
        dataset = prepare_dataset(config)
        self.assertEqual(dataset["trainCount"], 3)
        self.assertEqual(dataset["valCount"], 1)

        train_images = sorted(
            path.name for path in (self.run_dir / "train" / "images").iterdir()
        )
        train_labels = sorted(
            path.name for path in (self.run_dir / "train" / "labels").iterdir()
        )
        val_images = sorted(
            path.name for path in (self.run_dir / "val" / "images").iterdir()
        )
        self.assertEqual(train_images, ["s1.jpg", "s2.jpg", "s3.jpg"])
        self.assertEqual(train_labels, ["s1.txt", "s2.txt", "s3.txt"])
        self.assertEqual(val_images, ["s4.jpg"])

        label_s1 = (self.run_dir / "train" / "labels" / "s1.txt").read_text(
            encoding="utf-8"
        )
        self.assertEqual(
            label_s1.strip(),
            "0 0.50000000 0.50000000 0.25000000 0.25000000",
        )
        for negative_id in ("s2", "s3"):
            content = (
                self.run_dir / "train" / "labels" / f"{negative_id}.txt"
            ).read_text(encoding="utf-8")
            self.assertEqual(content, "")
        label_s4 = (self.run_dir / "val" / "labels" / "s4.txt").read_text(
            encoding="utf-8"
        )
        self.assertTrue(label_s4.startswith("1 "))

        yaml_text = (self.run_dir / "data.yaml").read_text(encoding="utf-8")
        self.assertIn("train: train/images", yaml_text)
        self.assertIn("val: val/images", yaml_text)
        self.assertIn("nc: 3", yaml_text)
        self.assertIn("player", yaml_text)
        self.assertIn("verification_required", yaml_text)
        self.assertEqual(
            (self.run_dir / "train" / "images" / "s1.jpg").read_bytes(),
            (self.run_dir / "images" / "s1.jpg").read_bytes(),
        )

    def test_prepare_dataset_rejects_dimension_mismatch(self) -> None:
        body = _build_project(self.run_dir)
        body["project"]["images"][0]["width"] = 65
        config = validate_training_input(body, self.run_dir)
        with self.assertRaisesRegex(WorkerError, "不一致"):
            prepare_dataset(config)

    def test_load_training_input_requires_utf8_without_bom(self) -> None:
        valid_path = self.run_dir / "input.json"
        valid_path.write_text(json.dumps({"ok": True}), encoding="utf-8")
        self.assertEqual(load_training_input(valid_path), {"ok": True})

        valid_path.write_bytes(b"\xef\xbb\xbf{}")
        with self.assertRaisesRegex(WorkerError, "BOM"):
            load_training_input(valid_path)

        valid_path.write_text("{", encoding="utf-8")
        with self.assertRaisesRegex(WorkerError, "JSON"):
            load_training_input(valid_path)


@unittest.skipIf(Image is None, "Pillow 未安装")
class TrainingOrchestrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.run_dir = Path(self.temp_dir.name).resolve()

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_progress_done_metrics_and_early_stop_without_final_eval_duplicate(self) -> None:
        body = _build_project(self.run_dir)
        fake_model = FakeModel(complete_epochs=2)
        events: list[dict] = []

        def factory(config):
            record["config"] = config
            return fake_model, False, "cpu"

        record: dict = {}
        done = run_training_job(
            self.run_dir,
            body,
            events.append,
            model_factory=factory,
            onnx_exporter=lambda run_dir, classes, imgsz: None,
        )

        self.assertEqual(
            [event["event"] for event in events],
            ["progress", "progress", "done"],
        )
        self.assertEqual([event["epoch"] for event in events], [1, 2, 2])
        self.assertEqual(events[0]["metrics"]["map50"], 0.3)
        self.assertEqual(events[1]["metrics"]["map50"], 0.5)
        self.assertEqual(done["metrics"]["map50"], 0.9)
        self.assertEqual(done["metrics"]["map5095"], 0.6)
        self.assertEqual(done["metrics"]["precision"], 0.8)
        self.assertEqual(done["metrics"]["recall"], 0.7)
        self.assertIn("ONNX 已导出并通过校验", done["message"])
        self.assertEqual(record["config"].options.base, "scratch")

        self.assertTrue((self.run_dir / "best.pt").is_file())
        self.assertEqual(
            (self.run_dir / "best.pt").read_bytes(),
            b"fake-best-model",
        )
        self.assertIsNotNone(fake_model.kwargs)
        self.assertEqual(fake_model.kwargs["workers"], 0)
        self.assertNotIn("fliplr", fake_model.kwargs)
        self.assertFalse(fake_model.kwargs["amp"])
        self.assertFalse(fake_model.kwargs["plots"])
        self.assertFalse(fake_model.kwargs["pretrained"])
        self.assertTrue(fake_model.kwargs["save"])
        self.assertTrue(fake_model.kwargs["val"])
        self.assertFalse(fake_model.kwargs["cache"])
        self.assertEqual(fake_model.kwargs["device"], "cpu")
        self.assertEqual(fake_model.kwargs["epochs"], 3)
        self.assertEqual(fake_model.kwargs["imgsz"], 128)

    def test_previous_weights_select_finetune_mode(self) -> None:
        body = _build_project(self.run_dir)
        body["project"]["classes"].extend(["facing_left", "facing_right"])
        previous = self.run_dir / "previous.pt"
        previous.write_bytes(b"previous-model")
        body["options"]["base"] = "previous"
        body["previous"] = str(previous)
        fake_model = FakeModel(complete_epochs=1)
        record: dict = {}

        def factory(config):
            record["weights_path"] = config.weights_path
            return fake_model, True, "cpu"

        run_training_job(
            self.run_dir,
            body,
            lambda event: None,
            model_factory=factory,
            onnx_exporter=lambda run_dir, classes, imgsz: None,
        )
        self.assertEqual(record["weights_path"], previous.resolve())
        self.assertTrue(fake_model.kwargs["pretrained"])
        self.assertEqual(fake_model.kwargs["fliplr"], 0.0)

    def test_missing_best_model_fails_without_done(self) -> None:
        body = _build_project(self.run_dir)
        fake_model = FakeModel(complete_epochs=1, create_best=False)
        events: list[dict] = []
        with self.assertRaisesRegex(WorkerError, "best.pt"):
            run_training_job(
                self.run_dir,
                body,
                events.append,
                model_factory=lambda config: (fake_model, False, "cpu"),
            )
        self.assertEqual(
            [event["event"] for event in events],
            ["progress"],
        )

    def test_onnx_export_runs_after_best_model_is_saved(self) -> None:
        body = _build_project(self.run_dir)
        fake_model = FakeModel(complete_epochs=1)
        calls: list[tuple[Path, tuple[str, ...], int, bytes]] = []

        def export_onnx(run_dir, classes, imgsz):
            calls.append(
                (
                    run_dir,
                    classes,
                    imgsz,
                    (run_dir / "best.pt").read_bytes(),
                )
            )

        done = run_training_job(
            self.run_dir,
            body,
            lambda event: None,
            model_factory=lambda config: (fake_model, False, "cpu"),
            onnx_exporter=export_onnx,
        )
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], self.run_dir)
        self.assertEqual(
            calls[0][1],
            ("player", "enemy", "verification_required"),
        )
        self.assertEqual(calls[0][2], 128)
        self.assertEqual(calls[0][3], b"fake-best-model")
        self.assertIn("ONNX 已导出并通过校验", done["message"])

    def test_onnx_dependency_missing_keeps_training_success(self) -> None:
        body = _build_project(self.run_dir)
        fake_model = FakeModel(complete_epochs=1)
        events: list[dict] = []

        def missing_exporter(run_dir, classes, imgsz):
            raise OnnxExportUnavailable("缺少本地 ONNX 导出依赖: onnx")

        done = run_training_job(
            self.run_dir,
            body,
            events.append,
            model_factory=lambda config: (fake_model, False, "cpu"),
            onnx_exporter=missing_exporter,
        )
        self.assertEqual([event["event"] for event in events], ["progress", "done"])
        self.assertIn("ONNX 未导出", done["message"])
        self.assertIn("onnx", done["message"])
        self.assertIn("best.pt 仍可用", done["message"])
        self.assertEqual(
            (self.run_dir / "best.pt").read_bytes(),
            b"fake-best-model",
        )
        self.assertFalse((self.run_dir / "best.onnx").exists())
        self.assertFalse((self.run_dir / "best.onnx.json").exists())

    def test_onnx_export_failure_keeps_training_success(self) -> None:
        body = _build_project(self.run_dir)
        fake_model = FakeModel(complete_epochs=1)
        events: list[dict] = []

        def failing_exporter(run_dir, classes, imgsz):
            raise RuntimeError("graph check failed")

        done = run_training_job(
            self.run_dir,
            body,
            events.append,
            model_factory=lambda config: (fake_model, False, "cpu"),
            onnx_exporter=failing_exporter,
        )
        self.assertEqual([event["event"] for event in events], ["progress", "done"])
        self.assertIn("ONNX 导出失败", done["message"])
        self.assertIn("graph check failed", done["message"])
        self.assertIn("best.pt 仍可用", done["message"])
        self.assertEqual(
            (self.run_dir / "best.pt").read_bytes(),
            b"fake-best-model",
        )


if __name__ == "__main__":
    unittest.main()
