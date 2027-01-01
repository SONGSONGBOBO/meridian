from __future__ import annotations

import base64
import io
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

WORKER_DIR = Path(__file__).resolve().parents[1] / "worker"
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from contracts import CHALLENGE_BLOCK_REASON, WorkerError
from engine import (
    OCR_MAX_SIDE,
    InferenceEngine,
    _default_ocr_factory,
    _ocr_thread_count,
)

try:
    from PIL import Image
except ImportError:
    Image = None


def _jpeg_data(size: tuple[int, int]) -> bytes:
    if Image is None:
        raise unittest.SkipTest("Pillow 未安装")
    buffer = io.BytesIO()
    Image.new("RGB", size, (15, 30, 45)).save(buffer, format="JPEG")
    return buffer.getvalue()


class FakeBoxes:
    def __init__(self, rows: list[list[float]]) -> None:
        self.xywhn = [[row[1], row[2], row[3], row[4]] for row in rows]
        self.conf = [row[5] for row in rows]
        self.cls = [row[0] for row in rows]


class FakeModel:
    def __init__(self, rows: list[list[float]]) -> None:
        self.rows = rows
        self.calls: list[dict] = []

    def predict(self, **kwargs):
        self.calls.append(kwargs)
        return [SimpleNamespace(boxes=FakeBoxes(self.rows))]


class FakeOCR:
    def __init__(self, items: list) -> None:
        self.items = items
        self.calls: list[dict] = []

    def __call__(self, image, **kwargs):
        self.calls.append({"size": image.size, **kwargs})
        return (self.items, [])


@unittest.skipIf(Image is None, "Pillow 未安装")
class InferenceEngineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name).resolve()
        self.model_path = self.root / "model.pt"
        self.model_path.write_bytes(b"fake-model")
        self.image_path = self.root / "image.jpg"
        self.jpeg_bytes = _jpeg_data((200, 100))
        self.image_path.write_bytes(self.jpeg_bytes)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_yolo_and_ocr_expire_independently_and_reopen_on_demand(self) -> None:
        load_model = mock.Mock(side_effect=lambda *_: (FakeModel([]), "cpu"))
        load_ocr = mock.Mock(side_effect=lambda: FakeOCR([]))
        engine = InferenceEngine(model_loader=load_model, ocr_factory=load_ocr)
        image = {"image": str(self.image_path), "confidence": 0.5}
        detector = {**image, "classes": ["player"], "model": str(self.model_path), "ocr": False}
        text = {**image, "classes": [], "ocr": True}
        with mock.patch("engine.time.perf_counter") as clock:
            clock.return_value = 0.0
            engine.infer({**detector, "ocr": True})
            clock.return_value = 179.0
            engine.infer(detector)
            self.assertIsNotNone(engine._ocr)
            clock.return_value = 180.0
            engine.infer(detector)
            self.assertIsNone(engine._ocr)
            self.assertEqual(load_model.call_count, 1)
            engine.infer(text)
            self.assertEqual(load_ocr.call_count, 2)
            clock.return_value = 359.0
            engine.infer(text)
            clock.return_value = 360.0
            engine.infer(text)
            self.assertIsNone(engine._model_cache)
            self.assertEqual(load_ocr.call_count, 2)
            engine.infer(detector)
            self.assertEqual(load_model.call_count, 2)

    def test_detection_filter_cache_and_prediction_flags(self) -> None:
        fake_model = FakeModel(
            [
                [0.0, 0.5, 0.5, 0.4, 0.2, 0.9],
                [0.0, 0.5, 0.5, 0.2, 0.2, 0.2],
            ]
        )
        loader_calls: list[tuple] = []

        def loader(path, classes):
            loader_calls.append((path, classes))
            return fake_model, "cpu"

        engine = InferenceEngine(model_loader=loader)
        request = {
            "model": str(self.model_path),
            "classes": ["player", "verification_required"],
            "image": str(self.image_path),
            "ocr": False,
            "confidence": 0.5,
        }
        first = engine.infer(request)
        second = engine.infer(request)
        self.assertFalse(first["blocked"])
        self.assertEqual(len(first["detections"]), 1)
        self.assertAlmostEqual(first["detections"][0]["w"], 0.4)
        self.assertAlmostEqual(first["detections"][0]["h"], 0.2)
        self.assertEqual(second["detections"], first["detections"])
        self.assertEqual(len(loader_calls), 1)
        self.assertEqual(len(fake_model.calls), 2)
        call = fake_model.calls[0]
        self.assertAlmostEqual(call["conf"], 0.1)
        self.assertFalse(call["save"])
        self.assertFalse(call["save_txt"])
        self.assertFalse(call["verbose"])
        self.assertFalse(call["stream"])
        self.assertEqual(call["device"], "cpu")

    def test_verification_class_blocks_and_clears_output(self) -> None:
        fake_model = FakeModel(
            [
                [0.0, 0.5, 0.5, 0.2, 0.2, 0.99],
                [1.0, 0.5, 0.5, 0.2, 0.2, 0.12],
            ]
        )
        engine = InferenceEngine(
            model_loader=lambda path, classes: (fake_model, "cpu")
        )
        result = engine.infer(
            {
                "model": str(self.model_path),
                "classes": ["player", "verification_required"],
                "image": str(self.image_path),
                "ocr": True,
                "confidence": 0.9,
            }
        )
        self.assertTrue(result["blocked"])
        self.assertEqual(result["detections"], [])
        self.assertEqual(result["texts"], [])
        self.assertEqual(result["reason"], CHALLENGE_BLOCK_REASON)
        self.assertAlmostEqual(fake_model.calls[0]["conf"], 0.1)

    def test_ocr_roi_maps_to_full_image_from_frame(self) -> None:
        fake_ocr = FakeOCR(
            [
                [
                    [[10, 10], [40, 10], [40, 30], [10, 30]],
                    "Hello",
                    0.9,
                ]
            ]
        )
        engine = InferenceEngine(ocr_factory=lambda: fake_ocr)
        frame = base64.b64encode(self.jpeg_bytes).decode("ascii")
        result = engine.infer(
            {
                "classes": [],
                "frame": frame,
                "ocr": True,
                "confidence": 0.5,
                "roi": {"x": 0.5, "y": 0.5, "w": 0.5, "h": 0.5},
            }
        )
        self.assertFalse(result["blocked"])
        self.assertEqual(result["detections"], [])
        self.assertEqual(len(result["texts"]), 1)
        text = result["texts"][0]
        self.assertEqual(text["text"], "Hello")
        self.assertAlmostEqual(text["x"], 0.375)
        self.assertAlmostEqual(text["y"], 0.45)
        self.assertAlmostEqual(text["w"], 0.15)
        self.assertAlmostEqual(text["h"], 0.2)
        self.assertEqual(fake_ocr.calls[0]["size"], (100, 50))

    def test_ocr_challenge_clears_previously_found_detections(self) -> None:
        fake_model = FakeModel([[0.0, 0.5, 0.5, 0.2, 0.2, 0.95]])
        fake_ocr = FakeOCR(
            [
                [
                    [[0, 0], [80, 0], [80, 30], [0, 30]],
                    "请完成安全验证",
                    0.4,
                ]
            ]
        )
        engine = InferenceEngine(
            model_loader=lambda path, classes: (fake_model, "cpu"),
            ocr_factory=lambda: fake_ocr,
        )
        result = engine.infer(
            {
                "model": str(self.model_path),
                "classes": ["player", "verification_required"],
                "image": str(self.image_path),
                "ocr": True,
                "confidence": 0.95,
            }
        )
        self.assertTrue(result["blocked"])
        self.assertEqual(result["detections"], [])
        self.assertEqual(result["texts"], [])

    def test_large_ocr_roi_is_downscaled_and_mapped_back_to_original_image(self) -> None:
        large_image = self.root / "large.jpg"
        large_image.write_bytes(_jpeg_data((2000, 1000)))
        fake_ocr = FakeOCR(
            [
                [
                    [[96, 96], [480, 96], [480, 384], [96, 384]],
                    "Large",
                    0.9,
                ]
            ]
        )
        engine = InferenceEngine(ocr_factory=lambda: fake_ocr)
        result = engine.infer(
            {
                "classes": [],
                "image": str(large_image),
                "ocr": True,
                "confidence": 0.5,
                "roi": {"x": 0.75, "y": 0.5, "w": 0.5, "h": 1.0},
            }
        )
        self.assertFalse(result["blocked"])
        self.assertEqual(len(result["texts"]), 1)
        self.assertEqual(fake_ocr.calls[0]["size"], (960, 960))
        self.assertLessEqual(max(fake_ocr.calls[0]["size"]), OCR_MAX_SIDE)
        text = result["texts"][0]
        self.assertEqual(text["text"], "Large")
        self.assertAlmostEqual(text["x"], 0.65, places=3)
        self.assertAlmostEqual(text["y"], 0.25, places=3)
        self.assertAlmostEqual(text["w"], 0.2, places=3)
        self.assertAlmostEqual(text["h"], 0.3, places=3)

    def test_tiny_roi_skips_ocr_without_initializing_engine(self) -> None:
        factory_calls: list[int] = []

        def factory():
            factory_calls.append(1)
            return FakeOCR([])

        engine = InferenceEngine(ocr_factory=factory)
        result = engine.infer(
            {
                "classes": [],
                "image": str(self.image_path),
                "ocr": True,
                "confidence": 0.5,
                "roi": {"x": 0.5, "y": 0.5, "w": 0.005, "h": 0.005},
            }
        )
        self.assertFalse(result["blocked"])
        self.assertEqual(result["texts"], [])
        self.assertEqual(factory_calls, [])

    def test_default_ocr_factory_uses_bounded_cpu_and_no_upscale(self) -> None:
        captured: dict = {}

        class FakeRapidOCR:
            def __init__(self, **kwargs):
                captured.update(kwargs)

        fake_module = types.ModuleType("rapidocr_onnxruntime")
        fake_module.RapidOCR = FakeRapidOCR
        with mock.patch.dict(sys.modules, {"rapidocr_onnxruntime": fake_module}):
            _default_ocr_factory()

        self.assertEqual(captured["text_score"], 0.0)
        self.assertEqual(captured["det_limit_type"], "max")
        self.assertEqual(captured["det_limit_side_len"], OCR_MAX_SIDE)
        self.assertGreaterEqual(captured["intra_op_num_threads"], 1)
        self.assertLessEqual(captured["intra_op_num_threads"], 4)
        self.assertEqual(captured["inter_op_num_threads"], 1)

    def test_ocr_threads_respect_server_environment_cap(self) -> None:
        with mock.patch.dict(
            os.environ,
            {"OMP_NUM_THREADS": "2", "TORCH_NUM_THREADS": "4"},
            clear=False,
        ):
            self.assertEqual(_ocr_thread_count(), 2)
        with mock.patch.dict(
            os.environ,
            {"OMP_NUM_THREADS": "9"},
            clear=False,
        ):
            self.assertEqual(_ocr_thread_count(), 4)

    def test_model_name_mismatch_is_left_to_loader_and_error_cached(self) -> None:
        def failing_loader(path, classes):
            raise WorkerError("模型类别与请求 classes 不一致")

        engine = InferenceEngine(model_loader=failing_loader)
        request = {
            "model": str(self.model_path),
            "classes": ["player"],
            "image": str(self.image_path),
            "ocr": False,
            "confidence": 0.5,
        }
        with self.assertRaisesRegex(WorkerError, "类别"):
            engine.infer(request)


if __name__ == "__main__":
    unittest.main()
